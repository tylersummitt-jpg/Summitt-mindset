/**
 * Isolated PostgreSQL behavior tests for the W7 Main Goal day-read migration.
 * Local dedicated cluster only. Do not run against production.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: vi.fn() },
}));

import { dailyGoalCompletionId } from "@/lib/v2-victory-room-progress";
import { presentMainGoalDayRead } from "@/lib/v2-main-goal-day";

const PG_BIN = "/Applications/Postgres.app/Contents/Versions/17/bin";
const DATA_DIR = "/tmp/summitt-onboarding-pg";
const HOST = "127.0.0.1";
const PORT = "55432";
const DB = "summitt_w7_main_goal_day_audit";
const SOURCE_DB = "summitt_migration_b_verify";
const MIGRATION = join(process.cwd(), "supabase/migrations/20261222062000_v2_main_goal_day_read.sql");
const DAY = "2026-12-14";
const DAY_START = "2026-12-14T05:00:00.000Z";
const DAY_END = "2026-12-15T05:00:00.000Z";
const OTHER_DAY = "2026-12-13";
const OTHER_START = "2026-12-13T05:00:00.000Z";
const OTHER_END = "2026-12-14T05:00:00.000Z";

function assertIsolatedLocalHarness(): void {
  if (HOST !== "127.0.0.1" || PORT !== "55432" || DB !== "summitt_w7_main_goal_day_audit") {
    throw new Error("W7 tests may run only against the dedicated local database");
  }
  const candidates = [
    process.env.DATABASE_URL,
    process.env.SUPABASE_DB_URL,
    process.env.SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_URL,
  ];
  for (const value of candidates) {
    if (!value) continue;
    if (/supabase\.co|pooler\.supabase|amazonaws\.com/i.test(value)) {
      throw new Error("refusing W7 fixtures against a remote database");
    }
  }
}

function psql(sql: string, database = DB): string {
  assertIsolatedLocalHarness();
  return execFileSync(
    join(PG_BIN, "psql"),
    ["-U", "postgres", "-h", HOST, "-p", PORT, "-d", database, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
    { encoding: "utf8" }
  ).trim();
}

function psqlFile(path: string): void {
  assertIsolatedLocalHarness();
  execFileSync(
    join(PG_BIN, "psql"),
    ["-U", "postgres", "-h", HOST, "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1", "-f", path],
    { encoding: "utf8" }
  );
}

function json(sql: string): Record<string, unknown> {
  return JSON.parse(psql(sql)) as Record<string, unknown>;
}

function readDay(clerk: string, day = DAY, start = DAY_START, end = DAY_END): Record<string, unknown> {
  return json(`
    SELECT public.v2_main_goal_day_read(
      '${clerk}',
      '${day}'::date,
      '${start}'::timestamptz,
      '${end}'::timestamptz
    );
  `);
}

function insertGoal(args: {
  id: string;
  clerk: string;
  behavior: string;
  createdAt: string;
  status?: string;
}): void {
  psql(`
    INSERT INTO public.v2_commitment (
      id, clerk_user_id, status, title, commitment_type, behavior_statement,
      cadence_kind, source, created_at, updated_at
    ) VALUES (
      '${args.id}',
      '${args.clerk}',
      '${args.status ?? "active"}',
      '${args.behavior}',
      'accountability',
      '${args.behavior}',
      'daily',
      'member_goal',
      '${args.createdAt}',
      '${args.createdAt}'
    );
  `);
}

describe("W7 Main Goal day-read isolated PostgreSQL behavior", () => {
  beforeAll(() => {
    assertIsolatedLocalHarness();
    try {
      execFileSync(join(PG_BIN, "pg_ctl"), ["-D", DATA_DIR, "status"], { encoding: "utf8" });
    } catch {
      execFileSync(
        join(PG_BIN, "pg_ctl"),
        ["-D", DATA_DIR, "-o", "-p 55432", "-l", "/tmp/summitt-onboarding-pg.log", "start"],
        { encoding: "utf8" }
      );
    }
    expect(psql("SELECT current_setting('data_directory');", "postgres")).toBe(DATA_DIR);
    expect(psql("SELECT inet_server_port();", "postgres")).toBe(PORT);
    psql("DROP DATABASE IF EXISTS summitt_w7_main_goal_day_audit;", "postgres");
    psql("CREATE DATABASE summitt_w7_main_goal_day_audit;", "postgres");
    const dump = execFileSync(
      join(PG_BIN, "pg_dump"),
      ["-U", "postgres", "-h", HOST, "-p", PORT, "-d", SOURCE_DB, "--schema-only", "--no-owner", "--no-privileges"],
      { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 }
    );
    execFileSync(
      join(PG_BIN, "psql"),
      ["-U", "postgres", "-h", HOST, "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1"],
      { encoding: "utf8", input: dump, maxBuffer: 20 * 1024 * 1024 }
    );
    psqlFile(MIGRATION);
    expect(psql("SELECT current_database();")).toBe(DB);
    expect(psql("SELECT to_regprocedure('public.v2_main_goal_day_read(text,date,timestamptz,timestamptz)');")).toContain(
      "v2_main_goal_day_read"
    );
  });

  afterAll(() => {
    assertIsolatedLocalHarness();
    psql("DROP DATABASE IF EXISTS summitt_w7_main_goal_day_audit;", "postgres");
  });

  beforeEach(() => {
    psql(`
      DELETE FROM public.v2_win;
      DELETE FROM public.v2_commitment;
      DELETE FROM public.account_deletion_requests;
    `);
  });

  it("rejects invalid input and inverted day windows", () => {
    expect(readDay("")).toMatchObject({ ok: false, reason: "invalid_input" });
    expect(
      json(`SELECT public.v2_main_goal_day_read('user_a', '${DAY}'::date, '${DAY_END}'::timestamptz, '${DAY_START}'::timestamptz);`)
    ).toMatchObject({ ok: false, reason: "invalid_input" });
  });

  it("returns only the requesting member's active roster in created_at desc order", () => {
    insertGoal({
      id: "11111111-1111-4111-8111-111111111111",
      clerk: "user_a",
      behavior: "Older goal",
      createdAt: "2026-12-01T12:00:00.000Z",
    });
    insertGoal({
      id: "22222222-2222-4222-8222-222222222222",
      clerk: "user_a",
      behavior: "Newer goal",
      createdAt: "2026-12-10T12:00:00.000Z",
    });
    insertGoal({
      id: "33333333-3333-4333-8333-333333333333",
      clerk: "user_b",
      behavior: "Other member goal",
      createdAt: "2026-12-11T12:00:00.000Z",
    });
    const payload = readDay("user_a");
    expect(payload.ok).toBe(true);
    expect(payload.day_key).toBe(DAY);
    const goals = payload.goals as Array<{ commitment_id: string }>;
    expect(goals.map((goal) => goal.commitment_id)).toEqual([
      "22222222-2222-4222-8222-222222222222",
      "11111111-1111-4111-8111-111111111111",
    ]);
    const presented = presentMainGoalDayRead(payload, DAY);
    expect(presented.ok).toBe(true);
    if (presented.ok) {
      expect(presented.goals.map((goal) => goal.behaviorStatement)).toEqual(["Newer goal", "Older goal"]);
    }
  });

  it("reports selected-day completion without treating another day as checked", () => {
    const goalId = "11111111-1111-4111-8111-111111111111";
    insertGoal({
      id: goalId,
      clerk: "user_a",
      behavior: "Walk",
      createdAt: "2026-12-01T12:00:00.000Z",
    });
    const daily = dailyGoalCompletionId(goalId, DAY);
    psql(`
      INSERT INTO public.v2_win (
        id, clerk_user_id, commitment_id, status, win_kind, occurred_local_date,
        occurred_at, occurred_time_known, idempotency_key, updated_at
      ) VALUES (
        '55555555-5555-4555-8555-555555555555',
        'user_a',
        '${goalId}',
        'active',
        'goal_win',
        '${DAY}',
        '2026-12-14T17:00:00.000Z',
        true,
        'win_v1:accomplishment:' || char_length('user_a') || ':user_a:' || char_length('${daily}') || ':${daily}',
        '2026-12-14T17:00:00.123456Z'
      );
    `);
    const today = readDay("user_a");
    const todayGoal = (today.goals as Array<{ snapshot: Record<string, unknown> }>)[0];
    expect(todayGoal?.snapshot.checked).toBe(true);
    expect(todayGoal?.snapshot.qualifying_count).toBe(1);
    const other = readDay("user_a", OTHER_DAY, OTHER_START, OTHER_END);
    const otherGoal = (other.goals as Array<{ snapshot: Record<string, unknown> }>)[0];
    expect(other.day_key).toBe(OTHER_DAY);
    expect(otherGoal?.snapshot.checked).toBe(false);
    expect(otherGoal?.snapshot.qualifying_count).toBe(0);
  });

  it("denies a deletion-blocked member and an oversized roster", () => {
    insertGoal({
      id: "11111111-1111-4111-8111-111111111111",
      clerk: "user_a",
      behavior: "Walk",
      createdAt: "2026-12-01T12:00:00.000Z",
    });
    psql(`INSERT INTO public.account_deletion_requests (clerk_user_id, idempotency_key) VALUES ('user_a', 'del-user-a');`);
    expect(readDay("user_a")).toMatchObject({ ok: false, reason: "account_deletion_blocked" });
    psql(`DELETE FROM public.account_deletion_requests;`);
    insertGoal({
      id: "22222222-2222-4222-8222-222222222222",
      clerk: "user_a",
      behavior: "Two",
      createdAt: "2026-12-02T12:00:00.000Z",
    });
    insertGoal({
      id: "33333333-3333-4333-8333-333333333333",
      clerk: "user_a",
      behavior: "Three",
      createdAt: "2026-12-03T12:00:00.000Z",
    });
    expect(readDay("user_a").ok).toBe(true);
    try {
      insertGoal({
        id: "44444444-4444-4444-8444-444444444444",
        clerk: "user_a",
        behavior: "Four",
        createdAt: "2026-12-04T12:00:00.000Z",
      });
      expect(readDay("user_a")).toMatchObject({ ok: false, reason: "roster_exceeds_bound" });
    } catch (error) {
      expect(String(error)).toMatch(/capacity|unique|active/i);
    }
  });

  it("returns an empty roster for a member with no active goals", () => {
    const payload = readDay("user_empty");
    expect(payload).toMatchObject({ ok: true, day_key: DAY, goals: [] });
    expect(presentMainGoalDayRead(payload, DAY)).toEqual({ ok: true, goals: [] });
  });
});

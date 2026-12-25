/**
 * Isolated PostgreSQL behavior tests for Main Goal day reflections.
 * Prepared for later execution against local Postgres only.
 * Do not run these fixtures against production.
 *
 * Local execution, when later authorized:
 * 1. Use Postgres.app on 127.0.0.1:55432.
 * 2. Create only the dedicated database summitt_goal_day_reflection_audit.
 * 3. Apply the verified dependency schema and the uninstalled candidate migration.
 */

import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const PG_BIN = "/Applications/Postgres.app/Contents/Versions/17/bin";
const DATA_DIR = "/tmp/summitt-onboarding-pg";
const HOST = "127.0.0.1";
const PORT = "55432";
const DB = "summitt_goal_day_reflection_audit";
const MIGRATION = join(process.cwd(), "supabase/migrations/20261224140000_v2_goal_day_reflection.sql");
const GOAL = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const WIN = "55555555-5555-4555-8555-555555555555";
const STAMP = "2026-12-14T17:00:00.123456Z";

function assertIsolatedLocalHarness(): void {
  if (HOST !== "127.0.0.1" || PORT !== "55432" || DB !== "summitt_goal_day_reflection_audit") {
    throw new Error("reflection tests may run only against the dedicated local database");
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
      throw new Error("refusing reflection fixtures against a remote database");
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

function psqlAsync(sql: string): Promise<string> {
  assertIsolatedLocalHarness();
  return new Promise((resolve, reject) => {
    const child = spawn(
      join(PG_BIN, "psql"),
      ["-U", "postgres", "-h", HOST, "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr || `psql exited ${code}`));
    });
  });
}

function json(sql: string): Record<string, unknown> {
  return JSON.parse(psql(sql)) as Record<string, unknown>;
}

function seedGoal(args: {
  id?: string;
  clerk?: string;
  status?: string;
  action?: string;
  deleted?: boolean;
}): void {
  const action = (args.action ?? "Distribute the offer").replace(/'/g, "''");
  psql(`
    INSERT INTO public.v2_commitment (
      id, clerk_user_id, status, title, behavior_statement, cadence_kind, member_deleted_at, updated_at
    ) VALUES (
      '${args.id ?? GOAL}',
      '${args.clerk ?? "user_a"}',
      '${args.status ?? "active"}',
      'Offer',
      '${action}',
      'daily',
      ${args.deleted ? `'${STAMP}'` : "NULL"},
      '${STAMP}'
    );
  `);
}

function writeSql(args: {
  clerk?: string;
  goal?: string;
  intent: "create" | "edit" | "remove";
  body?: string;
  reflectionId?: string | null;
  revision?: number | null;
  absence?: number | null;
  action?: string;
  stamp?: string;
}): string {
  const body = args.body == null ? "NULL" : `'${args.body.replace(/'/g, "''")}'`;
  const reflectionId = args.reflectionId ? `'${args.reflectionId}'` : "NULL";
  const revision = args.revision == null ? "NULL" : String(args.revision);
  const absence = args.absence == null ? "NULL" : String(args.absence);
  return `
    SELECT public.v2_set_goal_day_reflection(
      '${args.clerk ?? "user_a"}',
      '${args.goal ?? GOAL}',
      '2026-12-14',
      '2026-12-14',
      '${args.intent}',
      ${body},
      ${reflectionId},
      ${revision},
      '${(args.action ?? "Distribute the offer").replace(/'/g, "''")}',
      'daily',
      '${args.stamp ?? STAMP}',
      ${absence}
    );
  `;
}

function write(args: Parameters<typeof writeSql>[0]): Record<string, unknown> {
  return json(writeSql(args));
}

function read(clerk = "user_a", ids = GOAL): Record<string, unknown> {
  return json(`
    SELECT public.v2_read_goal_day_reflections(
      '${clerk}',
      ARRAY['${ids}']::uuid[],
      '2026-12-14'
    );
  `);
}

describe("v2 goal day reflection isolated PostgreSQL behavior", () => {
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
    psql("DROP DATABASE IF EXISTS summitt_goal_day_reflection_audit;", "postgres");
    psql("CREATE DATABASE summitt_goal_day_reflection_audit;", "postgres");
    psql(`
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE readonly_user NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE TABLE public.account_deletion_requests (
        clerk_user_id text NOT NULL
      );
      CREATE TABLE public.v2_commitment (
        id uuid PRIMARY KEY,
        clerk_user_id text NOT NULL,
        status text NOT NULL,
        title text NOT NULL,
        behavior_statement text NOT NULL,
        cadence_kind text NOT NULL,
        member_deleted_at timestamptz NULL,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE public.v2_win (
        id uuid PRIMARY KEY,
        clerk_user_id text NOT NULL,
        commitment_id uuid NOT NULL,
        fingerprint text NOT NULL,
        updated_at timestamptz NOT NULL
      );
      CREATE FUNCTION public.sms_account_deletion_member_blocked(p_clerk_user_id text)
      RETURNS boolean
      LANGUAGE sql
      STABLE
      AS $$
        SELECT EXISTS (
          SELECT 1 FROM public.account_deletion_requests WHERE clerk_user_id = p_clerk_user_id
        );
      $$;
      CREATE FUNCTION public.v2_lock_member_goal_mutation(p_clerk_user_id text)
      RETURNS text
      LANGUAGE plpgsql
      SECURITY INVOKER
      SET search_path = public
      AS $$
      DECLARE
        v_clerk text := trim(coalesce(p_clerk_user_id, ''));
      BEGIN
        IF v_clerk = '' THEN
          RETURN 'invalid_clerk';
        END IF;
        PERFORM pg_advisory_xact_lock_shared(hashtext('sms_account_deletion_member'), hashtext(v_clerk));
        IF public.sms_account_deletion_member_blocked(v_clerk) THEN
          RETURN 'account_deletion_blocked';
        END IF;
        PERFORM pg_advisory_xact_lock(hashtext('v2_member_goal_mutation'), hashtext(v_clerk));
        IF public.sms_account_deletion_member_blocked(v_clerk) THEN
          RETURN 'account_deletion_blocked';
        END IF;
        RETURN 'ok';
      END;
      $$;
      CREATE FUNCTION public.v2_timestamptz_stamp(p_at timestamptz)
      RETURNS text
      LANGUAGE sql
      IMMUTABLE
      AS $$
        SELECT CASE
          WHEN p_at IS NULL THEN ''
          ELSE to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END;
      $$;
    `);
    psqlFile(MIGRATION);
    expect(psql("SELECT current_database();")).toBe(DB);
  });

  afterAll(() => {
    assertIsolatedLocalHarness();
    psql("DROP DATABASE IF EXISTS summitt_goal_day_reflection_audit;", "postgres");
  });

  beforeEach(() => {
    psql(`
      DELETE FROM public.v2_goal_day_reflection;
      DELETE FROM public.v2_win;
      DELETE FROM public.v2_commitment;
      DELETE FROM public.account_deletion_requests;
    `);
    seedGoal({});
  });

  it("stores a 4,000-character Action Goal association and rejects a 1,001-character reflection", () => {
    const action = "A".repeat(4000);
    psql(`UPDATE public.v2_commitment SET behavior_statement = '${action}' WHERE id = '${GOAL}';`);
    const created = write({ intent: "create", body: "B".repeat(1000), action, absence: 0 });
    expect(created.ok).toBe(true);
    expect((created.note as { action_statement: string }).action_statement).toHaveLength(4000);
    const tooLong = write({
      intent: "edit",
      body: "C".repeat(1001),
      reflectionId: (created.note as { id: string }).id,
      revision: 1,
      action,
    });
    expect(tooLong).toMatchObject({ ok: false, reason: "invalid_input" });
  });

  it("rejects whitespace-only reflection text", () => {
    expect(write({ intent: "create", body: "   ", absence: 0 })).toMatchObject({
      ok: false,
      reason: "invalid_input",
    });
    expect(write({ intent: "create", body: "\t\n\r", absence: 0 })).toMatchObject({
      ok: false,
      reason: "invalid_input",
    });
    expect(write({ intent: "create", body: "\u00A0\u2003", absence: 0 })).toMatchObject({
      ok: false,
      reason: "invalid_input",
    });
    expect(() =>
      psql(`
        INSERT INTO public.v2_goal_day_reflection (
          commitment_id, local_date, body, revision, action_statement, cadence_kind, goal_updated_at
        ) VALUES (
          '${GOAL}', '2026-12-14', E'\\t\\n', 1, 'Distribute the offer', 'daily', '${STAMP}'
        );
      `)
    ).toThrow();
  });

  it("rejects a live reflection whose cadence is missing", () => {
    expect(() =>
      psql(`
        INSERT INTO public.v2_goal_day_reflection (
          commitment_id, local_date, body, revision, action_statement, cadence_kind, goal_updated_at
        ) VALUES (
          '${GOAL}', '2026-12-14', 'A live note', 1, 'Distribute the offer', NULL, '${STAMP}'
        );
      `)
    ).toThrow();
  });

  it("serializes concurrent creates and edits", async () => {
    const [left, right] = await Promise.all([
      psqlAsync(writeSql({ intent: "create", body: "First note", absence: 0 })),
      psqlAsync(writeSql({ intent: "create", body: "Second note", absence: 0 })),
    ]);
    const results = [JSON.parse(left), JSON.parse(right)] as Record<string, unknown>[];
    expect(results.filter((row) => row.ok === true)).toHaveLength(1);
    expect(results.filter((row) => row.reason === "stale")).toHaveLength(1);
    const live = read();
    const note = (live.notes as Array<{ id: string; revision: number }>)[0];
    const [editA, editB] = await Promise.all([
      psqlAsync(writeSql({ intent: "edit", body: "Edit A", reflectionId: note.id, revision: note.revision })),
      psqlAsync(writeSql({ intent: "edit", body: "Edit B", reflectionId: note.id, revision: note.revision })),
    ]);
    const edits = [JSON.parse(editA), JSON.parse(editB)] as Record<string, unknown>[];
    expect(edits.filter((row) => row.ok === true)).toHaveLength(1);
    expect(edits.filter((row) => row.reason === "stale")).toHaveLength(1);
  });

  it("rejects a delayed create after an intervening create and remove", () => {
    const observedAbsence = 0;
    const created = write({ intent: "create", body: "Saved on device B", absence: 0 });
    expect(created.ok).toBe(true);
    const removed = write({
      intent: "remove",
      reflectionId: (created.note as { id: string }).id,
      revision: 1,
    });
    expect(removed).toMatchObject({ ok: true, result: "removed", absence_revision: 2 });
    expect(psql(`SELECT body IS NULL FROM public.v2_goal_day_reflection WHERE commitment_id = '${GOAL}';`)).toBe("t");
    expect(write({ intent: "create", body: "Delayed device A create", absence: observedAbsence })).toMatchObject({
      ok: false,
      reason: "stale",
    });
    const recreated = write({ intent: "create", body: "Fresh deliberate create", absence: 2 });
    expect(recreated.ok).toBe(true);
    expect((recreated.note as { id: string }).id).not.toBe((created.note as { id: string }).id);
    expect(
      write({
        intent: "edit",
        body: "Stale edit",
        reflectionId: (created.note as { id: string }).id,
        revision: 1,
      })
    ).toMatchObject({ ok: false, reason: "stale" });
    expect(
      write({
        intent: "remove",
        reflectionId: (created.note as { id: string }).id,
        revision: 1,
      })
    ).toMatchObject({ ok: false, reason: "stale" });
  });

  it("allows removal after pause, replacement and soft-delete", () => {
    const created = write({ intent: "create", body: "Keep until removed", absence: 0 });
    psql(`UPDATE public.v2_commitment SET status = 'paused' WHERE id = '${GOAL}';`);
    expect(read().previous_notes).toHaveLength(1);
    expect(
      write({
        intent: "remove",
        reflectionId: (created.note as { id: string }).id,
        revision: 1,
      }).ok
    ).toBe(true);

    psql(`UPDATE public.v2_commitment SET status = 'active', behavior_statement = 'Replacement wording' WHERE id = '${GOAL}';`);
    const again = write({ intent: "create", body: "After replacement cycle", action: "Replacement wording", absence: 2 });
    expect(again.ok).toBe(true);
    psql(`UPDATE public.v2_commitment SET status = 'paused' WHERE id = '${GOAL}';`);
    seedGoal({ id: OTHER, action: "New main goal" });
    expect(
      write({
        intent: "remove",
        reflectionId: (again.note as { id: string }).id,
        revision: (again.note as { revision: number }).revision,
      }).ok
    ).toBe(true);

    psql(`
      UPDATE public.v2_commitment
      SET status = 'active', member_deleted_at = NULL, behavior_statement = 'Distribute the offer'
      WHERE id = '${GOAL}';
    `);
    const third = write({ intent: "create", body: "Before soft delete", absence: 4 });
    psql(`
      UPDATE public.v2_commitment
      SET status = 'paused', member_deleted_at = '${STAMP}'
      WHERE id = '${GOAL}';
    `);
    expect(
      write({
        intent: "remove",
        reflectionId: (third.note as { id: string }).id,
        revision: (third.note as { revision: number }).revision,
      }).ok
    ).toBe(true);
  });

  it("rejects another member and cascades on parent delete", () => {
    const created = write({ intent: "create", body: "Owner note", absence: 0 });
    expect(created.ok).toBe(true);
    expect(read("user_b").notes).toEqual([]);
    expect(write({ clerk: "user_b", intent: "create", body: "Intruder", absence: 0 })).toMatchObject({
      ok: false,
      reason: "not_found",
    });
    psql(`DELETE FROM public.v2_commitment WHERE id = '${GOAL}';`);
    expect(psql("SELECT count(*) FROM public.v2_goal_day_reflection;")).toBe("0");
  });

  it("honors the account-deletion fence", () => {
    psql(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_a');`);
    expect(write({ intent: "create", body: "Blocked", absence: 0 })).toMatchObject({
      ok: false,
      reason: "account_deletion_blocked",
    });
  });

  it("rejects a stale editor after concurrent refinement and keeps purpose-only association", () => {
    const created = write({ intent: "create", body: "Original note", absence: 0 });
    psql(`
      UPDATE public.v2_commitment
      SET behavior_statement = 'Send the offer twice',
          updated_at = '2026-12-14T18:00:00.123456Z'
      WHERE id = '${GOAL}';
    `);
    expect(
      write({
        intent: "edit",
        body: "Stale editor",
        reflectionId: (created.note as { id: string }).id,
        revision: 1,
        stamp: STAMP,
      })
    ).toMatchObject({ ok: false, reason: "stale" });
    psql(`
      UPDATE public.v2_commitment
      SET behavior_statement = 'Distribute the offer',
          updated_at = '2026-12-14T19:00:00.123456Z'
      WHERE id = '${GOAL}';
    `);
    expect(
      write({
        intent: "create",
        body: "Old absence create",
        absence: 0,
        stamp: STAMP,
      })
    ).toMatchObject({ ok: false, reason: "stale" });
    const refreshed = write({
      intent: "edit",
      body: "After refresh",
      reflectionId: (created.note as { id: string }).id,
      revision: 1,
      stamp: "2026-12-14T19:00:00.123456Z",
    });
    expect(refreshed.ok).toBe(true);
    expect((refreshed.note as { action_statement: string }).action_statement).toBe("Distribute the offer");

    psql(`
      UPDATE public.v2_commitment
      SET title = 'Purpose only',
          updated_at = '2026-12-14T20:00:00.123456Z'
      WHERE id = '${GOAL}';
    `);
    const afterPurpose = write({
      intent: "edit",
      body: "Purpose refresh",
      reflectionId: (created.note as { id: string }).id,
      revision: 2,
      stamp: "2026-12-14T20:00:00.123456Z",
    });
    expect(afterPurpose.ok).toBe(true);
    expect((afterPurpose.note as { action_statement: string }).action_statement).toBe("Distribute the offer");
  });

  it("leaves Goal Win rows unchanged across reflection writes and win check cycles", () => {
    psql(`
      INSERT INTO public.v2_win (id, clerk_user_id, commitment_id, fingerprint, updated_at)
      VALUES ('${WIN}', 'user_a', '${GOAL}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '${STAMP}');
    `);
    const created = write({ intent: "create", body: "Independent note", absence: 0 });
    psql(`UPDATE public.v2_win SET fingerprint = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' WHERE id = '${WIN}';`);
    write({
      intent: "edit",
      body: "Still independent",
      reflectionId: (created.note as { id: string }).id,
      revision: 1,
    });
    psql(`DELETE FROM public.v2_win WHERE id = '${WIN}';`);
    psql(`
      INSERT INTO public.v2_win (id, clerk_user_id, commitment_id, fingerprint, updated_at)
      VALUES ('${WIN}', 'user_a', '${GOAL}', 'cccccccccccccccccccccccccccccccc', '${STAMP}');
    `);
    write({
      intent: "remove",
      reflectionId: (created.note as { id: string }).id,
      revision: 2,
    });
    expect(psql(`SELECT fingerprint FROM public.v2_win WHERE id = '${WIN}';`)).toBe(
      "cccccccccccccccccccccccccccccccc"
    );
    expect(psql(`SELECT body FROM public.v2_goal_day_reflection WHERE commitment_id = '${GOAL}';`)).toBe("");
  });

  it("stamps create, recreate, edit, and remove with a post-lock mutation clock", () => {
    const created = write({ intent: "create", body: "Original note", absence: 0 });
    const createdAt = (created.note as { created_at: string; updated_at: string }).created_at;
    const createdUpdated = (created.note as { updated_at: string }).updated_at;
    expect(createdAt).toBe(createdUpdated);
    const edited = write({
      intent: "edit",
      body: "Edited note",
      reflectionId: (created.note as { id: string }).id,
      revision: 1,
    });
    expect((edited.note as { created_at: string }).created_at).toBe(createdAt);
    expect((edited.note as { updated_at: string }).updated_at >= createdUpdated).toBe(true);
    write({
      intent: "remove",
      reflectionId: (edited.note as { id: string }).id,
      revision: 2,
    });
    const removedUpdated = psql(
      `SELECT public.v2_timestamptz_stamp(updated_at) FROM public.v2_goal_day_reflection WHERE commitment_id = '${GOAL}';`
    );
    expect(removedUpdated >= (edited.note as { updated_at: string }).updated_at).toBe(true);
    const recreated = write({ intent: "create", body: "Recreated note", absence: 3 });
    expect((recreated.note as { created_at: string }).created_at).toBe(
      (recreated.note as { updated_at: string }).updated_at
    );
    expect((recreated.note as { id: string }).id).not.toBe((created.note as { id: string }).id);
  });
});

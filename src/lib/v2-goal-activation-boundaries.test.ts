import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({ supabaseServer: { rpc: vi.fn() } }));
vi.mock("@/lib/v2-commitment", () => ({ getActiveCommitment: vi.fn() }));
vi.mock("@/lib/v2-goal-operations", () => ({ readActiveGoals: vi.fn() }));
vi.mock("@/lib/v2-cutover-gates", () => ({
  resolveUserFullyOnV2ForCutoverMessaging: vi.fn(),
}));

import { reportInitialGoalWrite } from "@/lib/v2-cutover-backfill";

const MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261205120000_v2_goal_activation_boundaries.sql"
);
const THREE_GOAL_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261207140000_v2_enable_three_coached_goals.sql"
);
const CADENCE_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261207180000_v2_goal_cadence.sql"
);

describe("A1 goal activation migration boundaries", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("does not drop either unique index or add a capacity trigger", () => {
    expect(sql).not.toMatch(/DROP\s+INDEX/i);
    expect(sql).not.toMatch(/DROP\s+CONSTRAINT/i);
    expect(sql).not.toMatch(/CREATE\s+TRIGGER/i);
    expect(sql).toContain("uq_v2_commitment_one_active_per_user");
    expect(sql).toContain("uq_user_accountability_season_one_active_per_user");
  });

  it("does not replace the canonical goal operation, lock, or cap", () => {
    expect(sql).not.toMatch(
      /CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+(public\.)?v2_apply_goal_operation/i
    );
    expect(sql).not.toMatch(
      /CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+(public\.)?v2_lock_member_goal_mutation/i
    );
    expect(sql).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+(public\.)?v2_coached_goal_cap/i);
  });

  it("preserves the new RPC until deployed callers are gone", () => {
    expect(sql).toContain("Keep v2_write_initial_cutover_goal");
    expect(sql).toContain("pg_get_functiondef");
    expect(sql).toContain("febf2b0864f19ae66db954a82435d5f3");
    expect(sql).toContain("849d7c054f4d8861c10aafcf64d25fc4");
    expect(sql).toContain("b73ac8defa5e4ab71e28bcfa977fe993");
    expect(sql).toContain("eafb8e0b0820f97c9eb14f696b5ab1ab");
    expect(sql).not.toContain("20261130120000_stage11_singular_goal_replay.sql");
    expect(sql).not.toContain("20260508170000_v2_guided_commitment_replace_wrapper.sql");
    expect(sql).not.toContain("20260508120000_v2_refresh_outbound_intent_snapshot.sql");
    expect(sql).toContain("RAISE EXCEPTION 'onboarding_completion_season_missing'");
    expect(sql).toContain("e.idempotency_key = 'onboarding_activated:' || e.commitment_id::TEXT");
  });

  it("replaces only the approved writers and adds the initial-goal function", () => {
    expect(sql).toContain("FUNCTION public.sob_complete_onboarding_activation");
    expect(sql).toContain("FUNCTION public.v2_apply_guided_commitment_replace_mutation");
    expect(sql).toContain("FUNCTION public.v2_apply_sms_goal_change_with_season_mutation");
    expect(sql).toContain(
      "FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation"
    );
    expect(sql).toContain("FUNCTION public.v2_write_initial_cutover_goal");
    expect(sql).toContain("SECURITY INVOKER");
    expect(sql).toContain("SET search_path = public");
    const guided = sql.slice(
      sql.indexOf("FUNCTION public.v2_apply_guided_commitment_replace_mutation"),
      sql.indexOf("FUNCTION public.v2_apply_sms_goal_change_with_season_mutation")
    );
    const refresh = sql.slice(
      sql.indexOf("FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation"),
      sql.indexOf("FUNCTION public.v2_write_initial_cutover_goal")
    );
    const onboarding = sql.slice(
      sql.indexOf("FUNCTION public.sob_complete_onboarding_activation"),
      sql.indexOf("FUNCTION public.v2_apply_guided_commitment_replace_mutation")
    );
    const season = sql.slice(
      sql.indexOf("FUNCTION public.v2_apply_sms_goal_change_with_season_mutation"),
      sql.indexOf("FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation")
    );
    expect(guided).toContain("SET search_path TO 'public'");
    expect(guided).toContain("public.v2_commitment%ROWTYPE");
    expect(refresh).toContain("SET search_path TO 'public'");
    expect(refresh).toContain("public.v2_commitment%ROWTYPE");
    expect(refresh).toContain("public.user_profiles");
    expect(onboarding).not.toContain("search_path");
    expect(season).not.toContain("search_path");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.v2_write_initial_cutover_goal");
    expect(sql).not.toMatch(/GRANT\s+EXECUTE[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/i);
  });
});

type QueryRows = { rows: Record<string, unknown>[]; rowCount: number | null };
type PgClient = {
  query: (sql: string, params?: unknown[]) => Promise<QueryRows>;
  release: () => void;
};

type PgAdmin = {
  query: (sql: string, params?: unknown[]) => Promise<QueryRows>;
  connect: () => Promise<void>;
  end: () => Promise<void>;
};
type PgPool = {
  query: (sql: string, params?: unknown[]) => Promise<QueryRows>;
  connect: () => Promise<PgClient>;
  end: () => Promise<void>;
};

describe("A1 backfill write reporting", () => {
  it("does not report an already-active no-op as an activation or insertion", () => {
    expect(reportInitialGoalWrite("activated_proposed", "activated")).toEqual({
      action: "activated_proposed",
      wrote: true,
    });
    expect(reportInitialGoalWrite("inserted_active_from_prior_v2", "inserted")).toEqual({
      action: "inserted_active_from_prior_v2",
      wrote: true,
    });
    expect(reportInitialGoalWrite("inserted_active_from_profile", "inserted")).toEqual({
      action: "inserted_active_from_profile",
      wrote: true,
    });
    for (const intended of [
      "activated_proposed",
      "inserted_active_from_prior_v2",
      "inserted_active_from_profile",
    ] as const) {
      expect(reportInitialGoalWrite(intended, "already_active")).toEqual({
        action: "already_active_noop",
        wrote: false,
      });
    }
    expect(reportInitialGoalWrite("activated_proposed", "account_deletion_blocked")).toEqual({
      action: "manual_no_action",
      wrote: false,
    });
  });
});

const databaseUrl = process.env.A1_DATABASE_URL;

describe.skipIf(!databaseUrl)("A1 isolated PostgreSQL goal activation", () => {
  let main: PgPool;
  let openIndex: PgPool;
  let admin: PgAdmin | undefined;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("A1_DATABASE_URL is required");
    const pgModule = loadPg() as {
      Pool: new (config: { connectionString: string }) => PgPool;
      Client: new (config: { connectionString: string }) => PgAdmin;
    };
    admin = new pgModule.Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          CREATE ROLE anon NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'a1_nobody') THEN
          CREATE ROLE a1_nobody NOLOGIN;
        END IF;
      END $$;
    `);
    for (const name of ["a1_boundaries", "a1_boundaries_open"]) {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [name]
      );
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.query(`CREATE DATABASE ${name}`);
    }

    const migration = readFileSync(MIGRATION, "utf8");
    const canonicalSql = readFileSync(CANONICAL_MIGRATION, "utf8");
    const foundationSql = readFileSync(FOUNDATION_MIGRATION, "utf8");
    main = new pgModule.Pool({
      connectionString: databaseUrl!.replace(/\/[^/]*$/, "/a1_boundaries"),
    });
    openIndex = new pgModule.Pool({
      connectionString: databaseUrl!.replace(/\/[^/]*$/, "/a1_boundaries_open"),
    });
    for (const pool of [main, openIndex]) {
      await pool.query(FIXTURE_SQL);
      await pool.query(extractDollarFunction(foundationSql, "CREATE OR REPLACE FUNCTION public.v2_coached_goal_cap("));
      await pool.query(extractDollarFunction(foundationSql, "CREATE OR REPLACE FUNCTION public.v2_lock_member_goal_mutation("));
      await pool.query(extractDollarFunction(canonicalSql, "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn("));
      await pool.query(extractDollarFunction(canonicalSql, "CREATE OR REPLACE FUNCTION public.v2_apply_goal_operation("));
      await pool.query(CANONICAL_GRANTS_SQL);
      await pool.query(migration);
      await pool.query(`
        GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, a1_nobody;
        GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
        GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
      `);
    }
    await openIndex.query(readFileSync(THREE_GOAL_MIGRATION, "utf8"));
    const refineSql = extractDollarFunction(canonicalSql, "CREATE OR REPLACE FUNCTION public.v2_refine_goal(");
    await main.query(refineSql);
    await openIndex.query(refineSql);
    const cadenceSql = readFileSync(CADENCE_MIGRATION, "utf8");
    await main.query(cadenceSql);
    await openIndex.query(cadenceSql);
  }, 60000);

  beforeEach(async () => {
    for (const pool of [main, openIndex]) {
      await pool.query(`
        TRUNCATE
          v2_commitment_event,
          v2_commitment_sms_thread_memory,
          v2_win,
          v2_refresh_outbound_intent_snapshot,
          user_accountability_season,
          v2_commitment,
          user_profiles,
          user_identity_version,
          account_deletion_requests,
          sms_inbound_coach_jobs,
          test_unique_victim
        RESTART IDENTITY CASCADE
      `);
    }
  });

  afterAll(async () => {
    await main?.end();
    await openIndex?.end();
    if (admin) {
      for (const name of ["a1_boundaries", "a1_boundaries_open"]) {
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [name]
        );
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      }
      await admin.end();
    }
  });

  it("A. activates the single proposed goal during incomplete onboarding", async () => {
    const user = id("a");
    const identityId = await seedMember(main, user);
    const proposed = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "Morning training",
      behavior: "Train before work",
    });
    const deleted = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "Deleted leftover",
      behavior: "Do not activate this",
      deleted: true,
    });

    const row = await onboard(main, user);

    expect(row.result).toBe("ok");
    expect(row.commitment_id).toBe(proposed);
    expect(row.commitment_was_activated).toBe(true);
    expect(row.activated_event_inserted).toBe(true);
    expect(row.prior_seasons_archived).toBe(0);
    expect(await statusOf(main, proposed)).toBe("active");
    expect(await statusOf(main, deleted)).toBe("proposed");
    expect(await count(main, "v2_commitment_event", user)).toBe(1);
    expect(await count(main, "user_accountability_season", user)).toBe(1);
    const season = await one(main, "SELECT id, status FROM user_accountability_season WHERE commitment_id = $1", [
      proposed,
    ]);
    expect(row.season_id).toBe(season.id);
    expect(season.status).toBe("active");
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    expect(intake.identity_intake_completed_at).toBeTruthy();
    expect(identityId).toBeTruthy();
  });

  it("B. retries a committed completion without a second activation", async () => {
    const user = id("b");
    await seedMember(main, user);
    const proposed = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "First goal",
      behavior: "Walk after dinner",
    });
    const first = await onboard(main, user);
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    const second = await onboard(main, user);

    expect(second.result).toBe("ok");
    expect(second.commitment_id).toBe(first.commitment_id);
    expect(second.season_id).toBe(first.season_id);
    expect(second.commitment_was_activated).toBe(false);
    expect(second.activated_event_inserted).toBe(false);
    expect(second.prior_seasons_archived).toBe(0);
    expect(await count(main, "v2_commitment", user, "status = 'active'")).toBe(1);
    expect(await count(main, "v2_commitment_event", user)).toBe(1);
    expect(await count(main, "user_accountability_season", user)).toBe(1);
    const intakeAfter = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    expect(intakeAfter.identity_intake_completed_at).toEqual(intake.identity_intake_completed_at);
    expect(proposed).toBe(first.commitment_id);

    const concurrentUser = id("b-concurrent");
    await seedMember(main, concurrentUser);
    const concurrentGoal = await seedGoal(main, {
      clerk: concurrentUser,
      status: "proposed",
      title: "Concurrent first goal",
      behavior: "Read ten pages",
    });
    const [left, right] = await Promise.all([
      onboard(main, concurrentUser),
      onboard(main, concurrentUser),
    ]);
    expect([left.result, right.result]).toEqual(["ok", "ok"]);
    expect(left.commitment_id).toBe(concurrentGoal);
    expect(right.commitment_id).toBe(concurrentGoal);
    expect(left.season_id).toBe(right.season_id);
    expect(await count(main, "v2_commitment", concurrentUser, "status = 'active'")).toBe(1);
    expect(await count(main, "v2_commitment_event", concurrentUser)).toBe(1);
    expect(await count(main, "user_accountability_season", concurrentUser)).toBe(1);
  });

  it("C. returns the original activation when that goal is no longer active", async () => {
    for (const status of ["paused", "superseded"] as const) {
      const user = id(`c-${status}`);
      const identityId = await seedMember(main, user, { intake: "2026-01-01T00:00:00Z" });
      const original = await seedGoal(main, {
        clerk: user,
        status,
        title: "Original",
        behavior: "Original behavior",
      });
      const seasonId = await seedSeason(main, user, original, identityId, "completed");
      await seedEvent(main, user, original, `onboarding_activated:${original}`);
      const leftover = await seedGoal(main, {
        clerk: user,
        status: "proposed",
        title: "Leftover",
        behavior: "Not this one",
      });

      const row = await onboard(main, user);
      expect(row.result).toBe("ok");
      expect(row.commitment_id).toBe(original);
      expect(row.season_id).toBe(seasonId);
      expect(row.commitment_was_activated).toBe(false);
      expect(await statusOf(main, leftover)).toBe("proposed");
      expect(await count(main, "v2_commitment_event", user)).toBe(1);
      expect(await count(main, "user_accountability_season", user)).toBe(1);
    }

    const deletedUser = id("c-deleted");
    const deletedIdentity = await seedMember(main, deletedUser, { intake: "2026-01-02T00:00:00Z" });
    const deletedGoal = await seedGoal(main, {
      clerk: deletedUser,
      status: "paused",
      title: "Soft deleted original",
      behavior: "Kept for history",
      deleted: true,
    });
    const deletedSeason = await seedSeason(main, deletedUser, deletedGoal, deletedIdentity);
    await seedEvent(main, deletedUser, deletedGoal, `onboarding_activated:${deletedGoal}`);
    const deletedRow = await onboard(main, deletedUser);
    expect(deletedRow.result).toBe("ok");
    expect(deletedRow.commitment_id).toBe(deletedGoal);
    expect(deletedRow.season_id).toBe(deletedSeason);
    expect(await count(main, "v2_commitment", deletedUser, "status = 'active'")).toBe(0);

    const earliestUser = id("c-earliest");
    const earliestIdentity = await seedMember(main, earliestUser, { intake: "2026-02-01T00:00:00Z" });
    const older = await seedGoal(main, {
      clerk: earliestUser,
      status: "paused",
      title: "Older",
      behavior: "Older behavior",
    });
    const newer = await seedGoal(main, {
      clerk: earliestUser,
      status: "active",
      title: "Newer",
      behavior: "Newer behavior",
    });
    const olderSeason = await seedSeason(main, earliestUser, older, earliestIdentity, "completed");
    await seedSeason(main, earliestUser, newer, earliestIdentity, "completed");
    await seedEvent(main, earliestUser, older, `onboarding_activated:${older}`, "2026-01-01T00:00:00Z");
    await seedEvent(main, earliestUser, newer, `onboarding_activated:${newer}`, "2026-03-01T00:00:00Z");
    const earliest = await onboard(main, earliestUser);
    expect(earliest.result).toBe("ok");
    expect(earliest.commitment_id).toBe(older);
    expect(earliest.season_id).toBe(olderSeason);
    expect(await count(main, "v2_commitment_event", earliestUser)).toBe(2);
  });

  it("D. does not activate a leftover proposed goal after completion", async () => {
    const user = id("d");
    const identityId = await seedMember(main, user, { intake: "2026-04-01T00:00:00Z" });
    const original = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Original active",
      behavior: "Still active",
    });
    const seasonId = await seedSeason(main, user, original, identityId);
    await seedEvent(main, user, original, `onboarding_activated:${original}`);
    const leftover = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "Second idea",
      behavior: "Leave this proposed",
    });

    const row = await onboard(main, user);
    expect(row).toMatchObject({
      result: "ok",
      commitment_id: original,
      season_id: seasonId,
      commitment_was_activated: false,
      activated_event_inserted: false,
      prior_seasons_archived: 0,
    });
    expect(await statusOf(main, leftover)).toBe("proposed");
    expect(await count(main, "v2_commitment_event", user)).toBe(1);
  });

  it("E. keeps a completed member stable when several goals are active", async () => {
    const user = id("e");
    const identityId = await seedMember(openIndex, user, { intake: "2026-05-01T00:00:00Z" });
    const original = await seedGoal(openIndex, {
      clerk: user,
      status: "paused",
      title: "Original",
      behavior: "Original",
    });
    const seasonId = await seedSeason(openIndex, user, original, identityId);
    await seedEvent(openIndex, user, original, `onboarding_activated:${original}`);
    const extraActive = await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Extra",
      behavior: "Extra active",
    });
    const anotherActive = await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Another",
      behavior: "Another active",
    });
    const leftover = await seedGoal(openIndex, {
      clerk: user,
      status: "proposed",
      title: "Proposed",
      behavior: "Stay proposed",
    });

    const row = await onboard(openIndex, user);
    expect(row).toMatchObject({
      result: "ok",
      commitment_id: original,
      season_id: seasonId,
      commitment_was_activated: false,
      activated_event_inserted: false,
      prior_seasons_archived: 0,
    });
    expect(await statusOf(openIndex, extraActive)).toBe("active");
    expect(await statusOf(openIndex, anotherActive)).toBe("active");
    expect(await statusOf(openIndex, leftover)).toBe("proposed");
    expect(await count(openIndex, "v2_commitment_event", user)).toBe(1);
    expect(await count(openIndex, "user_accountability_season", user)).toBe(1);
  });

  it("F. returns conflict when original completion evidence is missing", async () => {
    const missingEvent = id("f-event");
    await seedMember(main, missingEvent, { intake: "2026-06-01T00:00:00Z" });
    const proposed = await seedGoal(main, {
      clerk: missingEvent,
      status: "proposed",
      title: "Do not invent",
      behavior: "Do not invent a record",
    });
    const noEvent = await onboard(main, missingEvent);
    expect(noEvent.result).toBe("conflict");
    expect(await statusOf(main, proposed)).toBe("proposed");
    expect(await count(main, "v2_commitment_event", missingEvent)).toBe(0);
    expect(await count(main, "user_accountability_season", missingEvent)).toBe(0);

    const missingSeason = id("f-season");
    const identityId = await seedMember(main, missingSeason, { intake: "2026-06-02T00:00:00Z" });
    const original = await seedGoal(main, {
      clerk: missingSeason,
      status: "active",
      title: "Event only",
      behavior: "Event without season",
    });
    await seedEvent(main, missingSeason, original, `onboarding_activated:${original}`);
    expect(identityId).toBeTruthy();
    const noSeason = await onboard(main, missingSeason);
    expect(noSeason.result).toBe("conflict");
    expect(await count(main, "user_accountability_season", missingSeason)).toBe(0);
    expect(await count(main, "v2_commitment_event", missingSeason)).toBe(1);
    expect(await statusOf(main, original)).toBe("active");
  });

  it("retries the valid completion when an older onboarding event has no season", async () => {
    const user = id("retry-unmatched");
    const identityId = await seedMember(main, user);
    const older = await seedGoal(main, {
      clerk: user,
      status: "paused",
      title: "Older unmatched",
      behavior: "Older unmatched behavior",
    });
    await seedEvent(main, user, older, `onboarding_activated:${older}`, "2026-01-01T00:00:00Z");
    const current = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Current",
      behavior: "Current behavior",
    });

    const first = await onboard(main, user);
    expect(first.result).toBe("ok");
    expect(first.commitment_id).toBe(current);
    expect(first.commitment_was_activated).toBe(false);
    expect(first.activated_event_inserted).toBe(true);
    const season = await one(main, "SELECT id, status FROM user_accountability_season WHERE commitment_id = $1", [
      current,
    ]);
    expect(first.season_id).toBe(season.id);
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    expect(intake.identity_intake_completed_at).toBeTruthy();
    const eventsBefore = await count(main, "v2_commitment_event", user);
    const seasonsBefore = await count(main, "user_accountability_season", user);

    const retry = await onboard(main, user);
    expect(retry).toMatchObject({
      result: "ok",
      commitment_id: current,
      season_id: season.id,
      commitment_was_activated: false,
      activated_event_inserted: false,
      prior_seasons_archived: 0,
    });
    expect(await count(main, "v2_commitment_event", user)).toBe(eventsBefore);
    expect(await count(main, "user_accountability_season", user)).toBe(seasonsBefore);
    expect(await statusOf(main, older)).toBe("paused");
    expect(await statusOf(main, current)).toBe("active");
    const intakeAfter = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    expect(intakeAfter.identity_intake_completed_at).toEqual(intake.identity_intake_completed_at);
    expect(identityId).toBeTruthy();
  });

  it("uses the earliest valid pair when historical evidence is mixed", async () => {
    const user = id("mixed-evidence");
    const identityId = await seedMember(main, user, { intake: "2026-03-01T00:00:00Z" });
    const unmatchedOld = await seedGoal(main, {
      clerk: user,
      status: "paused",
      title: "Unmatched old",
      behavior: "Unmatched old behavior",
    });
    const original = await seedGoal(main, {
      clerk: user,
      status: "paused",
      title: "Original completion",
      behavior: "Original completion behavior",
    });
    const unmatchedNew = await seedGoal(main, {
      clerk: user,
      status: "completed",
      title: "Unmatched new",
      behavior: "Unmatched new behavior",
    });
    const later = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Later valid",
      behavior: "Later valid behavior",
    });
    await seedEvent(main, user, unmatchedOld, `onboarding_activated:${unmatchedOld}`, "2026-01-01T00:00:00Z");
    const originalSeason = await seedSeason(main, user, original, identityId, "completed");
    await seedEvent(main, user, original, `onboarding_activated:${original}`, "2026-02-01T00:00:00Z");
    await seedSeason(main, user, unmatchedNew, identityId, "completed");
    await seedEvent(main, user, unmatchedNew, `onboarding_activated:${unmatchedNew}:extra`, "2026-04-01T00:00:00Z");
    await seedSeason(main, user, later, identityId, "archived");
    await seedEvent(main, user, later, `onboarding_activated:${later}`, "2026-05-01T00:00:00Z");
    const beforeEvents = await count(main, "v2_commitment_event", user);
    const beforeSeasons = await count(main, "user_accountability_season", user);

    const row = await onboard(main, user);
    expect(row).toMatchObject({
      result: "ok",
      commitment_id: original,
      season_id: originalSeason,
      commitment_was_activated: false,
      activated_event_inserted: false,
      prior_seasons_archived: 0,
    });
    expect(await count(main, "v2_commitment_event", user)).toBe(beforeEvents);
    expect(await count(main, "user_accountability_season", user)).toBe(beforeSeasons);
    expect(await statusOf(main, later)).toBe("active");
    const laterSeason = await one(main, "SELECT status FROM user_accountability_season WHERE commitment_id = $1", [
      later,
    ]);
    expect(laterSeason.status).toBe("archived");
  });

  it("does not treat another member's event or season as completion", async () => {
    const owner = id("cross-owner");
    const other = id("cross-other");
    const ownerIdentity = await seedMember(main, owner, { intake: "2026-07-01T00:00:00Z" });
    const otherIdentity = await seedMember(main, other, { intake: "2026-07-01T00:00:00Z" });
    const ownerGoal = await seedGoal(main, {
      clerk: owner,
      status: "paused",
      title: "Owner goal",
      behavior: "Owner behavior",
    });
    const otherGoal = await seedGoal(main, {
      clerk: other,
      status: "paused",
      title: "Other goal",
      behavior: "Other behavior",
    });
    await seedEvent(main, owner, ownerGoal, `onboarding_activated:${ownerGoal}`);
    await seedSeason(main, other, ownerGoal, otherIdentity, "completed");
    await seedEvent(main, other, otherGoal, `onboarding_activated:${otherGoal}`);
    const otherSeason = await seedSeason(main, other, otherGoal, otherIdentity, "completed");

    const ownerRow = await onboard(main, owner);
    expect(ownerRow.result).toBe("conflict");
    expect(ownerRow.commitment_id).toBeNull();
    expect(await count(main, "v2_commitment_event", owner)).toBe(1);
    expect(await count(main, "user_accountability_season", owner)).toBe(0);

    const otherRow = await onboard(main, other);
    expect(otherRow).toMatchObject({
      result: "ok",
      commitment_id: otherGoal,
      season_id: otherSeason,
      commitment_was_activated: false,
      activated_event_inserted: false,
    });
    expect(await count(main, "v2_commitment_event", other)).toBe(1);
    expect(ownerIdentity).toBeTruthy();

    const caller = id("foreign-commitment");
    const holder = id("foreign-holder");
    const callerIdentity = await seedMember(main, caller, { intake: "2026-08-01T00:00:00Z" });
    await seedMember(main, holder);
    const held = await seedGoal(main, {
      clerk: holder,
      status: "paused",
      title: "Held elsewhere",
      behavior: "Held behavior",
    });
    await seedEvent(main, caller, held, `onboarding_activated:${held}`);
    await seedSeason(main, caller, held, callerIdentity, "completed");
    const eventsBefore = await count(main, "v2_commitment_event", caller);
    const seasonsBefore = await count(main, "user_accountability_season", caller);
    const foreignCommitment = await onboard(main, caller);
    expect(foreignCommitment.result).toBe("conflict");
    expect(foreignCommitment.commitment_id).toBeNull();
    expect(await count(main, "v2_commitment_event", caller)).toBe(eventsBefore);
    expect(await count(main, "user_accountability_season", caller)).toBe(seasonsBefore);
    expect(await statusOf(main, held)).toBe("paused");
  });

  it("rolls back onboarding when the new season does not remain visible", async () => {
    const user = id("atomic");
    const identityId = await seedMember(main, user);
    const proposed = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "Proposed",
      behavior: "Must not stay active",
    });
    const previous = await seedGoal(main, {
      clerk: user,
      status: "paused",
      title: "Previous",
      behavior: "Previous behavior",
    });
    const previousSeason = await seedSeason(main, user, previous, identityId);
    await main.query(`
      CREATE OR REPLACE FUNCTION public.a1_hide_inserted_season()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $hide$
      BEGIN
        DELETE FROM user_accountability_season WHERE id = NEW.id;
        RETURN NULL;
      END;
      $hide$;
      DROP TRIGGER IF EXISTS a1_hide_inserted_season ON user_accountability_season;
      CREATE TRIGGER a1_hide_inserted_season
      AFTER INSERT ON user_accountability_season
      FOR EACH ROW
      EXECUTE FUNCTION public.a1_hide_inserted_season();
    `);
    try {
      await expect(onboard(main, user)).rejects.toThrow(/onboarding_completion_season_missing/);
      expect(await statusOf(main, proposed)).toBe("proposed");
      expect(await count(main, "v2_commitment_event", user)).toBe(0);
      expect(await count(main, "user_accountability_season", user)).toBe(1);
      const kept = await one(main, "SELECT id, status FROM user_accountability_season WHERE id = $1", [
        previousSeason,
      ]);
      expect(kept.status).toBe("active");
      const intake = await one(
        main,
        "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
        [user]
      );
      expect(intake.identity_intake_completed_at).toBeNull();
    } finally {
      await main.query("DROP TRIGGER IF EXISTS a1_hide_inserted_season ON user_accountability_season");
      await main.query("DROP FUNCTION IF EXISTS public.a1_hide_inserted_season()");
    }
  });

  it("G. completes incomplete intake that already has one active goal and no event", async () => {
    const user = id("g");
    await seedMember(main, user);
    const active = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Already active",
      behavior: "Already doing this",
    });
    const row = await onboard(main, user);
    expect(row.result).toBe("ok");
    expect(row.commitment_id).toBe(active);
    expect(row.commitment_was_activated).toBe(false);
    expect(row.activated_event_inserted).toBe(true);
    expect(await count(main, "v2_commitment_event", user)).toBe(1);
    expect(await count(main, "user_accountability_season", user)).toBe(1);
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    expect(intake.identity_intake_completed_at).toBeTruthy();
  });

  it("H. adds the missing season without a second activation event", async () => {
    const user = id("h");
    await seedMember(main, user);
    const active = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Event without season",
      behavior: "Keep going",
    });
    await seedEvent(main, user, active, `onboarding_activated:${active}`);
    const row = await onboard(main, user);
    expect(row.result).toBe("ok");
    expect(row.commitment_id).toBe(active);
    expect(row.commitment_was_activated).toBe(false);
    expect(row.activated_event_inserted).toBe(false);
    expect(await count(main, "v2_commitment_event", user)).toBe(1);
    expect(await count(main, "user_accountability_season", user)).toBe(1);
    const season = await one(main, "SELECT commitment_id FROM user_accountability_season WHERE clerk_user_id = $1", [
      user,
    ]);
    expect(season.commitment_id).toBe(active);
  });

  it("I. finishes onboarding on the active goal and leaves the proposed goal alone", async () => {
    const user = id("i");
    await seedMember(main, user);
    const active = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Active",
      behavior: "Current goal",
    });
    const proposed = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "Later",
      behavior: "Not yet",
    });
    const row = await onboard(main, user);
    expect(row.commitment_id).toBe(active);
    expect(row.commitment_was_activated).toBe(false);
    expect(await statusOf(main, proposed)).toBe("proposed");
    const event = await one(main, "SELECT idempotency_key FROM v2_commitment_event WHERE clerk_user_id = $1", [
      user,
    ]);
    expect(event.idempotency_key).toBe(`onboarding_activated:${active}`);
  });

  it("J. treats multiple proposed or active goals as ambiguous", async () => {
    const proposedUser = id("j-proposed");
    await seedMember(main, proposedUser);
    const first = await seedGoal(main, {
      clerk: proposedUser,
      status: "proposed",
      title: "One",
      behavior: "One goal",
    });
    const second = await seedGoal(main, {
      clerk: proposedUser,
      status: "proposed",
      title: "Two",
      behavior: "Two goals",
    });
    const ambiguous = await onboard(main, proposedUser);
    expect(ambiguous.result).toBe("ambiguous_goals");
    expect(await statusOf(main, first)).toBe("proposed");
    expect(await statusOf(main, second)).toBe("proposed");
    expect(await count(main, "v2_commitment_event", proposedUser)).toBe(0);
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [proposedUser]
    );
    expect(intake.identity_intake_completed_at).toBeNull();

    const mixed = id("j-mixed");
    await seedMember(openIndex, mixed);
    const active = await seedGoal(openIndex, {
      clerk: mixed,
      status: "active",
      title: "Active",
      behavior: "Active goal",
    });
    const extra = await seedGoal(openIndex, {
      clerk: mixed,
      status: "active",
      title: "Extra",
      behavior: "Extra goal",
    });
    const alsoProposed = await seedGoal(openIndex, {
      clerk: mixed,
      status: "proposed",
      title: "Proposed",
      behavior: "Proposed goal",
    });
    const anotherProposed = await seedGoal(openIndex, {
      clerk: mixed,
      status: "proposed",
      title: "Proposed two",
      behavior: "Proposed goal two",
    });
    expect((await onboard(openIndex, mixed)).result).toBe("ambiguous_goals");
    expect(await statusOf(openIndex, active)).toBe("active");
    expect(await statusOf(openIndex, extra)).toBe("active");
    expect(await statusOf(openIndex, alsoProposed)).toBe("proposed");
    expect(await statusOf(openIndex, anotherProposed)).toBe("proposed");

    const manyActive = id("j-active");
    await seedMember(openIndex, manyActive);
    await seedGoal(openIndex, {
      clerk: manyActive,
      status: "active",
      title: "A",
      behavior: "A behavior",
    });
    await seedGoal(openIndex, {
      clerk: manyActive,
      status: "active",
      title: "B",
      behavior: "B behavior",
    });
    expect((await onboard(openIndex, manyActive)).result).toBe("ambiguous_goals");
    expect(await count(openIndex, "v2_commitment_event", manyActive)).toBe(0);

    const empty = id("j-empty");
    await seedMember(main, empty);
    const paused = await seedGoal(main, {
      clerk: empty,
      status: "paused",
      title: "Paused",
      behavior: "Not revived",
    });
    expect((await onboard(main, empty)).result).toBe("no_commitment");
    expect(await statusOf(main, paused)).toBe("paused");

    const onlyDeleted = id("j-deleted");
    await seedMember(main, onlyDeleted);
    const soft = await seedGoal(main, {
      clerk: onlyDeleted,
      status: "proposed",
      title: "Soft",
      behavior: "Soft deleted",
      deleted: true,
    });
    expect((await onboard(main, onlyDeleted)).result).toBe("no_commitment");
    expect(await statusOf(main, soft)).toBe("proposed");
  });

  it("K. blocks every changed mutation for a deletion-requested account", async () => {
    const user = id("k");
    const identityId = await seedMember(main, user);
    const proposed = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "Proposed",
      behavior: "Do not activate",
    });
    const active = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Active",
      behavior: "",
      pending: "commitment_replace",
    });
    await seedSeason(main, user, active, identityId);
    await main.query(
      "INSERT INTO account_deletion_requests (clerk_user_id, idempotency_key) VALUES ($1, $2)",
      [user, `delete-${user}`]
    );
    const beforeGoals = await count(main, "v2_commitment", user);
    const beforeEvents = await count(main, "v2_commitment_event", user);

    expect((await onboard(main, user)).result).toBe("conflict");
    const guided = await one(
      main,
      `SELECT * FROM v2_apply_guided_commitment_replace_mutation($1::uuid, $2, 'Replacement behavior', NULL, now())`,
      [active, user]
    );
    expect(guided.result).toBe("error");
    const season = await one(
      main,
      `SELECT * FROM v2_apply_sms_goal_change_with_season_mutation($1::uuid, $2, 'Replacement behavior', 'new_chapter', NULL, $3, now())`,
      [active, user, `season-${user}`]
    );
    expect(season.result).toBe("error");
    expect(season.warning_code).toBe("account_deletion_blocked");
    const refresh = await refreshOf(main, active, user, `sid-${user}`);
    expect(refresh.result).toBe("error");
    const cutoverRow = await cutover(main, user, "Cutover title", "Cutover behavior");
    expect(cutoverRow.outcome).toBe("account_deletion_blocked");
    const activate = await write(main, "backfill_activate_proposed", user, { commitmentId: proposed });
    expect(activate.outcome).toBe("account_deletion_blocked");
    const inserted = await write(main, "backfill_insert", user, {
      title: "Backfill",
      behavior: "Backfill behavior",
    });
    expect(inserted.outcome).toBe("account_deletion_blocked");
    const repaired = await write(main, "backfill_repair_empty", user, {
      commitmentId: active,
      behavior: "Filled behavior",
    });
    expect(repaired.outcome).toBe("account_deletion_blocked");

    expect(await statusOf(main, proposed)).toBe("proposed");
    expect(await statusOf(main, active)).toBe("active");
    expect(await behaviorOf(main, active)).toBe("");
    expect(await count(main, "v2_commitment", user)).toBe(beforeGoals);
    expect(await count(main, "v2_commitment_event", user)).toBe(beforeEvents);
    expect(await count(main, "v2_refresh_outbound_intent_snapshot", user)).toBe(0);
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    expect(intake.identity_intake_completed_at).toBeNull();
  });

  it("L. preserves cutover fields and the activation event", async () => {
    const user = id("l");
    const row = await cutover(main, user, "Legacy title", "Legacy behavior", "Visible progress");
    expect(row.outcome).toBe("inserted");
    const goal = await one(main, "SELECT * FROM v2_commitment WHERE id = $1", [row.commitment_id]);
    expect(goal).toMatchObject({
      clerk_user_id: user,
      status: "active",
      title: "Legacy title",
      commitment_type: "accountability",
      behavior_statement: "Legacy behavior",
      success_criteria: "Visible progress",
      cadence_kind: "daily",
      tone_preference: null,
      source: "cutover_v1",
      accountability_phase: "active_accountability",
    });
    expect(goal.reachability_window).toEqual({});
    const event = await one(main, "SELECT * FROM v2_commitment_event WHERE commitment_id = $1", [
      row.commitment_id,
    ]);
    expect(event).toMatchObject({
      event_type: "activated",
      source: "cutover_v1",
      idempotency_key: `cutover_commitment_activated:${row.commitment_id}`,
    });
    expect(event.payload_json).toEqual({
      source: "legacy_cutover",
      action: "commitment_created_or_repaired",
    });
    expect(await count(main, "user_accountability_season", user)).toBe(0);
    expect(await count(main, "user_profiles", user)).toBe(0);
  });

  it("M. lets only one concurrent cutover create a goal", async () => {
    const user = id("m");
    const [first, second] = await Promise.all([
      cutover(main, user, "First title", "First behavior"),
      cutover(main, user, "Second title", "Second behavior"),
    ]);
    const outcomes = [first.outcome, second.outcome].sort();
    expect(outcomes).toEqual(["already_active", "inserted"]);
    expect(await count(main, "v2_commitment", user, "status = 'active'")).toBe(1);
    expect(await count(main, "v2_commitment_event", user)).toBe(1);
    const goal = await one(main, "SELECT title, behavior_statement FROM v2_commitment WHERE clerk_user_id = $1", [
      user,
    ]);
    const winnerBehavior = first.outcome === "inserted" ? "First behavior" : "Second behavior";
    expect(goal.behavior_statement).toBe(winnerBehavior);
  });

  it("N. does not let a second repair overwrite a nonempty statement", async () => {
    const user = id("n");
    const active = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Empty",
      behavior: "",
    });
    const [first, second] = await Promise.all([
      cutover(main, user, "Winner title", "Winner behavior"),
      cutover(main, user, "Loser title", "Loser behavior"),
    ]);
    const outcomes = [first.outcome, second.outcome].sort();
    expect(outcomes).toEqual(["already_active", "repaired"]);
    const goal = await one(
      main,
      "SELECT id, title, behavior_statement FROM v2_commitment WHERE id = $1",
      [active]
    );
    const winner = first.outcome === "repaired" ? "Winner" : "Loser";
    expect(goal.title).toBe(`${winner} title`);
    expect(goal.behavior_statement).toBe(`${winner} behavior`);
    expect(await count(main, "v2_commitment_event", user)).toBe(1);

    const repairUser = id("n-repair");
    const repairGoal = await seedGoal(main, {
      clerk: repairUser,
      status: "active",
      title: "Repair",
      behavior: "",
    });
    const [cut, repair] = await Promise.all([
      cutover(main, repairUser, "Cutover title", "Cutover behavior"),
      write(main, "backfill_repair_empty", repairUser, {
        commitmentId: repairGoal,
        behavior: "Repair behavior",
      }),
    ]);
    const stored = await behaviorOf(main, repairGoal);
    expect(["Cutover behavior", "Repair behavior"]).toContain(stored);
    if (stored === "Cutover behavior") {
      expect(cut.outcome).toBe("repaired");
      expect(repair.outcome).toBe("already_filled");
    } else {
      expect(repair.outcome).toBe("repaired");
      expect(cut.outcome).toBe("already_active");
    }
    expect(await count(main, "v2_commitment", repairUser)).toBe(1);
  });

  it("O. activates a proposed backfill goal without onboarding side effects", async () => {
    const user = id("o");
    const proposed = await seedGoal(main, {
      clerk: user,
      status: "proposed",
      title: "Operator proposed",
      behavior: "Operator behavior",
      source: "cutover_backfill_v1",
    });
    const activated = await write(main, "backfill_activate_proposed", user, { commitmentId: proposed });
    expect(activated.outcome).toBe("activated");
    expect(await statusOf(main, proposed)).toBe("active");
    const event = await one(main, "SELECT * FROM v2_commitment_event WHERE commitment_id = $1", [proposed]);
    expect(event).toMatchObject({
      event_type: "activated",
      source: "cutover_backfill_v1",
      idempotency_key: `cutover_backfill_activated:${proposed}`,
    });
    expect(event.payload_json).toEqual({});
    expect(await count(main, "user_profiles", user)).toBe(0);
    expect(await count(main, "user_accountability_season", user)).toBe(0);

    const occupied = id("o-occupied");
    await seedGoal(main, {
      clerk: occupied,
      status: "active",
      title: "Existing",
      behavior: "Existing behavior",
    });
    const waiting = await seedGoal(main, {
      clerk: occupied,
      status: "proposed",
      title: "Waiting",
      behavior: "Waiting behavior",
    });
    const skipped = await write(main, "backfill_activate_proposed", occupied, { commitmentId: waiting });
    expect(skipped.outcome).toBe("already_active");
    expect(await statusOf(main, waiting)).toBe("proposed");
    expect(await count(main, "v2_commitment_event", occupied)).toBe(0);
  });

  it("P. preserves backfill lineage and both events", async () => {
    const user = id("p");
    const prior = await seedGoal(main, {
      clerk: user,
      status: "superseded",
      title: "Prior",
      behavior: "Prior behavior",
    });
    const inserted = await write(main, "backfill_insert", user, {
      title: "Inherited title",
      behavior: "Inherited behavior",
      success: "Inherited progress",
      supersedes: prior,
      evolutionKind: "replace",
      evolutionReason: "cutover_prior_v2_row",
      evolutionNotes: "Copied from the prior row",
    });
    expect(inserted.outcome).toBe("inserted");
    const goal = await one(main, "SELECT * FROM v2_commitment WHERE id = $1", [inserted.commitment_id]);
    expect(goal).toMatchObject({
      clerk_user_id: user,
      status: "active",
      title: "Inherited title",
      commitment_type: "accountability",
      behavior_statement: "Inherited behavior",
      success_criteria: "Inherited progress",
      cadence_kind: "daily",
      source: "cutover_backfill_v1",
      supersedes_commitment_id: prior,
      evolution_kind: "replace",
      evolution_reason_code: "cutover_prior_v2_row",
      evolution_notes: "Copied from the prior row",
      accountability_phase: "active_accountability",
    });
    const events = await main.query(
      "SELECT event_type, source, idempotency_key, payload_json FROM v2_commitment_event WHERE commitment_id = $1 ORDER BY event_type",
      [inserted.commitment_id]
    );
    expect(events.rows).toEqual([
      {
        event_type: "activated",
        source: "cutover_backfill_v1",
        idempotency_key: `cutover_backfill:${inserted.commitment_id}:activated`,
        payload_json: {},
      },
      {
        event_type: "created",
        source: "cutover_backfill_v1",
        idempotency_key: `cutover_backfill:${inserted.commitment_id}:created`,
        payload_json: {},
      },
    ]);
    expect(await count(main, "user_accountability_season", user)).toBe(0);
    expect(await count(main, "user_profiles", user)).toBe(0);
  });

  it("keeps production search_path on guided replace and refresh only", async () => {
    const rows = await main.query(
      `SELECT p.proname, p.proconfig
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'v2_apply_guided_commitment_replace_mutation',
           'v2_apply_refresh_prompted_post_send_bookkeeping_mutation',
           'sob_complete_onboarding_activation',
           'v2_apply_sms_goal_change_with_season_mutation'
         )`
    );
    const config = Object.fromEntries(rows.rows.map((row) => [String(row.proname), row.proconfig]));
    expect(String(config.v2_apply_guided_commitment_replace_mutation)).toContain("search_path=public");
    expect(String(config.v2_apply_refresh_prompted_post_send_bookkeeping_mutation)).toContain(
      "search_path=public"
    );
    expect(config.sob_complete_onboarding_activation).toBeNull();
    expect(config.v2_apply_sms_goal_change_with_season_mutation).toBeNull();
  });

  it("rejects another member's predecessor and accepts a historical one", async () => {
    const user = id("pred");
    const other = id("pred-other");
    const foreign = await seedGoal(main, {
      clerk: other,
      status: "paused",
      title: "Foreign",
      behavior: "Foreign behavior",
    });
    const paused = await seedGoal(main, {
      clerk: user,
      status: "paused",
      title: "Paused prior",
      behavior: "Paused prior behavior",
    });
    const rejected = await write(main, "backfill_insert", user, {
      title: "No foreign",
      behavior: "No foreign behavior",
      supersedes: foreign,
    });
    expect(rejected.outcome).toBe("not_found");
    expect(await count(main, "v2_commitment", user, "status = 'active'")).toBe(0);
    expect(await statusOf(main, foreign)).toBe("paused");

    const missing = await write(main, "backfill_insert", user, {
      title: "Missing prior",
      behavior: "Missing prior behavior",
      supersedes: randomUUID(),
    });
    expect(missing.outcome).toBe("not_found");
    expect(await count(main, "v2_commitment", user, "status = 'active'")).toBe(0);

    const historical = await write(main, "backfill_insert", user, {
      title: "From paused",
      behavior: "From paused behavior",
      supersedes: paused,
    });
    expect(historical.outcome).toBe("inserted");
    const linked = await one(main, "SELECT supersedes_commitment_id FROM v2_commitment WHERE id = $1", [
      historical.commitment_id,
    ]);
    expect(linked.supersedes_commitment_id).toBe(paused);
    expect(await statusOf(main, paused)).toBe("paused");

    const heir = id("pred-heir");
    const deletedPrior = await seedGoal(main, {
      clerk: heir,
      status: "completed",
      title: "Deleted prior",
      behavior: "Deleted prior behavior",
      deleted: true,
    });
    const kept = await write(main, "backfill_insert", heir, {
      title: "From deleted",
      behavior: "From deleted behavior",
      supersedes: deletedPrior,
    });
    expect(kept.outcome).toBe("inserted");
    const deletedLink = await one(main, "SELECT supersedes_commitment_id FROM v2_commitment WHERE id = $1", [
      kept.commitment_id,
    ]);
    expect(deletedLink.supersedes_commitment_id).toBe(deletedPrior);
    expect(await statusOf(main, deletedPrior)).toBe("completed");
  });

  it("Q. keeps initial-goal writes at one while the real canonical writer follows its cap", async () => {
    const indexed = id("q-index");
    const [cut, canonical] = await Promise.all([
      cutover(main, indexed, "Cutover", "Cutover behavior"),
      canonicalCreate(main, indexed, "Canonical", "Canonical behavior"),
    ]);
    expect(await count(main, "v2_commitment", indexed, "status = 'active'")).toBe(1);
    const outcomes = [cut.outcome, canonical];
    expect(outcomes.filter((value) => value === "inserted" || value === "created")).toHaveLength(1);
    expect(outcomes.filter((value) => value === "already_active" || value === "conflict_single_active")).toHaveLength(1);

    const openUser = id("q-open");
    expect(await canonicalCreate(openIndex, openUser, "Canonical first", "Canonical first behavior")).toBe("created");
    const afterCanonical = await cutover(openIndex, openUser, "Cutover second", "Cutover second behavior");
    expect(afterCanonical.outcome).toBe("already_active");
    expect(reportInitialGoalWrite("activated_proposed", String(afterCanonical.outcome)).action).toBe(
      "already_active_noop"
    );
    expect(await count(openIndex, "v2_commitment", openUser, "source = 'cutover_v1'")).toBe(0);
    expect(await count(openIndex, "v2_commitment", openUser, "status = 'active'")).toBe(1);

    const reverse = id("q-reverse");
    const firstCutover = await cutover(openIndex, reverse, "Cutover first", "Cutover first behavior");
    expect(await canonicalCreate(openIndex, reverse, "Canonical second", "Canonical second behavior")).toBe(
      "created"
    );
    expect(reportInitialGoalWrite("inserted_active_from_prior_v2", "inserted")).toEqual({
      action: "inserted_active_from_prior_v2",
      wrote: true,
    });
    expect(reportInitialGoalWrite("inserted_active_from_profile", String(firstCutover.outcome))).toEqual({
      action: "inserted_active_from_profile",
      wrote: true,
    });
    expect(await count(openIndex, "v2_commitment", reverse, "source = 'cutover_v1' AND status = 'active'")).toBe(1);
    expect(await count(openIndex, "v2_commitment", reverse, "source = 'member_goal' AND status = 'active'")).toBe(1);

    const occupied = id("q-occupied");
    await canonicalCreate(openIndex, occupied, "One", "One behavior", "req-cap-1");
    await canonicalCreate(openIndex, occupied, "Two", "Two behavior", "req-cap-2");
    expect(await canonicalCreate(openIndex, occupied, "Three", "Three behavior", "req-cap-3")).toBe("created");
    expect(await canonicalCreate(openIndex, occupied, "Four", "Four behavior", "req-cap-4")).toBe(
      "capacity_reached"
    );
    const refused = await cutover(openIndex, occupied, "Fifth", "Fifth behavior");
    expect(refused.outcome).toBe("ambiguous_active");
    expect(reportInitialGoalWrite("inserted_active_from_prior_v2", String(refused.outcome))).toEqual({
      action: "manual_no_action",
      wrote: false,
    });
    expect(await count(openIndex, "v2_commitment", occupied, "status = 'active'")).toBe(3);

    const replay = id("q-replay");
    expect(await canonicalCreate(main, replay, "Replay", "Replay behavior", "same-request")).toBe("created");
    const [leftReplay, rightReplay] = await Promise.all([
      canonicalCreate(main, replay, "Replay", "Replay behavior", "same-request"),
      canonicalCreate(main, replay, "Replay", "Replay behavior", "same-request"),
    ]);
    expect([leftReplay, rightReplay]).toEqual(["replayed", "replayed"]);
    expect(await count(main, "v2_commitment", replay, "status = 'active'")).toBe(1);

    const both = id("q-both");
    const [winner, loser] = await Promise.all([
      write(openIndex, "backfill_insert", both, { title: "Race one", behavior: "Race one behavior" }),
      write(openIndex, "backfill_insert", both, { title: "Race two", behavior: "Race two behavior" }),
    ]);
    const writeReports = [winner, loser].map((row) =>
      reportInitialGoalWrite("inserted_active_from_prior_v2", String(row.outcome))
    );
    expect(writeReports.filter((row) => row.wrote).map((row) => row.action)).toEqual([
      "inserted_active_from_prior_v2",
    ]);
    expect(writeReports.filter((row) => !row.wrote).map((row) => row.action)).toEqual(["already_active_noop"]);
    expect(await count(openIndex, "v2_commitment", both, "status = 'active'")).toBe(1);

    const onboardingRace = id("q-onboarding");
    await seedMember(main, onboardingRace);
    const proposed = await seedGoal(main, {
      clerk: onboardingRace,
      status: "proposed",
      title: "Proposed",
      behavior: "Proposed behavior",
    });
    const [onboardingResult, canonicalRace] = await Promise.all([
      onboard(main, onboardingRace),
      canonicalCreate(main, onboardingRace, "Canonical", "Canonical behavior"),
    ]);
    expect(await count(main, "v2_commitment", onboardingRace, "status = 'active'")).toBe(1);
    expect(["ok", "conflict"]).toContain(onboardingResult.result);
    expect(["created", "conflict_single_active"]).toContain(canonicalRace);
    if (onboardingResult.result === "ok" && onboardingResult.commitment_id === proposed) {
      expect(await statusOf(main, proposed)).toBe("active");
    } else {
      expect(await statusOf(main, proposed)).toBe("proposed");
    }
  });

  it("R. replays the committed winner for identical replacements", async () => {
    const guidedUser = id("r-guided");
    const oldId = await seedGoal(main, {
      clerk: guidedUser,
      status: "active",
      title: "Guided old",
      behavior: "Old guided behavior",
      pending: "commitment_replace",
    });
    const guidedResults = await Promise.all([
      replaceGuided(main, oldId, guidedUser, "New guided behavior"),
      replaceGuided(main, oldId, guidedUser, "New guided behavior"),
    ]);
    expect(guidedResults.map((row) => row.result).sort()).toEqual(["already_applied", "applied"]);
    expect(new Set(guidedResults.map((row) => row.new_commitment_id)).size).toBe(1);
    expect(await statusOf(main, oldId)).toBe("superseded");
    expect(await count(main, "v2_commitment", guidedUser, "status = 'active'")).toBe(1);

    const seasonUser = id("r-season");
    const identityId = await seedMember(main, seasonUser);
    const seasonOld = await seedGoal(main, {
      clerk: seasonUser,
      status: "active",
      title: "Season old",
      behavior: "Old season behavior",
      pending: "commitment_replace",
    });
    const oldSeason = await seedSeason(main, seasonUser, seasonOld, identityId);
    const seasonResults = await Promise.all([
      replaceSeason(main, seasonOld, seasonUser, "New season behavior", "same-key"),
      replaceSeason(main, seasonOld, seasonUser, "New season behavior", "same-key"),
    ]);
    expect(seasonResults.map((row) => row.result).sort()).toEqual(["already_applied", "applied"]);
    expect(new Set(seasonResults.map((row) => row.new_commitment_id)).size).toBe(1);
    expect(await statusOf(main, seasonOld)).toBe("superseded");
    const oldSeasonRow = await one(main, "SELECT status FROM user_accountability_season WHERE id = $1", [oldSeason]);
    expect(oldSeasonRow.status).toBe("completed");
    expect(await count(main, "user_accountability_season", seasonUser, "status = 'active'")).toBe(1);
    expect(
      await count(
        main,
        "v2_commitment_event",
        seasonUser,
        "idempotency_key = 'sms_goal_season_bundle:same-key'"
      )
    ).toBe(1);
  });

  it("S. does not deadlock onboarding and refresh bookkeeping", async () => {
    const user = id("s");
    await seedMember(main, user);
    const active = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Refresh goal",
      behavior: "Refresh behavior",
    });
    const holder = await main.connect();
    const onboardingClient = await main.connect();
    const refreshClient = await main.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT v2_lock_member_goal_mutation($1)", [user]);
      const pending = Promise.all([
        onboardingClient.query("SELECT * FROM sob_complete_onboarding_activation($1)", [user]),
        refreshClient.query(
          `SELECT * FROM v2_apply_refresh_prompted_post_send_bookkeeping_mutation(
             $1::uuid, $2, 'SM-deadlock', 'identity', 'identity_first', 'preview',
             '{"session_id":"sess-deadlock"}'::jsonb, NULL, NULL, now()
           )`,
          [active, user]
        ),
      ]);
      await holder.query("SELECT pg_sleep(0.4)");
      await holder.query("COMMIT");
      const [onboardingResult, refreshResult] = await pending;
      expect(onboardingResult.rows[0]?.result).toBe("ok");
      expect(refreshResult.rows[0]?.result).toBe("applied");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      onboardingClient.release();
      refreshClient.release();
    }
    expect(await count(main, "v2_refresh_outbound_intent_snapshot", user)).toBe(1);
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at, identity_refresh_last_prompted_at FROM user_profiles WHERE clerk_user_id = $1",
      [user]
    );
    expect(intake.identity_intake_completed_at).toBeTruthy();
    expect(intake.identity_refresh_last_prompted_at).toBeTruthy();
  });

  it("T. still replaces one goal and opens the next season", async () => {
    const guidedUser = id("t-guided");
    const oldId = await seedGoal(main, {
      clerk: guidedUser,
      status: "active",
      title: "Keep the title",
      behavior: "Old behavior",
      pending: "commitment_replace",
      success: "Same progress",
    });
    const guided = await replaceGuided(main, oldId, guidedUser, "New behavior");
    expect(guided.result).toBe("applied");
    expect(await statusOf(main, oldId)).toBe("superseded");
    const created = await one(main, "SELECT * FROM v2_commitment WHERE id = $1", [guided.new_commitment_id]);
    expect(created).toMatchObject({
      status: "active",
      title: "Keep the title",
      behavior_statement: "New behavior",
      success_criteria: "Same progress",
      source: "guided_resolution_v2",
      supersedes_commitment_id: oldId,
      evolution_kind: "replace",
      evolution_reason_code: "guided_resolution_new",
    });
    expect(await count(main, "v2_commitment_event", guidedUser)).toBe(2);

    const seasonUser = id("t-season");
    const identityId = await seedMember(main, seasonUser);
    const seasonOld = await seedGoal(main, {
      clerk: seasonUser,
      status: "active",
      title: "Season title",
      behavior: "Season behavior",
      pending: "commitment_replace",
    });
    await seedSeason(main, seasonUser, seasonOld, identityId);
    const season = await replaceSeason(main, seasonOld, seasonUser, "Next chapter behavior", "fresh-key");
    expect(season.result).toBe("applied");
    expect(season.season_transition_action).toBe("new_chapter");
    expect(season.idempotent_replay).toBe(false);
    expect(await count(main, "user_accountability_season", seasonUser, "status = 'active'")).toBe(1);
    expect(await count(main, "user_accountability_season", seasonUser, "status = 'completed'")).toBe(1);
    const replay = await replaceSeason(main, seasonOld, seasonUser, "Next chapter behavior", "fresh-key");
    expect(replay.result).toBe("already_applied");
    expect(replay.new_commitment_id).toBe(season.new_commitment_id);
    expect(await count(main, "v2_commitment", seasonUser, "status = 'active'")).toBe(1);
  });

  it("U. rolls back activation and replacement when the transaction fails", async () => {
    const rollbackUser = id("u-rollback");
    await seedMember(main, rollbackUser);
    const proposed = await seedGoal(main, {
      clerk: rollbackUser,
      status: "proposed",
      title: "Rollback",
      behavior: "Rollback behavior",
    });
    const client = await main.connect();
    try {
      await client.query("BEGIN");
      const row = await client.query("SELECT * FROM sob_complete_onboarding_activation($1)", [rollbackUser]);
      expect(row.rows[0]?.result).toBe("ok");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await statusOf(main, proposed)).toBe("proposed");
    expect(await count(main, "v2_commitment_event", rollbackUser)).toBe(0);
    expect(await count(main, "user_accountability_season", rollbackUser)).toBe(0);
    const intake = await one(
      main,
      "SELECT identity_intake_completed_at FROM user_profiles WHERE clerk_user_id = $1",
      [rollbackUser]
    );
    expect(intake.identity_intake_completed_at).toBeNull();

    const missing = id("u-missing");
    const missingGoal = await seedGoal(main, {
      clerk: missing,
      status: "active",
      title: "No identity",
      behavior: "No identity behavior",
      pending: "commitment_replace",
    });
    await expect(
      replaceSeason(main, missingGoal, missing, "Should roll back", "missing-identity")
    ).rejects.toThrow(/missing_identity/);
    expect(await statusOf(main, missingGoal)).toBe("active");
    expect(await count(main, "v2_commitment", missing)).toBe(1);
    expect(await count(main, "v2_commitment_event", missing)).toBe(0);

    const raced = id("u-race");
    await seedMember(main, raced);
    const racedProposed = await seedGoal(main, {
      clerk: raced,
      status: "proposed",
      title: "Raced",
      behavior: "Raced behavior",
    });
    const writer = await main.connect();
    const completer = await main.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(
        `INSERT INTO v2_commitment (
           clerk_user_id, status, title, commitment_type, behavior_statement, source
         ) VALUES ($1, 'active', 'Winner', 'accountability', 'Winner behavior', 'manual')`,
        [raced]
      );
      const completion = completer.query("SELECT * FROM sob_complete_onboarding_activation($1)", [raced]);
      const started = Date.now();
      let waiting = false;
      while (Date.now() - started < 5000) {
        const locks = await main.query(
          `SELECT count(*)::integer AS n
           FROM pg_stat_activity
           WHERE state = 'active'
             AND query ILIKE '%sob_complete_onboarding_activation%'
             AND wait_event_type IS NOT NULL`
        );
        if (Number(locks.rows[0]?.n ?? 0) > 0) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(true);
      await writer.query("COMMIT");
      const completed = await completion;
      expect(completed.rows[0]?.result).toBe("conflict");
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      writer.release();
      completer.release();
    }
    expect(await statusOf(main, racedProposed)).toBe("proposed");
    expect(await count(main, "v2_commitment", raced, "status = 'active'")).toBe(1);
    expect(await count(main, "v2_commitment_event", raced)).toBe(0);

    const other = id("u-other");
    await seedMember(main, other);
    const otherGoal = await seedGoal(main, {
      clerk: other,
      status: "proposed",
      title: "force-other-unique",
      behavior: "Other violation",
    });
    await main.query(`
      CREATE OR REPLACE FUNCTION test_force_other_unique()
      RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.status = 'active' AND NEW.title = 'force-other-unique' THEN
          INSERT INTO test_unique_victim (id) VALUES (1);
          INSERT INTO test_unique_victim (id) VALUES (1);
        END IF;
        RETURN NEW;
      END;
      $fn$;
      DROP TRIGGER IF EXISTS test_force_other_unique_trg ON v2_commitment;
      CREATE TRIGGER test_force_other_unique_trg
      BEFORE UPDATE ON v2_commitment
      FOR EACH ROW EXECUTE FUNCTION test_force_other_unique();
    `);
    try {
      await expect(onboard(main, other)).rejects.toThrow(/test_unique_victim/);
      expect(await statusOf(main, otherGoal)).toBe("proposed");
      expect(await count(main, "v2_commitment_event", other)).toBe(0);
    } finally {
      await main.query("DROP TRIGGER IF EXISTS test_force_other_unique_trg ON v2_commitment");
    }
  });

  it("V. rejects a mutation aimed at another member", async () => {
    const owner = id("v-owner");
    const intruder = id("v-intruder");
    await seedMember(main, intruder);
    const proposed = await seedGoal(main, {
      clerk: owner,
      status: "proposed",
      title: "Owner proposed",
      behavior: "Owner behavior",
    });
    const active = await seedGoal(main, {
      clerk: owner,
      status: "active",
      title: "Owner active",
      behavior: "Owner active behavior",
      pending: "commitment_replace",
    });
    expect((await write(main, "backfill_activate_proposed", intruder, { commitmentId: proposed })).outcome).toBe(
      "not_found"
    );
    expect(
      (await write(main, "backfill_repair_empty", intruder, { commitmentId: active, behavior: "Stolen" })).outcome
    ).toBe("not_found");
    const guided = await replaceGuided(main, active, intruder, "Stolen behavior");
    expect(guided.result).toBe("not_found");
    const season = await replaceSeason(main, active, intruder, "Stolen season", "stolen-key");
    expect(season.result).toBe("error");
    expect(season.warning_code).toBe("commitment_not_active");
    const refresh = await refreshOf(main, active, intruder, "stolen-sid");
    expect(refresh.result).toBe("not_found");
    await cutover(main, intruder, "Intruder title", "Intruder behavior");
    expect(await statusOf(main, proposed)).toBe("proposed");
    expect(await statusOf(main, active)).toBe("active");
    expect(await behaviorOf(main, active)).toBe("Owner active behavior");
    expect(await count(main, "v2_commitment", owner)).toBe(2);
    expect(await count(main, "v2_commitment", intruder)).toBe(1);
  });

  it("W. allows only the service role to execute the new function", async () => {
    const user = id("w");
    const client = await main.connect();
    try {
      for (const role of ["anon", "authenticated", "a1_nobody"]) {
        await client.query("BEGIN");
        await client.query(`SET LOCAL ROLE ${role}`);
        await expect(
          client.query(
            `SELECT * FROM v2_write_initial_cutover_goal(
               'cutover_establish', $1, NULL, 'Title', 'Behavior', NULL, NULL, NULL, NULL, NULL
             )`,
            [user]
          )
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("ROLLBACK");
      }
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE anon");
      await expect(
        client.query("SELECT * FROM sob_complete_onboarding_activation($1)", [user])
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE service_role");
      const allowed = await client.query(
        `SELECT * FROM v2_write_initial_cutover_goal(
           'cutover_establish', $1, NULL, 'Service title', 'Service behavior', NULL, NULL, NULL, NULL, NULL
         )`,
        [user]
      );
      expect(allowed.rows[0]?.outcome).toBe("inserted");
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    expect(await count(main, "v2_commitment", user)).toBe(0);
  });

  it("C1 keeps a single active goal while the commitment index is present", async () => {
    const user = id("c1-index");
    const identityId = await seedMember(main, user);
    const goalId = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Guitar",
      behavior: "Practice guitar for twenty minutes",
    });
    const seasonId = await seedSeason(main, user, goalId, identityId);
    const second = await applyGoal(main, user, "create_active", randomUUID(), {
      behavior: "Run three mornings a week",
      title: "Run",
    });
    expect(second.outcome).toBe("conflict_single_active");
    expect(await count(main, "v2_commitment", user, "status = 'active'")).toBe(1);
    expect(await statusOf(main, goalId)).toBe("active");
    expect(await count(main, "user_accountability_season", user, "status = 'active'")).toBe(1);
    expect(await statusOfSeason(main, seasonId)).toBe("active");
  });

  it("C1 allows two and three active goals only after the commitment index is removed", async () => {
    const user = id("c1-open");
    const identityId = await seedMember(openIndex, user);
    const first = await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Guitar",
      behavior: "Practice guitar for twenty minutes",
    });
    const seasonId = await seedSeason(openIndex, user, first, identityId);
    expect(
      await applyGoal(openIndex, user, "create_active", randomUUID(), {
        behavior: "Run three mornings a week",
        title: "Run",
      })
    ).toMatchObject({ outcome: "created" });
    expect(
      await applyGoal(openIndex, user, "create_active", randomUUID(), {
        behavior: "Read ten pages at night",
        title: "Read",
      })
    ).toMatchObject({ outcome: "created" });
    expect(
      await applyGoal(openIndex, user, "create_active", randomUUID(), {
        behavior: "A fourth coached goal",
        title: "Fourth",
      })
    ).toMatchObject({ outcome: "capacity_reached" });
    expect(await count(openIndex, "v2_commitment", user, "status = 'active'")).toBe(3);
    expect(await count(openIndex, "user_accountability_season", user, "status = 'active'")).toBe(1);
    expect(await statusOfSeason(openIndex, seasonId)).toBe("active");
    const seasonIndex = await openIndex.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'uq_user_accountability_season_one_active_per_user'`
    );
    expect(seasonIndex.rowCount).toBe(1);
  });

  it("C1 lets one of two concurrent additions win when two goals are already active", async () => {
    const user = id("c1-race-two");
    await seedMember(openIndex, user);
    await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "One",
      behavior: "Practice guitar for twenty minutes",
    });
    await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Two",
      behavior: "Run three mornings a week",
    });
    const [left, right] = await Promise.all([
      applyGoal(openIndex, user, "create_active", randomUUID(), {
        behavior: "Read ten pages at night",
        title: "Read",
      }),
      applyGoal(openIndex, user, "create_active", randomUUID(), {
        behavior: "Stretch for ten minutes",
        title: "Stretch",
      }),
    ]);
    expect([left.outcome, right.outcome].sort()).toEqual(["capacity_reached", "created"]);
    expect(await count(openIndex, "v2_commitment", user, "status = 'active'")).toBe(3);
  });

  it("C1 rejects concurrent additions once three goals are active", async () => {
    const user = id("c1-race-cap");
    await seedMember(openIndex, user);
    for (const title of ["One", "Two", "Three"]) {
      await seedGoal(openIndex, {
        clerk: user,
        status: "active",
        title,
        behavior: `${title} agreed action for this week`,
      });
    }
    const [left, right] = await Promise.all([
      applyGoal(openIndex, user, "create_active", randomUUID(), {
        behavior: "Fourth action from the left",
        title: "Left",
      }),
      applyGoal(openIndex, user, "create_active", randomUUID(), {
        behavior: "Fourth action from the right",
        title: "Right",
      }),
    ]);
    expect(left.outcome).toBe("capacity_reached");
    expect(right.outcome).toBe("capacity_reached");
    expect(await count(openIndex, "v2_commitment", user, "status = 'active'")).toBe(3);
  });

  it("C1 reactivation uses the same cap and replacement pauses only the chosen goal", async () => {
    const user = id("c1-replace");
    await seedMember(openIndex, user);
    const saved = await seedGoal(openIndex, {
      clerk: user,
      status: "paused",
      title: "Saved",
      behavior: "Return to the saved guitar practice",
    });
    const chosen = await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Chosen",
      behavior: "Practice guitar for twenty minutes",
    });
    const kept = await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Kept",
      behavior: "Run three mornings a week",
    });
    const other = await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Other",
      behavior: "Read ten pages at night",
    });
    await openIndex.query(
      `INSERT INTO v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, $2, 'Practiced')`,
      [user, chosen]
    );
    const blocked = await applyLiveGoal(openIndex, user, "reactivate", randomUUID(), saved);
    expect(blocked.outcome).toBe("capacity_reached");
    expect(await statusOf(openIndex, saved)).toBe("paused");

    const replaced = await applyLiveGoal(openIndex, user, "replace", randomUUID(), chosen, {
      behavior: "Practice guitar for thirty minutes",
      title: "Guitar",
    });
    expect(replaced.outcome).toBe("replaced");
    expect(await statusOf(openIndex, chosen)).toBe("paused");
    expect(await statusOf(openIndex, kept)).toBe("active");
    expect(await statusOf(openIndex, other)).toBe("active");
    expect(await behaviorOf(openIndex, kept)).toBe("Run three mornings a week");
    expect(await count(openIndex, "v2_commitment", user, "status = 'active'")).toBe(3);
    const wins = await openIndex.query(`SELECT count(*)::integer AS n FROM v2_win WHERE commitment_id = $1`, [
      chosen,
    ]);
    expect(wins.rows[0]?.n).toBe(1);

    const paused = await applyLiveGoal(openIndex, user, "pause", randomUUID(), other);
    expect(paused.outcome).toBe("paused");
    const reactivated = await applyLiveGoal(openIndex, user, "reactivate", randomUUID(), saved);
    expect(reactivated.outcome).toBe("reactivated");
    expect(await statusOf(openIndex, saved)).toBe("active");
    expect(await statusOf(openIndex, kept)).toBe("active");
  });

  it("C1 replaces one goal for a single-goal member and replays without a duplicate", async () => {
    const user = id("c1-single");
    const identityId = await seedMember(main, user);
    const goalId = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Guitar",
      behavior: "Practice guitar for twenty minutes",
      pending: "commitment_replace",
    });
    const seasonId = await seedSeason(main, user, goalId, identityId);
    await main.query(
      `INSERT INTO v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, $2, 'Practiced')`,
      [user, goalId]
    );
    const requestId = randomUUID();
    const expectedUpdatedAt = String(
      (await one(main, "SELECT updated_at::text AS updated_at FROM v2_commitment WHERE id = $1", [goalId]))
        .updated_at
    );
    const first = await applyGoal(main, user, "replace", requestId, {
      commitmentId: goalId,
      expectedUpdatedAt,
      behavior: "Practice guitar for thirty minutes",
      title: "Guitar",
    });
    expect(first.outcome).toBe("replaced");
    const replay = await applyGoal(main, user, "replace", requestId, {
      commitmentId: goalId,
      expectedUpdatedAt,
      behavior: "Practice guitar for thirty minutes",
      title: "Guitar",
    });
    expect(replay.outcome).toBe("replayed");
    expect(replay.result_incoming_commitment_id).toBe(first.result_incoming_commitment_id);
    expect(await statusOf(main, goalId)).toBe("paused");
    expect(await count(main, "v2_commitment", user, "status = 'active'")).toBe(1);
    expect(await count(main, "v2_commitment", user)).toBe(2);
    expect(await statusOfSeason(main, seasonId)).toBe("active");
    const wins = await main.query(`SELECT count(*)::integer AS n FROM v2_win WHERE commitment_id = $1`, [goalId]);
    expect(wins.rows[0]?.n).toBe(1);
    const removed = await applyLiveGoal(main, user, "soft_delete", randomUUID(), goalId);
    expect(removed.outcome).toBe("deleted");
    const winsAfter = await main.query(`SELECT count(*)::integer AS n FROM v2_win WHERE commitment_id = $1`, [
      goalId,
    ]);
    expect(winsAfter.rows[0]?.n).toBe(1);
  });

  it("C1 leaves the original goal and its win when a replacement is stale", async () => {
    const user = id("c1-stale");
    await seedMember(main, user);
    const goalId = await seedGoal(main, {
      clerk: user,
      status: "active",
      title: "Guitar",
      behavior: "Practice guitar for twenty minutes",
      pending: "commitment_replace",
    });
    await main.query(
      `INSERT INTO v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, $2, 'Practiced')`,
      [user, goalId]
    );
    const failed = await applyGoal(main, user, "replace", randomUUID(), {
      commitmentId: goalId,
      expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
      behavior: "Practice guitar for thirty minutes",
      title: "Guitar",
    });
    expect(failed.outcome).toBe("conflict_stale");
    expect(await statusOf(main, goalId)).toBe("active");
    expect(await behaviorOf(main, goalId)).toBe("Practice guitar for twenty minutes");
    const pending = await one(main, "SELECT pending_resolution_kind FROM v2_commitment WHERE id = $1", [goalId]);
    expect(pending.pending_resolution_kind).toBe("commitment_replace");
    expect(await count(main, "v2_commitment", user)).toBe(1);
    const wins = await main.query(`SELECT count(*)::integer AS n FROM v2_win WHERE commitment_id = $1`, [goalId]);
    expect(wins.rows[0]?.n).toBe(1);
  });

  it("C1 refuses another member's goal and a deletion-blocked member", async () => {
    const owner = id("c1-owner");
    const stranger = id("c1-stranger");
    await seedMember(main, owner);
    await seedMember(main, stranger);
    const goalId = await seedGoal(main, {
      clerk: owner,
      status: "active",
      title: "Guitar",
      behavior: "Practice guitar for twenty minutes",
    });
    const stolen = await applyGoal(main, stranger, "pause", randomUUID(), {
      commitmentId: goalId,
      expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    expect(stolen.outcome).toBe("not_found");
    expect(await statusOf(main, goalId)).toBe("active");

    const blocked = id("c1-blocked");
    await seedMember(main, blocked);
    await main.query(
      `INSERT INTO account_deletion_requests (clerk_user_id, idempotency_key) VALUES ($1, $2)`,
      [blocked, randomUUID()]
    );
    const denied = await applyGoal(main, blocked, "create_active", randomUUID(), {
      behavior: "Practice guitar for twenty minutes",
      title: "Guitar",
    });
    expect(denied.outcome).toBe("account_deletion_blocked");
    expect(await count(main, "v2_commitment", blocked)).toBe(0);
  });

  it("C1 leaves the legacy activation RPCs installed and the season index in place", async () => {
    const names = await main.query(
      `SELECT proname FROM pg_proc
       WHERE proname IN (
         'v2_apply_goal_operation',
         'v2_apply_sms_goal_change_with_season_mutation',
         'v2_apply_guided_commitment_replace_mutation',
         'sob_complete_onboarding_activation',
         'v2_write_initial_cutover_goal',
         'v2_apply_refresh_prompted_post_send_bookkeeping_mutation'
       )`
    );
    expect(names.rows.map((row) => row.proname).sort()).toEqual([
      "sob_complete_onboarding_activation",
      "v2_apply_goal_operation",
      "v2_apply_guided_commitment_replace_mutation",
      "v2_apply_refresh_prompted_post_send_bookkeeping_mutation",
      "v2_apply_sms_goal_change_with_season_mutation",
      "v2_write_initial_cutover_goal",
    ]);
    const indexes = await main.query(
      `SELECT indexname FROM pg_indexes
       WHERE indexname IN (
         'uq_v2_commitment_one_active_per_user',
         'uq_user_accountability_season_one_active_per_user'
       )`
    );
    expect(indexes.rows.map((row) => row.indexname).sort()).toEqual([
      "uq_user_accountability_season_one_active_per_user",
      "uq_v2_commitment_one_active_per_user",
    ]);
  });

  it("C1 migration retires the legacy RPCs and leaves the canonical writer and season index", async () => {
    const before = await functionCatalog(main);
    const after = await functionCatalog(openIndex);
    const retired = [
      "v2_apply_guided_commitment_replace_mutation",
      "v2_apply_sms_goal_change_with_season_mutation",
    ];
    for (const name of retired) {
      const prior = before.find((row) => row.proname === name);
      const next = after.find((row) => row.proname === name);
      expect(prior).toBeTruthy();
      expect(next?.args).toBe(prior?.args);
      expect(next?.owner).toBe(prior?.owner);
      expect(next?.acl).toBe(prior?.acl);
      expect(next?.def).not.toBe(prior?.def);
      expect(next?.body).toContain("legacy_goal_activation_retired");
      console.info(`[c1-migration-hash] ${name} ${next?.def}`);
    }
    const unchanged = [
      "v2_apply_goal_operation",
      "v2_coached_goal_cap",
      "v2_lock_member_goal_mutation",
      "v2_hold_inbound_member_turn",
      "sob_complete_onboarding_activation",
      "v2_write_initial_cutover_goal",
      "v2_apply_refresh_prompted_post_send_bookkeeping_mutation",
      "sms_account_deletion_member_blocked",
    ];
    for (const name of unchanged) {
      const prior = before.find((row) => row.proname === name);
      const next = after.find((row) => row.proname === name);
      expect(prior?.def, name).toBeTruthy();
      expect(next?.def, name).toBe(prior?.def);
      expect(next?.args, name).toBe(prior?.args);
      expect(next?.owner, name).toBe(prior?.owner);
      expect(next?.acl, name).toBe(prior?.acl);
    }

    const openIndexes = await openIndex.query(
      `SELECT indexname FROM pg_indexes
       WHERE indexname IN (
         'uq_v2_commitment_one_active_per_user',
         'uq_user_accountability_season_one_active_per_user'
       )`
    );
    expect(openIndexes.rows.map((row) => row.indexname)).toEqual([
      "uq_user_accountability_season_one_active_per_user",
    ]);

    const user = id("c1-retired");
    const identityId = await seedMember(openIndex, user);
    const goalId = await seedGoal(openIndex, {
      clerk: user,
      status: "active",
      title: "Guitar",
      behavior: "Practice guitar for twenty minutes",
      pending: "commitment_replace",
    });
    const seasonId = await seedSeason(openIndex, user, goalId, identityId);
    await seedEvent(openIndex, user, goalId, `kept:${goalId}`);
    await openIndex.query(
      `INSERT INTO v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, $2, 'Practiced')`,
      [user, goalId]
    );
    const beforeCounts = {
      goals: await count(openIndex, "v2_commitment", user),
      active: await count(openIndex, "v2_commitment", user, "status = 'active'"),
      seasons: await count(openIndex, "user_accountability_season", user),
      events: await count(openIndex, "v2_commitment_event", user),
      wins: Number(
        (
          await one(openIndex, "SELECT count(*)::integer AS n FROM v2_win WHERE commitment_id = $1", [goalId])
        ).n
      ),
    };

    await expect(replaceGuided(openIndex, goalId, user, "A retired guided replacement")).rejects.toMatchObject({
      code: "0A000",
      message: "legacy_goal_activation_retired",
    });
    await expect(
      replaceSeason(openIndex, goalId, user, "A retired season replacement", "retired-key")
    ).rejects.toMatchObject({
      code: "0A000",
      message: "legacy_goal_activation_retired",
    });

    expect(await statusOf(openIndex, goalId)).toBe("active");
    expect(await behaviorOf(openIndex, goalId)).toBe("Practice guitar for twenty minutes");
    expect(await statusOfSeason(openIndex, seasonId)).toBe("active");
    expect(await count(openIndex, "v2_commitment", user)).toBe(beforeCounts.goals);
    expect(await count(openIndex, "v2_commitment", user, "status = 'active'")).toBe(beforeCounts.active);
    expect(await count(openIndex, "user_accountability_season", user)).toBe(beforeCounts.seasons);
    expect(await count(openIndex, "v2_commitment_event", user)).toBe(beforeCounts.events);
    expect(
      Number((await one(openIndex, "SELECT count(*)::integer AS n FROM v2_win WHERE commitment_id = $1", [goalId])).n)
    ).toBe(beforeCounts.wins);
    const pending = await one(openIndex, "SELECT pending_resolution_kind FROM v2_commitment WHERE id = $1", [goalId]);
    expect(pending.pending_resolution_kind).toBe("commitment_replace");
  });

  it("C1 migration still lets onboarding establish one initial goal", async () => {
    const user = id("c1-onboard");
    await seedMember(openIndex, user);
    const proposed = await seedGoal(openIndex, {
      clerk: user,
      status: "proposed",
      title: "Morning training",
      behavior: "Train before work",
    });
    const row = await onboard(openIndex, user);
    expect(row.result).toBe("ok");
    expect(row.commitment_id).toBe(proposed);
    expect(await statusOf(openIndex, proposed)).toBe("active");
    expect(await count(openIndex, "v2_commitment", user, "status = 'active'")).toBe(1);
    expect(await count(openIndex, "user_accountability_season", user, "status = 'active'")).toBe(1);
  });
});

const FIXTURE_SQL = `
CREATE TABLE account_deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  idempotency_key text NOT NULL
);

CREATE FUNCTION public.sms_account_deletion_member_blocked(p_clerk_user_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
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
AS $lock$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
BEGIN
  IF v_clerk = '' THEN
    RETURN 'invalid_clerk';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtext('v2_member_goal_mutation'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
  END IF;
  RETURN 'ok';
END;
$lock$;

CREATE TABLE user_identity_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  identity_anchor_text text NOT NULL DEFAULT ''
);

CREATE TABLE user_profiles (
  clerk_user_id text PRIMARY KEY,
  preferred_name text,
  active_identity_version_id uuid REFERENCES user_identity_version (id),
  identity_intake_completed_at timestamptz,
  identity_refresh_last_prompted_at timestamptz
);

CREATE TABLE v2_commitment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  status text NOT NULL,
  title text NOT NULL,
  commitment_type text NOT NULL,
  behavior_statement text NOT NULL,
  success_criteria text,
  cadence_kind text NOT NULL DEFAULT 'daily',
  tone_preference text,
  reachability_window jsonb NOT NULL DEFAULT '{}'::jsonb,
  source text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  supersedes_commitment_id uuid,
  evolution_kind text,
  evolution_reason_code text,
  evolution_notes text,
  pending_resolution_kind text,
  pending_resolution_created_at timestamptz,
  pending_resolution_expires_at timestamptz,
  pending_resolution_payload jsonb,
  member_deleted_at timestamptz,
  refresh_session jsonb,
  commitment_refresh_last_prompted_at timestamptz,
  accountability_phase text NOT NULL DEFAULT 'active_accountability',
  reactivation_entered_at timestamptz,
  reactivation_last_sent_at timestamptz,
  reactivation_entry_reason_code text,
  adaptive_proposal_text text,
  adaptive_proposal_expires_at timestamptz,
  adaptive_ask_text text,
  adaptive_ask_expires_at timestamptz,
  blocker_capture_expires_at timestamptz,
  CONSTRAINT v2_commitment_status_chk CHECK (
    status IN ('proposed', 'active', 'paused', 'completed', 'abandoned', 'superseded')
  ),
  CONSTRAINT v2_commitment_member_deleted_not_active_chk CHECK (
    member_deleted_at IS NULL OR status <> 'active'
  ),
  CONSTRAINT v2_commitment_supersedes_commitment_id_fkey
    FOREIGN KEY (supersedes_commitment_id) REFERENCES v2_commitment (id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX uq_v2_commitment_one_active_per_user
  ON v2_commitment (clerk_user_id) WHERE status = 'active';

CREATE TABLE v2_commitment_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commitment_id uuid NOT NULL REFERENCES v2_commitment (id) ON DELETE CASCADE,
  clerk_user_id text NOT NULL,
  event_type text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_v2_commitment_event_idempotency_key
  ON v2_commitment_event (idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE user_accountability_season (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  commitment_id uuid NOT NULL REFERENCES v2_commitment (id) ON DELETE CASCADE,
  identity_version_id uuid NOT NULL REFERENCES user_identity_version (id),
  season_name text NOT NULL,
  identity_snapshot jsonb NOT NULL,
  goal_snapshot jsonb NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  CONSTRAINT user_accountability_season_status_chk CHECK (
    status IN ('active', 'completed', 'archived')
  ),
  CONSTRAINT user_accountability_season_commitment_id_uniq UNIQUE (commitment_id)
);

CREATE UNIQUE INDEX uq_user_accountability_season_one_active_per_user
  ON user_accountability_season (clerk_user_id) WHERE status = 'active';

CREATE TABLE v2_refresh_outbound_intent_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commitment_id uuid NOT NULL REFERENCES v2_commitment (id) ON DELETE CASCADE,
  clerk_user_id text NOT NULL,
  message_sid text NOT NULL,
  refresh_session_id text NOT NULL,
  refresh_step text NOT NULL,
  prompt_kind text NOT NULL,
  body_preview text NOT NULL DEFAULT '',
  intended_next_refresh_session jsonb NOT NULL,
  expected_session_id text,
  expected_updated_at timestamptz,
  source_wrapped_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX v2_refresh_outbound_intent_snapshot_key_idx
  ON v2_refresh_outbound_intent_snapshot (commitment_id, refresh_session_id, refresh_step, message_sid);

CREATE TABLE v2_commitment_sms_thread_memory (
  commitment_id uuid NOT NULL,
  clerk_user_id text NOT NULL,
  open_question_pending boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE v2_win (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  commitment_id uuid,
  status text NOT NULL DEFAULT 'active',
  win_text text NOT NULL
);

CREATE TABLE test_unique_victim (
  id integer PRIMARY KEY
);

CREATE TABLE sms_inbound_coach_jobs (
  message_sid text PRIMARY KEY,
  clerk_user_id text,
  member_turn_token uuid,
  member_turn_lease_until timestamptz,
  sent_at timestamptz,
  outbound_message_sid text,
  status text,
  updated_at timestamptz
);
`;

const CANONICAL_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261203120000_v2_hold_expected_member.sql"
);
const FOUNDATION_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261128120000_v2_coached_goal_foundation.sql"
);

const CANONICAL_GRANTS_SQL = `
REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) FROM anon;
REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) TO service_role;
`;

function extractDollarFunction(sql: string, signatureStart: string): string {
  const start = sql.indexOf(signatureStart);
  if (start < 0) throw new Error(`missing ${signatureStart}`);
  const quoteMatch = sql.slice(start, start + 5000).match(/\bAS\s+(\$[A-Za-z0-9_]*\$)/);
  if (!quoteMatch || quoteMatch.index == null) throw new Error(`missing body for ${signatureStart}`);
  const quote = quoteMatch[1];
  const bodyStart = start + quoteMatch.index + quoteMatch[0].length;
  const end = sql.indexOf(quote, bodyStart);
  if (end < 0) throw new Error(`unterminated ${signatureStart}`);
  return `${sql.slice(start, end + quote.length)};`;
}

function loadPg(): unknown {
  const from = process.env.A1_PG_REQUIRE_FROM;
  if (!from) {
    throw new Error("A1_PG_REQUIRE_FROM must point at a package.json that can resolve pg");
  }
  return createRequire(from)("pg");
}

function id(label: string): string {
  return `a1_${label}_${randomUUID()}`;
}

async function seedMember(
  pool: PgPool,
  clerk: string,
  opts?: { intake?: string | null }
): Promise<string> {
  const identity = await pool.query(
    `INSERT INTO user_identity_version (clerk_user_id, is_active, identity_anchor_text)
     VALUES ($1, true, 'I keep the promises I make') RETURNING id`,
    [clerk]
  );
  const identityId = String(identity.rows[0]?.id);
  await pool.query(
    `INSERT INTO user_profiles (
       clerk_user_id, preferred_name, active_identity_version_id, identity_intake_completed_at
     ) VALUES ($1, 'Alex', $2, $3)`,
    [clerk, identityId, opts?.intake ?? null]
  );
  return identityId;
}

async function seedGoal(
  pool: PgPool,
  args: {
    clerk: string;
    status: string;
    title: string;
    behavior: string;
    source?: string;
    deleted?: boolean;
    pending?: string;
    success?: string;
  }
): Promise<string> {
  const result = await pool.query(
    `INSERT INTO v2_commitment (
       clerk_user_id, status, title, commitment_type, behavior_statement, source,
       success_criteria, member_deleted_at, pending_resolution_kind
     ) VALUES (
       $1, $2, $3, 'accountability', $4, $5, $6,
       CASE WHEN $7::boolean THEN now() ELSE NULL END, $8
     ) RETURNING id`,
    [
      args.clerk,
      args.status,
      args.title,
      args.behavior,
      args.source ?? "test",
      args.success ?? null,
      args.deleted === true,
      args.pending ?? null,
    ]
  );
  return String(result.rows[0]?.id);
}

async function seedSeason(
  pool: PgPool,
  clerk: string,
  commitmentId: string,
  identityId: string,
  status = "active"
): Promise<string> {
  const result = await pool.query(
    `INSERT INTO user_accountability_season (
       clerk_user_id, commitment_id, identity_version_id, season_name,
       identity_snapshot, goal_snapshot, status
     ) VALUES ($1, $2, $3, 'Season 1', '{}'::jsonb, '{}'::jsonb, $4)
     RETURNING id`,
    [clerk, commitmentId, identityId, status]
  );
  return String(result.rows[0]?.id);
}

async function seedEvent(
  pool: PgPool,
  clerk: string,
  commitmentId: string,
  key: string,
  occurredAt?: string
): Promise<void> {
  await pool.query(
    `INSERT INTO v2_commitment_event (
       commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
     ) VALUES ($1, $2, 'activated', COALESCE($3::timestamptz, now()), 'onboarding_v2', '{}'::jsonb, $4)`,
    [commitmentId, clerk, occurredAt ?? null, key]
  );
}

async function onboard(pool: PgPool, clerk: string): Promise<Record<string, unknown>> {
  return one(pool, "SELECT * FROM sob_complete_onboarding_activation($1)", [clerk]);
}

async function cutover(
  pool: PgPool,
  clerk: string,
  title: string,
  behavior: string,
  success?: string
): Promise<Record<string, unknown>> {
  return write(pool, "cutover_establish", clerk, { title, behavior, success });
}

async function write(
  pool: PgPool,
  operation: string,
  clerk: string,
  args: {
    commitmentId?: string;
    title?: string;
    behavior?: string;
    success?: string;
    supersedes?: string;
    evolutionKind?: string;
    evolutionReason?: string;
    evolutionNotes?: string;
  } = {}
): Promise<Record<string, unknown>> {
  return one(
    pool,
    `SELECT * FROM v2_write_initial_cutover_goal(
       $1, $2, $3::uuid, $4, $5, $6, $7::uuid, $8, $9, $10
     )`,
    [
      operation,
      clerk,
      args.commitmentId ?? null,
      args.title ?? null,
      args.behavior ?? null,
      args.success ?? null,
      args.supersedes ?? null,
      args.evolutionKind ?? null,
      args.evolutionReason ?? null,
      args.evolutionNotes ?? null,
    ]
  );
}

async function applyGoal(
  pool: PgPool,
  clerk: string,
  operation: string,
  requestId: string,
  args: {
    commitmentId?: string | null;
    behavior?: string | null;
    title?: string | null;
    expectedUpdatedAt?: string | null;
  } = {}
): Promise<Record<string, unknown>> {
  return one(
    pool,
    `SELECT * FROM v2_apply_goal_operation(
       $1, $2, $3, $4::uuid, $5, $6, $7::timestamptz, NULL, NULL, NULL, NULL
     )`,
    [
      clerk,
      operation,
      requestId,
      args.commitmentId ?? null,
      args.behavior ?? null,
      args.title ?? null,
      args.expectedUpdatedAt ?? null,
    ]
  );
}

async function applyLiveGoal(
  pool: PgPool,
  clerk: string,
  operation: string,
  requestId: string,
  commitmentId: string,
  args: { behavior?: string | null; title?: string | null } = {}
): Promise<Record<string, unknown>> {
  return one(
    pool,
    `SELECT op.*
     FROM v2_commitment AS c
     CROSS JOIN LATERAL v2_apply_goal_operation(
       $1, $2, $3, c.id, $4, $5, c.updated_at, NULL, NULL, NULL, NULL
     ) AS op
     WHERE c.id = $6::uuid
       AND c.clerk_user_id = $1`,
    [clerk, operation, requestId, args.behavior ?? null, args.title ?? null, commitmentId]
  );
}

async function statusOfSeason(pool: PgPool, seasonId: string): Promise<string> {
  const row = await one(pool, "SELECT status FROM user_accountability_season WHERE id = $1", [seasonId]);
  return String(row.status);
}

async function canonicalCreate(
  pool: PgPool,
  clerk: string,
  title: string,
  behavior: string,
  requestId: string = randomUUID()
): Promise<string> {
  const row = await one(
    pool,
    `SELECT outcome FROM v2_apply_goal_operation(
       $1, 'create_active', $2, NULL, $3, $4, NULL, NULL, NULL, NULL, NULL
     )`,
    [clerk, requestId, behavior, title]
  );
  return String(row.outcome);
}

async function replaceGuided(
  pool: PgPool,
  commitmentId: string,
  clerk: string,
  behavior: string
): Promise<Record<string, unknown>> {
  return one(
    pool,
    `SELECT * FROM v2_apply_guided_commitment_replace_mutation($1::uuid, $2, $3, NULL, now())`,
    [commitmentId, clerk, behavior]
  );
}

async function replaceSeason(
  pool: PgPool,
  commitmentId: string,
  clerk: string,
  behavior: string,
  key: string
): Promise<Record<string, unknown>> {
  return one(
    pool,
    `SELECT * FROM v2_apply_sms_goal_change_with_season_mutation(
       $1::uuid, $2, $3, 'new_chapter', NULL, $4, now()
     )`,
    [commitmentId, clerk, behavior, key]
  );
}

async function refreshOf(
  pool: PgPool,
  commitmentId: string,
  clerk: string,
  messageSid: string
): Promise<Record<string, unknown>> {
  return one(
    pool,
    `SELECT * FROM v2_apply_refresh_prompted_post_send_bookkeeping_mutation(
       $1::uuid, $2, $3, 'identity', 'identity_first', 'preview',
       '{"session_id":"sess-1"}'::jsonb, NULL, NULL, now()
     )`,
    [commitmentId, clerk, messageSid]
  );
}

async function functionCatalog(pool: PgPool): Promise<Record<string, unknown>[]> {
  const result = await pool.query(`
    SELECT p.proname,
           pg_get_function_identity_arguments(p.oid) AS args,
           pg_get_userbyid(p.proowner) AS owner,
           coalesce(p.proacl::text, '') AS acl,
           md5(pg_get_functiondef(p.oid)) AS def,
           pg_get_functiondef(p.oid) AS body
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
  `);
  return result.rows;
}

async function one(pool: PgPool | PgClient, sql: string, params: unknown[] = []): Promise<Record<string, unknown>> {
  const result = await pool.query(sql, params);
  return result.rows[0] ?? {};
}

async function count(pool: PgPool, table: string, clerk: string, extra = "TRUE"): Promise<number> {
  const result = await pool.query(
    `SELECT count(*)::integer AS n FROM ${table} WHERE clerk_user_id = $1 AND ${extra}`,
    [clerk]
  );
  return Number(result.rows[0]?.n ?? 0);
}

async function statusOf(pool: PgPool, commitmentId: string): Promise<string> {
  const row = await one(pool, "SELECT status FROM v2_commitment WHERE id = $1", [commitmentId]);
  return String(row.status);
}

async function behaviorOf(pool: PgPool, commitmentId: string): Promise<string> {
  const row = await one(pool, "SELECT behavior_statement FROM v2_commitment WHERE id = $1", [commitmentId]);
  return String(row.behavior_statement ?? "");
}

/**
 * Isolated PostgreSQL behavior tests for the widget refresh foundation.
 * Prepared for later W11 execution against local Postgres only.
 * Do not run these fixtures against production.
 *
 * Local execution, when later authorized:
 * 1. Use Postgres.app on 127.0.0.1:55432.
 * 2. Create only the dedicated database summitt_widget_foundation_audit.
 * 3. Apply synthetic source tables and the uninstalled draft migration.
 * 4. Do not apply the concurrent index file inside the transactional migration.
 */

import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const PG_BIN = "/Applications/Postgres.app/Contents/Versions/17/bin";
const DATA_DIR = "/tmp/summitt-onboarding-pg";
const HOST = "127.0.0.1";
const PORT = "55432";
const DB = "summitt_widget_foundation_audit";
const MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261222153000_widget_refresh_foundation.sql"
);

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const GEN_A = "11111111-1111-4111-8111-111111111111";
const GEN_B = "22222222-2222-4222-8222-222222222222";
const GEN_A2 = "33333333-3333-4333-8333-333333333333";

function assertIsolatedLocalHarness(): void {
  if (HOST !== "127.0.0.1" || PORT !== "55432" || DB !== "summitt_widget_foundation_audit") {
    throw new Error("widget foundation tests may run only against the dedicated local database");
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
      throw new Error("refusing widget foundation fixtures against a remote database");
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

function registerSql(args: {
  clerk: string;
  session: string;
  installation: string;
  hash?: string;
  generation?: string;
  token?: string | null;
  expected: number;
  platform?: string;
  widgetKind?: string | null;
}): string {
  const token = args.token === null ? "NULL" : `'${args.token ?? "provider-token-1"}'`;
  const kind =
    args.widgetKind === null
      ? "NULL"
      : args.widgetKind
        ? `'${args.widgetKind}'`
        : args.platform === "android"
          ? "'SummittMindsetWidget'"
          : "NULL";
  return `
    SELECT public.widget_register_installation(
      '${args.clerk}',
      '${args.session}',
      '${args.platform ?? "ios"}',
      '${args.installation}',
      '${args.hash ?? HASH_A}',
      '${args.generation ?? GEN_A}',
      ${token},
      ${args.expected},
      ${kind},
      'production'
    );
  `;
}

function register(args: Parameters<typeof registerSql>[0]): Record<string, unknown> {
  return json(registerSql(args));
}

function installation(installationId: string): Record<string, unknown> {
  return json(`
    SELECT json_build_object(
      'id', id,
      'clerk_user_id', clerk_user_id,
      'clerk_session_id', clerk_session_id,
      'auth_generation', auth_generation,
      'registration_revision', registration_revision,
      'provider_token', provider_token,
      'token_generation', token_generation,
      'required_version', required_version,
      'claimed_version', claimed_version,
      'accepted_version', accepted_version,
      'exhausted_version', exhausted_version,
      'attempt_count', attempt_count,
      'claim_owner', claim_owner,
      'claim_epoch', claim_epoch,
      'claim_until', claim_until,
      'next_attempt_at', next_attempt_at,
      'revoked_at', revoked_at,
      'revoke_reason', revoke_reason,
      'last_provider_outcome', last_provider_outcome
    )
    FROM public.widget_installations
    WHERE installation_id = '${installationId}';
  `);
}

function dueNow(installationId: string): void {
  psql(`
    UPDATE public.widget_installations
    SET next_attempt_at = clock_timestamp() - interval '1 second',
        claim_until = CASE
          WHEN claim_until IS NULL THEN NULL
          ELSE clock_timestamp() - interval '1 second'
        END
    WHERE installation_id = '${installationId}';
  `);
}

function claim(owner = "claim-owner", limit = 50): Record<string, unknown> {
  return json(`SELECT public.widget_claim_refresh_batch('${owner}', ${limit});`);
}

function firstClaim(result: Record<string, unknown>): Record<string, unknown> {
  const claims = result.claims as Record<string, unknown>[];
  expect(claims.length).toBeGreaterThan(0);
  return claims[0];
}

function beginAttempt(
  claimed: Record<string, unknown>,
  owner = "claim-owner"
): Record<string, unknown> {
  return json(`
    SELECT public.widget_begin_provider_attempt(
      '${claimed.id}',
      '${owner}',
      ${claimed.claimEpoch},
      ${claimed.registrationRevision},
      ${claimed.tokenGeneration},
      ${claimed.claimedVersion}
    );
  `);
}

function claimAndBegin(owner = "claim-owner", limit = 50): Record<string, unknown> {
  const claimed = firstClaim(claim(owner, limit));
  const begun = beginAttempt(claimed, owner);
  expect(begun.ok).toBe(true);
  return { ...claimed, attemptCount: begun.attemptCount };
}

function releaseUnused(
  claimed: Record<string, unknown>,
  owner = "claim-owner"
): Record<string, unknown> {
  return json(`
    SELECT public.widget_release_unused_claim(
      '${claimed.id}',
      '${owner}',
      ${claimed.claimEpoch},
      ${claimed.registrationRevision},
      ${claimed.tokenGeneration},
      ${claimed.claimedVersion}
    );
  `);
}

function applyOutcome(
  claimed: Record<string, unknown>,
  outcome: string,
  owner = "claim-owner"
): Record<string, unknown> {
  return json(`
    SELECT public.widget_apply_provider_outcome(
      '${claimed.id}',
      '${owner}',
      ${claimed.claimEpoch},
      ${claimed.registrationRevision},
      ${claimed.tokenGeneration},
      ${claimed.claimedVersion},
      '${outcome}'
    );
  `);
}

function resetFoundation(): void {
  psql(`
    TRUNCATE public.widget_installations, public.widget_change_observations;
    UPDATE public.widget_provider_cooldowns
    SET cooldown_until = NULL,
        reason = NULL,
        updated_at = clock_timestamp();
    DELETE FROM public.v2_win;
    DELETE FROM public.v2_commitment;
    DELETE FROM public.account_deletion_requests;
    UPDATE public.widget_detector_state
    SET checkpoint_ts = clock_timestamp(),
        scan_open = false,
        scan_lower_ts = NULL,
        scan_upper_ts = NULL,
        cursor_ts = NULL,
        cursor_id = NULL,
        lease_owner = NULL,
        lease_until = NULL;
  `);
}

describe("widget refresh foundation isolated PostgreSQL behavior", () => {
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
    psql("DROP DATABASE IF EXISTS summitt_widget_foundation_audit;", "postgres");
    psql("CREATE DATABASE summitt_widget_foundation_audit;", "postgres");
    psql(`
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      ALTER ROLE service_role BYPASSRLS;
      GRANT USAGE ON SCHEMA public TO service_role, anon, authenticated;
      CREATE TABLE public.v2_win (
        id uuid PRIMARY KEY,
        clerk_user_id text NOT NULL,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE public.v2_commitment (
        id uuid PRIMARY KEY,
        clerk_user_id text NOT NULL,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE public.account_deletion_requests (
        clerk_user_id text NOT NULL,
        status text NOT NULL DEFAULT 'completed'
      );
      CREATE FUNCTION public.sms_account_deletion_member_blocked(p_clerk_user_id text)
      RETURNS boolean
      LANGUAGE sql
      STABLE
      AS $$
        SELECT EXISTS (
          SELECT 1
          FROM public.account_deletion_requests
          WHERE clerk_user_id = p_clerk_user_id
        );
      $$;
    `);
    psqlFile(MIGRATION);
    expect(psql("SELECT current_database();")).toBe(DB);
    expect(psql("SELECT inet_server_addr();")).toBe("127.0.0.1");
  });

  afterAll(() => {
    assertIsolatedLocalHarness();
    psql("DROP DATABASE IF EXISTS summitt_widget_foundation_audit;", "postgres");
  });

  beforeEach(() => {
    resetFoundation();
  });

  it("1. registers and accepts an exact lost-response retry", () => {
    const first = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      expected: 0,
    });
    expect(first).toMatchObject({ ok: true, registrationRevision: 1, idempotent: false });
    const retry = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      expected: 0,
    });
    expect(retry).toMatchObject({ ok: true, registrationRevision: 1, idempotent: true });
    expect(installation("install-phone-1").required_version).toBe(1);
  });

  it("2. reconciles concurrent identical initial registration", async () => {
    const sql = registerSql({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-concurrent",
      expected: 0,
    });
    const [left, right] = await Promise.all([psqlAsync(sql), psqlAsync(sql)]);
    const results = [JSON.parse(left), JSON.parse(right)] as Record<string, unknown>[];
    expect(results.every((row) => row.ok === true)).toBe(true);
    expect(results.some((row) => row.idempotent === true)).toBe(true);
    expect(results.some((row) => row.reason === "token_conflict")).toBe(false);
    expect(psql("SELECT count(*) FROM public.widget_installations;")).toBe("1");
  });

  it("3. rejects an invalid installation ownership proof", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      expected: 0,
    });
    const denied = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      hash: HASH_B,
      expected: 1,
    });
    expect(denied).toMatchObject({ ok: false, reason: "invalid_proof" });
  });

  it("4. preserves A to B to A account-switch ordering", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-switch", expected: 0 });
    const toB = register({
      clerk: "user_b",
      session: "sess_b",
      installation: "install-switch",
      generation: GEN_B,
      token: "provider-token-b",
      expected: 1,
    });
    expect(toB).toMatchObject({ ok: true, registrationRevision: 2 });
    const staleA = json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'ios', 'install-switch', '${HASH_A}', '${GEN_A}', 1
      );
    `);
    expect(staleA.ok).toBe(false);
    const backToA = register({
      clerk: "user_a",
      session: "sess_a2",
      installation: "install-switch",
      generation: GEN_A2,
      token: "provider-token-a2",
      expected: 2,
    });
    expect(backToA).toMatchObject({ ok: true, registrationRevision: 3 });
    expect(installation("install-switch")).toMatchObject({
      clerk_user_id: "user_a",
      clerk_session_id: "sess_a2",
      registration_revision: 3,
    });
  });

  it("5. rejects a stale registration revision", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const stale = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      token: "provider-token-2",
      expected: 0,
    });
    expect(stale).toMatchObject({ ok: false, reason: "stale_revision", registrationRevision: 1 });
  });

  it("6. rejects an old unregister under a different session", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    register({
      clerk: "user_a",
      session: "sess_b",
      installation: "install-phone-1",
      expected: 1,
    });
    const stale = json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'ios', 'install-phone-1', '${HASH_A}', '${GEN_A}', 2
      );
    `);
    expect(stale.ok).toBe(false);
    expect(installation("install-phone-1").revoked_at).toBeNull();
  });

  it("7. discover and unregister SQL do not require membership state", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const discovered = json(`
      SELECT public.widget_discover_installation_revision('ios', 'install-phone-1', '${HASH_A}');
    `);
    expect(discovered).toMatchObject({ ok: true, registered: true, registrationRevision: 1 });
    const unregistered = json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'ios', 'install-phone-1', '${HASH_A}', '${GEN_A}', 1
      );
    `);
    expect(unregistered).toMatchObject({ ok: true, registrationRevision: 2 });
    const retry = json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'ios', 'install-phone-1', '${HASH_A}', '${GEN_A}', 1
      );
    `);
    expect(retry).toMatchObject({ ok: true, idempotent: true, registrationRevision: 2 });
  });

  it("8. deletion-blocked members cannot register", () => {
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id, status) VALUES ('user_a', 'completed');");
    const blocked = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      expected: 0,
    });
    expect(blocked).toMatchObject({ ok: false, reason: "account_deletion_blocked" });
  });

  it("9. invalid-token retirement fences an older registration", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = claimAndBegin();
    expect(applyOutcome(claimed, "invalid_token")).toMatchObject({ ok: true, applied: "invalid_token" });
    const retired = installation("install-phone-1");
    expect(retired.provider_token).toBeNull();
    expect(retired.registration_revision).toBe(2);
    expect(Number(retired.token_generation)).toBeGreaterThan(1);
    const stale = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      token: "provider-token-1",
      expected: 1,
    });
    expect(stale).toMatchObject({ ok: false, reason: "stale_revision", registrationRevision: 2 });
    expect(installation("install-phone-1").provider_token).toBeNull();
  });

  it("10. allows legitimate new token registration after retirement", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    applyOutcome(claimAndBegin(), "invalid_token");
    const renewed = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      token: "provider-token-2",
      expected: 2,
    });
    expect(renewed).toMatchObject({ ok: true, registrationRevision: 3 });
    expect(installation("install-phone-1").provider_token).toBe("provider-token-2");
  });

  it("11. deletes a member with two active phones", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-2",
      token: "provider-token-2",
      expected: 0,
    });
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_a');");
    const cleaned = json("SELECT public.widget_reconcile_deleted_installations(50);");
    expect(cleaned).toMatchObject({ ok: true, removed: 2 });
    expect(installation("install-phone-1").clerk_user_id).toBeNull();
    expect(installation("install-phone-2").clerk_user_id).toBeNull();
    expect(installation("install-phone-1").provider_token).toBeNull();
  });

  it("12. deletes a previously unregistered device that still holds the member binding", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'ios', 'install-phone-1', '${HASH_A}', '${GEN_A}', 1
      );
    `);
    expect(installation("install-phone-1").clerk_user_id).toBe("user_a");
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_a');");
    expect(json("SELECT public.widget_reconcile_deleted_installations(50);")).toMatchObject({
      ok: true,
      removed: 1,
    });
    expect(installation("install-phone-1")).toMatchObject({
      clerk_user_id: null,
      clerk_session_id: null,
      auth_generation: null,
      revoke_reason: "account_deletion",
    });
  });

  it("13. deletion cleanup preserves another member's legitimate rebind", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    register({
      clerk: "user_b",
      session: "sess_b",
      installation: "install-phone-1",
      generation: GEN_B,
      token: "provider-token-b",
      expected: 1,
    });
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_a');");
    expect(json("SELECT public.widget_reconcile_deleted_installations(50);")).toMatchObject({
      ok: true,
      removed: 0,
    });
    expect(installation("install-phone-1")).toMatchObject({
      clerk_user_id: "user_b",
      provider_token: "provider-token-b",
    });
  });

  it("14. clears the member association while preserving revision ordering", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_a');");
    json("SELECT public.widget_reconcile_deleted_installations(50);");
    const tombstone = installation("install-phone-1");
    expect(tombstone.clerk_user_id).toBeNull();
    expect(tombstone.registration_revision).toBe(2);
    expect(tombstone.revoked_at).not.toBeNull();
    const rebound = register({
      clerk: "user_b",
      session: "sess_b",
      installation: "install-phone-1",
      generation: GEN_B,
      token: "provider-token-b",
      expected: 2,
    });
    expect(rebound).toMatchObject({ ok: true, registrationRevision: 3 });
  });

  it("15. ignores duplicate detector observations", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    psql(`
      UPDATE public.widget_detector_state
      SET checkpoint_ts = clock_timestamp() - interval '2 minutes'
      WHERE source = 'v2_win';
      INSERT INTO public.v2_win (id, clerk_user_id, updated_at)
      VALUES ('11111111-1111-4111-8111-111111111111', 'user_a', clock_timestamp() - interval '1 minute');
    `);
    const acquired = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    json(`SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${acquired.leaseEpoch});`);
    json(`SELECT public.widget_detector_release('v2_win', 'detector-a', ${acquired.leaseEpoch});`);
    const afterFirst = installation("install-phone-1").required_version;
    const acquiredAgain = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    json(`SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${acquiredAgain.leaseEpoch});`);
    expect(installation("install-phone-1").required_version).toBe(afterFirst);
  });

  it("16. pages equal source timestamps and includes the overlap bound", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    psql(`
      DO $$
      DECLARE
        v_now timestamptz := clock_timestamp();
      BEGIN
        UPDATE public.widget_detector_state
        SET checkpoint_ts = v_now
        WHERE source = 'v2_win';
        INSERT INTO public.v2_win (id, clerk_user_id, updated_at) VALUES
          ('11111111-1111-4111-8111-111111111111', 'user_a', v_now - interval '15 minutes'),
          ('22222222-2222-4222-8222-222222222222', 'user_a', v_now - interval '15 minutes'),
          ('33333333-3333-4333-8333-333333333333', 'user_a', v_now - interval '15 minutes 1 second');
      END $$;
    `);
    const acquired = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    const page = json(
      `SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${acquired.leaseEpoch});`
    );
    expect(page.pageCount).toBe(2);
    expect(page.newObservations).toBe(2);
    expect(page.scanComplete).toBe(true);
    expect(installation("install-phone-1").required_version).toBe(2);
    // A completed scan prunes observations older than the next scan's overlap.
    // The original inclusive lower bound is not the next pruning boundary.
    expect(page.pruned).toBe(2);
    expect(psql("SELECT count(*) FROM public.widget_change_observations;")).toBe("0");
    json(`SELECT public.widget_detector_release('v2_win', 'detector-a', ${acquired.leaseEpoch});`);
    const acquiredAgain = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    const second = json(
      `SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${acquiredAgain.leaseEpoch});`
    );
    expect(second.pageCount).toBe(0);
    expect(installation("install-phone-1").required_version).toBe(2);
    json(`SELECT public.widget_detector_release('v2_win', 'detector-a', ${acquiredAgain.leaseEpoch});`);
    psql(`
      INSERT INTO public.v2_win (id, clerk_user_id, updated_at)
      SELECT '44444444-4444-4444-8444-444444444444', 'user_a', checkpoint_ts - interval '15 minutes'
      FROM public.widget_detector_state
      WHERE source = 'v2_win';
    `);
    const acquiredThird = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    const third = json(
      `SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${acquiredThird.leaseEpoch});`
    );
    expect(third.pageCount).toBe(1);
    expect(installation("install-phone-1").required_version).toBe(3);
  });

  it("17. rolls back a fenced detector page and later recovers", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    psql(`
      UPDATE public.widget_detector_state
      SET checkpoint_ts = clock_timestamp() - interval '2 minutes'
      WHERE source = 'v2_win';
      INSERT INTO public.v2_win (id, clerk_user_id, updated_at)
      VALUES ('11111111-1111-4111-8111-111111111111', 'user_a', clock_timestamp() - interval '1 minute');
    `);
    const acquired = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    expect(() =>
      psql(`SELECT public.widget_detector_process_page('v2_win', 'detector-b', ${acquired.leaseEpoch});`)
    ).toThrow();
    expect(psql("SELECT count(*) FROM public.widget_change_observations;")).toBe("0");
    expect(installation("install-phone-1").required_version).toBe(1);
    const recovered = json(
      `SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${acquired.leaseEpoch});`
    );
    expect(recovered.ok).toBe(true);
    expect(installation("install-phone-1").required_version).toBe(2);
  });

  it("18. lets version N+1 arrive during version N's sixth attempt", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const claimed = claimAndBegin();
      expect(claimed.attemptCount).toBe(attempt);
      applyOutcome(claimed, "retryable_failure");
      dueNow("install-phone-1");
    }
    const sixth = claimAndBegin();
    expect(sixth.attemptCount).toBe(6);
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1
      WHERE installation_id = 'install-phone-1';
    `);
    expect(installation("install-phone-1").attempt_count).toBe(6);
    expect(applyOutcome(sixth, "retryable_failure")).toMatchObject({ ok: true, applied: "exhausted" });
    const after = installation("install-phone-1");
    expect(after.exhausted_version).toBe(sixth.claimedVersion);
    expect(after.required_version).toBe(Number(sixth.claimedVersion) + 1);
    expect(new Date(String(after.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(claim().claims).toEqual([]);
    dueNow("install-phone-1");
    const next = claimAndBegin();
    expect(next.claimedVersion).toBe(after.required_version);
    expect(next.attemptCount).toBe(1);
  });

  it("19. expires version N while N+1 is pending", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = claimAndBegin();
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1,
          claim_until = clock_timestamp() - interval '1 second'
      WHERE installation_id = 'install-phone-1';
    `);
    const recovered = claim();
    expect(recovered.claims).toEqual([]);
    const row = installation("install-phone-1");
    expect(row.last_provider_outcome).toBe("expired_unknown");
    expect(row.claimed_version).toBe(claimed.claimedVersion);
    expect(row.required_version).toBe(Number(claimed.claimedVersion) + 1);
    expect(row.claim_owner).toBeNull();
    expect(applyOutcome(claimed, "accepted").ok).toBe(false);
  });

  it("20. acceptance of N leaves N+1 outstanding", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = claimAndBegin();
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1
      WHERE installation_id = 'install-phone-1';
    `);
    expect(applyOutcome(claimed, "accepted")).toMatchObject({ ok: true, applied: "accepted" });
    const row = installation("install-phone-1");
    expect(row.accepted_version).toBe(claimed.claimedVersion);
    expect(row.required_version).toBe(Number(claimed.claimedVersion) + 1);
    dueNow("install-phone-1");
    const next = claimAndBegin();
    expect(next.claimedVersion).toBe(row.required_version);
    expect(next.attemptCount).toBe(1);
  });

  it("21. six applicable attempts exhaust only the relevant version", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    let last: Record<string, unknown> | null = null;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      last = claimAndBegin();
      expect(last.attemptCount).toBe(attempt);
      applyOutcome(last, "retryable_failure");
      if (attempt < 6) dueNow("install-phone-1");
    }
    const row = installation("install-phone-1");
    expect(row.exhausted_version).toBe(last?.claimedVersion);
    expect(row.required_version).toBe(last?.claimedVersion);
    expect(claim().claims).toEqual([]);
  });

  it("22. new work remains eligible after exhaustion", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      applyOutcome(claimAndBegin(), "retryable_failure");
      if (attempt < 6) dueNow("install-phone-1");
    }
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1,
          next_attempt_at = clock_timestamp()
      WHERE installation_id = 'install-phone-1';
    `);
    const next = claimAndBegin();
    expect(next.attemptCount).toBe(1);
    expect(next.claimedVersion).toBe(installation("install-phone-1").required_version);
  });

  it("23. claim expiration applies backoff instead of an immediate retry", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    claimAndBegin();
    psql(`
      UPDATE public.widget_installations
      SET claim_until = clock_timestamp() - interval '1 second'
      WHERE installation_id = 'install-phone-1';
    `);
    expect(claim().claims).toEqual([]);
    const row = installation("install-phone-1");
    expect(row.last_provider_outcome).toBe("expired_unknown");
    expect(row.claim_owner).toBeNull();
    expect(new Date(String(row.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(claim().claims).toEqual([]);
  });

  it("24. rejects a stale provider outcome", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = claimAndBegin();
    const stale = applyOutcome({ ...claimed, claimEpoch: Number(claimed.claimEpoch) + 9 }, "accepted");
    expect(stale).toMatchObject({ ok: false, reason: "stale_claim" });
    expect(installation("install-phone-1").accepted_version).toBe(0);
  });

  it("25. bounds candidate processing to the requested claim budget", () => {
    for (let i = 1; i <= 60; i += 1) {
      register({
        clerk: "user_a",
        session: "sess_a",
        installation: `install-batch-${String(i).padStart(2, "0")}`,
        token: `provider-token-${i}`,
        expected: 0,
      });
    }
    const batch = claim("claim-owner", 50);
    expect(batch.handled).toBe(50);
    expect((batch.claims as unknown[]).length).toBe(50);
    expect(psql("SELECT count(*) FROM public.widget_installations WHERE claim_owner = 'claim-owner';")).toBe(
      "50"
    );
  });

  it("26. both detector sources can complete independently", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    psql(`
      UPDATE public.widget_detector_state
      SET checkpoint_ts = clock_timestamp() - interval '2 minutes';
      INSERT INTO public.v2_win (id, clerk_user_id, updated_at)
      VALUES ('11111111-1111-4111-8111-111111111111', 'user_a', clock_timestamp() - interval '1 minute');
      INSERT INTO public.v2_commitment (id, clerk_user_id, updated_at)
      VALUES ('44444444-4444-4444-8444-444444444444', 'user_a', clock_timestamp() - interval '1 minute');
    `);
    const win = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    const commitment = json(`SELECT public.widget_detector_acquire('v2_commitment', 'detector-a');`);
    expect(
      json(`SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${win.leaseEpoch});`).ok
    ).toBe(true);
    expect(
      json(
        `SELECT public.widget_detector_process_page('v2_commitment', 'detector-a', ${commitment.leaseEpoch});`
      ).ok
    ).toBe(true);
    expect(installation("install-phone-1").required_version).toBe(3);
  });

  it("27. sixth-attempt failure with a newer version preserves cooldown", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      applyOutcome(claimAndBegin(), "retryable_failure");
      dueNow("install-phone-1");
    }
    const sixth = claimAndBegin();
    expect(sixth.attemptCount).toBe(6);
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1
      WHERE installation_id = 'install-phone-1';
    `);
    expect(applyOutcome(sixth, "retryable_failure")).toMatchObject({ ok: true, applied: "exhausted" });
    const row = installation("install-phone-1");
    expect(row.exhausted_version).toBe(sixth.claimedVersion);
    expect(row.required_version).toBe(Number(sixth.claimedVersion) + 1);
    expect(new Date(String(row.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(claim().claims).toEqual([]);
    dueNow("install-phone-1");
    const next = claimAndBegin();
    expect(next.claimedVersion).toBe(row.required_version);
    expect(next.attemptCount).toBe(1);
  });

  it("28. sixth-attempt expiry with a newer version preserves cooldown", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      applyOutcome(claimAndBegin(), "retryable_failure");
      dueNow("install-phone-1");
    }
    const sixth = claimAndBegin();
    expect(sixth.attemptCount).toBe(6);
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1,
          claim_until = clock_timestamp() - interval '1 second'
      WHERE installation_id = 'install-phone-1';
    `);
    expect(claim().claims).toEqual([]);
    const row = installation("install-phone-1");
    expect(row.last_provider_outcome).toBe("expired_exhausted");
    expect(row.exhausted_version).toBe(sixth.claimedVersion);
    expect(row.required_version).toBe(Number(sixth.claimedVersion) + 1);
    expect(row.claim_owner).toBeNull();
    expect(new Date(String(row.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(claim().claims).toEqual([]);
    expect(applyOutcome(sixth, "accepted").ok).toBe(false);
    dueNow("install-phone-1");
    const next = claimAndBegin();
    expect(next.claimedVersion).toBe(row.required_version);
    expect(next.attemptCount).toBe(1);
  });

  it("29. mixed expired and claimable rows respect the candidate limit", () => {
    for (let i = 1; i <= 40; i += 1) {
      register({
        clerk: "user_a",
        session: "sess_a",
        installation: `install-due-${String(i).padStart(2, "0")}`,
        token: `provider-token-due-${i}`,
        expected: 0,
      });
    }
    for (let i = 1; i <= 20; i += 1) {
      register({
        clerk: "user_a",
        session: "sess_a",
        installation: `install-expired-${String(i).padStart(2, "0")}`,
        token: `provider-token-expired-${i}`,
        expected: 0,
      });
    }
    const primed = claim("prime-owner", 20);
    expect((primed.claims as unknown[]).length).toBe(20);
    for (const claimed of primed.claims as Record<string, unknown>[]) {
      expect(beginAttempt(claimed, "prime-owner").ok).toBe(true);
    }
    psql(`
      UPDATE public.widget_installations
      SET claim_until = clock_timestamp() - interval '1 second'
      WHERE claim_owner = 'prime-owner';
    `);
    const batch = claim("claim-owner", 50);
    expect(batch.handled).toBe(50);
    expect((batch.claims as unknown[]).length).toBeLessThanOrEqual(50);
    expect(
      Number(psql("SELECT count(*) FROM public.widget_installations WHERE last_provider_outcome = 'expired_unknown';"))
    ).toBeGreaterThan(0);
  });

  it("30. deletion candidate selection includes revoked rows and skips unrelated members", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-2",
      token: "provider-token-2",
      expected: 0,
    });
    json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'ios', 'install-phone-2', '${HASH_A}', '${GEN_A}', 1
      );
    `);
    register({
      clerk: "user_c",
      session: "sess_c",
      installation: "install-phone-c",
      generation: GEN_B,
      token: "provider-token-c",
      expected: 0,
    });
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id, status) VALUES ('user_a', 'completed');");
    expect(json("SELECT public.widget_reconcile_deleted_installations(50);")).toMatchObject({
      ok: true,
      removed: 2,
    });
    expect(installation("install-phone-1").clerk_user_id).toBeNull();
    expect(installation("install-phone-2").clerk_user_id).toBeNull();
    expect(installation("install-phone-c")).toMatchObject({
      clerk_user_id: "user_c",
      provider_token: "provider-token-c",
    });
  });

  it("31. concurrent deletion cleanup and legitimate rebind preserve the correct member", async () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id, status) VALUES ('user_a', 'completed');");
    const rebindSql = registerSql({
      clerk: "user_b",
      session: "sess_b",
      installation: "install-phone-1",
      generation: GEN_B,
      token: "provider-token-b",
      expected: 1,
    });
    const [cleanupRaw, rebindRaw] = await Promise.all([
      psqlAsync("SELECT public.widget_reconcile_deleted_installations(50);"),
      psqlAsync(rebindSql),
    ]);
    const cleanup = JSON.parse(cleanupRaw) as Record<string, unknown>;
    const rebind = JSON.parse(rebindRaw) as Record<string, unknown>;
    const row = installation("install-phone-1");
    expect(cleanup.ok).toBe(true);
    expect(row.clerk_user_id).not.toBe("user_a");
    if (rebind.ok === true) {
      expect(row).toMatchObject({
        clerk_user_id: "user_b",
        provider_token: "provider-token-b",
      });
    } else {
      expect(rebind.reason === "stale_revision" || rebind.reason === "account_deletion_blocked").toBe(true);
      if (row.clerk_user_id == null) {
        expect(row.revoked_at).not.toBeNull();
        expect(Number(row.registration_revision)).toBeGreaterThan(1);
      } else {
        expect(row.clerk_user_id).toBe("user_b");
      }
    }
  });

  it("32. exhaustion cooldown survives a later detector version", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      applyOutcome(claimAndBegin(), "retryable_failure");
      dueNow("install-phone-1");
    }
    const sixth = claimAndBegin();
    expect(sixth.attemptCount).toBe(6);
    expect(applyOutcome(sixth, "retryable_failure")).toMatchObject({ ok: true, applied: "exhausted" });
    const exhausted = installation("install-phone-1");
    expect(exhausted.exhausted_version).toBe(sixth.claimedVersion);
    expect(exhausted.required_version).toBe(sixth.claimedVersion);
    expect(new Date(String(exhausted.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(claim().claims).toEqual([]);

    psql(`
      UPDATE public.widget_detector_state
      SET checkpoint_ts = clock_timestamp() - interval '2 minutes'
      WHERE source = 'v2_win';
      INSERT INTO public.v2_win (id, clerk_user_id, updated_at)
      VALUES ('11111111-1111-4111-8111-111111111111', 'user_a', clock_timestamp() - interval '1 minute');
    `);
    const acquired = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-a');`);
    json(`SELECT public.widget_detector_process_page('v2_win', 'detector-a', ${acquired.leaseEpoch});`);
    json(`SELECT public.widget_detector_release('v2_win', 'detector-a', ${acquired.leaseEpoch});`);

    const pending = installation("install-phone-1");
    expect(pending.required_version).toBe(Number(sixth.claimedVersion) + 1);
    expect(pending.exhausted_version).toBe(sixth.claimedVersion);
    expect(new Date(String(pending.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(claim().claims).toEqual([]);
    dueNow("install-phone-1");
    const next = claimAndBegin();
    expect(next.claimedVersion).toBe(pending.required_version);
    expect(next.attemptCount).toBe(1);

    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-2",
      token: "provider-token-2",
      expected: 0,
    });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      applyOutcome(claimAndBegin(), "retryable_failure");
      dueNow("install-phone-2");
    }
    const expiredSixth = claimAndBegin();
    expect(expiredSixth.attemptCount).toBe(6);
    psql(`
      UPDATE public.widget_installations
      SET claim_until = clock_timestamp() - interval '1 second'
      WHERE installation_id = 'install-phone-2';
    `);
    expect(claim().claims).toEqual([]);
    const expired = installation("install-phone-2");
    expect(expired.last_provider_outcome).toBe("expired_exhausted");
    expect(expired.exhausted_version).toBe(expiredSixth.claimedVersion);
    expect(new Date(String(expired.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(claim().claims).toEqual([]);

    psql(`
      UPDATE public.widget_detector_state
      SET checkpoint_ts = clock_timestamp() - interval '2 minutes'
      WHERE source = 'v2_win';
      INSERT INTO public.v2_win (id, clerk_user_id, updated_at)
      VALUES ('22222222-2222-4222-8222-222222222222', 'user_a', clock_timestamp() - interval '1 minute');
    `);
    const acquiredAgain = json(`SELECT public.widget_detector_acquire('v2_win', 'detector-b');`);
    json(`SELECT public.widget_detector_process_page('v2_win', 'detector-b', ${acquiredAgain.leaseEpoch});`);
    json(`SELECT public.widget_detector_release('v2_win', 'detector-b', ${acquiredAgain.leaseEpoch});`);

    const expiredPending = installation("install-phone-2");
    expect(expiredPending.required_version).toBe(Number(expiredSixth.claimedVersion) + 1);
    expect(new Date(String(expiredPending.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    expect(
      (claim().claims as Record<string, unknown>[]).some((row) => row.id === expiredPending.id)
    ).toBe(false);
    dueNow("install-phone-2");
    const expiredNext = (claim().claims as Record<string, unknown>[]).find(
      (row) => row.id === expiredPending.id
    );
    expect(expiredNext).toBeDefined();
    expect(expiredNext?.claimedVersion).toBe(expiredPending.required_version);
    expect(beginAttempt(expiredNext!).attemptCount).toBe(1);
  });

  it("33. unused claims do not consume attempts and stale workers cannot release a newer claim", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const unused = firstClaim(claim("owner-a"));
    expect(unused.attemptCount).toBe(0);
    expect(releaseUnused(unused, "owner-a")).toMatchObject({ ok: true, applied: "unused_claim" });
    expect(installation("install-phone-1").attempt_count).toBe(0);
    const newer = firstClaim(claim("owner-b"));
    expect(releaseUnused(unused, "owner-a")).toMatchObject({ ok: false, reason: "stale_claim" });
    expect(installation("install-phone-1").claim_owner).toBe("owner-b");
    expect(newer.claimEpoch).not.toBe(unused.claimEpoch);
  });

  it("34. a newer version arriving during an unused claim remains outstanding", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const unused = firstClaim(claim());
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1
      WHERE installation_id = 'install-phone-1';
    `);
    expect(releaseUnused(unused)).toMatchObject({ ok: true });
    const row = installation("install-phone-1");
    expect(row.required_version).toBe(Number(unused.claimedVersion) + 1);
    expect(row.attempt_count).toBe(0);
    const next = claimAndBegin();
    expect(next.claimedVersion).toBe(row.required_version);
    expect(next.attemptCount).toBe(1);
  });

  it("35. namespace cooldown blocks only the affected delivery lane", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-ios-prod", expected: 0 });
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-ios-sand",
      token: "provider-token-sand",
      expected: 0,
    });
    psql(`
      UPDATE public.widget_installations
      SET provider_namespace = 'sandbox'
      WHERE installation_id = 'install-ios-sand';
    `);
    json(`
      SELECT public.widget_set_provider_cooldown(
        'apns_production',
        clock_timestamp() + interval '15 minutes',
        'temporary_failure'
      );
    `);
    const production = json(`SELECT public.widget_claim_refresh_batch('owner-prod', 8, 'ios', 'production');`);
    const sandbox = json(`SELECT public.widget_claim_refresh_batch('owner-sand', 8, 'ios', 'sandbox');`);
    expect(production.claims).toEqual([]);
    expect((sandbox.claims as unknown[]).length).toBe(1);
  });

  it("37. account rebinding during an in-flight send fences the old outcome", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = claimAndBegin();
    const rebound = register({
      clerk: "user_b",
      session: "sess_b",
      installation: "install-phone-1",
      generation: GEN_B,
      token: "provider-token-b",
      expected: 1,
    });
    expect(rebound.ok).toBe(true);
    expect(applyOutcome(claimed, "accepted")).toMatchObject({ ok: false, reason: "stale_claim" });
    expect(installation("install-phone-1").clerk_user_id).toBe("user_b");
    expect(installation("install-phone-1").accepted_version).toBe(0);
  });

  it("36. an older cooldown result cannot shorten a newer provider cooldown", () => {
    json(`
      SELECT public.widget_set_provider_cooldown(
        'fcm',
        clock_timestamp() + interval '15 minutes',
        'temporary_failure'
      );
    `);
    json(`
      SELECT public.widget_set_provider_cooldown(
        'fcm',
        clock_timestamp() + interval '1 minute',
        'quota'
      );
    `);
    const until = psql(`
      SELECT cooldown_until > clock_timestamp() + interval '10 minutes'
      FROM public.widget_provider_cooldowns
      WHERE namespace = 'fcm';
    `);
    expect(until).toBe("t");
  });

  it("38. begin after lease expiration is rejected", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = firstClaim(claim());
    psql(`
      UPDATE public.widget_installations
      SET claim_until = clock_timestamp() - interval '1 second'
      WHERE installation_id = 'install-phone-1';
    `);
    expect(beginAttempt(claimed)).toMatchObject({ ok: false, reason: "expired_claim" });
  });

  it("39. apply after lease expiration is rejected", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = claimAndBegin();
    psql(`
      UPDATE public.widget_installations
      SET claim_until = clock_timestamp() - interval '1 second'
      WHERE installation_id = 'install-phone-1';
    `);
    expect(applyOutcome(claimed, "accepted")).toMatchObject({ ok: false, reason: "expired_claim" });
  });

  it("40. apply before attempt-start is rejected", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = firstClaim(claim());
    expect(applyOutcome(claimed, "accepted")).toMatchObject({ ok: false, reason: "not_started" });
  });

  it("41. begin after namespace cooldown is rejected", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = firstClaim(claim());
    json(`
      SELECT public.widget_set_provider_cooldown(
        'apns_production',
        clock_timestamp() + interval '15 minutes',
        'temporary_failure'
      );
    `);
    expect(beginAttempt(claimed)).toMatchObject({ ok: false, reason: "cooling" });
  });

  it("42. begin after deletion request is rejected", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = firstClaim(claim());
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id, status) VALUES ('user_a', 'requested');");
    expect(beginAttempt(claimed)).toMatchObject({ ok: false, reason: "account_deletion_blocked" });
  });

  it("43. duplicate begin cannot authorize a second submission", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = firstClaim(claim());
    expect(beginAttempt(claimed)).toMatchObject({ ok: true, alreadyStarted: false });
    expect(beginAttempt(claimed)).toMatchObject({ ok: false, reason: "already_started" });
  });

  it("44. known unsubmitted reverse restores attempt accounting", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const claimed = claimAndBegin();
    expect(installation("install-phone-1").attempt_count).toBe(1);
    expect(
      json(`
        SELECT public.widget_release_unused_claim(
          '${claimed.id}',
          'claim-owner',
          ${claimed.claimEpoch},
          ${claimed.registrationRevision},
          ${claimed.tokenGeneration},
          ${claimed.claimedVersion},
          true,
          false
        );
      `)
    ).toMatchObject({ ok: true, applied: "unused_claim" });
    expect(installation("install-phone-1").attempt_count).toBe(0);
    expect(installation("install-phone-1").claim_owner).toBeNull();
  });

  it("46. known unsubmitted reverse preserves prior failures and a newer required version", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    expect(applyOutcome(claimAndBegin(), "retryable_failure")).toMatchObject({ ok: true });
    dueNow("install-phone-1");
    psql(`
      UPDATE public.widget_installations
      SET attempt_count = 2
      WHERE installation_id = 'install-phone-1';
    `);
    const claimed = firstClaim(claim());
    expect(claimed.attemptCount).toBe(2);
    expect(beginAttempt(claimed)).toMatchObject({ ok: true, attemptCount: 3 });
    psql(`
      UPDATE public.widget_installations
      SET required_version = required_version + 1
      WHERE installation_id = 'install-phone-1';
    `);
    expect(
      json(`
        SELECT public.widget_release_unused_claim(
          '${claimed.id}',
          'claim-owner',
          ${claimed.claimEpoch},
          ${claimed.registrationRevision},
          ${claimed.tokenGeneration},
          ${claimed.claimedVersion},
          true,
          false
        );
      `)
    ).toMatchObject({ ok: true, applied: "unused_claim" });
    const row = installation("install-phone-1");
    expect(row.attempt_count).toBe(2);
    expect(row.required_version).toBe(Number(claimed.claimedVersion) + 1);
    expect(row.accepted_version).toBe(0);
    expect(row.claim_owner).toBeNull();
  });

  it("47. normal same-FID registration remains idempotent at the current revision", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 0,
    });
    const again = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 1,
    });
    expect(again).toMatchObject({ ok: true, registrationRevision: 1, idempotent: true });
  });

  it("48. Android reassertion advances revision and fences an older unregister", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 0,
    });
    const reasserted = json(`
      SELECT public.widget_register_installation(
        'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}',
        'android-fid-1', 1, 'SummittMindsetWidget', 'production', true
      );
    `);
    expect(reasserted).toMatchObject({ ok: true, registrationRevision: 2, idempotent: false });
    const staleUnregister = json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}', 1
      );
    `);
    expect(staleUnregister).toMatchObject({ ok: false, reason: "stale_revision", registrationRevision: 2 });
    expect(installation("install-android-1").revoked_at).toBeNull();
    const lostRetry = json(`
      SELECT public.widget_register_installation(
        'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}',
        'android-fid-1', 1, 'SummittMindsetWidget', 'production', true
      );
    `);
    expect(lostRetry).toMatchObject({ ok: true, registrationRevision: 2, idempotent: true });
  });

  it("49. unregister winning first lets a later ordinary register restore the row", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 0,
    });
    json(`
      SELECT public.widget_unregister_installation(
        'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}', 1
      );
    `);
    const discovered = json(`
      SELECT public.widget_discover_installation_revision('android', 'install-android-1', '${HASH_A}');
    `);
    expect(discovered).toMatchObject({
      ok: true,
      registered: false,
      providerBound: false,
      registrationRevision: 2,
    });
    const restored = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 2,
    });
    expect(restored).toMatchObject({ ok: true, registrationRevision: 3 });
    expect(installation("install-android-1").revoked_at).toBeNull();
  });

  it("50. iPhone registration stays idempotent and discover adds only providerBound", () => {
    register({ clerk: "user_a", session: "sess_a", installation: "install-phone-1", expected: 0 });
    const again = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-phone-1",
      expected: 1,
    });
    expect(again).toMatchObject({ ok: true, registrationRevision: 1, idempotent: true });
    const discovered = json(`
      SELECT public.widget_discover_installation_revision('ios', 'install-phone-1', '${HASH_A}');
    `);
    expect(discovered).toMatchObject({
      ok: true,
      registered: true,
      providerBound: true,
      registrationRevision: 1,
    });
    expect(discovered).not.toHaveProperty("providerToken");
    const iphoneReassert = json(`
      SELECT public.widget_register_installation(
        'user_a', 'sess_a', 'ios', 'install-phone-1', '${HASH_A}', '${GEN_A}',
        'provider-token-1', 1, NULL, 'production', true
      );
    `);
    expect(iphoneReassert).toMatchObject({ ok: false, reason: "invalid_input" });
    expect(installation("install-phone-1").registration_revision).toBe(1);
  });

  it("51. providerBound reports retirement without exposing the provider token", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 0,
    });
    applyOutcome(claimAndBegin(), "invalid_token");
    const discovered = json(`
      SELECT public.widget_discover_installation_revision('android', 'install-android-1', '${HASH_A}');
    `);
    expect(discovered).toMatchObject({
      ok: true,
      registered: true,
      providerBound: false,
      registrationRevision: 2,
    });
    expect(JSON.stringify(discovered)).not.toContain("android-fid-1");
    const repaired = register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 2,
    });
    expect(repaired).toMatchObject({ ok: true, registrationRevision: 3 });
    dueNow("install-android-1");
    const claimed = firstClaim(claim());
    expect(claimed.providerToken).toBe("android-fid-1");
  });

  it("52. wrong proof, binding, kind, or revision cannot reassert", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 0,
    });
    expect(
      json(`
        SELECT public.widget_register_installation(
          'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_B}', '${GEN_A}',
          'android-fid-1', 1, 'SummittMindsetWidget', 'production', true
        );
      `)
    ).toMatchObject({ ok: false, reason: "invalid_proof" });
    expect(
      json(`
        SELECT public.widget_register_installation(
          'user_b', 'sess_b', 'android', 'install-android-1', '${HASH_A}', '${GEN_B}',
          'android-fid-1', 1, 'SummittMindsetWidget', 'production', true
        );
      `)
    ).toMatchObject({ ok: false, reason: "stale_revision" });
    expect(
      json(`
        SELECT public.widget_register_installation(
          'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}',
          'android-fid-1', 1, 'OtherWidget', 'production', true
        );
      `)
    ).toMatchObject({ ok: false, reason: "invalid_input" });
    expect(
      json(`
        SELECT public.widget_register_installation(
          'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}',
          'android-fid-1', 0, 'SummittMindsetWidget', 'production', true
        );
      `)
    ).toMatchObject({ ok: false, reason: "invalid_input" });
    expect(installation("install-android-1").registration_revision).toBe(1);
  });

  it("53. deletion-blocked members cannot reassert", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 0,
    });
    psql("INSERT INTO public.account_deletion_requests (clerk_user_id, status) VALUES ('user_a', 'completed');");
    expect(
      json(`
        SELECT public.widget_register_installation(
          'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}',
          'android-fid-1', 1, 'SummittMindsetWidget', 'production', true
        );
      `)
    ).toMatchObject({ ok: false, reason: "account_deletion_blocked" });
  });

  it("54. older claims and provider outcomes cannot mutate a reasserted revision", () => {
    register({
      clerk: "user_a",
      session: "sess_a",
      installation: "install-android-1",
      platform: "android",
      token: "android-fid-1",
      expected: 0,
    });
    const claimed = claimAndBegin();
    json(`
      SELECT public.widget_register_installation(
        'user_a', 'sess_a', 'android', 'install-android-1', '${HASH_A}', '${GEN_A}',
        'android-fid-1', 1, 'SummittMindsetWidget', 'production', true
      );
    `);
    expect(applyOutcome(claimed, "accepted")).toMatchObject({ ok: false });
    expect(installation("install-android-1").registration_revision).toBe(2);
  });

  it("45. concurrent cooldown updates cannot shorten a later cooldown", async () => {
    await Promise.all([
      psqlAsync(`
        SELECT public.widget_set_provider_cooldown(
          'fcm',
          clock_timestamp() + interval '15 minutes',
          'temporary_failure'
        );
      `),
      psqlAsync(`
        SELECT public.widget_set_provider_cooldown(
          'fcm',
          clock_timestamp() + interval '1 minute',
          'quota'
        );
      `),
    ]);
    const until = psql(`
      SELECT cooldown_until > clock_timestamp() + interval '10 minutes'
      FROM public.widget_provider_cooldowns
      WHERE namespace = 'fcm';
    `);
    expect(until).toBe("t");
  });
});

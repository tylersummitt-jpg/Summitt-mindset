import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildGoalPlanAuthorization, type GoalPlanOperationInput } from "@/lib/goal-plan-contract";
import { dailyGoalCompletionId } from "@/lib/v2-victory-room-progress";

const databaseUrl = process.env.MIGRATION_B_DATABASE_URL;

const REFINE_BEFORE = "54a412d89c5ecf3fc1b9788d09c73413";
const APPLY_BEFORE = "5cd7c2ff4d6fc87fc6074c40b882fed9";
const OBJECTIVE = "ca4b427fb77d367c5506b3964b960f7c";
const SNAPSHOT = "f823b8d361dc3dd254876fa2ce334cd0";
const SETTER = "3dc49f2dedec5bff03e9fe49477c5aee";
const WRITER = "2343dcd37e5c5913a19b3e299ea8ac6b";
const BATCH = "647509f929b94bcb093589d7d4a03b2c";
const REFINE_AFTER = "dcedc003ed54af2a061c2d145eb25df2";
const APPLY_AFTER = "a2b5868377e86b778e955e5f885e15bd";
const PRODUCTION_LOCK = "70b4be8f77224b7ea7cbb192b8b7f3d4";

// Exact production pg_get_functiondef of v2_lock_member_goal_mutation, extracted
// from Query 786 and confirmed by Query 792. This isolated fixture is the only
// place that text is installed. Migration 20261128120000 is not modified.
const PRODUCTION_LOCK_SQL = `
CREATE OR REPLACE FUNCTION public.v2_lock_member_goal_mutation(p_clerk_user_id text)
 RETURNS text
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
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
$function$;
REVOKE ALL ON FUNCTION public.v2_lock_member_goal_mutation(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_lock_member_goal_mutation(text) FROM anon;
REVOKE ALL ON FUNCTION public.v2_lock_member_goal_mutation(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_lock_member_goal_mutation(text) TO service_role;
`;

type PgPool = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
  connect: () => Promise<PgClient>;
  end: () => Promise<void>;
};
type PgClient = PgPool & { release: () => void };

function extractDollarFunction(sql: string, signatureStart: string): string {
  const start = sql.indexOf(signatureStart);
  if (start < 0) throw new Error(`missing ${signatureStart}`);
  const quoteMatch = sql.slice(start, start + 20000).match(/\bAS\s+(\$[A-Za-z0-9_]*\$)/);
  if (!quoteMatch || quoteMatch.index == null) throw new Error(`missing body for ${signatureStart}`);
  const quote = quoteMatch[1];
  const bodyStart = start + quoteMatch.index + quoteMatch[0].length;
  const end = sql.indexOf(quote, bodyStart);
  if (end < 0) throw new Error(`unterminated ${signatureStart}`);
  return `${sql.slice(start, end + quote.length)};`;
}

function loadFixture(): string {
  const src = readFileSync(join(process.cwd(), "src/lib/v2-goal-activation-boundaries.test.ts"), "utf8");
  const marker = "const FIXTURE_SQL = `";
  const start = src.indexOf(marker);
  const end = src.indexOf("`;", start);
  if (start < 0 || end < 0) throw new Error("fixture missing");
  return src.slice(start + marker.length, end);
}

function loadPg(): { Pool: new (config: { connectionString: string }) => PgPool } {
  const from = process.env.A1_PG_REQUIRE_FROM;
  if (!from) throw new Error("A1_PG_REQUIRE_FROM must point at a package.json that can resolve pg");
  return createRequire(from)("pg");
}

function migration(name: string): string {
  return readFileSync(join(process.cwd(), "supabase/migrations", name), "utf8");
}

describe.skipIf(!databaseUrl)("Migration B isolated PostgreSQL", () => {
  let pool: PgPool;
  const installed = { refine: "", apply: "" };

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("MIGRATION_B_DATABASE_URL is required");
    const { Pool } = loadPg();
    pool = new Pool({ connectionString: databaseUrl });
    const ident = await pool.query(
      "SELECT inet_server_addr()::text AS addr, inet_server_port() AS port, current_database() AS db"
    );
    const row = ident.rows[0];
    if (!String(row?.addr).startsWith("127.0.0.1") || Number(row?.port) !== 54329 || row?.db !== "summitt_migration_b_verify") {
      throw new Error(`refusing to use database ${JSON.stringify(row)}`);
    }
    await pool.query("DROP SCHEMA public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await pool.query("CREATE SCHEMA IF NOT EXISTS extensions");
    await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions");
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
      END $$;
    `);
    await pool.query(loadFixture());
    await pool.query(extractDollarFunction(
      migration("20261125150000_sms_tto_scheduled_generation.sql").replace(
        "CREATE FUNCTION public.sms_account_deletion_member_blocked(",
        "CREATE OR REPLACE FUNCTION public.sms_account_deletion_member_blocked("
      ),
      "CREATE OR REPLACE FUNCTION public.sms_account_deletion_member_blocked("
    ));
    await pool.query(PRODUCTION_LOCK_SQL);
    await expectProductionLock();
    await pool.query(`
      ALTER TABLE public.v2_commitment
        ADD COLUMN IF NOT EXISTS overarching_objective text,
        ADD COLUMN IF NOT EXISTS objective_posture text;
      ALTER TABLE public.v2_commitment DROP CONSTRAINT IF EXISTS v2_commitment_objective_pair_chk;
      ALTER TABLE public.v2_commitment ADD CONSTRAINT v2_commitment_objective_pair_chk CHECK (
        (
          (objective_posture IS NULL AND overarching_objective IS NULL)
          OR (objective_posture IN ('none', 'declined', 'deferred') AND overarching_objective IS NULL)
          OR (
            objective_posture IN ('established', 'achieved')
            AND overarching_objective IS NOT NULL
            AND char_length(btrim(overarching_objective)) >= 2
          )
        ) IS TRUE
      );
      ALTER TABLE public.v2_commitment_sms_thread_memory
        ADD COLUMN IF NOT EXISTS open_question_text text,
        ADD COLUMN IF NOT EXISTS open_question_asked_at timestamptz,
        ADD COLUMN IF NOT EXISTS open_question_source_message_sid text,
        ADD COLUMN IF NOT EXISTS open_question_expected_answer_type text,
        ADD COLUMN IF NOT EXISTS open_question_answer_text text,
        ADD COLUMN IF NOT EXISTS open_question_answered_at timestamptz,
        ADD COLUMN IF NOT EXISTS last_5_coach_questions jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS projection_version integer NOT NULL DEFAULT 1;
      ALTER TABLE public.sms_inbound_coach_jobs
        ADD COLUMN IF NOT EXISTS accepted_coaching_decision jsonb;
      CREATE TABLE IF NOT EXISTS public.sms_identities (
        clerk_user_id text,
        phone_number text PRIMARY KEY,
        sms_enabled boolean,
        stopped_at timestamptz
      );
      ALTER TABLE public.sms_inbound_coach_jobs
        ADD COLUMN IF NOT EXISTS from_phone text,
        ADD COLUMN IF NOT EXISTS reply_body text,
        ADD COLUMN IF NOT EXISTS raw_body text,
        ADD COLUMN IF NOT EXISTS next_retry_at timestamptz,
        ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
        ADD COLUMN IF NOT EXISTS last_error text;
      CREATE TABLE IF NOT EXISTS public.sms_inbound_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        message_sid text UNIQUE NOT NULL,
        clerk_user_id text NOT NULL,
        phone_number text NOT NULL,
        raw_body text,
        received_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS public.v2_user_sms_comms_preferences (
        clerk_user_id text PRIMARY KEY,
        pause_until timestamptz,
        pause_reason_category text,
        cadence_override text,
        weekend_send_policy text,
        weekly_schedule jsonb,
        schedule_timezone text,
        pause_indefinite boolean NOT NULL DEFAULT false,
        source_message_sid text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    const hold = migration("20261203120000_v2_hold_expected_member.sql");
    const foundation = migration("20261128120000_v2_coached_goal_foundation.sql");
    const question = migration("20261209180000_v2_refine_question_authority.sql");
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn("));
    await pool.query(extractDollarFunction(foundation, "CREATE OR REPLACE FUNCTION public.v2_coached_goal_cap("));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_apply_goal_operation("));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_refine_goal("));
    await pool.query(migration("20261207140000_v2_enable_three_coached_goals.sql"));
    await pool.query(migration("20261207180000_v2_goal_cadence.sql"));
    await pool.query(extractDollarFunction(question, "CREATE OR REPLACE FUNCTION public.v2_refine_goal("));
    await pool.query(extractDollarFunction(question, "CREATE OR REPLACE FUNCTION public.v2_record_outbound_accountability_question("));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_apply_goal_objective("));
    await pool.query(extractDollarFunction(
      migration("20261204140000_v2_sms_comms_preferences_inbound_commit.sql"),
      "CREATE OR REPLACE FUNCTION public.v2_upsert_sms_comms_preferences("
    ));
    await pool.query(migration("20261209200000_v2_execute_goal_plan.sql"));
    const before = await checksums();
    expect(before.refine).toBe(REFINE_BEFORE);
    expect(before.apply).toBe(APPLY_BEFORE);
    expect(before.objective).toBe(OBJECTIVE);
    await pool.query(`
      ALTER TABLE public.v2_win
        ADD COLUMN IF NOT EXISTS source_type text,
        ADD COLUMN IF NOT EXISTS source_message_sid text,
        ADD COLUMN IF NOT EXISTS source_message_id uuid,
        ADD COLUMN IF NOT EXISTS source_event_id uuid,
        ADD COLUMN IF NOT EXISTS occurred_at timestamptz,
        ADD COLUMN IF NOT EXISTS action_fact text,
        ADD COLUMN IF NOT EXISTS why_meaningful text,
        ADD COLUMN IF NOT EXISTS display_title text,
        ADD COLUMN IF NOT EXISTS display_body text,
        ADD COLUMN IF NOT EXISTS display_body_is_archival_detail boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS occurred_local_date date,
        ADD COLUMN IF NOT EXISTS occurred_time_known boolean NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS supporting_quote text,
        ADD COLUMN IF NOT EXISTS relationship_type text,
        ADD COLUMN IF NOT EXISTS recognition_mode text,
        ADD COLUMN IF NOT EXISTS candidate_ordinal smallint,
        ADD COLUMN IF NOT EXISTS idempotency_key text,
        ADD COLUMN IF NOT EXISTS schema_version text,
        ADD COLUMN IF NOT EXISTS win_kind text,
        ADD COLUMN IF NOT EXISTS hidden_at timestamptz,
        ADD COLUMN IF NOT EXISTS hidden_reason text,
        ADD COLUMN IF NOT EXISTS user_edited_at timestamptz,
        ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE public.v2_win ALTER COLUMN win_text DROP NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_v2_win_idempotency_key ON public.v2_win (idempotency_key);
      CREATE TABLE IF NOT EXISTS public.v2_win_revision (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        win_id uuid,
        clerk_user_id text,
        edited_at timestamptz NOT NULL DEFAULT now(),
        previous_display_title text,
        previous_display_body text,
        previous_occurred_at timestamptz,
        previous_commitment_id uuid,
        previous_supporting_quote text,
        previous_action_fact text,
        previous_why_meaningful text,
        previous_relationship_type text,
        editor_source text,
        previous_occurred_local_date date,
        previous_occurred_time_known boolean
      );
    `);
    await pool.query(migration("20261214160000_v2_goal_day_completion.sql"));
    await pool.query(migration("20261215210000_v2_universal_goal_day_completion.sql"));
    const protectedBefore = await checksums();
    expect(protectedBefore.snapshot).toBe(SNAPSHOT);
    expect(protectedBefore.setter).toBe(SETTER);
    expect(protectedBefore.writer).toBe(WRITER);
    expect(protectedBefore.batch).toBe(BATCH);
    expect(protectedBefore.refine).toBe(REFINE_BEFORE);
    expect(protectedBefore.apply).toBe(APPLY_BEFORE);
    expect(protectedBefore.objective).toBe(OBJECTIVE);
    const companionsBefore = await companionChecksums();
    expect(companionsBefore.v2_lock_member_goal_mutation).toBe(PRODUCTION_LOCK);
    await expectProductionLock();
    await pool.query(migration("20261216120000_v2_goal_purpose_and_roster.sql"));
    const companionsAfter = await companionChecksums();
    await expectProductionLock();
    expect(companionsAfter).toEqual(companionsBefore);
    expect(companionsAfter).toMatchObject({
      v2_refine_sms_goal: "f64459489963c5471bb2cfccd9e7bbdd",
      v2_apply_sms_goal_operation: "dd7cbac7cb79daf77fb2cff1ffb5913d",
      v2_apply_sms_goal_objective: "e7a5562ecf1bdd62ae977524a365f56a",
      v2_execute_goal_plan: "e771e6cf1228167c554b16645854e38d",
      v2_record_outbound_accountability_question: "16a415cc1d88aefd870c13d756ba13e3",
      v2_lock_member_goal_mutation: PRODUCTION_LOCK,
      sms_account_deletion_member_blocked: "4bdd98eefbe4efd4fd822b1e63372d71",
      v2_goal_outcome_event_kept: "6131838b63adc5d2149424b24802f543",
    });
    const after = await checksums();
    expect(after.snapshot).toBe(SNAPSHOT);
    expect(after.setter).toBe(SETTER);
    expect(after.writer).toBe(WRITER);
    expect(after.batch).toBe(BATCH);
    expect(after.objective).toBe(OBJECTIVE);
    expect(after.refine).toBe(REFINE_AFTER);
    expect(after.apply).toBe(APPLY_AFTER);
    expect(after.refineArgs).toBe("p_clerk_user_id text, p_commitment_id uuid, p_behavior_statement text, p_expected_updated_at timestamp with time zone, p_request_id text, p_confirmation_message_sid text, p_turn_message_sid text, p_turn_token uuid, p_title text, p_cadence_kind text, p_objective_posture text, p_objective_text text");
    expect(after.applyArgs).toBe("p_clerk_user_id text, p_operation text, p_request_id text, p_commitment_id uuid, p_behavior_statement text, p_title text, p_expected_updated_at timestamp with time zone, p_incoming_commitment_id uuid, p_incoming_expected_updated_at timestamp with time zone, p_turn_message_sid text, p_turn_token uuid, p_cadence_kind text, p_objective_posture text, p_objective_text text, p_expected_active_roster jsonb");
    installed.refine = after.refine;
    installed.apply = after.apply;
  }, 180000);

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query(`
      TRUNCATE TABLE
        public.v2_commitment_event,
        public.v2_win,
        public.v2_commitment_sms_thread_memory,
        public.v2_refresh_outbound_intent_snapshot,
        public.user_accountability_season,
        public.v2_commitment,
        public.sms_inbound_coach_jobs,
        public.sms_inbound_messages,
        public.sms_identities,
        public.account_deletion_requests
      RESTART IDENTITY CASCADE
    `);
  });

  async function expectProductionLock() {
    const result = await pool.query(`
      SELECT md5(pg_get_functiondef(p.oid)) AS def_md5,
             pg_get_function_identity_arguments(p.oid) AS args,
             pg_get_function_result(p.oid) AS result,
             p.pronargdefaults,
             p.prosecdef,
             p.provolatile,
             p.proconfig,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
             has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_execute
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'v2_lock_member_goal_mutation'
    `);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      def_md5: PRODUCTION_LOCK,
      args: "p_clerk_user_id text",
      result: "text",
      pronargdefaults: 0,
      prosecdef: false,
      provolatile: "v",
      proconfig: ["search_path=public"],
      public_execute: false,
      anon_execute: false,
      authenticated_execute: false,
      service_role_execute: true,
    });
  }

  async function companionChecksums() {
    const result = await pool.query(`
      SELECT p.proname, md5(pg_get_functiondef(p.oid)) AS def_md5
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'v2_refine_sms_goal',
          'v2_apply_sms_goal_operation',
          'v2_apply_sms_goal_objective',
          'v2_execute_goal_plan',
          'v2_record_outbound_accountability_question',
          'v2_lock_member_goal_mutation',
          'sms_account_deletion_member_blocked',
          'v2_goal_outcome_event_kept'
        )
    `);
    return Object.fromEntries(result.rows.map((item) => [String(item.proname), String(item.def_md5)]));
  }

  async function checksums() {
    const result = await pool.query(`
      SELECT p.proname,
             md5(pg_get_functiondef(p.oid)) AS def_md5,
             pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'v2_refine_goal',
          'v2_apply_goal_operation',
          'v2_apply_goal_objective',
          'v2_goal_day_completion_snapshot',
          'v2_set_goal_day_completion',
          'v2_record_accomplishments',
          'v2_goal_day_completion_snapshots'
        )
    `);
    const byName = new Map(result.rows.map((item) => [String(item.proname), item]));
    return {
      refine: String(byName.get("v2_refine_goal")?.def_md5),
      refineArgs: String(byName.get("v2_refine_goal")?.args),
      apply: String(byName.get("v2_apply_goal_operation")?.def_md5),
      applyArgs: String(byName.get("v2_apply_goal_operation")?.args),
      objective: String(byName.get("v2_apply_goal_objective")?.def_md5),
      snapshot: String(byName.get("v2_goal_day_completion_snapshot")?.def_md5),
      setter: String(byName.get("v2_set_goal_day_completion")?.def_md5),
      writer: String(byName.get("v2_record_accomplishments")?.def_md5),
      batch: String(byName.get("v2_goal_day_completion_snapshots")?.def_md5),
    };
  }

  async function goal(args: {
    clerk: string;
    status?: string;
    behavior?: string;
    title?: string;
    cadence?: string;
    posture?: string | null;
    purpose?: string | null;
  }) {
    const inserted = await pool.query(
      `INSERT INTO public.v2_commitment (
         clerk_user_id, status, title, commitment_type, behavior_statement, cadence_kind, source,
         overarching_objective, objective_posture
       ) VALUES ($1, $2, $3, 'accountability', $4, $5, 'member_goal', $6, $7)
       RETURNING id::text, to_jsonb(updated_at)#>>'{}' AS updated_at`,
      [
        args.clerk,
        args.status ?? "active",
        args.title ?? "Read",
        args.behavior ?? "Read ten minutes",
        args.cadence ?? "daily",
        args.purpose ?? null,
        args.posture ?? null,
      ]
    );
    return { id: String(inserted.rows[0]?.id), updatedAt: String(inserted.rows[0]?.updated_at) };
  }

  async function row(id: string) {
    const result = await pool.query(
      `SELECT id::text, status, behavior_statement, title, cadence_kind,
              overarching_objective, objective_posture,
              to_jsonb(updated_at)#>>'{}' AS updated_at,
              pending_resolution_kind,
              to_jsonb(pending_resolution_created_at)#>>'{}' AS pending_resolution_created_at,
              to_jsonb(pending_resolution_expires_at)#>>'{}' AS pending_resolution_expires_at,
              pending_resolution_payload,
              adaptive_proposal_text,
              to_jsonb(adaptive_proposal_expires_at)#>>'{}' AS adaptive_proposal_expires_at,
              adaptive_ask_text,
              to_jsonb(adaptive_ask_expires_at)#>>'{}' AS adaptive_ask_expires_at,
              to_jsonb(blocker_capture_expires_at)#>>'{}' AS blocker_capture_expires_at,
              refresh_session,
              accountability_phase,
              member_deleted_at
       FROM public.v2_commitment WHERE id = $1`,
      [id]
    );
    return result.rows[0];
  }

  async function refine(args: {
    clerk: string;
    id: string;
    behavior: string;
    expected: string;
    request: string;
    title?: string | null;
    cadence?: string | null;
    posture?: string | null;
    purpose?: string | null;
    confirmation?: string | null;
    turnSid?: string | null;
    turnToken?: string | null;
  }) {
    const result = await pool.query(
      `SELECT outcome, commitment_id::text, behavior_statement, current_behavior_statement,
              previous_behavior_statement, to_jsonb(updated_at)#>>'{}' AS updated_at
       FROM public.v2_refine_goal($1, $2, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        args.clerk,
        args.id,
        args.behavior,
        args.expected,
        args.request,
        args.confirmation ?? null,
        args.turnSid ?? null,
        args.turnToken ?? null,
        args.title ?? null,
        args.cadence ?? null,
        args.posture === undefined ? null : args.posture,
        args.purpose === undefined ? null : args.purpose,
      ]
    );
    return result.rows[0];
  }

  async function apply(args: {
    clerk: string;
    operation: string;
    behavior?: string | null;
    id?: string | null;
    title?: string | null;
    request: string;
    expected?: string | null;
    incoming?: string | null;
    incomingExpected?: string | null;
    cadence?: string | null;
    posture?: string | null;
    purpose?: string | null;
    roster?: unknown;
  }) {
    const result = await pool.query(
      `SELECT outcome, operation, result_commitment_id::text, result_incoming_commitment_id::text,
              goal_status, incoming_goal_status, current_active_count, current_goal_status
       FROM public.v2_apply_goal_operation(
         $1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9::timestamptz, NULL, NULL, $10, $11, $12, $13::jsonb
       )`,
      [
        args.clerk,
        args.operation,
        args.request,
        args.id ?? null,
        args.behavior ?? null,
        args.title ?? null,
        args.expected ?? null,
        args.incoming ?? null,
        args.incomingExpected ?? null,
        args.cadence ?? null,
        args.posture === undefined ? null : args.posture,
        args.purpose === undefined ? null : args.purpose,
        args.roster === undefined ? null : JSON.stringify(args.roster),
      ]
    );
    return result.rows[0];
  }

  async function events(id: string) {
    const result = await pool.query(
      `SELECT event_type, payload_json
       FROM public.v2_commitment_event
       WHERE commitment_id = $1
       ORDER BY created_at, event_type`,
      [id]
    );
    return result.rows;
  }

  function phoneFor(clerk: string): string {
    let hash = 0n;
    for (const char of clerk) hash = (hash * 131n + BigInt(char.charCodeAt(0))) % 10000000000n;
    return `+1${hash.toString().padStart(10, "0")}`;
  }

  async function ownJob(clerk: string, authorization?: ReturnType<typeof buildGoalPlanAuthorization>, sid = `SM${randomUUID().replace(/-/g, "")}`) {
    const token = randomUUID();
    const phone = phoneFor(clerk);
    await pool.query(
      `INSERT INTO public.sms_identities (clerk_user_id, phone_number, sms_enabled, stopped_at, sms_consent_boundary)
       SELECT $1, $2, true, NULL, NULL
       FROM (SELECT set_config('summitt.consent_authority', 'transition', true) AS armed) armed`,
      [clerk, phone]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ($1, $2, $3, 'fixture', clock_timestamp())`,
      [sid, clerk, phone]
    );
    const received = await pool.query(`SELECT received_at FROM public.sms_inbound_messages WHERE message_sid = $1`, [sid]);
    await pool.query(
      `UPDATE public.sms_identities
       SET sms_consent_boundary = jsonb_build_object(
         'version', 'sms_consent_boundary_v1',
         'eligible_after', to_jsonb($2::timestamptz - interval '1 second'),
         'last_event', jsonb_build_object(
           'ordered_at', to_jsonb($2::timestamptz - interval '1 second'),
           'applied_at', to_jsonb(clock_timestamp()),
           'kind', 'identity_created',
           'message_sid', NULL,
           'command', 'identity_created'
         )
       )
       WHERE phone_number = $1::text`,
      [phone, received.rows[0]?.received_at]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, from_phone, member_turn_token, member_turn_lease_until, status, updated_at
       ) VALUES ($1, $2, $3, $4, clock_timestamp() + interval '10 minutes', 'processing', clock_timestamp())`,
      [sid, clerk, phone, token]
    );
    const decision = {
      version: "inbound_sol_decision_v1",
      goal_change: null,
      goal_request_id: `req-${sid}`,
      brief: null,
      accomplishment_ids: [],
      ...(authorization ? { goal_plan_authorization: authorization } : {}),
    };
    const saved = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, NULL) AS revision",
      [sid, token, JSON.stringify(decision)]
    );
    return { sid, token, revision: Number(saved.rows[0]?.revision) };
  }

  it("locks the installed Migration B checksums and leaves protected functions unchanged", async () => {
    const after = await checksums();
    expect(after.refine).toBe(installed.refine);
    expect(after.apply).toBe(installed.apply);
    expect(after.objective).toBe(OBJECTIVE);
    expect(after.snapshot).toBe(SNAPSHOT);
    expect(after.setter).toBe(SETTER);
    expect(after.writer).toBe(WRITER);
    expect(after.batch).toBe(BATCH);
    const grants = await pool.query(`
      SELECT p.proname,
             has_function_privilege('public', p.oid, 'execute') AS public_exec,
             has_function_privilege('anon', p.oid, 'execute') AS anon_exec,
             has_function_privilege('authenticated', p.oid, 'execute') AS auth_exec,
             has_function_privilege('service_role', p.oid, 'execute') AS service_exec,
             p.prosecdef AS definer
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('v2_refine_goal', 'v2_apply_goal_operation')
    `);
    expect(grants.rows).toEqual([
      expect.objectContaining({ proname: "v2_apply_goal_operation", public_exec: false, anon_exec: false, auth_exec: false, service_exec: true, definer: false }),
      expect.objectContaining({ proname: "v2_refine_goal", public_exec: false, anon_exec: false, auth_exec: false, service_exec: true, definer: false }),
    ]);
    const overloads = await pool.query(`
      SELECT proname, count(*)::int AS n
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND proname IN ('v2_refine_goal', 'v2_apply_goal_operation')
      GROUP BY proname
    `);
    expect(overloads.rows.every((item) => item.n === 1)).toBe(true);
  });

  it("keeps omitted purpose exactly, including achieved, declined, deferred, and unknown", async () => {
    const clerk = "user_b_omit";
    for (const stored of [
      { posture: "achieved", purpose: "Finish the book" },
      { posture: "declined", purpose: null },
      { posture: "deferred", purpose: null },
      { posture: "established", purpose: "Read more" },
      { posture: null, purpose: null },
    ]) {
      const item = await goal({ clerk, ...stored, behavior: `Read ${stored.posture ?? "unknown"}` });
      const before = await row(item.id);
      const result = await refine({
        clerk,
        id: item.id,
        behavior: String(before?.behavior_statement),
        expected: item.updatedAt,
        request: `omit-${stored.posture ?? "unknown"}`,
      });
      expect(result?.outcome).toBe("unchanged");
      const after = await row(item.id);
      expect(after?.objective_posture).toBe(stored.posture);
      expect(after?.overarching_objective).toBe(stored.purpose);
      expect(after?.updated_at).toBe(item.updatedAt);
    }
  });

  it("rejects contradictory purpose text and writes nothing", async () => {
    const clerk = "user_b_contradict";
    const item = await goal({ clerk, posture: "established", purpose: "Keep reading" });
    const before = await row(item.id);
    const result = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "contradict",
      posture: "none",
      purpose: "This text must not be discarded",
    });
    expect(result?.outcome).toBe("invalid_input");
    expect(await row(item.id)).toMatchObject({
      objective_posture: "established",
      overarching_objective: "Keep reading",
      updated_at: before?.updated_at,
      behavior_statement: "Read ten minutes",
    });
    expect(await events(item.id)).toEqual([]);
    const missingPosture = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "no-posture",
      posture: null,
      purpose: "A purpose",
    });
    expect(missingPosture?.outcome).toBe("invalid_input");
    const shortText = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "short-purpose",
      posture: "established",
      purpose: "A",
    });
    expect(shortText?.outcome).toBe("invalid_input");
    expect((await row(item.id))?.overarching_objective).toBe("Keep reading");
  });

  it("changes purpose only without closing the question, pending state, overlay, or refresh", async () => {
    const clerk = "user_b_purpose_only";
    const item = await goal({ clerk, posture: "established", purpose: "Read more" });
    const sid = "SMconfirm-purpose";
    await pool.query(
      `UPDATE public.v2_commitment
       SET pending_resolution_kind = 'goal_change',
           pending_resolution_created_at = clock_timestamp(),
           pending_resolution_expires_at = clock_timestamp() + interval '1 day',
           pending_resolution_payload = jsonb_build_object(
             'source', 'sms_inbound',
             'inbound_message_sid', $2::text,
             'sol_goal_intent', 'refine',
             'sol_goal_id', id::text,
             'candidate_behavior_statement', behavior_statement
           ),
           adaptive_proposal_text = 'Try mornings',
           adaptive_proposal_expires_at = clock_timestamp() + interval '1 day',
           adaptive_ask_text = 'Which morning?',
           adaptive_ask_expires_at = clock_timestamp() + interval '1 day',
           blocker_capture_expires_at = clock_timestamp() + interval '1 day',
           refresh_session = '{"step":"open"}'::jsonb
       WHERE id = $1`,
      [item.id, sid]
    );
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory (
         commitment_id, clerk_user_id, open_question_pending, open_question_text, open_question_asked_at
       ) VALUES ($1, $2, true, 'Did you read?', clock_timestamp() - interval '3 hours')`,
      [item.id, clerk]
    );
    const inbound = "SMin-purpose";
    const outbound = "SMout-purpose";
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, outbound_message_sid, reply_body, sent_at, status, accepted_coaching_decision
       ) VALUES ($1, $2, $3, 'Did you read today?', clock_timestamp() - interval '1 hour', 'sent', $4::jsonb)`,
      [inbound, clerk, outbound, JSON.stringify({ outbound_reply: { body: "Did you read today?", question_goal_id: item.id } })]
    );
    const live = await row(item.id);
    const result = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(live?.updated_at),
      request: "purpose-only",
      posture: "established",
      purpose: "Finish the shelf",
      confirmation: sid,
    });
    expect(result?.outcome).toBe("refined");
    const after = await row(item.id);
    expect(after?.overarching_objective).toBe("Finish the shelf");
    expect(after?.behavior_statement).toBe("Read ten minutes");
    expect(after?.updated_at).not.toBe(live?.updated_at);
    expect(after).toMatchObject({
      pending_resolution_kind: live?.pending_resolution_kind,
      pending_resolution_created_at: live?.pending_resolution_created_at,
      pending_resolution_expires_at: live?.pending_resolution_expires_at,
      pending_resolution_payload: live?.pending_resolution_payload,
      adaptive_proposal_text: live?.adaptive_proposal_text,
      adaptive_proposal_expires_at: live?.adaptive_proposal_expires_at,
      adaptive_ask_text: live?.adaptive_ask_text,
      adaptive_ask_expires_at: live?.adaptive_ask_expires_at,
      blocker_capture_expires_at: live?.blocker_capture_expires_at,
      refresh_session: live?.refresh_session,
      accountability_phase: live?.accountability_phase,
    });
    const memory = await pool.query(
      `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [item.id]
    );
    expect(memory.rows[0]?.open_question_pending).toBe(true);
    const refined = (await events(item.id)).find((event) => event.event_type === "goal_refined");
    const payload = refined?.payload_json as Record<string, unknown>;
    expect(payload?.behavior_statement).toBe("Read ten minutes");
    expect(payload?.previous_behavior_statement).toBe("Read ten minutes");
    expect(payload?.applied_cadence_kind).toBe("daily");
    expect(payload?.previous_cadence_kind).toBe("daily");
    expect(payload?.applied_objective_text).toBe("Finish the shelf");
    expect(payload?.previous_objective_text).toBe("Read more");
    expect(payload?.exclude_from_proof_curation).toBe(true);
    expect(payload?.accountability_outcome).toBe(false);

    const eventTime = await pool.query(
      `SELECT occurred_at > (SELECT sent_at FROM public.sms_inbound_coach_jobs WHERE message_sid = $2) AS after_question
       FROM public.v2_commitment_event WHERE commitment_id = $1 AND event_type = 'goal_refined'`,
      [item.id, inbound]
    );
    expect(eventTime.rows[0]?.after_question).toBe(true);
    const bound = await pool.query(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, 'inbound_coach_job', $2)`,
      [clerk, inbound]
    );
    expect(bound.rows[0]).toMatchObject({ outcome: "recorded", reason: "replaced" });
    const reloaded = await row(item.id);
    const stale = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(live?.updated_at),
      request: "stale-after-purpose",
      posture: "established",
      purpose: "A later aim",
    });
    expect(stale?.outcome).toBe("conflict_stale");
    const next = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(reloaded?.updated_at),
      request: "reloaded-after-purpose",
      posture: "established",
      purpose: "A later aim",
    });
    expect(next?.outcome).toBe("refined");
    expect((await row(item.id))?.behavior_statement).toBe("Read ten minutes");
    expect((await row(item.id))?.overarching_objective).toBe("A later aim");
    expect((await row(item.id))?.pending_resolution_kind).toBe("goal_change");

    const turnClerk = "user_b_purpose_turn";
    const turnGoal = await goal({ clerk: turnClerk, posture: "established", purpose: "Before the turn" });
    const turnJob = await ownJob(turnClerk);
    await pool.query(
      `UPDATE public.v2_commitment
       SET pending_resolution_kind = 'goal_change',
           pending_resolution_created_at = clock_timestamp(),
           pending_resolution_expires_at = clock_timestamp() + interval '1 day',
           pending_resolution_payload = jsonb_build_object(
             'source', 'sms_inbound',
             'inbound_message_sid', $2::text,
             'sol_goal_intent', 'refine',
             'sol_goal_id', id::text,
             'candidate_behavior_statement', 'A different action'
           )
       WHERE id = $1`,
      [turnGoal.id, turnJob.sid]
    );
    const turnLive = await row(turnGoal.id);
    const turned = await refine({
      clerk: turnClerk,
      id: turnGoal.id,
      behavior: "Read ten minutes",
      expected: String(turnLive?.updated_at),
      request: "purpose-with-turn",
      posture: "established",
      purpose: "After the turn",
      confirmation: turnJob.sid,
      turnSid: turnJob.sid,
      turnToken: turnJob.token,
    });
    expect(turned?.outcome).toBe("refined");
    expect(await row(turnGoal.id)).toMatchObject({
      behavior_statement: "Read ten minutes",
      overarching_objective: "After the turn",
      pending_resolution_kind: "goal_change",
    });
  });

  it("still rejects an omitted-purpose edit while a proposal, overlay, or refresh is open", async () => {
    const clerk = "user_b_legacy_guard";
    const proposal = await goal({ clerk, behavior: "Walk the block" });
    await pool.query(
      `UPDATE public.v2_commitment
       SET adaptive_proposal_text = 'Walk earlier',
           adaptive_proposal_expires_at = clock_timestamp() + interval '1 day'
       WHERE id = $1`,
      [proposal.id]
    );
    const rejected = await refine({
      clerk,
      id: proposal.id,
      behavior: "Walk farther",
      expected: proposal.updatedAt,
      request: "legacy-proposal",
    });
    expect(rejected?.outcome).toBe("conflict_pending");
    expect((await row(proposal.id))?.behavior_statement).toBe("Walk the block");

    const refresh = await goal({ clerk, behavior: "Stretch" });
    await pool.query(`UPDATE public.v2_commitment SET refresh_session = '{"step":"ask"}'::jsonb WHERE id = $1`, [refresh.id]);
    const live = await row(refresh.id);
    const blocked = await refine({
      clerk,
      id: refresh.id,
      behavior: "Stretch longer",
      expected: String(live?.updated_at),
      request: "legacy-refresh",
    });
    expect(blocked?.outcome).toBe("conflict_refresh_session");

    const overlay = await goal({ clerk, behavior: "Hold the overlay" });
    await pool.query(
      `UPDATE public.v2_commitment
       SET adaptive_ask_text = 'Which day?',
           adaptive_ask_expires_at = clock_timestamp() + interval '1 day'
       WHERE id = $1`,
      [overlay.id]
    );
    const overlayLive = await row(overlay.id);
    const overlayBlocked = await refine({
      clerk,
      id: overlay.id,
      behavior: "Change despite the overlay",
      expected: String(overlayLive?.updated_at),
      request: "legacy-overlay",
    });
    expect(overlayBlocked?.outcome).toBe("conflict_temporary_overlay");
    expect((await row(overlay.id))?.behavior_statement).toBe("Hold the overlay");

    const blocker = await goal({ clerk, behavior: "Hold the blocker" });
    await pool.query(
      `UPDATE public.v2_commitment
       SET blocker_capture_expires_at = clock_timestamp() + interval '1 day'
       WHERE id = $1`,
      [blocker.id]
    );
    const blockerLive = await row(blocker.id);
    const blockerBlocked = await refine({
      clerk,
      id: blocker.id,
      behavior: "Change despite the blocker",
      expected: String(blockerLive?.updated_at),
      request: "legacy-blocker",
    });
    expect(blockerBlocked?.outcome).toBe("conflict_pending");
    expect((await row(blocker.id))?.behavior_statement).toBe("Hold the blocker");
  });

  it("clears the open question when the action changes and keeps it for a matching replay", async () => {
    const clerk = "user_b_action";
    const item = await goal({ clerk });
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory (commitment_id, clerk_user_id, open_question_pending)
       VALUES ($1, $2, true)`,
      [item.id, clerk]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, outbound_message_sid, reply_body, sent_at, status, accepted_coaching_decision
       ) VALUES ('SMin-action', $1, 'SMout-action', 'Did the action change?', clock_timestamp() - interval '1 day', 'sent', $2::jsonb)`,
      [clerk, JSON.stringify({ outbound_reply: { body: "Did the action change?", question_goal_id: item.id } })]
    );
    const changed = await refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request: "action-change",
      posture: "none",
      purpose: null,
    });
    expect(changed?.outcome).toBe("refined");
    const memory = await pool.query(
      `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [item.id]
    );
    expect(memory.rows[0]?.open_question_pending).toBe(false);
    const blockedBind = await pool.query(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, 'inbound_coach_job', 'SMin-action')`,
      [clerk]
    );
    expect(blockedBind.rows[0]).toMatchObject({ outcome: "left_in_place", reason: "goal_lifecycle" });
    const again = await refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request: "action-change",
      posture: "none",
      purpose: null,
    });
    expect(again?.outcome).toBe("replayed");
    const conflict = await refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request: "action-change",
      posture: "established",
      purpose: "A different purpose",
    });
    expect(conflict?.outcome).toBe("idempotency_conflict");
  });

  it("replays a purpose-only change from the actual stored difference", async () => {
    const clerk = "user_b_replay";
    const item = await goal({ clerk, posture: null, purpose: null });
    const first = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "purpose-replay",
      posture: "established",
      purpose: "Read widely",
    });
    expect(first?.outcome).toBe("refined");
    const second = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "purpose-replay",
      posture: "established",
      purpose: "Read widely",
    });
    expect(second?.outcome).toBe("replayed");
    expect((await events(item.id)).filter((event) => event.event_type === "goal_refined")).toHaveLength(1);
    const after = await row(item.id);
    expect(after?.overarching_objective).toBe("Read widely");
    expect(after?.objective_posture).toBe("established");
  });

  it("replays a historical receipt that has no purpose fields and rejects an explicit purpose on that id", async () => {
    const clerk = "user_b_history";
    const item = await goal({ clerk, behavior: "Read twenty minutes", posture: "established", purpose: "Keep going" });
    const request = "historical-refine";
    const key = `goal_op:v1:${clerk.length}:${clerk}:${request.length}:${request}`;
    await pool.query(
      `INSERT INTO public.v2_commitment_event (
         commitment_id, clerk_user_id, event_type, source, idempotency_key, payload_json
       ) VALUES ($1, $2, 'goal_refined', 'server', $3, $4::jsonb)`,
      [item.id, clerk, key, JSON.stringify({
        operation: "goal_refine",
        request_id: request,
        clerk_user_id: clerk,
        commitment_id: item.id,
        behavior_statement: "Read twenty minutes",
        previous_behavior_statement: "Read ten minutes",
        title: null,
        cadence_kind: null,
        expected_updated_at: item.updatedAt,
        result_updated_at: item.updatedAt,
        exclude_from_proof_curation: true,
        accountability_outcome: false,
      })]
    );
    const replayed = await refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request,
    });
    expect(replayed?.outcome).toBe("replayed");
    expect((await row(item.id))?.overarching_objective).toBe("Keep going");
    const explicit = await refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request,
      posture: "none",
      purpose: null,
    });
    expect(explicit?.outcome).toBe("idempotency_conflict");
  });

  it("rolls back a purpose change when the receipt insert fails", async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.v2_test_fail_goal_refined() RETURNS trigger
      LANGUAGE plpgsql AS $fail$
      BEGIN
        IF NEW.clerk_user_id = 'user_b_fail' AND NEW.event_type = 'goal_refined' THEN
          RAISE EXCEPTION 'forced_persistence_failure';
        END IF;
        RETURN NEW;
      END;
      $fail$;
      DROP TRIGGER IF EXISTS v2_test_fail_goal_refined ON public.v2_commitment_event;
      CREATE TRIGGER v2_test_fail_goal_refined
      BEFORE INSERT ON public.v2_commitment_event
      FOR EACH ROW EXECUTE FUNCTION public.v2_test_fail_goal_refined();
    `);
    try {
      const clerk = "user_b_fail";
      const item = await goal({ clerk, posture: "established", purpose: "Start" });
      await pool.query(
        `INSERT INTO public.v2_commitment_sms_thread_memory (commitment_id, clerk_user_id, open_question_pending)
         VALUES ($1, $2, true)`,
        [item.id, clerk]
      );
      await expect(refine({
        clerk,
        id: item.id,
        behavior: "Read ten minutes",
        expected: item.updatedAt,
        request: "forced-fail",
        posture: "established",
        purpose: "Continue",
      })).rejects.toThrow(/forced_persistence_failure/);
      const after = await row(item.id);
      expect(after?.overarching_objective).toBe("Start");
      expect(after?.updated_at).toBe(item.updatedAt);
      expect(await events(item.id)).toEqual([]);
      const memory = await pool.query(
        `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
        [item.id]
      );
      expect(memory.rows[0]?.open_question_pending).toBe(true);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS v2_test_fail_goal_refined ON public.v2_commitment_event");
    }
  });

  it("creates, saves, and replaces with purpose in one transaction", async () => {
    const clerk = "user_b_create";
    const created = await apply({
      clerk,
      operation: "create_active",
      behavior: "Read ten minutes",
      title: "Read",
      request: "create-purpose",
      posture: "established",
      purpose: "Know the subject",
    });
    expect(created?.outcome).toBe("created");
    const createdRow = await row(String(created?.result_commitment_id));
    expect(createdRow).toMatchObject({
      status: "active",
      overarching_objective: "Know the subject",
      objective_posture: "established",
    });
    const omitted = await apply({
      clerk: "user_b_create_omitted",
      operation: "create_active",
      behavior: "Walk the block",
      title: "Walk",
      request: "create-omitted",
    });
    expect(omitted?.outcome).toBe("created");
    expect(await row(String(omitted?.result_commitment_id))).toMatchObject({
      status: "active",
      overarching_objective: null,
      objective_posture: null,
    });

    const first = await goal({ clerk: "user_b_saved", behavior: "One" });
    const second = await goal({ clerk: "user_b_saved", behavior: "Two" });
    const third = await goal({ clerk: "user_b_saved", behavior: "Three" });
    const saved = await apply({
      clerk: "user_b_saved",
      operation: "create_saved",
      behavior: "A personal goal",
      title: "Other",
      request: "saved-purpose",
      posture: "established",
      purpose: "Only for me",
    });
    expect(saved?.outcome).toBe("created");
    expect((await row(String(saved?.result_commitment_id)))?.status).toBe("paused");
    for (const id of [first.id, second.id, third.id]) {
      expect((await row(id))?.status).toBe("active");
    }
    const blocked = await apply({
      clerk: "user_b_saved",
      operation: "create_active",
      behavior: "A fourth main goal",
      title: "Fourth",
      request: "fourth-main",
    });
    expect(blocked?.outcome).toBe("capacity_reached");
    const activeCount = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_commitment
       WHERE clerk_user_id = 'user_b_saved' AND status = 'active' AND member_deleted_at IS NULL`
    );
    expect(activeCount.rows[0]?.n).toBe(3);

    const outgoing = await goal({ clerk: "user_b_replace", posture: "established", purpose: "Old aim", behavior: "Old action" });
    await pool.query(
      `INSERT INTO public.v2_win (clerk_user_id, commitment_id, win_text) VALUES ('user_b_replace', $1, 'Kept win')`,
      [outgoing.id]
    );
    const replaced = await apply({
      clerk: "user_b_replace",
      operation: "replace",
      id: outgoing.id,
      expected: outgoing.updatedAt,
      behavior: "New action",
      title: "New",
      request: "replace-purpose",
      posture: "established",
      purpose: "New aim",
    });
    expect(replaced?.outcome).toBe("replaced");
    expect((await row(outgoing.id))?.status).toBe("paused");
    expect((await row(outgoing.id))?.overarching_objective).toBe("Old aim");
    const incoming = await row(String(replaced?.result_incoming_commitment_id));
    expect(incoming).toMatchObject({ status: "active", overarching_objective: "New aim", objective_posture: "established" });
    const wins = await pool.query(`SELECT commitment_id::text FROM public.v2_win WHERE clerk_user_id = 'user_b_replace'`);
    expect(wins.rows).toEqual([{ commitment_id: outgoing.id }]);

    const stale = await goal({ clerk: "user_b_bad_replace", behavior: "Stay" });
    const invalid = await apply({
      clerk: "user_b_bad_replace",
      operation: "replace",
      id: stale.id,
      expected: stale.updatedAt,
      behavior: "Would replace",
      request: "bad-purpose",
      posture: "none",
      purpose: "Not allowed with none",
    });
    expect(invalid?.outcome).toBe("invalid_input");
    expect((await row(stale.id))?.status).toBe("active");
    const count = await pool.query(`SELECT count(*)::int AS n FROM public.v2_commitment WHERE clerk_user_id = 'user_b_bad_replace'`);
    expect(count.rows[0]?.n).toBe(1);
  });

  it("rejects a stale reviewed roster and replays the exact successful replacement", async () => {
    const clerk = "user_b_roster";
    const a = await goal({ clerk, behavior: "Alpha" });
    const b = await goal({ clerk, behavior: "Beta" });
    const c = await goal({ clerk, behavior: "Gamma" });
    const roster = [
      { id: c.id, updated_at: c.updatedAt },
      { id: a.id, updated_at: a.updatedAt },
      { id: b.id, updated_at: b.updatedAt },
    ];
    const stale = await apply({
      clerk,
      operation: "replace",
      id: a.id,
      expected: a.updatedAt,
      behavior: "Replacement",
      title: "Replacement",
      request: "stale-roster",
      roster: roster.map((item) => item.id === b.id ? { ...item, updated_at: "2020-01-01T00:00:00.000Z" } : item),
    });
    expect(stale?.outcome).toBe("conflict_stale");
    expect((await row(a.id))?.status).toBe("active");
    const replaced = await apply({
      clerk,
      operation: "replace",
      id: a.id,
      expected: a.updatedAt,
      behavior: "Replacement",
      title: "Replacement",
      request: "fresh-roster",
      posture: "established",
      purpose: "A new aim",
      roster,
    });
    expect(replaced?.outcome).toBe("replaced");
    const retry = await apply({
      clerk,
      operation: "replace",
      id: a.id,
      expected: a.updatedAt,
      behavior: "Replacement",
      title: "Replacement",
      request: "fresh-roster",
      posture: "established",
      purpose: "A new aim",
      roster,
    });
    expect(retry?.outcome).toBe("replayed");
    const different = await apply({
      clerk,
      operation: "replace",
      id: a.id,
      expected: a.updatedAt,
      behavior: "Replacement",
      title: "Replacement",
      request: "fresh-roster",
      posture: "established",
      purpose: "A new aim",
      roster: roster.slice(0, 2),
    });
    expect(different?.outcome).toBe("idempotency_conflict");
    const malformed = await apply({
      clerk,
      operation: "pause",
      id: b.id,
      expected: b.updatedAt,
      request: "bad-roster",
      roster: [{ id: b.id, updated_at: b.updatedAt }, { id: b.id, updated_at: b.updatedAt }],
    });
    expect(malformed?.outcome).toBe("invalid_input");
    expect((await row(b.id))?.status).toBe("active");
  });

  it("keeps omitted roster and omitted purpose on existing lifecycle operations", async () => {
    const clerk = "user_b_lifecycle";
    const item = await goal({ clerk, posture: "achieved", purpose: "Already done" });
    const paused = await apply({
      clerk,
      operation: "pause",
      id: item.id,
      expected: item.updatedAt,
      request: "pause-omit",
    });
    expect(paused?.outcome).toBe("paused");
    expect(await row(item.id)).toMatchObject({ status: "paused", objective_posture: "achieved", overarching_objective: "Already done" });
    const withPurpose = await apply({
      clerk,
      operation: "reactivate",
      id: item.id,
      expected: String((await row(item.id))?.updated_at),
      request: "reactivate-purpose",
      posture: "none",
      purpose: null,
    });
    expect(withPurpose?.outcome).toBe("invalid_input");
    expect((await row(item.id))?.status).toBe("paused");
    const saved = await goal({ clerk, status: "paused", behavior: "Saved action" });
    const replaceExisting = await apply({
      clerk,
      operation: "replace",
      id: item.id,
      expected: String((await row(item.id))?.updated_at),
      incoming: saved.id,
      incomingExpected: saved.updatedAt,
      request: "replace-existing-purpose",
      posture: "established",
      purpose: "Must not move",
    });
    expect(replaceExisting?.outcome).toBe("invalid_input");
    expect((await row(item.id))?.status).toBe("paused");
    expect((await row(saved.id))?.status).toBe("paused");

    const blockedClerk = "user_b_deleted";
    const blocked = await goal({ clerk: blockedClerk });
    await pool.query(
      `INSERT INTO public.account_deletion_requests (clerk_user_id, idempotency_key) VALUES ($1, $2)`,
      [blockedClerk, "delete-b"]
    );
    const deletion = await refine({
      clerk: blockedClerk,
      id: blocked.id,
      behavior: "Read twenty minutes",
      expected: blocked.updatedAt,
      request: "deleted-account",
    });
    expect(deletion?.outcome).toBe("account_deletion_blocked");
    expect((await row(blocked.id))?.behavior_statement).toBe("Read ten minutes");
  });

  it("resolves the existing SMS and goal-plan calls against the extended signatures", async () => {
    const clerk = "user_b_sms";
    const item = await goal({ clerk });
    const job = await ownJob(clerk);
    const refined = await pool.query(
      `SELECT outcome FROM public.v2_refine_sms_goal($1, $2, $3, $4::timestamptz, $5, NULL, $6, $7, NULL, NULL)`,
      [clerk, item.id, "Read twenty minutes", item.updatedAt, "sms-refine", job.sid, job.token]
    );
    expect(refined.rows[0]?.outcome).toBe("refined");
    const proposed = await goal({ clerk, behavior: "Keep the proposal" });
    await pool.query(
      `UPDATE public.v2_commitment
       SET adaptive_proposal_text = 'Earlier',
           adaptive_proposal_expires_at = clock_timestamp() + interval '1 day'
       WHERE id = $1`,
      [proposed.id]
    );
    const proposalLive = await row(proposed.id);
    const smsRejected = await pool.query(
      `SELECT outcome FROM public.v2_refine_sms_goal($1, $2, $3, $4::timestamptz, $5, NULL, $6, $7, NULL, NULL)`,
      [clerk, proposed.id, "Change the action", proposalLive?.updated_at, "sms-proposal", job.sid, job.token]
    );
    expect(smsRejected.rows[0]?.outcome).toBe("conflict_pending");
    expect((await row(proposed.id))?.behavior_statement).toBe("Keep the proposal");
    const paused = await pool.query(
      `SELECT outcome FROM public.v2_apply_sms_goal_operation(
         $1, 'pause', 'sms-pause', $2, NULL, NULL, $3::timestamptz, NULL, NULL, $4, $5, NULL
       )`,
      [clerk, proposed.id, proposalLive?.updated_at, job.sid, job.token]
    );
    expect(paused.rows[0]?.outcome).toBe("paused");

    const planClerk = "user_b_plan";
    const planSid = `SM${randomUUID().replace(/-/g, "")}`;
    const planJob = await ownJob(planClerk, buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: planSid,
      state: "authorized",
      operations: [{
        op_id: "c1",
        type: "create_active",
        alias: "new:1",
        action: "Plan action",
        title: "Plan title",
        cadence: "daily",
      } satisfies GoalPlanOperationInput],
    }), planSid);
    const executed = await pool.query(
      `SELECT public.v2_execute_goal_plan($1, $2, $3, $4) AS result`,
      [planClerk, planJob.sid, planJob.token, planJob.revision]
    );
    const result = executed.rows[0]?.result as { ok?: boolean; outcome?: string; reason?: string };
    expect(result?.ok).toBe(true);

    const objective = await pool.query(
      `SELECT outcome FROM public.v2_apply_goal_objective($1, $2, 'none', 'discarded text', $3::timestamptz)`,
      [clerk, item.id, String((await row(item.id))?.updated_at)]
    );
    expect(objective.rows[0]?.outcome).toBe("applied");
    expect((await row(item.id))?.objective_posture).toBe("none");
    expect((await row(item.id))?.overarching_objective).toBeNull();
    const smsObjective = await pool.query(
      `SELECT outcome FROM public.v2_apply_sms_goal_objective(
         $1, $2, 'established', 'kept by SMS', $3::timestamptz, $4, $5
       )`,
      [clerk, item.id, String((await row(item.id))?.updated_at), job.sid, job.token]
    );
    expect(smsObjective.rows[0]?.outcome).toBe("applied");
    expect((await row(item.id))?.objective_posture).toBe("established");
    expect((await row(item.id))?.overarching_objective).toBe("kept by SMS");
  });

  it("still checks a goal day and records an ordinary accomplishment", async () => {
    const clerk = "user_b_completion";
    const item = await goal({ clerk });
    const day = "2026-12-16";
    const start = "2026-12-16T05:00:00.000Z";
    const end = "2026-12-17T05:00:00.000Z";
    const daily = dailyGoalCompletionId(item.id, day);
    const snap = await pool.query(
      `SELECT public.v2_goal_day_completion_snapshot($1, $2, $3::date, $4::timestamptz, $5::timestamptz, $6) AS body`,
      [clerk, item.id, day, start, end, daily]
    );
    const body = snap.rows[0]?.body as { fingerprint?: string; goal?: { eligible?: boolean } };
    expect(body?.goal?.eligible).toBe(true);
    const checked = await pool.query(
      `SELECT public.v2_set_goal_day_completion(
         $1, $2, $3::date, $3::date, 'today', 'checked',
         $4::timestamptz, $5::timestamptz, $6::timestamptz,
         $7, $8, NULL, NULL, $9
       ) AS body`,
      [clerk, item.id, day, start, end, "2026-12-16T17:00:00.000Z", daily, body?.fingerprint, randomUUID()]
    );
    expect(checked.rows[0]?.body).toMatchObject({ result: "checked" });
    const recorded = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [clerk, JSON.stringify([{
        kind: "goal_win",
        accomplishment_id: randomUUID(),
        attribution: "independent",
        occurred_at: "2026-12-16T18:00:00.000Z",
        source_type: "manual",
        recognition_mode: "user_identified",
        action_fact: "Read another page",
        display_title: "Read",
        display_body: "Read another page",
        commitment_id: item.id,
      }])]
    );
    expect(recorded.rows[0]?.outcome).toBe("recorded");
  });

  it("lets one of two concurrent creates reach capacity and rejects the other", async () => {
    const clerk = "user_b_race";
    await goal({ clerk, behavior: "One" });
    await goal({ clerk, behavior: "Two" });
    const { Pool } = loadPg();
    const left = new Pool({ connectionString: databaseUrl });
    const right = new Pool({ connectionString: databaseUrl });
    try {
      const call = (client: PgPool, request: string) => client.query(
        `SELECT outcome FROM public.v2_apply_goal_operation(
           $1, 'create_active', $2, NULL, 'Third action', 'Third',
           NULL, NULL, NULL, NULL, NULL, 'daily', NULL, NULL, NULL
         )`,
        [clerk, request]
      );
      const [a, b] = await Promise.all([call(left, "race-left"), call(right, "race-right")]);
      const outcomes = [a.rows[0]?.outcome, b.rows[0]?.outcome].sort();
      expect(outcomes).toEqual(["capacity_reached", "created"]);
      const count = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment
         WHERE clerk_user_id = $1 AND status = 'active' AND member_deleted_at IS NULL`,
        [clerk]
      );
      expect(count.rows[0]?.n).toBe(3);
    } finally {
      await left.end();
      await right.end();
    }
  });

  it("waits when the member lock is already held and still creates only one goal", async () => {
    const clerk = "user_b_lock_order";
    await goal({ clerk, behavior: "One" });
    await goal({ clerk, behavior: "Two" });
    const holder = await pool.connect();
    const waiter = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT public.v2_lock_member_goal_mutation($1)", [clerk]);
      const waiting = waiter.query(
        `SELECT outcome FROM public.v2_apply_goal_operation(
           $1, 'create_active', 'lock-order', NULL, 'Locked action', 'Locked',
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
         )`,
        [clerk]
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      await holder.query("COMMIT");
      const result = await waiting;
      expect(result.rows[0]?.outcome).toBe("created");
      const count = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment
         WHERE clerk_user_id = $1 AND status = 'active'`,
        [clerk]
      );
      expect(count.rows[0]?.n).toBe(3);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      waiter.release();
    }
  });

  async function activeRoster(clerk: string) {
    const result = await pool.query(
      `SELECT id::text, to_jsonb(updated_at)#>>'{}' AS updated_at
       FROM public.v2_commitment
       WHERE clerk_user_id = $1 AND status = 'active' AND member_deleted_at IS NULL
       ORDER BY id`,
      [clerk]
    );
    return result.rows.map((item) => ({ id: String(item.id), updated_at: String(item.updated_at) }));
  }

  it("rejects a reviewed website replacement after SMS changes a sibling under the member lock", async () => {
    const clerk = "user_b_cross_new";
    const outgoing = await goal({ clerk, behavior: "Outgoing" });
    const sibling = await goal({ clerk, behavior: "Sibling" });
    await goal({ clerk, behavior: "Third" });
    const reviewed = await activeRoster(clerk);
    const job = await ownJob(clerk);
    const holder = await pool.connect();
    const website = await pool.connect();
    let settled = false;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT public.v2_lock_member_goal_mutation($1)", [clerk]);
      const waiting = website.query(
        `SELECT outcome, result_incoming_commitment_id
         FROM public.v2_apply_goal_operation(
           $1, 'replace', 'web-new', $2, 'Incoming action', 'Incoming',
           $3::timestamptz, NULL, NULL, NULL, NULL, 'daily',
           'established', 'A reviewed aim', $4::jsonb
         )`,
        [clerk, outgoing.id, outgoing.updatedAt, JSON.stringify(reviewed)]
      ).then((result) => {
        settled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(settled).toBe(false);
      const sms = await holder.query(
        `SELECT outcome FROM public.v2_refine_sms_goal($1, $2, 'Sibling changed by SMS', $3::timestamptz, 'sms-sibling', NULL, $4, $5, NULL, NULL)`,
        [clerk, sibling.id, sibling.updatedAt, job.sid, job.token]
      );
      expect(sms.rows[0]?.outcome).toBe("refined");
      expect(settled).toBe(false);
      await holder.query("COMMIT");
      const websiteResult = await waiting;
      expect(websiteResult.rows[0]?.outcome).toBe("conflict_stale");
      expect(websiteResult.rows[0]?.result_incoming_commitment_id).toBeNull();
      expect((await row(outgoing.id))?.status).toBe("active");
      expect((await row(outgoing.id))?.updated_at).toBe(outgoing.updatedAt);
      expect((await row(sibling.id))?.behavior_statement).toBe("Sibling changed by SMS");
      const created = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment WHERE clerk_user_id = $1`,
        [clerk]
      );
      expect(created.rows[0]?.n).toBe(3);
      const replaced = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment_event
         WHERE clerk_user_id = $1 AND event_type = 'goal_replaced'`,
        [clerk]
      );
      expect(replaced.rows[0]?.n).toBe(0);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      website.release();
    }

    const savedClerk = "user_b_cross_saved";
    const selected = await goal({ clerk: savedClerk, behavior: "Selected" });
    const changed = await goal({ clerk: savedClerk, behavior: "Changed sibling" });
    await goal({ clerk: savedClerk, behavior: "Remaining" });
    const paused = await goal({ clerk: savedClerk, status: "paused", behavior: "Saved incoming" });
    const savedRoster = await activeRoster(savedClerk);
    const savedJob = await ownJob(savedClerk);
    const first = await pool.connect();
    const second = await pool.connect();
    let savedSettled = false;
    try {
      await first.query("BEGIN");
      await first.query("SELECT public.v2_lock_member_goal_mutation($1)", [savedClerk]);
      const waitingSaved = second.query(
        `SELECT outcome, result_incoming_commitment_id::text
         FROM public.v2_apply_goal_operation(
           $1, 'replace', 'web-saved', $2, NULL, NULL,
           $3::timestamptz, $4, $5::timestamptz, NULL, NULL, NULL, NULL, NULL, $6::jsonb
         )`,
        [savedClerk, selected.id, selected.updatedAt, paused.id, paused.updatedAt, JSON.stringify(savedRoster)]
      ).then((result) => {
        savedSettled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(savedSettled).toBe(false);
      const smsSaved = await first.query(
        `SELECT outcome FROM public.v2_refine_sms_goal($1, $2, 'SMS changed the sibling', $3::timestamptz, 'sms-saved-sibling', NULL, $4, $5, NULL, NULL)`,
        [savedClerk, changed.id, changed.updatedAt, savedJob.sid, savedJob.token]
      );
      expect(smsSaved.rows[0]?.outcome).toBe("refined");
      await first.query("COMMIT");
      const savedResult = await waitingSaved;
      expect(savedResult.rows[0]?.outcome).toBe("conflict_stale");
      expect((await row(selected.id))?.status).toBe("active");
      expect((await row(paused.id))?.status).toBe("paused");
      expect((await row(selected.id))?.updated_at).toBe(selected.updatedAt);
    } finally {
      await first.query("ROLLBACK").catch(() => undefined);
      first.release();
      second.release();
    }
  });

  it("lets the website replacement commit before SMS uses the resulting timestamps and capacity", async () => {
    const clerk = "user_b_website_first";
    const outgoing = await goal({ clerk, behavior: "Outgoing first" });
    const sibling = await goal({ clerk, behavior: "Untouched sibling" });
    const third = await goal({ clerk, behavior: "Third first" });
    const reviewed = await activeRoster(clerk);
    const job = await ownJob(clerk);
    const website = await pool.connect();
    const sms = await pool.connect();
    let smsSettled = false;
    let incomingId = "";
    try {
      await website.query("BEGIN");
      await website.query("SELECT public.v2_lock_member_goal_mutation($1)", [clerk]);
      const replaced = await website.query(
        `SELECT outcome, result_incoming_commitment_id::text
         FROM public.v2_apply_goal_operation(
           $1, 'replace', 'website-first', $2, 'Website incoming', 'Website',
           $3::timestamptz, NULL, NULL, NULL, NULL, 'daily',
           'established', 'Website aim', $4::jsonb
         )`,
        [clerk, outgoing.id, outgoing.updatedAt, JSON.stringify(reviewed)]
      );
      expect(replaced.rows[0]?.outcome).toBe("replaced");
      incomingId = String(replaced.rows[0]?.result_incoming_commitment_id);
      const waitingSms = sms.query(
        `SELECT outcome FROM public.v2_refine_sms_goal($1, $2, 'SMS after website', $3::timestamptz, 'sms-after', NULL, $4, $5, NULL, NULL)`,
        [clerk, sibling.id, sibling.updatedAt, job.sid, job.token]
      ).then((result) => {
        smsSettled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(smsSettled).toBe(false);
      await website.query("COMMIT");
      const smsSibling = await waitingSms;
      expect(smsSibling.rows[0]?.outcome).toBe("refined");
    } finally {
      await website.query("ROLLBACK").catch(() => undefined);
      website.release();
      sms.release();
    }
    const smsCreate = await pool.query(
      `SELECT outcome FROM public.v2_apply_sms_goal_operation(
         $1, 'create_active', 'sms-fourth', NULL, 'Fourth action', 'Fourth',
         NULL, NULL, NULL, $2, $3, 'daily'
       )`,
      [clerk, job.sid, job.token]
    );
    expect(smsCreate.rows[0]?.outcome).toBe("capacity_reached");
    const smsStale = await pool.query(
      `SELECT outcome FROM public.v2_refine_sms_goal($1, $2, 'Too late', $3::timestamptz, 'sms-stale-outgoing', NULL, $4, $5, NULL, NULL)`,
      [clerk, outgoing.id, outgoing.updatedAt, job.sid, job.token]
    );
    expect(smsStale.rows[0]?.outcome).toBe("conflict_stale");
    const active = await activeRoster(clerk);
    expect(active.map((item) => item.id).sort()).toEqual([sibling.id, third.id, incomingId].sort());
    expect((await row(outgoing.id))?.status).toBe("paused");

    const savedClerk = "user_b_website_saved_first";
    const selected = await goal({ clerk: savedClerk, behavior: "Selected first" });
    const kept = await goal({ clerk: savedClerk, behavior: "Kept sibling" });
    await goal({ clerk: savedClerk, behavior: "Other sibling" });
    const paused = await goal({ clerk: savedClerk, status: "paused", behavior: "Promoted" });
    const promoted = await apply({
      clerk: savedClerk,
      operation: "replace",
      id: selected.id,
      expected: selected.updatedAt,
      incoming: paused.id,
      incomingExpected: paused.updatedAt,
      request: "website-promote",
      roster: await activeRoster(savedClerk),
    });
    expect(promoted?.outcome).toBe("replaced");
    const savedJob = await ownJob(savedClerk);
    const smsPause = await pool.query(
      `SELECT outcome FROM public.v2_apply_sms_goal_operation(
         $1, 'pause', 'sms-pause-sibling', $2, NULL, NULL, $3::timestamptz, NULL, NULL, $4, $5, NULL
       )`,
      [savedClerk, kept.id, kept.updatedAt, savedJob.sid, savedJob.token]
    );
    expect(smsPause.rows[0]?.outcome).toBe("paused");
    expect((await row(paused.id))?.status).toBe("active");
    expect((await row(selected.id))?.status).toBe("paused");
    const remaining = await activeRoster(savedClerk);
    expect(remaining).toHaveLength(2);
    expect(remaining.map((item) => item.id)).not.toContain(kept.id);
    expect(remaining.map((item) => item.id)).toContain(paused.id);
  });

  it("accepts equivalent roster order and rejects malformed, foreign, empty, and historical mismatches", async () => {
    const clerk = "user_b_roster_matrix";
    const first = await goal({ clerk, behavior: "Alpha" });
    const second = await goal({ clerk, behavior: "Beta" });
    const third = await goal({ clerk, behavior: "Gamma" });
    const reviewed = await activeRoster(clerk);
    const reversed = [...reviewed].reverse();
    const replaced = await apply({
      clerk,
      operation: "replace",
      id: first.id,
      expected: first.updatedAt,
      behavior: "Ordered incoming",
      title: "Ordered",
      request: "roster-order",
      roster: reversed,
    });
    expect(replaced?.outcome).toBe("replaced");
    const replay = await apply({
      clerk,
      operation: "replace",
      id: first.id,
      expected: first.updatedAt,
      behavior: "Ordered incoming",
      title: "Ordered",
      request: "roster-order",
      roster: reviewed,
    });
    expect(replay?.outcome).toBe("replayed");
    const eventsForFirst = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_commitment_event
       WHERE clerk_user_id = $1 AND event_type = 'goal_replaced'`,
      [clerk]
    );
    expect(eventsForFirst.rows[0]?.n).toBe(2);

    const partialClerk = "user_b_roster_partial";
    const partialA = await goal({ clerk: partialClerk, behavior: "Partial A" });
    const partialB = await goal({ clerk: partialClerk, behavior: "Partial B" });
    await goal({ clerk: partialClerk, behavior: "Partial C" });
    const partial = await apply({
      clerk: partialClerk,
      operation: "pause",
      id: partialA.id,
      expected: partialA.updatedAt,
      request: "partial-roster",
      roster: [{ id: partialA.id, updated_at: partialA.updatedAt }, { id: partialB.id, updated_at: partialB.updatedAt }],
    });
    expect(partial?.outcome).toBe("conflict_stale");
    expect((await row(partialA.id))?.status).toBe("active");

    const missingGoal = await goal({ clerk: "user_b_roster_missing", behavior: "Stay missing" });
    const missing = await apply({
      clerk: "user_b_roster_missing",
      operation: "pause",
      id: missingGoal.id,
      expected: missingGoal.updatedAt,
      request: "missing-roster",
      roster: [],
    });
    expect(missing?.outcome).toBe("conflict_stale");

    const foreign = await goal({ clerk: "user_b_roster_foreign_owner", behavior: "Foreign" });
    const local = await goal({ clerk: "user_b_roster_local", behavior: "Local" });
    const foreignRoster = await apply({
      clerk: "user_b_roster_local",
      operation: "pause",
      id: local.id,
      expected: local.updatedAt,
      request: "foreign-roster",
      roster: [{ id: foreign.id, updated_at: foreign.updatedAt }],
    });
    expect(foreignRoster?.outcome).toBe("conflict_stale");
    expect((await row(local.id))?.status).toBe("active");

    const malformed = await goal({ clerk: "user_b_roster_bad", behavior: "Untouched" });
    for (const roster of [
      [{ id: "not-a-uuid", updated_at: malformed.updatedAt }],
      [{ id: malformed.id, updated_at: "not-a-time" }],
      [{ id: malformed.id }],
      { id: malformed.id, updated_at: malformed.updatedAt },
    ]) {
      const rejected = await apply({
        clerk: "user_b_roster_bad",
        operation: "pause",
        id: malformed.id,
        expected: malformed.updatedAt,
        request: `bad-${JSON.stringify(roster).length}`,
        roster,
      });
      expect(rejected?.outcome).toBe("invalid_input");
    }
    expect((await row(malformed.id))?.status).toBe("active");
    expect(await events(malformed.id)).toEqual([]);

    const emptyClerk = "user_b_roster_empty";
    const emptyCreate = await apply({
      clerk: emptyClerk,
      operation: "create_active",
      behavior: "Empty roster create",
      title: "Empty",
      request: "empty-roster",
      roster: [],
    });
    expect(emptyCreate?.outcome).toBe("created");
    const occupied = await goal({ clerk: "user_b_roster_occupied", behavior: "Occupied" });
    const emptyOccupied = await apply({
      clerk: "user_b_roster_occupied",
      operation: "pause",
      id: occupied.id,
      expected: occupied.updatedAt,
      request: "empty-occupied",
      roster: [],
    });
    expect(emptyOccupied?.outcome).toBe("conflict_stale");
    const legacy = await apply({
      clerk: "user_b_roster_occupied",
      operation: "pause",
      id: occupied.id,
      expected: occupied.updatedAt,
      request: "legacy-no-roster",
    });
    expect(legacy?.outcome).toBe("paused");

    const historical = await goal({ clerk: "user_b_roster_history", behavior: "Historical pause" });
    const paused = await apply({
      clerk: "user_b_roster_history",
      operation: "pause",
      id: historical.id,
      expected: historical.updatedAt,
      request: "historical-roster",
    });
    expect(paused?.outcome).toBe("paused");
    await pool.query(
      `UPDATE public.v2_commitment_event
       SET payload_json = payload_json - 'objective_posture' - 'objective_text' - 'expected_active_roster'
       WHERE clerk_user_id = 'user_b_roster_history'`
    );
    const historicalReplay = await apply({
      clerk: "user_b_roster_history",
      operation: "pause",
      id: historical.id,
      expected: historical.updatedAt,
      request: "historical-roster",
    });
    expect(historicalReplay?.outcome).toBe("replayed");
    const historicalConflict = await apply({
      clerk: "user_b_roster_history",
      operation: "pause",
      id: historical.id,
      expected: historical.updatedAt,
      request: "historical-roster",
      roster: [],
    });
    expect(historicalConflict?.outcome).toBe("idempotency_conflict");
    expect((await row(historical.id))?.status).toBe("paused");
    expect(second.id).not.toBe(third.id);
  });

  it("keeps unchanged purpose, combined edits, removal, and reused request identities exact", async () => {
    const clerk = "user_b_purpose_matrix";
    const same = await goal({ clerk, posture: "established", purpose: "Keep this aim", behavior: "Same action" });
    const unchanged = await refine({
      clerk,
      id: same.id,
      behavior: "Same action",
      expected: same.updatedAt,
      request: "explicit-same",
      posture: "established",
      purpose: "Keep this aim",
    });
    expect(unchanged?.outcome).toBe("unchanged");
    expect((await row(same.id))?.updated_at).toBe(same.updatedAt);

    const titled = await goal({ clerk, posture: "established", purpose: "Old title aim", behavior: "Title action" });
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory (commitment_id, clerk_user_id, open_question_pending)
       VALUES ($1, $2, true)`,
      [titled.id, clerk]
    );
    const titleAndPurpose = await refine({
      clerk,
      id: titled.id,
      behavior: "Title action",
      expected: titled.updatedAt,
      request: "title-purpose",
      title: "New title",
      posture: "achieved",
      purpose: "Achieved the aim",
    });
    expect(titleAndPurpose?.outcome).toBe("refined");
    expect(await row(titled.id)).toMatchObject({
      title: "New title",
      behavior_statement: "Title action",
      objective_posture: "achieved",
      overarching_objective: "Achieved the aim",
    });
    const titleQuestion = await pool.query(
      `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [titled.id]
    );
    expect(titleQuestion.rows[0]?.open_question_pending).toBe(true);
    const titleRetry = await refine({
      clerk,
      id: titled.id,
      behavior: "Title action",
      expected: titled.updatedAt,
      request: "title-purpose",
      title: "New title",
      posture: "achieved",
      purpose: "Achieved the aim",
    });
    expect(titleRetry?.outcome).toBe("replayed");

    const cadence = await goal({ clerk, posture: "none", behavior: "Cadence action" });
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, outbound_message_sid, reply_body, sent_at, status, accepted_coaching_decision
       ) VALUES ('SMin-cadence', $1, 'SMout-cadence', 'Cadence question?', clock_timestamp() - interval '1 hour', 'sent', $2::jsonb)`,
      [clerk, JSON.stringify({ outbound_reply: { body: "Cadence question?", question_goal_id: cadence.id } })]
    );
    const cadenceAndPurpose = await refine({
      clerk,
      id: cadence.id,
      behavior: "Cadence action",
      expected: cadence.updatedAt,
      request: "cadence-purpose",
      cadence: "non_daily",
      posture: "declined",
      purpose: null,
    });
    expect(cadenceAndPurpose?.outcome).toBe("refined");
    expect(await row(cadence.id)).toMatchObject({ cadence_kind: "non_daily", objective_posture: "declined", overarching_objective: null });
    const cadenceBound = await pool.query(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, 'inbound_coach_job', 'SMin-cadence')`,
      [clerk]
    );
    expect(cadenceBound.rows[0]).toMatchObject({ outcome: "left_in_place", reason: "goal_lifecycle" });
    const cadenceConflict = await refine({
      clerk,
      id: cadence.id,
      behavior: "Cadence action",
      expected: cadence.updatedAt,
      request: "cadence-purpose",
      cadence: "non_daily",
      posture: "deferred",
      purpose: null,
    });
    expect(cadenceConflict?.outcome).toBe("idempotency_conflict");

    const removed = await goal({ clerk, posture: "established", purpose: "Remove me", behavior: "Removal action" });
    const removal = await refine({
      clerk,
      id: removed.id,
      behavior: "Removal action",
      expected: removed.updatedAt,
      request: "remove-purpose",
      posture: "none",
      purpose: null,
    });
    expect(removal?.outcome).toBe("refined");
    expect(await row(removed.id)).toMatchObject({ objective_posture: "none", overarching_objective: null });
    const removalReplay = await refine({
      clerk,
      id: removed.id,
      behavior: "Removal action",
      expected: removed.updatedAt,
      request: "remove-purpose",
      posture: "none",
      purpose: null,
    });
    expect(removalReplay?.outcome).toBe("replayed");
    const omissionConflict = await refine({
      clerk,
      id: removed.id,
      behavior: "Removal action",
      expected: removed.updatedAt,
      request: "remove-purpose",
    });
    expect(omissionConflict?.outcome).toBe("idempotency_conflict");
    expect((await row(removed.id))?.objective_posture).toBe("none");

    const invalidPosture = await refine({
      clerk,
      id: same.id,
      behavior: "Same action",
      expected: same.updatedAt,
      request: "bad-posture",
      posture: "maybe",
      purpose: "Nope",
    });
    expect(invalidPosture?.outcome).toBe("invalid_input");
    const tooLong = await refine({
      clerk,
      id: same.id,
      behavior: "Same action",
      expected: same.updatedAt,
      request: "too-long",
      posture: "established",
      purpose: "x".repeat(501),
    });
    expect(tooLong?.outcome).toBe("invalid_input");
    expect((await row(same.id))?.updated_at).toBe(same.updatedAt);

    const combined = await goal({ clerk, behavior: "Combined action" });
    const combinedResult = await refine({
      clerk,
      id: combined.id,
      behavior: "Combined action changed",
      expected: combined.updatedAt,
      request: "combined",
      title: "Combined title",
      cadence: "non_daily",
      posture: "established",
      purpose: "Combined aim",
    });
    expect(combinedResult?.outcome).toBe("refined");
    const combinedRetry = await refine({
      clerk,
      id: combined.id,
      behavior: "Combined action changed",
      expected: combined.updatedAt,
      request: "combined",
      title: "Combined title",
      cadence: "non_daily",
      posture: "established",
      purpose: "Combined aim",
    });
    expect(combinedRetry?.outcome).toBe("replayed");
    const wordingConflict = await refine({
      clerk,
      id: combined.id,
      behavior: "Different wording",
      expected: combined.updatedAt,
      request: "combined",
      title: "Combined title",
      cadence: "non_daily",
      posture: "established",
      purpose: "Combined aim",
    });
    expect(wordingConflict?.outcome).toBe("idempotency_conflict");
    expect((await events(combined.id)).filter((event) => event.event_type === "goal_refined")).toHaveLength(1);
  });

  it("runs the unchanged SMS wrappers for create, reactivate, and both replacements", async () => {
    const clerk = "user_b_sms_lifecycle";
    const job = await ownJob(clerk);
    const created = await pool.query(
      `SELECT outcome, result_commitment_id::text
       FROM public.v2_apply_sms_goal_operation(
         $1, 'create_active', 'sms-create', NULL, 'SMS action', 'SMS title',
         NULL, NULL, NULL, $2, $3, 'daily'
       )`,
      [clerk, job.sid, job.token]
    );
    expect(created.rows[0]?.outcome).toBe("created");
    const createdId = String(created.rows[0]?.result_commitment_id);
    expect(await row(createdId)).toMatchObject({ status: "active", overarching_objective: null, objective_posture: null });
    const saved = await pool.query(
      `SELECT outcome, result_commitment_id::text
       FROM public.v2_apply_sms_goal_operation(
         $1, 'create_saved', 'sms-saved', NULL, 'SMS saved action', 'SMS saved',
         NULL, NULL, NULL, $2, $3, 'non_daily'
       )`,
      [clerk, job.sid, job.token]
    );
    expect(saved.rows[0]?.outcome).toBe("created");
    const savedId = String(saved.rows[0]?.result_commitment_id);
    expect((await row(savedId))?.status).toBe("paused");
    const createdStamp = String((await row(createdId))?.updated_at);
    const paused = await pool.query(
      `SELECT outcome FROM public.v2_apply_sms_goal_operation(
         $1, 'pause', 'sms-pause-created', $2, NULL, NULL, $3::timestamptz, NULL, NULL, $4, $5, NULL
       )`,
      [clerk, createdId, createdStamp, job.sid, job.token]
    );
    expect(paused.rows[0]?.outcome).toBe("paused");
    const pausedStamp = String((await row(createdId))?.updated_at);
    const reactivated = await pool.query(
      `SELECT outcome FROM public.v2_apply_sms_goal_operation(
         $1, 'reactivate', 'sms-reactivate', $2, NULL, NULL, $3::timestamptz, NULL, NULL, $4, $5, NULL
       )`,
      [clerk, createdId, pausedStamp, job.sid, job.token]
    );
    expect(reactivated.rows[0]?.outcome).toBe("reactivated");
    expect((await row(createdId))?.status).toBe("active");
    const activeStamp = String((await row(createdId))?.updated_at);
    const savedStamp = String((await row(savedId))?.updated_at);
    const promoted = await pool.query(
      `SELECT outcome, result_incoming_commitment_id::text
       FROM public.v2_apply_sms_goal_operation(
         $1, 'replace', 'sms-replace-saved', $2, NULL, NULL, $3::timestamptz, $4, $5::timestamptz, $6, $7, NULL
       )`,
      [clerk, createdId, activeStamp, savedId, savedStamp, job.sid, job.token]
    );
    expect(promoted.rows[0]?.outcome).toBe("replaced");
    expect((await row(createdId))?.status).toBe("paused");
    expect((await row(savedId))?.status).toBe("active");
    const replacement = await pool.query(
      `SELECT outcome, result_incoming_commitment_id::text
       FROM public.v2_apply_sms_goal_operation(
         $1, 'replace', 'sms-replace-new', $2, 'Brand new action', 'Brand new', $3::timestamptz, NULL, NULL, $4, $5, 'daily'
       )`,
      [clerk, savedId, String((await row(savedId))?.updated_at), job.sid, job.token]
    );
    expect(replacement.rows[0]?.outcome).toBe("replaced");
    expect((await row(savedId))?.status).toBe("paused");
    expect((await row(String(replacement.rows[0]?.result_incoming_commitment_id)))?.status).toBe("active");
  });

  it("runs goal plans that refine, set purpose, and apply more than one operation", async () => {
    async function plan(clerk: string, operations: GoalPlanOperationInput[]) {
      const sid = `SM${randomUUID().replace(/-/g, "")}`;
      const job = await ownJob(clerk, buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations,
      }), sid);
      const executed = await pool.query(
        `SELECT public.v2_execute_goal_plan($1, $2, $3, $4) AS result`,
        [clerk, job.sid, job.token, job.revision]
      );
      return executed.rows[0]?.result as { ok?: boolean; outcome?: string; reason?: string };
    }

    const refineClerk = "user_b_plan_refine";
    const refineGoal = await goal({ clerk: refineClerk, posture: "established", purpose: "Plan aim" });
    const refined = await plan(refineClerk, [{
      op_id: "r1",
      type: "refine",
      target_goal_id: refineGoal.id,
      expected_updated_at: refineGoal.updatedAt,
      action: "Plan action changed",
    }]);
    expect(refined.ok).toBe(true);
    expect(await row(refineGoal.id)).toMatchObject({
      behavior_statement: "Plan action changed",
      overarching_objective: "Plan aim",
      objective_posture: "established",
    });

    const purposeClerk = "user_b_plan_purpose";
    const purposeGoal = await goal({ clerk: purposeClerk, behavior: "Purpose action" });
    const purposed = await plan(purposeClerk, [{
      op_id: "p1",
      type: "purpose",
      target_goal_id: purposeGoal.id,
      expected_updated_at: purposeGoal.updatedAt,
      purpose_posture: "established",
      purpose_text: "Plan purpose",
    }]);
    expect(purposed.ok).toBe(true);
    expect(await row(purposeGoal.id)).toMatchObject({
      behavior_statement: "Purpose action",
      overarching_objective: "Plan purpose",
      objective_posture: "established",
    });

    const multi = await plan("user_b_plan_multi", [
      { op_id: "c1", type: "create_active", alias: "new:1", action: "First plan action", title: "First", cadence: "daily" },
      { op_id: "c2", type: "create_saved", alias: "new:2", action: "Second plan action", title: "Second", cadence: "non_daily" },
    ]);
    expect(multi.ok).toBe(true);
    const rows = await pool.query(
      `SELECT status FROM public.v2_commitment WHERE clerk_user_id = 'user_b_plan_multi' ORDER BY status`
    );
    expect(rows.rows.map((item) => item.status)).toEqual(["active", "paused"]);
  });

  it("keeps the checked Goal Win when purpose or cadence changes", async () => {
    const clerk = "user_b_completion_edit";
    const item = await goal({ clerk });
    const day = "2026-12-16";
    const start = "2026-12-16T05:00:00.000Z";
    const end = "2026-12-17T05:00:00.000Z";
    const daily = dailyGoalCompletionId(item.id, day);
    const snap = await pool.query(
      `SELECT public.v2_goal_day_completion_snapshot($1, $2, $3::date, $4::timestamptz, $5::timestamptz, $6) AS body`,
      [clerk, item.id, day, start, end, daily]
    );
    const fingerprint = (snap.rows[0]?.body as { fingerprint?: string })?.fingerprint;
    const checked = await pool.query(
      `SELECT public.v2_set_goal_day_completion(
         $1, $2, $3::date, $3::date, 'today', 'checked',
         $4::timestamptz, $5::timestamptz, $6::timestamptz,
         $7, $8, NULL, NULL, $9
       ) AS body`,
      [clerk, item.id, day, start, end, "2026-12-16T17:00:00.000Z", daily, fingerprint, randomUUID()]
    );
    expect(checked.rows[0]?.body).toMatchObject({ result: "checked" });
    const win = await pool.query(
      `SELECT id::text, commitment_id::text, status FROM public.v2_win WHERE clerk_user_id = $1`,
      [clerk]
    );
    expect(win.rows).toHaveLength(1);
    const winId = String(win.rows[0]?.id);
    const live = await row(item.id);
    const purpose = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(live?.updated_at),
      request: "completion-purpose",
      posture: "established",
      purpose: "Keep the win",
    });
    expect(purpose?.outcome).toBe("refined");
    const afterPurpose = await pool.query(
      `SELECT public.v2_goal_day_completion_snapshot($1, $2, $3::date, $4::timestamptz, $5::timestamptz, $6) AS body`,
      [clerk, item.id, day, start, end, daily]
    );
    const purposeBody = afterPurpose.rows[0]?.body as { checked?: boolean; goal?: { eligible?: boolean }; active?: Array<{ id?: string }> };
    expect(purposeBody.checked).toBe(true);
    expect(purposeBody.goal?.eligible).toBe(true);
    expect(purposeBody.active?.[0]?.id).toBe(winId);
    const cadenceLive = await row(item.id);
    const cadence = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(cadenceLive?.updated_at),
      request: "completion-cadence",
      cadence: "non_daily",
    });
    expect(cadence?.outcome).toBe("refined");
    const afterCadence = await pool.query(
      `SELECT id::text, commitment_id::text, status FROM public.v2_win WHERE clerk_user_id = $1`,
      [clerk]
    );
    expect(afterCadence.rows).toEqual([{ id: winId, commitment_id: item.id, status: "active" }]);
    expect((await row(item.id))?.cadence_kind).toBe("non_daily");
  });

  it("preserves unusual stored Action Goal wording during a purpose-only edit", async () => {
    const clerk = "user_b_whitespace_action";
    const stored = "Read\t\nten   minutes";
    const item = await goal({ clerk, behavior: "placeholder", posture: "established", purpose: "Old aim" });
    await pool.query(`UPDATE public.v2_commitment SET behavior_statement = $2 WHERE id = $1`, [item.id, stored]);
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory (commitment_id, clerk_user_id, open_question_pending)
       VALUES ($1, $2, true)`,
      [item.id, clerk]
    );
    await pool.query(
      `UPDATE public.v2_commitment
       SET pending_resolution_kind = 'goal_change',
           pending_resolution_created_at = clock_timestamp(),
           pending_resolution_expires_at = clock_timestamp() + interval '1 day',
           pending_resolution_payload = '{"source":"sms_inbound"}'::jsonb
       WHERE id = $1`,
      [item.id]
    );
    const live = await row(item.id);
    const result = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(live?.updated_at),
      request: "whitespace-purpose",
      posture: "established",
      purpose: "New aim",
    });
    expect(result?.outcome).toBe("refined");
    expect(result?.behavior_statement).toBe(stored);
    expect(result?.current_behavior_statement).toBe(stored);
    const after = await row(item.id);
    expect(after?.behavior_statement).toBe(stored);
    expect(after?.title).toBe("Read");
    expect(after?.cadence_kind).toBe("daily");
    expect(after?.overarching_objective).toBe("New aim");
    expect(after?.pending_resolution_kind).toBe("goal_change");
    const memory = await pool.query(
      `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [item.id]
    );
    expect(memory.rows[0]?.open_question_pending).toBe(true);
    const payload = (await events(item.id)).find((event) => event.event_type === "goal_refined")?.payload_json as Record<string, unknown>;
    expect(payload?.behavior_statement).toBe(stored);
    expect(payload?.previous_behavior_statement).toBe(stored);
    expect(payload?.applied_objective_text).toBe("New aim");
    const retry = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(live?.updated_at),
      request: "whitespace-purpose",
      posture: "established",
      purpose: "New aim",
    });
    expect(retry?.outcome).toBe("replayed");
    expect(retry?.behavior_statement).toBe(stored);
    expect(retry?.current_behavior_statement).toBe(stored);
    expect((await row(item.id))?.behavior_statement).toBe(stored);
    const settled = await row(item.id);
    const wins = async () => (await pool.query(
      `SELECT id::text, commitment_id::text, status FROM public.v2_win WHERE clerk_user_id = $1`,
      [clerk]
    )).rows;
    expect(await wins()).toEqual([]);
    const original = structuredClone(payload);
    const tamper = async (mutate: (copy: Record<string, unknown>) => void) => {
      const copy = structuredClone(original);
      mutate(copy);
      await pool.query(
        `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
        [item.id, JSON.stringify(copy)]
      );
      const attempt = await refine({
        clerk,
        id: item.id,
        behavior: "Read ten minutes",
        expected: String(live?.updated_at),
        request: "whitespace-purpose",
        posture: "established",
        purpose: "New aim",
      });
      expect(attempt?.outcome).toBe("idempotency_conflict");
      expect(await row(item.id)).toEqual(settled);
      expect(await wins()).toEqual([]);
    };
    await tamper((copy) => { delete copy.previous_objective_posture; });
    await tamper((copy) => { delete copy.applied_objective_text; });
    await tamper((copy) => { copy.applied_objective_text = "Other aim"; });
    await tamper((copy) => {
      copy.previous_objective_posture = copy.applied_objective_posture;
      copy.previous_objective_text = copy.applied_objective_text;
    });
    await pool.query(
      `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
      [item.id, JSON.stringify(original)]
    );
    const restored = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: String(live?.updated_at),
      request: "whitespace-purpose",
      posture: "established",
      purpose: "New aim",
    });
    expect(restored?.outcome).toBe("replayed");
    expect(restored?.behavior_statement).toBe(stored);
    expect(restored?.current_behavior_statement).toBe(stored);
    expect(await row(item.id)).toEqual(settled);
    expect(await wins()).toEqual([]);
  });

  it("normalizes explicit purpose by collapsing whitespace before trimming and measuring", async () => {
    const clerk = "user_b_purpose_space";
    const item = await goal({ clerk, posture: null, purpose: null });
    const padded = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "padded-purpose",
      posture: "  Established ",
      purpose: "\t\n  Keep   going \r\n",
    });
    expect(padded?.outcome).toBe("refined");
    expect(await row(item.id)).toMatchObject({ objective_posture: "established", overarching_objective: "Keep going" });
    const retry = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "padded-purpose",
      posture: "established",
      purpose: "Keep going",
    });
    expect(retry?.outcome).toBe("replayed");
    const blank = await goal({ clerk, behavior: "Blank action" });
    const blankResult = await refine({
      clerk,
      id: blank.id,
      behavior: "Blank action",
      expected: blank.updatedAt,
      request: "blank-purpose",
      posture: "none",
      purpose: " \t\n ",
    });
    expect(blankResult?.outcome).toBe("refined");
    expect(await row(blank.id)).toMatchObject({ objective_posture: "none", overarching_objective: null });
    const one = await goal({ clerk, behavior: "One action" });
    const oneResult = await refine({
      clerk,
      id: one.id,
      behavior: "One action",
      expected: one.updatedAt,
      request: "one-purpose",
      posture: "established",
      purpose: "\n A \t",
    });
    expect(oneResult?.outcome).toBe("invalid_input");
    const two = await goal({ clerk, behavior: "Two action" });
    const twoResult = await refine({
      clerk,
      id: two.id,
      behavior: "Two action",
      expected: two.updatedAt,
      request: "two-purpose",
      posture: "achieved",
      purpose: " OK ",
    });
    expect(twoResult?.outcome).toBe("refined");
    expect((await row(two.id))?.overarching_objective).toBe("OK");
    const exact = "x".repeat(500);
    const five = await goal({ clerk, behavior: "Five action" });
    const fiveResult = await refine({
      clerk,
      id: five.id,
      behavior: "Five action",
      expected: five.updatedAt,
      request: "five-hundred",
      posture: "established",
      purpose: ` ${exact} `,
    });
    expect(fiveResult?.outcome).toBe("refined");
    expect((await row(five.id))?.overarching_objective).toBe(exact);
    const over = await goal({ clerk, behavior: "Over action" });
    const overResult = await refine({
      clerk,
      id: over.id,
      behavior: "Over action",
      expected: over.updatedAt,
      request: "five-hundred-one",
      posture: "established",
      purpose: ` ${"y".repeat(501)} `,
    });
    expect(overResult?.outcome).toBe("invalid_input");
    expect((await row(over.id))?.objective_posture).toBeNull();
  });

  it("rejects incomplete purpose receipts and still replays complete historical and new receipts", async () => {
    const clerk = "user_b_receipt_adversary";
    const item = await goal({ clerk, posture: "established", purpose: "Start" });
    const first = await refine({
      clerk,
      id: item.id,
      behavior: "Read ten minutes",
      expected: item.updatedAt,
      request: "purpose-receipt",
      posture: "established",
      purpose: "Changed",
    });
    expect(first?.outcome).toBe("refined");
    const original = await pool.query(
      `SELECT payload_json FROM public.v2_commitment_event
       WHERE commitment_id = $1 AND event_type = 'goal_refined'`,
      [item.id]
    );
    const payload = original.rows[0]?.payload_json as Record<string, unknown>;
    async function withPayload(next: Record<string, unknown>) {
      await pool.query(
        `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
        [item.id, JSON.stringify(next)]
      );
      return refine({
        clerk,
        id: item.id,
        behavior: "Read ten minutes",
        expected: item.updatedAt,
        request: "purpose-receipt",
        posture: "established",
        purpose: "Changed",
      });
    }
    const drop = async (key: string) => {
      const copy = { ...payload };
      delete copy[key];
      expect((await withPayload(copy))?.outcome).toBe("idempotency_conflict");
    };
    for (const key of [
      "previous_objective_posture",
      "previous_objective_text",
      "applied_objective_posture",
      "applied_objective_text",
      "objective_text",
    ]) {
      await drop(key);
    }
    const typed = { ...payload, applied_objective_posture: 12 };
    expect((await withPayload(typed))?.outcome).toBe("idempotency_conflict");
    const inconsistent = { ...payload, objective_posture: "achieved" };
    expect((await withPayload(inconsistent))?.outcome).toBe("idempotency_conflict");
    expect((await withPayload(payload))?.outcome).toBe("replayed");

    const removed = await goal({ clerk, posture: "established", purpose: "Remove", behavior: "Removal wording" });
    const removal = await refine({
      clerk,
      id: removed.id,
      behavior: "Removal wording",
      expected: removed.updatedAt,
      request: "removal-receipt",
      posture: "none",
      purpose: null,
    });
    expect(removal?.outcome).toBe("refined");
    expect((await refine({
      clerk,
      id: removed.id,
      behavior: "Removal wording",
      expected: removed.updatedAt,
      request: "removal-receipt",
      posture: "none",
      purpose: null,
    }))?.outcome).toBe("replayed");

    const historical = await goal({ clerk, behavior: "Historical wording", posture: "established", purpose: "Stay" });
    const request = "historical-unchanged";
    const key = `goal_op:v1:${clerk.length}:${clerk}:${request.length}:${request}`;
    await pool.query(
      `INSERT INTO public.v2_commitment_event (
         commitment_id, clerk_user_id, event_type, source, idempotency_key, payload_json
       ) VALUES ($1, $2, 'goal_refinement_unchanged', 'server', $3, $4::jsonb)`,
      [historical.id, clerk, key, JSON.stringify({
        operation: "goal_refine",
        request_id: request,
        clerk_user_id: clerk,
        commitment_id: historical.id,
        behavior_statement: "Historical wording",
        previous_behavior_statement: "Historical wording",
        title: null,
        cadence_kind: null,
        expected_updated_at: historical.updatedAt,
        result_updated_at: historical.updatedAt,
      })]
    );
    expect((await refine({
      clerk,
      id: historical.id,
      behavior: "Historical wording",
      expected: historical.updatedAt,
      request,
    }))?.outcome).toBe("unchanged");
    const incomplete = { ...payload };
    delete incomplete.objective_posture;
    expect((await withPayload(incomplete))?.outcome).toBe("idempotency_conflict");
  });

  it("does not let an action change bypass incomplete or contradictory purpose evidence", async () => {
    const clerk = "user_b_combined_receipt";
    const item = await goal({ clerk, posture: "established", purpose: "Before" });
    const changed = await refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request: "combined-receipt",
      posture: "established",
      purpose: "After",
    });
    expect(changed?.outcome).toBe("refined");
    expect((await refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request: "combined-receipt",
      posture: "established",
      purpose: "After",
    }))?.outcome).toBe("replayed");
    const stored = await pool.query(
      `SELECT payload_json FROM public.v2_commitment_event WHERE commitment_id = $1`,
      [item.id]
    );
    const payload = stored.rows[0]?.payload_json as Record<string, unknown>;
    const settled = await row(item.id);
    const replay = () => refine({
      clerk,
      id: item.id,
      behavior: "Read twenty minutes",
      expected: item.updatedAt,
      request: "combined-receipt",
      posture: "established",
      purpose: "After",
    });
    const missing = { ...payload };
    delete missing.applied_objective_posture;
    await pool.query(
      `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
      [item.id, JSON.stringify(missing)]
    );
    expect((await replay())?.outcome).toBe("idempotency_conflict");
    const inconsistent = { ...payload, applied_objective_text: "Not the request" };
    await pool.query(
      `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
      [item.id, JSON.stringify(inconsistent)]
    );
    expect((await replay())?.outcome).toBe("idempotency_conflict");
    await pool.query(
      `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
      [item.id, JSON.stringify(payload)]
    );
    expect((await replay())?.outcome).toBe("replayed");
    expect(await row(item.id)).toEqual(settled);

    const legacyClerk = "user_b_omitted_receipt";
    const legacy = await goal({ clerk: legacyClerk, posture: "established", purpose: "Stay put" });
    const omitted = await refine({
      clerk: legacyClerk,
      id: legacy.id,
      behavior: "Read twenty minutes",
      expected: legacy.updatedAt,
      request: "omitted-receipt",
    });
    expect(omitted?.outcome).toBe("refined");
    expect((await row(legacy.id))?.overarching_objective).toBe("Stay put");
    expect((await refine({
      clerk: legacyClerk,
      id: legacy.id,
      behavior: "Read twenty minutes",
      expected: legacy.updatedAt,
      request: "omitted-receipt",
    }))?.outcome).toBe("replayed");
    const legacyStored = await pool.query(
      `SELECT payload_json FROM public.v2_commitment_event WHERE commitment_id = $1`,
      [legacy.id]
    );
    const legacyPayload = legacyStored.rows[0]?.payload_json as Record<string, unknown>;
    const legacySettled = await row(legacy.id);
    const forged = { ...legacyPayload, applied_objective_text: "Invented aim" };
    await pool.query(
      `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
      [legacy.id, JSON.stringify(forged)]
    );
    expect((await refine({
      clerk: legacyClerk,
      id: legacy.id,
      behavior: "Read twenty minutes",
      expected: legacy.updatedAt,
      request: "omitted-receipt",
    }))?.outcome).toBe("idempotency_conflict");
    await pool.query(
      `UPDATE public.v2_commitment_event SET payload_json = $2::jsonb WHERE commitment_id = $1`,
      [legacy.id, JSON.stringify(legacyPayload)]
    );
    const legacyRestored = await refine({
      clerk: legacyClerk,
      id: legacy.id,
      behavior: "Read twenty minutes",
      expected: legacy.updatedAt,
      request: "omitted-receipt",
    });
    expect(legacyRestored?.outcome).toBe("replayed");
    expect(await row(legacy.id)).toEqual(legacySettled);
    expect(legacySettled?.behavior_statement).toBe("Read twenty minutes");
    expect(legacySettled?.overarching_objective).toBe("Stay put");
  });

  it("rejects non-object roster items and replays equivalent absolute timestamps", async () => {
    const clerk = "user_b_roster_types";
    const item = await goal({ clerk, behavior: "Roster type" });
    for (const roster of [[null], [4], ["goal"], [[]], [{ id: item.id }], [{ id: item.id, updated_at: item.updatedAt, extra: true }]]) {
      const rejected = await apply({
        clerk,
        operation: "pause",
        id: item.id,
        expected: item.updatedAt,
        request: `type-${JSON.stringify(roster).length}`,
        roster,
      });
      expect(rejected?.outcome).toBe("invalid_input");
    }
    const other = await goal({ clerk: "user_b_roster_extra", behavior: "Extra owner" });
    const local = await goal({ clerk: "user_b_roster_extra_local", behavior: "Local extra" });
    const extra = await apply({
      clerk: "user_b_roster_extra_local",
      operation: "pause",
      id: local.id,
      expected: local.updatedAt,
      request: "extra-id",
      roster: [
        { id: local.id, updated_at: local.updatedAt },
        { id: other.id, updated_at: other.updatedAt },
      ],
    });
    expect(extra?.outcome).toBe("conflict_stale");
    expect((await row(item.id))?.status).toBe("active");

    const stamps = await pool.query(
      `SELECT to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.USOF') AS offset_form,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS utc_form
       FROM public.v2_commitment WHERE id = $1`,
      [local.id]
    );
    const replaced = await apply({
      clerk: "user_b_roster_extra_local",
      operation: "replace",
      id: local.id,
      expected: local.updatedAt,
      behavior: "Timestamp incoming",
      title: "Timestamp",
      request: "timestamp-roster",
      roster: [{ id: local.id, updated_at: String(stamps.rows[0]?.offset_form) }],
    });
    expect(replaced?.outcome).toBe("replaced");
    const replay = await apply({
      clerk: "user_b_roster_extra_local",
      operation: "replace",
      id: local.id,
      expected: local.updatedAt,
      behavior: "Timestamp incoming",
      title: "Timestamp",
      request: "timestamp-roster",
      roster: [{ id: local.id, updated_at: String(stamps.rows[0]?.utc_form) }],
    });
    expect(replay?.outcome).toBe("replayed");
  });

  it("rolls back a question-clearing edit and a replacement when the receipt insert fails", async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.v2_test_fail_selected_event() RETURNS trigger
      LANGUAGE plpgsql AS $fail$
      BEGIN
        IF NEW.clerk_user_id = 'user_b_fail_question' AND NEW.event_type = 'goal_refined' THEN
          RAISE EXCEPTION 'forced_question_failure';
        END IF;
        IF NEW.clerk_user_id = 'user_b_fail_replace' AND NEW.event_type = 'goal_replaced' THEN
          RAISE EXCEPTION 'forced_replace_failure';
        END IF;
        RETURN NEW;
      END;
      $fail$;
      DROP TRIGGER IF EXISTS v2_test_fail_selected_event ON public.v2_commitment_event;
      CREATE TRIGGER v2_test_fail_selected_event
      BEFORE INSERT ON public.v2_commitment_event
      FOR EACH ROW EXECUTE FUNCTION public.v2_test_fail_selected_event();
    `);
    try {
      const clerk = "user_b_fail_question";
      const item = await goal({ clerk, posture: "established", purpose: "Before" });
      await pool.query(
        `INSERT INTO public.v2_commitment_sms_thread_memory (commitment_id, clerk_user_id, open_question_pending)
         VALUES ($1, $2, true)`,
        [item.id, clerk]
      );
      await expect(refine({
        clerk,
        id: item.id,
        behavior: "Read twenty minutes",
        expected: item.updatedAt,
        request: "fail-question",
        posture: "established",
        purpose: "After",
      })).rejects.toThrow(/forced_question_failure/);
      const after = await row(item.id);
      expect(after?.behavior_statement).toBe("Read ten minutes");
      expect(after?.overarching_objective).toBe("Before");
      expect(after?.updated_at).toBe(item.updatedAt);
      expect(await events(item.id)).toEqual([]);
      const memory = await pool.query(
        `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
        [item.id]
      );
      expect(memory.rows[0]?.open_question_pending).toBe(true);

      const replaceClerk = "user_b_fail_replace";
      const outgoing = await goal({ clerk: replaceClerk, behavior: "Stay active", posture: "established", purpose: "Outgoing aim" });
      await expect(apply({
        clerk: replaceClerk,
        operation: "replace",
        id: outgoing.id,
        expected: outgoing.updatedAt,
        behavior: "Would arrive",
        title: "Would",
        request: "fail-replace",
        posture: "established",
        purpose: "Incoming aim",
      })).rejects.toThrow(/forced_replace_failure/);
      expect((await row(outgoing.id))?.status).toBe("active");
      expect((await row(outgoing.id))?.overarching_objective).toBe("Outgoing aim");
      const count = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment WHERE clerk_user_id = $1`,
        [replaceClerk]
      );
      expect(count.rows[0]?.n).toBe(1);
      expect(await events(outgoing.id)).toEqual([]);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS v2_test_fail_selected_event ON public.v2_commitment_event");
    }
  });
});

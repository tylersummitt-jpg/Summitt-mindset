import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localDayUtcRange } from "@/lib/timezone";
import {
  accomplishmentCalendarDay,
  dailyGoalCompletionId,
} from "@/lib/v2-victory-room-progress";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import { recordAccomplishments } from "@/lib/v2-accomplishment-persist";

const ROOT = process.cwd();
const MIGRATION = join(ROOT, "supabase/migrations/20261206120000_v2_accomplishment_integrity.sql");
const CADENCE_MIGRATION = join(ROOT, "supabase/migrations/20261207180000_v2_goal_cadence.sql");
const DAY_COMPLETION_MIGRATION = join(ROOT, "supabase/migrations/20261214160000_v2_goal_day_completion.sql");
const UNIVERSAL_COMPLETION_MIGRATION = join(
  ROOT,
  "supabase/migrations/20261215210000_v2_universal_goal_day_completion.sql"
);
const RECORD_SQL = join(ROOT, "supabase/migrations/20261203120000_v2_hold_expected_member.sql");
const EDIT_SQL = join(ROOT, "supabase/migrations/20260809120000_v2_win_user_edit.sql");
const LOCK_SQL = join(ROOT, "supabase/migrations/20261128120000_v2_coached_goal_foundation.sql");
const DELETION_SQL = join(ROOT, "supabase/migrations/20261125150000_sms_tto_scheduled_generation.sql");
const HOLD_SQL = RECORD_SQL;

const databaseUrl = process.env.A2_DATABASE_URL;

type PgClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  release?: () => void;
};
type PgPool = {
  query: PgClient["query"];
  connect: () => Promise<PgClient>;
  end: () => Promise<void>;
};

function extractDollarFunction(sql: string, signatureStart: string): string {
  const start = sql.indexOf(signatureStart);
  if (start < 0) throw new Error(`missing ${signatureStart}`);
  const quoteMatch = sql.slice(start, start + 8000).match(/\bAS\s+(\$[A-Za-z0-9_]*\$)/);
  if (!quoteMatch || quoteMatch.index == null) throw new Error(`missing body for ${signatureStart}`);
  const quote = quoteMatch[1];
  const bodyStart = start + quoteMatch.index + quoteMatch[0].length;
  const end = sql.indexOf(quote, bodyStart);
  if (end < 0) throw new Error(`unterminated ${signatureStart}`);
  return `${sql.slice(start, end + quote.length)};`;
}

function loadPg(): { Pool: new (args: { connectionString: string }) => PgPool } {
  const from = process.env.A1_PG_REQUIRE_FROM;
  if (!from) throw new Error("A1_PG_REQUIRE_FROM must point at a package.json that can resolve pg");
  return createRequire(from)("pg");
}

describe("A2 accomplishment integrity migration shape", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("adds only the two revision columns and does not add an index, trigger, or table", () => {
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS previous_occurred_local_date date");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS previous_occurred_time_known boolean");
    expect(sql).not.toMatch(/CREATE\s+INDEX/i);
    expect(sql).not.toMatch(/CREATE\s+TRIGGER/i);
    expect(sql).not.toMatch(/CREATE\s+TABLE/i);
    expect(sql).not.toMatch(/DROP\s+INDEX/i);
    expect(sql).not.toMatch(/^\s*DROP\b[^;]*\bCASCADE\b/im);
    expect(sql).not.toContain("uq_v2_commitment_one_active_per_user");
    expect(sql).not.toContain("uq_user_accountability_season_one_active_per_user");
  });

  it("keeps the accomplishment writer signature and replaces the edit function in one transaction", () => {
    expect(sql).toContain("a900e47ff68ab0429affcf0c1ca4d232");
    expect(sql).toContain("0a8d3a2d5d915f5a7b9c91ade4efe5c6");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_record_accomplishments(");
    expect(sql).toContain("p_turn_token uuid DEFAULT NULL");
    expect(sql).toContain("DROP FUNCTION public.v2_apply_user_win_edit_mutation(");
    expect(sql).toContain("p_occurred_local_date date DEFAULT NULL");
    expect(sql).toContain("p_now timestamptz DEFAULT now()");
    expect(sql).toContain("SECURITY INVOKER");
    expect(sql).toContain("SET search_path = public");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.v2_apply_user_win_edit_mutation(");
    expect(sql).toContain("TO service_role");
    expect(sql).not.toMatch(/^\s*NOTIFY\s+pgrst/im);
    expect(sql).toContain("NOTIFY pgrst, 'reload schema'");
  });
});

describe("accomplishment calendar day", () => {
  it("prefers a stored local date over the UTC instant", () => {
    expect(
      accomplishmentCalendarDay({
        occurredAt: "2026-12-06T16:00:00.000Z",
        occurredLocalDate: "2026-12-07",
        occurredTimeKnown: false,
        timeZone: "America/New_York",
        timestampFallback: "always",
      })
    ).toBe("2026-12-07");
  });

  it("uses the member timezone at local midnight when no local date is stored", () => {
    expect(
      accomplishmentCalendarDay({
        occurredAt: "2026-12-06T04:59:59.000Z",
        occurredLocalDate: null,
        occurredTimeKnown: true,
        timeZone: "America/New_York",
        timestampFallback: "always",
      })
    ).toBe("2026-12-05");
    expect(
      accomplishmentCalendarDay({
        occurredAt: "2026-12-06T05:00:00.000Z",
        occurredLocalDate: null,
        occurredTimeKnown: true,
        timeZone: "America/New_York",
        timestampFallback: "always",
      })
    ).toBe("2026-12-06");
  });

  it("does not invent a day when the clock time is unknown and no local date is stored", () => {
    expect(
      accomplishmentCalendarDay({
        occurredAt: "2026-12-06T16:00:00.000Z",
        occurredLocalDate: null,
        occurredTimeKnown: false,
        timeZone: "America/New_York",
        timestampFallback: "known_time_only",
      })
    ).toBeNull();
  });

  it("keeps a 23-hour spring day and a 25-hour fall day inside the accepted bounds", () => {
    const spring = localDayUtcRange("2026-03-08", "America/New_York");
    const fall = localDayUtcRange("2026-11-01", "America/New_York");
    expect(spring).not.toBeNull();
    expect(fall).not.toBeNull();
    const hours = (range: { startUtcIso: string; endUtcIso: string }) =>
      (Date.parse(range.endUtcIso) - Date.parse(range.startUtcIso)) / 3600000;
    expect(hours(spring!)).toBe(23);
    expect(hours(fall!)).toBe(25);
  });
});

describe("accomplishment receipt matching", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  it("rejects an outcome recorded against a different goal", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          item_index: 0,
          outcome: "outcome_recorded",
          result_win_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          result_event_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          result_commitment_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          result_win_kind: "goal_win",
          result_occurred_at: "2026-12-06T16:00:00.000Z",
          result_status: "active",
          result_idempotency_key: "goal_outcome:v1:1:u:1:a",
        },
      ],
      error: null,
    });
    const saved = await recordAccomplishments({
      clerkUserId: "user_1",
      items: [
        {
          kind: "goal_win",
          accomplishmentId: "a",
          attribution: "accountability_reply",
          commitmentId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          occurredAt: "2026-12-06T16:00:00.000Z",
          sourceType: "sms_inbound",
          sourceMessageSid: "SM1",
          existingWinId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          questionSourceMessageSid: "SMQ",
          questionAskedAt: "2026-12-06T15:00:00.000Z",
          recognitionMode: "user_identified",
          actionFact: "Walked",
          displayTitle: "Walked",
          displayBody: "Walked",
        },
      ],
    });
    expect(saved).toEqual({ status: "invalid_response", error: "invalid_database_response" });
  });

  it("accepts a home-day recognition of a win with a different idempotency key", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          item_index: 0,
          outcome: "recognized",
          result_win_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          result_event_id: null,
          result_commitment_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          result_win_kind: "goal_win",
          result_occurred_at: "2026-12-06T18:00:00.000Z",
          result_status: "active",
          result_idempotency_key: "win_v1:accomplishment:sms",
        },
      ],
      error: null,
    });
    const saved = await recordAccomplishments({
      clerkUserId: "user_1",
      items: [
        {
          kind: "goal_win",
          accomplishmentId: dailyGoalCompletionId("dddddddd-dddd-4ddd-8ddd-dddddddddddd", "2026-12-06"),
          attribution: "independent",
          commitmentId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          occurredAt: "2026-12-06T17:00:00.000Z",
          sourceType: "manual",
          recognitionMode: "user_identified",
          actionFact: "Walked",
          displayTitle: "Walked",
          displayBody: "Walked",
          goalDayCompletion: true,
          dayRangeStart: "2026-12-06T05:00:00.000Z",
          dayRangeEnd: "2026-12-07T05:00:00.000Z",
          occurrenceLocalDate: "2026-12-06",
          occurredTimeKnown: false,
        },
      ],
    });
    expect(saved.status).toBe("completed");
    if (saved.status !== "completed") return;
    expect(saved.items[0]).toMatchObject({
      status: "recognized",
      outcome: "recognized",
      winId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
  });
});

describe.skipIf(!databaseUrl)("A2 isolated PostgreSQL accomplishment integrity", () => {
  let pool: PgPool;

  beforeAll(async () => {
    const url = process.env.A2_DATABASE_URL;
    if (!url) throw new Error("A2_DATABASE_URL is required");
    const { Pool } = loadPg();
    pool = new Pool({ connectionString: url });
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text
      );
      CREATE TABLE IF NOT EXISTS public.sms_inbound_coach_jobs (
        message_sid text PRIMARY KEY,
        clerk_user_id text,
        member_turn_token uuid,
        member_turn_lease_until timestamptz,
        sent_at timestamptz,
        outbound_message_sid text,
        status text,
        updated_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS public.v2_commitment (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text,
        status text,
        member_deleted_at timestamptz
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_v2_commitment_one_active_per_user
        ON public.v2_commitment (id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_user_accountability_season_one_active_per_user
        ON public.v2_commitment (id, clerk_user_id);
      CREATE TABLE IF NOT EXISTS public.v2_win (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text NOT NULL,
        source_type text,
        source_message_sid text,
        source_message_id uuid,
        source_event_id uuid,
        commitment_id uuid,
        occurred_at timestamptz,
        action_fact text,
        why_meaningful text,
        display_title text,
        display_body text,
        display_body_is_archival_detail boolean,
        occurred_local_date date,
        occurred_time_known boolean NOT NULL DEFAULT true,
        supporting_quote text,
        relationship_type text,
        recognition_mode text,
        candidate_ordinal smallint,
        idempotency_key text,
        schema_version text,
        win_kind text,
        status text NOT NULL DEFAULT 'active',
        hidden_at timestamptz,
        hidden_reason text,
        user_edited_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_v2_win_idempotency_key ON public.v2_win (idempotency_key);
      CREATE TABLE IF NOT EXISTS public.v2_commitment_event (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        commitment_id uuid,
        clerk_user_id text,
        event_type text,
        occurred_at timestamptz,
        source text,
        payload_json jsonb,
        idempotency_key text
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_v2_commitment_event_idempotency_key
        ON public.v2_commitment_event (idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_v2_commitment_event_commitment_occurred
        ON public.v2_commitment_event (commitment_id, occurred_at DESC);
      CREATE TABLE IF NOT EXISTS public.v2_commitment_sms_thread_memory (
        commitment_id uuid PRIMARY KEY,
        clerk_user_id text,
        open_question_pending boolean,
        open_question_asked_at timestamptz,
        open_question_source_message_sid text,
        updated_at timestamptz
      );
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
        editor_source text
      );
      CREATE TABLE IF NOT EXISTS public.sms_inbound_messages (
        id uuid PRIMARY KEY,
        clerk_user_id text,
        message_sid text
      );
    `);
    // Column checks match the production win constraints used by new writes.
    // This fixture does not enable RLS and does not run PostgREST.
    await pool.query(`
      TRUNCATE public.v2_win_revision, public.v2_commitment_event, public.v2_win,
        public.v2_commitment_sms_thread_memory, public.v2_commitment,
        public.sms_inbound_messages, public.account_deletion_requests;
      ALTER TABLE public.v2_win ALTER COLUMN display_body_is_archival_detail SET DEFAULT false;
      UPDATE public.v2_win SET display_body_is_archival_detail = false WHERE display_body_is_archival_detail IS NULL;
      ALTER TABLE public.v2_win ALTER COLUMN display_body_is_archival_detail SET NOT NULL;
      DROP INDEX IF EXISTS public.uq_v2_commitment_event_idempotency_key;
      CREATE UNIQUE INDEX uq_v2_commitment_event_idempotency_key
        ON public.v2_commitment_event (idempotency_key)
        WHERE idempotency_key IS NOT NULL;
    `);
    await pool.query(`
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_source_type_check
          CHECK (source_type IS NULL OR source_type IN ('sms_inbound', 'system_event', 'manual'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_kind_check
          CHECK (win_kind IS NULL OR win_kind IN ('goal_win', 'proud_moment'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_status_check
          CHECK (status IN ('active', 'hidden'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_recognition_mode_check
          CHECK (recognition_mode IS NULL OR recognition_mode IN ('user_identified', 'coach_recognized'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_action_fact_len_check
          CHECK (action_fact IS NULL OR char_length(action_fact) <= 240);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_display_title_len_check
          CHECK (display_title IS NULL OR char_length(display_title) <= 80);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_display_body_len_check
          CHECK (display_body IS NULL OR char_length(display_body) <= 240);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_why_len_check
          CHECK (why_meaningful IS NULL OR char_length(why_meaningful) <= 360);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_quote_len_check
          CHECK (supporting_quote IS NULL OR char_length(supporting_quote) <= 240);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_sms_sid_check
          CHECK (source_type IS DISTINCT FROM 'sms_inbound' OR source_message_sid IS NOT NULL);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        ALTER TABLE public.v2_win ADD CONSTRAINT v2_win_candidate_ordinal_check
          CHECK (candidate_ordinal IS NULL OR candidate_ordinal >= 0);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.set_v2_win_updated_at()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.updated_at = now();
        RETURN NEW;
      END $$;
    `);
    await pool.query(`
      DROP TRIGGER IF EXISTS trg_v2_win_updated_at ON public.v2_win;
      CREATE TRIGGER trg_v2_win_updated_at
      BEFORE UPDATE ON public.v2_win
      FOR EACH ROW EXECUTE PROCEDURE public.set_v2_win_updated_at();
    `);
    await pool.query(`DROP FUNCTION IF EXISTS public.sms_account_deletion_member_blocked(text);`);
    await pool.query(
      extractDollarFunction(
        readFileSync(DELETION_SQL, "utf8"),
        "CREATE FUNCTION public.sms_account_deletion_member_blocked("
      )
    );
    await pool.query(
      extractDollarFunction(
        readFileSync(LOCK_SQL, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_lock_member_goal_mutation("
      )
    );
    await pool.query(
      extractDollarFunction(
        readFileSync(HOLD_SQL, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn("
      )
    );
    await pool.query(
      extractDollarFunction(
        readFileSync(RECORD_SQL, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_record_accomplishments("
      )
    );
    await pool.query(`
      DROP FUNCTION IF EXISTS public.v2_apply_user_win_edit_mutation(
        uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz, date
      );
      DROP FUNCTION IF EXISTS public.v2_apply_user_win_edit_mutation(
        uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz
      );
    `);
    await pool.query(
      extractDollarFunction(
        readFileSync(EDIT_SQL, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_apply_user_win_edit_mutation("
      )
    );
    const checksums = await pool.query(`
      SELECT md5(pg_get_functiondef('public.v2_record_accomplishments(text,jsonb,text,uuid)'::regprocedure)) AS record_md5,
             md5(pg_get_functiondef('public.v2_apply_user_win_edit_mutation(uuid,text,timestamptz,text,text,timestamptz,uuid,text,text,timestamptz)'::regprocedure)) AS edit_md5,
             md5(pg_get_functiondef('public.v2_lock_member_goal_mutation(text)'::regprocedure)) AS lock_md5,
             md5(pg_get_functiondef('public.sms_account_deletion_member_blocked(text)'::regprocedure)) AS deletion_md5,
             md5(pg_get_functiondef('public.v2_hold_inbound_member_turn(text,uuid,integer,text)'::regprocedure)) AS hold_md5
    `);
    expect(checksums.rows[0]).toEqual({
      record_md5: "a900e47ff68ab0429affcf0c1ca4d232",
      edit_md5: "0a8d3a2d5d915f5a7b9c91ade4efe5c6",
      lock_md5: "70b4be8f77224b7ea7cbb192b8b7f3d4",
      deletion_md5: "4bdd98eefbe4efd4fd822b1e63372d71",
      hold_md5: "2a5da36289aba2914faa0ccd193ee5a0",
    });
    await pool.query(`
      REVOKE ALL ON FUNCTION public.v2_record_accomplishments(text, jsonb, text, uuid) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION public.v2_record_accomplishments(text, jsonb, text, uuid) TO service_role;
    `);
    await pool.query(readFileSync(MIGRATION, "utf8"));
    const deployed = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_record_accomplishments(text,jsonb,text,uuid)'::regprocedure)) AS record_md5`
    );
    expect(deployed.rows[0]?.record_md5).toBe("f8ceaa918ebba2994b268fbe2220006a");
    await pool.query(
      `ALTER TABLE public.v2_commitment
         ADD COLUMN IF NOT EXISTS cadence_kind text NOT NULL DEFAULT 'daily'`
    );
    await pool.query(`
      CREATE FUNCTION public.v2_apply_goal_operation(
        text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
      ) RETURNS void LANGUAGE sql AS 'SELECT NULL::void';
      CREATE FUNCTION public.v2_refine_goal(
        text, uuid, text, timestamptz, text, text, text, uuid
      ) RETURNS void LANGUAGE sql AS 'SELECT NULL::void';
    `);
    await pool.query(readFileSync(CADENCE_MIGRATION, "utf8"));
    const writerAfterCadence = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_record_accomplishments(text,jsonb,text,uuid)'::regprocedure)) AS record_md5`
    );
    expect(writerAfterCadence.rows[0]?.record_md5).toBe("7659cadee2abf1009ff63a8559adbdb8");
    await pool.query(`
      ALTER TABLE public.v2_commitment
        ADD COLUMN IF NOT EXISTS behavior_statement text NOT NULL DEFAULT 'Read daily',
        ADD COLUMN IF NOT EXISTS title text NOT NULL DEFAULT 'Goal Win',
        ADD COLUMN IF NOT EXISTS overarching_objective text,
        ADD COLUMN IF NOT EXISTS objective_posture text,
        ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
        ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
      CREATE OR REPLACE FUNCTION public.set_v2_win_updated_at()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        NEW.updated_at = now();
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS trg_v2_win_updated_at ON public.v2_win;
      CREATE TRIGGER trg_v2_win_updated_at
        BEFORE UPDATE ON public.v2_win
        FOR EACH ROW
        EXECUTE PROCEDURE public.set_v2_win_updated_at();
    `);
    await pool.query(readFileSync(DAY_COMPLETION_MIGRATION, "utf8"));
    const writerAfterDay = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_record_accomplishments(text,jsonb,text,uuid)'::regprocedure)) AS record_md5`
    );
    expect(writerAfterDay.rows[0]?.record_md5).toBe("7659cadee2abf1009ff63a8559adbdb8");
    const beforeUniversal = await pool.query(`
      SELECT md5(pg_get_functiondef('public.v2_goal_day_completion_snapshot(text,uuid,date,timestamptz,timestamptz,text)'::regprocedure)) AS snapshot_md5,
             md5(pg_get_functiondef('public.v2_goal_day_completion_snapshots(text,jsonb,date,timestamptz,timestamptz)'::regprocedure)) AS batch_md5,
             md5(pg_get_functiondef('public.v2_set_goal_day_completion(text,uuid,date,date,text,text,timestamptz,timestamptz,timestamptz,text,text,uuid,timestamptz,text)'::regprocedure)) AS setter_md5
    `);
    expect(beforeUniversal.rows[0]).toEqual({
      snapshot_md5: "752bbe6ab2b8146f4f61278dbe5042a3",
      batch_md5: "647509f929b94bcb093589d7d4a03b2c",
      setter_md5: "1313ab0d3c514ac6ec3c6c94c7c0b885",
    });
    await pool.query(readFileSync(UNIVERSAL_COMPLETION_MIGRATION, "utf8"));
    const afterUniversal = await pool.query(`
      SELECT md5(pg_get_functiondef('public.v2_record_accomplishments(text,jsonb,text,uuid)'::regprocedure)) AS record_md5,
             md5(pg_get_functiondef('public.v2_goal_day_completion_snapshot(text,uuid,date,timestamptz,timestamptz,text)'::regprocedure)) AS snapshot_md5,
             md5(pg_get_functiondef('public.v2_goal_day_completion_snapshots(text,jsonb,date,timestamptz,timestamptz)'::regprocedure)) AS batch_md5,
             md5(pg_get_functiondef('public.v2_set_goal_day_completion(text,uuid,date,date,text,text,timestamptz,timestamptz,timestamptz,text,text,uuid,timestamptz,text)'::regprocedure)) AS setter_md5
    `);
    expect(afterUniversal.rows[0]?.batch_md5).toBe("647509f929b94bcb093589d7d4a03b2c");
    expect(afterUniversal.rows[0]?.record_md5).not.toBe("7659cadee2abf1009ff63a8559adbdb8");
    expect(afterUniversal.rows[0]?.snapshot_md5).not.toBe("752bbe6ab2b8146f4f61278dbe5042a3");
    expect(afterUniversal.rows[0]?.setter_md5).not.toBe("1313ab0d3c514ac6ec3c6c94c7c0b885");
    await pool.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON
        public.v2_win,
        public.v2_commitment,
        public.v2_commitment_event,
        public.v2_win_revision,
        public.account_deletion_requests
      TO service_role;
    `);
  }, 120000);

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query(`
      TRUNCATE public.v2_win_revision, public.v2_commitment_event, public.v2_win,
        public.v2_commitment_sms_thread_memory, public.v2_commitment,
        public.sms_inbound_messages, public.account_deletion_requests
    `);
  });

  async function goal(clerk: string, status = "active"): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_commitment (id, clerk_user_id, status) VALUES ($1, $2, $3)`,
      [id, clerk, status]
    );
    return id;
  }

  async function ask(commitmentId: string, clerk: string, sid: string, askedAt: string) {
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory
        (commitment_id, clerk_user_id, open_question_pending, open_question_asked_at, open_question_source_message_sid)
       VALUES ($1, $2, true, $3, $4)`,
      [commitmentId, clerk, askedAt, sid]
    );
  }

  function winItem(over: Record<string, unknown>) {
    return {
      kind: "goal_win",
      accomplishment_id: randomUUID(),
      attribution: "independent",
      occurred_at: "2026-12-06T17:00:00.000Z",
      source_type: "manual",
      recognition_mode: "user_identified",
      action_fact: "Walked the block",
      display_title: "Walked",
      display_body: "Walked the block",
      ...over,
    };
  }

  async function record(clerk: string, items: unknown[], client: PgClient | PgPool = pool) {
    const result = await client.query(
      `SELECT item_index, outcome, result_win_id::text, result_event_id::text, result_commitment_id::text,
              result_win_kind, result_status, result_idempotency_key, result_occurred_at
       FROM public.v2_record_accomplishments($1, $2::jsonb)
       ORDER BY item_index`,
      [clerk, JSON.stringify(items)]
    );
    return result.rows;
  }

  async function updatedAt(winId: string): Promise<string> {
    const result = await pool.query(
      `SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
       FROM public.v2_win WHERE id = $1`,
      [winId]
    );
    return String(result.rows[0]?.stamp);
  }

  async function winCount(clerk: string): Promise<number> {
    const result = await pool.query(`SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1`, [
      clerk,
    ]);
    return Number(result.rows[0]?.n);
  }

  async function openReply(clerk: string) {
    const commitmentId = await goal(clerk);
    const asked = "2026-12-06T15:00:00.000Z";
    await ask(commitmentId, clerk, "SMQ", asked);
    const messageId = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SM1')`,
      [messageId, clerk]
    );
    const reply = (over: Record<string, unknown> = {}) =>
      winItem({
        attribution: "accountability_reply",
        commitment_id: commitmentId,
        question_source_message_sid: "SMQ",
        question_asked_at: asked,
        source_type: "sms_inbound",
        source_message_sid: "SM1",
        source_message_id: messageId,
        ...over,
      });
    return { commitmentId, reply };
  }

  async function seedWin(args: {
    clerk: string;
    commitmentId: string | null;
    winKind?: string;
    day?: string | null;
    timeKnown?: boolean;
    occurredAt?: string;
  }) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, commitment_id, occurred_at, occurred_local_date, occurred_time_known,
         action_fact, display_title, display_body, idempotency_key, win_kind, status, recognition_mode, source_type)
       VALUES ($1, $2, $3, $4, $5, $6, 'Walked', 'Walked', 'Walked the block', $7, $8, 'active',
               'user_identified', 'manual')`,
      [
        id,
        args.clerk,
        args.commitmentId,
        args.occurredAt ?? "2026-12-06T17:00:00.000Z",
        args.day === undefined ? "2026-12-06" : args.day,
        args.timeKnown ?? false,
        `seed-${id}`,
        args.winKind ?? "goal_win",
      ]
    );
    return id;
  }

  function homeItem(
    commitmentId: string,
    day: string,
    range: { startUtcIso: string; endUtcIso: string },
    over: Record<string, unknown> = {}
  ) {
    return winItem({
      accomplishment_id: dailyGoalCompletionId(commitmentId, day),
      attribution: "independent",
      commitment_id: commitmentId,
      occurred_at: "2026-12-06T17:00:00.000Z",
      occurrence_local_date: day,
      occurred_time_known: false,
      goal_day_completion: true,
      day_range_start: range.startUtcIso,
      day_range_end: range.endUtcIso,
      source_type: "manual",
      ...over,
    });
  }

  it("rejects every contradictory answer and still saves an unrelated sibling", async () => {
    const clerk = "user_contradict";
    const commitmentId = await goal(clerk);
    const other = await goal(clerk);
    const asked = "2026-12-06T15:00:00.000Z";
    await ask(commitmentId, clerk, "SMQ", asked);
    await ask(other, clerk, "SMQ2", asked);
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SM1')`,
      [randomUUID(), clerk]
    );
    const rows = await record(clerk, [
      winItem({
        kind: "goal_win",
        attribution: "accountability_reply",
        commitment_id: commitmentId,
        question_source_message_sid: "SMQ",
        question_asked_at: asked,
        source_type: "sms_inbound",
        source_message_sid: "SM1",
      }),
      winItem({
        kind: "missed",
        attribution: "accountability_reply",
        commitment_id: commitmentId,
        question_source_message_sid: " SMQ ",
        question_asked_at: "2026-12-06T10:00:00-05:00",
        source_type: "sms_inbound",
        source_message_sid: "SM1",
      }),
      winItem({
        kind: "goal_win",
        attribution: "accountability_reply",
        commitment_id: other,
        question_source_message_sid: "SMQ2",
        question_asked_at: asked,
        source_type: "sms_inbound",
        source_message_sid: "SM1",
      }),
    ]);
    expect(rows.map((row) => row.outcome)).toEqual([
      "conflict_obsolete_question",
      "conflict_obsolete_question",
      "recorded",
    ]);
    expect(await winCount(clerk)).toBe(1);
  });

  it("keeps one new equivalent answer and replays an exact duplicate without calling the extra id saved", async () => {
    const clerk = "user_duplicate";
    const commitmentId = await goal(clerk);
    const asked = "2026-12-06T15:00:00.000Z";
    await ask(commitmentId, clerk, "SMQ", asked);
    const messageId = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SM1')`,
      [messageId, clerk]
    );
    const firstId = randomUUID();
    const secondId = randomUUID();
    const shared = {
      kind: "goal_win",
      attribution: "accountability_reply",
      commitment_id: commitmentId,
      question_source_message_sid: "SMQ",
      question_asked_at: asked,
      source_type: "sms_inbound",
      source_message_sid: "SM1",
      source_message_id: messageId,
    };
    const rows = await record(clerk, [
      winItem({ ...shared, accomplishment_id: firstId }),
      winItem({ ...shared, accomplishment_id: secondId }),
      winItem({ ...shared, accomplishment_id: firstId }),
    ]);
    expect(rows.map((row) => row.outcome)).toEqual(["recorded", "conflict_obsolete_question", "replayed"]);
    expect(await winCount(clerk)).toBe(1);
    const again = await record(clerk, [winItem({ ...shared, accomplishment_id: firstId })]);
    expect(again[0]?.outcome).toBe("replayed");
    expect(await winCount(clerk)).toBe(1);
  });

  it("does not let a malformed item or a malformed historical timestamp poison a valid sibling", async () => {
    const clerk = "user_malformed";
    const commitmentId = await goal(clerk);
    const asked = "2026-12-06T15:00:00.000Z";
    await ask(commitmentId, clerk, "SMQ", asked);
    await pool.query(
      `INSERT INTO public.v2_commitment_event
        (commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key)
       VALUES ($1, $2, 'user_yes', now(), 'v2_accomplishment', $3::jsonb, $4)`,
      [
        commitmentId,
        clerk,
        JSON.stringify({
          attribution: "accountability_reply",
          question_source_message_sid: "OLD",
          question_asked_at: "not-a-timestamp",
        }),
        `bad-${randomUUID()}`,
      ]
    );
    const rows = await record(clerk, [
      { kind: "goal_win", accomplishment_id: "not valid", commitment_id: "nope" },
      winItem({
        attribution: "accountability_reply",
        commitment_id: commitmentId,
        question_source_message_sid: "SMQ",
        question_asked_at: "not-a-timestamp",
        source_type: "sms_inbound",
        source_message_sid: "SM1",
      }),
      winItem({
        attribution: "independent",
        commitment_id: commitmentId,
        source_type: "manual",
      }),
    ]);
    expect(rows.map((row) => row.outcome)).toEqual(["invalid_input", "invalid_input", "recorded"]);
    expect(await winCount(clerk)).toBe(1);
  });

  it("blocks a second outcome after the same question is reopened", async () => {
    const clerk = "user_reopened";
    const commitmentId = await goal(clerk);
    const asked = "2026-12-06T15:00:00.000Z";
    const messageId = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SM1')`,
      [messageId, clerk]
    );
    await ask(commitmentId, clerk, "SMQ", asked);
    const first = winItem({
      attribution: "accountability_reply",
      commitment_id: commitmentId,
      question_source_message_sid: "SMQ",
      question_asked_at: asked,
      source_type: "sms_inbound",
      source_message_sid: "SM1",
      source_message_id: messageId,
    });
    expect((await record(clerk, [first]))[0]?.outcome).toBe("recorded");
    await pool.query(
      `UPDATE public.v2_commitment_sms_thread_memory SET open_question_pending = true WHERE commitment_id = $1`,
      [commitmentId]
    );
    const second = await record(clerk, [
      winItem({
        attribution: "accountability_reply",
        commitment_id: commitmentId,
        question_source_message_sid: "SMQ",
        question_asked_at: "2026-12-06T10:00:00-05:00",
        source_type: "sms_inbound",
        source_message_sid: "SM1",
        source_message_id: messageId,
      }),
    ]);
    expect(second[0]?.outcome).toBe("conflict_obsolete_question");
    expect(await winCount(clerk)).toBe(1);
  });

  it("serializes two recordings of the same question", async () => {
    const clerk = "user_concurrent";
    const commitmentId = await goal(clerk);
    const asked = "2026-12-06T15:00:00.000Z";
    const messageId = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SM1')`,
      [messageId, clerk]
    );
    await ask(commitmentId, clerk, "SMQ", asked);
    const item = (id: string) =>
      winItem({
        accomplishment_id: id,
        attribution: "accountability_reply",
        commitment_id: commitmentId,
        question_source_message_sid: "SMQ",
        question_asked_at: asked,
        source_type: "sms_inbound",
        source_message_sid: "SM1",
        source_message_id: messageId,
      });
    const leftClient = await pool.connect();
    const rightClient = await pool.connect();
    let left: Array<Record<string, unknown>> = [];
    let right: Array<Record<string, unknown>> = [];
    try {
      [left, right] = await Promise.all([
        record(clerk, [item(randomUUID())], leftClient),
        record(clerk, [item(randomUUID())], rightClient),
      ]);
    } finally {
      leftClient.release?.();
      rightClient.release?.();
    }
    const outcomes = [left[0]?.outcome, right[0]?.outcome].sort();
    expect(outcomes).toEqual(["conflict_obsolete_question", "recorded"]);
    expect(await winCount(clerk)).toBe(1);
  });

  it("refuses a goal win linked to another goal, another member, or the wrong kind", async () => {
    const clerk = "user_link";
    const other = "user_other";
    const owned = await goal(clerk);
    const elsewhere = await goal(clerk);
    const foreign = await goal(other);
    const winId = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, commitment_id, occurred_at, action_fact, display_title, display_body,
         idempotency_key, win_kind, status, recognition_mode, source_type)
       VALUES ($1, $2, $3, now(), 'Walked', 'Walked', 'Walked', $4, 'goal_win', 'active', 'user_identified', 'manual')`,
      [winId, clerk, owned, `seed-${winId}`]
    );
    const wrongGoal = await record(clerk, [
      winItem({
        attribution: "accountability_reply",
        commitment_id: elsewhere,
        existing_win_id: winId,
        question_source_message_sid: "SMQ",
        question_asked_at: "2026-12-06T15:00:00.000Z",
        source_type: "sms_inbound",
        source_message_sid: "SM1",
      }),
    ]);
    expect(wrongGoal[0]?.outcome).toBe("idempotency_conflict");
    expect(wrongGoal[0]?.result_commitment_id).toBe(owned);
    const wrongMember = await record(other, [
      winItem({
        attribution: "explicit",
        commitment_id: foreign,
        existing_win_id: winId,
        source_type: "manual",
      }),
    ]);
    expect(wrongMember[0]?.outcome).toBe("not_found");
    await pool.query(`UPDATE public.v2_win SET win_kind = 'proud_moment', commitment_id = $2 WHERE id = $1`, [
      winId,
      owned,
    ]);
    const wrongKind = await record(clerk, [
      winItem({
        attribution: "explicit",
        commitment_id: owned,
        existing_win_id: winId,
        source_type: "manual",
      }),
    ]);
    expect(wrongKind[0]?.outcome).toBe("idempotency_conflict");
    const events = await pool.query(`SELECT count(*)::int AS n FROM public.v2_commitment_event`);
    expect(Number(events.rows[0]?.n)).toBe(0);
  });

  it("recognizes a proud moment that was later associated with a goal and does not record an outcome", async () => {
    const clerk = "user_proud";
    const commitmentId = await goal(clerk);
    const winId = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, commitment_id, occurred_at, action_fact, display_title, display_body,
         idempotency_key, win_kind, status, recognition_mode, source_type)
       VALUES ($1, $2, $3, now(), 'Finished', 'Finished', 'Finished', $4, 'proud_moment', 'active', 'user_identified', 'manual')`,
      [winId, clerk, commitmentId, `seed-${winId}`]
    );
    const rows = await record(clerk, [
      {
        kind: "proud_moment",
        accomplishment_id: randomUUID(),
        attribution: "explicit",
        occurred_at: "2026-12-06T17:00:00.000Z",
        source_type: "manual",
        recognition_mode: "user_identified",
        action_fact: "Finished",
        display_title: "Finished",
        display_body: "Finished",
        existing_win_id: winId,
      },
    ]);
    expect(rows[0]?.outcome).toBe("recognized");
    expect(rows[0]?.result_win_kind).toBe("proud_moment");
    expect(rows[0]?.result_event_id).toBeNull();
    const kind = await pool.query(`SELECT win_kind, status FROM public.v2_win WHERE id = $1`, [winId]);
    expect(kind.rows[0]).toMatchObject({ win_kind: "proud_moment", status: "active" });
  });

  it("replays an edited or hidden victory without restoring it", async () => {
    const clerk = "user_replay_edit";
    const commitmentId = await goal(clerk);
    const item = winItem({ attribution: "independent", commitment_id: commitmentId, source_type: "manual" });
    const saved = await record(clerk, [item]);
    expect(saved[0]?.outcome).toBe("recorded");
    const winId = String(saved[0]?.result_win_id);
    const currentStamp = await updatedAt(winId);
    const edited = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Updated title', 'Updated body', $4, $5, NULL, 'Walked the block', now(), NULL
       )`,
      [winId, clerk, currentStamp, item.occurred_at, commitmentId]
    );
    expect(edited.rows[0]?.result).toBe("applied");
    const replay = await record(clerk, [item]);
    expect(replay[0]?.outcome).toBe("replayed");
    expect(replay[0]?.result_status).toBe("active");
    const title = await pool.query(`SELECT display_title FROM public.v2_win WHERE id = $1`, [winId]);
    expect(title.rows[0]?.display_title).toBe("Updated title");

    const hiddenClerk = "user_replay_hide";
    const hiddenGoal = await goal(hiddenClerk);
    const hiddenItem = winItem({
      attribution: "independent",
      commitment_id: hiddenGoal,
      source_type: "manual",
    });
    const hiddenSaved = await record(hiddenClerk, [hiddenItem]);
    const hiddenId = String(hiddenSaved[0]?.result_win_id);
    const hiddenStamp = await updatedAt(hiddenId);
    const hide = await pool.query(
      `UPDATE public.v2_win
       SET status = 'hidden', hidden_at = now(), hidden_reason = 'user_deleted'
       WHERE id = $1 AND clerk_user_id = $2 AND status = 'active' AND updated_at = $3
       RETURNING id`,
      [hiddenId, hiddenClerk, hiddenStamp]
    );
    expect(hide.rows).toHaveLength(1);
    const secondHide = await pool.query(
      `UPDATE public.v2_win
       SET status = 'active'
       WHERE id = $1 AND clerk_user_id = $2 AND status = 'active' AND updated_at = $3
       RETURNING id`,
      [hiddenId, hiddenClerk, hiddenStamp]
    );
    expect(secondHide.rows).toHaveLength(0);
    const hiddenReplay = await record(hiddenClerk, [hiddenItem]);
    expect(hiddenReplay[0]?.outcome).toBe("replayed");
    expect(hiddenReplay[0]?.result_status).toBe("hidden");
    const still = await pool.query(`SELECT status FROM public.v2_win WHERE id = $1`, [hiddenId]);
    expect(still.rows[0]?.status).toBe("hidden");
  });

  it("does not add a checkbox victory after an SMS win on that local day", async () => {
    const clerk = "user_checkbox_sms";
    const commitmentId = await goal(clerk);
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const messageId = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SM1')`,
      [messageId, clerk]
    );
    const sms = await record(clerk, [
      winItem({
        attribution: "independent",
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T18:30:00.000Z",
        source_type: "sms_inbound",
        source_message_sid: "SM1",
        source_message_id: messageId,
      }),
    ]);
    expect(sms[0]?.outcome).toBe("recorded");
    const checkbox = await record(clerk, [
      winItem({
        accomplishment_id: dailyGoalCompletionId(commitmentId, day),
        attribution: "independent",
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T17:00:00.000Z",
        occurrence_local_date: day,
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: range.startUtcIso,
        day_range_end: range.endUtcIso,
        source_type: "manual",
      }),
    ]);
    expect(checkbox[0]?.outcome).toBe("recognized");
    expect(checkbox[0]?.result_win_id).toBe(sms[0]?.result_win_id);
    expect(checkbox[0]?.result_event_id).toBeNull();
    expect(await winCount(clerk)).toBe(1);
  });

  it("lets a checkbox and a later distinct SMS report remain two wins", async () => {
    const clerk = "user_sms_after";
    const commitmentId = await goal(clerk);
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const messageId = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SM9')`,
      [messageId, clerk]
    );
    const checkbox = await record(clerk, [
      winItem({
        accomplishment_id: dailyGoalCompletionId(commitmentId, day),
        attribution: "independent",
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T17:00:00.000Z",
        occurrence_local_date: day,
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: range.startUtcIso,
        day_range_end: range.endUtcIso,
        source_type: "manual",
      }),
    ]);
    const sms = await record(clerk, [
      winItem({
        attribution: "independent",
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T19:00:00.000Z",
        source_type: "sms_inbound",
        source_message_sid: "SM9",
        source_message_id: messageId,
        action_fact: "A different walk",
        display_title: "Different",
        display_body: "A different walk",
      }),
    ]);
    expect(checkbox[0]?.outcome).toBe("recorded");
    expect(sms[0]?.outcome).toBe("recorded");
    expect(await winCount(clerk)).toBe(2);
  });

  it("retries the same home checkbox and still replays a pre-deployment daily win", async () => {
    const clerk = "user_home_retry";
    const commitmentId = await goal(clerk);
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const accomplishmentId = dailyGoalCompletionId(commitmentId, day);
    const item = winItem({
      accomplishment_id: accomplishmentId,
      attribution: "independent",
      commitment_id: commitmentId,
      occurred_at: "2026-12-06T17:00:00.000Z",
      occurrence_local_date: day,
      occurred_time_known: false,
      goal_day_completion: true,
      day_range_start: range.startUtcIso,
      day_range_end: range.endUtcIso,
      source_type: "manual",
    });
    expect((await record(clerk, [item]))[0]?.outcome).toBe("recorded");
    expect((await record(clerk, [item]))[0]?.outcome).toBe("replayed");
    expect(await winCount(clerk)).toBe(1);

    const legacyClerk = "user_legacy_daily";
    const legacyGoal = await goal(legacyClerk);
    const legacyId = dailyGoalCompletionId(legacyGoal, day);
    const winKey = `win_v1:accomplishment:${legacyClerk.length}:${legacyClerk}:${legacyId.length}:${legacyId}`;
    const eventKey = `goal_outcome:v1:${legacyClerk.length}:${legacyClerk}:${legacyId.length}:${legacyId}`;
    const legacyWin = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, commitment_id, occurred_at, occurred_local_date, occurred_time_known,
         action_fact, display_title, display_body, idempotency_key, win_kind, status, recognition_mode, source_type)
       VALUES ($1, $2, $3, '2026-12-06T18:11:00.000Z', NULL, true, 'Walked', 'Walked', 'Walked the block',
               $4, 'goal_win', 'active', 'user_identified', 'manual')`,
      [legacyWin, legacyClerk, legacyGoal, winKey]
    );
    await pool.query(
      `INSERT INTO public.v2_commitment_event
        (commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key)
       VALUES ($1, $2, 'user_yes', '2026-12-06T18:11:00.000Z', 'v2_accomplishment', $3::jsonb, $4)`,
      [
        legacyGoal,
        legacyClerk,
        JSON.stringify({ accomplishment_id: legacyId, attribution: "independent", accountability_outcome: true }),
        eventKey,
      ]
    );
    const legacy = await record(legacyClerk, [
      winItem({
        accomplishment_id: legacyId,
        attribution: "independent",
        commitment_id: legacyGoal,
        occurred_at: "2026-12-06T17:00:00.000Z",
        occurrence_local_date: day,
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: range.startUtcIso,
        day_range_end: range.endUtcIso,
        source_type: "manual",
      }),
    ]);
    expect(legacy[0]?.outcome).toBe("replayed");
    expect(legacy[0]?.result_win_id).toBe(legacyWin);
    expect(await winCount(legacyClerk)).toBe(1);
    const stored = await pool.query(
      `SELECT occurred_at, occurred_local_date FROM public.v2_win WHERE id = $1`,
      [legacyWin]
    );
    expect(new Date(String(stored.rows[0]?.occurred_at)).toISOString()).toBe("2026-12-06T18:11:00.000Z");
    expect(stored.rows[0]?.occurred_local_date).toBeNull();
  });

  it("counts a stored local date on its own day across the UTC boundary and DST lengths", async () => {
    const clerk = "user_local_date";
    const commitmentId = await goal(clerk);
    const winId = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, commitment_id, occurred_at, occurred_local_date, occurred_time_known,
         action_fact, display_title, display_body, idempotency_key, win_kind, status, recognition_mode, source_type)
       VALUES ($1, $2, $3, '2026-12-06T16:00:00.000Z', '2026-12-07', false, 'Walked', 'Walked', 'Walked the block',
               $4, 'goal_win', 'active', 'user_identified', 'manual')`,
      [winId, clerk, commitmentId, `seed-${winId}`]
    );
    const today = localDayUtcRange("2026-12-07", "America/New_York")!;
    const yesterday = localDayUtcRange("2026-12-06", "America/New_York")!;
    const onStoredDay = await record(clerk, [
      winItem({
        accomplishment_id: dailyGoalCompletionId(commitmentId, "2026-12-07"),
        commitment_id: commitmentId,
        occurred_at: "2026-12-07T17:00:00.000Z",
        occurrence_local_date: "2026-12-07",
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: today.startUtcIso,
        day_range_end: today.endUtcIso,
      }),
    ]);
    const onTimestampDay = await record(clerk, [
      winItem({
        accomplishment_id: dailyGoalCompletionId(commitmentId, "2026-12-06"),
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T17:00:00.000Z",
        occurrence_local_date: "2026-12-06",
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: yesterday.startUtcIso,
        day_range_end: yesterday.endUtcIso,
      }),
    ]);
    expect(onStoredDay[0]?.outcome).toBe("recognized");
    expect(onTimestampDay[0]?.outcome).toBe("recorded");

    const spring = localDayUtcRange("2026-03-08", "America/New_York")!;
    const fall = localDayUtcRange("2026-11-01", "America/New_York")!;
    const shortRange = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: spring.startUtcIso,
        occurrence_local_date: "2026-03-08",
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: spring.startUtcIso,
        day_range_end: new Date(Date.parse(spring.startUtcIso) + 22 * 3600000).toISOString(),
      }),
    ]);
    expect(shortRange[0]?.outcome).toBe("invalid_input");
    const springWin = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: "2026-03-08T16:00:00.000Z",
        occurrence_local_date: "2026-03-08",
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: spring.startUtcIso,
        day_range_end: spring.endUtcIso,
      }),
    ]);
    const fallWin = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: "2026-11-01T16:00:00.000Z",
        occurrence_local_date: "2026-11-01",
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: fall.startUtcIso,
        day_range_end: fall.endUtcIso,
      }),
    ]);
    expect(springWin[0]?.outcome).toBe("recorded");
    expect(fallWin[0]?.outcome).toBe("recorded");
  });

  it("replays one explicit report and records a second distinct same-day report", async () => {
    const clerk = "user_explicit";
    const commitmentId = await goal(clerk);
    const occurred = "2026-12-06T18:04:00.000Z";
    const item = winItem({
      attribution: "independent",
      commitment_id: commitmentId,
      occurred_at: occurred,
      source_type: "manual",
    });
    expect((await record(clerk, [item]))[0]?.outcome).toBe("recorded");
    expect((await record(clerk, [item]))[0]?.outcome).toBe("replayed");
    const shifted = await record(clerk, [winItem({ ...item, occurred_at: "2026-12-06T18:09:00.000Z" })]);
    expect(shifted[0]?.outcome).toBe("idempotency_conflict");
    const second = await record(clerk, [
      winItem({
        attribution: "independent",
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T21:00:00.000Z",
        source_type: "manual",
        action_fact: "Second walk",
        display_title: "Second",
        display_body: "Second walk",
      }),
    ]);
    expect(second[0]?.outcome).toBe("recorded");
    expect(await winCount(clerk)).toBe(2);
  });

  it("rejects another member's goal before writing a revision and edits owned history", async () => {
    const clerk = "user_edit";
    const other = "user_edit_other";
    const owned = await goal(clerk, "abandoned");
    await pool.query(`UPDATE public.v2_commitment SET member_deleted_at = now() WHERE id = $1`, [owned]);
    const foreign = await goal(other);
    const winId = randomUUID();
    const occurred = "2026-12-06T17:00:00.000Z";
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, commitment_id, occurred_at, occurred_local_date, occurred_time_known,
         action_fact, display_title, display_body, idempotency_key, win_kind, status, recognition_mode, source_type, updated_at)
       VALUES ($1, $2, NULL, $3, '2026-12-06', true, 'Walked', 'Walked', 'Walked the block', $4,
               'goal_win', 'active', 'user_identified', 'manual', '2026-12-06T17:05:00.000Z')`,
      [winId, clerk, occurred, `seed-${winId}`]
    );
    const expected = "2026-12-06T17:05:00.000Z";
    const rejected = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Walked', 'Walked the block', $4, $5, NULL, 'Walked', $3
       )`,
      [winId, clerk, expected, occurred, foreign]
    );
    expect(rejected.rows[0]?.result).toBe("error");
    const revisions = await pool.query(`SELECT count(*)::int AS n FROM public.v2_win_revision WHERE win_id = $1`, [
      winId,
    ]);
    expect(Number(revisions.rows[0]?.n)).toBe(0);

    const overall = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Walked', 'Walked the block', $4, NULL, NULL, 'Walked', $3
       )`,
      [winId, clerk, expected, occurred]
    );
    expect(overall.rows[0]?.result).toBe("applied");
    const afterOverall = await pool.query(
      `SELECT commitment_id, occurred_local_date::text, occurred_time_known,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
       FROM public.v2_win WHERE id = $1`,
      [winId]
    );
    expect(afterOverall.rows[0]?.commitment_id).toBeNull();
    expect(afterOverall.rows[0]?.occurred_local_date).toBe("2026-12-06");
    expect(afterOverall.rows[0]?.occurred_time_known).toBe(true);

    const historical = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Dated', 'Dated body', $4, $5, NULL, 'Walked', now(), '2026-12-08'
       )`,
      [winId, clerk, afterOverall.rows[0]?.updated_at, "2026-12-08T17:00:00.000Z", owned]
    );
    expect(historical.rows[0]?.result).toBe("applied");
    const afterDate = await pool.query(
      `SELECT commitment_id, occurred_at, occurred_local_date::text, occurred_time_known
       FROM public.v2_win WHERE id = $1`,
      [winId]
    );
    expect(afterDate.rows[0]?.commitment_id).toBe(owned);
    expect(afterDate.rows[0]?.occurred_local_date).toBe("2026-12-08");
    expect(afterDate.rows[0]?.occurred_time_known).toBe(false);
    const revision = await pool.query(
      `SELECT previous_occurred_local_date::text AS day, previous_occurred_time_known AS known
       FROM public.v2_win_revision WHERE win_id = $1 ORDER BY edited_at DESC LIMIT 1`,
      [winId]
    );
    expect(revision.rows[0]).toMatchObject({ day: "2026-12-06", known: true });
  });

  it("preserves occurrence metadata for a wording edit and stays callable without the date argument", async () => {
    const clerk = "user_wording";
    const winId = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, commitment_id, occurred_at, occurred_local_date, occurred_time_known,
         action_fact, display_title, display_body, idempotency_key, win_kind, status, recognition_mode, source_type, updated_at)
       VALUES ($1, $2, NULL, '2026-12-06T17:00:00.000Z', '2026-12-06', false, 'Walked', 'Walked', 'Walked the block',
               $3, 'goal_win', 'active', 'user_identified', 'manual', '2026-12-06T17:05:00.000Z')`,
      [winId, clerk, `seed-${winId}`]
    );
    const wording = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1::uuid, $2, $3::timestamptz, $4, $5, $6::timestamptz, NULL::uuid, NULL::text, $7, $8::timestamptz
       )`,
      [
        winId,
        clerk,
        "2026-12-06T17:05:00.000Z",
        "Renamed",
        "Renamed body",
        "2026-12-06T17:00:00.000Z",
        "Walked",
        "2026-12-06T18:00:00.000Z",
      ]
    );
    expect(wording.rows[0]?.result).toBe("applied");
    const kept = await pool.query(
      `SELECT occurred_local_date::text AS day, occurred_time_known AS known FROM public.v2_win WHERE id = $1`,
      [winId]
    );
    expect(kept.rows[0]).toMatchObject({ day: "2026-12-06", known: false });

    const movedStamp = await updatedAt(winId);
    const oldCaller = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1::uuid, $2, $3::timestamptz, $4, $5, $6::timestamptz, NULL::uuid, NULL::text, $7, now()
       )`,
      [winId, clerk, movedStamp, "Moved", "Moved body", "2026-12-09T17:00:00.000Z", "Walked"]
    );
    expect(oldCaller.rows[0]?.result).toBe("error");
    const preserved = await pool.query(
      `SELECT display_title, occurred_at, occurred_local_date::text AS day, occurred_time_known AS known
       FROM public.v2_win WHERE id = $1`,
      [winId]
    );
    expect(preserved.rows[0]?.display_title).toBe("Renamed");
    expect(new Date(preserved.rows[0]?.occurred_at as string | Date).toISOString()).toBe(
      "2026-12-06T17:00:00.000Z"
    );
    expect(preserved.rows[0]?.day).toBe("2026-12-06");
    expect(preserved.rows[0]?.known).toBe(false);
    const revisions = await pool.query(`SELECT count(*)::int AS n FROM public.v2_win_revision WHERE win_id = $1`, [
      winId,
    ]);
    expect(Number(revisions.rows[0]?.n)).toBe(1);
    const signatures = await pool.query(
      `SELECT pronargs FROM pg_proc WHERE proname = 'v2_apply_user_win_edit_mutation'`
    );
    expect(signatures.rows.map((row) => Number(row.pronargs))).toEqual([11]);
  });

  it("records a valid accountability answer after empty text, a bad win id, and bad evidence", async () => {
    const clerk = "user_poison";
    const { commitmentId, reply } = await openReply(clerk);
    const siblingGoal = await goal(clerk);
    const rows = await record(clerk, [
      reply({ action_fact: "" }),
      reply({ display_title: " " }),
      reply({ display_body: "" }),
      reply({ existing_win_id: "not-a-uuid" }),
      reply({ occurred_at: "not-a-timestamp" }),
      reply({ occurred_at: "2026-02-30T12:00:00.000Z" }),
      reply({ source_message_id: "not-a-uuid" }),
      reply({ source_message_sid: "SM-MISSING" }),
      reply(),
      winItem({
        commitment_id: siblingGoal,
        action_fact: "Sibling walk",
        display_title: "Sibling",
        display_body: "Sibling walk",
      }),
    ]);
    expect(rows.map((row) => row.outcome)).toEqual([
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "not_found",
      "recorded",
      "recorded",
    ]);
    expect(await winCount(clerk)).toBe(2);
    const dated = await record(clerk, [
      winItem({
        commitment_id: siblingGoal,
        occurrence_local_date: "2026-02-30",
        action_fact: "Impossible day",
        display_title: "Impossible",
        display_body: "Impossible day",
      }),
    ]);
    expect(dated[0]?.outcome).toBe("invalid_input");
    const stored = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1 AND display_title = 'Impossible'`,
      [clerk]
    );
    expect(Number(stored.rows[0]?.n)).toBe(0);
  });

  it("rejects an impossible calendar date in equivalent and contradictory batches", async () => {
    const equivalentClerk = "user_bad_date_same";
    const equivalent = await openReply(equivalentClerk);
    const same = await record(equivalentClerk, [
      equivalent.reply({ occurrence_local_date: "2026-02-30" }),
      equivalent.reply({ occurrence_local_date: null }),
    ]);
    expect(same.map((row) => row.outcome)).toEqual(["invalid_input", "recorded"]);
    expect(await winCount(equivalentClerk)).toBe(1);
    const kept = await pool.query(
      `SELECT occurred_local_date FROM public.v2_win WHERE clerk_user_id = $1`,
      [equivalentClerk]
    );
    expect(kept.rows[0]?.occurred_local_date).toBeNull();

    const contradictoryClerk = "user_bad_date_contra";
    const contradictory = await openReply(contradictoryClerk);
    const mixed = await record(contradictoryClerk, [
      contradictory.reply({ kind: "missed", occurrence_local_date: "2026-02-30" }),
      contradictory.reply(),
    ]);
    expect(mixed.map((row) => row.outcome)).toEqual(["invalid_input", "recorded"]);
    expect(await winCount(contradictoryClerk)).toBe(1);

    const linkedClerk = "user_bad_date_link";
    const linked = await openReply(linkedClerk);
    const existing = await seedWin({ clerk: linkedClerk, commitmentId: linked.commitmentId });
    const linkedRows = await record(linkedClerk, [
      linked.reply({ existing_win_id: existing, occurrence_local_date: "2026-02-30" }),
      linked.reply(),
    ]);
    expect(linkedRows.map((row) => row.outcome)).toEqual(["invalid_input", "recorded"]);
    const linkedEvents = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE clerk_user_id = $1`,
      [linkedClerk]
    );
    expect(Number(linkedEvents.rows[0]?.n)).toBe(1);
  });

  it("accepts a home-day completion only when the request is that one item", async () => {
    const clerk = "user_home_single";
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const commitmentId = await goal(clerk);
    const other = await goal(clerk);
    const mixed = await record(clerk, [
      homeItem(commitmentId, day, range),
      winItem({
        commitment_id: other,
        action_fact: "Other walk",
        display_title: "Other",
        display_body: "Other walk",
      }),
    ]);
    expect(mixed.map((row) => row.outcome)).toEqual(["invalid_input", "recorded"]);
    const alone = await record(clerk, [homeItem(commitmentId, day, range)]);
    expect(alone[0]?.outcome).toBe("recorded");
    expect(await winCount(clerk)).toBe(2);
  });

  it("does not let a wrong existing victory block a valid answer to the same question", async () => {
    const clerk = "user_wrong_win";
    const { commitmentId, reply } = await openReply(clerk);
    const foreign = await seedWin({ clerk: "user_wrong_win_other", commitmentId: await goal("user_wrong_win_other") });
    const otherGoal = await goal(clerk);
    const wrongGoal = await seedWin({ clerk, commitmentId: otherGoal });
    const wrongKind = await seedWin({ clerk, commitmentId: null, winKind: "proud_moment" });
    const rows = await record(clerk, [
      reply({ existing_win_id: foreign }),
      reply({ existing_win_id: wrongGoal }),
      reply({ existing_win_id: wrongKind }),
      reply(),
    ]);
    expect(rows.map((row) => row.outcome)).toEqual([
      "not_found",
      "idempotency_conflict",
      "idempotency_conflict",
      "recorded",
    ]);
    expect(await winCount(clerk)).toBe(3);
    const saved = await pool.query(
      `SELECT commitment_id::text FROM public.v2_win
       WHERE clerk_user_id = $1 AND idempotency_key LIKE 'win_v1:%'`,
      [clerk]
    );
    expect(saved.rows.map((row) => row.commitment_id)).toEqual([commitmentId]);
  });

  it("rejects contradictory answers without choosing one and still replays the recorded answer", async () => {
    const clerk = "user_choice";
    const { reply } = await openReply(clerk);
    const siblingGoal = await goal(clerk);
    const yes = reply();
    const first = await record(clerk, [yes]);
    expect(first[0]?.outcome).toBe("recorded");
    const rows = await record(clerk, [
      yes,
      reply({ kind: "missed" }),
      reply({ action_fact: "" }),
      winItem({
        commitment_id: siblingGoal,
        action_fact: "Sibling walk",
        display_title: "Sibling",
        display_body: "Sibling walk",
      }),
    ]);
    expect(rows.map((row) => row.outcome)).toEqual([
      "replayed",
      "conflict_obsolete_question",
      "invalid_input",
      "recorded",
    ]);
    expect(await winCount(clerk)).toBe(2);
  });

  it("keeps a historical checkbox replay from standing in for a moved or hidden victory", async () => {
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const clerk = "user_moved_goal";
    const commitmentId = await goal(clerk);
    const otherGoal = await goal(clerk, "abandoned");
    const item = homeItem(commitmentId, day, range);
    const saved = await record(clerk, [item]);
    expect(saved[0]?.outcome).toBe("recorded");
    const winId = String(saved[0]?.result_win_id);
    const stamp = await updatedAt(winId);
    const movedGoal = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1::uuid, $2, $3::timestamptz, 'Walked', 'Walked the block', $4::timestamptz, $5::uuid,
         NULL::text, 'Walked the block', now(), NULL::date
       )`,
      [winId, clerk, stamp, "2026-12-06T17:00:00.000Z", otherGoal]
    );
    expect(movedGoal.rows[0]?.result).toBe("applied");
    const replayGoal = await record(clerk, [item]);
    expect(replayGoal[0]?.outcome).toBe("replayed");
    expect(replayGoal[0]?.result_win_id).toBe(winId);
    expect(await winCount(clerk)).toBe(1);
    const goalNow = await pool.query(`SELECT commitment_id::text FROM public.v2_win WHERE id = $1`, [winId]);
    expect(goalNow.rows[0]?.commitment_id).toBe(otherGoal);

    const dayClerk = "user_moved_day";
    const dayGoal = await goal(dayClerk);
    const dayItem = homeItem(dayGoal, day, range);
    const daySaved = await record(dayClerk, [dayItem]);
    const dayWin = String(daySaved[0]?.result_win_id);
    const dayStamp = await updatedAt(dayWin);
    const movedDay = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1::uuid, $2, $3::timestamptz, 'Walked', 'Walked the block', $4::timestamptz, $5::uuid,
         NULL::text, 'Walked the block', now(), '2026-12-08'::date
       )`,
      [dayWin, dayClerk, dayStamp, "2026-12-08T17:00:00.000Z", dayGoal]
    );
    expect(movedDay.rows[0]?.result).toBe("applied");
    const replayDay = await record(dayClerk, [dayItem]);
    expect(replayDay[0]?.outcome).toBe("replayed");
    expect(await winCount(dayClerk)).toBe(1);
    const dayStored = await pool.query(
      `SELECT occurred_local_date::text AS day, occurred_time_known AS known FROM public.v2_win WHERE id = $1`,
      [dayWin]
    );
    expect(dayStored.rows[0]).toMatchObject({ day: "2026-12-08", known: false });

    const hiddenClerk = "user_checkbox_hide";
    const hiddenGoal = await goal(hiddenClerk);
    const hiddenItem = homeItem(hiddenGoal, day, range);
    const hiddenSaved = await record(hiddenClerk, [hiddenItem]);
    const hiddenId = String(hiddenSaved[0]?.result_win_id);
    const hiddenStamp = await updatedAt(hiddenId);
    await pool.query(
      `UPDATE public.v2_win
       SET status = 'hidden', hidden_at = now(), hidden_reason = 'user_deleted'
       WHERE id = $1 AND updated_at = $2`,
      [hiddenId, hiddenStamp]
    );
    const hiddenReplay = await record(hiddenClerk, [hiddenItem]);
    expect(hiddenReplay[0]?.outcome).toBe("replayed");
    expect(hiddenReplay[0]?.result_status).toBe("hidden");
    expect(await winCount(hiddenClerk)).toBe(1);

    const coverClerk = "user_cover";
    const coverGoal = await goal(coverClerk);
    const coverItem = homeItem(coverGoal, day, range);
    const coverSaved = await record(coverClerk, [coverItem]);
    const coverWin = String(coverSaved[0]?.result_win_id);
    const coverStamp = await updatedAt(coverWin);
    await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1::uuid, $2, $3::timestamptz, 'Walked', 'Walked the block', $4::timestamptz, $5::uuid,
         NULL::text, 'Walked the block', now(), '2026-12-08'::date
       )`,
      [coverWin, coverClerk, coverStamp, "2026-12-08T17:00:00.000Z", coverGoal]
    );
    const covering = await record(coverClerk, [
      winItem({
        commitment_id: coverGoal,
        occurred_at: "2026-12-06T18:00:00.000Z",
        occurrence_local_date: day,
        occurred_time_known: false,
        action_fact: "Covering walk",
        display_title: "Covering",
        display_body: "Covering walk",
      }),
    ]);
    expect(covering[0]?.outcome).toBe("recorded");
    const coverReplay = await record(coverClerk, [coverItem]);
    expect(coverReplay[0]?.outcome).toBe("replayed");
    expect(coverReplay[0]?.result_win_id).toBe(coverWin);
    expect(await winCount(coverClerk)).toBe(2);
  });

  it("rejects a specialized home-day write when the goal is superseded or deleted, and records one for a paused goal", async () => {
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const pausedId = await goal("user_pause_race", "active");
    const pausedHolder = await pool.connect();
    await pausedHolder.query("BEGIN");
    await pausedHolder.query(`SELECT pg_advisory_xact_lock(hashtext('v2_member_goal_mutation'), hashtext($1))`, [
      "user_pause_race",
    ]);
    const pausedPending = record("user_pause_race", [homeItem(pausedId, day, range)]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await winCount("user_pause_race")).toBe(0);
    await pausedHolder.query(`UPDATE public.v2_commitment SET status = 'paused' WHERE id = $1`, [pausedId]);
    await pausedHolder.query("COMMIT");
    pausedHolder.release?.();
    const pausedRows = await pausedPending;
    expect(pausedRows[0]?.outcome).toBe("recorded");
    expect(await winCount("user_pause_race")).toBe(1);
    const pausedGoal = await pool.query(`SELECT status, cadence_kind FROM public.v2_commitment WHERE id = $1`, [
      pausedId,
    ]);
    expect(pausedGoal.rows[0]).toMatchObject({ status: "paused", cadence_kind: "daily" });

    const cases = [
      { clerk: "user_replace_race", status: "superseded", deleted: false, outcome: "conflict_status" },
      { clerk: "user_delete_race", status: "active", deleted: true, outcome: "conflict_deleted" },
    ];
    for (const item of cases) {
      const commitmentId = await goal(item.clerk);
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query(`SELECT pg_advisory_xact_lock(hashtext('v2_member_goal_mutation'), hashtext($1))`, [
        item.clerk,
      ]);
      const pending = record(item.clerk, [homeItem(commitmentId, day, range)]);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(await winCount(item.clerk)).toBe(0);
      await holder.query(
        `UPDATE public.v2_commitment
         SET status = $2, member_deleted_at = CASE WHEN $3::boolean THEN now() ELSE NULL END
         WHERE id = $1`,
        [commitmentId, item.status, item.deleted]
      );
      await holder.query("COMMIT");
      holder.release?.();
      const rows = await pending;
      expect(rows[0]?.outcome).toBe(item.outcome);
      expect(await winCount(item.clerk)).toBe(0);
    }

    const paused = await goal("user_paused_history", "paused");
    const historical = await record("user_paused_history", [winItem({ commitment_id: paused })]);
    expect(historical[0]?.outcome).toBe("recorded");
    const completed = await goal("user_completed_home", "completed");
    const blocked = await record("user_completed_home", [
      homeItem(completed, day, range),
    ]);
    expect(blocked[0]?.outcome).toBe("conflict_status");
    expect(await winCount("user_completed_home")).toBe(0);
  });

  it("rejects a malformed home-day item without weakening ordinary replay", async () => {
    const clerk = "user_home_shape";
    const commitmentId = await goal(clerk);
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const existing = await seedWin({ clerk, commitmentId });
    const linked = await record(clerk, [
      homeItem(commitmentId, day, range, { existing_win_id: existing, accomplishment_id: randomUUID() }),
    ]);
    expect(linked[0]?.outcome).toBe("invalid_input");
    const outside = await record(clerk, [
      homeItem(commitmentId, day, range, {
        accomplishment_id: randomUUID(),
        occurred_at: "2026-12-05T17:00:00.000Z",
      }),
    ]);
    expect(outside[0]?.outcome).toBe("invalid_input");
    const impossible = await record(clerk, [
      homeItem(commitmentId, day, range, {
        accomplishment_id: randomUUID(),
        occurrence_local_date: "2026-02-30",
      }),
      winItem({
        commitment_id: commitmentId,
        action_fact: "Still saved",
        display_title: "Still",
        display_body: "Still saved",
      }),
    ]);
    expect(impossible.map((row) => row.outcome)).toEqual(["invalid_input", "recorded"]);

    const accomplishmentId = randomUUID();
    const saved = await record(clerk, [
      winItem({
        accomplishment_id: accomplishmentId,
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T18:00:00.000Z",
      }),
    ]);
    expect(saved[0]?.outcome).toBe("recorded");
    const nullFlag = await record(clerk, [
      winItem({
        accomplishment_id: accomplishmentId,
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T19:00:00.000Z",
        goal_day_completion: null,
      }),
    ]);
    const omittedFlag = await record(clerk, [
      winItem({
        accomplishment_id: accomplishmentId,
        commitment_id: commitmentId,
        occurred_at: "2026-12-06T19:30:00.000Z",
      }),
    ]);
    expect(nullFlag[0]?.outcome).toBe("idempotency_conflict");
    expect(omittedFlag[0]?.outcome).toBe("idempotency_conflict");
    expect(await winCount(clerk)).toBe(3);
  });

  it("blocks recording and editing while account deletion is requested", async () => {
    const clerk = "user_deleting";
    const commitmentId = await goal(clerk);
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ($1)`, [clerk]);
    const rows = await record(clerk, [winItem({ commitment_id: commitmentId })]);
    expect(rows).toEqual([
      expect.objectContaining({ item_index: null, outcome: "account_deletion_blocked" }),
    ]);
    expect(await winCount(clerk)).toBe(0);
    const winId = randomUUID();
    await pool.query(`DELETE FROM public.account_deletion_requests WHERE clerk_user_id = $1`, [clerk]);
    await pool.query(
      `INSERT INTO public.v2_win
        (id, clerk_user_id, occurred_at, action_fact, display_title, display_body, idempotency_key,
         win_kind, status, recognition_mode, source_type, updated_at)
       VALUES ($1, $2, now(), 'Walked', 'Walked', 'Walked the block', $3, 'goal_win', 'active', 'user_identified', 'manual', now())`,
      [winId, clerk, `seed-${winId}`]
    );
    const stamp = await pool.query(`SELECT updated_at FROM public.v2_win WHERE id = $1`, [winId]);
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ($1)`, [clerk]);
    const edited = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Walked', 'Walked the block', now(), NULL, NULL, 'Walked', now()
       )`,
      [winId, clerk, stamp.rows[0]?.updated_at]
    );
    expect(edited.rows[0]?.result).toBe("error");
    const revisions = await pool.query(`SELECT count(*)::int AS n FROM public.v2_win_revision`);
    expect(Number(revisions.rows[0]?.n)).toBe(0);
  });

  it("keeps a non-season commitment through an ordinary title edit", async () => {
    const cases = [
      { clerk: "user_keep_active", status: "active", deleted: false },
      { clerk: "user_keep_paused", status: "paused", deleted: false },
      { clerk: "user_keep_completed", status: "completed", deleted: false },
      { clerk: "user_keep_deleted", status: "active", deleted: true },
    ];
    for (const item of cases) {
      const commitmentId = await goal(item.clerk, item.status);
      const saved = await record(item.clerk, [
        winItem({ attribution: "independent", commitment_id: commitmentId, source_type: "manual" }),
      ]);
      expect(saved[0]?.outcome).toBe("recorded");
      if (item.deleted) {
        await pool.query(
          `UPDATE public.v2_commitment
           SET status = 'paused', member_deleted_at = now()
           WHERE id = $1`,
          [commitmentId]
        );
      }
      const winId = String(saved[0]?.result_win_id);
      const sourceEventId = randomUUID();
      await pool.query(`UPDATE public.v2_win SET source_event_id = $2 WHERE id = $1`, [
        winId,
        sourceEventId,
      ]);
      const before = await pool.query(
        `SELECT id::text, commitment_id::text, source_event_id::text, status
         FROM public.v2_win WHERE id = $1`,
        [winId]
      );
      const goalBefore = await pool.query(
        `SELECT status, member_deleted_at IS NOT NULL AS deleted FROM public.v2_commitment WHERE id = $1`,
        [commitmentId]
      );
      const eventsBefore = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE commitment_id = $1`,
        [commitmentId]
      );
      const edited = await pool.query(
        `SELECT result, revision_id::text FROM public.v2_apply_user_win_edit_mutation(
           $1, $2, $3, 'Updated title', 'Updated body', $4, $5, NULL, 'Updated title', now(), NULL
         )`,
        [winId, item.clerk, await updatedAt(winId), "2026-12-06T17:00:00.000Z", commitmentId]
      );
      expect(edited.rows[0]?.result).toBe("applied");
      const after = await pool.query(
        `SELECT id::text, commitment_id::text, source_event_id::text, status, display_title
         FROM public.v2_win WHERE id = $1`,
        [winId]
      );
      expect(after.rows[0]).toMatchObject({
        id: before.rows[0]?.id,
        commitment_id: commitmentId,
        source_event_id: sourceEventId,
        status: "active",
        display_title: "Updated title",
      });
      const revision = await pool.query(
        `SELECT previous_commitment_id::text AS commitment_id
         FROM public.v2_win_revision WHERE id = $1`,
        [edited.rows[0]?.revision_id]
      );
      expect(revision.rows[0]?.commitment_id).toBe(commitmentId);
      const goalAfter = await pool.query(
        `SELECT status, member_deleted_at IS NOT NULL AS deleted FROM public.v2_commitment WHERE id = $1`,
        [commitmentId]
      );
      expect(goalAfter.rows[0]).toEqual(goalBefore.rows[0]);
      const eventsAfter = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE commitment_id = $1`,
        [commitmentId]
      );
      expect(eventsAfter.rows[0]?.n).toBe(eventsBefore.rows[0]?.n);
      const linked = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_win
         WHERE clerk_user_id = $1 AND commitment_id = $2 AND status = 'active' AND win_kind = 'goal_win'`,
        [item.clerk, commitmentId]
      );
      expect(linked.rows[0]?.n).toBe(1);
      expect(await winCount(item.clerk)).toBe(1);
    }
  });

  it("keeps a Season-backed commitment and its Season row through an ordinary title edit", async () => {
    const clerk = "user_keep_season";
    const commitmentId = await goal(clerk);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.user_accountability_season (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text NOT NULL,
        commitment_id uuid NOT NULL,
        status text NOT NULL
      )
    `);
    const seasonId = randomUUID();
    await pool.query(
      `INSERT INTO public.user_accountability_season (id, clerk_user_id, commitment_id, status)
       VALUES ($1, $2, $3, 'active')`,
      [seasonId, clerk, commitmentId]
    );
    const saved = await record(clerk, [
      winItem({ attribution: "independent", commitment_id: commitmentId, source_type: "manual" }),
    ]);
    expect(saved[0]?.outcome).toBe("recorded");
    const winId = String(saved[0]?.result_win_id);
    const sourceEventId = randomUUID();
    await pool.query(`UPDATE public.v2_win SET source_event_id = $2 WHERE id = $1`, [winId, sourceEventId]);
    const edited = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Updated title', 'Updated body', $4, $5, NULL, 'Updated title', now(), NULL
       )`,
      [winId, clerk, await updatedAt(winId), "2026-12-06T17:00:00.000Z", commitmentId]
    );
    expect(edited.rows[0]?.result).toBe("applied");
    const after = await pool.query(
      `SELECT commitment_id::text, source_event_id::text, display_title FROM public.v2_win WHERE id = $1`,
      [winId]
    );
    expect(after.rows[0]).toMatchObject({
      commitment_id: commitmentId,
      source_event_id: sourceEventId,
      display_title: "Updated title",
    });
    const season = await pool.query(
      `SELECT commitment_id::text, status FROM public.user_accountability_season WHERE id = $1`,
      [seasonId]
    );
    expect(season.rows[0]).toEqual({ commitment_id: commitmentId, status: "active" });
    const linked = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_win
       WHERE clerk_user_id = $1 AND commitment_id = $2 AND status = 'active' AND win_kind = 'goal_win'`,
      [clerk, commitmentId]
    );
    expect(linked.rows[0]?.n).toBe(1);
  });

  it("waits for the member lock and leaves both one-active indexes in place", async () => {
    const clerk = "user_locked";
    const commitmentId = await goal(clerk);
    const holder = await pool.connect();
    await holder.query("BEGIN");
    await holder.query(
      `SELECT pg_advisory_xact_lock(hashtext('v2_member_goal_mutation'), hashtext($1))`,
      [clerk]
    );
    const pending = record(clerk, [winItem({ commitment_id: commitmentId })]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await winCount(clerk)).toBe(0);
    await holder.query("COMMIT");
    holder.release?.();
    const rows = await pending;
    expect(rows[0]?.outcome).toBe("recorded");
    const indexes = await pool.query(
      `SELECT relname AS name
       FROM pg_class
       WHERE relname IN (
         'uq_v2_commitment_one_active_per_user',
         'uq_user_accountability_season_one_active_per_user'
       )
       ORDER BY relname`
    );
    expect(indexes.rows.map((row) => row.name)).toEqual([
      "uq_user_accountability_season_one_active_per_user",
      "uq_v2_commitment_one_active_per_user",
    ]);
    const grants = await pool.query(
      `SELECT proacl::text AS acl FROM pg_proc WHERE proname = 'v2_record_accomplishments'`
    );
    expect(String(grants.rows[0]?.acl)).toContain("service_role");
    expect(String(grants.rows[0]?.acl)).not.toMatch(/(^|\{|,)=X\//);
  });

  it("closes a question through the deployed A2 function and does not let A3 reopen it", async () => {
    const definition = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_record_accomplishments(text,jsonb,text,uuid)'::regprocedure)) AS record_md5`
    );
    const recordBeforeQuestionMigration = definition.rows[0]?.record_md5;

    await pool.query(`
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
      ALTER TABLE public.v2_commitment_sms_thread_memory
        ADD COLUMN IF NOT EXISTS open_question_text text,
        ADD COLUMN IF NOT EXISTS open_question_expected_answer_type text,
        ADD COLUMN IF NOT EXISTS open_question_answer_text text,
        ADD COLUMN IF NOT EXISTS open_question_answered_at timestamptz;
      ALTER TABLE public.sms_inbound_coach_jobs
        ADD COLUMN IF NOT EXISTS reply_body text,
        ADD COLUMN IF NOT EXISTS accepted_coaching_decision jsonb;
      CREATE TABLE IF NOT EXISTS public.sms_send_events (
        id uuid PRIMARY KEY,
        clerk_user_id text,
        day_key text,
        message_sid text,
        status text,
        metadata jsonb,
        sms_body text,
        send_slot text
      );
    `);
    await pool.query(
      readFileSync(
        join(ROOT, "supabase/migrations/20261206180000_v2_record_outbound_accountability_question.sql"),
        "utf8"
      )
    );
    const afterQuestionMigration = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_record_accomplishments(text,jsonb,text,uuid)'::regprocedure)) AS record_md5`
    );
    expect(afterQuestionMigration.rows[0]?.record_md5).toBe(recordBeforeQuestionMigration);

    const clerk = "user_a2_a3";
    const commitmentId = await goal(clerk);
    const eventId = randomUUID();
    const body = "Did you walk?";
    await pool.query(
      `INSERT INTO public.sms_send_events
         (id, clerk_user_id, day_key, message_sid, status, sms_body, send_slot, metadata)
       VALUES (
         $1, $2, '2026-12-06', 'SMq', 'sent', $3, 'morning',
         jsonb_build_object(
           'final_body_sent', $3::text,
           'acceptance_recorded_at', '2026-12-06T15:00:00.000Z',
           'question_goal_id', $4::text,
           'question_body_sha256', encode(extensions.digest(convert_to($3::text, 'UTF8'), 'sha256'), 'hex')
         )
       )`,
      [eventId, clerk, body, commitmentId]
    );
    const opened = await pool.query(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, 'scheduled_send_event', $2)`,
      [clerk, eventId]
    );
    expect(opened.rows[0]).toMatchObject({ outcome: "recorded", reason: "created" });

    const messageId = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SMreply')`,
      [messageId, clerk]
    );
    const closed = await record(clerk, [
      winItem({
        attribution: "accountability_reply",
        commitment_id: commitmentId,
        question_source_message_sid: "SMq",
        question_asked_at: "2026-12-06T15:00:00.000Z",
        source_type: "sms_inbound",
        source_message_sid: "SMreply",
        source_message_id: messageId,
      }),
    ]);
    expect(closed[0]?.outcome).toBe("recorded");
    const afterClose = await pool.query(
      `SELECT open_question_pending, open_question_source_message_sid
       FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [commitmentId]
    );
    expect(afterClose.rows[0]?.open_question_pending).toBe(false);
    expect(afterClose.rows[0]?.open_question_source_message_sid).toBe("SMq");

    const repeated = await pool.query(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, 'scheduled_send_event', $2)`,
      [clerk, eventId]
    );
    expect(repeated.rows[0]).toMatchObject({ outcome: "already_recorded", reason: "same_sid" });
    const stillClosed = await pool.query(
      `SELECT open_question_pending, open_question_source_message_sid, open_question_text
       FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [commitmentId]
    );
    expect(stillClosed.rows[0]?.open_question_pending).toBe(false);
    expect(stillClosed.rows[0]?.open_question_source_message_sid).toBe("SMq");
    expect(stillClosed.rows[0]?.open_question_text).toBe(body);
  });

  const DAY_ZONE = "America/New_York";
  const DAY_TODAY = "2026-12-14";

  function dayWindow(dayKey: string, zone = DAY_ZONE) {
    const range = localDayUtcRange(dayKey, zone);
    if (!range) throw new Error(`unresolvable day ${dayKey}`);
    const noon = new Date(new Date(range.startUtcIso).getTime() + 12 * 60 * 60 * 1000).toISOString();
    return { start: range.startUtcIso, end: range.endUtcIso, noon };
  }

  async function daySnapshot(
    clerk: string,
    commitmentId: string,
    dayKey: string,
    zone = DAY_ZONE
  ): Promise<Record<string, unknown>> {
    const window = dayWindow(dayKey, zone);
    const result = await pool.query(
      `SELECT public.v2_goal_day_completion_snapshot(
         $1, $2, $3::date, $4::timestamptz, $5::timestamptz, $6
       ) AS snap`,
      [clerk, commitmentId, dayKey, window.start, window.end, dailyGoalCompletionId(commitmentId, dayKey)]
    );
    const snap = result.rows[0]?.snap;
    if (!snap || typeof snap !== "object") throw new Error("missing day snapshot");
    return snap as Record<string, unknown>;
  }

  async function setDay(args: {
    clerk: string;
    commitmentId: string;
    dayKey: string;
    todayKey?: string;
    mode?: "today" | "selected";
    desired: "checked" | "unchecked";
    fingerprint?: string;
    winId?: string | null;
    expectedUpdatedAt?: string | null;
    actionId?: string | null;
    zone?: string;
    client?: PgClient;
  }): Promise<Record<string, unknown>> {
    const zone = args.zone ?? DAY_ZONE;
    const window = dayWindow(args.dayKey, zone);
    const todayKey = args.todayKey ?? DAY_TODAY;
    const fingerprint =
      args.fingerprint ?? String((await daySnapshot(args.clerk, args.commitmentId, args.dayKey, zone)).fingerprint);
    const client = args.client ?? pool;
    const result = await client.query(
      `SELECT public.v2_set_goal_day_completion(
         $1, $2, $3::date, $4::date, $5, $6,
         $7::timestamptz, $8::timestamptz, $9::timestamptz,
         $10, $11, $12, $13::timestamptz, $14
       ) AS body`,
      [
        args.clerk,
        args.commitmentId,
        args.dayKey,
        todayKey,
        args.mode ?? (args.dayKey === todayKey ? "today" : "selected"),
        args.desired,
        window.start,
        window.end,
        window.noon,
        dailyGoalCompletionId(args.commitmentId, args.dayKey),
        fingerprint,
        args.winId ?? null,
        args.expectedUpdatedAt ?? null,
        args.actionId ?? (args.desired === "checked" && !args.winId ? randomUUID() : null),
      ]
    );
    const body = result.rows[0]?.body;
    if (!body || typeof body !== "object") throw new Error("missing completion body");
    return body as Record<string, unknown>;
  }

  async function winRows(clerk: string): Promise<number> {
    const result = await pool.query(`SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1`, [clerk]);
    return Number(result.rows[0]?.n);
  }

  async function eventRows(clerk: string): Promise<number> {
    const result = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE clerk_user_id = $1`,
      [clerk]
    );
    return Number(result.rows[0]?.n);
  }

  function activeChoice(body: Record<string, unknown>, index = 0): { id: string; updated_at: string } {
    const active = body.active;
    if (!Array.isArray(active) || !active[index]) throw new Error("missing active win");
    return active[index] as { id: string; updated_at: string };
  }

  it("checks, unchecks, and rechecks one accomplishment and one linked event across 100 cycles", async () => {
    const clerk = "user_circle_cycles";
    const commitmentId = await goal(clerk);
    const first = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    expect(first.result).toBe("checked");
    const winId = String(first.win_id);
    for (let cycle = 0; cycle < 100; cycle += 1) {
      const shown = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      const choice = activeChoice(shown);
      const hidden = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "unchecked",
        fingerprint: String(shown.fingerprint),
        winId: choice.id,
        expectedUpdatedAt: choice.updated_at,
      });
      expect(hidden.result).toBe("unchecked");
      expect(hidden.checked).toBe(false);
      const restore = hidden.restore as { id: string; updated_at: string };
      const again = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(hidden.fingerprint),
        winId: restore.id,
        expectedUpdatedAt: restore.updated_at,
      });
      expect(again.result).toBe("checked");
      expect(again.reason).toBe("restored");
      expect(again.win_id).toBe(winId);
    }
    expect(await winRows(clerk)).toBe(1);
    expect(await eventRows(clerk)).toBe(1);
    const stored = await pool.query(
      `SELECT status, hidden_reason, idempotency_key, source_event_id IS NOT NULL AS linked
       FROM public.v2_win WHERE id = $1`,
      [winId]
    );
    expect(stored.rows[0]).toMatchObject({ status: "active", hidden_reason: null, linked: true });
  }, 120000);

  it("hides and restores a sole SMS win without a second accomplishment", async () => {
    const clerk = "user_circle_sms";
    const commitmentId = await goal(clerk);
    const window = dayWindow(DAY_TODAY);
    const messageId = randomUUID();
    await pool.query(`INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SMsmswin')`, [
      messageId,
      clerk,
    ]);
    const saved = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        source_type: "sms_inbound",
        source_message_sid: "SMsmswin",
        source_message_id: messageId,
        occurred_at: window.noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
      }),
    ]);
    expect(saved[0]?.outcome).toBe("recorded");
    const shown = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(shown.checked).toBe(true);
    const choice = activeChoice(shown);
    const hidden = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      fingerprint: String(shown.fingerprint),
      winId: choice.id,
      expectedUpdatedAt: choice.updated_at,
    });
    expect(hidden.result).toBe("unchecked");
    const reread = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(reread.checked).toBe(false);
    const restore = reread.restore as { id: string; updated_at: string };
    expect(restore.id).toBe(String(saved[0]?.result_win_id));
    const again = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(reread.fingerprint),
      winId: restore.id,
      expectedUpdatedAt: restore.updated_at,
    });
    expect(again.reason).toBe("restored");
    expect(await winRows(clerk)).toBe(1);
    expect(await eventRows(clerk)).toBe(1);
  });

  it("never restores an intentionally deleted or superseded win, and a fresh check can replace it", async () => {
    const clerk = "user_circle_deleted";
    const commitmentId = await goal(clerk);
    const created = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    const winId = String(created.win_id);
    const stamp = await updatedAt(winId);
    await pool.query(
      `UPDATE public.v2_win
       SET status = 'hidden', hidden_at = now(), hidden_reason = 'user_deleted'
       WHERE id = $1 AND updated_at = $2`,
      [winId, stamp]
    );
    const afterDelete = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(afterDelete.checked).toBe(false);
    expect(afterDelete.restore).toBeNull();
    const refused = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(afterDelete.fingerprint),
      winId,
      expectedUpdatedAt: await updatedAt(winId),
    });
    expect(refused.result).toBe("conflict");
    const stillDeleted = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [winId]);
    expect(stillDeleted.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "user_deleted" });

    const replacement = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(afterDelete.fingerprint),
    });
    expect(replacement.result).toBe("checked");
    expect(replacement.win_id).not.toBe(winId);
    const replacementId = String(replacement.win_id);
    const shown = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const choice = activeChoice(shown);
    const hidden = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      fingerprint: String(shown.fingerprint),
      winId: choice.id,
      expectedUpdatedAt: choice.updated_at,
    });
    const restored = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(hidden.fingerprint),
      winId: (hidden.restore as { id: string }).id,
      expectedUpdatedAt: (hidden.restore as { updated_at: string }).updated_at,
    });
    expect(restored.win_id).toBe(replacementId);
    expect(await winRows(clerk)).toBe(2);

    const supersededClerk = "user_circle_superseded";
    const supersededGoal = await goal(supersededClerk);
    const superseded = await setDay({
      clerk: supersededClerk,
      commitmentId: supersededGoal,
      dayKey: DAY_TODAY,
      desired: "checked",
    });
    await pool.query(
      `UPDATE public.v2_win
       SET status = 'hidden', hidden_reason = 'superseded_by_accountability_user_yes_win', hidden_at = now()
       WHERE id = $1`,
      [superseded.win_id]
    );
    const supersededSnap = await daySnapshot(supersededClerk, supersededGoal, DAY_TODAY);
    const blocked = await setDay({
      clerk: supersededClerk,
      commitmentId: supersededGoal,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(supersededSnap.fingerprint),
      winId: String(superseded.win_id),
      expectedUpdatedAt: await updatedAt(String(superseded.win_id)),
    });
    expect(blocked.result).toBe("conflict");
    const still = await pool.query(`SELECT hidden_reason FROM public.v2_win WHERE id = $1`, [superseded.win_id]);
    expect(still.rows[0]?.hidden_reason).toBe("superseded_by_accountability_user_yes_win");
  });

  it("keeps repeated deletion and replacement safe, including a later uncheck of the replacement", async () => {
    const clerk = "user_circle_replace_cycles";
    const commitmentId = await goal(clerk);
    let previous = "";
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const snap = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      const created = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(snap.fingerprint),
      });
      expect(created.result).toBe("checked");
      expect(created.win_id).not.toBe(previous);
      previous = String(created.win_id);
      await pool.query(
        `UPDATE public.v2_win SET status = 'hidden', hidden_reason = 'user_deleted', hidden_at = now() WHERE id = $1`,
        [previous]
      );
    }
    const snap = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const created = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(snap.fingerprint),
    });
    const choice = activeChoice(await daySnapshot(clerk, commitmentId, DAY_TODAY));
    const hidden = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      fingerprint: String((await daySnapshot(clerk, commitmentId, DAY_TODAY)).fingerprint),
      winId: choice.id,
      expectedUpdatedAt: choice.updated_at,
    });
    expect(hidden.win_id).toBe(created.win_id);
    expect(await pool.query(`SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1 AND status = 'active'`, [clerk])).toMatchObject({
      rows: [{ n: 0 }],
    });
  });

  it("does not let a moved daily-id win satisfy its old date, and an older empty request stays stale after a replacement leaves", async () => {
    const clerk = "user_circle_moved";
    const commitmentId = await goal(clerk);
    const empty = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const created = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(empty.fingerprint),
    });
    const winId = String(created.win_id);
    const edited = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Goal Win', 'Read daily', $4, $5, NULL, 'Read daily', now(), '2026-12-10'::date
       )`,
      [winId, clerk, await updatedAt(winId), dayWindow("2026-12-10").noon, commitmentId]
    );
    expect(edited.rows[0]?.result).toBe("applied");
    const oldDay = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(oldDay.checked).toBe(false);
    const stale = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(empty.fingerprint),
    });
    expect(stale).toMatchObject({ result: "conflict", reason: "stale" });
    expect(await winRows(clerk)).toBe(1);

    const fresh = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(oldDay.fingerprint),
    });
    expect(fresh.result).toBe("checked");
    expect(fresh.win_id).not.toBe(winId);
    const replacementId = String(fresh.win_id);
    await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Goal Win', 'Read daily', $4, $5, NULL, 'Read daily', now(), '2026-12-09'::date
       )`,
      [replacementId, clerk, await updatedAt(replacementId), dayWindow("2026-12-09").noon, commitmentId]
    );
    const afterLeave = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(empty.fingerprint),
    });
    expect(afterLeave).toMatchObject({ result: "conflict", reason: "stale" });
    const still = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(still.checked).toBe(false);
  });

  it("rejects a restore after the win was reassociated to another goal", async () => {
    const clerk = "user_circle_reassociate";
    const original = await goal(clerk);
    const other = await goal(clerk, "paused");
    const created = await setDay({ clerk, commitmentId: original, dayKey: DAY_TODAY, desired: "checked" });
    const winId = String(created.win_id);
    await pool.query(`UPDATE public.v2_commitment SET status = 'active', cadence_kind = 'daily' WHERE id = $1`, [other]);
    const moved = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Goal Win', 'Read daily', $4, $5, NULL, 'Read daily', now(), $6::date
       )`,
      [winId, clerk, await updatedAt(winId), dayWindow(DAY_TODAY).noon, other, DAY_TODAY]
    );
    expect(moved.rows[0]?.result).toBe("applied");
    const snap = await daySnapshot(clerk, original, DAY_TODAY);
    const refused = await setDay({
      clerk,
      commitmentId: original,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(snap.fingerprint),
      winId,
      expectedUpdatedAt: await updatedAt(winId),
    });
    expect(refused.result).toBe("conflict");
    const row = await pool.query(`SELECT commitment_id::text, status FROM public.v2_win WHERE id = $1`, [winId]);
    expect(row.rows[0]).toMatchObject({ commitment_id: other, status: "active" });
  });

  it("corrects one of several same-day wins and leaves the circle checked", async () => {
    const clerk = "user_circle_many";
    const commitmentId = await goal(clerk);
    const window = dayWindow(DAY_TODAY);
    const first = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: window.noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
        action_fact: "Morning walk",
        display_title: "Morning walk",
        display_body: "Morning walk",
      }),
    ]);
    const second = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: window.noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
        action_fact: "Evening walk",
        display_title: "Evening walk",
        display_body: "Evening walk",
      }),
    ]);
    expect(first[0]?.outcome).toBe("recorded");
    expect(second[0]?.outcome).toBe("recorded");
    const shown = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(shown.checked).toBe(true);
    expect(shown.qualifying_count).toBe(2);
    const choice = activeChoice(shown, 0);
    const hidden = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      fingerprint: String(shown.fingerprint),
      winId: choice.id,
      expectedUpdatedAt: choice.updated_at,
    });
    expect(hidden.checked).toBe(true);
    expect(hidden.qualifying_count).toBe(1);
    const remaining = await pool.query(
      `SELECT id::text, status FROM public.v2_win WHERE clerk_user_id = $1 ORDER BY id`,
      [clerk]
    );
    expect(remaining.rows).toEqual(
      expect.arrayContaining([
        { id: choice.id, status: "hidden" },
        {
          id: String(first[0]?.result_win_id) === choice.id ? String(second[0]?.result_win_id) : String(first[0]?.result_win_id),
          status: "active",
        },
      ])
    );
  });

  it("does not guess among several circle-hidden wins, and a delayed check cannot restore one", async () => {
    const clerk = "user_circle_ambiguous";
    const commitmentId = await goal(clerk);
    const window = dayWindow(DAY_TODAY);
    const saved = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: window.noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
      }),
      winItem({
        commitment_id: commitmentId,
        occurred_at: window.noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
      }),
    ]);
    expect(saved.map((row) => row.outcome)).toEqual(["recorded", "recorded"]);
    for (const row of saved) {
      await pool.query(
        `UPDATE public.v2_win
         SET status = 'hidden', hidden_reason = 'daily_completion_unchecked', hidden_at = now()
         WHERE id = $1`,
        [row.result_win_id]
      );
    }
    const shown = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(shown.restore).toBeNull();
    const guessed = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(shown.fingerprint),
      winId: String(saved[0]?.result_win_id),
      expectedUpdatedAt: await updatedAt(String(saved[0]?.result_win_id)),
    });
    expect(guessed).toMatchObject({ result: "conflict", reason: "ambiguous" });
    const delayed = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(shown.fingerprint),
    });
    expect(delayed.result).toBe("checked");
    const hiddenCount = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_win
       WHERE clerk_user_id = $1 AND hidden_reason = 'daily_completion_unchecked'`,
      [clerk]
    );
    expect(hiddenCount.rows[0]?.n).toBe(2);
    expect(await winRows(clerk)).toBe(3);
  });

  it("rejects a delayed uncheck, a delayed empty check, and a check after a newer replacement", async () => {
    const clerk = "user_circle_delayed";
    const commitmentId = await goal(clerk);
    const empty = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const created = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(empty.fingerprint),
    });
    const winId = String(created.win_id);
    const originalStamp = await updatedAt(winId);
    const hidden = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId,
      expectedUpdatedAt: originalStamp,
    });
    const restore = hidden.restore as { id: string; updated_at: string };
    await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(hidden.fingerprint),
      winId: restore.id,
      expectedUpdatedAt: restore.updated_at,
    });
    const lateUncheck = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      fingerprint: String(hidden.fingerprint),
      winId,
      expectedUpdatedAt: originalStamp,
    });
    expect(lateUncheck).toMatchObject({ result: "conflict", reason: "stale" });
    const stillActive = await pool.query(`SELECT status FROM public.v2_win WHERE id = $1`, [winId]);
    expect(stillActive.rows[0]?.status).toBe("active");

    const lateCheck = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(empty.fingerprint),
    });
    expect(lateCheck).toMatchObject({ result: "conflict", reason: "stale" });
    expect(await winRows(clerk)).toBe(1);

    const current = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    await pool.query(
      `UPDATE public.v2_win SET status = 'hidden', hidden_reason = 'user_deleted', hidden_at = now() WHERE id = $1`,
      [winId]
    );
    const deletedSnap = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const replacement = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(deletedSnap.fingerprint),
    });
    expect(replacement.result).toBe("checked");
    const lateFresh = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(current.fingerprint),
      actionId: randomUUID(),
    });
    expect(lateFresh).toMatchObject({ result: "conflict", reason: "stale" });
    expect(await winRows(clerk)).toBe(2);
  });

  it("rejects a stale check after the goal wording changes and does not record the new wording", async () => {
    const clerk = "user_circle_refine";
    const commitmentId = await goal(clerk);
    const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    await pool.query(
      `UPDATE public.v2_commitment
       SET behavior_statement = 'Read the Bible for 20 minutes', title = 'Bible reading'
       WHERE id = $1`,
      [commitmentId]
    );
    const stale = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(seen.fingerprint),
    });
    expect(stale).toMatchObject({ result: "conflict", reason: "stale" });
    expect(await winRows(clerk)).toBe(0);
    const current = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(current.fingerprint).not.toBe(seen.fingerprint);
    const saved = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(current.fingerprint),
    });
    expect(saved.result).toBe("checked");
    const wording = await pool.query(`SELECT action_fact FROM public.v2_win WHERE id = $1`, [saved.win_id]);
    expect(wording.rows[0]?.action_fact).toBe("Read the Bible for 20 minutes");
  });

  it("protects deletion, pause, and cadence changes that commit while a circle request waits", async () => {
    async function holdThenChange(statusSql: string, reason: string, expected: "ineligible" | "stale") {
      const clerk = `user_circle_wait_${reason}`;
      const commitmentId = await goal(clerk);
      const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      const holder = await pool.connect();
      const waiter = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT public.v2_lock_member_goal_mutation($1)`, [clerk]);
        let settled = false;
        const pending = setDay({
          clerk,
          commitmentId,
          dayKey: DAY_TODAY,
          desired: "checked",
          fingerprint: String(seen.fingerprint),
          client: waiter,
        }).then((body) => {
          settled = true;
          return body;
        });
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(settled).toBe(false);
        await holder.query(statusSql, [commitmentId]);
        await holder.query("COMMIT");
        const body = await pending;
        expect(body).toMatchObject(
          expected === "ineligible"
            ? { result: "rejected", reason: "ineligible" }
            : { result: "conflict", reason: "stale" }
        );
        expect(await winRows(clerk)).toBe(0);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release?.();
        waiter.release?.();
      }
    }

    await holdThenChange(`UPDATE public.v2_commitment SET status = 'paused' WHERE id = $1`, "paused", "stale");
    await holdThenChange(
      `UPDATE public.v2_commitment SET member_deleted_at = now(), status = 'ended' WHERE id = $1`,
      "deleted",
      "ineligible"
    );
    await holdThenChange(
      `UPDATE public.v2_commitment SET cadence_kind = 'non_daily' WHERE id = $1`,
      "cadence",
      "stale"
    );
  }, 30000);

  it("lets a canonical writer insert win the lock, so the waiting circle request does not add another", async () => {
    const clerk = "user_circle_sms_race";
    const commitmentId = await goal(clerk);
    const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const window = dayWindow(DAY_TODAY);
    const holder = await pool.connect();
    const waiter = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT public.v2_lock_member_goal_mutation($1)`, [clerk]);
      let settled = false;
      const pending = setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(seen.fingerprint),
        client: waiter,
      }).then((body) => {
        settled = true;
        return body;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled).toBe(false);
      const messageId = randomUUID();
      await holder.query(
        `INSERT INTO public.sms_inbound_messages (id, clerk_user_id, message_sid) VALUES ($1, $2, 'SMrace')`,
        [messageId, clerk]
      );
      const inserted = await record(
        clerk,
        [
          winItem({
            commitment_id: commitmentId,
            source_type: "sms_inbound",
            source_message_sid: "SMrace",
            source_message_id: messageId,
            occurred_at: window.noon,
            occurrence_local_date: DAY_TODAY,
            occurred_time_known: false,
          }),
        ],
        holder
      );
      expect(inserted[0]?.outcome).toBe("recorded");
      await holder.query("COMMIT");
      const body = await pending;
      expect(body).toMatchObject({ result: "conflict", reason: "stale" });
      expect(await winRows(clerk)).toBe(1);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release?.();
      waiter.release?.();
    }
  });

  it("does not let a concurrent Delete Victory hide or restore the wrong row", async () => {
    const clerk = "user_circle_delete_race";
    const commitmentId = await goal(clerk);
    const created = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    const winId = String(created.win_id);
    const stamp = await updatedAt(winId);
    const holder = await pool.connect();
    const deleter = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM public.v2_win WHERE id = $1 FOR UPDATE`, [winId]);
      const pending = deleter.query(
        `UPDATE public.v2_win
         SET status = 'hidden', hidden_reason = 'user_deleted', hidden_at = now()
         WHERE id = $1 AND status = 'active' AND updated_at = $2
         RETURNING id`,
        [winId, stamp]
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const hidden = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "unchecked",
        winId,
        expectedUpdatedAt: stamp,
        client: holder,
      });
      expect(hidden.result).toBe("unchecked");
      await holder.query("COMMIT");
      const deleted = await pending;
      expect(deleted.rows).toHaveLength(0);
      const stored = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [winId]);
      expect(stored.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "daily_completion_unchecked" });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release?.();
      deleter.release?.();
    }
  });

  it("retries a lost response without inserting a second win or reporting a false success", async () => {
    const clerk = "user_circle_lost";
    const commitmentId = await goal(clerk);
    const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const actionId = randomUUID();
    const saved = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(seen.fingerprint),
      actionId,
    });
    expect(saved.result).toBe("checked");
    const retry = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(seen.fingerprint),
      actionId,
    });
    expect(retry).toMatchObject({ result: "conflict", reason: "stale" });
    const current = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const again = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(current.fingerprint),
      actionId,
    });
    expect(again.result).toBe("already_checked");
    expect(await winRows(clerk)).toBe(1);
  });

  it("rejects another member and a member whose account is being deleted", async () => {
    const clerk = "user_circle_owner";
    const commitmentId = await goal(clerk);
    const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const other = await setDay({
      clerk: "user_circle_other",
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(seen.fingerprint),
    });
    expect(other).toMatchObject({ result: "rejected", reason: "not_found" });
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ($1)`, [clerk]);
    const blocked = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(seen.fingerprint),
    });
    expect(blocked).toMatchObject({ result: "rejected", reason: "account_deletion_blocked" });
    expect(await winRows(clerk)).toBe(0);
  });

  it("keeps the new functions service-role only and leaves hidden replay unchanged", async () => {
    const signature =
      "public.v2_set_goal_day_completion(text,uuid,date,date,text,text,timestamptz,timestamptz,timestamptz,text,text,uuid,timestamptz,text)";
    const outcomeSignature = "public.v2_recent_goal_outcome_events(text,uuid,text,integer)";
    const qualifySignature =
      "public.v2_win_qualifies_for_goal_day(date,timestamptz,date,timestamptz,timestamptz)";
    const keptSignature = "public.v2_goal_outcome_event_kept(uuid,text,text,uuid,text,date,timestamptz)";
    const weekSignature =
      "public.v2_goal_week_outcome_events(text,uuid,text,timestamptz,timestamptz,timestamptz)";
    const privileges = await pool.query(
      `SELECT
         has_function_privilege('anon', $1, 'EXECUTE') AS anon_set,
         has_function_privilege('authenticated', $1, 'EXECUTE') AS auth_set,
         has_function_privilege('service_role', $1, 'EXECUTE') AS service_set,
         has_function_privilege('anon', $2, 'EXECUTE') AS anon_read,
         has_function_privilege('service_role', $2, 'EXECUTE') AS service_read,
         has_function_privilege('anon', $3, 'EXECUTE') AS anon_qualify,
         has_function_privilege('service_role', $3, 'EXECUTE') AS service_qualify,
         has_function_privilege('anon', $4, 'EXECUTE') AS anon_kept,
         has_function_privilege('service_role', $4, 'EXECUTE') AS service_kept,
         has_function_privilege('anon', $5, 'EXECUTE') AS anon_week,
         has_function_privilege('service_role', $5, 'EXECUTE') AS service_week`,
      [signature, outcomeSignature, qualifySignature, keptSignature, weekSignature]
    );
    expect(privileges.rows[0]).toMatchObject({
      anon_set: false,
      auth_set: false,
      service_set: true,
      anon_read: false,
      service_read: true,
      anon_qualify: false,
      service_qualify: true,
      anon_kept: false,
      service_kept: true,
      anon_week: false,
      service_week: true,
    });
    const eight = await pool.query(
      `SELECT p.proname,
              p.prosecdef,
              p.proconfig::text AS config,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role
       FROM pg_proc AS p
       JOIN pg_namespace AS n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'v2_timestamptz_stamp',
           'v2_win_qualifies_for_goal_day',
           'v2_goal_day_completion_snapshot',
           'v2_goal_day_completion_snapshots',
           'v2_set_goal_day_completion',
           'v2_goal_outcome_event_kept',
           'v2_recent_goal_outcome_events',
           'v2_goal_week_outcome_events'
         )
       ORDER BY p.proname`
    );
    expect(eight.rows).toHaveLength(8);
    for (const row of eight.rows) {
      expect(row.prosecdef).toBe(false);
      expect(String(row.config)).toContain("search_path=public");
      expect(row.anon).toBe(false);
      expect(row.authenticated).toBe(false);
      expect(row.service_role).toBe(true);
    }
    const anon = await pool.connect();
    try {
      await anon.query("BEGIN");
      await anon.query("SET LOCAL ROLE anon");
      await expect(
        anon.query(`SELECT public.v2_set_goal_day_completion(
          'user', '11111111-1111-4111-8111-111111111111'::uuid, '2026-12-14'::date, '2026-12-14'::date,
          'today', 'checked', now(), now() + interval '24 hours', now() + interval '12 hours',
          'abc', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', NULL, NULL, '11111111-1111-4111-8111-111111111111'
        )`)
      ).rejects.toMatchObject({ code: "42501" });
      await anon.query("ROLLBACK");
    } finally {
      anon.release?.();
    }

    const clerk = "user_circle_replay";
    const commitmentId = await goal(clerk);
    const created = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    const winId = String(created.win_id);
    await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId,
      expectedUpdatedAt: await updatedAt(winId),
    });
    const daily = dailyGoalCompletionId(commitmentId, DAY_TODAY);
    const replay = await record(clerk, [
      winItem({
        accomplishment_id: daily,
        commitment_id: commitmentId,
        occurred_at: dayWindow(DAY_TODAY).noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
        goal_day_completion: true,
        day_range_start: dayWindow(DAY_TODAY).start,
        day_range_end: dayWindow(DAY_TODAY).end,
      }),
    ]);
    expect(replay[0]?.outcome).toBe("replayed");
    expect(replay[0]?.result_status).toBe("hidden");
    expect(await winRows(clerk)).toBe(1);
  });

  it("records a selected past day, including before goal creation, and rejects future or stale today", async () => {
    const clerk = "user_circle_history";
    const commitmentId = await goal(clerk);
    await pool.query(`UPDATE public.v2_commitment SET created_at = '2026-12-14T16:00:00.000Z' WHERE id = $1`, [
      commitmentId,
    ]);
    const past = "2026-12-12";
    const saved = await setDay({
      clerk,
      commitmentId,
      dayKey: past,
      mode: "selected",
      desired: "checked",
    });
    expect(saved.result).toBe("checked");
    const event = await pool.query(
      `SELECT occurred_at, event_type FROM public.v2_commitment_event WHERE clerk_user_id = $1`,
      [clerk]
    );
    expect(event.rows[0]?.event_type).toBe("user_yes");
    expect(new Date(String(event.rows[0]?.occurred_at)).toISOString()).toBe(new Date(dayWindow(past).noon).toISOString());
    const hidden = await setDay({
      clerk,
      commitmentId,
      dayKey: past,
      mode: "selected",
      desired: "unchecked",
      winId: String(saved.win_id),
      expectedUpdatedAt: await updatedAt(String(saved.win_id)),
    });
    const restored = await setDay({
      clerk,
      commitmentId,
      dayKey: past,
      mode: "selected",
      desired: "checked",
      fingerprint: String(hidden.fingerprint),
      winId: (hidden.restore as { id: string }).id,
      expectedUpdatedAt: (hidden.restore as { updated_at: string }).updated_at,
    });
    expect(restored.reason).toBe("restored");

    const future = await setDay({
      clerk,
      commitmentId,
      dayKey: "2026-12-15",
      todayKey: DAY_TODAY,
      mode: "selected",
      desired: "checked",
      fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(future).toMatchObject({ result: "rejected", reason: "future" });
    const staleToday = await setDay({
      clerk,
      commitmentId,
      dayKey: past,
      todayKey: DAY_TODAY,
      mode: "today",
      desired: "checked",
      fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(staleToday).toMatchObject({ result: "rejected", reason: "stale_today" });
    const shortDay = await pool.query(
      `SELECT public.v2_set_goal_day_completion(
         $1, $2, '2026-12-12'::date, '2026-12-14'::date, 'selected', 'checked',
         '2026-12-12T05:00:00.000Z'::timestamptz, '2026-12-13T01:00:00.000Z'::timestamptz,
         '2026-12-12T17:00:00.000Z'::timestamptz,
         'abc', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', NULL, NULL, $3
       ) AS body`,
      [clerk, commitmentId, randomUUID()]
    );
    expect(shortDay.rows[0]?.body).toMatchObject({ result: "rejected", reason: "invalid_day" });

    const beforePause = await winRows(clerk);
    await pool.query(`UPDATE public.v2_commitment SET status = 'paused' WHERE id = $1`, [commitmentId]);
    const paused = await setDay({
      clerk,
      commitmentId,
      dayKey: "2026-12-11",
      mode: "selected",
      desired: "checked",
      fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(paused).toMatchObject({ result: "conflict", reason: "stale" });
    expect(await winRows(clerk)).toBe(beforePause);
    await pool.query(`UPDATE public.v2_commitment SET status = 'active' WHERE id = $1`, [commitmentId]);
    const duringPause = await setDay({
      clerk,
      commitmentId,
      dayKey: "2026-12-11",
      mode: "selected",
      desired: "checked",
    });
    expect(duringPause.result).toBe("checked");

    const spring = localDayUtcRange("2026-03-08", DAY_ZONE);
    const fall = localDayUtcRange("2026-11-01", DAY_ZONE);
    expect(new Date(spring!.endUtcIso).getTime() - new Date(spring!.startUtcIso).getTime()).toBe(23 * 60 * 60 * 1000);
    expect(new Date(fall!.endUtcIso).getTime() - new Date(fall!.startUtcIso).getTime()).toBe(25 * 60 * 60 * 1000);
    expect((await setDay({ clerk, commitmentId, dayKey: "2026-03-08", mode: "selected", desired: "checked" })).result).toBe(
      "checked"
    );
    expect((await setDay({ clerk, commitmentId, dayKey: "2026-11-01", mode: "selected", desired: "checked" })).result).toBe(
      "checked"
    );
  });

  it("drops hidden and pre-goal outcome links before the limit and keeps the others", async () => {
    const clerk = "user_circle_outcomes";
    const commitmentId = await goal(clerk);
    await pool.query(`UPDATE public.v2_commitment SET created_at = '2026-12-14T15:00:00.000Z' WHERE id = $1`, [
      commitmentId,
    ]);
    const other = await goal(clerk, "paused");
    const created = await setDay({
      clerk,
      commitmentId,
      dayKey: "2026-12-12",
      mode: "selected",
      desired: "checked",
    });
    const outcomes = async () => {
      const result = await pool.query(
        `SELECT id::text, event_type FROM public.v2_recent_goal_outcome_events($1, $2, $3, 5)`,
        [clerk, commitmentId, DAY_ZONE]
      );
      return result.rows;
    };
    expect(await outcomes()).toEqual([]);
    expect(await winRows(clerk)).toBe(1);
    const sameDay = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    expect((await outcomes()).map((row) => row.event_type)).toEqual(["user_yes"]);
    await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId: String(sameDay.win_id),
      expectedUpdatedAt: await updatedAt(String(sameDay.win_id)),
    });
    expect(await outcomes()).toEqual([]);
    const snap = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const restore = snap.restore as { id: string; updated_at: string };
    await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(snap.fingerprint),
      winId: restore.id,
      expectedUpdatedAt: restore.updated_at,
    });
    expect((await outcomes()).map((row) => row.event_type)).toEqual(["user_yes"]);
    expect(await eventRows(clerk)).toBe(2);

    const legacyId = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
       VALUES ($1, $2, $3, 'user_no', '2026-12-13T17:00:00.000Z')`,
      [legacyId, commitmentId, clerk]
    );
    const linked = await pool.query(`SELECT source_event_id::text AS id FROM public.v2_win WHERE id = $1`, [
      sameDay.win_id,
    ]);
    const withLegacy = await outcomes();
    expect(withLegacy.map((row) => row.id)).toContain(legacyId);
    expect(withLegacy.map((row) => row.id)).toContain(String(linked.rows[0]?.id));

    const bothEvent = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
       VALUES ($1, $2, $3, 'user_yes', '2026-12-14T19:00:00.000Z')`,
      [bothEvent, commitmentId, clerk]
    );
    await pool.query(
      `INSERT INTO public.v2_win (
         clerk_user_id, commitment_id, win_kind, status, hidden_reason, source_event_id,
         occurred_at, occurred_local_date, occurred_time_known, idempotency_key
       ) VALUES
       ($1, $2, 'goal_win', 'hidden', 'daily_completion_unchecked', $3, '2026-12-14T19:00:00.000Z', '2026-12-14', false, $4),
       ($1, $2, 'goal_win', 'active', NULL, $3, '2026-12-14T19:00:00.000Z', '2026-12-14', false, $5)`,
      [clerk, commitmentId, bothEvent, `both-hidden-${bothEvent}`, `both-active-${bothEvent}`]
    );
    const mixed = await outcomes();
    expect(mixed.some((row) => row.id === bothEvent)).toBe(true);

    const movedEvent = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
       VALUES ($1, $2, $3, 'user_yes', '2026-12-14T20:00:00.000Z')`,
      [movedEvent, commitmentId, clerk]
    );
    await pool.query(
      `INSERT INTO public.v2_win (
         clerk_user_id, commitment_id, win_kind, status, source_event_id, occurred_at,
         occurred_local_date, occurred_time_known, idempotency_key
       ) VALUES ($1, $2, 'goal_win', 'active', $3, '2026-12-14T20:00:00.000Z', '2026-12-14', false, $4)`,
      [clerk, other, movedEvent, `moved-${movedEvent}`]
    );
    const reassigned = await outcomes();
    expect(reassigned.some((row) => row.id === movedEvent)).toBe(false);

    const olderGoal = await goal(clerk, "paused");
    await pool.query(
      `UPDATE public.v2_commitment SET status = 'active', cadence_kind = 'daily', created_at = '2020-01-01T00:00:00.000Z' WHERE id = $1`,
      [olderGoal]
    );
    for (let index = 0; index < 20; index += 1) {
      const eventId = randomUUID();
      await pool.query(
        `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
         VALUES ($1, $2, $3, 'user_yes', $4)`,
        [eventId, olderGoal, clerk, new Date(Date.UTC(2024, 0, 1, 0, index)).toISOString()]
      );
      await pool.query(
        `INSERT INTO public.v2_win (
           clerk_user_id, commitment_id, win_kind, status, hidden_reason, source_event_id,
           occurred_at, occurred_local_date, occurred_time_known, idempotency_key
         ) VALUES ($1, $2, 'goal_win', 'hidden', 'user_deleted', $3, $4, '2024-01-01', false, $5)`,
        [clerk, olderGoal, eventId, new Date(Date.UTC(2024, 0, 1, 0, index)).toISOString(), `hidden-${eventId}`]
      );
    }
    const expectedIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const eventId = randomUUID();
      expectedIds.push(eventId);
      await pool.query(
        `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
         VALUES ($1, $2, $3, 'user_yes', $4)`,
        [eventId, olderGoal, clerk, new Date(Date.UTC(2023, 0, 1, 0, index)).toISOString()]
      );
      await pool.query(
        `INSERT INTO public.v2_win (
           clerk_user_id, commitment_id, win_kind, status, source_event_id, occurred_at,
           occurred_local_date, occurred_time_known, idempotency_key
         ) VALUES ($1, $2, 'goal_win', 'active', $3, $4, '2023-01-01', false, $5)`,
        [clerk, olderGoal, eventId, new Date(Date.UTC(2023, 0, 1, 0, index)).toISOString(), `active-${eventId}`]
      );
    }
    const limited = await pool.query(
      `SELECT id::text FROM public.v2_recent_goal_outcome_events($1, $2, $3, 5)`,
      [clerk, olderGoal, DAY_ZONE]
    );
    expect(limited.rows.map((row) => row.id).sort()).toEqual([...expectedIds].sort());

    await pool.query(`
      INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
      SELECT gen_random_uuid(), '${olderGoal}', '${clerk}', 'user_yes', now() - (g || ' minutes')::interval
      FROM generate_series(1, 4000) AS g
    `);
    await pool.query(`
      INSERT INTO public.v2_win (
        clerk_user_id, commitment_id, win_kind, status, source_event_id, occurred_at,
        occurred_local_date, occurred_time_known, idempotency_key
      )
      SELECT '${clerk}', '${olderGoal}', 'goal_win', 'active', e.id, e.occurred_at, '2024-06-01', false, 'bulk-' || e.id::text
      FROM public.v2_commitment_event AS e
      WHERE e.commitment_id = '${olderGoal}'
        AND NOT EXISTS (SELECT 1 FROM public.v2_win AS w WHERE w.source_event_id = e.id)
    `);
    await pool.query(`
      INSERT INTO public.v2_win (
        clerk_user_id, commitment_id, win_kind, status, source_event_id, occurred_at,
        occurred_local_date, occurred_time_known, idempotency_key
      )
      SELECT 'user_other_' || (g % 50)::text, '${olderGoal}', 'goal_win', 'active', gen_random_uuid(),
             now() - (g || ' minutes')::interval, '2024-06-01', false, 'noise-' || g::text
      FROM generate_series(1, 20000) AS g
    `);
    await pool.query(`ANALYZE public.v2_win, public.v2_commitment_event, public.v2_win_revision`);
    const probe = await pool.query(
      `EXPLAIN (FORMAT TEXT)
       SELECT 1
       FROM public.v2_win AS w
       WHERE w.source_event_id = $1
         AND w.clerk_user_id = $2
         AND w.status = 'active'
         AND w.commitment_id = $3
         AND w.win_kind = 'goal_win'`,
      [expectedIds[0], clerk, olderGoal]
    );
    const probeText = probe.rows.map((row) => String(row["QUERY PLAN"] ?? Object.values(row)[0])).join("\n");
    expect(probeText).toContain("idx_v2_win_source_event_lookup");
    const plan = await pool.query(
      `EXPLAIN (FORMAT TEXT)
       SELECT e.id
       FROM public.v2_commitment_event AS e
       WHERE e.commitment_id = $1
         AND e.clerk_user_id = $2
         AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
         AND (
           NOT EXISTS (
             SELECT 1 FROM public.v2_win AS w
             WHERE w.source_event_id = e.id AND w.clerk_user_id = $2
           )
           OR EXISTS (
             SELECT 1 FROM public.v2_win AS w
             WHERE w.source_event_id = e.id
               AND w.clerk_user_id = $2
               AND w.status = 'active'
               AND w.commitment_id = $1
               AND w.win_kind = 'goal_win'
           )
         )
       ORDER BY e.occurred_at DESC, e.id ASC
       LIMIT 5`,
      [olderGoal, clerk]
    );
    const planText = plan.rows.map((row) => String(row["QUERY PLAN"] ?? Object.values(row)[0])).join("\n");
    expect(planText).toContain("idx_v2_commitment_event_commitment_occurred");
    const forced = await pool.connect();
    try {
      await forced.query("BEGIN");
      await forced.query("SET LOCAL enable_seqscan = off");
      await forced.query("SET LOCAL enable_bitmapscan = off");
      const forcedPlan = await forced.query(
        `EXPLAIN (FORMAT TEXT)
         SELECT e.id
         FROM public.v2_commitment_event AS e
         WHERE e.commitment_id = $1
           AND e.clerk_user_id = $2
           AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
           AND (
             NOT EXISTS (
               SELECT 1 FROM public.v2_win AS w
               WHERE w.source_event_id = e.id AND w.clerk_user_id = $2
             )
             OR EXISTS (
               SELECT 1 FROM public.v2_win AS w
               WHERE w.source_event_id = e.id
                 AND w.clerk_user_id = $2
                 AND w.status = 'active'
                 AND w.commitment_id = $1
                 AND w.win_kind = 'goal_win'
             )
           )
         ORDER BY e.occurred_at DESC, e.id ASC
         LIMIT 5`,
        [olderGoal, clerk]
      );
      const forcedText = forcedPlan.rows
        .map((row) => String(row["QUERY PLAN"] ?? Object.values(row)[0]))
        .join("\n");
      expect(forcedText).toContain("idx_v2_win_source_event_lookup");
      await forced.query("ROLLBACK");
    } finally {
      forced.release?.();
    }
    expect(created.win_id).toBeTruthy();
  }, 120000);

  async function insertFallbackWin(args: {
    clerk: string;
    commitmentId: string | null;
    occurredAt: string;
    localDate: string | null;
    status?: string;
    hiddenReason?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win (
         id, clerk_user_id, commitment_id, win_kind, status, hidden_reason,
         occurred_at, occurred_local_date, occurred_time_known, idempotency_key,
         display_title, display_body, action_fact
       ) VALUES (
         $1, $2, $3, 'goal_win', $4, $5, $6, $7::date, false, $8, 'Walked', 'Walked the block', 'Walked the block'
       )`,
      [
        id,
        args.clerk,
        args.commitmentId,
        args.status ?? "active",
        args.hiddenReason ?? null,
        args.occurredAt,
        args.localDate,
        `fallback-${id}`,
      ]
    );
    return id;
  }

  it("rejects an unrelated null-local-date win and still unchecks an explicit win on the requested day", async () => {
    const clerk = "user_null_day_uncheck";
    const commitmentId = await goal(clerk);
    const created = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    const todayWin = String(created.win_id);
    const outsideAt = dayWindow("2026-12-12").noon;
    const outsideId = await insertFallbackWin({
      clerk,
      commitmentId,
      occurredAt: outsideAt,
      localDate: null,
    });
    const outsideStamp = await updatedAt(outsideId);
    const before = await pool.query(
      `SELECT id::text, status, hidden_reason, updated_at FROM public.v2_win WHERE clerk_user_id = $1 ORDER BY id`,
      [clerk]
    );
    const eventsBefore = await eventRows(clerk);
    const rejected = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId: outsideId,
      expectedUpdatedAt: outsideStamp,
    });
    expect(rejected).toMatchObject({ result: "conflict", reason: "not_on_day" });
    const after = await pool.query(
      `SELECT id::text, status, hidden_reason, updated_at FROM public.v2_win WHERE clerk_user_id = $1 ORDER BY id`,
      [clerk]
    );
    expect(after.rows).toEqual(before.rows);
    expect(await eventRows(clerk)).toBe(eventsBefore);

    const explicit = await setDay({
      clerk,
      commitmentId,
      dayKey: "2026-12-12",
      desired: "unchecked",
      winId: todayWin,
      expectedUpdatedAt: await updatedAt(todayWin),
    });
    expect(explicit).toMatchObject({ result: "conflict", reason: "not_on_day" });
    const still = await pool.query(`SELECT status FROM public.v2_win WHERE id = $1`, [todayWin]);
    expect(still.rows[0]?.status).toBe("active");
  });

  it("restores only the hidden win that itself belongs to the requested day", async () => {
    const clerk = "user_null_day_restore";
    const commitmentId = await goal(clerk);
    const insideAt = dayWindow(DAY_TODAY).noon;
    const insideId = await insertFallbackWin({
      clerk,
      commitmentId,
      occurredAt: insideAt,
      localDate: null,
    });
    const hidden = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId: insideId,
      expectedUpdatedAt: await updatedAt(insideId),
    });
    expect(hidden.result).toBe("unchecked");
    const outsideId = await insertFallbackWin({
      clerk,
      commitmentId,
      occurredAt: dayWindow("2026-12-12").noon,
      localDate: null,
      status: "hidden",
      hiddenReason: "daily_completion_unchecked",
    });
    const eventsBefore = await eventRows(clerk);
    const rejected = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      winId: outsideId,
      expectedUpdatedAt: await updatedAt(outsideId),
    });
    expect(rejected.result).toBe("conflict");
    const outside = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [outsideId]);
    const kept = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [insideId]);
    expect(outside.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "daily_completion_unchecked" });
    expect(kept.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "daily_completion_unchecked" });
    expect(await eventRows(clerk)).toBe(eventsBefore);

    const restored = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      winId: insideId,
      expectedUpdatedAt: await updatedAt(insideId),
    });
    expect(restored).toMatchObject({ result: "checked", reason: "restored" });
    const back = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [insideId]);
    expect(back.rows[0]).toMatchObject({ status: "active", hidden_reason: null });
  });

  it("keeps departed timestamp-fallback and null goal association in the day fingerprint", async () => {
    const clerk = "user_departed_null";
    const commitmentId = await goal(clerk);
    const empty = String((await daySnapshot(clerk, commitmentId, DAY_TODAY)).fingerprint);
    const insideAt = dayWindow(DAY_TODAY).noon;
    const movedId = await insertFallbackWin({
      clerk,
      commitmentId,
      occurredAt: insideAt,
      localDate: null,
    });
    const whilePresent = String((await daySnapshot(clerk, commitmentId, DAY_TODAY)).fingerprint);
    expect(whilePresent).not.toBe(empty);
    const edited = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Walked', 'Walked the block', $4, $5, NULL, 'Walked the block', now(), $6::date
       )`,
      [movedId, clerk, await updatedAt(movedId), dayWindow("2026-12-12").noon, commitmentId, "2026-12-12"]
    );
    expect(edited.rows[0]?.result).toBe("applied");
    const afterMove = String((await daySnapshot(clerk, commitmentId, DAY_TODAY)).fingerprint);
    expect(afterMove).not.toBe(empty);
    expect(afterMove).not.toBe(whilePresent);
    expect((await daySnapshot(clerk, commitmentId, DAY_TODAY)).checked).toBe(false);

    const clearedId = await insertFallbackWin({
      clerk,
      commitmentId,
      occurredAt: insideAt,
      localDate: DAY_TODAY,
    });
    const beforeClear = String((await daySnapshot(clerk, commitmentId, DAY_TODAY)).fingerprint);
    const cleared = await pool.query(
      `SELECT result FROM public.v2_apply_user_win_edit_mutation(
         $1, $2, $3, 'Walked', 'Walked the block', $4, NULL, NULL, 'Walked the block', now(), $5::date
       )`,
      [clearedId, clerk, await updatedAt(clearedId), insideAt, DAY_TODAY]
    );
    expect(cleared.rows[0]?.result).toBe("applied");
    const afterClear = String((await daySnapshot(clerk, commitmentId, DAY_TODAY)).fingerprint);
    expect(afterClear).not.toBe(empty);
    expect(afterClear).not.toBe(beforeClear);

    const outsideCurrent = await insertFallbackWin({
      clerk,
      commitmentId,
      occurredAt: dayWindow("2026-12-12").noon,
      localDate: null,
    });
    await pool.query(
      `INSERT INTO public.v2_win_revision (
         win_id, clerk_user_id, previous_display_title, previous_display_body,
         previous_occurred_at, previous_commitment_id, previous_action_fact,
         previous_occurred_local_date, previous_occurred_time_known, editor_source
       ) VALUES ($1, $2, 'Walked', 'Walked the block', $3, $4, 'Walked the block', NULL, false, 'user')`,
      [outsideCurrent, clerk, insideAt, commitmentId]
    );
    const withDepartedNull = String((await daySnapshot(clerk, commitmentId, DAY_TODAY)).fingerprint);
    expect(withDepartedNull).not.toBe(afterClear);
  });

  it("keeps negative and partial outcomes and uses the authoritative occurrence date", async () => {
    const clerk = "user_outcome_semantics";
    const commitmentId = await goal(clerk);
    await pool.query(`UPDATE public.v2_commitment SET created_at = '2026-12-10T15:00:00.000Z' WHERE id = $1`, [
      commitmentId,
    ]);
    async function listed(): Promise<string[]> {
      const result = await pool.query(
        `SELECT id::text FROM public.v2_recent_goal_outcome_events($1, $2, $3, 5) ORDER BY occurred_at DESC, id ASC`,
        [clerk, commitmentId, DAY_ZONE]
      );
      return result.rows.map((row) => String(row.id));
    }
    async function eventWithWin(args: {
      type: string;
      occurredAt: string;
      localDate: string | null;
      status: string;
      hiddenReason?: string | null;
      commitment?: string | null;
      skipWin?: boolean;
    }): Promise<string> {
      const eventId = randomUUID();
      await pool.query(
        `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [eventId, commitmentId, clerk, args.type, args.occurredAt]
      );
      if (!args.skipWin) {
        await pool.query(
          `INSERT INTO public.v2_win (
             clerk_user_id, commitment_id, win_kind, status, hidden_reason, source_event_id,
             occurred_at, occurred_local_date, occurred_time_known, idempotency_key
           ) VALUES ($1, $2, 'goal_win', $3, $4, $5, $6, $7::date, false, $8)`,
          [
            clerk,
            args.commitment === undefined ? commitmentId : args.commitment,
            args.status,
            args.hiddenReason ?? null,
            eventId,
            args.occurredAt,
            args.localDate,
            `outcome-${eventId}`,
          ]
        );
      }
      return eventId;
    }

    const hiddenYes = await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-14T18:00:00.000Z",
      localDate: "2026-12-14",
      status: "hidden",
      hiddenReason: "daily_completion_unchecked",
    });
    const negative = await eventWithWin({
      type: "user_no",
      occurredAt: "2026-12-14T17:00:00.000Z",
      localDate: "2026-12-14",
      status: "hidden",
      hiddenReason: "user_deleted",
    });
    const partial = await eventWithWin({
      type: "user_partial",
      occurredAt: "2026-12-14T16:00:00.000Z",
      localDate: "2026-12-14",
      status: "hidden",
      hiddenReason: "daily_completion_unchecked",
    });
    const legacy = await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-14T15:00:00.000Z",
      localDate: null,
      status: "active",
      skipWin: true,
    });
    const restored = await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-14T14:00:00.000Z",
      localDate: "2026-12-14",
      status: "active",
    });
    await pool.query(
      `INSERT INTO public.v2_win (
         clerk_user_id, commitment_id, win_kind, status, hidden_reason, source_event_id,
         occurred_at, occurred_local_date, occurred_time_known, idempotency_key
       ) VALUES ($1, $2, 'goal_win', 'hidden', 'daily_completion_unchecked', $3, $4, '2026-12-14', false, $5)`,
      [clerk, commitmentId, restored, "2026-12-14T14:00:00.000Z", `shared-hidden-${restored}`]
    );
    await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-14T14:00:00.000Z",
      localDate: "2026-12-14",
      status: "hidden",
      hiddenReason: "daily_completion_unchecked",
    });
    const preExplicit = await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-14T19:00:00.000Z",
      localDate: "2026-12-01",
      status: "active",
    });
    const preFallback = await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-01T17:00:00.000Z",
      localDate: null,
      status: "active",
    });
    const otherGoal = await goal(clerk);
    const reassigned = await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-14T19:30:00.000Z",
      localDate: "2026-12-14",
      status: "active",
      commitment: otherGoal,
    });
    const dateEdited = await eventWithWin({
      type: "user_yes",
      occurredAt: "2026-12-14T13:00:00.000Z",
      localDate: "2026-12-09",
      status: "active",
    });
    const eventStamp = await pool.query(`SELECT occurred_at FROM public.v2_commitment_event WHERE id = $1`, [
      dateEdited,
    ]);

    const ids = await listed();
    expect(ids).not.toContain(hiddenYes);
    expect(ids).toContain(negative);
    expect(ids).toContain(partial);
    expect(ids).toContain(legacy);
    expect(ids).toContain(restored);
    expect(ids).not.toContain(preExplicit);
    expect(ids).not.toContain(preFallback);
    expect(ids).not.toContain(reassigned);
    expect(ids).not.toContain(dateEdited);
    expect(eventStamp.rows[0]?.occurred_at).toBeTruthy();

    await pool.query(`UPDATE public.v2_win SET status = 'active', hidden_reason = NULL WHERE source_event_id = $1`, [
      hiddenYes,
    ]);
    expect(await listed()).toContain(hiddenYes);

    const older = await goal(clerk);
    await pool.query(`UPDATE public.v2_commitment SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = $1`, [older]);
    for (let index = 0; index < 8; index += 1) {
      const eventId = randomUUID();
      await pool.query(
        `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
         VALUES ($1, $2, $3, 'user_yes', $4)`,
        [eventId, older, clerk, new Date(Date.UTC(2026, 11, 14, 20, index)).toISOString()]
      );
      await pool.query(
        `INSERT INTO public.v2_win (
           clerk_user_id, commitment_id, win_kind, status, hidden_reason, source_event_id,
           occurred_at, occurred_local_date, occurred_time_known, idempotency_key
         ) VALUES ($1, $2, 'goal_win', 'hidden', 'user_deleted', $3, $4, '2026-12-14', false, $5)`,
        [clerk, older, eventId, new Date(Date.UTC(2026, 11, 14, 20, index)).toISOString(), `newer-hidden-${eventId}`]
      );
    }
    const expected: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const eventId = randomUUID();
      expected.push(eventId);
      await pool.query(
        `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
         VALUES ($1, $2, $3, 'user_yes', $4)`,
        [eventId, older, clerk, new Date(Date.UTC(2026, 11, 1, 15, index)).toISOString()]
      );
      await pool.query(
        `INSERT INTO public.v2_win (
           clerk_user_id, commitment_id, win_kind, status, source_event_id, occurred_at,
           occurred_local_date, occurred_time_known, idempotency_key
         ) VALUES ($1, $2, 'goal_win', 'active', $3, $4, '2026-12-01', false, $5)`,
        [clerk, older, eventId, new Date(Date.UTC(2026, 11, 1, 15, index)).toISOString(), `kept-${eventId}`]
      );
    }
    const limited = await pool.query(
      `SELECT id::text FROM public.v2_recent_goal_outcome_events($1, $2, $3, 5)`,
      [clerk, older, DAY_ZONE]
    );
    expect(limited.rows.map((row) => row.id).sort()).toEqual([...expected].sort());

    const week = await pool.query(
      `SELECT id::text, event_type FROM public.v2_goal_week_outcome_events(
         $1, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz
       )`,
      [clerk, commitmentId, DAY_ZONE, "2026-12-14T05:00:00.000Z", "2026-12-15T04:59:59.000Z", "2026-12-15T05:00:00.000Z"]
    );
    const weekIds = week.rows.map((row) => String(row.id));
    expect(weekIds).toContain(negative);
    expect(weekIds).toContain(partial);
    expect(weekIds).not.toContain(preExplicit);
  });

  it("returns the goal wording that the fingerprint hashed, including after a refinement", async () => {
    const clerk = "user_snapshot_wording";
    const commitmentId = await goal(clerk);
    await pool.query(
      `UPDATE public.v2_commitment
       SET behavior_statement = 'Read my Daily Affirmations every morning',
           title = 'Affirmations',
           overarching_objective = 'A calmer start',
           objective_posture = 'established',
           cadence_kind = 'daily',
           status = 'active'
       WHERE id = $1`,
      [commitmentId]
    );
    const first = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const shown = first.goal as { behavior_statement?: string; eligible?: boolean; cadence_kind?: string };
    expect(shown.behavior_statement).toBe("Read my Daily Affirmations every morning");
    expect(shown.eligible).toBe(true);
    expect(shown.cadence_kind).toBe("daily");
    await pool.query(
      `UPDATE public.v2_commitment
       SET behavior_statement = 'Read the Bible for 20 minutes every morning',
           overarching_objective = 'A steadier faith'
       WHERE id = $1`,
      [commitmentId]
    );
    const second = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const refined = second.goal as { behavior_statement?: string; overarching_objective?: string };
    expect(refined.behavior_statement).toBe("Read the Bible for 20 minutes every morning");
    expect(refined.overarching_objective).toBe("A steadier faith");
    expect(second.fingerprint).not.toBe(first.fingerprint);
    await pool.query(`UPDATE public.v2_commitment SET cadence_kind = 'non_daily' WHERE id = $1`, [commitmentId]);
    const weekly = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect((weekly.goal as { eligible?: boolean; cadence_kind?: string }).eligible).toBe(true);
    expect((weekly.goal as { cadence_kind?: string }).cadence_kind).toBe("non_daily");
    await pool.query(
      `UPDATE public.v2_commitment SET cadence_kind = 'daily', status = 'paused' WHERE id = $1`,
      [commitmentId]
    );
    const paused = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect((paused.goal as { eligible?: boolean; status?: string }).eligible).toBe(true);
    expect((paused.goal as { status?: string }).status).toBe("paused");
  });

  it("does not treat a pre-goal positive event as coaching after the win date moves forward", async () => {
    const clerk = "user_event_before_goal";
    const commitmentId = await goal(clerk);
    await pool.query(`UPDATE public.v2_commitment SET created_at = '2026-12-10T20:00:00.000Z' WHERE id = $1`, [
      commitmentId,
    ]);
    async function linked(args: {
      eventAt: string;
      winAt: string;
      localDate: string | null;
      status?: string;
      hiddenReason?: string | null;
      type?: string;
      skipWin?: boolean;
    }): Promise<string> {
      const eventId = randomUUID();
      await pool.query(
        `INSERT INTO public.v2_commitment_event (id, commitment_id, clerk_user_id, event_type, occurred_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [eventId, commitmentId, clerk, args.type ?? "user_yes", args.eventAt]
      );
      if (!args.skipWin) {
        await pool.query(
          `INSERT INTO public.v2_win (
             clerk_user_id, commitment_id, win_kind, status, hidden_reason, source_event_id,
             occurred_at, occurred_local_date, occurred_time_known, idempotency_key
           ) VALUES ($1, $2, 'goal_win', $3, $4, $5, $6, $7::date, false, $8)`,
          [
            clerk,
            commitmentId,
            args.status ?? "active",
            args.hiddenReason ?? null,
            eventId,
            args.winAt,
            args.localDate,
            `event-date-${eventId}`,
          ]
        );
      }
      return eventId;
    }
    const bothBefore = await linked({
      eventAt: "2026-12-01T17:00:00.000Z",
      winAt: "2026-12-01T17:00:00.000Z",
      localDate: "2026-12-01",
    });
    const eventBeforeWinAfter = await linked({
      eventAt: "2026-12-01T17:00:00.000Z",
      winAt: "2026-12-14T17:00:00.000Z",
      localDate: "2026-12-14",
    });
    const eventAfterWinBefore = await linked({
      eventAt: "2026-12-14T17:00:00.000Z",
      winAt: "2026-12-01T17:00:00.000Z",
      localDate: "2026-12-01",
    });
    const bothAfter = await linked({
      eventAt: "2026-12-14T17:00:00.000Z",
      winAt: "2026-12-14T17:00:00.000Z",
      localDate: "2026-12-14",
    });
    const creationDay = await linked({
      eventAt: "2026-12-10T17:00:00.000Z",
      winAt: "2026-12-10T17:00:00.000Z",
      localDate: "2026-12-10",
    });
    const hidden = await linked({
      eventAt: "2026-12-14T18:00:00.000Z",
      winAt: "2026-12-14T18:00:00.000Z",
      localDate: "2026-12-14",
      status: "hidden",
      hiddenReason: "daily_completion_unchecked",
    });
    const negative = await linked({
      eventAt: "2026-12-01T17:00:00.000Z",
      winAt: "2026-12-01T17:00:00.000Z",
      localDate: "2026-12-01",
      type: "user_no",
      status: "hidden",
      hiddenReason: "user_deleted",
    });
    const partial = await linked({
      eventAt: "2026-12-01T18:00:00.000Z",
      winAt: "2026-12-01T18:00:00.000Z",
      localDate: "2026-12-01",
      type: "user_partial",
    });
    const legacy = await linked({
      eventAt: "2026-12-01T19:00:00.000Z",
      winAt: "2026-12-01T19:00:00.000Z",
      localDate: null,
      type: "user_yes",
      skipWin: true,
    });
    const recent = await pool.query(
      `SELECT id::text FROM public.v2_recent_goal_outcome_events($1, $2, $3, 5)`,
      [clerk, commitmentId, DAY_ZONE]
    );
    const recentIds = recent.rows.map((row) => String(row.id));
    expect(recentIds).not.toContain(bothBefore);
    expect(recentIds).not.toContain(eventBeforeWinAfter);
    expect(recentIds).not.toContain(eventAfterWinBefore);
    expect(recentIds).toContain(bothAfter);
    expect(recentIds).toContain(creationDay);
    expect(recentIds).not.toContain(hidden);
    expect(recentIds).toContain(negative);
    expect(recentIds).toContain(partial);
    expect(recentIds).toContain(legacy);
    expect(recentIds).toHaveLength(5);
    const stillThere = await pool.query(
      `SELECT status FROM public.v2_win WHERE source_event_id = $1 AND clerk_user_id = $2`,
      [eventBeforeWinAfter, clerk]
    );
    expect(stillThere.rows[0]?.status).toBe("active");
    await pool.query(
      `INSERT INTO public.v2_win (
         clerk_user_id, commitment_id, win_kind, status, source_event_id,
         occurred_at, occurred_local_date, occurred_time_known, idempotency_key
       ) VALUES ($1, $2, 'goal_win', 'active', $3, $4, '2026-12-14', false, $5)`,
      [clerk, commitmentId, eventAfterWinBefore, "2026-12-14T17:00:00.000Z", `valid-link-${eventAfterWinBefore}`]
    );
    const keptAfterSecondLink = await pool.query(
      `SELECT public.v2_goal_outcome_event_kept($1, 'user_yes', $2, $3, $4, '2026-12-10'::date, $5::timestamptz) AS kept`,
      [eventAfterWinBefore, clerk, commitmentId, DAY_ZONE, "2026-12-14T17:00:00.000Z"]
    );
    expect(keptAfterSecondLink.rows[0]?.kept).toBe(true);
    await pool.query(`UPDATE public.v2_win SET status = 'active', hidden_reason = NULL WHERE source_event_id = $1`, [
      hidden,
    ]);
    const restored = await pool.query(
      `SELECT public.v2_goal_outcome_event_kept($1, 'user_yes', $2, $3, $4, '2026-12-10'::date, $5::timestamptz) AS kept`,
      [hidden, clerk, commitmentId, DAY_ZONE, "2026-12-14T18:00:00.000Z"]
    );
    expect(restored.rows[0]?.kept).toBe(true);
    const week = await pool.query(
      `SELECT id::text FROM public.v2_goal_week_outcome_events(
         $1, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz
       )`,
      [clerk, commitmentId, DAY_ZONE, "2026-12-01T05:00:00.000Z", "2026-12-15T04:59:59.000Z", "2026-12-15T05:00:00.000Z"]
    );
    const weekIds = week.rows.map((row) => String(row.id));
    expect(weekIds).not.toContain(bothBefore);
    expect(weekIds).not.toContain(eventBeforeWinAfter);
    expect(weekIds).toContain(bothAfter);
    expect(weekIds).toContain(creationDay);
    expect(weekIds).toContain(negative);
    expect(weekIds).toContain(partial);
    expect(weekIds).toContain(legacy);
    expect(week.rows.length).toBeLessThanOrEqual(50);
  });

  it("reports a delete conflict after a circle uncheck and does not restore an intentional deletion", async () => {
    const clerk = "user_delete_circle_order";
    const commitmentId = await goal(clerk);
    const created = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    const winId = String(created.win_id);
    const stamp = await updatedAt(winId);
    const holder = await pool.connect();
    const deleter = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM public.v2_win WHERE id = $1 FOR UPDATE`, [winId]);
      const pending = deleter.query(
        `UPDATE public.v2_win
         SET status = 'hidden', hidden_reason = 'user_deleted', hidden_at = now()
         WHERE id = $1 AND clerk_user_id = $2 AND status = 'active' AND updated_at = $3
         RETURNING id`,
        [winId, clerk, stamp]
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const hidden = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "unchecked",
        winId,
        expectedUpdatedAt: stamp,
        client: holder,
      });
      expect(hidden.result).toBe("unchecked");
      await holder.query("COMMIT");
      const deleted = await pending;
      expect(deleted.rows).toHaveLength(0);
      const stored = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [winId]);
      expect(stored.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "daily_completion_unchecked" });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release?.();
      deleter.release?.();
    }

    const other = await goal(clerk);
    const second = await setDay({ clerk, commitmentId: other, dayKey: DAY_TODAY, desired: "checked" });
    const secondId = String(second.win_id);
    const secondStamp = await updatedAt(secondId);
    const owner = await pool.connect();
    const circle = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query(`SELECT id FROM public.v2_win WHERE id = $1 FOR UPDATE`, [secondId]);
      const pendingCircle = setDay({
        clerk,
        commitmentId: other,
        dayKey: DAY_TODAY,
        desired: "unchecked",
        winId: secondId,
        expectedUpdatedAt: secondStamp,
        client: circle,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await owner.query(
        `UPDATE public.v2_win
         SET status = 'hidden', hidden_reason = 'user_deleted', hidden_at = now()
         WHERE id = $1 AND status = 'active'`,
        [secondId]
      );
      await owner.query("COMMIT");
      const circleResult = await pendingCircle;
      expect(circleResult.result).toBe("conflict");
      const stored = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [secondId]);
      expect(stored.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "user_deleted" });
      const restore = await setDay({
        clerk,
        commitmentId: other,
        dayKey: DAY_TODAY,
        desired: "checked",
        winId: secondId,
        expectedUpdatedAt: await updatedAt(secondId),
      });
      expect(restore.result).not.toBe("restored");
      const after = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [secondId]);
      expect(after.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "user_deleted" });
    } finally {
      await owner.query("ROLLBACK").catch(() => undefined);
      owner.release?.();
      circle.release?.();
    }

    const missing = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId: randomUUID(),
      expectedUpdatedAt: stamp,
    });
    expect(missing).toMatchObject({ result: "rejected", reason: "not_found" });
    const foreign = await setDay({
      clerk: "user_someone_else",
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId,
      expectedUpdatedAt: stamp,
      fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(foreign.result).not.toBe("unchecked");
    const unchanged = await pool.query(`SELECT status, hidden_reason FROM public.v2_win WHERE id = $1`, [winId]);
    expect(unchanged.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "daily_completion_unchecked" });
  });

  it("checks and unchecks every eligible class without changing status, cadence, or the open question", async () => {
    const classes = [
      { status: "active", cadence: "daily" },
      { status: "active", cadence: "non_daily" },
      { status: "paused", cadence: "daily" },
      { status: "paused", cadence: "non_daily" },
    ] as const;
    for (const item of classes) {
      const clerk = `user_universal_${item.status}_${item.cadence}`;
      const commitmentId = await goal(clerk, item.status);
      await pool.query(
        `UPDATE public.v2_commitment
         SET cadence_kind = $2, created_at = '2026-12-01T00:00:00.000Z'
         WHERE id = $1`,
        [commitmentId, item.cadence]
      );
      await ask(commitmentId, clerk, `SM-${item.status}-${item.cadence}`, "2026-12-14T12:00:00.000Z");
      const initial = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      expect(initial.checked).toBe(false);
      expect((initial.goal as { eligible?: boolean }).eligible).toBe(true);
      expect(initial.active_goal_win_count).toBe(0);

      const checked = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
      expect(checked.result).toBe("checked");
      const winId = String(checked.win_id);
      const source = await pool.query(
        `SELECT source_event_id::text AS source_event_id, occurred_local_date::text AS day, idempotency_key, status
         FROM public.v2_win WHERE id = $1`,
        [winId]
      );
      expect(source.rows[0]?.day).toBe(DAY_TODAY);
      expect(String(source.rows[0]?.idempotency_key)).toContain(
        `:${dailyGoalCompletionId(commitmentId, DAY_TODAY)}`
      );
      const sourceEventId = String(source.rows[0]?.source_event_id);
      const repeated = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
      expect(repeated.result).toBe("already_checked");
      expect((repeated.active as { id: string }[])[0]?.id).toBe(winId);
      expect(await winRows(clerk)).toBe(1);

      const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      const staleRetry = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(initial.fingerprint),
      });
      expect(staleRetry).toMatchObject({ result: "conflict", reason: "stale" });
      const freshRetry = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(seen.fingerprint),
      });
      expect(freshRetry.result).toBe("already_checked");
      expect((freshRetry.active as { id: string }[])[0]?.id).toBe(winId);

      const hidden = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "unchecked",
        winId,
        expectedUpdatedAt: await updatedAt(winId),
      });
      expect(hidden.result).toBe("unchecked");
      const negatives = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment_event
         WHERE clerk_user_id = $1 AND event_type = 'user_no'`,
        [clerk]
      );
      expect(negatives.rows[0]?.n).toBe(0);
      const positives = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_recent_goal_outcome_events($1, $2, $3, 5)`,
        [clerk, commitmentId, DAY_ZONE]
      );
      expect(positives.rows[0]?.n).toBe(0);

      const restore = hidden.restore as { id: string; updated_at: string };
      const restored = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(hidden.fingerprint),
        winId: restore.id,
        expectedUpdatedAt: restore.updated_at,
      });
      expect(restored).toMatchObject({ result: "checked", reason: "restored", win_id: winId });
      const afterRestore = await pool.query(
        `SELECT source_event_id::text AS source_event_id, status FROM public.v2_win WHERE id = $1`,
        [winId]
      );
      expect(afterRestore.rows[0]).toMatchObject({ source_event_id: sourceEventId, status: "active" });
      expect(await eventRows(clerk)).toBe(1);
      const visible = await pool.query(
        `SELECT event_type FROM public.v2_recent_goal_outcome_events($1, $2, $3, 5)`,
        [clerk, commitmentId, DAY_ZONE]
      );
      expect(visible.rows.map((row) => row.event_type)).toEqual(["user_yes"]);

      const past = await setDay({
        clerk,
        commitmentId,
        dayKey: "2026-12-10",
        mode: "selected",
        desired: "checked",
      });
      expect(past.result).toBe("checked");
      const pastDay = await pool.query(`SELECT occurred_local_date::text AS day FROM public.v2_win WHERE id = $1`, [
        past.win_id,
      ]);
      expect(pastDay.rows[0]?.day).toBe("2026-12-10");
      const todayStill = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      expect(todayStill.checked).toBe(true);
      expect(todayStill.active_goal_win_count).toBe(2);

      const goalRow = await pool.query(
        `SELECT status, cadence_kind FROM public.v2_commitment WHERE id = $1`,
        [commitmentId]
      );
      expect(goalRow.rows[0]).toMatchObject({ status: item.status, cadence_kind: item.cadence });
      const question = await pool.query(
        `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
        [commitmentId]
      );
      expect(question.rows[0]?.open_question_pending).toBe(true);
    }
  }, 30000);

  it("rejects ineligible goals from both the setter and a direct specialized writer call", async () => {
    const day = DAY_TODAY;
    const range = localDayUtcRange(day, DAY_ZONE)!;
    for (const status of ["completed", "abandoned", "superseded", "proposed"] as const) {
      const clerk = `user_ineligible_${status}`;
      const commitmentId = await goal(clerk, status);
      const snap = await daySnapshot(clerk, commitmentId, day);
      expect((snap.goal as { eligible?: boolean }).eligible).toBe(false);
      const blocked = await setDay({
        clerk,
        commitmentId,
        dayKey: day,
        desired: "checked",
        fingerprint: String(snap.fingerprint),
      });
      expect(blocked).toMatchObject({ result: "rejected", reason: "ineligible" });
      const direct = await record(clerk, [
        homeItem(commitmentId, day, range, { occurred_at: dayWindow(day).noon }),
      ]);
      expect(direct[0]?.outcome).toBe("conflict_status");
      expect(await winRows(clerk)).toBe(0);
    }

    const deletedClerk = "user_ineligible_deleted";
    const deletedId = await goal(deletedClerk);
    await pool.query(`UPDATE public.v2_commitment SET member_deleted_at = now() WHERE id = $1`, [deletedId]);
    const deletedSnap = await daySnapshot(deletedClerk, deletedId, day);
    expect((deletedSnap.goal as { eligible?: boolean }).eligible).toBe(false);
    const deletedSet = await setDay({
      clerk: deletedClerk,
      commitmentId: deletedId,
      dayKey: day,
      desired: "checked",
      fingerprint: String(deletedSnap.fingerprint),
    });
    expect(deletedSet).toMatchObject({ result: "rejected", reason: "ineligible" });
    const deletedWrite = await record(deletedClerk, [
      homeItem(deletedId, day, range, { occurred_at: dayWindow(day).noon }),
    ]);
    expect(deletedWrite[0]?.outcome).toBe("conflict_deleted");
    expect(await winRows(deletedClerk)).toBe(0);

    const foreign = await setDay({
      clerk: "user_ineligible_foreign",
      commitmentId: deletedId,
      dayKey: day,
      desired: "checked",
      fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(foreign).toMatchObject({ result: "rejected", reason: "not_found" });

    const oddClerk = "user_ineligible_cadence";
    const oddId = await goal(oddClerk);
    await pool.query(`UPDATE public.v2_commitment SET cadence_kind = 'weekly' WHERE id = $1`, [oddId]);
    const oddSnap = await daySnapshot(oddClerk, oddId, day);
    expect((oddSnap.goal as { eligible?: boolean }).eligible).toBe(false);
    const oddSet = await setDay({
      clerk: oddClerk,
      commitmentId: oddId,
      dayKey: day,
      desired: "checked",
      fingerprint: String(oddSnap.fingerprint),
    });
    expect(oddSet).toMatchObject({ result: "rejected", reason: "ineligible" });
    const oddWrite = await record(oddClerk, [
      homeItem(oddId, day, range, { occurred_at: dayWindow(day).noon }),
    ]);
    expect(oddWrite[0]?.outcome).toBe("conflict_status");
    expect(await winRows(oddClerk)).toBe(0);

    const nullClerk = "user_ineligible_null";
    const nullId = await goal(nullClerk);
    const statusNullable = await pool.query(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'v2_commitment' AND column_name = 'status'`
    );
    if (statusNullable.rows[0]?.is_nullable === "YES") {
      await pool.query(`UPDATE public.v2_commitment SET status = NULL WHERE id = $1`, [nullId]);
      const nullSnap = await daySnapshot(nullClerk, nullId, day);
      expect((nullSnap.goal as { eligible?: boolean }).eligible).toBe(false);
      const nullSet = await setDay({
        clerk: nullClerk,
        commitmentId: nullId,
        dayKey: day,
        desired: "checked",
        fingerprint: String(nullSnap.fingerprint),
      });
      expect(nullSet).toMatchObject({ result: "rejected", reason: "ineligible" });
      const nullWrite = await record(nullClerk, [
        homeItem(nullId, day, range, { occurred_at: dayWindow(day).noon }),
      ]);
      expect(nullWrite[0]?.outcome).toBe("conflict_status");
      expect(await winRows(nullClerk)).toBe(0);
    } else {
      await expect(
        pool.query(`UPDATE public.v2_commitment SET status = NULL WHERE id = $1`, [nullId])
      ).rejects.toThrow(/null value/);
      expect(await winRows(nullClerk)).toBe(0);
    }

    await pool.query(`ALTER TABLE public.v2_commitment ALTER COLUMN cadence_kind DROP NOT NULL`);
    try {
      await pool.query(`UPDATE public.v2_commitment SET cadence_kind = NULL, status = 'active' WHERE id = $1`, [
        nullId,
      ]);
      const nullCadence = await daySnapshot(nullClerk, nullId, day);
      expect((nullCadence.goal as { eligible?: boolean }).eligible).toBe(false);
      const nullCadenceSet = await setDay({
        clerk: nullClerk,
        commitmentId: nullId,
        dayKey: day,
        desired: "checked",
        fingerprint: String(nullCadence.fingerprint),
      });
      expect(nullCadenceSet).toMatchObject({ result: "rejected", reason: "ineligible" });
      const nullCadenceWrite = await record(nullClerk, [
        homeItem(nullId, day, range, { occurred_at: dayWindow(day).noon }),
      ]);
      expect(nullCadenceWrite[0]?.outcome).toBe("conflict_status");
      expect(await winRows(nullClerk)).toBe(0);
    } finally {
      await pool.query(`UPDATE public.v2_commitment SET cadence_kind = 'daily' WHERE cadence_kind IS NULL`);
      await pool.query(`ALTER TABLE public.v2_commitment ALTER COLUMN cadence_kind SET NOT NULL`);
    }
  });

  it("keeps existing same-day wins, restores one hidden circle win, and creates a fresh win when several hidden candidates exist", async () => {
    const clerk = "user_universal_existing";
    const commitmentId = await goal(clerk);
    const window = dayWindow(DAY_TODAY);
    const sms = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: window.noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
        source_type: "manual",
        action_fact: "Reported by text",
        display_title: "Text",
        display_body: "Reported by text",
      }),
    ]);
    expect(sms[0]?.outcome).toBe("recorded");
    const shown = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(shown.checked).toBe(true);
    const circle = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "checked",
      fingerprint: String(shown.fingerprint),
    });
    expect(circle.result).toBe("already_checked");
    expect(await winRows(clerk)).toBe(1);

    const second = await record(clerk, [
      winItem({
        commitment_id: commitmentId,
        occurred_at: window.noon,
        occurrence_local_date: DAY_TODAY,
        occurred_time_known: false,
        action_fact: "Second report",
        display_title: "Second",
        display_body: "Second report",
      }),
    ]);
    expect(second[0]?.outcome).toBe("recorded");
    const both = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(both.qualifying_count).toBe(2);
    const firstId = String(sms[0]?.result_win_id);
    const hiddenOne = await setDay({
      clerk,
      commitmentId,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId: firstId,
      expectedUpdatedAt: await updatedAt(firstId),
      fingerprint: String(both.fingerprint),
    });
    expect(hiddenOne.result).toBe("unchecked");
    const still = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(still.checked).toBe(true);
    expect(still.qualifying_count).toBe(1);
    const other = await pool.query(`SELECT status FROM public.v2_win WHERE id = $1`, [second[0]?.result_win_id]);
    expect(other.rows[0]?.status).toBe("active");

    const hiddenClerk = "user_universal_hidden";
    const hiddenGoal = await goal(hiddenClerk);
    const created = await setDay({ clerk: hiddenClerk, commitmentId: hiddenGoal, dayKey: DAY_TODAY, desired: "checked" });
    const createdId = String(created.win_id);
    const sourceBefore = await pool.query(`SELECT source_event_id::text AS id FROM public.v2_win WHERE id = $1`, [
      createdId,
    ]);
    await setDay({
      clerk: hiddenClerk,
      commitmentId: hiddenGoal,
      dayKey: DAY_TODAY,
      desired: "unchecked",
      winId: createdId,
      expectedUpdatedAt: await updatedAt(createdId),
    });
    const bare = await setDay({ clerk: hiddenClerk, commitmentId: hiddenGoal, dayKey: DAY_TODAY, desired: "checked" });
    expect(bare).toMatchObject({ result: "conflict", reason: "restore_identity_required" });
    expect(await winRows(hiddenClerk)).toBe(1);

    const manyClerk = "user_universal_many_hidden";
    const manyGoal = await goal(manyClerk);
    for (const key of ["hidden-a", "hidden-b"]) {
      await pool.query(
        `INSERT INTO public.v2_win (
           clerk_user_id, commitment_id, win_kind, status, hidden_reason, occurred_at,
           occurred_local_date, occurred_time_known, idempotency_key, action_fact, display_title, display_body,
           source_type, recognition_mode
         ) VALUES ($1, $2, 'goal_win', 'hidden', 'daily_completion_unchecked', $3, $4::date, false, $5,
                   'Old', 'Old', 'Old', 'manual', 'user_identified')`,
        [manyClerk, manyGoal, window.noon, DAY_TODAY, key]
      );
    }
    const fresh = await setDay({ clerk: manyClerk, commitmentId: manyGoal, dayKey: DAY_TODAY, desired: "checked" });
    expect(fresh.result).toBe("checked");
    expect(await winRows(manyClerk)).toBe(3);
    const stillHidden = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_win
       WHERE clerk_user_id = $1 AND status = 'hidden' AND hidden_reason = 'daily_completion_unchecked'`,
      [manyClerk]
    );
    expect(stillHidden.rows[0]?.n).toBe(2);

    const removedClerk = "user_universal_removed";
    const removedGoal = await goal(removedClerk);
    await pool.query(
      `INSERT INTO public.v2_win (
         clerk_user_id, commitment_id, win_kind, status, hidden_reason, occurred_at,
         occurred_local_date, occurred_time_known, idempotency_key, action_fact, display_title, display_body,
         source_type, recognition_mode
       ) VALUES ($1, $2, 'goal_win', 'hidden', 'user_deleted', $3, $4::date, false, 'deleted-win',
                 'Gone', 'Gone', 'Gone', 'manual', 'user_identified')`,
      [removedClerk, removedGoal, window.noon, DAY_TODAY]
    );
    const replacement = await setDay({
      clerk: removedClerk,
      commitmentId: removedGoal,
      dayKey: DAY_TODAY,
      desired: "checked",
    });
    expect(replacement.result).toBe("checked");
    const deletedRow = await pool.query(
      `SELECT status, hidden_reason FROM public.v2_win WHERE clerk_user_id = $1 AND idempotency_key = 'deleted-win'`,
      [removedClerk]
    );
    expect(deletedRow.rows[0]).toMatchObject({ status: "hidden", hidden_reason: "user_deleted" });
    expect(String(replacement.win_id)).not.toBe("");
    const sourceAfter = await pool.query(`SELECT source_event_id::text AS id FROM public.v2_win WHERE id = $1`, [
      createdId,
    ]);
    expect(sourceAfter.rows[0]?.id).toBe(sourceBefore.rows[0]?.id);

    const explicit = await seedWin({
      clerk,
      commitmentId,
      day: "2026-12-09",
      occurredAt: "2026-11-01T17:00:00.000Z",
      timeKnown: false,
    });
    const explicitSnap = await daySnapshot(clerk, commitmentId, "2026-12-09");
    expect(explicitSnap.checked).toBe(true);
    const fallbackId = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_win (
         id, clerk_user_id, commitment_id, win_kind, status, occurred_at, occurred_local_date,
         occurred_time_known, idempotency_key, action_fact, display_title, display_body, source_type, recognition_mode
       ) VALUES ($1, $2, $3, 'goal_win', 'active', $4, NULL, true, $5, 'Legacy', 'Legacy', 'Legacy', 'manual', 'user_identified')`,
      [fallbackId, clerk, commitmentId, window.noon, `legacy-${fallbackId}`]
    );
    const fallbackSnap = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    expect(Number(fallbackSnap.qualifying_count)).toBeGreaterThanOrEqual(2);
    const moved = await pool.query(`SELECT id FROM public.v2_win WHERE id = $1`, [explicit]);
    expect(moved.rows).toHaveLength(1);
  });

  it("keeps the same win when cadence or category changes and rejects the stale fingerprint", async () => {
    const clerk = "user_universal_move";
    const commitmentId = await goal(clerk);
    const checked = await setDay({ clerk, commitmentId, dayKey: DAY_TODAY, desired: "checked" });
    const winId = String(checked.win_id);
    const before = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const changes = [
      { cadence: "non_daily", status: "active" },
      { cadence: "daily", status: "active" },
      { cadence: "daily", status: "paused" },
      { cadence: "non_daily", status: "paused" },
      { cadence: "daily", status: "active" },
    ];
    for (const change of changes) {
      const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      await pool.query(`UPDATE public.v2_commitment SET cadence_kind = $2, status = $3 WHERE id = $1`, [
        commitmentId,
        change.cadence,
        change.status,
      ]);
      const next = await daySnapshot(clerk, commitmentId, DAY_TODAY);
      expect(next.checked).toBe(true);
      expect((next.active as { id: string }[])[0]?.id).toBe(winId);
      expect((next.goal as { eligible?: boolean }).eligible).toBe(true);
      const stale = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(seen.fingerprint),
      });
      expect(stale).toMatchObject({ result: "conflict", reason: "stale" });
      const current = await setDay({
        clerk,
        commitmentId,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(next.fingerprint),
      });
      expect(current.result).toBe("already_checked");
      expect((current.active as { id: string }[])[0]?.id).toBe(winId);
      expect(await winRows(clerk)).toBe(1);
    }
    const owner = await pool.query(`SELECT commitment_id::text AS id FROM public.v2_win WHERE id = $1`, [winId]);
    expect(owner.rows[0]?.id).toBe(commitmentId);
    expect(before.checked).toBe(true);
  });

  it("serializes two checks, a check against an uncheck, and a waiting circle against another writer", async () => {
    const clerk = "user_universal_two_checks";
    const commitmentId = await goal(clerk);
    const seen = await daySnapshot(clerk, commitmentId, DAY_TODAY);
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      const [left, right] = await Promise.all([
        setDay({
          clerk,
          commitmentId,
          dayKey: DAY_TODAY,
          desired: "checked",
          fingerprint: String(seen.fingerprint),
          client: first,
        }),
        setDay({
          clerk,
          commitmentId,
          dayKey: DAY_TODAY,
          desired: "checked",
          fingerprint: String(seen.fingerprint),
          client: second,
        }),
      ]);
      const results = [left.result, right.result].sort();
      expect(results).toEqual(["checked", "conflict"]);
      expect([left.reason, right.reason].sort()).toEqual(["recorded", "stale"]);
      expect(await winRows(clerk)).toBe(1);
      expect(await eventRows(clerk)).toBe(1);
    } finally {
      first.release?.();
      second.release?.();
    }

    const toggleClerk = "user_universal_toggle";
    const toggleGoal = await goal(toggleClerk);
    const created = await setDay({ clerk: toggleClerk, commitmentId: toggleGoal, dayKey: DAY_TODAY, desired: "checked" });
    const snap = await daySnapshot(toggleClerk, toggleGoal, DAY_TODAY);
    const checker = await pool.connect();
    const unchecker = await pool.connect();
    try {
      await Promise.all([
        setDay({
          clerk: toggleClerk,
          commitmentId: toggleGoal,
          dayKey: DAY_TODAY,
          desired: "checked",
          fingerprint: String(snap.fingerprint),
          client: checker,
        }),
        setDay({
          clerk: toggleClerk,
          commitmentId: toggleGoal,
          dayKey: DAY_TODAY,
          desired: "unchecked",
          fingerprint: String(snap.fingerprint),
          winId: String(created.win_id),
          expectedUpdatedAt: await updatedAt(String(created.win_id)),
          client: unchecker,
        }),
      ]);
      expect(await winRows(toggleClerk)).toBe(1);
      const negatives = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_commitment_event
         WHERE clerk_user_id = $1 AND event_type = 'user_no'`,
        [toggleClerk]
      );
      expect(negatives.rows[0]?.n).toBe(0);
    } finally {
      checker.release?.();
      unchecker.release?.();
    }

    const smsClerk = "user_universal_sms_race";
    const smsGoal = await goal(smsClerk);
    const waiting = await daySnapshot(smsClerk, smsGoal, DAY_TODAY);
    const holder = await pool.connect();
    const waiter = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT public.v2_lock_member_goal_mutation($1)`, [smsClerk]);
      const pending = setDay({
        clerk: smsClerk,
        commitmentId: smsGoal,
        dayKey: DAY_TODAY,
        desired: "checked",
        fingerprint: String(waiting.fingerprint),
        client: waiter,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const sms = await record(
        smsClerk,
        [
          winItem({
            commitment_id: smsGoal,
            occurred_at: dayWindow(DAY_TODAY).noon,
            occurrence_local_date: DAY_TODAY,
            occurred_time_known: false,
          }),
        ],
        holder
      );
      expect(sms[0]?.outcome).toBe("recorded");
      await holder.query("COMMIT");
      const body = await pending;
      expect(body).toMatchObject({ result: "conflict", reason: "stale" });
      expect(await winRows(smsClerk)).toBe(1);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release?.();
      waiter.release?.();
    }

    async function holdAndReject(sql: string, reason: string) {
      const raceClerk = `user_universal_hold_${reason}`;
      const raceGoal = await goal(raceClerk);
      const seenRace = await daySnapshot(raceClerk, raceGoal, DAY_TODAY);
      const locker = await pool.connect();
      const racer = await pool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query(`SELECT public.v2_lock_member_goal_mutation($1)`, [raceClerk]);
        const pending = setDay({
          clerk: raceClerk,
          commitmentId: raceGoal,
          dayKey: DAY_TODAY,
          desired: "checked",
          fingerprint: String(seenRace.fingerprint),
          client: racer,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        await locker.query(sql, [raceGoal]);
        await locker.query("COMMIT");
        const body = await pending;
        expect(body.result === "rejected" || body.result === "conflict").toBe(true);
        expect(await winRows(raceClerk)).toBe(0);
        return body;
      } finally {
        await locker.query("ROLLBACK").catch(() => undefined);
        locker.release?.();
        racer.release?.();
      }
    }

    const completed = await holdAndReject(
      `UPDATE public.v2_commitment SET status = 'completed' WHERE id = $1`,
      "completed"
    );
    expect(completed).toMatchObject({ result: "rejected", reason: "ineligible" });
    const cadence = await holdAndReject(
      `UPDATE public.v2_commitment SET cadence_kind = 'non_daily' WHERE id = $1`,
      "cadence"
    );
    expect(cadence).toMatchObject({ result: "conflict", reason: "stale" });
    const deletion = await holdAndReject(
      `INSERT INTO public.account_deletion_requests (clerk_user_id)
       SELECT clerk_user_id FROM public.v2_commitment WHERE id = $1`,
      "deletion"
    );
    expect(deletion).toMatchObject({ result: "rejected", reason: "account_deletion_blocked" });
  }, 30000);

  it("leaves ordinary accomplishment contracts unchanged after the specialized gate widens", async () => {
    const replyClerk = "user_universal_reply";
    const { commitmentId, reply } = await openReply(replyClerk);
    const answered = await record(replyClerk, [reply()]);
    expect(answered[0]?.outcome).toBe("recorded");
    const closed = await pool.query(
      `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [commitmentId]
    );
    expect(closed.rows[0]?.open_question_pending).toBe(false);

    const activeClerk = "user_universal_independent_active";
    const activeGoal = await goal(activeClerk);
    const independent = await record(activeClerk, [winItem({ commitment_id: activeGoal })]);
    expect(independent[0]?.outcome).toBe("recorded");

    const pausedClerk = "user_universal_independent_paused";
    const pausedGoal = await goal(pausedClerk, "paused");
    const pausedWin = await record(pausedClerk, [winItem({ commitment_id: pausedGoal })]);
    expect(pausedWin[0]?.outcome).toBe("recorded");
    const pausedStatus = await pool.query(`SELECT status FROM public.v2_commitment WHERE id = $1`, [pausedGoal]);
    expect(pausedStatus.rows[0]?.status).toBe("paused");

    const historicalClerk = "user_universal_historical";
    const historicalGoal = await goal(historicalClerk, "completed");
    const historical = await record(historicalClerk, [winItem({ commitment_id: historicalGoal })]);
    expect(historical[0]?.outcome).toBe("recorded");

    const weeklyClerk = "user_universal_weekly_partial";
    const weeklyGoal = await goal(weeklyClerk);
    await pool.query(`UPDATE public.v2_commitment SET cadence_kind = 'non_daily' WHERE id = $1`, [weeklyGoal]);
    const weekly = await record(weeklyClerk, [
      winItem({ commitment_id: weeklyGoal, kind: "partial", attribution: "independent" }),
    ]);
    expect(weekly[0]?.outcome).toBe("conflict_cadence");
    const reported = await record(weeklyClerk, [winItem({ commitment_id: weeklyGoal })]);
    expect(reported[0]?.outcome).toBe("recorded");

    const proudClerk = "user_universal_proud";
    const proud = await record(proudClerk, [winItem({ kind: "proud_moment", commitment_id: null })]);
    expect(proud[0]?.outcome).toBe("recorded");

    const blockedClerk = "user_universal_account";
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ($1)`, [blockedClerk]);
    const blocked = await record(blockedClerk, [winItem({})]);
    expect(blocked[0]?.outcome).toBe("account_deletion_blocked");
    expect(await winRows(blockedClerk)).toBe(0);
  });
});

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

  it("rejects a home-day write when the goal is no longer active under the member lock", async () => {
    const day = "2026-12-06";
    const range = localDayUtcRange(day, "America/New_York")!;
    const cases = [
      { clerk: "user_pause_race", status: "paused", deleted: false, outcome: "conflict_status" },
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
});

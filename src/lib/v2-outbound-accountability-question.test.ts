import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashSmsSnippet } from "@/lib/v2-human-visible-sms/validate-human-visible-sms";
import {
  nextProviderAcceptanceSnapshot,
  recordOutboundAccountabilityQuestion,
  scheduledQuestionGoalForAcceptedBody,
  sha256Utf8,
} from "@/lib/v2-outbound-accountability-question";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock, from: vi.fn() },
}));

const ROOT = process.cwd();
const MIGRATION = join(
  ROOT,
  "supabase/migrations/20261206180000_v2_record_outbound_accountability_question.sql"
);
const PACKAGE1 = join(ROOT, "supabase/migrations/20261209180000_v2_refine_question_authority.sql");
const LOCK_SQL = join(ROOT, "supabase/migrations/20261128120000_v2_coached_goal_foundation.sql");
const OWNER_GUARD_SQL = join(ROOT, "supabase/migrations/20261129160000_v2_inbound_member_turn.sql");
const DELETION_SQL = join(ROOT, "supabase/migrations/20261125150000_sms_tto_scheduled_generation.sql");
const databaseUrl = process.env.A3_DATABASE_URL;

type PgClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  release: () => void;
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

const GOAL = "11111111-1111-4111-8111-111111111111";
const GOAL_B = "22222222-2222-4222-8222-222222222222";
const CLERK = "user_a3";

function digest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

describe("A3 question attribution helpers", () => {
  const migration = readFileSync(MIGRATION, "utf8");

  it("adds one function and does not replace scheduled bookkeeping or the one-active indexes", () => {
    expect(migration).toContain("v2_record_outbound_accountability_question");
    expect(migration).not.toMatch(/FUNCTION public\.tto_record_scheduled_post_send_bookkeeping/i);
    expect(migration).not.toMatch(/FUNCTION public\.tto_finalize_scheduled_daily_acceptance/i);
    expect(migration).not.toContain("uq_v2_commitment_one_active_per_user");
    expect(migration).not.toContain("uq_user_accountability_season_one_active_per_user");
    expect(migration).not.toMatch(/CREATE\s+TABLE/i);
    expect(migration).not.toMatch(/CREATE\s+INDEX/i);
    expect(migration).not.toContain("sms_daily_draft_generations");
    expect(migration).toContain("extensions.digest");
    expect(migration).toContain("isfinite(v_accepted)");
    expect(migration).toContain("invalid_time_zone_displacement_value");
    expect(migration).toContain("SECURITY INVOKER");
    expect(migration).toContain("SET search_path = public");
  });

  it("treats an edit past the first 200 code units as a different body", () => {
    const original = `${"a".repeat(200)}kept`;
    const edited = `${"a".repeat(200)}changed`;
    expect(hashSmsSnippet(original)).toBe(hashSmsSnippet(edited));
    expect(sha256Utf8(original)).not.toBe(sha256Utf8(edited));
    expect(
      scheduledQuestionGoalForAcceptedBody({
        goalId: GOAL,
        machineDraftBody: original,
        fullBodySha256: sha256Utf8(original),
        acceptedBody: edited,
        activeGoalIds: [GOAL],
      })
    ).toBeNull();
    expect(
      scheduledQuestionGoalForAcceptedBody({
        goalId: GOAL,
        machineDraftBody: original,
        fullBodySha256: null,
        acceptedBody: original,
        activeGoalIds: [GOAL],
      })
    ).toBe(GOAL);
  });

  it("keeps the first acceptance time and attribution for an already accepted SID", () => {
    const first = nextProviderAcceptanceSnapshot({
      metadata: { reservation_owner_id: "owner" },
      priorMessageSid: "",
      priorSmsBody: "",
      messageSid: "SM1",
      body: "Did you walk?",
      nowIso: "2026-12-06T15:00:00.000Z",
      question: { goalId: GOAL, bodySha256: sha256Utf8("Did you walk?") },
    });
    expect(first?.metadata.acceptance_recorded_at).toBe("2026-12-06T15:00:00.000Z");
    const second = nextProviderAcceptanceSnapshot({
      metadata: first?.metadata ?? {},
      priorMessageSid: "SM1",
      priorSmsBody: "Did you walk?",
      messageSid: "SM1",
      body: "A later body",
      nowIso: "2026-12-06T16:00:00.000Z",
      question: { goalId: GOAL_B, bodySha256: sha256Utf8("A later body") },
    });
    expect(second?.smsBody).toBe("Did you walk?");
    expect(second?.metadata.acceptance_recorded_at).toBe("2026-12-06T15:00:00.000Z");
    expect(second?.metadata.question_goal_id).toBe(GOAL);
    expect(second?.metadata.question_body_sha256).toBe(sha256Utf8("Did you walk?"));
    expect(second?.metadata.final_body_sent).toBe("Did you walk?");
  });

  it("retries a transient question RPC once and does not retry a recorded outcome", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { message: "timeout" } });
    rpcMock.mockResolvedValueOnce({ data: [{ outcome: "recorded", reason: "created" }], error: null });
    const retried = await recordOutboundAccountabilityQuestion({
      clerkUserId: CLERK,
      source: "scheduled_send_event",
      sourceId: GOAL,
    });
    expect(retried).toEqual({ ok: true, outcome: "recorded", reason: "created" });
    expect(rpcMock).toHaveBeenCalledTimes(2);
    rpcMock.mockClear();
    rpcMock.mockResolvedValueOnce({ data: [{ outcome: "not_attributable", reason: "missing_acceptance" }], error: null });
    await recordOutboundAccountabilityQuestion({
      clerkUserId: CLERK,
      source: "inbound_coach_job",
      sourceId: "SMin",
    });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock.mock.calls[0]?.[0]).toBe("v2_record_outbound_accountability_question");
    expect(rpcMock.mock.calls[0]?.[1]).toEqual({
      p_clerk_user_id: CLERK,
      p_source: "inbound_coach_job",
      p_source_id: "SMin",
    });
  });

  it("points Morning, Evening, reactive, recovery, and manual paths at the new contract", () => {
    const morning = readFileSync(join(ROOT, "src/lib/morning-tto-post-send-bookkeeping.ts"), "utf8");
    const send = readFileSync(join(ROOT, "src/lib/tyler-text-overview-send.ts"), "utf8");
    const route = readFileSync(join(ROOT, "src/app/api/cron/sms-inbound-coach/route.ts"), "utf8");
    const manual = readFileSync(join(ROOT, "src/lib/admin-manual-pat-answers.ts"), "utf8");
    const evening = readFileSync(join(ROOT, "src/lib/tyler-text-overview-evening-send.ts"), "utf8");
    const reconcile = readFileSync(join(ROOT, "src/lib/operator-sms-qa-view.ts"), "utf8");
    expect(morning).toContain("omitAccountabilityQuestionOps");
    expect(morning).toContain("recordOpenQuestion: false");
    expect(morning).not.toContain("open_question_pending: true");
    expect(send).toContain("recordScheduledAccountabilityQuestionIfAttributed");
    expect(send).toContain("repairSentOccurrenceQuestion");
    expect(send).toContain("recoverUnfinalizedAcceptance");
    expect(send).toContain("recordOpenQuestion: false");
    const early = route.slice(
      route.indexOf("if (job.sent_at || job.outbound_message_sid)"),
      route.indexOf("const { data: sendClaim }")
    );
    expect(early).not.toMatch(/sent_at\s*:/);
    expect(route).toContain('.is("sent_at", null)');
    expect(route).toContain("reconcileKnownOutboundAcceptanceFromProvider");
    expect(route).not.toContain("sent_at: new Date().toISOString()");
    expect(route).toContain("recordReactiveAccountabilityQuestionIfAttributed");
    expect(reconcile).toContain("recordReactiveAccountabilityQuestionIfAttributed");
    expect(manual).toContain("recordOpenQuestion: false");
    expect(manual).not.toContain("v2_record_outbound_accountability_question");
    expect(evening).toContain("recordOpenQuestion: false");
    expect(evening).not.toContain("v2_record_outbound_accountability_question");
  });
});

describe.skipIf(!databaseUrl)("A3 isolated PostgreSQL question recording", () => {
  let pool: PgPool;

  beforeAll(async () => {
    const url = process.env.A3_DATABASE_URL;
    if (!url) throw new Error("A3_DATABASE_URL is required");
    const { Pool } = loadPg();
    pool = new Pool({ connectionString: url });
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
      CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text
      );
      CREATE TABLE IF NOT EXISTS public.sms_send_events (
        id uuid PRIMARY KEY,
        clerk_user_id text,
        day_key text,
        message_sid text,
        status text,
        metadata jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        sms_body text,
        send_slot text
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_sms_send_events_member_day_slot
        ON public.sms_send_events (clerk_user_id, day_key, send_slot);
      CREATE TABLE IF NOT EXISTS public.sms_inbound_coach_jobs (
        message_sid text PRIMARY KEY,
        clerk_user_id text,
        outbound_message_sid text,
        reply_body text,
        sent_at timestamptz,
        status text,
        accepted_coaching_decision jsonb
      );
      CREATE TABLE IF NOT EXISTS public.v2_commitment (
        id uuid PRIMARY KEY,
        clerk_user_id text,
        status text,
        member_deleted_at timestamptz
      );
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
      CREATE TABLE IF NOT EXISTS public.v2_commitment_sms_thread_memory (
        commitment_id uuid PRIMARY KEY,
        clerk_user_id text,
        projection_version integer NOT NULL DEFAULT 1,
        open_question_text text,
        open_question_pending boolean NOT NULL DEFAULT false,
        open_question_asked_at timestamptz,
        open_question_source_message_sid text,
        open_question_expected_answer_type text,
        open_question_answer_text text,
        open_question_answered_at timestamptz,
        last_5_coach_questions jsonb NOT NULL DEFAULT '[]'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    // This fixture allows two active goals. It does not install production's
    // partial one-active indexes.
    const indexes = await pool.query(`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'uq_v2_commitment_one_active_per_user',
          'uq_user_accountability_season_one_active_per_user'
        )
    `);
    expect(indexes.rows).toEqual([]);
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
    const checksums = await pool.query(`
      SELECT md5(pg_get_functiondef('public.v2_lock_member_goal_mutation(text)'::regprocedure)) AS lock_md5,
             md5(pg_get_functiondef('public.sms_account_deletion_member_blocked(text)'::regprocedure)) AS deletion_md5
    `);
    expect(checksums.rows[0]).toEqual({
      lock_md5: "70b4be8f77224b7ea7cbb192b8b7f3d4",
      deletion_md5: "4bdd98eefbe4efd4fd822b1e63372d71",
    });
    await pool.query(readFileSync(MIGRATION, "utf8"));
    await pool.query(
      extractDollarFunction(
        readFileSync(PACKAGE1, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_record_outbound_accountability_question("
      )
    );
    const shape = await pool.query(`
      SELECT p.prosecdef,
             p.proconfig,
             r.rolname AS owner
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'public'
        AND p.proname = 'v2_record_outbound_accountability_question'
    `);
    expect(shape.rows[0]?.prosecdef).toBe(false);
    expect(shape.rows[0]?.proconfig).toContain("search_path=public");
    expect(shape.rows[0]?.owner).toBe("postgres");
    const grants = await pool.query(`
      SELECT has_function_privilege('service_role', 'public.v2_record_outbound_accountability_question(text,text,text)', 'execute') AS service_role,
             has_function_privilege('anon', 'public.v2_record_outbound_accountability_question(text,text,text)', 'execute') AS anon,
             has_function_privilege('authenticated', 'public.v2_record_outbound_accountability_question(text,text,text)', 'execute') AS authenticated
    `);
    expect(grants.rows[0]).toEqual({ service_role: true, anon: false, authenticated: false });
    await pool.query(`
      ALTER TABLE public.sms_inbound_coach_jobs
        ADD COLUMN IF NOT EXISTS member_turn_token uuid,
        ADD COLUMN IF NOT EXISTS member_turn_lease_until timestamptz,
        ADD COLUMN IF NOT EXISTS updated_at timestamptz,
        ADD COLUMN IF NOT EXISTS last_error text,
        ADD COLUMN IF NOT EXISTS reply_body text
    `);
    await pool.query(
      extractDollarFunction(
        readFileSync(OWNER_GUARD_SQL, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_inbound_job_owner_guard()"
      )
    );
    await pool.query(`
      DROP TRIGGER IF EXISTS sms_inbound_coach_jobs_owner_guard ON public.sms_inbound_coach_jobs;
      CREATE TRIGGER sms_inbound_coach_jobs_owner_guard
        BEFORE UPDATE ON public.sms_inbound_coach_jobs
        FOR EACH ROW
        EXECUTE FUNCTION public.v2_inbound_job_owner_guard()
    `);
    const guard = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_inbound_job_owner_guard()'::regprocedure)) AS guard_md5`
    );
    expect(guard.rows[0]?.guard_md5).toBe("3c2e9377416b5985dccfac9882ddb51c");
  }, 120000);

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query(`
      TRUNCATE public.v2_commitment_sms_thread_memory, public.v2_commitment_event,
        public.v2_commitment, public.sms_send_events, public.sms_inbound_coach_jobs,
        public.account_deletion_requests
    `);
  });

  async function goal(id: string, status = "active", deleted: string | null = null) {
    await pool.query(
      `INSERT INTO public.v2_commitment (id, clerk_user_id, status, member_deleted_at)
       VALUES ($1, $2, $3, $4)`,
      [id, CLERK, status, deleted]
    );
  }

  async function event(args: {
    goalId?: string;
    type: string;
    at: string;
    source?: string;
    payload?: Record<string, unknown>;
  }) {
    await pool.query(
      `INSERT INTO public.v2_commitment_event
         (commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        args.goalId ?? GOAL,
        CLERK,
        args.type,
        args.at,
        args.source ?? "test",
        JSON.stringify(args.payload ?? {}),
        randomUUID(),
      ]
    );
  }

  async function send(args: {
    body: string;
    sid?: string;
    at?: string;
    goalId?: string | null;
    digest?: string | null;
    status?: string;
    day?: string;
    slot?: string;
  }): Promise<string> {
    const id = randomUUID();
    const body = args.body;
    const metadata: Record<string, unknown> = {
      sent_at: "2099-01-01T00:00:00.000Z",
      final_body_sent: body,
    };
    if (args.at !== null) metadata.acceptance_recorded_at = args.at ?? "2026-12-06T15:00:00.000Z";
    if (args.goalId !== null) metadata.question_goal_id = args.goalId === undefined ? GOAL : args.goalId;
    if (args.digest !== null) metadata.question_body_sha256 = args.digest === undefined ? digest(body) : args.digest;
    await pool.query(
      `INSERT INTO public.sms_send_events
         (id, clerk_user_id, day_key, message_sid, status, metadata, sms_body, send_slot)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        id,
        CLERK,
        args.day ?? "2026-12-06",
        args.sid ?? "SMout",
        args.status ?? "sent",
        JSON.stringify(metadata),
        body,
        args.slot ?? "morning",
      ]
    );
    return id;
  }

  async function job(args: {
    inboundSid?: string;
    outboundSid?: string | null;
    body?: string;
    decisionBody?: string | null;
    goalId?: string | null;
    sentAt?: string | null;
    status?: string;
  }) {
    const body = args.body ?? "Did you walk?";
    const decision =
      args.decisionBody === null
        ? {}
        : {
            outbound_reply: {
              body: args.decisionBody ?? body,
              question_goal_id: args.goalId === undefined ? GOAL : args.goalId,
            },
          };
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs
         (message_sid, clerk_user_id, outbound_message_sid, reply_body, sent_at, status, accepted_coaching_decision)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        args.inboundSid ?? "SMin",
        CLERK,
        args.outboundSid === undefined ? "SMout" : args.outboundSid,
        body,
        args.sentAt === undefined ? "2026-12-06T15:00:00.000Z" : args.sentAt,
        args.status ?? "sent",
        JSON.stringify(decision),
      ]
    );
  }

  async function record(source: string, sourceId: string) {
    const result = await pool.query(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, $2, $3)`,
      [CLERK, source, sourceId]
    );
    return result.rows[0] as { outcome: string; reason: string };
  }

  async function memory(goalId = GOAL) {
    const result = await pool.query(
      `SELECT open_question_text, open_question_pending, open_question_asked_at,
              open_question_source_message_sid, open_question_expected_answer_type,
              open_question_answer_text, open_question_answered_at, last_5_coach_questions
       FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [goalId]
    );
    return result.rows[0] ?? null;
  }

  it("creates the question from the accepted body and keeps that asked-at on a repeated SID", async () => {
    await goal(GOAL);
    const id = await send({ body: "Did you walk café 🎯 today?", sid: "SMfirst" });
    expect(await record("scheduled_send_event", id)).toMatchObject({ outcome: "recorded", reason: "created" });
    const first = await memory();
    expect(first?.open_question_text).toBe("Did you walk café 🎯 today?");
    expect(first?.open_question_pending).toBe(true);
    expect(new Date(String(first?.open_question_asked_at)).toISOString()).toBe("2026-12-06T15:00:00.000Z");
    expect(first?.open_question_source_message_sid).toBe("SMfirst");
    expect(first?.open_question_expected_answer_type).toBeNull();
    await pool.query(
      `UPDATE public.sms_send_events SET metadata = metadata || '{"sent_at":"2099-02-02T00:00:00.000Z"}'::jsonb WHERE id = $1`,
      [id]
    );
    expect(await record("scheduled_send_event", id)).toMatchObject({ outcome: "already_recorded", reason: "same_sid" });
    const second = await memory();
    expect(second?.open_question_asked_at).toEqual(first?.open_question_asked_at);
    expect(second?.open_question_pending).toBe(true);
  });

  it("does not reopen a SID after an answer or a lifecycle clear", async () => {
    await goal(GOAL);
    const id = await send({ body: "Did you walk?" });
    await record("scheduled_send_event", id);
    await pool.query(
      `UPDATE public.v2_commitment_sms_thread_memory
       SET open_question_pending = false,
           open_question_answer_text = 'Yes',
           open_question_answered_at = '2026-12-06T16:00:00.000Z',
           open_question_expected_answer_type = 'free_text'
       WHERE commitment_id = $1`,
      [GOAL]
    );
    expect(await record("scheduled_send_event", id)).toMatchObject({ outcome: "already_recorded" });
    const answered = await memory();
    expect(answered?.open_question_pending).toBe(false);
    expect(answered?.open_question_answer_text).toBe("Yes");
    expect(answered?.open_question_expected_answer_type).toBe("free_text");

    await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
    await record("scheduled_send_event", id);
    await pool.query(
      `UPDATE public.v2_commitment_sms_thread_memory
       SET open_question_pending = false, open_question_answer_text = NULL
       WHERE commitment_id = $1`,
      [GOAL]
    );
    await event({ type: "goal_paused", at: "2026-12-06T15:00:00.000Z" });
    expect(await record("scheduled_send_event", id)).toMatchObject({ outcome: "already_recorded" });
    expect((await memory())?.open_question_pending).toBe(false);
  });

  it("does not restore a historical answered SID over a newer question", async () => {
    await goal(GOAL);
    const older = await send({ body: "Old question?", sid: "SMold", at: "2026-12-06T14:00:00.000Z", day: "2026-12-05" });
    const newer = await send({
      body: "New question?",
      sid: "SMnew",
      at: "2026-12-06T18:00:00.000Z",
      day: "2026-12-06",
    });
    await record("scheduled_send_event", newer);
    await event({
      type: "user_yes",
      at: "2026-12-06T15:00:00.000Z",
      source: "v2_accomplishment",
      payload: {
        attribution: "accountability_reply",
        question_source_message_sid: "SMold",
        question_asked_at: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(await record("scheduled_send_event", older)).toMatchObject({
      outcome: "left_in_place",
      reason: "accomplishment_closed",
    });
    const row = await memory();
    expect(row?.open_question_source_message_sid).toBe("SMnew");
    expect(row?.open_question_pending).toBe(true);
  });

  it("keeps a newer question and an equal-timestamp question", async () => {
    await goal(GOAL);
    const newer = await send({ body: "Newer?", sid: "SMnew", at: "2026-12-06T18:00:00.000Z", day: "2026-12-07" });
    await record("scheduled_send_event", newer);
    const older = await send({ body: "Older?", sid: "SMold", at: "2026-12-06T12:00:00.000Z", day: "2026-12-05" });
    expect(await record("scheduled_send_event", older)).toMatchObject({ outcome: "left_in_place", reason: "not_newer" });
    const equal = await send({ body: "Equal?", sid: "SMeq", at: "2026-12-06T18:00:00.000Z", day: "2026-12-04" });
    expect(await record("scheduled_send_event", equal)).toMatchObject({ outcome: "left_in_place", reason: "not_newer" });
    expect((await memory())?.open_question_source_message_sid).toBe("SMnew");
  });

  it("records an independent question for each goal in this fixture", async () => {
    await goal(GOAL);
    await goal(GOAL_B);
    const first = await send({ body: "Goal one?", sid: "SMa", goalId: GOAL, day: "2026-12-01" });
    const second = await send({ body: "Goal two?", sid: "SMb", goalId: GOAL_B, day: "2026-12-02" });
    expect((await record("scheduled_send_event", first)).outcome).toBe("recorded");
    expect((await record("scheduled_send_event", second)).outcome).toBe("recorded");
    expect((await memory(GOAL))?.open_question_text).toBe("Goal one?");
    expect((await memory(GOAL_B))?.open_question_text).toBe("Goal two?");
    expect((await memory(GOAL))?.open_question_pending).toBe(true);
    expect((await memory(GOAL_B))?.open_question_pending).toBe(true);
  });

  it("rejects the wrong member, a bad goal, a missing SID, a missing time, and malformed evidence", async () => {
    await goal(GOAL);
    const id = await send({ body: "Did you walk?" });
    const wrongMember = await pool.query(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, $2, $3)`,
      ["someone_else", "scheduled_send_event", id]
    );
    expect(wrongMember.rows[0]?.outcome).toBe("not_attributable");
    expect(await record("scheduled_send_event", randomUUID())).toMatchObject({ outcome: "not_attributable" });
    expect(await record("scheduled_send_event", "not-a-uuid")).toMatchObject({ outcome: "invalid" });
    expect(await record("other", id)).toMatchObject({ outcome: "invalid" });
    const missingSid = await send({ body: "No sid", sid: "", day: "2026-12-03" });
    expect(await record("scheduled_send_event", missingSid)).toMatchObject({ outcome: "not_attributable" });
    const missingTime = await send({ body: "No time", at: null as unknown as string, day: "2026-12-08", sid: "SMtime" });
    await pool.query(
      `UPDATE public.sms_send_events SET metadata = metadata - 'acceptance_recorded_at' WHERE id = $1`,
      [missingTime]
    );
    expect(await record("scheduled_send_event", missingTime)).toMatchObject({
      outcome: "not_attributable",
      reason: "missing_acceptance_time",
    });
    const badDigest = await send({
      body: "Bad digest",
      digest: "00",
      day: "2026-12-09",
      sid: "SMbad",
    });
    expect(await record("scheduled_send_event", badDigest)).toMatchObject({
      outcome: "not_attributable",
      reason: "body_digest_mismatch",
    });
    const wrongGoal = await send({
      body: "Wrong goal",
      goalId: "33333333-3333-4333-8333-333333333333",
      day: "2026-12-10",
      sid: "SMwrong",
    });
    expect(await record("scheduled_send_event", wrongGoal)).toMatchObject({ outcome: "goal_not_active" });
    expect(await memory()).toBeNull();
  });

  it("does not create a question for an uncertain send or an edited body, and does not clear an existing question", async () => {
    await goal(GOAL);
    const existing = await send({ body: "Keep this?", sid: "SMkeep" });
    await record("scheduled_send_event", existing);
    const uncertain = await send({
      body: "Maybe?",
      status: "provider_uncertain",
      sid: "SMmaybe",
      day: "2026-12-11",
    });
    expect(await record("scheduled_send_event", uncertain)).toMatchObject({ outcome: "not_attributable" });
    const edited = `${"a".repeat(200)}changed`;
    const original = `${"a".repeat(200)}kept`;
    const editedId = await send({
      body: edited,
      digest: digest(original),
      sid: "SMedit",
      day: "2026-12-12",
    });
    expect(await record("scheduled_send_event", editedId)).toMatchObject({
      outcome: "not_attributable",
      reason: "body_digest_mismatch",
    });
    const unattributed = await send({
      body: "No goal attached",
      goalId: null,
      digest: null,
      sid: "SMnone",
      day: "2026-12-13",
    });
    await pool.query(
      `UPDATE public.sms_send_events
       SET metadata = metadata - 'question_goal_id' - 'question_body_sha256'
       WHERE id = $1`,
      [unattributed]
    );
    expect(await record("scheduled_send_event", unattributed)).toMatchObject({ outcome: "not_attributable" });
    const row = await memory();
    expect(row?.open_question_source_message_sid).toBe("SMkeep");
    expect(row?.open_question_pending).toBe(true);
  });

  it("blocks replacement, pause, completion, deletion, and reactivation, and keeps a refinement", async () => {
    await goal(GOAL);
    const incoming = await send({ body: "Before replace?", at: "2026-12-06T15:00:00.000Z" });
    await event({ type: "goal_replaced", at: "2026-12-06T15:00:00.000Z" });
    expect(await record("scheduled_send_event", incoming)).toMatchObject({
      outcome: "left_in_place",
      reason: "goal_lifecycle",
    });
    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await pool.query(`UPDATE public.v2_commitment SET status = 'superseded' WHERE id = $1`, [GOAL]);
    const outgoing = await send({ body: "Outgoing?", day: "2026-12-14", sid: "SMout2" });
    expect(await record("scheduled_send_event", outgoing)).toMatchObject({ outcome: "goal_not_active" });

    await pool.query(`UPDATE public.v2_commitment SET status = 'paused' WHERE id = $1`, [GOAL]);
    expect(await record("scheduled_send_event", outgoing)).toMatchObject({ outcome: "goal_not_active" });
    await pool.query(`UPDATE public.v2_commitment SET status = 'completed' WHERE id = $1`, [GOAL]);
    expect(await record("scheduled_send_event", outgoing)).toMatchObject({ outcome: "goal_not_active" });
    await pool.query(
      `UPDATE public.v2_commitment SET status = 'active', member_deleted_at = now() WHERE id = $1`,
      [GOAL]
    );
    expect(await record("scheduled_send_event", outgoing)).toMatchObject({ outcome: "goal_not_active" });
    expect(await memory()).toBeNull();

    await pool.query(`UPDATE public.v2_commitment SET member_deleted_at = NULL WHERE id = $1`, [GOAL]);
    await event({ type: "goal_reactivated", at: "2026-12-06T16:00:00.000Z" });
    expect(await record("scheduled_send_event", outgoing)).toMatchObject({
      outcome: "left_in_place",
      reason: "goal_lifecycle",
    });
    const after = await send({
      body: "After reactivation?",
      at: "2026-12-06T17:00:00.000Z",
      day: "2026-12-15",
      sid: "SMafter",
    });
    expect((await record("scheduled_send_event", after)).outcome).toBe("recorded");
    await event({ type: "goal_refined", at: "2026-12-06T18:00:00.000Z" });
    const refined = await send({
      body: "After refinement?",
      at: "2026-12-06T19:00:00.000Z",
      day: "2026-12-16",
      sid: "SMrefine",
    });
    expect((await record("scheduled_send_event", refined)).outcome).toBe("recorded");
    expect((await memory())?.open_question_text).toBe("After refinement?");
  });

  it("blocks an unchanged pause and a legacy activation without blocking a refresh event", async () => {
    await goal(GOAL);
    await event({
      type: "goal_operation_unchanged",
      at: "2026-12-06T15:00:00.000Z",
      payload: { operation: "pause" },
    });
    const paused = await send({ body: "Still paused?" });
    expect(await record("scheduled_send_event", paused)).toMatchObject({ reason: "goal_lifecycle" });
    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await event({ type: "activated", at: "2026-12-06T15:00:00.000Z", source: "guided_resolution_v2" });
    expect(await record("scheduled_send_event", paused)).toMatchObject({ reason: "goal_lifecycle" });
    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await event({ type: "coaching_refresh_prompted", at: "2026-12-06T18:00:00.000Z" });
    expect((await record("scheduled_send_event", paused)).outcome).toBe("recorded");
  });

  it("matches the JavaScript SHA-256 digest, including Unicode", async () => {
    const samples = ["Did you walk?", "café 🎯", `${"a".repeat(200)}tail`];
    for (const sample of samples) {
      const sql = await pool.query(
        `SELECT encode(extensions.digest(convert_to($1, 'UTF8'), 'sha256'), 'hex') AS digest`,
        [sample]
      );
      expect(sql.rows[0]?.digest).toBe(digest(sample));
    }
  });

  it("creates a missing thread row and preserves phrase history on a replacement", async () => {
    await goal(GOAL);
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory
         (commitment_id, clerk_user_id, last_5_coach_questions, open_question_pending)
       VALUES ($1, $2, '["keep"]'::jsonb, false)`,
      [GOAL, CLERK]
    );
    const id = await send({ body: "Phrase stays?" });
    expect(await record("scheduled_send_event", id)).toMatchObject({ outcome: "recorded", reason: "replaced" });
    const row = await memory();
    expect(row?.last_5_coach_questions).toEqual(["keep"]);
    expect(row?.open_question_pending).toBe(true);
  });

  it("does not reopen while an answer compare-and-set holds the thread row", async () => {
    await goal(GOAL);
    const id = await send({ body: "Race?" });
    await record("scheduled_send_event", id);
    const asked = (await memory())?.open_question_asked_at;
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN");
      await a.query(`SELECT * FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1 FOR UPDATE`, [GOAL]);
      const racing = b.query(
        `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, $2, $3)`,
        [CLERK, "scheduled_send_event", id]
      );
      await a.query(
        `UPDATE public.v2_commitment_sms_thread_memory
         SET open_question_pending = false,
             open_question_answer_text = 'Yes',
             open_question_answered_at = '2026-12-06T16:00:00.000Z'
         WHERE commitment_id = $1
           AND clerk_user_id = $2
           AND open_question_pending = true
           AND open_question_source_message_sid = 'SMout'
           AND open_question_asked_at = $3`,
        [GOAL, CLERK, asked]
      );
      await a.query("COMMIT");
      const raced = await racing;
      expect(raced.rows[0]?.outcome).toBe("already_recorded");
      const row = await memory();
      expect(row?.open_question_pending).toBe(false);
      expect(row?.open_question_answer_text).toBe("Yes");
    } finally {
      a.release();
      b.release();
    }
  });

  it("blocks a member who is being deleted and records a reactive question only from matching acceptance", async () => {
    await goal(GOAL);
    const id = await send({ body: "Deleted member?" });
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ($1)`, [CLERK]);
    expect(await record("scheduled_send_event", id)).toMatchObject({ outcome: "account_deletion_blocked" });
    expect(await memory()).toBeNull();
    await pool.query(`DELETE FROM public.account_deletion_requests`);

    await job({});
    expect(await record("inbound_coach_job", "SMin")).toMatchObject({ outcome: "recorded", reason: "created" });
    expect((await memory())?.open_question_source_message_sid).toBe("SMout");
    await pool.query(`UPDATE public.sms_inbound_coach_jobs SET sent_at = '2026-12-06T18:00:00.000Z' WHERE message_sid = 'SMin'`);
    expect(await record("inbound_coach_job", "SMin")).toMatchObject({ outcome: "already_recorded" });
    expect(new Date(String((await memory())?.open_question_asked_at)).toISOString()).toBe(
      "2026-12-06T15:00:00.000Z"
    );

    await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
    await pool.query(`UPDATE public.sms_inbound_coach_jobs SET status = 'provider_uncertain' WHERE message_sid = 'SMin'`);
    expect(await record("inbound_coach_job", "SMin")).toMatchObject({ outcome: "not_attributable" });
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET status = 'sent', reply_body = 'Rewritten by hygiene'
       WHERE message_sid = 'SMin'`
    );
    expect(await record("inbound_coach_job", "SMin")).toMatchObject({ outcome: "not_attributable" });
    expect(await memory()).toBeNull();
  });

  it("rejects non-finite and displaced acceptance timestamps without writing a question", async () => {
    await goal(GOAL);
    const kept = await send({ body: "Keep the real question?", sid: "SMkeepfinite" });
    await record("scheduled_send_event", kept);
    const infinite = await send({
      body: "Infinite?",
      at: "infinity",
      sid: "SMinf",
      day: "2026-12-20",
    });
    expect(await record("scheduled_send_event", infinite)).toMatchObject({
      outcome: "not_attributable",
      reason: "malformed_acceptance_time",
    });
    const negative = await send({
      body: "Negative infinite?",
      at: "-infinity",
      sid: "SMneginf",
      day: "2026-12-21",
    });
    expect(await record("scheduled_send_event", negative)).toMatchObject({
      outcome: "not_attributable",
      reason: "malformed_acceptance_time",
    });
    const badZone = await send({
      body: "Bad zone?",
      at: "2026-12-06T15:00:00+99:00",
      sid: "SMzone",
      day: "2026-12-22",
    });
    expect(await record("scheduled_send_event", badZone)).toMatchObject({
      outcome: "not_attributable",
      reason: "malformed_acceptance_time",
    });
    await job({ inboundSid: "SMinfjob", outboundSid: "SMoutinf", sentAt: "infinity" });
    expect(await record("inbound_coach_job", "SMinfjob")).toMatchObject({
      outcome: "not_attributable",
      reason: "malformed_acceptance_time",
    });
    expect((await memory())?.open_question_source_message_sid).toBe("SMkeepfinite");
    expect((await memory())?.open_question_pending).toBe(true);
  });

  it("keeps the production owner guard from blocking a verified finalization", async () => {
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs
         (message_sid, clerk_user_id, outbound_message_sid, status, sent_at,
          member_turn_token, member_turn_lease_until)
       VALUES ('SMguard', $1, 'SMoutguard', 'reply_ready', NULL, $2, now() - interval '1 hour')`,
      [CLERK, randomUUID()]
    );
    const finalized = await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET status = 'sent', sent_at = '2026-12-06T15:00:00.000Z', last_error = NULL
       WHERE message_sid = 'SMguard'
         AND clerk_user_id = $1
         AND outbound_message_sid = 'SMoutguard'
         AND sent_at IS NULL
       RETURNING sent_at`,
      [CLERK]
    );
    expect(finalized.rows).toHaveLength(1);
    const blocked = await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET member_turn_token = $1::uuid
       WHERE message_sid = 'SMguard'
       RETURNING member_turn_token`,
      [randomUUID()]
    );
    expect(blocked.rows).toHaveLength(0);
  });

  it("does not overwrite a pending question whose asked-at is unknown", async () => {
    await goal(GOAL);
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory
         (commitment_id, clerk_user_id, open_question_pending, open_question_text, open_question_source_message_sid)
       VALUES ($1, $2, true, 'Unknown time', 'SMold')`,
      [GOAL, CLERK]
    );
    const id = await send({ body: "Guess?", sid: "SMguess" });
    expect(await record("scheduled_send_event", id)).toMatchObject({
      outcome: "left_in_place",
      reason: "unknown_asked_at",
    });
    expect((await memory())?.open_question_text).toBe("Unknown time");
  });

  it("rejects late binding after a real refinement and keeps title-only, whitespace, and newer questions", async () => {
    await goal(GOAL);
    await goal(GOAL_B);
    const same = {
      previous_behavior_statement: "Walk 20 minutes",
      behavior_statement: "Walk 20 minutes",
      previous_cadence_kind: "daily",
      applied_cadence_kind: "daily",
      previous_title: "Walk",
      applied_title: "Morning walk",
    };
    const accepted = "2026-12-06T15:00:00.000Z";
    await event({ type: "goal_refined", at: accepted, payload: same });
    const titleOnly = await send({ body: "After a title change?", at: accepted, sid: "SMtitle" });
    expect(await record("scheduled_send_event", titleOnly)).toMatchObject({ outcome: "recorded" });

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
    await event({
      type: "goal_refined",
      at: accepted,
      payload: {
        ...same,
        previous_behavior_statement: "Walk  20 minutes",
        behavior_statement: "Walk 20 minutes",
        applied_title: "Walk",
      },
    });
    const whitespace = await send({
      body: "After whitespace?",
      at: accepted,
      sid: "SMspace",
      day: "2026-12-17",
    });
    expect(await record("scheduled_send_event", whitespace)).toMatchObject({ outcome: "recorded" });

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
    await event({
      type: "goal_refined",
      at: accepted,
      payload: {
        ...same,
        behavior_statement: "Walk 30 minutes",
      },
    });
    const action = await send({
      body: "After the action changed?",
      at: accepted,
      sid: "SMaction",
      day: "2026-12-18",
    });
    expect(await record("scheduled_send_event", action)).toMatchObject({
      outcome: "left_in_place",
      reason: "goal_lifecycle",
    });

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await event({
      type: "goal_refined",
      at: accepted,
      payload: {
        ...same,
        applied_cadence_kind: "non_daily",
      },
    });
    const cadence = await send({
      body: "After the cadence changed?",
      at: accepted,
      sid: "SMcadence",
      day: "2026-12-19",
    });
    expect(await record("scheduled_send_event", cadence)).toMatchObject({
      outcome: "left_in_place",
      reason: "goal_lifecycle",
    });

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await event({ type: "goal_refined", at: accepted, payload: {} });
    const malformed = await send({
      body: "After a malformed refinement?",
      at: accepted,
      sid: "SMbad",
      day: "2026-12-20",
    });
    expect(await record("scheduled_send_event", malformed)).toMatchObject({
      outcome: "left_in_place",
      reason: "goal_lifecycle",
    });

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await event({
      type: "goal_refined",
      at: accepted,
      payload: {
        behavior_statement: "Walk 30 minutes",
        previous_behavior_statement: "Walk 20 minutes",
        previous_cadence_kind: "daily",
      },
    });
    const missingCadence = await send({
      body: "After a partial payload?",
      at: accepted,
      sid: "SMpartial",
      day: "2026-12-21",
    });
    expect(await record("scheduled_send_event", missingCadence)).toMatchObject({
      reason: "goal_lifecycle",
    });

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await event({
      type: "goal_refinement_unchanged",
      at: accepted,
      payload: {
        ...same,
        behavior_statement: "Walk 30 minutes",
      },
    });
    const unchanged = await send({
      body: "After an unchanged receipt?",
      at: accepted,
      sid: "SMunchanged",
      day: "2026-12-22",
    });
    expect(await record("scheduled_send_event", unchanged)).toMatchObject({ outcome: "recorded" });

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
    await event({
      type: "goal_refined",
      at: "2026-12-06T14:00:00.000Z",
      payload: { ...same, behavior_statement: "Walk 30 minutes" },
    });
    const newer = await send({
      body: "A question from after the refinement?",
      at: "2026-12-06T16:00:00.000Z",
      sid: "SMnewer",
      day: "2026-12-23",
    });
    expect(await record("scheduled_send_event", newer)).toMatchObject({ outcome: "recorded" });
    expect(await record("scheduled_send_event", newer)).toMatchObject({
      outcome: "already_recorded",
      reason: "same_sid",
    });

    await pool.query(
      `UPDATE public.v2_commitment_sms_thread_memory
       SET open_question_pending = false, open_question_answer_text = 'Yes', open_question_answered_at = now()
       WHERE commitment_id = $1`,
      [GOAL]
    );
    expect(await record("scheduled_send_event", newer)).toMatchObject({
      outcome: "already_recorded",
      reason: "same_sid",
    });
    expect((await memory())?.open_question_pending).toBe(false);

    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await event({
      goalId: GOAL_B,
      type: "goal_refined",
      at: accepted,
      payload: { ...same, behavior_statement: "Practice piano" },
    });
    await event({ type: "goal_paused", at: accepted });
    const paused = await send({
      body: "After a pause?",
      at: accepted,
      sid: "SMpaused",
      day: "2026-12-24",
    });
    expect(await record("scheduled_send_event", paused)).toMatchObject({ reason: "goal_lifecycle" });
  });

  it("fails closed unless a refinement event proves a nonempty unchanged action and a valid cadence", async () => {
    await goal(GOAL);
    const accepted = "2026-12-06T15:00:00.000Z";
    const valid = {
      previous_behavior_statement: "Walk 20 minutes",
      behavior_statement: "Walk 20 minutes",
      previous_cadence_kind: "daily",
      applied_cadence_kind: "daily",
    };
    const logic = await pool.query(
      `SELECT
         (NULL::boolean) IS NOT TRUE AS null_blocks,
         (
           jsonb_typeof(NULL::jsonb) = 'object'
           AND jsonb_typeof(NULL::jsonb->'behavior_statement') = 'string'
         ) IS NOT TRUE AS null_payload_blocks,
         (jsonb_typeof('null'::jsonb) = 'object') IS NOT TRUE AS json_null_blocks`
    );
    expect(logic.rows[0]).toEqual({
      null_blocks: true,
      null_payload_blocks: true,
      json_null_blocks: true,
    });

    let day = 30;
    async function bind(body: string): Promise<{ outcome: string; reason: string }> {
      day += 1;
      const id = await send({
        body,
        at: accepted,
        sid: `SMmalformed${day}`,
        day: `2026-12-${String(day).padStart(2, "0")}`,
      });
      return record("scheduled_send_event", id);
    }
    async function replaceEvent(payloadSql: string) {
      await pool.query(`DELETE FROM public.v2_commitment_event`);
      await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
      await pool.query(
        `INSERT INTO public.v2_commitment_event
           (commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key)
         VALUES ($1, $2, 'goal_refined', $3, 'test', ${payloadSql}, $4)`,
        [GOAL, CLERK, accepted, randomUUID()]
      );
    }

    await event({ type: "goal_refined", at: accepted, payload: valid });
    expect(await bind("Valid unchanged action and cadence")).toMatchObject({ outcome: "recorded" });

    const blocked: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: "missing previous action", payload: { ...valid, previous_behavior_statement: undefined } },
      { label: "missing resulting action", payload: { ...valid, behavior_statement: undefined } },
      { label: "missing previous cadence", payload: { ...valid, previous_cadence_kind: undefined } },
      { label: "missing resulting cadence", payload: { ...valid, applied_cadence_kind: undefined } },
      { label: "json null action", payload: { ...valid, behavior_statement: null } },
      { label: "non-string action", payload: { ...valid, behavior_statement: ["Walk 20 minutes"] } },
      { label: "empty action", payload: { ...valid, behavior_statement: "" } },
      {
        label: "whitespace-only action",
        payload: { ...valid, previous_behavior_statement: "   ", behavior_statement: " \n " },
      },
      { label: "json null cadence", payload: { ...valid, applied_cadence_kind: null } },
      { label: "non-string cadence", payload: { ...valid, previous_cadence_kind: { kind: "daily" } } },
      {
        label: "identical invalid cadence strings",
        payload: { ...valid, previous_cadence_kind: "weekly", applied_cadence_kind: "weekly" },
      },
      {
        label: "identical malformed cadence numbers",
        payload: { ...valid, previous_cadence_kind: 1, applied_cadence_kind: 1 },
      },
    ];
    for (const item of blocked) {
      const payload = Object.fromEntries(
        Object.entries(item.payload).filter((entry) => entry[1] !== undefined)
      );
      await pool.query(`DELETE FROM public.v2_commitment_event`);
      await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
      await event({ type: "goal_refined", at: accepted, payload });
      expect(await bind(item.label), item.label).toMatchObject({
        outcome: "left_in_place",
        reason: "goal_lifecycle",
      });
    }

    await replaceEvent(`'null'::jsonb`);
    expect(await bind("JSON null payload")).toMatchObject({ reason: "goal_lifecycle" });
    await replaceEvent(`'[]'::jsonb`);
    expect(await bind("JSON array payload")).toMatchObject({ reason: "goal_lifecycle" });
    await pool.query(`DELETE FROM public.v2_commitment_event`);
    await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory`);
    await pool.query(
      `INSERT INTO public.v2_commitment_event
         (commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key)
       VALUES ($1, $2, 'goal_refined', $3, 'test', NULL, $4)`,
      [GOAL, CLERK, accepted, randomUUID()]
    );
    expect(await bind("SQL null payload, permitted only by this fixture")).toMatchObject({
      reason: "goal_lifecycle",
    });
  });
});

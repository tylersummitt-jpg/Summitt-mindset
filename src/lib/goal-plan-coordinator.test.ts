import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildGoalPlanAuthorization,
  type GoalPlanAuthorization,
  type GoalPlanOperationInput,
} from "@/lib/goal-plan-contract";
import {
  acceptInterpretedGoalAuthority,
  buildGoalPlanFromSemantic,
  decisionFromInterpretedAuthority,
  goalPlanBodySha256,
  trustedDeletionQuestionBody,
  type GoalPlanHeld,
} from "@/lib/goal-plan-from-semantic";
import { mapGoalPlanExecutionResult } from "@/lib/sol-goal-change-confirmation-guard";
import {
  parseSolGoalChangeSemanticResult,
  type SolGoalChangeSemanticInput,
} from "@/lib/sol-goal-change-semantic";

const databaseUrl = process.env.PKG2_DATABASE_URL;

type QueryRows = { rows: Array<Record<string, any>>; rowCount: number | null };

function parseSemantic(
  raw: unknown,
  input: Partial<SolGoalChangeSemanticInput> &
    Pick<SolGoalChangeSemanticInput, "canonical_saved_behavior_statement" | "latest_inbound_text">
) {
  return parseSolGoalChangeSemanticResult(raw, {
    effective_coaching_ask: null,
    authoritative_pending: null,
    authoritative_active_overlay: null,
    recent_exact_thread: [],
    planned_interruption_known: false,
    remembered_plans: [],
    timezone: null,
    local_daypart: null,
    local_calendar: null,
    ...input,
  });
}
type PgClient = {
  query: (sql: string, params?: unknown[]) => Promise<QueryRows>;
  release: () => void;
};
type PgPool = {
  query: (sql: string, params?: unknown[]) => Promise<QueryRows>;
  connect: () => Promise<PgClient>;
  end: () => Promise<void>;
};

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

type Result = {
  ok: boolean;
  outcome: string;
  reason: string | null;
  receipt: {
    plan_id: string;
    operations: Array<Record<string, unknown>>;
    execution_order?: string[];
    event_producing_op_ids?: string[];
    transaction_id?: string | null;
    decision_revision?: number;
    event_group_size?: number;
    roster_after?: string[];
  } | null;
  evidence?: string | null;
  event_group?: { group_size?: number; complete?: boolean; operations?: Array<Record<string, unknown>> } | null;
  resolution: { status?: string; plan_id?: string } | null;
};

describe.skipIf(!databaseUrl)("goal plan PostgreSQL", () => {
  let pool: PgPool;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("PKG2_DATABASE_URL is required");
    const { Pool } = loadPg();
    pool = new Pool({ connectionString: databaseUrl });
    const ident = await pool.query(
      "SELECT inet_server_addr()::text AS addr, inet_server_port() AS port, current_database() AS db, version() AS version"
    );
    const row = ident.rows[0];
    if (!String(row?.addr).startsWith("127.0.0.1") || Number(row?.port) !== 54329 || row?.db !== "summitt_pkg2") {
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
    await pool.query(`
      ALTER TABLE public.v2_commitment
        ADD COLUMN IF NOT EXISTS overarching_objective text,
        ADD COLUMN IF NOT EXISTS objective_posture text;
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
    const hold = readFileSync(join(process.cwd(), "supabase/migrations/20261203120000_v2_hold_expected_member.sql"), "utf8");
    const foundation = readFileSync(join(process.cwd(), "supabase/migrations/20261128120000_v2_coached_goal_foundation.sql"), "utf8");
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn("));
    await pool.query(extractDollarFunction(foundation, "CREATE OR REPLACE FUNCTION public.v2_coached_goal_cap("));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_apply_goal_operation("));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_refine_goal("));
    await pool.query(readFileSync(join(process.cwd(), "supabase/migrations/20261207140000_v2_enable_three_coached_goals.sql"), "utf8"));
    await pool.query(readFileSync(join(process.cwd(), "supabase/migrations/20261207180000_v2_goal_cadence.sql"), "utf8"));
    await pool.query(extractDollarFunction(
      readFileSync(join(process.cwd(), "supabase/migrations/20261209180000_v2_refine_question_authority.sql"), "utf8"),
      "CREATE OR REPLACE FUNCTION public.v2_refine_goal("
    ));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_apply_goal_objective("));
    await pool.query(extractDollarFunction(
      readFileSync(join(process.cwd(), "supabase/migrations/20261204140000_v2_sms_comms_preferences_inbound_commit.sql"), "utf8"),
      "CREATE OR REPLACE FUNCTION public.v2_upsert_sms_comms_preferences("
    ));
    await pool.query(readFileSync(join(process.cwd(), "supabase/migrations/20261209200000_v2_execute_goal_plan.sql"), "utf8"));
  }, 180000);

  afterAll(async () => {
    await pool?.end();
  });

  async function goal(args: {
    clerk: string;
    status?: string;
    title?: string;
    behavior?: string;
    cadence?: string;
  }): Promise<{ id: string; updatedAt: string }> {
    const inserted = await pool.query(
      `INSERT INTO public.v2_commitment (
         clerk_user_id, status, title, commitment_type, behavior_statement, cadence_kind, source
       ) VALUES ($1, $2, $3, 'accountability', $4, $5, 'member_goal')
       RETURNING id::text, to_jsonb(updated_at)#>>'{}' AS updated_at`,
      [args.clerk, args.status ?? "active", args.title ?? "Read", args.behavior ?? "Read ten minutes", args.cadence ?? "daily"]
    );
    return { id: String(inserted.rows[0]?.id), updatedAt: String(inserted.rows[0]?.updated_at) };
  }

  function phoneFor(clerk: string): string {
    let hash = 0n;
    for (const char of clerk) hash = (hash * 131n + BigInt(char.charCodeAt(0))) % 10000000000n;
    return `+1${hash.toString().padStart(10, "0")}`;
  }

  async function versionOf(id: string): Promise<string> {
    const row = await pool.query("SELECT to_jsonb(updated_at)#>>'{}' AS updated_at FROM public.v2_commitment WHERE id = $1", [id]);
    return String(row.rows[0]?.updated_at);
  }

  async function ownJob(args: {
    clerk: string;
    sid?: string;
    token?: string;
    revision?: number;
    authorization?: GoalPlanAuthorization | null;
    held?: Record<string, unknown> | null;
    predecessors?: Record<string, unknown> | null;
    confirmedOrigin?: Record<string, unknown> | null;
    produced?: Record<string, unknown> | null;
    lease?: string;
    status?: string;
    sentAt?: string | null;
  }): Promise<{ sid: string; token: string; revision: number }> {
    const sid = args.sid ?? `SM${randomUUID().replace(/-/g, "")}`;
    const token = args.token ?? randomUUID();
    const revision = args.revision ?? 1;
    const phone = phoneFor(args.clerk);
    await pool.query(
      `INSERT INTO public.sms_identities (
         clerk_user_id, phone_number, sms_enabled, stopped_at, sms_consent_boundary
       )
       SELECT $1, $2, true, NULL,
         CASE
           WHEN prior.received_at IS NULL THEN NULL
           ELSE jsonb_build_object(
             'version', 'sms_consent_boundary_v1',
             'eligible_after', to_jsonb(prior.received_at - interval '1 millisecond'),
             'last_event', jsonb_build_object(
               'ordered_at', to_jsonb(prior.received_at - interval '1 millisecond'),
               'applied_at', to_jsonb(clock_timestamp()),
               'kind', 'identity_created',
               'message_sid', NULL,
               'command', 'identity_created'
             )
           )
         END
       FROM (
         SELECT set_config('summitt.consent_authority', 'transition', true) AS armed,
                (SELECT received_at FROM public.sms_inbound_messages WHERE message_sid = $3) AS received_at
       ) prior
       ON CONFLICT (phone_number) DO UPDATE
         SET clerk_user_id = EXCLUDED.clerk_user_id
       WHERE public.sms_identities.clerk_user_id = EXCLUDED.clerk_user_id`,
      [args.clerk, phone, sid]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (
         message_sid, clerk_user_id, phone_number, raw_body, received_at
       ) VALUES ($1, $2, $3, 'fixture', clock_timestamp())
       ON CONFLICT (message_sid) DO UPDATE
         SET clerk_user_id = EXCLUDED.clerk_user_id,
             phone_number = EXCLUDED.phone_number`,
      [sid, args.clerk, phone]
    );
    const decision = args.produced ?? {
      version: "inbound_sol_decision_v1",
      goal_change: null,
      goal_request_id: `req-${sid}`,
      brief: null,
      accomplishment_ids: [],
      ...(args.authorization ? { goal_plan_authorization: args.authorization } : {}),
      ...(args.held ? { goal_plan_held: args.held } : {}),
      ...(args.predecessors ? { goal_plan_predecessors: args.predecessors } : {}),
      ...(args.confirmedOrigin ? { goal_plan_confirmed_origin: args.confirmedOrigin } : {}),
    };
    if (revision === 1) {
      await pool.query(
        `INSERT INTO public.sms_inbound_coach_jobs (
           message_sid, clerk_user_id, from_phone, member_turn_token, member_turn_lease_until, status, updated_at
         ) VALUES ($1, $2, $3, $4, clock_timestamp() + interval '10 minutes', 'processing', clock_timestamp())`,
        [sid, args.clerk, phone, token]
      );
      const saved = await pool.query(
        "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, NULL) AS revision",
        [sid, token, JSON.stringify(decision)]
      );
      if (saved.rows[0]?.revision !== 1) throw new Error(`owned save did not establish authority: ${saved.rows[0]?.revision}`);
    } else {
      await pool.query(
        `INSERT INTO public.sms_inbound_coach_jobs (
           message_sid, clerk_user_id, from_phone, member_turn_token, member_turn_lease_until, status, updated_at, accepted_coaching_decision
         ) VALUES ($1, $2, $3, $4, clock_timestamp() + interval '10 minutes', 'processing', clock_timestamp(), $5::jsonb)`,
        [sid, args.clerk, phone, token, JSON.stringify({ revision: revision - 1, goal_change: null, goal_request_id: `req-${sid}` })]
      );
      const saved = await pool.query(
        "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, $4) AS revision",
        [sid, token, JSON.stringify(decision), revision - 1]
      );
      if (saved.rows[0]?.revision !== revision) throw new Error(`owned save did not establish authority: ${saved.rows[0]?.revision}`);
    }
    if (args.lease) {
      await pool.query(
        `UPDATE public.sms_inbound_coach_jobs SET member_turn_lease_until = ${args.lease} WHERE message_sid = $1`,
        [sid]
      );
    }
    if ((args.status ?? "processing") !== "processing" || args.sentAt) {
      await pool.query(
        `UPDATE public.sms_inbound_coach_jobs
         SET status = $2, sent_at = COALESCE($3::timestamptz, clock_timestamp()), member_turn_token = NULL
         WHERE message_sid = $1`,
        [sid, args.status ?? "sent", args.sentAt ?? null]
      );
    }
    return { sid, token, revision };
  }

  async function bindTrustedQuestion(args: {
    sid: string;
    token: string;
    held: GoalPlanHeld;
    writerBody: string;
  }): Promise<string> {
    const trusted = trustedDeletionQuestionBody(args.held.confirmation_text, args.writerBody);
    if (!trusted) throw new Error("writer body already contained the confirmation sentence");
    const current = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [args.sid]
    );
    const stored = current.rows[0]?.accepted_coaching_decision as Record<string, unknown>;
    const saved = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, $4) AS revision",
      [args.sid, args.token, JSON.stringify({
        ...stored,
        outbound_reply: { body: trusted },
        goal_plan_question: {
          plan_id: args.held.plan_id,
          body: trusted,
          confirmation_text: args.held.confirmation_text,
          body_sha256: goalPlanBodySha256(trusted),
        },
      }), stored.revision]
    );
    if (saved.rows[0]?.revision == null) throw new Error("question was not stored");
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET status = 'sent', reply_body = $2, outbound_message_sid = $3, sent_at = clock_timestamp()
       WHERE message_sid = $1`,
      [args.sid, trusted, `SM${randomUUID().replace(/-/g, "")}`]
    );
    return trusted;
  }

  async function execute(clerk: string, sid: string, token: string, revision: number): Promise<Result> {
    const result = await pool.query(
      "SELECT public.v2_execute_goal_plan($1, $2, $3, $4) AS result",
      [clerk, sid, token, revision]
    );
    return result.rows[0]?.result as Result;
  }

  async function activeIds(clerk: string): Promise<string[]> {
    const rows = await pool.query(
      `SELECT id::text FROM public.v2_commitment
       WHERE clerk_user_id = $1 AND status = 'active' AND member_deleted_at IS NULL
       ORDER BY id`,
      [clerk]
    );
    return rows.rows.map((row) => String(row.id));
  }

  async function countCommitments(clerk: string): Promise<number> {
    const row = await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment WHERE clerk_user_id = $1", [clerk]);
    return Number(row.rows[0]?.n);
  }

  function creates(count: number, type: "create_active" | "create_saved" = "create_active"): GoalPlanOperationInput[] {
    return Array.from({ length: count }, (_, index) => ({
      op_id: `c${index + 1}`,
      type,
      alias: `new:${index + 1}`,
      action: `Action ${index + 1}`,
      title: `Title ${index + 1}`,
      cadence: "daily" as const,
    }));
  }

  it("activates three goals from zero and records one receipt", async () => {
    const clerk = `p2_three_${randomUUID()}`;
    const planId = randomUUID();
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId,
        originatingMessageSid: sid,
        state: "authorized",
        operations: creates(3),
      }),
    });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("committed");
    expect(result.receipt?.plan_id).toBe(planId);
    expect(result.receipt?.operations).toHaveLength(3);
    expect(await activeIds(clerk)).toHaveLength(3);
    const stored = await pool.query("SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [job.sid]);
    expect(stored.rows[0]?.accepted_coaching_decision.revision).toBe(2);
    expect(stored.rows[0]?.accepted_coaching_decision.goal_plan_resolution.status).toBe("consumed");
  });

  it("pauses two active goals before activating three new ones", async () => {
    const clerk = `p2_swap_${randomUUID()}`;
    const first = await goal({ clerk, title: "Old 1", behavior: "Old action 1" });
    const second = await goal({ clerk, title: "Old 2", behavior: "Old action 2" });
    const planId = randomUUID();
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: jobSeed,
      state: "authorized",
      rosterPrecondition: [first.id, second.id].sort(),
      operations: [
        ...creates(3),
        { op_id: "p1", type: "pause", target_goal_id: first.id, expected_updated_at: first.updatedAt },
        { op_id: "p2", type: "pause", target_goal_id: second.id, expected_updated_at: second.updatedAt },
      ],
    });
    const job = await ownJob({ clerk, sid: jobSeed, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.ok).toBe(true);
    expect(result.receipt?.execution_order?.slice(0, 2).sort()).toEqual(["p1", "p2"]);
    expect(await activeIds(clerk)).toHaveLength(3);
    const paused = await pool.query(
      "SELECT status FROM public.v2_commitment WHERE id = ANY($1::uuid[]) ORDER BY id",
      [[first.id, second.id]]
    );
    expect(paused.rows.map((row) => row.status)).toEqual(["paused", "paused"]);
  });

  it("stores distinct purposes and a shared purpose without adding goals past the cap", async () => {
    const clerk = `p2_purpose_${randomUUID()}`;
    const planId = randomUUID();
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: jobSeed,
      state: "authorized",
      operations: [
        ...creates(3),
        { op_id: "u1", type: "purpose", target_alias: "new:1", depends_on: ["c1"], purpose_posture: "established", purpose_text: "Strength" },
        { op_id: "u2", type: "purpose", target_alias: "new:2", depends_on: ["c2"], purpose_posture: "established", purpose_text: "Family" },
        { op_id: "u3", type: "purpose", target_alias: "new:3", depends_on: ["c3"], purpose_posture: "established", purpose_text: "Strength" },
      ],
    });
    const job = await ownJob({ clerk, sid: jobSeed, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.ok).toBe(true);
    expect(result.receipt?.event_producing_op_ids).toEqual(["c1", "c2", "c3"]);
    const purposes = await pool.query(
      "SELECT overarching_objective FROM public.v2_commitment WHERE clerk_user_id = $1 ORDER BY title",
      [clerk]
    );
    expect(purposes.rows.map((row) => row.overarching_objective).sort()).toEqual(["Family", "Strength", "Strength"]);
  });

  it("saves five goals without activating a fourth", async () => {
    const clerk = `p2_saved_${randomUUID()}`;
    const active = await goal({ clerk, title: "Keep", behavior: "Keep this" });
    const planId = randomUUID();
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: jobSeed,
      state: "authorized",
      operations: creates(5, "create_saved"),
    });
    const job = await ownJob({ clerk, sid: jobSeed, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.ok).toBe(true);
    expect(await activeIds(clerk)).toEqual([active.id]);
    expect(await countCommitments(clerk)).toBe(6);
  });

  it("refines without changing identity and keeps the win", async () => {
    const clerk = `p2_refine_${randomUUID()}`;
    const existing = await goal({ clerk, title: "Read", behavior: "Read ten minutes" });
    await pool.query(
      "INSERT INTO public.v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, $2, 'Finished a chapter')",
      [clerk, existing.id]
    );
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory (commitment_id, clerk_user_id, open_question_pending)
       VALUES ($1, $2, true)`,
      [existing.id, clerk]
    );
    const planId = randomUUID();
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: jobSeed,
      state: "authorized",
      operations: [{
        op_id: "r1",
        type: "refine",
        target_goal_id: existing.id,
        expected_updated_at: existing.updatedAt,
        action: "Read twenty minutes",
        title: "Read",
        cadence: "daily",
      }],
    });
    const job = await ownJob({ clerk, sid: jobSeed, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.ok).toBe(true);
    expect(result.receipt?.operations[0]?.goal_id).toBe(existing.id);
    const after = await pool.query(
      "SELECT behavior_statement, open_question_pending FROM public.v2_commitment c LEFT JOIN public.v2_commitment_sms_thread_memory m ON m.commitment_id = c.id WHERE c.id = $1",
      [existing.id]
    );
    expect(after.rows[0]?.behavior_statement).toBe("Read twenty minutes");
    expect(after.rows[0]?.open_question_pending).toBe(false);
    const win = await pool.query("SELECT count(*)::int AS n FROM public.v2_win WHERE commitment_id = $1", [existing.id]);
    expect(win.rows[0]?.n).toBe(1);
  });

  it("replaces a goal with a new goal and with an existing saved goal", async () => {
    const clerk = `p2_replace_${randomUUID()}`;
    const outgoing = await goal({ clerk, title: "Old", behavior: "Old action" });
    const saved = await goal({ clerk, status: "paused", title: "Saved", behavior: "Saved action" });
    const planId = randomUUID();
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: jobSeed,
      state: "authorized",
      operations: [
        {
          op_id: "n1",
          type: "replace_new",
          cadence: "daily",
          alias: "new:1",
          target_goal_id: outgoing.id,
          expected_updated_at: outgoing.updatedAt,
          action: "New action",
          title: "New",
        },
        {
          op_id: "s1",
          type: "replace_saved",
          target_alias: "new:1",
          incoming_goal_id: saved.id,
          incoming_expected_updated_at: saved.updatedAt,
          depends_on: ["n1"],
        },
      ],
    });
    const job = await ownJob({ clerk, sid: jobSeed, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.outcome).toBe("committed");
    const statuses = await pool.query(
      "SELECT id::text, status FROM public.v2_commitment WHERE clerk_user_id = $1",
      [clerk]
    );
    const byId = new Map(statuses.rows.map((row) => [String(row.id), String(row.status)]));
    expect(byId.get(outgoing.id)).toBe("paused");
    expect(byId.get(saved.id)).toBe("active");
    expect([...byId.values()].filter((status) => status === "active")).toHaveLength(1);
    const events = await pool.query(
      `SELECT idempotency_key FROM public.v2_commitment_event
       WHERE clerk_user_id = $1 AND idempotency_key LIKE '%:incoming'
       ORDER BY idempotency_key`,
      [clerk]
    );
    expect(events.rows.length).toBe(2);
  });

  it("commits a named replacement when the new-goal label arrives on incoming_alias", async () => {
    const clerk = `p2_named_${randomUUID()}`;
    const walk = await goal({ clerk, title: "Walk", behavior: "Walk for 20 minutes" });
    const reading = await goal({ clerk, title: "Read", behavior: "Read for 15 minutes" });
    const stretch = await goal({ clerk, title: "Stretch", behavior: "Stretch for 10 minutes" });
    await pool.query(
      "INSERT INTO public.v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, $2, 'Finished a chapter')",
      [clerk, reading.id]
    );
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const parsed = parseSemantic({
      version: "sol_goal_change_semantic_v1",
      goal_change: {
        intent: "saved_replace",
        candidate_behavior_statement: "Meditate for ten minutes every morning",
        needs_clarification: false,
        requires_confirmation: false,
        confirms_existing_pending: false,
        rejects_existing_pending: false,
        modifies_existing_pending_candidate: false,
        member_meaning_summary: "Replace reading with morning meditation.",
      },
      concurrent_meaning: { planned_interruption: false, accountability_update: false },
      disposition: "authorized",
      confirms_plan_id: null,
      supersedes_plan_id: null,
      roster_scope: "named",
      answer_target: { kind: "none", plan_id: null, goal_id: null },
      operations: [{
        op_id: "a1",
        type: "replace_new",
        authority: "authorized",
        action: "Meditate for ten minutes every morning",
        title: "Morning meditation",
        cadence: "daily",
        goal_id: reading.id,
        alias: null,
        target_alias: null,
        incoming_goal_id: null,
        incoming_alias: "new:1",
        purpose_posture: null,
        purpose_text: null,
        depends_on: [],
        missing: null,
        group: null,
      }],
    }, {
      canonical_saved_behavior_statement: "Read for 15 minutes",
      latest_inbound_text: "Let's drop the reading goal and use that spot for ten minutes of meditation every morning.",
      known_goal_ids: [walk.id, reading.id, stretch.id],
    });
    expect(parsed.ok).toBe(true);
    const built = buildGoalPlanFromSemantic({
      planId: randomUUID(),
      originatingMessageSid: sid,
      semantic: parsed.result!,
      goals: [
        { id: walk.id, updated_at: walk.updatedAt, status: "active", statement: "Walk for 20 minutes", title: "Walk", cadence: "daily" },
        { id: reading.id, updated_at: reading.updatedAt, status: "active", statement: "Read for 15 minutes", title: "Read", cadence: "daily" },
        { id: stretch.id, updated_at: stretch.updatedAt, status: "active", statement: "Stretch for 10 minutes", title: "Stretch", cadence: "daily" },
      ],
      activeGoalIds: [walk.id, reading.id, stretch.id],
      nowMs: Date.parse("2026-12-10T19:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(built.kind).toBe("authorized");
    if (built.kind !== "authorized") return;
    expect(built.authorization.canonical.operations[0]?.alias).toBe("new:1");
    expect(built.authorization.canonical.operations[0]?.incoming_alias).toBeNull();
    const job = await ownJob({ clerk, sid, authorization: built.authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.outcome).toBe("committed");
    expect(result.receipt?.plan_id).toBe(built.authorization.plan_id);
    const rows = await pool.query(
      "SELECT id::text, status, behavior_statement, cadence_kind FROM public.v2_commitment WHERE clerk_user_id = $1",
      [clerk]
    );
    const byId = new Map(rows.rows.map((row) => [String(row.id), row]));
    expect(byId.get(reading.id)?.status).toBe("paused");
    expect(byId.get(walk.id)?.status).toBe("active");
    expect(byId.get(stretch.id)?.status).toBe("active");
    const meditation = rows.rows.find((row) => String(row.behavior_statement).toLowerCase().includes("meditat"));
    expect(meditation?.status).toBe("active");
    expect(meditation?.cadence_kind).toBe("daily");
    expect(rows.rows.filter((row) => row.status === "active")).toHaveLength(3);
    const win = await pool.query(
      "SELECT count(*)::int AS n FROM public.v2_win WHERE commitment_id = $1 AND win_text = 'Finished a chapter'",
      [reading.id]
    );
    expect(win.rows[0]?.n).toBe(1);
  });

  it("commits the wedding plan when purposes depend on new-goal aliases", async () => {
    const clerk = `p2_wedding_${randomUUID()}`;
    const older = await goal({ clerk, status: "paused", title: "Shelves", behavior: "Finish the garage shelves" });
    await pool.query(
      "INSERT INTO public.v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, $2, 'Finished a chapter')",
      [clerk, older.id]
    );
    const purpose = "Be ready for my sister's wedding in June";
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const built = buildGoalPlanFromSemantic({
      planId: randomUUID(),
      originatingMessageSid: sid,
      nowMs: Date.parse("2026-12-10T19:00:00.000Z"),
      activeGoalIds: [],
      suppliedPlanIds: [],
      goals: [{
        id: older.id,
        updated_at: older.updatedAt,
        status: "paused",
        statement: "Finish the garage shelves",
        title: "Shelves",
        cadence: "daily",
      }],
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        goal_change: {
          intent: "add_coached",
          candidate_behavior_statement: null,
          needs_clarification: false,
          requires_confirmation: false,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          reverts_active_temporary_overlay: false,
          member_meaning_summary: "Lift and walk the dog for the wedding.",
          temporary_duration_kind: "unspecified",
          temporary_duration_days: null,
          temporary_weekday: null,
          temporary_end_local_date: null,
          goal_id: null,
          pause_goal_id: null,
          cadence: null,
        },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [
          { op_id: "a1", type: "create_active", authority: "authorized", action: "Lift weights when I can", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
          { op_id: "a2", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:1", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: purpose, depends_on: ["new:1"], missing: null, group: null },
          { op_id: "a3", type: "create_active", authority: "authorized", action: "Walk the dog after dinner", title: "Dog walk", cadence: "non_daily", goal_id: null, alias: "new:2", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
          { op_id: "a4", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:2", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: purpose, depends_on: ["new:2"], missing: null, group: null },
        ],
      },
    });
    expect(built.kind).toBe("authorized");
    if (built.kind !== "authorized") return;
    const job = await ownJob({ clerk, sid, authorization: built.authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.outcome).toBe("committed");
    const rows = await pool.query(
      "SELECT id::text, status, behavior_statement, cadence_kind, overarching_objective FROM public.v2_commitment WHERE clerk_user_id = $1",
      [clerk]
    );
    const lift = rows.rows.find((row) => String(row.behavior_statement).toLowerCase().includes("lift"));
    const dog = rows.rows.find((row) => String(row.behavior_statement).toLowerCase().includes("dog"));
    const shelves = rows.rows.find((row) => String(row.id) === older.id);
    expect(lift?.status).toBe("active");
    expect(dog?.status).toBe("active");
    expect(lift?.cadence_kind).toBe("non_daily");
    expect(dog?.cadence_kind).toBe("non_daily");
    expect(lift?.overarching_objective).toBe(purpose);
    expect(dog?.overarching_objective).toBe(purpose);
    expect(shelves?.status).toBe("paused");
    expect(shelves?.behavior_statement).toBe("Finish the garage shelves");
    const win = await pool.query(
      "SELECT count(*)::int AS n FROM public.v2_win WHERE commitment_id = $1 AND win_text = 'Finished a chapter'",
      [older.id]
    );
    expect(win.rows[0]?.n).toBe(1);
    expect(rows.rows.filter((row) => row.status === "active")).toHaveLength(2);
  });

  it("rejects a cycle after alias dependencies are rewritten to operation ids", async () => {
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const built = buildGoalPlanFromSemantic({
      planId: randomUUID(),
      originatingMessageSid: sid,
      nowMs: Date.parse("2026-12-10T19:00:00.000Z"),
      activeGoalIds: [],
      suppliedPlanIds: [],
      goals: [],
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        goal_change: {
          intent: "add_coached",
          candidate_behavior_statement: null,
          needs_clarification: false,
          requires_confirmation: false,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          reverts_active_temporary_overlay: false,
          member_meaning_summary: null,
          temporary_duration_kind: "unspecified",
          temporary_duration_days: null,
          temporary_weekday: null,
          temporary_end_local_date: null,
          goal_id: null,
          pause_goal_id: null,
          cadence: null,
        },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [
          { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: ["new:2"], missing: null, group: null },
          { op_id: "c2", type: "create_active", authority: "authorized", action: "Walk", title: "Walk", cadence: "non_daily", goal_id: null, alias: "new:2", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: ["new:1"], missing: null, group: null },
        ],
      },
    });
    expect(built.kind).toBe("clarification");
  });

  it("accepts an unchanged pause and chains a later operation on the same goal", async () => {
    const clerk = `p2_chain_${randomUUID()}`;
    const existing = await goal({ clerk, status: "paused", title: "Later", behavior: "Walk daily" });
    const planId = randomUUID();
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: jobSeed,
      state: "authorized",
      operations: [
        { op_id: "u1", type: "pause", target_goal_id: existing.id, expected_updated_at: existing.updatedAt },
        {
          op_id: "r1",
          type: "refine",
          target_goal_id: existing.id,
          expected_updated_at: existing.updatedAt,
          action: "Walk twenty minutes",
          title: "Later",
          depends_on: ["u1"],
        },
      ],
    });
    const job = await ownJob({ clerk, sid: jobSeed, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.ok).toBe(true);
    expect(result.receipt?.operations.map((op) => op.outcome)).toEqual(["unchanged", "refined"]);
    const after = await pool.query("SELECT behavior_statement FROM public.v2_commitment WHERE id = $1", [existing.id]);
    expect(after.rows[0]?.behavior_statement).toBe("Walk twenty minutes");
  });

  it("rejects a stale version, a stale roster, a newer purpose, and a cross-member target", async () => {
    const clerk = `p2_stale_${randomUUID()}`;
    const existing = await goal({ clerk, title: "One", behavior: "One action" });
    const other = await goal({ clerk: `${clerk}_b`, title: "Theirs", behavior: "Their action" });
    const second = await goal({ clerk, title: "Two", behavior: "Two action" });
    await pool.query(
      "UPDATE public.v2_commitment SET overarching_objective = 'Already', objective_posture = 'established', updated_at = clock_timestamp() WHERE id = $1",
      [second.id]
    );
    const current = await versionOf(second.id);
    const planId = randomUUID();
    const staleJob = `SM${randomUUID().replace(/-/g, "")}`;
    const stale = await ownJob({
      clerk,
      sid: staleJob,
      authorization: buildGoalPlanAuthorization({
        planId,
        originatingMessageSid: staleJob,
        state: "authorized",
        operations: [{ op_id: "p1", type: "pause", target_goal_id: existing.id, expected_updated_at: "2000-01-01T00:00:00.000Z" }],
      }),
    });
    expect((await execute(clerk, stale.sid, stale.token, stale.revision)).reason).toBe("stale_version");
    expect((await pool.query("SELECT status FROM public.v2_commitment WHERE id = $1", [existing.id])).rows[0]?.status).toBe("active");

    const rosterJob = `SM${randomUUID().replace(/-/g, "")}`;
    const roster = await ownJob({
      clerk,
      sid: rosterJob,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: rosterJob,
        state: "authorized",
        rosterPrecondition: [existing.id],
        operations: [{ op_id: "p1", type: "pause", target_goal_id: existing.id, expected_updated_at: existing.updatedAt }],
      }),
    });
    expect((await execute(clerk, roster.sid, roster.token, roster.revision)).reason).toBe("stale_roster");

    const purposeJob = `SM${randomUUID().replace(/-/g, "")}`;
    const purpose = await ownJob({
      clerk,
      sid: purposeJob,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: purposeJob,
        state: "authorized",
        operations: [{
          op_id: "u1",
          type: "purpose",
          target_goal_id: second.id,
          expected_updated_at: "2000-01-01T00:00:00.000Z",
          purpose_posture: "established",
          purpose_text: "Replacement purpose",
        }],
      }),
    });
    expect((await execute(clerk, purpose.sid, purpose.token, purpose.revision)).reason).toBe("stale_version");
    const purposeRow = await pool.query("SELECT overarching_objective FROM public.v2_commitment WHERE id = $1", [second.id]);
    expect(purposeRow.rows[0]?.overarching_objective).toBe("Already");
    expect(current).not.toBe("2000-01-01T00:00:00.000Z");

    const crossJob = `SM${randomUUID().replace(/-/g, "")}`;
    const cross = await ownJob({
      clerk,
      sid: crossJob,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: crossJob,
        state: "authorized",
        operations: [{ op_id: "p1", type: "pause", target_goal_id: other.id, expected_updated_at: other.updatedAt }],
      }),
    });
    expect((await execute(clerk, cross.sid, cross.token, cross.revision)).reason).toBe("cross_member");
  });

  it("rejects capacity, unsupported, cyclic, incomplete, and duplicate operations before writing", async () => {
    const clerk = `p2_bad_${randomUUID()}`;
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const capacity = await ownJob({
      clerk,
      sid: jobSeed,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: jobSeed,
        state: "authorized",
        operations: creates(4),
      }),
    });
    expect((await execute(clerk, capacity.sid, capacity.token, capacity.revision)).reason).toBe("capacity");
    expect(await countCommitments(clerk)).toBe(0);

    const raw = async (operations: unknown, reason: string) => {
      const sid = `SM${randomUUID().replace(/-/g, "")}`;
      const token = randomUUID();
      const planId = randomUUID();
      await pool.query(
        `INSERT INTO public.sms_inbound_coach_jobs (
           message_sid, clerk_user_id, member_turn_token, member_turn_lease_until, status, updated_at
         ) VALUES ($1, $2, $3, clock_timestamp() + interval '10 minutes', 'processing', clock_timestamp())`,
        [sid, clerk, token]
      );
      const saved = await pool.query(
        "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, NULL) AS revision",
        [sid, token, JSON.stringify({
          goal_plan_authorization: {
            version: "goal_plan_authorization_v1",
            state: "authorized",
            plan_id: planId,
            originating_message_sid: sid,
            canonical: {
              version: "goal_plan_v1",
              plan_id: planId,
              originating_message_sid: sid,
              roster_precondition: null,
              operations,
            },
          },
        })]
      );
      expect(saved.rows[0]?.revision).toBe(1);
      expect((await execute(clerk, sid, token, 1)).reason).toBe(reason);
    };
    await raw([{ op_id: "t1", type: "temporary_adjustment", depends_on: [] }], "unsupported");
    const pause = (opId: string, dep: string, goalId: string) => ({
      op_id: opId,
      type: "pause",
      depends_on: [dep],
      alias: null,
      action: null,
      title: null,
      cadence: null,
      target_goal_id: goalId,
      target_alias: null,
      incoming_goal_id: null,
      incoming_alias: null,
      expected_updated_at: "2026-01-01T00:00:00.000Z",
      incoming_expected_updated_at: null,
      purpose_posture: null,
      purpose_text: null,
    });
    await raw([pause("a", "b", randomUUID()), pause("b", "a", randomUUID())], "cyclic");
    await raw([{ op_id: "c1", type: "create_active", depends_on: [], alias: "new:1", action: "", title: "" , cadence: "daily"}], "incomplete");
    const savedOp = (alias: string) => ({
      op_id: "c1",
      type: "create_saved",
      depends_on: [],
      alias,
      action: "A",
      title: "A",
      cadence: "daily",
      target_goal_id: null,
      target_alias: null,
      incoming_goal_id: null,
      incoming_alias: null,
      expected_updated_at: null,
      incoming_expected_updated_at: null,
      purpose_posture: null,
      purpose_text: null,
    });
    await raw([savedOp("new:1"), savedOp("new:2")], "duplicate_op");
  });

  it("strips a fabricated receipt and rejects a conflicting plan identity", async () => {
    const clerk = `p2_fake_${randomUUID()}`;
    const existing = await goal({ clerk, title: "Keep", behavior: "Keep going" });
    const planId = randomUUID();
    const jobSeed = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: jobSeed,
      state: "authorized",
      operations: [{ op_id: "p1", type: "pause", target_goal_id: existing.id, expected_updated_at: existing.updatedAt }],
    });
    const job = await ownJob({ clerk, sid: jobSeed, authorization });
    const saved = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, $4) AS revision",
      [job.sid, job.token, JSON.stringify({
        revision: 2,
        goal_change: null,
        goal_plan_authorization: authorization,
        goal_plan_receipt: { plan_id: planId, canonical: { forged: true } },
        goal_plan_resolution: { plan_id: planId, status: "consumed" },
        text_schedule_result: { version: "forged" },
      }), job.revision]
    );
    expect(saved.rows[0]?.revision).toBe(2);
    const afterSave = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [job.sid]);
    expect(afterSave.rows[0]?.decision.goal_plan_receipt).toBeUndefined();
    expect(afterSave.rows[0]?.decision.text_schedule_result).toBeUndefined();
    const executed = await execute(clerk, job.sid, job.token, 2);
    expect(executed.outcome).toBe("committed");

    const beforeConflict = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [job.sid]);
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET accepted_coaching_decision = jsonb_set(
         accepted_coaching_decision,
         '{goal_plan_authorization,canonical,operations,0,action}',
         '"Different"'::jsonb,
         true
       )
       WHERE message_sid = $1`,
      [job.sid]
    );
    const untouched = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [job.sid]);
    expect(untouched.rows[0]?.decision.goal_plan_authorization.canonical).toEqual(beforeConflict.rows[0]?.decision.goal_plan_authorization.canonical);
    const otherSid = `SM${randomUUID().replace(/-/g, "")}`;
    const conflicting = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: otherSid,
      state: "authorized",
      operations: [{ op_id: "p1", type: "pause", target_goal_id: existing.id, expected_updated_at: existing.updatedAt }],
    });
    const other = await ownJob({ clerk, sid: otherSid, authorization: conflicting });
    const conflict = await execute(clerk, other.sid, other.token, other.revision);
    expect(conflict.outcome).toBe("conflict");
    expect(conflict.reason).toBe("conflict_plan");
    expect(await countCommitments(clerk)).toBe(1);
  });

  it("returns the original receipt after a multi-operation plan changes and another sid confirms", async () => {
    const clerk = `p2_replay_${randomUUID()}`;
    const planId = randomUUID();
    const origin = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: origin,
      state: "authorized",
      operations: [
        { op_id: "c1", type: "create_active", alias: "new:1", action: "First action", title: "First" , cadence: "daily"},
        { op_id: "c2", type: "create_active", alias: "new:2", action: "Second action", title: "Second" , cadence: "daily"},
        {
          op_id: "u1",
          type: "purpose",
          target_alias: "new:1",
          depends_on: ["c1"],
          purpose_posture: "established",
          purpose_text: "Health",
        },
      ],
    });
    const first = await ownJob({ clerk, sid: origin, authorization });
    const committed = await execute(clerk, first.sid, first.token, first.revision);
    expect(committed.outcome).toBe("committed");
    expect(committed.receipt?.event_group_size).toBe(2);
    const createdOps = (committed.receipt?.operations ?? []).filter((operation) => operation.type === "create_active");
    const created = String(createdOps[0]?.goal_id);
    const secondGoal = String(createdOps[1]?.goal_id);
    await pool.query(
      `UPDATE public.v2_commitment
       SET behavior_statement = 'Changed later',
           overarching_objective = 'Changed purpose',
           objective_posture = 'established',
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [created]
    );
    const replay = await execute(clerk, first.sid, first.token, 2);
    expect(replay.outcome).toBe("replayed");
    expect(replay.receipt?.plan_id).toBe(planId);
    const wording = await pool.query(
      "SELECT behavior_statement, overarching_objective FROM public.v2_commitment WHERE id = $1",
      [created]
    );
    expect(wording.rows[0]?.behavior_statement).toBe("Changed later");
    expect(wording.rows[0]?.overarching_objective).toBe("Changed purpose");

    const second = await ownJob({ clerk, authorization, revision: 7 });
    const cross = await execute(clerk, second.sid, second.token, second.revision);
    expect(cross.outcome).toBe("replayed");
    expect(cross.receipt?.decision_revision).toBe(2);
    const confirming = await pool.query("SELECT accepted_coaching_decision->>'revision' AS revision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [second.sid]);
    expect(confirming.rows[0]?.revision).toBe("8");
    expect(await countCommitments(clerk)).toBe(2);
    const still = await pool.query("SELECT behavior_statement FROM public.v2_commitment WHERE id = $1", [secondGoal]);
    expect(still.rows[0]?.behavior_statement).toBe("Second action");
  });

  it("does not execute through an expired origin and does execute from the confirming job", async () => {
    const clerk = `p2_origin_${randomUUID()}`;
    const planId = randomUUID();
    const origin = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: origin,
      state: "authorized",
      operations: creates(1),
    });
    const originJob = await ownJob({
      clerk,
      sid: origin,
      authorization,
      status: "sent",
      sentAt: new Date().toISOString(),
    });
    const expired = await execute(clerk, origin, randomUUID(), originJob.revision);
    expect(expired.reason).toBe("turn_lost");
    const before = await pool.query("SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [origin]);
    const confirming = await ownJob({ clerk, authorization });
    const result = await execute(clerk, confirming.sid, confirming.token, confirming.revision);
    expect(result.outcome).toBe("committed");
    const after = await pool.query("SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [origin]);
    expect(after.rows[0]?.accepted_coaching_decision).toEqual(before.rows[0]?.accepted_coaching_decision);
  });

  it("honors pending, withdrawal, supersession, and a missing origin", async () => {
    const clerk = `p2_state_${randomUUID()}`;
    const make = async (state: "pending" | "withdraw" | "supersede" | "authorized", originExists: boolean) => {
      const planId = randomUUID();
      const origin = `SM${randomUUID().replace(/-/g, "")}`;
      const authorization = buildGoalPlanAuthorization({
        planId,
        originatingMessageSid: origin,
        state,
        operations: creates(1),
      });
      if (originExists && state !== "authorized") {
        await ownJob({ clerk, sid: origin, authorization: { ...authorization, state: "authorized" }, token: randomUUID() });
      }
      const job = originExists && state === "authorized"
        ? await ownJob({ clerk, sid: origin, authorization })
        : await ownJob({ clerk, authorization });
      return execute(clerk, job.sid, job.token, job.revision);
    };
    expect((await make("pending", true)).reason).toBe("not_authorized");
    expect((await make("withdraw", true)).outcome).toBe("withdrawn");
    expect((await make("supersede", true)).outcome).toBe("superseded");
    expect((await make("authorized", false)).reason).toBe("origin_unavailable");
    expect(await countCommitments(clerk)).toBe(0);

    const planId = randomUUID();
    const origin = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: origin,
      state: "authorized",
      operations: creates(1),
    });
    const ran = await ownJob({ clerk, sid: origin, authorization });
    expect((await execute(clerk, ran.sid, ran.token, ran.revision)).outcome).toBe("committed");
    const withdraw = await ownJob({
      clerk,
      authorization: { ...authorization, state: "withdraw" },
    });
    const after = await execute(clerk, withdraw.sid, withdraw.token, withdraw.revision);
    expect(after.outcome).toBe("replayed");
    expect(after.reason).toBe("already_committed");
    expect(await countCommitments(clerk)).toBe(1);
  });

  it("fails closed when event evidence is partial and replays when the receipt was removed", async () => {
    const clerk = `p2_evidence_${randomUUID()}`;
    const planId = randomUUID();
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: sid,
      state: "authorized",
      operations: creates(2),
    });
    const request = `gp2:${planId}:1/2:0:c1`;
    const key = `goal_op:v1:${clerk.length}:${clerk}:${request.length}:${request}`;
    const existing = await goal({ clerk, title: "Host", behavior: "Host action" });
    await pool.query(
      `INSERT INTO public.v2_commitment_event (
         clerk_user_id, commitment_id, event_type, source, idempotency_key, payload_json
       ) VALUES ($1, $2, 'goal_created_active', 'server', $3, $4::jsonb)`,
      [clerk, existing.id, key, JSON.stringify({
        operation: "create_active",
        request_id: request,
        clerk_user_id: clerk,
        result_outcome: "created",
        result_commitment_id: existing.id,
        result_updated_at: existing.updatedAt,
      })]
    );
    const partial = await ownJob({ clerk, sid, authorization });
    expect((await execute(clerk, partial.sid, partial.token, partial.revision)).reason).toBe("partial_evidence");

    const wholeId = randomUUID();
    const wholeSid = `SM${randomUUID().replace(/-/g, "")}`;
    const whole = buildGoalPlanAuthorization({
      planId: wholeId,
      originatingMessageSid: wholeSid,
      state: "authorized",
      operations: creates(1),
    });
    const job = await ownJob({ clerk, sid: wholeSid, authorization: whole });
    const committed = await execute(clerk, job.sid, job.token, job.revision);
    expect(committed.outcome).toBe("committed");
    await pool.query(`
      DO $$ BEGIN
        PERFORM set_config('summitt.decision_authority', 'receipt', true);
        UPDATE public.sms_inbound_coach_jobs
        SET accepted_coaching_decision = accepted_coaching_decision - 'goal_plan_receipt'
        WHERE message_sid = '${wholeSid}';
      END $$;
    `);
    const restored = await execute(clerk, job.sid, job.token, 2);
    expect(restored.outcome).toBe("replayed");
    expect(await countCommitments(clerk)).toBe(2);
  });

  it("blocks account deletion and a token that does not own the turn", async () => {
    const clerk = `p2_lock_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: sid,
      state: "authorized",
      operations: creates(1),
    });
    const job = await ownJob({ clerk, sid, authorization });
    await pool.query(
      "INSERT INTO public.account_deletion_requests (clerk_user_id, idempotency_key) VALUES ($1, $2)",
      [clerk, randomUUID()]
    );
    expect((await execute(clerk, job.sid, job.token, job.revision)).reason).toBe("account_deletion_blocked");
    await pool.query("DELETE FROM public.account_deletion_requests WHERE clerk_user_id = $1", [clerk]);
    expect((await execute(clerk, job.sid, randomUUID(), job.revision)).reason).toBe("turn_lost");
    expect(await countCommitments(clerk)).toBe(0);
  });

  it("does not let an unrelated goal change reject an authorized operation", async () => {
    const clerk = `p2_unrelated_${randomUUID()}`;
    const target = await goal({ clerk, title: "Target", behavior: "Target action" });
    const other = await goal({ clerk, title: "Other", behavior: "Other action" });
    await pool.query("UPDATE public.v2_commitment SET title = 'Moved', updated_at = clock_timestamp() WHERE id = $1", [other.id]);
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations: [{
          op_id: "r1",
          type: "refine",
          target_goal_id: target.id,
          expected_updated_at: target.updatedAt,
          action: "Target action plus",
          title: "Target",
        }],
      }),
    });
    expect((await execute(clerk, job.sid, job.token, job.revision)).outcome).toBe("committed");
    const titles = await pool.query("SELECT title FROM public.v2_commitment WHERE id = $1", [other.id]);
    expect(titles.rows[0]?.title).toBe("Moved");
  });

  it("rolls back five written operations when a later fault fires", async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.pkg2_fault (
        id integer PRIMARY KEY,
        armed boolean NOT NULL,
        mode text NOT NULL,
        event_key text,
        seen integer NOT NULL DEFAULT 0
      );
      INSERT INTO public.pkg2_fault (id, armed, mode) VALUES (1, false, 'off')
      ON CONFLICT (id) DO UPDATE SET armed = false, mode = 'off', seen = 0, event_key = NULL;
      CREATE OR REPLACE FUNCTION public.pkg2_fault_trigger()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $fault$
      DECLARE
        v_mode text;
        v_seen integer;
        v_key text;
      BEGIN
        SELECT mode, seen, event_key INTO v_mode, v_seen, v_key
        FROM public.pkg2_fault WHERE id = 1 AND armed;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;
        UPDATE public.pkg2_fault SET seen = seen + 1 WHERE id = 1;
        IF v_mode = 'stale' AND NEW.title IS DISTINCT FROM 'One' THEN
          UPDATE public.v2_commitment
          SET updated_at = clock_timestamp() + interval '1 second'
          WHERE clerk_user_id = NEW.clerk_user_id
            AND title = 'One';
        ELSIF v_mode = 'expire' THEN
          UPDATE public.sms_inbound_coach_jobs
          SET member_turn_lease_until = now() - interval '1 minute'
          WHERE clerk_user_id = NEW.clerk_user_id
            AND status = 'processing'
            AND member_turn_lease_until > now();
        ELSIF v_mode = 'capacity' AND NOT EXISTS (
          SELECT 1 FROM public.v2_commitment
          WHERE clerk_user_id = NEW.clerk_user_id AND source = 'pkg2_fault'
        ) THEN
          INSERT INTO public.v2_commitment (
            clerk_user_id, status, title, commitment_type, behavior_statement, source
          ) VALUES (NEW.clerk_user_id, 'active', 'Extra', 'accountability', 'Extra action', 'pkg2_fault');
        ELSIF v_mode = 'overlay' AND NEW.title IS DISTINCT FROM 'One' THEN
          UPDATE public.v2_commitment
          SET adaptive_ask_text = 'overlay',
              adaptive_ask_expires_at = clock_timestamp() + interval '1 hour'
          WHERE clerk_user_id = NEW.clerk_user_id
            AND title = 'One';
        ELSIF v_mode = 'replay' AND v_key IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM public.v2_commitment_event WHERE idempotency_key = v_key
        ) THEN
          INSERT INTO public.v2_commitment_event (
            clerk_user_id, commitment_id, event_type, source, idempotency_key, payload_json
          ) VALUES (NEW.clerk_user_id, NEW.id, 'goal_paused', 'server', v_key, '{}'::jsonb);
        END IF;
        RETURN NULL;
      END;
      $fault$;
      DROP TRIGGER IF EXISTS pkg2_fault_commitment ON public.v2_commitment;
      CREATE TRIGGER pkg2_fault_commitment
      AFTER INSERT ON public.v2_commitment
      FOR EACH ROW
      EXECUTE FUNCTION public.pkg2_fault_trigger();
    `);

    const five = (sid: string): GoalPlanOperationInput[] => [
      { op_id: "c1", type: "create_active", alias: "new:1", action: "One", title: "One" , cadence: "daily"},
      { op_id: "c2", type: "create_active", alias: "new:2", action: "Two", title: "Two" , cadence: "daily"},
      { op_id: "c3", type: "create_saved", alias: "new:3", action: "Three", title: "Three" , cadence: "daily"},
      { op_id: "r1", type: "refine", target_alias: "new:1", depends_on: ["c1", "c2"], action: "One more", title: "One" },
      { op_id: "p1", type: "pause", target_alias: "new:1", depends_on: ["c1", "r1"] },
    ];
    const runFault = async (mode: string) => {
      const clerk = `p2_fault_${mode}_${randomUUID()}`;
      const planId = randomUUID();
      const sid = `SM${randomUUID().replace(/-/g, "")}`;
      const operations: GoalPlanOperationInput[] = mode === "capacity"
        ? [
            ...creates(3),
            { op_id: "s1", type: "create_saved" as const, alias: "new:4", action: "Four", title: "Four" , cadence: "daily"},
            { op_id: "s2", type: "create_saved" as const, alias: "new:5", action: "Five", title: "Five" , cadence: "daily"},
          ]
        : five(sid);
      const request = `gp2:${planId}:5/5:0:p1`;
      const eventKey = mode === "replay"
        ? `goal_op:v1:${clerk.length}:${clerk}:${request.length}:${request}`
        : null;
      await pool.query("INSERT INTO public.v2_win (clerk_user_id, commitment_id, win_text) VALUES ($1, NULL, 'Earlier win')", [clerk]);
      await pool.query("UPDATE public.pkg2_fault SET armed = true, mode = $1, seen = 0, event_key = $2 WHERE id = 1", [mode, eventKey]);
      const job = await ownJob({
        clerk,
        sid,
        authorization: buildGoalPlanAuthorization({
          planId,
          originatingMessageSid: sid,
          state: "authorized",
          operations,
        }),
      });
      let failed = false;
      try {
        await execute(clerk, job.sid, job.token, job.revision);
      } catch (error) {
        failed = true;
        expect(String((error as { message?: string }).message)).toContain("goal_plan_aborted");
      } finally {
        await pool.query("UPDATE public.pkg2_fault SET armed = false WHERE id = 1");
      }
      expect(failed).toBe(true);
      expect(await countCommitments(clerk)).toBe(0);
      const events = await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE clerk_user_id = $1", [clerk]);
      expect(events.rows[0]?.n).toBe(0);
      const wins = await pool.query("SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1", [clerk]);
      expect(wins.rows[0]?.n).toBe(1);
    };

    await runFault("stale");
    await runFault("expire");
    await runFault("capacity");
    await runFault("overlay");
    await runFault("replay");
  });

  it("rolls back when the receipt cannot be stored", async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.pkg2_receipt_fault()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $fault$
      BEGIN
        IF current_setting('pkg2.fault', true) = 'receipt'
           AND NEW.accepted_coaching_decision ? 'goal_plan_receipt' THEN
          RAISE EXCEPTION 'pkg2_receipt_fault';
        END IF;
        RETURN NEW;
      END;
      $fault$;
      DROP TRIGGER IF EXISTS pkg2_receipt_fault ON public.sms_inbound_coach_jobs;
      CREATE TRIGGER pkg2_receipt_fault
      BEFORE UPDATE ON public.sms_inbound_coach_jobs
      FOR EACH ROW
      EXECUTE FUNCTION public.pkg2_receipt_fault();
    `);
    const clerk = `p2_receipt_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    const client = await pool.connect();
    let failed = false;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('pkg2.fault', 'receipt', true)");
      await client.query("SELECT public.v2_execute_goal_plan($1, $2, $3, $4)", [clerk, sid, job.token, job.revision]);
      await client.query("COMMIT");
    } catch (error) {
      failed = true;
      await client.query("ROLLBACK");
      expect(String((error as { message?: string }).message)).toContain("pkg2_receipt_fault");
    } finally {
      client.release();
      await pool.query("DROP TRIGGER IF EXISTS pkg2_receipt_fault ON public.sms_inbound_coach_jobs");
    }
    expect(failed).toBe(true);
    expect(await countCommitments(clerk)).toBe(0);
  });

  it("rejects an execute that waits until the lease expires", async () => {
    const clerk = `p2_wait_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      lease: "clock_timestamp() + interval '1 second'",
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    const holder = await pool.connect();
    const worker = await pool.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT message_sid FROM public.sms_inbound_coach_jobs WHERE message_sid = $1 FOR UPDATE", [sid]);
    const pending = worker.query("SELECT public.v2_execute_goal_plan($1, $2, $3, $4) AS result", [clerk, sid, job.token, job.revision]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await holder.query("COMMIT");
    const result = (await pending).rows[0]?.result as Result;
    holder.release();
    worker.release();
    expect(result.reason).toBe("turn_lost");
    expect(await countCommitments(clerk)).toBe(0);
  }, 20000);

  it("preserves schedule receipts and goal receipts across decision saves", async () => {
    const clerk = `p2_sched_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const token = randomUUID();
    const authorization = buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: sid,
      state: "authorized",
      operations: creates(1),
    });
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, member_turn_token, member_turn_lease_until, status, updated_at, accepted_coaching_decision
       ) VALUES ($1, $2, $3, clock_timestamp() + interval '10 minutes', 'processing', clock_timestamp(), $4::jsonb)`,
      [sid, clerk, token, JSON.stringify({ revision: 1, goal_change: null, goal_plan_authorization: authorization })]
    );
    const schedule = await pool.query(
      "SELECT public.v2_upsert_sms_comms_preferences($1, $2::jsonb) AS result",
      [clerk, JSON.stringify({
        inbound_commit: {
          seen: { weekly_schedule: null, pause_indefinite: false, cadence_override: null, weekend_send_policy: null },
          depends_on_timezone: false,
          preserve_legacy_frequency: false,
          converts_null_schedule: false,
          pause_uses_requested_zone: false,
          effective_timezone_known: true,
          schedule_mode: "none",
          pause_action: "none",
          timezone_action: "none",
          cadence_action: "none",
          anchored_at: new Date().toISOString(),
          expected_revision: "1",
          message_sid: sid,
          turn_token: token,
        },
      })]
    );
    expect(schedule.rows[0]?.result.inbound_receipt).toBe(true);
    const saved = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 2) AS revision",
      [sid, token, JSON.stringify({
        goal_change: null,
        goal_plan_authorization: authorization,
        text_schedule_result: { version: "forged" },
        text_schedule_plan: { version: "text_schedule_plan_v1", inquiry: "none", commit: null, withheld: null },
      })]
    );
    expect(saved.rows[0]?.revision).toBe(3);
    const afterSave = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(afterSave.rows[0]?.decision.text_schedule_result.version).toBe("text_schedule_result_v1");
    expect(afterSave.rows[0]?.decision.text_schedule_plan.version).toBe("text_schedule_plan_v1");

    const goalSid = `SM${randomUUID().replace(/-/g, "")}`;
    const goalJob = await ownJob({
      clerk,
      sid: goalSid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: goalSid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    expect((await execute(clerk, goalJob.sid, goalJob.token, goalJob.revision)).outcome).toBe("committed");
    await pool.query(
      "SELECT public.v2_upsert_sms_comms_preferences($1, $2::jsonb)",
      [clerk, JSON.stringify({
        inbound_commit: {
          seen: { weekly_schedule: null, pause_indefinite: false, cadence_override: null, weekend_send_policy: null },
          depends_on_timezone: false,
          preserve_legacy_frequency: false,
          converts_null_schedule: false,
          pause_uses_requested_zone: false,
          effective_timezone_known: true,
          schedule_mode: "none",
          pause_action: "none",
          timezone_action: "none",
          cadence_action: "none",
          anchored_at: new Date().toISOString(),
          expected_revision: "2",
          message_sid: goalSid,
          turn_token: goalJob.token,
        },
      })]
    );
    const both = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [goalSid]);
    expect(both.rows[0]?.decision.goal_plan_receipt.plan_id).toBeTruthy();
    expect(both.rows[0]?.decision.text_schedule_result.version).toBe("text_schedule_result_v1");

    const stale = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 1) AS revision",
      [goalSid, goalJob.token, JSON.stringify({ goal_change: null })]
    );
    expect(stale.rows[0]?.revision).toBeNull();
  });

  it("refuses a singular goal change beside a compound authorization and direct forged receipts", async () => {
    const clerk = `p2_compat_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const token = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, member_turn_token, member_turn_lease_until, status, updated_at, accepted_coaching_decision
       ) VALUES ($1, $2, $3, clock_timestamp() + interval '10 minutes', 'processing', clock_timestamp(), '{"revision":1}'::jsonb)`,
      [sid, clerk, token]
    );
    const both = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 1) AS revision",
      [sid, token, JSON.stringify({
        goal_change: { goal_change: { intent: "add_coached" } },
        goal_plan_authorization: { version: "goal_plan_authorization_v1" },
      })]
    );
    expect(both.rows[0]?.revision).toBeNull();
    const singular = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 1) AS revision",
      [sid, token, JSON.stringify({ goal_change: { goal_change: { intent: "none" } }, goal_plan_authorization: null })]
    );
    expect(singular.rows[0]?.revision).toBe(2);
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET accepted_coaching_decision = accepted_coaching_decision || '{"goal_plan_receipt":{"plan_id":"forged"}}'::jsonb
       WHERE message_sid = $1`,
      [sid]
    );
    const forged = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(forged.rows[0]?.decision.goal_plan_receipt).toBeUndefined();
    const privilege = await pool.query(
      "SELECT has_function_privilege('anon', 'public.v2_execute_goal_plan(text,text,uuid,integer)', 'EXECUTE') AS allowed"
    );
    expect(privilege.rows[0]?.allowed).toBe(false);
  });

  it("records durable per-operation event identity", async () => {
    const clerk = `p2_events_${randomUUID()}`;
    const planId = randomUUID();
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const outgoing = await goal({ clerk, title: "Outgoing", behavior: "Outgoing action" });
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: sid,
      state: "authorized",
      operations: [
        {
          op_id: "n1",
          type: "replace_new",
          cadence: "daily",
          alias: "new:1",
          target_goal_id: outgoing.id,
          expected_updated_at: outgoing.updatedAt,
          action: "Incoming action",
          title: "Incoming",
        },
        {
          op_id: "u1",
          type: "purpose",
          target_alias: "new:1",
          depends_on: ["n1"],
          purpose_posture: "established",
          purpose_text: "Health",
        },
      ],
    });
    const job = await ownJob({ clerk, sid, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.outcome).toBe("committed");
    expect(result.receipt?.transaction_id).toBeTruthy();
    expect(result.receipt?.operations[1]?.event_key).toBeNull();
    const events = await pool.query(
      `SELECT idempotency_key, payload_json->>'request_id' AS request_id, occurred_at
       FROM public.v2_commitment_event
       WHERE clerk_user_id = $1
       ORDER BY occurred_at, idempotency_key`,
      [clerk]
    );
    expect(events.rows.map((row) => row.request_id)).toEqual([
      `gp2:${planId}:1/1:1:n1`,
      `gp2:${planId}:1/1:1:n1`,
    ]);
    expect(result.receipt?.event_group_size).toBe(1);
    expect(String(events.rows[1]?.idempotency_key)).toContain(":incoming");
    expect(String(events.rows[0]?.idempotency_key)).toContain(`goal_op:v1:${clerk.length}:${clerk}:`);
  });

  it("does not treat a missing operation or a missing replacement pair as a complete group", async () => {
    const clerk = `p2_group_${randomUUID()}`;
    const planId = randomUUID();
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId,
        originatingMessageSid: sid,
        state: "authorized",
        operations: creates(3),
      }),
    });
    const committed = await execute(clerk, job.sid, job.token, job.revision);
    expect(committed.outcome).toBe("committed");
    expect(committed.receipt?.event_group_size).toBe(3);
    const stored = await pool.query(
      `SELECT payload_json->>'request_id' AS request_id
       FROM public.v2_commitment_event
       WHERE clerk_user_id = $1
       ORDER BY payload_json->>'request_id'`,
      [clerk]
    );
    expect(stored.rows.map((row) => row.request_id)).toEqual([
      `gp2:${planId}:1/3:0:c1`,
      `gp2:${planId}:2/3:0:c2`,
      `gp2:${planId}:3/3:0:c3`,
    ]);
    await pool.query(
      "DELETE FROM public.v2_commitment_event WHERE clerk_user_id = $1 AND payload_json->>'request_id' = $2",
      [clerk, `gp2:${planId}:2/3:0:c2`]
    );
    const partial = await execute(clerk, job.sid, job.token, 2);
    expect(partial.reason).toBe("partial_evidence");
    expect(await countCommitments(clerk)).toBe(3);

    const replaceClerk = `p2_pair_${randomUUID()}`;
    const replacePlan = randomUUID();
    const replaceSid = `SM${randomUUID().replace(/-/g, "")}`;
    const outgoing = await goal({ clerk: replaceClerk, title: "Out", behavior: "Out action" });
    const replaceJob = await ownJob({
      clerk: replaceClerk,
      sid: replaceSid,
      authorization: buildGoalPlanAuthorization({
        planId: replacePlan,
        originatingMessageSid: replaceSid,
        state: "authorized",
        operations: [{
          op_id: "n1",
          type: "replace_new",
          cadence: "daily",
          alias: "new:1",
          target_goal_id: outgoing.id,
          expected_updated_at: outgoing.updatedAt,
          action: "In action",
          title: "In",
        }],
      }),
    });
    expect((await execute(replaceClerk, replaceJob.sid, replaceJob.token, replaceJob.revision)).outcome).toBe("committed");
    await pool.query(
      "DELETE FROM public.v2_commitment_event WHERE clerk_user_id = $1 AND idempotency_key LIKE '%:incoming'",
      [replaceClerk]
    );
    const missingPair = await execute(replaceClerk, replaceJob.sid, replaceJob.token, 2);
    expect(missingPair.reason).toBe("partial_evidence");
    expect(await countCommitments(replaceClerk)).toBe(2);
  });

  it("replays an unchanged operation from its original event instead of mutating again", async () => {
    const clerk = `p2_unchanged_${randomUUID()}`;
    const planId = randomUUID();
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const paused = await goal({ clerk, status: "paused", title: "Rest", behavior: "Rest action" });
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId,
        originatingMessageSid: sid,
        state: "authorized",
        operations: [
          { op_id: "p1", type: "pause", target_goal_id: paused.id, expected_updated_at: paused.updatedAt },
          { op_id: "c1", type: "create_active", alias: "new:1", action: "Move", title: "Move" , cadence: "daily"},
        ],
      }),
    });
    const committed = await execute(clerk, job.sid, job.token, job.revision);
    expect(committed.outcome).toBe("committed");
    expect(committed.receipt?.operations[0]?.outcome).toBe("unchanged");
    expect(committed.receipt?.operations[0]?.request_id).toBe(`gp2:${planId}:1/2:0:p1`);
    expect(committed.receipt?.event_group_size).toBe(2);
    const before = await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE clerk_user_id = $1", [clerk]);
    const replay = await execute(clerk, job.sid, job.token, 2);
    expect(replay.outcome).toBe("replayed");
    expect(replay.receipt?.operations[0]?.outcome).toBe("unchanged");
    const after = await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE clerk_user_id = $1", [clerk]);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    const status = await pool.query("SELECT status FROM public.v2_commitment WHERE id = $1", [paused.id]);
    expect(status.rows[0]?.status).toBe("paused");
    expect(await countCommitments(clerk)).toBe(2);
    await pool.query(`
      DO $$ BEGIN
        PERFORM set_config('summitt.decision_authority', 'receipt', true);
        UPDATE public.sms_inbound_coach_jobs
        SET accepted_coaching_decision = accepted_coaching_decision - 'goal_plan_receipt'
        WHERE message_sid = '${sid}';
      END $$;
    `);
    const fromEvents = await execute(clerk, job.sid, job.token, 2);
    expect(fromEvents.outcome).toBe("replayed");
    expect(fromEvents.reason).toBe("receipt_unavailable");
    expect(fromEvents.receipt).toBeNull();
    expect(fromEvents.event_group?.operations?.[0]?.outcome).toBe("unchanged");
    const afterEvents = await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE clerk_user_id = $1", [clerk]);
    expect(afterEvents.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it("replays a purpose-only plan and a withdrawn plan without running them again", async () => {
    const clerk = `p2_purpose_${randomUUID()}`;
    const host = await goal({ clerk, title: "Host", behavior: "Host action" });
    const planId = randomUUID();
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: sid,
      state: "authorized",
      operations: [{
        op_id: "u1",
        type: "purpose",
        target_goal_id: host.id,
        expected_updated_at: host.updatedAt,
        purpose_posture: "established",
        purpose_text: "Family",
      }],
    });
    const job = await ownJob({ clerk, sid, authorization });
    const committed = await execute(clerk, job.sid, job.token, job.revision);
    expect(committed.outcome).toBe("committed");
    expect(committed.receipt?.event_group_size).toBe(0);
    const events = await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE clerk_user_id = $1", [clerk]);
    expect(events.rows[0]?.n).toBe(0);
    await pool.query(
      `UPDATE public.v2_commitment
       SET overarching_objective = 'Later purpose', objective_posture = 'established', updated_at = clock_timestamp()
       WHERE id = $1`,
      [host.id]
    );
    const replay = await execute(clerk, job.sid, job.token, 2);
    expect(replay.outcome).toBe("replayed");
    const purpose = await pool.query("SELECT overarching_objective FROM public.v2_commitment WHERE id = $1", [host.id]);
    expect(purpose.rows[0]?.overarching_objective).toBe("Later purpose");
    const other = await ownJob({ clerk, authorization });
    expect((await execute(clerk, other.sid, other.token, other.revision)).outcome).toBe("replayed");

    const withdrawnId = randomUUID();
    const withdrawnOrigin = `SM${randomUUID().replace(/-/g, "")}`;
    const withdrawnAuth = buildGoalPlanAuthorization({
      planId: withdrawnId,
      originatingMessageSid: withdrawnOrigin,
      state: "withdraw",
      operations: creates(1),
    });
    await ownJob({
      clerk,
      sid: withdrawnOrigin,
      authorization: { ...withdrawnAuth, state: "authorized" },
      token: randomUUID(),
    });
    const withdrawJob = await ownJob({ clerk, authorization: withdrawnAuth });
    expect((await execute(clerk, withdrawJob.sid, withdrawJob.token, withdrawJob.revision)).outcome).toBe("withdrawn");
    const again = await ownJob({ clerk, authorization: { ...withdrawnAuth, state: "authorized" } });
    const blocked = await execute(clerk, again.sid, again.token, again.revision);
    expect(blocked.reason).toBe("withdrawn");
    expect(await countCommitments(clerk)).toBe(1);
  });

  it("rejects a confirming payload that the origin did not persist", async () => {
    const clerk = `p2_origin_mismatch_${randomUUID()}`;
    const planId = randomUUID();
    const origin = `SM${randomUUID().replace(/-/g, "")}`;
    const stored = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: origin,
      state: "authorized",
      operations: [{ op_id: "c1", type: "create_active", alias: "new:1", action: "Stored action", title: "Stored" , cadence: "daily"}],
    });
    await ownJob({ clerk, sid: origin, authorization: stored, status: "sent", sentAt: new Date().toISOString(), token: randomUUID() });
    const different = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: origin,
      state: "authorized",
      operations: [{ op_id: "c1", type: "create_active", alias: "new:1", action: "Other action", title: "Other" , cadence: "daily"}],
    });
    const confirming = await ownJob({ clerk, authorization: different });
    const mismatch = await execute(clerk, confirming.sid, confirming.token, confirming.revision);
    expect(mismatch.reason).toBe("origin_mismatch");

    const bareOrigin = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, status, updated_at, accepted_coaching_decision
       ) VALUES ($1, $2, 'sent', clock_timestamp(), '{"revision":1}'::jsonb)`,
      [bareOrigin, clerk]
    );
    const invented = await ownJob({
      clerk,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: bareOrigin,
        state: "authorized",
        operations: creates(1),
      }),
    });
    expect((await execute(clerk, invented.sid, invented.token, invented.revision)).reason).toBe("origin_unavailable");
    expect(await countCommitments(clerk)).toBe(0);
  });

  it("keeps schedule and goal receipts when a tokenless save waits on the row lock", async () => {
    const clerk = `p2_tokenless_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const planId = randomUUID();
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId,
        originatingMessageSid: sid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    expect((await execute(clerk, sid, job.token, job.revision)).outcome).toBe("committed");
    await pool.query(
      "SELECT public.v2_upsert_sms_comms_preferences($1, $2::jsonb)",
      [clerk, JSON.stringify({
        inbound_commit: {
          seen: { weekly_schedule: null, pause_indefinite: false, cadence_override: null, weekend_send_policy: null },
          depends_on_timezone: false,
          preserve_legacy_frequency: false,
          converts_null_schedule: false,
          pause_uses_requested_zone: false,
          effective_timezone_known: true,
          schedule_mode: "none",
          pause_action: "none",
          timezone_action: "none",
          cadence_action: "none",
          anchored_at: new Date().toISOString(),
          expected_revision: "2",
          message_sid: sid,
          turn_token: job.token,
        },
      })]
    );
    const holder = await pool.connect();
    const worker = await pool.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT message_sid FROM public.sms_inbound_coach_jobs WHERE message_sid = $1 FOR UPDATE", [sid]);
    const pending = worker.query(
      "SELECT public.v2_save_tokenless_accepted_decision($1, $2::jsonb, 3) AS revision",
      [sid, JSON.stringify({
        goal_change: null,
        brief: { kept: false },
        text_schedule_result: { version: "forged" },
        goal_plan_receipt: { plan_id: "forged" },
      })]
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await holder.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET accepted_coaching_decision = accepted_coaching_decision
         || jsonb_build_object('text_schedule_result', jsonb_build_object('version', 'text_schedule_result_v1', 'message_sid', $2::text), 'revision', 4)
       WHERE message_sid = $1`,
      [sid, sid]
    );
    await holder.query("COMMIT");
    const raced = await pending;
    holder.release();
    worker.release();
    expect(raced.rows[0]?.revision).toBeNull();
    const racedRow = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(racedRow.rows[0]?.decision.text_schedule_result.version).toBe("text_schedule_result_v1");
    expect(racedRow.rows[0]?.decision.goal_plan_receipt.plan_id).toBe(planId);
    expect(racedRow.rows[0]?.decision.revision).toBe(4);

    const saved = await pool.query(
      "SELECT public.v2_save_tokenless_accepted_decision($1, $2::jsonb, 4) AS revision",
      [sid, JSON.stringify({
        goal_change: null,
        brief: { kept: true },
        text_schedule_result: { version: "forged" },
        goal_plan_receipt: { plan_id: "forged" },
        goal_plan_resolution: { status: "withdrawn" },
      })]
    );
    expect(saved.rows[0]?.revision).toBe(5);
    const after = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(after.rows[0]?.decision.text_schedule_result.message_sid).toBe(sid);
    expect(after.rows[0]?.decision.goal_plan_receipt.plan_id).toBe(planId);
    expect(after.rows[0]?.decision.goal_plan_resolution.status).toBe("consumed");
    expect(after.rows[0]?.decision.brief.kept).toBe(true);
  });

  it("does not renew an expired lease after a member-lock wait or a saver lock wait", async () => {
    const clerk = `p2_member_wait_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      lease: "clock_timestamp() + interval '1 second'",
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    const holder = await pool.connect();
    const worker = await pool.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT public.v2_lock_member_goal_mutation($1)", [clerk]);
    const pending = worker.query(
      "SELECT public.v2_execute_goal_plan($1, $2, $3, $4) AS result",
      [clerk, sid, job.token, job.revision]
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await holder.query("COMMIT");
    const result = (await pending).rows[0]?.result as Result;
    holder.release();
    worker.release();
    expect(result.reason).toBe("turn_lost");
    expect(await countCommitments(clerk)).toBe(0);

    const saveClerk = `p2_saver_wait_${randomUUID()}`;
    const saveSid = `SM${randomUUID().replace(/-/g, "")}`;
    const token = randomUUID();
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, member_turn_token, member_turn_lease_until, status, updated_at, accepted_coaching_decision
       ) VALUES ($1, $2, $3, clock_timestamp() + interval '1 second', 'processing', clock_timestamp(), '{"revision":1,"goal_change":null}'::jsonb)`,
      [saveSid, saveClerk, token]
    );
    const saveHolder = await pool.connect();
    const saveWorker = await pool.connect();
    await saveHolder.query("BEGIN");
    await saveHolder.query("SELECT message_sid FROM public.sms_inbound_coach_jobs WHERE message_sid = $1 FOR UPDATE", [saveSid]);
    const savePending = saveWorker.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 1) AS revision",
      [saveSid, token, JSON.stringify({ goal_change: null, brief: { ok: true } })]
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await saveHolder.query("COMMIT");
    const saved = await savePending;
    saveHolder.release();
    saveWorker.release();
    expect(saved.rows[0]?.revision).toBeNull();
    const lease = await pool.query(
      "SELECT member_turn_lease_until <= clock_timestamp() AS expired FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [saveSid]
    );
    expect(lease.rows[0]?.expired).toBe(true);
  }, 20000);

  it("stops an old singular goal change on a job that already holds a compound plan", async () => {
    const clerk = `p2_old_app_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    expect((await execute(clerk, job.sid, job.token, job.revision)).outcome).toBe("committed");
    const before = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    const singular = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 2) AS revision",
      [sid, job.token, JSON.stringify({
        ...before.rows[0]?.decision,
        goal_change: { goal_change: { intent: "add_coached" } },
      })]
    );
    expect(singular.rows[0]?.revision).toBeNull();
    await expect(pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET accepted_coaching_decision = accepted_coaching_decision || '{"goal_change":{"goal_change":{"intent":"add_coached"}}}'::jsonb
       WHERE message_sid = $1`,
      [sid]
    )).rejects.toThrow(/compound_plan_singular_blocked/);
    const reply = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 2) AS revision",
      [sid, job.token, JSON.stringify({
        goal_change: null,
        goal_request_id: "req-reply",
        outbound_reply: { body: "Still here" },
      })]
    );
    expect(reply.rows[0]?.revision).toBe(3);
    await pool.query("UPDATE public.sms_inbound_coach_jobs SET updated_at = clock_timestamp() WHERE message_sid = $1", [sid]);
    const after = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(after.rows[0]?.decision.goal_plan_receipt.plan_id).toBe(before.rows[0]?.decision.goal_plan_receipt.plan_id);
    expect(after.rows[0]?.decision.goal_plan_authorization.canonical).toEqual(before.rows[0]?.decision.goal_plan_authorization.canonical);
    expect(after.rows[0]?.decision.goal_change).toBeNull();
    expect(await countCommitments(clerk)).toBe(1);
  });

  it("rejects a receipt that was suppressed or rewritten and a withdrawal that invents one", async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.pkg2_receipt_shape()
      RETURNS trigger LANGUAGE plpgsql AS $fault$
      BEGIN
        IF EXISTS (SELECT 1 FROM public.pkg2_receipt_mode WHERE mode = 'zero')
           AND NEW.accepted_coaching_decision ? 'goal_plan_receipt' THEN
          RETURN NULL;
        END IF;
        IF EXISTS (SELECT 1 FROM public.pkg2_receipt_mode WHERE mode = 'receipt')
           AND jsonb_typeof(NEW.accepted_coaching_decision->'goal_plan_receipt') = 'object' THEN
          NEW.accepted_coaching_decision := jsonb_set(NEW.accepted_coaching_decision, '{goal_plan_receipt,tampered}', 'true'::jsonb, true);
        END IF;
        IF EXISTS (SELECT 1 FROM public.pkg2_receipt_mode WHERE mode = 'resolution')
           AND jsonb_typeof(NEW.accepted_coaching_decision->'goal_plan_resolution') = 'object' THEN
          NEW.accepted_coaching_decision := jsonb_set(NEW.accepted_coaching_decision, '{goal_plan_resolution,tampered}', 'true'::jsonb, true);
        END IF;
        RETURN NEW;
      END;
      $fault$;
      CREATE TABLE IF NOT EXISTS public.pkg2_receipt_mode (mode text PRIMARY KEY);
      DELETE FROM public.pkg2_receipt_mode;
      DROP TRIGGER IF EXISTS pkg2_receipt_shape ON public.sms_inbound_coach_jobs;
      CREATE TRIGGER pkg2_receipt_shape
      BEFORE UPDATE ON public.sms_inbound_coach_jobs
      FOR EACH ROW EXECUTE FUNCTION public.pkg2_receipt_shape();
    `);
    const run = async (mode: string) => {
      const clerk = `p2_shape_${mode}_${randomUUID()}`;
      const sid = `SM${randomUUID().replace(/-/g, "")}`;
      const job = await ownJob({
        clerk,
        sid,
        authorization: buildGoalPlanAuthorization({
          planId: randomUUID(),
          originatingMessageSid: sid,
          state: "authorized",
          operations: creates(1),
        }),
      });
      await pool.query("DELETE FROM public.pkg2_receipt_mode");
      await pool.query("INSERT INTO public.pkg2_receipt_mode (mode) VALUES ($1)", [mode]);
      let failed = false;
      try {
        await execute(clerk, job.sid, job.token, job.revision);
      } catch (error) {
        failed = true;
        expect(String((error as { message?: string }).message)).toContain("goal_plan_aborted");
      }
      expect(failed).toBe(true);
      expect(await countCommitments(clerk)).toBe(0);
    };
    await run("zero");
    await run("receipt");
    await run("resolution");
    await pool.query("DELETE FROM public.pkg2_receipt_mode");
    await pool.query("DROP TRIGGER IF EXISTS pkg2_receipt_shape ON public.sms_inbound_coach_jobs");

    const clerk = `p2_withdraw_receipt_${randomUUID()}`;
    const origin = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: origin,
      state: "withdraw",
      operations: creates(1),
    });
    await ownJob({ clerk, sid: origin, authorization: { ...authorization, state: "authorized" }, token: randomUUID() });
    const job = await ownJob({ clerk, authorization });
    const withdrawn = await execute(clerk, job.sid, job.token, job.revision);
    expect(withdrawn.outcome).toBe("withdrawn");
    expect(withdrawn.receipt).toBeNull();
    const stored = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [job.sid]);
    expect(stored.rows[0]?.decision.goal_plan_resolution.status).toBe("withdrawn");
    expect(stored.rows[0]?.decision.goal_plan_receipt).toBeUndefined();
  });

  it("aborts a null or wrong primitive outcome even when that call wrote a row", async () => {
    await pool.query("CREATE TABLE IF NOT EXISTS public.pkg2_receipt_mode (mode text PRIMARY KEY)");
    const cadence = readFileSync(join(process.cwd(), "supabase/migrations/20261207180000_v2_goal_cadence.sql"), "utf8");
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.v2_apply_goal_operation(
        p_clerk_user_id text, p_operation text, p_request_id text,
        p_commitment_id uuid DEFAULT NULL, p_behavior_statement text DEFAULT NULL,
        p_title text DEFAULT NULL, p_expected_updated_at timestamptz DEFAULT NULL,
        p_incoming_commitment_id uuid DEFAULT NULL, p_incoming_expected_updated_at timestamptz DEFAULT NULL,
        p_turn_message_sid text DEFAULT NULL, p_turn_token uuid DEFAULT NULL, p_cadence_kind text DEFAULT NULL
      ) RETURNS TABLE (
        outcome text, operation text, result_commitment_id uuid, result_incoming_commitment_id uuid,
        result_behavior_statement text, result_incoming_behavior_statement text,
        current_behavior_statement text, current_incoming_behavior_statement text,
        previous_behavior_statement text, goal_status text, current_goal_status text,
        incoming_goal_status text, current_incoming_goal_status text, current_deleted boolean,
        current_incoming_deleted boolean, current_active_count integer, result_updated_at timestamptz,
        current_updated_at timestamptz, result_incoming_updated_at timestamptz,
        current_incoming_updated_at timestamptz, applied_at timestamptz
      ) LANGUAGE plpgsql AS $stub$
      BEGIN
        IF EXISTS (SELECT 1 FROM public.pkg2_receipt_mode WHERE mode IN ('wrote', 'reject_after_write')) THEN
          INSERT INTO public.v2_commitment (
            clerk_user_id, status, title, commitment_type, behavior_statement, cadence_kind, source
          ) VALUES (p_clerk_user_id, 'active', 'Stub', 'accountability', 'Stub action', 'daily', 'member_goal');
          INSERT INTO public.v2_commitment_event (
            clerk_user_id, commitment_id, event_type, source, idempotency_key, payload_json
          )
          SELECT p_clerk_user_id, id, 'goal_created_active', 'server', 'stub:' || id::text, '{}'::jsonb
          FROM public.v2_commitment
          WHERE clerk_user_id = p_clerk_user_id
          ORDER BY created_at DESC
          LIMIT 1;
        END IF;
        outcome := CASE
          WHEN EXISTS (SELECT 1 FROM public.pkg2_receipt_mode WHERE mode = 'null') THEN NULL
          WHEN EXISTS (SELECT 1 FROM public.pkg2_receipt_mode WHERE mode = 'reject_after_write') THEN 'conflict_imagined'
          ELSE 'paused'
        END;
        operation := p_operation;
        RETURN NEXT;
        RETURN;
      END;
      $stub$;
    `);
    try {
      for (const mode of ["null", "wrong", "wrote", "reject_after_write"]) {
        const clerk = `p2_stub_${mode}_${randomUUID()}`;
        const sid = `SM${randomUUID().replace(/-/g, "")}`;
        const job = await ownJob({
          clerk,
          sid,
          authorization: buildGoalPlanAuthorization({
            planId: randomUUID(),
            originatingMessageSid: sid,
            state: "authorized",
            operations: creates(1),
          }),
        });
        await pool.query("DELETE FROM public.pkg2_receipt_mode");
        await pool.query("INSERT INTO public.pkg2_receipt_mode (mode) VALUES ($1)", [mode]);
        let failed = false;
        try {
          await execute(clerk, job.sid, job.token, job.revision);
        } catch (error) {
          failed = true;
          expect(String((error as { message?: string }).message)).toContain("goal_plan_aborted");
        }
        expect(failed).toBe(true);
        expect(await countCommitments(clerk)).toBe(0);
      }
    } finally {
      await pool.query("DELETE FROM public.pkg2_receipt_mode");
      await pool.query(extractDollarFunction(cadence, "CREATE OR REPLACE FUNCTION public.v2_apply_goal_operation("));
    }
  });

  it("keeps same-goal order and still pauses independent goals before new activations", async () => {
    const clerk = `p2_order_${randomUUID()}`;
    const goalRow = await goal({ clerk, title: "Same", behavior: "Same action" });
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations: [
          { op_id: "r1", type: "refine", target_goal_id: goalRow.id, expected_updated_at: goalRow.updatedAt, action: "Same action plus", title: "Same" },
          { op_id: "p1", type: "pause", target_goal_id: goalRow.id, expected_updated_at: goalRow.updatedAt },
          { op_id: "c1", type: "create_active", alias: "new:1", action: "Other", title: "Other" , cadence: "daily"},
        ],
      }),
    });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.outcome).toBe("committed");
    expect(result.receipt?.execution_order?.slice(0, 2)).toEqual(["r1", "p1"]);
    const paused = await pool.query("SELECT status FROM public.v2_commitment WHERE id = $1", [goalRow.id]);
    expect(paused.rows[0]?.status).toBe("paused");
    expect(await activeIds(clerk)).toHaveLength(1);
  });

  it("does not execute when only the incoming replacement event survives", async () => {
    const clerk = `p2_primary_missing_${randomUUID()}`;
    const planId = randomUUID();
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const outgoing = await goal({ clerk, title: "Out", behavior: "Out action" });
    const request = `gp2:${planId}:1/1:1:n1`;
    const key = `goal_op:v1:${clerk.length}:${clerk}:${request.length}:${request}:incoming`;
    await pool.query(
      `INSERT INTO public.v2_commitment_event (
         clerk_user_id, commitment_id, event_type, source, idempotency_key, payload_json
       ) VALUES ($1, $2, 'goal_replaced', 'server', $3, $4::jsonb)`,
      [clerk, outgoing.id, key, JSON.stringify({ operation: "replace", request_id: request, clerk_user_id: clerk, role: "incoming" })]
    );
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId,
        originatingMessageSid: sid,
        state: "authorized",
        operations: [{
          op_id: "n1",
          type: "replace_new",
          cadence: "daily",
          alias: "new:1",
          target_goal_id: outgoing.id,
          expected_updated_at: outgoing.updatedAt,
          action: "In action",
          title: "In",
        }],
      }),
    });
    expect((await execute(clerk, job.sid, job.token, job.revision)).reason).toBe("partial_evidence");
    expect(await countCommitments(clerk)).toBe(1);
  });

  it("does not let a tokenless save install or advance compound authorization", async () => {
    const clerk = `p2_tokenless_auth_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const planId = randomUUID();
    const pending = buildGoalPlanAuthorization({
      planId,
      originatingMessageSid: sid,
      state: "pending",
      operations: creates(1),
    });
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, status, updated_at, accepted_coaching_decision
       ) VALUES ($1, $2, 'processing', clock_timestamp(), '{"revision":1,"goal_change":null}'::jsonb)`,
      [sid, clerk]
    );
    const installed = await pool.query(
      "SELECT public.v2_save_tokenless_accepted_decision($1, $2::jsonb, 1) AS revision",
      [sid, JSON.stringify({ goal_change: null, goal_plan_authorization: pending })]
    );
    expect(installed.rows[0]?.revision).toBe(2);
    const bare = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(bare.rows[0]?.decision.goal_plan_authorization).toBeUndefined();

    const token = randomUUID();
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET member_turn_token = $2, member_turn_lease_until = clock_timestamp() + interval '10 minutes'
       WHERE message_sid = $1`,
      [sid, token]
    );
    const planted = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, 2) AS revision",
      [sid, token, JSON.stringify({ goal_change: null, goal_plan_authorization: pending })]
    );
    expect(planted.rows[0]?.revision).toBe(3);
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET accepted_coaching_decision = jsonb_set(accepted_coaching_decision, '{goal_plan_authorization}', $2::jsonb, true)
       WHERE message_sid = $1`,
      [sid, JSON.stringify({ ...pending, state: "authorized" })]
    );
    const direct = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(direct.rows[0]?.decision.goal_plan_authorization.state).toBe("pending");
    const advanced = await pool.query(
      "SELECT public.v2_save_tokenless_accepted_decision($1, $2::jsonb, 3) AS revision",
      [sid, JSON.stringify({
        goal_change: null,
        goal_plan_authorization: { ...pending, state: "authorized", canonical: { ...pending.canonical, operations: creates(2) } },
        goal_plan_resolution: { status: "withdrawn", plan_id: planId },
      })]
    );
    expect(advanced.rows[0]?.revision).toBe(4);
    const kept = await pool.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
    expect(kept.rows[0]?.decision.goal_plan_authorization.state).toBe("pending");
    expect(kept.rows[0]?.decision.goal_plan_authorization.canonical.operations).toHaveLength(1);
    expect(kept.rows[0]?.decision.goal_plan_resolution).toBeUndefined();
  });

  it("clears saver authority before a later statement in the same transaction", async () => {
    const clerk = `p2_flag_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const token = randomUUID();
    const pending = buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: sid,
      state: "pending",
      operations: creates(1),
    });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.sms_inbound_coach_jobs (
           message_sid, clerk_user_id, member_turn_token, member_turn_lease_until, status, updated_at, accepted_coaching_decision
         ) VALUES ($1, $2, $3, clock_timestamp() + interval '10 minutes', 'processing', clock_timestamp(),
           '{"goal_plan_authorization":{"forged":true},"goal_plan_receipt":{"plan_id":"forged"}}'::jsonb)`,
        [sid, clerk, token]
      );
      const planted = await client.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
      expect(planted.rows[0]?.decision.goal_plan_authorization).toBeUndefined();
      expect(planted.rows[0]?.decision.goal_plan_receipt).toBeUndefined();
      await client.query("UPDATE public.sms_inbound_coach_jobs SET accepted_coaching_decision = NULL WHERE message_sid = $1", [sid]);
      const saved = await client.query(
        "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, NULL) AS revision",
        [sid, token, JSON.stringify({ goal_change: null, goal_plan_authorization: pending })]
      );
      expect(saved.rows[0]?.revision).toBe(1);
      await client.query(
        `UPDATE public.sms_inbound_coach_jobs
         SET accepted_coaching_decision = jsonb_set(accepted_coaching_decision, '{goal_plan_authorization,state}', '"authorized"'::jsonb, true)
           || '{"goal_plan_receipt":{"plan_id":"forged"}}'::jsonb
         WHERE message_sid = $1`,
        [sid]
      );
      const setting = await client.query("SELECT current_setting('summitt.decision_authority', true) AS mode");
      expect(setting.rows[0]?.mode === "authorize" || setting.rows[0]?.mode === "receipt").toBe(false);
      const stored = await client.query("SELECT accepted_coaching_decision AS decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [sid]);
      expect(stored.rows[0]?.decision.goal_plan_authorization.state).toBe("pending");
      expect(stored.rows[0]?.decision.goal_plan_receipt).toBeUndefined();
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  it("pauses only after an earlier refinement that was waiting on another operation", async () => {
    const clerk = `p2_wait_order_${randomUUID()}`;
    const goalRow = await goal({ clerk, title: "Read", behavior: "Read for 30 minutes" });
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: sid,
      state: "authorized",
      operations: [
        {
          op_id: "r1",
          type: "refine",
          target_goal_id: goalRow.id,
          expected_updated_at: goalRow.updatedAt,
          action: "Read for 45 minutes",
          depends_on: ["c1"],
        },
        { op_id: "p1", type: "pause", target_goal_id: goalRow.id, expected_updated_at: goalRow.updatedAt },
        { op_id: "c1", type: "create_active", alias: "new:1", action: "Walk", title: "Walk", cadence: "daily" },
      ],
    });
    expect(authorization.canonical.operations.find((operation) => operation.op_id === "p1")?.depends_on).toContain("r1");
    const job = await ownJob({ clerk, sid, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.outcome).toBe("committed");
    expect(result.receipt?.execution_order).toEqual(["c1", "r1", "p1"]);
    const reading = await pool.query("SELECT behavior_statement, status FROM public.v2_commitment WHERE id = $1", [goalRow.id]);
    expect(reading.rows[0]).toMatchObject({ behavior_statement: "Read for 45 minutes", status: "paused" });
  });

  it("keeps a later-listed alias producer ahead of the operations that use it", async () => {
    const clerk = `p2_alias_order_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const authorization = buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: sid,
      state: "authorized",
      operations: [
        { op_id: "p1", type: "pause", target_alias: "new:1", depends_on: ["c1"] },
        { op_id: "r1", type: "refine", target_alias: "new:1", action: "Walk for 45 minutes", depends_on: ["c1"] },
        { op_id: "c1", type: "create_active", alias: "new:1", action: "Walk for 30 minutes", title: "Walk", cadence: "daily" },
      ],
    });
    const job = await ownJob({ clerk, sid, authorization });
    const result = await execute(clerk, job.sid, job.token, job.revision);
    expect(result.outcome).toBe("committed");
    expect(result.receipt?.execution_order).toEqual(["c1", "p1", "r1"]);
    const row = await pool.query("SELECT behavior_statement, status FROM public.v2_commitment WHERE clerk_user_id = $1", [clerk]);
    expect(row.rows[0]).toMatchObject({ behavior_statement: "Walk for 45 minutes", status: "paused" });
  });

  it("keeps the authorized goal version through an independent Goal Win", async () => {
    await pool.query(`
      ALTER TABLE public.v2_win ALTER COLUMN win_text DROP NOT NULL;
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
        ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS hidden_at timestamptz,
        ADD COLUMN IF NOT EXISTS hidden_reason text,
        ADD COLUMN IF NOT EXISTS user_edited_at timestamptz,
        ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
    `);
    const clerk = `p2_win_version_${randomUUID()}`;
    const goalRow = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    const win = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [clerk, JSON.stringify([{
        kind: "goal_win",
        accomplishment_id: randomUUID(),
        attribution: "independent",
        occurred_at: "2026-12-08T15:00:00.000Z",
        source_type: "manual",
        recognition_mode: "user_identified",
        action_fact: "Read for 20 minutes",
        display_title: "Read",
        display_body: "Read for 20 minutes",
        commitment_id: goalRow.id,
      }])]
    );
    expect(win.rows[0]?.outcome).toBe("recorded");
    expect(await versionOf(goalRow.id)).toBe(goalRow.updatedAt);
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: sid,
        state: "authorized",
        operations: [{
          op_id: "r1",
          type: "refine",
          target_goal_id: goalRow.id,
          expected_updated_at: goalRow.updatedAt,
          cadence: "non_daily",
        }],
      }),
    });
    const refined = await execute(clerk, job.sid, job.token, job.revision);
    expect(refined.outcome).toBe("committed");
    const after = await pool.query("SELECT behavior_statement, cadence_kind FROM public.v2_commitment WHERE id = $1", [goalRow.id]);
    expect(after.rows[0]).toMatchObject({ behavior_statement: "Read for 20 minutes", cadence_kind: "non_daily" });
    const fact = await pool.query("SELECT action_fact FROM public.v2_win WHERE clerk_user_id = $1", [clerk]);
    expect(fact.rows[0]?.action_fact).toBe("Read for 20 minutes");

    const edited = await goal({ clerk: `p2_win_stale_${randomUUID()}`, title: "Lift", behavior: "Lift for 20 minutes" });
    const staleClerk = `p2_win_stale_member_${randomUUID()}`;
    await pool.query("UPDATE public.v2_commitment SET clerk_user_id = $2 WHERE id = $1", [edited.id, staleClerk]);
    const staleVersion = await versionOf(edited.id);
    await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [staleClerk, JSON.stringify([{
        kind: "partial",
        accomplishment_id: randomUUID(),
        attribution: "independent",
        occurred_at: "2026-12-08T16:00:00.000Z",
        source_type: "manual",
        commitment_id: edited.id,
      }])]
    );
    expect(await versionOf(edited.id)).toBe(staleVersion);
    await pool.query(
      "UPDATE public.v2_commitment SET behavior_statement = 'Lift for 30 minutes', updated_at = clock_timestamp() WHERE id = $1",
      [edited.id]
    );
    const staleSid = `SM${randomUUID().replace(/-/g, "")}`;
    const staleJob = await ownJob({
      clerk: staleClerk,
      sid: staleSid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: staleSid,
        state: "authorized",
        operations: [{
          op_id: "r1",
          type: "refine",
          target_goal_id: edited.id,
          expected_updated_at: staleVersion,
          action: "Lift for 40 minutes",
        }],
      }),
    });
    expect((await execute(staleClerk, staleJob.sid, staleJob.token, staleJob.revision)).reason).toBe("stale_version");
    const wins = await pool.query("SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1", [clerk]);
    expect(wins.rows[0]?.n).toBe(1);
    const rejectedSid = `SM${randomUUID().replace(/-/g, "")}`;
    const rejected = await ownJob({
      clerk,
      sid: rejectedSid,
      authorization: buildGoalPlanAuthorization({
        planId: randomUUID(),
        originatingMessageSid: rejectedSid,
        state: "authorized",
        operations: creates(4),
      }),
    });
    expect((await execute(clerk, rejected.sid, rejected.token, rejected.revision)).reason).toBe("capacity");
    expect((await pool.query("SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1", [clerk])).rows[0]?.n).toBe(1);
  });

  it("runs model-shaped output through the parser, builder, saver, and executor", async () => {
    await pool.query(`
      ALTER TABLE public.v2_win ALTER COLUMN win_text DROP NOT NULL;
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
        ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS hidden_at timestamptz,
        ADD COLUMN IF NOT EXISTS hidden_reason text,
        ADD COLUMN IF NOT EXISTS user_edited_at timestamptz,
        ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
    `);
    const clerk = `p2_app_path_${randomUUID()}`;
    const first = await goal({ clerk, title: "Walk", behavior: "Walk for 20 minutes" });
    const second = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    for (const row of [first, second]) {
      await pool.query(
        `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
        [clerk, JSON.stringify([{
          kind: "goal_win",
          accomplishment_id: randomUUID(),
          attribution: "independent",
          occurred_at: "2026-12-08T15:00:00.000Z",
          source_type: "manual",
          recognition_mode: "user_identified",
          action_fact: row.id === first.id ? "Walk for 20 minutes" : "Read for 20 minutes",
          display_title: row.id === first.id ? "Walk" : "Read",
          display_body: row.id === first.id ? "Walk for 20 minutes" : "Read for 20 minutes",
          commitment_id: row.id,
        }])]
      );
    }
    const winsBefore = Number((await pool.query("SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1", [clerk])).rows[0]?.n);
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const planId = randomUUID();
    const model = {
      version: "sol_goal_change_semantic_v1",
      goal_change: {
        intent: "none",
        candidate_behavior_statement: null,
        pause_goal_id: null,
        goal_id: null,
        needs_clarification: false,
        requires_confirmation: false,
        member_meaning_summary: "Pause both and start three.",
        confirms_existing_pending: false,
        rejects_existing_pending: false,
        modifies_existing_pending_candidate: false,
      },
      concurrent_meaning: { planned_interruption: false, accountability_update: false },
      disposition: "authorized",
      confirms_plan_id: null,
      supersedes_plan_id: null,
      roster_scope: "all_active",
      answer_target: { kind: "none", plan_id: null, goal_id: null },
      operations: [
        { op_id: "p1", type: "pause", authority: "authorized", action: null, title: null, cadence: null, goal_id: first.id, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "roster" },
        { op_id: "p2", type: "pause", authority: "authorized", action: null, title: null, cadence: null, goal_id: second.id, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "roster" },
        { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift for 20 minutes", title: "Lift", cadence: "daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "roster" },
        { op_id: "c2", type: "create_active", authority: "authorized", action: "Stretch for 10 minutes", title: "Stretch", cadence: "daily", goal_id: null, alias: "new:2", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "roster" },
        { op_id: "c3", type: "create_active", authority: "authorized", action: "Write for 15 minutes", title: "Write", cadence: "non_daily", goal_id: null, alias: "new:3", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "roster" },
        { op_id: "u1", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:1", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: "Get stronger", depends_on: ["c1"], missing: null, group: "roster" },
      ],
    };
    const parsed = parseSemantic(model, {
      canonical_saved_behavior_statement: "Walk for 20 minutes",
      latest_inbound_text: "Pause both and start three new goals.",
      known_goal_ids: [first.id, second.id],
    });
    expect(parsed.ok).toBe(true);
    expect(parsed.result?.operations).toHaveLength(6);
    const authority = acceptInterpretedGoalAuthority({
      planId,
      messageSid: sid,
      interpreted: parsed.result!,
      goals: [first, second].map((row) => ({ id: row.id, updated_at: row.updatedAt, status: "active", statement: row.id === first.id ? "Walk for 20 minutes" : "Read for 20 minutes", title: null, cadence: "daily" as const })),
      activeGoalIds: [first.id, second.id],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(authority.goal_plan_authorization?.plan_id).toBe(planId);
    expect(authority.goal_change).toBeNull();
    const job = await ownJob({
      clerk,
      sid,
      produced: decisionFromInterpretedAuthority(planId, authority),
    });
    const executed = await execute(clerk, job.sid, job.token, job.revision);
    const writer = mapGoalPlanExecutionResult(executed, planId);
    expect(writer.goal_change_apply_authorized).toBe(false);
    expect(writer.execution_observation).toBe("verified");
    expect(writer.mutation_result).toBe("applied");
    expect(writer.persisted_revision).toBe(job.revision + 1);
    expect(writer.goal_plan?.operations?.map((row) => String((row as { type?: string }).type)).sort()).toEqual(["create_active", "create_active", "create_active", "pause", "pause", "purpose"]);
    expect(JSON.stringify(writer)).not.toContain("applied_operation");
    expect(executed.outcome).toBe("committed");
    const active = await pool.query(
      "SELECT title FROM public.v2_commitment WHERE clerk_user_id = $1 AND status = 'active' AND member_deleted_at IS NULL ORDER BY title",
      [clerk]
    );
    expect(active.rows.map((row) => row.title)).toEqual(["Lift", "Stretch", "Write"]);
    const paused = await pool.query(
      "SELECT id::text FROM public.v2_commitment WHERE clerk_user_id = $1 AND status = 'paused' ORDER BY title",
      [clerk]
    );
    expect(paused.rows.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
    expect(Number((await pool.query("SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1", [clerk])).rows[0]?.n)).toBe(winsBefore);
    const stored = await pool.query("SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [job.sid]);
    expect(stored.rows[0]?.accepted_coaching_decision?.goal_plan_receipt?.plan_id).toBe(planId);
    expect(stored.rows[0]?.accepted_coaching_decision?.goal_plan_resolution?.decision_revision).toBe(job.revision + 1);

    const yes = parseSemantic({
      ...model,
      disposition: "conversation",
      operations: [],
      goal_change: { ...model.goal_change, member_meaning_summary: "Yes." },
    }, {
      canonical_saved_behavior_statement: "Lift for 20 minutes",
      latest_inbound_text: "Yes",
      known_goal_ids: [],
    });
    expect(yes.ok).toBe(true);
    const yesAuthority = acceptInterpretedGoalAuthority({
      planId: randomUUID(),
      messageSid: `SM${randomUUID().replace(/-/g, "")}`,
      interpreted: yes.result!,
      goals: [],
      activeGoalIds: [],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(yesAuthority.goal_plan_authorization).toBeNull();
    expect(yesAuthority.goal_plan_held).toBeNull();
    expect((await activeIds(clerk)).length).toBe(3);

    const refineSid = `SM${randomUUID().replace(/-/g, "")}`;
    const refineModel = {
      ...model,
      roster_scope: "named",
      answer_target: { kind: "none", plan_id: null, goal_id: null },
      operations: [{
        op_id: "r1", type: "refine", authority: "authorized", action: "Lift for 30 minutes", title: "Lift", cadence: "daily",
        goal_id: (await pool.query("SELECT id::text FROM public.v2_commitment WHERE clerk_user_id = $1 AND title = 'Lift'", [clerk])).rows[0]?.id,
        alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "one",
      }],
    };
    const liftId = String(refineModel.operations[0]?.goal_id);
    const liftVersion = await versionOf(liftId);
    const refineParsed = parseSemantic(refineModel, {
      canonical_saved_behavior_statement: "Lift for 20 minutes",
      latest_inbound_text: "Make the lift 30 minutes.",
      known_goal_ids: [liftId],
    });
    expect(refineParsed.ok).toBe(true);
    const refineBuilt = buildGoalPlanFromSemantic({
      planId: randomUUID(),
      originatingMessageSid: refineSid,
      semantic: refineParsed.result!,
      goals: [{ id: liftId, updated_at: liftVersion, status: "active", statement: "Lift for 20 minutes", title: "Lift", cadence: "daily" }],
      activeGoalIds: await activeIds(clerk),
      nowMs: Date.parse("2026-12-10T12:05:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(refineBuilt.kind).toBe("authorized");
    if (refineBuilt.kind !== "authorized") return;
    const refineJob = await ownJob({ clerk, sid: refineSid, authorization: refineBuilt.authorization });
    expect((await execute(clerk, refineJob.sid, refineJob.token, refineJob.revision)).outcome).toBe("committed");
    expect((await pool.query("SELECT id::text FROM public.v2_commitment WHERE clerk_user_id = $1 AND behavior_statement = 'Lift for 30 minutes'", [clerk])).rows[0]?.id).toBe(liftId);

    expect(parseSemantic({ ...model, operations: undefined }, {
      canonical_saved_behavior_statement: "Walk for 20 minutes",
      latest_inbound_text: "broken",
      known_goal_ids: [first.id],
    }).ok).toBe(false);
  });

  it("pauses immediately, holds a deletion, and confirms it once", async () => {
    const clerk = `p2_held_${randomUUID()}`;
    const keep = await goal({ clerk, title: "Walk", behavior: "Walk for 20 minutes" });
    const drop = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const parsed = parseSemantic({
      version: "sol_goal_change_semantic_v1",
      goal_change: {
        intent: "none",
        candidate_behavior_statement: null,
        needs_clarification: false,
        requires_confirmation: false,
        confirms_existing_pending: false,
        rejects_existing_pending: false,
        modifies_existing_pending_candidate: false,
        member_meaning_summary: "Pause the walk and delete the reading.",
      },
      concurrent_meaning: { planned_interruption: false, accountability_update: false },
      disposition: "authorized",
      confirms_plan_id: null,
      supersedes_plan_id: null,
      roster_scope: "named",
      answer_target: { kind: "none", plan_id: null, goal_id: null },
      operations: [
        { op_id: "p1", type: "pause", authority: "authorized", action: null, title: null, cadence: null, goal_id: keep.id, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "pause" },
        { op_id: "d1", type: "delete", authority: "proposal", action: null, title: null, cadence: null, goal_id: drop.id, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "drop" },
      ],
    }, {
      canonical_saved_behavior_statement: "Walk for 20 minutes",
      latest_inbound_text: "Pause the walk and delete the reading.",
      known_goal_ids: [keep.id, drop.id],
    });
    expect(parsed.ok).toBe(true);
    const built = buildGoalPlanFromSemantic({
      planId: randomUUID(),
      originatingMessageSid: sid,
      semantic: parsed.result!,
      goals: [
        { id: keep.id, updated_at: keep.updatedAt, status: "active", statement: "Walk for 20 minutes", title: "Walk", cadence: "daily" },
        { id: drop.id, updated_at: drop.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" },
      ],
      activeGoalIds: [keep.id, drop.id],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(built.kind).toBe("authorized");
    if (built.kind !== "authorized" || !built.held) return;
    expect(built.authorization.canonical.operations.map((operation) => operation.type)).toEqual(["pause"]);
    expect(built.held.operations.map((operation) => operation.type)).toEqual(["delete"]);
    const origin = await ownJob({ clerk, sid, authorization: built.authorization, held: built.held });
    expect((await execute(clerk, origin.sid, origin.token, origin.revision)).outcome).toBe("committed");
    expect(await activeIds(clerk)).toEqual([drop.id]);
    const paused = await pool.query("SELECT status FROM public.v2_commitment WHERE id = $1", [keep.id]);
    const still = await pool.query("SELECT status, member_deleted_at FROM public.v2_commitment WHERE id = $1", [drop.id]);
    expect(paused.rows[0]?.status).toBe("paused");
    expect(still.rows[0]?.status).toBe("active");
    expect(still.rows[0]?.member_deleted_at).toBeNull();

    const writerBody = "The walk is paused.";
    const trusted = trustedDeletionQuestionBody(built.held.confirmation_text, writerBody);
    expect(trusted).toBe(`${writerBody}\n${built.held.confirmation_text}`);
    expect(trustedDeletionQuestionBody(built.held.confirmation_text, `Okay. ${built.held.confirmation_text}`)).toBeNull();
    const beforeQuestion = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [origin.sid]
    );
    const storedDecision = beforeQuestion.rows[0]?.accepted_coaching_decision as Record<string, unknown>;
    const questionRevision = await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, $4) AS revision",
      [origin.sid, origin.token, JSON.stringify({
        ...storedDecision,
        outbound_reply: { body: trusted },
        goal_plan_question: {
          plan_id: built.held.plan_id,
          body: trusted,
          confirmation_text: built.held.confirmation_text,
          body_sha256: goalPlanBodySha256(trusted!),
        },
      }), storedDecision.revision]
    );
    expect(Number(questionRevision.rows[0]?.revision)).toBe(Number(storedDecision.revision) + 1);
    const outboundSid = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET status = 'sent', reply_body = $2, outbound_message_sid = $3, sent_at = clock_timestamp()
       WHERE message_sid = $1`,
      [origin.sid, trusted, outboundSid]
    );
    const originBefore = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [origin.sid]
    );
    expect((await pool.query("SELECT public.v2_bind_goal_plan_question($1, $2) AS ok", [origin.sid, trusted])).rows[0]?.ok).toBe(false);

    const confirmSid = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $2, '+15550001111', clock_timestamp() + interval '1 minute')`,
      [confirmSid, clerk]
    );
    const confirmParsed = parseSemantic({
      version: "sol_goal_change_semantic_v1",
      goal_change: {
        intent: "none",
        candidate_behavior_statement: null,
        needs_clarification: false,
        requires_confirmation: false,
        confirms_existing_pending: false,
        rejects_existing_pending: false,
        modifies_existing_pending_candidate: false,
        member_meaning_summary: "Yes.",
      },
      concurrent_meaning: { planned_interruption: false, accountability_update: false },
      disposition: "authorized",
      confirms_plan_id: built.held.plan_id,
      supersedes_plan_id: null,
      roster_scope: "named",
      answer_target: { kind: "goal_plan", plan_id: built.held.plan_id, goal_id: null },
      operations: [],
    }, {
      canonical_saved_behavior_statement: "Read for 20 minutes",
      latest_inbound_text: "Yes",
      known_goal_ids: [keep.id, drop.id],
      pending_goal_plans: [{ plan_id: built.held.plan_id, originating_message_sid: sid, summary: "Delete the reading." }],
    });
    expect(confirmParsed.ok).toBe(true);
    const confirmAuthority = acceptInterpretedGoalAuthority({
      planId: randomUUID(),
      messageSid: confirmSid,
      interpreted: confirmParsed.result!,
      goals: [
        { id: keep.id, updated_at: keep.updatedAt, status: "paused", statement: "Walk for 20 minutes", title: "Walk", cadence: "daily" },
        { id: drop.id, updated_at: drop.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" },
      ],
      activeGoalIds: [drop.id],
      nowMs: Date.parse("2026-12-10T12:10:00.000Z"),
      suppliedPlanIds: [built.held.plan_id],
      originHeld: built.held as GoalPlanHeld,
    });
    expect(confirmAuthority.goal_plan_authorization?.plan_id).toBe(built.held.plan_id);
    expect(confirmAuthority.goal_plan_confirmed_origin).toBeNull();
    const confirm = await ownJob({
      clerk,
      sid: confirmSid,
      produced: decisionFromInterpretedAuthority(confirmSid, confirmAuthority),
    });
    const confirmed = await execute(clerk, confirm.sid, confirm.token, confirm.revision);
    expect(confirmed.outcome).toBe("committed");
    const writer = mapGoalPlanExecutionResult(confirmed, built.held.plan_id);
    expect(writer.goal_change_apply_authorized).toBe(false);
    expect(writer.goal_plan?.operations?.map((row) => String((row as { type?: string }).type))).toEqual(["delete"]);
    const deleted = await pool.query("SELECT member_deleted_at FROM public.v2_commitment WHERE id = $1", [drop.id]);
    expect(deleted.rows[0]?.member_deleted_at).not.toBeNull();
    const originAfter = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [origin.sid]
    );
    expect(originAfter.rows[0]?.accepted_coaching_decision).toEqual(originBefore.rows[0]?.accepted_coaching_decision);
    const confirmingResolution = await pool.query(
      "SELECT accepted_coaching_decision->'goal_plan_resolution' AS resolution FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [confirm.sid]
    );
    expect(confirmingResolution.rows[0]?.resolution?.plan_id).toBe(built.held.plan_id);
    expect(confirmingResolution.rows[0]?.resolution?.consumed_origin_plan_id).toBe(built.held.plan_id);
    const againSid = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $2, '+15550001111', clock_timestamp() + interval '2 minutes')`,
      [againSid, clerk]
    );
    const again = await ownJob({
      clerk,
      sid: againSid,
      produced: decisionFromInterpretedAuthority(againSid, confirmAuthority),
    });
    const second = await execute(clerk, again.sid, again.token, again.revision);
    expect(["replayed", "delete_unconfirmed"]).toContain(second.outcome === "rejected" ? second.reason : second.outcome);
    expect((await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment WHERE id = $1 AND member_deleted_at IS NOT NULL", [drop.id])).rows[0]?.n).toBe(1);
  });

  it("rejects a same-origin deletion and an unsent confirmation", async () => {
    const clerk = `p2_delete_gate_${randomUUID()}`;
    const row = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const parsed = parseSemantic({
      version: "sol_goal_change_semantic_v1",
      goal_change: {
        intent: "none",
        candidate_behavior_statement: null,
        needs_clarification: false,
        requires_confirmation: false,
        confirms_existing_pending: false,
        rejects_existing_pending: false,
        modifies_existing_pending_candidate: false,
        member_meaning_summary: "Delete the reading.",
      },
      concurrent_meaning: { planned_interruption: false, accountability_update: false },
      disposition: "proposal",
      confirms_plan_id: null,
      supersedes_plan_id: null,
      roster_scope: "named",
      answer_target: { kind: "none", plan_id: null, goal_id: null },
      operations: [
        { op_id: "d1", type: "delete", authority: "proposal", action: null, title: null, cadence: null, goal_id: row.id, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "drop" },
      ],
    }, {
      canonical_saved_behavior_statement: "Read for 20 minutes",
      latest_inbound_text: "Delete the reading.",
      known_goal_ids: [row.id],
    });
    const built = buildGoalPlanFromSemantic({
      planId: randomUUID(),
      originatingMessageSid: sid,
      semantic: parsed.result!,
      goals: [{ id: row.id, updated_at: row.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" }],
      activeGoalIds: [row.id],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(built.kind).toBe("held");
    if (built.kind !== "held") return;
    const sameOrigin = buildGoalPlanAuthorization({
      planId: built.held.plan_id,
      originatingMessageSid: sid,
      state: "authorized",
      operations: built.held.operations,
    });
    const origin = await ownJob({ clerk, sid, authorization: sameOrigin, held: built.held });
    expect((await execute(clerk, origin.sid, origin.token, origin.revision)).reason).toBe("delete_unconfirmed");
    expect((await pool.query("SELECT member_deleted_at FROM public.v2_commitment WHERE id = $1", [row.id])).rows[0]?.member_deleted_at).toBeNull();

    const unsentSid = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $2, '+15550002222', clock_timestamp())`,
      [unsentSid, clerk]
    );
    const unsent = await ownJob({
      clerk,
      sid: unsentSid,
      authorization: buildGoalPlanAuthorization({
        planId: built.held.plan_id,
        originatingMessageSid: sid,
        state: "authorized",
        operations: built.held.operations,
      }),
    });
    expect((await execute(clerk, unsent.sid, unsent.token, unsent.revision)).reason).toBe("delete_unconfirmed");
  });

  function deleteModel(goalId: string, group = "drop") {
    return {
      version: "sol_goal_change_semantic_v1",
      goal_change: {
        intent: "none",
        candidate_behavior_statement: null,
        needs_clarification: false,
        requires_confirmation: false,
        confirms_existing_pending: false,
        rejects_existing_pending: false,
        modifies_existing_pending_candidate: false,
        member_meaning_summary: "Delete that goal.",
      },
      concurrent_meaning: { planned_interruption: false, accountability_update: false },
      disposition: "proposal",
      confirms_plan_id: null,
      supersedes_plan_id: null,
      roster_scope: "named",
      answer_target: { kind: "none", plan_id: null, goal_id: null },
      operations: [{
        op_id: "d1", type: "delete", authority: "proposal", action: null, title: null, cadence: null,
        goal_id: goalId, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null,
        purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group,
      }],
    };
  }

  async function holdDelete(clerk: string, row: { id: string; updatedAt: string }, group = "drop") {
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const parsed = parseSemantic(deleteModel(row.id, group), {
      canonical_saved_behavior_statement: "Read for 20 minutes",
      latest_inbound_text: "Delete that goal.",
      known_goal_ids: [row.id],
    });
    const authority = acceptInterpretedGoalAuthority({
      planId: randomUUID(),
      messageSid: sid,
      interpreted: parsed.result!,
      goals: [{ id: row.id, updated_at: row.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" }],
      activeGoalIds: [row.id],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    if (!authority.goal_plan_held) throw new Error("expected a held deletion");
    const origin = await ownJob({
      clerk,
      sid,
      produced: decisionFromInterpretedAuthority(sid, authority),
    });
    return { sid, origin, held: authority.goal_plan_held as GoalPlanHeld, authority };
  }

  async function confirmingJob(
    clerk: string,
    held: GoalPlanHeld,
    operations: GoalPlanHeld["operations"]
  ) {
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $2, '+15550003333', clock_timestamp())`,
      [sid, clerk]
    );
    const authorization = buildGoalPlanAuthorization({
      planId: held.plan_id,
      originatingMessageSid: held.originating_message_sid,
      state: "authorized",
      operations,
    });
    const job = await ownJob({ clerk, sid, authorization });
    return { sid, job };
  }

  it("refuses deletion unless the exact trusted question was accepted first", async () => {
    const clerk = `p2_question_${randomUUID()}`;
    const row = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    const other = await goal({ clerk, title: "Walk", behavior: "Walk for 20 minutes" });
    const held = await holdDelete(clerk, row);
    const stored = held.held;

    const hashOnly = await holdDelete(clerk, row);
    const current = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [hashOnly.origin.sid]
    );
    const decision = current.rows[0]?.accepted_coaching_decision as Record<string, unknown>;
    await pool.query(
      "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, $4)",
      [hashOnly.origin.sid, hashOnly.origin.token, JSON.stringify({
        ...decision,
        outbound_reply: { body: "A different body." },
        goal_plan_question: {
          plan_id: hashOnly.held.plan_id,
          body: "A different body.",
          confirmation_text: hashOnly.held.confirmation_text,
          body_sha256: goalPlanBodySha256("not the body"),
        },
      }), decision.revision]
    );
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET status = 'sent', reply_body = $2, outbound_message_sid = 'SMhash', sent_at = clock_timestamp()
       WHERE message_sid = $1`,
      [hashOnly.origin.sid, `Please look: ${hashOnly.held.confirmation_text}`]
    );
    const hashQuestion = await pool.query(
      "SELECT accepted_coaching_decision->'goal_plan_question' AS question FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [hashOnly.origin.sid]
    );
    expect(hashQuestion.rows[0]?.question ?? null).toBeNull();
    const hashConfirm = await confirmingJob(clerk, hashOnly.held, hashOnly.held.operations);
    expect((await execute(clerk, hashConfirm.job.sid, hashConfirm.job.token, hashConfirm.job.revision)).reason).toBe("delete_unconfirmed");

    await bindTrustedQuestion({ sid: held.origin.sid, token: held.origin.token, held: stored, writerBody: "I paused nothing else." });
    const trustedBody = (await pool.query("SELECT reply_body FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [held.origin.sid])).rows[0]?.reply_body;
    await pool.query("UPDATE public.sms_inbound_coach_jobs SET reply_body = $2 WHERE message_sid = $1", [
      held.origin.sid,
      `A later fallback. ${stored.confirmation_text}`,
    ]);
    const fallback = await confirmingJob(clerk, stored, stored.operations);
    expect((await execute(clerk, fallback.job.sid, fallback.job.token, fallback.job.revision)).reason).toBe("delete_unconfirmed");
    const keptQuestion = await pool.query(
      "SELECT accepted_coaching_decision->'goal_plan_question'->>'body' AS body FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [held.origin.sid]
    );
    expect(keptQuestion.rows[0]?.body).toBe(trustedBody);

    const uncertain = await holdDelete(clerk, row);
    await bindTrustedQuestion({ sid: uncertain.origin.sid, token: uncertain.origin.token, held: uncertain.held, writerBody: "Question follows." });
    await pool.query("UPDATE public.sms_inbound_coach_jobs SET status = 'provider_uncertain' WHERE message_sid = $1", [uncertain.origin.sid]);
    const uncertainConfirm = await confirmingJob(clerk, uncertain.held, uncertain.held.operations);
    expect((await execute(clerk, uncertainConfirm.job.sid, uncertainConfirm.job.token, uncertainConfirm.job.revision)).reason).toBe("delete_unconfirmed");

    const late = await holdDelete(clerk, row);
    await bindTrustedQuestion({ sid: late.origin.sid, token: late.origin.token, held: late.held, writerBody: "Question follows." });
    await pool.query(
      "UPDATE public.sms_inbound_coach_jobs SET sent_at = clock_timestamp() + interval '10 minutes' WHERE message_sid = $1",
      [late.origin.sid]
    );
    const lateConfirm = await confirmingJob(clerk, late.held, late.held.operations);
    expect((await execute(clerk, lateConfirm.job.sid, lateConfirm.job.token, lateConfirm.job.revision)).reason).toBe("delete_unconfirmed");

    const wrong = await holdDelete(clerk, row);
    await bindTrustedQuestion({ sid: wrong.origin.sid, token: wrong.origin.token, held: wrong.held, writerBody: "Question follows." });
    const wrongOps = wrong.held.operations.map((operation) => ({ ...operation, target_goal_id: other.id }));
    const wrongConfirm = await confirmingJob(clerk, wrong.held, wrongOps);
    expect((await execute(clerk, wrongConfirm.job.sid, wrongConfirm.job.token, wrongConfirm.job.revision)).reason).toBe("delete_unconfirmed");

    const stale = await holdDelete(clerk, row);
    await bindTrustedQuestion({ sid: stale.origin.sid, token: stale.origin.token, held: stale.held, writerBody: "Question follows." });
    const staleOps = stale.held.operations.map((operation) => ({ ...operation, expected_updated_at: "2020-01-01T00:00:00+00:00" }));
    const staleConfirm = await confirmingJob(clerk, stale.held, staleOps);
    expect((await execute(clerk, staleConfirm.job.sid, staleConfirm.job.token, staleConfirm.job.revision)).reason).toBe("delete_unconfirmed");

    const expiredSid = `SM${randomUUID().replace(/-/g, "")}`;
    const expiredHeld = { ...stored, originating_message_sid: expiredSid, expires_at: "2020-01-01T00:00:00.000Z" };
    const expired = await ownJob({
      clerk,
      sid: expiredSid,
      produced: decisionFromInterpretedAuthority(expiredSid, { ...held.authority, goal_plan_held: expiredHeld }),
    });
    await bindTrustedQuestion({ sid: expired.sid, token: expired.token, held: expiredHeld, writerBody: "Question follows." });
    const expiredConfirm = await confirmingJob(clerk, expiredHeld, expiredHeld.operations);
    expect((await execute(clerk, expiredConfirm.job.sid, expiredConfirm.job.token, expiredConfirm.job.revision)).reason).toBe("delete_unconfirmed");

    expect((await pool.query("SELECT member_deleted_at FROM public.v2_commitment WHERE id = $1", [row.id])).rows[0]?.member_deleted_at).toBeNull();
    expect((await pool.query("SELECT member_deleted_at FROM public.v2_commitment WHERE id = $1", [other.id])).rows[0]?.member_deleted_at).toBeNull();
  });

  it("serializes confirmation against withdrawal and does not consume one held set twice", async () => {
    const clerk = `p2_race_${randomUUID()}`;
    const row = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    const first = await holdDelete(clerk, row);
    await bindTrustedQuestion({ sid: first.origin.sid, token: first.origin.token, held: first.held, writerBody: "Question follows." });
    const originBefore = (await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [first.origin.sid]
    )).rows[0]?.accepted_coaching_decision;
    const left = await confirmingJob(clerk, first.held, first.held.operations);
    const right = await confirmingJob(clerk, first.held, first.held.operations);
    const raced = await Promise.all([
      execute(clerk, left.job.sid, left.job.token, left.job.revision),
      execute(clerk, right.job.sid, right.job.token, right.job.revision),
    ]);
    expect(raced.filter((result) => result.outcome === "committed")).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM public.v2_commitment WHERE id = $1 AND member_deleted_at IS NOT NULL", [row.id])).rows[0]?.n).toBe(1);
    const originAfter = (await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [first.origin.sid]
    )).rows[0]?.accepted_coaching_decision;
    expect(originAfter).toEqual(originBefore);

    const second = await goal({ clerk, title: "Stretch", behavior: "Stretch for 10 minutes" });
    const withdrawHeld = await holdDelete(clerk, second);
    await bindTrustedQuestion({ sid: withdrawHeld.origin.sid, token: withdrawHeld.origin.token, held: withdrawHeld.held, writerBody: "Question follows." });
    const confirm = await confirmingJob(clerk, withdrawHeld.held, withdrawHeld.held.operations);
    const withdraw = await ownJob({ clerk });
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT public.v2_lock_member_goal_mutation($1)", [clerk]);
      const running = execute(clerk, confirm.job.sid, confirm.job.token, confirm.job.revision);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const predecessors = {
        version: "inbound_sol_decision_v1",
        goal_request_id: withdraw.sid,
        brief: null,
        accomplishment_ids: [],
        goal_change: null,
        goal_plan_predecessors: {
          [withdrawHeld.held.plan_id]: { status: "withdrawn", plan_id: withdrawHeld.held.plan_id },
        },
      };
      const saved = await holder.query(
        "SELECT public.v2_save_inbound_accepted_decision($1, $2, $3::jsonb, $4) AS revision",
        [withdraw.sid, withdraw.token, JSON.stringify(predecessors), 1]
      );
      expect(saved.rows[0]?.revision).toBe(2);
      await holder.query("COMMIT");
      const blocked = await running;
      expect(blocked.outcome).not.toBe("committed");
      expect((await pool.query("SELECT member_deleted_at FROM public.v2_commitment WHERE id = $1", [second.id])).rows[0]?.member_deleted_at).toBeNull();
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });

  it("keeps withdrawal, linked holds, mixed confirmation, and authority fabrication inside the contract", async () => {
    const clerk = `p2_policy_${randomUUID()}`;
    const row = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    const other = await goal({ clerk, title: "Walk", behavior: "Walk for 20 minutes" });
    const held = await holdDelete(clerk, row);
    const withdrawal = acceptInterpretedGoalAuthority({
      planId: randomUUID(),
      messageSid: `SM${randomUUID().replace(/-/g, "")}`,
      interpreted: parseSemantic({
        ...deleteModel(row.id),
        disposition: "withdrawal",
        operations: [],
        supersedes_plan_id: held.held.plan_id,
        answer_target: { kind: "goal_plan", plan_id: held.held.plan_id, goal_id: null },
      }, {
        canonical_saved_behavior_statement: "Read for 20 minutes",
        latest_inbound_text: "No, keep it.",
        known_goal_ids: [row.id],
        pending_goal_plans: [{ plan_id: held.held.plan_id, originating_message_sid: held.sid, summary: "Delete the reading." }],
      }).result!,
      goals: [],
      activeGoalIds: [row.id],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [held.held.plan_id],
    });
    expect(withdrawal.goal_plan_authorization).toBeNull();
    expect(withdrawal.goal_plan_predecessors?.[held.held.plan_id]?.status).toBe("withdrawn");
    const withdrawJob = await ownJob({
      clerk,
      produced: decisionFromInterpretedAuthority("withdraw", withdrawal),
    });
    const storedWithdrawal = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [withdrawJob.sid]
    );
    expect(storedWithdrawal.rows[0]?.accepted_coaching_decision?.goal_plan_receipt ?? null).toBeNull();
    expect(storedWithdrawal.rows[0]?.accepted_coaching_decision?.goal_plan_predecessors?.[held.held.plan_id]?.status).toBe("withdrawn");
    await bindTrustedQuestion({ sid: held.origin.sid, token: held.origin.token, held: held.held, writerBody: "Question follows." });
    const failed = await ownJob({ clerk, authorization: buildGoalPlanAuthorization({
      planId: held.held.plan_id,
      originatingMessageSid: held.sid,
      state: "authorized",
      operations: held.held.operations,
    }) });
    expect((await execute(clerk, failed.sid, failed.token, failed.revision)).reason).toBe("superseded");
    expect(storedWithdrawal.rows[0]?.accepted_coaching_decision?.goal_plan_predecessors).toEqual(
      (await pool.query("SELECT accepted_coaching_decision->'goal_plan_predecessors' AS predecessors FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [withdrawJob.sid])).rows[0]?.predecessors
    );

    const linked = acceptInterpretedGoalAuthority({
      planId: randomUUID(),
      messageSid: `SM${randomUUID().replace(/-/g, "")}`,
      interpreted: parseSemantic({
        ...deleteModel(row.id, "together"),
        operations: [
          { ...deleteModel(other.id, "together").operations[0], op_id: "p1", type: "pause", authority: "authorized", goal_id: other.id },
          deleteModel(row.id, "together").operations[0],
        ],
      }, {
        canonical_saved_behavior_statement: "Read for 20 minutes",
        latest_inbound_text: "Pause the walk and delete the reading together.",
        known_goal_ids: [row.id, other.id],
      }).result!,
      goals: [
        { id: row.id, updated_at: row.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" },
        { id: other.id, updated_at: other.updatedAt, status: "active", statement: "Walk for 20 minutes", title: "Walk", cadence: "daily" },
      ],
      activeGoalIds: [row.id, other.id],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(linked.goal_plan_authorization).toBeNull();
    expect(linked.goal_plan_held?.operations.map((operation) => operation.type).sort()).toEqual(["delete", "pause"]);
    const linkedJob = await ownJob({ clerk, produced: decisionFromInterpretedAuthority("linked", linked) });
    expect((await execute(clerk, linkedJob.sid, linkedJob.token, linkedJob.revision)).reason).toBe("not_authorized");
    expect(await activeIds(clerk)).toEqual([other.id, row.id].sort());

    const fresh = await goal({ clerk: `${clerk}_mix`, title: "Read", behavior: "Read for 20 minutes" });
    const mixClerk = `${clerk}_mix`;
    const mixHeld = await holdDelete(mixClerk, fresh);
    await bindTrustedQuestion({ sid: mixHeld.origin.sid, token: mixHeld.origin.token, held: mixHeld.held, writerBody: "Question follows." });
    const mixSid = `SM${randomUUID().replace(/-/g, "")}`;
    const mixed = acceptInterpretedGoalAuthority({
      planId: randomUUID(),
      messageSid: mixSid,
      interpreted: parseSemantic({
        ...deleteModel(fresh.id),
        disposition: "authorized",
        confirms_plan_id: mixHeld.held.plan_id,
        answer_target: { kind: "goal_plan", plan_id: mixHeld.held.plan_id, goal_id: null },
        operations: [{
          op_id: "c1", type: "create_active", authority: "authorized", action: "Stretch for 10 minutes", title: "Stretch",
          cadence: "daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null,
          purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "add",
        }],
      }, {
        canonical_saved_behavior_statement: "Read for 20 minutes",
        latest_inbound_text: "Yes, and add stretching.",
        known_goal_ids: [fresh.id],
        pending_goal_plans: [{ plan_id: mixHeld.held.plan_id, originating_message_sid: mixHeld.sid, summary: "Delete the reading." }],
      }).result!,
      goals: [{ id: fresh.id, updated_at: fresh.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" }],
      activeGoalIds: [fresh.id],
      nowMs: Date.parse("2026-12-10T12:10:00.000Z"),
      suppliedPlanIds: [mixHeld.held.plan_id],
      originHeld: mixHeld.held,
    });
    expect(mixed.goal_plan_confirmed_origin).toEqual({
      plan_id: mixHeld.held.plan_id,
      originating_message_sid: mixHeld.sid,
    });
    expect(mixed.goal_plan_authorization?.plan_id).not.toBe(mixHeld.held.plan_id);
    expect(mixed.goal_plan_authorization?.canonical.operations.map((operation) => operation.type).sort()).toEqual(["create_active", "delete"]);
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $2, '+15550004444', clock_timestamp())`,
      [mixSid, mixClerk]
    );
    const mixJob = await ownJob({ clerk: mixClerk, sid: mixSid, produced: decisionFromInterpretedAuthority(mixSid, mixed) });
    const mixResult = await execute(mixClerk, mixJob.sid, mixJob.token, mixJob.revision);
    expect(mixResult.outcome).toBe("committed");
    const mixResolution = await pool.query(
      "SELECT accepted_coaching_decision->'goal_plan_resolution' AS resolution FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [mixJob.sid]
    );
    expect(mixResolution.rows[0]?.resolution?.plan_id).toBe(mixed.goal_plan_authorization?.plan_id);
    expect(mixResolution.rows[0]?.resolution?.consumed_origin_plan_id).toBe(mixHeld.held.plan_id);
    const originHeldOps = await pool.query(
      "SELECT accepted_coaching_decision->'goal_plan_held'->'operations' AS operations FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [mixHeld.origin.sid]
    );
    expect(originHeldOps.rows[0]?.operations).toEqual(mixHeld.held.operations);

    const blocked = acceptInterpretedGoalAuthority({
      planId: randomUUID(),
      messageSid: `SM${randomUUID().replace(/-/g, "")}`,
      interpreted: parseSemantic({
        ...deleteModel(fresh.id),
        disposition: "authorized",
        confirms_plan_id: mixHeld.held.plan_id,
        answer_target: { kind: "goal_plan", plan_id: mixHeld.held.plan_id, goal_id: null },
        operations: [{
          op_id: "d2", type: "delete", authority: "proposal", action: null, title: null, cadence: null,
          goal_id: fresh.id, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null,
          purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "extra",
        }],
      }, {
        canonical_saved_behavior_statement: "Read for 20 minutes",
        latest_inbound_text: "Yes, and delete it again.",
        known_goal_ids: [fresh.id],
        pending_goal_plans: [{ plan_id: mixHeld.held.plan_id, originating_message_sid: mixHeld.sid, summary: "Delete the reading." }],
      }).result!,
      goals: [{ id: fresh.id, updated_at: fresh.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" }],
      activeGoalIds: [],
      nowMs: Date.parse("2026-12-10T12:20:00.000Z"),
      suppliedPlanIds: [mixHeld.held.plan_id],
      originHeld: mixHeld.held,
    });
    expect(blocked.goal_plan_confirmed_origin).toBeNull();
    expect(blocked.goal_plan_authorization).toBeNull();
    expect(blocked.clarification).toBe("The deletion was not performed.");

    const bare = await ownJob({ clerk });
    const forged = await pool.query(
      "SELECT public.v2_save_tokenless_accepted_decision($1, $2::jsonb, $3) AS revision",
      [bare.sid, JSON.stringify({ goal_plan_held: held.held, goal_plan_predecessors: withdrawal.goal_plan_predecessors }), 1]
    );
    expect(forged.rows[0]?.revision).not.toBeNull();
    const bareAfter = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [bare.sid]
    );
    expect(bareAfter.rows[0]?.accepted_coaching_decision?.goal_plan_held ?? null).toBeNull();
    expect(bareAfter.rows[0]?.accepted_coaching_decision?.goal_plan_predecessors ?? null).toBeNull();
    await pool.query(
      `UPDATE public.sms_inbound_coach_jobs
       SET accepted_coaching_decision = accepted_coaching_decision || $2::jsonb
       WHERE message_sid = $1`,
      [held.origin.sid, JSON.stringify({ goal_plan_held: { plan_id: "forged" }, goal_plan_predecessors: null })]
    );
    const protectedOrigin = await pool.query(
      "SELECT accepted_coaching_decision FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [held.origin.sid]
    );
    expect(protectedOrigin.rows[0]?.accepted_coaching_decision?.goal_plan_held).toEqual(held.held);
  });

  async function boundaryOf(clerk: string): Promise<string> {
    const row = await pool.query(
      `SELECT sms_consent_boundary->>'eligible_after' AS eligible_after
       FROM public.sms_identities WHERE clerk_user_id = $1`,
      [clerk]
    );
    return String(row.rows[0]?.eligible_after);
  }

  async function consent(clerk: string, kind: "stop" | "start", sid: string | null, command: string | null) {
    const phone = (await pool.query(
      "SELECT phone_number FROM public.sms_identities WHERE clerk_user_id = $1",
      [clerk]
    )).rows[0]?.phone_number;
    const row = await pool.query(
      "SELECT public.v2_apply_sms_consent_transition($1, $2, $3, $4, $5) AS result",
      [clerk, phone, kind, sid, command]
    );
    return row.rows[0]?.result as { ok: boolean; outcome: string; applied: boolean };
  }

  function authorizedCreate(sid: string) {
    return buildGoalPlanAuthorization({
      planId: randomUUID(),
      originatingMessageSid: sid,
      state: "authorized",
      operations: creates(1),
    });
  }

  it("fences fresh SMS authority and still recovers a committed receipt", async () => {
    const clerk = `p2_consent_${randomUUID()}`;
    const sid = `SM${randomUUID().replace(/-/g, "")}`;
    const job = await ownJob({
      clerk,
      sid,
      authorization: authorizedCreate(sid),
    });
    await pool.query("DELETE FROM public.sms_identities WHERE clerk_user_id = $1", [clerk]);
    expect((await execute(clerk, job.sid, job.token, job.revision)).reason).toBe("sms_consent");

    const disabledSid = `SM${randomUUID().replace(/-/g, "")}`;
    const replaced = await ownJob({ clerk, sid: disabledSid, authorization: authorizedCreate(disabledSid) });
    await pool.query(
      `UPDATE public.sms_identities SET sms_enabled = false, stopped_at = clock_timestamp()
       WHERE clerk_user_id = $1`,
      [clerk]
    );
    expect((await execute(clerk, replaced.sid, replaced.token, replaced.revision)).reason).toBe("sms_consent");
    await pool.query(
      `UPDATE public.sms_identities SET sms_enabled = true, stopped_at = NULL WHERE clerk_user_id = $1`,
      [clerk]
    );
    const wrongPhone = `SM${randomUUID().replace(/-/g, "")}`;
    const wrong = await ownJob({
      clerk: `p2_other_${randomUUID()}`,
      sid: wrongPhone,
      authorization: authorizedCreate(wrongPhone),
    });
    await pool.query(
      "UPDATE public.sms_inbound_coach_jobs SET clerk_user_id = $2 WHERE message_sid = $1",
      [wrong.sid, clerk]
    );
    expect((await execute(clerk, wrong.sid, wrong.token, wrong.revision)).reason).toBe("sms_consent");

    const liveSid = `SM${randomUUID().replace(/-/g, "")}`;
    const live = await ownJob({ clerk, sid: liveSid, authorization: authorizedCreate(liveSid) });
    const beforeStop = await boundaryOf(clerk);
    const stopped = await consent(clerk, "stop", live.sid, "STOP");
    expect(stopped).toMatchObject({ ok: true, outcome: "applied", applied: true });
    expect((await execute(clerk, live.sid, live.token, live.revision)).reason).toBe("sms_consent");
    expect(await activeIds(clerk)).toHaveLength(0);
    const stoppedBoundary = await boundaryOf(clerk);
    const duplicate = await consent(clerk, "stop", live.sid, "STOP");
    expect(duplicate).toMatchObject({ ok: true, outcome: "already_applied", applied: false });
    expect(await boundaryOf(clerk)).toBe(stoppedBoundary);
    expect(stoppedBoundary).not.toBe(beforeStop);

    const committedSid = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `UPDATE public.sms_identities SET sms_enabled = true, stopped_at = NULL WHERE clerk_user_id = $1`,
      [clerk]
    );
    const committed = await ownJob({ clerk, sid: committedSid, authorization: authorizedCreate(committedSid) });
    expect((await execute(clerk, committed.sid, committed.token, committed.revision)).outcome).toBe("committed");
    const committedBoundary = await boundaryOf(clerk);
    await consent(clerk, "stop", committed.sid, "STOP");
    const replay = await ownJob({
      clerk,
      authorization: buildGoalPlanAuthorization({
        planId: String((await pool.query(
          "SELECT accepted_coaching_decision->'goal_plan_receipt'->>'plan_id' AS plan_id FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
          [committed.sid]
        )).rows[0]?.plan_id),
        originatingMessageSid: committed.sid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    const recovered = await execute(clerk, replay.sid, replay.token, replay.revision);
    expect(recovered.outcome).toBe("replayed");
    expect(await activeIds(clerk)).toHaveLength(1);

    const retryClient = await pool.connect();
    const retrySid = `SM${randomUUID().replace(/-/g, "")}`;
    await ownJob({ clerk, sid: retrySid, authorization: authorizedCreate(retrySid) });
    await retryClient.query("BEGIN");
    const rolled = await retryClient.query(
      "SELECT public.v2_apply_sms_consent_transition($1, $2, 'start', $3, 'START') AS result",
      [clerk, (await pool.query("SELECT phone_number FROM public.sms_identities WHERE clerk_user_id = $1", [clerk])).rows[0]?.phone_number, retrySid]
    );
    expect(rolled.rows[0]?.result.outcome).toBe("applied");
    await retryClient.query("ROLLBACK");
    await retryClient.release();
    const retried = await consent(clerk, "start", retrySid, "START");
    expect(retried.outcome).toBe("applied");
    const freshBoundary = await boundaryOf(clerk);
    expect(freshBoundary).not.toBe(committedBoundary);
    const oldStop = await consent(clerk, "stop", committed.sid, "STOP");
    expect(oldStop).toMatchObject({ ok: false, outcome: "obsolete", applied: false });
    expect(await boundaryOf(clerk)).toBe(freshBoundary);
    const enabled = await pool.query(
      "SELECT sms_enabled, stopped_at FROM public.sms_identities WHERE clerk_user_id = $1",
      [clerk]
    );
    expect(enabled.rows[0]?.sms_enabled).toBe(true);
    expect(enabled.rows[0]?.stopped_at).toBeNull();

    const afterStart = `SM${randomUUID().replace(/-/g, "")}`;
    const fresh = await ownJob({ clerk, sid: afterStart, authorization: authorizedCreate(afterStart) });
    expect((await execute(clerk, fresh.sid, fresh.token, fresh.revision)).outcome).toBe("committed");

    const delayed = `SM${randomUUID().replace(/-/g, "")}`;
    const delayedJob = await ownJob({ clerk, sid: delayed, authorization: authorizedCreate(delayed) });
    await pool.query(
      `UPDATE public.sms_inbound_messages
       SET received_at = ($2::timestamptz) - interval '1 second'
       WHERE message_sid = $1`,
      [delayed, freshBoundary]
    );
    expect((await execute(clerk, delayedJob.sid, delayedJob.token, delayedJob.revision)).reason).toBe("sms_consent");

    const newerStopSid = `SM${randomUUID().replace(/-/g, "")}`;
    await ownJob({ clerk, sid: newerStopSid, authorization: authorizedCreate(newerStopSid) });
    const sameStateBoundary = await boundaryOf(clerk);
    const sameState = await consent(clerk, "start", newerStopSid, "START");
    expect(sameState).toMatchObject({ ok: true, outcome: "same_state", applied: false });
    expect(await boundaryOf(clerk)).toBe(sameStateBoundary);

    await pool.query("UPDATE public.sms_identities SET sms_enabled = false WHERE clerk_user_id = $1", [clerk]);
    const website = await pool.query(
      `SELECT outcome FROM public.v2_apply_goal_operation(
         $1, 'create_active', $2, NULL, 'Read from the website', 'Website', NULL, NULL, NULL, NULL, NULL, 'daily'
       )`,
      [clerk, `web-${randomUUID()}`]
    );
    expect(website.rows[0]?.outcome).toBe("created");
    const websiteGoal = await pool.query(
      "SELECT status FROM public.v2_commitment WHERE clerk_user_id = $1 AND title = 'Website'",
      [clerk]
    );
    expect(websiteGoal.rows[0]?.status).toBe("active");

    await pool.query(
      `UPDATE public.sms_identities SET sms_enabled = true, stopped_at = NULL WHERE clerk_user_id = $1`,
      [clerk]
    );
    const missingSid = `SM${randomUUID().replace(/-/g, "")}`;
    const missing = await ownJob({
      clerk,
      sid: missingSid,
      authorization: authorizedCreate(missingSid),
    });
    await pool.query("DELETE FROM public.sms_inbound_messages WHERE message_sid = $1", [missingSid]);
    expect((await execute(clerk, missing.sid, missing.token, missing.revision)).reason).toBe("receipt_missing");
  });

  it("does not confirm a held deletion whose origin predates START", async () => {
    const clerk = `p2_held_${randomUUID()}`;
    const row = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
    const held = await holdDelete(clerk, row);
    await bindTrustedQuestion({
      sid: held.origin.sid,
      token: held.origin.token,
      held: held.held,
      writerBody: "Question follows.",
    });
    const phone = phoneFor(clerk);
    const stopped = await pool.query(
      "SELECT public.v2_apply_sms_consent_transition($1, $2, 'stop', $3, 'STOP') AS result",
      [clerk, phone, held.sid]
    );
    expect(stopped.rows[0]?.result).toMatchObject({ ok: true, outcome: "applied", applied: true });
    const startSid = `SM${randomUUID().replace(/-/g, "")}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ($1, $2, $3, 'START', clock_timestamp())`,
      [startSid, clerk, phone]
    );
    const started = await pool.query(
      "SELECT public.v2_apply_sms_consent_transition($1, $2, 'start', $3, 'START') AS result",
      [clerk, phone, startSid]
    );
    expect(started.rows[0]?.result).toMatchObject({ ok: true, outcome: "applied", applied: true });
    const confirm = await confirmingJob(clerk, held.held, held.held.operations);
    const result = await execute(clerk, confirm.job.sid, confirm.job.token, confirm.job.revision);
    expect(result.reason).toBe("sms_consent");
    expect((await pool.query("SELECT member_deleted_at FROM public.v2_commitment WHERE id = $1", [row.id])).rows[0]?.member_deleted_at).toBeNull();
  });

  it("claims earlier receipts first and keeps lock order after a lease wait", async () => {
    const clerk = `p2_order_${randomUUID()}`;
    const older = `SMa${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const newer = `SMb${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const phone = phoneFor(clerk);
    await pool.query(
      `INSERT INTO public.sms_identities (clerk_user_id, phone_number, sms_enabled) VALUES ($1, $2, true)`,
      [clerk, phone]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $3, $4, clock_timestamp()), ($2, $3, $4, clock_timestamp() + interval '1 second')`,
      [older, newer, clerk, phone]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, from_phone, status, next_retry_at, attempt_count, updated_at
       ) VALUES
         ($1, $3, $4, 'pending', clock_timestamp() - interval '1 minute', 0, clock_timestamp()),
         ($2, $3, $4, 'pending', clock_timestamp() - interval '1 minute', 0, clock_timestamp())`,
      [older, newer, clerk, phone]
    );
    const listed = await pool.query(
      "SELECT message_sid FROM public.v2_list_ordinary_inbound_claim_candidates(10, 25) WHERE clerk_user_id = $1",
      [clerk]
    );
    expect(listed.rows.map((row) => row.message_sid)).toEqual([older, newer]);
    const tooSoon = await pool.query(
      "SELECT outcome FROM public.v2_claim_inbound_member_turn($1, 240)",
      [newer]
    );
    expect(tooSoon.rows[0]?.outcome).toBe("earlier_eligible");
    expect((await pool.query("SELECT status, attempt_count FROM public.sms_inbound_coach_jobs WHERE message_sid = $1", [newer])).rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 0,
    });
    const claimed = await pool.query(
      "SELECT outcome FROM public.v2_claim_inbound_member_turn($1, 240)",
      [older]
    );
    expect(claimed.rows[0]?.outcome).toBe("claimed");
    await pool.query(
      "UPDATE public.sms_inbound_coach_jobs SET status = 'cancelled', member_turn_token = NULL, member_turn_lease_until = NULL WHERE message_sid = $1",
      [older]
    );

    const tiedAt = "2026-12-10T15:00:00.000Z";
    const tieLow = "SMa_tie";
    const tieHigh = "SMb_tie";
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $3, $4, $5), ($2, $3, $4, $5)`,
      [tieLow, tieHigh, clerk, phone, tiedAt]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, from_phone, status, next_retry_at, attempt_count, updated_at
       ) VALUES
         ($1, $3, $4, 'pending', clock_timestamp() - interval '1 minute', 0, clock_timestamp()),
         ($2, $3, $4, 'pending', clock_timestamp() - interval '1 minute', 0, clock_timestamp())`,
      [tieLow, tieHigh, clerk, phone]
    );
    expect((await pool.query("SELECT outcome FROM public.v2_claim_inbound_member_turn($1, 240)", [tieHigh])).rows[0]?.outcome).toBe("earlier_eligible");
    await pool.query(
      "UPDATE public.sms_inbound_coach_jobs SET status = 'cancelled', member_turn_token = NULL, member_turn_lease_until = NULL WHERE message_sid = ANY($1::text[])",
      [[newer, tieHigh]]
    );
    expect((await pool.query("SELECT outcome FROM public.v2_claim_inbound_member_turn($1, 240)", [tieLow])).rows[0]?.outcome).toBe("claimed");
    await pool.query(
      "UPDATE public.sms_inbound_coach_jobs SET status = 'cancelled', member_turn_token = NULL, member_turn_lease_until = NULL WHERE message_sid = $1",
      [tieLow]
    );

    const uncertain = `SMunc${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const independent = `SMind${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $3, $4, clock_timestamp()), ($2, $3, $4, clock_timestamp() + interval '1 second')`,
      [uncertain, independent, clerk, phone]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, from_phone, status, next_retry_at, attempt_count, updated_at
       ) VALUES
         ($1, $3, $4, 'provider_uncertain', clock_timestamp() - interval '1 minute', 0, clock_timestamp()),
         ($2, $3, $4, 'pending', clock_timestamp() - interval '1 minute', 0, clock_timestamp())`,
      [uncertain, independent, clerk, phone]
    );
    expect((await pool.query("SELECT outcome FROM public.v2_claim_inbound_member_turn($1, 240)", [independent])).rows[0]?.outcome).toBe("claimed");
    await pool.query(
      "UPDATE public.sms_inbound_coach_jobs SET status = 'cancelled', member_turn_token = NULL, member_turn_lease_until = NULL WHERE message_sid = $1",
      [independent]
    );

    const futureSid = `SMfut${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const laterSid = `SMlat${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, received_at)
       VALUES ($1, $3, $4, clock_timestamp()), ($2, $3, $4, clock_timestamp() + interval '1 second')`,
      [futureSid, laterSid, clerk, phone]
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs (
         message_sid, clerk_user_id, from_phone, status, next_retry_at, attempt_count, updated_at
       ) VALUES
         ($1, $3, $4, 'failed', clock_timestamp() + interval '1 day', 0, clock_timestamp()),
         ($2, $3, $4, 'pending', clock_timestamp() - interval '1 minute', 0, clock_timestamp())`,
      [futureSid, laterSid, clerk, phone]
    );
    expect((await pool.query("SELECT outcome FROM public.v2_claim_inbound_member_turn($1, 240)", [laterSid])).rows[0]?.outcome).toBe("claimed");

    const createSid = `SMcreate${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const createPlan = randomUUID();
    const createJob = await ownJob({
      clerk,
      sid: createSid,
      authorization: buildGoalPlanAuthorization({
        planId: createPlan,
        originatingMessageSid: createSid,
        state: "authorized",
        operations: creates(1),
      }),
    });
    const laterCorrection = await ownJob({
      clerk,
      predecessors: { [createPlan]: { status: "superseded" } },
    });
    expect(laterCorrection.sid).not.toBe(createJob.sid);
    const beforeOrigin = await pool.query(
      "SELECT accepted_coaching_decision, updated_at FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [createJob.sid]
    );
    expect((await execute(clerk, createJob.sid, createJob.token, createJob.revision)).reason).toBe("superseded");
    const afterOrigin = await pool.query(
      "SELECT accepted_coaching_decision, updated_at FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
      [createJob.sid]
    );
    expect(afterOrigin.rows[0]?.accepted_coaching_decision).toEqual(beforeOrigin.rows[0]?.accepted_coaching_decision);
    expect(String(afterOrigin.rows[0]?.updated_at)).toBe(String(beforeOrigin.rows[0]?.updated_at));

    const waitSid = `SMwait${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const waitJob = await ownJob({ clerk, sid: waitSid, authorization: authorizedCreate(waitSid) });
    await pool.query(
      "UPDATE public.sms_inbound_coach_jobs SET member_turn_lease_until = clock_timestamp() + interval '1 second' WHERE message_sid = $1",
      [waitJob.sid]
    );
    const holder = await pool.connect();
    const waiter = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT message_sid FROM public.sms_inbound_coach_jobs WHERE message_sid = $1 FOR UPDATE", [waitJob.sid]);
      const waiting = waiter.query(
        "SELECT public.v2_execute_goal_plan($1, $2, $3::uuid, $4) AS result",
        [clerk, waitJob.sid, waitJob.token, waitJob.revision]
      );
      await holder.query("SELECT pg_sleep(2)");
      await holder.query("COMMIT");
      const waited = await waiting;
      expect(waited.rows[0]?.result.reason).toBe("turn_lost");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      waiter.release();
    }

    const stopSid = `SMstop${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const stopJob = await ownJob({ clerk, sid: stopSid, authorization: authorizedCreate(stopSid) });
    const identityHolder = await pool.connect();
    const mutationWaiter = await pool.connect();
    try {
      await identityHolder.query("BEGIN");
      await identityHolder.query(
        "SELECT phone_number FROM public.sms_identities WHERE clerk_user_id = $1 FOR UPDATE",
        [clerk]
      );
      await mutationWaiter.query("SET lock_timeout = '8s'");
      const mutation = mutationWaiter.query(
        "SELECT public.v2_execute_goal_plan($1, $2, $3::uuid, $4) AS result",
        [clerk, stopJob.sid, stopJob.token, stopJob.revision]
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await identityHolder.query(
        `UPDATE public.sms_identities
         SET sms_enabled = false, stopped_at = clock_timestamp()
         WHERE clerk_user_id = $1`,
        [clerk]
      );
      await identityHolder.query("COMMIT");
      const stoppedDuring = await mutation;
      expect(stoppedDuring.rows[0]?.result.reason).toBe("sms_consent");
    } finally {
      await identityHolder.query("ROLLBACK").catch(() => undefined);
      identityHolder.release();
      mutationWaiter.release();
    }
    expect(await activeIds(clerk)).toHaveLength(0);
  });

  it("applies seven receipts in order without later authority", async () => {
    await pool.query(`
      ALTER TABLE public.v2_win ALTER COLUMN win_text DROP NOT NULL;
      ALTER TABLE public.v2_win
        ADD COLUMN IF NOT EXISTS source_type text,
        ADD COLUMN IF NOT EXISTS source_message_sid text,
        ADD COLUMN IF NOT EXISTS occurred_at timestamptz,
        ADD COLUMN IF NOT EXISTS action_fact text,
        ADD COLUMN IF NOT EXISTS display_title text,
        ADD COLUMN IF NOT EXISTS display_body text,
        ADD COLUMN IF NOT EXISTS occurred_local_date date,
        ADD COLUMN IF NOT EXISTS occurred_time_known boolean NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS idempotency_key text,
        ADD COLUMN IF NOT EXISTS win_kind text,
        ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
    `);

    async function runPhrase(args: {
      clerk: string;
      text: string;
      model: Record<string, unknown>;
      goals: Array<{ id: string; updatedAt: string; status: string; statement: string; title: string }>;
      activeGoalIds: string[];
      sid?: string;
    }) {
      const sid = args.sid ?? `SM${randomUUID().replace(/-/g, "")}`;
      const parsed = parseSemantic(args.model, {
        canonical_saved_behavior_statement: args.goals[0]?.statement ?? null,
        latest_inbound_text: args.text,
        known_goal_ids: args.goals.map((goal) => goal.id),
      });
      expect(parsed.ok).toBe(true);
      const planId = randomUUID();
      const authority = acceptInterpretedGoalAuthority({
        planId,
        messageSid: sid,
        interpreted: parsed.result!,
        goals: args.goals.map((goal) => ({
          id: goal.id,
          updated_at: goal.updatedAt,
          status: goal.status,
          statement: goal.statement,
          title: goal.title,
          cadence: "daily" as const,
        })),
        activeGoalIds: args.activeGoalIds,
        nowMs: Date.parse("2026-12-10T16:00:00.000Z"),
        suppliedPlanIds: [],
      });
      expect(authority.goal_plan_held ?? null).toBeNull();
      if (!authority.goal_plan_authorization) {
        return { sid, authority, executed: null };
      }
      const job = await ownJob({
        clerk: args.clerk,
        sid,
        produced: decisionFromInterpretedAuthority(planId, authority),
      });
      const executed = await execute(args.clerk, job.sid, job.token, job.revision);
      return { sid, authority, executed, job };
    }

    async function seven(clerk: string, preload: boolean) {
      const reading = await goal({ clerk, title: "Read", behavior: "Read for 20 minutes" });
      const texts = [
        "I want to exercise.",
        "Let's walk for 30 minutes daily.",
        "Actually, make that 45 minutes.",
        "Pause my reading goal.",
        "No, keep reading.",
        "I finished reading today.",
        "Thanks, Pat.",
      ];
      const sids = texts.map((_, index) => `SM7${preload ? "b" : "a"}${index}${randomUUID().replace(/-/g, "").slice(0, 8)}`);
      if (preload) {
        const phone = phoneFor(clerk);
        await pool.query(
          `INSERT INTO public.sms_identities (clerk_user_id, phone_number, sms_enabled) VALUES ($1, $2, true)
           ON CONFLICT (phone_number) DO NOTHING`,
          [clerk, phone]
        );
        for (let index = 0; index < sids.length; index += 1) {
          await pool.query(
            `INSERT INTO public.sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
             VALUES ($1, $2, $3, $4, clock_timestamp() + ($5 || ' seconds')::interval)`,
            [sids[index], clerk, phone, texts[index], String(index + 1)]
          );
        }
      }
      const baseChange = {
        intent: "none",
        candidate_behavior_statement: null,
        pause_goal_id: null,
        goal_id: null,
        needs_clarification: false,
        requires_confirmation: false,
        confirms_existing_pending: false,
        rejects_existing_pending: false,
        modifies_existing_pending_candidate: false,
      };
      const op = (row: Record<string, unknown>) => ({
        authority: "authorized",
        action: null,
        title: null,
        cadence: null,
        goal_id: null,
        alias: null,
        target_alias: null,
        incoming_goal_id: null,
        incoming_alias: null,
        purpose_posture: null,
        purpose_text: null,
        depends_on: [],
        missing: null,
        group: "one",
        ...row,
      });
      const conversation = (summary: string) => ({
        version: "sol_goal_change_semantic_v1",
        goal_change: { ...baseChange, member_meaning_summary: summary },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        disposition: "conversation",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        operations: [],
      });
      const goals = [{ id: reading.id, updatedAt: reading.updatedAt, status: "active", statement: "Read for 20 minutes", title: "Read" }];
      const first = await runPhrase({ clerk, text: texts[0]!, sid: sids[0], model: conversation(texts[0]!), goals, activeGoalIds: [reading.id] });
      expect(first.authority.goal_plan_authorization).toBeNull();
      const created = await runPhrase({
        clerk,
        text: texts[1]!,
        sid: sids[1],
        model: {
          ...conversation(texts[1]!),
          disposition: "authorized",
          operations: [op({ op_id: "c1", type: "create_active", action: "Walk for 30 minutes", title: "Walk", cadence: "daily", alias: "new:1" })],
        },
        goals,
        activeGoalIds: [reading.id],
      });
      expect(created.executed?.outcome).toBe("committed");
      const walk = await pool.query(
        "SELECT id::text, to_jsonb(updated_at)#>>'{}' AS updated_at, behavior_statement FROM public.v2_commitment WHERE clerk_user_id = $1 AND title = 'Walk'",
        [clerk]
      );
      expect(walk.rows).toHaveLength(1);
      expect(walk.rows[0]?.behavior_statement).toBe("Walk for 30 minutes");
      const refined = await runPhrase({
        clerk,
        text: texts[2]!,
        sid: sids[2],
        model: {
          ...conversation(texts[2]!),
          disposition: "authorized",
          operations: [op({ op_id: "r1", type: "refine", action: "Walk for 45 minutes", title: "Walk", cadence: "daily", goal_id: walk.rows[0]?.id })],
        },
        goals: [
          ...goals,
          { id: String(walk.rows[0]?.id), updatedAt: String(walk.rows[0]?.updated_at), status: "active", statement: "Walk for 30 minutes", title: "Walk" },
        ],
        activeGoalIds: [reading.id, String(walk.rows[0]?.id)],
      });
      expect(refined.executed?.outcome).toBe("committed");
      const paused = await runPhrase({
        clerk,
        text: texts[3]!,
        sid: sids[3],
        model: {
          ...conversation(texts[3]!),
          disposition: "authorized",
          operations: [op({ op_id: "p1", type: "pause", goal_id: reading.id })],
        },
        goals: [
          { ...goals[0]!, updatedAt: await versionOf(reading.id) },
          { id: String(walk.rows[0]?.id), updatedAt: await versionOf(String(walk.rows[0]?.id)), status: "active", statement: "Walk for 45 minutes", title: "Walk" },
        ],
        activeGoalIds: [reading.id, String(walk.rows[0]?.id)],
      });
      expect(paused.executed?.outcome).toBe("committed");
      const kept = await runPhrase({
        clerk,
        text: texts[4]!,
        sid: sids[4],
        model: {
          ...conversation(texts[4]!),
          disposition: "authorized",
          operations: [op({ op_id: "k1", type: "reactivate", goal_id: reading.id })],
        },
        goals: [
          { ...goals[0]!, updatedAt: await versionOf(reading.id), status: "paused" },
          { id: String(walk.rows[0]?.id), updatedAt: await versionOf(String(walk.rows[0]?.id)), status: "active", statement: "Walk for 45 minutes", title: "Walk" },
        ],
        activeGoalIds: [String(walk.rows[0]?.id)],
      });
      expect(kept.executed?.outcome).toBe("committed");
      const winJob = await ownJob({ clerk, sid: sids[5] });
      const win = await pool.query(
        `SELECT outcome FROM public.v2_record_accomplishments_sms($1, $2::jsonb, $3, $4::uuid)`,
        [clerk, JSON.stringify([{
          kind: "goal_win",
          accomplishment_id: randomUUID(),
          attribution: "explicit",
          occurred_at: "2026-12-10T16:00:00.000Z",
          source_type: "sms_inbound",
          source_message_sid: sids[5],
          recognition_mode: "user_identified",
          action_fact: "Read for 20 minutes",
          display_title: "Read",
          display_body: "Read for 20 minutes",
          commitment_id: reading.id,
        }]), winJob.sid, winJob.token]
      );
      expect(win.rows[0]?.outcome).toBe("recorded");
      const thanks = await runPhrase({
        clerk,
        text: texts[6]!,
        sid: sids[6],
        model: conversation(texts[6]!),
        goals: [],
        activeGoalIds: [],
      });
      expect(thanks.authority.goal_plan_authorization).toBeNull();
      const walks = await pool.query(
        "SELECT behavior_statement FROM public.v2_commitment WHERE clerk_user_id = $1 AND title = 'Walk' AND member_deleted_at IS NULL",
        [clerk]
      );
      expect(walks.rows).toEqual([{ behavior_statement: "Walk for 45 minutes" }]);
      const readingStatus = await pool.query(
        "SELECT status FROM public.v2_commitment WHERE id = $1",
        [reading.id]
      );
      expect(readingStatus.rows[0]?.status).toBe("active");
      const wins = await pool.query(
        "SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1 AND commitment_id = $2 AND win_kind = 'goal_win'",
        [clerk, reading.id]
      );
      expect(wins.rows[0]?.n).toBe(1);
      const earlyAuthority = await pool.query(
        "SELECT accepted_coaching_decision->'goal_plan_receipt'->'operations'->0->>'goal_version' AS version FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
        [sids[1]]
      );
      expect(earlyAuthority.rows[0]?.version == null || typeof earlyAuthority.rows[0]?.version === "string").toBe(true);
      const earlyAction = await pool.query(
        "SELECT accepted_coaching_decision->'goal_plan_authorization'->'canonical'->'operations'->0->>'action' AS action FROM public.sms_inbound_coach_jobs WHERE message_sid = $1",
        [sids[1]]
      );
      expect(earlyAction.rows[0]?.action).toBe("Walk for 30 minutes");
      if (preload) {
        const visible = await pool.query(
          `SELECT message_sid FROM public.sms_inbound_messages
           WHERE clerk_user_id = $1
             AND received_at <= (SELECT received_at FROM public.sms_inbound_messages WHERE message_sid = $2)
           ORDER BY received_at, message_sid`,
          [clerk, sids[1]]
        );
        expect(visible.rows.map((row) => row.message_sid)).toEqual([sids[0], sids[1]]);
      }
    }

    await seven(`p2_seven_seq_${randomUUID()}`, false);
    await seven(`p2_seven_pre_${randomUUID()}`, true);
  });
});

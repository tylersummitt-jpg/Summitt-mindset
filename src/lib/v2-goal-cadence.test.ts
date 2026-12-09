import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MIGRATION = join(process.cwd(), "supabase/migrations/20261207180000_v2_goal_cadence.sql");
const PACKAGE1 = join(process.cwd(), "supabase/migrations/20261209180000_v2_refine_question_authority.sql");
const HOLD = join(process.cwd(), "supabase/migrations/20261203120000_v2_hold_expected_member.sql");
const FOUNDATION = join(process.cwd(), "supabase/migrations/20261128120000_v2_coached_goal_foundation.sql");
const THREE = join(process.cwd(), "supabase/migrations/20261207140000_v2_enable_three_coached_goals.sql");

const databaseUrl = process.env.C2_DATABASE_URL;

type QueryRows = { rows: Record<string, unknown>[]; rowCount: number | null };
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
  const src = readFileSync(
    join(process.cwd(), "src/lib/v2-goal-activation-boundaries.test.ts"),
    "utf8"
  );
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

describe("C2 cadence migration file", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("replaces the two goal writers without cascade and does not add a table", () => {
    expect(sql).toContain("DROP FUNCTION public.v2_apply_goal_operation(");
    expect(sql).toContain("DROP FUNCTION public.v2_refine_goal(");
    expect(sql).not.toMatch(/DROP\s+CASCADE/i);
    expect(sql).not.toMatch(/CREATE\s+TABLE/i);
    expect(sql).not.toMatch(/CREATE\s+INDEX/i);
    expect(sql).not.toMatch(/DROP\s+INDEX/i);
    expect(sql).not.toMatch(/pg_cron|cron\.schedule/i);
    expect(sql).toContain("p_cadence_kind text DEFAULT NULL");
    expect(sql).toContain("p_title text DEFAULT NULL");
    expect(sql).toContain("conflict_cadence");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.v2_apply_goal_operation(");
    expect(sql).toContain("TO service_role");
    expect(sql).not.toMatch(/GRANT\s+EXECUTE[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/i);
  });
});

describe("Package 1 question-authority migration file", () => {
  const sql = readFileSync(PACKAGE1, "utf8");

  it("replaces both function bodies without a drop, overload, or new table", () => {
    expect(sql).not.toMatch(/DROP\s+FUNCTION/i);
    expect(sql).not.toMatch(/CREATE\s+TABLE/i);
    expect(sql).not.toMatch(/CREATE\s+INDEX/i);
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_refine_goal(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_record_outbound_accountability_question(");
    expect(sql).toContain("p_cadence_kind text DEFAULT NULL");
    expect(sql).toContain("p_title text DEFAULT NULL");
    expect(sql).toContain("RETURNS TABLE (outcome text, reason text)");
    expect(sql).toContain("SECURITY INVOKER");
    expect(sql).toContain("SET search_path = public");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.v2_refine_goal(");
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) TO service_role"
    );
    expect(sql).not.toMatch(/GRANT\s+EXECUTE[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/i);
    expect(sql).toContain("IF v_next IS DISTINCT FROM v_current");
    expect(sql).toContain("OR v_applied_cadence IS DISTINCT FROM v_row.cadence_kind THEN");
    expect(sql).toContain("SET open_question_pending = false");
    expect(sql).toContain("e.event_type = 'goal_refined'");
    expect(sql).toContain(") IS NOT TRUE");
    expect(sql).toContain("IN ('daily', 'non_daily')");
    expect(sql).not.toContain("AND NOT (\n            jsonb_typeof(e.payload_json->'behavior_statement')");
    expect(sql).toContain("v_event_type := 'goal_refinement_unchanged'");
    expect(sql).not.toContain("e.event_type = 'goal_refinement_unchanged'");
    expect(sql).toContain("e.occurred_at >= v_accepted");
    const eventTable = readFileSync(
      join(process.cwd(), "supabase/migrations/20260424120000_v2_002_commitment.sql"),
      "utf8"
    );
    expect(eventTable).toContain("payload_json JSONB NOT NULL");
  });
});

describe.skipIf(!databaseUrl)("C2 isolated PostgreSQL cadence", () => {
  let pool: PgPool;
  let beforeCap = "";
  let beforeLock = "";

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("C2_DATABASE_URL is required");
    const { Pool } = loadPg();
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query("DROP SCHEMA public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
      END $$;
    `);
    await pool.query(loadFixture());
    await pool.query(`
      DROP TABLE IF EXISTS public.v2_win CASCADE;
      CREATE TABLE public.v2_win (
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
        display_body_is_archival_detail boolean NOT NULL DEFAULT false,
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
      CREATE UNIQUE INDEX uq_v2_win_idempotency_key ON public.v2_win (idempotency_key);
      ALTER TABLE public.v2_commitment_sms_thread_memory
        ADD COLUMN IF NOT EXISTS open_question_asked_at timestamptz,
        ADD COLUMN IF NOT EXISTS open_question_source_message_sid text;
      CREATE TABLE IF NOT EXISTS public.sms_inbound_messages (
        id uuid PRIMARY KEY,
        clerk_user_id text,
        message_sid text
      );
      ALTER TABLE public.v2_commitment
        ADD COLUMN IF NOT EXISTS overarching_objective text,
        ADD COLUMN IF NOT EXISTS objective_posture text;
    `);
    const foundation = readFileSync(FOUNDATION, "utf8");
    const hold = readFileSync(HOLD, "utf8");
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn("));
    await pool.query(extractDollarFunction(foundation, "CREATE OR REPLACE FUNCTION public.v2_coached_goal_cap("));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_apply_goal_operation("));
    await pool.query(extractDollarFunction(hold, "CREATE OR REPLACE FUNCTION public.v2_refine_goal("));
    await pool.query(readFileSync(THREE, "utf8"));
    const prior = await pool.query(`
      SELECT md5(pg_get_functiondef('public.v2_coached_goal_cap()'::regprocedure)) AS cap,
             md5(pg_get_functiondef('public.v2_lock_member_goal_mutation(text)'::regprocedure)) AS lock
    `);
    beforeCap = String(prior.rows[0]?.cap);
    beforeLock = String(prior.rows[0]?.lock);
    await pool.query(readFileSync(MIGRATION, "utf8"));
    await pool.query(
      extractDollarFunction(
        readFileSync(PACKAGE1, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_refine_goal("
      )
    );
    // Both Package 1 functions, in this disposable database only.
    // The fixture installs pgcrypto in public. The question function calls extensions.digest.
    await pool.query(`
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE OR REPLACE FUNCTION extensions.digest(data bytea, type text)
      RETURNS bytea
      LANGUAGE sql
      IMMUTABLE
      AS $$ SELECT public.digest(data, type) $$;
      ALTER TABLE public.v2_commitment_sms_thread_memory
        ADD COLUMN IF NOT EXISTS open_question_text text,
        ADD COLUMN IF NOT EXISTS open_question_expected_answer_type text,
        ADD COLUMN IF NOT EXISTS open_question_answer_text text,
        ADD COLUMN IF NOT EXISTS open_question_answered_at timestamptz,
        ADD COLUMN IF NOT EXISTS projection_version integer NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS last_5_coach_questions jsonb NOT NULL DEFAULT '[]'::jsonb;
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
      extractDollarFunction(
        readFileSync(PACKAGE1, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_record_outbound_accountability_question("
      )
    );
  }, 60000);

  afterAll(async () => {
    await pool?.end();
  });

  async function goal(args: {
    clerk: string;
    status?: string;
    title?: string;
    behavior?: string;
    cadence?: string;
    objective?: string | null;
  }): Promise<{ id: string; updatedAt: string }> {
    const inserted = await pool.query(
      `INSERT INTO public.v2_commitment (
         clerk_user_id, status, title, commitment_type, behavior_statement, cadence_kind, source,
         overarching_objective
       ) VALUES ($1, $2, $3, 'accountability', $4, $5, 'member_goal', $6)
       RETURNING id::text, updated_at::text`,
      [
        args.clerk,
        args.status ?? "active",
        args.title ?? "Read",
        args.behavior ?? "Read ten minutes",
        args.cadence ?? "daily",
        args.objective ?? null,
      ]
    );
    return { id: String(inserted.rows[0]?.id), updatedAt: String(inserted.rows[0]?.updated_at) };
  }

  async function apply(
    clerk: string,
    operation: string,
    requestId: string,
    extra: Record<string, unknown> = {}
  ) {
    const result = await pool.query(
      `SELECT outcome, result_commitment_id::text AS commitment_id, result_incoming_commitment_id::text AS incoming_id
       FROM public.v2_apply_goal_operation(
         p_clerk_user_id => $1,
         p_operation => $2,
         p_request_id => $3,
         p_commitment_id => $4,
         p_behavior_statement => $5,
         p_title => $6,
         p_expected_updated_at => $7,
         p_incoming_commitment_id => $8,
         p_incoming_expected_updated_at => $9,
         p_cadence_kind => $10
       )`,
      [
        clerk,
        operation,
        requestId,
        extra.commitmentId ?? null,
        extra.behavior ?? null,
        extra.title ?? null,
        extra.expected ?? null,
        extra.incomingId ?? null,
        extra.incomingExpected ?? null,
        extra.cadence === undefined ? null : extra.cadence,
      ]
    );
    return result.rows[0] ?? {};
  }

  async function refine(
    clerk: string,
    goalId: string,
    behavior: string,
    expected: string,
    requestId: string,
    extra: { title?: string | null; cadence?: string | null; confirmation?: string | null } = {}
  ) {
    const result = await pool.query(
      `SELECT outcome, commitment_id::text, updated_at::text
       FROM public.v2_refine_goal($1, $2, $3, $4, $5, $6, NULL, NULL, $7, $8)`,
      [
        clerk,
        goalId,
        behavior,
        expected,
        requestId,
        extra.confirmation ?? null,
        extra.title === undefined ? null : extra.title,
        extra.cadence === undefined ? null : extra.cadence,
      ]
    );
    return result.rows[0] ?? {};
  }

  async function row(id: string) {
    const result = await pool.query(
      `SELECT id::text, status, title, behavior_statement, cadence_kind, overarching_objective,
              pending_resolution_payload, adaptive_ask_text, updated_at::text
       FROM public.v2_commitment WHERE id = $1`,
      [id]
    );
    return result.rows[0] ?? {};
  }

  it("keeps the cap and lock, one signature, and service_role execution", async () => {
    const after = await pool.query(`
      SELECT md5(pg_get_functiondef('public.v2_coached_goal_cap()'::regprocedure)) AS cap,
             md5(pg_get_functiondef('public.v2_lock_member_goal_mutation(text)'::regprocedure)) AS lock,
             to_regprocedure('public.v2_apply_goal_operation(text,text,text,uuid,text,text,timestamptz,uuid,timestamptz,text,uuid)') AS old_apply,
             to_regprocedure('public.v2_refine_goal(text,uuid,text,timestamptz,text,text,text,uuid)') AS old_refine,
             prosecdef,
             proconfig
      FROM pg_proc
      WHERE oid = 'public.v2_apply_goal_operation(text,text,text,uuid,text,text,timestamptz,uuid,timestamptz,text,uuid,text)'::regprocedure
    `);
    expect(after.rows[0]?.cap).toBe(beforeCap);
    expect(after.rows[0]?.lock).toBe(beforeLock);
    expect(after.rows[0]?.old_apply).toBeNull();
    expect(after.rows[0]?.old_refine).toBeNull();
    expect(after.rows[0]?.prosecdef).toBe(false);
    expect(String(after.rows[0]?.proconfig)).toContain("search_path=public");
    const season = await pool.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'uq_user_accountability_season_one_active_per_user'`
    );
    expect(season.rowCount).toBe(1);
    const oneActive = await pool.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'uq_v2_commitment_one_active_per_user'`
    );
    expect(oneActive.rowCount).toBe(0);
    for (const signature of [
      "public.v2_apply_goal_operation(text,text,text,uuid,text,text,timestamptz,uuid,timestamptz,text,uuid,text)",
      "public.v2_refine_goal(text,uuid,text,timestamptz,text,text,text,uuid,text,text)",
      "public.v2_record_accomplishments(text,jsonb,text,uuid)",
    ]) {
      const allowed = await pool.query(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS yes`, [
        signature,
      ]);
      const anon = await pool.query(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS yes`, [signature]);
      expect(allowed.rows[0]?.yes).toBe(true);
      expect(anon.rows[0]?.yes).toBe(false);
    }
  });

  it("keeps omitted cadence on the old call shape and stores an explicit one", async () => {
    const clerk = `c2_${randomUUID()}`;
    const omitted = await pool.query(
      `SELECT outcome, result_commitment_id::text AS id
       FROM public.v2_apply_goal_operation($1, 'create_saved', $2, NULL, $3, $4)`,
      [clerk, `req_${randomUUID()}`, "Read ten minutes every day", "Read"]
    );
    expect(omitted.rows[0]?.outcome).toBe("created");
    expect((await row(String(omitted.rows[0]?.id))).cadence_kind).toBe("daily");

    const named = await apply(clerk, "create_active", `req_${randomUUID()}`, {
      behavior: "Lift weights three times a week",
      title: "Lift",
      cadence: "non_daily",
    });
    expect(named.outcome).toBe("created");
    expect((await row(String(named.commitment_id))).cadence_kind).toBe("non_daily");

    const bad = await apply(clerk, "create_saved", `req_${randomUUID()}`, {
      behavior: "Finish the certification by June",
      title: "Certification",
      cadence: "weekly",
    });
    expect(bad.outcome).toBe("invalid_input");
  });

  it("replays an omitted cadence and rejects a conflicting cadence on the same request", async () => {
    const clerk = `c2_${randomUUID()}`;
    const requestId = `req_${randomUUID()}`;
    const first = await apply(clerk, "create_saved", requestId, {
      behavior: "Read ten minutes",
      title: "Read",
    });
    const replay = await apply(clerk, "create_saved", requestId, {
      behavior: "Read ten minutes",
      title: "Read",
    });
    const conflict = await apply(clerk, "create_saved", requestId, {
      behavior: "Read ten minutes",
      title: "Read",
      cadence: "non_daily",
    });
    expect(first.outcome).toBe("created");
    expect(replay.outcome).toBe("replayed");
    expect(conflict.outcome).toBe("idempotency_conflict");
    expect(replay.commitment_id).toBe(first.commitment_id);

    await pool.query(
      `UPDATE public.v2_commitment_event
       SET payload_json = payload_json - 'cadence_kind' - 'applied_cadence_kind'
       WHERE idempotency_key LIKE $1`,
      [`%${requestId}`]
    );
    const historical = await apply(clerk, "create_saved", requestId, {
      behavior: "Read ten minutes",
      title: "Read",
    });
    expect(historical.outcome).toBe("replayed");
  });

  it("changes cadence and title without changing identity, history, or the objective", async () => {
    const clerk = `c2_${randomUUID()}`;
    const seeded = await goal({
      clerk,
      behavior: "Read ten minutes",
      title: "Read",
      cadence: "daily",
      objective: "Finish the books I already own",
    });
    await pool.query(
      `INSERT INTO public.v2_commitment_event (commitment_id, clerk_user_id, event_type, source)
       VALUES ($1, $2, 'note', 'server')`,
      [seeded.id, clerk]
    );
    const titleOnly = await refine(clerk, seeded.id, "Read ten minutes", seeded.updatedAt, `req_${randomUUID()}`, {
      title: "Morning read",
    });
    expect(titleOnly.outcome).toBe("refined");
    const afterTitle = await row(seeded.id);
    expect(afterTitle.title).toBe("Morning read");
    expect(afterTitle.cadence_kind).toBe("daily");
    expect(afterTitle.id).toBe(seeded.id);
    expect(afterTitle.overarching_objective).toBe("Finish the books I already own");

    const cadenceOnly = await refine(
      clerk,
      seeded.id,
      "Read ten minutes",
      String(titleOnly.updated_at),
      `req_${randomUUID()}`,
      { cadence: "non_daily" }
    );
    expect(cadenceOnly.outcome).toBe("refined");
    const afterCadence = await row(seeded.id);
    expect(afterCadence.cadence_kind).toBe("non_daily");
    expect(afterCadence.title).toBe("Morning read");
    expect(afterCadence.behavior_statement).toBe("Read ten minutes");

    const omitted = await refine(
      clerk,
      seeded.id,
      "Read twelve minutes",
      String(cadenceOnly.updated_at),
      `req_${randomUUID()}`
    );
    expect(omitted.outcome).toBe("refined");
    const afterOmit = await row(seeded.id);
    expect(afterOmit.title).toBe("Morning read");
    expect(afterOmit.cadence_kind).toBe("non_daily");
    const events = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_commitment_event WHERE commitment_id = $1 AND event_type = 'note'`,
      [seeded.id]
    );
    expect(events.rows[0]?.n).toBe(1);
  });

  it("keeps the stored cadence when a paused goal is coached again", async () => {
    const clerk = `c2_${randomUUID()}`;
    const seeded = await goal({
      clerk,
      status: "paused",
      cadence: "non_daily",
      behavior: "Lift three times a week",
      title: "Lift",
    });
    const kept = await apply(clerk, "reactivate", `req_${randomUUID()}`, {
      commitmentId: seeded.id,
      expected: seeded.updatedAt,
    });
    expect(kept.outcome).toBe("reactivated");
    expect((await row(seeded.id)).cadence_kind).toBe("non_daily");
    const current = await row(seeded.id);
    const rejected = await apply(clerk, "reactivate", `req_${randomUUID()}`, {
      commitmentId: seeded.id,
      expected: current.updated_at,
      cadence: "daily",
    });
    expect(rejected.outcome).toBe("invalid_input");
    expect((await row(seeded.id)).cadence_kind).toBe("non_daily");
  });

  it("stores cadence on a replacement and leaves the paused goal's cadence alone", async () => {
    const clerk = `c2_${randomUUID()}`;
    const outgoing = await goal({ clerk, cadence: "daily", behavior: "Read every day", title: "Read" });
    const replaced = await apply(clerk, "replace", `req_${randomUUID()}`, {
      commitmentId: outgoing.id,
      expected: outgoing.updatedAt,
      behavior: "Finish the certification by June",
      title: "Certification",
      cadence: "non_daily",
    });
    expect(replaced.outcome).toBe("replaced");
    expect((await row(outgoing.id)).status).toBe("paused");
    expect((await row(outgoing.id)).cadence_kind).toBe("daily");
    expect((await row(String(replaced.incoming_id))).cadence_kind).toBe("non_daily");
  });

  it("rejects a stale version and a second concurrent refine", async () => {
    const clerk = `c2_${randomUUID()}`;
    const seeded = await goal({ clerk, behavior: "Read ten minutes", title: "Read" });
    const stale = await refine(clerk, seeded.id, "Read eleven minutes", "2000-01-01T00:00:00.000Z", `req_${randomUUID()}`);
    expect(stale.outcome).toBe("conflict_stale");
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query("BEGIN");
      await second.query("BEGIN");
      const won = await first.query(
        `SELECT outcome FROM public.v2_refine_goal($1, $2, $3, $4, $5)`,
        [clerk, seeded.id, "Read eleven minutes", seeded.updatedAt, `req_${randomUUID()}`]
      );
      const lostPromise = second.query(
        `SELECT outcome FROM public.v2_refine_goal($1, $2, $3, $4, $5)`,
        [clerk, seeded.id, "Read twelve minutes", seeded.updatedAt, `req_${randomUUID()}`]
      );
      await first.query("COMMIT");
      const lost = await lostPromise;
      await second.query("COMMIT");
      expect(won.rows[0]?.outcome).toBe("refined");
      expect(lost.rows[0]?.outcome).toBe("conflict_stale");
    } finally {
      await first.query("ROLLBACK").catch(() => undefined);
      await second.query("ROLLBACK").catch(() => undefined);
      first.release();
      second.release();
    }
  });

  it("keeps the three-goal cap and the account-deletion block", async () => {
    const clerk = `c2_${randomUUID()}`;
    for (const name of ["One", "Two", "Three"]) {
      const created = await apply(clerk, "create_active", `req_${randomUUID()}`, {
        behavior: `${name} every day`,
        title: name,
      });
      expect(created.outcome).toBe("created");
    }
    const fourth = await apply(clerk, "create_active", `req_${randomUUID()}`, {
      behavior: "Four every day",
      title: "Four",
    });
    expect(fourth.outcome).toBe("capacity_reached");
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id, idempotency_key) VALUES ($1, $2)`, [
      clerk,
      `del_${randomUUID()}`,
    ]);
    const blocked = await apply(clerk, "create_saved", `req_${randomUUID()}`, {
      behavior: "Saved during closure",
      title: "Saved",
    });
    expect(blocked.outcome).toBe("account_deletion_blocked");
  });

  it("does not consume a pending confirmation or a temporary adjustment for a cadence edit", async () => {
    const clerk = `c2_${randomUUID()}`;
    const pending = await goal({ clerk, behavior: "Read ten minutes", title: "Read" });
    await pool.query(
      `UPDATE public.v2_commitment
       SET pending_resolution_kind = 'commitment_replace',
           pending_resolution_created_at = now(),
           pending_resolution_expires_at = now() + interval '1 day',
           pending_resolution_payload = '{"source":"sms_inbound","candidate_behavior_statement":"Read twenty minutes","sol_goal_intent":"refine"}'::jsonb
       WHERE id = $1`,
      [pending.id]
    );
    const pendingStamp = await row(pending.id);
    const edited = await refine(clerk, pending.id, "Read ten minutes", String(pendingStamp.updated_at), `req_${randomUUID()}`, {
      cadence: "non_daily",
    });
    expect(edited.outcome).toBe("refined");
    const afterPending = await row(pending.id);
    expect(afterPending.cadence_kind).toBe("non_daily");
    expect(afterPending.pending_resolution_payload).toBeTruthy();

    const overlay = await goal({ clerk, behavior: "Walk on weekdays", title: "Walk", cadence: "non_daily" });
    await pool.query(
      `UPDATE public.v2_commitment
       SET adaptive_ask_text = 'Walk tonight only',
           adaptive_ask_expires_at = now() + interval '1 day'
       WHERE id = $1`,
      [overlay.id]
    );
    const overlayStamp = await row(overlay.id);
    const blocked = await refine(
      clerk,
      overlay.id,
      "Walk on weekdays",
      String(overlayStamp.updated_at),
      `req_${randomUUID()}`,
      { cadence: "daily" }
    );
    expect(blocked.outcome).toBe("conflict_temporary_overlay");
    expect((await row(overlay.id)).cadence_kind).toBe("non_daily");
    expect((await row(overlay.id)).adaptive_ask_text).toBe("Walk tonight only");
  });

  it("accepts a daily partial, rejects a non-daily partial, and keeps the sibling", async () => {
    const clerk = `c2_${randomUUID()}`;
    const daily = await goal({ clerk, cadence: "daily", behavior: "Read every day", title: "Read" });
    const other = await goal({
      clerk,
      cadence: "non_daily",
      behavior: "Lift three times a week",
      title: "Lift",
    });
    const partialId = randomUUID();
    const accepted = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "partial",
            accomplishment_id: partialId,
            attribution: "independent",
            occurred_at: "2026-12-06T17:00:00.000Z",
            source_type: "manual",
            commitment_id: daily.id,
          },
        ]),
      ]
    );
    expect(accepted.rows[0]?.outcome).toBe("partial");

    const winId = randomUUID();
    const mixed = await pool.query(
      `SELECT item_index, outcome
       FROM public.v2_record_accomplishments($1, $2::jsonb)
       ORDER BY item_index`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "partial",
            accomplishment_id: randomUUID(),
            attribution: "independent",
            occurred_at: "2026-12-06T18:00:00.000Z",
            source_type: "manual",
            commitment_id: other.id,
          },
          {
            kind: "goal_win",
            accomplishment_id: winId,
            attribution: "independent",
            occurred_at: "2026-12-06T18:05:00.000Z",
            source_type: "manual",
            recognition_mode: "user_identified",
            action_fact: "Read the chapter",
            display_title: "Read",
            display_body: "Read the chapter",
            commitment_id: daily.id,
          },
        ]),
      ]
    );
    expect(mixed.rows.map((item) => item.outcome)).toEqual(["conflict_cadence", "recorded"]);
    const misses = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_commitment_event
       WHERE clerk_user_id = $1 AND event_type = 'user_no'`,
      [clerk]
    );
    expect(misses.rows[0]?.n).toBe(0);
    const wins = await pool.query(`SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1`, [clerk]);
    expect(wins.rows[0]?.n).toBe(1);

    const missed = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "missed",
            accomplishment_id: randomUUID(),
            attribution: "independent",
            occurred_at: "2026-12-06T19:00:00.000Z",
            source_type: "manual",
            commitment_id: other.id,
          },
        ]),
      ]
    );
    expect(missed.rows[0]?.outcome).toBe("missed");

    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory
         (commitment_id, clerk_user_id, open_question_pending, open_question_asked_at, open_question_source_message_sid)
       VALUES ($1, $2, true, $3, $4)`,
      [other.id, clerk, "2026-12-06T16:00:00.000Z", "SMquestion"]
    );
    const question = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "partial",
            accomplishment_id: randomUUID(),
            attribution: "accountability_reply",
            occurred_at: "2026-12-06T20:00:00.000Z",
            source_type: "manual",
            commitment_id: other.id,
            question_source_message_sid: "SMquestion",
            question_asked_at: "2026-12-06T16:00:00.000Z",
          },
        ]),
      ]
    );
    expect(question.rows[0]?.outcome).toBe("conflict_cadence");
    const stillOpen = await pool.query(
      `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [other.id]
    );
    expect(stillOpen.rows[0]?.open_question_pending).toBe(true);
    const together = await pool.query(
      `SELECT item_index, outcome
       FROM public.v2_record_accomplishments($1, $2::jsonb)
       ORDER BY item_index`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "partial",
            accomplishment_id: randomUUID(),
            attribution: "accountability_reply",
            occurred_at: "2026-12-06T20:05:00.000Z",
            source_type: "manual",
            commitment_id: other.id,
            question_source_message_sid: "SMquestion",
            question_asked_at: "2026-12-06T16:00:00.000Z",
          },
          {
            kind: "missed",
            accomplishment_id: randomUUID(),
            attribution: "accountability_reply",
            occurred_at: "2026-12-06T20:06:00.000Z",
            source_type: "manual",
            commitment_id: other.id,
            question_source_message_sid: "SMquestion",
            question_asked_at: "2026-12-06T16:00:00.000Z",
          },
        ]),
      ]
    );
    expect(together.rows.map((item) => item.outcome)).toEqual(["conflict_cadence", "missed"]);

    const changed = await refine(clerk, daily.id, "Read every day", (await row(daily.id)).updated_at as string, `req_${randomUUID()}`, {
      cadence: "non_daily",
    });
    expect(changed.outcome).toBe("refined");
    const replay = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "partial",
            accomplishment_id: partialId,
            attribution: "independent",
            occurred_at: "2026-12-06T17:00:00.000Z",
            source_type: "manual",
            commitment_id: daily.id,
          },
        ]),
      ]
    );
    expect(replay.rows[0]?.outcome).toBe("replayed");
    const partials = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_commitment_event
       WHERE commitment_id = $1 AND event_type = 'user_partial'`,
      [daily.id]
    );
    expect(partials.rows[0]?.n).toBe(1);
  });

  it("clears a question only for a real action or cadence change, and rolls it back with the goal", async () => {
    const clerk = `c2_${randomUUID()}`;
    const seeded = await goal({
      clerk,
      behavior: "Walk 20 minutes",
      title: "Walk",
      cadence: "daily",
    });
    const other = await goal({
      clerk,
      behavior: "Practice guitar",
      title: "Guitar",
      cadence: "non_daily",
    });
    async function ask(id: string) {
      await pool.query(`DELETE FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`, [id]);
      await pool.query(
        `INSERT INTO public.v2_commitment_sms_thread_memory
           (commitment_id, clerk_user_id, open_question_pending, open_question_source_message_sid)
         VALUES ($1, $2, true, $3)`,
        [id, clerk, `SM${randomUUID()}`]
      );
    }
    async function pending(id: string): Promise<boolean | null> {
      const result = await pool.query(
        `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
        [id]
      );
      if (result.rows.length === 0) return null;
      return result.rows[0]?.open_question_pending === true;
    }

    const bare = await goal({ clerk, behavior: "Read ten pages", title: "Read" });
    const bareResult = await refine(
      clerk,
      bare.id,
      "Read twenty pages",
      bare.updatedAt,
      `req_${randomUUID()}`
    );
    expect(bareResult.outcome).toBe("refined");
    expect(await pending(bare.id)).toBeNull();

    await ask(seeded.id);
    await ask(other.id);
    const whitespace = await refine(
      clerk,
      seeded.id,
      "Walk  20 minutes",
      seeded.updatedAt,
      `req_${randomUUID()}`
    );
    expect(whitespace.outcome).toBe("unchanged");
    expect(await pending(seeded.id)).toBe(true);

    const titleOnly = await refine(
      clerk,
      seeded.id,
      "Walk 20 minutes",
      seeded.updatedAt,
      `req_${randomUUID()}`,
      { title: "Morning walk" }
    );
    expect(titleOnly.outcome).toBe("refined");
    expect((await row(seeded.id)).behavior_statement).toBe("Walk 20 minutes");
    expect(await pending(seeded.id)).toBe(true);
    expect(await pending(other.id)).toBe(true);

    const current = await row(seeded.id);
    const cadence = await refine(
      clerk,
      seeded.id,
      "Walk 20 minutes",
      String(current.updated_at),
      `req_${randomUUID()}`,
      { cadence: "non_daily" }
    );
    expect(cadence.outcome).toBe("refined");
    expect(await pending(seeded.id)).toBe(false);
    expect(await pending(other.id)).toBe(true);

    await ask(seeded.id);
    const beforeAction = await row(seeded.id);
    const requestId = `req_${randomUUID()}`;
    const action = await refine(
      clerk,
      seeded.id,
      "Walk 30 minutes",
      String(beforeAction.updated_at),
      requestId
    );
    expect(action.outcome).toBe("refined");
    expect((await row(seeded.id)).id).toBe(seeded.id);
    expect(await pending(seeded.id)).toBe(false);
    expect(await pending(other.id)).toBe(true);

    await ask(seeded.id);
    const replay = await refine(
      clerk,
      seeded.id,
      "Walk 30 minutes",
      String(beforeAction.updated_at),
      requestId
    );
    expect(replay.outcome).toBe("replayed");
    expect(await pending(seeded.id)).toBe(true);
    expect((await row(seeded.id)).behavior_statement).toBe("Walk 30 minutes");

    const stale = await refine(
      clerk,
      seeded.id,
      "Walk 40 minutes",
      "2000-01-01T00:00:00.000Z",
      `req_${randomUUID()}`
    );
    expect(stale.outcome).toBe("conflict_stale");
    expect(await pending(seeded.id)).toBe(true);

    const stranger = await refine(
      `c2_${randomUUID()}`,
      seeded.id,
      "Walk 50 minutes",
      String((await row(seeded.id)).updated_at),
      `req_${randomUUID()}`
    );
    expect(stranger.outcome).toBe("not_found");
    expect(await pending(seeded.id)).toBe(true);

    await pool.query(
      `UPDATE public.v2_commitment
       SET status = 'paused', member_deleted_at = now()
       WHERE id = $1`,
      [other.id]
    );
    const deleted = await refine(
      clerk,
      other.id,
      "Practice piano",
      String((await row(other.id)).updated_at),
      `req_${randomUUID()}`
    );
    expect(deleted.outcome).toBe("conflict_deleted");
    expect(await pending(other.id)).toBe(true);

    await pool.query(
      `INSERT INTO public.account_deletion_requests (clerk_user_id, idempotency_key) VALUES ($1, $2)`,
      [clerk, `del_${randomUUID()}`]
    );
    const blocked = await refine(
      clerk,
      seeded.id,
      "Walk 45 minutes",
      String((await row(seeded.id)).updated_at),
      `req_${randomUUID()}`
    );
    expect(blocked.outcome).toBe("account_deletion_blocked");
    expect(await pending(seeded.id)).toBe(true);
    expect((await row(seeded.id)).behavior_statement).toBe("Walk 30 minutes");
  });

  it("rolls the question clear back when the refinement event insert fails", async () => {
    const clerk = `c2_rollback_${randomUUID()}`;
    const seeded = await goal({ clerk, behavior: "Walk 20 minutes", title: "Walk" });
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory
         (commitment_id, clerk_user_id, open_question_pending)
       VALUES ($1, $2, true)`,
      [seeded.id, clerk]
    );
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.pkg1_fail_refined_event()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $pkg1$
      BEGIN
        IF NEW.event_type = 'goal_refined' THEN
          RAISE EXCEPTION 'pkg1_event_fail';
        END IF;
        RETURN NEW;
      END;
      $pkg1$;
      DROP TRIGGER IF EXISTS pkg1_fail_refined_event ON public.v2_commitment_event;
      CREATE TRIGGER pkg1_fail_refined_event
      BEFORE INSERT ON public.v2_commitment_event
      FOR EACH ROW EXECUTE FUNCTION public.pkg1_fail_refined_event();
    `);
    await expect(
      refine(clerk, seeded.id, "Walk 30 minutes", seeded.updatedAt, `req_${randomUUID()}`)
    ).rejects.toThrow(/pkg1_event_fail/);
    expect((await row(seeded.id)).behavior_statement).toBe("Walk 20 minutes");
    const question = await pool.query(
      `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
      [seeded.id]
    );
    expect(question.rows[0]?.open_question_pending).toBe(true);
    await pool.query(`DROP TRIGGER pkg1_fail_refined_event ON public.v2_commitment_event`);
    await pool.query(`DROP FUNCTION public.pkg1_fail_refined_event()`);
  });

  it("keeps an earlier Goal Win when refinement is rejected, and rejects the retired question", async () => {
    const clerk = `c2_${randomUUID()}`;
    const seeded = await goal({ clerk, behavior: "Walk 20 minutes", title: "Walk" });
    const winId = randomUUID();
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory
         (commitment_id, clerk_user_id, open_question_pending,
          open_question_source_message_sid, open_question_asked_at)
       VALUES ($1, $2, true, 'SMwalk', $3)`,
      [seeded.id, clerk, "2026-12-06T15:00:00.000Z"]
    );
    const saved = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "goal_win",
            accomplishment_id: winId,
            attribution: "independent",
            occurred_at: "2026-12-06T16:00:00.000Z",
            source_type: "manual",
            recognition_mode: "user_identified",
            action_fact: "Walk 20 minutes",
            display_title: "Walk",
            display_body: "Walk 20 minutes",
            commitment_id: seeded.id,
          },
        ]),
      ]
    );
    expect(saved.rows[0]?.outcome).toBe("recorded");
    const changed = await refine(
      clerk,
      seeded.id,
      "Walk 30 minutes",
      seeded.updatedAt,
      `req_${randomUUID()}`
    );
    expect(changed.outcome).toBe("refined");
    const wins = await pool.query(
      `SELECT action_fact, commitment_id::text FROM public.v2_win WHERE clerk_user_id = $1`,
      [clerk]
    );
    expect(wins.rows).toEqual([{ action_fact: "Walk 20 minutes", commitment_id: seeded.id }]);
    const stale = await refine(
      clerk,
      seeded.id,
      "Walk 40 minutes",
      "2000-01-01T00:00:00.000Z",
      `req_${randomUUID()}`
    );
    expect(stale.outcome).toBe("conflict_stale");
    const still = await pool.query(`SELECT count(*)::int AS n FROM public.v2_win WHERE clerk_user_id = $1`, [clerk]);
    expect(still.rows[0]?.n).toBe(1);
    const late = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "goal_win",
            accomplishment_id: randomUUID(),
            attribution: "accountability_reply",
            occurred_at: "2026-12-06T18:00:00.000Z",
            source_type: "manual",
            recognition_mode: "user_identified",
            action_fact: "Walk 20 minutes",
            display_title: "Walk",
            display_body: "Walk 20 minutes",
            commitment_id: seeded.id,
            question_source_message_sid: "SMwalk",
            question_asked_at: "2026-12-06T15:00:00.000Z",
          },
        ]),
      ]
    );
    expect(late.rows[0]?.outcome).toBe("conflict_obsolete_question");
    const explicit = await pool.query(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerk,
        JSON.stringify([
          {
            kind: "goal_win",
            accomplishment_id: randomUUID(),
            attribution: "independent",
            occurred_at: "2026-12-06T19:00:00.000Z",
            source_type: "manual",
            recognition_mode: "user_identified",
            action_fact: "Walk 20 minutes",
            display_title: "Walk",
            display_body: "Walked the earlier version",
            commitment_id: seeded.id,
          },
        ]),
      ]
    );
    expect(explicit.rows[0]?.outcome).toBe("recorded");
  });

  it("waits on the member goal lock before a refinement can clear a question", async () => {
    const clerk = `c2_${randomUUID()}`;
    const seeded = await goal({ clerk, behavior: "Walk 20 minutes", title: "Walk" });
    await pool.query(
      `INSERT INTO public.v2_commitment_sms_thread_memory
         (commitment_id, clerk_user_id, open_question_pending)
       VALUES ($1, $2, true)`,
      [seeded.id, clerk]
    );
    const holder = await pool.connect();
    const worker = await pool.connect();
    let finished = false;
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT public.v2_lock_member_goal_mutation($1)`, [clerk]);
      const pending = worker
        .query(`SELECT outcome FROM public.v2_refine_goal($1, $2, $3, $4, $5)`, [
          clerk,
          seeded.id,
          "Walk 30 minutes",
          seeded.updatedAt,
          `req_${randomUUID()}`,
        ])
        .then((result) => {
          finished = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(finished).toBe(false);
      await holder.query("COMMIT");
      const result = await pending;
      expect(result.rows[0]?.outcome).toBe("refined");
      const question = await pool.query(
        `SELECT open_question_pending FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
        [seeded.id]
      );
      expect(question.rows[0]?.open_question_pending).toBe(false);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      worker.release();
    }
  });

  it("installs both corrected functions and keeps question authority across refine and replay", async () => {
    async function bindQuestion(clerk: string, goalId: string, body: string, acceptedAt: string) {
      const sid = `SM${randomUUID().replace(/-/g, "")}`;
      const eventId = randomUUID();
      const digest = await pool.query<{ digest: string }>(
        `SELECT encode(extensions.digest(convert_to($1, 'UTF8'), 'sha256'), 'hex') AS digest`,
        [body]
      );
      await pool.query(
        `INSERT INTO public.sms_send_events
           (id, clerk_user_id, day_key, message_sid, status, metadata, sms_body, send_slot)
         VALUES ($1, $2, $3, $4, 'sent', $5::jsonb, $6, 'morning')`,
        [
          eventId,
          clerk,
          `pkg1-${randomUUID()}`,
          sid,
          JSON.stringify({
            question_goal_id: goalId,
            question_body_sha256: digest.rows[0]?.digest,
            acceptance_recorded_at: acceptedAt,
            final_body_sent: body,
          }),
          body,
        ]
      );
      const recorded = await pool.query<{ outcome: string; reason: string | null }>(
        `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, $2, $3)`,
        [clerk, "scheduled_send_event", eventId]
      );
      return { sid, outcome: recorded.rows[0]?.outcome, reason: recorded.rows[0]?.reason };
    }

    async function pendingRow(goalId: string) {
      const row = await pool.query<{
        open_question_pending: boolean;
        open_question_text: string | null;
        open_question_source_message_sid: string | null;
      }>(
        `SELECT open_question_pending, open_question_text, open_question_source_message_sid
         FROM public.v2_commitment_sms_thread_memory WHERE commitment_id = $1`,
        [goalId]
      );
      return row.rows[0] ?? null;
    }

    // A. Acceptance, bind, then a genuine refinement invalidates the question.
    const clerkA = `c2_${randomUUID()}`;
    const goalA = await goal({ clerk: clerkA, behavior: "Walk 20 minutes", title: "Walk" });
    const boundA = await bindQuestion(
      clerkA,
      goalA.id,
      "Did you walk 20 minutes?",
      "2020-01-01T00:00:00.000Z"
    );
    expect(boundA.outcome).toBe("recorded");
    expect((await pendingRow(goalA.id))?.open_question_pending).toBe(true);
    const refinedA = await refine(
      clerkA,
      goalA.id,
      "Walk 30 minutes",
      goalA.updatedAt,
      `req_${randomUUID()}`
    );
    expect(refinedA.outcome).toBe("refined");
    expect((await pendingRow(goalA.id))?.open_question_pending).toBe(false);
    const retired = await pool.query<{ outcome: string }>(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerkA,
        JSON.stringify([
          {
            kind: "goal_win",
            accomplishment_id: randomUUID(),
            attribution: "accountability_reply",
            occurred_at: "2026-12-09T16:00:00.000Z",
            source_type: "manual",
            recognition_mode: "user_identified",
            action_fact: "Walk 20 minutes",
            display_title: "Walk",
            display_body: "Walk 20 minutes",
            commitment_id: goalA.id,
          },
        ]),
      ]
    );
    expect(retired.rows[0]?.outcome).toBe("conflict_obsolete_question");
    const historical = await pool.query<{ outcome: string }>(
      `SELECT outcome FROM public.v2_record_accomplishments($1, $2::jsonb)`,
      [
        clerkA,
        JSON.stringify([
          {
            kind: "goal_win",
            accomplishment_id: randomUUID(),
            attribution: "independent",
            occurred_at: "2026-12-06T16:00:00.000Z",
            source_type: "manual",
            recognition_mode: "user_identified",
            action_fact: "Walk 20 minutes",
            display_title: "Earlier walk",
            display_body: "Walk 20 minutes",
            commitment_id: goalA.id,
          },
        ]),
      ]
    );
    expect(historical.rows[0]?.outcome).toBe("recorded");
    const facts = await pool.query<{ action_fact: string }>(
      `SELECT action_fact FROM public.v2_win WHERE clerk_user_id = $1`,
      [clerkA]
    );
    expect(facts.rows.map((item) => item.action_fact)).toEqual(["Walk 20 minutes"]);

    // B. Acceptance, genuine refinement, then delayed binding does not become pending.
    const clerkB = `c2_${randomUUID()}`;
    const goalB = await goal({ clerk: clerkB, behavior: "Read 10 pages", title: "Read" });
    const eventB = randomUUID();
    const bodyB = "Did you read 10 pages?";
    const digestB = await pool.query<{ digest: string }>(
      `SELECT encode(extensions.digest(convert_to($1, 'UTF8'), 'sha256'), 'hex') AS digest`,
      [bodyB]
    );
    await pool.query(
      `INSERT INTO public.sms_send_events
         (id, clerk_user_id, day_key, message_sid, status, metadata, sms_body, send_slot)
       VALUES ($1, $2, $3, $4, 'sent', $5::jsonb, $6, 'evening')`,
      [
        eventB,
        clerkB,
        `pkg1-${randomUUID()}`,
        `SM${randomUUID().replace(/-/g, "")}`,
        JSON.stringify({
          question_goal_id: goalB.id,
          question_body_sha256: digestB.rows[0]?.digest,
          acceptance_recorded_at: "2020-01-01T00:00:00.000Z",
          final_body_sent: bodyB,
        }),
        bodyB,
      ]
    );
    const refinedB = await refine(
      clerkB,
      goalB.id,
      "Read 20 pages",
      goalB.updatedAt,
      `req_${randomUUID()}`
    );
    expect(refinedB.outcome).toBe("refined");
    const lateB = await pool.query<{ outcome: string; reason: string | null }>(
      `SELECT outcome, reason FROM public.v2_record_outbound_accountability_question($1, $2, $3)`,
      [clerkB, "scheduled_send_event", eventB]
    );
    expect(lateB.rows[0]).toEqual({ outcome: "left_in_place", reason: "goal_lifecycle" });
    expect(await pendingRow(goalB.id)).toBeNull();

    // C. A question accepted after the refinement stays available.
    const clerkC = `c2_${randomUUID()}`;
    const goalC = await goal({ clerk: clerkC, behavior: "Stretch 5 minutes", title: "Stretch" });
    const refinedC = await refine(
      clerkC,
      goalC.id,
      "Stretch 10 minutes",
      goalC.updatedAt,
      `req_${randomUUID()}`
    );
    expect(refinedC.outcome).toBe("refined");
    const boundC = await bindQuestion(
      clerkC,
      goalC.id,
      "Did you stretch 10 minutes?",
      "2099-01-01T00:00:00.000Z"
    );
    expect(boundC.outcome).toBe("recorded");
    expect(await pendingRow(goalC.id)).toMatchObject({
      open_question_pending: true,
      open_question_text: "Did you stretch 10 minutes?",
      open_question_source_message_sid: boundC.sid,
    });

    // D. Replaying the earlier refinement leaves the newer question untouched.
    const clerkD = `c2_${randomUUID()}`;
    const goalD = await goal({ clerk: clerkD, behavior: "Drink water", title: "Water" });
    const requestD = `req_${randomUUID()}`;
    const refinedD = await refine(clerkD, goalD.id, "Drink water with lunch", goalD.updatedAt, requestD);
    expect(refinedD.outcome).toBe("refined");
    const boundD = await bindQuestion(
      clerkD,
      goalD.id,
      "Did you drink water with lunch?",
      "2099-01-01T00:00:00.000Z"
    );
    expect(boundD.outcome).toBe("recorded");
    const beforeReplay = await pendingRow(goalD.id);
    const replayD = await refine(
      clerkD,
      goalD.id,
      "Drink water with lunch",
      goalD.updatedAt,
      requestD
    );
    expect(replayD.outcome).toBe("replayed");
    expect(await pendingRow(goalD.id)).toEqual(beforeReplay);
  });

  it("rolls back both function replacements when the second replacement fails", async () => {
    const signature = "public.v2_refine_goal(text,uuid,text,timestamptz,text,text,text,uuid,text,text)";
    const questionSignature = "public.v2_record_outbound_accountability_question(text,text,text)";
    const before = await pool.query<{ refine: string; question: string }>(
      `SELECT md5(pg_get_functiondef($1::regprocedure)) AS refine,
              md5(pg_get_functiondef($2::regprocedure)) AS question`,
      [signature, questionSignature]
    );
    const definition = await pool.query<{ def: string }>(
      `SELECT pg_get_functiondef($1::regprocedure) AS def`,
      [signature]
    );
    const mutated = definition.rows[0]?.def.replace(
      "BEGIN",
      "BEGIN\n  PERFORM 'pkg1_should_not_persist';"
    );
    expect(mutated).toContain("pkg1_should_not_persist");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(mutated!);
      await expect(
        client.query(`
          CREATE OR REPLACE FUNCTION public.v2_record_outbound_accountability_question(text, text, text)
          RETURNS TABLE (outcome text, reason text)
          LANGUAGE plpgsql
          AS $broken$
          BEGIN
            NOT VALID;
          END;
          $broken$;
        `)
      ).rejects.toThrow();
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    const after = await pool.query<{ refine: string; question: string; persisted: boolean }>(
      `SELECT md5(pg_get_functiondef($1::regprocedure)) AS refine,
              md5(pg_get_functiondef($2::regprocedure)) AS question,
              pg_get_functiondef($1::regprocedure) LIKE '%pkg1_should_not_persist%' AS persisted`,
      [signature, questionSignature]
    );
    expect(after.rows[0]?.refine).toBe(before.rows[0]?.refine);
    expect(after.rows[0]?.question).toBe(before.rows[0]?.question);
    expect(after.rows[0]?.persisted).toBe(false);
  });
});

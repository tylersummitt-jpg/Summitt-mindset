import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261207200000_v2_lifetime_memory_exclusions.sql"
);
const D2_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261207230000_v2_personal_memory_accuracy.sql"
);
const D3_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261208060000_v2_lifetime_both_speakers.sql"
);
const D4_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261208120000_v2_lifetime_memory_correctness.sql"
);
const HOLD_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261203120000_v2_hold_expected_member.sql"
);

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
const databaseUrl = process.env.D1_DATABASE_URL;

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

function loadPg(): { Pool: new (config: { connectionString: string }) => PgPool } {
  const from = process.env.A1_PG_REQUIRE_FROM;
  if (!from) throw new Error("A1_PG_REQUIRE_FROM must point at a package.json that can resolve pg");
  return createRequire(from)("pg");
}

const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE public.sms_inbound_messages (
  clerk_user_id text NOT NULL,
  message_sid text NOT NULL,
  received_at timestamptz,
  raw_body text,
  PRIMARY KEY (clerk_user_id, message_sid)
);
CREATE TABLE public.sms_send_events (
  clerk_user_id text NOT NULL,
  message_sid text,
  status text,
  created_at timestamptz,
  sms_body text,
  metadata jsonb
);
CREATE TABLE public.sms_inbound_coach_jobs (
  message_sid text,
  clerk_user_id text NOT NULL,
  status text,
  outbound_message_sid text,
  sent_at timestamptz,
  reply_body text,
  member_turn_token uuid,
  member_turn_lease_until timestamptz,
  updated_at timestamptz
);
CREATE TABLE public.sms_weekly_send_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  status text,
  message_sid text,
  created_at timestamptz,
  metadata jsonb
);
CREATE TABLE public.account_deletion_requests (
  clerk_user_id text NOT NULL
);
CREATE TABLE public.v2_member_memory_embedding (
  clerk_user_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind = 'inbound'),
  source_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  content_hash text NOT NULL,
  embedding_model text NOT NULL,
  embedding vector(1536) NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'excluded')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clerk_user_id, source_kind, source_id)
);
CREATE TABLE public.v2_member_memory_index_queue (
  clerk_user_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind = 'inbound'),
  source_id text NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  eligibility text NOT NULL DEFAULT 'incremental'
    CHECK (eligibility IN ('incremental', 'reviewed_historical')),
  occurred_at timestamptz,
  PRIMARY KEY (clerk_user_id, source_kind, source_id)
);
CREATE TABLE public.v2_member_memory_boundary (
  clerk_user_id text PRIMARY KEY,
  withhold_retrieval boolean NOT NULL DEFAULT false,
  epoch integer NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  last_request_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.v2_member_memory_boundary_source (
  clerk_user_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('inbound', 'outbound')),
  source_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('do_not_remember', 'do_not_discuss')),
  PRIMARY KEY (clerk_user_id, source_kind, source_id)
);
CREATE TABLE public.v2_member_memory_review (
  clerk_user_id text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('confirmed', 'incomplete', 'ambiguous')),
  confirmed_at timestamptz,
  manifest jsonb,
  CHECK (status <> 'confirmed' OR confirmed_at IS NOT NULL)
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
`;

describe("D1 lifetime exclusion migration file", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("replaces the existing functions and does not add a table, queue, or cron", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_search_member_memory_embedding(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_member_memory_text_hits(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_member_memory_window(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_upsert_member_memory_embedding(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.v2_persist_member_memory_boundary(");
    expect(sql).toContain("hashtext('v2_member_memory_boundary')");
    expect(sql).toContain("pg_advisory_xact_lock_shared");
    expect(sql).not.toMatch(/CREATE\s+TABLE/i);
    expect(sql).not.toMatch(/pg_cron|cron\.schedule/i);
    expect(sql).not.toMatch(/GRANT\s+EXECUTE[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/i);
    expect(sql).toContain("TO service_role");
    expect(sql).toContain(
      "v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240, v_clerk)"
    );
    expect(sql).not.toMatch(/v2_hold_inbound_member_turn\(p_turn_message_sid, p_turn_token, 240\)/);
    expect(sql).not.toContain("CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn");
  });
});

describe.skipIf(!databaseUrl)("D1 isolated PostgreSQL lifetime exclusions", () => {
  let pool: PgPool;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("D1_DATABASE_URL is required");
    const { Pool } = loadPg();
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query("DROP SCHEMA public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
      END $$;
    `);
    await pool.query(SCHEMA);
    await pool.query(
      extractDollarFunction(
        readFileSync(HOLD_MIGRATION, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn("
      )
    );
    await pool.query(readFileSync(MIGRATION, "utf8"));
    await pool.query(readFileSync(D2_MIGRATION, "utf8"));
    await pool.query(readFileSync(D3_MIGRATION, "utf8"));
    await pool.query(readFileSync(D4_MIGRATION, "utf8"));
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function inbound(clerk: string, sid: string, at: string, body: string) {
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ($1, $2, $3, $4)`,
      [clerk, sid, at, body]
    );
  }

  async function vector(fill: number): Promise<string> {
    const result = await pool.query(
      `SELECT array_fill($1::real, ARRAY[1536])::vector(1536)::text AS v`,
      [fill]
    );
    return String(result.rows[0]?.v);
  }

  async function upsert(args: {
    clerk: string;
    sid: string;
    at: string;
    status?: string;
    eligibility?: string;
    notBefore?: string | null;
    vector?: string;
  }): Promise<string> {
    const embedding = args.vector ?? (await vector(0.2));
    const result = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         $1, $2, $3::timestamptz, 'hash', 'text-embedding-3-small', $4::vector(1536), $5, $6, $7::timestamptz
       ) AS result`,
      [
        args.clerk,
        args.sid,
        args.at,
        embedding,
        args.status ?? "active",
        args.eligibility ?? "incremental",
        args.notBefore === undefined ? "2026-01-01T00:00:00Z" : args.notBefore,
      ]
    );
    return String(result.rows[0]?.result);
  }

  it("keeps signatures, invoker rights, search_path, and service_role-only execute", async () => {
    const names = [
      "v2_member_memory_text_hits",
      "v2_member_memory_window",
      "v2_search_member_memory_embedding",
      "v2_persist_member_memory_boundary",
      "v2_upsert_member_memory_embedding",
    ];
    const rows = await pool.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              p.prosecdef AS security_definer,
              p.proconfig AS config,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
       ORDER BY p.proname`,
      [names]
    );
    expect(rows.rows).toHaveLength(names.length);
    for (const row of rows.rows) {
      expect(row.security_definer).toBe(false);
      expect(String(row.config)).toContain("search_path=public");
      expect(row.service_execute).toBe(true);
      expect(row.authenticated_execute).toBe(false);
      expect(row.anon_execute).toBe(false);
    }
    const byName = new Map(rows.rows.map((row) => [String(row.proname), String(row.args)]));
    expect(byName.get("v2_search_member_memory_embedding")).toBe(
      "p_clerk_user_id text, p_query vector, p_limit integer, p_after timestamp with time zone, p_before timestamp with time zone, p_source_kinds text"
    );
    expect(byName.get("v2_member_memory_text_hits")).toBe(
      "p_clerk_user_id text, p_query text, p_limit integer, p_after timestamp with time zone, p_source_kinds text"
    );
    expect(byName.get("v2_member_memory_window")).toBe(
      "p_clerk_user_id text, p_anchor_source_id text, p_at timestamp with time zone, p_radius integer, p_anchor_source_kind text"
    );
    expect(byName.get("v2_upsert_member_memory_embedding")).toBe(
      "p_clerk_user_id text, p_source_id text, p_occurred_at timestamp with time zone, p_content_hash text, p_embedding_model text, p_embedding vector, p_status text, p_eligibility text, p_not_before timestamp with time zone, p_source_kind text, p_claimed_until timestamp with time zone, p_prepared_text text"
    );
    const retired = await pool.query(
      `SELECT count(*)::int AS n FROM pg_proc
       WHERE proname IN ('v2_member_memory_preceding_outbound', 'v2_member_memory_exclude_derived')`
    );
    expect(retired.rows[0]?.n).toBe(0);
    expect(byName.get("v2_persist_member_memory_boundary")).toBe(
      "p_clerk_user_id text, p_request_id text, p_sources jsonb, p_turn_message_sid text, p_turn_token uuid, p_withhold_retrieval boolean, p_subject_changes jsonb, p_lift_withhold boolean"
    );
  });

  it("hides an excluded source from lexical search, vector search, and the window before the limit", async () => {
    await inbound("user_a", "SM_KEEP", "2026-06-01T12:00:00Z", "alpha lighthouse plan");
    await inbound("user_a", "SM_DROP", "2026-06-02T12:00:00Z", "beta lighthouse plan");
    await inbound("user_b", "SM_OTHER", "2026-06-03T12:00:00Z", "beta lighthouse plan");
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_a', 'SM_FAR', 'sent', '2026-06-01T10:00:00Z', 'far coach'),
              ('user_a', 'SM_BEFORE', 'sent', '2026-06-01T11:00:00Z', 'near coach')`
    );
    const keepVector = await vector(1);
    const dropVector = await vector(0);
    expect(
      await upsert({ clerk: "user_a", sid: "SM_KEEP", at: "2026-06-01T12:00:00Z", vector: keepVector })
    ).toBe("indexed");
    expect(
      await upsert({ clerk: "user_a", sid: "SM_DROP", at: "2026-06-02T12:00:00Z", vector: dropVector })
    ).toBe("indexed");
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary_source (clerk_user_id, source_kind, source_id, reason)
       VALUES ('user_a', 'inbound', 'SM_DROP', 'do_not_remember'),
              ('user_a', 'outbound', 'SM_BEFORE', 'do_not_discuss')`
    );
    const lexical = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_a', 'lighthouse', 1, NULL)`
    );
    expect(lexical.rows.map((row) => row.source_id)).toEqual(["SM_KEEP"]);
    const otherMember = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_b', 'lighthouse', 8, NULL)`
    );
    expect(otherMember.rows.map((row) => row.source_id)).toEqual(["SM_OTHER"]);
    const vectors = await pool.query(
      `SELECT source_id FROM public.v2_search_member_memory_embedding(
         'user_a', $1::vector(1536), 8, NULL, NULL
       )`,
      [dropVector]
    );
    expect(vectors.rows.map((row) => row.source_id)).toEqual(["SM_KEEP"]);
    const window = await pool.query(
      `SELECT source_id, relation FROM public.v2_member_memory_window(
         'user_a', 'SM_KEEP', '2026-06-01T12:00:00Z', 1
       ) ORDER BY relation`
    );
    expect(window.rows.map((row) => `${row.relation}:${row.source_id}`)).toEqual([
      "anchor:SM_KEEP",
      "before:SM_FAR",
    ]);
    const excludedAnchor = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_a', 'SM_DROP', '2026-06-02T12:00:00Z', 3
       )`
    );
    const missingAnchor = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_a', 'SM_MISSING', '2026-06-01T12:00:00Z', 3
       )`
    );
    const foreignAnchor = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_a', 'SM_OTHER', '2026-06-03T12:00:00Z', 3
       )`
    );
    const ownedAnchor = await pool.query(
      `SELECT source_id, relation FROM public.v2_member_memory_window(
         'user_b', 'SM_OTHER', '2026-06-03T12:00:00Z', 3
       )`
    );
    expect(excludedAnchor.rows).toEqual([]);
    expect(missingAnchor.rows).toEqual([]);
    expect(foreignAnchor.rows).toEqual([]);
    expect(ownedAnchor.rows.map((row) => `${row.relation}:${row.source_id}`)).toEqual([
      "anchor:SM_OTHER",
    ]);
    const foreign = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_a', 'SM_OTHER', '2026-06-03T12:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z'
       ) AS result`,
      [keepVector]
    );
    expect(foreign.rows[0]?.result).toBe("missing");
    const storedForeign = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_member_memory_embedding WHERE source_id = 'SM_OTHER'`
    );
    expect(storedForeign.rows[0]?.n).toBe(0);
  });

  it("stops optional retrieval for a member-wide restriction and isolates the other member", async () => {
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary (clerk_user_id, withhold_retrieval, epoch)
       VALUES ('user_a', true, 2)`
    );
    const lexical = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_a', 'lighthouse', 8, NULL)`
    );
    const vectors = await pool.query(
      `SELECT source_id FROM public.v2_search_member_memory_embedding(
         'user_a', array_fill(1::real, ARRAY[1536])::vector(1536), 8, NULL, NULL
       )`
    );
    const window = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_a', 'SM_KEEP', '2026-06-01T12:00:00Z', 3
       )`
    );
    expect(lexical.rows).toEqual([]);
    expect(vectors.rows).toEqual([]);
    expect(window.rows).toEqual([]);
    const other = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_b', 'lighthouse', 8, NULL)`
    );
    expect(other.rows.map((row) => row.source_id)).toEqual(["SM_OTHER"]);
    await pool.query(`DELETE FROM public.v2_member_memory_boundary WHERE clerk_user_id = 'user_a'`);
  });

  it("refuses an excluded source before the embedding exists and does not resurrect it", async () => {
    await inbound("user_c", "SM_EARLY", "2026-07-01T12:00:00Z", "remember the harbor");
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary_source (clerk_user_id, source_kind, source_id, reason)
       VALUES ('user_c', 'inbound', 'SM_EARLY', 'do_not_remember')`
    );
    const first = await upsert({ clerk: "user_c", sid: "SM_EARLY", at: "2026-07-01T12:00:00Z" });
    const second = await upsert({ clerk: "user_c", sid: "SM_EARLY", at: "2026-07-01T12:00:00Z" });
    expect(first).toBe("excluded");
    expect(second).toBe("excluded");
    const row = await pool.query(
      `SELECT status, embedding = array_fill(0::real, ARRAY[1536])::vector(1536) AS zeroed
       FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_c' AND source_id = 'SM_EARLY'`
    );
    expect(row.rows[0]).toMatchObject({ status: "excluded", zeroed: true });
    const hits = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_c', 'harbor', 8, NULL)`
    );
    expect(hits.rows).toEqual([]);
  });

  it("serializes exclusion and embedding upsert in both orders", async () => {
    await inbound("user_race", "SM_RACE", "2026-08-01T12:00:00Z", "race the current");
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN");
      await a.query(
        `SELECT pg_advisory_xact_lock(hashtext('v2_member_memory_boundary'), hashtext('user_race'))`
      );
      let finished = false;
      const pending = upsert({
        clerk: "user_race",
        sid: "SM_RACE",
        at: "2026-08-01T12:00:00Z",
      }).then((result) => {
        finished = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(finished).toBe(false);
      await a.query(
        `INSERT INTO public.v2_member_memory_boundary_source (clerk_user_id, source_kind, source_id, reason)
         VALUES ('user_race', 'inbound', 'SM_RACE', 'do_not_remember')`
      );
      await a.query("COMMIT");
      expect(await pending).toBe("excluded");
    } finally {
      await a.query("ROLLBACK").catch(() => undefined);
      a.release();
      b.release();
    }

    await inbound("user_race2", "SM_RACE2", "2026-08-02T12:00:00Z", "second race");
    expect(
      await upsert({ clerk: "user_race2", sid: "SM_RACE2", at: "2026-08-02T12:00:00Z" })
    ).toBe("indexed");
    const holder = await pool.connect();
    const writer = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtext('v2_member_memory_boundary'), hashtext('user_race2'))`
      );
      let finished = false;
      const pending = writer
        .query(
          `SELECT public.v2_persist_member_memory_boundary(
             'user_race2', 'req-race2',
             '[{"source_kind":"inbound","source_id":"SM_RACE2","reason":"do_not_discuss"}]'::jsonb,
             NULL, NULL
           ) AS result`
        )
        .then((result) => {
          finished = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(finished).toBe(false);
      await holder.query("COMMIT");
      const persisted = await pending;
      expect(persisted.rows[0]?.result).toBe("applied");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      writer.release();
    }
    const stored = await pool.query(
      `SELECT status FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_race2' AND source_id = 'SM_RACE2'`
    );
    expect(stored.rows[0]?.status).toBe("excluded");
    expect(
      await upsert({ clerk: "user_race2", sid: "SM_RACE2", at: "2026-08-02T12:00:00Z" })
    ).toBe("excluded");
  });

  it("tombstones only the excluded coach message and leaves the member's own embedding active", async () => {
    await inbound("user_d", "SM_MEMBER", "2026-09-01T12:00:00Z", "the harbor plan");
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body, metadata)
       VALUES ('user_d', 'SM_SEND', 'sent', '2026-09-01T10:00:00Z', 'coach context', '{"sent_at":"2026-09-01T11:00:00Z"}')`
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs
         (clerk_user_id, status, outbound_message_sid, sent_at, reply_body)
       VALUES ('user_d', 'sent', 'SM_JOB', '2026-09-01T11:00:00Z', 'a different accepted reply')`
    );
    expect(await upsert({ clerk: "user_d", sid: "SM_MEMBER", at: "2026-09-01T12:00:00Z" })).toBe(
      "indexed"
    );
    const embedding = await vector(0.4);
    const coach = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_d', 'SM_SEND', '2026-09-01T11:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [embedding]
    );
    expect(coach.rows[0]?.result).toBe("indexed");
    const job = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_d', 'SM_JOB', '2026-09-01T11:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [embedding]
    );
    expect(job.rows[0]?.result).toBe("indexed");
    await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_d', 'req-send',
         '[{"source_kind":"outbound","source_id":"SM_SEND","reason":"do_not_discuss"}]'::jsonb,
         NULL, NULL
       )`
    );
    const member = await pool.query(
      `SELECT status FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_d' AND source_kind = 'inbound' AND source_id = 'SM_MEMBER'`
    );
    const excluded = await pool.query(
      `SELECT status, embedding = array_fill(0::real, ARRAY[1536])::vector(1536) AS zeroed
       FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_d' AND source_kind = 'outbound' AND source_id = 'SM_SEND'`
    );
    const otherCoach = await pool.query(
      `SELECT status FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_d' AND source_kind = 'outbound' AND source_id = 'SM_JOB'`
    );
    expect(member.rows[0]?.status).toBe("active");
    expect(excluded.rows[0]).toMatchObject({ status: "excluded", zeroed: true });
    expect(otherCoach.rows[0]?.status).toBe("active");
  });

  it("blocks indexing during account deletion and enforces historical and incremental eligibility", async () => {
    await inbound("user_e", "SM_DELETE", "2026-05-01T12:00:00Z", "delete me");
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_e')`);
    expect(await upsert({ clerk: "user_e", sid: "SM_DELETE", at: "2026-05-01T12:00:00Z" })).toBe(
      "blocked"
    );
    const none = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_member_memory_embedding WHERE clerk_user_id = 'user_e'`
    );
    expect(none.rows[0]?.n).toBe(0);

    await inbound("user_f", "SM_OLD", "2025-01-01T12:00:00Z", "old history");
    expect(
      await upsert({
        clerk: "user_f",
        sid: "SM_OLD",
        at: "2025-01-01T12:00:00Z",
        eligibility: "reviewed_historical",
        notBefore: null,
      })
    ).toBe("not_eligible");
    expect(
      await upsert({
        clerk: "user_f",
        sid: "SM_OLD",
        at: "2025-01-01T12:00:00Z",
        eligibility: "incremental",
        notBefore: null,
      })
    ).toBe("not_eligible");
    expect(
      await upsert({
        clerk: "user_f",
        sid: "SM_OLD",
        at: "2025-01-01T12:00:00Z",
        eligibility: "incremental",
        notBefore: "2026-01-01T00:00:00Z",
      })
    ).toBe("not_eligible");
    await pool.query(
      `INSERT INTO public.v2_member_memory_review (clerk_user_id, status, confirmed_at)
       VALUES ('user_f', 'confirmed', now())`
    );
    expect(
      await upsert({
        clerk: "user_f",
        sid: "SM_OLD",
        at: "2025-01-01T12:00:00Z",
        eligibility: "reviewed_historical",
        notBefore: null,
      })
    ).toBe("indexed");
  });

  it("accepts the owning member's turn token and rejects a wrong-member or invalid token", async () => {
    const hold = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_hold_inbound_member_turn(text,uuid,integer,text)'::regprocedure)) AS hold_md5,
              pg_get_function_identity_arguments('public.v2_hold_inbound_member_turn(text,uuid,integer,text)'::regprocedure) AS args`
    );
    expect(hold.rows[0]).toEqual({
      hold_md5: "2a5da36289aba2914faa0ccd193ee5a0",
      args: "p_message_sid text, p_turn_token uuid, p_renew_seconds integer, p_expected_clerk_user_id text",
    });
    const token = "11111111-1111-4111-8111-111111111111";
    const inserted = await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs
         (message_sid, clerk_user_id, status, member_turn_token, member_turn_lease_until)
       VALUES ('SM_HOLD', 'user_hold', 'processing', $1::uuid, now() + interval '30 seconds')
       RETURNING member_turn_lease_until`,
      [token]
    );
    const lease = inserted.rows[0]?.member_turn_lease_until;
    const applied = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_hold', 'req-hold', '[]'::jsonb, 'SM_HOLD', $1::uuid
       ) AS result`,
      [token]
    );
    expect(applied.rows[0]?.result).toBe("applied");
    const saved = await pool.query(
      `SELECT withhold_retrieval, epoch FROM public.v2_member_memory_boundary WHERE clerk_user_id = 'user_hold'`
    );
    expect(saved.rows[0]).toMatchObject({ withhold_retrieval: true, epoch: 1 });
    const renewed = await pool.query(
      `SELECT member_turn_lease_until > $1::timestamptz AS renewed
       FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SM_HOLD'`,
      [lease]
    );
    expect(renewed.rows[0]?.renewed).toBe(true);
    const leaseAfterValid = await pool.query(
      `SELECT member_turn_lease_until FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SM_HOLD'`
    );

    const wrongMember = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_other', 'req-wrong', '[]'::jsonb, 'SM_HOLD', $1::uuid
       ) AS result`,
      [token]
    );
    expect(wrongMember.rows[0]?.result).toBe("turn_lost");
    const wrongRow = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_member_memory_boundary WHERE clerk_user_id = 'user_other'`
    );
    expect(wrongRow.rows[0]?.n).toBe(0);
    const leaseAfterWrongMember = await pool.query(
      `SELECT member_turn_lease_until FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SM_HOLD'`
    );
    expect(leaseAfterWrongMember.rows[0]?.member_turn_lease_until).toEqual(
      leaseAfterValid.rows[0]?.member_turn_lease_until
    );

    const invalid = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_hold', 'req-invalid', '[]'::jsonb, 'SM_HOLD', '22222222-2222-4222-8222-222222222222'::uuid
       ) AS result`
    );
    expect(invalid.rows[0]?.result).toBe("turn_lost");
    const epoch = await pool.query(
      `SELECT epoch, last_request_id FROM public.v2_member_memory_boundary WHERE clerk_user_id = 'user_hold'`
    );
    expect(epoch.rows[0]).toMatchObject({ epoch: 1, last_request_id: "req-hold" });
  });
});

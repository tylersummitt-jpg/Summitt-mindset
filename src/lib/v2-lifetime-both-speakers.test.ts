import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const D1 = join(process.cwd(), "supabase/migrations/20261207200000_v2_lifetime_memory_exclusions.sql");
const D2 = join(process.cwd(), "supabase/migrations/20261207230000_v2_personal_memory_accuracy.sql");
const D3 = join(process.cwd(), "supabase/migrations/20261208060000_v2_lifetime_both_speakers.sql");
const D4 = join(process.cwd(), "supabase/migrations/20261208120000_v2_lifetime_memory_correctness.sql");
const HOLD = join(process.cwd(), "supabase/migrations/20261203120000_v2_hold_expected_member.sql");
const databaseUrl = process.env.D3_DATABASE_URL;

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

type QueryRows = { rows: Record<string, unknown>[]; rowCount: number | null };
type PgPool = {
  query: (sql: string, params?: unknown[]) => Promise<QueryRows>;
  connect: () => Promise<{ query: PgPool["query"]; release: () => void }>;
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
  id uuid PRIMARY KEY,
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

describe("D3 both-speaker migration file", () => {
  const sql = readFileSync(D3, "utf8");

  it("widens the existing checks and does not add a table, queue, cron, or delete embeddings", () => {
    expect(sql).toContain("DROP CONSTRAINT v2_member_memory_embedding_source_kind_check");
    expect(sql).toContain("DROP CONSTRAINT v2_member_memory_index_queue_source_kind_check");
    expect(sql).toContain("CHECK (source_kind IN ('inbound', 'outbound'))");
    expect(sql).toContain("p_source_kinds text DEFAULT 'inbound'");
    expect(sql).toContain("p_anchor_source_kind text DEFAULT 'inbound'");
    expect(sql).toContain("LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 4)");
    expect(sql.indexOf("LOCK TABLE public.v2_member_memory_embedding IN SHARE ROW EXCLUSIVE MODE")).toBeLessThan(
      sql.indexOf("DROP CONSTRAINT v2_member_memory_embedding_source_kind_check")
    );
    expect(sql.indexOf("aborted before changes")).toBeLessThan(
      sql.indexOf("DROP FUNCTION IF EXISTS public.v2_member_memory_exclude_derived(text)")
    );
    expect(sql.indexOf("DROP FUNCTION IF EXISTS public.v2_member_memory_preceding_outbound(text, timestamptz)")).toBeLessThan(
      sql.indexOf("DROP CONSTRAINT v2_member_memory_embedding_source_kind_check")
    );
    expect(sql).not.toContain("IF v_embeddings = 0 AND v_queue = 0");
    expect(sql).not.toMatch(/CREATE\s+TABLE/i);
    expect(sql).not.toMatch(/pg_cron|cron\.schedule/i);
    expect(sql).not.toMatch(/DELETE\s+FROM\s+public\.v2_member_memory_(embedding|index_queue)/i);
    expect(sql).not.toMatch(/GRANT\s+EXECUTE[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/i);
  });
});

describe.skipIf(!databaseUrl)("D3 isolated PostgreSQL both speakers", () => {
  let pool: PgPool;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("D3_DATABASE_URL is required");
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
        readFileSync(HOLD, "utf8"),
        "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn("
      )
    );
    await pool.query(readFileSync(D1, "utf8"));
    await pool.query(readFileSync(D2, "utf8"));
    await pool.query(readFileSync(D3, "utf8"));
    await pool.query(readFileSync(D4, "utf8"));
  }, 120000);

  afterAll(async () => {
    await pool?.end();
  });

  async function vector(fill: number): Promise<string> {
    const result = await pool.query(`SELECT array_fill($1::real, ARRAY[1536])::vector(1536)::text AS v`, [fill]);
    return String(result.rows[0]?.v);
  }

  it("indexes accepted scheduled and reactive wording and refuses ineligible sends", async () => {
    await pool.query(
      `INSERT INTO public.sms_send_events
         (clerk_user_id, message_sid, status, created_at, sms_body, metadata)
       VALUES
         ('user_out', 'SM_EDIT', 'sent', '2026-03-01T08:00:00Z', 'edited lighthouse wording', '{"sent_at":"2026-03-01T09:00:00Z","draft":"machine draft"}'),
         ('user_out', 'SM_TWILIO', 'accepted', '2026-03-01T07:00:00Z', 'historical lighthouse wording', '{"sent_at":"2026-03-01T10:00:00Z"}'),
         ('user_out', 'SM_QUEUED', 'queued', '2026-03-01T07:00:00Z', 'queued lighthouse wording', NULL),
         ('user_out', 'SM_NOBODY', 'accepted', '2026-03-01T07:00:00Z', '   ', '{"final_body_sent":"hidden lighthouse wording"}'),
         ('user_out', 'SM_RESERVED', 'reserved', '2026-03-01T09:00:00Z', 'reserved lighthouse wording', NULL),
         ('user_out', 'SM_FAILED', 'failed', '2026-03-01T09:00:00Z', 'failed lighthouse wording', NULL),
         ('user_out', 'SM_EMPTY', 'sent', '2026-03-01T09:00:00Z', '   ', '{"sent_at":"2026-03-01T09:00:00Z"}'),
         ('user_out', 'SM_BADTIME', 'sent', '2026-03-02T09:00:00Z', 'fallback lighthouse wording', '{"sent_at":"not-a-timestamp"}')`
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs
         (clerk_user_id, status, outbound_message_sid, sent_at, reply_body)
       VALUES
         ('user_out', 'sent', 'SM_REPLY', '2026-03-03T09:00:00Z', 'reactive lighthouse reply'),
         ('user_out', 'sending', 'SM_OPEN', '2026-03-03T10:00:00Z', 'unfinalized lighthouse reply')`
    );
    await pool.query(
      `INSERT INTO public.sms_weekly_send_events (id, clerk_user_id, status, message_sid, created_at, metadata)
       VALUES
         ('11111111-1111-4111-8111-111111111111', 'user_out', 'sent', NULL, '2026-03-04T09:00:00Z', '{"sms_body":"weekly lighthouse note","preview":"draft weekly"}'),
         ('22222222-2222-4222-8222-222222222222', 'user_out', 'sent', NULL, '2026-03-05T09:00:00Z', '{"preview":"preview only","candidate_body":"candidate only"}'),
         ('33333333-3333-4333-8333-333333333333', 'user_out', 'reserved', NULL, '2026-03-06T09:00:00Z', '{"sms_body":"reserved weekly"}'),
         ('44444444-4444-4444-8444-444444444444', 'user_out', 'accepted', 'SM_WEEK', '2026-03-07T08:00:00Z', '{"sms_body":"historical weekly lighthouse","sent_at":"2026-03-07T09:00:00Z","preview":"draft weekly"}'),
         ('55555555-5555-4555-8555-555555555555', 'user_out', 'accepted', NULL, '2026-03-08T08:00:00Z', '{"sms_body":"accepted weekly without sid"}'),
         ('66666666-6666-4666-8666-666666666666', 'user_out', 'accepted', 'SM_WEEK_PREVIEW', '2026-03-09T08:00:00Z', '{"preview":"preview only"}')`
    );
    const accepted = await pool.query(
      `SELECT source_id, occurred_at, body, resolution
       FROM public.v2_member_memory_accepted_messages('user_out', 'outbound', NULL)
       ORDER BY source_id`
    );
    expect(accepted.rows).toEqual([
      expect.objectContaining({
        source_id: "11111111-1111-4111-8111-111111111111",
        body: "weekly lighthouse note",
        resolution: "ready",
      }),
      expect.objectContaining({
        source_id: "44444444-4444-4444-8444-444444444444",
        body: "historical weekly lighthouse",
        resolution: "ready",
      }),
      expect.objectContaining({
        source_id: "SM_BADTIME",
        body: "fallback lighthouse wording",
        resolution: "ready",
      }),
      expect.objectContaining({
        source_id: "SM_EDIT",
        body: "edited lighthouse wording",
        resolution: "ready",
      }),
      expect.objectContaining({
        source_id: "SM_REPLY",
        body: "reactive lighthouse reply",
        resolution: "ready",
      }),
      expect.objectContaining({
        source_id: "SM_TWILIO",
        body: "historical lighthouse wording",
        resolution: "ready",
      }),
    ]);
    expect(new Date(String(accepted.rows.find((row) => row.source_id === "SM_EDIT")?.occurred_at)).toISOString()).toBe(
      "2026-03-01T09:00:00.000Z"
    );
    expect(new Date(String(accepted.rows.find((row) => row.source_id === "SM_BADTIME")?.occurred_at)).toISOString()).toBe(
      "2026-03-02T09:00:00.000Z"
    );
    expect(new Date(String(accepted.rows.find((row) => row.source_id === "SM_TWILIO")?.occurred_at)).toISOString()).toBe(
      "2026-03-01T10:00:00.000Z"
    );
    expect(
      new Date(String(accepted.rows.find((row) => row.source_id === "44444444-4444-4444-8444-444444444444")?.occurred_at)).toISOString()
    ).toBe("2026-03-07T09:00:00.000Z");
    const embedding = await vector(0.3);
    const edited = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_out', 'SM_EDIT', '2026-01-01T00:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [embedding]
    );
    expect(edited.rows[0]?.result).toBe("indexed");
    const stored = await pool.query(
      `SELECT occurred_at FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_out' AND source_kind = 'outbound' AND source_id = 'SM_EDIT'`
    );
    expect(new Date(String(stored.rows[0]?.occurred_at)).toISOString()).toBe("2026-03-01T09:00:00.000Z");
    for (const sid of [
      "SM_RESERVED",
      "SM_FAILED",
      "SM_EMPTY",
      "SM_QUEUED",
      "SM_NOBODY",
      "SM_OPEN",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
    ]) {
      const refused = await pool.query(
        `SELECT public.v2_upsert_member_memory_embedding(
           'user_out', $1, '2026-03-01T09:00:00Z', 'hash', 'text-embedding-3-small',
           $2::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
         ) AS result`,
        [sid, embedding]
      );
      expect(refused.rows[0]?.result).toBe("missing");
    }
  });

  it("does not choose between conflicting accepted bodies and keeps one row when the body matches", async () => {
    await pool.query(
      `INSERT INTO public.sms_send_events
         (clerk_user_id, message_sid, status, created_at, sms_body, metadata)
       VALUES
         ('user_conflict', 'SM_DUP', 'sent', '2026-04-02T09:00:00Z', 'second lighthouse body', NULL),
         ('user_conflict', 'SM_DUP', 'sent', '2026-04-01T09:00:00Z', 'first lighthouse body', NULL),
         ('user_same', 'SM_SAME_BODY', 'sent', '2026-04-02T09:00:00Z', 'same lighthouse body', NULL),
         ('user_same', 'SM_SAME_BODY', 'sent', '2026-04-01T08:00:00Z', 'same lighthouse body', NULL),
         ('user_mixed', 'SM_MIXED', 'sent', '2026-04-03T09:00:00Z', 'sent lighthouse body', NULL),
         ('user_mixed', 'SM_MIXED', 'accepted', '2026-04-03T08:00:00Z', 'accepted lighthouse body', NULL),
         ('user_mixed_same', 'SM_MIXED_SAME', 'sent', '2026-04-04T10:00:00Z', 'shared lighthouse body', '{"sent_at":"2026-04-04T11:00:00Z"}'),
         ('user_mixed_same', 'SM_MIXED_SAME', 'accepted', '2026-04-04T09:00:00Z', 'shared lighthouse body', '{"sent_at":"2026-04-04T09:30:00Z"}')`
    );
    const conflict = await pool.query(
      `SELECT resolution, body FROM public.v2_member_memory_accepted_messages('user_conflict', 'outbound', 'SM_DUP')`
    );
    expect(conflict.rows[0]).toMatchObject({ resolution: "conflict", body: null });
    const embedding = await vector(0.2);
    const refused = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_conflict', 'SM_DUP', '2026-04-01T09:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [embedding]
    );
    expect(refused.rows[0]?.result).toBe("conflict");
    const queued = await pool.query(
      `SELECT public.v2_enqueue_member_memory_index('user_conflict', 'SM_DUP', '2026-01-01T00:00:00Z', 'outbound') AS result`
    );
    expect(queued.rows[0]?.result).toBe("conflict");
    const same = await pool.query(
      `SELECT resolution, occurred_at FROM public.v2_member_memory_accepted_messages('user_same', 'outbound', 'SM_SAME_BODY')`
    );
    expect(same.rows).toHaveLength(1);
    expect(same.rows[0]?.resolution).toBe("ready");
    expect(new Date(String(same.rows[0]?.occurred_at)).toISOString()).toBe("2026-04-01T08:00:00.000Z");
    const mixed = await pool.query(
      `SELECT resolution, body FROM public.v2_member_memory_accepted_messages('user_mixed', 'outbound', 'SM_MIXED')`
    );
    expect(mixed.rows[0]).toMatchObject({ resolution: "conflict", body: null });
    const mixedSame = await pool.query(
      `SELECT resolution, occurred_at FROM public.v2_member_memory_accepted_messages('user_mixed_same', 'outbound', 'SM_MIXED_SAME')`
    );
    expect(mixedSame.rows).toHaveLength(1);
    expect(mixedSame.rows[0]?.resolution).toBe("ready");
    expect(new Date(String(mixedSame.rows[0]?.occurred_at)).toISOString()).toBe("2026-04-04T09:30:00.000Z");
    const mixedIndex = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_mixed', 'SM_MIXED', '2026-04-03T08:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [embedding]
    );
    expect(mixedIndex.rows[0]?.result).toBe("conflict");
    const mixedQueue = await pool.query(
      `SELECT public.v2_enqueue_member_memory_index('user_mixed', 'SM_MIXED', '2026-01-01T00:00:00Z', 'outbound') AS result`
    );
    expect(mixedQueue.rows[0]?.result).toBe("conflict");
    const sameIndex = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_mixed_same', 'SM_MIXED_SAME', '2026-04-04T09:30:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [embedding]
    );
    expect(sameIndex.rows[0]?.result).toBe("indexed");
    const sameQueue = await pool.query(
      `SELECT public.v2_enqueue_member_memory_index('user_mixed_same', 'SM_MIXED_SAME', '2026-01-01T00:00:00Z', 'outbound') AS result`
    );
    expect(sameQueue.rows[0]?.result).toBe("enqueued");
  });

  it("retrieves, indexes, and excludes historical accepted scheduled and weekly messages", async () => {
    const weeklyId = "77777777-7777-4777-8777-777777777777";
    const previewId = "88888888-8888-4888-8888-888888888888";
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_hist', 'SM_MEMBER', '2026-08-01T12:00:00Z', 'member harbor plan')`
    );
    await pool.query(
      `INSERT INTO public.sms_send_events
         (clerk_user_id, message_sid, status, created_at, sms_body, metadata)
       VALUES
         ('user_hist', 'SM_HIST', 'accepted', '2026-08-01T08:00:00Z', 'historical scheduled harbor', '{"sent_at":"2026-08-01T10:00:00Z"}'),
         ('user_hist', 'SM_BLANK', 'accepted', '2026-08-01T08:00:00Z', '   ', '{"final_body_sent":"hidden harbor wording"}')`
    );
    await pool.query(
      `INSERT INTO public.sms_weekly_send_events (id, clerk_user_id, status, message_sid, created_at, metadata)
       VALUES
         ($1, 'user_hist', 'accepted', 'SM_WEEK_HIST', '2026-08-02T08:00:00Z', '{"body":"historical weekly harbor","preview":"draft weekly harbor","sent_at":"2026-08-02T09:00:00Z"}'),
         ($2, 'user_hist', 'accepted', 'SM_WEEK_PREVIEW', '2026-08-03T08:00:00Z', '{"preview":"preview harbor only","candidate_body":"candidate harbor only"}')`,
      [weeklyId, previewId]
    );

    const beforeIndex = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_member_memory_text_hits('user_hist', 'harbor', 8, NULL, 'both')
       ORDER BY occurred_at DESC, source_id`
    );
    expect(beforeIndex.rows).toEqual([
      { source_kind: "outbound", source_id: weeklyId },
      { source_kind: "inbound", source_id: "SM_MEMBER" },
      { source_kind: "outbound", source_id: "SM_HIST" },
    ]);
    const defaultLexical = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_hist', 'harbor', 8, NULL)`
    );
    expect(defaultLexical.rows).toEqual([{ source_id: "SM_MEMBER" }]);
    const scheduledWindow = await pool.query(
      `SELECT source_id, speaker, body, relation FROM public.v2_member_memory_window(
         'user_hist', 'SM_HIST', '2026-08-01T10:00:00Z', 0, 'outbound'
       )`
    );
    expect(scheduledWindow.rows).toEqual([
      {
        source_id: "SM_HIST",
        speaker: "coach",
        body: "historical scheduled harbor",
        relation: "anchor",
      },
    ]);
    const weeklyWindow = await pool.query(
      `SELECT source_id, speaker, body, relation FROM public.v2_member_memory_window(
         'user_hist', $1, '2026-08-02T09:00:00Z', 0, 'outbound'
       )`,
      [weeklyId]
    );
    expect(weeklyWindow.rows).toEqual([
      {
        source_id: weeklyId,
        speaker: "coach",
        body: "historical weekly harbor",
        relation: "anchor",
      },
    ]);

    const memberVector = await vector(0.2);
    const scheduledVector = await vector(0.8);
    const weeklyVector = await vector(0.4);
    for (const call of [
      {
        id: "SM_MEMBER",
        at: "2026-08-01T12:00:00Z",
        kind: "inbound",
        embedding: memberVector,
      },
      {
        id: "SM_HIST",
        at: "2026-08-01T10:00:00Z",
        kind: "outbound",
        embedding: scheduledVector,
      },
      {
        id: weeklyId,
        at: "2026-08-02T09:00:00Z",
        kind: "outbound",
        embedding: weeklyVector,
      },
    ]) {
      const indexed = await pool.query(
        `SELECT public.v2_upsert_member_memory_embedding(
           'user_hist', $1, $2, 'hash', 'text-embedding-3-small',
           $3::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', $4
         ) AS result`,
        [call.id, call.at, call.embedding, call.kind]
      );
      expect(indexed.rows[0]?.result).toBe("indexed");
      const queued = await pool.query(
        `SELECT public.v2_enqueue_member_memory_index('user_hist', $1, '2026-01-01T00:00:00Z', $2) AS result`,
        [call.id, call.kind]
      );
      expect(queued.rows[0]?.result).toBe("enqueued");
    }
    const semantic = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_search_member_memory_embedding(
         'user_hist', $1::vector(1536), 8, NULL, NULL, 'both'
       )`,
      [scheduledVector]
    );
    expect(semantic.rows.map((row) => `${row.source_kind}:${row.source_id}`).sort()).toEqual([
      "inbound:SM_MEMBER",
      `outbound:${weeklyId}`,
      "outbound:SM_HIST",
    ]);
    const defaultSemantic = await pool.query(
      `SELECT source_id, source_kind FROM public.v2_search_member_memory_embedding(
         'user_hist', $1::vector(1536), 8, NULL, NULL
       )`,
      [scheduledVector]
    );
    expect(defaultSemantic.rows).toEqual([{ source_id: "SM_MEMBER", source_kind: "inbound" }]);

    await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_hist', 'req-hist',
         $1::jsonb,
         NULL, NULL, false, NULL, false
       )`,
      [
        JSON.stringify([
          { source_kind: "outbound", source_id: "SM_HIST", reason: "do_not_remember" },
          { source_kind: "outbound", source_id: weeklyId, reason: "do_not_discuss" },
        ]),
      ]
    );
    const lexicalAfter = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_hist', 'harbor', 8, NULL, 'both')`
    );
    expect(lexicalAfter.rows).toEqual([{ source_id: "SM_MEMBER" }]);
    const semanticAfter = await pool.query(
      `SELECT source_id FROM public.v2_search_member_memory_embedding(
         'user_hist', $1::vector(1536), 8, NULL, NULL, 'both'
       )`,
      [scheduledVector]
    );
    expect(semanticAfter.rows).toEqual([{ source_id: "SM_MEMBER" }]);
    const hiddenScheduled = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_hist', 'SM_HIST', '2026-08-01T10:00:00Z', 3, 'outbound'
       )`
    );
    const hiddenWeekly = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_hist', $1, '2026-08-02T09:00:00Z', 3, 'outbound'
       )`,
      [weeklyId]
    );
    expect(hiddenScheduled.rows).toEqual([]);
    expect(hiddenWeekly.rows).toEqual([]);
    const stored = await pool.query(
      `SELECT source_id, status, embedding = array_fill(0::real, ARRAY[1536])::vector(1536) AS zeroed
       FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_hist'
       ORDER BY source_id`
    );
    expect(stored.rows).toEqual([
      { source_id: weeklyId, status: "excluded", zeroed: true },
      { source_id: "SM_HIST", status: "excluded", zeroed: true },
      { source_id: "SM_MEMBER", status: "active", zeroed: false },
    ]);
    const again = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_hist', 'SM_HIST', '2026-08-01T10:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [scheduledVector]
    );
    expect(again.rows[0]?.result).toBe("excluded");

    for (const sourceId of ["SM_BLANK", previewId]) {
      const refused = await pool.query(
        `SELECT public.v2_upsert_member_memory_embedding(
           'user_hist', $1, '2026-08-01T08:00:00Z', 'hash', 'text-embedding-3-small',
           $2::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
         ) AS result`,
        [sourceId, scheduledVector]
      );
      expect(refused.rows[0]?.result).toBe("missing");
      const notQueued = await pool.query(
        `SELECT public.v2_enqueue_member_memory_index('user_hist', $1, '2026-01-01T00:00:00Z', 'outbound') AS result`,
        [sourceId]
      );
      expect(notQueued.rows[0]?.result).toBe("missing");
    }
  });

  it("keeps the same source id distinguishable and defaults deployed search to inbound", async () => {
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_both', 'SM_SHARED', '2026-05-01T12:00:00Z', 'member lighthouse plan')`
    );
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_both', 'SM_SHARED', 'sent', '2026-05-01T11:00:00Z', 'coach lighthouse advice')`
    );
    const embedding = await vector(0.8);
    const other = await vector(0.1);
    expect(
      (
        await pool.query(
          `SELECT public.v2_upsert_member_memory_embedding(
             'user_both', 'SM_SHARED', '2026-05-01T12:00:00Z', 'hash', 'text-embedding-3-small',
             $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z'
           ) AS result`,
          [other]
        )
      ).rows[0]?.result
    ).toBe("indexed");
    expect(
      (
        await pool.query(
          `SELECT public.v2_upsert_member_memory_embedding(
             'user_both', 'SM_SHARED', '2026-05-01T11:00:00Z', 'hash', 'text-embedding-3-small',
             $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
           ) AS result`,
          [embedding]
        )
      ).rows[0]?.result
    ).toBe("indexed");
    const rows = await pool.query(
      `SELECT source_kind FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_both' AND source_id = 'SM_SHARED' ORDER BY source_kind`
    );
    expect(rows.rows.map((row) => row.source_kind)).toEqual(["inbound", "outbound"]);
    const legacy = await pool.query(
      `SELECT source_id, source_kind FROM public.v2_search_member_memory_embedding(
         'user_both', $1::vector(1536), 8, NULL, NULL
       )`,
      [embedding]
    );
    expect(legacy.rows).toEqual([{ source_id: "SM_SHARED", source_kind: "inbound" }]);
    const both = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_search_member_memory_embedding(
         'user_both', $1::vector(1536), 8, NULL, NULL, 'both'
       )`,
      [embedding]
    );
    expect(both.rows.map((row) => row.source_kind).sort()).toEqual(["inbound", "outbound"]);
    const lexicalLegacy = await pool.query(
      `SELECT source_id, source_kind FROM public.v2_member_memory_text_hits('user_both', 'lighthouse', 8, NULL)`
    );
    expect(lexicalLegacy.rows).toEqual([{ source_id: "SM_SHARED", source_kind: "inbound" }]);
    const lexicalBoth = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_member_memory_text_hits('user_both', 'lighthouse', 8, NULL, 'both')
       ORDER BY source_kind`
    );
    expect(lexicalBoth.rows).toEqual([
      { source_kind: "inbound", source_id: "SM_SHARED" },
      { source_kind: "outbound", source_id: "SM_SHARED" },
    ]);
    const legacyWindow = await pool.query(
      `SELECT source_kind, source_id, relation FROM public.v2_member_memory_window(
         'user_both', 'SM_SHARED', '2026-05-01T12:00:00Z', 0
       )`
    );
    expect(legacyWindow.rows).toEqual([
      expect.objectContaining({ source_kind: "inbound", source_id: "SM_SHARED", relation: "anchor" }),
    ]);
    const outboundWindow = await pool.query(
      `SELECT source_kind, source_id, speaker, relation FROM public.v2_member_memory_window(
         'user_both', 'SM_SHARED', '2026-05-01T11:00:00Z', 1, 'outbound'
       ) ORDER BY relation`
    );
    expect(outboundWindow.rows).toEqual([
      expect.objectContaining({ source_kind: "inbound", source_id: "SM_SHARED", relation: "after" }),
      expect.objectContaining({
        source_kind: "outbound",
        source_id: "SM_SHARED",
        speaker: "coach",
        relation: "anchor",
      }),
    ]);
  });

  it("returns no episode for a missing, foreign, or excluded outbound anchor", async () => {
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_anchor', 'SM_NEAR', '2026-05-02T12:00:00Z', 'nearby member lighthouse')`
    );
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_other_anchor', 'SM_FOREIGN', 'sent', '2026-05-02T11:00:00Z', 'foreign coach lighthouse')`
    );
    const missing = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_anchor', 'SM_GONE', '2026-05-02T12:00:00Z', 3, 'outbound'
       )`
    );
    const foreign = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_anchor', 'SM_FOREIGN', '2026-05-02T11:00:00Z', 3, 'outbound'
       )`
    );
    expect(missing.rows).toEqual([]);
    expect(foreign.rows).toEqual([]);
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_anchor', 'SM_HIDDEN', 'sent', '2026-05-02T11:00:00Z', 'hidden coach lighthouse')`
    );
    await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_anchor', 'req-hide',
         '[{"source_kind":"outbound","source_id":"SM_HIDDEN","reason":"do_not_remember"}]'::jsonb,
         NULL, NULL, false, NULL, false
       )`
    );
    const excluded = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_window(
         'user_anchor', 'SM_HIDDEN', '2026-05-02T11:00:00Z', 3, 'outbound'
       )`
    );
    expect(excluded.rows).toEqual([]);
    const lexical = await pool.query(
      `SELECT source_id, source_kind FROM public.v2_member_memory_text_hits(
         'user_anchor', 'lighthouse', 8, NULL, 'both'
       )`
    );
    expect(lexical.rows).toEqual([{ source_id: "SM_NEAR", source_kind: "inbound" }]);
  });

  it("keeps retrieval inside one member and leaves global backfill intact", async () => {
    const weeklyA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const weeklyB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES
         ('user_iso_a', 'SM_A_IN', '2026-12-01T11:00:00Z', 'alpha member lighthouse'),
         ('user_iso_b', 'SM_B_IN', '2026-12-01T11:30:00Z', 'bravo member lighthouse')`
    );
    await pool.query(
      `INSERT INTO public.sms_send_events
         (clerk_user_id, message_sid, status, created_at, sms_body, metadata)
       VALUES
         ('user_iso_a', 'SM_A_OUT', 'accepted', '2026-12-01T09:00:00Z', 'alpha scheduled lighthouse', '{"sent_at":"2026-12-01T10:00:00Z"}'),
         ('user_iso_b', 'SM_B_OUT', 'accepted', '2026-12-01T09:30:00Z', 'bravo scheduled lighthouse', '{"sent_at":"2026-12-01T10:30:00Z"}')`
    );
    await pool.query(
      `INSERT INTO public.sms_weekly_send_events (id, clerk_user_id, status, message_sid, created_at, metadata)
       VALUES
         ($1, 'user_iso_a', 'accepted', 'SM_A_WEEK', '2026-12-01T11:30:00Z', '{"body":"alpha weekly lighthouse","sent_at":"2026-12-01T12:00:00Z"}'),
         ($2, 'user_iso_b', 'accepted', 'SM_B_WEEK', '2026-12-01T12:00:00Z', '{"sms_body":"bravo weekly lighthouse","sent_at":"2026-12-01T12:30:00Z"}')`,
      [weeklyA, weeklyB]
    );

    const queryVector = await vector(0.7);
    for (const clerk of [null, "", "   "]) {
      const lexical = await pool.query(
        `SELECT source_id FROM public.v2_member_memory_text_hits($1, 'lighthouse', 8, NULL, 'both')`,
        [clerk]
      );
      const semantic = await pool.query(
        `SELECT source_id FROM public.v2_search_member_memory_embedding(
           $1, $2::vector(1536), 8, NULL, NULL, 'both'
         )`,
        [clerk, queryVector]
      );
      const outboundWindow = await pool.query(
        `SELECT source_id, relation FROM public.v2_member_memory_window(
           $1, 'SM_B_OUT', '2026-12-01T10:30:00Z', 3, 'outbound'
         )`,
        [clerk]
      );
      const inboundWindow = await pool.query(
        `SELECT source_id, relation FROM public.v2_member_memory_window(
           $1, 'SM_B_IN', '2026-12-01T11:30:00Z', 3, 'inbound'
         )`,
        [clerk]
      );
      expect(lexical.rows).toEqual([]);
      expect(semantic.rows).toEqual([]);
      expect(outboundWindow.rows).toEqual([]);
      expect(inboundWindow.rows).toEqual([]);
    }

    const foreign = await pool.query(
      `SELECT source_id, relation FROM public.v2_member_memory_window(
         'user_iso_a', 'SM_B_OUT', '2026-12-01T10:30:00Z', 3, 'outbound'
       )`
    );
    expect(foreign.rows).toEqual([]);
    const ownWindow = await pool.query(
      `SELECT source_kind, source_id, body, relation FROM public.v2_member_memory_window(
         'user_iso_a', 'SM_A_OUT', '2026-12-01T10:00:00Z', 1, 'outbound'
       ) ORDER BY relation`
    );
    expect(ownWindow.rows).toEqual([
      expect.objectContaining({
        source_kind: "inbound",
        source_id: "SM_A_IN",
        body: "alpha member lighthouse",
        relation: "after",
      }),
      expect.objectContaining({
        source_kind: "outbound",
        source_id: "SM_A_OUT",
        body: "alpha scheduled lighthouse",
        relation: "anchor",
      }),
    ]);
    const weeklyWindow = await pool.query(
      `SELECT source_id, body, relation FROM public.v2_member_memory_window(
         'user_iso_a', $1, '2026-12-01T12:00:00Z', 0, 'outbound'
       )`,
      [weeklyA]
    );
    expect(weeklyWindow.rows).toEqual([
      { source_id: weeklyA, body: "alpha weekly lighthouse", relation: "anchor" },
    ]);
    const alpha = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_member_memory_text_hits(
         'user_iso_a', 'lighthouse', 8, NULL, 'both'
       ) ORDER BY occurred_at, source_id`
    );
    expect(alpha.rows).toEqual([
      { source_kind: "outbound", source_id: "SM_A_OUT" },
      { source_kind: "inbound", source_id: "SM_A_IN" },
      { source_kind: "outbound", source_id: weeklyA },
    ]);
    const inboundOnly = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_iso_a', 'lighthouse', 8, NULL)`
    );
    expect(inboundOnly.rows).toEqual([{ source_id: "SM_A_IN" }]);
    const bravoLeak = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_iso_a', 'bravo', 8, NULL, 'both')`
    );
    expect(bravoLeak.rows).toEqual([]);
    const bravo = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_iso_b', 'bravo', 8, NULL, 'both')
       ORDER BY occurred_at, source_id`
    );
    expect(bravo.rows.map((row) => row.source_id)).toEqual(["SM_B_OUT", "SM_B_IN", weeklyB]);

    const globalPage = await pool.query(
      `SELECT clerk_user_id, source_kind, message_sid
       FROM public.v2_member_memory_backfill_page(NULL, NULL, NULL, 50, '2026-12-01T00:00:00Z', 'both', 'inbound')
       ORDER BY received_at, source_kind, message_sid`
    );
    expect(globalPage.rows).toEqual([
      { clerk_user_id: "user_iso_a", source_kind: "outbound", message_sid: "SM_A_OUT" },
      { clerk_user_id: "user_iso_b", source_kind: "outbound", message_sid: "SM_B_OUT" },
      { clerk_user_id: "user_iso_a", source_kind: "inbound", message_sid: "SM_A_IN" },
      { clerk_user_id: "user_iso_b", source_kind: "inbound", message_sid: "SM_B_IN" },
      { clerk_user_id: "user_iso_a", source_kind: "outbound", message_sid: weeklyA },
      { clerk_user_id: "user_iso_b", source_kind: "outbound", message_sid: weeklyB },
    ]);
    for (const clerk of ["", "   "]) {
      const blankPage = await pool.query(
        `SELECT message_sid FROM public.v2_member_memory_backfill_page($1, NULL, NULL, 50, NULL, 'both', 'inbound')`,
        [clerk]
      );
      expect(blankPage.rows).toEqual([]);
    }
    const memberPage = await pool.query(
      `SELECT clerk_user_id, message_sid
       FROM public.v2_member_memory_backfill_page('user_iso_a', NULL, NULL, 50, '2026-12-01T00:00:00Z', 'both', 'inbound')
       ORDER BY received_at, message_sid`
    );
    expect(memberPage.rows).toEqual([
      { clerk_user_id: "user_iso_a", message_sid: "SM_A_OUT" },
      { clerk_user_id: "user_iso_a", message_sid: "SM_A_IN" },
      { clerk_user_id: "user_iso_a", message_sid: weeklyA },
    ]);

    const alphaVector = await vector(0.15);
    const bravoVector = await vector(0.85);
    expect(
      (
        await pool.query(
          `SELECT public.v2_upsert_member_memory_embedding(
             'user_iso_a', 'SM_A_IN', '2026-12-01T11:00:00Z', 'hash', 'text-embedding-3-small',
             $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'inbound'
           ) AS result`,
          [alphaVector]
        )
      ).rows[0]?.result
    ).toBe("indexed");
    expect(
      (
        await pool.query(
          `SELECT public.v2_upsert_member_memory_embedding(
             'user_iso_a', 'SM_A_OUT', '2026-12-01T10:00:00Z', 'hash', 'text-embedding-3-small',
             $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
           ) AS result`,
          [alphaVector]
        )
      ).rows[0]?.result
    ).toBe("indexed");
    expect(
      (
        await pool.query(
          `SELECT public.v2_upsert_member_memory_embedding(
             'user_iso_b', 'SM_B_OUT', '2026-12-01T10:30:00Z', 'hash', 'text-embedding-3-small',
             $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
           ) AS result`,
          [bravoVector]
        )
      ).rows[0]?.result
    ).toBe("indexed");
    const alphaSearch = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_search_member_memory_embedding(
         'user_iso_a', $1::vector(1536), 8, NULL, NULL, 'both'
       )`,
      [alphaVector]
    );
    expect(alphaSearch.rows.map((row) => `${row.source_kind}:${row.source_id}`).sort()).toEqual([
      "inbound:SM_A_IN",
      "outbound:SM_A_OUT",
    ]);
    const bravoSearch = await pool.query(
      `SELECT source_id FROM public.v2_search_member_memory_embedding(
         'user_iso_b', $1::vector(1536), 8, NULL, NULL, 'outbound'
       )`,
      [bravoVector]
    );
    expect(bravoSearch.rows).toEqual([{ source_id: "SM_B_OUT" }]);
    const unnamed = await pool.query(
      `SELECT source_id FROM public.v2_search_member_memory_embedding(
         NULL, $1::vector(1536), 8, NULL, NULL, 'both'
       )`,
      [bravoVector]
    );
    expect(unnamed.rows).toEqual([]);
  });

  it("hides a restricted coach message without hiding the member message", async () => {
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_split', 'SM_MEMBER', '2026-06-01T12:00:00Z', 'member harbor plan')`
    );
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_split', 'SM_COACH', 'sent', '2026-06-01T11:00:00Z', 'coach harbor advice')`
    );
    const memberVector = await vector(0.25);
    const coachVector = await vector(0.9);
    await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_split', 'SM_MEMBER', '2026-06-01T12:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'inbound'
       )`,
      [memberVector]
    );
    await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_split', 'SM_COACH', '2026-06-01T11:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       )`,
      [coachVector]
    );
    await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_split', 'req-coach',
         '[{"source_kind":"outbound","source_id":"SM_COACH","reason":"do_not_discuss"}]'::jsonb,
         NULL, NULL, false, NULL, false
       )`
    );
    const semantic = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_search_member_memory_embedding(
         'user_split', $1::vector(1536), 8, NULL, NULL, 'both'
       )`,
      [coachVector]
    );
    expect(semantic.rows).toEqual([{ source_kind: "inbound", source_id: "SM_MEMBER" }]);
    const lexical = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_member_memory_text_hits(
         'user_split', 'harbor', 8, NULL, 'both'
       )`
    );
    expect(lexical.rows).toEqual([{ source_kind: "inbound", source_id: "SM_MEMBER" }]);
    const member = await pool.query(
      `SELECT status FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_split' AND source_kind = 'inbound' AND source_id = 'SM_MEMBER'`
    );
    const coach = await pool.query(
      `SELECT status, embedding = array_fill(0::real, ARRAY[1536])::vector(1536) AS zeroed
       FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_split' AND source_kind = 'outbound' AND source_id = 'SM_COACH'`
    );
    expect(member.rows[0]?.status).toBe("active");
    expect(coach.rows[0]).toMatchObject({ status: "excluded", zeroed: true });
    const again = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_split', 'SM_COACH', '2026-06-01T11:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`,
      [coachVector]
    );
    expect(again.rows[0]?.result).toBe("excluded");
  });

  it("withholds both speakers and blocks indexing while an account is being deleted", async () => {
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary (clerk_user_id, withhold_retrieval, epoch)
       VALUES ('user_both', true, 2)`
    );
    const hidden = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_text_hits('user_both', 'lighthouse', 8, NULL, 'both')`
    );
    const vectors = await pool.query(
      `SELECT source_id FROM public.v2_search_member_memory_embedding(
         'user_both', array_fill(0.1::real, ARRAY[1536])::vector(1536), 8, NULL, NULL, 'both'
       )`
    );
    expect(hidden.rows).toEqual([]);
    expect(vectors.rows).toEqual([]);
    await pool.query(`DELETE FROM public.v2_member_memory_boundary WHERE clerk_user_id = 'user_both'`);

    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_delete', 'SM_DELETE', '2026-07-01T12:00:00Z', 'delete this harbor')`
    );
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_delete')`);
    const embedding = await vector(0.2);
    const blocked = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_delete', 'SM_DELETE', '2026-07-01T12:00:00Z', 'hash', 'text-embedding-3-small',
         $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'inbound'
       ) AS result`,
      [embedding]
    );
    const enqueue = await pool.query(
      `SELECT public.v2_enqueue_member_memory_index(
         'user_delete', 'SM_DELETE', '2026-01-01T00:00:00Z', 'inbound'
       ) AS result`
    );
    expect(blocked.rows[0]?.result).toBe("blocked");
    expect(enqueue.rows[0]?.result).toBe("blocked");
    const stored = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_member_memory_embedding WHERE clerk_user_id = 'user_delete'`
    );
    const queued = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_member_memory_index_queue WHERE clerk_user_id = 'user_delete'`
    );
    expect(stored.rows[0]?.n).toBe(0);
    expect(queued.rows[0]?.n).toBe(0);
  });

  it("requires historical review and claims, retries, and completes each source kind", async () => {
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_hist', 'SM_OLD_COACH', 'sent', '2025-02-01T12:00:00Z', 'old coach harbor')`
    );
    const unreviewed = await pool.query(
      `SELECT public.v2_enqueue_reviewed_member_memory_index('user_hist', 'SM_OLD_COACH', 'outbound') AS result`
    );
    expect(unreviewed.rows[0]?.result).toBe("not_reviewed");
    await pool.query(
      `INSERT INTO public.v2_member_memory_review (clerk_user_id, status, confirmed_at)
       VALUES ('user_hist', 'confirmed', now())`
    );
    const reviewed = await pool.query(
      `SELECT public.v2_enqueue_reviewed_member_memory_index('user_hist', 'SM_OLD_COACH', 'outbound') AS result`
    );
    expect(reviewed.rows[0]?.result).toBe("enqueued");
    const recent = await pool.query(
      `SELECT public.v2_enqueue_member_memory_index(
         'user_hist', 'SM_OLD_COACH', '2026-01-01T00:00:00Z', 'outbound'
       ) AS result`
    );
    expect(recent.rows[0]?.result).toBe("historical");

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_q', 'SM_Q', '2026-08-01T12:00:00Z', 'queued harbor')`
    );
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_q', 'SM_Q', 'sent', '2026-08-01T11:00:00Z', 'queued coach harbor')`
    );
    expect(
      (
        await pool.query(
          `SELECT public.v2_enqueue_member_memory_index('user_q', 'SM_Q', '2026-01-01T00:00:00Z', 'inbound') AS result`
        )
      ).rows[0]?.result
    ).toBe("enqueued");
    expect(
      (
        await pool.query(
          `SELECT public.v2_enqueue_member_memory_index('user_q', 'SM_Q', '2026-01-01T00:00:00Z', 'outbound') AS result`
        )
      ).rows[0]?.result
    ).toBe("enqueued");
    for (const n of [3, 4, 5]) {
      await pool.query(
        `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
         VALUES ('user_q', $1, '2026-08-02T12:00:00Z', 'more harbor')`,
        [`SM_Q${n}`]
      );
      await pool.query(
        `SELECT public.v2_enqueue_member_memory_index('user_q', $1, '2026-01-01T00:00:00Z', 'inbound')`,
        [`SM_Q${n}`]
      );
    }
    const claimed = await pool.query(
      `SELECT source_kind, source_id FROM public.v2_claim_member_memory_index(10, 120)`
    );
    expect(claimed.rows).toHaveLength(5);
    expect(claimed.rows.every((row) => row.source_kind === "inbound" || row.source_kind === "outbound")).toBe(true);
    const outbound = claimed.rows.find((row) => row.source_kind === "outbound" && row.source_id === "SM_Q");
    const inbound = claimed.rows.find((row) => row.source_kind === "inbound" && row.source_id === "SM_Q");
    expect(outbound).toBeTruthy();
    expect(inbound).toBeTruthy();
    await pool.query(
      `DELETE FROM public.v2_member_memory_index_queue
       WHERE clerk_user_id = 'user_q' AND source_kind = 'outbound' AND source_id = 'SM_Q'`
    );
    const remainingShared = await pool.query(
      `SELECT source_kind FROM public.v2_member_memory_index_queue
       WHERE clerk_user_id = 'user_q' AND source_id = 'SM_Q'`
    );
    expect(remainingShared.rows).toEqual([{ source_kind: "inbound" }]);

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue WHERE clerk_user_id = 'user_q'`);
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, attempts, claimed_until, occurred_at)
       VALUES
         ('user_q', 'outbound', 'SM_STALE', 5, now() - interval '13 hours', '2026-08-01T11:00:00Z'),
         ('user_q', 'inbound', 'SM_LEASED', 5, now() + interval '1 hour', '2026-08-01T12:00:00Z')`
    );
    const retried = await pool.query(
      `SELECT source_kind, source_id, attempts FROM public.v2_claim_member_memory_index(4, 120)`
    );
    expect(retried.rows).toEqual([
      expect.objectContaining({ source_kind: "outbound", source_id: "SM_STALE", attempts: 0 }),
    ]);
  });

  it("caps a claim at 20, reserves historical progress, and ignores a stale lease", async () => {
    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    for (let n = 0; n < 21; n += 1) {
      await pool.query(
        `INSERT INTO public.v2_member_memory_index_queue
           (clerk_user_id, source_kind, source_id, eligibility, occurred_at)
         VALUES ('user_cap', 'inbound', $1, 'incremental', '2026-08-01T00:00:00Z')`,
        [`SM_CAP_${n}`]
      );
    }
    const first = await pool.query(`SELECT source_id FROM public.v2_claim_member_memory_index(100, 120)`);
    expect(first.rows).toHaveLength(20);
    const second = await pool.query(`SELECT source_id FROM public.v2_claim_member_memory_index(100, 120)`);
    expect(second.rows).toHaveLength(1);

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    for (let n = 0; n < 3; n += 1) {
      await pool.query(
        `INSERT INTO public.v2_member_memory_index_queue
           (clerk_user_id, source_kind, source_id, eligibility, enqueued_at, occurred_at)
         VALUES ('user_fair', 'inbound', $1, 'incremental', now(), '2026-08-01T00:00:00Z')`,
        [`SM_INC_${n}`]
      );
    }
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, eligibility, enqueued_at, occurred_at)
       VALUES ('user_fair', 'inbound', 'SM_HIST', 'reviewed_historical', now() - interval '2 days', '2026-01-01T00:00:00Z')`
    );
    const mixed = await pool.query(
      `SELECT eligibility FROM public.v2_claim_member_memory_index(4, 120)`
    );
    expect(mixed.rows.filter((row) => row.eligibility === "incremental")).toHaveLength(3);
    expect(mixed.rows.filter((row) => row.eligibility === "reviewed_historical")).toHaveLength(1);

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, occurred_at)
       VALUES
         ('user_lock', 'inbound', 'SM_LOCK_A', '2026-08-01T00:00:00Z'),
         ('user_lock', 'inbound', 'SM_LOCK_B', '2026-08-01T00:00:00Z')`
    );
    const left = await pool.connect();
    const right = await pool.connect();
    try {
      await left.query("BEGIN");
      await right.query("BEGIN");
      const leftClaim = await left.query(`SELECT source_id FROM public.v2_claim_member_memory_index(1, 120)`);
      const rightClaim = await right.query(`SELECT source_id FROM public.v2_claim_member_memory_index(1, 120)`);
      expect(leftClaim.rows).toHaveLength(1);
      expect(rightClaim.rows).toHaveLength(1);
      expect(leftClaim.rows[0]?.source_id).not.toBe(rightClaim.rows[0]?.source_id);
      await left.query("COMMIT");
      await right.query("COMMIT");
    } finally {
      await left.query("ROLLBACK").catch(() => undefined);
      await right.query("ROLLBACK").catch(() => undefined);
      left.release();
      right.release();
    }

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, occurred_at)
       VALUES ('user_fence', 'inbound', 'SM_FENCE', '2026-08-01T00:00:00Z')`
    );
    const leased = await pool.query(`SELECT claimed_until FROM public.v2_claim_member_memory_index(1, 120)`);
    await pool.query(
      `UPDATE public.v2_member_memory_index_queue
       SET claimed_until = now() + interval '5 minutes'
       WHERE source_id = 'SM_FENCE'`
    );
    const stale = await pool.query(
      `DELETE FROM public.v2_member_memory_index_queue
       WHERE clerk_user_id = 'user_fence' AND source_kind = 'inbound' AND source_id = 'SM_FENCE'
         AND claimed_until = $1`,
      [leased.rows[0]?.claimed_until]
    );
    expect(stale.rowCount).toBe(0);
    const stillThere = await pool.query(
      `SELECT source_id FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_FENCE'`
    );
    expect(stillThere.rows).toHaveLength(1);
  });

  it("leaves a deleted member out of a global backfill page", async () => {
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_deleted_page')`);
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES
         ('user_deleted_page', 'SM_GONE', '2099-06-02T00:00:00Z', 'deleted harbor'),
         ('user_live_page', 'SM_LIVE', '2099-06-02T00:00:00Z', 'live harbor')`
    );
    const page = await pool.query(
      `SELECT clerk_user_id FROM public.v2_member_memory_backfill_page(
         NULL, '2099-06-01T00:00:00Z', '', 20, NULL, 'both', 'inbound', ''
       )`
    );
    const clerks = page.rows.map((row) => row.clerk_user_id);
    expect(clerks).toContain("user_live_page");
    expect(clerks).not.toContain("user_deleted_page");
  });

  it("keeps a post-cutover message eligible after 22 days and fills unused claim slots", async () => {
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES
         ('user_outage', 'SM_KEEP', now() - interval '22 days', 'still eligible harbor'),
         ('user_outage', 'SM_BEFORE', now() - interval '40 days', 'before the floor')`
    );
    const kept = await pool.query(
      `SELECT message_sid
       FROM public.v2_member_memory_backfill_page(
         'user_outage', NULL, NULL, 20, now() - interval '30 days', 'both', 'inbound', NULL
       )`
    );
    expect(kept.rows.map((row) => row.message_sid)).toEqual(["SM_KEEP"]);

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, eligibility, occurred_at)
       VALUES ('user_slots', 'inbound', 'SM_ONE', 'incremental', '2026-08-01T00:00:00Z')`
    );
    for (let n = 0; n < 5; n += 1) {
      await pool.query(
        `INSERT INTO public.v2_member_memory_index_queue
           (clerk_user_id, source_kind, source_id, eligibility, occurred_at)
         VALUES ('user_slots', 'inbound', $1, 'reviewed_historical', '2026-01-01T00:00:00Z')`,
        [`SM_H${n}`]
      );
    }
    const mixed = await pool.query(
      `SELECT eligibility FROM public.v2_claim_member_memory_index(4, 120)`
    );
    expect(mixed.rows.filter((row) => row.eligibility === "incremental")).toHaveLength(1);
    expect(mixed.rows.filter((row) => row.eligibility === "reviewed_historical")).toHaveLength(3);

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    for (let n = 0; n < 5; n += 1) {
      await pool.query(
        `INSERT INTO public.v2_member_memory_index_queue
           (clerk_user_id, source_kind, source_id, eligibility, occurred_at)
         VALUES ('user_slots', 'inbound', $1, 'reviewed_historical', '2026-01-01T00:00:00Z')`,
        [`SM_ONLY_H${n}`]
      );
    }
    const historyOnly = await pool.query(
      `SELECT eligibility FROM public.v2_claim_member_memory_index(4, 120)`
    );
    expect(historyOnly.rows).toHaveLength(4);
    expect(historyOnly.rows.every((row) => row.eligibility === "reviewed_historical")).toBe(true);

    await pool.query(`DELETE FROM public.v2_member_memory_index_queue`);
    for (let n = 0; n < 5; n += 1) {
      await pool.query(
        `INSERT INTO public.v2_member_memory_index_queue
           (clerk_user_id, source_kind, source_id, eligibility, occurred_at)
         VALUES ('user_slots', 'inbound', $1, 'incremental', '2026-08-01T00:00:00Z')`,
        [`SM_ONLY_I${n}`]
      );
    }
    const incrementalOnly = await pool.query(
      `SELECT eligibility FROM public.v2_claim_member_memory_index(4, 120)`
    );
    expect(incrementalOnly.rows).toHaveLength(4);
    expect(incrementalOnly.rows.every((row) => row.eligibility === "incremental")).toBe(true);
  });

  it("rejects a superseded worker inside the embedding write", async () => {
    const vectorA = await vector(0.2);
    const vectorB = await vector(0.8);
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_lease_race', 'SM_LEASE_RACE', '2026-08-01T00:00:00Z', 'current harbor')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, occurred_at, claimed_until)
       VALUES (
         'user_lease_race', 'inbound', 'SM_LEASE_RACE', '2026-08-01T00:00:00Z',
         date_trunc('milliseconds', clock_timestamp()) + interval '30 minutes'
       )`
    );
    const seenLease = await pool.query(
      `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_RACE'`
    );
    const leaseA = seenLease.rows[0]?.claimed_until;
    const workerA = await pool.connect();
    const workerB = await pool.connect();
    try {
      await workerA.query("BEGIN");
      const checked = await workerA.query(
        `SELECT body FROM public.v2_member_memory_accepted_messages('user_lease_race', 'inbound', 'SM_LEASE_RACE')`
      );
      expect(checked.rows[0]?.body).toBe("current harbor");
      const held = await workerA.query(
        `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_RACE'`
      );
      expect(new Date(String(held.rows[0]?.claimed_until)).toISOString()).toBe(new Date(String(leaseA)).toISOString());

      await workerB.query("BEGIN");
      await workerB.query(
        `UPDATE public.v2_member_memory_index_queue
         SET claimed_until = date_trunc('milliseconds', clock_timestamp()) + interval '45 minutes'
         WHERE source_id = 'SM_LEASE_RACE'`
      );
      const claimed = await workerB.query(
        `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_RACE'`
      );
      const wrote = await workerB.query(
        `SELECT public.v2_upsert_member_memory_embedding(
           'user_lease_race', 'SM_LEASE_RACE', '2026-08-01T00:00:00Z', 'hash-b',
           'text-embedding-3-small', $1::vector(1536), 'active', 'incremental',
           '2026-01-01T00:00:00Z', 'inbound', $2::timestamptz, 'member: current harbor'
         ) AS result`,
        [vectorB, claimed.rows[0]?.claimed_until]
      );
      expect(wrote.rows[0]?.result).toBe("indexed");
      await workerB.query("COMMIT");

      const rejected = await workerA.query(
        `SELECT public.v2_upsert_member_memory_embedding(
           'user_lease_race', 'SM_LEASE_RACE', '2026-08-01T00:00:00Z', 'hash-a',
           'text-embedding-3-small', $1::vector(1536), 'active', 'incremental',
           '2026-01-01T00:00:00Z', 'inbound', $2::timestamptz, 'member: current harbor'
         ) AS result`,
        [vectorA, leaseA]
      );
      expect(rejected.rows[0]?.result).toBe("lease_lost");
      await workerA.query("COMMIT");
    } finally {
      await workerA.query("ROLLBACK").catch(() => undefined);
      await workerB.query("ROLLBACK").catch(() => undefined);
      workerA.release();
      workerB.release();
    }

    const stored = await pool.query(
      `SELECT content_hash, status,
              embedding = $1::vector(1536) AS current_vector
       FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_lease_race' AND source_id = 'SM_LEASE_RACE'`,
      [vectorB]
    );
    expect(stored.rows[0]).toMatchObject({ content_hash: "hash-b", status: "active", current_vector: true });

    await pool.query(
      `UPDATE public.sms_inbound_messages SET raw_body = 'replaced harbor' WHERE message_sid = 'SM_LEASE_RACE'`
    );
    const currentLease = await pool.query(
      `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_RACE'`
    );
    const stale = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_lease_race', 'SM_LEASE_RACE', '2026-08-01T00:00:00Z', 'hash-a',
         'text-embedding-3-small', $1::vector(1536), 'active', 'incremental',
         '2026-01-01T00:00:00Z', 'inbound', $2::timestamptz, 'member: current harbor'
       ) AS result`,
      [vectorA, currentLease.rows[0]?.claimed_until]
    );
    expect(stale.rows[0]?.result).toBe("stale");
    const unchanged = await pool.query(
      `SELECT content_hash, embedding = $1::vector(1536) AS current_vector
       FROM public.v2_member_memory_embedding WHERE source_id = 'SM_LEASE_RACE'`,
      [vectorB]
    );
    expect(unchanged.rows[0]).toMatchObject({ content_hash: "hash-b", current_vector: true });

    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_lease_ok', 'SM_LEASE_OK', '2026-08-02T00:00:00Z', 'fresh harbor')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, occurred_at, claimed_until)
       VALUES (
         'user_lease_ok', 'inbound', 'SM_LEASE_OK', '2026-08-02T00:00:00Z',
         date_trunc('milliseconds', clock_timestamp()) + interval '30 minutes'
       )`
    );
    const okLease = await pool.query(
      `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_OK'`
    );
    const current = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_lease_ok', 'SM_LEASE_OK', '2026-08-02T00:00:00Z', 'hash-ok',
         'text-embedding-3-small', $1::vector(1536), 'active', 'incremental',
         '2026-01-01T00:00:00Z', 'inbound', $2::timestamptz, 'member: fresh harbor'
       ) AS result`,
      [vectorB, okLease.rows[0]?.claimed_until]
    );
    expect(current.rows[0]?.result).toBe("indexed");

    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_lease_tomb', 'SM_LEASE_TOMB', '2026-08-03T00:00:00Z', 'tomb harbor')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary_source
         (clerk_user_id, source_kind, source_id, reason)
       VALUES ('user_lease_tomb', 'inbound', 'SM_LEASE_TOMB', 'do_not_remember')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, occurred_at, claimed_until)
       VALUES (
         'user_lease_tomb', 'inbound', 'SM_LEASE_TOMB', '2026-08-03T00:00:00Z',
         date_trunc('milliseconds', clock_timestamp()) + interval '30 minutes'
       )`
    );
    const tombLease = await pool.query(
      `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_TOMB'`
    );
    const tomb = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_lease_tomb', 'SM_LEASE_TOMB', '2026-08-03T00:00:00Z', 'hash-tomb',
         'text-embedding-3-small', $1::vector(1536), 'active', 'incremental',
         '2026-01-01T00:00:00Z', 'inbound', $2::timestamptz, 'member: tomb harbor'
       ) AS result`,
      [vectorB, tombLease.rows[0]?.claimed_until]
    );
    expect(tomb.rows[0]?.result).toBe("excluded");
    const tombstone = await pool.query(
      `SELECT status, embedding = array_fill(0::real, ARRAY[1536])::vector(1536) AS zeroed
       FROM public.v2_member_memory_embedding WHERE source_id = 'SM_LEASE_TOMB'`
    );
    expect(tombstone.rows[0]).toMatchObject({ status: "excluded", zeroed: true });

    await pool.query(
      `INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_lease_deleted')`
    );
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_lease_deleted', 'SM_LEASE_DELETED', '2026-08-04T00:00:00Z', 'deleted harbor')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, occurred_at, claimed_until)
       VALUES (
         'user_lease_deleted', 'inbound', 'SM_LEASE_DELETED', '2026-08-04T00:00:00Z',
         date_trunc('milliseconds', clock_timestamp()) + interval '30 minutes'
       )`
    );
    const deletedLease = await pool.query(
      `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_DELETED'`
    );
    const blocked = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_lease_deleted', 'SM_LEASE_DELETED', '2026-08-04T00:00:00Z', 'hash-deleted',
         'text-embedding-3-small', $1::vector(1536), 'active', 'incremental',
         '2026-01-01T00:00:00Z', 'inbound', $2::timestamptz, 'member: deleted harbor'
       ) AS result`,
      [vectorA, deletedLease.rows[0]?.claimed_until]
    );
    expect(blocked.rows[0]?.result).toBe("blocked");
    const noDeletedEmbedding = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_member_memory_embedding WHERE source_id = 'SM_LEASE_DELETED'`
    );
    expect(noDeletedEmbedding.rows[0]?.n).toBe(0);

    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_lease_review', 'SM_LEASE_REVIEW', '2026-08-05T00:00:00Z', 'review harbor')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_index_queue
         (clerk_user_id, source_kind, source_id, eligibility, occurred_at, claimed_until)
       VALUES (
         'user_lease_review', 'inbound', 'SM_LEASE_REVIEW', 'reviewed_historical',
         '2026-08-05T00:00:00Z', date_trunc('milliseconds', clock_timestamp()) + interval '30 minutes'
       )`
    );
    const reviewLease = await pool.query(
      `SELECT claimed_until FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_LEASE_REVIEW'`
    );
    const unreviewed = await pool.query(
      `SELECT public.v2_upsert_member_memory_embedding(
         'user_lease_review', 'SM_LEASE_REVIEW', '2026-08-05T00:00:00Z', 'hash-review',
         'text-embedding-3-small', $1::vector(1536), 'active', 'reviewed_historical',
         NULL, 'inbound', $2::timestamptz, 'member: review harbor'
       ) AS result`,
      [vectorB, reviewLease.rows[0]?.claimed_until]
    );
    expect(unreviewed.rows[0]?.result).toBe("not_eligible");
    const noReviewEmbedding = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_member_memory_embedding WHERE source_id = 'SM_LEASE_REVIEW'`
    );
    expect(noReviewEmbedding.rows[0]?.n).toBe(0);
  });

  it("recognizes a weekly body when sms_body is blank and rejects preview-only rows", async () => {
    await pool.query(
      `INSERT INTO public.sms_weekly_send_events (id, clerk_user_id, status, message_sid, created_at, metadata)
       VALUES
         ('abababab-abab-4aba-8aba-abababababab', 'user_blank_weekly', 'sent', NULL, '2026-04-01T09:00:00Z',
           '{"sms_body":"   ","body":"the real weekly body","body_preview":"preview weekly"}'),
         ('bcbcbcbc-bcbc-4bcb-8bcb-bcbcbcbcbcbc', 'user_blank_weekly', 'accepted', 'SM_WEEK_FINAL', '2026-04-02T09:00:00Z',
           '{"sms_body":"","final_body":"final weekly body","candidate_body":"candidate weekly"}'),
         ('cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd', 'user_blank_weekly', 'sent', NULL, '2026-04-03T09:00:00Z',
           '{"body_preview":"preview only","candidate_body":"reconstructed weekly"}')`
    );
    const accepted = await pool.query(
      `SELECT source_id, body, resolution
       FROM public.v2_member_memory_accepted_messages('user_blank_weekly', 'outbound', NULL)
       ORDER BY source_id`
    );
    expect(accepted.rows).toEqual([
      expect.objectContaining({
        source_id: "abababab-abab-4aba-8aba-abababababab",
        body: "the real weekly body",
        resolution: "ready",
      }),
      expect.objectContaining({
        source_id: "bcbcbcbc-bcbc-4bcb-8bcb-bcbcbcbcbcbc",
        body: "final weekly body",
        resolution: "ready",
      }),
    ]);
  });

  it("pages both speakers without skipping or repeating", async () => {
    const stamps = ["2026-09-01T10:00:00Z", "2026-09-01T11:00:00Z", "2026-09-01T12:00:00Z"];
    for (const [index, at] of stamps.entries()) {
      await pool.query(
        `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
         VALUES ('user_page', $1, $2, 'page member')`,
        [`SM_IN_${index}`, at]
      );
      await pool.query(
        `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
         VALUES ('user_page', $1, 'sent', $2, 'page coach')`,
        [`SM_OUT_${index}`, at]
      );
    }
    const seen: string[] = [];
    let after: string | null = null;
    let afterSid: string | null = null;
    let afterKind: string | null = null;
    for (let page = 0; page < 6; page += 1) {
      const rows = await pool.query(
        `SELECT source_kind, message_sid, received_at
         FROM public.v2_member_memory_backfill_page('user_page', $1::timestamptz, $2, 2, NULL, 'both', $3)`,
        [after, afterSid, afterKind]
      );
      if (rows.rows.length === 0) break;
      for (const row of rows.rows) seen.push(`${row.source_kind}:${row.message_sid}`);
      const last = rows.rows[rows.rows.length - 1];
      after = last?.received_at instanceof Date ? last.received_at.toISOString() : String(last?.received_at);
      afterSid = String(last?.message_sid);
      afterKind = String(last?.source_kind);
    }
    expect(seen).toEqual([
      "inbound:SM_IN_0",
      "outbound:SM_OUT_0",
      "inbound:SM_IN_1",
      "outbound:SM_OUT_1",
      "inbound:SM_IN_2",
      "outbound:SM_OUT_2",
    ]);
    const legacyPage = await pool.query(
      `SELECT source_kind FROM public.v2_member_memory_backfill_page('user_page', NULL, NULL, 50, NULL)`
    );
    expect(legacyPage.rows.every((row) => row.source_kind === "inbound")).toBe(true);
    expect(legacyPage.rows).toHaveLength(3);
  });

  it("pages a global tie across members when the cursor includes clerk_user_id", async () => {
    const at = "2099-01-01T12:00:00Z";
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES
         ('user_tie_b', 'SM_TIE', $1, 'second member harbor'),
         ('user_tie_a', 'SM_TIE', $1, 'first member harbor')`,
      [at]
    );
    const first = await pool.query(
      `SELECT clerk_user_id, message_sid, source_kind, received_at
       FROM public.v2_member_memory_backfill_page(NULL, '2098-12-31T00:00:00Z', '', 1, NULL, 'both', 'inbound', '')`
    );
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0]).toMatchObject({
      clerk_user_id: "user_tie_a",
      message_sid: "SM_TIE",
      source_kind: "inbound",
    });
    const received = first.rows[0]?.received_at;
    const cursor = received instanceof Date ? received.toISOString() : String(received);
    const second = await pool.query(
      `SELECT clerk_user_id, message_sid
       FROM public.v2_member_memory_backfill_page(NULL, $1::timestamptz, $2, 1, NULL, 'both', 'inbound', $3)`,
      [cursor, "SM_TIE", "user_tie_a"]
    );
    expect(second.rows).toEqual([
      expect.objectContaining({ clerk_user_id: "user_tie_b", message_sid: "SM_TIE" }),
    ]);
    const memberPage = await pool.query(
      `SELECT clerk_user_id FROM public.v2_member_memory_backfill_page('user_tie_b', NULL, NULL, 50, NULL, 'inbound')`
    );
    expect(memberPage.rows).toEqual([{ clerk_user_id: "user_tie_b" }]);
  });

  it("serializes an outbound exclusion against an embedding write", async () => {
    await pool.query(
      `INSERT INTO public.sms_send_events (clerk_user_id, message_sid, status, created_at, sms_body)
       VALUES ('user_race_out', 'SM_RACE_OUT', 'sent', '2026-10-01T12:00:00Z', 'race the coach harbor')`
    );
    const embedding = await vector(0.4);
    const holder = await pool.connect();
    const writer = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtext('v2_member_memory_boundary'), hashtext('user_race_out'))`
      );
      let finished = false;
      const pending = writer
        .query(
          `SELECT public.v2_upsert_member_memory_embedding(
             'user_race_out', 'SM_RACE_OUT', '2026-10-01T12:00:00Z', 'hash', 'text-embedding-3-small',
             $1::vector(1536), 'active', 'incremental', '2026-01-01T00:00:00Z', 'outbound'
           ) AS result`,
          [embedding]
        )
        .then((result) => {
          finished = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(finished).toBe(false);
      await holder.query(
        `INSERT INTO public.v2_member_memory_boundary_source
           (clerk_user_id, source_kind, source_id, reason)
         VALUES ('user_race_out', 'outbound', 'SM_RACE_OUT', 'do_not_remember')`
      );
      await holder.query("COMMIT");
      expect((await pending).rows[0]?.result).toBe("excluded");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      writer.release();
    }
  });

  it("aborts before changes when a customer row exists and blocks a concurrent insert", async () => {
    if (!databaseUrl) throw new Error("D3_DATABASE_URL is required");
    const { Pool } = loadPg();
    const admin = new Pool({ connectionString: databaseUrl });
    const migration = readFileSync(D3, "utf8");
    const names = ["d3_guard_embedding", "d3_guard_queue", "d3_guard_race"];
    async function recreate(name: string) {
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.query(`CREATE DATABASE ${name}`);
      const url = databaseUrl!.replace(/\/[^/]+$/, `/${name}`);
      const next = new Pool({ connectionString: url });
      await next.query(SCHEMA);
      await next.query(`
        CREATE FUNCTION public.v2_member_memory_preceding_outbound(p_clerk text, p_at timestamptz)
        RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;
        CREATE FUNCTION public.v2_member_memory_exclude_derived(p_clerk text)
        RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
      `);
      return next;
    }
    const opened: PgPool[] = [];
    try {
      const embeddingDb = await recreate(names[0]);
      opened.push(embeddingDb);
      await embeddingDb.query(
        `INSERT INTO public.v2_member_memory_embedding
           (clerk_user_id, source_kind, source_id, occurred_at, content_hash, embedding_model, embedding, status)
         VALUES (
           'user_keep', 'inbound', 'SM_KEEP', now(), 'hash', 'text-embedding-3-small',
           array_fill(0::real, ARRAY[1536])::vector(1536), 'active'
         )`
      );
      await expect(embeddingDb.query(migration)).rejects.toThrow(/aborted before changes: embedding rows=1, queue rows=0/);
      const keptEmbedding = await embeddingDb.query(
        `SELECT count(*)::int AS n FROM public.v2_member_memory_embedding WHERE source_id = 'SM_KEEP'`
      );
      const embeddingHelpers = await embeddingDb.query(
        `SELECT count(*)::int AS n FROM pg_proc
         WHERE proname IN ('v2_member_memory_preceding_outbound', 'v2_member_memory_exclude_derived')`
      );
      const embeddingCheck = await embeddingDb.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conname = 'v2_member_memory_embedding_source_kind_check'`
      );
      const newFunction = await embeddingDb.query(
        `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'v2_member_memory_accepted_messages'`
      );
      expect(keptEmbedding.rows[0]?.n).toBe(1);
      expect(embeddingHelpers.rows[0]?.n).toBe(2);
      expect(String(embeddingCheck.rows[0]?.def)).toContain("source_kind = 'inbound'");
      expect(newFunction.rows[0]?.n).toBe(0);

      const queueDb = await recreate(names[1]);
      opened.push(queueDb);
      await queueDb.query(
        `INSERT INTO public.v2_member_memory_index_queue
           (clerk_user_id, source_kind, source_id, occurred_at)
         VALUES ('user_keep', 'inbound', 'SM_QUEUED', now())`
      );
      await expect(queueDb.query(migration)).rejects.toThrow(/aborted before changes: embedding rows=0, queue rows=1/);
      const keptQueue = await queueDb.query(
        `SELECT count(*)::int AS n FROM public.v2_member_memory_index_queue WHERE source_id = 'SM_QUEUED'`
      );
      expect(keptQueue.rows[0]?.n).toBe(1);

      const raceDb = await recreate(names[2]);
      opened.push(raceDb);
      const holder = await raceDb.connect();
      const writer = await raceDb.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE public.v2_member_memory_embedding IN SHARE ROW EXCLUSIVE MODE");
        await holder.query("LOCK TABLE public.v2_member_memory_index_queue IN SHARE ROW EXCLUSIVE MODE");
        let inserted = false;
        const pending = writer
          .query(
            `INSERT INTO public.v2_member_memory_embedding
               (clerk_user_id, source_kind, source_id, occurred_at, content_hash, embedding_model, embedding, status)
             VALUES (
               'user_race', 'inbound', 'SM_RACE', now(), 'hash', 'text-embedding-3-small',
               array_fill(0::real, ARRAY[1536])::vector(1536), 'active'
             )`
          )
          .then((result) => {
            inserted = true;
            return result;
          });
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(inserted).toBe(false);
        const during = await holder.query(`SELECT count(*)::int AS n FROM public.v2_member_memory_embedding`);
        expect(during.rows[0]?.n).toBe(0);
        await holder.query("DROP FUNCTION public.v2_member_memory_exclude_derived(text)");
        await holder.query("DROP FUNCTION public.v2_member_memory_preceding_outbound(text, timestamptz)");
        await holder.query("COMMIT");
        await pending;
        expect(inserted).toBe(true);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        writer.release();
      }
      const raced = await raceDb.query(
        `SELECT
           (SELECT count(*)::int FROM public.v2_member_memory_embedding WHERE source_id = 'SM_RACE') AS embeddings,
           (SELECT count(*)::int FROM pg_proc
             WHERE proname IN ('v2_member_memory_preceding_outbound', 'v2_member_memory_exclude_derived')) AS helpers`
      );
      expect(raced.rows[0]).toMatchObject({ embeddings: 1, helpers: 0 });
    } finally {
      await Promise.all(opened.map((item) => item.end()));
      for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
    }
  }, 30000);

  it("keeps service_role as the only executor and one overload of each replaced function", async () => {
    const names = [
      "v2_member_memory_accepted_messages",
      "v2_member_memory_timestamptz",
      "v2_search_member_memory_embedding",
      "v2_member_memory_text_hits",
      "v2_member_memory_window",
      "v2_upsert_member_memory_embedding",
      "v2_enqueue_member_memory_index",
      "v2_enqueue_reviewed_member_memory_index",
      "v2_claim_member_memory_index",
      "v2_member_memory_backfill_page",
      "v2_persist_member_memory_boundary",
    ];
    const rows = await pool.query(
      `SELECT p.proname, p.oid::text AS oid,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])`,
      [names]
    );
    expect(rows.rows).toHaveLength(names.length);
    for (const row of rows.rows) {
      expect(row.service_execute).toBe(true);
      expect(row.anon_execute).toBe(false);
      expect(row.authenticated_execute).toBe(false);
    }
    const hold = await pool.query(
      `SELECT md5(pg_get_functiondef('public.v2_hold_inbound_member_turn(text,uuid,integer,text)'::regprocedure)) AS hash`
    );
    expect(hold.rows[0]?.hash).toBe("2a5da36289aba2914faa0ccd193ee5a0");
  });
});

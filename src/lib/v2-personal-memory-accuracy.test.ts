import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261207230000_v2_personal_memory_accuracy.sql"
);
const D1 = join(
  process.cwd(),
  "supabase/migrations/20261207200000_v2_lifetime_memory_exclusions.sql"
);
const D3 = join(
  process.cwd(),
  "supabase/migrations/20261208060000_v2_lifetime_both_speakers.sql"
);
const D4 = join(
  process.cwd(),
  "supabase/migrations/20261208120000_v2_lifetime_memory_correctness.sql"
);
const HOLD_MIGRATION = join(
  process.cwd(),
  "supabase/migrations/20261203120000_v2_hold_expected_member.sql"
);
const databaseUrl = process.env.D2_DATABASE_URL;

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
CREATE TABLE public.v2_coach_relationship_memory (
  memory_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  memory_text text NOT NULL CHECK (char_length(memory_text) <= 400),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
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

describe("D2 personal memory migration file", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("adds the subject list to the existing boundary row and does not add a table", () => {
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS subjects jsonb");
    expect(sql).toContain("v2_member_memory_boundary_subjects_array");
    expect(sql).not.toMatch(/CREATE\s+TABLE/i);
    expect(sql).not.toMatch(/pg_cron|cron\.schedule/i);
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid);");
    expect(sql).toContain("pg_advisory_xact_lock(6091213, hashtext(v_clerk))");
    expect(sql).toContain("sms_account_deletion_member_blocked");
    expect(sql).not.toContain("CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn");
    expect(sql).not.toMatch(/GRANT\s+EXECUTE[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/i);
  });
});

describe.skipIf(!databaseUrl)("D2 isolated PostgreSQL personal memory", () => {
  let pool: PgPool;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("D2_DATABASE_URL is required");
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
    const holdSql = readFileSync(HOLD_MIGRATION, "utf8");
    await pool.query(
      extractDollarFunction(holdSql, "CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn(")
    );
    await pool.query(
      extractDollarFunction(
        holdSql,
        "CREATE OR REPLACE FUNCTION public.v2_apply_coach_relationship_memory_for_turn("
      )
    );
    await pool.query(readFileSync(D1, "utf8"));
    await pool.query(readFileSync(MIGRATION, "utf8"));
    await pool.query(readFileSync(D3, "utf8"));
    await pool.query(readFileSync(D4, "utf8"));
  }, 120000);

  afterAll(async () => {
    await pool?.end();
  });

  async function mutate(clerk: string, adds: unknown, updates: unknown, deletes: unknown) {
    return pool.query(
      `SELECT * FROM public.v2_apply_coach_relationship_memory_mutations($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
      [clerk, JSON.stringify(adds), JSON.stringify(updates), JSON.stringify(deletes)]
    );
  }

  async function boundary(clerk: string) {
    const result = await pool.query(
      `SELECT withhold_retrieval, epoch, subjects, last_request_id
       FROM public.v2_member_memory_boundary WHERE clerk_user_id = $1`,
      [clerk]
    );
    return result.rows[0] ?? null;
  }

  it("updates an existing fact and advances the epoch once", async () => {
    const inserted = await mutate("user_update", ["Works at the hospital."], [], []);
    expect(inserted.rows[0]?.result).toBe("applied");
    expect(inserted.rows[0]?.add_count).toBe(1);
    const id = (
      await pool.query(
        `SELECT memory_id FROM public.v2_coach_relationship_memory WHERE clerk_user_id = 'user_update'`
      )
    ).rows[0]?.memory_id;
    const before = await boundary("user_update");
    expect(before?.epoch).toBe(1);
    expect(before?.withhold_retrieval).toBe(false);
    const corrected = await mutate(
      "user_update",
      [],
      [{ memory_id: id, text: "No longer works at the hospital." }],
      []
    );
    expect(corrected.rows[0]?.result).toBe("applied");
    expect(corrected.rows[0]?.update_count).toBe(1);
    expect(corrected.rows[0]?.item_count).toBe(1);
    const text = await pool.query(
      `SELECT memory_text FROM public.v2_coach_relationship_memory WHERE memory_id = $1`,
      [id]
    );
    expect(text.rows[0]?.memory_text).toBe("No longer works at the hospital.");
    const after = await boundary("user_update");
    expect(after?.epoch).toBe(2);
    expect(after?.withhold_retrieval).toBe(false);
    expect(after?.subjects).toEqual([]);
  });

  it("does not advance the epoch when the update text is unchanged", async () => {
    const inserted = await mutate("user_same", ["Prefers encouragement."], [], []);
    const id = (
      await pool.query(
        `SELECT memory_id FROM public.v2_coach_relationship_memory WHERE clerk_user_id = 'user_same'`
      )
    ).rows[0]?.memory_id;
    const same = await mutate("user_same", [], [{ memory_id: id, text: "Prefers encouragement." }], []);
    expect(same.rows[0]?.result).toBe("applied");
    expect(same.rows[0]?.update_count).toBe(0);
    expect((await boundary("user_same"))?.epoch).toBe(1);
    expect(inserted.rows[0]?.add_count).toBe(1);
  });

  it("does not advance the epoch for an empty mutation or a rejected write", async () => {
    const empty = await mutate("user_empty", [], [], []);
    expect(empty.rows[0]?.result).toBe("applied");
    expect(await boundary("user_empty")).toBeNull();
    await expect(
      mutate("user_empty", [], [{ memory_id: "99999999-9999-4999-8999-999999999999", text: "Nope." }], [])
    ).rejects.toThrow(/id_not_owned/);
    expect(await boundary("user_empty")).toBeNull();
  });

  it("rejects another member's item and leaves both members unchanged", async () => {
    await mutate("user_owner", ["Husband's name is Daniel."], [], []);
    const id = (
      await pool.query(
        `SELECT memory_id FROM public.v2_coach_relationship_memory WHERE clerk_user_id = 'user_owner'`
      )
    ).rows[0]?.memory_id;
    await expect(
      mutate("user_other", [], [{ memory_id: id, text: "Husband's name is David." }], [])
    ).rejects.toThrow(/id_not_owned/);
    const text = await pool.query(
      `SELECT memory_text FROM public.v2_coach_relationship_memory WHERE memory_id = $1`,
      [id]
    );
    expect(text.rows[0]?.memory_text).toBe("Husband's name is Daniel.");
    expect(await boundary("user_other")).toBeNull();
    expect((await boundary("user_owner"))?.epoch).toBe(1);
  });

  it("keeps a full set and still accepts a correction", async () => {
    for (let index = 0; index < 40; index += 1) {
      await pool.query(
        `INSERT INTO public.v2_coach_relationship_memory (clerk_user_id, memory_text)
         VALUES ('user_full', $1)`,
        [`Standing fact ${index}.`]
      );
    }
    await expect(mutate("user_full", ["One more fact."], [], [])).rejects.toThrow(/item_cap/);
    const count = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_coach_relationship_memory WHERE clerk_user_id = 'user_full'`
    );
    expect(count.rows[0]?.n).toBe(40);
    expect(await boundary("user_full")).toBeNull();
    const id = (
      await pool.query(
        `SELECT memory_id FROM public.v2_coach_relationship_memory
         WHERE clerk_user_id = 'user_full' ORDER BY created_at, memory_id LIMIT 1`
      )
    ).rows[0]?.memory_id;
    const corrected = await mutate(
      "user_full",
      [],
      [{ memory_id: id, text: "No longer works at the hospital." }],
      []
    );
    expect(corrected.rows[0]?.update_count).toBe(1);
    expect(corrected.rows[0]?.item_count).toBe(40);
    expect((await boundary("user_full"))?.epoch).toBe(1);
  });

  it("blocks a mutation when account deletion is requested and does not write", async () => {
    await pool.query(
      `INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_deleted')`
    );
    await pool.query(
      `INSERT INTO public.v2_coach_relationship_memory (clerk_user_id, memory_text)
       VALUES ('user_deleted', 'Keep this until purge.')`
    );
    const blocked = await mutate("user_deleted", ["A new fact."], [], []);
    expect(blocked.rows[0]?.result).toBe("account_deletion_blocked");
    expect(blocked.rows[0]?.add_count).toBe(0);
    const rows = await pool.query(
      `SELECT memory_text FROM public.v2_coach_relationship_memory WHERE clerk_user_id = 'user_deleted'`
    );
    expect(rows.rows.map((row) => row.memory_text)).toEqual(["Keep this until purge."]);
    expect(await boundary("user_deleted")).toBeNull();
  });

  it("waits for the deletion lock and then refuses the mutation", async () => {
    const holder = await pool.connect();
    const writer = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtext('sms_account_deletion_member'), hashtext('user_race'))`
      );
      const pending = writer.query(
        `SELECT result FROM public.v2_apply_coach_relationship_memory_mutations(
           'user_race', '["A standing fact."]'::jsonb, '[]'::jsonb, '[]'::jsonb
         )`
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      await holder.query(
        `INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_race')`
      );
      await holder.query("COMMIT");
      const result = await pending;
      expect(result.rows[0]?.result).toBe("account_deletion_blocked");
      const items = await pool.query(
        `SELECT count(*)::int AS n FROM public.v2_coach_relationship_memory WHERE clerk_user_id = 'user_race'`
      );
      expect(items.rows[0]?.n).toBe(0);
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      await holder.query("ROLLBACK").catch(() => undefined);
      writer.release();
      holder.release();
    }
  });

  it("stores a subject restriction without member-wide withhold", async () => {
    const applied = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         p_clerk_user_id := 'user_subject',
         p_request_id := 'req-subject',
         p_sources := '[]'::jsonb,
         p_turn_message_sid := NULL,
         p_turn_token := NULL,
         p_withhold_retrieval := false,
         p_subject_changes := '{"add":[{"text":"the divorce","restriction":"do_not_discuss"}]}'::jsonb,
         p_lift_withhold := false
       ) AS result`
    );
    expect(applied.rows[0]?.result).toBe("applied");
    const row = await boundary("user_subject");
    expect(row?.withhold_retrieval).toBe(false);
    expect(row?.epoch).toBe(1);
    const subjects = row?.subjects as Array<{ subject_id: string; text: string; restriction: string }>;
    expect(subjects).toHaveLength(1);
    expect(subjects[0]?.text).toBe("the divorce");
    expect(subjects[0]?.restriction).toBe("do_not_discuss");
    const again = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_subject', 'req-mention', '[]'::jsonb, NULL, NULL, false, NULL, false
       ) AS result`
    );
    expect(again.rows[0]?.result).toBe("none");
    expect((await boundary("user_subject"))?.epoch).toBe(1);
  });

  it("preserves an existing member-wide withhold when a subject is added", async () => {
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary
         (clerk_user_id, withhold_retrieval, epoch, subjects)
       VALUES ('user_global', true, 4, '[]'::jsonb)`
    );
    const applied = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_global', 'req-global', '[]'::jsonb, NULL, NULL, false,
         '{"add":[{"text":"the lawsuit","restriction":"do_not_discuss"}]}'::jsonb,
         false
       ) AS result`
    );
    expect(applied.rows[0]?.result).toBe("applied");
    const row = await boundary("user_global");
    expect(row?.withhold_retrieval).toBe(true);
    expect(row?.epoch).toBe(5);
    expect((row?.subjects as unknown[]).length).toBe(1);
  });

  it("lifts only the named subject and keeps an exact-source exclusion", async () => {
    const vector = (
      await pool.query(`SELECT array_fill(0.2::real, ARRAY[1536])::vector(1536)::text AS v`)
    ).rows[0]?.v;
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_lift', 'SM_OLD', now(), 'The old lake house message.')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_embedding
         (clerk_user_id, source_kind, source_id, occurred_at, content_hash, embedding_model, embedding, status)
       VALUES ('user_lift', 'inbound', 'SM_OLD', now(), 'hash', 'text-embedding-3-small', $1::vector(1536), 'active')`,
      [vector]
    );
    await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_lift', 'req-source',
         '[{"source_kind":"inbound","source_id":"SM_OLD","reason":"do_not_remember"}]'::jsonb,
         NULL, NULL, false,
         '{"add":[{"text":"the divorce","restriction":"do_not_remember"}]}'::jsonb,
         false
       )`
    );
    const stored = await boundary("user_lift");
    const subjectId = (stored?.subjects as Array<{ subject_id: string }>)[0]?.subject_id;
    const lifted = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_lift', 'req-lift', '[]'::jsonb, NULL, NULL, false,
         $1::jsonb, false
       ) AS result`,
      [JSON.stringify({ add: [], lift: [subjectId], set_restriction: [] })]
    );
    expect(lifted.rows[0]?.result).toBe("applied");
    const after = await boundary("user_lift");
    expect(after?.subjects).toEqual([]);
    expect(after?.withhold_retrieval).toBe(false);
    const source = await pool.query(
      `SELECT reason FROM public.v2_member_memory_boundary_source
       WHERE clerk_user_id = 'user_lift' AND source_id = 'SM_OLD'`
    );
    expect(source.rows[0]?.reason).toBe("do_not_remember");
    const embedding = await pool.query(
      `SELECT status, embedding = array_fill(0::real, ARRAY[1536])::vector(1536) AS zeroed
       FROM public.v2_member_memory_embedding
       WHERE clerk_user_id = 'user_lift' AND source_id = 'SM_OLD'`
    );
    expect(embedding.rows[0]?.status).toBe("excluded");
    expect(embedding.rows[0]?.zeroed).toBe(true);
  });

  it("rejects a stale lift, a weaken, and an unknown subject without writing", async () => {
    await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_stale', 'req-stale', '[]'::jsonb, NULL, NULL, false,
         '{"add":[{"text":"the divorce","restriction":"do_not_remember"}]}'::jsonb,
         false
       )`
    );
    const before = await boundary("user_stale");
    const stale = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_stale', 'req-missing', '[]'::jsonb, NULL, NULL, false,
         '{"lift":["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]}'::jsonb,
         false
       ) AS result`
    );
    expect(stale.rows[0]?.result).toBe("failed");
    const subjectId = (before?.subjects as Array<{ subject_id: string }>)[0]?.subject_id;
    const weakened = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_stale', 'req-weaken', '[]'::jsonb, NULL, NULL, false,
         $1::jsonb, false
       ) AS result`,
      [JSON.stringify({ set_restriction: [{ subject_id: subjectId, restriction: "do_not_discuss" }] })]
    );
    expect(weakened.rows[0]?.result).toBe("failed");
    const after = await boundary("user_stale");
    expect(after?.epoch).toBe(before?.epoch);
    expect(after?.subjects).toEqual(before?.subjects);
  });

  it("rejects a missing or foreign source before any restriction write", async () => {
    await pool.query(
      `INSERT INTO public.sms_inbound_messages (clerk_user_id, message_sid, received_at, raw_body)
       VALUES ('user_owner_src', 'SM_OWN', now(), 'My own message.'),
              ('user_other_src', 'SM_THEIRS', now(), 'Someone else''s message.')`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary
         (clerk_user_id, withhold_retrieval, epoch, subjects)
       VALUES (
         'user_owner_src',
         true,
         3,
         '[{"subject_id":"33333333-3333-4333-8333-333333333333","text":"the lawsuit","restriction":"do_not_discuss"}]'::jsonb
       )`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary_source
         (clerk_user_id, source_kind, source_id, reason)
       VALUES ('user_owner_src', 'inbound', 'SM_OWN', 'do_not_discuss')`
    );
    const foreign = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_owner_src', 'req-foreign',
         '[
           {"source_kind":"inbound","source_id":"SM_OWN","reason":"do_not_remember"},
           {"source_kind":"inbound","source_id":"SM_THEIRS","reason":"do_not_remember"}
         ]'::jsonb,
         NULL, NULL, false,
         '{"add":[{"text":"the divorce","restriction":"do_not_remember"}]}'::jsonb,
         false
       ) AS result`
    );
    expect(foreign.rows[0]?.result).toBe("failed");
    const missing = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_owner_src', 'req-missing',
         '[{"source_kind":"inbound","source_id":"SM_NONE","reason":"do_not_remember"}]'::jsonb,
         NULL, NULL, false, NULL, false
       ) AS result`
    );
    expect(missing.rows[0]?.result).toBe("failed");
    const row = await boundary("user_owner_src");
    expect(row?.withhold_retrieval).toBe(true);
    expect(row?.epoch).toBe(3);
    expect(row?.subjects).toEqual([
      {
        subject_id: "33333333-3333-4333-8333-333333333333",
        text: "the lawsuit",
        restriction: "do_not_discuss",
      },
    ]);
    const sources = await pool.query(
      `SELECT source_id, reason FROM public.v2_member_memory_boundary_source
       WHERE clerk_user_id = 'user_owner_src' ORDER BY source_id`
    );
    expect(sources.rows).toEqual([{ source_id: "SM_OWN", reason: "do_not_discuss" }]);
  });

  it("keeps the deployed five-argument call setting member-wide withhold", async () => {
    const applied = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         p_clerk_user_id := 'user_legacy',
         p_request_id := 'req-legacy',
         p_sources := '[]'::jsonb,
         p_turn_message_sid := NULL,
         p_turn_token := NULL
       ) AS result`
    );
    expect(applied.rows[0]?.result).toBe("applied");
    const row = await boundary("user_legacy");
    expect(row?.withhold_retrieval).toBe(true);
    expect(row?.epoch).toBe(1);
    expect(row?.subjects).toEqual([]);
    const overloads = await pool.query(
      `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'v2_persist_member_memory_boundary'`
    );
    expect(overloads.rows[0]?.n).toBe(1);
  });

  it("keeps the turn entry point on the four-argument hold and the deletion check", async () => {
    await pool.query(
      `INSERT INTO public.sms_inbound_coach_jobs
         (message_sid, clerk_user_id, status, member_turn_token, member_turn_lease_until)
       VALUES ('SMdel', 'user_turn', 'held', '11111111-1111-4111-8111-111111111111', now() + interval '5 minutes')`
    );
    await pool.query(`INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_turn')`);
    const blocked = await pool.query(
      `SELECT result FROM public.v2_apply_coach_relationship_memory_for_turn(
         'user_turn', '["A fact."]'::jsonb, '[]'::jsonb, '[]'::jsonb,
         'SMdel', '11111111-1111-4111-8111-111111111111'
       )`
    );
    expect(blocked.rows[0]?.result).toBe("turn_lost");
    const items = await pool.query(
      `SELECT count(*)::int AS n FROM public.v2_coach_relationship_memory WHERE clerk_user_id = 'user_turn'`
    );
    expect(items.rows[0]?.n).toBe(0);
  });

  it("lifts one subject and leaves the other subject, withhold, and exact source", async () => {
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary
         (clerk_user_id, withhold_retrieval, epoch, subjects)
       VALUES (
         'user_two',
         true,
         2,
         '[
           {"subject_id":"11111111-1111-4111-8111-111111111111","text":"the divorce","restriction":"do_not_remember"},
           {"subject_id":"22222222-2222-4222-8222-222222222222","text":"the lawsuit","restriction":"do_not_discuss"}
         ]'::jsonb
       )`
    );
    await pool.query(
      `INSERT INTO public.v2_member_memory_boundary_source
         (clerk_user_id, source_kind, source_id, reason)
       VALUES ('user_two', 'inbound', 'SM_KEEP', 'do_not_remember')`
    );
    const lifted = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_two', 'req-one-lift', '[]'::jsonb, NULL, NULL, false,
         '{"lift":["22222222-2222-4222-8222-222222222222"]}'::jsonb,
         false
       ) AS result`
    );
    expect(lifted.rows[0]?.result).toBe("applied");
    const row = await boundary("user_two");
    expect(row?.withhold_retrieval).toBe(true);
    expect(row?.epoch).toBe(3);
    expect(row?.subjects).toEqual([
      {
        subject_id: "11111111-1111-4111-8111-111111111111",
        text: "the divorce",
        restriction: "do_not_remember",
      },
    ]);
    const source = await pool.query(
      `SELECT reason FROM public.v2_member_memory_boundary_source
       WHERE clerk_user_id = 'user_two' AND source_id = 'SM_KEEP'`
    );
    expect(source.rows[0]?.reason).toBe("do_not_remember");
  });

  it("refuses a boundary change for a member whose account is being deleted", async () => {
    await pool.query(
      `INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_boundary_deleted')`
    );
    const blocked = await pool.query(
      `SELECT public.v2_persist_member_memory_boundary(
         'user_boundary_deleted', 'req-del', '[]'::jsonb, NULL, NULL, false,
         '{"add":[{"text":"the divorce","restriction":"do_not_discuss"}]}'::jsonb,
         false
       ) AS result`
    );
    expect(blocked.rows[0]?.result).toBe("account_deletion_blocked");
    expect(await boundary("user_boundary_deleted")).toBeNull();
  });

  it("preserves function permissions and the production hold hash", async () => {
    const hashes = await pool.query(
      `SELECT proname, oid::text AS oid, md5(pg_get_functiondef(oid)) AS hash,
              pg_get_function_identity_arguments(oid) AS args
       FROM pg_proc
       WHERE proname IN (
         'v2_apply_coach_relationship_memory_mutations',
         'v2_persist_member_memory_boundary',
         'v2_hold_inbound_member_turn',
         'v2_apply_coach_relationship_memory_for_turn'
       )
       ORDER BY proname`
    );
    const byName = new Map(hashes.rows.map((row) => [String(row.proname), row]));
    expect(byName.get("v2_hold_inbound_member_turn")?.hash).toBe(
      "2a5da36289aba2914faa0ccd193ee5a0"
    );
    expect(String(byName.get("v2_hold_inbound_member_turn")?.args)).toContain(
      "text, p_turn_token uuid, p_renew_seconds integer, p_expected_clerk_user_id text"
    );
    expect(String(byName.get("v2_persist_member_memory_boundary")?.args)).toContain(
      "p_withhold_retrieval boolean, p_subject_changes jsonb, p_lift_withhold boolean"
    );
    for (const name of [
      "v2_apply_coach_relationship_memory_mutations",
      "v2_persist_member_memory_boundary",
    ]) {
      const oid = String(byName.get(name)?.oid);
      const anon = await pool.query(`SELECT has_function_privilege('anon', $1::oid, 'EXECUTE') AS allowed`, [
        oid,
      ]);
      const service = await pool.query(
        `SELECT has_function_privilege('service_role', $1::oid, 'EXECUTE') AS allowed`,
        [oid]
      );
      expect(anon.rows[0]?.allowed).toBe(false);
      expect(service.rows[0]?.allowed).toBe(true);
    }
    console.log(
      hashes.rows
        .map((row) => `${row.proname} ${row.hash}`)
        .join("\n")
    );
  });
});

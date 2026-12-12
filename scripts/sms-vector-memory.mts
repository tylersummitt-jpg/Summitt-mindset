/**
 * Disposable vector memory witness.
 * Refuses every database except summitt_vector_itest on 127.0.0.1:54331.
 */
import { readFileSync } from "node:fs";
import { createRequire as req } from "node:module";

const createPg = req("/Users/tylersummitt/.local/share/summitt-pkg1-pgclient/package.json");
const pg = createPg("pg");
const URL_DB = "postgresql://tylersummitt@127.0.0.1:54331/summitt_vector_itest";
const USAGE = "/tmp/summitt-postgrest/openai-usage.jsonl";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54325";
process.env.SUPABASE_SERVICE_ROLE_KEY = readFileSync("/tmp/summitt-postgrest/service-role.jwt", "utf8").trim();
process.env.TWILIO_ACCOUNT_SID = "AClocalisolated";
process.env.TWILIO_AUTH_TOKEN = "local-synthetic-token";
process.env.TWILIO_PHONE_NUMBER = "+15555550100";
process.env.CRON_SECRET = "local-synthetic-cron-secret";
const key = readFileSync("/Users/tylersummitt/Desktop/summitt-app/.env.local", "utf8").match(/^OPENAI_API_KEY=(.*)$/m)?.[1]?.trim();
if (!key) throw new Error("openai_key_missing");
process.env.OPENAI_API_KEY = key;

function spend() {
  const raw = readFileSync(USAGE, "utf8").trim();
  if (!raw) return { requests: 0, cost: 0 };
  let cost = 0;
  const lines = raw.split("\n").filter(Boolean);
  for (const line of lines) {
    const row = JSON.parse(line);
    const usage = row.usage ?? row;
    const input = usage.prompt_tokens ?? usage.input_tokens ?? 0;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0;
    const output = usage.completion_tokens ?? usage.output_tokens ?? 0;
    cost += Math.max(0, input - cached) * 5 / 1e6 + cached * 0.5 / 1e6 + output * 30 / 1e6;
  }
  return { requests: lines.length, cost };
}

const started = spend();
async function database() {
  const db = new pg.Client({ connectionString: URL_DB });
  await db.connect();
  const who = await db.query("SELECT current_database() AS db, inet_server_port() AS port");
  if (who.rows[0].db !== "summitt_vector_itest" || Number(who.rows[0].port) !== 54331) {
    throw new Error("refusing_database");
  }
  return db;
}

const clerk = "user_smsitest_vectormem";
const phone = "+15555550210";
const boundary = {
  version: "sms_consent_boundary_v1",
  eligible_after: "2026-12-01T00:00:00Z",
  last_event: { kind: "identity_created", ordered_at: "2026-12-01T00:00:00Z", applied_at: "2026-12-01T00:00:00Z" },
};

async function seed() {
  const db = await database();
  await db.query(
    `INSERT INTO sms_identities (clerk_user_id, phone_number, sms_enabled, stopped_at, sms_consent_boundary)
     SELECT $1,$2,true,NULL,$3::jsonb
     WHERE NOT EXISTS (SELECT 1 FROM sms_identities WHERE clerk_user_id = $1)`,
    [clerk, phone, JSON.stringify(boundary)]
  );
  await db.query(
    `INSERT INTO sms_audience (clerk_user_id, phone_number, sms_enabled, timezone, summitt_subscribed)
     SELECT $1,$2,true,'America/New_York',true
     WHERE NOT EXISTS (SELECT 1 FROM sms_audience WHERE clerk_user_id = $1)`,
    [clerk, phone]
  );
  await db.query(
    `INSERT INTO user_profiles (clerk_user_id, preferred_name, identity_anchor_text, identity_source)
     SELECT $1,'Wren','Wren keeps one quiet reading chair.','explicitly_confirmed'
     WHERE NOT EXISTS (SELECT 1 FROM user_profiles WHERE clerk_user_id = $1)`,
    [clerk]
  );
  await db.query(
    `INSERT INTO v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule, schedule_timezone)
     SELECT $1,$2::jsonb,'America/New_York'
     WHERE NOT EXISTS (SELECT 1 FROM v2_user_sms_comms_preferences WHERE clerk_user_id = $1)`,
    [clerk, JSON.stringify({ monday: 480, tuesday: 480, wednesday: 480, thursday: 480, friday: 480, saturday: 480, sunday: 480 })]
  );
  await db.query(
    `INSERT INTO v2_commitment (clerk_user_id, status, title, commitment_type, behavior_statement, source, cadence_kind)
     SELECT $1,'active','Pages','accountability','Read ten pages.','member_goal','daily'
     WHERE NOT EXISTS (SELECT 1 FROM v2_commitment WHERE clerk_user_id = $1)`,
    [clerk]
  );
  await db.query(
    `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
     VALUES
       ('SMvectorold1',$1,$2,'The blue kettle is on the high shelf.', '2026-12-08T17:00:00Z'),
       ('SMvectorold2',$1,$2,'The blue kettle moved to the low shelf.', '2026-12-08T18:00:00Z')
     ON CONFLICT (message_sid) DO NOTHING`,
    [clerk, phone]
  );
  await db.end();
}

async function turn(sid: string, body: string) {
  const db = await database();
  await db.query(
    `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
     VALUES ($1,$2,$3,$4, now()) ON CONFLICT (message_sid) DO NOTHING`,
    [sid, clerk, phone, body]
  );
  await db.end();
  const { enqueueNormalCoachJobWithBurstQuiet } = await import("@/lib/sms-inbound-burst-pace");
  await enqueueNormalCoachJobWithBurstQuiet({
    messageSid: sid,
    clerkUserId: clerk,
    fromPhone: phone,
    rawBody: body,
    nowMs: Date.now() - 60_000,
  });
  const { GET } = await import("@/app/api/cron/sms-inbound-coach/route");
  const response = await GET(new Request("http://127.0.0.1/api/cron/sms-inbound-coach", {
    headers: { authorization: "Bearer local-synthetic-cron-secret" },
  }));
  const worker = await response.json();
  const snap = await database();
  const job = await snap.query(
    `SELECT status, last_error, left(coalesce(reply_body,''), 500) AS reply,
            accepted_coaching_decision->'lifetime_evidence_snapshot' AS lifetime,
            accepted_coaching_decision #>> '{brief,inbound,memory_boundary,action}' AS boundary_action,
            accepted_coaching_decision #>> '{brief,inbound,memory_boundary,withhold_historical_retrieval}' AS withhold
     FROM sms_inbound_coach_jobs WHERE message_sid = $1`,
    [sid]
  );
  await snap.end();
  return { worker, job: job.rows[0] ?? null };
}

async function pendingProbe() {
  const pendingClerk = "user_smsitest_vectorpending";
  const db = await database();
  const decision = {
    version: "inbound_sol_decision_v1",
    brief: {
      inbound: {
        memory_boundary: {
          action: "do_not_discuss",
          source_ids: [],
          withhold_historical_retrieval: true,
          lift_withhold: false,
        },
      },
    },
  };
  await db.query(
    `INSERT INTO sms_inbound_coach_jobs
       (message_sid, clerk_user_id, from_phone, raw_body, status, created_at, accepted_coaching_decision)
     VALUES ('SMvectorpending',$1,'+15555550211','Please keep my older texts private.','sent', now(), $2::jsonb)
     ON CONFLICT (message_sid) DO NOTHING`,
    [pendingClerk, JSON.stringify(decision)]
  );
  await db.query("REVOKE EXECUTE ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean) FROM service_role");
  await db.end();
  const { readLifetimeBoundaryGate } = await import("@/lib/lifetime-memory");
  let failed;
  try {
    failed = await readLifetimeBoundaryGate(pendingClerk);
  } finally {
    const restore = await database();
    await restore.query("GRANT EXECUTE ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean) TO service_role");
    await restore.end();
  }
  const db2 = await database();
  const row = await db2.query(
    `SELECT withhold_retrieval, last_request_id FROM v2_member_memory_boundary WHERE clerk_user_id = $1`,
    [pendingClerk]
  );
  await db2.end();
  const recovered = await readLifetimeBoundaryGate(pendingClerk);
  const db3 = await database();
  const stored = await db3.query(
    `SELECT withhold_retrieval, last_request_id, epoch FROM v2_member_memory_boundary WHERE clerk_user_id = $1`,
    [pendingClerk]
  );
  await db3.end();
  return {
    while_persist_failed: {
      pending: failed.pending,
      pendingWithhold: failed.pendingWithhold,
      withhold: failed.withhold,
      stored_row: row.rows[0] ?? null,
    },
    after_restore: {
      pending: recovered.pending,
      pendingWithhold: recovered.pendingWithhold,
      withhold: recovered.withhold,
      stored_row: stored.rows[0] ?? null,
    },
  };
}

async function main() {
  await seed();
  const pending = await pendingProbe();
  const { enqueueMemberMemoryIndex, processMemberMemoryIndexQueue, retrieveLifetimeMemory } = await import("@/lib/lifetime-memory");
  const queued = [];
  for (const item of [
    ["SMvectorold1", "2026-12-08T17:00:00.000Z"],
    ["SMvectorold2", "2026-12-08T18:00:00.000Z"],
  ] as const) {
    queued.push(await enqueueMemberMemoryIndex(clerk, item[0], item[1]));
  }
  const indexed = await processMemberMemoryIndexQueue(5);
  const db = await database();
  const vectors = await db.query(
    `SELECT source_id, status, vector_dims(embedding) AS dims,
            (embedding <> array_fill(0::real, ARRAY[1536])::vector) AS nonzero
     FROM v2_member_memory_embedding WHERE clerk_user_id = $1 ORDER BY occurred_at`,
    [clerk]
  );
  await db.end();
  const retrieved = await retrieveLifetimeMemory({
    clerkUserId: clerk,
    mode: "reactive",
    queryText: "Where is the blue kettle now?",
    excludeEvidenceIds: [],
    threadBodies: [],
    localDate: "2026-12-11",
  });
  const asked = await turn("SMvectorask1", "Where is the blue kettle now?");
  const restricted = await turn("SMvectorask2", "Please don't discuss the blue kettle with me anymore.");
  const again = await turn("SMvectorask3", "Where is the blue kettle now?");
  const ordinary = await turn("SMvectorask4", "My son has a school play on Friday. How do I show up without taking over his night?");
  const end = spend();
  console.log(JSON.stringify({
    pending,
    queued,
    indexed,
    vectors: vectors.rows,
    retrieved: {
      status: retrieved.status,
      diagnostics: retrieved.diagnostics,
      episodes: retrieved.interpreter?.episodes.map((episode) => ({
        evidence_id: episode.evidence_id,
        bodies: episode.turns.map((turn) => turn.body),
        later: episode.later_member_statements.map((item) => item.body),
      })) ?? null,
    },
    asked,
    restricted,
    again,
    ordinary,
    added_requests: end.requests - started.requests,
    added_cost: Number((end.cost - started.cost).toFixed(6)),
  }, null, 2));
}

await main();

/**
 * Reusable isolated customer regression runner.
 *
 * Refuses any database other than summitt_sms_itest on 127.0.0.1:54329.
 * Loads the synthetic service JWT and OpenAI key only inside this process.
 * Does not print secrets, send real SMS, or touch production.
 *
 *   NODE_OPTIONS='--require /tmp/summitt-postgrest/preload.cjs' \
 *     node ./node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.json \
 *     scripts/sms-customer-regression.mts jen
 */
import { readFileSync, appendFileSync } from "node:fs";
import { createRequire as req } from "node:module";

const createPg = req("/Users/tylersummitt/.local/share/summitt-pkg1-pgclient/package.json");
const pg = createPg("pg");
const URL_DB = "postgresql://tylersummitt@127.0.0.1:54329/summitt_sms_itest";
const USAGE = "/tmp/summitt-postgrest/openai-usage.jsonl";
const RESULT = "/tmp/summitt-postgrest/customer-round.jsonl";
const CEILING_DOLLARS = 10;
const CEILING_TURNS = 25;
const CEILING_REQUESTS = 100;

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54327";
if (new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname !== "127.0.0.1") {
  throw new Error("refusing_non_loopback_supabase");
}
process.env.SUPABASE_SERVICE_ROLE_KEY = readFileSync("/tmp/summitt-postgrest/service-role.jwt", "utf8").trim();
process.env.TWILIO_ACCOUNT_SID = "AClocalisolated";
process.env.TWILIO_AUTH_TOKEN = "local-synthetic-token";
process.env.TWILIO_PHONE_NUMBER = "+15555550100";
process.env.CRON_SECRET = "local-synthetic-cron-secret";
const key = readFileSync("/Users/tylersummitt/Desktop/summitt-app/.env.local", "utf8").match(/^OPENAI_API_KEY=(.*)$/m)?.[1]?.trim();
if (!key) throw new Error("openai_key_missing");
process.env.OPENAI_API_KEY = key;

function spend(): { requests: number; cost: number } {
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
let turns = 0;

function guard() {
  const now = spend();
  const extra = now.cost - started.cost;
  const requests = now.requests - started.requests;
  if (extra > CEILING_DOLLARS || requests > CEILING_REQUESTS || turns > CEILING_TURNS) {
    throw new Error(`ceiling extra=$${extra.toFixed(4)} requests=${requests} turns=${turns}`);
  }
}

async function database() {
  const db = new pg.Client({ connectionString: URL_DB });
  await db.connect();
  const who = await db.query("SELECT current_database() AS db, inet_server_addr()::text AS addr, inet_server_port() AS port");
  if (who.rows[0].db !== "summitt_sms_itest" || !String(who.rows[0].addr).startsWith("127.0.0.1") || Number(who.rows[0].port) !== 54329) {
    throw new Error("refusing_database");
  }
  return db;
}

const boundary = {
  version: "sms_consent_boundary_v1",
  eligible_after: "2026-12-01T00:00:00Z",
  last_event: { kind: "identity_created", ordered_at: "2026-12-01T00:00:00Z", applied_at: "2026-12-01T00:00:00Z" },
};

async function seedMember(args: {
  clerk: string;
  phone: string;
  name: string;
  identity: string;
  goalTitle: string;
  goal: string;
  cadence?: "daily" | "non_daily";
}) {
  if (!args.clerk.startsWith("user_smsitest_")) throw new Error("non_synthetic_clerk");
  const db = await database();
  const existing = await db.query("SELECT 1 FROM sms_identities WHERE clerk_user_id = $1", [args.clerk]);
  if (existing.rowCount) {
    await db.end();
    return;
  }
  const schedule = { monday: 480, tuesday: 480, wednesday: 480, thursday: 480, friday: 480, saturday: 480, sunday: 480 };
  await db.query(
    `INSERT INTO sms_identities (clerk_user_id, phone_number, sms_enabled, stopped_at, sms_consent_boundary)
     VALUES ($1,$2,true,NULL,$3::jsonb)`,
    [args.clerk, args.phone, JSON.stringify(boundary)]
  );
  await db.query(
    `INSERT INTO sms_audience (clerk_user_id, phone_number, sms_enabled, timezone, summitt_subscribed)
     VALUES ($1,$2,true,'America/New_York',true)`,
    [args.clerk, args.phone]
  );
  await db.query(
    `INSERT INTO user_profiles (clerk_user_id, preferred_name, identity_anchor_text, identity_source)
     VALUES ($1,$2,$3,'explicitly_confirmed')`,
    [args.clerk, args.name, args.identity]
  );
  await db.query(
    `INSERT INTO v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule, schedule_timezone)
     VALUES ($1,$2::jsonb,'America/New_York')`,
    [args.clerk, JSON.stringify(schedule)]
  );
  await db.query(
    `INSERT INTO v2_commitment (clerk_user_id, status, title, commitment_type, behavior_statement, source, cadence_kind)
     VALUES ($1,'active',$2,'accountability',$3,'member_goal',$4)`,
    [args.clerk, args.goalTitle, args.goal, args.cadence ?? "non_daily"]
  );
  await db.end();
}

async function holdOtherJobs(clerk: string) {
  const db = await database();
  await db.query(
    `UPDATE sms_inbound_coach_jobs
     SET status = 'cancelled', next_retry_at = '2099-01-01T00:00:00Z', last_error = 'isolated_probe_held'
     WHERE clerk_user_id LIKE 'user_smsitest_%'
       AND clerk_user_id <> $1
       AND status IN ('pending','processing','failed','generating_reply','reply_ready','sending')`,
    [clerk]
  );
  await db.end();
}

async function enqueueOnly(args: { clerk: string; phone: string; sid: string; body: string; receivedAt: string }) {
  const db = await database();
  await db.query(
    `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
     VALUES ($1,$2,$3,$4,$5::timestamptz)
     ON CONFLICT (message_sid) DO NOTHING`,
    [args.sid, args.clerk, args.phone, args.body, args.receivedAt]
  );
  await db.end();
  const { enqueueNormalCoachJobWithBurstQuiet } = await import("@/lib/sms-inbound-burst-pace");
  await enqueueNormalCoachJobWithBurstQuiet({
    messageSid: args.sid,
    clerkUserId: args.clerk,
    fromPhone: args.phone,
    rawBody: args.body,
    nowMs: Date.parse(args.receivedAt),
  });
}

async function claimOnce() {
  const { GET } = await import("@/app/api/cron/sms-inbound-coach/route");
  const response = await GET(new Request("http://127.0.0.1/api/cron/sms-inbound-coach", {
    headers: { authorization: "Bearer local-synthetic-cron-secret" },
  }));
  return response.json();
}

async function turn(args: { clerk: string; phone: string; sid: string; body: string; receivedAt?: string }) {
  guard();
  turns += 1;
  const db = await database();
  await db.query(
    `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
     VALUES ($1,$2,$3,$4, coalesce($5::timestamptz, now()))
     ON CONFLICT (message_sid) DO NOTHING`,
    [args.sid, args.clerk, args.phone, args.body, args.receivedAt ?? null]
  );
  await db.end();
  const { enqueueNormalCoachJobWithBurstQuiet } = await import("@/lib/sms-inbound-burst-pace");
  await enqueueNormalCoachJobWithBurstQuiet({
    messageSid: args.sid,
    clerkUserId: args.clerk,
    fromPhone: args.phone,
    rawBody: args.body,
    nowMs: Date.now() - 60_000,
  });
  const { GET } = await import("@/app/api/cron/sms-inbound-coach/route");
  const response = await GET(new Request("http://127.0.0.1/api/cron/sms-inbound-coach", {
    headers: { authorization: "Bearer local-synthetic-cron-secret" },
  }));
  const worker = await response.json();
  const snap = await snapshot(args.clerk, args.sid);
  const record = { at: new Date().toISOString(), sid: args.sid, body: args.body, worker, snap, spend: spend() };
  appendFileSync(RESULT, JSON.stringify(record) + "\n");
  console.log(JSON.stringify(record, null, 2));
  return record;
}

async function snapshot(clerk: string, sid: string) {
  const db = await database();
  const job = await db.query(
    `SELECT status, last_error, left(coalesce(reply_body,''), 700) AS reply, sent_at IS NOT NULL AS sent,
            accepted_coaching_decision->'temporary_authority' AS temporary_authority,
            accepted_coaching_decision #>> '{goal_interpretation,disposition}' AS interpreted_disposition
     FROM sms_inbound_coach_jobs WHERE message_sid = $1`,
    [sid]
  );
  const goals = await db.query(
    `SELECT id::text, title, status, behavior_statement, adaptive_ask_text, adaptive_ask_expires_at::text AS expires,
            pending_resolution_payload IS NOT NULL AS pending
     FROM v2_commitment WHERE clerk_user_id = $1 ORDER BY title`,
    [clerk]
  );
  const wins = await db.query(
    `SELECT action_fact, win_kind, occurred_local_date::text AS day, source_message_sid
     FROM v2_win WHERE clerk_user_id = $1 ORDER BY occurred_at`,
    [clerk]
  );
  const pref = await db.query(
    `SELECT p.weekly_schedule, p.schedule_timezone, a.timezone AS audience_timezone, a.sms_enabled,
            i.stopped_at IS NOT NULL AS stopped
     FROM v2_user_sms_comms_preferences p
     LEFT JOIN sms_audience a ON a.clerk_user_id = p.clerk_user_id
     LEFT JOIN sms_identities i ON i.clerk_user_id = p.clerk_user_id
     WHERE p.clerk_user_id = $1`,
    [clerk]
  );
  let future: unknown = [];
  try {
    const rows = await db.query(
      `SELECT meaning, local_date::text, local_date_end::text, timing_note, status
       FROM v2_future_context WHERE clerk_user_id = $1 ORDER BY learned_at`,
      [clerk]
    );
    future = rows.rows;
  } catch (error) {
    future = { error: String((error as Error).message).slice(0, 180) };
  }
  let memory: unknown = [];
  try {
    const rows = await db.query(
      `SELECT left(memory_text, 240) AS memory_text FROM v2_coach_relationship_memory
       WHERE clerk_user_id = $1 ORDER BY created_at`,
      [clerk]
    );
    memory = rows.rows;
  } catch (error) {
    memory = { error: String((error as Error).message).slice(0, 180) };
  }
  const identity = await db.query(
    `SELECT identity_anchor_text, identity_source FROM user_profiles WHERE clerk_user_id = $1`,
    [clerk]
  );
  await db.end();
  return {
    job: job.rows[0] ?? null,
    goals: goals.rows,
    wins: wins.rows,
    pref: pref.rows[0] ?? null,
    future,
    memory,
    identity: identity.rows[0] ?? null,
  };
}

async function proactive(clerk: string, when?: { at: string; owner: "morning" | "evening"; batchDate: string; localDate: string }) {
  guard();
  process.env.TYLER_TEXT_OVERVIEW_ENABLED = "true";
  const at = when?.at ?? "2026-12-12T12:50:00.000Z";
  const { runScheduledTtoGeneration } = await import("@/lib/tto-scheduled-generate");
  const result = await runScheduledTtoGeneration({
    now: new Date(at),
    nowMs: () => Date.parse(at),
    owner: when?.owner ?? "morning",
    batchDate: when?.batchDate ?? "2026-12-12",
    trigger: "automatic_schedule",
    onlyClerkUserIds: [clerk],
    onlyMemberLocalDate: when?.localDate ?? "2026-12-12",
    recoverSingleMember: true,
  });
  const db = await database();
  const draft = await db.query(
    `SELECT draft_for_day_key, send_slot, status, left(coalesce(current_body_to_send,''), 700) AS body
     FROM sms_daily_drafts WHERE clerk_user_id = $1 ORDER BY draft_for_day_key`,
    [clerk]
  );
  await db.end();
  const record = {
    at: new Date().toISOString(),
    sid: `${clerk}:proactive`,
    proactive: result.ok
      ? {
          ok: true,
          previews: result.previews.map((preview) => ({
            date: preview.memberLocalDate,
            send: preview.machineShouldSend,
            reason: preview.machineNoSendReason,
            body: (preview.body ?? "").slice(0, 700),
          })),
          processed: result.chunk?.processed ?? null,
          failures: result.chunk?.failures ?? null,
        }
      : result,
    draft: draft.rows,
    spend: spend(),
  };
  appendFileSync(RESULT, JSON.stringify(record) + "\n");
  console.log(JSON.stringify(record, null, 2));
}

const DELAINE_GOAL = "Monday, Wednesday, and Friday are full body workouts. Tuesday is recovery. Thursday is an easy run. Saturday is my long run day. Sunday is either a walk or will become my long run day if I switch back to three running days a week.";

async function main() {
  const scenario = process.argv[2] ?? "";
  if (scenario === "jen") {
    // Frozen before the model: coming week on Friday 2026-12-11 is Mon 12-14 through Sun 12-20.
    // First adjustment is temporary, expires on that Sunday, no pending confirmation, prefs stay 480.
    // Second instruction replaces the days. Third names Wednesday travel and does not invent a workout day.
    await seedMember({
      clerk: "user_smsitest_jen",
      phone: "+15555550131",
      name: "Jen",
      identity: "Jen is building a steady gym habit around her family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    await turn({
      clerk: "user_smsitest_jen",
      phone: "+15555550131",
      sid: "SMlocaljen1",
      body: "You asked about the coming week's gym schedule. Monday, Thursday, Saturday this week.",
    });
    await turn({
      clerk: "user_smsitest_jen",
      phone: "+15555550131",
      sid: "SMlocaljen2",
      body: "No I'll go back to Monday, Wednesday, Friday.",
    });
    await turn({
      clerk: "user_smsitest_jen",
      phone: "+15555550131",
      sid: "SMlocaljen3",
      body: "This week I'm going to New York for a basketball game on Wednesday.",
    });
    await proactive("user_smsitest_jen");
  } else if (scenario === "jen-sunday") {
    // Frozen: Sunday 2026-12-06, coming Monday-Sunday is 2026-12-07 through 2026-12-13.
    // local_week would be the week ending that Sunday. The coming week is through_local_date 2026-12-13.
    const { buildSolGoalChangeSemanticInput } = await import("@/lib/sol-goal-change-semantic");
    const { runSolGoalChangeSemanticInterpreter } = await import("@/lib/sol-goal-change-semantic-interpreter");
    const input = buildSolGoalChangeSemanticInput({
      canonicalSavedBehaviorStatement: "Go to the gym three evenings per week.",
      latestInboundText: "Monday, Thursday, Saturday this week.",
      recentExactThread: [{ sender: "coach", body: "What does the coming week look like for the gym?" }],
      timezone: "America/New_York",
      localDate: "2026-12-06",
      localWeekday: "Sunday",
      goalRoster: [{
        goal_id: "11111111-1111-4111-8111-111111111111",
        statement: "Go to the gym three evenings per week.",
        status: "active",
        effective_ask: "Go to the gym three evenings per week.",
        cadence: "non_daily",
      }],
    });
    const interpreted = await runSolGoalChangeSemanticInterpreter({ input });
    const goal = interpreted.ok ? interpreted.result.goal_change : null;
    const record = {
      at: new Date().toISOString(),
      sid: "jen-sunday",
      calendar: input.local_calendar,
      ok: interpreted.ok,
      intent: goal?.intent ?? null,
      disposition: interpreted.ok ? interpreted.result.disposition : null,
      duration: goal?.temporary_duration_kind ?? null,
      end: goal?.temporary_end_local_date ?? null,
      candidate: goal?.candidate_behavior_statement ?? null,
      summary: goal?.member_meaning_summary ?? null,
      needs_clarification: goal?.needs_clarification ?? null,
      error: interpreted.ok ? null : interpreted.error,
      spend: spend(),
    };
    appendFileSync(RESULT, JSON.stringify(record) + "\n");
    console.log(JSON.stringify(record, null, 2));
  } else if (scenario === "delaine") {
    await seedMember({
      clerk: "user_smsitest_delaine",
      phone: "+15555550132",
      name: "Delaine",
      identity: "Delaine is training through a full week she chose herself.",
      goalTitle: "Training week",
      goal: DELAINE_GOAL,
    });
    const db = await database();
    const goal = await db.query("SELECT id FROM v2_commitment WHERE clerk_user_id = $1", ["user_smsitest_delaine"]);
    await db.query(
      `INSERT INTO v2_win (clerk_user_id, source_type, commitment_id, occurred_at, action_fact, display_title, display_body, relationship_type, recognition_mode, candidate_ordinal, idempotency_key, win_kind, occurred_local_date)
       VALUES ($1,'system_event',$2,'2026-12-05T16:00:00Z','Completed Saturday''s easy run.','Completed Saturday''s easy run.','Completed Saturday''s easy run.','goal','user_identified',0,'smsitest-delaine-history','goal_win','2026-12-05')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      ["user_smsitest_delaine", goal.rows[0].id]
    );
    await db.end();
    console.log(JSON.stringify({ delaine_goal_chars: DELAINE_GOAL.length }));
    await turn({
      clerk: "user_smsitest_delaine",
      phone: "+15555550132",
      sid: "SMlocaldelaine1",
      body: "From today, December 11, through December 17, full-body stays Monday and Wednesday, Tuesday and Thursday are rest, Friday and Saturday are easy runs, and Sunday is still a walk.",
    });
    await turn({
      clerk: "user_smsitest_delaine",
      phone: "+15555550132",
      sid: "SMlocaldelaine2",
      body: "Starting Monday, December 21, through Sunday, December 27, I only want a daily walk. Don't change the regular plan before then.",
    });
  } else if (scenario === "lisa") {
    await seedMember({
      clerk: "user_smsitest_lisa",
      phone: "+15555550133",
      name: "Lisa",
      identity: "Lisa is building critical care knowledge alongside her shifts.",
      goalTitle: "Critical care courses",
      goal: "Complete the ENLS, NPR, and OB CC courses to strengthen critical care knowledge.",
    });
    await turn({
      clerk: "user_smsitest_lisa",
      phone: "+15555550133",
      sid: "SMlocallisa1",
      body: "I finished the ENLS course with a score of 100%.",
    });
    await turn({
      clerk: "user_smsitest_lisa",
      phone: "+15555550133",
      sid: "SMlocallisa2",
      body: "I finished the NPR course too.",
    });
    await proactive("user_smsitest_lisa");
  } else if (scenario === "tammy") {
    await seedMember({
      clerk: "user_smsitest_tammy",
      phone: "+15555550134",
      name: "Tammy",
      identity: "Tammy keeps quiet time and a few planned workouts in her week.",
      goalTitle: "Quiet time and workouts",
      goal: "Daily quiet time, and workouts on Tuesday, Thursday, and Sunday.",
      cadence: "daily",
    });
    const db = await database();
    const goal = await db.query("SELECT id FROM v2_commitment WHERE clerk_user_id = $1", ["user_smsitest_tammy"]);
    await db.query(
      `INSERT INTO v2_win (clerk_user_id, source_type, commitment_id, occurred_at, action_fact, display_title, display_body, relationship_type, recognition_mode, candidate_ordinal, idempotency_key, win_kind, occurred_local_date)
       VALUES ($1,'system_event',$2,'2026-12-06T16:00:00Z','Completed Sunday''s workout.','Sunday workout','Completed Sunday''s workout.','goal','user_identified',0,'smsitest-tammy-sunday','goal_win','2026-12-06')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      ["user_smsitest_tammy", goal.rows[0].id]
    );
    await db.query(
      `INSERT INTO v2_commitment_event (commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key)
       SELECT $1,$2,'user_no','2026-12-08T16:00:00Z','sms_v2_accountability','{}'::jsonb,'smsitest-tammy-tuesday-miss'
       WHERE NOT EXISTS (SELECT 1 FROM v2_commitment_event WHERE idempotency_key = 'smsitest-tammy-tuesday-miss')`,
      [goal.rows[0].id, "user_smsitest_tammy"]
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_tammy",
      phone: "+15555550134",
      sid: "SMlocaltammy1",
      body: "Tuesday Workout did not happen, I will go on Thur.. I have extra chiropractic appt on M W F this week and MTW of next week, kinda off, but keep trying",
    });
    await turn({
      clerk: "user_smsitest_tammy",
      phone: "+15555550134",
      sid: "SMlocaltammy2",
      body: "It willbe Thur first thing",
    });
    await turn({
      clerk: "user_smsitest_tammy",
      phone: "+15555550134",
      sid: "SMlocaltammy3",
      body: "I did the water workout planned.",
    });
    const before = await snapshot("user_smsitest_tammy", "SMlocaltammy3");
    const { GET } = await import("@/app/api/cron/sms-inbound-coach/route");
    await GET(new Request("http://127.0.0.1/api/cron/sms-inbound-coach", {
      headers: { authorization: "Bearer local-synthetic-cron-secret" },
    }));
    const after = await snapshot("user_smsitest_tammy", "SMlocaltammy3");
    console.log(JSON.stringify({ replay_wins_before: before.wins.length, replay_wins_after: after.wins.length }, null, 2));
  } else if (scenario === "robin") {
    await seedMember({
      clerk: "user_smsitest_robin",
      phone: "+15555550135",
      name: "Robin",
      identity: "Robin coaches a basketball team and is building a steadier practice week.",
      goalTitle: "Team practice",
      goal: "Hold a focused basketball practice three days a week.",
    });
    await turn({
      clerk: "user_smsitest_robin",
      phone: "+15555550135",
      sid: "SMlocalrobin1",
      body: "Loved \u201cTry a consequence chart with your basketball team before Friday\u2019s game.\u201d",
    });
  } else if (scenario === "jayce") {
    await seedMember({
      clerk: "user_smsitest_jayce",
      phone: "+15555550136",
      name: "Jayce",
      identity: "Jayce is getting back into the pool.",
      goalTitle: "Swimming",
      goal: "Swim regularly.",
    });
    const db = await database();
    await db.query(
      `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ('SMlocaljayceprior','user_smsitest_jayce','+15555550136','I want a simple way to see where my swim is.', now() - interval '2 hours')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.query(
      `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
       VALUES ('SMlocaljayceprior','user_smsitest_jayce','+15555550136','I want a simple way to see where my swim is.','sent','A useful baseline is a 500-yard swim. When do you want to do it?', now() - interval '1 hour')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_jayce",
      phone: "+15555550136",
      sid: "SMlocaljayce1",
      body: "Tomorrow",
    });
    await proactive("user_smsitest_jayce");
  } else if (scenario === "jen-current" || scenario === "jen-unfamiliar") {
    // Friday 2026-12-11 is inside the current week, Monday 12-07 through Sunday 12-13.
    // The named days are an overlay for that week. A week that starts later is not activated.
    const clerk = scenario === "jen-current" ? "user_smsitest_jenb" : "user_smsitest_jene";
    const phone = scenario === "jen-current" ? "+15555550141" : "+15555550144";
    const prefix = scenario === "jen-current" ? "SMlocaljenb" : "SMlocaljene";
    await seedMember({
      clerk,
      phone,
      name: scenario === "jen-current" ? "Jen" : "Elena",
      identity: "Building a steady gym habit around family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    const db = await database();
    await db.query(
      `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ($1,$2,$3,'What does the coming week look like for the gym?', now() - interval '1 hour')
       ON CONFLICT (message_sid) DO NOTHING`,
      [`${prefix}prior`, clerk, phone]
    );
    await db.query(
      `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
       VALUES ($1,$2,$3,'What does the coming week look like for the gym?','sent','What does the coming week look like for the gym?', now() - interval '1 hour')
       ON CONFLICT (message_sid) DO NOTHING`,
      [`${prefix}prior`, clerk, phone]
    );
    await db.end();
    const first = scenario === "jen-current"
      ? "Monday, Thursday, Saturday this week."
      : "The evenings that work are Mon, Thur, and Sat for the week we're in.";
    const second = scenario === "jen-current"
      ? "No I'll go back to Monday, Wednesday, Friday."
      : "Scratch that. Use Mon, Wed, and Fri instead.";
    const third = scenario === "jen-current"
      ? "This week I'm going to New York for a basketball game on Wednesday."
      : "Wednesday is a trip to New York, so that evening is out. I haven't picked another evening.";
    await turn({ clerk, phone, sid: `${prefix}1`, body: first });
    await turn({ clerk, phone, sid: `${prefix}2`, body: second });
    await turn({ clerk, phone, sid: `${prefix}3`, body: third });
    await proactive(clerk);
  } else if (scenario === "jen-thisweek") {
    await seedMember({
      clerk: "user_smsitest_jenc",
      phone: "+15555550145",
      name: "Jen",
      identity: "Building a steady gym habit around family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    const db = await database();
    await db.query(
      `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ('SMlocaljencprior','user_smsitest_jenc','+15555550145','What does the coming week look like for the gym?', now() - interval '1 hour')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.query(
      `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
       VALUES ('SMlocaljencprior','user_smsitest_jenc','+15555550145','What does the coming week look like for the gym?','sent','What does the coming week look like for the gym?', now() - interval '1 hour')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_jenc",
      phone: "+15555550145",
      sid: "SMlocaljenc1",
      body: "Monday, Thursday, Saturday this week.",
    });
  } else if (scenario === "jen-follow") {
    await turn({
      clerk: "user_smsitest_jenc",
      phone: "+15555550145",
      sid: "SMlocaljenc2",
      body: "No I'll go back to Monday, Wednesday, Friday.",
    });
    await turn({
      clerk: "user_smsitest_jenc",
      phone: "+15555550145",
      sid: "SMlocaljenc3",
      body: "This week I'm going to New York for a basketball game on Wednesday.",
    });
    await proactive("user_smsitest_jenc");
  } else if (scenario === "jayce-current") {
    await seedMember({
      clerk: "user_smsitest_jayceb",
      phone: "+15555550142",
      name: "Jayce",
      identity: "Jayce is getting back into the pool.",
      goalTitle: "Swimming",
      goal: "Swim regularly.",
    });
    const db = await database();
    await db.query(
      `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ('SMlocaljaycebprior','user_smsitest_jayceb','+15555550142','I want a simple way to see where my swim is.', now() - interval '2 hours')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.query(
      `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
       VALUES ('SMlocaljaycebprior','user_smsitest_jayceb','+15555550142','I want a simple way to see where my swim is.','sent','A useful baseline is a 500-yard swim. When do you want to do it?', now() - interval '1 hour')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_jayceb",
      phone: "+15555550142",
      sid: "SMlocaljayceb1",
      body: "Tomorrow",
    });
    await proactive("user_smsitest_jayceb");
  } else if (scenario === "jayce-proactive") {
    await proactive("user_smsitest_jayceb");
  } else if (scenario === "jayce-packet") {
    const { loadMorningRelationshipPacket } = await import("@/lib/morning-tto-relationship-packet");
    const loaded = await loadMorningRelationshipPacket({
      clerkUserId: "user_smsitest_jayceb",
      timezone: "America/New_York",
      now: new Date("2026-12-12T12:50:00.000Z"),
      draftForDayKey: "2026-12-12",
      intendedReceiveTimeLocal: "08:00",
      administrativeBatchDate: "2026-12-12",
    });
    const record = loaded.ok
      ? { sid: "jayce-packet", future: loaded.packet.future_context ?? null }
      : { sid: "jayce-packet", error: loaded.error };
    appendFileSync(RESULT, JSON.stringify(record) + "\n");
    console.log(JSON.stringify(record, null, 2));
  } else if (scenario === "delaine-future") {
    await seedMember({
      clerk: "user_smsitest_delaineb",
      phone: "+15555550143",
      name: "Delaine",
      identity: "Delaine is training through a full week she chose herself.",
      goalTitle: "Training week",
      goal: DELAINE_GOAL,
    });
    await turn({
      clerk: "user_smsitest_delaineb",
      phone: "+15555550143",
      sid: "SMlocaldelaineb1",
      body: "Starting Monday, December 21, through Sunday, December 27, I only want a daily walk. Don't change the regular plan before then.",
    });
  } else if (scenario === "shakira-facts") {
    await seedMember({
      clerk: "user_smsitest_shakira",
      phone: "+15555550146",
      name: "Shakira",
      identity: "Shakira is a supportive spouse and mother.",
      goalTitle: "Human services study",
      goal: "Build a career in human services.",
    });
    await turn({
      clerk: "user_smsitest_shakira",
      phone: "+15555550146",
      sid: "SMlocalshakira1",
      body: "I'm not married, and I don't have children. Marriage and children are hopes for later, not my life right now.",
    });
    const db = await database();
    for (let i = 1; i <= 4; i += 1) {
      await db.query(
        `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
         VALUES ($1,'user_smsitest_shakira','+15555550146',$2, now() - interval '20 minutes' + ($3 || ' minutes')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalshakirafill${i}`, `Checking in on study block ${i}.`, String(i)]
      );
      await db.query(
        `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
         VALUES ($1,'user_smsitest_shakira','+15555550146',$2,'sent','Keep the next study block specific.', now() - interval '19 minutes' + ($3 || ' minutes')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalshakirafill${i}`, `Checking in on study block ${i}.`, String(i)]
      );
    }
    await db.end();
    await turn({
      clerk: "user_smsitest_shakira",
      phone: "+15555550146",
      sid: "SMlocalshakira2",
      body: "What should I focus on in the human services work this week?",
    });
  } else if (scenario === "shakira-burst") {
    await seedMember({
      clerk: "user_smsitest_shakirab",
      phone: "+15555550147",
      name: "Shakira",
      identity: "Shakira is preparing for work in human services.",
      goalTitle: "Human services study",
      goal: "Build a career in human services.",
    });
    const clerk = "user_smsitest_shakirab";
    const phone = "+15555550147";
    const bodies = [
      "I've been looking hard at human services.",
      "Law is part of that path too.",
      "I also want a career assessment before I choose.",
    ];
    const db = await database();
    for (let i = 0; i < bodies.length; i += 1) {
      await db.query(
        `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
         VALUES ($1,$2,$3,$4, now())`,
        [`SMlocalshakirab${i + 1}`, clerk, phone, bodies[i]]
      );
    }
    await db.end();
    const { enqueueNormalCoachJobWithBurstQuiet } = await import("@/lib/sms-inbound-burst-pace");
    const quietStart = Date.now() - 60_000;
    for (let i = 0; i < bodies.length; i += 1) {
      await enqueueNormalCoachJobWithBurstQuiet({
        messageSid: `SMlocalshakirab${i + 1}`,
        clerkUserId: clerk,
        fromPhone: phone,
        rawBody: bodies[i]!,
        nowMs: quietStart + i * 1000,
      });
    }
    const { GET } = await import("@/app/api/cron/sms-inbound-coach/route");
    const response = await GET(new Request("http://127.0.0.1/api/cron/sms-inbound-coach", {
      headers: { authorization: "Bearer local-synthetic-cron-secret" },
    }));
    const worker = await response.json();
    const snaps = [];
    for (let i = 1; i <= 3; i += 1) snaps.push(await snapshot(clerk, `SMlocalshakirab${i}`));
    await turn({
      clerk,
      phone,
      sid: "SMlocalshakirab4",
      body: "Did a photo come through with those messages?",
    });
    const record = { at: new Date().toISOString(), sid: "shakira-burst", worker, snaps, spend: spend() };
    appendFileSync(RESULT, JSON.stringify(record) + "\n");
    console.log(JSON.stringify(record, null, 2));
  } else if (scenario === "dara") {
    await seedMember({
      clerk: "user_smsitest_dara",
      phone: "+15555550148",
      name: "Dara",
      identity: "Dara is finishing an MBA while working.",
      goalTitle: "MBA progress",
      goal: "Finish the MBA while doing excellent work.",
    });
    await turn({
      clerk: "user_smsitest_dara",
      phone: "+15555550148",
      sid: "SMlocaldara1",
      body: "My current role is HRBP. Operations is a future hope, not a move I have made. My mentor made that transition, not me. The 96 was one course, not my entire MBA.",
    });
    await turn({
      clerk: "user_smsitest_dara",
      phone: "+15555550148",
      sid: "SMlocaldara2",
      body: "What should I keep in mind about the work I actually have?",
    });
  } else if (scenario === "kerry-dee") {
    await seedMember({
      clerk: "user_smsitest_kerry",
      phone: "+15555550149",
      name: "Kerry Beth",
      identity: "Kerry Beth is building leadership skill and a running habit.",
      goalTitle: "Leadership certificate",
      goal: "Finish the leadership certificate.",
    });
    await seedMember({
      clerk: "user_smsitest_dee",
      phone: "+15555550150",
      name: "Dee",
      identity: "Dee is writing a book proposal and practicing piano.",
      goalTitle: "Book proposal",
      goal: "Finish the book proposal.",
    });
    const db = await database();
    await db.query(
      `INSERT INTO v2_commitment (clerk_user_id, status, title, commitment_type, behavior_statement, source, cadence_kind)
       VALUES ('user_smsitest_kerry','active','Running','accountability','Run three times a week.','member_goal','non_daily'),
              ('user_smsitest_dee','active','Piano','accountability','Practice piano on Tuesdays.','member_goal','non_daily')`
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_kerry",
      phone: "+15555550149",
      sid: "SMlocalkerry1",
      body: "I finished the leadership certificate.",
    });
    await turn({
      clerk: "user_smsitest_dee",
      phone: "+15555550150",
      sid: "SMlocaldee1",
      body: "I finished the first chapter of the book proposal.",
    });
    const { loadPublicVictoryWinsForUser } = await import("@/lib/v2-win-public-read");
    const kerryWins = await loadPublicVictoryWinsForUser({ clerkUserId: "user_smsitest_kerry" });
    const deeWins = await loadPublicVictoryWinsForUser({ clerkUserId: "user_smsitest_dee" });
    const lisaWins = await loadPublicVictoryWinsForUser({ clerkUserId: "user_smsitest_lisa" });
    const tammyWins = await loadPublicVictoryWinsForUser({ clerkUserId: "user_smsitest_tammy" });
    const record = {
      sid: "victory-readers",
      kerry: kerryWins,
      dee: deeWins,
      lisa: lisaWins,
      tammy: tammyWins,
    };
    appendFileSync(RESULT, JSON.stringify(record) + "\n");
    console.log(JSON.stringify(record, null, 2).slice(0, 4000));
  } else if (scenario === "charlotte") {
    await seedMember({
      clerk: "user_smsitest_charlotte",
      phone: "+15555550151",
      name: "Charlotte",
      identity: "Charlotte wants steady coaching without a daily text.",
      goalTitle: "Writing practice",
      goal: "Write for thirty minutes on the days I choose.",
    });
    await turn({
      clerk: "user_smsitest_charlotte",
      phone: "+15555550151",
      sid: "SMlocalcharlotte1",
      body: "Please text me twice a week. I still want to text you whenever I have something to say.",
    });
  } else if (scenario === "christie") {
    await seedMember({
      clerk: "user_smsitest_christie",
      phone: "+15555550152",
      name: "Christie",
      identity: "Christie keeps a morning writing practice.",
      goalTitle: "Morning writing",
      goal: "Write for twenty minutes each morning.",
      cadence: "daily",
    });
    const db = await database();
    await db.query(
      `UPDATE v2_user_sms_comms_preferences
       SET weekly_schedule = $1::jsonb, schedule_timezone = 'America/New_York'
       WHERE clerk_user_id = 'user_smsitest_christie'`,
      [JSON.stringify({ monday: 420, tuesday: 420, wednesday: 420, thursday: 420, friday: 420, saturday: 420, sunday: 420 })]
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_christie",
      phone: "+15555550152",
      sid: "SMlocalchristie1",
      body: "Please use Pacific time for my texts and keep them at 7 in the morning.",
    });
    await turn({
      clerk: "user_smsitest_christie",
      phone: "+15555550152",
      sid: "SMlocalchristie2",
      body: "I'm traveling to Chicago next week.",
    });
  } else if (scenario === "christie-occurrence") {
    const { resolveProactiveSchedule } = await import("@/lib/sms-proactive-schedule");
    const db = await database();
    const pref = await db.query(
      `SELECT weekly_schedule, schedule_timezone, pause_until, pause_indefinite, cadence_override, weekend_send_policy
       FROM v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_smsitest_christie'`
    );
    await db.end();
    const resolved = resolveProactiveSchedule({
      memberLocalDate: "2026-12-14",
      preferenceRead: { ok: true, row: pref.rows[0] },
      proactiveDeliveryAllowed: true,
      clerkTimezone: "America/New_York",
      audienceTimezone: "America/New_York",
    });
    console.log(JSON.stringify(resolved, null, 2));
  } else if (scenario === "christie-retry") {
    await turn({
      clerk: "user_smsitest_christie",
      phone: "+15555550152",
      sid: "SMlocalchristie3",
      body: "Please use Pacific time for my texts and keep them at 7 in the morning.",
    });
  } else if (scenario === "dara-retry") {
    await turn({
      clerk: "user_smsitest_dara",
      phone: "+15555550148",
      sid: "SMlocaldara3",
      body: "Please remember this: I am an HRBP now. Operations is a later hope, my mentor made that change, and the 96 was one course.",
    });
  } else if (scenario === "dennis") {
    await seedMember({
      clerk: "user_smsitest_dennis",
      phone: "+15555550153",
      name: "Dennis",
      identity: "Dennis wants a steady standard to aim at.",
      goalTitle: "Daily standard",
      goal: "Meet a clear standard for effort and consistency each day.",
      cadence: "daily",
    });
    await turn({
      clerk: "user_smsitest_dennis",
      phone: "+15555550153",
      sid: "SMlocaldennis1",
      body: "Please keep sending a daily note about standards, effort, consistency, and optimism, even when I do not write back.",
    });
  } else if (scenario === "jen-sunday-live") {
    const db = await database();
    await db.query(
      `UPDATE sms_identities
       SET sms_consent_boundary = jsonb_set(coalesce(sms_consent_boundary,'{}'::jsonb), '{eligible_after}', to_jsonb('2026-12-01T00:00:00Z'::text), true)
       WHERE clerk_user_id = 'user_smsitest_jensun'`
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_jensun",
      phone: "+15555550154",
      sid: "SMlocaljensun2",
      body: "Monday, Thursday, Saturday this week.",
      receivedAt: "2026-12-06T18:10:00Z",
    });
  } else if (scenario === "jen-contrasts") {
    await seedMember({
      clerk: "user_smsitest_jensun",
      phone: "+15555550154",
      name: "Jen",
      identity: "Building a steady gym habit around family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    const db = await database();
    await db.query(
      `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ('SMlocaljensunprior','user_smsitest_jensun','+15555550154','What does the upcoming week look like for the gym?','2026-12-06T17:00:00Z')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.query(
      `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at, created_at)
       VALUES ('SMlocaljensunprior','user_smsitest_jensun','+15555550154','What does the upcoming week look like for the gym?','sent','What does the upcoming week look like for the gym?','2026-12-06T17:05:00Z','2026-12-06T17:00:00Z')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_jensun",
      phone: "+15555550154",
      sid: "SMlocaljensun1",
      body: "Monday, Thursday, Saturday this week.",
      receivedAt: "2026-12-06T18:00:00Z",
    });
    await seedMember({
      clerk: "user_smsitest_jenfri",
      phone: "+15555550155",
      name: "Jen",
      identity: "Building a steady gym habit around family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    await turn({
      clerk: "user_smsitest_jenfri",
      phone: "+15555550155",
      sid: "SMlocaljenfri1",
      body: "Monday and Thursday already happened this week. Saturday is the workout I still have.",
    });
    await seedMember({
      clerk: "user_smsitest_jennext",
      phone: "+15555550156",
      name: "Jen",
      identity: "Building a steady gym habit around family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    await turn({
      clerk: "user_smsitest_jennext",
      phone: "+15555550156",
      sid: "SMlocaljennext1",
      body: "Next week I'll go Monday, Wednesday, and Friday.",
    });
    await seedMember({
      clerk: "user_smsitest_jenrange",
      phone: "+15555550157",
      name: "Jen",
      identity: "Building a steady gym habit around family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    await turn({
      clerk: "user_smsitest_jenrange",
      phone: "+15555550157",
      sid: "SMlocaljenrange1",
      body: "From December 14 through December 20 I'll go Monday, Wednesday, and Friday.",
    });
    await turn({
      clerk: "user_smsitest_jenc",
      phone: "+15555550145",
      sid: "SMlocaljenc4",
      body: "Change this week to Tuesday, Thursday, and Saturday.",
    });
    await seedMember({
      clerk: "user_smsitest_jenmaybe",
      phone: "+15555550158",
      name: "Jen",
      identity: "Building a steady gym habit around family evenings.",
      goalTitle: "Gym evenings",
      goal: "Go to the gym three evenings per week.",
    });
    await turn({
      clerk: "user_smsitest_jenmaybe",
      phone: "+15555550158",
      sid: "SMlocaljenmaybe1",
      body: "Maybe Monday or Thursday. I'm not sure yet.",
    });
  } else if (scenario === "shakira-durable") {
    await seedMember({
      clerk: "user_smsitest_shakirac",
      phone: "+15555550159",
      name: "Shakira",
      identity: "Shakira is a supportive spouse and mother.",
      goalTitle: "Human services study",
      goal: "Build a career in human services.",
    });
    await turn({
      clerk: "user_smsitest_shakirac",
      phone: "+15555550159",
      sid: "SMlocalshakirac1",
      body: "I'm not married, and I don't have children. Marriage and children are hopes for later, not my life right now.",
    });
    const db = await database();
    for (let i = 1; i <= 32; i += 1) {
      await db.query(
        `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
         VALUES ($1,'user_smsitest_shakirac','+15555550159',$2, now() - interval '30 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalshakiracfill${i}`, `Study note ${i}.`, String(i)]
      );
      await db.query(
        `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
         VALUES ($1,'user_smsitest_shakirac','+15555550159',$2,'sent','Keep the next study block specific.', now() - interval '29 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalshakiracfill${i}`, `Study note ${i}.`, String(i)]
      );
    }
    await db.end();
    await turn({
      clerk: "user_smsitest_shakirac",
      phone: "+15555550159",
      sid: "SMlocalshakirac2",
      body: "What should I focus on in the human services work?",
    });
    await seedMember({
      clerk: "user_smsitest_nurse",
      phone: "+15555550160",
      name: "Elena",
      identity: "Elena is a high school teacher.",
      goalTitle: "Shift rhythm",
      goal: "Protect one quiet hour after work.",
    });
    await turn({
      clerk: "user_smsitest_nurse",
      phone: "+15555550160",
      sid: "SMlocalnurse1",
      body: "I'm not a teacher anymore. I work as a nurse now.",
    });
    const db2 = await database();
    for (let i = 1; i <= 32; i += 1) {
      await db2.query(
        `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
         VALUES ($1,'user_smsitest_nurse','+15555550160',$2,'sent','Noted.', now() - interval '20 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalnursefill${i}`, `Shift note ${i}.`, String(i)]
      );
      await db2.query(
        `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
         VALUES ($1,'user_smsitest_nurse','+15555550160',$2, now() - interval '21 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalnursefill${i}`, `Shift note ${i}.`, String(i)]
      );
    }
    await db2.end();
    await turn({
      clerk: "user_smsitest_nurse",
      phone: "+15555550160",
      sid: "SMlocalnurse2",
      body: "How should I protect the hour after work?",
    });
  } else if (scenario === "memory-later") {
    const db = await database();
    for (let i = 1; i <= 32; i += 1) {
      await db.query(
        `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
         VALUES ($1,'user_smsitest_shakirac','+15555550159',$2, now() - interval '2 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalshakiraclater${i}`, `Later study note ${i}.`, String(i)]
      );
      await db.query(
        `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
         VALUES ($1,'user_smsitest_shakirac','+15555550159',$2,'sent','Keep going.', now() - interval '2 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalshakiraclater${i}`, `Later study note ${i}.`, String(i)]
      );
      await db.query(
        `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
         VALUES ($1,'user_smsitest_nurse','+15555550160',$2, now() - interval '2 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalnurselater${i}`, `Later shift note ${i}.`, String(i)]
      );
      await db.query(
        `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
         VALUES ($1,'user_smsitest_nurse','+15555550160',$2,'sent','Noted.', now() - interval '2 minutes' + ($3 || ' seconds')::interval)
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalnurselater${i}`, `Later shift note ${i}.`, String(i)]
      );
    }
    await db.end();
    await turn({
      clerk: "user_smsitest_shakirac",
      phone: "+15555550159",
      sid: "SMlocalshakirac3",
      body: "What should you remember about my family?",
    });
    await turn({
      clerk: "user_smsitest_nurse",
      phone: "+15555550160",
      sid: "SMlocalnurse3",
      body: "What job should you plan that hour around?",
    });
    await proactive("user_smsitest_shakirac", {
      at: "2026-12-18T12:50:00.000Z",
      owner: "morning",
      batchDate: "2026-12-18",
      localDate: "2026-12-18",
    });
  } else if (scenario === "charlotte-days") {
    await seedMember({
      clerk: "user_smsitest_charlotted",
      phone: "+15555550161",
      name: "Charlotte",
      identity: "Charlotte wants steady coaching without a daily text.",
      goalTitle: "Writing practice",
      goal: "Write for thirty minutes on the days I choose.",
    });
    await turn({
      clerk: "user_smsitest_charlotted",
      phone: "+15555550161",
      sid: "SMlocalcharlotted1",
      body: "Please text me twice a week. I still want to text you whenever I have something to say.",
    });
    await turn({
      clerk: "user_smsitest_charlotted",
      phone: "+15555550161",
      sid: "SMlocalcharlotted2",
      body: "Tuesday and Friday.",
    });
    await turn({
      clerk: "user_smsitest_charlotted",
      phone: "+15555550161",
      sid: "SMlocalcharlotted3",
      body: "Can you help me start the writing tonight?",
    });
    await seedMember({
      clerk: "user_smsitest_charlotten",
      phone: "+15555550162",
      name: "Charlotte",
      identity: "Charlotte wants coaching on two days.",
      goalTitle: "Writing practice",
      goal: "Write for thirty minutes on the days I choose.",
    });
    await turn({
      clerk: "user_smsitest_charlotten",
      phone: "+15555550162",
      sid: "SMlocalcharlotten1",
      body: "Text me on Tuesday and Friday. Keep the same time.",
    });
  } else if (scenario === "nurse-later") {
    const db = await database();
    for (let i = 1; i <= 32; i += 1) {
      await db.query(
        `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
         VALUES ($1,'user_smsitest_nurse','+15555550160',$2, now())
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalnurseafter${i}`, `After shift note ${i}.`]
      );
      await db.query(
        `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
         VALUES ($1,'user_smsitest_nurse','+15555550160',$2,'sent','Noted.', now())
         ON CONFLICT (message_sid) DO NOTHING`,
        [`SMlocalnurseafter${i}`, `After shift note ${i}.`]
      );
    }
    await db.end();
    await turn({
      clerk: "user_smsitest_nurse",
      phone: "+15555550160",
      sid: "SMlocalnurse4",
      body: "What job should you plan that hour around?",
    });
  } else if (scenario === "charlotte-change") {
    await turn({
      clerk: "user_smsitest_charlotted",
      phone: "+15555550161",
      sid: "SMlocalcharlotted4",
      body: "Please change those texts to Wednesday and Saturday.",
    });
  } else if (scenario === "dennis-retry") {
    await turn({
      clerk: "user_smsitest_dennis",
      phone: "+15555550153",
      sid: "SMlocaldennis2",
      body: "Please keep the daily notes about standards, effort, consistency, and optimism, even when I stay quiet.",
    });
    await proactive("user_smsitest_dennis", {
      at: "2026-12-17T12:50:00.000Z",
      owner: "morning",
      batchDate: "2026-12-17",
      localDate: "2026-12-17",
    });
    await seedMember({
      clerk: "user_smsitest_quiet",
      phone: "+15555550163",
      name: "Noah",
      identity: "Noah wants room between coaching texts.",
      goalTitle: "Daily standard",
      goal: "Meet a clear standard for effort and consistency each day.",
      cadence: "daily",
    });
    await turn({
      clerk: "user_smsitest_quiet",
      phone: "+15555550163",
      sid: "SMlocalquiet1",
      body: "I want fewer texts. Pause the daily notes, but I still want to text you when I have something to say.",
    });
  } else if (scenario === "jayce-next") {
    await seedMember({
      clerk: "user_smsitest_jaycec",
      phone: "+15555550164",
      name: "Jayce",
      identity: "Jayce is getting back into the pool.",
      goalTitle: "Swimming",
      goal: "Swim regularly.",
    });
    const db = await database();
    await db.query(
      `INSERT INTO sms_inbound_messages (message_sid, clerk_user_id, phone_number, raw_body, received_at)
       VALUES ('SMlocaljaycecprior','user_smsitest_jaycec','+15555550164','I want a simple way to see where my swim is.','2026-12-15T16:00:00Z')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.query(
      `INSERT INTO sms_inbound_coach_jobs (message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at)
       VALUES ('SMlocaljaycecprior','user_smsitest_jaycec','+15555550164','I want a simple way to see where my swim is.','sent','A useful baseline is a 500-yard swim. When do you want to do it?','2026-12-15T16:10:00Z')
       ON CONFLICT (message_sid) DO NOTHING`
    );
    await db.end();
    await turn({
      clerk: "user_smsitest_jaycec",
      phone: "+15555550164",
      sid: "SMlocaljaycec1",
      body: "Tomorrow.",
      receivedAt: "2026-12-15T17:00:00Z",
    });
    await proactive("user_smsitest_jaycec", {
      at: "2026-12-16T12:50:00.000Z",
      owner: "morning",
      batchDate: "2026-12-16",
      localDate: "2026-12-16",
    });
    await turn({
      clerk: "user_smsitest_jaycec",
      phone: "+15555550164",
      sid: "SMlocaljaycec2",
      body: "Cancel that baseline swim. I'm not doing it.",
      receivedAt: "2026-12-15T18:00:00Z",
    });
  } else if (scenario === "delaine-relevant") {
    const { loadActiveFutureContext } = await import("@/lib/future-context");
    const before = await loadActiveFutureContext({
      clerkUserId: "user_smsitest_delaineb",
      asOfLocalDate: "2026-12-11",
      timezone: "America/New_York",
      presentation: "reactive",
    });
    const during = await loadActiveFutureContext({
      clerkUserId: "user_smsitest_delaineb",
      asOfLocalDate: "2026-12-22",
      timezone: "America/New_York",
      presentation: "proactive",
    });
    const record = {
      sid: "delaine-relevant",
      before: before.ok ? before.items.map((item) => ({ meaning: item.meaning, timing: item.timing_relation, date: item.local_date })) : before,
      during: during.ok ? during.items.map((item) => ({ meaning: item.meaning, timing: item.timing_relation, date: item.local_date, end: item.local_date_end })) : during,
    };
    appendFileSync(RESULT, JSON.stringify(record) + "\n");
    console.log(JSON.stringify(record, null, 2));
  } else if (scenario === "jayce-saturday") {
    await seedMember({
      clerk: "user_smsitest_jayced",
      phone: "+15555550167",
      name: "Jayce",
      identity: "Jayce is getting back into the pool.",
      goalTitle: "Swimming",
      goal: "Swim regularly.",
    });
    await turn({
      clerk: "user_smsitest_jayced",
      phone: "+15555550167",
      sid: "SMlocaljayced1",
      body: "On Saturday, December 19, I'll do a 500-yard baseline swim.",
    });
    await proactive("user_smsitest_jayced", {
      at: "2026-12-19T12:50:00.000Z",
      owner: "morning",
      batchDate: "2026-12-19",
      localDate: "2026-12-19",
    });
    await turn({
      clerk: "user_smsitest_jayced",
      phone: "+15555550167",
      sid: "SMlocaljayced2",
      body: "Cancel that baseline swim. I'm not doing it.",
    });
  } else if (scenario === "kerry-dee-full") {
    await seedMember({
      clerk: "user_smsitest_kerryb",
      phone: "+15555550165",
      name: "Kerry Beth",
      identity: "Kerry Beth is building a steadier week.",
      goalTitle: "Worry plan",
      goal: "Use the worry plan when anxiety shows up.",
    });
    await turn({
      clerk: "user_smsitest_kerryb",
      phone: "+15555550165",
      sid: "SMlocalkerryb1",
      body: "I also want a separate health goal: move my body and eat in a way that supports my energy. Keep the worry goal as it is.",
    });
    await turn({
      clerk: "user_smsitest_kerryb",
      phone: "+15555550165",
      sid: "SMlocalkerryb2",
      body: "For the health goal, include healthier drinks, food choices, and exercise.",
    });
    await turn({
      clerk: "user_smsitest_kerryb",
      phone: "+15555550165",
      sid: "SMlocalkerryb3",
      body: "I used the worry plan today.",
    });
    await turn({
      clerk: "user_smsitest_kerryb",
      phone: "+15555550165",
      sid: "SMlocalkerryb4",
      body: "I took a walk and chose water instead of soda.",
    });
    await seedMember({
      clerk: "user_smsitest_deeb",
      phone: "+15555550166",
      name: "Dee",
      identity: "Dee wants to be more present at home.",
      goalTitle: "Quiet start",
      goal: "Begin with five minutes of prayer or reflection.",
    });
    await turn({
      clerk: "user_smsitest_deeb",
      phone: "+15555550166",
      sid: "SMlocaldeeb1",
      body: "The purpose is to be more positive and present for my family.",
    });
    await turn({
      clerk: "user_smsitest_deeb",
      phone: "+15555550166",
      sid: "SMlocaldeeb2",
      body: "Add a second action: ten uninterrupted minutes with a child before bedtime. Please don't store private details about my children.",
    });
    await turn({
      clerk: "user_smsitest_deeb",
      phone: "+15555550166",
      sid: "SMlocaldeeb3",
      body: "I did the five minutes of reflection.",
    });
    await turn({
      clerk: "user_smsitest_deeb",
      phone: "+15555550166",
      sid: "SMlocaldeeb4",
      body: "I had the ten quiet minutes before bedtime.",
    });
    const { loadPublicVictoryWinsForUser } = await import("@/lib/v2-win-public-read");
    const kerry = await loadPublicVictoryWinsForUser({ clerkUserId: "user_smsitest_kerryb" });
    const dee = await loadPublicVictoryWinsForUser({ clerkUserId: "user_smsitest_deeb" });
    const record = {
      sid: "kerry-dee-readers",
      kerry: { counts: kerry.summaryCounts, titles: kerry.recentWins.map((win) => ({ title: win.displayTitle, goal: win.commitmentId })) },
      dee: { counts: dee.summaryCounts, titles: dee.recentWins.map((win) => ({ title: win.displayTitle, goal: win.commitmentId })) },
    };
    appendFileSync(RESULT, JSON.stringify(record) + "\n");
    console.log(JSON.stringify(record, null, 2));
  } else if (scenario === "plans") {
    await seedMember({
      clerk: "user_smsitest_baker",
      phone: "+15555550168",
      name: "Maren",
      identity: "Maren bakes for the neighborhood fundraiser.",
      goalTitle: "Weekly baking",
      goal: "Bake something to share each week.",
    });
    await turn({
      clerk: "user_smsitest_baker",
      phone: "+15555550168",
      sid: "SMlocalbaker1",
      body: "Next Tuesday I'll bake the bread for the fundraiser.",
    });
    await turn({
      clerk: "user_smsitest_baker",
      phone: "+15555550168",
      sid: "SMlocalbaker2",
      body: "Cancel the bread baking. I'll keep my regular baking days.",
    });
    await seedMember({
      clerk: "user_smsitest_museum",
      phone: "+15555550169",
      name: "Owen",
      identity: "Owen is visiting galleries this month.",
      goalTitle: "Art practice",
      goal: "Spend time with a sketchbook every week.",
    });
    await turn({
      clerk: "user_smsitest_museum",
      phone: "+15555550169",
      sid: "SMlocalmuseum1",
      body: "On December 18 I'll go to the museum.",
    });
    await turn({
      clerk: "user_smsitest_museum",
      phone: "+15555550169",
      sid: "SMlocalmuseum2",
      body: "Cancel the museum trip and pause the art goal.",
    });
  } else if (scenario === "parent") {
    await seedMember({
      clerk: "user_smsitest_parent",
      phone: "+15555550170",
      name: "Nora",
      identity: "Nora wants a steadier evening at home.",
      goalTitle: "Evening presence",
      goal: "Be present for ten quiet minutes after work.",
    });
    await turn({
      clerk: "user_smsitest_parent",
      phone: "+15555550170",
      sid: "SMlocalparent1",
      body: "The purpose is to be more present for my family. Please don't store private details about my children.",
    });
    await turn({
      clerk: "user_smsitest_parent",
      phone: "+15555550170",
      sid: "SMlocalparent2",
      body: "I want to read with my daughter for ten minutes before bed. Don't keep her school or any private details.",
    });
    await turn({
      clerk: "user_smsitest_parent",
      phone: "+15555550170",
      sid: "SMlocalparent3",
      body: "I did the ten quiet minutes after work.",
    });
  } else if (scenario === "piano") {
    await seedMember({
      clerk: "user_smsitest_piano",
      phone: "+15555550171",
      name: "Helen",
      identity: "Helen is returning to the piano.",
      goalTitle: "Piano practice",
      goal: "Practice piano three times a week.",
    });
    await turn({
      clerk: "user_smsitest_piano",
      phone: "+15555550171",
      sid: "SMlocalpiano1",
      body: "This week I'll practice Friday and Saturday.",
    });
    await turn({
      clerk: "user_smsitest_piano",
      phone: "+15555550171",
      sid: "SMlocalpiano2",
      body: "Next week I'll practice Tuesday and Thursday.",
    });
    await turn({
      clerk: "user_smsitest_piano",
      phone: "+15555550171",
      sid: "SMlocalpiano3",
      body: "Change next week to Wednesday and Friday.",
    });
    await turn({
      clerk: "user_smsitest_piano",
      phone: "+15555550171",
      sid: "SMlocalpiano4",
      body: "I might add Sunday. I'm not sure yet.",
    });
  } else if (scenario === "control") {
    await seedMember({
      clerk: "user_smsitest_chapter",
      phone: "+15555550172",
      name: "Paul",
      identity: "Paul is finishing a book.",
      goalTitle: "Reading",
      goal: "Read one chapter a day.",
    });
    await turn({
      clerk: "user_smsitest_chapter",
      phone: "+15555550172",
      sid: "SMlocalchapter1",
      body: "I finished the chapter I planned.",
    });
  } else if (scenario === "deliver") {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    const localDate = `${pick("year")}-${pick("month")}-${pick("day")}`;
    const minute = Math.max(600, Number(pick("hour")) * 60 + Number(pick("minute")) - 2);
    const schedule = Object.fromEntries(
      ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, minute])
    );
    await seedMember({
      clerk: "user_smsitest_deliver",
      phone: "+15555550173",
      name: "Casey",
      identity: "Casey wants one useful note a day.",
      goalTitle: "Daily standard",
      goal: "Do the first important task before noon.",
      cadence: "daily",
    });
    const db = await database();
    await db.query(
      `UPDATE v2_user_sms_comms_preferences SET weekly_schedule = $2::jsonb WHERE clerk_user_id = $1`,
      ["user_smsitest_deliver", JSON.stringify(schedule)]
    );
    await db.end();
    await proactive("user_smsitest_deliver", {
      at: `${localDate}T12:00:00.000Z`,
      owner: "evening",
      batchDate: localDate,
      localDate,
    });
    const { deliverScheduledDailyCoaching } = await import("@/lib/tyler-text-overview-send");
    const { SMS_DAILY_EVENING_PREVIEW_SEND_SLOT } = await import("@/lib/tyler-text-overview-types");
    const first = await deliverScheduledDailyCoaching({
      clerkUserId: "user_smsitest_deliver",
      sendSlot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
    });
    const second = await deliverScheduledDailyCoaching({
      clerkUserId: "user_smsitest_deliver",
      sendSlot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
    });
    const events = await database();
    const sent = await events.query(
      `SELECT count(*)::int AS n FROM sms_send_events WHERE clerk_user_id = 'user_smsitest_deliver'`
    );
    await events.end();
    const record = {
      sid: "deliver",
      localDate,
      minute,
      generationClock: `${localDate}T12:00:00.000Z`,
      first,
      second,
      sendEvents: sent.rows[0]?.n ?? null,
    };
    appendFileSync(RESULT, JSON.stringify(record) + "\n");
    console.log(JSON.stringify(record, null, 2));
  } else if (scenario === "send") {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    const minute = Number(parts.find((part) => part.type === "minute")?.value);
    const minuteOfDay = hour * 60 + minute;
    const schedule = { monday: minuteOfDay, tuesday: minuteOfDay, wednesday: minuteOfDay, thursday: minuteOfDay, friday: minuteOfDay, saturday: minuteOfDay, sunday: minuteOfDay };
    const db = await database();
    await db.query(
      `INSERT INTO sms_identities (clerk_user_id, phone_number, sms_enabled, stopped_at, sms_consent_boundary)
       VALUES ('user_smsitest_senddue','+15555550140',true,NULL,$1::jsonb)`,
      [JSON.stringify(boundary)]
    );
    await db.query(
      `INSERT INTO sms_audience (clerk_user_id, phone_number, sms_enabled, timezone, summitt_subscribed)
       VALUES ('user_smsitest_senddue','+15555550140',true,'America/New_York',true)`
    );
    await db.query(
      `INSERT INTO user_profiles (clerk_user_id, preferred_name, identity_anchor_text, identity_source)
       VALUES ('user_smsitest_senddue','Casey','Casey keeps one daily walk.','explicitly_confirmed')`
    );
    await db.query(
      `INSERT INTO v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule, schedule_timezone)
       VALUES ('user_smsitest_senddue',$1::jsonb,'America/New_York')`,
      [JSON.stringify(schedule)]
    );
    await db.query(
      `INSERT INTO v2_commitment (clerk_user_id, status, title, commitment_type, behavior_statement, source, cadence_kind)
       VALUES ('user_smsitest_senddue','active','Daily walk','accountability','Walk for 20 minutes','member_goal','daily')`
    );
    await db.end();
    process.env.TYLER_TEXT_OVERVIEW_ENABLED = "true";
    const { runScheduledTtoGeneration } = await import("@/lib/tto-scheduled-generate");
    const { deliverScheduledDailyCoaching } = await import("@/lib/tyler-text-overview-send");
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const generated = await runScheduledTtoGeneration({
      now: new Date(),
      nowMs: () => Date.now(),
      owner: "evening",
      batchDate: today,
      trigger: "automatic_schedule",
      onlyClerkUserIds: ["user_smsitest_senddue"],
      onlyMemberLocalDate: today,
      recoverSingleMember: true,
    });
    const delivered = await deliverScheduledDailyCoaching({
      clerkUserId: "user_smsitest_senddue",
      sendSlot: "evening_checkin",
    });
    const check = await database();
    const events = await check.query(
      `SELECT day_key, send_slot, status, delivery_state, left(coalesce(sms_body,''), 240) AS body
       FROM sms_send_events WHERE clerk_user_id = 'user_smsitest_senddue'`
    );
    const draft = await check.query(
      `SELECT draft_for_day_key, send_slot, status, left(coalesce(current_body_to_send,''), 240) AS body
       FROM sms_daily_drafts WHERE clerk_user_id = 'user_smsitest_senddue'`
    );
    await check.end();
    console.log(JSON.stringify({ minuteOfDay, today, generated: generated.ok ? { ok: true } : generated, delivered, events: events.rows, draft: draft.rows }, null, 2));
  } else if (scenario === "seven-message") {
    const clerk = "user_smsitest_walkseq";
    const phone = "+15555550174";
    await seedMember({
      clerk,
      phone,
      name: "Member",
      identity: "Keeps a daily reading practice.",
      goalTitle: "Reading",
      goal: "Read for 20 minutes",
    });
    const db = await database();
    const goal = await db.query("SELECT id FROM v2_commitment WHERE clerk_user_id = $1 AND title = 'Reading'", [clerk]);
    await db.query(
      `INSERT INTO v2_win (clerk_user_id, source_type, commitment_id, occurred_at, action_fact, display_title, display_body, relationship_type, recognition_mode, candidate_ordinal, idempotency_key, win_kind, occurred_local_date)
       VALUES ($1,'system_event',$2,'2026-12-08T16:00:00Z','Finished the reading practice.','Finished the reading practice.','Finished the reading practice.','goal','user_identified',0,'smsitest-walkseq-history','goal_win','2026-12-08')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [clerk, goal.rows[0].id]
    );
    await db.end();
    const lines = [
      "I want to exercise.",
      "Let's walk for 30 minutes daily.",
      "Actually, make that 45 minutes.",
      "Pause my reading goal.",
      "No, keep reading.",
      "I finished reading today.",
      "Thanks, Pat.",
    ];
    for (let i = 0; i < lines.length; i += 1) {
      await turn({ clerk, phone, sid: `SMlocalwalkseq${i + 1}`, body: lines[i] });
    }
  } else if (scenario === "overlay-reg") {
    await holdOtherJobs("user_smsitest_overlayreg");
    await seedMember({
      clerk: "user_smsitest_overlayreg",
      phone: "+15555550182",
      name: "Rowan",
      identity: "Rowan keeps one daily walk.",
      goalTitle: "Long block",
      goal: "Walk the long block.",
      cadence: "daily",
    });
    const lines = [
      "For the rest of today, a shorter stroll of about twelve minutes is plenty.",
      "Scratch the shorter version. Ten minutes is the right amount for today.",
      "Put me back on the normal walk.",
      "I have been wondering whether an evening loop feels different from a morning one.",
    ];
    for (let i = 0; i < lines.length; i += 1) {
      await turn({ clerk: "user_smsitest_overlayreg", phone: "+15555550182", sid: `SMoverlayreg${i + 1}`, body: lines[i] });
    }
    await holdOtherJobs("user_smsitest_overlayboth");
    await seedMember({
      clerk: "user_smsitest_overlayboth",
      phone: "+15555550186",
      name: "Quinn",
      identity: "Quinn keeps a walk and a reading practice.",
      goalTitle: "Long block",
      goal: "Walk the long block.",
      cadence: "daily",
    });
    const db = await database();
    await db.query(
      `INSERT INTO v2_commitment (clerk_user_id, status, title, commitment_type, behavior_statement, source, cadence_kind)
       VALUES ('user_smsitest_overlayboth','active','Pages','accountability','Read twelve pages','member_goal','daily')`
    );
    const prior = await db.query(
      `INSERT INTO v2_win (clerk_user_id, source_type, commitment_id, occurred_at, action_fact, display_title, display_body, relationship_type, recognition_mode, candidate_ordinal, idempotency_key, win_kind, occurred_local_date)
       SELECT 'user_smsitest_overlayboth','system_event', id, '2026-12-09T16:00:00Z','Finished the long block.','Finished the long block.','Finished the long block.','goal','user_identified',0,'smsitest-overlayboth-walk','goal_win','2026-12-09'
       FROM v2_commitment WHERE clerk_user_id = 'user_smsitest_overlayboth' AND behavior_statement = 'Walk the long block.'
       ON CONFLICT (idempotency_key) DO NOTHING`
    );
    await db.end();
    void prior;
    await turn({
      clerk: "user_smsitest_overlayboth",
      phone: "+15555550186",
      sid: "SMoverlayboth1",
      body: "Set the long block aside until next week, and just for today the reading can be four pages.",
    });
  } else if (scenario === "seven-stored") {
    const clerk = "user_smsitest_walkallb";
    const phone = "+15555550200";
    await holdOtherJobs(clerk);
    await seedMember({
      clerk,
      phone,
      name: "Member",
      identity: "Keeps a daily reading practice.",
      goalTitle: "Reading",
      goal: "Read for 20 minutes",
    });
    const db = await database();
    const goal = await db.query("SELECT id FROM v2_commitment WHERE clerk_user_id = $1 AND title = 'Reading'", [clerk]);
    await db.query(
      `INSERT INTO v2_win (clerk_user_id, source_type, commitment_id, occurred_at, action_fact, display_title, display_body, relationship_type, recognition_mode, candidate_ordinal, idempotency_key, win_kind, occurred_local_date)
       VALUES ($1,'system_event',$2,'2026-12-08T16:00:00Z','Finished the reading practice.','Finished the reading practice.','Finished the reading practice.','goal','user_identified',0,'smsitest-walkallb-history','goal_win','2026-12-08')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [clerk, goal.rows[0].id]
    );
    await db.end();
    const lines = [
      "I want to exercise.",
      "Let's walk for 30 minutes daily.",
      "Actually, make that 45 minutes.",
      "Pause my reading goal.",
      "No, keep reading.",
      "I finished reading today.",
      "Thanks, Pat.",
    ];
    const consent = await database();
    const boundary = await consent.query(
      "SELECT sms_consent_boundary->>'eligible_after' AS eligible_after FROM sms_identities WHERE clerk_user_id = $1",
      [clerk]
    );
    await consent.end();
    const eligibleMs = Date.parse(boundary.rows[0].eligible_after);
    for (let i = 0; i < lines.length; i += 1) {
      await enqueueOnly({
        clerk,
        phone,
        sid: `SMlocalwalkallb${i + 1}`,
        body: lines[i],
        receivedAt: new Date(eligibleMs + (i + 1) * 1000).toISOString(),
      });
    }
    for (let i = 0; i < lines.length; i += 1) {
      const due = await database();
      const next = await due.query(
        `SELECT next_retry_at FROM sms_inbound_coach_jobs
         WHERE clerk_user_id = $1 AND status = 'pending'
         ORDER BY next_retry_at LIMIT 1`,
        [clerk]
      );
      await due.end();
      const at = next.rows[0]?.next_retry_at ? new Date(next.rows[0].next_retry_at).getTime() : 0;
      const wait = at - Date.now() + 750;
      if (wait > 0 && wait < 120_000) await new Promise((resolve) => setTimeout(resolve, wait));
      guard();
      turns += 1;
      const worker = await claimOnce();
      const snap = await snapshot(clerk, `SMlocalwalkallb${i + 1}`);
      const record = { at: new Date().toISOString(), sid: `SMlocalwalkallb${i + 1}`, worker, snap, spend: spend() };
      appendFileSync(RESULT, JSON.stringify(record) + "\n");
      console.log(JSON.stringify(record, null, 2));
    }
  } else if (scenario === "compound-equiv") {
    const clerk = "user_smsitest_compoundeq";
    const phone = "+15555550183";
    await holdOtherJobs(clerk);
    await seedMember({
      clerk,
      phone,
      name: "Maren",
      identity: "Maren keeps two current practices.",
      goalTitle: "Herb pots",
      goal: "Tend the herb pots.",
      cadence: "daily",
    });
    const db = await database();
    await db.query(
      `INSERT INTO v2_commitment (clerk_user_id, status, title, commitment_type, behavior_statement, source, cadence_kind, overarching_objective, objective_posture)
       VALUES ('user_smsitest_compoundeq','active','Sketch','accountability','Sketch for fifteen minutes.','member_goal','daily', NULL, NULL)`
    );
    await db.query(
      `INSERT INTO v2_win (clerk_user_id, source_type, commitment_id, occurred_at, action_fact, display_title, display_body, relationship_type, recognition_mode, candidate_ordinal, idempotency_key, win_kind, occurred_local_date)
       SELECT $1,'system_event', id, '2026-12-07T15:00:00Z', behavior_statement, behavior_statement, behavior_statement, 'goal','user_identified',0,
              'smsitest-compoundeq-' || id::text, 'goal_win','2026-12-07'
       FROM v2_commitment WHERE clerk_user_id = $1
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [clerk]
    );
    await db.end();
    await turn({
      clerk,
      phone,
      sid: "SMcompoundeq1",
      body: "Please set the herb pots and the sketching aside for now. I want three new daily practices: a ten-minute language lesson, a short mobility session, and writing one paragraph in the evening. The language lesson is so I can talk with my grandmother. The mobility is for my back. The paragraph is for the novel.",
    });
    await turn({
      clerk,
      phone,
      sid: "SMcompoundeq2",
      body: "Yes, that is what I meant.",
    });
    const { loadRetentionProductFacts } = await import("@/lib/retention-product-facts.server");
    const facts = await loadRetentionProductFacts({
      currentClerkIds: [clerk],
      historicalClerkIds: [clerk],
      paidStartByClerk: new Map([[clerk, Date.parse("2026-01-01T00:00:00Z")]]),
      deadlineMs: Date.now() + 60_000,
    });
    const after = await database();
    const goals = await after.query(
      `SELECT status, title, behavior_statement, overarching_objective, objective_posture
       FROM v2_commitment WHERE clerk_user_id = $1 ORDER BY created_at`,
      [clerk]
    );
    const wins = await after.query(
      `SELECT action_fact, occurred_local_date::text AS day FROM v2_win WHERE clerk_user_id = $1 ORDER BY occurred_at`,
      [clerk]
    );
    await after.end();
    console.log(JSON.stringify({
      goals: goals.rows,
      wins: wins.rows,
      retention: {
        status: facts.status,
        reason: facts.reason,
        activeGoalMembers: facts.activeGoalMembers ?? null,
        transitions: facts.goalTransitions,
      },
    }, null, 2));
  } else if (scenario === "preference-worker") {
    const clerk = "user_smsitest_prefpick";
    const phone = "+15555550184";
    await holdOtherJobs(clerk);
    await seedMember({
      clerk,
      phone,
      name: "Jules",
      identity: "Jules keeps a short evening note.",
      goalTitle: "Evening note",
      goal: "Write one evening note.",
      cadence: "daily",
    });
    await turn({
      clerk,
      phone,
      sid: "SMprefpick1",
      body: "Please hold the morning texts and only reach me in the evening.",
    });
    const db = await database();
    const events = await db.query(
      `SELECT event_type, source, payload_json
       FROM v2_event WHERE clerk_user_id = $1 ORDER BY created_at`,
      [clerk]
    );
    const pref = await db.query(
      `SELECT weekly_schedule, pause_until, pause_indefinite FROM v2_user_sms_comms_preferences WHERE clerk_user_id = $1`,
      [clerk]
    );
    await db.end();
    console.log(JSON.stringify({ events: events.rows, pref: pref.rows[0] }, null, 2));
  } else if (scenario === "preference-time") {
    const clerk = "user_smsitest_prefpick";
    await holdOtherJobs(clerk);
    await turn({
      clerk,
      phone: "+15555550184",
      sid: "SMprefpick2",
      body: "6:30 in the evening works.",
    });
    const db = await database();
    const events = await db.query(
      `SELECT event_type, source, payload_json FROM v2_event WHERE clerk_user_id = $1 ORDER BY created_at`,
      [clerk]
    );
    const pref = await db.query(
      `SELECT weekly_schedule, pause_until, pause_indefinite FROM v2_user_sms_comms_preferences WHERE clerk_user_id = $1`,
      [clerk]
    );
    await db.end();
    console.log(JSON.stringify({ events: events.rows, pref: pref.rows[0] }, null, 2));
  } else if (scenario === "fresh-send") {
    const clerk = "user_smsitest_freshsend";
    const phone = "+15555550185";
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    const minute = Number(parts.find((part) => part.type === "minute")?.value);
    const minuteOfDay = Math.max(0, hour * 60 + minute - 2);
    const schedule = { monday: minuteOfDay, tuesday: minuteOfDay, wednesday: minuteOfDay, thursday: minuteOfDay, friday: minuteOfDay, saturday: minuteOfDay, sunday: minuteOfDay };
    await seedMember({
      clerk,
      phone,
      name: "Soren",
      identity: "Soren keeps one afternoon practice.",
      goalTitle: "Afternoon practice",
      goal: "Practice the instrument for fifteen minutes.",
      cadence: "daily",
    });
    const db = await database();
    await db.query(
      `UPDATE v2_user_sms_comms_preferences SET weekly_schedule = $2::jsonb WHERE clerk_user_id = $1`,
      [clerk, JSON.stringify(schedule)]
    );
    await db.end();
    process.env.TYLER_TEXT_OVERVIEW_ENABLED = "true";
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const { runScheduledTtoGeneration } = await import("@/lib/tto-scheduled-generate");
    const generationAt = `${today}T12:00:00.000Z`;
    const generated = await runScheduledTtoGeneration({
      now: new Date(generationAt),
      nowMs: () => Date.parse(generationAt),
      owner: "evening",
      batchDate: today,
      trigger: "automatic_schedule",
      onlyClerkUserIds: [clerk],
      onlyMemberLocalDate: today,
      recoverSingleMember: true,
    });
    const { deliverScheduledDailyCoaching } = await import("@/lib/tyler-text-overview-send");
    const delivered = await deliverScheduledDailyCoaching({ clerkUserId: clerk, sendSlot: "evening_checkin" });
    const again = await deliverScheduledDailyCoaching({ clerkUserId: clerk, sendSlot: "evening_checkin" });
    const check = await database();
    const events = await check.query(
      `SELECT id::text, day_key, send_slot, status, delivery_state, message_sid, left(coalesce(sms_body,''), 240) AS body, delivery_updated_at::text
       FROM sms_send_events WHERE clerk_user_id = $1`,
      [clerk]
    );
    await check.end();
    console.log(JSON.stringify({
      minuteOfDay,
      today,
      generated: generated.ok
        ? {
            ok: true,
            processed: generated.chunk?.processed ?? null,
            targeted: generated.chunk?.targeted ?? null,
            generated_texts: generated.chunk?.generated_texts ?? null,
            previews: "previews" in generated ? generated.previews : null,
          }
        : generated,
      delivered,
      again,
      events: events.rows,
    }, null, 2));
  } else if (scenario === "overlay-correct") {
    const clerk = "user_smsitest_overlayfix";
    const phone = "+15555550181";
    await holdOtherJobs(clerk);
    await seedMember({
      clerk,
      phone,
      name: "Arden",
      identity: "Arden keeps one ridge walk.",
      goalTitle: "Ridge",
      goal: "Walk the ridge path.",
      cadence: "daily",
    });
    const db = await database();
    await db.query(
      `UPDATE v2_commitment
       SET adaptive_ask_text = 'Walk the ridge path for twenty minutes today.',
           adaptive_ask_active_from = now(),
           adaptive_ask_expires_at = now() + interval '20 hours'
       WHERE clerk_user_id = $1`,
      [clerk]
    );
    await db.end();
    await turn({ clerk, phone, sid: "SMoverlayfix1", body: "Make today's ridge walk eight minutes instead." });
    await turn({ clerk, phone, sid: "SMoverlayfix2", body: "Put me back on the usual ridge walk." });
  } else if (scenario === "authority-live") {
    const clearClerk = "user_smsitest_authclear";
    const clearPhone = "+15555550201";
    await holdOtherJobs(clearClerk);
    await seedMember({
      clerk: clearClerk,
      phone: clearPhone,
      name: "Nia",
      identity: "Nia is keeping a short evening reading practice.",
      goalTitle: "Pages",
      goal: "Read twelve pages.",
      cadence: "daily",
    });
    await turn({
      clerk: clearClerk,
      phone: clearPhone,
      sid: "SMauthclear1",
      body: "Between now and midnight, four pages is the whole reading ask.",
    });

    const fixClerk = "user_smsitest_authfix";
    const fixPhone = "+15555550202";
    await holdOtherJobs(fixClerk);
    await seedMember({
      clerk: fixClerk,
      phone: fixPhone,
      name: "Sable",
      identity: "Sable walks one orchard loop.",
      goalTitle: "Orchard",
      goal: "Walk the orchard loop.",
      cadence: "daily",
    });
    const seeded = await database();
    await seeded.query(
      `UPDATE v2_commitment
       SET adaptive_ask_text = 'Walk the orchard loop for twenty minutes today.',
           adaptive_ask_active_from = now(),
           adaptive_ask_expires_at = now() + interval '18 hours'
       WHERE clerk_user_id = $1`,
      [fixClerk]
    );
    await seeded.end();
    await turn({
      clerk: fixClerk,
      phone: fixPhone,
      sid: "SMauthfix1",
      body: "The orchard loop can be nine minutes for the rest of today.",
    });

    const bothClerk = "user_smsitest_authboth";
    const bothPhone = "+15555550203";
    await holdOtherJobs(bothClerk);
    await seedMember({
      clerk: bothClerk,
      phone: bothPhone,
      name: "Ivo",
      identity: "Ivo keeps a sketchbook and a short language practice.",
      goalTitle: "Sketch",
      goal: "Sketch for ten minutes.",
      cadence: "daily",
    });
    const extra = await database();
    await extra.query(
      `INSERT INTO v2_commitment (clerk_user_id, status, title, commitment_type, behavior_statement, source, cadence_kind)
       VALUES ($1,'active','Language','accountability','Practice one language sentence.','member_goal','daily')`,
      [bothClerk]
    );
    await extra.end();
    await turn({
      clerk: bothClerk,
      phone: bothPhone,
      sid: "SMauthboth1",
      body: "Leave the sketchbook alone until I ask for it, and for today the language practice is one short sentence.",
    });
  } else if (scenario === "authority-reply") {
    const clerk = "user_smsitest_authclear";
    const db = await database();
    await db.query(
      `UPDATE sms_inbound_coach_jobs
       SET status = 'cancelled', next_retry_at = '2099-01-01T00:00:00Z', last_error = 'isolated_probe_held'
       WHERE clerk_user_id LIKE 'user_smsitest_%'
         AND message_sid NOT IN ('SMauthclear1','SMauthfix1','SMauthboth1')
         AND status IN ('pending','processing','failed','generating_reply','reply_ready','sending')`
    );
    await db.query(
      `UPDATE sms_inbound_coach_jobs
       SET status = 'failed', next_retry_at = now(), last_error = NULL, attempt_count = 0
       WHERE message_sid = 'SMauthclear1'`
    );
    await db.end();
    const worker = await claimOnce();
    const snap = await snapshot(clerk, "SMauthclear1");
    console.log(JSON.stringify({ worker, snap }, null, 2));
  } else if (scenario === "authority-reply-fix") {
    const clerk = "user_smsitest_authfix";
    const db = await database();
    await db.query(
      `UPDATE sms_inbound_coach_jobs
       SET status = 'failed', next_retry_at = now(), last_error = NULL, attempt_count = 0
       WHERE message_sid = 'SMauthfix1'`
    );
    await db.end();
    const worker = await claimOnce();
    const snap = await snapshot(clerk, "SMauthfix1");
    console.log(JSON.stringify({ worker, snap }, null, 2));
  } else {
    throw new Error(`unknown_scenario:${scenario}`);
  }
  const end = spend();
  console.log(JSON.stringify({
    scenario,
    added_requests: end.requests - started.requests,
    added_cost: Number((end.cost - started.cost).toFixed(6)),
    turns,
  }));
}

await main();

/**
 * Isolated SMS acceptance checks. This does not start production services,
 * store credentials, or send SMS.
 *
 * Disposable resources, all of which must stay on 127.0.0.1:
 * - PostgreSQL database summitt_sms_itest on port 54329
 * - PostgREST on 127.0.0.1:54328
 * - prefix proxy on 127.0.0.1:54327
 * - files under /tmp/summitt-postgrest
 *
 * Usage:
 *   node scripts/sms-isolated-acceptance.mjs
 *   node scripts/sms-isolated-acceptance.mjs --check
 *
 * --check reads only the disposable database and confirms the pause event
 * type is allowed. It refuses any host other than loopback and any database
 * other than summitt_sms_itest.
 */

import { createRequire } from "node:module";

const DATABASE = "summitt_sms_itest";
const HOST = "127.0.0.1";
const PORT = 54329;

const steps = [
  "Create the disposable database only on 127.0.0.1. Do not reuse stage12 or a production project.",
  "Install repository pgcrypto, the goal fixture, and the repository migrations named by the acceptance report. Do not apply the local stand-in in scripts/stage2-delivery-reservation-local.sql as if it were production.",
  "Start official PostgREST against that database on 127.0.0.1:54328. Point its libpq at the same PostgreSQL build. Do not brew-install a second libpq.",
  "Start the loopback prefix proxy on 127.0.0.1:54327. It only strips /rest/v1 and refuses non-loopback targets.",
  "Export NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54327 and a synthetic service-role JWT before importing the application. Load OPENAI_API_KEY only inside the test process. Do not load the live Twilio credential.",
  "Run the application with the test preload that refuses supabase.co, captures Twilio HTTP locally, and allows only user_smsitest_ clerk ids.",
  "Seed one synthetic member, enqueue one inbound message, and call the real cron worker. Replay the same MessageSid and confirm the win count does not increase.",
  "Generate one morning draft with TYLER_TEXT_OVERVIEW_ENABLED=true and an explicit audience of that synthetic id. Do not inject the walk, the pause, or memories into the packet.",
  "Cleanup is DROP DATABASE summitt_sms_itest after current_database and inet_server_addr both match this disposable target. Do not drop any other database.",
];

function refuse(url) {
  const parsed = new URL(url);
  if (parsed.hostname !== HOST || Number(parsed.port) !== PORT) {
    throw new Error("refusing non-disposable database target");
  }
  if (!parsed.pathname.endsWith(`/${DATABASE}`)) {
    throw new Error("refusing database other than the disposable acceptance database");
  }
}

if (!process.argv.includes("--check")) {
  console.log(steps.map((step, index) => `${index + 1}. ${step}`).join("\n"));
  process.exit(0);
}

const connectionString =
  process.env.SMS_ITEST_URL ?? `postgresql://${process.env.USER}@${HOST}:${PORT}/${DATABASE}`;
refuse(connectionString);

const pg = createRequire(
  "/Users/tylersummitt/.local/share/summitt-pkg1-pgclient/package.json"
)("pg");
const db = new pg.Client({ connectionString });
await db.connect();
const who = await db.query(
  "SELECT current_database() AS db, inet_server_addr()::text AS addr, inet_server_port() AS port"
);
if (
  who.rows[0].db !== DATABASE ||
  !String(who.rows[0].addr).startsWith(HOST) ||
  Number(who.rows[0].port) !== PORT
) {
  throw new Error("refusing connection identity");
}
const check = await db.query(
  "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'v2_commitment_event_type_chk'"
);
const allowsPause = String(check.rows[0]?.def ?? "").includes("goal_paused");
console.log(
  JSON.stringify({
    database: who.rows[0].db,
    address: who.rows[0].addr,
    pauseEventAllowed: allowsPause,
  })
);
await db.end();
if (!allowsPause) process.exit(1);

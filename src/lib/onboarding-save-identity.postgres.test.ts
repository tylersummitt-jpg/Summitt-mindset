import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PG_BIN = "/Applications/Postgres.app/Contents/Versions/17/bin";
const DATA_DIR = "/tmp/summitt-onboarding-pg";
const PORT = "55432";
const DB = "summitt_identity_sql_audit";

function psql(sql: string, database = DB): string {
  return execFileSync(
    join(PG_BIN, "psql"),
    ["-U", "postgres", "-h", "127.0.0.1", "-p", PORT, "-d", database, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
    { encoding: "utf8" }
  ).trim();
}

function psqlFile(path: string): void {
  execFileSync(
    join(PG_BIN, "psql"),
    ["-U", "postgres", "-h", "127.0.0.1", "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1", "-f", path],
    { encoding: "utf8" }
  );
}

function psqlAsync(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      join(PG_BIN, "psql"),
      ["-U", "postgres", "-h", "127.0.0.1", "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr || `psql exited ${code}`));
    });
  });
}

function extractFunction(sql: string, startMarker: string, endMarker: string): string {
  const start = sql.indexOf(startMarker);
  const end = sql.indexOf(endMarker);
  if (start < 0 || end < 0) {
    throw new Error(`missing ${startMarker}`);
  }
  return sql.slice(start, end + endMarker.length);
}

function saveIdentity(args: {
  clerk?: string;
  startKind?: "empty" | "existing";
  versionId?: string | null;
  preferred?: string;
  anchor: string;
  expectedPreferred?: string | null;
  expectedAnchor?: string | null;
  expectedUpdatedAt?: string | null;
  people?: string;
  expectedPeople?: string;
  replacePeople?: boolean;
}): string {
  const clerk = args.clerk ?? "user_identity_sql";
  const startKind = args.startKind ?? "empty";
  const preferred = args.preferred ?? "Alex";
  const expectedPreferred = args.expectedPreferred ? `'${args.expectedPreferred}'` : "NULL";
  const expectedAnchor = args.expectedAnchor ? `'${args.expectedAnchor}'` : "NULL";
  const people = args.people ?? "[]";
  const expectedPeople = args.expectedPeople ?? people;
  const replacePeople = args.replacePeople === true ? "true" : "false";
  return psql(`
    SELECT result || '|' || coalesce(version_id::text, '') || '|' || coalesce(identity_anchor_text, '') || '|' || replayed::text || '|' || approval_invalidated::text
    FROM public.sob_save_onboarding_identity(
      '${clerk}',
      '${startKind}',
      ${args.versionId ? `'${args.versionId}'::uuid` : "NULL::uuid"},
      ${expectedPreferred},
      ${expectedAnchor},
      ${args.expectedUpdatedAt ? `'${args.expectedUpdatedAt}'::timestamptz` : "NULL::timestamptz"},
      '[]'::jsonb,
      NULL,
      ${startKind === "existing" ? "'user_written'" : "NULL"},
      ${startKind === "existing" ? "false" : "NULL::boolean"},
      '${expectedPeople}'::jsonb,
      NULL,
      '${preferred}',
      '${args.anchor.replace(/'/g, "''")}',
      '[]'::jsonb,
      NULL,
      'user_written',
      false,
      80::smallint,
      '${people}'::jsonb,
      NULL,
      ${replacePeople}
    );
  `);
}

describe("unchanged sob_save_onboarding_identity PostgreSQL contract", () => {
  beforeAll(() => {
    try {
      execFileSync(join(PG_BIN, "pg_ctl"), ["-D", DATA_DIR, "status"], { encoding: "utf8" });
    } catch {
      execFileSync(
        join(PG_BIN, "pg_ctl"),
        ["-D", DATA_DIR, "-o", "-p 55432", "-l", "/tmp/summitt-onboarding-pg.log", "start"],
        { encoding: "utf8" }
      );
    }
    psql("DROP DATABASE IF EXISTS summitt_identity_sql_audit;", "postgres");
    psql("CREATE DATABASE summitt_identity_sql_audit;", "postgres");
    psql(`
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE TABLE public.user_profiles (
        clerk_user_id text PRIMARY KEY,
        preferred_name text NULL,
        identity_anchor_text text NULL,
        active_identity_version_id uuid NULL,
        identity_source text NULL,
        identity_last_confirmed_at timestamptz NULL,
        identity_refresh_due_at timestamptz NULL,
        identity_intake_completed_at timestamptz NULL,
        people_summary text NULL,
        responsibility text NULL
      );
      CREATE TABLE public.user_identity_version (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text NOT NULL,
        version_number integer NOT NULL,
        identity_anchor_text text NOT NULL,
        intake_origin text NOT NULL,
        ingredient_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
        other_text text NULL,
        use_mine_anyway boolean NOT NULL DEFAULT false,
        clarity_score smallint NULL,
        is_active boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.important_people (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text NOT NULL,
        display_name text NOT NULL,
        relationship_type text NOT NULL,
        source text NOT NULL DEFAULT 'onboarding',
        is_private boolean NOT NULL DEFAULT true,
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        removed_at timestamptz NULL
      );
      CREATE TABLE public.v2_commitment (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        clerk_user_id text NOT NULL,
        status text NOT NULL,
        title text NOT NULL,
        commitment_type text NOT NULL,
        behavior_statement text NOT NULL,
        cadence_kind text NOT NULL DEFAULT 'daily',
        source text NOT NULL,
        ended_at timestamptz NULL,
        member_deleted_at timestamptz NULL,
        accountability_phase text NULL
      );
      CREATE TABLE public.v2_commitment_intake (
        commitment_id uuid PRIMARY KEY REFERENCES public.v2_commitment (id),
        clerk_user_id text NOT NULL,
        selected_area_id text NOT NULL,
        selected_template_id text NULL,
        intake_origin text NOT NULL,
        use_mine_anyway boolean NOT NULL DEFAULT false,
        review_acknowledged_at timestamptz NULL,
        review_binding text NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.sob_onboarding_finish_acceptance (
        clerk_user_id text PRIMARY KEY,
        verified_at timestamptz NULL
      );
      CREATE TABLE public.account_deletion_requests (
        clerk_user_id text NOT NULL
      );
    `);
    const migration = readFileSync(
      join(process.cwd(), "supabase/migrations/20261218130000_sob_save_onboarding_identity_and_review.sql"),
      "utf8"
    );
    const deletionMigration = readFileSync(
      join(process.cwd(), "supabase/migrations/20261125150000_sms_tto_scheduled_generation.sql"),
      "utf8"
    );
    const extracted = [
      deletionMigration.slice(
        deletionMigration.indexOf("CREATE FUNCTION public.sms_account_deletion_member_blocked("),
        deletionMigration.indexOf("CREATE FUNCTION public.sms_tto_json_without_deleted_members(")
      ),
      `CREATE OR REPLACE FUNCTION public.v2_lock_member_goal_mutation(p_clerk_user_id text)
 RETURNS text
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
BEGIN
  IF v_clerk = '' THEN
    RETURN 'invalid_clerk';
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('v2_member_goal_mutation'),
    hashtext(v_clerk)
  );

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
  END IF;

  RETURN 'ok';
END;
$function$;`,
      extractFunction(
        migration,
        "CREATE FUNCTION public.sob_save_onboarding_identity(",
        "$sob_save_onboarding_identity$;"
      ),
      extractFunction(
        migration,
        "CREATE FUNCTION public.sob_onboarding_people_summary(",
        "$sob_onboarding_people_summary$;"
      ),
    ].join("\n");
    const extractedPath = "/tmp/summitt-identity-sql-audit.sql";
    writeFileSync(extractedPath, extracted);
    psqlFile(extractedPath);
    if (psql("SELECT count(*) FROM pg_proc WHERE proname = 'sob_save_onboarding_identity';") !== "1") {
      throw new Error("identity SQL function was not installed");
    }
  });

  afterAll(() => {
    try {
      psql("DROP DATABASE IF EXISTS summitt_identity_sql_audit;", "postgres");
    } catch {
      // Isolated audit database cleanup is best-effort.
    }
  });

  it("saves an empty start, replays identical content, and rejects a changed empty snapshot", () => {
    const first = saveIdentity({
      anchor: "I am becoming a steadier parent who follows through.",
      people: '[{"display_name":"Sam","relationship_type":"child"}]',
      expectedPeople: "[]",
      replacePeople: true,
    });
    expect(first.startsWith("ok|")).toBe(true);
    expect(first.endsWith("|false|false")).toBe(true);
    const versionId = first.split("|")[1];
    const created = psql(`
      SELECT created_at = updated_at
      FROM public.user_identity_version
      WHERE clerk_user_id = 'user_identity_sql' AND is_active = true;
    `);
    expect(created).toBe("t");
    expect(
      psql(`
        SELECT display_name FROM public.important_people
        WHERE clerk_user_id = 'user_identity_sql' AND is_active = true;
      `)
    ).toBe("Sam");

    const replay = saveIdentity({
      anchor: "I am becoming a steadier parent who follows through.",
      people: '[{"display_name":"Sam","relationship_type":"child"}]',
      expectedPeople: "[]",
      replacePeople: true,
    });
    expect(replay).toBe(`ok|${versionId}|I am becoming a steadier parent who follows through.|true|false`);
    expect(
      psql(`
        SELECT created_at = updated_at
        FROM public.user_identity_version
        WHERE id = '${versionId}';
      `)
    ).toBe("t");

    const stale = saveIdentity({
      anchor: "I am becoming a different parent who follows through.",
      people: '[{"display_name":"Sam","relationship_type":"child"}]',
      expectedPeople: "[]",
      replacePeople: true,
    });
    expect(stale.startsWith("stale|")).toBe(true);
    expect(
      psql(`
        SELECT identity_anchor_text
        FROM public.user_identity_version
        WHERE id = '${versionId}';
      `)
    ).toBe("I am becoming a steadier parent who follows through.");
  });

  it("lets a fresh existing snapshot edit identity and invalidates review", () => {
    const clerk = "user_identity_edit";
    const first = saveIdentity({
      clerk,
      anchor: "I am becoming a steadier parent who follows through.",
    });
    const versionId = first.split("|")[1];
    const updatedAt = psql(`
      SELECT updated_at FROM public.user_identity_version WHERE id = '${versionId}';
    `);
    psql(`
      INSERT INTO public.v2_commitment (
        id, clerk_user_id, status, title, commitment_type, behavior_statement, source, accountability_phase
      ) VALUES (
        '33333333-3333-4333-8333-333333333333',
        '${clerk}',
        'proposed',
        'Be present',
        'accountability',
        'I will put my phone away.',
        'onboarding_v2',
        'active_accountability'
      );
      INSERT INTO public.v2_commitment_intake (
        commitment_id, clerk_user_id, selected_area_id, intake_origin, review_acknowledged_at, review_binding
      ) VALUES (
        '33333333-3333-4333-8333-333333333333',
        '${clerk}',
        'parenting',
        'user_written',
        now(),
        'bound'
      );
    `);
    const edited = saveIdentity({
      clerk,
      startKind: "existing",
      versionId,
      expectedPreferred: "Alex",
      expectedAnchor: "I am becoming a steadier parent who follows through.",
      expectedUpdatedAt: updatedAt,
      anchor: "I am becoming a calmer parent who follows through.",
    });
    expect(edited.startsWith(`ok|${versionId}|I am becoming a calmer parent who follows through.|false|true`)).toBe(
      true
    );
    expect(
      psql(`
        SELECT review_acknowledged_at IS NULL AND review_binding IS NULL
        FROM public.v2_commitment_intake
        WHERE clerk_user_id = '${clerk}';
      `)
    ).toBe("t");

    const concurrent = saveIdentity({
      clerk,
      startKind: "existing",
      versionId,
      expectedPreferred: "Alex",
      expectedAnchor: "I am becoming a steadier parent who follows through.",
      expectedUpdatedAt: updatedAt,
      anchor: "I am becoming an older snapshot parent.",
    });
    expect(concurrent.startsWith("stale|")).toBe(true);
    expect(
      psql(`
        SELECT identity_anchor_text
        FROM public.user_identity_version
        WHERE id = '${versionId}';
      `)
    ).toBe("I am becoming a calmer parent who follows through.");
  });

  it("blocks identical replay after account deletion begins", () => {
    const clerk = "user_identity_deleted";
    const first = saveIdentity({
      clerk,
      anchor: "I am becoming a steadier parent who follows through.",
    });
    expect(first.startsWith("ok|")).toBe(true);
    psql(`
      INSERT INTO public.account_deletion_requests (clerk_user_id)
      VALUES ('${clerk}');
    `);
    const replay = saveIdentity({
      clerk,
      anchor: "I am becoming a steadier parent who follows through.",
    });
    expect(replay.startsWith("account_deletion_blocked|")).toBe(true);
    expect(
      psql(`
        SELECT count(*) FROM public.user_identity_version
        WHERE clerk_user_id = '${clerk}';
      `)
    ).toBe("1");
  });

  it("rejects an unsafe profile and version mismatch without writing", () => {
    const clerk = "user_identity_unsafe";
    const first = saveIdentity({
      clerk,
      anchor: "I am becoming a steadier parent who follows through.",
    });
    const versionId = first.split("|")[1];
    psql(`
      UPDATE public.user_profiles
      SET identity_anchor_text = 'A mismatched profile identity that should be unsafe.'
      WHERE clerk_user_id = '${clerk}';
    `);
    const unsafe = saveIdentity({
      clerk,
      startKind: "existing",
      versionId,
      expectedPreferred: "Alex",
      expectedAnchor: "I am becoming a steadier parent who follows through.",
      expectedUpdatedAt: psql(`
        SELECT updated_at FROM public.user_identity_version WHERE id = '${versionId}';
      `),
      anchor: "I am becoming a calmer parent who follows through.",
    });
    expect(unsafe.startsWith("unsafe|")).toBe(true);
    expect(
      psql(`
        SELECT identity_anchor_text
        FROM public.user_identity_version
        WHERE id = '${versionId}';
      `)
    ).toBe("I am becoming a steadier parent who follows through.");
  });

  it("canonicalizes Unicode whitespace and stores supplementary characters", () => {
    const clerk = "user_identity_unicode";
    const submitted = "I am becoming\u00A0a steadier 😀 parent.";
    const canonical = "I am becoming a steadier 😀 parent.";
    const saved = saveIdentity({ clerk, anchor: submitted });
    expect(saved).toContain(`|${canonical}|`);
    expect(
      psql(`
        SELECT identity_anchor_text || '|' || char_length(identity_anchor_text)
        FROM public.user_identity_version
        WHERE clerk_user_id = '${clerk}' AND is_active = true;
      `)
    ).toBe(`${canonical}|${[...canonical].length}`);
  });

  it("accepts 220 canonical characters and does not itself enforce the application 220 limit", () => {
    const clerk220 = "user_identity_220";
    const accepted = `I am becoming ${"a".repeat(206)}`;
    expect(accepted.length).toBe(220);
    const saved = saveIdentity({ clerk: clerk220, anchor: accepted });
    expect(saved.startsWith("ok|")).toBe(true);
    expect(saved).toContain(`|${accepted}|`);

    const clerk221 = "user_identity_221";
    const overLimit = `I am becoming ${"a".repeat(207)}`;
    expect(overLimit.length).toBe(221);
    const sqlAcceptedOverLimit = saveIdentity({ clerk: clerk221, anchor: overLimit });
    expect(sqlAcceptedOverLimit.startsWith("ok|")).toBe(true);
    expect(
      psql(`
        SELECT char_length(identity_anchor_text)
        FROM public.user_identity_version
        WHERE clerk_user_id = '${clerk221}' AND is_active = true;
      `)
    ).toBe("221");
  });

  it("serializes concurrent identical saves through the real member lock", async () => {
    const clerk = "user_identity_concurrent";
    const sql = `
      SELECT result || '|' || coalesce(version_id::text, '') || '|' || coalesce(identity_anchor_text, '') || '|' || replayed::text || '|' || approval_invalidated::text
      FROM public.sob_save_onboarding_identity(
        '${clerk}',
        'empty',
        NULL::uuid,
        NULL,
        NULL,
        NULL::timestamptz,
        '[]'::jsonb,
        NULL,
        NULL,
        NULL::boolean,
        '[]'::jsonb,
        NULL,
        'Alex',
        'I am becoming a steadier parent who follows through.',
        '[]'::jsonb,
        NULL,
        'user_written',
        false,
        80::smallint,
        '[]'::jsonb,
        NULL,
        false
      );
    `;
    const [first, second] = await Promise.all([psqlAsync(sql), psqlAsync(sql)]);
    const results = [first, second];
    expect(results.filter((row) => row.endsWith("|false|false")).length).toBe(1);
    expect(results.filter((row) => row.endsWith("|true|false")).length).toBe(1);
    expect(
      psql(`
        SELECT count(*) FROM public.user_identity_version
        WHERE clerk_user_id = '${clerk}';
      `)
    ).toBe("1");
  });
});

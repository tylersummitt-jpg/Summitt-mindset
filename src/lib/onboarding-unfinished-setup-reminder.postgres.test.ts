import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PG_BIN = "/Applications/Postgres.app/Contents/Versions/17/bin";
const DATA_DIR = "/tmp/summitt-onboarding-pg";
const PORT = "55432";
const DB = "summitt_onboarding_audit";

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

function claim(args: {
  subscription: string;
  clerk?: string;
  intent?: string;
  key?: string;
  now?: string;
  expires?: string;
  maxAttempts?: number | null;
}): string {
  const clerk = args.clerk ?? "user_1";
  const intent = args.intent ?? "11111111-1111-4111-8111-111111111111";
  const key = args.key ?? `unfinished-setup-reminder:${args.subscription}`;
  const now = args.now ?? "2026-12-22T00:00:00Z";
  const expires = args.expires ?? "2026-12-22T00:10:00Z";
  const maxAttempts = args.maxAttempts === null ? "NULL" : String(args.maxAttempts ?? 3);
  return psql(`
    SELECT result || '|' || status || '|' || attempt_count
    FROM public.claim_unfinished_setup_reminder(
      '${args.subscription}',
      '${clerk}',
      '${intent}',
      '${key}',
      '${now}',
      '${expires}',
      ${maxAttempts}
    );
  `);
}

describe("unfinished setup reminder PostgreSQL claim", () => {
  beforeAll(() => {
    execFileSync(join(PG_BIN, "pg_ctl"), ["-D", DATA_DIR, "status"], { encoding: "utf8" });
    psql("DROP DATABASE IF EXISTS summitt_onboarding_audit;", "postgres");
    psql("CREATE DATABASE summitt_onboarding_audit;", "postgres");
    psql(`
      DO $$ BEGIN
        CREATE ROLE anon NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;
      DO $$ BEGIN
        CREATE ROLE authenticated NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;
      DO $$ BEGIN
        CREATE ROLE service_role NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;
      ALTER ROLE service_role BYPASSRLS;
      GRANT USAGE ON SCHEMA public TO service_role, anon, authenticated;
      CREATE TABLE public.checkout_browser_intents (
        id uuid PRIMARY KEY,
        livemode boolean NOT NULL DEFAULT true,
        clerk_user_id text NULL,
        email text NULL,
        stripe_customer_id text NULL,
        stripe_subscription_id text NULL,
        stripe_trial_confirmed_at timestamptz NULL,
        stripe_trial_end_at timestamptz NULL,
        stripe_hold_cancel_at timestamptz NULL,
        hold_confirmed_at timestamptz NULL,
        hold_released_at timestamptz NULL,
        session_started_at timestamptz NULL,
        stripe_checkout_session_id text NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      GRANT SELECT ON TABLE public.checkout_browser_intents TO service_role;
    `);
    psqlFile(join(process.cwd(), "supabase/migrations/20261127180000_onboarding_journey_diagnostics.sql"));
    psql(`
      INSERT INTO public.onboarding_journey_diagnostics (
        clerk_user_id, step, outcome, error_code, journey_id, attempt_id,
        client_shell, device_class, browser_family, source, idempotency_key
      ) VALUES (
        'user_old', 'identity', 'step_reached', 'none', 'j1', 'a1',
        'browser', 'phone', 'safari', 'server', 'old-key'
      );
    `);
    psqlFile(
      join(
        process.cwd(),
        "supabase/migrations/20261221204200_onboarding_diagnostics_and_unfinished_setup_reminders.sql"
      )
    );
  }, 60_000);

  afterAll(() => {
    try {
      psql("DROP DATABASE IF EXISTS summitt_onboarding_audit;", "postgres");
    } catch {
      // The cluster is local and temporary. A failed drop is reported by the next run.
    }
  });

  it("keeps old diagnostic vocabulary valid and accepts the new vocabulary", () => {
    expect(psql("SELECT outcome FROM public.onboarding_journey_diagnostics WHERE idempotency_key = 'old-key';")).toBe(
      "step_reached"
    );
    psql(`
      INSERT INTO public.onboarding_journey_diagnostics (
        clerk_user_id, step, outcome, error_code, journey_id, attempt_id,
        client_shell, device_class, browser_family, platform_family, in_app_host,
        source, idempotency_key
      ) VALUES (
        'user_new', 'review', 'acknowledgment_succeeded', 'none', 'j2', 'a2',
        'browser', 'desktop', 'chrome', 'mac', 'none', 'server', 'new-key'
      );
    `);
    expect(psql("SELECT outcome FROM public.onboarding_journey_diagnostics WHERE idempotency_key = 'new-key';")).toBe(
      "acknowledgment_succeeded"
    );
  });

  it("claims a clean insert and rejects a concurrent second claim", () => {
    expect(claim({ subscription: "sub_clean" })).toBe("claimed|claimed|1");
    expect(claim({ subscription: "sub_clean" })).toBe("busy|claimed|1");
  });

  it("serializes concurrent initial claims so only one caller is claimed", async () => {
    const { spawn } = await import("node:child_process");
    const script = `
      SELECT result FROM public.claim_unfinished_setup_reminder(
        'sub_race', 'user_1', '11111111-1111-4111-8111-111111111111',
        'unfinished-setup-reminder:sub_race',
        '2026-12-22T00:00:00Z', '2026-12-22T00:10:00Z', 3
      );
    `;
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          join(PG_BIN, "psql"),
          ["-U", "postgres", "-h", "127.0.0.1", "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", script],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(`psql exited ${code}: ${err}`));
        });
      });
    const results = await Promise.all([run(), run()]);
    expect(results.filter((row) => row === "claimed").length).toBe(1);
    expect(results.filter((row) => row === "busy").length).toBe(1);
  });

  it("marks a stale claim uncertain and does not reclaim it", () => {
    expect(claim({ subscription: "sub_stale" })).toBe("claimed|claimed|1");
    expect(
      claim({
        subscription: "sub_stale",
        now: "2026-12-22T00:11:00Z",
        expires: "2026-12-22T00:21:00Z",
      })
    ).toBe("stale_uncertain|uncertain|1");
    expect(
      claim({
        subscription: "sub_stale",
        now: "2026-12-22T00:12:00Z",
        expires: "2026-12-22T00:22:00Z",
      })
    ).toBe("terminal|uncertain|1");
  });

  it("retries a failed row and refuses exhausted, terminal, skipped, and binding conflicts", () => {
    expect(claim({ subscription: "sub_retry" })).toBe("claimed|claimed|1");
    psql(`
      UPDATE public.onboarding_unfinished_setup_reminders
      SET status = 'failed', next_attempt_at = '2026-12-22T00:00:00Z'
      WHERE stripe_subscription_id = 'sub_retry';
    `);
    expect(claim({ subscription: "sub_retry" })).toBe("claimed|claimed|2");
    psql(`
      UPDATE public.onboarding_unfinished_setup_reminders
      SET status = 'failed', next_attempt_at = '2026-12-22T00:00:00Z'
      WHERE stripe_subscription_id = 'sub_retry';
    `);
    expect(claim({ subscription: "sub_retry", now: "2026-12-22T00:01:00Z", expires: "2026-12-22T00:11:00Z" })).toBe(
      "claimed|claimed|3"
    );
    psql(`
      UPDATE public.onboarding_unfinished_setup_reminders
      SET status = 'failed', attempt_count = 3, next_attempt_at = '2026-12-22T00:00:00Z'
      WHERE stripe_subscription_id = 'sub_retry';
    `);
    expect(claim({ subscription: "sub_retry" })).toBe("terminal|failed|3");

    expect(claim({ subscription: "sub_accepted" })).toBe("claimed|claimed|1");
    psql(`UPDATE public.onboarding_unfinished_setup_reminders SET status = 'accepted' WHERE stripe_subscription_id = 'sub_accepted';`);
    expect(claim({ subscription: "sub_accepted" })).toBe("terminal|accepted|1");

    expect(claim({ subscription: "sub_uncertain" })).toBe("claimed|claimed|1");
    psql(`UPDATE public.onboarding_unfinished_setup_reminders SET status = 'uncertain' WHERE stripe_subscription_id = 'sub_uncertain';`);
    expect(claim({ subscription: "sub_uncertain" })).toBe("terminal|uncertain|1");

    expect(claim({ subscription: "sub_skipped" })).toBe("claimed|claimed|1");
    psql(`UPDATE public.onboarding_unfinished_setup_reminders SET status = 'skipped' WHERE stripe_subscription_id = 'sub_skipped';`);
    expect(claim({ subscription: "sub_skipped" })).toBe("terminal|skipped|1");

    expect(claim({ subscription: "sub_bind" })).toBe("claimed|claimed|1");
    expect(claim({ subscription: "sub_bind", clerk: "user_other" })).toBe("binding_conflict|claimed|1");
  });

  it("rejects malformed claims and protects finalization to a claimed row", () => {
    expect(claim({ subscription: "sub_bad", maxAttempts: null })).toBe("rejected|rejected|0");
    expect(
      claim({
        subscription: "sub_bad_time",
        now: "2026-12-22T00:10:00Z",
        expires: "2026-12-22T00:00:00Z",
      })
    ).toBe("rejected|rejected|0");
    expect(claim({ subscription: "sub_final" })).toBe("claimed|claimed|1");
    psql(`
      UPDATE public.onboarding_unfinished_setup_reminders
      SET status = 'accepted'
      WHERE stripe_subscription_id = 'sub_final' AND status = 'claimed';
    `);
    expect(
      psql(`
        UPDATE public.onboarding_unfinished_setup_reminders
        SET status = 'failed'
        WHERE stripe_subscription_id = 'sub_final' AND status = 'claimed';
        SELECT status FROM public.onboarding_unfinished_setup_reminders WHERE stripe_subscription_id = 'sub_final';
      `)
    ).toContain("accepted");
  });

  it("denies anon and authenticated access and grants service_role", () => {
    expect(
      psql(`
        SELECT has_table_privilege('anon', 'public.onboarding_unfinished_setup_reminders', 'SELECT')
          OR has_table_privilege('authenticated', 'public.onboarding_unfinished_setup_reminders', 'SELECT');
      `)
    ).toBe("f");
    expect(
      psql(`
        SELECT has_table_privilege('service_role', 'public.onboarding_unfinished_setup_reminders', 'SELECT')
          AND has_table_privilege('service_role', 'public.onboarding_unfinished_setup_reminders', 'INSERT')
          AND has_table_privilege('service_role', 'public.onboarding_unfinished_setup_reminders', 'UPDATE')
          AND has_table_privilege('service_role', 'public.onboarding_unfinished_setup_reminders', 'DELETE');
      `)
    ).toBe("t");
    expect(
      psql(`
        SELECT has_function_privilege('anon', 'public.claim_unfinished_setup_reminder(text,text,uuid,text,timestamptz,timestamptz,integer)', 'EXECUTE')
          OR has_function_privilege('authenticated', 'public.claim_unfinished_setup_reminder(text,text,uuid,text,timestamptz,timestamptz,integer)', 'EXECUTE');
      `)
    ).toBe("f");
    expect(
      psql(`
        SELECT has_function_privilege('service_role', 'public.claim_unfinished_setup_reminder(text,text,uuid,text,timestamptz,timestamptz,integer)', 'EXECUTE');
      `)
    ).toBe("t");
  });

  it("lets service_role delete a reminder row and blocks anon and authenticated with SET ROLE", () => {
    expect(claim({ subscription: "sub_delete" })).toBe("claimed|claimed|1");
    psql(`
      SET ROLE service_role;
      DELETE FROM public.onboarding_unfinished_setup_reminders WHERE stripe_subscription_id = 'sub_delete';
    `);
    expect(psql("SELECT count(*) FROM public.onboarding_unfinished_setup_reminders WHERE stripe_subscription_id = 'sub_delete';")).toBe(
      "0"
    );
    expect(() =>
      psql(`
        SET ROLE anon;
        SELECT count(*) FROM public.onboarding_unfinished_setup_reminders;
      `)
    ).toThrow();
    expect(() =>
      psql(`
        SET ROLE authenticated;
        DELETE FROM public.onboarding_unfinished_setup_reminders;
      `)
    ).toThrow();
  });

  it("serializes concurrent retry claims so only one caller is claimed", async () => {
    expect(claim({ subscription: "sub_retry_race" })).toBe("claimed|claimed|1");
    psql(`
      UPDATE public.onboarding_unfinished_setup_reminders
      SET status = 'failed', next_attempt_at = '2026-12-22T00:00:00Z'
      WHERE stripe_subscription_id = 'sub_retry_race';
    `);
    const { spawn } = await import("node:child_process");
    const script = `
      SELECT result FROM public.claim_unfinished_setup_reminder(
        'sub_retry_race', 'user_1', '11111111-1111-4111-8111-111111111111',
        'unfinished-setup-reminder:sub_retry_race',
        '2026-12-22T00:00:00Z', '2026-12-22T00:10:00Z', 3
      );
    `;
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          join(PG_BIN, "psql"),
          ["-U", "postgres", "-h", "127.0.0.1", "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", script],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(`psql exited ${code}: ${err}`));
        });
      });
    const results = await Promise.all([run(), run()]);
    expect(results.filter((row) => row === "claimed").length).toBe(1);
    expect(results.filter((row) => row === "busy").length).toBe(1);
  });

  it("lets a bound return supersede unbound context and refuses the reverse overwrite", () => {
    psql(`
      INSERT INTO public.checkout_browser_intents (id, livemode, stripe_checkout_session_id)
      VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true, 'cs_ctx')
      ON CONFLICT (id) DO NOTHING;
    `);
    psql(`
      UPDATE public.checkout_browser_intents
      SET return_platform_family = 'iphone', return_browser_family = 'safari',
          return_client_shell = 'in_app_browser', return_in_app_host = 'instagram',
          return_context_bound = false
      WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND return_platform_family IS NULL
        AND (return_context_bound IS NULL OR return_context_bound = false);
    `);
    psql(`
      UPDATE public.checkout_browser_intents
      SET return_platform_family = 'mac', return_browser_family = 'chrome',
          return_client_shell = 'browser', return_in_app_host = 'none',
          return_context_bound = true
      WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND (return_context_bound IS NULL OR return_context_bound = false);
    `);
    expect(
      psql("SELECT return_platform_family || '|' || return_context_bound::text FROM public.checkout_browser_intents WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';")
    ).toBe("mac|true");
    psql(`
      UPDATE public.checkout_browser_intents
      SET return_platform_family = 'iphone', return_context_bound = false
      WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND return_platform_family IS NULL
        AND (return_context_bound IS NULL OR return_context_bound = false);
    `);
    expect(
      psql("SELECT return_platform_family || '|' || return_context_bound::text FROM public.checkout_browser_intents WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';")
    ).toBe("mac|true");

    psql(`
      INSERT INTO public.checkout_browser_intents (id, livemode, stripe_checkout_session_id)
      VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', true, 'cs_ctx_bound_first');
    `);
    psql(`
      UPDATE public.checkout_browser_intents
      SET return_platform_family = 'mac', return_browser_family = 'chrome',
          return_client_shell = 'browser', return_in_app_host = 'none',
          return_context_bound = true
      WHERE id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
        AND (return_context_bound IS NULL OR return_context_bound = false);
    `);
    psql(`
      UPDATE public.checkout_browser_intents
      SET return_platform_family = 'iphone', return_browser_family = 'safari',
          return_client_shell = 'in_app_browser', return_in_app_host = 'instagram',
          return_context_bound = false
      WHERE id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
        AND return_platform_family IS NULL
        AND (return_context_bound IS NULL OR return_context_bound = false);
    `);
    expect(
      psql("SELECT return_platform_family || '|' || return_context_bound::text FROM public.checkout_browser_intents WHERE id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';")
    ).toBe("mac|true");
  });

  it("keeps trusted bound context when bound and unbound updates race in either order", async () => {
    const { spawn } = await import("node:child_process");
    const run = (sql: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          join(PG_BIN, "psql"),
          ["-U", "postgres", "-h", "127.0.0.1", "-p", PORT, "-d", DB, "-v", "ON_ERROR_STOP=1", "-c", sql],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
        let err = "";
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`psql exited ${code}: ${err}`));
        });
      });
    const unboundSql = (id: string) => `
      UPDATE public.checkout_browser_intents
      SET return_platform_family = 'iphone', return_browser_family = 'safari',
          return_client_shell = 'in_app_browser', return_in_app_host = 'instagram',
          return_context_bound = false
      WHERE id = '${id}'
        AND return_platform_family IS NULL
        AND (return_context_bound IS NULL OR return_context_bound = false);
    `;
    const boundSql = (id: string) => `
      UPDATE public.checkout_browser_intents
      SET return_platform_family = 'mac', return_browser_family = 'chrome',
          return_client_shell = 'browser', return_in_app_host = 'none',
          return_context_bound = true
      WHERE id = '${id}'
        AND (return_context_bound IS NULL OR return_context_bound = false);
    `;

    psql(`
      INSERT INTO public.checkout_browser_intents (id, livemode, stripe_checkout_session_id)
      VALUES
        ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', true, 'cs_race_unbound_first'),
        ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', true, 'cs_race_bound_first');
    `);
    await Promise.all([
      run(unboundSql("dddddddd-dddd-4ddd-8ddd-dddddddddddd")),
      run(boundSql("dddddddd-dddd-4ddd-8ddd-dddddddddddd")),
    ]);
    expect(
      psql("SELECT return_platform_family || '|' || return_context_bound::text FROM public.checkout_browser_intents WHERE id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';")
    ).toBe("mac|true");
    await Promise.all([
      run(boundSql("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")),
      run(unboundSql("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")),
    ]);
    expect(
      psql("SELECT return_platform_family || '|' || return_context_bound::text FROM public.checkout_browser_intents WHERE id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';")
    ).toBe("mac|true");
  });

  it("selects a later due candidate after more than 600 terminal rows and defers unreadable work", () => {
    psql(`
      INSERT INTO public.checkout_browser_intents (
        id, livemode, clerk_user_id, stripe_subscription_id, stripe_trial_confirmed_at
      )
      SELECT
        ('00000000-0000-4000-8000-' || lpad(gs::text, 12, '0'))::uuid,
        true,
        'user_term_' || gs,
        'sub_term_' || gs,
        '2026-12-21T21:00:00Z'
      FROM generate_series(1, 601) AS gs;
    `);
    psql(`
      INSERT INTO public.onboarding_unfinished_setup_reminders (
        stripe_subscription_id, clerk_user_id, checkout_intent_id, status, idempotency_key, attempt_count
      )
      SELECT
        'sub_term_' || gs,
        'user_term_' || gs,
        ('00000000-0000-4000-8000-' || lpad(gs::text, 12, '0'))::uuid,
        'accepted',
        'unfinished-setup-reminder:sub_term_' || gs,
        1
      FROM generate_series(1, 601) AS gs;
    `);
    psql(`
      INSERT INTO public.checkout_browser_intents (
        id, livemode, clerk_user_id, stripe_subscription_id, stripe_trial_confirmed_at
      ) VALUES (
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', true, 'user_later', 'sub_later', '2026-12-21T21:40:00Z'
      );
    `);
    expect(
      psql(`
        SELECT stripe_subscription_id
        FROM public.select_unfinished_setup_reminder_candidates(
          '2026-12-22T00:00:00Z', '2026-12-21T20:42:00Z', '2026-12-21T22:00:00Z', 40
        );
      `)
    ).toBe("sub_later");
    expect(
      psql(`
        SELECT public.defer_unfinished_setup_reminder(
          'sub_later', 'user_later', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          'unfinished-setup-reminder:sub_later',
          '2026-12-22T00:00:00Z', '2026-12-22T00:15:00Z', 'eligibility_unreadable'
        );
      `)
    ).toBe("deferred");
    expect(
      psql(`
        SELECT count(*) FROM public.select_unfinished_setup_reminder_candidates(
          '2026-12-22T00:00:00Z', '2026-12-21T20:42:00Z', '2026-12-21T22:00:00Z', 40
        );
      `)
    ).toBe("0");
    expect(psql("SELECT attempt_count FROM public.onboarding_unfinished_setup_reminders WHERE stripe_subscription_id = 'sub_later';")).toBe(
      "0"
    );
    expect(() =>
      psql(`
        SET ROLE anon;
        SELECT stripe_subscription_id
        FROM public.select_unfinished_setup_reminder_candidates(
          '2026-12-22T00:00:00Z', '2026-12-21T20:42:00Z', '2026-12-21T22:00:00Z', 40
        );
      `)
    ).toThrow();
    expect(
      psql(`
        SET ROLE service_role;
        SELECT count(*) FROM public.select_unfinished_setup_reminder_candidates(
          '2026-12-22T00:16:00Z', '2026-12-21T20:42:00Z', '2026-12-21T22:00:00Z', 40
        );
      `)
        .split("\n")
        .at(-1)
    ).toBe("1");
  });
});

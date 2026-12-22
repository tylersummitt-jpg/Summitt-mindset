import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => {
  const intents: Row[] = [];
  const ledger = new Map<string, Row>();
  const receipts = new Map<string, Row>();
  let sendCalls = 0;
  let sendImpl: () => Promise<{ data?: { id?: string } | null; error?: { name?: string } | null }> = async () => ({
    data: { id: "msg_1" },
    error: null,
  });
  let subscription: Row = {};
  let customer: Row = {};
  let metadata: Record<string, unknown> = {};
  let setupStatus = "needs_identity";
  let deletion: "allowed" | "blocked_due_to_deletion" | "lookup_failed" = "allowed";
  const suppressions = new Set<string>();
  let suppressionError = false;
  const unreadableUsers = new Set<string>();

  function from(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    let updatePatch: Row | null = null;
    const builder: Record<string, unknown> = {
      select() {
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      not(column: string, operator: string, value: unknown) {
        if (operator === "is" && value === null) filters.push((row) => row[column] != null);
        return builder;
      },
      gte(column: string, value: unknown) {
        filters.push((row) => String(row[column] ?? "") >= String(value ?? ""));
        return builder;
      },
      lte(column: string, value: unknown) {
        filters.push((row) => String(row[column] ?? "") <= String(value ?? ""));
        return builder;
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return finish();
      },
      range(fromIndex: number, toIndex: number) {
        const finished = finish();
        return finished.then((result) => {
          if (!result || typeof result !== "object" || !("data" in result) || !Array.isArray(result.data)) {
            return result;
          }
          const rows = [...result.data].sort((a, b) =>
            String((a as Row).stripe_trial_confirmed_at ?? "").localeCompare(
              String((b as Row).stripe_trial_confirmed_at ?? "")
            )
          );
          return { ...result, data: rows.slice(fromIndex, toIndex + 1) };
        });
      },
      maybeSingle() {
        if (table === "recovery_suppressions") {
          if (suppressionError) return Promise.resolve({ data: null, error: { message: "down" } });
          const matched = [...suppressions]
            .filter((email) => filters.every((filter) => filter({ email_normalized: email })))
            .map((email) => ({ email_normalized: email }));
          return Promise.resolve({ data: matched[0] ?? null, error: null });
        }
        const rows = receiptsFor();
        return Promise.resolve({ data: rows[0] ?? null, error: null });
      },
      update(patch: Row) {
        updatePatch = patch;
        return builder;
      },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        return finish().then(resolve, reject);
      },
    };

    function receiptsFor() {
      const id = filters.length ? undefined : undefined;
      void id;
      return [...receipts.values()].filter((row) => filters.every((filter) => filter(row)));
    }

    function finish() {
      if (table === "checkout_browser_intents") {
        return Promise.resolve({
          data: intents.filter((row) => filters.every((filter) => filter(row))),
          error: null,
        });
      }
      if (table === "onboarding_unfinished_setup_reminders") {
        if (updatePatch) {
          const updated: Row[] = [];
          for (const row of ledger.values()) {
            if (filters.every((filter) => filter(row))) {
              Object.assign(row, updatePatch);
              updated.push(row);
            }
          }
          return Promise.resolve({ data: updated, error: null });
        }
        return Promise.resolve({
          data: [...ledger.values()].filter((row) => filters.every((filter) => filter(row))),
          error: null,
        });
      }
      if (table === "sob_onboarding_finish_acceptance") {
        return Promise.resolve({ data: receiptsFor(), error: null });
      }
      if (table === "recovery_suppressions") {
        if (suppressionError) return Promise.resolve({ data: null, error: { message: "down" } });
        const emailFilter = filters;
        const matched = [...suppressions]
          .filter((email) => emailFilter.every((filter) => filter({ email_normalized: email })))
          .map((email) => ({ email_normalized: email }));
        return Promise.resolve({ data: matched, error: null });
      }
      return Promise.resolve({ data: null, error: { message: `unexpected ${table}` } });
    }

    return builder;
  }

  function ledgerStillDue(row: Row | undefined, nowMs: number): boolean {
    if (!row) return true;
    const status = String(row.status ?? "");
    if (status === "accepted" || status === "uncertain" || status === "skipped") return false;
    if (status === "claimed") {
      const expires = Date.parse(String(row.claim_expires_at ?? ""));
      return !Number.isFinite(expires) || expires <= nowMs;
    }
    if (status === "failed") {
      if (Number(row.attempt_count ?? 0) >= 3) return false;
      const next = row.next_attempt_at == null ? null : Date.parse(String(row.next_attempt_at));
      return next == null || next <= nowMs;
    }
    return true;
  }

  async function rpc(name: string, args: Record<string, unknown>) {
    if (name === "select_unfinished_setup_reminder_candidates") {
      const nowMs = Date.parse(String(args.p_now));
      const oldest = String(args.p_oldest);
      const newest = String(args.p_newest);
      const limit = Number(args.p_limit);
      const rows = intents
        .filter((row) => {
          if (row.livemode !== true) return false;
          if (typeof row.clerk_user_id !== "string" || typeof row.stripe_subscription_id !== "string") return false;
          const confirmed = String(row.stripe_trial_confirmed_at ?? "");
          if (confirmed < oldest || confirmed > newest) return false;
          return ledgerStillDue(ledger.get(String(row.stripe_subscription_id)), nowMs);
        })
        .sort((a, b) => {
          const byTime = String(a.stripe_trial_confirmed_at ?? "").localeCompare(String(b.stripe_trial_confirmed_at ?? ""));
          return byTime !== 0 ? byTime : String(a.id ?? "").localeCompare(String(b.id ?? ""));
        })
        .slice(0, limit);
      return { data: rows, error: null };
    }
    if (name === "defer_unfinished_setup_reminder") {
      const id = String(args.p_stripe_subscription_id);
      const existing = ledger.get(id);
      if (!existing) {
        ledger.set(id, {
          stripe_subscription_id: id,
          clerk_user_id: args.p_clerk_user_id,
          checkout_intent_id: args.p_checkout_intent_id,
          status: "failed",
          idempotency_key: args.p_idempotency_key,
          attempt_count: 0,
          next_attempt_at: args.p_next_attempt_at,
          last_error_code: args.p_error_code,
        });
        return { data: "deferred", error: null };
      }
      if (existing.status === "failed" && Number(existing.attempt_count) < 3) {
        existing.next_attempt_at = args.p_next_attempt_at;
        existing.last_error_code = args.p_error_code;
        return { data: "deferred", error: null };
      }
      return { data: "unchanged", error: null };
    }
    const id = String(args.p_stripe_subscription_id);
    const existing = ledger.get(id);
    if (!existing) {
      ledger.set(id, {
        stripe_subscription_id: id,
        clerk_user_id: args.p_clerk_user_id,
        checkout_intent_id: args.p_checkout_intent_id,
        status: "claimed",
        idempotency_key: args.p_idempotency_key,
        attempt_count: 1,
        claim_expires_at: args.p_claim_expires_at,
        next_attempt_at: null,
      });
      return { data: [{ result: "claimed", attempt_count: 1, idempotency_key: args.p_idempotency_key }], error: null };
    }
    if (existing.status === "accepted" || existing.status === "uncertain" || existing.status === "skipped") {
      return { data: [{ result: "terminal", attempt_count: existing.attempt_count, idempotency_key: existing.idempotency_key }], error: null };
    }
    if (existing.status === "claimed") {
      const expires = Date.parse(String(existing.claim_expires_at ?? ""));
      if (Number.isFinite(expires) && expires > Date.parse(String(args.p_now))) {
        return { data: [{ result: "busy", attempt_count: existing.attempt_count, idempotency_key: existing.idempotency_key }], error: null };
      }
      existing.status = "uncertain";
      existing.last_error_code = "stale_claim";
      return { data: [{ result: "stale_uncertain", attempt_count: existing.attempt_count, idempotency_key: existing.idempotency_key }], error: null };
    }
    if (existing.status === "failed" && Number(existing.attempt_count) < 3) {
      existing.status = "claimed";
      existing.attempt_count = Number(existing.attempt_count) + 1;
      existing.claim_expires_at = args.p_claim_expires_at;
      return {
        data: [{ result: "claimed", attempt_count: existing.attempt_count, idempotency_key: existing.idempotency_key }],
        error: null,
      };
    }
    return { data: [{ result: "terminal", attempt_count: existing.attempt_count, idempotency_key: existing.idempotency_key }], error: null };
  }

  return {
    intents,
    ledger,
    receipts,
    from,
    rpc,
    get sendCalls() {
      return sendCalls;
    },
    set sendCalls(value: number) {
      sendCalls = value;
    },
    get sendImpl() {
      return sendImpl;
    },
    set sendImpl(value: typeof sendImpl) {
      sendImpl = value;
    },
    get subscription() {
      return subscription;
    },
    set subscription(value: Row) {
      subscription = value;
    },
    get customer() {
      return customer;
    },
    set customer(value: Row) {
      customer = value;
    },
    get metadata() {
      return metadata;
    },
    set metadata(value: Record<string, unknown>) {
      metadata = value;
    },
    get setupStatus() {
      return setupStatus;
    },
    set setupStatus(value: string) {
      setupStatus = value;
    },
    get deletion() {
      return deletion;
    },
    set deletion(value: typeof deletion) {
      deletion = value;
    },
    suppressions,
    unreadableUsers,
    get suppressionError() {
      return suppressionError;
    },
    set suppressionError(value: boolean) {
      suppressionError = value;
    },
  };
});

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (table: string) => state.from(table),
    rpc: (name: string, args: Record<string, unknown>) => state.rpc(name, args),
  },
}));

vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: async (clerkUserId?: string) => {
    if (clerkUserId && state.unreadableUsers.has(clerkUserId)) {
      throw new Error("clerk_unreadable");
    }
    return state.metadata;
  },
}));

vi.mock("@/lib/stripe-first-checkout/clerk-provision", () => ({
  getClerkIdentity: async () => ({ primaryEmail: "pat@example.com" }),
}));

vi.mock("@/lib/account-deletion/deletion-guards", () => ({
  evaluateEntitlementIncreasingWebhookWrite: async () => ({ decision: state.deletion }),
}));

vi.mock("@/lib/onboarding-sob-gates", () => ({
  getOnboardingSobStatus: async () => ({ status: state.setupStatus }),
}));

vi.mock("stripe", () => ({
  default: class {
    subscriptions = { retrieve: async () => state.subscription };
    customers = { retrieve: async () => state.customer };
  },
}));

vi.mock("resend", () => ({
  Resend: class {
    emails = {
      send: async () => {
        state.sendCalls += 1;
        return state.sendImpl();
      },
    };
  },
}));

import { runUnfinishedSetupReminderPass } from "@/lib/onboarding-unfinished-setup-reminder.server";

const NOW = new Date("2026-12-22T00:00:00.000Z");

function intent(extras: Row = {}): Row {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    livemode: true,
    clerk_user_id: "user_1",
    email: "pat@example.com",
    stripe_customer_id: "cus_1",
    stripe_subscription_id: "sub_1",
    stripe_trial_confirmed_at: "2026-12-21T21:30:00.000Z",
    stripe_trial_end_at: "2026-12-28T21:00:00.000Z",
    stripe_hold_cancel_at: "2026-12-28T21:00:00.000Z",
    hold_confirmed_at: "2026-12-21T21:00:00.000Z",
    hold_released_at: null,
    session_started_at: null,
    ...extras,
  };
}

describe("runUnfinishedSetupReminderPass", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    process.env.STRIPE_SECRET_KEY = "sk_test";
    process.env.RESEND_API_KEY = "re_test";
    state.intents.length = 0;
    state.ledger.clear();
    state.receipts.clear();
    state.sendCalls = 0;
    state.sendImpl = async () => ({ data: { id: "msg_1" }, error: null });
    state.deletion = "allowed";
    state.suppressions.clear();
    state.suppressionError = false;
    state.unreadableUsers.clear();
    state.setupStatus = "needs_identity";
    state.metadata = { summittSubscribed: true, stripeSubscriptionId: "sub_1", onboardingCompleted: false };
    state.subscription = {
      id: "sub_1",
      status: "trialing",
      customer: "cus_1",
      cancel_at: Math.floor(Date.parse("2026-12-28T21:00:00.000Z") / 1000),
      cancel_at_period_end: false,
      trial_end: Math.floor(Date.parse("2026-12-28T21:00:00.000Z") / 1000),
      pause_collection: null,
      metadata: { userId: "user_1" },
      items: { data: [{ price: { recurring: { interval: "month" } } }] },
    };
    state.customer = { deleted: false, email: "pat@example.com", metadata: { userId: "user_1" } };
    state.intents.push(intent());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends one reminder for an eligible signup and does not send again", async () => {
    const first = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(first.accepted).toBe(1);
    expect(state.sendCalls).toBe(1);
    expect(state.ledger.get("sub_1")?.status).toBe("accepted");
    const second = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(second.accepted).toBe(0);
    expect(state.sendCalls).toBe(1);
  });

  it("excludes completed, pending receipt, deleted, and canceled members", async () => {
    state.metadata = { ...state.metadata, onboardingCompleted: true };
    expect((await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() })).skipped).toBe(1);
    expect(state.sendCalls).toBe(0);

    state.ledger.clear();
    state.metadata = { ...state.metadata, onboardingCompleted: false };
    state.receipts.set("user_1", { clerk_user_id: "user_1", verified_at: null });
    expect((await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() })).skipped).toBe(1);

    state.ledger.clear();
    state.receipts.clear();
    state.deletion = "blocked_due_to_deletion";
    expect((await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() })).skipped).toBe(1);

    state.ledger.clear();
    state.deletion = "allowed";
    state.subscription = { ...state.subscription, cancel_at_period_end: true };
    expect((await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() })).skipped).toBe(1);
    expect(state.sendCalls).toBe(0);
  });

  it("does not resend after an ambiguous provider result or a stale claim", async () => {
    state.sendImpl = async () => ({ data: null, error: null });
    const ambiguous = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(ambiguous.uncertain).toBe(1);
    expect(state.ledger.get("sub_1")?.status).toBe("uncertain");
    await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(state.sendCalls).toBe(1);

    state.ledger.set("sub_1", {
      stripe_subscription_id: "sub_1",
      clerk_user_id: "user_1",
      checkout_intent_id: "11111111-1111-4111-8111-111111111111",
      status: "claimed",
      idempotency_key: "unfinished-setup-reminder:sub_1",
      attempt_count: 1,
      claim_expires_at: "2026-12-21T22:00:00.000Z",
      next_attempt_at: null,
    });
    const stale = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(stale.uncertain).toBe(1);
    expect(state.ledger.get("sub_1")?.status).toBe("uncertain");
    expect(state.sendCalls).toBe(1);
  });

  it("ignores checkouts with no Clerk account and historical signups before the cutoff", async () => {
    state.intents.length = 0;
    state.intents.push(intent({ clerk_user_id: null, stripe_subscription_id: "sub_none" }));
    state.intents.push(intent({ stripe_trial_confirmed_at: "2026-12-21T20:00:00.000Z", stripe_subscription_id: "sub_old" }));
    const result = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(result.examined).toBe(0);
    expect(state.sendCalls).toBe(0);
  });

  it("honors recovery suppressions and does not treat a missing ledger row as a send", async () => {
    state.suppressions.add("pat@example.com");
    const suppressed = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(suppressed.skipped).toBe(1);
    expect(state.sendCalls).toBe(0);
    expect(state.ledger.get("sub_1")?.status).toBe("skipped");
    expect(state.ledger.get("sub_1")?.last_error_code).toBe("suppressed");
  });

  it("records a provider 5xx as uncertain and does not send again", async () => {
    state.sendImpl = async () => ({
      data: null,
      error: { name: "internal_server_error", statusCode: 500 },
    });
    const first = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(first.uncertain).toBe(1);
    expect(state.ledger.get("sub_1")?.status).toBe("uncertain");
    await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(state.sendCalls).toBe(1);
  });

  it("still selects an older eligible checkout after more than 120 newer terminal rows", async () => {
    state.intents.length = 0;
    state.metadata = { ...state.metadata, stripeSubscriptionId: "sub_old" };
    state.intents.push(
      intent({
        id: "22222222-2222-4222-8222-222222222222",
        stripe_subscription_id: "sub_old",
        stripe_trial_confirmed_at: "2026-12-21T21:00:00.000Z",
      })
    );
    for (let index = 0; index < 130; index += 1) {
      const subscriptionId = `sub_new_${index}`;
      state.intents.push(
        intent({
          id: `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`,
          stripe_subscription_id: subscriptionId,
          stripe_trial_confirmed_at: "2026-12-21T21:40:00.000Z",
        })
      );
      state.ledger.set(subscriptionId, {
        stripe_subscription_id: subscriptionId,
        clerk_user_id: "user_1",
        checkout_intent_id: "33333333-3333-4333-8333-333333333333",
        status: "accepted",
        idempotency_key: `unfinished-setup-reminder:${subscriptionId}`,
        attempt_count: 1,
      });
    }
    const result = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(result.accepted).toBe(1);
    expect(state.ledger.get("sub_old")?.status).toBe("accepted");
    expect(state.sendCalls).toBe(1);
  });

  it("selects a newer eligible checkout after more than 600 older terminal rows", async () => {
    state.intents.length = 0;
    state.metadata = { ...state.metadata, stripeSubscriptionId: "sub_new" };
    for (let index = 0; index < 601; index += 1) {
      const subscriptionId = `sub_old_${index}`;
      state.intents.push(
        intent({
          id: `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`,
          clerk_user_id: `user_old_${index}`,
          stripe_subscription_id: subscriptionId,
          stripe_trial_confirmed_at: "2026-12-21T21:00:00.000Z",
        })
      );
      state.ledger.set(subscriptionId, {
        stripe_subscription_id: subscriptionId,
        clerk_user_id: `user_old_${index}`,
        checkout_intent_id: `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`,
        status: "accepted",
        idempotency_key: `unfinished-setup-reminder:${subscriptionId}`,
        attempt_count: 1,
      });
    }
    state.intents.push(
      intent({
        id: "55555555-5555-4555-8555-555555555555",
        stripe_subscription_id: "sub_new",
        stripe_trial_confirmed_at: "2026-12-21T21:40:00.000Z",
      })
    );
    const result = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(result.accepted).toBe(1);
    expect(state.ledger.get("sub_new")?.status).toBe("accepted");
    expect(state.sendCalls).toBe(1);
  });

  it("defers 40 persistently unreadable candidates and still selects a later eligible checkout", async () => {
    state.intents.length = 0;
    for (let index = 0; index < 40; index += 1) {
      const clerkUserId = `user_blocked_${index}`;
      state.unreadableUsers.add(clerkUserId);
      state.intents.push(
        intent({
          id: `66666666-6666-4666-8666-${String(index).padStart(12, "0")}`,
          clerk_user_id: clerkUserId,
          stripe_subscription_id: `sub_blocked_${index}`,
          stripe_trial_confirmed_at: "2026-12-21T21:00:00.000Z",
        })
      );
    }
    state.metadata = { ...state.metadata, stripeSubscriptionId: "sub_later" };
    state.intents.push(
      intent({
        id: "77777777-7777-4777-8777-777777777777",
        stripe_subscription_id: "sub_later",
        stripe_trial_confirmed_at: "2026-12-21T21:40:00.000Z",
      })
    );
    const first = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(first.examined).toBe(40);
    expect(state.sendCalls).toBe(0);
    expect(state.ledger.get("sub_blocked_0")?.status).toBe("failed");
    expect(state.ledger.get("sub_blocked_0")?.attempt_count).toBe(0);
    const second = await runUnfinishedSetupReminderPass({ now: NOW, startedAtMs: NOW.getTime() });
    expect(second.accepted).toBe(1);
    expect(state.ledger.get("sub_later")?.status).toBe("accepted");
    expect(state.sendCalls).toBe(1);
  });
});

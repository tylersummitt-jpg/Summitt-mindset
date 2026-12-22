import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => {
  const tables: Record<string, Row[]> = {
    sob_onboarding_finish_acceptance: [],
    user_profiles: [],
    v2_commitment: [],
    sms_identities: [],
    sms_audience: [],
    sms_daily_drafts: [],
    sms_send_events: [],
    sms_tto_generation_batches: [],
    checkout_browser_intents: [],
  };
  let failTable: string | null = null;
  let clerkUsers: Array<{
    id: string;
    first_name?: string | null;
    email_addresses?: Array<{ id: string; email_address: string }>;
    primary_email_address_id?: string | null;
    public_metadata: Record<string, unknown>;
  }> = [];
  let clerkFail = false;
  let clerkListCalls = 0;
  let clerkUserLookups = 0;
  const ranges: Array<{ table: string; from: number; to: number }> = [];

  function from(table: string) {
    if (!(table in tables) && table !== "v2_user_sms_comms_preferences") {
      throw new Error(`unexpected table ${table}`);
    }
    const filters: Array<(row: Row) => boolean> = [];
    let orderColumn: string | null = null;
    const builder = {
      select(_columns: string, options?: { count?: string }) {
        void options;
        return builder;
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      gte(column: string, value: unknown) {
        filters.push((row) => String(row[column] ?? "") >= String(value ?? ""));
        return builder;
      },
      order(column: string) {
        orderColumn = column;
        return builder;
      },
      range(fromIndex: number, toIndex: number) {
        ranges.push({ table, from: fromIndex, to: toIndex });
        const source = table === "v2_user_sms_comms_preferences" ? [] : tables[table] ?? [];
        if (failTable === table) {
          return Promise.resolve({ data: null, error: { message: "missing" }, status: 500, count: null });
        }
        const matched = source.filter((row) => filters.every((filter) => filter(row)));
        if (orderColumn) {
          matched.sort((a, b) => String(a[orderColumn!] ?? "").localeCompare(String(b[orderColumn!] ?? "")));
        }
        return Promise.resolve({
          data: matched.slice(fromIndex, toIndex + 1),
          error: null,
          status: 200,
          count: matched.length,
        });
      },
    };
    return builder;
  }

  return {
    tables,
    ranges,
    from,
    get failTable() {
      return failTable;
    },
    set failTable(value: string | null) {
      failTable = value;
    },
    get clerkUsers() {
      return clerkUsers;
    },
    set clerkUsers(
      value: Array<{
        id: string;
        first_name?: string | null;
        email_addresses?: Array<{ id: string; email_address: string }>;
        primary_email_address_id?: string | null;
        public_metadata: Record<string, unknown>;
      }>,
    ) {
      clerkUsers = value;
    },
    get clerkFail() {
      return clerkFail;
    },
    set clerkFail(value: boolean) {
      clerkFail = value;
    },
    get clerkListCalls() {
      return clerkListCalls;
    },
    set clerkListCalls(value: number) {
      clerkListCalls = value;
    },
    get clerkUserLookups() {
      return clerkUserLookups;
    },
    set clerkUserLookups(value: number) {
      clerkUserLookups = value;
    },
  };
});

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (table: string) => state.from(table),
  },
}));

vi.mock("@/lib/admin-customers-dashboard", () => ({
  listAllSubscribedClerkUsers: async () => {
    state.clerkListCalls += 1;
    if (state.clerkFail) throw new Error("clerk unavailable");
    return state.clerkUsers;
  },
}));

vi.mock("@/lib/clerk-rest", () => ({
  getClerkUser: async () => {
    state.clerkUserLookups += 1;
    throw new Error("per-member Clerk lookup is not allowed");
  },
}));

const prefsState = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
}));

vi.mock("@/lib/v2-sms-comms-preferences", () => ({
  readSchedulingPreferencesByClerkIds: async () => ({ ok: true, rows: prefsState.rows }),
}));

import { loadOnboardingHealth } from "@/lib/admin-onboarding-health.server";

function receipt(id: string, extras: Row = {}): Row {
  return {
    clerk_user_id: id,
    operation_id: "33333333-3333-4333-8333-333333333333",
    operation_version: "sob-finish-v1",
    accepted_at: "2026-12-21T12:00:00.000Z",
    verified_at: null,
    timezone: "America/Chicago",
    last_recovery_outcome: null,
    last_recovery_at: null,
    ...extras,
  };
}

describe("loadOnboardingHealth", () => {
  beforeEach(() => {
    for (const key of Object.keys(state.tables)) state.tables[key] = [];
    state.failTable = null;
    state.clerkUsers = [];
    state.clerkFail = false;
    state.clerkListCalls = 0;
    state.clerkUserLookups = 0;
    state.ranges.length = 0;
    prefsState.rows = new Map();
  });

  it("returns unavailable when the receipt dependency cannot be read", async () => {
    state.failTable = "sob_onboarding_finish_acceptance";
    await expect(loadOnboardingHealth()).resolves.toEqual({
      status: "unavailable",
      reason: "receipt_unreadable",
    });
  });

  it("returns unavailable rather than zero when a later setup read fails", async () => {
    state.tables.sob_onboarding_finish_acceptance = [receipt("user_1")];
    state.failTable = "user_profiles";
    await expect(loadOnboardingHealth()).resolves.toEqual({
      status: "unavailable",
      reason: "setup_unreadable",
    });
  });

  it("pages more than 2,500 synthetic members and keeps pending receipts outside the subscribed list", async () => {
    state.clerkUsers = Array.from({ length: 2501 }, (_, index) => ({
      id: `user_${String(index).padStart(4, "0")}`,
      public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" },
    }));
    state.tables.sob_onboarding_finish_acceptance = [
      receipt("user_pending_outside", { last_recovery_outcome: "consent_conflict", last_recovery_at: "2026-12-21T13:00:00.000Z" }),
      ...Array.from({ length: 250 }, (_, index) => receipt(`user_receipt_${String(index).padStart(3, "0")}`)),
    ];
    const view = await loadOnboardingHealth(new Date("2026-12-21T16:00:00.000Z"));
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members.length).toBeGreaterThan(2500);
    expect(view.members.some((member) => member.clerkUserId === "user_pending_outside")).toBe(true);
    expect(view.members.find((member) => member.clerkUserId === "user_pending_outside")?.resumeEligible).toBe(true);
    expect(state.ranges.some((range) => range.table === "sob_onboarding_finish_acceptance" && range.from === 250)).toBe(true);
    expect(state.clerkListCalls).toBe(1);
    expect(state.clerkUserLookups).toBe(0);
  });

  it("attaches preferred name, Clerk first name, email, or Clerk ID to the matching member", async () => {
    state.clerkUsers = [
      {
        id: "user_preferred",
        first_name: "ClerkPreferred",
        email_addresses: [{ id: "em_preferred", email_address: "preferred@example.test" }],
        primary_email_address_id: "em_preferred",
        public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" },
      },
      {
        id: "user_first",
        first_name: "Casey",
        email_addresses: [{ id: "em_first", email_address: "casey@example.test" }],
        primary_email_address_id: "em_first",
        public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" },
      },
      {
        id: "user_email",
        first_name: "  ",
        email_addresses: [
          { id: "em_other", email_address: "other@example.test" },
          { id: "em_primary", email_address: "primary@example.test" },
        ],
        primary_email_address_id: "em_primary",
        public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" },
      },
      {
        id: "user_id_only",
        first_name: null,
        public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" },
      },
    ];
    state.tables.user_profiles = [
      { clerk_user_id: "user_preferred", preferred_name: "Shannon", identity_anchor_text: "steady" },
      { clerk_user_id: "user_first", preferred_name: "  ", identity_anchor_text: "steady" },
    ];
    const view = await loadOnboardingHealth();
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members.find((member) => member.clerkUserId === "user_preferred")).toMatchObject({
      displayName: "Shannon",
      email: "preferred@example.test",
    });
    expect(view.members.find((member) => member.clerkUserId === "user_first")).toMatchObject({
      displayName: "Casey",
      email: "casey@example.test",
    });
    expect(view.members.find((member) => member.clerkUserId === "user_email")).toMatchObject({
      displayName: "primary@example.test",
      email: "primary@example.test",
    });
    expect(view.members.find((member) => member.clerkUserId === "user_id_only")).toMatchObject({
      displayName: "user_id_only",
      email: null,
    });
    expect(state.clerkListCalls).toBe(1);
    expect(state.clerkUserLookups).toBe(0);
  });

  it("keeps pending receipts identifiable when Clerk identity data is missing", async () => {
    state.clerkFail = true;
    state.tables.sob_onboarding_finish_acceptance = [receipt("user_pending")];
    state.tables.user_profiles = [
      { clerk_user_id: "user_pending", preferred_name: "Hop", identity_anchor_text: "ready" },
    ];
    const view = await loadOnboardingHealth();
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members).toEqual([
      expect.objectContaining({
        clerkUserId: "user_pending",
        displayName: "Hop",
        email: null,
        resumeEligible: true,
      }),
    ]);
    expect(state.clerkUserLookups).toBe(0);
  });

  it("still shows pending receipts when the Clerk list cannot be read", async () => {
    state.clerkFail = true;
    state.tables.sob_onboarding_finish_acceptance = [receipt("user_pending")];
    const view = await loadOnboardingHealth();
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.clerkListAvailable).toBe(false);
    expect(view.members.map((member) => member.clerkUserId)).toEqual(["user_pending"]);
  });

  it("ignores send evidence for the wrong member, local date, or send slot", async () => {
    state.clerkUsers = [{ id: "user_match", public_metadata: { timezone: "America/Chicago" } }];
    state.tables.sob_onboarding_finish_acceptance = [
      receipt("user_match", { verified_at: "2026-12-21T12:30:00.000Z" }),
    ];
    state.tables.sms_identities = [{ clerk_user_id: "user_match", sms_enabled: true, stopped_at: null }];
    state.tables.sms_audience = [
      { clerk_user_id: "user_match", timezone: "America/Chicago", sms_enabled: true, stopped_at: null },
    ];
    state.tables.sms_send_events = [
      {
        clerk_user_id: "user_other",
        day_key: "2026-12-21",
        send_slot: "morning",
        status: "sent",
        message_sid: "SMother",
        delivery_state: "delivered",
      },
      {
        clerk_user_id: "user_match",
        day_key: "2026-12-20",
        send_slot: "morning",
        status: "sent",
        message_sid: "SMdate",
        delivery_state: "delivered",
      },
      {
        clerk_user_id: "user_match",
        day_key: "2026-12-21",
        send_slot: "evening_checkin",
        status: "sent",
        message_sid: "SMslot",
        delivery_state: "delivered",
      },
    ];
    const view = await loadOnboardingHealth(new Date("2026-12-21T18:00:00.000Z"));
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members[0]?.firstText.outcome).not.toBe("confirmed_delivery");
    expect(view.members[0]?.firstText.outcome).not.toBe("provider_acceptance");
  });

  it("does not let a later successful send rewrite an earlier cadence opportunity", async () => {
    state.clerkUsers = [{ id: "user_cadence", public_metadata: { timezone: "America/Chicago" } }];
    state.tables.sob_onboarding_finish_acceptance = [
      receipt("user_cadence", { verified_at: "2026-12-21T12:30:00.000Z" }),
    ];
    state.tables.sms_identities = [{ clerk_user_id: "user_cadence", sms_enabled: true, stopped_at: null }];
    state.tables.sms_audience = [
      { clerk_user_id: "user_cadence", timezone: "America/Chicago", sms_enabled: true, stopped_at: null },
    ];
    prefsState.rows = new Map([
      [
        "user_cadence",
        {
          clerk_user_id: "user_cadence",
          weekly_schedule: null,
          schedule_timezone: "America/Chicago",
          pause_indefinite: false,
          pause_until: null,
          cadence_override: "every_other_day",
          weekend_send_policy: "all",
          updated_at: "2026-12-21T11:00:00.000Z",
        },
      ],
    ]);
    state.tables.sms_send_events = [
      {
        clerk_user_id: "user_cadence",
        day_key: "2026-12-30",
        send_slot: "morning",
        status: "sent",
        message_sid: "SMlATER",
        delivery_state: "delivered",
      },
    ];
    const view = await loadOnboardingHealth(new Date("2026-12-30T18:00:00.000Z"));
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members[0]?.setupState).toBe("verified_setup");
    expect(view.members[0]?.firstText.originalExpectation).toBe("insufficient_evidence");
    expect(view.members[0]?.firstText.outcome).toBe("insufficient_evidence");
    expect(view.members[0]?.firstText.outcome).not.toBe("overdue");
    expect(view.members[0]?.firstText.outcome).not.toBe("not_yet_due");
    expect(view.members[0]?.firstText.detail).toBe(
      "Historical cadence eligibility cannot be reconstructed from available facts.",
    );
  });

  it("represents a matching historical cadence send without asserting eligibility", async () => {
    state.clerkUsers = [{ id: "user_cadence_send", public_metadata: { timezone: "America/Chicago" } }];
    state.tables.sob_onboarding_finish_acceptance = [
      receipt("user_cadence_send", { verified_at: "2026-12-21T12:30:00.000Z" }),
    ];
    state.tables.sms_identities = [
      { clerk_user_id: "user_cadence_send", sms_enabled: true, stopped_at: null },
    ];
    state.tables.sms_audience = [
      {
        clerk_user_id: "user_cadence_send",
        timezone: "America/Chicago",
        sms_enabled: true,
        stopped_at: null,
      },
    ];
    prefsState.rows = new Map([
      [
        "user_cadence_send",
        {
          clerk_user_id: "user_cadence_send",
          weekly_schedule: null,
          schedule_timezone: "America/Chicago",
          pause_indefinite: false,
          pause_until: null,
          cadence_override: "every_other_day",
          weekend_send_policy: "all",
          updated_at: "2026-12-21T11:00:00.000Z",
        },
      ],
    ]);
    state.tables.sms_send_events = [
      {
        clerk_user_id: "user_cadence_send",
        day_key: "2026-12-21",
        send_slot: "morning",
        status: "sent",
        message_sid: "SMMATCH",
        delivery_state: "undelivered",
      },
    ];
    const view = await loadOnboardingHealth(new Date("2026-12-21T18:00:00.000Z"));
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members[0]?.firstText.originalExpectation).toBe("insufficient_evidence");
    expect(view.members[0]?.firstText.outcome).toBe("explicit_undelivered_delivery");
    expect(view.members[0]?.firstText.detail).toContain(
      "Historical cadence eligibility cannot be reconstructed from available facts.",
    );
    expect(view.members[0]?.firstText.detail).toContain("recorded as undelivered");
  });

  it("keeps verified setup distinct from a current SMS pause or STOP", async () => {
    state.clerkUsers = [
      { id: "user_paused", public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" } },
      { id: "user_stopped", public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" } },
    ];
    state.tables.sob_onboarding_finish_acceptance = [
      receipt("user_paused", { verified_at: "2026-12-21T12:30:00.000Z" }),
      receipt("user_stopped", { verified_at: "2026-12-21T12:30:00.000Z" }),
    ];
    state.tables.sms_identities = [
      { clerk_user_id: "user_paused", sms_enabled: true, stopped_at: null },
      { clerk_user_id: "user_stopped", sms_enabled: false, stopped_at: "2026-12-21T13:00:00.000Z" },
    ];
    prefsState.rows = new Map([
      [
        "user_paused",
        {
          clerk_user_id: "user_paused",
          pause_indefinite: true,
          pause_until: null,
          updated_at: "2026-12-21T11:00:00.000Z",
        },
      ],
    ]);
    const view = await loadOnboardingHealth(new Date("2026-12-21T18:00:00.000Z"));
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members.find((member) => member.clerkUserId === "user_paused")?.setupState).toBe(
      "verified_setup",
    );
    expect(view.members.find((member) => member.clerkUserId === "user_paused")?.communicationState).toBe(
      "texts_paused",
    );
    expect(view.members.find((member) => member.clerkUserId === "user_stopped")?.setupState).toBe(
      "verified_setup",
    );
    expect(view.members.find((member) => member.clerkUserId === "user_stopped")?.communicationState).toBe(
      "explicit_stop",
    );
  });

  it("shows an unsupported receipt as attention-required", async () => {
    state.clerkUsers = [{ id: "user_bad_version", public_metadata: { timezone: "America/Chicago" } }];
    state.tables.sob_onboarding_finish_acceptance = [
      receipt("user_bad_version", { operation_version: "corrupt-v0" }),
    ];
    const view = await loadOnboardingHealth();
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members[0]?.setupState).toBe("attention_required");
    expect(view.members[0]?.firstText.detail).toBe(
      "The saved setup receipt could not be read. That is not completion.",
    );
  });

  it("requires the member-facing identity fields and keeps historical completion", async () => {
    state.clerkUsers = [
      { id: "user_partial", public_metadata: { onboardingCompleted: false, timezone: "America/Chicago" } },
      { id: "user_complete_identity", public_metadata: { onboardingCompleted: false, timezone: "America/Chicago" } },
      { id: "user_historical", public_metadata: { onboardingCompleted: true, timezone: "America/Chicago" } },
    ];
    state.tables.user_profiles = [
      { clerk_user_id: "user_partial", preferred_name: "Pat", identity_anchor_text: "steady", active_identity_version_id: null },
      {
        clerk_user_id: "user_complete_identity",
        preferred_name: "Pat",
        identity_anchor_text: "steady",
        active_identity_version_id: "ver_1",
      },
      { clerk_user_id: "user_historical", preferred_name: null, identity_anchor_text: null, active_identity_version_id: null },
    ];
    const view = await loadOnboardingHealth(new Date("2026-12-21T18:00:00.000Z"));
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members.find((member) => member.clerkUserId === "user_partial")?.setupState).toBe("no_saved_setup");
    expect(view.members.find((member) => member.clerkUserId === "user_complete_identity")?.setupState).toBe(
      "identity_saved",
    );
    expect(view.members.find((member) => member.clerkUserId === "user_historical")?.setupState).toBe(
      "historical_completed_without_receipt",
    );
    expect(state.clerkUserLookups).toBe(0);
  });

  it("lists unresolved checkouts separately from subscribed members", async () => {
    state.clerkUsers = [
      { id: "user_linked", public_metadata: { onboardingCompleted: false, timezone: "America/Chicago" } },
    ];
    state.tables.checkout_browser_intents = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        livemode: true,
        clerk_user_id: null,
        stripe_trial_confirmed_at: "2026-12-21T12:00:00.000Z",
        clerk_user_provisioned_at: null,
        session_started_at: null,
        onboarding_reached_at: null,
        hold_released_at: null,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        livemode: true,
        clerk_user_id: "user_linked",
        stripe_trial_confirmed_at: "2026-12-21T13:00:00.000Z",
        clerk_user_provisioned_at: "2026-12-21T13:01:00.000Z",
        session_started_at: null,
        onboarding_reached_at: null,
        hold_released_at: null,
      },
    ];
    const view = await loadOnboardingHealth(new Date("2026-12-21T18:00:00.000Z"));
    expect(view.status).toBe("ready");
    if (view.status !== "ready") return;
    expect(view.members.map((member) => member.clerkUserId)).toEqual(["user_linked"]);
    expect(view.unresolvedCheckouts).toEqual([
      {
        intentId: "11111111-1111-4111-8111-111111111111",
        confirmedAt: "2026-12-21T12:00:00.000Z",
        label: "Account not provisioned",
      },
    ]);
    expect(view.members[0]?.checkout?.accountProvisioned).toBe("recorded");
    expect(view.members[0]?.checkout?.sessionStarted).toBe("not_recorded");
    expect(view.members[0]?.checkout?.billingNote).toContain("not current Stripe billing truth");
    expect(state.clerkListCalls).toBe(1);
    expect(state.clerkUserLookups).toBe(0);
  });
});

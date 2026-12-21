import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MEMBER = "user_finish_1";
const OTHER = "user_other";
const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";
const SEASON_ID = "44444444-4444-4444-8444-444444444444";
const KNOWN_OPERATION = "33333333-3333-4333-8333-333333333333";
const WRONG_OPERATION = "55555555-5555-4555-8555-555555555555";
const REVIEW_BINDING = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const IDENTITY_UPDATED_AT = "2026-12-18T12:00:00.123456+00:00";
const REVIEW_AT = "2026-12-18T12:05:00.654321+00:00";
const ACCEPTED_AT = "2026-12-18T12:10:00.000001+00:00";
const DISCLOSURE_AT = "2026-12-18T12:10:00.000002+00:00";
const ELIGIBLE_AFTER = "2026-12-18T12:10:00.000003+00:00";
const LATER_ELIGIBLE = "2026-12-18T13:00:00.000003+00:00";
const STOPPED_AT = "2026-12-18T13:00:00.000004+00:00";
const VERIFIED_AT = "2026-12-18T12:20:00.000005+00:00";
const VERIFIED_AFTER_STOP = "2026-12-18T13:00:00.000006+00:00";
const PHONE = "+15551234567";

type Row = Record<string, unknown>;
type Filter = { op: "eq" | "is" | "lt"; column: string; value: unknown };
type Call = { kind: string; name: string; detail?: unknown };
type ProjectedRead = {
  table: string;
  columns: string;
  filters: Filter[];
  count: number;
  rows: Row[];
};

const harness = vi.hoisted(() => {
  const MEMBER_ID = "user_finish_1";
  const PHONE_NUMBER = "+15551234567";
  const tables: Record<string, Row[]> = {
    sob_onboarding_finish_acceptance: [],
    sms_identities: [],
    sms_audience: [],
  };
  const calls: Call[] = [];
  const forbidden: string[] = [];
  const clerkPatches: Row[] = [];
  const projectedReads: ProjectedRead[] = [];
  let metadata: Row = {};
  let deletionQueue: Array<{ decision: string }> = [{ decision: "allowed" }];
  let membershipQueue: Array<{ status: string; reason?: string }> = [{ status: "granted" }];
  let clerkPatchMode: "apply" | "lose_after_apply" | "lose_without_apply" = "apply";
  let queryFailureTable: string | null = null;
  let queryFailureConsentTime = false;
  let onClerkRead: (() => void) | null = null;
  let onClerkPatch: (() => void) | null = null;
  let rpcHandlers: Record<string, (args: Row) => { data: unknown; error: unknown; status: number }> =
    {};

  function forbid(message: string): never {
    forbidden.push(message);
    throw new Error(message);
  }

  function nextDeletion() {
    return deletionQueue.length > 1 ? deletionQueue.shift()! : deletionQueue[0]!;
  }

  function nextMembership() {
    return membershipQueue.length > 1 ? membershipQueue.shift()! : membershipQueue[0]!;
  }

  function matches(row: Row, filters: Filter[]): boolean {
    return filters.every((filter) => {
      const current = row[filter.column];
      if (filter.op === "eq" || filter.op === "is") return current === filter.value;
      return typeof current === "string" && typeof filter.value === "string" && current < filter.value;
    });
  }

  function project(row: Row, columns: string): Row {
    const keys = columns
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const out: Row = {};
    for (const key of keys) {
      if (key in row) out[key] = row[key];
    }
    return out;
  }

  function isPhoneOwnershipRead(table: string, columns: string, filters: Filter[]): boolean {
    if (table !== "sms_identities" && table !== "sms_audience") return false;
    const selected = columns
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const phoneFilter = filters.find((filter) => filter.column === "phone_number" && filter.op === "eq");
    const memberFilter = filters.find((filter) => filter.column === "clerk_user_id");
    return selected.length === 1 && selected[0] === "clerk_user_id" && Boolean(phoneFilter) && !memberFilter;
  }

  function from(table: string) {
    if (!(table in tables)) forbid(`unexpected table ${table}`);
    const filters: Filter[] = [];
    let columns = "";
    const builder = {
      select(selected: string) {
        columns = selected;
        calls.push({ kind: "select", name: table, detail: selected });
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push({ op: "eq", column, value });
        return builder;
      },
      is(column: string, value: unknown) {
        filters.push({ op: "is", column, value });
        return builder;
      },
      lt(column: string, value: unknown) {
        filters.push({ op: "lt", column, value });
        return builder;
      },
      then(
        resolve: (value: { data: Row[] | null; error: unknown; status: number }) => unknown,
        reject?: (reason: unknown) => unknown
      ) {
        if (!columns) forbid(`unprojected read ${table}`);
        const memberFilter = filters.find((filter) => filter.column === "clerk_user_id");
        if (isPhoneOwnershipRead(table, columns, filters)) {
          const phoneFilter = filters.find((filter) => filter.column === "phone_number");
          if (!phoneFilter || phoneFilter.op !== "eq" || phoneFilter.value !== PHONE_NUMBER) {
            forbid(`phone ownership read missing exact phone ${table}`);
          }
        } else if (!memberFilter) {
          forbid(`unscoped read ${table}`);
        } else if (memberFilter.op !== "eq" || memberFilter.value !== MEMBER_ID) {
          forbid(`unrelated member read ${table}:${String(memberFilter.value)}`);
        }
        if (
          queryFailureTable === table ||
          (queryFailureConsentTime &&
            table === "sob_onboarding_finish_acceptance" &&
            filters.some((filter) => filter.column === "accepted_sms_eligible_after"))
        ) {
          const failed = { data: null, error: { message: "read_failed" }, status: 500 };
          projectedReads.push({
            table,
            columns,
            filters: filters.map((filter) => ({ ...filter })),
            count: 0,
            rows: [],
          });
          calls.push({ kind: "read_result", name: table, detail: { error: true, count: 0 } });
          return Promise.resolve(failed).then(resolve, reject);
        }
        const matched = tables[table]!.filter((row) => matches(row, filters));
        const data = matched.map((row) => project(row, columns));
        projectedReads.push({
          table,
          columns,
          filters: filters.map((filter) => ({ ...filter })),
          count: data.length,
          rows: data.map((row) => ({ ...row })),
        });
        calls.push({ kind: "read_result", name: table, detail: { count: data.length, rows: data } });
        return Promise.resolve({ data, error: null, status: 200 }).then(resolve, reject);
      },
    };
    return builder;
  }

  async function rpc(name: string, args: Row) {
    calls.push({ kind: "rpc", name, detail: { ...args } });
    const handler = rpcHandlers[name];
    if (!handler) forbid(`unexpected rpc ${name}`);
    return handler(args);
  }

  return {
    tables,
    calls,
    forbidden,
    clerkPatches,
    projectedReads,
    from,
    rpc,
    get metadata() {
      return metadata;
    },
    set metadata(value: Row) {
      metadata = value;
    },
    get deletionQueue() {
      return deletionQueue;
    },
    set deletionQueue(value: Array<{ decision: string }>) {
      deletionQueue = value;
    },
    get membershipQueue() {
      return membershipQueue;
    },
    set membershipQueue(value: Array<{ status: string; reason?: string }>) {
      membershipQueue = value;
    },
    get clerkPatchMode() {
      return clerkPatchMode;
    },
    set clerkPatchMode(value: "apply" | "lose_after_apply" | "lose_without_apply") {
      clerkPatchMode = value;
    },
    get queryFailureTable() {
      return queryFailureTable;
    },
    set queryFailureTable(value: string | null) {
      queryFailureTable = value;
    },
    get queryFailureConsentTime() {
      return queryFailureConsentTime;
    },
    set queryFailureConsentTime(value: boolean) {
      queryFailureConsentTime = value;
    },
    get rpcHandlers() {
      return rpcHandlers;
    },
    set rpcHandlers(value: Record<string, (args: Row) => { data: unknown; error: unknown; status: number }>) {
      rpcHandlers = value;
    },
    get onClerkRead() {
      return onClerkRead;
    },
    set onClerkRead(value: (() => void) | null) {
      onClerkRead = value;
    },
    get onClerkPatch() {
      return onClerkPatch;
    },
    set onClerkPatch(value: (() => void) | null) {
      onClerkPatch = value;
    },
    nextDeletion,
    nextMembership,
    reset() {
      tables.sob_onboarding_finish_acceptance = [];
      tables.sms_identities = [];
      tables.sms_audience = [];
      calls.length = 0;
      forbidden.length = 0;
      clerkPatches.length = 0;
      projectedReads.length = 0;
      metadata = {
        summittSubscribed: true,
        currentDay: 7,
        stripeSubscriptionId: "sub_keep",
        stripeCustomerId: "cus_keep",
      };
      deletionQueue = [{ decision: "allowed" }];
      membershipQueue = [{ status: "granted" }];
      clerkPatchMode = "apply";
      queryFailureTable = null;
      queryFailureConsentTime = false;
      onClerkRead = null;
      onClerkPatch = null;
      rpcHandlers = {};
    },
  };
});

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (table: string) => harness.from(table),
    rpc: (name: string, args: Row) => harness.rpc(name, args),
  },
}));

vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: async (userId: string) => {
    harness.calls.push({ kind: "clerk_read", name: userId });
    if (userId !== MEMBER) {
      harness.forbidden.push(`unrelated clerk read ${userId}`);
      throw new Error(`unrelated clerk read ${userId}`);
    }
    harness.onClerkRead?.();
    return { ...harness.metadata };
  },
}));

vi.mock("@clerk/nextjs/server", () => ({
  clerkClient: async () => ({
    users: {
      updateUserMetadata: async (userId: string, args: { publicMetadata: Row }) => {
        harness.calls.push({ kind: "clerk_patch", name: userId, detail: { ...args.publicMetadata } });
        if (userId !== MEMBER) {
          harness.forbidden.push(`unrelated clerk patch ${userId}`);
          throw new Error(`unrelated clerk patch ${userId}`);
        }
        harness.clerkPatches.push({ ...args.publicMetadata });
        if (harness.clerkPatchMode === "lose_without_apply") {
          throw new Error("lost clerk reply");
        }
        harness.metadata = { ...harness.metadata, ...args.publicMetadata };
        harness.onClerkPatch?.();
        if (harness.clerkPatchMode === "lose_after_apply") {
          throw new Error("lost clerk reply");
        }
      },
    },
  }),
}));

vi.mock("@/lib/account-deletion/deletion-guards", () => ({
  evaluateEntitlementRestorationForAccountDeletion: async (userId: string) => {
    harness.calls.push({ kind: "deletion", name: userId });
    if (userId !== MEMBER) {
      harness.forbidden.push(`unrelated deletion read ${userId}`);
      throw new Error(`unrelated deletion read ${userId}`);
    }
    return harness.nextDeletion();
  },
}));

vi.mock("@/lib/onboarding-finish-setup-membership", () => ({
  readFinishSetupMembership: async (userId: string) => {
    harness.calls.push({ kind: "membership", name: userId });
    if (userId !== MEMBER) {
      harness.forbidden.push(`unrelated membership read ${userId}`);
      throw new Error(`unrelated membership read ${userId}`);
    }
    return harness.nextMembership();
  },
}));

const deliveryMock = vi.hoisted(() =>
  vi.fn(async (_clerkUserId: string) => ({ data: null, error: null }))
);
vi.mock("@/lib/sms-daily-delivery-body", () => ({
  loadOrCreateSmsDeliveryState: (clerkUserId: string) => {
    harness.calls.push({ kind: "delivery", name: clerkUserId });
    return deliveryMock(clerkUserId);
  },
}));

const milestoneMock = vi.hoisted(() =>
  vi.fn(async (_args: { clerkUserId: string }) => ({ status: "seeded" }))
);
vi.mock("@/lib/onboarding-victory-milestones", () => ({
  seedOnboardingVictoryMilestones: (args: { clerkUserId: string }) => {
    harness.calls.push({ kind: "milestones", name: "seed" });
    return milestoneMock(args);
  },
}));

import { runFinishSetup } from "@/lib/onboarding-finish-setup-coordinator";

const SUBMIT = {
  kind: "submit" as const,
  renderedMemberId: MEMBER,
  identityVersionId: IDENTITY_VERSION,
  identityUpdatedAt: IDENTITY_UPDATED_AT,
  commitmentId: COMMITMENT_ID,
  reviewAcknowledgedAt: REVIEW_AT,
  reviewBinding: REVIEW_BINDING,
  phoneNumber: "5551234567",
  smsDisclosureAccepted: true,
  timezone: "America/Chicago",
};

const RESUME = {
  kind: "resume" as const,
  renderedMemberId: MEMBER,
  expectedOperationId: KNOWN_OPERATION,
};

function consentBoundary(eligibleAfter: string, kind: string): Row {
  return {
    version: "sms_consent_boundary_v1",
    eligible_after: eligibleAfter,
    last_event: {
      kind,
      ordered_at: eligibleAfter,
      applied_at: eligibleAfter,
    },
  };
}

function pendingReceipt(operationId = KNOWN_OPERATION): Row {
  return {
    clerk_user_id: MEMBER,
    operation_id: operationId,
    operation_version: "sob-finish-v1",
    verified_at: null,
    identity_version_id: IDENTITY_VERSION,
    identity_updated_at: IDENTITY_UPDATED_AT,
    commitment_id: COMMITMENT_ID,
    review_acknowledged_at: REVIEW_AT,
    review_binding: REVIEW_BINDING,
    phone_e164: PHONE,
    accepted_sms_eligible_after: ELIGIBLE_AFTER,
    timezone: "America/Chicago",
    sms_time_preference: "evening",
    sms_disclosure_accepted: true,
    disclosure_shown_at: DISCLOSURE_AT,
    accepted_at: ACCEPTED_AT,
  };
}

function malformedMatchingReceipt(): Row {
  return {
    clerk_user_id: MEMBER,
    operation_id: "bad",
    operation_version: "sob-finish-v1",
    verified_at: null,
  };
}

function enabledIdentity(): Row {
  return {
    clerk_user_id: MEMBER,
    phone_number: PHONE,
    sms_enabled: true,
    stopped_at: null,
    sms_consent_boundary: consentBoundary(ELIGIBLE_AFTER, "identity_created"),
  };
}

function disabledIdentity(): Row {
  return {
    clerk_user_id: MEMBER,
    phone_number: PHONE,
    sms_enabled: false,
    stopped_at: STOPPED_AT,
    sms_consent_boundary: consentBoundary(LATER_ELIGIBLE, "stop"),
  };
}

function rpcOk(row: Row) {
  return { data: [row], error: null, status: 200 };
}

function requireRpcMember(args: Row, name: string) {
  if (args.p_clerk_user_id !== MEMBER) {
    harness.forbidden.push(`rpc wrong member ${name}`);
    throw new Error(`rpc wrong member ${name}`);
  }
}

function installHappyRpc(options?: {
  operationId?: string;
  activateReplay?: boolean;
  finalize?: Row | "throw" | "empty";
  verifiedAt?: string;
  preference?: string;
}) {
  const operationId = options?.operationId;
  const verifiedAt = options?.verifiedAt ?? VERIFIED_AT;
  harness.rpcHandlers = {
    sob_accept_onboarding_finish_setup: (args) => {
      requireRpcMember(args, "sob_accept_onboarding_finish_setup");
      const acceptedId = operationId ?? String(args.p_operation_id);
      harness.tables.sob_onboarding_finish_acceptance = [
        {
          ...pendingReceipt(acceptedId),
          timezone: args.p_timezone,
          sms_time_preference: args.p_sms_time_preference,
          disclosure_shown_at: args.p_disclosure_shown_at,
        },
      ];
      harness.tables.sms_identities = [enabledIdentity()];
      return rpcOk({
        result: "accepted",
        operation_id: acceptedId,
        accepted_at: ACCEPTED_AT,
        commitment_id: COMMITMENT_ID,
        replayed: false,
      });
    },
    sob_finish_setup_activate: (args) => {
      requireRpcMember(args, "sob_finish_setup_activate");
      return rpcOk({
        result: "ok",
        commitment_id: COMMITMENT_ID,
        season_id: SEASON_ID,
        replayed: options?.activateReplay === true,
      });
    },
    sob_finish_setup_finalize: (args) => {
      requireRpcMember(args, "sob_finish_setup_finalize");
      if (options?.finalize === "throw") throw new Error("lost finalize reply");
      if (options?.finalize === "empty") return { data: [], error: null, status: 200 };
      const row = options?.finalize ?? { result: "verified_enrolled" };
      if (row.result === "verified_enrolled" || row.result === "verified_off") {
        const current = harness.tables.sob_onboarding_finish_acceptance[0];
        if (current) current.verified_at = verifiedAt;
      }
      return rpcOk(row);
    },
  };
}

function seedPendingActivated(operationId = KNOWN_OPERATION) {
  harness.tables.sob_onboarding_finish_acceptance = [pendingReceipt(operationId)];
  harness.tables.sms_identities = [enabledIdentity()];
  harness.metadata = {
    ...harness.metadata,
    timezone: "America/Chicago",
    smsTimePreference: "evening",
  };
}

function rpcNames() {
  return harness.calls.filter((call) => call.kind === "rpc").map((call) => call.name);
}

function rpcCall(name: string) {
  return harness.calls.find((call) => call.kind === "rpc" && call.name === name);
}

function lastReceiptRead() {
  const reads = harness.projectedReads.filter((read) => read.table === "sob_onboarding_finish_acceptance");
  return reads[reads.length - 1];
}

function meaningfulEffects() {
  return harness.calls
    .filter(
      (call) =>
        call.kind === "deletion" ||
        call.kind === "membership" ||
        call.kind === "rpc" ||
        call.kind === "clerk_read" ||
        call.kind === "clerk_patch" ||
        call.kind === "delivery" ||
        call.kind === "milestones"
    )
    .map((call) => (call.kind === "rpc" ? `rpc:${call.name}` : call.kind));
}

function expectNoForbiddenFollowOn() {
  expect(rpcNames()).not.toContain("sob_finish_setup_activate");
  expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
  expect(harness.clerkPatches).toEqual([]);
  expect(deliveryMock).not.toHaveBeenCalled();
  expect(milestoneMock).not.toHaveBeenCalled();
}

describe("runFinishSetup granted-membership coordinator", () => {
  beforeEach(() => {
    harness.reset();
    deliveryMock.mockReset();
    milestoneMock.mockReset();
    deliveryMock.mockImplementation(async (_clerkUserId: string) => ({ data: null, error: null }));
    milestoneMock.mockImplementation(async (_args: { clerkUserId: string }) => ({ status: "seeded" }));
  });

  afterEach(() => {
    expect(harness.forbidden).toEqual([]);
  });

  it("completes a normal approved submit through accept, activate, Clerk, membership, and finalize", async () => {
    installHappyRpc();
    const result = await runFinishSetup(MEMBER, SUBMIT);
    expect(result.status).toBe("verified_enrolled");
    if (result.status !== "verified_enrolled") return;
    const accept = rpcCall("sob_accept_onboarding_finish_setup");
    expect(accept?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_identity_version_id: IDENTITY_VERSION,
      p_identity_updated_at: IDENTITY_UPDATED_AT,
      p_commitment_id: COMMITMENT_ID,
      p_review_acknowledged_at: REVIEW_AT,
      p_review_binding: REVIEW_BINDING,
      p_phone_e164: PHONE,
      p_timezone: "America/Chicago",
      p_sms_time_preference: "morning",
      p_sms_disclosure_accepted: true,
    });
    expect(result.operationId).toBe((accept?.detail as Row).p_operation_id);
    expect(rpcCall("sob_finish_setup_activate")?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_operation_id: result.operationId,
    });
    expect(rpcCall("sob_finish_setup_finalize")?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_operation_id: result.operationId,
      p_expected_sms_enabled: true,
      p_expected_timezone: "America/Chicago",
      p_expected_sms_time_preference: "morning",
      p_expected_sms_consent_boundary: consentBoundary(ELIGIBLE_AFTER, "identity_created"),
    });
    expect(rpcNames()).toEqual([
      "sob_accept_onboarding_finish_setup",
      "sob_finish_setup_activate",
      "sob_finish_setup_finalize",
    ]);
    expect(meaningfulEffects()).toEqual([
      "deletion",
      "clerk_read",
      "membership",
      "rpc:sob_accept_onboarding_finish_setup",
      "deletion",
      "membership",
      "rpc:sob_finish_setup_activate",
      "deletion",
      "clerk_read",
      "clerk_patch",
      "clerk_read",
      "membership",
      "rpc:sob_finish_setup_finalize",
      "delivery",
      "milestones",
    ]);
    expect(harness.clerkPatches).toHaveLength(1);
    expect(harness.clerkPatches[0]).toMatchObject({
      onboardingCompleted: true,
      timezone: "America/Chicago",
      phoneNumber: PHONE,
      smsEnabled: true,
      smsTimePreference: "morning",
      smsDisclosureAccepted: true,
    });
    expect(harness.clerkPatches[0]).not.toHaveProperty("currentDay");
    expect(harness.clerkPatches[0]).not.toHaveProperty("stripeSubscriptionId");
    expect(harness.clerkPatches[0]).not.toHaveProperty("stripeCustomerId");
    expect(harness.metadata.currentDay).toBe(7);
    expect(harness.metadata.stripeSubscriptionId).toBe("sub_keep");
    expect(harness.metadata.stripeCustomerId).toBe("cus_keep");
    expect(deliveryMock).toHaveBeenCalledTimes(1);
    expect(milestoneMock).toHaveBeenCalledTimes(1);
  });

  it("preserves a custom saved preference and fills currentDay only when missing", async () => {
    harness.metadata.smsTimePreference = "evening";
    delete harness.metadata.currentDay;
    installHappyRpc();
    const result = await runFinishSetup(MEMBER, SUBMIT);
    expect(result.status).toBe("verified_enrolled");
    if (result.status !== "verified_enrolled") return;
    expect(harness.metadata.smsTimePreference).toBe("evening");
    expect(rpcCall("sob_accept_onboarding_finish_setup")?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_sms_time_preference: "evening",
      p_timezone: "America/Chicago",
    });
    expect(rpcCall("sob_finish_setup_finalize")?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_operation_id: result.operationId,
      p_expected_sms_time_preference: "evening",
      p_expected_timezone: "America/Chicago",
      p_expected_sms_enabled: true,
    });
    expect(harness.clerkPatches[0]).toMatchObject({
      currentDay: 1,
      timezone: "America/Chicago",
    });
    expect(harness.clerkPatches[0]).not.toHaveProperty("smsTimePreference");
    expect(harness.clerkPatches[0]).not.toHaveProperty("stripeSubscriptionId");
    expect(harness.clerkPatches[0]).not.toHaveProperty("stripeCustomerId");
  });

  it.each([
    { label: "deletion blocked", deletion: { decision: "blocked_due_to_deletion" }, membership: { status: "granted" }, reason: "blocked_due_to_deletion" },
    { label: "deletion unavailable", deletion: { decision: "lookup_failed" }, membership: { status: "granted" }, reason: "lookup_failed" },
    { label: "membership denied", deletion: { decision: "allowed" }, membership: { status: "no_grant_found" }, reason: "no_grant_found" },
    { label: "membership unresolved", deletion: { decision: "allowed" }, membership: { status: "unresolved", reason: "stripe_unavailable" }, reason: "stripe_unavailable" },
  ])("holds before acceptance when $label", async ({ deletion, membership, reason }) => {
    harness.deletionQueue = [deletion];
    harness.membershipQueue = [membership];
    installHappyRpc();
    const result = await runFinishSetup(MEMBER, SUBMIT);
    expect(result).toEqual({ status: "hold", reason });
    expect(rpcNames()).toEqual([]);
    expect(harness.clerkPatches).toEqual([]);
  });

  it("holds when deletion is lost between acceptance and fresh activation", async () => {
    harness.deletionQueue = [{ decision: "allowed" }, { decision: "blocked_due_to_deletion" }];
    installHappyRpc();
    const deletionLost = await runFinishSetup(MEMBER, SUBMIT);
    expect(deletionLost).toEqual({ status: "hold", reason: "blocked_due_to_deletion" });
    expect(rpcNames()).toEqual(["sob_accept_onboarding_finish_setup"]);
    expectNoForbiddenFollowOn();
  });

  it("holds when membership is lost between acceptance and fresh activation", async () => {
    harness.membershipQueue = [{ status: "granted" }, { status: "no_grant_found" }];
    installHappyRpc();
    const membershipLost = await runFinishSetup(MEMBER, SUBMIT);
    expect(membershipLost).toEqual({ status: "hold", reason: "no_grant_found" });
    expect(rpcNames()).toEqual(["sob_accept_onboarding_finish_setup"]);
    expectNoForbiddenFollowOn();
  });

  it("holds a final membership denial after Clerk confirmation without finalizing", async () => {
    harness.membershipQueue = [
      { status: "granted" },
      { status: "granted" },
      { status: "no_grant_found" },
    ];
    installHappyRpc();
    const result = await runFinishSetup(MEMBER, SUBMIT);
    expect(result).toEqual({ status: "hold", reason: "no_grant_found" });
    expect(rpcNames()).toEqual([
      "sob_accept_onboarding_finish_setup",
      "sob_finish_setup_activate",
    ]);
    expect(harness.clerkPatches.length).toBeGreaterThan(0);
    expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
    expect(deliveryMock).not.toHaveBeenCalled();
    expect(milestoneMock).not.toHaveBeenCalled();
  });

  it("holds a matching malformed receipt before accept with no RPC or patch", async () => {
    harness.tables.sob_onboarding_finish_acceptance = [malformedMatchingReceipt()];
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({ status: "hold", reason: "receipt_unreadable" });
    const last = lastReceiptRead();
    expect(last?.filters).toEqual([{ op: "eq", column: "clerk_user_id", value: MEMBER }]);
    expect(last?.columns).toBe("operation_id,operation_version,verified_at");
    expect(last?.count).toBe(1);
    expect(last?.rows).toEqual([
      { operation_id: "bad", operation_version: "sob-finish-v1", verified_at: null },
    ]);
    expect(rpcNames()).toEqual([]);
    expect(harness.clerkPatches).toEqual([]);
  });

  it("treats an absent receipt as distinct from an unreadable matching row", async () => {
    installHappyRpc();
    const result = await runFinishSetup(MEMBER, SUBMIT);
    expect(result.status).toBe("verified_enrolled");
    const firstReceipt = harness.projectedReads.find((read) => read.table === "sob_onboarding_finish_acceptance");
    expect(firstReceipt?.count).toBe(0);
    expect(firstReceipt?.rows).toEqual([]);
    expect(rpcNames()[0]).toBe("sob_accept_onboarding_finish_setup");
  });

  it("holds a receipt query failure as unreadable with no RPC or patch", async () => {
    harness.queryFailureTable = "sob_onboarding_finish_acceptance";
    installHappyRpc();
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({ status: "hold", reason: "receipt_unreadable" });
    expect(rpcNames()).toEqual([]);
    expect(harness.clerkPatches).toEqual([]);
  });

  it("does not accept again for a pending receipt", async () => {
    harness.tables.sob_onboarding_finish_acceptance = [pendingReceipt()];
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({
      status: "hold",
      reason: "pending_requires_resume",
    });
    expect(rpcNames()).toEqual([]);
  });

  it("does not accept again for a verified receipt", async () => {
    harness.tables.sob_onboarding_finish_acceptance = [
      { ...pendingReceipt(), verified_at: VERIFIED_AT },
    ];
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({
      status: "hold",
      reason: "prior_verification",
    });
    expect(rpcNames()).toEqual([]);
  });

  it("does not accept again for a historical complete Clerk flag", async () => {
    harness.metadata.onboardingCompleted = true;
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({
      status: "hold",
      reason: "historical_complete",
    });
    expect(rpcNames()).toEqual([]);
    expect(harness.clerkPatches).toEqual([]);
  });

  it("does not treat a SQL stale review as success", async () => {
    installHappyRpc();
    harness.rpcHandlers.sob_accept_onboarding_finish_setup = (args) => {
      requireRpcMember(args, "sob_accept_onboarding_finish_setup");
      return rpcOk({ result: "stale" });
    };
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({ status: "hold", reason: "stale" });
    expect(rpcNames()).toEqual(["sob_accept_onboarding_finish_setup"]);
    expectNoForbiddenFollowOn();
  });

  it("does not treat a mismatched commitment as success", async () => {
    installHappyRpc();
    harness.rpcHandlers.sob_accept_onboarding_finish_setup = (args) => {
      requireRpcMember(args, "sob_accept_onboarding_finish_setup");
      return rpcOk({
        result: "accepted",
        operation_id: args.p_operation_id,
        accepted_at: ACCEPTED_AT,
        commitment_id: "99999999-9999-4999-8999-999999999999",
        replayed: false,
      });
    };
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({
      status: "hold",
      reason: "accept_unconfirmed",
    });
    expect(rpcNames()).toEqual(["sob_accept_onboarding_finish_setup"]);
    expectNoForbiddenFollowOn();
  });

  it("holds resume for the wrong member", async () => {
    seedPendingActivated();
    expect(
      await runFinishSetup(MEMBER, {
        kind: "resume",
        renderedMemberId: OTHER,
        expectedOperationId: KNOWN_OPERATION,
      })
    ).toEqual({ status: "hold", reason: "stale_form" });
    expect(rpcNames()).toEqual([]);
  });

  it("holds resume for the wrong operation", async () => {
    seedPendingActivated();
    expect(
      await runFinishSetup(MEMBER, {
        kind: "resume",
        renderedMemberId: MEMBER,
        expectedOperationId: WRONG_OPERATION,
      })
    ).toEqual({ status: "hold", reason: "receipt_changed" });
    expect(rpcNames()).toEqual([]);
  });

  it("returns verified history on resume without a new accept", async () => {
    seedPendingActivated();
    harness.tables.sob_onboarding_finish_acceptance = [
      { ...pendingReceipt(), verified_at: VERIFIED_AT },
    ];
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({
      status: "verified_history",
      operationId: KNOWN_OPERATION,
    });
    expect(rpcNames()).toEqual([]);
  });

  it("resumes the same pending operation after activation without a second accept", async () => {
    seedPendingActivated();
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    const missing = await runFinishSetup(MEMBER, RESUME);
    expect(missing).toEqual({ status: "verified_enrolled", operationId: KNOWN_OPERATION });
    expect(rpcCall("sob_finish_setup_activate")?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_operation_id: KNOWN_OPERATION,
    });
    expect(rpcCall("sob_finish_setup_finalize")?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_operation_id: KNOWN_OPERATION,
      p_expected_sms_enabled: true,
      p_expected_timezone: "America/Chicago",
      p_expected_sms_time_preference: "evening",
    });
    expect(rpcNames()).toEqual(["sob_finish_setup_activate", "sob_finish_setup_finalize"]);
    expect(harness.clerkPatches).toHaveLength(1);
    expect(deliveryMock).toHaveBeenCalledTimes(1);
  });

  it("resumes without a Clerk patch when the profile already matches", async () => {
    seedPendingActivated();
    harness.metadata = {
      ...harness.metadata,
      onboardingCompleted: true,
      timezone: "America/Chicago",
      phoneNumber: PHONE,
      smsEnabled: true,
      smsTimePreference: "evening",
      smsDisclosureAccepted: true,
      smsStopHelpDisclosureShownAt: DISCLOSURE_AT,
    };
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    const matching = await runFinishSetup(MEMBER, RESUME);
    expect(matching).toEqual({ status: "verified_enrolled", operationId: KNOWN_OPERATION });
    expect(harness.clerkPatches).toEqual([]);
    expect(rpcNames()).not.toContain("sob_accept_onboarding_finish_setup");
    expect(meaningfulEffects()).toContain("clerk_read");
    expect(meaningfulEffects()).not.toContain("clerk_patch");
  });

  it("does not send a second Clerk patch after a lost reply that applied", async () => {
    seedPendingActivated();
    harness.clerkPatchMode = "lose_after_apply";
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    const recovered = await runFinishSetup(MEMBER, RESUME);
    expect(recovered.status).toBe("verified_enrolled");
    expect(harness.clerkPatches).toHaveLength(1);
  });

  it("does not treat Clerk complete as success after a lost reply that did not apply", async () => {
    seedPendingActivated();
    harness.clerkPatchMode = "lose_without_apply";
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    const lost = await runFinishSetup(MEMBER, RESUME);
    expect(lost).toEqual({ status: "hold", reason: "clerk_unconfirmed" });
    expect(harness.clerkPatches).toHaveLength(1);
    expect(rpcNames()).toEqual(["sob_finish_setup_activate"]);
    expect(harness.metadata.onboardingCompleted).not.toBe(true);
    expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
    expect(deliveryMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "missing row",
      mutate: () => {
        harness.tables.sob_onboarding_finish_acceptance = [];
      },
      expected: { status: "hold", reason: "finalize_unconfirmed" },
      count: 0,
      shape: [] as Row[],
    },
    {
      label: "malformed matching row",
      mutate: () => {
        harness.tables.sob_onboarding_finish_acceptance = [malformedMatchingReceipt()];
      },
      expected: { status: "hold", reason: "finalize_unconfirmed" },
      count: 1,
      shape: [{ operation_id: "bad", operation_version: "sob-finish-v1", verified_at: null }],
    },
    {
      label: "pending row",
      mutate: () => {
        harness.tables.sob_onboarding_finish_acceptance = [pendingReceipt()];
      },
      expected: { status: "hold", reason: "finalize_unconfirmed" },
      count: 1,
      shape: [{ operation_id: KNOWN_OPERATION, operation_version: "sob-finish-v1", verified_at: null }],
    },
    {
      label: "verified wrong operation",
      mutate: () => {
        harness.tables.sob_onboarding_finish_acceptance = [
          { ...pendingReceipt(WRONG_OPERATION), verified_at: VERIFIED_AT },
        ];
      },
      expected: { status: "hold", reason: "finalize_unconfirmed" },
      count: 1,
      shape: [{ operation_id: WRONG_OPERATION, operation_version: "sob-finish-v1", verified_at: VERIFIED_AT }],
    },
    {
      label: "same verified operation",
      mutate: () => {
        harness.tables.sob_onboarding_finish_acceptance = [
          { ...pendingReceipt(), verified_at: VERIFIED_AT },
        ];
      },
      expected: { status: "verified_history", operationId: KNOWN_OPERATION },
      count: 1,
      shape: [{ operation_id: KNOWN_OPERATION, operation_version: "sob-finish-v1", verified_at: VERIFIED_AT }],
    },
  ])("maps an ambiguous finalizer through the last scoped $label read", async ({ mutate, expected, count, shape }) => {
    seedPendingActivated();
    harness.metadata.onboardingCompleted = true;
    installHappyRpc({
      operationId: KNOWN_OPERATION,
      activateReplay: true,
      finalize: "throw",
    });
    harness.rpcHandlers.sob_finish_setup_finalize = (args) => {
      requireRpcMember(args, "sob_finish_setup_finalize");
      mutate();
      throw new Error("lost finalize reply");
    };
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual(expected);
    const last = lastReceiptRead();
    expect(last?.filters).toEqual([{ op: "eq", column: "clerk_user_id", value: MEMBER }]);
    expect(last?.columns).toBe("operation_id,operation_version,verified_at");
    expect(last?.count).toBe(count);
    expect(last?.rows).toEqual(shape);
    expect(rpcNames()).toEqual(["sob_finish_setup_activate", "sob_finish_setup_finalize"]);
  });

  it("holds an empty finalize reply without treating it as verified", async () => {
    seedPendingActivated();
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true, finalize: "empty" });
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({
      status: "hold",
      reason: "finalize_unconfirmed",
    });
    const last = lastReceiptRead();
    expect(last?.count).toBe(1);
    expect(last?.rows).toEqual([
      { operation_id: KNOWN_OPERATION, operation_version: "sob-finish-v1", verified_at: null },
    ]);
  });

  it("requires matching enabled consent time and bootstraps delivery only after verified_enrolled", async () => {
    seedPendingActivated();
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    const enabled = await runFinishSetup(MEMBER, RESUME);
    expect(enabled).toEqual({ status: "verified_enrolled", operationId: KNOWN_OPERATION });
    expect(rpcCall("sob_finish_setup_finalize")?.detail).toMatchObject({
      p_expected_sms_enabled: true,
      p_expected_sms_consent_boundary: consentBoundary(ELIGIBLE_AFTER, "identity_created"),
    });
    expect(deliveryMock).toHaveBeenCalledTimes(1);
    expect(milestoneMock).toHaveBeenCalledTimes(1);
  });

  it("can finish verified_off after a coherent later disable without delivery bootstrap", async () => {
    seedPendingActivated();
    harness.tables.sms_identities = [disabledIdentity()];
    installHappyRpc({
      operationId: KNOWN_OPERATION,
      activateReplay: true,
      finalize: { result: "verified_off" },
      verifiedAt: VERIFIED_AFTER_STOP,
    });
    const disabled = await runFinishSetup(MEMBER, RESUME);
    expect(disabled).toEqual({ status: "verified_off", operationId: KNOWN_OPERATION });
    expect(rpcCall("sob_finish_setup_finalize")?.detail).toMatchObject({
      p_clerk_user_id: MEMBER,
      p_operation_id: KNOWN_OPERATION,
      p_expected_sms_enabled: false,
      p_expected_timezone: "America/Chicago",
      p_expected_sms_time_preference: "evening",
      p_expected_sms_consent_boundary: consentBoundary(LATER_ELIGIBLE, "stop"),
    });
    expect(harness.clerkPatches[0]).toMatchObject({ smsEnabled: false });
    expect(harness.clerkPatches[0]).not.toHaveProperty("smsDisclosureAccepted");
    expect(harness.tables.sob_onboarding_finish_acceptance[0]?.verified_at).toBe(VERIFIED_AFTER_STOP);
    expect(deliveryMock).not.toHaveBeenCalled();
    expect(milestoneMock).toHaveBeenCalledTimes(1);
  });

  it("holds a contradictory Clerk flag before finalize", async () => {
    seedPendingActivated();
    harness.metadata.smsEnabled = false;
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({ status: "hold", reason: "clerk_conflict" });
    expect(rpcNames()).toEqual(["sob_finish_setup_activate"]);
    expect(deliveryMock).not.toHaveBeenCalled();
  });

  it("holds a finalize consent_changed result with no automatic retry", async () => {
    seedPendingActivated();
    installHappyRpc({
      operationId: KNOWN_OPERATION,
      activateReplay: true,
      finalize: { result: "consent_changed" },
    });
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({ status: "hold", reason: "consent_changed" });
    expect(rpcNames().filter((name) => name === "sob_finish_setup_finalize")).toHaveLength(1);
    expect(deliveryMock).not.toHaveBeenCalled();
  });

  it("holds a changed enabled epoch before Clerk patch or finalize", async () => {
    seedPendingActivated();
    harness.tables.sms_identities = [
      {
        ...enabledIdentity(),
        sms_consent_boundary: consentBoundary(LATER_ELIGIBLE, "start"),
      },
    ];
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({
      status: "hold",
      reason: "consent_time_unconfirmed",
    });
    expect(rpcNames()).toEqual(["sob_finish_setup_activate"]);
    expect(harness.clerkPatches).toEqual([]);
  });

  it("holds a competing phone owner before a Clerk patch or finalize", async () => {
    seedPendingActivated();
    harness.tables.sms_identities = [
      enabledIdentity(),
      {
        clerk_user_id: OTHER,
        phone_number: PHONE,
        sms_enabled: true,
        stopped_at: null,
        sms_consent_boundary: consentBoundary(ELIGIBLE_AFTER, "identity_created"),
      },
    ];
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({ status: "hold", reason: "identity_conflict" });
    const phoneRead = harness.projectedReads.find(
      (read) =>
        read.table === "sms_identities" &&
        read.columns === "clerk_user_id" &&
        read.filters.some((filter) => filter.column === "phone_number" && filter.value === PHONE)
    );
    expect(phoneRead?.count).toBe(2);
    expect(phoneRead?.rows).toEqual([{ clerk_user_id: MEMBER }, { clerk_user_id: OTHER }]);
    expect(rpcNames()).toEqual(["sob_finish_setup_activate"]);
    expect(harness.clerkPatches).toEqual([]);
    expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
  });

  it("holds STOP that lands before the Clerk patch without writing Clerk", async () => {
    seedPendingActivated();
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    let clerkReads = 0;
    harness.onClerkRead = () => {
      clerkReads += 1;
      if (clerkReads === 1) harness.tables.sms_identities = [disabledIdentity()];
    };
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({ status: "hold", reason: "consent_conflict" });
    expect(harness.clerkPatches).toEqual([]);
    expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
    expect(deliveryMock).not.toHaveBeenCalled();
    expect(milestoneMock).not.toHaveBeenCalled();
  });

  it("does not verify stale enabled setup when STOP lands during an in-flight Clerk patch", async () => {
    seedPendingActivated();
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    harness.onClerkPatch = () => {
      harness.tables.sms_identities = [disabledIdentity()];
    };
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({ status: "hold", reason: "consent_conflict" });
    expect(harness.clerkPatches).toHaveLength(1);
    expect(harness.clerkPatches[0]).toMatchObject({ smsEnabled: true });
    expect(harness.tables.sms_identities[0]?.sms_enabled).toBe(false);
    expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
    expect(deliveryMock).not.toHaveBeenCalled();
    expect(milestoneMock).not.toHaveBeenCalled();
  });

  it("does not re-enable an old acceptance after STOP then START", async () => {
    seedPendingActivated();
    harness.tables.sms_identities = [
      {
        ...enabledIdentity(),
        sms_consent_boundary: consentBoundary(LATER_ELIGIBLE, "start"),
      },
    ];
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({
      status: "hold",
      reason: "consent_time_unconfirmed",
    });
    expect(harness.clerkPatches).toEqual([]);
    expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
  });

  it("treats a temporary consent-time read failure as retryable, not a consent conflict", async () => {
    seedPendingActivated();
    installHappyRpc({ operationId: KNOWN_OPERATION, activateReplay: true });
    harness.queryFailureConsentTime = true;
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({
      status: "hold",
      reason: "consent_time_unreadable",
    });
    expect(harness.clerkPatches).toEqual([]);
    expect(rpcNames()).not.toContain("sob_finish_setup_finalize");
  });

  it("does not create a receipt when first acceptance returns conflict", async () => {
    installHappyRpc();
    harness.rpcHandlers = {
      ...harness.rpcHandlers,
      sob_accept_onboarding_finish_setup: (args) => {
        requireRpcMember(args, "sob_accept_onboarding_finish_setup");
        return rpcOk({
          result: "conflict",
          operation_id: null,
          accepted_at: null,
          commitment_id: null,
          replayed: false,
        });
      },
    };
    expect(await runFinishSetup(MEMBER, SUBMIT)).toEqual({ status: "hold", reason: "conflict" });
    expect(harness.tables.sob_onboarding_finish_acceptance).toEqual([]);
    expect(rpcNames()).toEqual(["sob_accept_onboarding_finish_setup"]);
    expect(deliveryMock).not.toHaveBeenCalled();
  });

  it("does not repeat delivery or milestone effects for already verified history", async () => {
    seedPendingActivated();
    harness.tables.sob_onboarding_finish_acceptance = [
      { ...pendingReceipt(), verified_at: VERIFIED_AT },
    ];
    expect(await runFinishSetup(MEMBER, RESUME)).toEqual({
      status: "verified_history",
      operationId: KNOWN_OPERATION,
    });
    expect(deliveryMock).not.toHaveBeenCalled();
    expect(milestoneMock).not.toHaveBeenCalled();
  });
});

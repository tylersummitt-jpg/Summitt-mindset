import "server-only";

import { clerkClient } from "@clerk/nextjs/server";
import { loadOrCreateSmsDeliveryState } from "@/lib/sms-daily-delivery-body";
import { seedOnboardingVictoryMilestones } from "@/lib/onboarding-victory-milestones";
import { evaluateEntitlementRestorationForAccountDeletion } from "@/lib/account-deletion/deletion-guards";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { readFinishSetupMembership } from "@/lib/onboarding-finish-setup-membership";
import {
  readFinishSetupReceipt,
  readPendingFinishSetupAcceptance,
  type PendingFinishSetupAcceptance,
} from "@/lib/onboarding-finish-setup-receipt";
import { supabaseServer } from "@/lib/supabase-server";
import { isValidIanaTimezone } from "@/lib/timezone";

// Internal commands only. The route constructs one explicitly, never by spreading a body.
// Review fields are stale-form checks. The database verifies them under lock.
type Submit = {
  kind: "submit";
  renderedMemberId: string;
  identityVersionId: string;
  identityUpdatedAt: string;
  commitmentId: string;
  reviewAcknowledgedAt: string;
  reviewBinding: string;
  phoneNumber: string;
  smsDisclosureAccepted: boolean;
  timezone: string;
};

type Resume = {
  kind: "resume";
  renderedMemberId: string;
  // From the trusted server's pending operation, never chosen by the browser.
  expectedOperationId: string;
};

type Hold = { status: "hold"; reason: string };

export type FinishSetupProgress =
  | Hold
  | { status: "verified_history"; operationId: string }
  | { status: "activation_confirmed"; operationId: string; commitmentId: string; seasonId: string };

const hold = (reason: string): Hold => ({ status: "hold", reason });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const preferences = new Set(["early_morning", "morning", "midday", "evening", "afternoon"]);

function validId(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

function validTime(value: unknown): value is string {
  return typeof value === "string" && timestamp.test(value) && Number.isFinite(Date.parse(value));
}

function validZone(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && isValidIanaTimezone(value);
}

function phoneForSetup(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (!/^\+?[0-9(). -]+$/.test(input)) return null;
  const digits = input.replace(/\D/g, "");
  if (input.startsWith("+")) return /^[1-9][0-9]{10,14}$/.test(digits) ? "+" + digits : null;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return null;
}

type Row = Record<string, unknown>;

function single(data: unknown): Row | null {
  if (!Array.isArray(data) || data.length !== 1) return null;
  const row: unknown = data[0];
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  return row as Row;
}

async function membershipHold(member: string): Promise<Hold | null> {
  const access = await readFinishSetupMembership(member);
  if (access.status === "granted") return null;
  return hold(access.status === "unresolved" ? access.reason : "no_grant_found");
}

// Only the same known operation can be recognized after an uncertain response.
// Never issue another write on an error path.
async function afterUncertainWrite(
  member: string, operationId: string, reason: string,
): Promise<FinishSetupProgress> {
  const check = await readFinishSetupReceipt(member);
  if (check.state === "verified" && check.operationId === operationId) {
    return { status: "verified_history", operationId };
  }
  return hold(reason);
}

async function finishActivation(
  member: string, operationId: string,
  expected?: {
    commitmentId: string; identityVersionId: string; reviewBinding: string;
    phone: string; zone: string; preference: string;
  },
): Promise<FinishSetupProgress> {
  let pending = await readPendingFinishSetupAcceptance(member, operationId);
  if (pending.state === "recheck_receipt") {
    const check = await readFinishSetupReceipt(member);
    if (check.state === "verified" && check.operationId === operationId) {
      return { status: "verified_history", operationId };
    }
    if (check.state !== "pending" || check.operationId !== operationId) return hold("receipt_changed");
    pending = await readPendingFinishSetupAcceptance(member, operationId);
  }
  if (pending.state !== "pending" || pending.operationId !== operationId) return hold("pending_unconfirmed");
  if (expected && (pending.commitmentId !== expected.commitmentId ||
      pending.identityVersionId !== expected.identityVersionId || pending.reviewBinding !== expected.reviewBinding ||
      pending.phoneE164 !== expected.phone || pending.timezone !== expected.zone ||
      pending.smsTimePreference !== expected.preference)) return hold("accepted_choices_changed");
  if (!validZone(pending.timezone) || !preferences.has(pending.smsTimePreference)) {
    return hold("invalid_saved_schedule");
  }

  // Fresh submit already checked membership before acceptance. Recheck live
  // entitlement and deletion immediately before a new activation. Pending
  // Resume already ran membershipHold on this same request.
  if (expected) {
    const deletionNow = await evaluateEntitlementRestorationForAccountDeletion(member);
    if (deletionNow.decision !== "allowed") return hold(deletionNow.decision);
    const blockedNow = await membershipHold(member);
    if (blockedNow) return blockedNow;
  }

  try {
    const { data, error, status } = await supabaseServer.rpc("sob_finish_setup_activate", {
      p_clerk_user_id: member,
      p_operation_id: operationId,
    });
    const row = error === null && status === 200 ? single(data) : null;
    switch (row?.result) {
      case "account_deletion_blocked":
      case "stale":
      case "unsafe":
      case "invalid":
      case "no_identity":
      case "no_commitment":
      case "active_goal":
      case "phone_in_use":
      case "consent_conflict":
      case "identity_conflict":
      case "audience_conflict":
      case "schedule_conflict":
      case "membership_conflict":
      case "consent_review_required":
        return hold(row.result);
      case "error": return hold("activation_error");
    }
    if (row?.result === "ok" && row.commitment_id === pending.commitmentId &&
        validId(row.season_id) && typeof row.replayed === "boolean") {
      return { status: "activation_confirmed", operationId, commitmentId: pending.commitmentId, seasonId: row.season_id };
    }
    if (row?.result === "conflict") {
      return afterUncertainWrite(member, operationId, "activation_conflict");
    }
  } catch {
    // Commit state is unknown. Only the guarded wrapper may confirm it on a future resume.
  }
  return afterUncertainWrite(member, operationId, "activation_unconfirmed");
}

async function submitFresh(member: string, input: Submit): Promise<FinishSetupProgress> {
  if (input.smsDisclosureAccepted !== true) return hold("missing_consent");
  const phone = phoneForSetup(input.phoneNumber);
  if (!phone) return hold("invalid_phone");
  if (!validId(input.identityVersionId) || !validId(input.commitmentId) ||
      !validTime(input.identityUpdatedAt) || !validTime(input.reviewAcknowledgedAt) ||
      typeof input.reviewBinding !== "string" || !/^[0-9a-f]{64}$/.test(input.reviewBinding)) {
    return hold("stale_review");
  }

  let metadata: Record<string, unknown>;
  try {
    metadata = await getClerkPublicMetadata(member);
  } catch {
    return hold("clerk_unavailable");
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return hold("clerk_unavailable");
  if (metadata.onboardingCompleted === true) return hold("historical_complete");
  if (metadata.onboardingCompleted != null && metadata.onboardingCompleted !== false) {
    return hold("completion_state_unclear");
  }

  const { data, error, status } = await supabaseServer
    .from("sms_audience")
    .select("clerk_user_id,timezone,sms_time_preference")
    .eq("clerk_user_id", member);
  if (error !== null || status !== 200 || !Array.isArray(data)) return hold("schedule_unreadable");
  const audience = single(data);
  if (data.length !== 0 && (!audience || audience.clerk_user_id !== member ||
      !("timezone" in audience) || !("sms_time_preference" in audience))) {
    return hold("schedule_unreadable");
  }
  const savedZone = audience?.timezone ?? metadata.timezone;
  const zone = savedZone ?? input.timezone;
  const preference = audience?.sms_time_preference ?? metadata.smsTimePreference ?? "morning";
  // confirmClerk can fill missing keys but will not replace an existing value.
  if (("phoneNumber" in metadata && metadata.phoneNumber !== phone) ||
      ("smsEnabled" in metadata && metadata.smsEnabled !== true) ||
      ("smsDisclosureAccepted" in metadata && metadata.smsDisclosureAccepted !== true) ||
      ("timezone" in metadata && metadata.timezone !== zone) ||
      ("smsTimePreference" in metadata && metadata.smsTimePreference !== preference)) {
    return hold("clerk_conflict");
  }
  if (!validZone(zone)) {
    return hold(savedZone === undefined || savedZone === null
      ? "timezone_required"
      : "invalid_saved_schedule");
  }
  if (typeof preference !== "string" || !preferences.has(preference)) return hold("invalid_preference");

  const blocked = await membershipHold(member);
  if (blocked) return blocked;
  const proposedId = crypto.randomUUID();
  let row: Row | null;
  try {
    const reply = await supabaseServer.rpc("sob_accept_onboarding_finish_setup", {
      p_clerk_user_id: member,
      p_operation_id: proposedId,
      p_operation_version: "sob-finish-v1",
      p_identity_version_id: input.identityVersionId,
      p_identity_updated_at: input.identityUpdatedAt,
      p_commitment_id: input.commitmentId,
      p_review_acknowledged_at: input.reviewAcknowledgedAt,
      p_review_binding: input.reviewBinding,
      p_phone_e164: phone,
      p_timezone: zone,
      p_sms_time_preference: preference,
      p_sms_disclosure_accepted: true,
      p_disclosure_shown_at: new Date().toISOString(),
    });
    row = reply.error === null && reply.status === 200 ? single(reply.data) : null;
  } catch {
    return afterUncertainWrite(member, proposedId, "accept_unconfirmed");
  }
  if (!row) return afterUncertainWrite(member, proposedId, "accept_unconfirmed");
  if (row.result !== "accepted") {
    switch (row.result) {
      case "already_verified": return hold("prior_verification");
      case "error": return hold("accept_error");
      case "account_deletion_blocked":
      case "phone_in_use":
      case "consent_conflict":
      case "stale":
      case "conflict":
      case "unsafe":
      case "invalid":
      case "no_identity":
      case "no_commitment":
      case "active_goal":
        return hold(row.result);
      default: return hold("accept_unconfirmed");
    }
  }
  if (!validId(row.operation_id) || row.commitment_id !== input.commitmentId ||
      typeof row.replayed !== "boolean" || !validTime(row.accepted_at) ||
      (!row.replayed && row.operation_id !== proposedId)) {
    return hold("accept_unconfirmed");
  }
  // A valid replay is the database's locked proof of the same accepted choices.
  return finishActivation(member, row.operation_id, {
    commitmentId: input.commitmentId, identityVersionId: input.identityVersionId,
    reviewBinding: input.reviewBinding, phone, zone, preference,
  });
}

// Server-only. The authenticated member is supplied separately by the future route.
// No result here authorizes a welcome page, Clerk projection, or coaching on its own.
async function runFinishSetupThroughActivation(
  authenticatedMember: string, command: Submit | Resume,
): Promise<FinishSetupProgress> {
  const member = authenticatedMember;
  if (typeof member !== "string" || !member || member.trim() !== member) return hold("unauthenticated");
  if (!command || command.renderedMemberId !== member) return hold("stale_form");
  try {
    const deletion = await evaluateEntitlementRestorationForAccountDeletion(member);
    if (deletion.decision !== "allowed") return hold(deletion.decision);

    const receipt = await readFinishSetupReceipt(member);
    if (receipt.state === "unreadable") return hold("receipt_unreadable");
    if (command.kind === "submit") {
      if (receipt.state === "pending") return hold("pending_requires_resume");
      if (receipt.state === "verified") return hold("prior_verification");
      if (receipt.state !== "absent") return hold("receipt_unreadable");
      return await submitFresh(member, command);
    }
    if (command.kind !== "resume" || !validId(command.expectedOperationId) ||
        Object.keys(command).some(k => !["kind", "renderedMemberId", "expectedOperationId"].includes(k))) {
      return hold("invalid_resume");
    }
    if ((receipt.state !== "pending" && receipt.state !== "verified") ||
        receipt.operationId !== command.expectedOperationId) {
      return hold("receipt_changed");
    }
    const blocked = await membershipHold(member);
    if (blocked) return blocked;
    if (receipt.state === "verified") return { status: "verified_history", operationId: receipt.operationId };
    return await finishActivation(member, receipt.operationId);
  } catch {
    return hold("setup_read_failed");
  }
}

type Activated = Extract<FinishSetupProgress, { status: "activation_confirmed" }>;
type History = Extract<FinishSetupProgress, { status: "verified_history" }>;

export type FinishSetupResult =
  | Hold
  | History
  | { status: "verified_enrolled"; operationId: string }
  | { status: "verified_off"; operationId: string };

const finalizeHolds = new Set([
  "invalid", "account_deletion_blocked", "error", "stale", "activation_unconfirmed",
  "identity_conflict", "consent_changed", "consent_conflict", "audience_conflict",
  "consent_review_required", "membership_conflict", "schedule_conflict",
]);

const eventKinds = new Set([
  "stop", "start", "revoke", "enable", "migration_baseline", "identity_created", "same_state",
]);

function objectRow(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Row;
}

function ownedExactly(data: unknown, member: string, present: boolean): boolean {
  if (!Array.isArray(data)) return false;
  return present ? single(data)?.clerk_user_id === member : data.length === 0;
}

async function historyOrHold(
  member: string, operationId: string, reason: string,
): Promise<History | Hold> {
  const receipt = await readFinishSetupReceipt(member);
  if (receipt.state === "verified" && receipt.operationId === operationId) {
    return { status: "verified_history", operationId };
  }
  return hold(reason);
}

// Compare the stored timestamptz column in PostgreSQL against the ORIGINAL
// boundary string. Never order wire strings or round-trip through a JS Date.
// A matching snapshot is a precondition only. Finalize rechecks under lock.
async function checkConsentTime(
  member: string, activation: Activated, enabled: boolean, liveAfter: string,
): Promise<Hold | History | null> {
  const { operationId, commitmentId } = activation;
  const query = supabaseServer
    .from("sob_onboarding_finish_acceptance")
    .select("clerk_user_id,operation_id,operation_version,commitment_id,verified_at")
    .eq("clerk_user_id", member)
    .eq("operation_id", operationId)
    .eq("operation_version", "sob-finish-v1")
    .eq("commitment_id", commitmentId)
    .is("verified_at", null);
  const reply = await (enabled
    ? query.eq("accepted_sms_eligible_after", liveAfter)
    : query.lt("accepted_sms_eligible_after", liveAfter));
  if (reply.error !== null || reply.status !== 200 || !Array.isArray(reply.data)) {
    return hold("consent_time_unreadable");
  }
  if (reply.data.length === 0) {
    return historyOrHold(member, operationId, "consent_time_unconfirmed");
  }
  const row = single(reply.data);
  if (!row || row.clerk_user_id !== member || row.operation_id !== operationId ||
      row.operation_version !== "sob-finish-v1" || row.commitment_id !== commitmentId ||
      row.verified_at !== null) return hold("consent_time_unreadable");
  return null;
}

type LiveConsentSnapshot = {
  enabled: boolean;
  boundary: Row;
  zone: string;
  preference: string;
};

async function readLiveConsentSnapshot(
  member: string,
  pending: Extract<PendingFinishSetupAcceptance, { state: "pending" }>,
): Promise<LiveConsentSnapshot | Hold> {
  const [byMember, byPhone, audienceMember, audiencePhone] = await Promise.all([
    supabaseServer.from("sms_identities")
      .select("clerk_user_id,phone_number,sms_enabled,stopped_at,sms_consent_boundary")
      .eq("clerk_user_id", member),
    supabaseServer.from("sms_identities").select("clerk_user_id")
      .eq("phone_number", pending.phoneE164),
    supabaseServer.from("sms_audience")
      .select("clerk_user_id,phone_number,sms_enabled,stopped_at,timezone,sms_time_preference,summitt_subscribed")
      .eq("clerk_user_id", member),
    supabaseServer.from("sms_audience").select("clerk_user_id")
      .eq("phone_number", pending.phoneE164),
  ]);
  if (byMember.error !== null || byMember.status !== 200 || !Array.isArray(byMember.data) ||
      byPhone.error !== null || byPhone.status !== 200 || !Array.isArray(byPhone.data)) {
    return hold("identity_unreadable");
  }
  const identity = single(byMember.data);
  if (!identity || identity.clerk_user_id !== member || identity.phone_number !== pending.phoneE164 ||
      typeof identity.sms_enabled !== "boolean" || !ownedExactly(byPhone.data, member, true)) {
    return hold("identity_conflict");
  }
  if (audienceMember.error !== null || audienceMember.status !== 200 ||
      !Array.isArray(audienceMember.data) || audiencePhone.error !== null ||
      audiencePhone.status !== 200 || !Array.isArray(audiencePhone.data)) {
    return hold("schedule_unreadable");
  }
  const hasAudience = audienceMember.data.length !== 0;
  const audience = single(audienceMember.data);
  if (!ownedExactly(audiencePhone.data, member, hasAudience) ||
      (hasAudience && (!audience || audience.clerk_user_id !== member ||
        audience.phone_number !== pending.phoneE164 ||
        typeof audience.summitt_subscribed !== "boolean"))) return hold("audience_conflict");

  const boundary = objectRow(identity.sms_consent_boundary);
  const event = objectRow(boundary?.last_event);
  if (!boundary || boundary.version !== "sms_consent_boundary_v1" || !event ||
      typeof event.kind !== "string" || !eventKinds.has(event.kind) ||
      !validTime(boundary.eligible_after) || !validTime(event.ordered_at) ||
      !validTime(event.applied_at)) return hold("consent_conflict");

  const enabled = identity.sms_enabled;
  if (enabled) {
    if (identity.stopped_at !== null || event.kind === "stop" || event.kind === "revoke" ||
        (audience && (audience.sms_enabled !== true || audience.stopped_at !== null))) {
      return hold("consent_conflict");
    }
    if (audience && audience.summitt_subscribed !== true) return hold("membership_conflict");
  } else {
    if (!validTime(identity.stopped_at) ||
        !["stop", "revoke", "same_state"].includes(event.kind) ||
        (audience && (audience.sms_enabled !== false || !validTime(audience.stopped_at)))) {
      return hold("consent_conflict");
    }
  }

  const zone = !audience || audience.timezone === null ? pending.timezone : audience.timezone;
  const preference = !audience || audience.sms_time_preference === null
    ? pending.smsTimePreference : audience.sms_time_preference;
  if (!validZone(zone) || typeof preference !== "string" || !preferences.has(preference)) {
    return hold("schedule_conflict");
  }
  return { enabled, boundary, zone, preference };
}

function consentSnapshotMatches(
  live: LiveConsentSnapshot,
  expected: { enabled: boolean; boundary: Row; zone: string; preference: string },
): boolean {
  const liveEvent = objectRow(live.boundary.last_event);
  const expectedEvent = objectRow(expected.boundary.last_event);
  return live.enabled === expected.enabled &&
    live.zone === expected.zone &&
    live.preference === expected.preference &&
    live.boundary.eligible_after === expected.boundary.eligible_after &&
    liveEvent?.kind === expectedEvent?.kind &&
    liveEvent?.ordered_at === expectedEvent?.ordered_at &&
    liveEvent?.applied_at === expectedEvent?.applied_at;
}

// Server-only. Never send the expected values, Clerk metadata or patch to the client.
async function confirmClerk(
  member: string,
  fields: Row,
  beforePatch?: () => Promise<Hold | null>,
): Promise<Hold | null> {
  const expected = { ...fields };
  try {
    const before = objectRow(await getClerkPublicMetadata(member));
    if (!before) return hold("clerk_unavailable");
    if (before.summittSubscribed !== true) return hold("subscription_projection_stale");

    if ("currentDay" in before) {
      if (typeof before.currentDay !== "number" || !Number.isFinite(before.currentDay) ||
          before.currentDay <= 0) return hold("clerk_conflict");
      expected.currentDay = before.currentDay;
    } else {
      expected.currentDay = 1;
    }
    if ("smsStopHelpDisclosureShownAt" in before && "smsStopHelpDisclosureShownAt" in expected) {
      if (!validTime(before.smsStopHelpDisclosureShownAt)) return hold("clerk_conflict");
      expected.smsStopHelpDisclosureShownAt = before.smsStopHelpDisclosureShownAt;
    }

    const patch: Row = {};
    for (const [key, value] of Object.entries(expected)) {
      if (before[key] === value) continue;
      if (key in before && !(key === "onboardingCompleted" && before[key] === false)) {
        return hold("clerk_conflict");
      }
      patch[key] = value;
    }
    if (Object.keys(patch).length === 0) return null;
    if (beforePatch) {
      const blocked = await beforePatch();
      if (blocked) return blocked;
    }
    try {
      const client = await clerkClient();
      await client.users.updateUserMetadata(member, { publicMetadata: patch });
    } catch {
      // A lost reply may have committed. Do not send a second patch.
    }
    const after = objectRow(await getClerkPublicMetadata(member));
    if (!after || after.summittSubscribed !== true ||
        !Object.entries(expected).every(([key, value]) => after[key] === value)) {
      return hold("clerk_unconfirmed");
    }
    return null;
  } catch {
    return hold("clerk_unconfirmed");
  }
}

async function finalizeSetup(
  member: string, operationId: string, boundary: Row, enabled: boolean,
  zone: string, preference: string,
): Promise<FinishSetupResult> {
  let row: Row | null = null;
  try {
    const reply = await supabaseServer.rpc("sob_finish_setup_finalize", {
      p_clerk_user_id: member,
      p_operation_id: operationId,
      p_expected_sms_consent_boundary: boundary,
      p_expected_sms_enabled: enabled,
      p_expected_timezone: zone,
      p_expected_sms_time_preference: preference,
    });
    if (reply.error === null && reply.status === 200) row = single(reply.data);
  } catch {
    // Use the same receipt check as for a missing or ambiguous result.
  }
  if (row?.result === "verified_enrolled" && enabled) {
    return { status: "verified_enrolled", operationId };
  }
  if (row?.result === "verified_off" && !enabled) {
    return { status: "verified_off", operationId };
  }
  if (typeof row?.result === "string" && finalizeHolds.has(row.result)) return hold(row.result);
  return historyOrHold(member, operationId, "finalize_unconfirmed");
}

async function finishAfterActivation(
  member: string, activation: Activated,
): Promise<FinishSetupResult> {
  const { operationId, commitmentId } = activation;
  const pending = await readPendingFinishSetupAcceptance(member, operationId);
  if (pending.state === "recheck_receipt") {
    return historyOrHold(member, operationId, "pending_unconfirmed");
  }
  if (pending.state !== "pending" || pending.operationId !== operationId ||
      pending.commitmentId !== commitmentId) return hold("pending_unconfirmed");

  const live = await readLiveConsentSnapshot(member, pending);
  if ("status" in live) return live;
  const { enabled, boundary, zone, preference } = live;

  const deletion = await evaluateEntitlementRestorationForAccountDeletion(member);
  if (deletion.decision !== "allowed") return hold(deletion.decision);
  const timeCheck = await checkConsentTime(member, activation, enabled, String(boundary.eligible_after));
  if (timeCheck) return timeCheck;

  const expected: Row = {
    onboardingCompleted: true,
    timezone: zone,
    phoneNumber: pending.phoneE164,
    smsEnabled: enabled,
    smsTimePreference: preference,
  };
  if (enabled) {
    expected.smsDisclosureAccepted = true;
    expected.smsStopHelpDisclosureShownAt = pending.disclosureShownAt;
  }
  const clerkHold = await confirmClerk(member, expected, async () => {
    const latestPending = await readPendingFinishSetupAcceptance(member, operationId);
    if (latestPending.state !== "pending") return hold("pending_unconfirmed");
    const latest = await readLiveConsentSnapshot(member, latestPending);
    if ("status" in latest) return latest;
    if (!consentSnapshotMatches(latest, { enabled, boundary, zone, preference })) {
      return hold(latest.enabled === enabled ? "consent_changed" : "consent_conflict");
    }
    return null;
  });
  if (clerkHold) return clerkHold;

  const afterPending = await readPendingFinishSetupAcceptance(member, operationId);
  if (afterPending.state === "recheck_receipt") {
    return historyOrHold(member, operationId, "pending_unconfirmed");
  }
  if (afterPending.state !== "pending") return hold("pending_unconfirmed");
  const afterLive = await readLiveConsentSnapshot(member, afterPending);
  if ("status" in afterLive) return afterLive;
  if (!consentSnapshotMatches(afterLive, { enabled, boundary, zone, preference })) {
    return hold(afterLive.enabled === enabled ? "consent_changed" : "consent_conflict");
  }

  const blocked = await membershipHold(member);
  if (blocked) return blocked;

  const result = await finalizeSetup(member, operationId, boundary, enabled, zone, preference);
  if (result.status === "hold" || result.status === "verified_history") return result;
  // Only the request that actually verified may run these existing idempotent effects.
  if (result.status === "verified_enrolled") {
    try { await loadOrCreateSmsDeliveryState(member); } catch { /* non-fatal */ }
  }
  try { await seedOnboardingVictoryMilestones({ clerkUserId: member }); } catch { /* non-fatal */ }
  return result;
}

export async function runFinishSetup(
  authenticatedMember: string, command: Submit | Resume,
): Promise<FinishSetupResult> {
  const progress = await runFinishSetupThroughActivation(authenticatedMember, command);
  if (progress.status !== "activation_confirmed") return progress;
  try {
    return await finishAfterActivation(authenticatedMember, progress);
  } catch {
    return hold("setup_read_failed");
  }
}

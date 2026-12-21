import "server-only";

import { supabaseServer } from "@/lib/supabase-server";

export type FinishSetupReceipt =
  | { state: "absent" }
  | { state: "pending"; operationId: string }
  | { state: "verified"; operationId: string }
  | { state: "unreadable" };

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

// Callers must supply the trusted server-side member ID. This is a snapshot.
// Absence preserves legacy handling. Verification alone never grants access or SMS.
export async function readFinishSetupReceipt(
  clerkUserId: string,
): Promise<FinishSetupReceipt> {
  if (typeof clerkUserId !== "string" || !clerkUserId || clerkUserId.trim() !== clerkUserId) {
    return { state: "unreadable" };
  }

  try {
    const { data, error, status } = await supabaseServer
      .from("sob_onboarding_finish_acceptance")
      .select("operation_id,operation_version,verified_at")
      .eq("clerk_user_id", clerkUserId);

    if (error !== null || status !== 200 || !Array.isArray(data)) {
      return { state: "unreadable" };
    }
    if (data.length === 0) return { state: "absent" };
    if (data.length !== 1) return { state: "unreadable" };

    const row: unknown = data[0];
    if (
      !row || typeof row !== "object" || Array.isArray(row) ||
      !("operation_version" in row) || row.operation_version !== "sob-finish-v1" ||
      !("operation_id" in row) || typeof row.operation_id !== "string" ||
      !uuid.test(row.operation_id) || !("verified_at" in row)
    ) {
      return { state: "unreadable" };
    }

    if (row.verified_at === null) {
      return { state: "pending", operationId: row.operation_id };
    }
    // Check the wire value only. Never use JS time for database equality.
    if (
      typeof row.verified_at !== "string" ||
      !timestamp.test(row.verified_at) ||
      !Number.isFinite(Date.parse(row.verified_at))
    ) {
      return { state: "unreadable" };
    }
    return { state: "verified", operationId: row.operation_id };
  } catch {
    return { state: "unreadable" };
  }
}

export type PendingFinishSetupAcceptance =
  | { state: "recheck_receipt" }
  | { state: "unreadable" }
  | {
      state: "pending";
      operationId: string;
      identityVersionId: string;
      identityUpdatedAt: string;
      commitmentId: string;
      reviewAcknowledgedAt: string;
      reviewBinding: string;
      phoneE164: string;
      acceptedSmsEligibleAfter: string;
      timezone: string;
      smsTimePreference: string;
      disclosureShownAt: string;
    };

function isReceiptTimestamp(value: unknown): value is string {
  return typeof value === "string" && timestamp.test(value) && Number.isFinite(Date.parse(value));
}

// Only for a trusted member and operation already identified by the server.
// Private snapshot. Never serialize to a client or log. Recheck live consent and access.
export async function readPendingFinishSetupAcceptance(
  clerkUserId: string,
  operationId: string,
): Promise<PendingFinishSetupAcceptance> {
  if (
    typeof clerkUserId !== "string" || !clerkUserId || clerkUserId.trim() !== clerkUserId ||
    typeof operationId !== "string" || !uuid.test(operationId)
  ) {
    return { state: "unreadable" };
  }

  try {
    const { data, error, status } = await supabaseServer
      .from("sob_onboarding_finish_acceptance")
      .select(
        "clerk_user_id,operation_id,operation_version,verified_at,identity_version_id,identity_updated_at,commitment_id,review_acknowledged_at,review_binding,phone_e164,accepted_sms_eligible_after,timezone,sms_time_preference,sms_disclosure_accepted,disclosure_shown_at",
      )
      .eq("clerk_user_id", clerkUserId)
      .eq("operation_id", operationId)
      .eq("operation_version", "sob-finish-v1")
      .is("verified_at", null);

    if (error !== null || status !== 200 || !Array.isArray(data)) {
      return { state: "unreadable" };
    }
    // Another request may have finished. A miss never authorizes starting over.
    if (data.length === 0) return { state: "recheck_receipt" };
    if (data.length !== 1) return { state: "unreadable" };

    const row: unknown = data[0];
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      return { state: "unreadable" };
    }
    const r = row as Record<string, unknown>;
    if (
      r.clerk_user_id !== clerkUserId || r.operation_id !== operationId ||
      r.operation_version !== "sob-finish-v1" || r.verified_at !== null ||
      typeof r.identity_version_id !== "string" || !uuid.test(r.identity_version_id) ||
      typeof r.commitment_id !== "string" || !uuid.test(r.commitment_id) ||
      typeof r.review_binding !== "string" || !/^[0-9a-f]{64}$/.test(r.review_binding) ||
      typeof r.phone_e164 !== "string" || !/^\+[0-9]{11,15}$/.test(r.phone_e164) ||
      r.sms_disclosure_accepted !== true ||
      typeof r.timezone !== "string" || !r.timezone || r.timezone.trim() !== r.timezone ||
      typeof r.sms_time_preference !== "string" || !r.sms_time_preference ||
      r.sms_time_preference.trim() !== r.sms_time_preference ||
      !isReceiptTimestamp(r.identity_updated_at) ||
      !isReceiptTimestamp(r.review_acknowledged_at) ||
      !isReceiptTimestamp(r.accepted_sms_eligible_after) ||
      !isReceiptTimestamp(r.disclosure_shown_at)
    ) {
      return { state: "unreadable" };
    }

    return {
      state: "pending",
      operationId,
      identityVersionId: r.identity_version_id,
      identityUpdatedAt: r.identity_updated_at,
      commitmentId: r.commitment_id,
      reviewAcknowledgedAt: r.review_acknowledged_at,
      reviewBinding: r.review_binding,
      phoneE164: r.phone_e164,
      acceptedSmsEligibleAfter: r.accepted_sms_eligible_after,
      timezone: r.timezone,
      smsTimePreference: r.sms_time_preference,
      disclosureShownAt: r.disclosure_shown_at,
    };
  } catch {
    return { state: "unreadable" };
  }
}

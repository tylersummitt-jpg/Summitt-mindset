import { supabaseServer } from "./supabase-server";
import { getClerkPublicMetadata } from "./clerk-rest";
import { hasUnresolvedAccountDeletionRequest } from "./account-deletion/deletion-guards";
import { isSubscribedFromPublicMetadata } from "./onboarding-subscription-metadata";

type SyncParams = {
  userId: string;
  phoneNumber?: string | null;
  smsEnabled?: boolean | null;
  /**
   * Audience stop timestamp.
   * - string → set `stopped_at`
   * - null → clear `stopped_at` (START / resume)
   * - undefined → leave `stopped_at` unchanged
   */
  stoppedAt?: string | null;
  timezone?: string | null;
  smsTimePreference?: string | null;
  summittSubscribed?: boolean | null;
};

/**
 * Explicit true/false is written as given.
 * An omitted flag is read from Clerk with the shared entitlement rule.
 * A failed read is omitted so a temporary Clerk failure does not stamp the replica false.
 */
async function resolveSummittSubscribedFlag(
  userId: string,
  summittSubscribed: boolean | null | undefined
): Promise<boolean | undefined> {
  if (summittSubscribed === true || summittSubscribed === false) {
    return summittSubscribed;
  }
  try {
    const md = await getClerkPublicMetadata(userId);
    return isSubscribedFromPublicMetadata(md);
  } catch (e) {
    console.error(
      "[syncSmsAudience] could not read Clerk for summittSubscribed",
      e
    );
    return undefined;
  }
}

/** E.164 or null; prefers explicit param, then sms_identities. */
async function resolveAudiencePhoneNumber(
  userId: string,
  explicit: string | null | undefined
): Promise<string | null> {
  const trimmed =
    typeof explicit === "string" && explicit.trim().length > 0
      ? explicit.trim()
      : null;
  if (trimmed) return trimmed;

  const { data, error } = await supabaseServer
    .from("sms_identities")
    .select("phone_number")
    .eq("clerk_user_id", userId)
    .maybeSingle();

  if (error) {
    console.error("[syncSmsAudience] phone lookup failed", userId, error);
    return null;
  }

  const p = data?.phone_number;
  return typeof p === "string" && p.trim().length > 0 ? p.trim() : null;
}

/** Apply stopped_at only when the caller explicitly passed stoppedAt (including null to clear). */
export function applyStoppedAtToAudiencePayload(
  payload: Record<string, unknown>,
  stoppedAt: string | null | undefined
): void {
  if (stoppedAt !== undefined) {
    payload.stopped_at = stoppedAt;
  }
}

export async function syncSmsAudience(params: SyncParams): Promise<void> {
  const {
    userId,
    phoneNumber,
    smsEnabled,
    stoppedAt,
    timezone,
    smsTimePreference,
    summittSubscribed,
  } = params;

  const unresolvedDeletion = await hasUnresolvedAccountDeletionRequest(userId);
  if (unresolvedDeletion) {
    // APP-041B2a: never re-enable or clear STOP while deletion is unresolved.
    // Update-only disable path; never upsert from identity phone.
    if (smsEnabled === true || stoppedAt === null) {
      console.warn(
        "[syncSmsAudience] blocked enable/clear-stop during account deletion",
        userId
      );
      return;
    }

    const resolvedSubscribed = await resolveSummittSubscribedFlag(
      userId,
      summittSubscribed
    );
    const updatePayload: Record<string, unknown> = {
      sms_enabled: false,
    };
    if (resolvedSubscribed !== undefined) {
      updatePayload.summitt_subscribed = resolvedSubscribed;
    }
    if (stoppedAt !== undefined) {
      applyStoppedAtToAudiencePayload(updatePayload, stoppedAt);
    }
    if (timezone != null) updatePayload.timezone = timezone;
    if (smsTimePreference != null) {
      updatePayload.sms_time_preference = smsTimePreference;
    }

    const { error } = await supabaseServer
      .from("sms_audience")
      .update(updatePayload)
      .eq("clerk_user_id", userId);

    if (error) {
      console.error("[syncSmsAudience] deletion-aware update failed", error);
    }
    return;
  }

  const resolvedSubscribed = await resolveSummittSubscribedFlag(
    userId,
    summittSubscribed
  );

  const resolvedPhone = await resolveAudiencePhoneNumber(userId, phoneNumber);

  if (!resolvedPhone) {
    const updatePayload: Record<string, unknown> = {};
    if (resolvedSubscribed !== undefined) {
      updatePayload.summitt_subscribed = resolvedSubscribed;
    }
    if (smsEnabled != null) updatePayload.sms_enabled = smsEnabled;
    applyStoppedAtToAudiencePayload(updatePayload, stoppedAt);
    if (timezone != null) updatePayload.timezone = timezone;
    if (smsTimePreference != null)
      updatePayload.sms_time_preference = smsTimePreference;

    if (Object.keys(updatePayload).length === 0) return;

    const { error } = await supabaseServer
      .from("sms_audience")
      .update(updatePayload)
      .eq("clerk_user_id", userId);

    if (error) {
      console.error("[syncSmsAudience]", error);
    }
    return;
  }

  const payload: Record<string, unknown> = {
    clerk_user_id: userId,
    phone_number: resolvedPhone,
  };
  if (resolvedSubscribed !== undefined) {
    payload.summitt_subscribed = resolvedSubscribed;
  }

  if (smsEnabled != null) payload.sms_enabled = smsEnabled;
  applyStoppedAtToAudiencePayload(payload, stoppedAt);
  if (timezone != null) payload.timezone = timezone;
  if (smsTimePreference != null)
    payload.sms_time_preference = smsTimePreference;

  const { error } = await supabaseServer
    .from("sms_audience")
    .upsert(payload, { onConflict: "clerk_user_id" });

  if (error) {
    console.error("[syncSmsAudience]", error);
  }
}

const SMS_AUDIENCE_PAGE_SIZE = 500;

export type SmsAudienceDeliveryRow = {
  clerk_user_id: string;
  phone_number: string | null;
  sms_enabled: boolean | null;
  stopped_at: string | null;
  timezone: string | null;
  summitt_subscribed: boolean | null;
};

/** Walk every subscribed, SMS-enabled member. A failed page is not a complete audience. */
export async function loadEnabledSubscribedSmsAudience(args: {
  requireNotStopped: boolean;
}): Promise<{ ok: true; rows: SmsAudienceDeliveryRow[] } | { ok: false; error: string }> {
  const rows: SmsAudienceDeliveryRow[] = [];
  let after: string | null = null;
  for (;;) {
    let query = supabaseServer
      .from("sms_audience")
      .select("clerk_user_id, phone_number, sms_enabled, stopped_at, timezone, summitt_subscribed")
      .eq("summitt_subscribed", true)
      .eq("sms_enabled", true)
      .order("clerk_user_id", { ascending: true })
      .limit(SMS_AUDIENCE_PAGE_SIZE);
    if (args.requireNotStopped) query = query.is("stopped_at", null);
    if (after) query = query.gt("clerk_user_id", after);
    const { data, error } = await query;
    if (error) return { ok: false, error: error.message };
    const page = (data ?? []) as SmsAudienceDeliveryRow[];
    rows.push(...page);
    if (page.length < SMS_AUDIENCE_PAGE_SIZE) return { ok: true, rows };
    const last = page[page.length - 1]?.clerk_user_id;
    if (!last || last === after) return { ok: false, error: "sms_audience_page_did_not_advance" };
    after = last;
  }
}

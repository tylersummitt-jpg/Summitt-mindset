import "server-only";

import { updateClerkPublicMetadata } from "@/lib/clerk-public-metadata";
import { syncSmsAudience } from "@/lib/sms-audience-sync";
import { supabaseServer } from "@/lib/supabase-server";

/**
 * The only permanent SMS stop writes.
 * Exact keyword STOP and Tyler "STOP TEXTS" both call this.
 * Clerk and sms_audience are projections of the database row.
 */

export type SmsConsentWriteResult = {
  ok: boolean;
  outcome: string;
  applied: boolean;
};

function missingConsentFunction(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const message = error.message ?? "";
  return (
    error.code === "42883" ||
    error.code === "PGRST202" ||
    /does not exist|schema cache/i.test(message)
  );
}

export async function applySmsConsentTransition(args: {
  userId: string;
  phoneNumber: string;
  kind: "stop" | "start";
  messageSid?: string | null;
  command?: string | null;
}): Promise<SmsConsentWriteResult> {
  const userId = args.userId.trim();
  const phoneNumber = args.phoneNumber.trim();
  if (!userId || !phoneNumber) {
    throw new Error("canonical_stop_missing_target");
  }
  if (typeof supabaseServer.rpc !== "function") {
    return { ok: false, outcome: "consent_function_missing", applied: false };
  }
  const { data, error } = await supabaseServer.rpc("v2_apply_sms_consent_transition", {
    p_clerk_user_id: userId,
    p_phone_number: phoneNumber,
    p_kind: args.kind,
    p_message_sid: args.messageSid?.trim() || null,
    p_command: args.command?.trim() || null,
  });
  if (error) {
    if (missingConsentFunction(error)) {
      return { ok: false, outcome: "consent_function_missing", applied: false };
    }
    throw new Error(error.message || "sms_consent_not_persisted");
  }
  const row = (data ?? null) as { ok?: boolean; outcome?: string; applied?: boolean } | null;
  if (!row || row.ok !== true) {
    return {
      ok: false,
      outcome: typeof row?.outcome === "string" ? row.outcome : "sms_consent_not_persisted",
      applied: false,
    };
  }
  return {
    ok: true,
    outcome: typeof row.outcome === "string" ? row.outcome : "applied",
    applied: row.applied === true,
  };
}

export async function applyCanonicalSmsStop(args: {
  userId: string;
  phoneNumber: string;
  messageSid?: string | null;
  command?: string | null;
}): Promise<SmsConsentWriteResult> {
  const userId = args.userId.trim();
  const phoneNumber = args.phoneNumber.trim();
  if (!userId || !phoneNumber) {
    throw new Error("canonical_stop_missing_target");
  }

  const consent = await applySmsConsentTransition({
    userId,
    phoneNumber,
    kind: "stop",
    messageSid: args.messageSid,
    command: args.command ?? (args.messageSid ? "STOP" : "admin"),
  });
  if (consent.outcome === "obsolete") {
    return consent;
  }
  if (!consent.ok && consent.outcome !== "consent_function_missing") {
    throw new Error(`canonical_stop_not_persisted:${consent.outcome}`);
  }

  if (consent.outcome === "consent_function_missing") {
    const legacy = { sms_enabled: false, stopped_at: new Date().toISOString() };
    const { data, error } = await supabaseServer
      .from("sms_identities")
      .update(legacy)
      .eq("phone_number", phoneNumber)
      .select("phone_number")
      .maybeSingle();
    if (error || !data) {
      throw new Error("canonical_stop_not_persisted");
    }
  }

  const expected = { sms_enabled: false, stopped_at: new Date().toISOString() };
  const { data: identity, error: readError } = await supabaseServer
    .from("sms_identities")
    .select("sms_enabled, stopped_at")
    .eq("phone_number", phoneNumber)
    .maybeSingle();
  if (
    readError ||
    !identity ||
    identity.sms_enabled !== expected.sms_enabled ||
    typeof identity.stopped_at !== "string"
  ) {
    throw new Error("canonical_stop_not_persisted");
  }

  await updateClerkPublicMetadata(userId, {
    smsEnabled: false,
    smsStoppedAt: new Date().toISOString(),
  });

  await syncSmsAudience({
    userId,
    phoneNumber,
    smsEnabled: false,
    stoppedAt: identity.stopped_at,
    timezone: null,
    smsTimePreference: null,
    summittSubscribed: null,
  });
  return consent.ok ? consent : { ok: true, outcome: "applied", applied: true };
}

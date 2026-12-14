import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import type { PrivateFeedbackSubmission, StorySubmission } from "./feedback-contract";

export type CustomerVoiceResult =
  | {
      ok: true;
      outcome: string;
      id: string | null;
      disposition: "private" | "permissioned";
      acceptedQuote: string | null;
      acceptedDisplayName: string | null;
      anonymousAttribution: boolean;
      websitePermission: boolean;
      marketingPermission: boolean;
      acceptedRating: number | null;
    }
  | { ok: false; reason: string; status: number };

type RpcRow = {
  outcome?: string;
  id?: string | null;
  disposition?: string | null;
  show?: boolean;
  milestone_key?: string | null;
  kind?: string | null;
  status?: string | null;
  accepted_quote?: string | null;
  accepted_display_name?: string | null;
  anonymous_attribution?: boolean;
  website_permission?: boolean;
  marketing_permission?: boolean;
  accepted_rating?: number | null;
};

function mapOutcome(data: RpcRow | null, error: { message?: string } | null): CustomerVoiceResult {
  const message = error?.message ?? "";
  if (message.includes("customer_voice_account_deletion")) {
    return { ok: false, reason: "account_deletion_in_progress", status: 409 };
  }
  if (message.includes("customer_voice_invitation")) {
    return { ok: false, reason: "invitation_invalid", status: 409 };
  }
  if (error) {
    return { ok: false, reason: "db_write_failed", status: 500 };
  }
  const outcome = data?.outcome;
  if (outcome === "inserted" || outcome === "replayed") {
    const disposition = data?.disposition === "permissioned" ? "permissioned" : "private";
    return {
      ok: true,
      outcome,
      id: data?.id ?? null,
      disposition,
      acceptedQuote: data?.accepted_quote ?? null,
      acceptedDisplayName: data?.accepted_display_name ?? null,
      anonymousAttribution: data?.anonymous_attribution === true,
      websitePermission: data?.website_permission === true,
      marketingPermission: data?.marketing_permission === true,
      acceptedRating: typeof data?.accepted_rating === "number" ? data.accepted_rating : null,
    };
  }
  if (outcome === "invalid") {
    return { ok: false, reason: "invalid_body", status: 400 };
  }
  if (outcome === "conflict") {
    return { ok: false, reason: "idempotency_conflict", status: 409 };
  }
  if (outcome === "invitation_invalid") {
    return { ok: false, reason: "invitation_invalid", status: 409 };
  }
  if (outcome === "account_deletion") {
    return { ok: false, reason: "account_deletion_in_progress", status: 409 };
  }
  return { ok: false, reason: "db_write_failed", status: 500 };
}

export async function submitPrivateFeedback(input: {
  clerkUserId: string;
  submission: PrivateFeedbackSubmission;
}): Promise<CustomerVoiceResult> {
  const { submission } = input;
  const { data, error } = await supabaseServer.rpc("submit_customer_voice_feedback", {
    p_clerk_user_id: input.clerkUserId,
    p_source: submission.source,
    p_moment: submission.moment,
    p_rating: submission.rating,
    p_reason_code: submission.reasonCode,
    p_message: submission.message,
    p_day_number: submission.dayNumber,
    p_idempotency_key: submission.idempotencyKey,
    p_invitation_id: submission.invitationId,
  });
  return mapOutcome((data ?? null) as RpcRow | null, error);
}

export async function submitMemberStory(input: {
  clerkUserId: string;
  submission: StorySubmission;
}): Promise<CustomerVoiceResult> {
  const { submission } = input;
  const { data, error } = await supabaseServer.rpc("submit_customer_voice_story", {
    p_clerk_user_id: input.clerkUserId,
    p_quote: submission.quote,
    p_display_name: submission.displayName,
    p_website_permission: submission.websitePermission,
    p_marketing_permission: submission.marketingPermission,
    p_anonymous_attribution: submission.anonymousAttribution,
    p_idempotency_key: submission.idempotencyKey,
    p_invitation_id: submission.invitationId,
  });
  return mapOutcome((data ?? null) as RpcRow | null, error);
}

export async function claimCustomerVoiceInvitation(input: {
  clerkUserId: string;
  experienceDay: number | null;
}): Promise<
  | { ok: true; show: boolean; outcome: string; id?: string | null; milestoneKey?: string | null; kind?: string | null }
  | { ok: false; reason: string; status: number }
> {
  const { data, error } = await supabaseServer.rpc("claim_customer_voice_invitation", {
    p_clerk_user_id: input.clerkUserId,
    p_experience_day: input.experienceDay,
    p_channel: "web",
  });
  if (error?.message?.includes("customer_voice_account_deletion")) {
    return { ok: false, reason: "account_deletion_in_progress", status: 409 };
  }
  if (error) return { ok: false, reason: "db_write_failed", status: 500 };
  const row = (data ?? null) as RpcRow | null;
  if (!row?.outcome) return { ok: false, reason: "db_write_failed", status: 500 };
  return {
    ok: true,
    show: row.show === true,
    outcome: row.outcome,
    id: row.show === true ? row.id ?? null : null,
    milestoneKey: row.show === true ? row.milestone_key ?? null : null,
    kind: row.show === true ? row.kind ?? null : null,
  };
}

export async function acknowledgeCustomerVoicePresentation(input: {
  clerkUserId: string;
  invitationId: string;
}): Promise<CustomerVoiceResult> {
  const { data, error } = await supabaseServer.rpc("acknowledge_customer_voice_presentation", {
    p_clerk_user_id: input.clerkUserId,
    p_invitation_id: input.invitationId,
  });
  return mapClosed(data as RpcRow | null, error);
}

export async function closeCustomerVoiceInvitation(input: {
  clerkUserId: string;
  invitationId: string;
  closure: "dismissed" | "declined";
}): Promise<CustomerVoiceResult> {
  const { data, error } = await supabaseServer.rpc("close_customer_voice_invitation", {
    p_clerk_user_id: input.clerkUserId,
    p_invitation_id: input.invitationId,
    p_closure: input.closure,
  });
  return mapClosed(data as RpcRow | null, error);
}

export async function setCustomerVoiceProactiveOptOut(input: {
  clerkUserId: string;
  optedOut: boolean;
}): Promise<CustomerVoiceResult> {
  const { data, error } = await supabaseServer.rpc("set_customer_voice_proactive_preference", {
    p_clerk_user_id: input.clerkUserId,
    p_opt_out: input.optedOut,
  });
  return mapClosed(data as RpcRow | null, error);
}

export async function withdrawCustomerVoicePermission(input: {
  clerkUserId: string;
  testimonialId: string;
  scope: "all" | "website" | "marketing";
}): Promise<CustomerVoiceResult> {
  const { data, error } = await supabaseServer.rpc("withdraw_customer_voice_permission", {
    p_clerk_user_id: input.clerkUserId,
    p_testimonial_id: input.testimonialId,
    p_scope: input.scope,
  });
  return mapClosed(data as RpcRow | null, error);
}

function mapClosed(data: RpcRow | null, error: { message?: string } | null): CustomerVoiceResult {
  const message = error?.message ?? "";
  if (message.includes("customer_voice_account_deletion")) {
    return { ok: false, reason: "account_deletion_in_progress", status: 409 };
  }
  if (error) return { ok: false, reason: "db_write_failed", status: 500 };
  if (
    data?.outcome === "ok" ||
    data?.outcome === "presented" ||
    data?.outcome === "saved" ||
    data?.outcome === "withdrawn" ||
    data?.outcome === "replayed" ||
    data?.outcome === "inserted"
  ) {
    return {
      ok: true,
      outcome: data.outcome,
      id: data.id ?? null,
      disposition: "private",
      acceptedQuote: null,
      acceptedDisplayName: null,
      anonymousAttribution: false,
      websitePermission: false,
      marketingPermission: false,
      acceptedRating: null,
    };
  }
  if (data?.outcome === "not_found") {
    return { ok: false, reason: "not_found", status: 404 };
  }
  if (data?.outcome === "closed") {
    return { ok: false, reason: "invitation_closed", status: 409 };
  }
  return { ok: false, reason: "db_write_failed", status: 500 };
}

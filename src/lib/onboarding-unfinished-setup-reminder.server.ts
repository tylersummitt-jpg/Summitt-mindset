import "server-only";

import { Resend } from "resend";
import Stripe from "stripe";

import { evaluateEntitlementIncreasingWebhookWrite } from "@/lib/account-deletion/deletion-guards";
import { classifyResendSend } from "@/lib/challenge-send-outcome";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { getOnboardingSobStatus } from "@/lib/onboarding-sob-gates";
import {
  UNFINISHED_SETUP_REMINDER_BATCH,
  UNFINISHED_SETUP_REMINDER_BUDGET_MS,
  UNFINISHED_SETUP_REMINDER_CLAIM_MS,
  UNFINISHED_SETUP_REMINDER_DELAY_MS,
  UNFINISHED_SETUP_REMINDER_ELIGIBILITY_CUTOFF_ISO,
  UNFINISHED_SETUP_REMINDER_EXAMINE_CAP,
  UNFINISHED_SETUP_REMINDER_FROM,
  UNFINISHED_SETUP_REMINDER_MAX_ATTEMPTS,
  UNFINISHED_SETUP_REMINDER_RETRY_MS,
  UNFINISHED_SETUP_REMINDER_WINDOW_MS,
  unfinishedSetupReminderCopy,
  unfinishedSetupReminderHoldDecision,
  unfinishedSetupReminderIdempotencyKey,
  unfinishedSetupReminderWindow,
  reminderEmailsMatch,
  type ReminderSkipReason,
} from "@/lib/onboarding-unfinished-setup-reminder";
import { getClerkIdentity } from "@/lib/stripe-first-checkout/clerk-provision";
import { unixFromIso } from "@/lib/stripe-first-checkout/hold-decision";
import { supabaseServer } from "@/lib/supabase-server";
import { classifySummittMembership } from "@/lib/summitt-subscription-membership";

type IntentCandidate = {
  id: string;
  clerk_user_id: string;
  email: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string;
  stripe_trial_confirmed_at: string;
  stripe_trial_end_at: string | null;
  stripe_hold_cancel_at: string | null;
  hold_confirmed_at: string | null;
  hold_released_at: string | null;
  session_started_at: string | null;
};

export type UnfinishedSetupReminderPassResult = {
  examined: number;
  claimed: number;
  accepted: number;
  failed: number;
  skipped: number;
  uncertain: number;
  stoppedForBudget: boolean;
};

const INCOMPLETE_SETUP = new Set([
  "needs_identity",
  "needs_current_goal",
  "needs_review",
  "needs_sms",
  "needs_complete",
]);

function emptyResult(): UnfinishedSetupReminderPassResult {
  return {
    examined: 0,
    claimed: 0,
    accepted: 0,
    failed: 0,
    skipped: 0,
    uncertain: 0,
    stoppedForBudget: false,
  };
}

function stripeClient(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("missing_stripe");
  return new Stripe(key);
}

async function loadCandidates(nowMs: number): Promise<IntentCandidate[]> {
  const newest = new Date(nowMs - UNFINISHED_SETUP_REMINDER_DELAY_MS).toISOString();
  const oldestMs = Math.max(
    Date.parse(UNFINISHED_SETUP_REMINDER_ELIGIBILITY_CUTOFF_ISO),
    nowMs - UNFINISHED_SETUP_REMINDER_WINDOW_MS
  );
  const oldest = new Date(oldestMs).toISOString();
  const { data, error } = await supabaseServer.rpc("select_unfinished_setup_reminder_candidates", {
    p_now: new Date(nowMs).toISOString(),
    p_oldest: oldest,
    p_newest: newest,
    p_limit: UNFINISHED_SETUP_REMINDER_EXAMINE_CAP,
  });
  if (error || !Array.isArray(data)) return [];
  return data.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const candidate = row as Record<string, unknown>;
    const confirmed =
      typeof candidate.stripe_trial_confirmed_at === "string"
        ? candidate.stripe_trial_confirmed_at
        : candidate.stripe_trial_confirmed_at instanceof Date
          ? candidate.stripe_trial_confirmed_at.toISOString()
          : "";
    if (
      typeof candidate.id !== "string" ||
      typeof candidate.clerk_user_id !== "string" ||
      typeof candidate.stripe_subscription_id !== "string" ||
      !confirmed
    ) {
      return [];
    }
    return [
      {
        id: candidate.id,
        clerk_user_id: candidate.clerk_user_id,
        email: typeof candidate.email === "string" ? candidate.email : null,
        stripe_customer_id: typeof candidate.stripe_customer_id === "string" ? candidate.stripe_customer_id : null,
        stripe_subscription_id: candidate.stripe_subscription_id,
        stripe_trial_confirmed_at: confirmed,
        stripe_trial_end_at: typeof candidate.stripe_trial_end_at === "string" ? candidate.stripe_trial_end_at : null,
        stripe_hold_cancel_at: typeof candidate.stripe_hold_cancel_at === "string" ? candidate.stripe_hold_cancel_at : null,
        hold_confirmed_at: typeof candidate.hold_confirmed_at === "string" ? candidate.hold_confirmed_at : null,
        hold_released_at: typeof candidate.hold_released_at === "string" ? candidate.hold_released_at : null,
        session_started_at: typeof candidate.session_started_at === "string" ? candidate.session_started_at : null,
      },
    ];
  });
}

async function deferReminder(intent: IntentCandidate, errorCode: string, now: Date): Promise<void> {
  const { error } = await supabaseServer.rpc("defer_unfinished_setup_reminder", {
    p_stripe_subscription_id: intent.stripe_subscription_id,
    p_clerk_user_id: intent.clerk_user_id,
    p_checkout_intent_id: intent.id,
    p_idempotency_key: unfinishedSetupReminderIdempotencyKey(intent.stripe_subscription_id),
    p_now: now.toISOString(),
    p_next_attempt_at: new Date(now.getTime() + UNFINISHED_SETUP_REMINDER_RETRY_MS).toISOString(),
    p_error_code: errorCode,
  });
  if (error) {
    console.error("[unfinished-setup-reminder] eligibility deferral failed", {
      reason: error.message ?? "defer_failed",
    });
  }
}

async function claimReminder(intent: IntentCandidate, now: Date): Promise<
  | { ok: true; attemptCount: number; idempotencyKey: string }
  | { ok: false; result: string }
> {
  const nowIso = now.toISOString();
  const { data, error } = await supabaseServer.rpc("claim_unfinished_setup_reminder", {
    p_stripe_subscription_id: intent.stripe_subscription_id,
    p_clerk_user_id: intent.clerk_user_id,
    p_checkout_intent_id: intent.id,
    p_idempotency_key: unfinishedSetupReminderIdempotencyKey(intent.stripe_subscription_id),
    p_now: nowIso,
    p_claim_expires_at: new Date(now.getTime() + UNFINISHED_SETUP_REMINDER_CLAIM_MS).toISOString(),
    p_max_attempts: UNFINISHED_SETUP_REMINDER_MAX_ATTEMPTS,
  });
  if (error || !Array.isArray(data) || data.length !== 1) return { ok: false, result: "claim_unreadable" };
  const row = data[0] as { result?: string; attempt_count?: number; idempotency_key?: string };
  if (row.result !== "claimed" || typeof row.idempotency_key !== "string") {
    return { ok: false, result: row.result ?? "not_claimed" };
  }
  return { ok: true, attemptCount: row.attempt_count ?? 1, idempotencyKey: row.idempotency_key };
}

async function markReminder(args: {
  subscriptionId: string;
  status: "accepted" | "failed" | "skipped" | "uncertain";
  errorCode: string | null;
  providerMessageId?: string | null;
  retry: boolean;
  now: Date;
}): Promise<void> {
  const patch: Record<string, string | null> = {
    status: args.status,
    last_error_code: args.errorCode,
    updated_at: args.now.toISOString(),
  };
  if (args.status === "accepted") {
    patch.accepted_at = args.now.toISOString();
    patch.provider_message_id = args.providerMessageId ?? null;
    patch.next_attempt_at = null;
  } else if (args.status === "failed" && args.retry) {
    patch.next_attempt_at = new Date(args.now.getTime() + UNFINISHED_SETUP_REMINDER_RETRY_MS).toISOString();
  } else {
    patch.next_attempt_at = null;
  }
  const { data, error } = await supabaseServer
    .from("onboarding_unfinished_setup_reminders")
    .update(patch)
    .eq("stripe_subscription_id", args.subscriptionId)
    .eq("status", "claimed")
    .select("stripe_subscription_id");
  if (error || !Array.isArray(data) || data.length !== 1) {
    console.error("[unfinished-setup-reminder] ledger finalization failed", {
      status: args.status,
    });
  }
}

async function reminderEmailSuppressed(
  email: string
): Promise<"clear" | "suppressed" | "unreadable"> {
  const normalized = email.trim().toLowerCase();
  const { data, error } = await supabaseServer
    .from("recovery_suppressions")
    .select("email_normalized")
    .eq("email_normalized", normalized)
    .maybeSingle();
  if (error) return "unreadable";
  return data ? "suppressed" : "clear";
}

async function receiptState(clerkUserId: string): Promise<"absent" | "pending" | "verified" | "unreadable"> {
  const { data, error } = await supabaseServer
    .from("sob_onboarding_finish_acceptance")
    .select("verified_at")
    .eq("clerk_user_id", clerkUserId)
    .maybeSingle();
  if (error) return "unreadable";
  if (!data) return "absent";
  return data.verified_at ? "verified" : "pending";
}

async function evaluateCandidate(
  intent: IntentCandidate,
  nowMs: number
): Promise<{ ok: true; email: string } | { ok: false; reason: ReminderSkipReason; retry: boolean }> {
  const window = unfinishedSetupReminderWindow(intent.stripe_trial_confirmed_at, nowMs);
  if (window === "before_cutoff") return { ok: false, reason: "before_cutoff", retry: false };
  if (window === "too_soon") return { ok: false, reason: "too_soon", retry: false };
  if (window === "expired") return { ok: false, reason: "expired", retry: false };
  if (window !== "eligible") return { ok: false, reason: "expired", retry: false };

  const deletion = await evaluateEntitlementIncreasingWebhookWrite(intent.clerk_user_id);
  if (deletion.decision === "lookup_failed") return { ok: false, reason: "deletion_unreadable", retry: true };
  if (deletion.decision !== "allowed") return { ok: false, reason: "deletion", retry: false };

  const receipt = await receiptState(intent.clerk_user_id);
  if (receipt === "unreadable") return { ok: false, reason: "incomplete_unreadable", retry: true };
  if (receipt === "pending") return { ok: false, reason: "pending_receipt", retry: false };
  if (receipt === "verified") return { ok: false, reason: "verified_receipt", retry: false };

  const identity = await getClerkIdentity(intent.clerk_user_id);
  const metadata = await getClerkPublicMetadata(intent.clerk_user_id);
  if (metadata.onboardingCompleted === true) {
    return { ok: false, reason: "historical_completed", retry: false };
  }
  const metadataSubscription =
    typeof metadata.stripeSubscriptionId === "string" ? metadata.stripeSubscriptionId.trim() : "";
  if (metadataSubscription && metadataSubscription !== intent.stripe_subscription_id) {
    return { ok: false, reason: "conflicting_subscription", retry: false };
  }

  const stripe = stripeClient();
  const subscription = await stripe.subscriptions.retrieve(intent.stripe_subscription_id);
  const customerId = typeof subscription.customer === "string" ? subscription.customer : "";
  if (!customerId || customerId !== intent.stripe_customer_id) {
    return { ok: false, reason: "linkage_mismatch", retry: false };
  }
  const customer = await stripe.customers.retrieve(customerId);
  if (customer.deleted) return { ok: false, reason: "linkage_mismatch", retry: false };
  const subscriptionUser =
    typeof subscription.metadata?.userId === "string" ? subscription.metadata.userId.trim() : "";
  const customerUser = typeof customer.metadata?.userId === "string" ? customer.metadata.userId.trim() : "";
  if (subscriptionUser !== intent.clerk_user_id || customerUser !== intent.clerk_user_id) {
    return { ok: false, reason: "linkage_mismatch", retry: false };
  }
  const membership = classifySummittMembership(subscription);
  if (membership !== "entitled") return { ok: false, reason: "not_entitled", retry: false };

  const hold = unfinishedSetupReminderHoldDecision({
    sessionStarted: intent.session_started_at != null,
    holdConfirmed: intent.hold_confirmed_at != null,
    holdReleased: intent.hold_released_at != null,
    trialConfirmed: true,
    storedHoldCancelAtUnix: unixFromIso(intent.stripe_hold_cancel_at),
    status: subscription.status,
    cancelAt: subscription.cancel_at,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    trialEnd: subscription.trial_end,
    paused: subscription.pause_collection != null,
  });
  if (hold === "customer_canceled") return { ok: false, reason: "customer_canceled", retry: false };
  if (hold !== "sendable_hold") return { ok: false, reason: "hold_uncertain", retry: true };

  if (
    !reminderEmailsMatch({
      checkoutEmail: intent.email,
      clerkEmail: identity?.primaryEmail ?? null,
      stripeEmail: customer.email,
    })
  ) {
    return { ok: false, reason: "email_mismatch", retry: false };
  }

  const suppression = await reminderEmailSuppressed(identity!.primaryEmail!);
  if (suppression === "unreadable") return { ok: false, reason: "suppression_unreadable", retry: true };
  if (suppression === "suppressed") return { ok: false, reason: "suppressed", retry: false };

  const setup = await getOnboardingSobStatus(intent.clerk_user_id, metadata);
  if (setup.status === "complete") return { ok: false, reason: "completed", retry: false };
  if (!INCOMPLETE_SETUP.has(setup.status)) {
    return { ok: false, reason: "incomplete_unreadable", retry: true };
  }

  return { ok: true, email: identity!.primaryEmail! };
}

/** Account deletion. Throws when the delete fails so deletion does not complete. */
export async function deleteUnfinishedSetupRemindersForClerkUser(
  clerkUserId: string
): Promise<void> {
  const uid = clerkUserId.trim();
  if (!uid) return;
  const { error } = await supabaseServer
    .from("onboarding_unfinished_setup_reminders")
    .delete()
    .eq("clerk_user_id", uid);
  if (error) throw new Error("unfinished_setup_reminder_purge_failed");
}

export async function runUnfinishedSetupReminderPass(args?: {
  now?: Date;
  startedAtMs?: number;
}): Promise<UnfinishedSetupReminderPassResult> {
  const now = args?.now ?? new Date();
  const started = args?.startedAtMs ?? now.getTime();
  const result = emptyResult();
  let candidates: IntentCandidate[];
  try {
    candidates = await loadCandidates(now.getTime());
  } catch (err) {
    console.error("[unfinished-setup-reminder] candidate load failed", {
      reason: err instanceof Error ? err.message : "load_failed",
    });
    return result;
  }

  let dispatched = 0;
  for (const intent of candidates) {
    if (Date.now() - started > UNFINISHED_SETUP_REMINDER_BUDGET_MS) {
      result.stoppedForBudget = true;
      break;
    }
    if (dispatched >= UNFINISHED_SETUP_REMINDER_BATCH) break;
    result.examined += 1;
    let decision: Awaited<ReturnType<typeof evaluateCandidate>>;
    try {
      decision = await evaluateCandidate(intent, now.getTime());
    } catch (err) {
      console.error("[unfinished-setup-reminder] eligibility read failed", {
        reason: err instanceof Error ? err.message : "eligibility_failed",
      });
      await deferReminder(intent, "eligibility_unreadable", now);
      continue;
    }
    if (!decision.ok && decision.retry) {
      await deferReminder(intent, decision.reason, now);
      continue;
    }

    const claimed = await claimReminder(intent, now);
    if (!claimed.ok) {
      if (claimed.result === "stale_uncertain") result.uncertain += 1;
      continue;
    }
    result.claimed += 1;
    dispatched += 1;

    let fresh: Awaited<ReturnType<typeof evaluateCandidate>>;
    try {
      fresh = await evaluateCandidate(intent, Date.now());
    } catch {
      await markReminder({
        subscriptionId: intent.stripe_subscription_id,
        status: "failed",
        errorCode: "recheck_failed",
        retry: true,
        now: new Date(),
      });
      result.failed += 1;
      continue;
    }
    if (!fresh.ok) {
      await markReminder({
        subscriptionId: intent.stripe_subscription_id,
        status: fresh.retry ? "failed" : "skipped",
        errorCode: fresh.reason,
        retry: fresh.retry,
        now: new Date(),
      });
      if (fresh.retry) result.failed += 1;
      else result.skipped += 1;
      continue;
    }

    const copy = unfinishedSetupReminderCopy();
    let provider: ReturnType<typeof classifyResendSend>;
    try {
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) throw new Error("missing_resend_key");
      const sent = await new Resend(apiKey).emails.send(
        {
          from: UNFINISHED_SETUP_REMINDER_FROM,
          to: fresh.email,
          subject: copy.subject,
          text: copy.text,
          html: copy.html,
        },
        { idempotencyKey: claimed.idempotencyKey }
      );
      provider = classifyResendSend({ result: sent });
    } catch (err) {
      provider = classifyResendSend({ threw: err });
    }

    if (provider.outcome === "accepted") {
      await markReminder({
        subscriptionId: intent.stripe_subscription_id,
        status: "accepted",
        errorCode: null,
        providerMessageId: provider.providerMessageId,
        retry: false,
        now: new Date(),
      });
      result.accepted += 1;
      continue;
    }
    if (provider.outcome === "temporary_failure") {
      const statusCode = provider.statusCode;
      const ambiguousServer =
        statusCode == null ||
        statusCode >= 500 ||
        provider.errorName === "application_error" ||
        provider.errorName === "internal_server_error";
      if (ambiguousServer) {
        await markReminder({
          subscriptionId: intent.stripe_subscription_id,
          status: "uncertain",
          errorCode: provider.errorName ?? "provider_5xx",
          retry: false,
          now: new Date(),
        });
        result.uncertain += 1;
        continue;
      }
      await markReminder({
        subscriptionId: intent.stripe_subscription_id,
        status: "failed",
        errorCode: provider.errorName ?? "temporary_failure",
        retry: true,
        now: new Date(),
      });
      result.failed += 1;
      continue;
    }
    if (provider.outcome === "unknown") {
      await markReminder({
        subscriptionId: intent.stripe_subscription_id,
        status: "uncertain",
        errorCode: provider.errorName ?? "unknown",
        retry: false,
        now: new Date(),
      });
      result.uncertain += 1;
      continue;
    }
    await markReminder({
      subscriptionId: intent.stripe_subscription_id,
      status: "skipped",
      errorCode: provider.errorName ?? provider.outcome,
      retry: false,
      now: new Date(),
    });
    result.skipped += 1;
  }
  return result;
}

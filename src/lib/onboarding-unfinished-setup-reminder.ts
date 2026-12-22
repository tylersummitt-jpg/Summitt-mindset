/**
 * Pure unfinished-setup reminder rules.
 * No Resend, Stripe, Clerk, or database client.
 * A system trial hold is not a customer cancellation.
 */

import { decideHold, type HoldDecision } from "@/lib/stripe-first-checkout/hold-decision";

/** Recorded at implementation start. Historical boundary, not a feature flag. */
export const UNFINISHED_SETUP_REMINDER_ELIGIBILITY_CUTOFF_ISO = "2026-12-21T20:42:00Z";

export const UNFINISHED_SETUP_REMINDER_DELAY_MS = 2 * 60 * 60 * 1000;
export const UNFINISHED_SETUP_REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;
export const UNFINISHED_SETUP_REMINDER_MAX_ATTEMPTS = 3;
export const UNFINISHED_SETUP_REMINDER_CLAIM_MS = 10 * 60 * 1000;
export const UNFINISHED_SETUP_REMINDER_RETRY_MS = 15 * 60 * 1000;
export const UNFINISHED_SETUP_REMINDER_BATCH = 8;
export const UNFINISHED_SETUP_REMINDER_EXAMINE_CAP = 40;
export const UNFINISHED_SETUP_REMINDER_BUDGET_MS = 20_000;
export const UNFINISHED_SETUP_REMINDER_FROM =
  "Summitt Mindset <challenge@summittmindset.com>";

export const UNFINISHED_SETUP_REMINDER_SUBJECT = "Finish setting up Coach Pat";

export type ReminderStatus = "claimed" | "accepted" | "failed" | "skipped" | "uncertain";

export type ReminderWindow = "before_cutoff" | "too_soon" | "eligible" | "expired" | "invalid";

export function unfinishedSetupReminderWindow(
  confirmedAtIso: string | null,
  nowMs: number
): ReminderWindow {
  if (!confirmedAtIso) return "invalid";
  const confirmedMs = Date.parse(confirmedAtIso);
  const cutoffMs = Date.parse(UNFINISHED_SETUP_REMINDER_ELIGIBILITY_CUTOFF_ISO);
  if (!Number.isFinite(confirmedMs) || !Number.isFinite(cutoffMs)) return "invalid";
  if (confirmedMs < cutoffMs) return "before_cutoff";
  if (nowMs < confirmedMs + UNFINISHED_SETUP_REMINDER_DELAY_MS) return "too_soon";
  if (nowMs >= confirmedMs + UNFINISHED_SETUP_REMINDER_WINDOW_MS) return "expired";
  return "eligible";
}

export function unfinishedSetupReminderIdempotencyKey(stripeSubscriptionId: string): string {
  return `unfinished-setup-reminder:${stripeSubscriptionId.trim()}`;
}

export function unfinishedSetupReminderCopy(): { subject: string; text: string; html: string } {
  const paragraphs = [
    "Welcome to Summitt Mindset!",
    "It looks like you haven't finished setting up Coach Pat yet.",
    "Simply sign in at https://summittmindset.com using the email address you used to join, and pick up where you left off.",
    "Once you finish setup, Coach Pat will start sending you daily coaching texts on your chosen schedule to help you hit your goals!",
    "We're excited to have you with us!",
    "— The Summitt Mindset Team",
  ];
  return {
    subject: UNFINISHED_SETUP_REMINDER_SUBJECT,
    text: paragraphs.join("\n\n"),
    html: paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join(""),
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export type ReminderHoldFacts = {
  sessionStarted: boolean;
  holdConfirmed: boolean;
  holdReleased: boolean;
  trialConfirmed: boolean;
  storedHoldCancelAtUnix: number | null;
  status: string;
  cancelAt: number | null;
  cancelAtPeriodEnd: boolean;
  trialEnd: number | null;
  paused: boolean;
};

/**
 * Customer cancellation blocks the reminder.
 * The activation hold this checkout placed does not.
 * Anything else is uncertain and must not send.
 */
export function unfinishedSetupReminderHoldDecision(
  facts: ReminderHoldFacts
): "sendable_hold" | "customer_canceled" | "uncertain" {
  let decision: HoldDecision;
  try {
    decision = decideHold(
      {
        sessionStarted: facts.sessionStarted,
        holdConfirmed: facts.holdConfirmed,
        holdReleased: facts.holdReleased,
        trialConfirmed: facts.trialConfirmed,
        storedHoldCancelAtUnix: facts.storedHoldCancelAtUnix,
      },
      {
        status: facts.status,
        cancelAt: facts.cancelAt,
        cancelAtPeriodEnd: facts.cancelAtPeriodEnd,
        trialEnd: facts.trialEnd,
        paused: facts.paused,
      }
    );
  } catch {
    return "uncertain";
  }
  if (decision.action === "preserve_cancellation") return "customer_canceled";
  if (
    decision.action === "apply" ||
    decision.action === "record_hold" ||
    decision.action === "wait" ||
    decision.action === "release" ||
    decision.action === "mark_released" ||
    decision.action === "compensate_clear"
  ) {
    return "sendable_hold";
  }
  return "uncertain";
}

export type ReminderLedgerRow = {
  status: ReminderStatus;
  attemptCount: number;
  claimExpiresAtMs: number | null;
  nextAttemptAtMs: number | null;
  clerkUserId: string;
  checkoutIntentId: string;
  idempotencyKey: string;
};

export type ReminderClaimDecision =
  | { action: "insert" }
  | { action: "retry_failed" }
  | { action: "busy" }
  | { action: "stale_uncertain" }
  | { action: "terminal"; status: ReminderStatus }
  | { action: "binding_conflict" };

export function decideUnfinishedSetupReminderClaim(args: {
  existing: ReminderLedgerRow | null;
  clerkUserId: string;
  checkoutIntentId: string;
  idempotencyKey: string;
  nowMs: number;
  maxAttempts: number;
}): ReminderClaimDecision {
  if (!args.existing) return { action: "insert" };
  const row = args.existing;
  if (
    row.clerkUserId !== args.clerkUserId ||
    row.checkoutIntentId !== args.checkoutIntentId ||
    row.idempotencyKey !== args.idempotencyKey
  ) {
    return { action: "binding_conflict" };
  }
  if (row.status === "accepted" || row.status === "uncertain" || row.status === "skipped") {
    return { action: "terminal", status: row.status };
  }
  if (row.status === "claimed") {
    if (row.claimExpiresAtMs != null && row.claimExpiresAtMs > args.nowMs) return { action: "busy" };
    return { action: "stale_uncertain" };
  }
  if (row.status === "failed") {
    if (row.attemptCount >= args.maxAttempts) return { action: "terminal", status: "failed" };
    if (row.nextAttemptAtMs != null && row.nextAttemptAtMs > args.nowMs) return { action: "busy" };
    return { action: "retry_failed" };
  }
  return { action: "terminal", status: row.status };
}

export type ReminderSkipReason =
  | "before_cutoff"
  | "too_soon"
  | "expired"
  | "no_account"
  | "completed"
  | "historical_completed"
  | "pending_receipt"
  | "verified_receipt"
  | "incomplete_unreadable"
  | "deletion"
  | "deletion_unreadable"
  | "customer_canceled"
  | "hold_uncertain"
  | "not_entitled"
  | "email_mismatch"
  | "conflicting_subscription"
  | "linkage_mismatch"
  | "invalid_email"
  | "suppressed"
  | "suppression_unreadable";

export function reminderEmailsMatch(args: {
  checkoutEmail: string | null;
  clerkEmail: string | null;
  stripeEmail: string | null;
}): boolean {
  const checkout = normalizeReminderEmail(args.checkoutEmail);
  const clerk = normalizeReminderEmail(args.clerkEmail);
  const stripe = normalizeReminderEmail(args.stripeEmail);
  if (!checkout || !clerk || !stripe) return false;
  return checkout === clerk && clerk === stripe;
}

export function normalizeReminderEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || /\s/.test(email)) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

/* eslint-disable no-console */

import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import {
  getClerkPublicMetadata,
  getClerkUser,
} from "@/lib/clerk-rest";
import { updateClerkPublicMetadata } from "@/lib/clerk-public-metadata";
import { notifyCoachSubscribedInternal } from "@/lib/notify-coach-subscribed";
import { notifyMemberSubscribedInternal } from "@/lib/notify-member-subscribed";
import { syncSmsAudience } from "@/lib/sms-audience-sync";
import {
  recordInvoicePaidInstrument,
  recordPaymentFailedInstrument,
  recordRetentionInstrumentEvent,
} from "@/lib/retention-instrument-write";
import { supabaseServer } from "@/lib/supabase-server";
import {
  evaluateEntitlementIncreasingWebhookWrite,
  type EntitlementRestorationDecision,
} from "@/lib/account-deletion/deletion-guards";
import {
  finishStripeWebhookEventDedupe,
  readStripeWebhookEventClaim,
  reclaimAbandonedStripeWebhookEvent,
  releaseStripeWebhookEventDedupe,
  stripeWebhookClaimIsLive,
} from "@/lib/stripe-webhook-dedupe";
import {
  maybeEmitGoogleAdsFirstPayment,
  maybeEmitGoogleAdsTrial,
} from "@/lib/google-ads/stripe-conversions";
import {
  maybeEmitMetaStartTrialFromCheckout,
  maybeEmitMetaSubscribeFromInvoicePaid,
  checkFirstPaidInvoiceForSubscription,
} from "@/lib/meta-capi-stripe-conversions";
import { campaignIdFromStripeMetadata, journeyIdFromStripeMetadata } from "@/lib/acquisition/email-acquired-member-notice";
import { maybeNotifyEmailAcquiredMember } from "@/lib/acquisition/email-acquired-member-notice.server";
import {
  noteAcquisitionClosed,
  noteAcquisitionPaid,
  noteAcquisitionTrial,
} from "@/lib/acquisition/store";
import { loadIntentBySubscriptionId } from "@/lib/stripe-first-checkout/intent-store";
import { isOwnerCanaryMetadata } from "@/lib/stripe-first-checkout/member-notify";
import {
  isRetryableMembershipSourceOrClerkFailure,
  recomputeMembershipFromAuthoritativeStripeSubscription,
  isSmsReplicaFailureAfterClerkSuccess,
} from "@/lib/summitt-membership-entitlement.server";
import {
  reconcileStripeFirstFromCheckoutSession,
  reconcileStripeFirstSubscription,
  readCheckoutIntentId,
} from "@/lib/stripe-first-checkout/reconcile";
import {
  isSummittEntitledFromSubscription,
  resolvePlanFromSubscription,
} from "@/lib/summitt-subscription-membership";

export const runtime = "nodejs";

/**
 * Entitlement-increase gate for webhooks (after dedupe insert).
 * - blocked_due_to_deletion → keep dedupe, caller returns 200
 * - lookup_failed → release this event_id only, caller returns 500 (Stripe retries)
 * - allowed → proceed (caller should recheck immediately before Clerk/SMS unlock)
 *
 * Stripe / Postgres / Clerk are not one atomic transaction.
 */
async function gateEntitlementIncreasingWebhook(
  eventId: string,
  userId: string
): Promise<
  | { outcome: "proceed" }
  | { outcome: "ack_blocked"; decision: EntitlementRestorationDecision }
  | { outcome: "retry_lookup_failed" }
> {
  const decision = await evaluateEntitlementIncreasingWebhookWrite(userId);
  if (decision.decision === "allowed") {
    return { outcome: "proceed" };
  }
  if (decision.decision === "lookup_failed") {
    await releaseStripeWebhookEventDedupe(eventId);
    console.warn(
      "[webhook] entitlement gate lookup_failed; released dedupe for retry",
      { event_id: eventId }
    );
    return { outcome: "retry_lookup_failed" };
  }
  console.warn(
    "[webhook] entitlement restore blocked (account deletion); ack no-op",
    { event_id: eventId, scope: decision.scope }
  );
  return { outcome: "ack_blocked", decision };
}

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const clerkSecretKey = process.env.CLERK_SECRET_KEY;

if (!stripeSecretKey) console.warn("Missing STRIPE_SECRET_KEY");
if (!webhookSecret) console.warn("Missing STRIPE_WEBHOOK_SECRET");
if (!clerkSecretKey) console.warn("Missing CLERK_SECRET_KEY");

const stripe = stripeSecretKey ? new Stripe(stripeSecretKey) : null;

function webhookFailureReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : "webhook_processing_failed";
  return raw
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

async function abandonedReplayWouldRewindNewerSubscription(
  userId: string,
  eventSubscriptionId: string
): Promise<boolean> {
  const existing = await getClerkPublicMetadata(userId);
  const linked =
    typeof existing?.stripeSubscriptionId === "string"
      ? existing.stripeSubscriptionId.trim()
      : "";
  return linked.length > 0 && linked !== eventSubscriptionId;
}

async function acknowledgeProcessedStripeEvent(eventId: string) {
  const finished = await finishStripeWebhookEventDedupe(eventId);
  if (!finished.ok) {
    console.error("[webhook] failed to mark event finished", {
      event_id: eventId,
    });
    return new NextResponse("Webhook error", { status: 500 });
  }
  return NextResponse.json({ received: true });
}

async function releaseDedupeAndRetry(
  eventId: string,
  reason: string
): Promise<NextResponse> {
  await releaseStripeWebhookEventDedupe(eventId);
  console.warn(
    "[webhook] retryable membership projection failure; released dedupe",
    { event_id: eventId, reason }
  );
  return new NextResponse("Webhook error", { status: 500 });
}

/**
 * Project Clerk + SMS from the authoritative Stripe subscription for this event.
 * Source/Clerk failures → caller must return 500 (dedupe already released).
 * SMS-only failure after Clerk success → log, treat as processed (keep dedupe).
 */
async function projectMembershipFromEventSubscription(args: {
  eventId: string;
  userId: string;
  subscription: Stripe.Subscription;
}): Promise<"ok" | "retry"> {
  const result = await recomputeMembershipFromAuthoritativeStripeSubscription(
    args.userId,
    args.subscription
  );
  if (isRetryableMembershipSourceOrClerkFailure(result)) {
    await releaseStripeWebhookEventDedupe(args.eventId);
    console.warn(
      "[webhook] retryable membership projection failure; released dedupe",
      { event_id: args.eventId, reason: result.reason }
    );
    return "retry";
  }
  if (isSmsReplicaFailureAfterClerkSuccess(result)) {
    console.error(
      "[webhook] SMS replica failed after Clerk projection; keeping dedupe",
      { event_id: args.eventId, userId: args.userId }
    );
  }
  return "ok";
}

/**
 * ======================================================
 * Helpers
 * ======================================================
 */

/**
 * Robustly find Clerk userId for a subscription event.
 *
 * Priority order:
 * 1) subscription.metadata.userId
 * 2) customer.metadata.userId
 * 3) checkout session lookup by subscription id
 */
async function resolveUserIdForSubscription(
  subscription: Stripe.Subscription
): Promise<string | null> {
  // 1) subscription metadata
  const mdUserId = subscription.metadata?.userId;
  if (typeof mdUserId === "string" && mdUserId.trim()) return mdUserId.trim();

  // 2) customer metadata
  const customerId =
    typeof subscription.customer === "string" ? subscription.customer : null;

  if (customerId) {
    try {
      const customer = await stripe!.customers.retrieve(customerId);

      // Stripe can return DeletedCustomer
      if ((customer as any)?.deleted) {
        return null;
      }

      const cUserId = (customer as Stripe.Customer)?.metadata?.userId;
      if (typeof cUserId === "string" && cUserId.trim()) return cUserId.trim();
    } catch (err) {
      console.warn("Unable to retrieve customer for userId lookup:", err);
    }
  }

  // 3) checkout session search by subscription
  try {
    const sessions = await stripe!.checkout.sessions.list({
      subscription: subscription.id,
      limit: 1,
    });

    const s = sessions.data?.[0];

    const sessionUserId =
      typeof s?.client_reference_id === "string" ? s.client_reference_id : null;

    if (sessionUserId && sessionUserId.trim()) return sessionUserId.trim();

    const metaUserId = (s?.metadata as any)?.userId;
    if (typeof metaUserId === "string" && metaUserId.trim())
      return metaUserId.trim();
  } catch (err) {
    console.warn("Unable to list checkout sessions for subscription:", err);
  }

  return null;
}

/**
 * Stripe Invoice typing can vary by Stripe SDK version and invoice shape.
 * We extract subscription id robustly without relying on invoice.subscription typing.
 *
 * Priority:
 * 1) invoice.lines.data[0].subscription (common in many invoice shapes)
 * 2) (invoice as any).subscription (fallback)
 */
function extractSubscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  try {
    const lineSub =
      invoice.lines?.data?.[0] &&
      typeof (invoice.lines.data[0] as any)?.subscription === "string"
        ? ((invoice.lines.data[0] as any).subscription as string)
        : null;

    if (lineSub) return lineSub;

    const topLevel = (invoice as any)?.subscription;
    if (typeof topLevel === "string" && topLevel.trim()) return topLevel.trim();

    return null;
  } catch {
    return null;
  }
}

/**
 * ======================================================
 * STRIPE WEBHOOK (CANONICAL MEMBERSHIP TRUTH)
 * ======================================================
 */
export async function POST(req: NextRequest) {
  if (!stripe || !webhookSecret || !clerkSecretKey) {
    return new NextResponse("Webhook not configured", { status: 500 });
  }

  const body = await req.text();
  const signature = req.headers.get("stripe-signature");

  if (!signature) {
    return new NextResponse("Missing Stripe signature", { status: 400 });
  }

  let event: Stripe.Event;

  // ✅ Verify webhook signature
  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err: any) {
    console.error("❌ Invalid webhook signature:", err.message);
    return new NextResponse("Invalid signature", { status: 400 });
  }

  const { error: insertError } = await supabaseServer
    .from("stripe_webhook_events")
    .insert({ event_id: event.id });

  let replayingAbandonedClaim = false;

  if (insertError) {
    if (insertError.code === "23505") {
      const claim = await readStripeWebhookEventClaim(event.id);
      if (!claim.ok || !claim.found) {
        console.warn("[webhook] duplicate claim could not be read", {
          event_id: event.id,
        });
        return new NextResponse("Webhook processing", { status: 500 });
      }
      if (claim.legacyUnverified) {
        console.info("[webhook] legacy event already recorded", {
          event_id: event.id,
        });
        return NextResponse.json({ received: true });
      }
      if (claim.completedAt) {
        console.info("[webhook] duplicate delivery after success", {
          event_id: event.id,
        });
        return NextResponse.json({ received: true });
      }
      if (stripeWebhookClaimIsLive(claim.claimedAt, Date.now())) {
        console.warn("[webhook] duplicate delivery is still in progress", {
          event_id: event.id,
        });
        return new NextResponse("Webhook processing", { status: 500 });
      }
      const reclaimed = await reclaimAbandonedStripeWebhookEvent(event.id);
      if (!reclaimed.ok || !reclaimed.reclaimed) {
        console.warn("[webhook] abandoned claim was not reclaimed", {
          event_id: event.id,
        });
        return new NextResponse("Webhook processing", { status: 500 });
      }
      console.warn("[webhook] reclaimed abandoned claim", {
        event_id: event.id,
      });
      replayingAbandonedClaim = true;
    } else {
      console.error("stripe_webhook_events insert error:", {
        event_id: event.id,
      });
      return new NextResponse("Webhook error", { status: 500 });
    }
  }

  let membershipCommitted = false;

  try {
    // ======================================================
    // EVENT 1 — Checkout Completed
    // ======================================================
    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;

      const userId =
        typeof session.client_reference_id === "string"
          ? session.client_reference_id
          : typeof (session.metadata as any)?.userId === "string"
          ? (session.metadata as any).userId
          : null;

      const stripeFirstIntentId = readCheckoutIntentId(session.metadata);
      if (stripeFirstIntentId && !userId) {
        try {
          const outcome = await reconcileStripeFirstFromCheckoutSession(session);
          if (outcome === "retry") {
            return releaseDedupeAndRetry(event.id, "stripe_first_hold");
          }
        } catch (err) {
          console.error("[webhook] stripe-first checkout reconcile failed", {
            event_id: event.id,
            reason: webhookFailureReason(err),
          });
          return releaseDedupeAndRetry(event.id, "stripe_first_hold");
        }
        return acknowledgeProcessedStripeEvent(event.id);
      }

      if (!userId) {
        console.warn("[webhook] checkout.session.completed missing userId", {
          event_id: event.id,
        });
        return acknowledgeProcessedStripeEvent(event.id);
      }

      const subscriptionId =
        typeof session.subscription === "string" ? session.subscription : null;

      const customerId =
        typeof session.customer === "string" ? session.customer : null;

      if (!subscriptionId || !customerId) {
        console.warn("[webhook] checkout missing subscription or customer", {
          event_id: event.id,
        });
        return acknowledgeProcessedStripeEvent(event.id);
      }

      let subscription: Stripe.Subscription;
      try {
        subscription = await stripe.subscriptions.retrieve(subscriptionId);
      } catch (err) {
        console.error(
          "[webhook] checkout.session.completed Stripe retrieve failed",
          err
        );
        return releaseDedupeAndRetry(event.id, "stripe_lookup_failed");
      }

      const firstGate = await gateEntitlementIncreasingWebhook(event.id, userId);
      if (firstGate.outcome === "ack_blocked") {
        return acknowledgeProcessedStripeEvent(event.id);
      }
      if (firstGate.outcome === "retry_lookup_failed") {
        return new NextResponse("Webhook lookup failed", { status: 500 });
      }

      // Ensure Stripe customer has metadata too (backup for future events)
      try {
        await stripe.customers.update(customerId, {
          metadata: { userId },
        });
      } catch (err) {
        console.warn("Unable to set Stripe customer metadata:", err);
      }

      const plan = resolvePlanFromSubscription(subscription);
      const entitled = isSummittEntitledFromSubscription(subscription);

      const sessionMd = session.metadata as Record<string, unknown> | null | undefined;
      const subMd = subscription.metadata as Record<string, unknown> | null | undefined;
      const isCoachAcquisitionFromStripe =
        sessionMd?.summittAcquisition === "coach" ||
        subMd?.summittAcquisition === "coach";

      // Second guard: deletion may have begun after first gate / Stripe reads.
      const secondGate = await gateEntitlementIncreasingWebhook(event.id, userId);
      if (secondGate.outcome === "ack_blocked") {
        return acknowledgeProcessedStripeEvent(event.id);
      }
      if (secondGate.outcome === "retry_lookup_failed") {
        return new NextResponse("Webhook lookup failed", { status: 500 });
      }

      if (
        replayingAbandonedClaim &&
        (await abandonedReplayWouldRewindNewerSubscription(
          userId,
          subscriptionId
        ))
      ) {
        console.warn(
          "[webhook] abandoned checkout replay left newer subscription in place",
          { event_id: event.id, subscription_id: subscriptionId }
        );
        return acknowledgeProcessedStripeEvent(event.id);
      }

      try {
        await updateClerkPublicMetadata(userId, {
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
          ...(isCoachAcquisitionFromStripe ? { acquisitionSource: "coach" } : {}),
        });
      } catch (err) {
        console.error(
          "[webhook] checkout.session.completed linkage Clerk write failed",
          err
        );
        return releaseDedupeAndRetry(event.id, "clerk_projection_failed");
      }

      const projected = await projectMembershipFromEventSubscription({
        eventId: event.id,
        userId,
        subscription,
      });
      if (projected === "retry") {
        return new NextResponse("Webhook error", { status: 500 });
      }
      membershipCommitted = true;

      try {
        await maybeEmitMetaStartTrialFromCheckout({
          subscription,
          userId,
          eventCreatedUnix: event.created,
        });
      } catch {
        console.warn("[webhook] Meta StartTrial isolated failure");
      }

      try {
        await maybeEmitGoogleAdsTrial({
          subscription,
          eventCreatedUnix: event.created,
        });
      } catch {
        console.warn("[webhook] Google Ads trial isolated failure");
      }

      const existing = await getClerkPublicMetadata(userId);

      if (
        !replayingAbandonedClaim &&
        isCoachAcquisitionFromStripe &&
        entitled &&
        subscriptionId &&
        customerId
      ) {
        try {
          let coachName = "not provided";
          let coachEmail = "not found";
          try {
            const clerkUser = await getClerkUser(userId);
            const primaryId = clerkUser.primary_email_address_id;
            const emails = clerkUser.email_addresses ?? [];
            const primary = emails.find((e) => e.id === primaryId);
            coachEmail =
              primary?.email_address ??
              emails[0]?.email_address ??
              "not found";
            const fn = clerkUser.first_name?.trim() ?? "";
            const ln = clerkUser.last_name?.trim() ?? "";
            coachName =
              [fn, ln].filter(Boolean).join(" ") || "not provided";
          } catch (clerkErr) {
            console.warn(
              "[webhook] coach subscription notify: could not load Clerk user",
              clerkErr
            );
          }

          await notifyCoachSubscribedInternal({
            coachName,
            coachEmail,
            clerkUserId: userId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            plan,
            source: "coach",
            timestamp: new Date().toISOString(),
          });
        } catch (notifyErr) {
          console.warn(
            "[webhook] coach subscription notify unexpected:",
            notifyErr
          );
        }
      }

      if (
        !replayingAbandonedClaim &&
        !isCoachAcquisitionFromStripe &&
        entitled &&
        subscriptionId &&
        customerId
      ) {
        let memberName = "not provided";
        let memberEmail = "not found";
        try {
          try {
            const clerkUser = await getClerkUser(userId);
            const primaryId = clerkUser.primary_email_address_id;
            const emails = clerkUser.email_addresses ?? [];
            const primary = emails.find((e) => e.id === primaryId);
            memberEmail =
              primary?.email_address ??
              emails[0]?.email_address ??
              "not found";
            const fn = clerkUser.first_name?.trim() ?? "";
            const ln = clerkUser.last_name?.trim() ?? "";
            memberName =
              [fn, ln].filter(Boolean).join(" ") || "not provided";
          } catch (clerkErr) {
            console.warn(
              "[webhook] member subscription notify: could not load Clerk user",
              clerkErr
            );
          }

          const memberPhone =
            typeof existing?.phoneNumber === "string" &&
            existing.phoneNumber.trim()
              ? existing.phoneNumber.trim()
              : "not provided";

          await notifyMemberSubscribedInternal({
            memberName,
            memberEmail,
            memberPhone,
            clerkUserId: userId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            subscriptionStatus: subscription.status,
            checkoutSessionId: session.id,
            plan,
            timestamp: new Date().toISOString(),
          });
        } catch (notifyErr) {
          console.warn(
            "[webhook] member subscription notify unexpected:",
            notifyErr
          );
        }
        try {
          await maybeNotifyEmailAcquiredMember({
            subscriptionId,
            memberName,
            memberEmail,
            metadata: subscription.metadata,
            ownerCanary: false,
          });
        } catch {
          console.warn("[webhook] outreach history notification isolated failure");
        }
      }

      try {
        if (subscription.status === "trialing") {
          await noteAcquisitionTrial({
            email: session.customer_details?.email || session.customer_email || null,
            clerkUserId: userId,
            customerId,
            subscriptionId,
            eventId: event.id,
            journeyId: journeyIdFromStripeMetadata(subscription.metadata) ?? journeyIdFromStripeMetadata(session.metadata),
            campaignId: campaignIdFromStripeMetadata(subscription.metadata) ?? campaignIdFromStripeMetadata(session.metadata),
          });
        }
      } catch {
        console.warn("[webhook] acquisition trial link isolated failure");
      }

      console.log("✅ checkout.session.completed → metadata updated", userId);
    }

    // ======================================================
    // EVENT 2 — Subscription Updated
    // ======================================================
    if (event.type === "customer.subscription.updated") {
      let subscription = event.data.object as Stripe.Subscription;

      const userId = await resolveUserIdForSubscription(subscription);
      if (!userId) {
        const stripeFirstIntentId = readCheckoutIntentId(subscription.metadata);
        if (stripeFirstIntentId) {
          try {
            const outcome = await reconcileStripeFirstSubscription(stripeFirstIntentId);
            if (outcome === "retry") {
              return releaseDedupeAndRetry(event.id, "stripe_first_hold");
            }
          } catch (err) {
            console.error("[webhook] stripe-first subscription reconcile failed", {
              event_id: event.id,
              reason: webhookFailureReason(err),
            });
            return releaseDedupeAndRetry(event.id, "stripe_first_hold");
          }
        }
        console.warn("[webhook] subscription.updated missing userId", {
          event_id: event.id,
          subscription_id: subscription.id,
        });
        return acknowledgeProcessedStripeEvent(event.id);
      }

      if (replayingAbandonedClaim) {
        try {
          subscription = await stripe.subscriptions.retrieve(subscription.id);
        } catch (err) {
          console.error(
            "[webhook] abandoned subscription.updated retrieve failed",
            { event_id: event.id, reason: webhookFailureReason(err) }
          );
          return releaseDedupeAndRetry(event.id, "stripe_lookup_failed");
        }
        if (
          await abandonedReplayWouldRewindNewerSubscription(
            userId,
            subscription.id
          )
        ) {
          console.warn(
            "[webhook] abandoned subscription.updated left newer subscription in place",
            { event_id: event.id, subscription_id: subscription.id }
          );
          return acknowledgeProcessedStripeEvent(event.id);
        }
      }

      const entitled = isSummittEntitledFromSubscription(subscription);

      // Deletion-aware branch (any status row blocks restoration side channels).
      // Preferred safe write when !entitled during deletion: only
      // summittSubscribed=false + summittPlan=null (no active plan / Stripe linkage /
      // SMS enable). Entitled + deletion → intentional full no-op (keep dedupe, 200).
      const deletionDecision =
        await evaluateEntitlementIncreasingWebhookWrite(userId);
      if (deletionDecision.decision === "lookup_failed") {
        await releaseStripeWebhookEventDedupe(event.id);
        console.warn(
          "[webhook] subscription.updated lookup_failed; released dedupe for retry",
          { event_id: event.id }
        );
        return new NextResponse("Webhook lookup failed", { status: 500 });
      }
      if (deletionDecision.decision === "blocked_due_to_deletion") {
        if (entitled) {
          console.warn(
            "[webhook] customer.subscription.updated: skip entitlement restore (account deletion)",
            { scope: deletionDecision.scope }
          );
          return acknowledgeProcessedStripeEvent(event.id);
        }
        try {
          await updateClerkPublicMetadata(userId, {
            summittSubscribed: false,
            summittPlan: null,
          });
          const existingBlocked = await getClerkPublicMetadata(userId);
          await syncSmsAudience({
            userId: userId,
            phoneNumber: existingBlocked?.phoneNumber ?? null,
            smsEnabled: existingBlocked?.smsEnabled ?? null,
            timezone: existingBlocked?.timezone ?? null,
            smsTimePreference: existingBlocked?.smsTimePreference ?? null,
            summittSubscribed: false,
          });
        } catch (err) {
          console.error(
            "[webhook] deletion-safe projection failed; released dedupe for retry",
            { event_id: event.id, reason: webhookFailureReason(err) }
          );
          return releaseDedupeAndRetry(event.id, "deletion_projection_failed");
        }
        membershipCommitted = true;
        console.log(
          "✅ customer.subscription.updated → deletion-safe false/null only",
          userId
        );
        return acknowledgeProcessedStripeEvent(event.id);
      }

      if (entitled) {
        // Second guard immediately before entitlement-increasing Clerk/SMS writes.
        const secondGate = await gateEntitlementIncreasingWebhook(
          event.id,
          userId
        );
        if (secondGate.outcome === "ack_blocked") {
          return acknowledgeProcessedStripeEvent(event.id);
        }
        if (secondGate.outcome === "retry_lookup_failed") {
          return new NextResponse("Webhook lookup failed", { status: 500 });
        }
      }

      const clerkPatch: Record<string, unknown> = {
        stripeCustomerId:
          typeof subscription.customer === "string"
            ? subscription.customer
            : null,
        stripeSubscriptionId: subscription.id,
      };

      const subMeta = subscription.metadata as Record<string, unknown> | null | undefined;
      if (subMeta?.summittAcquisition === "coach") {
        clerkPatch.acquisitionSource = "coach";
      }

      try {
        await updateClerkPublicMetadata(userId, clerkPatch as Record<string, any>);
      } catch (err) {
        console.error(
          "[webhook] customer.subscription.updated linkage Clerk write failed",
          err
        );
        return releaseDedupeAndRetry(event.id, "clerk_projection_failed");
      }

      const projected = await projectMembershipFromEventSubscription({
        eventId: event.id,
        userId,
        subscription,
      });
      if (projected === "retry") {
        return new NextResponse("Webhook error", { status: 500 });
      }
      membershipCommitted = true;
      try {
        const previous = event.data.previous_attributes as { cancel_at_period_end?: boolean } | null | undefined;
        if (previous?.cancel_at_period_end === true && subscription.cancel_at_period_end === false) {
          await recordRetentionInstrumentEvent({
            clerkUserId: userId,
            eventType: "cancellation_reversed",
            idempotencyKey: `cancellation_reversed:${event.id}`,
            occurredAt: new Date(event.created * 1000).toISOString(),
            payload: { subscription_id: subscription.id },
          });
        }
      } catch {
        console.warn("[webhook] cancellation reversal record isolated failure");
      }

      const stripeFirstIntentId = readCheckoutIntentId(subscription.metadata);
      if (stripeFirstIntentId) {
        try {
          const outcome = await reconcileStripeFirstSubscription(stripeFirstIntentId);
          if (outcome === "retry") {
            return releaseDedupeAndRetry(event.id, "stripe_first_hold");
          }
        } catch (err) {
          console.error("[webhook] stripe-first hold release failed", {
            event_id: event.id,
            reason: webhookFailureReason(err),
          });
          return releaseDedupeAndRetry(event.id, "stripe_first_hold");
        }
      }

      console.log("✅ customer.subscription.updated → metadata updated", userId);
      try {
        const linkedCustomer = typeof subscription.customer === "string" ? subscription.customer : null;
        if (subscription.status === "trialing") {
          await noteAcquisitionTrial({
            email: null,
            clerkUserId: userId,
            customerId: linkedCustomer,
            subscriptionId: subscription.id,
            eventId: event.id,
            journeyId: journeyIdFromStripeMetadata(subscription.metadata),
            campaignId: campaignIdFromStripeMetadata(subscription.metadata),
          });
        } else if (
          subscription.status === "canceled" ||
          subscription.status === "incomplete_expired" ||
          subscription.status === "unpaid"
        ) {
          await noteAcquisitionClosed({ subscriptionId: subscription.id, eventId: event.id });
        }
      } catch {
        console.warn("[webhook] acquisition subscription link isolated failure");
      }
    }

    // ======================================================
    // EVENT 3 — Subscription Deleted (Canceled)
    // ======================================================
    if (event.type === "customer.subscription.deleted") {
      let subscription = event.data.object as Stripe.Subscription;

      const userId = await resolveUserIdForSubscription(subscription);
      if (!userId) {
        console.warn("[webhook] subscription.deleted missing userId", {
          event_id: event.id,
          subscription_id: subscription.id,
        });
        return acknowledgeProcessedStripeEvent(event.id);
      }

      if (replayingAbandonedClaim) {
        try {
          subscription = await stripe.subscriptions.retrieve(subscription.id);
        } catch (err) {
          console.error(
            "[webhook] abandoned subscription.deleted retrieve failed",
            { event_id: event.id, reason: webhookFailureReason(err) }
          );
          return releaseDedupeAndRetry(event.id, "stripe_lookup_failed");
        }
        if (
          await abandonedReplayWouldRewindNewerSubscription(
            userId,
            subscription.id
          )
        ) {
          console.warn(
            "[webhook] abandoned subscription.deleted left newer subscription in place",
            { event_id: event.id, subscription_id: subscription.id }
          );
          return acknowledgeProcessedStripeEvent(event.id);
        }
      }

      console.log("🚫 Subscription canceled → projecting membership", userId);

      try {
        await updateClerkPublicMetadata(userId, {
          stripeSubscriptionId: subscription.id,
        });
      } catch (err) {
        console.error(
          "[webhook] customer.subscription.deleted linkage Clerk write failed",
          err
        );
        return releaseDedupeAndRetry(event.id, "clerk_projection_failed");
      }

      const projected = await projectMembershipFromEventSubscription({
        eventId: event.id,
        userId,
        subscription,
      });
      if (projected === "retry") {
        return new NextResponse("Webhook error", { status: 500 });
      }
      membershipCommitted = true;
      try {
        await noteAcquisitionClosed({ subscriptionId: subscription.id, eventId: event.id });
      } catch {
        console.warn("[webhook] acquisition close link isolated failure");
      }
    }

    // ======================================================
    // EVENT 4 — Payment Failed
    // ======================================================
    if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object as Stripe.Invoice;

      const subscriptionId = extractSubscriptionIdFromInvoice(invoice);
      if (!subscriptionId) {
        console.warn("[webhook] invoice.payment_failed missing subscription", {
          event_id: event.id,
        });
        return acknowledgeProcessedStripeEvent(event.id);
      }

      let subscription: Stripe.Subscription;
      try {
        subscription = await stripe.subscriptions.retrieve(subscriptionId);
      } catch (err) {
        console.error(
          "[webhook] invoice.payment_failed Stripe retrieve failed",
          err
        );
        return releaseDedupeAndRetry(event.id, "stripe_lookup_failed");
      }

      const userId = await resolveUserIdForSubscription(subscription);
      if (!userId) {
        console.warn("[webhook] invoice.payment_failed missing userId", {
          event_id: event.id,
        });
        return acknowledgeProcessedStripeEvent(event.id);
      }

      if (
        replayingAbandonedClaim &&
        (await abandonedReplayWouldRewindNewerSubscription(
          userId,
          subscription.id
        ))
      ) {
        console.warn(
          "[webhook] abandoned invoice.payment_failed left newer subscription in place",
          { event_id: event.id, subscription_id: subscription.id }
        );
        return acknowledgeProcessedStripeEvent(event.id);
      }

      console.log("⚠️ Payment failed → projecting membership", userId);

      const projected = await projectMembershipFromEventSubscription({
        eventId: event.id,
        userId,
        subscription,
      });
      if (projected === "retry") {
        return new NextResponse("Webhook error", { status: 500 });
      }
      membershipCommitted = true;
      try {
        if (invoice.id) {
          await recordPaymentFailedInstrument({
            clerkUserId: userId,
            invoiceId: invoice.id,
            subscriptionId: subscription.id,
            billingReason: invoice.billing_reason ?? null,
            interval: subscriptionBillingInterval(subscription),
            attemptCount: typeof invoice.attempt_count === "number" ? invoice.attempt_count : null,
            occurredAt: new Date(event.created * 1000).toISOString(),
          });
        }
      } catch {
        console.warn("[webhook] payment failure record isolated failure");
      }
    }

    // ======================================================
    // EVENT 5 — Payment Restored
    // ======================================================
    if (event.type === "invoice.paid") {
      const invoice = event.data.object as Stripe.Invoice;

      const subscriptionId = extractSubscriptionIdFromInvoice(invoice);
      if (!subscriptionId) {
        console.warn("[webhook] invoice.paid missing subscription", {
          event_id: event.id,
        });
        return acknowledgeProcessedStripeEvent(event.id);
      }

      let subscription: Stripe.Subscription;
      try {
        subscription = await stripe.subscriptions.retrieve(subscriptionId);
      } catch (err) {
        console.error("[webhook] invoice.paid Stripe retrieve failed", err);
        return releaseDedupeAndRetry(event.id, "stripe_lookup_failed");
      }

      const userId = await resolveUserIdForSubscription(subscription);
      if (!userId) {
        console.warn("[webhook] invoice.paid missing userId", {
          event_id: event.id,
        });
        try {
          const intent = await loadIntentBySubscriptionId(subscription.id);
          if (intent && !isOwnerCanaryMetadata(subscription.metadata)) {
            await maybeEmitMetaSubscribeFromInvoicePaid({
              stripe,
              invoice,
              subscription,
              userId: null,
              eventCreatedUnix: event.created,
              checkoutIntent: intent,
            });
            try {
              await maybeEmitGoogleAdsFirstPayment({
                stripe,
                invoice,
                subscription,
                eventCreatedUnix: event.created,
                intent,
              });
            } catch {
              console.warn("[webhook] Google Ads payment before Clerk linkage isolated failure");
            }
          }
        } catch {
          console.warn("[webhook] Meta Subscribe before Clerk linkage isolated failure");
        }
        try {
          if (invoice.id && !isOwnerCanaryMetadata(subscription.metadata)) {
            const firstPaid = await checkFirstPaidInvoiceForSubscription({
              stripe,
              subscriptionId: subscription.id,
              currentInvoiceId: invoice.id,
            });
            if (firstPaid.status === "first_paid") {
              await noteAcquisitionPaid({
                subscriptionId: subscription.id,
                eventId: event.id,
                clerkUserId: null,
                journeyId: journeyIdFromStripeMetadata(subscription.metadata),
                campaignId: campaignIdFromStripeMetadata(subscription.metadata),
                email: invoice.customer_email ?? null,
              });
            }
          }
        } catch {
          console.warn("[webhook] acquisition payment link isolated failure");
        }
        return acknowledgeProcessedStripeEvent(event.id);
      }

      if (
        replayingAbandonedClaim &&
        (await abandonedReplayWouldRewindNewerSubscription(
          userId,
          subscription.id
        ))
      ) {
        console.warn(
          "[webhook] abandoned invoice.paid left newer subscription in place",
          { event_id: event.id, subscription_id: subscription.id }
        );
        return acknowledgeProcessedStripeEvent(event.id);
      }

      const entitled = isSummittEntitledFromSubscription(subscription);

      if (entitled) {
        const firstGate = await gateEntitlementIncreasingWebhook(
          event.id,
          userId
        );
        if (firstGate.outcome === "ack_blocked") {
          return acknowledgeProcessedStripeEvent(event.id);
        }
        if (firstGate.outcome === "retry_lookup_failed") {
          return new NextResponse("Webhook lookup failed", { status: 500 });
        }
        // Second guard immediately before unlock writes.
        const secondGate = await gateEntitlementIncreasingWebhook(
          event.id,
          userId
        );
        if (secondGate.outcome === "ack_blocked") {
          return acknowledgeProcessedStripeEvent(event.id);
        }
        if (secondGate.outcome === "retry_lookup_failed") {
          return new NextResponse("Webhook lookup failed", { status: 500 });
        }
        console.log("✅ Payment restored → unlocking access", userId);
      } else {
        console.log(
          "✅ invoice.paid → subscription not entitled (e.g. paused); projecting membership",
          userId
        );
      }

      const projected = await projectMembershipFromEventSubscription({
        eventId: event.id,
        userId,
        subscription,
      });
      if (projected === "retry") {
        return new NextResponse("Webhook error", { status: 500 });
      }
      membershipCommitted = true;
      try {
        if (invoice.id) {
          await recordInvoicePaidInstrument({
            clerkUserId: userId,
            invoiceId: invoice.id,
            subscriptionId: subscription.id,
            billingReason: invoice.billing_reason ?? null,
            interval: subscriptionBillingInterval(subscription),
            occurredAt: new Date(event.created * 1000).toISOString(),
          });
        }
      } catch {
        console.warn("[webhook] payment recovery record isolated failure");
      }

      try {
        await maybeEmitMetaSubscribeFromInvoicePaid({
          stripe,
          invoice,
          subscription,
          userId,
          eventCreatedUnix: event.created,
        });
      } catch {
        console.warn("[webhook] Meta Subscribe isolated failure");
      }

      try {
        await maybeEmitGoogleAdsFirstPayment({
          stripe,
          invoice,
          subscription,
          eventCreatedUnix: event.created,
        });
      } catch {
        console.warn("[webhook] Google Ads payment isolated failure");
      }

      try {
        if (invoice.id) {
          const firstPaid = await checkFirstPaidInvoiceForSubscription({
            stripe,
            subscriptionId: subscription.id,
            currentInvoiceId: invoice.id,
          });
          if (firstPaid.status === "first_paid") {
            await noteAcquisitionPaid({
              subscriptionId: subscription.id,
              eventId: event.id,
              clerkUserId: userId,
              journeyId: journeyIdFromStripeMetadata(subscription.metadata),
              campaignId: campaignIdFromStripeMetadata(subscription.metadata),
              email: invoice.customer_email ?? null,
            });
          }
        }
      } catch {
        console.warn("[webhook] acquisition payment link isolated failure");
      }
    }

    return acknowledgeProcessedStripeEvent(event.id);
  } catch (err) {
    const reason = webhookFailureReason(err);
    if (membershipCommitted) {
      console.error("[webhook] processing_failed_after_membership", {
        event_id: event.id,
        reason,
      });
      return acknowledgeProcessedStripeEvent(event.id);
    }
    await releaseStripeWebhookEventDedupe(event.id);
    console.error("[webhook] processing_failed_before_membership", {
      event_id: event.id,
      reason,
    });
    return new NextResponse("Webhook error", { status: 500 });
  }
}

function subscriptionBillingInterval(subscription: Stripe.Subscription): "month" | "year" | "other" {
  const interval = subscription.items?.data?.[0]?.price?.recurring?.interval;
  if (interval === "month" || interval === "year") return interval;
  return "other";
}

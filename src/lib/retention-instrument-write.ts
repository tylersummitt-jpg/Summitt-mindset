/**
 * Fail-open facts for retention. A failed insert does not change the customer operation
 * and is warned, so a missing row is not proof that nothing happened.
 *
 * The database function holds the shared deletion fence in the same transaction
 * as the insert. Function settings apply the 75ms lock timeout and 250ms
 * statement timeout when the function is entered. set_config inside the body
 * applies only to later statements. The application stops waiting at 400ms.
 * Stopping the wait does not by itself cancel Postgres. A missing row is accepted.
 */

import { invoicePaidEventTypes, lateFailureEventTypes } from "@/lib/retention-instrument";
import { supabaseServer } from "@/lib/supabase-server";

const ANALYTICS_WAIT_MS = 400;

type AnalyticsResponse = {
  data: unknown;
  error: { code?: string; message?: string } | null;
};

type AnalyticsBuilder = PromiseLike<AnalyticsResponse> & {
  abortSignal?: (signal: AbortSignal) => AnalyticsBuilder;
};

export async function recordFencedMemberEvent(args: {
  clerkUserId: string;
  eventType: string;
  source: "retention_instrument" | "sms_preference" | "member_experience";
  idempotencyKey: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}): Promise<"recorded" | "duplicate" | "failed" | "skipped"> {
  const clerkUserId = args.clerkUserId.trim();
  if (!clerkUserId || !args.idempotencyKey.trim() || !args.eventType.trim()) return "failed";
  try {
    const builder = supabaseServer.rpc("retention_record_member_event", {
      p_clerk_user_id: clerkUserId,
      p_event_type: args.eventType,
      p_source: args.source,
      p_idempotency_key: args.idempotencyKey,
      p_occurred_at: args.occurredAt,
      p_payload: args.payload,
    }) as AnalyticsBuilder;
    const { data, error } = await boundAnalytics(builder);
    if (error) {
      console.warn("[retention-instrument] write failed", {
        eventType: args.eventType,
        code: error.code ?? "unknown",
      });
      return "failed";
    }
    if (data === "recorded") return "recorded";
    if (data === "duplicate") return "duplicate";
    if (data === "blocked") return "skipped";
    console.warn("[retention-instrument] write failed", {
      eventType: args.eventType,
      code: typeof data === "string" ? data : "unexpected",
    });
    return "failed";
  } catch (error) {
    console.warn("[retention-instrument] write failed", {
      eventType: args.eventType,
      message: error instanceof Error ? error.name : "write_failed",
    });
    return "failed";
  }
}

export async function recordRetentionInstrumentEvent(args: {
  clerkUserId: string;
  eventType: string;
  idempotencyKey: string;
  occurredAt: string;
  payload: Record<string, string | number | boolean | null>;
}): Promise<"recorded" | "duplicate" | "failed" | "skipped"> {
  return recordFencedMemberEvent({ ...args, source: "retention_instrument" });
}

export async function recordInvoicePaidInstrument(args: {
  clerkUserId: string;
  invoiceId: string;
  subscriptionId: string;
  billingReason: string | null;
  interval: "month" | "year" | "other";
  occurredAt: string;
}): Promise<void> {
  const invoiceId = args.invoiceId.trim();
  if (!invoiceId) return;
  const found = await instrumentKeys([`payment_failed:${invoiceId}`]);
  const payload = {
    invoice_id: invoiceId,
    subscription_id: args.subscriptionId,
    billing_reason: args.billingReason,
    interval: args.interval,
  };
  await recordRetentionInstrumentEvent({
    clerkUserId: args.clerkUserId,
    eventType: "invoice_settled",
    idempotencyKey: `invoice_settled:${invoiceId}`,
    occurredAt: args.occurredAt,
    payload,
  });
  if (!found) return;
  for (const eventType of invoicePaidEventTypes({
    priorFailure: found.has(`payment_failed:${invoiceId}`),
    billingReason: args.billingReason,
    interval: args.interval,
  })) {
    await recordRetentionInstrumentEvent({
      clerkUserId: args.clerkUserId,
      eventType,
      idempotencyKey: `${eventType}:${invoiceId}`,
      occurredAt: args.occurredAt,
      payload,
    });
  }
}

export async function recordPaymentFailedInstrument(args: {
  clerkUserId: string;
  invoiceId: string;
  subscriptionId: string;
  billingReason: string | null;
  interval: "month" | "year" | "other";
  attemptCount: number | null;
  occurredAt: string;
}): Promise<void> {
  const invoiceId = args.invoiceId.trim();
  if (!invoiceId) return;
  const found = await instrumentKeys([
    `invoice_settled:${invoiceId}`,
    `payment_recovered:${invoiceId}`,
    `annual_renewal:${invoiceId}`,
  ]);
  if (!found) return;
  const settled =
    found.has(`invoice_settled:${invoiceId}`) ||
    found.has(`payment_recovered:${invoiceId}`) ||
    found.has(`annual_renewal:${invoiceId}`);
  const annualCycle = args.billingReason === "subscription_cycle" && args.interval === "year";
  for (const eventType of lateFailureEventTypes({ settled, annualCycle })) {
    await recordRetentionInstrumentEvent({
      clerkUserId: args.clerkUserId,
      eventType,
      idempotencyKey: `${eventType}:${invoiceId}`,
      occurredAt: args.occurredAt,
      payload: {
        invoice_id: invoiceId,
        subscription_id: args.subscriptionId,
        billing_reason: args.billingReason,
        interval: args.interval,
        attempt_count: eventType === "payment_failed" ? args.attemptCount : null,
      },
    });
  }
}

async function instrumentKeys(keys: string[]): Promise<Set<string> | null> {
  const first = await instrumentKeysOnce(keys);
  if (first) return first;
  return instrumentKeysOnce(keys);
}

async function instrumentKeysOnce(keys: string[]): Promise<Set<string> | null> {
  try {
    const builder = supabaseServer.rpc("retention_member_event_keys", {
      p_keys: keys,
    }) as AnalyticsBuilder;
    const { data, error } = await boundAnalytics(builder);
    if (error || !Array.isArray(data)) {
      console.warn("[retention-instrument] payment lookup failed", {
        code: error?.code ?? "unknown",
      });
      return null;
    }
    return new Set(data.filter((key): key is string => typeof key === "string"));
  } catch (error) {
    console.warn("[retention-instrument] payment lookup failed", {
      message: error instanceof Error ? error.name : "lookup_failed",
    });
    return null;
  }
}

function boundAnalytics(builder: AnalyticsBuilder): AnalyticsBuilder {
  if (typeof builder.abortSignal !== "function") return builder;
  return builder.abortSignal(AbortSignal.timeout(ANALYTICS_WAIT_MS));
}

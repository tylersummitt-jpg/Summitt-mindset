/**
 * Append a preference change to the existing event table.
 * A failed insert does not fail the preference save and does not send a text.
 */

import { recordFencedMemberEvent } from "@/lib/retention-instrument-write";
import type { SmsPreferenceChange } from "@/lib/sms-preference-history";

const PRIVATE_KEYS = ["message", "raw_body", "answer_text", "comment", "body", "sms_body", "source_message_sid"];

export async function recordSmsPreferenceChange(args: {
  clerkUserId: string;
  change: SmsPreferenceChange | null;
  idempotencyKey: string;
}): Promise<void> {
  if (!args.change || args.change.kind === "noop") return;
  const clerkUserId = args.clerkUserId.trim();
  if (!clerkUserId || !args.idempotencyKey.trim()) return;
  const payload: Record<string, unknown> = { fields: args.change.fields, ...args.change.values };
  for (const key of PRIVATE_KEYS) delete payload[key];
  await recordFencedMemberEvent({
    clerkUserId,
    eventType: args.change.kind === "confirmed_same_delivery" ? "sms_preference_confirmed" : "sms_preference_changed",
    source: "sms_preference",
    idempotencyKey: args.idempotencyKey,
    occurredAt: new Date().toISOString(),
    payload,
  });
}

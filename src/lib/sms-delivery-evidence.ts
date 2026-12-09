/**
 * Delivery evidence is separate from sms_send_events.status.
 * Provider acceptance is not handset delivery.
 * A callback never moves a terminal state backward and never sends a text.
 */

export type DeliveryEvidenceState = "accepted" | "delivered" | "undelivered" | "failed";

export type DeliveryEvidencePatch = {
  delivery_state: DeliveryEvidenceState;
  delivery_updated_at: string;
  delivery_error_code: string | null;
};

const TERMINAL = new Set<DeliveryEvidenceState>(["delivered", "undelivered", "failed"]);

export function normalizeTwilioDeliveryStatus(status: string | null | undefined): DeliveryEvidenceState | null {
  const value = (status ?? "").trim().toLowerCase();
  if (value === "queued" || value === "sending" || value === "accepted" || value === "sent") return "accepted";
  if (value === "delivered") return "delivered";
  if (value === "undelivered") return "undelivered";
  if (value === "failed") return "failed";
  return null;
}

export function deliveryErrorCode(value: string | null | undefined): string | null {
  const code = (value ?? "").trim();
  if (!/^\d{1,8}$/.test(code)) return null;
  return code;
}

/**
 * Null means the callback does not change stored evidence.
 * Accepted covers Twilio queued, sending, accepted, and sent. None of those is handset delivery.
 */
export function deliveryEvidencePatch(
  current: string | null | undefined,
  incomingStatus: string | null | undefined,
  errorCode: string | null | undefined,
  updatedAt: string
): DeliveryEvidencePatch | null {
  const next = normalizeTwilioDeliveryStatus(incomingStatus);
  if (!next) return null;
  const stored = normalizeTwilioDeliveryStatus(current) ?? (current?.trim().toLowerCase() as DeliveryEvidenceState | undefined);
  const currentState = stored && isState(stored) ? stored : null;
  if (currentState === next) return null;
  if (currentState && TERMINAL.has(currentState)) return null;
  if (currentState === "accepted" && next === "accepted") return null;
  const code = next === "undelivered" || next === "failed" ? deliveryErrorCode(errorCode) : null;
  return {
    delivery_state: next,
    delivery_updated_at: updatedAt,
    delivery_error_code: code,
  };
}

function isState(value: string): value is DeliveryEvidenceState {
  return value === "accepted" || value === "delivered" || value === "undelivered" || value === "failed";
}

const PROVIDER_MESSAGE_SID = /^(SM|MM)[0-9a-fA-F]{32}$/;

export function providerMessageSid(value: string | null | undefined): string | null {
  const sid = (value ?? "").trim();
  return PROVIDER_MESSAGE_SID.test(sid) ? sid : null;
}

export function publicCallbackUrl(args: {
  forwardedProto: string | null;
  host: string | null;
  pathname: string;
  search: string;
}): string | null {
  const host = (args.host ?? "").trim();
  if (!host || host.includes("/") || /\s/.test(host)) return null;
  const forwarded = (args.forwardedProto ?? "").split(",")[0]?.trim().toLowerCase();
  const proto = forwarded === "http" || forwarded === "https" ? forwarded : "https";
  return `${proto}://${host}${args.pathname}${args.search}`;
}

export function formParamsToTwilioRecord(params: URLSearchParams): Record<string, string | string[]> {
  const grouped = new Map<string, string[]>();
  for (const [key, value] of params.entries()) {
    const list = grouped.get(key) ?? [];
    list.push(value);
    grouped.set(key, list);
  }
  const record: Record<string, string | string[]> = {};
  for (const [key, values] of grouped) record[key] = values.length === 1 ? values[0] : values;
  return record;
}

export function deliveryRowDecision(rowCount: number): "apply" | "unmatched" | "ambiguous" {
  if (rowCount === 1) return "apply";
  if (rowCount > 1) return "ambiguous";
  return "unmatched";
}

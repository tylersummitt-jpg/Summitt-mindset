import { NextResponse } from "next/server";
import twilio from "twilio";

import {
  deliveryEvidencePatch,
  deliveryRowDecision,
  formParamsToTwilioRecord,
  providerMessageSid,
  publicCallbackUrl,
} from "@/lib/sms-delivery-evidence";
import { supabaseServer } from "@/lib/supabase-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;

/**
 * Twilio delivery callback.
 * This route does not send an SMS and does not change sms_send_events.status or metadata.
 * Delivery evidence is written only to delivery_state, delivery_updated_at, and delivery_error_code.
 * Those columns are not applied until the reviewed migration in supabase/manual runs.
 * HTTP 503 asks Twilio to retry a temporary database failure. It does not prove Twilio will retry.
 * A message with no sms_send_events row is acknowledged. Many Messaging Service callbacks
 * are for sends this table does not store.
 */
export async function POST(req: Request) {
  const signature = req.headers.get("x-twilio-signature");
  const rawBody = await req.text();
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(rawBody);
  } catch {
    return new NextResponse(null, { status: 400 });
  }
  const requestUrl = new URL(req.url);
  const fullUrl = publicCallbackUrl({
    forwardedProto: req.headers.get("x-forwarded-proto"),
    host: req.headers.get("host"),
    pathname: requestUrl.pathname,
    search: requestUrl.search,
  });
  if (!fullUrl) return NextResponse.json({ ok: false }, { status: 400 });
  if (!TWILIO_AUTH_TOKEN || !TWILIO_ACCOUNT_SID) return NextResponse.json({ ok: false }, { status: 500 });
  const fields = formParamsToTwilioRecord(params);
  if (!twilio.validateRequest(TWILIO_AUTH_TOKEN, signature ?? "", fullUrl, fields)) {
    return NextResponse.json({ ok: false }, { status: 403 });
  }
  const accountSid = oneField(fields.AccountSid).trim();
  if (!accountSid || accountSid !== TWILIO_ACCOUNT_SID) {
    return NextResponse.json({ ok: false }, { status: 403 });
  }

  const messageSid = providerMessageSid(oneField(fields.MessageSid));
  if (!messageSid) {
    noteUnmatched("malformed_sid");
    return new NextResponse(null, { status: 204 });
  }
  const status = oneField(fields.MessageStatus) || null;
  const errorCode = oneField(fields.ErrorCode) || null;
  if (!deliveryEvidencePatch(null, status, errorCode, new Date().toISOString())) {
    return new NextResponse(null, { status: 204 });
  }

  const found = await lookupDeliveryRows(messageSid);
  if (found === "retry") return NextResponse.json({ ok: false }, { status: 503 });
  const decision = deliveryRowDecision(found.length);
  if (decision !== "apply") {
    noteUnmatched(decision);
    return new NextResponse(null, { status: 204 });
  }
  const row = found[0];
  if (!row) {
    noteUnmatched("unmatched");
    return new NextResponse(null, { status: 204 });
  }

  const applied = await applyDelivery(row.id, row.delivery_state, status, errorCode);
  if (applied === "saved" || applied === "unchanged") return new NextResponse(null, { status: 204 });
  if (applied === "retry") return NextResponse.json({ ok: false }, { status: 503 });

  const again = await lookupDeliveryRows(messageSid);
  if (again === "retry") return NextResponse.json({ ok: false }, { status: 503 });
  if (deliveryRowDecision(again.length) !== "apply" || !again[0]) {
    noteUnmatched(again.length > 1 ? "ambiguous" : "unmatched");
    return new NextResponse(null, { status: 204 });
  }
  const second = await applyDelivery(again[0].id, again[0].delivery_state, status, errorCode);
  if (second === "saved" || second === "unchanged") return new NextResponse(null, { status: 204 });
  return NextResponse.json({ ok: false }, { status: 503 });
}

type DeliveryRow = { id: string; delivery_state: unknown };

async function lookupDeliveryRows(messageSid: string): Promise<DeliveryRow[] | "retry"> {
  const found = await supabaseServer
    .from("sms_send_events")
    .select("id, delivery_state")
    .eq("message_sid", messageSid)
    .limit(2);
  if (found.error) return "retry";
  if (!Array.isArray(found.data)) return [];
  return found.data.flatMap((row) => {
    if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string") return [];
    return [{ id: row.id, delivery_state: "delivery_state" in row ? row.delivery_state : null }];
  });
}

async function applyDelivery(
  id: string,
  currentRaw: unknown,
  status: string | null,
  errorCode: string | null
): Promise<"saved" | "unchanged" | "lost" | "retry"> {
  const current = typeof currentRaw === "string" ? currentRaw : null;
  const next = deliveryEvidencePatch(current, status, errorCode, new Date().toISOString());
  if (!next) return "unchanged";
  let update = supabaseServer
    .from("sms_send_events")
    .update({
      delivery_state: next.delivery_state,
      delivery_updated_at: next.delivery_updated_at,
      delivery_error_code: next.delivery_error_code,
    })
    .eq("id", id);
  update = current == null ? update.is("delivery_state", null) : update.eq("delivery_state", current);
  const saved = await update.select("id");
  if (saved.error) return "retry";
  return Array.isArray(saved.data) && saved.data.length > 0 ? "saved" : "lost";
}

function oneField(value: string | string[] | undefined): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || value.length === 0) return "";
  return value.every((item) => item === value[0]) ? value[0] : "";
}

const unmatchedWindow = { count: 0, loggedAt: 0 };

function noteUnmatched(kind: string) {
  unmatchedWindow.count += 1;
  const now = Date.now();
  if (unmatchedWindow.count === 1 || now - unmatchedWindow.loggedAt >= 60_000) {
    console.warn("[twilio-status] unmatched delivery callback", {
      kind,
      countSinceLastLog: unmatchedWindow.count,
    });
    unmatchedWindow.loggedAt = now;
    unmatchedWindow.count = 0;
  }
}

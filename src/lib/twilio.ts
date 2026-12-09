// src/lib/twilio.ts

import Twilio from "twilio";
import { supabaseServer } from "@/lib/supabase-server";
import {
  AccountDeletionOutboundSmsError,
  assertOutboundSmsAllowedForAccountDeletion,
} from "@/lib/account-deletion/deletion-guards";

/**
 * ======================================================
 * Twilio Send Helper (CANONICAL - MESSAGING SERVICE)
 * ======================================================
 *
 * - Prefer Messaging Service (A2P compliant)
 * - Fallback to TWILIO_PHONE_NUMBER only if needed
 *
 * APP-041B2b: final deletion check runs immediately before messages.create
 * when a Clerk user id is present (or required). DB check + Twilio accept are
 * not atomic; this is the narrowest enforceable last line of defense.
 */

/**
 * Conservative SMS chunk size. Favor reliability over squeezing more text.
 * GSM-7 single segment = 160; we use 280 to stay under 2 segments with buffer.
 * Inbound / sendSMSChunked only — do not use as a TTO send ceiling.
 */
export const SMS_CHUNK_MAX_LENGTH = 280;

/**
 * Twilio error codes that refuse the request before a message is accepted.
 * A later delivery failure is not in this set. Status alone is not enough.
 */
const PRE_ACCEPTANCE_REFUSAL_CODES = new Set([
  20003, 20404, 21211, 21212, 21408, 21606, 21610, 21612, 21614,
]);

/**
 * "rejected" means Twilio refused the request before accepting a message.
 * Timeout, 408, 409, 429, 5xx, a missing code, or an error that already
 * carries a message SID do not prove non-acceptance.
 */
const ACCEPTED_MESSAGE_STATUSES = new Set(["queued", "accepted", "sending", "sent"]);

/**
 * A Twilio Message resource from the create response.
 * A bare identifier, an HTTP status, or a later delivery failure is not acceptance.
 */
export function trustworthyAcceptedMessageSid(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const record = error as {
    providerMessageBody?: unknown;
    response?: { data?: unknown };
  };
  const body = record.providerMessageBody ?? record.response?.data;
  if (!body || typeof body !== "object") return null;
  const message = body as { sid?: unknown; status?: unknown };
  const sid = typeof message.sid === "string" ? message.sid.trim() : "";
  const status = typeof message.status === "string" ? message.status.trim().toLowerCase() : "";
  if (!/^SM[0-9a-f]{32}$/i.test(sid)) return null;
  if (!ACCEPTED_MESSAGE_STATUSES.has(status)) return null;
  return sid;
}

export function classifyTwilioSendFailure(error: unknown): "rejected" | "uncertain" {
  if (!error || typeof error !== "object") return "uncertain";
  const record = error as { status?: unknown; code?: unknown; sid?: unknown };
  if (typeof record.sid === "string" && record.sid.trim().length > 0) return "uncertain";
  const status = Number(record.status);
  const code = Number(record.code);
  if (!Number.isFinite(status) || status < 400 || status >= 500) return "uncertain";
  if (status === 408 || status === 409 || status === 429) return "uncertain";
  if (!Number.isFinite(code) || !PRE_ACCEPTANCE_REFUSAL_CODES.has(code)) return "uncertain";
  return "rejected";
}

export type TwilioMessageLookup =
  | { result: "accepted"; messageStatus: string; acceptedAt: string | null }
  | { result: "not_found" }
  | { result: "unknown" };

/** Read a known SID. Does not send. Accepted includes later delivery failure. */
export async function lookupTwilioMessageAcceptance(sid: string): Promise<TwilioMessageLookup> {
  const trimmed = sid.trim();
  if (!trimmed || !isTwilioReady()) return { result: "unknown" };
  try {
    const message = await getTwilioClient().messages(trimmed).fetch();
    const messageStatus = typeof message.status === "string" ? message.status : "unknown";
    const created = message.dateCreated;
    const acceptedAt =
      created instanceof Date
        ? created.toISOString()
        : typeof created === "string" && Number.isFinite(Date.parse(created))
          ? new Date(created).toISOString()
          : null;
    return { result: "accepted", messageStatus, acceptedAt };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? Number((error as { code: unknown }).code)
        : Number.NaN;
    if (code === 20404) return { result: "not_found" };
    return { result: "unknown" };
  }
}

/**
 * Hard Twilio SMS Body transport ceiling used by Morning/Evening TTO callers.
 * sendSMS remains pass-through and does not truncate, clip, or rewrite.
 */
export {
  TWILIO_SMS_BODY_MAX_CHARS,
  smsBodyExceedsTwilioTransportMax,
} from "@/lib/sms-transport-max";

/**
 * Splits long SMS body into chunks. Prefers breaks at:
 * 1) double newline, 2) newline, 3) sentence boundary, 4) space, 5) hard cut.
 */
export function splitIntoChunks(body: string, maxChunk = SMS_CHUNK_MAX_LENGTH): string[] {
  const chunks: string[] = [];
  let remaining = (body || "").trim();
  if (!remaining) return [];

  while (remaining.length > 0) {
    if (remaining.length <= maxChunk) {
      chunks.push(remaining);
      break;
    }

    const piece = remaining.slice(0, maxChunk);
    let breakPoint = -1;

    const lastDoubleNewline = piece.lastIndexOf("\n\n");
    if (lastDoubleNewline > 0) {
      breakPoint = lastDoubleNewline + 2;
    } else {
      const lastNewline = piece.lastIndexOf("\n");
      if (lastNewline > 0) {
        breakPoint = lastNewline + 1;
      } else {
        const lastSentence = Math.max(
          piece.lastIndexOf(". "),
          piece.lastIndexOf("! "),
          piece.lastIndexOf("? ")
        );
        if (lastSentence > 0) {
          breakPoint = lastSentence + 2;
        } else {
          const lastSpace = piece.lastIndexOf(" ");
          breakPoint = lastSpace > 0 ? lastSpace + 1 : maxChunk;
        }
      }
    }

    const chunk = remaining.slice(0, breakPoint).trim();
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(breakPoint).trim();
  }

  return chunks.filter(Boolean);
}

/**
 * XML-escapes text for safe use inside TwiML <Message> body.
 */
export function escapeXmlForTwiml(text: string): string {
  return (text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Builds a TwiML <Response> with multiple <Message> nodes.
 * Each chunk becomes a separate SMS.
 */
export function buildTwimlResponse(chunks: string[]): string {
  const messages = chunks
    .filter(Boolean)
    .map((c) => `<Message>${escapeXmlForTwiml(c)}</Message>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${messages}</Response>`;
}

export type SendSMSChunkedResult = {
  chunkCount: number;
  chunkLengths: number[];
  messageSids: string[];
  firstStatus: string;
  firstSid: string;
};

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function getTwilioClient() {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  if (!accountSid || !authToken) {
    throw new Error("Twilio env missing (ACCOUNT_SID / AUTH_TOKEN)");
  }

  let lastBody: unknown = null;
  const RequestClient = (Twilio as unknown as { RequestClient: new () => { request: (opts: unknown) => Promise<{ body?: unknown }> } }).RequestClient;
  const inner = new RequestClient();
  const httpClient = {
    request(opts: never) {
      return inner.request(opts).then((response) => {
        lastBody = response?.body ?? null;
        return response;
      });
    },
  };
  const client = Twilio(accountSid, authToken, { httpClient: httpClient as never });
  return Object.assign(client, {
    lastProviderBody: () => lastBody,
  });
}

function getMessagingServiceSid() {
  return process.env.TWILIO_MESSAGING_SERVICE_SID || null;
}

function getFallbackFromNumber() {
  return process.env.TWILIO_PHONE_NUMBER || null;
}

export type LastOutboundSmsMeta = {
  clerkUserId: string;
  messageKind?:
    | "question"
    | "quote"
    | "coach"
    | "nudge"
    | "weekly"
    | "transactional";
  timeOfDay?: "morning" | "evening" | null;
  /** Full logical message when `body` is a single chunk of a longer send. */
  fullBodyForContext?: string;
  questionPosition?: number | null;
  deliverySnapshot?: Record<string, unknown> | null;
  chunkIndex?: number;
  chunkTotal?: number;
  /** When true, sendSMS does not upsert sms_last_outbound_context (e.g. daily-sms cron writes it). */
  skipLastOutboundContextUpsert?: boolean;
};

function inferLastOutboundMessageKind(
  body: string
): NonNullable<LastOutboundSmsMeta["messageKind"]> {
  const b = (body || "").trim();
  if (!b) return "transactional";
  if (/reply\s+with/i.test(b) && /[a-d]/i.test(b)) return "question";
  if (
    /^[A-D]\)\s/m.test(b) ||
    /\n[A-D]\)\s/.test(b)
  ) {
    return "question";
  }
  if (b.includes("\n\n") && !/reply\s+with/i.test(b) && b.length < 1200) {
    return "quote";
  }
  return "transactional";
}

async function tryUpsertLastOutboundAfterSend(args: {
  clerkUserId: string;
  fullBody: string;
  twilioMessageSid: string;
  messageKind: NonNullable<LastOutboundSmsMeta["messageKind"]>;
  timeOfDay?: "morning" | "evening" | null;
  questionPosition?: number | null;
  deliverySnapshot?: Record<string, unknown> | null;
}): Promise<void> {
  try {
    if (args.messageKind === "coach") {
      const { data: existing } = await supabaseServer
        .from("sms_last_outbound_context")
        .select("message_kind")
        .eq("clerk_user_id", args.clerkUserId)
        .maybeSingle();

      if (existing?.message_kind === "question") {
        return;
      }
    }

    const { error } = await supabaseServer
      .from("sms_last_outbound_context")
      .upsert(
        {
          clerk_user_id: args.clerkUserId,
          sent_at: new Date().toISOString(),
          message_kind: args.messageKind,
          full_body: args.fullBody,
          question_position: args.questionPosition ?? null,
          time_of_day: args.timeOfDay ?? null,
          twilio_message_sid: args.twilioMessageSid,
          delivery_snapshot: args.deliverySnapshot ?? null,
        },
        { onConflict: "clerk_user_id" }
      );

    if (error) {
      console.error("[twilio] sms_last_outbound_context upsert failed", {
        clerk_user_id: args.clerkUserId,
        error: error.message,
      });
    }
  } catch (e) {
    console.error("[twilio] sms_last_outbound_context upsert threw", {
      clerk_user_id: args.clerkUserId,
      e,
    });
  }
}

export async function sendSMS({
  to,
  body,
  lastOutbound,
  beforeCreate,
}: {
  to: string;
  body: string;
  lastOutbound?: LastOutboundSmsMeta;
  /** Scheduled-daily only. Runs after deletion preflight and immediately before messages.create. */
  beforeCreate?: () => Promise<void>;
}) {
  const client = getTwilioClient();

  const messagingServiceSid = getMessagingServiceSid();
  const fallbackFrom = getFallbackFromNumber();

  if (!messagingServiceSid && !fallbackFrom) {
    throw new Error(
      "Missing TWILIO_MESSAGING_SERVICE_SID and TWILIO_PHONE_NUMBER"
    );
  }

  // APP-041B2b: all production Phase-4 senders pass clerkUserId. Fail closed
  // when identity context is missing — never call Twilio for an unbound user send.
  const clerkUserId =
    typeof lastOutbound?.clerkUserId === "string"
      ? lastOutbound.clerkUserId.trim()
      : "";
  if (!clerkUserId) {
    console.warn(
      "[twilio] sendSMS refused: missing_clerk_user_id_for_outbound_sms"
    );
    throw new AccountDeletionOutboundSmsError("missing_clerk_user_id");
  }

  try {
    await assertOutboundSmsAllowedForAccountDeletion(clerkUserId);
  } catch (err) {
    if (err instanceof AccountDeletionOutboundSmsError) {
      console.warn("[twilio] sendSMS terminal non-send", { code: err.code });
    }
    throw err;
  }

  if (beforeCreate) await beforeCreate();

  let message: Awaited<ReturnType<typeof client.messages.create>>;
  try {
    message = await client.messages.create(
      messagingServiceSid
        ? { messagingServiceSid, to, body }
        : { from: fallbackFrom!, to, body }
    );
  } catch (error) {
    const raw = client.lastProviderBody();
    const parsed = typeof raw === "string" ? safeJson(raw) : raw;
    if (parsed && typeof parsed === "object" && error && typeof error === "object") {
      const carrier = error as { sid?: unknown; providerMessageBody?: unknown };
      carrier.providerMessageBody = parsed;
      const sid = "sid" in parsed ? String((parsed as { sid?: unknown }).sid ?? "") : "";
      if (sid.trim() && !(typeof carrier.sid === "string" && carrier.sid.trim())) {
        carrier.sid = sid.trim();
      }
    }
    throw error;
  }

  if (
    lastOutbound?.clerkUserId &&
    message.sid &&
    lastOutbound.skipLastOutboundContextUpsert !== true
  ) {
    const chunkTotal = lastOutbound.chunkTotal ?? 1;
    const chunkIndex = lastOutbound.chunkIndex ?? 0;
    if (chunkTotal <= 1 || chunkIndex === chunkTotal - 1) {
      const fullBody = lastOutbound.fullBodyForContext ?? body;
      const resolvedKind =
        lastOutbound.messageKind ?? inferLastOutboundMessageKind(fullBody);
      void tryUpsertLastOutboundAfterSend({
        clerkUserId: lastOutbound.clerkUserId,
        fullBody,
        twilioMessageSid: message.sid,
        messageKind: resolvedKind,
        timeOfDay: lastOutbound.timeOfDay,
        questionPosition: lastOutbound.questionPosition,
        deliverySnapshot: lastOutbound.deliverySnapshot,
      });
    }
  }

  return message;
}

/**
 * Canonical outbound sender. Splits long bodies into chunks and sends sequentially.
 * Returns metadata for logging.
 */
export async function sendSMSChunked({
  to,
  body,
  lastOutbound,
}: {
  to: string;
  body: string;
  lastOutbound?: Omit<LastOutboundSmsMeta, "chunkIndex" | "chunkTotal">;
}): Promise<SendSMSChunkedResult> {
  const chunks = splitIntoChunks(body);
  const chunkLengths = chunks.map((c) => c.length);
  const messageSids: string[] = [];
  let firstStatus = "unknown";

  for (let i = 0; i < chunks.length; i++) {
    const msg = await sendSMS({
      to,
      body: chunks[i],
      lastOutbound:
        lastOutbound && chunks.length > 0
          ? {
              ...lastOutbound,
              fullBodyForContext: lastOutbound.fullBodyForContext ?? body,
              chunkIndex: i,
              chunkTotal: chunks.length,
            }
          : undefined,
    });
    messageSids.push(msg.sid);
    if (messageSids.length === 1) firstStatus = msg.status ?? "unknown";
  }

  return {
    chunkCount: chunks.length,
    chunkLengths,
    messageSids,
    firstStatus,
    firstSid: messageSids[0] ?? "",
  };
}

export function isTwilioReady() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      (process.env.TWILIO_MESSAGING_SERVICE_SID || process.env.TWILIO_PHONE_NUMBER)
  );
}

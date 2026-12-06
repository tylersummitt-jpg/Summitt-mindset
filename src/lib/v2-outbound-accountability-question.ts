/**
 * Authoritative open-question recording after a provider acceptance has committed.
 * The database reads the persisted evidence. Callers do not supply the goal,
 * question text, timestamp, or outbound SID.
 */

import { createHash } from "node:crypto";
import { supabaseServer } from "@/lib/supabase-server";

export const QUESTION_GOAL_ID_METADATA_KEY = "question_goal_id";
export const QUESTION_BODY_SHA256_METADATA_KEY = "question_body_sha256";

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function scheduledQuestionEvidencePresent(
  metadata: Record<string, unknown> | null | undefined
): boolean {
  const goal =
    typeof metadata?.[QUESTION_GOAL_ID_METADATA_KEY] === "string"
      ? metadata[QUESTION_GOAL_ID_METADATA_KEY].trim()
      : "";
  const digest =
    typeof metadata?.[QUESTION_BODY_SHA256_METADATA_KEY] === "string"
      ? metadata[QUESTION_BODY_SHA256_METADATA_KEY].trim()
      : "";
  return Boolean(goal && digest);
}

/**
 * The question is attributable only when the accepted body is the original
 * full body or matches that body's SHA-256. A truncated snippet hash is not proof.
 */
export function scheduledQuestionGoalForAcceptedBody(args: {
  goalId: string | null;
  machineDraftBody: string | null;
  fullBodySha256: string | null;
  acceptedBody: string;
  activeGoalIds: string[];
}): string | null {
  const goalId = args.goalId?.trim() ?? "";
  if (!goalId || !args.activeGoalIds.includes(goalId)) return null;
  const machineBody = args.machineDraftBody ?? "";
  const storedDigest = args.fullBodySha256?.trim() ?? "";
  const exactBody = machineBody.length > 0 && machineBody === args.acceptedBody;
  const exactDigest = storedDigest.length > 0 && storedDigest === sha256Utf8(args.acceptedBody);
  if (!exactBody && !exactDigest) return null;
  return goalId;
}

/**
 * First accepted SID keeps its acceptance time, body, and question attribution.
 * A later persist must not invent a new timestamp or substitute a different goal.
 */
export function nextProviderAcceptanceSnapshot(args: {
  metadata: Record<string, unknown>;
  priorMessageSid: string;
  priorSmsBody: string;
  messageSid: string;
  body: string;
  nowIso: string;
  question: { goalId: string; bodySha256: string } | null;
}): { smsBody: string; metadata: Record<string, unknown> } | null {
  const priorSid = args.priorMessageSid.trim();
  if (priorSid && priorSid !== args.messageSid) return null;
  const alreadyAccepted = priorSid.length > 0;
  const existingAcceptance =
    typeof args.metadata.acceptance_recorded_at === "string" &&
    args.metadata.acceptance_recorded_at.trim()
      ? args.metadata.acceptance_recorded_at
      : null;
  const existingGoal =
    typeof args.metadata[QUESTION_GOAL_ID_METADATA_KEY] === "string" &&
    args.metadata[QUESTION_GOAL_ID_METADATA_KEY].trim()
      ? args.metadata[QUESTION_GOAL_ID_METADATA_KEY].trim()
      : null;
  const existingDigest =
    typeof args.metadata[QUESTION_BODY_SHA256_METADATA_KEY] === "string" &&
    args.metadata[QUESTION_BODY_SHA256_METADATA_KEY].trim()
      ? args.metadata[QUESTION_BODY_SHA256_METADATA_KEY].trim()
      : null;
  const existingFinal =
    typeof args.metadata.final_body_sent === "string" ? args.metadata.final_body_sent : null;
  const questionGoal = alreadyAccepted ? existingGoal : args.question?.goalId ?? null;
  const questionDigest = alreadyAccepted ? existingDigest : args.question?.bodySha256 ?? null;
  const acceptance = alreadyAccepted ? existingAcceptance : args.nowIso;
  const smsBody = alreadyAccepted ? args.priorSmsBody || existingFinal || args.body : args.body;
  const finalBody = alreadyAccepted ? existingFinal ?? smsBody : args.body;
  return {
    smsBody,
    metadata: {
      ...args.metadata,
      twilio_send_attempted: true,
      provider_message_sid: args.messageSid,
      final_body_sent: finalBody,
      note: "provider_accepted_unfinalized",
      ...(acceptance ? { acceptance_recorded_at: acceptance } : {}),
      ...(questionGoal && questionDigest
        ? {
            [QUESTION_GOAL_ID_METADATA_KEY]: questionGoal,
            [QUESTION_BODY_SHA256_METADATA_KEY]: questionDigest,
          }
        : {}),
    },
  };
}

type QuestionRpcResult =
  | { ok: true; outcome: string; reason: string }
  | { ok: false; error: string };

async function callQuestionRpc(args: {
  clerkUserId: string;
  source: "scheduled_send_event" | "inbound_coach_job";
  sourceId: string;
}): Promise<QuestionRpcResult> {
  const { data, error } = await supabaseServer.rpc("v2_record_outbound_accountability_question", {
    p_clerk_user_id: args.clerkUserId,
    p_source: args.source,
    p_source_id: args.sourceId,
  });
  if (error) return { ok: false, error: error.message };
  const row = (Array.isArray(data) ? data[0] : data) as
    | { outcome?: string; reason?: string }
    | null;
  return { ok: true, outcome: row?.outcome ?? "invalid", reason: row?.reason ?? "" };
}

export async function recordOutboundAccountabilityQuestion(args: {
  clerkUserId: string;
  source: "scheduled_send_event" | "inbound_coach_job";
  sourceId: string;
}): Promise<QuestionRpcResult> {
  const first = await callQuestionRpc(args);
  if (first.ok) return first;
  console.warn("[accountability-question] record failed; retrying once", {
    source: args.source,
    source_id: args.sourceId,
    message: first.error,
  });
  const second = await callQuestionRpc(args);
  if (!second.ok) {
    console.error("[accountability-question] record failed after retry", {
      source: args.source,
      source_id: args.sourceId,
      message: second.error,
    });
  }
  return second;
}

export async function recordScheduledAccountabilityQuestionIfAttributed(args: {
  clerkUserId: string;
  eventId: string;
  metadata: Record<string, unknown> | null | undefined;
}): Promise<void> {
  if (!scheduledQuestionEvidencePresent(args.metadata)) return;
  try {
    await recordOutboundAccountabilityQuestion({
      clerkUserId: args.clerkUserId,
      source: "scheduled_send_event",
      sourceId: args.eventId,
    });
  } catch (error) {
    console.error("[accountability-question] scheduled record failed", {
      event_id: args.eventId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function reactiveQuestionIsAttributed(row: {
  status?: unknown;
  sent_at?: unknown;
  outbound_message_sid?: unknown;
  reply_body?: unknown;
  accepted_coaching_decision?: unknown;
}): boolean {
  if (row.status !== "sent") return false;
  if (typeof row.sent_at !== "string" || !row.sent_at.trim()) return false;
  if (typeof row.outbound_message_sid !== "string" || !row.outbound_message_sid.trim()) return false;
  const reply = typeof row.reply_body === "string" ? row.reply_body.trim() : "";
  const decision = row.accepted_coaching_decision;
  if (!decision || typeof decision !== "object") return false;
  const outbound = (decision as { outbound_reply?: { body?: unknown; question_goal_id?: unknown } })
    .outbound_reply;
  const body = typeof outbound?.body === "string" ? outbound.body.trim() : "";
  const goal =
    typeof outbound?.question_goal_id === "string" ? outbound.question_goal_id.trim() : "";
  return Boolean(goal && reply && body && reply === body);
}

export async function recordReactiveAccountabilityQuestionIfAttributed(args: {
  messageSid: string;
  clerkUserId: string;
}): Promise<void> {
  try {
    const loaded = await supabaseServer
      .from("sms_inbound_coach_jobs")
      .select("status, sent_at, outbound_message_sid, reply_body, accepted_coaching_decision")
      .eq("message_sid", args.messageSid)
      .eq("clerk_user_id", args.clerkUserId)
      .maybeSingle();
    if (loaded.error || !loaded.data || !reactiveQuestionIsAttributed(loaded.data)) {
      if (loaded.error) {
        console.warn("[accountability-question] reactive evidence read failed", {
          message_sid: args.messageSid,
          message: loaded.error.message,
        });
      }
      return;
    }
    await recordOutboundAccountabilityQuestion({
      clerkUserId: args.clerkUserId,
      source: "inbound_coach_job",
      sourceId: args.messageSid,
    });
  } catch (error) {
    console.error("[accountability-question] reactive record failed", {
      message_sid: args.messageSid,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

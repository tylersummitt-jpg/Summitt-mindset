import "server-only";

import { randomUUID } from "node:crypto";

import { readClerkMembershipProjection } from "@/lib/member-entitlement-gate";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { enqueueMemberMemoryIndex } from "@/lib/lifetime-memory";
import { supabaseServer } from "@/lib/supabase-server";
import { buildRecentExactThread72h } from "@/lib/sms-recent-exact-thread-72h";
import { smsBodyExceedsTwilioTransportMax } from "@/lib/sms-transport-max";
import { resolveUserTimezone } from "@/lib/timezone";
import {
  classifyTwilioSendFailure,
  isTwilioReady,
  sendSMS,
  trustworthyAcceptedMessageSid,
} from "@/lib/twilio";

export const MANUAL_PAT_ANSWER_STATUS = "awaiting_manual_pat_answer";
export const MANUAL_PAT_THREAD_TAIL = 10;
export const SMS_NO_LONGER_ELIGIBLE_ERROR = "SMS is no longer eligible to send.";
export const MANUAL_PAT_RECENT_ACCEPTED_LIMIT = 20;
export const MANUAL_PAT_RECENT_ACCEPTED_DAYS = 7;

export type ManualPatAnswerUiState =
  | "waiting"
  | "saved"
  | "busy"
  | "sending"
  | "accepted"
  | "rejected"
  | "uncertain"
  | "blocked"
  | "stale";

export type ManualPatThreadLine = {
  role: "user" | "coach";
  body: string;
  at: string;
  atLocal: string;
};

export type ManualPatAnswerCard = {
  messageSid: string;
  clerkUserId: string;
  preferredName: string | null;
  receivedAt: string;
  question: string;
  replyBody: string;
  thread: ManualPatThreadLine[];
  status: string;
  uiState: ManualPatAnswerUiState;
  parkedAt: string | null;
  sentAt: string | null;
  outboundMessageSid: string | null;
  canSave: boolean;
  canSend: boolean;
};

type JobRow = {
  message_sid: string;
  clerk_user_id: string;
  from_phone: string;
  raw_body: string;
  status: string;
  reply_body: string | null;
  sent_at: string | null;
  outbound_message_sid: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  manual_pat_parked_at: string | null;
  member_turn_token: string | null;
};

function asJob(row: Record<string, unknown> | null | undefined): JobRow | null {
  if (!row || typeof row.message_sid !== "string" || !row.message_sid.trim()) {
    return null;
  }
  return {
    message_sid: row.message_sid,
    clerk_user_id: typeof row.clerk_user_id === "string" ? row.clerk_user_id : "",
    from_phone: typeof row.from_phone === "string" ? row.from_phone : "",
    raw_body: typeof row.raw_body === "string" ? row.raw_body : "",
    status: typeof row.status === "string" ? row.status : "",
    reply_body: typeof row.reply_body === "string" ? row.reply_body : null,
    sent_at: typeof row.sent_at === "string" ? row.sent_at : null,
    outbound_message_sid:
      typeof row.outbound_message_sid === "string" ? row.outbound_message_sid : null,
    last_error: typeof row.last_error === "string" ? row.last_error : null,
    created_at: typeof row.created_at === "string" ? row.created_at : "",
    updated_at: typeof row.updated_at === "string" ? row.updated_at : "",
    manual_pat_parked_at:
      typeof row.manual_pat_parked_at === "string" ? row.manual_pat_parked_at : null,
    member_turn_token:
      typeof row.member_turn_token === "string" ? row.member_turn_token : null,
  };
}

const JOB_SELECT =
  "message_sid, clerk_user_id, from_phone, raw_body, status, reply_body, sent_at, outbound_message_sid, last_error, created_at, updated_at, manual_pat_parked_at, member_turn_token";

async function loadJob(messageSid: string): Promise<JobRow | null> {
  const { data } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select(JOB_SELECT)
    .eq("message_sid", messageSid)
    .maybeSingle();
  return asJob((data ?? null) as Record<string, unknown> | null);
}

function uiStateForJob(job: JobRow): ManualPatAnswerUiState {
  if (job.status === "sent" && job.sent_at && job.outbound_message_sid) return "accepted";
  if (job.status === "provider_uncertain") return "uncertain";
  if (job.status === "sending") return "sending";
  if (job.status === MANUAL_PAT_ANSWER_STATUS) {
    return job.reply_body && job.reply_body.trim() ? "saved" : "waiting";
  }
  return "blocked";
}

function cardFromJob(
  job: JobRow,
  names: Map<string, string | null>,
  thread: ManualPatThreadLine[]
): ManualPatAnswerCard {
  const uiState = uiStateForJob(job);
  const waiting = job.status === MANUAL_PAT_ANSWER_STATUS;
  return {
    messageSid: job.message_sid,
    clerkUserId: job.clerk_user_id,
    preferredName: names.get(job.clerk_user_id) ?? null,
    receivedAt: job.created_at,
    question: job.raw_body,
    replyBody: job.reply_body ?? "",
    thread,
    status: job.status,
    uiState,
    parkedAt: job.manual_pat_parked_at,
    sentAt: job.sent_at,
    outboundMessageSid: job.outbound_message_sid,
    canSave: waiting,
    canSend: waiting,
  };
}

const LIVE_OWNERSHIP_ERROR = "This question is still being handled. Try again shortly.";

function isLegitimateUnmarkedWaiting(job: JobRow): boolean {
  return (
    job.status === MANUAL_PAT_ANSWER_STATUS &&
    !job.manual_pat_parked_at &&
    !job.sent_at &&
    !job.outbound_message_sid
  );
}

function waitingStateFailure(
  job: JobRow | null
): { ok: false; status: number; error: string; uiState?: ManualPatAnswerUiState } {
  if (!job) return { ok: false, status: 404, error: "Job not found." };
  if (job.status === "sending") {
    return { ok: false, status: 409, error: "This answer is currently sending.", uiState: "sending" };
  }
  if (job.status === "provider_uncertain") {
    return {
      ok: false,
      status: 409,
      error: "This answer is uncertain. Do not resend.",
      uiState: "uncertain",
    };
  }
  if (job.status === "sent") {
    return {
      ok: false,
      status: 409,
      error: "This answer was accepted by the provider.",
      uiState: "accepted",
    };
  }
  if (isLegitimateUnmarkedWaiting(job)) {
    return { ok: false, status: 409, error: LIVE_OWNERSHIP_ERROR, uiState: "busy" };
  }
  return {
    ok: false,
    status: 409,
    error: "This question is no longer waiting for an answer.",
    uiState: "stale",
  };
}

/**
 * On-demand adoption for a deliberate admin Save/Send.
 * The database guards decide whether leftover ownership can be released.
 * This does not grant send authority.
 */
async function adoptUnmarkedWaitingQuestion(
  messageSid: string
): Promise<
  | { ok: true; job: JobRow }
  | { ok: false; status: number; error: string; uiState?: ManualPatAnswerUiState }
> {
  const existing = await loadJob(messageSid);
  if (!existing) return { ok: false, status: 404, error: "Job not found." };
  if (existing.status === MANUAL_PAT_ANSWER_STATUS && existing.manual_pat_parked_at) {
    return { ok: true, job: existing };
  }
  if (!isLegitimateUnmarkedWaiting(existing)) {
    return waitingStateFailure(existing);
  }

  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      manual_pat_parked_at: nowIso,
      member_turn_token: null,
      member_turn_lease_until: null,
      updated_at: nowIso,
    })
    .eq("message_sid", messageSid)
    .eq("status", MANUAL_PAT_ANSWER_STATUS)
    .is("manual_pat_parked_at", null)
    .is("sent_at", null)
    .is("outbound_message_sid", null)
    .select(JOB_SELECT)
    .maybeSingle();

  if (error) {
    return { ok: false, status: 500, error: error.message || "adopt_failed" };
  }

  const latest = asJob((data ?? null) as Record<string, unknown> | null) ?? (await loadJob(messageSid));
  if (
    latest?.status === MANUAL_PAT_ANSWER_STATUS &&
    latest.manual_pat_parked_at &&
    !latest.sent_at &&
    !latest.outbound_message_sid
  ) {
    return { ok: true, job: latest };
  }
  return waitingStateFailure(latest);
}

async function resolveTimezone(clerkUserId: string): Promise<string> {
  try {
    const md = await getClerkPublicMetadata(clerkUserId);
    return resolveUserTimezone(md?.timezone);
  } catch {
    return resolveUserTimezone(null);
  }
}

async function loadThreadTail(clerkUserId: string): Promise<ManualPatThreadLine[]> {
  const timezone = await resolveTimezone(clerkUserId);
  try {
    const result = await buildRecentExactThread72h({
      clerkUserId,
      timezone,
      path: "inbound",
      preserveUserBodyFormatting: true,
    });
    return result.messages
      .filter((m) => m.role === "user" || m.role === "coach")
      .slice(-MANUAL_PAT_THREAD_TAIL)
      .map((m) => ({
        role: m.role === "coach" ? "coach" : "user",
        body: m.body,
        at: m.at,
        atLocal: m.at_local,
      }));
  } catch (err) {
    console.warn("[admin-manual-pat-answers] exact_thread_load_failed", {
      clerk_user_id: clerkUserId,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

async function loadPreferredNames(
  clerkIds: string[]
): Promise<Map<string, string | null>> {
  const names = new Map<string, string | null>();
  if (clerkIds.length === 0) return names;
  const { data: profiles } = await supabaseServer
    .from("user_profiles")
    .select("clerk_user_id, preferred_name")
    .in("clerk_user_id", clerkIds);
  for (const p of profiles ?? []) {
    const id = typeof p.clerk_user_id === "string" ? p.clerk_user_id : "";
    if (!id) continue;
    const name = typeof p.preferred_name === "string" ? p.preferred_name.trim() : "";
    names.set(id, name || null);
  }
  return names;
}

export async function listManualPatAnswers(): Promise<{
  rows: ManualPatAnswerCard[];
  recentAccepted: ManualPatAnswerCard[];
}> {
  const recentCutoff = new Date(
    Date.now() - MANUAL_PAT_RECENT_ACCEPTED_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  const [waitingRes, inflightRes, acceptedRes] = await Promise.all([
    supabaseServer
      .from("sms_inbound_coach_jobs")
      .select(JOB_SELECT)
      .eq("status", MANUAL_PAT_ANSWER_STATUS)
      .order("created_at", { ascending: true }),
    supabaseServer
      .from("sms_inbound_coach_jobs")
      .select(JOB_SELECT)
      .not("manual_pat_parked_at", "is", null)
      .in("status", ["sending", "provider_uncertain"])
      .order("updated_at", { ascending: true }),
    supabaseServer
      .from("sms_inbound_coach_jobs")
      .select(JOB_SELECT)
      .not("manual_pat_parked_at", "is", null)
      .eq("status", "sent")
      .gte("sent_at", recentCutoff)
      .order("sent_at", { ascending: false })
      .limit(MANUAL_PAT_RECENT_ACCEPTED_LIMIT),
  ]);

  if (waitingRes.error) throw new Error(waitingRes.error.message || "list_failed");
  if (inflightRes.error) throw new Error(inflightRes.error.message || "list_failed");
  if (acceptedRes.error) throw new Error(acceptedRes.error.message || "list_failed");

  const jobs = [
    ...((waitingRes.data ?? []) as Record<string, unknown>[]),
    ...((inflightRes.data ?? []) as Record<string, unknown>[]),
  ]
    .map((row) => asJob(row))
    .filter((row): row is JobRow => row != null);

  const acceptedJobs = ((acceptedRes.data ?? []) as Record<string, unknown>[])
    .map((row) => asJob(row))
    .filter((row): row is JobRow => row != null);

  const clerkIds = [
    ...new Set(
      [...jobs, ...acceptedJobs].map((j) => j.clerk_user_id).filter(Boolean)
    ),
  ];
  const names = await loadPreferredNames(clerkIds);

  const rows: ManualPatAnswerCard[] = [];
  for (const job of jobs) {
    rows.push(cardFromJob(job, names, await loadThreadTail(job.clerk_user_id)));
  }
  const recentAccepted: ManualPatAnswerCard[] = [];
  for (const job of acceptedJobs) {
    recentAccepted.push(cardFromJob(job, names, await loadThreadTail(job.clerk_user_id)));
  }
  return { rows, recentAccepted };
}

export async function readManualPatAnswerStatus(messageSid: string): Promise<
  | { ok: true; card: ManualPatAnswerCard }
  | { ok: false; status: number; error: string }
> {
  const sid = messageSid.trim();
  if (!sid) return { ok: false, status: 400, error: "message_sid required" };
  const job = await loadJob(sid);
  if (!job) return { ok: false, status: 404, error: "Job not found." };
  const marked = Boolean(job.manual_pat_parked_at);
  const waiting = job.status === MANUAL_PAT_ANSWER_STATUS;
  if (!marked && !waiting) {
    return { ok: false, status: 404, error: "Job not found." };
  }
  const names = await loadPreferredNames(job.clerk_user_id ? [job.clerk_user_id] : []);
  return {
    ok: true,
    card: cardFromJob(job, names, await loadThreadTail(job.clerk_user_id)),
  };
}

export async function saveManualPatDraft(args: {
  messageSid: string;
  replyBody: string;
}): Promise<{ ok: true; replyBody: string } | { ok: false; status: number; error: string }> {
  const messageSid = args.messageSid.trim();
  if (!messageSid) {
    return { ok: false, status: 400, error: "message_sid required" };
  }

  const existing = await loadJob(messageSid);
  if (!existing) {
    return { ok: false, status: 404, error: "Job not found." };
  }
  if (existing.status !== MANUAL_PAT_ANSWER_STATUS) {
    if (existing.status === "sending") {
      return { ok: false, status: 409, error: "This answer is currently sending." };
    }
    if (existing.status === "provider_uncertain") {
      return {
        ok: false,
        status: 409,
        error: "This answer is uncertain. Do not resend.",
      };
    }
    if (existing.status === "sent") {
      return {
        ok: false,
        status: 409,
        error: "This answer was accepted by the provider.",
      };
    }
    return { ok: false, status: 409, error: "This question is no longer waiting for an answer." };
  }

  if (!existing.manual_pat_parked_at) {
    const adopted = await adoptUnmarkedWaitingQuestion(messageSid);
    if (!adopted.ok) {
      return { ok: false, status: adopted.status, error: adopted.error };
    }
  }

  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      reply_body: args.replyBody,
      updated_at: nowIso,
    })
    .eq("message_sid", messageSid)
    .eq("status", MANUAL_PAT_ANSWER_STATUS)
    .select("message_sid, reply_body, status")
    .maybeSingle();

  if (error) {
    return { ok: false, status: 500, error: error.message || "save_failed" };
  }
  if (!data?.message_sid) {
    const latest = await loadJob(messageSid);
    if (latest?.status === "sending") {
      return { ok: false, status: 409, error: "This answer is currently sending." };
    }
    if (latest?.status === "provider_uncertain") {
      return {
        ok: false,
        status: 409,
        error: "This answer is uncertain. Do not resend.",
      };
    }
    if (latest && isLegitimateUnmarkedWaiting(latest)) {
      return { ok: false, status: 409, error: LIVE_OWNERSHIP_ERROR };
    }
    return { ok: false, status: 409, error: "This question is no longer waiting for an answer." };
  }

  return {
    ok: true,
    replyBody: typeof data.reply_body === "string" ? data.reply_body : args.replyBody,
  };
}

function rpcOutcome(data: unknown): { ok: boolean; outcome: string; record: Record<string, unknown> } {
  const record = (data ?? {}) as Record<string, unknown>;
  return {
    ok: record.ok === true,
    outcome: typeof record.outcome === "string" ? record.outcome : "unknown",
    record,
  };
}

async function rejectAttempt(messageSid: string, token: string): Promise<void> {
  await supabaseServer.rpc("v2_reject_manual_pat_answer_send", {
    p_message_sid: messageSid,
    p_turn_token: token,
  });
}

async function markUncertain(messageSid: string, token: string): Promise<void> {
  await supabaseServer.rpc("v2_mark_manual_pat_answer_uncertain", {
    p_message_sid: messageSid,
    p_turn_token: token,
  });
}

async function acceptAttempt(args: {
  messageSid: string;
  token: string;
  outboundSid: string;
  acceptedAt: string;
}): Promise<boolean> {
  const accepted = await supabaseServer.rpc("v2_accept_manual_pat_answer_send", {
    p_message_sid: args.messageSid,
    p_turn_token: args.token,
    p_outbound_message_sid: args.outboundSid,
    p_accepted_at: args.acceptedAt,
  });
  const parsed = rpcOutcome(accepted.data);
  if (parsed.ok) return true;
  const latest = await loadJob(args.messageSid);
  return (
    latest?.status === "sent" &&
    latest.outbound_message_sid === args.outboundSid &&
    Boolean(latest.sent_at)
  );
}

function claimError(outcome: string): { status: number; error: string; uiState: ManualPatAnswerUiState } {
  if (outcome === "member_busy") {
    return { status: 409, error: "Temporarily busy. Try again shortly.", uiState: "busy" };
  }
  if (outcome === "draft_mismatch") {
    return {
      status: 409,
      error: "The saved draft changed. Reload and review the current answer.",
      uiState: "stale",
    };
  }
  if (
    outcome === "sms_consent" ||
    outcome === "unresolved_stop" ||
    outcome === "receipt_missing" ||
    outcome === "account_deletion_blocked" ||
    outcome === "opt_out_review"
  ) {
    const error =
      outcome === "unresolved_stop"
        ? "A STOP was received and consent has not finished updating. This answer was not sent."
        : SMS_NO_LONGER_ELIGIBLE_ERROR;
    return { status: 409, error, uiState: "blocked" };
  }
  if (outcome === "not_waiting") {
    return {
      status: 409,
      error: "This question is no longer waiting for an answer.",
      uiState: "stale",
    };
  }
  return { status: 409, error: "This answer could not be claimed.", uiState: "stale" };
}

/**
 * Operator send for a parked manual Pat answer.
 * Exact reviewed body. One sendSMS request. Never uses reply_ready.
 */
export async function sendManualPatCoachReply(args: {
  messageSid: string;
  replyBody: string;
}): Promise<
  | {
      ok: true;
      outboundMessageSid: string;
      sentAt: string;
      bodySent: string;
      providerAccepted: true;
    }
  | { ok: false; status: number; error: string; uiState?: ManualPatAnswerUiState }
> {
  const sid = args.messageSid.trim();
  if (!sid) {
    return { ok: false, status: 400, error: "message_sid required" };
  }
  if (typeof args.replyBody !== "string") {
    return { ok: false, status: 400, error: "Reviewed answer is required." };
  }
  if (!args.replyBody.trim()) {
    return { ok: false, status: 400, error: "Answer is empty." };
  }
  if (smsBodyExceedsTwilioTransportMax(args.replyBody)) {
    return {
      ok: false,
      status: 400,
      error: "This answer is longer than the SMS transport ceiling. Edit and save a shorter draft.",
    };
  }

  let job = await loadJob(sid);
  if (!job) {
    return { ok: false, status: 404, error: "Job not found." };
  }
  if (job.status === "provider_uncertain") {
    return {
      ok: false,
      status: 409,
      error: "This answer is uncertain. Do not resend.",
      uiState: "uncertain",
    };
  }
  if (job.status === "sent") {
    return {
      ok: false,
      status: 409,
      error: "This answer was accepted by the provider.",
      uiState: "accepted",
    };
  }
  if (job.status === "sending") {
    return {
      ok: false,
      status: 409,
      error: "This answer is currently sending.",
      uiState: "sending",
    };
  }
  if (job.status !== MANUAL_PAT_ANSWER_STATUS) {
    return { ok: false, status: 409, error: "This question is no longer waiting for an answer." };
  }
  if (!job.manual_pat_parked_at) {
    const adopted = await adoptUnmarkedWaitingQuestion(sid);
    if (!adopted.ok) {
      return {
        ok: false,
        status: adopted.status,
        error: adopted.error,
        uiState: adopted.uiState,
      };
    }
    job = adopted.job;
  }
  if (!job.manual_pat_parked_at) {
    return {
      ok: false,
      status: 409,
      error: LIVE_OWNERSHIP_ERROR,
      uiState: "busy",
    };
  }

  const attemptToken = randomUUID();
  const claim = await supabaseServer.rpc("v2_begin_manual_pat_answer_send", {
    p_message_sid: sid,
    p_reply_body: args.replyBody,
    p_turn_token: attemptToken,
  });
  const claimed = rpcOutcome(claim.data);
  let token = "";
  let bodyToSend = "";
  if (!claim.error && claimed.ok) {
    token = typeof claimed.record.turn_token === "string" ? claimed.record.turn_token : "";
    bodyToSend = typeof claimed.record.reply_body === "string" ? claimed.record.reply_body : "";
  }
  if (claim.error || !claimed.ok || token !== attemptToken || bodyToSend !== args.replyBody) {
    const latest = await loadJob(sid);
    const ownClaim =
      latest?.status === "sending" &&
      latest.member_turn_token === attemptToken &&
      latest.reply_body === args.replyBody &&
      Boolean(latest.manual_pat_parked_at) &&
      !latest.sent_at &&
      !latest.outbound_message_sid;
    if (ownClaim) {
      await rejectAttempt(sid, attemptToken);
      const released = await loadJob(sid);
      if (released?.status === MANUAL_PAT_ANSWER_STATUS && !released.member_turn_token) {
        return {
          ok: false,
          status: 503,
          error: "Send claim could not be confirmed. The unsent attempt was released.",
          uiState: "saved",
        };
      }
      return {
        ok: false,
        status: 503,
        error: "Send claim could not be confirmed. Do not retry yet.",
        uiState: "sending",
      };
    }
    if (latest?.status === "sending") {
      return {
        ok: false,
        status: 409,
        error: "This answer is currently sending.",
        uiState: "sending",
      };
    }
    if (!claim.error && !claimed.ok) {
      const mapped = claimError(claimed.outcome);
      return { ok: false, status: mapped.status, error: mapped.error, uiState: mapped.uiState };
    }
    return { ok: false, status: 503, error: "Send claim could not be confirmed. Do not retry yet." };
  }

  if (!isTwilioReady()) {
    await rejectAttempt(sid, token);
    return { ok: false, status: 503, error: "SMS is not configured.", uiState: "saved" };
  }

  let outboundSid: string | null = null;
  let providerInitiated = false;
  try {
    const message = await sendSMS({
      to: job.from_phone,
      body: bodyToSend,
      lastOutbound: {
        clerkUserId: job.clerk_user_id,
        messageKind: "coach",
      },
      beforeCreate: async () => {
        const membership = await readClerkMembershipProjection(job.clerk_user_id);
        if (membership.status === "lookup_failed") {
          throw new Error("manual_pat_membership_lookup_failed");
        }
        if (membership.status !== "entitled") {
          throw new Error("manual_pat_membership_not_entitled");
        }
        const auth = await supabaseServer.rpc("v2_authorize_manual_pat_answer_dispatch", {
          p_message_sid: sid,
          p_turn_token: token,
          p_reply_body: bodyToSend,
        });
        if (auth.error) {
          throw new Error("manual_pat_dispatch_authorization_unconfirmed");
        }
        const parsed = rpcOutcome(auth.data);
        if (!parsed.ok) {
          const err = new Error(
            parsed.outcome === "unresolved_stop"
              ? "A STOP was received and consent has not finished updating. This answer was not sent."
              : SMS_NO_LONGER_ELIGIBLE_ERROR
          );
          (err as { manualPatAuthOutcome?: string }).manualPatAuthOutcome = parsed.outcome;
          throw err;
        }
        providerInitiated = true;
      },
    });
    const sidRaw = typeof message?.sid === "string" ? message.sid.trim() : "";
    outboundSid = /^SM[0-9a-f]{32}$/i.test(sidRaw) ? sidRaw : null;
  } catch (sendErr) {
    const authOutcome =
      sendErr && typeof sendErr === "object" && "manualPatAuthOutcome" in sendErr
        ? String((sendErr as { manualPatAuthOutcome?: string }).manualPatAuthOutcome ?? "")
        : "";
    if (!providerInitiated) {
      await rejectAttempt(sid, token);
      const released = await loadJob(sid);
      if (released?.status === "sending" && released.member_turn_token === token) {
        return {
          ok: false,
          status: 503,
          error: "Dispatch was not started, but the send attempt could not be released. Do not retry yet.",
          uiState: "sending",
        };
      }
      if (sendErr instanceof Error && sendErr.message === "manual_pat_membership_lookup_failed") {
        return {
          ok: false,
          status: 503,
          error: "Membership could not be confirmed. Please try again.",
          uiState: "saved",
        };
      }
      if (authOutcome === "unresolved_stop") {
        return {
          ok: false,
          status: 409,
          error: "A STOP was received and consent has not finished updating. This answer was not sent.",
          uiState: "blocked",
        };
      }
      return {
        ok: false,
        status: 409,
        error: sendErr instanceof Error ? sendErr.message : SMS_NO_LONGER_ELIGIBLE_ERROR,
        uiState: "blocked",
      };
    }
    const acceptedFromError = trustworthyAcceptedMessageSid(sendErr);
    if (acceptedFromError) {
      outboundSid = acceptedFromError;
    } else if (classifyTwilioSendFailure(sendErr) === "rejected") {
      await rejectAttempt(sid, token);
      return {
        ok: false,
        status: 502,
        error: "The provider definitively rejected this answer. The draft was kept.",
        uiState: "rejected",
      };
    } else {
      await markUncertain(sid, token);
      return {
        ok: false,
        status: 502,
        error: "Provider outcome is uncertain. Do not resend.",
        uiState: "uncertain",
      };
    }
  }

  if (!outboundSid) {
    await markUncertain(sid, token);
    return {
      ok: false,
      status: 502,
      error: "Provider outcome is uncertain. Do not resend.",
      uiState: "uncertain",
    };
  }

  const sentAt = new Date().toISOString();
  let persisted = await acceptAttempt({
    messageSid: sid,
    token,
    outboundSid,
    acceptedAt: sentAt,
  });
  if (!persisted) {
    persisted = await acceptAttempt({
      messageSid: sid,
      token,
      outboundSid,
      acceptedAt: sentAt,
    });
  }
  if (!persisted) {
    await markUncertain(sid, token);
    return {
      ok: false,
      status: 502,
      error: "Provider accepted this answer, but it could not be recorded. Do not resend.",
      uiState: "uncertain",
    };
  }

  try {
    await enqueueMemberMemoryIndex(job.clerk_user_id, outboundSid, sentAt, undefined, "outbound");
  } catch (indexErr) {
    console.warn("[admin-manual-pat-answers] lifetime_index_enqueue_failed", {
      message_sid: sid,
      error: indexErr instanceof Error ? indexErr.message : String(indexErr),
    });
  }

  return {
    ok: true,
    outboundMessageSid: outboundSid,
    sentAt,
    bodySent: bodyToSend,
    providerAccepted: true,
  };
}

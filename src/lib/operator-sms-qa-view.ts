/**
 * Wave 10 — Read-only operator SMS transcript QA (internal console).
 * No mutations. Payloads redact keys containing "prompt" (case-insensitive) for safety.
 */

import { getEffectiveCoachingAsk } from "@/lib/v2-adaptive-contract";
import { loadCommitmentById, type ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { readActiveGoals, readGoalForMember, readSavedAndHistoricalGoals } from "@/lib/v2-goal-operations";
import { loadV2CoachingMemoryForPrompt } from "@/lib/v2-coaching-memory";
import { isQuotableIdentitySource } from "@/lib/v2-identity-anchor";
import { LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE } from "@/lib/lifetime-memory";
import { supabaseServer } from "@/lib/supabase-server";
import { lookupTwilioMessageAcceptance } from "@/lib/twilio";
import { recordReactiveAccountabilityQuestionIfAttributed } from "@/lib/v2-outbound-accountability-question";

const RECENT_SCAN = 180;
const SPINE_LIMIT = 80;
const TIMELINE_LIMIT_EACH = 120;

export type OperatorSmsQaRecentUser = {
  clerk_user_id: string;
  last_activity_at: string;
  phone_hint: string | null;
};

export type OperatorSmsQaTimelineRow = {
  at: string;
  role: "user" | "coach";
  label: string;
  body: string;
  ref: string;
};

export type OperatorSmsQaSpineRow = {
  occurred_at: string;
  event_type: string;
  flags: string[];
  payload_redacted_json: string;
};

export type OperatorSmsQaWeeklyRow = {
  week_key: string | null;
  status: string | null;
  message_sid: string | null;
  metadata_summary: string;
  metadata_redacted_json: string;
};

export type OperatorSmsQaProfileHeader = {
  preferred_name: string | null;
  identity_anchor_text: string | null;
  identity_source: string | null;
  identity_shown_as_quotable: boolean;
  people_summary: string | null;
  responsibility: string | null;
  relationship_context_note: string;
};

export type OperatorSmsQaLoaded = {
  kind: "loaded";
  target_clerk_user_id: string;
  profile: OperatorSmsQaProfileHeader;
  commitment: ActiveV2CommitmentRow | null;
  goalRead: "ready" | "failed";
  selectedGoalNote: string | null;
  goals: Array<{ id: string; status: string; behaviorStatement: string }>;
  effective_coaching_ask: string | null;
  coaching_summary: string | null;
  latest_blocker_preview: string | null;
  accountability_phase: string | null;
  pending_resolution_kind: string | null;
  yes_no_partial_hint: string | null;
  timeline: OperatorSmsQaTimelineRow[];
  spine: OperatorSmsQaSpineRow[];
  weekly_send_events: OperatorSmsQaWeeklyRow[];
  global_flags: string[];
};

export type OperatorSmsQaView =
  | { kind: "needs_target" }
  | OperatorSmsQaLoaded
  | { kind: "user_not_found"; target: string };

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Remove keys whose names include "prompt" (shallow + one-level nested objects only for speed). */
export function redactPromptLikeKeys(value: unknown): unknown {
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((x) => redactPromptLikeKeys(x));
  const o = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (k.toLowerCase().includes("prompt")) {
      out[k] = "[redacted: prompt-related key]";
      continue;
    }
    if (v != null && typeof v === "object" && !Array.isArray(v)) {
      const inner = v as Record<string, unknown>;
      const innerOut: Record<string, unknown> = {};
      for (const [ik, iv] of Object.entries(inner)) {
        if (ik.toLowerCase().includes("prompt")) innerOut[ik] = "[redacted]";
        else innerOut[ik] = iv;
      }
      out[k] = innerOut;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function summaryFromMetadata(m: unknown): string {
  if (m == null || typeof m !== "object" || Array.isArray(m)) return "—";
  const r = m as Record<string, unknown>;
  const bits: string[] = [];
  if (r.v2_weekly_proof_sms === true) bits.push("v2_weekly_proof");
  if (r.message_purpose === "weekly_proof_reflection") bits.push("weekly_proof_reflection");
  if (r.ai_used === true) bits.push("ai_used");
  if (r.ai_used === false) bits.push("ai_fallback");
  if (r.weekly_evolution_note_used === true) bits.push("weekly_evolution_note_used");
  if (r.v2_accountability === true) bits.push("v2_accountability");
  if (typeof r.daily_message_purpose === "string") bits.push(`purpose=${r.daily_message_purpose}`);
  if (typeof r.note === "string" && r.note) bits.push(`note=${String(r.note).slice(0, 40)}`);
  return bits.length ? bits.join(" · ") : "sms_send";
}

function coachBodyFromSendRow(row: Record<string, unknown>): string {
  const topLevel = row.sms_body;
  if (typeof topLevel === "string" && topLevel.trim()) return topLevel;
  const m = row.metadata;
  if (m == null || typeof m !== "object" || Array.isArray(m)) return "";
  const metaBody = (m as Record<string, unknown>).sms_body;
  return typeof metaBody === "string" ? metaBody : "";
}

function extractSpineFlags(eventType: string, p: Record<string, unknown>): string[] {
  const flags: string[] = [];
  const rr = p.reply_resolution as Record<string, unknown> | undefined;
  const gated = p.ai_gated_decision as Record<string, unknown> | undefined;
  const shadow = p.shadow_interpretation as Record<string, unknown> | undefined;
  const mem = p.memory_signal as Record<string, unknown> | undefined;
  const ai = p.ai as Record<string, unknown> | undefined;

  if (typeof p.normalized_hint === "string" && p.normalized_hint)
    flags.push(`normalized_hint=${p.normalized_hint}`);
  if (typeof shadow?.ai_intent === "string") flags.push(`shadow intent: ${shadow.ai_intent}`);
  if (typeof shadow?.deterministic_event_type === "string") {
    flags.push(`deterministic_event_type=${shadow.deterministic_event_type}`);
  }
  if (shadow?.deterministic_normalized_hint != null && String(shadow.deterministic_normalized_hint).trim()) {
    flags.push(`deterministic_normalized_hint=${String(shadow.deterministic_normalized_hint)}`);
  }
  if (shadow?.shadow_ai_failed === true) flags.push("Shadow interpretation failed");

  if (shadow?.ai_agrees_with_classifier === false) flags.push("AI disagreed with classifier");
  if (gated?.overrode_deterministic === true) flags.push("AI overrode deterministic classifier");
  if (shadow?.ai_would_have_asked_clarification === true) flags.push("AI would have clarified");
  if (rr?.reply_mode === "clarification" || gated?.mode === "clarify") flags.push("Clarification sent");
  if (typeof rr?.final_event_type === "string") flags.push(`final_event_type=${rr.final_event_type}`);
  if (rr?.reply_mode === "repair" || p.repair_context) flags.push("Repair mode");
  if (mem?.memory_signal_detected === true) flags.push("Memory signal");
  if (gated?.mode === "soft_opt_out_reply") flags.push("Soft opt-out");
  if (gated?.mode === "commitment_change_handoff") flags.push("Commitment change requested");
  if (typeof gated?.mode === "string") flags.push(`ai_gated_decision.mode=${gated.mode}`);
  if (ai?.fallback_used === true) flags.push("AI fallback used");
  if (rr && rr.suggested_reply_used === false && rr.suggested_reply_rejected_reason) {
    flags.push("Suggested reply rejected");
  }
  if (eventType === "sms_memory_signal") flags.push("Living memory row (non-score)");
  if (p.memory_confirmation_pending === true) flags.push("Wave11 memory confirmation pending");
  if (p.wave11_memory_resolution === true) flags.push("Wave11 memory confirmation resolved");
  if (p.proof_moment === true) flags.push("Proof moment");
  if (typeof p.proof_moment_type === "string" && p.proof_moment_type.trim()) {
    flags.push(`proof_type=${p.proof_moment_type}`);
  }
  if (typeof p.proof_weight === "string" && p.proof_weight.trim()) {
    flags.push(`proof_weight=${p.proof_weight}`);
  }
  if (typeof p.user_visible_proof_line === "string" && p.user_visible_proof_line.trim()) {
    flags.push(`proof_line=${String(p.user_visible_proof_line).slice(0, 72)}`);
  }
  if (p.victory_room_callout_sent === true) flags.push("Victory Room SMS callout sent");
  if (typeof p.victory_room_callout_reason === "string" && p.victory_room_callout_reason.trim()) {
    flags.push(`victory_callout_reason=${p.victory_room_callout_reason}`);
  }
  const cen = p.central_sms_turn_shadow as Record<string, unknown> | undefined;
  if (cen && typeof cen === "object") {
    if (cen.central_sms_brain_failed === true) flags.push("central_failed");
    if (typeof cen.central_turn_purpose === "string" && cen.central_turn_purpose.trim()) {
      flags.push(`central_purpose=${cen.central_turn_purpose}`);
    }
    if (typeof cen.confidence === "number" && Number.isFinite(cen.confidence)) {
      flags.push(`central_confidence=${cen.confidence.toFixed(2)}`);
    }
    if (cen.should_use_existing_branch != null && String(cen.should_use_existing_branch).trim()) {
      flags.push(`central_branch=${String(cen.should_use_existing_branch)}`);
    }
    const sf = cen.safety_flags;
    if (Array.isArray(sf) && sf.length > 0) {
      flags.push(`central_safety=${sf.slice(0, 4).map(String).join(",")}`);
    }
    const riskyCentral =
      typeof cen.central_turn_purpose === "string" &&
      (cen.central_turn_purpose === "meta_question_or_confusion" ||
        cen.central_turn_purpose === "human_conversation" ||
        cen.central_turn_purpose === "advice_or_coaching_request");
    if (riskyCentral && eventType === "blocker_captured") {
      flags.push("CENTRAL_MISMATCH_META_vs_blocker_event");
    }
    if (riskyCentral && eventType === "user_partial") {
      flags.push("CENTRAL_REVIEW_humanish_turn_vs_partial_event");
    }
    if (
      riskyCentral &&
      (eventType === "user_partial" || eventType === "user_no") &&
      cen.should_answer_without_scoring === true
    ) {
      flags.push("CENTRAL_MISMATCH_meta_vs_negative_outcome");
    }
  }
  const cenCtrl = p.central_sms_turn_control as Record<string, unknown> | undefined;
  if (cenCtrl && typeof cenCtrl === "object") {
    if (cenCtrl.control_action === "blocked_blocker_capture") flags.push("CENTRAL_CONTROL_BLOCKED_BLOCKER");
    if (cenCtrl.control_action === "blocked_outcome_scoring") flags.push("CENTRAL_CONTROL_BLOCKED_OUTCOME");
    if (typeof cenCtrl.no_event_reason === "string" && cenCtrl.no_event_reason.trim()) {
      flags.push(`no_event_reason=${String(cenCtrl.no_event_reason).slice(0, 80)}`);
    }
    if (cenCtrl.reply_source === "central_brain_deterministic_v14_2") {
      flags.push("reply_source=central_brain_deterministic_v14_2");
    }
  }
  if (eventType === "blocker_captured" && mem?.memory_signal_detected === true) {
    flags.push("Blocker + memory signal");
  }

  if (eventType === "check_sent") {
    const outAi = p.ai as Record<string, unknown> | undefined;
    const dp = outAi?.daily_message_purpose ?? p.daily_message_purpose;
    if (typeof dp === "string") flags.push(`Daily purpose: ${dp}`);
    if (outAi?.identity_reference_used === true) flags.push("Identity reference used (outbound)");
    if (outAi?.proof_reference_used === true) flags.push("Proof reference used");
    if (outAi?.blocker_pattern_coaching_used === true) flags.push("Blocker pattern coaching used");
    const ev = outAi?.evolution_recommended_action ?? p.evolution_recommended_action;
    if (typeof ev === "string") flags.push(`Evolution action: ${ev}`);
    if (outAi?.fallback_used === true || outAi?.ai_rejected_reason) flags.push("Outbound AI fallback / rejected");
  }

  return flags;
}

function mergeRecentUsers(
  inbound: { clerk_user_id?: string; phone_number?: string | null; received_at?: string }[],
  sends: { clerk_user_id?: string; created_at?: string }[]
): OperatorSmsQaRecentUser[] {
  const best = new Map<string, { at: string; phone: string | null }>();
  for (const r of inbound) {
    const id = typeof r.clerk_user_id === "string" ? r.clerk_user_id.trim() : "";
    if (!id) continue;
    const at = typeof r.received_at === "string" ? r.received_at : "";
    const ph = typeof r.phone_number === "string" ? r.phone_number : null;
    const prev = best.get(id);
    if (!prev || (at && at > prev.at)) best.set(id, { at: at || prev?.at || "", phone: ph ?? prev?.phone ?? null });
  }
  for (const r of sends) {
    const id = typeof r.clerk_user_id === "string" ? r.clerk_user_id.trim() : "";
    if (!id) continue;
    const at = typeof r.created_at === "string" ? r.created_at : "";
    const prev = best.get(id);
    if (!prev || (at && at > prev.at)) best.set(id, { at: at || prev?.at || "", phone: prev?.phone ?? null });
  }
  return [...best.entries()]
    .map(([clerk_user_id, v]) => ({
      clerk_user_id,
      last_activity_at: v.at,
      phone_hint: v.phone,
    }))
    .sort((a, b) => (a.last_activity_at < b.last_activity_at ? 1 : -1))
    .slice(0, 40);
}

export async function loadOperatorSmsQaRecentUsers(args: {
  phoneFilter: string | null;
}): Promise<OperatorSmsQaRecentUser[]> {
  const digits = args.phoneFilter?.replace(/\D/g, "") ?? "";
  const [inRes, sRes] = await Promise.all([
    supabaseServer
      .from("sms_inbound_messages")
      .select("clerk_user_id, phone_number, received_at")
      .order("received_at", { ascending: false })
      .limit(RECENT_SCAN),
    supabaseServer
      .from("sms_send_events")
      .select("clerk_user_id, created_at")
      .order("created_at", { ascending: false })
      .limit(RECENT_SCAN),
  ]);

  let merged = mergeRecentUsers(
    (inRes.data ?? []) as { clerk_user_id?: string; phone_number?: string | null; received_at?: string }[],
    (sRes.data ?? []) as { clerk_user_id?: string; created_at?: string }[]
  );

  if (digits.length >= 7) {
    merged = merged.filter((u) => {
      const ph = u.phone_hint?.replace(/\D/g, "") ?? "";
      return ph.includes(digits) || digits.includes(ph);
    });
  }

  return merged;
}

export async function loadOperatorSmsQaDetail(
  targetClerkUserId: string,
  selectedGoalId?: string | null
): Promise<OperatorSmsQaView> {
  const target = targetClerkUserId.trim();
  if (!target) return { kind: "needs_target" };

  const [profileRes, commitment, inboundRes, sendRes, weeklyRes] = await Promise.all([
    supabaseServer
      .from("user_profiles")
      .select(
        "preferred_name, identity_anchor_text, identity_source, people_summary, responsibility"
      )
      .eq("clerk_user_id", target)
      .maybeSingle(),
    readActiveGoals(target),
    supabaseServer
      .from("sms_inbound_messages")
      .select("message_sid, raw_body, received_at")
      .eq("clerk_user_id", target)
      .order("received_at", { ascending: false })
      .limit(TIMELINE_LIMIT_EACH),
    supabaseServer
      .from("sms_send_events")
      .select("created_at, sms_body, metadata, message_sid, day_key, status")
      .eq("clerk_user_id", target)
      .order("created_at", { ascending: false })
      .limit(TIMELINE_LIMIT_EACH),
    supabaseServer
      .from("sms_weekly_send_events")
      .select("week_key, status, message_sid, metadata")
      .eq("clerk_user_id", target)
      .order("week_key", { ascending: false })
      .limit(16),
  ]);

  const goalRead = commitment.ok ? "ready" : "failed";
  const goals = commitment.ok
    ? commitment.goals.map((goal) => ({
        id: goal.id,
        status: goal.status,
        behaviorStatement: goal.behaviorStatement,
      }))
    : [];
  const saved = commitment.ok ? await readSavedAndHistoricalGoals({ clerkUserId: target, pageSize: 50 }) : null;
  if (saved?.ok) {
    for (const goal of saved.goals) {
      goals.push({ id: goal.id, status: goal.status, behaviorStatement: goal.behaviorStatement });
    }
  }
  const requestedGoalId = selectedGoalId?.trim() ?? "";
  let selectedGoalNote: string | null = null;
  let chosenGoalId: string | null = null;
  if (requestedGoalId) {
    const owned = await readGoalForMember(target, requestedGoalId);
    if (!owned.ok) {
      selectedGoalNote = "That goal could not be read. No other goal was substituted.";
    } else if (!owned.goal) {
      selectedGoalNote = "That goal id is not on this member. No other goal was substituted.";
    } else {
      chosenGoalId = owned.goal.id;
    }
  } else if (commitment.ok && commitment.goals.length === 1) {
    chosenGoalId = commitment.goals[0]?.id ?? null;
  }
  const loadedCommitment = chosenGoalId
    ? await loadCommitmentById({ clerkUserId: target, commitmentId: chosenGoalId })
    : { ok: true as const, commitment: null };
  const resolvedCommitment = loadedCommitment.ok ? loadedCommitment.commitment : null;

  const coachingMem =
    resolvedCommitment?.id != null ? await loadV2CoachingMemoryForPrompt(resolvedCommitment.id) : null;

  if (
    !profileRes.data &&
    goalRead === "ready" &&
    goals.length === 0 &&
    (inboundRes.data ?? []).length === 0 &&
    (sendRes.data ?? []).length === 0
  ) {
    return { kind: "user_not_found", target };
  }

  const pr = profileRes.data as Record<string, unknown> | null;
  const preferredName = typeof pr?.preferred_name === "string" ? pr.preferred_name : null;
  const iaRaw = typeof pr?.identity_anchor_text === "string" ? pr.identity_anchor_text.trim() : null;
  const idSrc = typeof pr?.identity_source === "string" ? pr.identity_source : null;
  const quotable = iaRaw && isQuotableIdentitySource(idSrc);
  const peopleSummary = typeof pr?.people_summary === "string" && pr.people_summary.trim() ? pr.people_summary.trim() : null;
  const responsibility =
    typeof pr?.responsibility === "string" && pr.responsibility.trim() ? pr.responsibility.trim() : null;

  const timeline: OperatorSmsQaTimelineRow[] = [];
  for (const row of inboundRes.data ?? []) {
    const r = row as Record<string, unknown>;
    const raw = typeof r.raw_body === "string" ? r.raw_body : "";
    const sid = typeof r.message_sid === "string" ? r.message_sid : "";
    const at = typeof r.received_at === "string" ? r.received_at : "";
    if (at)
      timeline.push({
        at,
        role: "user",
        label: "Inbound SMS",
        body: raw,
        ref: sid ? `message_sid=${sid}` : "",
      });
  }
  for (const row of sendRes.data ?? []) {
    const r = row as Record<string, unknown>;
    const at = typeof r.created_at === "string" ? r.created_at : "";
    const meta = r.metadata;
    const body = coachBodyFromSendRow(r);
    const sid = typeof r.message_sid === "string" ? r.message_sid : "";
    const dk = typeof r.day_key === "string" ? r.day_key : "";
    if (at)
      timeline.push({
        at,
        role: "coach",
        label: summaryFromMetadata(meta),
        body: body || "(body in sms_body/metadata missing — see metadata in spine)",
        ref: [sid && `message_sid=${sid}`, dk && `day_key=${dk}`].filter(Boolean).join(" · "),
      });
  }
  timeline.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  let spine: OperatorSmsQaSpineRow[] = [];
  const globalFlags = new Set<string>();

  if (resolvedCommitment?.id) {
    const evRes = await supabaseServer
      .from("v2_commitment_event")
      .select("event_type, occurred_at, payload_json")
      .eq("commitment_id", resolvedCommitment.id)
      .order("occurred_at", { ascending: false })
      .limit(SPINE_LIMIT);

    spine = (evRes.data ?? []).map((row) => {
      const eventType = typeof row.event_type === "string" ? row.event_type : "unknown";
      const occurredAt = typeof row.occurred_at === "string" ? row.occurred_at : "";
      const payload =
        row.payload_json != null && typeof row.payload_json === "object" && !Array.isArray(row.payload_json)
          ? (row.payload_json as Record<string, unknown>)
          : {};
      const flags = extractSpineFlags(eventType, payload);
      for (const f of flags) globalFlags.add(f);
      return {
        occurred_at: occurredAt,
        event_type: eventType,
        flags,
        payload_redacted_json: safeJson(redactPromptLikeKeys(payload)),
      };
    });
  }

  if (resolvedCommitment?.pending_resolution_kind) globalFlags.add("Pending resolution active");

  const weekly_send_events: OperatorSmsQaWeeklyRow[] = (weeklyRes.data ?? []).map((row) => {
    const r = row as Record<string, unknown>;
    const meta = r.metadata;
    return {
      week_key: typeof r.week_key === "string" ? r.week_key : null,
      status: typeof r.status === "string" ? r.status : null,
      message_sid: typeof r.message_sid === "string" ? r.message_sid : null,
      metadata_summary: summaryFromMetadata(meta),
      metadata_redacted_json: safeJson(redactPromptLikeKeys(meta)),
    };
  });

  for (const w of weekly_send_events) {
    if (w.metadata_summary.includes("v2_weekly_proof")) globalFlags.add("Weekly proof (V2) sent metadata present");
  }

  const nowMs = Date.now();
  const effectiveAsk = resolvedCommitment ? getEffectiveCoachingAsk(resolvedCommitment, nowMs) : null;

  let yesNoPartialHint: string | null = null;
  if (coachingMem) {
    yesNoPartialHint = `yes_streak_14d=${coachingMem.yes_streak_14d}, no_14d=${coachingMem.no_count_14d}, partial_14d=${coachingMem.partial_count_14d}`;
  }

  return {
    kind: "loaded",
    target_clerk_user_id: target,
    profile: {
      preferred_name: preferredName,
      identity_anchor_text: quotable ? iaRaw : iaRaw ? "(hidden — not quotable source)" : null,
      identity_source: idSrc,
      identity_shown_as_quotable: Boolean(quotable && iaRaw),
      people_summary: peopleSummary,
      responsibility,
      relationship_context_note:
        "people_summary & responsibility are relationship/context hints — not the canonical identity line.",
    },
    commitment: resolvedCommitment,
    goalRead: loadedCommitment.ok ? goalRead : "failed",
    selectedGoalNote,
    goals,
    effective_coaching_ask: effectiveAsk,
    coaching_summary: coachingMem?.coaching_summary ?? null,
    latest_blocker_preview: coachingMem?.latest_blocker_preview ?? null,
    accountability_phase: resolvedCommitment?.accountability_phase ?? null,
    pending_resolution_kind: resolvedCommitment?.pending_resolution_kind ?? null,
    yes_no_partial_hint: yesNoPartialHint,
    timeline,
    spine,
    weekly_send_events,
    global_flags: [...globalFlags].sort(),
  };
}

export type SmsOperationsFacts = {
  uncertain: Array<{
    status: string;
    lastError: string | null;
    outboundSid: string | null;
    updatedAt: string | null;
    messageSid: string | null;
    clerkUserId: string | null;
    age: string;
    lookup: string | null;
  }>;
  uncertainNote: string | null;
  memoryNote: string;
  indexed: number | null;
  indexedBySpeaker: string;
  pending: number | null;
  queueMix: string;
  oldestPending: string | null;
  oldestEligible: string | null;
  attempts: number | null;
  deferred: number | null;
  review: string;
  retrievalSample: string;
};

/** Statuses that can already hold an outbound SID and still need provider acceptance. */
export const INBOUND_PROVIDER_ACCEPTANCE_STATUSES = [
  "provider_uncertain",
  "sending",
  "pending",
  "failed",
  "reply_ready",
] as const;

export async function reconcileConfirmedOutboundAcceptance(args: {
  messageSid: string;
  clerkUserId: string;
  outboundMessageSid: string;
  acceptedAt: string;
}): Promise<"reconciled" | "unchanged"> {
  const acceptedAt = args.acceptedAt.trim();
  if (!Number.isFinite(Date.parse(acceptedAt))) return "unchanged";
  const { data, error } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      status: "sent",
      sent_at: acceptedAt,
      updated_at: new Date().toISOString(),
      last_error: null,
    })
    .eq("message_sid", args.messageSid)
    .eq("clerk_user_id", args.clerkUserId)
    .eq("outbound_message_sid", args.outboundMessageSid)
    .in("status", [...INBOUND_PROVIDER_ACCEPTANCE_STATUSES])
    .is("sent_at", null)
    .select("message_sid");
  if (error || !data || data.length !== 1) return "unchanged";
  await recordReactiveAccountabilityQuestionIfAttributed({
    messageSid: args.messageSid,
    clerkUserId: args.clerkUserId,
  });
  return "reconciled";
}

/**
 * Finalizes one known outbound SID from Twilio's acceptance time.
 * A missing or unverified provider result writes nothing.
 */
export async function reconcileKnownOutboundAcceptanceFromProvider(args: {
  messageSid: string;
  clerkUserId: string;
  outboundMessageSid: string;
}): Promise<"reconciled" | "unchanged"> {
  const messageSid = args.messageSid.trim();
  const clerkUserId = args.clerkUserId.trim();
  const outboundSid = args.outboundMessageSid.trim();
  if (!messageSid || !clerkUserId || !outboundSid) return "unchanged";
  const lookup = await lookupTwilioMessageAcceptance(outboundSid);
  if (lookup.result !== "accepted" || !lookup.acceptedAt) return "unchanged";
  return reconcileConfirmedOutboundAcceptance({
    messageSid,
    clerkUserId,
    outboundMessageSid: outboundSid,
    acceptedAt: lookup.acceptedAt,
  });
}

export async function loadSmsOperationsFacts(): Promise<SmsOperationsFacts> {
  const uncertainRows = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("status, last_error, outbound_message_sid, updated_at, message_sid, clerk_user_id, sent_at")
    .eq("status", "provider_uncertain")
    .order("updated_at", { ascending: true })
    .limit(40);
  const abandonedRows = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("status, last_error, outbound_message_sid, updated_at, message_sid, clerk_user_id, sent_at")
    .eq("status", "sending")
    .is("outbound_message_sid", null)
    .is("sent_at", null)
    .order("updated_at", { ascending: true })
    .limit(40);
  const sendingWithSid = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("status, last_error, outbound_message_sid, updated_at, message_sid, clerk_user_id, sent_at")
    .eq("status", "sending")
    .not("outbound_message_sid", "is", null)
    .is("sent_at", null)
    .order("updated_at", { ascending: true })
    .limit(40);
  const rows = [...(uncertainRows.data ?? []), ...(sendingWithSid.data ?? []), ...(abandonedRows.data ?? [])].slice(0, 40);
  const uncertainNote =
    uncertainRows.error || abandonedRows.error || sendingWithSid.error
      ? "Uncertain submissions could not be read. That is not zero."
      : "A missing SID, an unknown lookup, or a later delivery failure does not mean the text was never accepted. This page does not resend.";
  let lookups = 0;
  const uncertain = [];
  for (const row of rows) {
    const record = row as Record<string, unknown>;
    const sid =
      typeof record.outbound_message_sid === "string" && record.outbound_message_sid.trim()
        ? record.outbound_message_sid.trim()
        : null;
    let lookup: string | null = null;
    if (sid && lookups < 10) {
      lookups += 1;
      const result = await lookupTwilioMessageAcceptance(sid);
      if (result.result === "accepted" && result.acceptedAt) {
        const messageSid = typeof record.message_sid === "string" ? record.message_sid : "";
        const clerkUserId = typeof record.clerk_user_id === "string" ? record.clerk_user_id : "";
        const reconciled =
          messageSid && clerkUserId
            ? await reconcileConfirmedOutboundAcceptance({
                messageSid,
                clerkUserId,
                outboundMessageSid: sid,
                acceptedAt: result.acceptedAt,
              })
            : "unchanged";
        lookup =
          reconciled === "reconciled"
            ? `Provider accepted this SID at ${result.acceptedAt}. The original job was reconciled. No second message was sent.`
            : `Provider has this SID (${result.messageStatus}, accepted ${result.acceptedAt}). The job was not changed. A later delivery failure is not a new send.`;
      } else if (result.result === "accepted") {
        lookup = `Provider has this SID (${result.messageStatus}), but no provider acceptance time was available. The job was not stamped with the current time.`;
      } else {
        lookup =
          result.result === "not_found"
            ? "Twilio returned not found for this SID. That is not permission to send again."
            : "Lookup did not establish acceptance or refusal.";
      }
    }
    const updatedAt = typeof record.updated_at === "string" ? record.updated_at : null;
    const ageMs = updatedAt ? Date.now() - Date.parse(updatedAt) : Number.NaN;
    uncertain.push({
      status: typeof record.status === "string" ? record.status : "unknown",
      lastError: typeof record.last_error === "string" ? record.last_error : null,
      outboundSid: sid,
      updatedAt,
      messageSid: typeof record.message_sid === "string" ? record.message_sid : null,
      clerkUserId: typeof record.clerk_user_id === "string" ? record.clerk_user_id : null,
      age: Number.isFinite(ageMs) ? `${Math.max(0, Math.floor(ageMs / 60000))} minutes` : "Unknown",
      lookup,
    });
  }

  const memory = await loadMemoryHealth();
  return { uncertain, uncertainNote, ...memory };
}

async function loadMemoryHealth(): Promise<
  Pick<
    SmsOperationsFacts,
    | "memoryNote"
    | "indexed"
    | "indexedBySpeaker"
    | "pending"
    | "queueMix"
    | "oldestPending"
    | "oldestEligible"
    | "attempts"
    | "deferred"
    | "review"
    | "retrievalSample"
  >
> {
  const pendingCount = await supabaseServer
    .from("v2_member_memory_index_queue")
    .select("*", { count: "exact", head: true });
  if (relationMissing(pendingCount.error)) {
    return {
      memoryNote: "Lifetime-memory tables are not available yet. These are not zeros.",
      indexed: null,
      indexedBySpeaker: "Not available.",
      pending: null,
      queueMix: "Not available.",
      oldestPending: null,
      oldestEligible: null,
      attempts: null,
      deferred: null,
      review: "Not available.",
      retrievalSample: "Not available.",
    };
  }
  const indexed = await supabaseServer
    .from("v2_member_memory_embedding")
    .select("*", { count: "exact", head: true })
    .eq("status", "active");
  const indexedMember = await supabaseServer
    .from("v2_member_memory_embedding")
    .select("*", { count: "exact", head: true })
    .eq("status", "active")
    .eq("source_kind", "inbound");
  const indexedCoach = await supabaseServer
    .from("v2_member_memory_embedding")
    .select("*", { count: "exact", head: true })
    .eq("status", "active")
    .eq("source_kind", "outbound");
  const attempts = await supabaseServer
    .from("v2_member_memory_index_queue")
    .select("*", { count: "exact", head: true })
    .gt("attempts", 0);
  const incrementalQueue = await supabaseServer
    .from("v2_member_memory_index_queue")
    .select("*", { count: "exact", head: true })
    .eq("eligibility", "incremental");
  const historicalQueue = await supabaseServer
    .from("v2_member_memory_index_queue")
    .select("*", { count: "exact", head: true })
    .eq("eligibility", "reviewed_historical");
  const deferred = await supabaseServer
    .from("v2_member_memory_index_queue")
    .select("*", { count: "exact", head: true })
    .gt("claimed_until", new Date(Date.now() + 10 * 60 * 1000).toISOString());
  const oldest = await supabaseServer
    .from("v2_member_memory_index_queue")
    .select("enqueued_at")
    .order("enqueued_at", { ascending: true })
    .limit(1);
  const oldestEligibleRow = await supabaseServer
    .from("v2_member_memory_index_queue")
    .select("enqueued_at")
    .lt("attempts", 5)
    .order("enqueued_at", { ascending: true })
    .limit(1);
  const reviewRows = await Promise.all(
    ["confirmed", "incomplete", "ambiguous"].map((status) =>
      supabaseServer
        .from("v2_member_memory_review")
        .select("*", { count: "exact", head: true })
        .eq("status", status)
    )
  );
  const review = reviewRows.some((row) => row.error)
    ? "Review status could not be read. That is not zero."
    : `Confirmed ${reviewRows[0]?.count ?? 0}, incomplete ${reviewRows[1]?.count ?? 0}, ambiguous ${reviewRows[2]?.count ?? 0}.`;
  const sample = await supabaseServer
    .from("sms_daily_draft_generations")
    .select("generation_metadata")
    .order("created_at", { ascending: false })
    .limit(40);
  let failed = 0;
  let seen = 0;
  for (const row of sample.data ?? []) {
    const metadata = (row as { generation_metadata?: unknown }).generation_metadata;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
    const retrieval = (metadata as { lifetime_memory_retrieval?: unknown }).lifetime_memory_retrieval;
    if (!retrieval || typeof retrieval !== "object") continue;
    seen += 1;
    const failure = (retrieval as { failure?: unknown; status?: unknown }).failure;
    const status = (retrieval as { status?: unknown }).status;
    if (failure || status === "failed" || status === "boundary_excluded") failed += 1;
  }
  const countOf = (row: { error: { message?: string } | null; count: number | null }) =>
    row.error ? null : row.count ?? 0;
  const stampOf = (row: { error: { message?: string } | null; data: unknown[] | null }) => {
    const first = row.data?.[0] as { enqueued_at?: unknown } | undefined;
    return row.error || !first || typeof first.enqueued_at !== "string" ? null : first.enqueued_at;
  };
  const memberCount = countOf(indexedMember);
  const coachCount = countOf(indexedCoach);
  const incrementalCount = countOf(incrementalQueue);
  const historicalCount = countOf(historicalQueue);
  return {
    memoryNote:
      (LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE == null
        ? "Eligible historical messages are not counted until the indexing floor is set. Pending work below is the queue that exists now."
        : "Eligible historical messages use the configured indexing floor.") +
      " Embedding latency and remaining indexing time are aggregate worker logs. This view does not include message text.",
    indexed: indexed.error ? null : indexed.count ?? 0,
    indexedBySpeaker:
      memberCount == null || coachCount == null
        ? "Not available."
        : `Member ${memberCount}, coach ${coachCount}.`,
    pending: pendingCount.error ? null : pendingCount.count ?? 0,
    queueMix:
      incrementalCount == null || historicalCount == null
        ? "Not available."
        : `Incremental ${incrementalCount}, reviewed historical ${historicalCount}.`,
    oldestPending: stampOf(oldest),
    oldestEligible: stampOf(oldestEligibleRow),
    attempts: attempts.error ? null : attempts.count ?? 0,
    deferred: deferred.error ? null : deferred.count ?? 0,
    review,
    retrievalSample: sample.error
      ? "Retrieval sample could not be read. That is not zero."
      : `Newest 40 generations, not all history: ${seen} recorded a retrieval result and ${failed} of those recorded a failure or timeout.`,
  };
}

function relationMissing(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === "42P01" || error.code === "PGRST205" || /does not exist|schema cache/i.test(error.message ?? "");
}

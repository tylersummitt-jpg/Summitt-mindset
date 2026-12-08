/**
 * Inbound Coaching Brief — six Morning sections plus compact inbound extras.
 * Persistence reads only inbound.accomplishments, not prose most_alive.
 */

import {
  isCoachRelationshipMemoryChangesProposed,
  parseCoachRelationshipMemoryChanges,
  type CoachRelationshipMemoryChanges,
} from "@/lib/coach-relationship-memory";
import {
  parseFutureContextChanges,
  type FutureContextChanges,
} from "@/lib/future-context";
import {
  parseMemoryBoundaryRequest,
  type LifetimeMemoryBoundaryRequest,
} from "@/lib/lifetime-memory";
import {
  MORNING_COACHING_BRIEF_VERSION,
  parseMorningCoachingBriefV1,
  type MorningCoachingBriefV1,
} from "@/lib/morning-tto-coaching-brief-v1";
import { parseTextScheduleDecision, type TextScheduleDecision } from "@/lib/inbound-text-schedule";

export const INBOUND_SOL_ANSWER_PRIORITY = ["first", "normal", "unknown"] as const;
export type InboundSolAnswerPriority = (typeof INBOUND_SOL_ANSWER_PRIORITY)[number];

export const INBOUND_SOL_COACHING_AFTER_ANSWER = ["yes", "no", "unknown"] as const;
export type InboundSolCoachingAfterAnswer =
  (typeof INBOUND_SOL_COACHING_AFTER_ANSWER)[number];

export const INBOUND_SOL_REQUIRES_PAT_PERSONAL_KNOWLEDGE = [
  "yes",
  "no",
  "unknown",
] as const;
export type InboundSolRequiresPatPersonalKnowledge =
  (typeof INBOUND_SOL_REQUIRES_PAT_PERSONAL_KNOWLEDGE)[number];

export const DEFAULT_INBOUND_SOL_REQUIRES_PAT_PERSONAL_KNOWLEDGE =
  "unknown" as const satisfies InboundSolRequiresPatPersonalKnowledge;

export const INBOUND_SOL_BOOL_OR_UNKNOWN = [true, false, "unknown"] as const;
export type InboundSolBoolOrUnknown = boolean | "unknown";

export const INBOUND_SOL_ACCOUNTABILITY_RELEVANCE = [
  "central",
  "related",
  "unrelated",
  "unclear",
] as const;
export type InboundSolAccountabilityRelevance =
  (typeof INBOUND_SOL_ACCOUNTABILITY_RELEVANCE)[number];

export const INBOUND_SOL_ACCOUNTABILITY_OUTCOME = [
  "completed",
  "partial",
  "missed",
  "attempt",
  "plan",
  "unclear",
  "not_applicable",
] as const;
export type InboundSolAccountabilityOutcome =
  (typeof INBOUND_SOL_ACCOUNTABILITY_OUTCOME)[number];

export const INBOUND_SOL_CONFIDENCE = ["low", "medium", "high"] as const;
export type InboundSolConfidence = (typeof INBOUND_SOL_CONFIDENCE)[number];

export const INBOUND_SOL_WIN_RELATIONSHIP = [
  "goal",
  "mixed",
  "life",
  "unclear",
] as const;
export type InboundSolWinRelationship = (typeof INBOUND_SOL_WIN_RELATIONSHIP)[number];

export type InboundSolMeaningfulWin = {
  present: true;
  grounded_action: string;
  relationship: InboundSolWinRelationship;
};

export type InboundSolDurableUserEvidence = {
  exact_user_evidence: string;
};

export const DURABLE_USER_EVIDENCE_PARSER_MAX_CHARS = 400 as const;

export const INBOUND_SOL_PENDING_PHOTO_RELATION = [
  "none",
  "uncertain",
  "current_turn_win",
  "existing_win",
] as const;
export type InboundSolPendingPhotoRelationKind =
  (typeof INBOUND_SOL_PENDING_PHOTO_RELATION)[number];

export type InboundSolPendingPhotoRelation = {
  relation: InboundSolPendingPhotoRelationKind;
  target_win_id: string | null;
  /** Exact grounded_action of the one accomplishment this photo belongs to. */
  target_grounded_action: string | null;
};

export const EMPTY_INBOUND_SOL_PENDING_PHOTO_RELATION: InboundSolPendingPhotoRelation = {
  relation: "none",
  target_win_id: null,
  target_grounded_action: null,
};

export const INBOUND_SOL_ACCOMPLISHMENT_KINDS = [
  "goal_win",
  "proud_moment",
  "missed",
  "partial",
  "not_saved",
] as const;
export type InboundSolAccomplishmentKind = (typeof INBOUND_SOL_ACCOMPLISHMENT_KINDS)[number];

export const INBOUND_SOL_ACCOMPLISHMENT_ATTRIBUTIONS = [
  "accountability_reply",
  "independent",
  "explicit",
] as const;
export type InboundSolAccomplishmentAttribution =
  (typeof INBOUND_SOL_ACCOMPLISHMENT_ATTRIBUTIONS)[number];

export const INBOUND_SOL_RECOGNITION_MODES = ["user_identified", "coach_recognized"] as const;
export type InboundSolRecognitionMode = (typeof INBOUND_SOL_RECOGNITION_MODES)[number];

export type InboundSolAccomplishment = {
  kind: InboundSolAccomplishmentKind;
  goal_id: string | null;
  attribution: InboundSolAccomplishmentAttribution;
  existing_win_id: string | null;
  outcome: InboundSolAccountabilityOutcome;
  confidence: InboundSolConfidence;
  evidence: string;
  grounded_action: string | null;
  question_text: string | null;
  question_source_message_sid: string | null;
  question_asked_at: string | null;
  recognition_mode: InboundSolRecognitionMode | null;
  display_title: string | null;
  display_body: string | null;
  supporting_quote: string | null;
  why_meaningful: string | null;
  /**
   * named: the member identified the goal. only_active_goal: exactly one goal
   * is in play. unresolved: more than one goal could fit. Missing on older
   * stored briefs is resolved by the persistence gate.
   */
  goal_link?: "named" | "only_active_goal" | "unresolved";
  /** Member-local YYYY-MM-DD when the member established the day. Null when unknown. */
  occurrence_local_date?: string | null;
};

/** Matches v2_win.display_title CHECK / WIN_FIELD_LIMITS.display_title. */
export const SOL_TROPHY_TITLE_MAX_CHARS = 80 as const;

/** Matches v2_win.display_body CHECK / WIN_FIELD_LIMITS.display_body. */
export const SOL_ARCHIVAL_DETAIL_MAX_CHARS = 240 as const;

/**
 * Shape-only archival detail validator. Invalid, empty, control chars, or >240 → null.
 * Never slices. Never invents. Presentation only.
 */
export function normalizeWinArchivalDetail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127) return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length > SOL_ARCHIVAL_DETAIL_MAX_CHARS) return null;
  return collapsed;
}

export type InboundSolWinPresentation = {
  accountability_trophy_title: string | null;
  life_trophy_title: string | null;
  accountability_supporting_quote: string | null;
  life_supporting_quote: string | null;
  accountability_detail: string | null;
  life_detail: string | null;
};

export const EMPTY_INBOUND_SOL_WIN_PRESENTATION: InboundSolWinPresentation = {
  accountability_trophy_title: null,
  life_trophy_title: null,
  accountability_supporting_quote: null,
  life_supporting_quote: null,
  accountability_detail: null,
  life_detail: null,
};

export type InboundSolBriefExtras = {
  answer_priority: InboundSolAnswerPriority;
  coaching_after_answer: InboundSolCoachingAfterAnswer;
  /**
   * Whether a truthful answer to the newest inbound requires Pat Summitt
   * autobiographical / historical fact. Parser defaults missing to unknown.
   */
  requires_pat_personal_knowledge: InboundSolRequiresPatPersonalKnowledge;
  user_is_correcting_coach: InboundSolBoolOrUnknown;
  accomplishments: InboundSolAccomplishment[];
  pending_photo_relation: InboundSolPendingPhotoRelation;
  durable_user_evidence: InboundSolDurableUserEvidence | null;
  /** Display-only. Never Win truth. Parser defaults when missing/malformed. */
  win_presentation: InboundSolWinPresentation;
  /**
   * Item-operation F mutations or null. Fail-soft: malformed values become
   * null and do not invalidate extras.
   */
  coach_relationship_memory_changes: CoachRelationshipMemoryChanges | null;
  /** True when a personal-fact correction is ambiguous and must not be written. */
  memory_clarification?: boolean;
  /** Null on most turns. Malformed values become null and do not invalidate the brief. */
  future_context_changes: FutureContextChanges | null;
  /** Explicit do-not-remember or do-not-discuss. Malformed values become null. */
  memory_boundary: LifetimeMemoryBoundaryRequest | null;
  /**
   * yes only when Sol says the newest text is a clear request to stop all
   * proactive texts. Missing or anything other than "yes" is no.
   */
  likely_all_proactive_sms_stop: "yes" | "no";
  /**
   * Daily Texts decision. Missing on decisions stored before this field
   * means no communication-preference action.
   */
  text_schedule?: TextScheduleDecision;
};

export type InboundCoachingBriefV1 = MorningCoachingBriefV1 & {
  inbound: InboundSolBriefExtras;
};

function isInSet<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function parseBoolOrUnknown(value: unknown): InboundSolBoolOrUnknown | null {
  if (value === true || value === false) return value;
  if (value === "unknown") return "unknown";
  return null;
}

/**
 * Missing / undefined → unknown (fail closed; no retrieval in later commits).
 * Invalid explicit value → null so the extras parse fails (interpreter retry).
 */
function parseRequiresPatPersonalKnowledge(
  value: unknown
): InboundSolRequiresPatPersonalKnowledge | null {
  if (value === undefined) return DEFAULT_INBOUND_SOL_REQUIRES_PAT_PERSONAL_KNOWLEDGE;
  if (!isInSet(value, INBOUND_SOL_REQUIRES_PAT_PERSONAL_KNOWLEDGE)) return null;
  return value;
}

function trimOrNull(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function parseGoalLink(value: unknown): InboundSolAccomplishment["goal_link"] {
  if (value === "named" || value === "only_active_goal" || value === "unresolved") return value;
  return "unresolved";
}

function parseOccurrenceLocalDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = value.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

function parseAccomplishments(raw: unknown): InboundSolAccomplishment[] | null {
  if (!Array.isArray(raw) || raw.length > 8) return null;
  const out: InboundSolAccomplishment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (!isInSet(row.kind, INBOUND_SOL_ACCOMPLISHMENT_KINDS)) return null;
    if (!isInSet(row.attribution, INBOUND_SOL_ACCOMPLISHMENT_ATTRIBUTIONS)) return null;
    if (!isInSet(row.outcome, INBOUND_SOL_ACCOUNTABILITY_OUTCOME)) return null;
    if (!isInSet(row.confidence, INBOUND_SOL_CONFIDENCE)) return null;
    if (typeof row.evidence !== "string") return null;
    if (row.goal_id != null && typeof row.goal_id !== "string") return null;
    if (row.existing_win_id != null && typeof row.existing_win_id !== "string") return null;
    if (row.recognition_mode != null && !isInSet(row.recognition_mode, INBOUND_SOL_RECOGNITION_MODES)) {
      return null;
    }
    out.push({
      kind: row.kind,
      goal_id: trimOrNull(row.goal_id, 80),
      attribution: row.attribution,
      existing_win_id: trimOrNull(row.existing_win_id, 80),
      outcome: row.outcome,
      confidence: row.confidence,
      evidence: row.evidence.trim().slice(0, 400),
      grounded_action: trimOrNull(row.grounded_action, 240),
      question_text: trimOrNull(row.question_text, 500),
      question_source_message_sid: trimOrNull(row.question_source_message_sid, 80),
      question_asked_at: trimOrNull(row.question_asked_at, 40),
      recognition_mode: isInSet(row.recognition_mode, INBOUND_SOL_RECOGNITION_MODES)
        ? row.recognition_mode
        : null,
      display_title: normalizeSolTrophyTitle(row.display_title),
      display_body: normalizeWinArchivalDetail(row.display_body),
      supporting_quote: trimOrNull(row.supporting_quote, 240),
      why_meaningful: trimOrNull(row.why_meaningful, 240),
      goal_link: parseGoalLink(row.goal_link),
      occurrence_local_date: parseOccurrenceLocalDate(row.occurrence_local_date),
    });
  }
  return out;
}

export function parseInboundSolBriefExtras(raw: unknown): InboundSolBriefExtras | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;

  if (!isInSet(o.answer_priority, INBOUND_SOL_ANSWER_PRIORITY)) return null;
  if (!isInSet(o.coaching_after_answer, INBOUND_SOL_COACHING_AFTER_ANSWER)) return null;
  const requires_pat_personal_knowledge = parseRequiresPatPersonalKnowledge(
    o.requires_pat_personal_knowledge
  );
  if (requires_pat_personal_knowledge == null) return null;
  const user_is_correcting_coach = parseBoolOrUnknown(o.user_is_correcting_coach);
  if (user_is_correcting_coach == null) return null;

  const accomplishments = parseAccomplishments(o.accomplishments);
  if (!accomplishments) return null;
  if (
    Object.prototype.hasOwnProperty.call(o, "memory_clarification") &&
    typeof o.memory_clarification !== "boolean"
  ) {
    return null;
  }
  let text_schedule: TextScheduleDecision | undefined;
  if (Object.prototype.hasOwnProperty.call(o, "text_schedule")) {
    const parsed = parseTextScheduleDecision(o.text_schedule);
    if (!parsed) return null;
    text_schedule = parsed;
  }

  return {
    answer_priority: o.answer_priority,
    coaching_after_answer: o.coaching_after_answer,
    requires_pat_personal_knowledge,
    user_is_correcting_coach,
    accomplishments,
    pending_photo_relation: parsePendingPhotoRelation(o.pending_photo_relation),
    durable_user_evidence: parseDurableUserEvidence(o.durable_user_evidence),
    win_presentation: parseWinPresentation(o.win_presentation),
    coach_relationship_memory_changes: parseCoachRelationshipMemoryChanges(
      o.coach_relationship_memory_changes
    ),
    memory_clarification: o.memory_clarification === true,
    future_context_changes: parseFutureContextChanges(o.future_context_changes),
    memory_boundary: parseMemoryBoundaryRequest(o.memory_boundary),
    likely_all_proactive_sms_stop:
      o.likely_all_proactive_sms_stop === "yes" ? "yes" : "no",
    text_schedule,
  };
}

function parseDurableUserEvidence(raw: unknown): InboundSolDurableUserEvidence | null {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.exact_user_evidence !== "string") return null;
  const excerpt = o.exact_user_evidence;
  if (excerpt.length === 0) return null;
  if (excerpt.length > DURABLE_USER_EVIDENCE_PARSER_MAX_CHARS) return null;
  return { exact_user_evidence: excerpt };
}

/**
 * Shape-only trophy title validator. No grammar, no banned-word list, no conjugator.
 * Invalid or >80 after trim → null (caller falls back). Never slice mid-word.
 */
export function normalizeSolTrophyTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127) return null;
  }
  const collapsed = raw.replace(/ +/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length > SOL_TROPHY_TITLE_MAX_CHARS) return null;
  return collapsed;
}

/** Shape-only. Grounding against inbound happens at persist. Invalid type → null. */
function parsePresentationQuote(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string") return null;
  return raw;
}

function parseWinPresentation(raw: unknown): InboundSolWinPresentation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...EMPTY_INBOUND_SOL_WIN_PRESENTATION };
  }
  const o = raw as Record<string, unknown>;
  return {
    accountability_trophy_title: normalizeSolTrophyTitle(o.accountability_trophy_title),
    life_trophy_title: normalizeSolTrophyTitle(o.life_trophy_title),
    accountability_supporting_quote: parsePresentationQuote(o.accountability_supporting_quote),
    life_supporting_quote: parsePresentationQuote(o.life_supporting_quote),
    accountability_detail: normalizeWinArchivalDetail(o.accountability_detail),
    life_detail: normalizeWinArchivalDetail(o.life_detail),
  };
}

function parsePendingPhotoRelation(raw: unknown): InboundSolPendingPhotoRelation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return EMPTY_INBOUND_SOL_PENDING_PHOTO_RELATION;
  }
  const o = raw as Record<string, unknown>;
  if (!isInSet(o.relation, INBOUND_SOL_PENDING_PHOTO_RELATION)) {
    return EMPTY_INBOUND_SOL_PENDING_PHOTO_RELATION;
  }
  let target_win_id: string | null = null;
  if (typeof o.target_win_id === "string" && o.target_win_id.trim()) {
    target_win_id = o.target_win_id.trim();
  }
  const target_grounded_action =
    typeof o.target_grounded_action === "string" && o.target_grounded_action.trim()
      ? o.target_grounded_action.trim().slice(0, 240)
      : null;
  if (o.relation === "existing_win") {
    return { relation: "existing_win", target_win_id, target_grounded_action: null };
  }
  if (o.relation === "current_turn_win") {
    return { relation: "current_turn_win", target_win_id: null, target_grounded_action };
  }
  return { relation: o.relation, target_win_id: null, target_grounded_action: null };
}

/** Fresh model output only. A stored decision is not passed through this. */
export function alignInboundBriefGoalToSuppliedContext(
  brief: InboundCoachingBriefV1,
  goals: ReadonlyArray<{ goal_id: string; statement: string }>
): InboundCoachingBriefV1 {
  const named = brief.goal_role_today.goal_id
    ? goals.find((goal) => goal.goal_id === brief.goal_role_today.goal_id)
    : undefined;
  return {
    ...brief,
    goal_role_today: {
      ...brief.goal_role_today,
      goal_id: named?.goal_id ?? null,
      canonical_goal: named?.statement ?? "",
    },
  };
}

export function parseInboundCoachingBriefV1(raw: unknown): InboundCoachingBriefV1 | null {
  const morning = parseMorningCoachingBriefV1(raw);
  if (!morning) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const extras = parseInboundSolBriefExtras((raw as Record<string, unknown>).inbound);
  if (!extras) return null;
  return { ...morning, inbound: extras };
}

export function compactInboundSolBriefForTelemetry(
  brief: InboundCoachingBriefV1
): Record<string, unknown> {
  return {
    inbound_sol_brief_version: MORNING_COACHING_BRIEF_VERSION,
    inbound_sol_primary_move: brief.coaching_direction.primary_move,
    inbound_sol_goal_role: brief.goal_role_today.role,
    inbound_sol_answer_priority: brief.inbound.answer_priority,
    inbound_sol_coaching_after_answer: brief.inbound.coaching_after_answer,
    inbound_sol_requires_pat_personal_knowledge:
      brief.inbound.requires_pat_personal_knowledge,
    inbound_sol_user_is_correcting_coach: brief.inbound.user_is_correcting_coach,
    inbound_sol_accomplishment_count: brief.inbound.accomplishments.length,
    inbound_sol_durable_user_evidence_returned:
      brief.inbound.durable_user_evidence != null,
    inbound_sol_coach_relationship_memory_returned:
      isCoachRelationshipMemoryChangesProposed(
        brief.inbound.coach_relationship_memory_changes
      ),
    inbound_sol_likely_all_proactive_sms_stop: brief.inbound.likely_all_proactive_sms_stop,
    inbound_sol_pending_photo_relation: brief.inbound.pending_photo_relation.relation,
    inbound_sol_most_alive_preview:
      typeof brief.human_situation.most_alive === "string"
        ? brief.human_situation.most_alive.slice(0, 160)
        : brief.human_situation.most_alive,
  };
}

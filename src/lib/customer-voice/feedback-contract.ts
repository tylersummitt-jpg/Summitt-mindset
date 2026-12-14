export const CUSTOMER_VOICE_STORY_MAX = 1000;
export const CUSTOMER_VOICE_FEEDBACK_MAX = 2000;
export const CUSTOMER_VOICE_CONSENT_VERSION = "customer_voice_story_v1";
export const CUSTOMER_VOICE_COOLDOWN_DAYS = 14;

export const EARLY_EXPERIENCE_RATINGS = [
  { value: 5, label: "Excellent", reasonCode: "excellent" },
  { value: 4, label: "Good", reasonCode: "good" },
  { value: 3, label: "Okay", reasonCode: "okay" },
  { value: 2, label: "Disappointing", reasonCode: "disappointing" },
  { value: 1, label: "Very disappointing", reasonCode: "very_disappointing" },
] as const;

export type EarlyExperienceRating = (typeof EARLY_EXPERIENCE_RATINGS)[number]["value"];

export function normalizeCustomerVoiceText(value: string): string {
  return value.trim();
}

export function earlyExperienceReason(rating: number): string | null {
  return EARLY_EXPERIENCE_RATINGS.find((choice) => choice.value === rating)?.reasonCode ?? null;
}

/** Joins optional private answers with a blank line. Empty parts are dropped. */
export function composePrivateFeedbackMessage(parts: Array<string | null | undefined>): string | null {
  const cleaned = parts
    .map((part) => (typeof part === "string" ? normalizeCustomerVoiceText(part) : ""))
    .filter((part) => part.length > 0);
  if (!cleaned.length) return null;
  const message = cleaned.join("\n\n");
  return message.length > CUSTOMER_VOICE_FEEDBACK_MAX ? null : message;
}

const ASK_PAT_MOMENTS = ["ask_pat_helpfulness", "ask_pat_missing"] as const;
const KEYED_MOMENTS = [
  "early_private_feedback",
  "progress_private_feedback",
  "long_term_private_feedback",
  "improvement_private_feedback",
  "voluntary_private_feedback",
  "alternate_private_feedback",
] as const;

const LEGACY_SOURCES = ["app", "sms", "email"] as const;

export type AskPatMoment = (typeof ASK_PAT_MOMENTS)[number];
export type KeyedFeedbackMoment = (typeof KEYED_MOMENTS)[number];

export type PrivateFeedbackSubmission = {
  source: "app" | "sms" | "email";
  moment: AskPatMoment | KeyedFeedbackMoment;
  type: "friction";
  dayNumber: number | null;
  rating: number | null;
  reasonCode: string | null;
  message: string | null;
  idempotencyKey: string | null;
  invitationId: string | null;
  legacyAskPat: boolean;
};

export type StorySubmission = {
  quote: string;
  displayName: string | null;
  anonymousAttribution: boolean;
  websitePermission: boolean;
  marketingPermission: boolean;
  idempotencyKey: string;
  invitationId: string | null;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function parseIdempotencyKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim();
  return KEY_RE.test(key) ? key : null;
}

export function parseInvitationId(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return null;
  return UUID_RE.test(value) ? value : null;
}

function trimEdges(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = normalizeCustomerVoiceText(value);
  return trimmed.length ? trimmed : null;
}

function legacyText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\s+/g, " ");
  return trimmed.length ? trimmed : null;
}

export function parsePrivateFeedbackSubmission(
  body: unknown
): { ok: true; value: PrivateFeedbackSubmission } | { ok: false; reason: string } {
  if (!body || typeof body !== "object") {
    return { ok: false, reason: "invalid_body" };
  }
  const record = body as Record<string, unknown>;
  if (record.type === "testimonial_seed" || record.sharePermission === true) {
    return { ok: false, reason: "testimonial_permission_required" };
  }
  if (record.type !== "friction") {
    return { ok: false, reason: "unsupported_type" };
  }
  const moment = typeof record.moment === "string" ? record.moment.trim() : "";
  const legacyAskPat = (ASK_PAT_MOMENTS as readonly string[]).includes(moment);
  const keyed = (KEYED_MOMENTS as readonly string[]).includes(moment);
  if (!legacyAskPat && !keyed) {
    return { ok: false, reason: "unsupported_moment" };
  }
  const source = record.source;
  if (legacyAskPat) {
    if (!(LEGACY_SOURCES as readonly string[]).includes(String(source))) {
      return { ok: false, reason: "unsupported_source" };
    }
  } else if (source !== "app") {
    return { ok: false, reason: "unsupported_source" };
  }

  let dayNumber: number | null = null;
  if (legacyAskPat && record.dayNumber != null) {
    if (typeof record.dayNumber !== "number" || !Number.isInteger(record.dayNumber)) {
      return { ok: false, reason: "invalid_day_number" };
    }
    if (record.dayNumber < 0 || record.dayNumber > 20000) {
      return { ok: false, reason: "invalid_day_number" };
    }
    dayNumber = record.dayNumber;
  }

  let rating: number | null = null;
  if (moment === "ask_pat_helpfulness") {
    if (record.rating !== 0 && record.rating !== 1) {
      return { ok: false, reason: "invalid_rating" };
    }
    rating = record.rating;
  } else if (moment === "ask_pat_missing") {
    if (record.rating !== 0) {
      return { ok: false, reason: "invalid_rating" };
    }
    rating = 0;
  } else if (moment === "early_private_feedback") {
    if (
      record.rating !== 1 &&
      record.rating !== 2 &&
      record.rating !== 3 &&
      record.rating !== 4 &&
      record.rating !== 5
    ) {
      return { ok: false, reason: "invalid_rating" };
    }
    rating = record.rating;
  } else if (record.rating != null) {
    return { ok: false, reason: "invalid_rating" };
  }

  const message = legacyAskPat ? legacyText(record.message) : trimEdges(record.message);
  if (message && message.length > CUSTOMER_VOICE_FEEDBACK_MAX) {
    return { ok: false, reason: "message_too_long" };
  }
  if (!legacyAskPat && moment !== "early_private_feedback" && !message) {
    return { ok: false, reason: "message_required" };
  }

  const clientReason = moment === "early_private_feedback" ? null : legacyText(record.reasonCode);
  if (clientReason && clientReason.length > 80) {
    return { ok: false, reason: "reason_too_long" };
  }
  const reasonCode =
    moment === "early_private_feedback" && rating != null
      ? earlyExperienceReason(rating)
      : clientReason;

  const idempotencyKey =
    record.idempotencyKey == null || record.idempotencyKey === ""
      ? null
      : parseIdempotencyKey(record.idempotencyKey);
  if ((record.idempotencyKey != null && record.idempotencyKey !== "") && !idempotencyKey) {
    return { ok: false, reason: "invalid_idempotency_key" };
  }
  if (!legacyAskPat && !idempotencyKey) {
    return { ok: false, reason: "idempotency_key_required" };
  }

  if (record.invitationId != null && record.invitationId !== "" && !parseInvitationId(record.invitationId)) {
    return { ok: false, reason: "invalid_invitation" };
  }

  return {
    ok: true,
    value: {
      source: source as PrivateFeedbackSubmission["source"],
      moment: moment as PrivateFeedbackSubmission["moment"],
      type: "friction",
      dayNumber,
      rating,
      reasonCode,
      message,
      idempotencyKey,
      invitationId: parseInvitationId(record.invitationId),
      legacyAskPat,
    },
  };
}

export function parseStorySubmission(
  body: unknown
): { ok: true; value: StorySubmission } | { ok: false; reason: string } {
  if (!body || typeof body !== "object") {
    return { ok: false, reason: "invalid_body" };
  }
  const record = body as Record<string, unknown>;
  const quote = trimEdges(record.quote);
  if (!quote) return { ok: false, reason: "quote_required" };
  if (quote.length > CUSTOMER_VOICE_STORY_MAX) {
    return { ok: false, reason: "quote_too_long" };
  }
  const websitePermission = record.websitePermission === true;
  const marketingPermission = record.marketingPermission === true;
  const anonymousAttribution = record.anonymousAttribution === true;
  const displayName = trimEdges(record.displayName);
  if (displayName && displayName.length > 80) {
    return { ok: false, reason: "display_name_too_long" };
  }
  if (websitePermission || marketingPermission) {
    if (anonymousAttribution && displayName) {
      return { ok: false, reason: "attribution_conflict" };
    }
    if (!anonymousAttribution && !displayName) {
      return { ok: false, reason: "display_name_required" };
    }
  }
  const idempotencyKey = parseIdempotencyKey(record.idempotencyKey);
  if (!idempotencyKey) return { ok: false, reason: "idempotency_key_required" };
  if (record.invitationId != null && record.invitationId !== "" && !parseInvitationId(record.invitationId)) {
    return { ok: false, reason: "invalid_invitation" };
  }
  return {
    ok: true,
    value: {
      quote,
      displayName: anonymousAttribution ? null : displayName,
      anonymousAttribution,
      websitePermission,
      marketingPermission,
      idempotencyKey,
      invitationId: parseInvitationId(record.invitationId),
    },
  };
}

export function parseWithdrawalScope(
  value: unknown
): "all" | "website" | "marketing" | null {
  if (value === "all" || value === "website" || value === "marketing") return value;
  return null;
}

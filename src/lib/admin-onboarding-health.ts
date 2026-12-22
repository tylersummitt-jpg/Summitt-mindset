import {
  SCHEDULED_DAILY_DELIVERY_GRACE_MS,
} from "@/lib/daily-sms-scheduling";
import {
  resolveProactiveSchedule,
  type ProactiveSchedulePreferenceRead,
  type ProactiveScheduleResult,
} from "@/lib/sms-proactive-schedule";
import { dayKeyOffset } from "@/lib/sms-temporal-contract-v1";
import { getDateKeyInTimezone } from "@/lib/timezone";
import {
  isFinishSetupAutomaticRetryableOutcome,
  isFinishSetupPermanentHoldOutcome,
} from "@/lib/onboarding-finish-setup-recovery-outcomes";
import type {
  OnboardingHealthCommunicationState,
  OnboardingHealthFirstText,
  OnboardingHealthFirstTextOutcome,
  OnboardingHealthSetupState,
} from "@/lib/admin-onboarding-health-display";

export type {
  OnboardingHealthCommunicationState,
  OnboardingHealthFirstText,
  OnboardingHealthFirstTextOutcome,
  OnboardingHealthMember,
  OnboardingHealthSetupState,
  OnboardingHealthView,
} from "@/lib/admin-onboarding-health-display";
export {
  ONBOARDING_HEALTH_COMMUNICATION_LABEL,
  ONBOARDING_HEALTH_PAGE_SIZE,
  ONBOARDING_HEALTH_SETUP_LABEL,
} from "@/lib/admin-onboarding-health-display";

export type FirstTextDraftEvidence = {
  status: string | null;
  body: string | null;
  messageSid: string | null;
};

export type FirstTextSendEvidence = {
  status: string | null;
  messageSid: string | null;
  deliveryState: string | null;
};

export type FirstTextOccurrenceEvidence = {
  state: string | null;
};

export type LegacyCadenceLookup = (
  memberLocalDate: string,
) => boolean | "unresolved" | "not_applicable";

function populatedSid(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim() !== "";
}

export function adminIdentityIsComplete(profile: {
  preferred_name?: string | null;
  identity_anchor_text?: string | null;
  active_identity_version_id?: string | null;
} | null | undefined): boolean {
  const name = typeof profile?.preferred_name === "string" && profile.preferred_name.trim().length > 0;
  const anchor =
    typeof profile?.identity_anchor_text === "string" && profile.identity_anchor_text.trim().length > 0;
  const version =
    typeof profile?.active_identity_version_id === "string" &&
    profile.active_identity_version_id.trim().length > 0;
  return name && anchor && version;
}

export function classifyOnboardingSetupState(args: {
  hasIdentity: boolean;
  hasGoal: boolean;
  onboardingCompleted: boolean;
  receipt: "absent" | "pending" | "verified" | "unreadable";
  lastRecoveryOutcome: string | null;
}): OnboardingHealthSetupState {
  if (args.receipt === "unreadable") return "attention_required";
  if (args.receipt === "pending") {
    if (isFinishSetupPermanentHoldOutcome(args.lastRecoveryOutcome) || args.lastRecoveryOutcome === "attention") {
      return "attention_required";
    }
    if (
      args.lastRecoveryOutcome != null &&
      !isFinishSetupAutomaticRetryableOutcome(args.lastRecoveryOutcome)
    ) {
      return "attention_required";
    }
    if (args.lastRecoveryOutcome === "in_progress" || args.lastRecoveryOutcome == null) {
      return args.lastRecoveryOutcome == null ? "accepted_pending" : "automatic_recovery_pending";
    }
    if (isFinishSetupAutomaticRetryableOutcome(args.lastRecoveryOutcome)) {
      return "automatic_recovery_temporarily_unavailable";
    }
    return "accepted_pending";
  }
  if (args.receipt === "verified") {
    return "verified_setup";
  }
  if (args.onboardingCompleted && args.receipt === "absent") {
    return "historical_completed_without_receipt";
  }
  if (args.hasGoal) return "goal_saved_not_accepted";
  if (args.hasIdentity) return "identity_saved";
  return "no_saved_setup";
}

export function classifyOnboardingCommunicationState(args: {
  smsEnabled: boolean | null;
  stoppedAt: string | null;
  paused: boolean;
}): OnboardingHealthCommunicationState {
  if (typeof args.stoppedAt === "string" && args.stoppedAt.trim() !== "") {
    return "explicit_stop";
  }
  if (args.paused) return "texts_paused";
  if (args.smsEnabled === true) return "sms_enabled";
  if (args.smsEnabled === false) return "sms_disabled";
  return "communication_unavailable";
}

export function classifyFirstTextEvidence(args: {
  schedule: ProactiveScheduleResult | null;
  originalExpectationGrounded: boolean;
  occurrence: FirstTextOccurrenceEvidence | null;
  draft: FirstTextDraftEvidence | null;
  send: FirstTextSendEvidence | null;
  now: Date;
  smsEligible: boolean;
}): OnboardingHealthFirstText {
  if (!args.originalExpectationGrounded) {
    const recorded = classifyRecordedSend(args.send, args.draft, args.occurrence);
    const cadenceUnresolved =
      args.schedule?.kind === "unresolved" &&
      args.schedule.reason === "cadence_eligibility_required";
    return {
      originalExpectation: "insufficient_evidence",
      outcome: recorded ?? "insufficient_evidence",
      memberLocalDate: args.schedule && "memberLocalDate" in args.schedule ? args.schedule.memberLocalDate : null,
      sendSlot: null,
      detail: cadenceUnresolved
        ? recorded
          ? `Historical cadence eligibility cannot be reconstructed from available facts. ${firstTextDetail(recorded, args.occurrence, args.draft)}`
          : "Historical cadence eligibility cannot be reconstructed from available facts."
        : recorded
          ? firstTextDetail(recorded, args.occurrence, args.draft)
          : "Original first-text expectation is not grounded from later preference changes or missing schedule facts.",
    };
  }
  if (!args.schedule || args.schedule.kind === "unresolved") {
    return {
      originalExpectation: "unavailable",
      outcome: "unavailable",
      memberLocalDate: args.schedule?.memberLocalDate ?? null,
      sendSlot: null,
      detail: "Schedule evidence is unavailable.",
    };
  }
  if (args.schedule.kind === "unscheduled" || !args.smsEligible) {
    return {
      originalExpectation: "intentionally_not_scheduled",
      outcome: "intentionally_not_scheduled",
      memberLocalDate: args.schedule.memberLocalDate,
      sendSlot: null,
      detail: args.smsEligible
        ? `Intentionally not scheduled (${args.schedule.kind === "unscheduled" ? args.schedule.reason : "ineligible"}).`
        : "Texts are off or otherwise ineligible, so a first text is intentionally not scheduled.",
    };
  }

  const recorded = classifyRecordedSend(args.send, args.draft, args.occurrence);
  if (recorded) {
    return {
      originalExpectation: "scheduled",
      outcome: recorded,
      memberLocalDate: args.schedule.memberLocalDate,
      sendSlot: args.schedule.owner === "evening" ? "evening_checkin" : "morning",
      detail: firstTextDetail(recorded, args.occurrence, args.draft),
    };
  }

  const instantMs = Date.parse(args.schedule.utcInstant);
  if (!Number.isFinite(instantMs)) {
    return {
      originalExpectation: "scheduled",
      outcome: "unavailable",
      memberLocalDate: args.schedule.memberLocalDate,
      sendSlot: args.schedule.owner === "evening" ? "evening_checkin" : "morning",
      detail: "Scheduled instant is unavailable.",
    };
  }
  if (args.now.getTime() < instantMs + SCHEDULED_DAILY_DELIVERY_GRACE_MS) {
    return {
      originalExpectation: "scheduled",
      outcome: "not_yet_due",
      memberLocalDate: args.schedule.memberLocalDate,
      sendSlot: args.schedule.owner === "evening" ? "evening_checkin" : "morning",
      detail: "The grounded first opportunity has not passed its delivery grace.",
    };
  }
  return {
    originalExpectation: "scheduled",
    outcome: "overdue",
    memberLocalDate: args.schedule.memberLocalDate,
    sendSlot: args.schedule.owner === "evening" ? "evening_checkin" : "morning",
    detail: "The grounded first opportunity is past delivery grace and has no draft, reservation, or send evidence.",
  };
}

function classifyRecordedSend(
  send: FirstTextSendEvidence | null,
  draft: FirstTextDraftEvidence | null,
  occurrence: FirstTextOccurrenceEvidence | null,
): OnboardingHealthFirstTextOutcome | null {
  if (send) {
    const sid = populatedSid(send.messageSid);
    if (send.deliveryState === "delivered" && sid) return "confirmed_delivery";
    if (send.deliveryState === "undelivered" && sid) return "explicit_undelivered_delivery";
    if (send.deliveryState === "failed" && sid) return "explicit_failed_delivery";
    if (sid && (send.deliveryState == null || send.deliveryState === "accepted")) {
      return "provider_acceptance";
    }
    if (send.status === "reserved" && !sid) return "delivery_reserved";
    return "unavailable_delivery_evidence";
  }
  if (occurrence?.state === "failed") return "occurrence_failed";
  if (occurrence?.state === "intentional_space") return "intentional_blank";
  if (draft?.status === "skipped" && (draft.body == null || draft.body.trim() === "")) {
    return "intentional_blank";
  }
  if (
    occurrence?.state === "generated" ||
    occurrence?.state === "protected" ||
    draft?.status === "current" ||
    draft?.status === "sent"
  ) {
    if (populatedSid(draft?.messageSid)) return "provider_acceptance";
    return "draft_generated_or_protected";
  }
  return null;
}

function firstTextDetail(
  outcome: OnboardingHealthFirstTextOutcome,
  occurrence: FirstTextOccurrenceEvidence | null,
  draft: FirstTextDraftEvidence | null,
): string {
  switch (outcome) {
    case "confirmed_delivery":
      return "Confirmed delivery is recorded on the matching send event.";
    case "explicit_undelivered_delivery":
      return "The matching send is recorded as undelivered.";
    case "explicit_failed_delivery":
      return "The matching send is recorded as failed.";
    case "unavailable_delivery_evidence":
      return "Matching send evidence is present, but confirmed handset delivery is not recorded.";
    case "provider_acceptance":
      return "Provider acceptance is recorded from a matching SID. Confirmed delivery is not recorded.";
    case "delivery_reserved":
      return "Delivery is reserved. A reservation is not a successful send.";
    case "occurrence_failed":
      return "The scheduled occurrence is recorded as failed.";
    case "intentional_blank":
      return "The occurrence was intentionally left blank.";
    case "draft_generated_or_protected":
      return occurrence?.state === "protected"
        ? "A Tyler-protected draft exists. That is not a successful send."
        : draft?.status === "current" || occurrence?.state === "generated"
          ? "A draft was generated. That is not a successful send."
          : "A draft or protected occurrence exists. That is not a successful send.";
    default:
      return outcome;
  }
}

export function cadenceRequired(preferenceRead: ProactiveSchedulePreferenceRead): boolean {
  if (!preferenceRead.ok || !preferenceRead.row) return false;
  const explicit = preferenceRead.row.weekly_schedule != null;
  const cadence = preferenceRead.row.cadence_override;
  return !explicit && (cadence === "every_other_day" || cadence === "every_3_days");
}

export function resolveFirstScheduledOpportunity(args: {
  acceptedAt: string;
  preferenceRead: ProactiveSchedulePreferenceRead;
  clerkTimezone: unknown;
  audienceTimezone: unknown;
  audienceUnreadable?: boolean;
  smsEligible: boolean;
  preferencesChangedAfterAcceptance: boolean;
  legacyCadenceEligibleForDate?: LegacyCadenceLookup;
}): {
  grounded: boolean;
  schedule: ProactiveScheduleResult | null;
} {
  if (args.preferencesChangedAfterAcceptance) {
    return { grounded: false, schedule: null };
  }
  const acceptedMs = Date.parse(args.acceptedAt);
  if (!Number.isFinite(acceptedMs)) return { grounded: false, schedule: null };
  if (!args.preferenceRead.ok) {
    return {
      grounded: false,
      schedule: { kind: "unresolved", reason: "preference_read_failed", memberLocalDate: null },
    };
  }

  const zoneGuess =
    (typeof args.preferenceRead.row?.schedule_timezone === "string" &&
      args.preferenceRead.row.schedule_timezone) ||
    (typeof args.clerkTimezone === "string" && args.clerkTimezone) ||
    (typeof args.audienceTimezone === "string" && args.audienceTimezone) ||
    null;
  if (!zoneGuess) return { grounded: false, schedule: null };

  let localDate: string;
  try {
    localDate = getDateKeyInTimezone(new Date(acceptedMs), zoneGuess);
  } catch {
    return { grounded: false, schedule: null };
  }

  let last: ProactiveScheduleResult | null = null;
  for (let offset = 0; offset < 8; offset += 1) {
    const memberLocalDate = dayKeyOffset(localDate, offset);
    let legacyCadenceEligible: boolean | undefined;
    if (cadenceRequired(args.preferenceRead)) {
      const cadence = args.legacyCadenceEligibleForDate?.(memberLocalDate) ?? "unresolved";
      if (cadence === "unresolved") {
        return {
          grounded: false,
          schedule: { kind: "unresolved", reason: "cadence_eligibility_required", memberLocalDate },
        };
      }
      if (cadence !== "not_applicable") legacyCadenceEligible = cadence;
    }
    const schedule = resolveProactiveSchedule({
      preferenceRead: args.preferenceRead,
      clerkTimezone: args.clerkTimezone,
      audienceTimezone: args.audienceTimezone,
      audienceUnreadable: args.audienceUnreadable,
      memberLocalDate,
      proactiveDeliveryAllowed: args.smsEligible,
      ...(typeof legacyCadenceEligible === "boolean" ? { legacyCadenceEligible } : {}),
    });
    last = schedule;
    if (schedule.kind === "unresolved") return { grounded: false, schedule };
    if (schedule.kind === "scheduled" && Date.parse(schedule.utcInstant) >= acceptedMs) {
      return { grounded: true, schedule };
    }
  }
  if (last?.kind === "unscheduled") return { grounded: true, schedule: last };
  return { grounded: false, schedule: last };
}

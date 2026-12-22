/**
 * Pure Onboarding Health journey interpretation.
 * A missing event is not proof the customer chose to leave.
 */

export type JourneyEvidenceKind =
  | "verified_setup"
  | "confirmed_technical_error"
  | "validation_blocked"
  | "protected_conflict"
  | "account_restriction"
  | "operation_attempted_no_outcome"
  | "no_subsequent_interaction"
  | "historical_unavailable"
  | "unreadable"
  | "recorded";

export type JourneyTimelineItem = {
  at: string | null;
  source: "checkout" | "diagnostic" | "receipt" | "reminder" | "signup_failure";
  authority: "server" | "client" | "database";
  label: string;
  detail: string;
  kind: JourneyEvidenceKind;
};

export type JourneyHistoryCursor = {
  at: string;
  id: string;
};

export type JourneyCheckoutChoice = {
  intentId: string;
  createdAt: string | null;
  confirmedAt: string | null;
};

export type OnboardingJourneyView =
  | { status: "unavailable"; reason: string }
  | {
      status: "ready";
      clerkUserId: string | null;
      intentId: string | null;
      correlation: "same_customer" | "checkout_only" | "uncertain";
      correlationNote: string;
      browserNote: string;
      reminderNote: string;
      currentStateNote: string;
      completenessNote: string;
      items: JourneyTimelineItem[];
      checkouts: JourneyCheckoutChoice[];
      earlierDiagnostics: JourneyHistoryCursor | null;
      earlierFailures: JourneyHistoryCursor | null;
      earlierCheckouts: JourneyHistoryCursor | null;
    };

export const JOURNEY_KIND_LABEL: Record<JourneyEvidenceKind, string> = {
  verified_setup: "Verified setup",
  confirmed_technical_error: "Confirmed technical error",
  validation_blocked: "Validation blocked",
  protected_conflict: "Protected concurrency conflict",
  account_restriction: "Account restriction",
  operation_attempted_no_outcome: "Operation attempted with no observed outcome",
  no_subsequent_interaction: "No subsequent interaction observed",
  historical_unavailable: "Historical evidence unavailable",
  unreadable: "Missing or unreadable data",
  recorded: "Recorded evidence",
};

export function missingRecentCheckoutNote(): string {
  return "No checkout milestone was observed in the last 14 days. That is missing recent evidence, not a failed setup and not proof the customer left.";
}

export function reminderAdminNote(row: {
  status: string | null;
  attemptCount: number | null;
  updatedAt: string | null;
  lastErrorCode: string | null;
  acceptedAt: string | null;
} | null): string {
  if (!row || !row.status) {
    return "No reminder ledger row. That is not proof an email was sent, skipped, or ineligible.";
  }
  if (row.status === "accepted") {
    return `Reminder provider accepted${row.acceptedAt ? ` at ${row.acceptedAt}` : ""}. Provider acceptance is not delivery. Attempts: ${row.attemptCount ?? 0}.`;
  }
  if (row.status === "skipped") {
    return `Reminder explicitly skipped${row.lastErrorCode ? ` (${row.lastErrorCode})` : ""}${row.updatedAt ? ` at ${row.updatedAt}` : ""}. Attempts: ${row.attemptCount ?? 0}.`;
  }
  if (row.status === "uncertain") {
    return `Reminder outcome uncertain${row.lastErrorCode ? ` (${row.lastErrorCode})` : ""}. A second send is not authorized. Attempts: ${row.attemptCount ?? 0}.`;
  }
  if (row.status === "failed" && (row.attemptCount ?? 0) === 0) {
    return `Reminder eligibility was deferred${row.lastErrorCode ? ` (${row.lastErrorCode})` : ""}${row.updatedAt ? ` at ${row.updatedAt}` : ""}. No provider email was attempted.`;
  }
  if (row.status === "failed") {
    return `Reminder attempt failed${row.lastErrorCode ? ` (${row.lastErrorCode})` : ""}. Attempts: ${row.attemptCount ?? 0}.`;
  }
  if (row.status === "claimed") {
    return `Reminder claim is open. Attempts: ${row.attemptCount ?? 0}.`;
  }
  return `Reminder status ${row.status}.`;
}

export function browserContextNote(args: {
  startPlatform: string | null;
  startBrowser: string | null;
  startShell: string | null;
  startHost: string | null;
  returnPlatform: string | null;
  returnBrowser: string | null;
  returnShell: string | null;
  returnHost: string | null;
  returnBound: boolean | null;
}): string {
  const start = describeContext(args.startPlatform, args.startBrowser, args.startShell, args.startHost);
  const later = describeContext(args.returnPlatform, args.returnBrowser, args.returnShell, args.returnHost);
  const bound =
    args.returnBound === true
      ? "Return context was observed with a binding cookie."
      : args.returnBound === false
        ? "Return context was observed without an accepted binding. That is not ownership evidence."
        : "Return browser context was not recorded.";
  if (!args.startPlatform && !args.returnPlatform) {
    return "Checkout browser context is unknown. Historical rows are not classified.";
  }
  const changed =
    args.startPlatform &&
    args.returnPlatform &&
    args.startPlatform !== "unknown" &&
    args.returnPlatform !== "unknown" &&
    (args.startPlatform !== args.returnPlatform ||
      args.startBrowser !== args.returnBrowser ||
      args.startShell !== args.returnShell ||
      args.startHost !== args.returnHost);
  return `Checkout start: ${start}. Later return: ${later}. ${bound}${
    changed ? " Observed browser context changed between checkout and return." : ""
  } Classifications come from observed client signals and are not guaranteed device identity.`;
}

function describeContext(
  platform: string | null,
  browser: string | null,
  shell: string | null,
  host: string | null
): string {
  if (!platform && !browser && !shell) return "unknown";
  return [platform ?? "unknown", browser ?? "unknown", shell ?? "unknown", host ?? "unknown"].join(", ");
}

const VALIDATION_ERROR_CODES = new Set([
  "invalid_input",
  "missing_name",
  "missing_anchor",
  "weak_anchor",
  "missing_focus",
  "invalid_title",
  "invalid_behavior",
  "missing_identity",
  "missing_goal",
  "missing_review",
  "invalid_phone",
  "missing_consent",
  "phone_in_use",
]);

export function diagnosticKind(outcome: string, errorCode: string): JourneyEvidenceKind {
  if (outcome === "validation_blocked") return "validation_blocked";
  if (
    (outcome === "acknowledgment_failed" || outcome === "save_failed" || outcome === "completion_failed") &&
    VALIDATION_ERROR_CODES.has(errorCode)
  ) {
    return "validation_blocked";
  }
  if (outcome === "save_failed" && errorCode === "conflict") return "protected_conflict";
  if (outcome === "save_failed" && errorCode === "account_deletion") return "account_restriction";
  if (
    outcome === "load_failed" ||
    outcome === "save_failed" ||
    outcome === "generation_failed" ||
    outcome === "acknowledgment_failed" ||
    outcome === "completion_failed" ||
    outcome === "client_error"
  ) {
    return "confirmed_technical_error";
  }
  if (
    outcome === "generation_attempted" ||
    outcome === "submission_attempted" ||
    outcome === "request_received" ||
    outcome === "acknowledgment_attempted" ||
    outcome === "completion_attempted"
  ) {
    return "operation_attempted_no_outcome";
  }
  if (outcome === "save_succeeded" || outcome === "acknowledgment_succeeded" || outcome === "step_advanced") {
    return "recorded";
  }
  if (errorCode !== "none" && outcome === "generation_timed_out") return "confirmed_technical_error";
  return "recorded";
}

export function currentAuthoritativeStateNote(args: {
  verifiedAt: string | null;
  acceptedAt: string | null;
  recoveryOutcome: string | null;
}): string {
  if (args.verifiedAt) {
    return `Current authoritative setup is verified completion at ${args.verifiedAt}. Earlier technical errors remain inspectable and do not change that current status.`;
  }
  if (args.acceptedAt) {
    return `Current authoritative setup is accepted and pending verification since ${args.acceptedAt}.`;
  }
  if (args.recoveryOutcome) {
    return `Current authoritative recovery outcome is ${args.recoveryOutcome}.`;
  }
  return "No verified Finish Setup receipt is recorded. That is missing completion evidence, not proof the customer left.";
}

export function journeyCompletenessNote(args: {
  earlierDiagnostics: boolean;
  earlierFailures: boolean;
  earlierCheckouts: boolean;
  itemCount: number;
  verified: boolean;
}): string {
  const partial = args.earlierDiagnostics || args.earlierFailures || args.earlierCheckouts;
  if (partial) {
    return "This page is not the complete customer journey. Earlier retained events exist and can be retrieved.";
  }
  if (args.itemCount === 0) {
    return "No chronological events were observed. That is not proof the customer left.";
  }
  if (!args.verified) {
    return "No subsequent verified completion is recorded. A missing later event is not proof the customer chose to leave.";
  }
  return "The retained events loaded for this inspection are shown. Authoritative setup state is listed separately.";
}

export function noSubsequentInteractionNote(): string {
  return "No subsequent interaction recorded";
}

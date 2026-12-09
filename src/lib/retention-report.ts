import { mobileFactsNotInReport } from "@/lib/mobile-measurement";
import { achievementNotInReport } from "@/lib/retention-behavior-retention";
import { churnSurveyNotCalculated } from "@/lib/churn-survey-facts";
import { deletionReasonsNotInReport } from "@/lib/account-deletion/deletion-reason-facts";
import { youreInVideoNotInReport } from "@/lib/youre-in-video";
import {
  currentAccessNotInReport,
  productFactsNotInReport,
  RETENTION_NOT_LOADED,
  unreadableRetentionIntelligence,
  type RetentionIntelligence,
} from "@/lib/retention-intelligence";

export const RETENTION_REPORT_SCHEMA_VERSION = 2;
/** A running claim older than this can be taken by the next click. */
export const RETENTION_REPORT_CLAIM_STALE_MS = 360_000;
/** Stop unread work before the 300 second function limit. */
export const RETENTION_REPORT_TIME_BUDGET_MS = 240_000;

/** PostgREST `or()` values with `:` or `.` must be double-quoted. */
function quotePostgrestFilterValue(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/** The conditional claim predicate. One update, owned by this exact filter. */
export function retentionReportClaimOrFilter(nowMs: number): string {
  const cutoff = new Date(nowMs - RETENTION_REPORT_CLAIM_STALE_MS)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  return `state.neq.running,started_at.is.null,started_at.lt.${quotePostgrestFilterValue(cutoff)}`;
}

const PRIVATE_KEYS = new Set([
  "raw_body",
  "answer_text",
  "question",
  "reflection",
  "message",
  "comment",
  "request_id",
]);

export function claimIsStale(startedAtIso: string | null, nowMs: number): boolean {
  if (!startedAtIso) return true;
  const started = Date.parse(startedAtIso);
  if (!Number.isFinite(started)) return true;
  return nowMs - started >= RETENTION_REPORT_CLAIM_STALE_MS;
}

export function claimIsAvailable(
  row: { state: string | null; started_at: string | null },
  nowMs: number
): boolean {
  if (row.state !== "running") return true;
  return claimIsStale(row.started_at, nowMs);
}

export function publishOwnsRun(
  row: { state: string | null; run_token: string | null },
  token: string
): boolean {
  return row.state === "running" && row.run_token === token;
}

export function canPublishRetentionReport(intel: RetentionIntelligence): boolean {
  return intel.status === "ready" && intel.withheld == null;
}

export function retentionReportHasPrivateContent(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => retentionReportHasPrivateContent(item));
  return Object.entries(value).some(
    ([key, child]) => PRIVATE_KEYS.has(key) || retentionReportHasPrivateContent(child)
  );
}

function reportInstantMs(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The page is showing the report from this generation, allowing a timestamp format difference. */
export function displayedReportMatchesGeneration(
  awaitingCalculatedAt: string | null,
  displayedCalculatedAt: string | null
): boolean {
  if (!awaitingCalculatedAt) return true;
  const awaiting = reportInstantMs(awaitingCalculatedAt);
  const displayed = reportInstantMs(displayedCalculatedAt);
  if (awaiting == null || displayed == null) return awaitingCalculatedAt === displayedCalculatedAt;
  return displayed + 2000 >= awaiting;
}

/** Copy uses the snapshot on the page. It stays off until that snapshot is the report that just finished. */
export function retentionCopyState(args: {
  pending: boolean;
  awaitingCalculatedAt: string | null;
  displayedCalculatedAt: string | null;
}): { canCopy: boolean; reason: string | null } {
  if (args.pending) {
    return {
      canCopy: false,
      reason: "Generation is still running. Copy stays off so the previous report is not copied as the new one.",
    };
  }
  if (!displayedReportMatchesGeneration(args.awaitingCalculatedAt, args.displayedCalculatedAt)) {
    return {
      canCopy: false,
      reason: "The new report is saved. Copy waits until this page shows that report.",
    };
  }
  return { canCopy: true, reason: null };
}

/** How long to wait for the page to show a report that just saved, before offering a reload. */
export const SAVED_REPORT_LOAD_TIMEOUT_MS = 15_000;

export type RetentionReportControlPhase = "idle" | "generating" | "loading_saved" | "saved_not_on_page";

export type RetentionReportControl = {
  phase: RetentionReportControlPhase;
  canGenerate: boolean;
  canCopy: boolean;
  canReloadSaved: boolean;
  generateLabel: string;
  message: string | null;
};

/**
 * Generating a report and loading the saved snapshot are different waits.
 * A newer timestamp already on the page, including one saved by another admin session, is authoritative.
 * An older timestamp is never treated as the report that just finished.
 */
export function retentionReportControl(args: {
  pending: boolean;
  serverBusy: boolean;
  awaitingCalculatedAt: string | null;
  displayedCalculatedAt: string | null;
  loadStartedAtMs: number | null;
  nowMs: number;
}): RetentionReportControl {
  if (args.pending) {
    return {
      phase: "generating",
      canGenerate: false,
      canCopy: false,
      canReloadSaved: false,
      generateLabel: "Generating",
      message:
        "Generation is still running. Copy stays off so the previous report is not copied as the new one.",
    };
  }

  if (
    args.awaitingCalculatedAt &&
    displayedReportMatchesGeneration(args.awaitingCalculatedAt, args.displayedCalculatedAt)
  ) {
    return {
      phase: "idle",
      canGenerate: !args.serverBusy,
      canCopy: true,
      canReloadSaved: false,
      generateLabel: args.serverBusy ? "Generating" : "Generate Report",
      message: null,
    };
  }

  if (args.awaitingCalculatedAt) {
    const started = args.loadStartedAtMs ?? args.nowMs;
    const timedOut = args.nowMs - started >= SAVED_REPORT_LOAD_TIMEOUT_MS;
    if (!timedOut) {
      return {
        phase: "loading_saved",
        canGenerate: false,
        canCopy: false,
        canReloadSaved: false,
        generateLabel: "Loading saved report",
        message:
          "The report was saved. This page is loading it. Copy stays off until that saved report is shown.",
      };
    }
    return {
      phase: "saved_not_on_page",
      canGenerate: !args.serverBusy,
      canCopy: false,
      canReloadSaved: true,
      generateLabel: args.serverBusy ? "Generating" : "Generate Report",
      message:
        "The report was saved, but this page has not updated. Reload the saved report. Copy stays off so the previous report is not copied as the new one.",
    };
  }

  if (args.serverBusy) {
    return {
      phase: "generating",
      canGenerate: false,
      canCopy: true,
      canReloadSaved: false,
      generateLabel: "Generating",
      message: null,
    };
  }

  return {
    phase: "idle",
    canGenerate: true,
    canCopy: true,
    canReloadSaved: false,
    generateLabel: "Generate Report",
    message: null,
  };
}

export function retentionReportError(message: string): string {
  const trimmed = message.replace(/\s+/g, " ").trim();
  return trimmed.slice(0, 240);
}

export function formatRetentionCohortTime(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms));
}

export type RetentionReportRow = {
  report: unknown;
  calculated_at: string | null;
  schema_version: number | null;
  state: string | null;
  started_at: string | null;
  error: string | null;
};

export function interpretRetentionReportRead(args: {
  error: { code?: string; message?: string } | null;
  row: RetentionReportRow | null;
  nowMs: number;
}): {
  intelligence: RetentionIntelligence;
  cohortCalculatedAt: string | null;
  cohortCalculatedAtIso: string | null;
  generationNote: string | null;
} {
  if (args.error) {
    return {
      intelligence: unreadableRetentionIntelligence(
        "The saved retention report could not be read. Do not treat that as zero."
      ),
      cohortCalculatedAt: null,
      cohortCalculatedAtIso: null,
      generationNote: null,
    };
  }
  if (!args.row) {
    return {
      intelligence: RETENTION_NOT_LOADED,
      cohortCalculatedAt: null,
      cohortCalculatedAtIso: null,
      generationNote: null,
    };
  }

  const note = generationNote(args.row, args.nowMs);
  if (args.row.schema_version !== RETENTION_REPORT_SCHEMA_VERSION) {
    const obsolete =
      typeof args.row.schema_version === "number" &&
      args.row.schema_version < RETENTION_REPORT_SCHEMA_VERSION;
    return {
      intelligence: unreadableRetentionIntelligence(
        obsolete
          ? "This saved report was calculated before the current membership definitions. It is hidden so those numbers are not read as the corrected facts. Generate the report again. Hiding it is not zero retention."
          : "This deployment cannot read the saved retention report. Do not treat that as zero."
      ),
      cohortCalculatedAt: null,
      cohortCalculatedAtIso: null,
      generationNote: obsolete
        ? "Generate the report again before using cohort numbers. The hidden report is not zero."
        : note,
    };
  }

  const stored = isStoredReport(args.row.report) ? args.row.report : null;
  if (args.row.report != null && !stored) {
    return {
      intelligence: unreadableRetentionIntelligence(
        "This deployment cannot read the saved retention report. Do not treat that as zero."
      ),
      cohortCalculatedAt: null,
      cohortCalculatedAtIso: null,
      generationNote: note,
    };
  }

  return {
    intelligence: stored ? withStoredSections(stored) : RETENTION_NOT_LOADED,
    cohortCalculatedAt: stored ? formatRetentionCohortTime(args.row.calculated_at) : null,
    cohortCalculatedAtIso: stored ? args.row.calculated_at : null,
    generationNote: note,
  };
}

function withStoredSections(intel: RetentionIntelligence): RetentionIntelligence {
  const monthlyAchievement = intel.monthlyAchievement ?? achievementNotInReport("Monthly");
  const annualAchievement = intel.annualAchievement ?? achievementNotInReport("Annual");
  const monthlyMobile = intel.monthlyMobile ?? mobileFactsNotInReport("Monthly");
  const annualMobile = intel.annualMobile ?? mobileFactsNotInReport("Annual");
  const churnSurvey =
    intel.churnSurvey ??
    churnSurveyNotCalculated(
      "Cancellation survey counts are not in this saved report. They are not shown as zero."
    );
  const deletionReasons = intel.deletionReasons ?? deletionReasonsNotInReport();
  const youreInVideo = intel.youreInVideo ?? youreInVideoNotInReport();
  const productFacts = intel.productFacts ?? productFactsNotInReport();
  const currentAccess = intel.currentAccess ?? currentAccessNotInReport();
  if (
    monthlyAchievement === intel.monthlyAchievement &&
    annualAchievement === intel.annualAchievement &&
    monthlyMobile === intel.monthlyMobile &&
    annualMobile === intel.annualMobile &&
    intel.churnSurvey &&
    intel.deletionReasons &&
    intel.youreInVideo &&
    intel.productFacts &&
    intel.currentAccess
  ) {
    return intel;
  }
  return {
    ...intel,
    monthlyAchievement,
    annualAchievement,
    monthlyMobile,
    annualMobile,
    churnSurvey,
    deletionReasons,
    youreInVideo,
    productFacts,
    currentAccess,
  };
}

function generationNote(row: RetentionReportRow, nowMs: number): string | null {
  const hasReport =
    row.schema_version === RETENTION_REPORT_SCHEMA_VERSION && isStoredReport(row.report);
  if (row.state === "running" && !claimIsStale(row.started_at, nowMs)) {
    return hasReport
      ? "Generation is in progress. The report below is the last one saved."
      : "Generation is in progress. No retention report has been saved yet.";
  }
  if (row.state === "running") {
    return "The last generation did not finish. The saved report was not replaced.";
  }
  if (row.state === "failed") {
    const detail = row.error?.trim();
    return detail
      ? `The last generation failed and did not replace this report. ${detail}`
      : "The last generation failed and did not replace this report.";
  }
  return null;
}

function isStoredReport(value: unknown): value is RetentionIntelligence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as { status?: unknown; withheld?: unknown; milestones?: unknown; annual?: unknown };
  if (row.status !== "ready" && row.status !== "unreadable" && row.status !== "not_loaded") return false;
  if (row.status === "ready" && (row.withheld == null || row.withheld === "")) {
    return Array.isArray(row.milestones) && !!row.annual && typeof row.annual === "object";
  }
  return true;
}

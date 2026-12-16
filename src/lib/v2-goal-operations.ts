import "server-only";

import {
  collapseThenTrim,
  isPreservedGoalTimestamp,
  MANAGEMENT_PURPOSE_MAX,
  MANAGEMENT_PURPOSE_MIN,
  MANAGEMENT_ROSTER_MAX,
  type PurposeWrite,
  type ReviewedRosterItem,
} from "@/lib/manage-goal-purpose";
import {
  V2_COMMITMENT_INTAKE_BEHAVIOR_MAX,
  V2_COMMITMENT_INTAKE_TITLE_MAX,
} from "@/lib/v2-commitment-intake-validation";
import { supabaseServer } from "@/lib/supabase-server";

export type { PurposeWrite, ReviewedRosterItem };

/**
 * Shared server-side surface for canonical goal reads and mutations.
 *
 * Victory Room and All Goals call these reads and runGoalOperation.
 * Coach Pat, onboarding, and SMS use these readers for zero, one, or several goals.
 * getActiveCommitment remains only for a legacy caller that already has one row.
 *
 * Pass updated_at strings exactly as the database returned them.
 * Do not round them through JavaScript Date.
 *
 * Saved and historical pages use created_at descending, then id ascending.
 * That order is stable. It is not a coaching priority.
 * A page is not a snapshot of later pages. A goal can be activated, paused,
 * completed, or deleted between requests, so it can show on both the active
 * read and a saved page, or on neither, until the caller reads again.
 * There is no multi-request transaction.
 *
 * All Goals should call readActiveGoals, then walk readSavedAndHistoricalGoals
 * until hasMore is false. A database_failure or saved_history_truncated page
 * is not the end of the history.
 *
 * The page size must stay under the project's PostgREST max-rows. This module
 * asks for one extra row and compares the returned length with the exact
 * filtered count. A short page whose count is larger is a truncation failure.
 */

const GOAL_COLUMNS =
  "id, clerk_user_id, status, title, behavior_statement, cadence_kind, created_at, updated_at, started_at, ended_at, overarching_objective, objective_posture";

const SAVED_AND_HISTORICAL_STATUSES = ["paused", "completed", "abandoned", "superseded"] as const;
const ORDINARY_GOAL_STATUSES = ["active", ...SAVED_AND_HISTORICAL_STATUSES] as const;

export const SAVED_GOAL_PAGE_DEFAULT = 50;
export const SAVED_GOAL_PAGE_MAX = 100;

export type MemberGoalStatus =
  | "proposed"
  | "active"
  | "paused"
  | "completed"
  | "abandoned"
  | "superseded";

export type MemberGoalRecord = {
  id: string;
  clerkUserId: string;
  status: MemberGoalStatus;
  title: string;
  behaviorStatement: string;
  /** Stored cadence. Callers compare it. This module does not interpret the words. */
  cadenceKind: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt: string | null;
  overarchingObjective?: string | null;
  objectivePosture?: string | null;
};

export type GoalReadFailure =
  | "invalid_clerk"
  | "invalid_input"
  | "database_failure"
  | "active_goals_truncated"
  | "active_goals_count_unavailable"
  | "saved_history_truncated"
  | "saved_history_count_unavailable"
  | "goal_row_unreadable";

export type GoalReadListResult =
  | { ok: true; goals: MemberGoalRecord[] }
  | { ok: false; error: GoalReadFailure };

export type GoalReadOneResult =
  | { ok: true; goal: MemberGoalRecord | null }
  | { ok: false; error: GoalReadFailure };

export type SavedGoalCursor = {
  createdAt: string;
  id: string;
};

export type SavedGoalPageResult =
  | {
      ok: true;
      goals: MemberGoalRecord[];
      hasMore: boolean;
      nextCursor: SavedGoalCursor | null;
      totalCount: number;
    }
  | { ok: false; error: GoalReadFailure };

export type GoalCapResult =
  | { ok: true; cap: number }
  | { ok: false; error: "database_failure" | "goal_cap_missing" };

export type AppliedGoalOutcome =
  | "created"
  | "paused"
  | "completed"
  | "reactivated"
  | "deleted"
  | "replaced"
  | "refined";

export type RejectedGoalOutcome =
  | "invalid_input"
  | "not_found"
  | "conflict_status"
  | "conflict_stale"
  | "conflict_deleted"
  | "conflict_pending"
  | "conflict_temporary_overlay"
  | "conflict_refresh_session"
  | "capacity_reached"
  | "conflict_single_active"
  | "idempotency_conflict"
  | "account_deletion_blocked"
  | "sms_consent"
  | "receipt_missing";

export type GoalOperationOriginal = {
  commitmentId: string;
  behaviorStatement: string;
  previousBehaviorStatement: string | null;
  goalStatus: string | null;
  updatedAt: string;
  incomingCommitmentId: string | null;
  incomingBehaviorStatement: string | null;
  incomingGoalStatus: string | null;
  incomingUpdatedAt: string | null;
  appliedAt: string;
};

/**
 * Current rows, not the historical receipt.
 * deleted null means that row is gone. deleted true means soft-deleted,
 * including a deleted goal whose status is still paused.
 * For replacement, the unsuffixed fields are the outgoing goal.
 */
export type GoalOperationCurrent = {
  behaviorStatement: string | null;
  goalStatus: string | null;
  updatedAt: string | null;
  deleted: boolean | null;
  incomingBehaviorStatement: string | null;
  incomingGoalStatus: string | null;
  incomingUpdatedAt: string | null;
  incomingDeleted: boolean | null;
  activeCount: number | null;
};

export type GoalOperationResult =
  | {
      status: "applied";
      outcome: AppliedGoalOutcome;
      operation: string;
      original: GoalOperationOriginal;
      current: GoalOperationCurrent;
    }
  | {
      status: "replayed";
      outcome: "replayed";
      operation: string;
      original: GoalOperationOriginal;
      current: GoalOperationCurrent;
    }
  | {
      status: "unchanged";
      outcome: "unchanged";
      operation: string;
      original: GoalOperationOriginal;
      current: GoalOperationCurrent;
    }
  | {
      status: "rejected";
      outcome: RejectedGoalOutcome;
      operation: string | null;
      current: GoalOperationCurrent;
    }
  | { status: "failed"; error: "database_failure" }
  | { status: "invalid_response"; error: "invalid_database_response" };

type CreateInput = {
  clerkUserId: string;
  behaviorStatement: string;
  title: string;
  requestId: string;
  cadenceKind?: "daily" | "non_daily" | null;
  purpose?: PurposeWrite;
};

type ExistingGoalInput = {
  clerkUserId: string;
  commitmentId: string;
  expectedUpdatedAt: string;
  requestId: string;
};

export type GoalOperationInput =
  | ({ kind: "create_active" } & CreateInput)
  | ({ kind: "create_saved" } & CreateInput)
  | ({
      kind: "refine";
      confirmationMessageSid?: string | null;
      title?: string | null;
      cadenceKind?: "daily" | "non_daily" | null;
      purpose?: PurposeWrite;
    } & ExistingGoalInput & { behaviorStatement: string })
  | ({ kind: "pause" } & ExistingGoalInput)
  | ({ kind: "complete" } & ExistingGoalInput)
  | ({ kind: "reactivate" } & ExistingGoalInput)
  | ({ kind: "soft_delete" } & ExistingGoalInput)
  | ({
      kind: "replace_with_new";
      outgoingCommitmentId: string;
      expectedUpdatedAt: string;
      expectedActiveRoster?: ReviewedRosterItem[];
    } & CreateInput)
  | {
      kind: "replace_with_existing";
      clerkUserId: string;
      outgoingCommitmentId: string;
      expectedUpdatedAt: string;
      incomingCommitmentId: string;
      incomingExpectedUpdatedAt: string;
      requestId: string;
      expectedActiveRoster?: ReviewedRosterItem[];
    };

const APPLIED_OUTCOMES = new Set<string>([
  "created",
  "paused",
  "completed",
  "reactivated",
  "deleted",
  "replaced",
  "refined",
]);

const REJECTED_OUTCOMES = new Set<string>([
  "invalid_input",
  "not_found",
  "conflict_status",
  "conflict_stale",
  "conflict_deleted",
  "conflict_pending",
  "conflict_temporary_overlay",
  "conflict_refresh_session",
  "capacity_reached",
  "conflict_single_active",
  "idempotency_conflict",
  "account_deletion_blocked",
  "sms_consent",
  "receipt_missing",
]);

const OPERATION_APPLIED: Record<string, string> = {
  create_active: "created",
  create_saved: "created",
  pause: "paused",
  complete: "completed",
  reactivate: "reactivated",
  soft_delete: "deleted",
  replace: "replaced",
  refine: "refined",
};

const UNCHANGED_OPERATIONS = new Set(["pause", "complete", "reactivate", "soft_delete", "refine"]);

function outcomeMatchesOperation(operation: string, outcome: string): boolean {
  if (outcome === "replayed") return true;
  if (outcome === "unchanged") return UNCHANGED_OPERATIONS.has(operation);
  return OPERATION_APPLIED[operation] === outcome;
}

/** The operation record is trustworthy. It does not mean the goal is currently available. */
export function goalOperationRecordAccepted(
  result: GoalOperationResult
): result is Extract<GoalOperationResult, { status: "applied" | "replayed" | "unchanged" }> {
  return result.status === "applied" || result.status === "replayed" || result.status === "unchanged";
}

/**
 * The sole or outgoing goal is still present and not soft-deleted.
 * A saved paused goal is available. A deleted goal is not, even when its status is paused.
 * For replacement, current.incomingDeleted is the separate check for the incoming goal.
 */
export function goalCurrentlyAvailable(result: GoalOperationResult): boolean {
  return goalOperationRecordAccepted(result) && result.current.deleted === false;
}

function emptyClerk(clerkUserId: string): boolean {
  return clerkUserId.trim() === "";
}

function normalizeStoredText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function rawText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function rawTimestamp(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rawCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rawBool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function isGoalStatus(value: string): value is MemberGoalStatus {
  return (
    value === "proposed" ||
    value === "active" ||
    value === "paused" ||
    value === "completed" ||
    value === "abandoned" ||
    value === "superseded"
  );
}

function logDatabaseFailure(scope: string, error: { code?: string }): void {
  const code = typeof error.code === "string" && error.code.length > 0 ? error.code : "unknown";
  console.error("[v2-goal-operations] database_failure", { scope, code });
}

function databaseFailure(): { status: "failed"; error: "database_failure" } {
  return { status: "failed", error: "database_failure" };
}

function invalidResponse(): { status: "invalid_response"; error: "invalid_database_response" } {
  return { status: "invalid_response", error: "invalid_database_response" };
}

function rejectedInput(operation: string | null): GoalOperationResult {
  return {
    status: "rejected",
    outcome: "invalid_input",
    operation,
    current: emptyCurrent(),
  };
}

function emptyCurrent(): GoalOperationCurrent {
  return {
    behaviorStatement: null,
    goalStatus: null,
    updatedAt: null,
    deleted: null,
    incomingBehaviorStatement: null,
    incomingGoalStatus: null,
    incomingUpdatedAt: null,
    incomingDeleted: null,
    activeCount: null,
  };
}

function mapGoal(row: Record<string, unknown>): MemberGoalRecord | null {
  const id = rawText(row.id);
  const clerkUserId = rawText(row.clerk_user_id);
  const status = rawText(row.status);
  const title = rawText(row.title);
  const behaviorStatement = rawText(row.behavior_statement);
  const cadenceKind = rawText(row.cadence_kind);
  const createdAt = rawTimestamp(row.created_at);
  const updatedAt = rawTimestamp(row.updated_at);
  const startedAt = rawTimestamp(row.started_at);
  if (
    !id ||
    !clerkUserId ||
    !status ||
    !isGoalStatus(status) ||
    title == null ||
    behaviorStatement == null ||
    cadenceKind == null
  ) {
    return null;
  }
  if (!createdAt || !updatedAt || !startedAt) return null;
  return {
    id,
    clerkUserId,
    status,
    title,
    behaviorStatement,
    cadenceKind,
    createdAt,
    updatedAt,
    startedAt,
    endedAt: rawTimestamp(row.ended_at),
    ...(() => {
      const posture = typeof row.objective_posture === "string" ? row.objective_posture.trim() : "";
      const text = typeof row.overarching_objective === "string" ? row.overarching_objective.trim() : "";
      const settled = posture === "none" || posture === "declined" || posture === "deferred";
      const current = posture === "established" || posture === "achieved";
      return {
        objectivePosture: settled || (current && text.length >= 2) ? posture : null,
        overarchingObjective: current && text.length >= 2 ? text : null,
      };
    })(),
  };
}

function mapGoals(data: unknown): MemberGoalRecord[] | null {
  if (!Array.isArray(data)) return null;
  const goals: MemberGoalRecord[] = [];
  for (const row of data) {
    const goal = mapGoal(asRecord(row) ?? {});
    if (!goal) return null;
    goals.push(goal);
  }
  return goals;
}

function firstRpcRow(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) return asRecord(data[0]);
  return asRecord(data);
}

function currentFromRow(row: Record<string, unknown>): GoalOperationCurrent {
  return {
    behaviorStatement: rawText(row.current_behavior_statement),
    goalStatus: rawText(row.current_goal_status),
    updatedAt: rawTimestamp(row.current_updated_at),
    deleted: rawBool(row.current_deleted),
    incomingBehaviorStatement: rawText(row.current_incoming_behavior_statement),
    incomingGoalStatus: rawText(row.current_incoming_goal_status),
    incomingUpdatedAt: rawTimestamp(row.current_incoming_updated_at),
    incomingDeleted: rawBool(row.current_incoming_deleted),
    activeCount: rawCount(row.current_active_count),
  };
}

function mapOperationRow(row: Record<string, unknown>, fallbackOperation: string | null): GoalOperationResult {
  const outcomeText = rawText(row.outcome);
  if (!outcomeText) return invalidResponse();

  const operation = rawText(row.operation) ?? fallbackOperation;
  if (REJECTED_OUTCOMES.has(outcomeText)) {
    return {
      status: "rejected",
      outcome: outcomeText as RejectedGoalOutcome,
      operation,
      current: currentFromRow(row),
    };
  }

  const originalUpdatedAt = rawTimestamp(row.result_updated_at) ?? rawTimestamp(row.updated_at);
  const appliedAt = rawTimestamp(row.applied_at);
  const commitmentId = rawText(row.result_commitment_id) ?? rawText(row.commitment_id);
  const behaviorStatement = rawText(row.result_behavior_statement) ?? rawText(row.behavior_statement);
  const incomingCommitmentId = rawText(row.result_incoming_commitment_id);
  const incomingBehaviorStatement = rawText(row.result_incoming_behavior_statement);
  const incomingUpdatedAt = rawTimestamp(row.result_incoming_updated_at);
  const incomingGoalStatus = rawText(row.incoming_goal_status);
  const goalStatus = rawText(row.goal_status);
  const settled =
    outcomeText === "replayed" || outcomeText === "unchanged" || APPLIED_OUTCOMES.has(outcomeText);

  if (!settled || !operation || !outcomeMatchesOperation(operation, outcomeText)) return invalidResponse();
  if (!commitmentId || behaviorStatement == null || !originalUpdatedAt || !appliedAt) return invalidResponse();
  if (operation === "replace") {
    if (
      !incomingCommitmentId ||
      !incomingBehaviorStatement ||
      !incomingUpdatedAt ||
      incomingGoalStatus !== "active" ||
      goalStatus !== "paused"
    ) {
      return invalidResponse();
    }
  } else if (incomingCommitmentId || incomingBehaviorStatement || incomingUpdatedAt || incomingGoalStatus) {
    return invalidResponse();
  }
  if (outcomeText === "replayed") {
    if (row.current_deleted !== null && typeof row.current_deleted !== "boolean" && row.current_deleted !== undefined) {
      return invalidResponse();
    }
  } else if (typeof row.current_deleted !== "boolean") {
    return invalidResponse();
  }

  const original: GoalOperationOriginal = {
    commitmentId,
    behaviorStatement,
    previousBehaviorStatement: rawText(row.previous_behavior_statement),
    goalStatus,
    updatedAt: originalUpdatedAt,
    incomingCommitmentId,
    incomingBehaviorStatement,
    incomingGoalStatus,
    incomingUpdatedAt,
    appliedAt,
  };
  const current = currentFromRow(row);
  if (outcomeText === "deleted" && current.deleted !== true) return invalidResponse();
  if (outcomeText !== "deleted" && outcomeText !== "replayed" && outcomeText !== "unchanged" && current.deleted !== false) {
    return invalidResponse();
  }

  if (outcomeText === "replayed") {
    return { status: "replayed", outcome: "replayed", operation, original, current };
  }
  if (outcomeText === "unchanged") {
    return { status: "unchanged", outcome: "unchanged", operation, original, current };
  }
  if (!APPLIED_OUTCOMES.has(outcomeText)) return invalidResponse();
  return {
    status: "applied",
    outcome: outcomeText as AppliedGoalOutcome,
    operation,
    original,
    current,
  };
}

function quotePostgrestValue(value: string): string | null {
  if (value.length === 0 || value.includes('"') || value.includes(",") || value.includes("(") || value.includes(")")) {
    return null;
  }
  return `"${value}"`;
}

export async function readCoachedGoalCap(): Promise<GoalCapResult> {
  const { data, error } = await supabaseServer.rpc("v2_coached_goal_cap");
  if (error) {
    logDatabaseFailure("read_cap", error);
    return { ok: false, error: "database_failure" };
  }
  if (typeof data !== "number" || !Number.isFinite(data)) {
    return { ok: false, error: "goal_cap_missing" };
  }
  return { ok: true, cap: data };
}

export async function readActiveGoals(clerkUserId: string): Promise<GoalReadListResult> {
  if (emptyClerk(clerkUserId)) return { ok: false, error: "invalid_clerk" };
  const { data, error, count } = await supabaseServer
    .from("v2_commitment")
    .select(GOAL_COLUMNS, { count: "exact" })
    .eq("clerk_user_id", clerkUserId)
    .eq("status", "active")
    .is("member_deleted_at", null)
    .order("created_at", { ascending: false })
    .order("id", { ascending: true });
  if (error) {
    logDatabaseFailure("read_active", error);
    return { ok: false, error: "database_failure" };
  }
  if (typeof count !== "number") return { ok: false, error: "active_goals_count_unavailable" };
  const rows = data ?? [];
  if (rows.length !== count) return { ok: false, error: "active_goals_truncated" };
  const goals = mapGoals(rows);
  if (!goals) return { ok: false, error: "goal_row_unreadable" };
  return { ok: true, goals };
}

export async function readSavedAndHistoricalGoals(args: {
  clerkUserId: string;
  pageSize?: number;
  cursor?: SavedGoalCursor | null;
  /** Paused, not-deleted goals only. Completed and abandoned rows stay on goal management. */
  savedForLaterOnly?: boolean;
}): Promise<SavedGoalPageResult> {
  if (emptyClerk(args.clerkUserId)) return { ok: false, error: "invalid_input" };
  const pageSize = args.pageSize ?? SAVED_GOAL_PAGE_DEFAULT;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > SAVED_GOAL_PAGE_MAX) {
    return { ok: false, error: "invalid_input" };
  }

  let query = supabaseServer
    .from("v2_commitment")
    .select(GOAL_COLUMNS, { count: "exact" })
    .eq("clerk_user_id", args.clerkUserId)
    .is("member_deleted_at", null);
  query = args.savedForLaterOnly
    ? query.eq("status", "paused")
    : query.in("status", [...SAVED_AND_HISTORICAL_STATUSES]);
  query = query.order("created_at", { ascending: false }).order("id", { ascending: true });

  if (args.cursor) {
    const createdAt = quotePostgrestValue(args.cursor.createdAt);
    const id = quotePostgrestValue(args.cursor.id);
    if (!createdAt || !id) return { ok: false, error: "invalid_input" };
    query = query.or(`created_at.lt.${createdAt},and(created_at.eq.${createdAt},id.gt.${id})`);
  }

  const requested = pageSize + 1;
  const { data, error, count } = await query.limit(requested);
  if (error) {
    logDatabaseFailure("read_saved", error);
    return { ok: false, error: "database_failure" };
  }
  if (typeof count !== "number") return { ok: false, error: "saved_history_count_unavailable" };
  const rows = data ?? [];
  if (rows.length > requested || (rows.length < requested && rows.length !== count)) {
    return { ok: false, error: "saved_history_truncated" };
  }
  const hasMore = rows.length === requested;
  if (hasMore && count <= pageSize) return { ok: false, error: "saved_history_truncated" };
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  const goals = mapGoals(pageRows);
  if (!goals) return { ok: false, error: "goal_row_unreadable" };
  const last = hasMore ? goals[goals.length - 1] : null;
  return {
    ok: true,
    goals,
    hasMore,
    nextCursor: last ? { createdAt: last.createdAt, id: last.id } : null,
    totalCount: count,
  };
}

/**
 * Active goals, then every saved and historical page. Deleted and proposed rows
 * are excluded. A failed page fails the whole read.
 */
export async function readAllNonDeletedGoals(clerkUserId: string): Promise<GoalReadListResult> {
  const active = await readActiveGoals(clerkUserId);
  if (!active.ok) return active;
  const goals = [...active.goals];
  let cursor: SavedGoalCursor | null = null;
  for (let page = 0; page < 1000; page += 1) {
    const saved = await readSavedAndHistoricalGoals({
      clerkUserId,
      pageSize: SAVED_GOAL_PAGE_MAX,
      cursor,
    });
    if (!saved.ok) return saved;
    goals.push(...saved.goals);
    if (!saved.hasMore || !saved.nextCursor) return { ok: true, goals };
    cursor = saved.nextCursor;
  }
  return { ok: false, error: "saved_history_truncated" };
}

export async function readGoalForMember(
  clerkUserId: string,
  commitmentId: string
): Promise<GoalReadOneResult> {
  if (emptyClerk(clerkUserId) || commitmentId.trim() === "") {
    return { ok: false, error: "invalid_input" };
  }
  const { data, error } = await supabaseServer
    .from("v2_commitment")
    .select(GOAL_COLUMNS)
    .eq("clerk_user_id", clerkUserId)
    .eq("id", commitmentId)
    .in("status", [...ORDINARY_GOAL_STATUSES])
    .is("member_deleted_at", null)
    .maybeSingle();
  if (error) {
    logDatabaseFailure("read_one", error);
    return { ok: false, error: "database_failure" };
  }
  if (!data) return { ok: true, goal: null };
  const goal = mapGoal(asRecord(data) ?? {});
  if (!goal) return { ok: false, error: "goal_row_unreadable" };
  return { ok: true, goal };
}

function createTextInvalid(behaviorStatement: string, title: string): boolean {
  const behavior = normalizeStoredText(behaviorStatement);
  const shortTitle = normalizeStoredText(title);
  return (
    behavior.length === 0 ||
    behavior.length > V2_COMMITMENT_INTAKE_BEHAVIOR_MAX ||
    shortTitle.length === 0 ||
    shortTitle.length > V2_COMMITMENT_INTAKE_TITLE_MAX
  );
}

const GOAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function purposeRpcArgs(purpose: PurposeWrite | undefined): Record<string, unknown> | "invalid" | null {
  if (!purpose) return null;
  if (purpose.posture === "none") {
    return purpose.text === null
      ? { p_objective_posture: "none", p_objective_text: null }
      : "invalid";
  }
  const text = collapseThenTrim(purpose.text);
  if (text.length < MANAGEMENT_PURPOSE_MIN || text.length > MANAGEMENT_PURPOSE_MAX) return "invalid";
  return { p_objective_posture: "established", p_objective_text: text };
}

function rosterRpcArgs(
  roster: ReviewedRosterItem[] | undefined
): Record<string, unknown> | "invalid" | null {
  if (!roster) return null;
  if (roster.length < 1 || roster.length > MANAGEMENT_ROSTER_MAX) return "invalid";
  const seen = new Set<string>();
  const items: Array<{ id: string; updated_at: string }> = [];
  for (const item of roster) {
    const id = item.id.trim();
    if (!GOAL_UUID_RE.test(id) || !isPreservedGoalTimestamp(item.updatedAt)) return "invalid";
    const key = id.toLowerCase();
    if (seen.has(key)) return "invalid";
    seen.add(key);
    items.push({ id, updated_at: item.updatedAt });
  }
  return { p_expected_active_roster: items };
}

async function callApply(args: {
  operation: string;
  clerkUserId: string;
  requestId: string;
  commitmentId?: string | null;
  behaviorStatement?: string | null;
  title?: string | null;
  expectedUpdatedAt?: string | null;
  incomingCommitmentId?: string | null;
  incomingExpectedUpdatedAt?: string | null;
  cadenceKind?: "daily" | "non_daily" | null;
  purpose?: PurposeWrite;
  expectedActiveRoster?: ReviewedRosterItem[];
  turn?: { messageSid: string; token: string | null } | null;
}): Promise<GoalOperationResult> {
  const smsSid = args.turn?.messageSid?.trim() ?? "";
  const purposeArgs = smsSid ? null : purposeRpcArgs(args.purpose);
  const rosterArgs = smsSid ? null : rosterRpcArgs(args.expectedActiveRoster);
  if (purposeArgs === "invalid" || rosterArgs === "invalid") return rejectedInput(args.operation);
  const { data, error } = await supabaseServer.rpc(
    smsSid ? "v2_apply_sms_goal_operation" : "v2_apply_goal_operation",
    {
    p_clerk_user_id: args.clerkUserId,
    p_operation: args.operation,
    p_request_id: args.requestId,
    p_commitment_id: args.commitmentId ?? null,
    p_behavior_statement: args.behaviorStatement ?? null,
    p_title: args.title ?? null,
    p_expected_updated_at: args.expectedUpdatedAt ?? null,
    p_incoming_commitment_id: args.incomingCommitmentId ?? null,
    p_incoming_expected_updated_at: args.incomingExpectedUpdatedAt ?? null,
    ...(args.cadenceKind === "daily" || args.cadenceKind === "non_daily"
      ? { p_cadence_kind: args.cadenceKind }
      : {}),
    ...(purposeArgs ?? {}),
    ...(rosterArgs ?? {}),
    ...(smsSid
      ? { p_turn_message_sid: smsSid, p_turn_token: args.turn?.token ?? null }
      : {}),
  });
  if (error) {
    logDatabaseFailure("apply", error);
    return databaseFailure();
  }
  const applied = firstRpcRow(data);
  if (applied && rawText(applied.outcome) === "turn_lost") {
    throw new Error("inbound_turn_lost");
  }
  const row = firstRpcRow(data);
  if (!row) return invalidResponse();
  const mapped = mapOperationRow(row, null);
  if (mapped.status !== "failed" && mapped.status !== "invalid_response" && mapped.status !== "rejected") {
    if (mapped.operation !== args.operation) return invalidResponse();
  }
  if (mapped.status === "rejected" && mapped.operation !== null && mapped.operation !== args.operation) {
    return invalidResponse();
  }
  return mapped;
}

async function callRefine(
  input: ExistingGoalInput & {
    behaviorStatement: string;
    confirmationMessageSid?: string | null;
    title?: string | null;
    cadenceKind?: "daily" | "non_daily" | null;
    purpose?: PurposeWrite;
    turn?: { messageSid: string; token: string | null } | null;
  }
): Promise<GoalOperationResult> {
  const smsSid = input.turn?.messageSid?.trim() ?? "";
  const purposeArgs = smsSid ? null : purposeRpcArgs(input.purpose);
  if (purposeArgs === "invalid") return rejectedInput("refine");
  const { data, error } = await supabaseServer.rpc(smsSid ? "v2_refine_sms_goal" : "v2_refine_goal", {
    p_clerk_user_id: input.clerkUserId,
    p_commitment_id: input.commitmentId,
    p_behavior_statement: input.behaviorStatement,
    p_expected_updated_at: input.expectedUpdatedAt,
    p_request_id: input.requestId,
    p_confirmation_message_sid: input.confirmationMessageSid ?? null,
    ...(input.title != null ? { p_title: input.title } : {}),
    ...(input.cadenceKind === "daily" || input.cadenceKind === "non_daily"
      ? { p_cadence_kind: input.cadenceKind }
      : {}),
    ...(purposeArgs ?? {}),
    ...(smsSid
      ? { p_turn_message_sid: smsSid, p_turn_token: input.turn?.token ?? null }
      : {}),
  });
  if (error) {
    logDatabaseFailure("refine", error);
    return databaseFailure();
  }
  const refined = firstRpcRow(data);
  if (refined && rawText(refined.outcome) === "turn_lost") {
    throw new Error("inbound_turn_lost");
  }
  const row = firstRpcRow(data);
  if (!row) return invalidResponse();
  return mapOperationRow(row, "refine");
}

export async function runGoalOperation(
  input: GoalOperationInput,
  turn?: { messageSid: string; token: string | null } | null
): Promise<GoalOperationResult> {
  if (input.clerkUserId.trim() === "" || input.requestId.trim() === "") {
    return rejectedInput(input.kind);
  }

  switch (input.kind) {
    case "create_active":
    case "create_saved":
      if (createTextInvalid(input.behaviorStatement, input.title)) return rejectedInput(input.kind);
      return callApply({
        operation: input.kind,
        clerkUserId: input.clerkUserId,
        requestId: input.requestId,
        behaviorStatement: input.behaviorStatement,
        title: input.title,
        cadenceKind: input.cadenceKind,
        purpose: input.purpose,
        turn,
      });
    case "refine":
      if (normalizeStoredText(input.behaviorStatement).length === 0) return rejectedInput(input.kind);
      if (normalizeStoredText(input.behaviorStatement).length > V2_COMMITMENT_INTAKE_BEHAVIOR_MAX) {
        return rejectedInput(input.kind);
      }
      if (input.title != null && createTextInvalid("kept", input.title)) return rejectedInput(input.kind);
      return callRefine({ ...input, turn });
    case "pause":
    case "complete":
    case "reactivate":
    case "soft_delete":
      return callApply({
        operation: input.kind,
        clerkUserId: input.clerkUserId,
        requestId: input.requestId,
        commitmentId: input.commitmentId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        turn,
      });
    case "replace_with_new":
      if (createTextInvalid(input.behaviorStatement, input.title)) return rejectedInput("replace");
      return callApply({
        operation: "replace",
        clerkUserId: input.clerkUserId,
        requestId: input.requestId,
        commitmentId: input.outgoingCommitmentId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        behaviorStatement: input.behaviorStatement,
        title: input.title,
        cadenceKind: input.cadenceKind,
        purpose: input.purpose,
        expectedActiveRoster: input.expectedActiveRoster,
        turn,
      });
    case "replace_with_existing":
      return callApply({
        operation: "replace",
        clerkUserId: input.clerkUserId,
        requestId: input.requestId,
        commitmentId: input.outgoingCommitmentId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        incomingCommitmentId: input.incomingCommitmentId,
        incomingExpectedUpdatedAt: input.incomingExpectedUpdatedAt,
        expectedActiveRoster: input.expectedActiveRoster,
        turn,
      });
    default: {
      const unexpected: never = input;
      return rejectedInput(unexpected);
    }
  }
}

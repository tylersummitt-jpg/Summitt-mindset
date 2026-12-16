import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import {
  isGoalUuid,
  isPreservedGoalTimestamp,
  MANAGEMENT_OTHER_GOAL_PAGE_SIZE,
  readExplicitPurpose,
  readReviewedRoster,
  type ManagedGoalCard,
  type PurposeWrite,
  type ReviewedRosterItem,
} from "@/lib/manage-goal-purpose";
import { isUnsafeSmsGoalCandidateText } from "@/lib/sms-inbound-safety";
import { releaseObsoleteBlockerWindowForRefine } from "@/lib/v2-commitment";
import { titleFromActionGoal } from "@/lib/v2-commitment-intake-validation";
import {
  goalOperationRecordAccepted,
  readActiveGoals,
  readCoachedGoalCap,
  readGoalForMember,
  readSavedAndHistoricalGoals,
  runGoalOperation,
  type GoalOperationInput,
  type GoalOperationResult,
  type MemberGoalRecord,
  type RejectedGoalOutcome,
} from "@/lib/v2-goal-operations";
import { countActiveGoalWinsForCommitments } from "@/lib/v2-win-public-read";

export const dynamic = "force-dynamic";

const CALLER_IDENTITY_KEYS = ["clerkUserId", "clerk_user_id", "memberId", "userId", "p_clerk_user_id"];
const PURPOSE_OPERATIONS = new Set(["create_active", "create_saved", "replace_with_new", "refine"]);
const ROSTER_OPERATIONS = new Set(["replace_with_new", "replace_with_existing"]);

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function requestedCadence(value: unknown): "daily" | "non_daily" | null | "invalid" {
  if (value == null || value === "") return null;
  if (value === "daily" || value === "non_daily") return value;
  return "invalid";
}

function rejection(outcome: RejectedGoalOutcome): { error: string; code: string } {
  switch (outcome) {
    case "capacity_reached":
      return {
        error: "You are at the coached goal limit. Choose which goal to pause.",
        code: "needs_outgoing",
      };
    case "conflict_single_active":
      return {
        error: "A second coached goal cannot be active yet.",
        code: "single_active",
      };
    case "conflict_stale":
      return { error: "This goal changed. Refresh and try again.", code: "stale" };
    case "conflict_deleted":
      return { error: "That goal is no longer available.", code: "deleted" };
    case "conflict_pending":
      return { error: "A goal change is already in progress.", code: "pending" };
    case "account_deletion_blocked":
      return { error: "This account is being closed.", code: "deletion" };
    case "not_found":
      return { error: "That goal was not found.", code: "not_found" };
    case "invalid_input":
      return { error: "That goal could not be saved.", code: "invalid_input" };
    case "conflict_status":
      return { error: "That goal could not be saved.", code: "conflict_status" };
    case "conflict_temporary_overlay":
    case "conflict_refresh_session":
      return { error: "A goal change is already in progress.", code: "pending" };
    case "idempotency_conflict":
      return { error: "That goal could not be saved.", code: "idempotency_conflict" };
    case "sms_consent":
      return { error: "That goal could not be saved.", code: "sms_consent" };
    case "receipt_missing":
      return { error: "That goal could not be saved.", code: "receipt_missing" };
    default:
      return { error: "That goal could not be saved.", code: "rejected" };
  }
}

function creationWasRecorded(operation: string, result: GoalOperationResult): boolean {
  const createsGoal = operation === "create_active" || operation === "create_saved" || operation === "replace_with_new";
  return (
    createsGoal &&
    goalOperationRecordAccepted(result) &&
    (result.status === "replayed" || result.status === "unchanged") &&
    !succeeded(result)
  );
}

function succeeded(result: GoalOperationResult): boolean {
  if (!goalOperationRecordAccepted(result)) return false;
  if (result.operation === "soft_delete") return result.current.deleted === true;
  if (result.current.deleted !== false) return false;
  if (result.operation === "replace") {
    return (
      result.current.goalStatus === "paused" &&
      result.current.incomingGoalStatus === "active" &&
      result.current.incomingDeleted === false
    );
  }
  if (result.operation === "pause") return result.current.goalStatus === "paused";
  if (result.operation === "complete") return result.current.goalStatus === "completed";
  if (result.operation === "reactivate" || result.operation === "create_active") {
    return result.current.goalStatus === "active";
  }
  if (result.operation === "create_saved") return result.current.goalStatus === "paused";
  if (result.operation === "refine") return true;
  return false;
}

async function authorize(): Promise<{ userId: string } | { response: NextResponse }> {
  const { userId } = await auth();
  if (!userId) return { response: json({ ok: false, error: "Please sign in again." }, 401) };
  const entitlement = await readSessionMembershipEntitlement(userId);
  if (entitlement.status === "lookup_failed") {
    return {
      response: json({ ok: false, error: "We couldn't confirm membership. Please try again." }, 503),
    };
  }
  if (entitlement.status !== "entitled") {
    return { response: json({ ok: false, error: "An active membership is required." }, 403) };
  }
  return { userId };
}

function savedUpdatedAt(result: GoalOperationResult): string | null {
  if (!("current" in result) || !result.current) return null;
  return typeof result.current.updatedAt === "string" ? result.current.updatedAt : null;
}

function rosterMatchesOutgoing(items: ReviewedRosterItem[], outgoingId: string, outgoingUpdatedAt: string): boolean {
  const match = items.find((item) => item.id.toLowerCase() === outgoingId.toLowerCase());
  return Boolean(match && match.updatedAt === outgoingUpdatedAt);
}

function toCard(goal: MemberGoalRecord, count: number | null): ManagedGoalCard | null {
  if (goal.status !== "active" && goal.status !== "paused") return null;
  if (goal.cadenceKind !== "daily" && goal.cadenceKind !== "non_daily") return null;
  return {
    id: goal.id,
    behaviorStatement: goal.behaviorStatement,
    overarchingObjective: goal.overarchingObjective ?? null,
    objectivePosture: goal.objectivePosture ?? null,
    cadenceKind: goal.cadenceKind,
    status: goal.status,
    updatedAt: goal.updatedAt,
    createdAt: goal.createdAt,
    goalWinCount: count,
  };
}

async function cardsFor(userId: string, goals: MemberGoalRecord[]): Promise<ManagedGoalCard[] | null> {
  const counts = await countActiveGoalWinsForCommitments({
    clerkUserId: userId,
    commitmentIds: goals.map((goal) => goal.id),
  });
  const cards: ManagedGoalCard[] = [];
  for (const goal of goals) {
    const card = toCard(goal, counts.get(goal.id) ?? null);
    if (!card) return null;
    cards.push(card);
  }
  return cards;
}

/** Owned Main and Other Goals for management. This request does not write. */
export async function GET(req: Request) {
  const access = await authorize();
  if ("response" in access) return access.response;
  const url = new URL(req.url);
  const view = url.searchParams.get("view")?.trim() || "paused";
  if (view !== "active" && view !== "paused" && view !== "goal") {
    return json({ ok: false, error: "Goals could not be loaded." }, 400);
  }

  if (view === "goal") {
    const id = url.searchParams.get("id")?.trim() ?? "";
    if (!isGoalUuid(id)) return json({ ok: false, error: "Goals could not be loaded." }, 400);
    const loaded = await readGoalForMember(access.userId, id);
    if (!loaded.ok) return json({ ok: false, error: "Goals could not be loaded." }, 500);
    if (!loaded.goal || (loaded.goal.status !== "active" && loaded.goal.status !== "paused")) {
      return json({ ok: true, view: "goal", goal: null });
    }
    const cards = await cardsFor(access.userId, [loaded.goal]);
    if (!cards) return json({ ok: false, error: "Goals could not be loaded." }, 500);
    return json({ ok: true, view: "goal", goal: cards[0] ?? null });
  }

  if (view === "active") {
    const [active, cap] = await Promise.all([readActiveGoals(access.userId), readCoachedGoalCap()]);
    if (!active.ok) return json({ ok: false, error: "Goals could not be loaded." }, 500);
    const cards = await cardsFor(access.userId, active.goals);
    if (!cards) return json({ ok: false, error: "Goals could not be loaded." }, 500);
    return json({
      ok: true,
      view: "active",
      cap: cap.ok && Number.isInteger(cap.cap) && cap.cap > 0 ? cap.cap : null,
      goals: cards,
    });
  }

  const createdAt = url.searchParams.get("createdAt")?.trim() ?? "";
  const id = url.searchParams.get("id")?.trim() ?? "";
  if ((createdAt || id) && (!createdAt || !id || !isGoalUuid(id) || !isPreservedGoalTimestamp(createdAt))) {
    return json({ ok: false, error: "Goals could not be loaded." }, 400);
  }
  const page = await readSavedAndHistoricalGoals({
    clerkUserId: access.userId,
    pageSize: MANAGEMENT_OTHER_GOAL_PAGE_SIZE,
    savedForLaterOnly: true,
    cursor: createdAt && id ? { createdAt, id } : null,
  });
  if (!page.ok) return json({ ok: false, error: "Goals could not be loaded." }, 500);
  const cards = await cardsFor(access.userId, page.goals);
  if (!cards) return json({ ok: false, error: "Goals could not be loaded." }, 500);
  return json({
    ok: true,
    view: "paused",
    goals: cards,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  });
}

export async function POST(req: Request) {
  const access = await authorize();
  if ("response" in access) return access.response;
  const userId = access.userId;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || Array.isArray(body)) {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }
  if (CALLER_IDENTITY_KEYS.some((key) => Object.prototype.hasOwnProperty.call(body, key))) {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }

  const operation = text(body.operation);
  const requestId = text(body.requestId).trim();
  if (!isGoalUuid(requestId)) {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }

  const behaviorStatement = text(body.behaviorStatement);
  const titleProvided = typeof body.title === "string";
  const title = titleProvided ? text(body.title) : titleFromActionGoal(behaviorStatement);
  const cadence = requestedCadence(body.cadence);
  if (cadence === "invalid") {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }

  const purpose = readExplicitPurpose(body);
  const roster = readReviewedRoster(body);
  if (purpose.state === "invalid" || roster.state === "invalid") {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }
  if (purpose.state !== "omit" && !PURPOSE_OPERATIONS.has(operation)) {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }
  if (roster.state !== "omit" && !ROSTER_OPERATIONS.has(operation)) {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }
  if (ROSTER_OPERATIONS.has(operation) && roster.state !== "roster") {
    return json({ ok: false, error: "Choose which Main Goal to move." }, 400);
  }
  if (
    (behaviorStatement && isUnsafeSmsGoalCandidateText(behaviorStatement)) ||
    (titleProvided && title && isUnsafeSmsGoalCandidateText(title)) ||
    (purpose.state === "write" &&
      purpose.purpose.posture === "established" &&
      isUnsafeSmsGoalCandidateText(purpose.purpose.text))
  ) {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }

  const purposeWrite: PurposeWrite | undefined = purpose.state === "write" ? purpose.purpose : undefined;
  const reviewedRoster = roster.state === "roster" ? roster.items : undefined;

  let input: GoalOperationInput;
  if (operation === "create_active" || operation === "create_saved") {
    input = {
      kind: operation,
      clerkUserId: userId,
      requestId,
      behaviorStatement,
      title,
      ...(cadence ? { cadenceKind: cadence } : {}),
      ...(purposeWrite ? { purpose: purposeWrite } : {}),
    };
  } else if (operation === "refine") {
    const commitmentId = text(body.commitmentId).trim();
    const expectedUpdatedAt = text(body.expectedUpdatedAt);
    if (!isGoalUuid(commitmentId) || !isPreservedGoalTimestamp(expectedUpdatedAt)) {
      return json({ ok: false, error: "That goal could not be saved." }, 400);
    }
    const refineVersion = await releaseObsoleteBlockerWindowForRefine({
      clerkUserId: userId,
      commitmentId,
      expectedUpdatedAt,
    });
    input = {
      kind: "refine",
      clerkUserId: userId,
      requestId,
      commitmentId,
      expectedUpdatedAt: refineVersion,
      behaviorStatement,
      ...(titleProvided ? { title } : {}),
      ...(cadence ? { cadenceKind: cadence } : {}),
      ...(purposeWrite ? { purpose: purposeWrite } : {}),
    };
  } else if (
    operation === "pause" ||
    operation === "complete" ||
    operation === "reactivate" ||
    operation === "soft_delete"
  ) {
    const commitmentId = text(body.commitmentId).trim();
    const expectedUpdatedAt = text(body.expectedUpdatedAt);
    if (!isGoalUuid(commitmentId) || !isPreservedGoalTimestamp(expectedUpdatedAt)) {
      return json({ ok: false, error: "That goal could not be saved." }, 400);
    }
    input = { kind: operation, clerkUserId: userId, requestId, commitmentId, expectedUpdatedAt };
  } else if (operation === "replace_with_new") {
    const outgoingCommitmentId = text(body.outgoingCommitmentId).trim();
    const expectedUpdatedAt = text(body.outgoingExpectedUpdatedAt);
    if (
      !isGoalUuid(outgoingCommitmentId) ||
      !isPreservedGoalTimestamp(expectedUpdatedAt) ||
      !reviewedRoster ||
      !rosterMatchesOutgoing(reviewedRoster, outgoingCommitmentId, expectedUpdatedAt)
    ) {
      return json({ ok: false, error: "Choose which Main Goal to move." }, 400);
    }
    input = {
      kind: "replace_with_new",
      clerkUserId: userId,
      requestId,
      behaviorStatement,
      title,
      outgoingCommitmentId,
      expectedUpdatedAt,
      expectedActiveRoster: reviewedRoster,
      ...(cadence ? { cadenceKind: cadence } : {}),
      ...(purposeWrite ? { purpose: purposeWrite } : {}),
    };
  } else if (operation === "replace_with_existing") {
    const outgoingCommitmentId = text(body.outgoingCommitmentId).trim();
    const expectedUpdatedAt = text(body.outgoingExpectedUpdatedAt);
    const incomingCommitmentId = text(body.incomingCommitmentId).trim();
    const incomingExpectedUpdatedAt = text(body.incomingExpectedUpdatedAt);
    const incomingIsReviewed = reviewedRoster?.some(
      (item) => item.id.toLowerCase() === incomingCommitmentId.toLowerCase()
    );
    if (
      !isGoalUuid(outgoingCommitmentId) ||
      !isGoalUuid(incomingCommitmentId) ||
      !isPreservedGoalTimestamp(expectedUpdatedAt) ||
      !isPreservedGoalTimestamp(incomingExpectedUpdatedAt) ||
      outgoingCommitmentId.toLowerCase() === incomingCommitmentId.toLowerCase() ||
      !reviewedRoster ||
      incomingIsReviewed ||
      !rosterMatchesOutgoing(reviewedRoster, outgoingCommitmentId, expectedUpdatedAt)
    ) {
      return json({ ok: false, error: "Choose which Main Goal to move." }, 400);
    }
    input = {
      kind: "replace_with_existing",
      clerkUserId: userId,
      requestId,
      outgoingCommitmentId,
      expectedUpdatedAt,
      incomingCommitmentId,
      incomingExpectedUpdatedAt,
      expectedActiveRoster: reviewedRoster,
    };
  } else {
    return json({ ok: false, error: "That goal could not be saved." }, 400);
  }

  const result = await runGoalOperation(input);
  if (result.status === "rejected") {
    const mapped = rejection(result.outcome);
    return json({ ok: false, error: mapped.error, code: mapped.code }, 409);
  }
  if (succeeded(result)) {
    return json({ ok: true, updatedAt: savedUpdatedAt(result) });
  }
  // A receipt exists, but the goal's later lifecycle no longer matches the original create.
  // That is not evidence the creation never happened, and it must not authorize a new goal.
  if (creationWasRecorded(operation, result)) {
    return json({
      ok: false,
      code: "recorded",
      error: "That goal was already saved. Review your goals before trying again.",
    });
  }
  return json({ ok: false, error: "That goal could not be saved.", code: "not_saved" }, 409);
}

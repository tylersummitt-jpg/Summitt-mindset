import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { isUnsafeSmsGoalCandidateText } from "@/lib/sms-inbound-safety";
import { releaseObsoleteBlockerWindowForRefine } from "@/lib/v2-commitment";
import {
  goalOperationRecordAccepted,
  runGoalOperation,
  type GoalOperationInput,
  type GoalOperationResult,
  type RejectedGoalOutcome,
} from "@/lib/v2-goal-operations";

export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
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
    default:
      return { error: "That goal could not be saved.", code: "rejected" };
  }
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

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Please sign in again." }, { status: 401 });
  }
  const entitlement = await readSessionMembershipEntitlement(userId);
  if (entitlement.status === "lookup_failed") {
    return NextResponse.json(
      { ok: false, error: "We couldn't confirm membership. Please try again." },
      { status: 503 }
    );
  }
  if (entitlement.status !== "entitled") {
    return NextResponse.json(
      { ok: false, error: "An active membership is required." },
      { status: 403 }
    );
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) {
    return NextResponse.json({ ok: false, error: "That goal could not be saved." }, { status: 400 });
  }

  const operation = text(body.operation);
  const requestId = text(body.requestId).trim();
  if (!UUID_RE.test(requestId)) {
    return NextResponse.json({ ok: false, error: "That goal could not be saved." }, { status: 400 });
  }

  const behaviorStatement = text(body.behaviorStatement);
  const title = text(body.title);
  const cadence = requestedCadence(body.cadence);
  if (cadence === "invalid") {
    return NextResponse.json({ ok: false, error: "That goal could not be saved." }, { status: 400 });
  }
  if (
    (behaviorStatement && isUnsafeSmsGoalCandidateText(behaviorStatement)) ||
    (title && isUnsafeSmsGoalCandidateText(title))
  ) {
    return NextResponse.json({ ok: false, error: "That goal could not be saved." }, { status: 400 });
  }

  let input: GoalOperationInput;
  if (operation === "create_active") {
    input = {
      kind: "create_active",
      clerkUserId: userId,
      requestId,
      behaviorStatement,
      title,
      ...(cadence ? { cadenceKind: cadence } : {}),
    };
  } else if (operation === "create_saved") {
    input = {
      kind: "create_saved",
      clerkUserId: userId,
      requestId,
      behaviorStatement,
      title,
      ...(cadence ? { cadenceKind: cadence } : {}),
    };
  } else if (operation === "refine") {
    const commitmentId = text(body.commitmentId).trim();
    const expectedUpdatedAt = text(body.expectedUpdatedAt);
    if (!UUID_RE.test(commitmentId) || !expectedUpdatedAt) {
      return NextResponse.json({ ok: false, error: "That goal could not be saved." }, { status: 400 });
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
      ...(typeof body.title === "string" ? { title } : {}),
      ...(cadence ? { cadenceKind: cadence } : {}),
    };
  } else if (
    operation === "pause" ||
    operation === "complete" ||
    operation === "reactivate" ||
    operation === "soft_delete"
  ) {
    const commitmentId = text(body.commitmentId).trim();
    const expectedUpdatedAt = text(body.expectedUpdatedAt);
    if (!UUID_RE.test(commitmentId) || !expectedUpdatedAt) {
      return NextResponse.json({ ok: false, error: "That goal could not be saved." }, { status: 400 });
    }
    input = { kind: operation, clerkUserId: userId, requestId, commitmentId, expectedUpdatedAt };
  } else if (operation === "replace_with_new") {
    const outgoingCommitmentId = text(body.outgoingCommitmentId).trim();
    const expectedUpdatedAt = text(body.outgoingExpectedUpdatedAt);
    if (!UUID_RE.test(outgoingCommitmentId) || !expectedUpdatedAt) {
      return NextResponse.json({ ok: false, error: "Choose which goal to pause." }, { status: 400 });
    }
    input = {
      kind: "replace_with_new",
      clerkUserId: userId,
      requestId,
      behaviorStatement,
      title,
      outgoingCommitmentId,
      expectedUpdatedAt,
      ...(cadence ? { cadenceKind: cadence } : {}),
    };
  } else if (operation === "replace_with_existing") {
    const outgoingCommitmentId = text(body.outgoingCommitmentId).trim();
    const expectedUpdatedAt = text(body.outgoingExpectedUpdatedAt);
    const incomingCommitmentId = text(body.incomingCommitmentId).trim();
    const incomingExpectedUpdatedAt = text(body.incomingExpectedUpdatedAt);
    if (
      !UUID_RE.test(outgoingCommitmentId) ||
      !UUID_RE.test(incomingCommitmentId) ||
      !expectedUpdatedAt ||
      !incomingExpectedUpdatedAt
    ) {
      return NextResponse.json({ ok: false, error: "Choose which goal to pause." }, { status: 400 });
    }
    input = {
      kind: "replace_with_existing",
      clerkUserId: userId,
      requestId,
      outgoingCommitmentId,
      expectedUpdatedAt,
      incomingCommitmentId,
      incomingExpectedUpdatedAt,
    };
  } else {
    return NextResponse.json({ ok: false, error: "That goal could not be saved." }, { status: 400 });
  }

  const result = await runGoalOperation(input);
  if (result.status === "rejected") {
    const mapped = rejection(result.outcome);
    return NextResponse.json({ ok: false, error: mapped.error, code: mapped.code }, { status: 409 });
  }
  if (!succeeded(result)) {
    return NextResponse.json(
      { ok: false, error: "That goal could not be saved.", code: "not_saved" },
      { status: 409 }
    );
  }
  return NextResponse.json({ ok: true });
}

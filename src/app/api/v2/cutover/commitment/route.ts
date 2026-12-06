import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { supabaseServer } from "@/lib/supabase-server";
import {
  isSummittSubscribedFromClerkMetadata,
  isUserFullyOnV2AccountabilityPath,
} from "@/lib/v2-cutover-gates";
import {
  normalizeIntakeWhitespace,
  validateBehaviorStatementIntake,
  validateCommitmentTitleIntake,
  validateSuccessCriteriaIntake,
} from "@/lib/v2-commitment-intake-validation";

export const dynamic = "force-dynamic";

function parseBody(body: Record<string, unknown>): {
  title: string;
  behavior: string;
  success: string | null;
} | { error: string } {
  const titleRaw =
    typeof body?.commitment_title === "string"
      ? body.commitment_title.trim()
      : typeof body?.title === "string"
        ? body.title.trim()
        : "";
  const behaviorRaw =
    typeof body?.behavior_statement === "string" ? body.behavior_statement.trim() : "";
  const successRaw = body?.success_criteria;
  const success =
    typeof successRaw === "string" && successRaw.trim().length > 0
      ? normalizeIntakeWhitespace(successRaw)
      : null;

  const titleErr = validateCommitmentTitleIntake(titleRaw);
  if (titleErr) return { error: titleErr };

  const behaviorErr = validateBehaviorStatementIntake(behaviorRaw);
  if (behaviorErr) return { error: behaviorErr };

  const successErr = validateSuccessCriteriaIntake(success);
  if (successErr) return { error: successErr };

  return {
    title: normalizeIntakeWhitespace(titleRaw),
    behavior: normalizeIntakeWhitespace(behaviorRaw),
    success,
  };
}

/**
 * POST /api/v2/cutover/commitment
 * Legacy cutover: onboarded + subscribed users who are not fully on V2 can set/repair commitment.
 */
export async function POST(req: Request) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    const md = (await getClerkPublicMetadata(userId)) as Record<string, unknown> | null;

    if (md?.onboardingCompleted !== true) {
      return NextResponse.json({ ok: false, error: "onboarding_not_completed" }, { status: 403 });
    }

    if (!isSummittSubscribedFromClerkMetadata(md)) {
      return NextResponse.json({ ok: false, error: "not_subscribed" }, { status: 403 });
    }

    if (await isUserFullyOnV2AccountabilityPath(userId)) {
      return NextResponse.json({ ok: false, error: "already_fully_on_v2" }, { status: 409 });
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
    }

    const parsed = parseBody(body);
    if ("error" in parsed) {
      return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
    }

    const { title, behavior, success } = parsed;

    const { data, error } = await supabaseServer.rpc("v2_write_initial_cutover_goal", {
      p_operation: "cutover_establish",
      p_clerk_user_id: userId,
      p_title: title,
      p_behavior_statement: behavior,
      p_success_criteria: success,
    });

    if (error) {
      console.error("[v2/cutover/commitment] initial goal write failed", error);
      return NextResponse.json({ ok: false, error: "Failed to create commitment" }, { status: 500 });
    }

    const row = (Array.isArray(data) ? data[0] : data) as
      | { outcome?: string; commitment_id?: string | null }
      | null;
    const outcome = typeof row?.outcome === "string" ? row.outcome : "";
    const commitmentId =
      typeof row?.commitment_id === "string" && row.commitment_id.length > 0
        ? row.commitment_id
        : "";

    if ((outcome === "inserted" || outcome === "repaired") && commitmentId) {
      return NextResponse.json({ ok: true, commitmentId });
    }

    if (outcome === "already_active") {
      return NextResponse.json({ ok: false, error: "already_fully_on_v2" }, { status: 409 });
    }

    if (outcome === "ambiguous_active") {
      return NextResponse.json({ ok: false, error: "ambiguous_active_goals" }, { status: 409 });
    }

    if (outcome === "account_deletion_blocked") {
      return NextResponse.json({ ok: false, error: "account_deletion_blocked" }, { status: 409 });
    }

    if (outcome === "invalid_input") {
      return NextResponse.json({ ok: false, error: "Invalid commitment" }, { status: 400 });
    }

    console.error("[v2/cutover/commitment] unexpected initial goal outcome", outcome);
    return NextResponse.json({ ok: false, error: "Failed to create commitment" }, { status: 500 });
  } catch (err) {
    console.error("[v2/cutover/commitment]", err);
    return NextResponse.json({ ok: false, error: "Server error" }, { status: 500 });
  }
}

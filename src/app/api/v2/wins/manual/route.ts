import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { resolveUserTimezone } from "@/lib/timezone";
import { readGoalForMember } from "@/lib/v2-goal-operations";
import { parseManualWinKind, persistManualV2Win } from "@/lib/v2-win-manual-persist";

export const dynamic = "force-dynamic";

const UI_SESSION = "Your session expired. Please sign in again.";
const UI_GENERIC = "We couldn’t save this Victory. Please try again.";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function POST(req: Request) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ ok: false, error: UI_SESSION }, { status: 401 });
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

    const user = await currentUser();
    const md = (user?.publicMetadata || {}) as Record<string, unknown>;
    const timeZone = resolveUserTimezone(md?.timezone);

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

    if (body.commitment_id != null || body.commitmentId != null) {
      return NextResponse.json({ ok: false, error: "Invalid request." }, { status: 400 });
    }

    const winKind = parseManualWinKind(body.win_kind !== undefined ? body.win_kind : body.winKind);
    if (!winKind) {
      return NextResponse.json(
        { ok: false, error: "Choose Goal Win or Proud Moment.", code: "validation" },
        { status: 400 }
      );
    }

    let commitmentId: string | null = null;
    if (winKind === "goal_win") {
      const goalId =
        typeof body.goal_id === "string"
          ? body.goal_id.trim()
          : typeof body.goalId === "string"
            ? body.goalId.trim()
            : "";
      if (!UUID_RE.test(goalId)) {
        return NextResponse.json(
          { ok: false, error: "Choose the goal this win belongs to.", code: "validation" },
          { status: 400 }
        );
      }
      const owned = await readGoalForMember(userId, goalId);
      if (!owned.ok) {
        return NextResponse.json({ ok: false, error: UI_GENERIC }, { status: 500 });
      }
      if (!owned.goal) {
        return NextResponse.json(
          { ok: false, error: "That goal is no longer available.", code: "validation" },
          { status: 404 }
        );
      }
      commitmentId = owned.goal.id;
    }

    const result = await persistManualV2Win({
      clerkUserId: userId,
      clientRequestId:
        typeof body.client_request_id === "string"
          ? body.client_request_id
          : typeof body.clientRequestId === "string"
            ? body.clientRequestId
            : "",
      title: typeof body.title === "string" ? body.title : "",
      details:
        typeof body.details === "string" ? body.details : body.details == null ? null : "",
      occurredOn:
        typeof body.occurred_on === "string"
          ? body.occurred_on
          : typeof body.occurredOn === "string"
            ? body.occurredOn
            : "",
      timeZone,
      winKind,
      commitmentId,
    });

    if (!result.ok) {
      const status =
        result.code === "unauthorized"
          ? 401
          : result.code === "unsafe_content" || result.code === "future_date" || result.code === "validation"
            ? 400
            : result.code === "season_not_found"
              ? 404
              : 500;
      return NextResponse.json({ ok: false, error: result.error, code: result.code }, { status });
    }

    return NextResponse.json({
      ok: true,
      status: result.status,
      win_id: result.id,
      idempotency_key: result.idempotency_key,
      redirect_to: "/dashboard/victory-room",
    });
  } catch (e) {
    console.warn("[api/v2/wins/manual]", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ ok: false, error: UI_GENERIC }, { status: 500 });
  }
}

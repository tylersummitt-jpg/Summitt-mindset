import { NextResponse } from "next/server";

import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";
import { resumePendingFinishSetup } from "@/lib/onboarding-finish-setup-resume";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function adminError(err: unknown) {
  const status =
    err != null && typeof err === "object" && "status" in err && typeof (err as { status: unknown }).status === "number"
      ? (err as { status: number }).status
      : 500;
  const message = err instanceof Error ? err.message : "unknown_error";
  if (message === "UNAUTHORIZED") return NextResponse.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  if (message === "FORBIDDEN") return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  return NextResponse.json({ ok: false, error: "Resume could not be completed." }, { status });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function POST(req: Request) {
  try {
    const session = await requireTylerAdmin();
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
    }
    if (!isPlainObject(body)) {
      return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
    }
    const keys = Object.keys(body);
    if (
      keys.length !== 2 ||
      !keys.includes("clerkUserId") ||
      !keys.includes("expectedOperationId")
    ) {
      return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
    }
    const clerkUserId = body.clerkUserId;
    const expectedOperationId = body.expectedOperationId;
    if (
      typeof clerkUserId !== "string" ||
      !clerkUserId ||
      clerkUserId.trim() !== clerkUserId ||
      clerkUserId.length > 128 ||
      typeof expectedOperationId !== "string" ||
      !uuid.test(expectedOperationId)
    ) {
      return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
    }

    const result = await resumePendingFinishSetup(clerkUserId, expectedOperationId);
    console.info(
      JSON.stringify({
        event: "admin_onboarding_finish_setup_resume",
        operatorId: session.userId,
        targetMemberId: clerkUserId,
        operationId: expectedOperationId,
        status: result.status,
        reason: result.status === "hold" ? result.reason : null,
      }),
    );
    return NextResponse.json({ ok: result.status !== "hold", result });
  } catch (err) {
    return adminError(err);
  }
}

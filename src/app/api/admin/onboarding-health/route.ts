import { NextResponse } from "next/server";

import { loadOnboardingJourney } from "@/lib/admin-onboarding-journey.server";
import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function cursor(url: URL, atKey: string, idKey: string) {
  const at = url.searchParams.get(atKey);
  const id = url.searchParams.get(idKey);
  if (!at && !id) return null;
  if (!at || !id || !uuid.test(id) || !Number.isFinite(Date.parse(at))) return undefined;
  return { at, id };
}

export async function GET(req: Request) {
  try {
    await requireTylerAdmin();
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown_error";
    if (message === "UNAUTHORIZED") {
      return NextResponse.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
    }
    if (message === "FORBIDDEN") {
      return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    }
    return NextResponse.json({ ok: false, error: "Journey could not be read." }, { status: 500 });
  }

  const url = new URL(req.url);
  const clerkUserId = url.searchParams.get("clerkUserId");
  const intentId = url.searchParams.get("intentId");
  if (clerkUserId && (clerkUserId.length > 128 || /\s/.test(clerkUserId))) {
    return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
  }
  if (intentId && !uuid.test(intentId)) {
    return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
  }
  if (!clerkUserId && !intentId) {
    return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
  }

  const diagnosticBefore = cursor(url, "diagnosticBeforeAt", "diagnosticBeforeId");
  const failureBefore = cursor(url, "failureBeforeAt", "failureBeforeId");
  const checkoutBefore = cursor(url, "checkoutBeforeAt", "checkoutBeforeId");
  if (diagnosticBefore === undefined || failureBefore === undefined || checkoutBefore === undefined) {
    return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
  }

  const journey = await loadOnboardingJourney({
    clerkUserId,
    intentId,
    diagnosticBefore,
    failureBefore,
    checkoutBefore,
  });
  if (journey.status !== "ready") {
    return NextResponse.json({ ok: false, error: journey.reason }, { status: 503 });
  }
  return NextResponse.json({ ok: true, journey });
}

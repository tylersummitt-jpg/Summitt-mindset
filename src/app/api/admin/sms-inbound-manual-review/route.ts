import { NextResponse } from "next/server";

import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";
import { listInboundManualReviewJobs } from "@/lib/sms-inbound-manual-review";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function adminErrorResponse(err: unknown) {
  const status =
    err != null &&
    typeof err === "object" &&
    "status" in err &&
    typeof (err as { status: unknown }).status === "number"
      ? (err as { status: number }).status
      : 500;
  const message = err instanceof Error ? err.message : "unknown_error";
  return NextResponse.json({ ok: false, error: message }, { status });
}

export async function GET() {
  try {
    await requireTylerAdmin();
    const listed = await listInboundManualReviewJobs();
    if (!listed.ok) {
      return NextResponse.json({ ok: false, error: listed.error }, { status: 500 });
    }
    return NextResponse.json(
      { ok: true, rows: listed.rows },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("[admin/sms-inbound-manual-review] GET failed", err);
    return adminErrorResponse(err);
  }
}

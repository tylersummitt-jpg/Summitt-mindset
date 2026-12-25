/**
 * Independent widget refresh worker.
 * Not registered in vercel.json. Unauthorized requests do no work.
 */

import { NextResponse } from "next/server";

import { validateCronSecretRequest } from "@/lib/cron-auth";
import { runWidgetRefreshWorker } from "@/lib/widget-refresh-worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(req: Request) {
  if (!validateCronSecretRequest(req)) {
    return NextResponse.json({ ok: false }, { status: 401, headers: NO_STORE_HEADERS });
  }

  try {
    const result = await runWidgetRefreshWorker();
    return NextResponse.json(
      {
        ok: result.ok,
        status: result.status,
        detectorPages: result.detectorPages,
        deletionRemoved: result.deletionRemoved,
        claimed: result.claimed,
        submitted: result.submitted,
        accepted: result.accepted,
        releasedUnused: result.releasedUnused,
        outcomesRecorded: result.outcomesRecorded,
        deadlineReached: result.deadlineReached,
      },
      { status: result.status === "fatal" ? 500 : 200, headers: NO_STORE_HEADERS }
    );
  } catch {
    console.error("[widget-refresh] worker_failure", { code: "unhandled" });
    return NextResponse.json(
      { ok: false, status: "fatal" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

import { NextResponse } from "next/server";

import { validateCronSecretRequest } from "@/lib/cron-auth";
import { generationCapacityLog } from "@/lib/operational-capacity";
import { TTO_GENERATE_ALL_CHUNK_USER_CAP } from "@/lib/tyler-text-overview-generate-all";
import { runAutomaticScheduledGeneration } from "@/lib/tto-scheduled-generate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Scheduled proactive generation.
 * Evening 5:00–9:59 AM America/New_York. Morning 4:00–8:59 PM America/New_York.
 * The five-minute schedule resumes unfinished work. It does not send SMS.
 */
export async function GET(req: Request) {
  if (!validateCronSecretRequest(req)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const started = Date.now();
  const result = await runAutomaticScheduledGeneration();
  const reconsideration = result.body.reconsideration as { considered?: number } | undefined;
  console.info(
    JSON.stringify(
      generationCapacityLog({
        active: result.body.active === true,
        reconsiderationConsidered: typeof reconsideration?.considered === "number" ? reconsideration.considered : null,
        processedThisInvocation: typeof result.body.processed_this_invocation === "number" ? result.body.processed_this_invocation : null,
        remaining: typeof result.body.remaining === "number" ? result.body.remaining : null,
        failed: typeof result.body.failed === "number" ? result.body.failed : null,
        relevantMemberCount: typeof result.body.relevant_member_count === "number" ? result.body.relevant_member_count : null,
        generationSlotCap: TTO_GENERATE_ALL_CHUNK_USER_CAP,
        durationMs: Date.now() - started,
      })
    )
  );
  return NextResponse.json(result.body, { status: result.status });
}

import { NextResponse } from "next/server";

import { validateCronSecretRequest } from "@/lib/cron-auth";
import { runUnfinishedSetupReminderPass } from "@/lib/onboarding-unfinished-setup-reminder.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  if (!validateCronSecretRequest(req)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const startedAtMs = Date.now();
  const result = await runUnfinishedSetupReminderPass({ startedAtMs });
  console.info(
    JSON.stringify({
      event: "unfinished_setup_reminder",
      examined: result.examined,
      claimed: result.claimed,
      accepted: result.accepted,
      failed: result.failed,
      skipped: result.skipped,
      uncertain: result.uncertain,
      stoppedForBudget: result.stoppedForBudget,
      durationMs: Date.now() - startedAtMs,
    })
  );
  return NextResponse.json(result);
}

export async function POST(req: Request) {
  return GET(req);
}

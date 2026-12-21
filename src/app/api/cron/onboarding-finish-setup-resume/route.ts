import { NextResponse } from "next/server";

import { validateCronSecretRequest } from "@/lib/cron-auth";
import { runFinishSetupRecoveryPass } from "@/lib/onboarding-finish-setup-recovery.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: Request) {
  if (!validateCronSecretRequest(req)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const startedAtMs = Date.now();
  const result = await runFinishSetupRecoveryPass({ startedAtMs });
  console.info(
    JSON.stringify({
      event: "onboarding_finish_setup_recovery",
      examined: result.examined,
      attempted: result.attempted,
      succeeded: result.succeeded,
      held: result.held,
      temporary: result.temporary,
      skipped: result.skipped,
      stoppedForProvider: result.stoppedForProvider,
      stoppedForBudget: result.stoppedForBudget,
      durationMs: Date.now() - startedAtMs,
    }),
  );
  return NextResponse.json(result, { status: result.ok ? 200 : 503 });
}

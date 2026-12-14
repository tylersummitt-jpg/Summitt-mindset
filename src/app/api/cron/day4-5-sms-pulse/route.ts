import { NextResponse } from "next/server";
import { validateCronSecretRequest } from "@/lib/cron-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Day 4–5 SMS pulse is retired.
 * This route does not scan members, mint collection tokens, write feedback, or send SMS.
 * Historical feedback rows are left in place.
 */
export async function GET(req: Request) {
  if (!validateCronSecretRequest(req)) {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    ok: true,
    disabled: true,
    reason: "day4_5_sms_pulse_retired",
  });
}

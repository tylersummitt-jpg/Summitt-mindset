import { NextResponse } from "next/server";

export const runtime = "nodejs";

/** Retired. Does not write Clerk feedbackState. Ask Pat still uses /api/feedback. */
export async function POST() {
  return NextResponse.json({ ok: false, reason: "retired" }, { status: 410 });
}

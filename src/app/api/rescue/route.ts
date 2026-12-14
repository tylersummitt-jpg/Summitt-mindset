import { NextResponse } from "next/server";

export const runtime = "nodejs";

/**
 * Retired collection link. Does not verify a token, write feedback, or change Clerk.
 */
export async function POST() {
  return NextResponse.json({ ok: true, saved: false, reason: "retired" });
}

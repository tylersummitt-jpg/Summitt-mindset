import { NextResponse } from "next/server";

export const runtime = "nodejs";

/** Retired. Does not read feedback or mint a prompt. */
export async function GET() {
  return NextResponse.json({ ok: false, canPrompt: false, reason: "retired" });
}

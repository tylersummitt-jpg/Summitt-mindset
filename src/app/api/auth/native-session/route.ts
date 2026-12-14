import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { nativeSessionUserId } from "@/lib/native-app/native-session-identity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function body(userId: string | null, failed = false, status = 200) {
  return NextResponse.json(
    failed ? { userId: null, failed: true } : { userId },
    { status, headers: { "cache-control": "no-store" } }
  );
}

/**
 * Read-only identity check for the iPhone shell.
 * It does not set cookies, write membership, or choose a destination.
 */
export async function GET() {
  try {
    const { userId } = await auth();
    return body(nativeSessionUserId(userId));
  } catch {
    return body(null, true, 503);
  }
}

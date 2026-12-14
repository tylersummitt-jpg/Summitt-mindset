import { NextResponse } from "next/server";
import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";

export const runtime = "nodejs";

/** Retired. Customer Voice replaced this digest. It does not read or send anything. */
export async function GET() {
  try {
    await requireTylerAdmin();
  } catch (error: unknown) {
    const status = typeof error === "object" && error && "status" in error ? Number((error as { status?: number }).status) : 401;
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: status || 401 });
  }
  return NextResponse.json({ ok: false, reason: "retired" }, { status: 410 });
}

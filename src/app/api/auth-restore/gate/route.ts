import { NextResponse } from "next/server";
import {
  AUTH_RESTORE_GATE_SIG_HEADER,
  AUTH_RESTORE_GATE_TS_HEADER,
  parseAuthRestoreGateBody,
  verifyAuthRestoreGateBody,
} from "@/lib/auth-restore-diagnostic";
import { noteAuthRestoreProtectedRejection } from "@/lib/auth-restore-diagnostic.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_CHARS = 600;

function acceptedCaller(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site === "cross-site" || site === "same-site") return false;
  return true;
}

function gateSigningKey(): string | null {
  const key = process.env.CLERK_SECRET_KEY;
  return typeof key === "string" && key.length >= 16 ? key : null;
}

/**
 * Stores the protected-request Clerk reason captured by middleware.
 * Always 204. Never throws. It does not set a cookie, accept an account id, or grant access.
 * An unsigned, stale, or altered body is discarded before any database write.
 */
export async function POST(req: Request) {
  if (!acceptedCaller(req)) return new NextResponse(null, { status: 204 });
  let raw = "";
  try {
    raw = await req.text();
  } catch {
    return new NextResponse(null, { status: 204 });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_CHARS) return new NextResponse(null, { status: 204 });
  let authorized = false;
  try {
    authorized = await verifyAuthRestoreGateBody(
      raw,
      req.headers.get(AUTH_RESTORE_GATE_TS_HEADER),
      req.headers.get(AUTH_RESTORE_GATE_SIG_HEADER),
      Date.now(),
      gateSigningKey()
    );
  } catch {
    authorized = false;
  }
  if (!authorized) return new NextResponse(null, { status: 204 });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new NextResponse(null, { status: 204 });
  }
  const body = parseAuthRestoreGateBody(parsed);
  if (!body) return new NextResponse(null, { status: 204 });
  try {
    await noteAuthRestoreProtectedRejection(body);
  } catch {
    // The redirect has already been sent. A diagnostic miss stays invisible.
  }
  return new NextResponse(null, { status: 204 });
}

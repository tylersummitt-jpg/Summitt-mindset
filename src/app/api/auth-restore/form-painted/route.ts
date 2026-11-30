import { NextResponse } from "next/server";
import {
  AUTH_RESTORE_PROMPT_COOKIE,
  AUTH_RESTORE_TRACE_COOKIE,
  validAuthTrace,
} from "@/lib/auth-restore-diagnostic";
import { noteAuthRestoreFormPainted } from "@/lib/auth-restore-diagnostic.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_CHARS = 200;
const TRACE_MAX_AGE = 60 * 60 * 24;

function sameOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site === "same-origin") return true;
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

function cookieOptions(maxAge: number) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    maxAge,
  };
}

async function readTrace(req: Request): Promise<string | null> {
  let raw = "";
  try {
    raw = await req.text();
  } catch {
    return null;
  }
  if (raw.length === 0 || raw.length > MAX_BODY_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || !("traceId" in record)) return null;
  return validAuthTrace(typeof record.traceId === "string" ? record.traceId : null);
}

/**
 * Confirms the sign-in form painted and sets the opaque trace cookie.
 * Always 204. It does not accept an account id or grant access.
 * The entry itself is written before this route runs.
 */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return new NextResponse(null, { status: 204 });
  const traceId = await readTrace(req);
  if (!traceId) return new NextResponse(null, { status: 204 });
  try {
    await noteAuthRestoreFormPainted(traceId);
  } catch {
    // The form is already on screen. A diagnostic failure stays invisible.
  }
  const response = new NextResponse(null, { status: 204 });
  response.cookies.set(AUTH_RESTORE_TRACE_COOKIE, traceId, cookieOptions(TRACE_MAX_AGE));
  response.cookies.set(AUTH_RESTORE_PROMPT_COOKIE, "1", cookieOptions(TRACE_MAX_AGE));
  return response;
}

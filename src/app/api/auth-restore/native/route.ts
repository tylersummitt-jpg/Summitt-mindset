import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { AUTH_RESTORE_TRACE_COOKIE, validAuthTrace } from "@/lib/auth-restore-diagnostic";
import { parseAuthRestoreNativeReport } from "@/lib/auth-restore-native";
import { noteAuthRestoreNative } from "@/lib/auth-restore-diagnostic.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_CHARS = 4000;

function acceptedCaller(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

function noContent(): NextResponse {
  return new NextResponse(null, { status: 204 });
}

function acknowledgement(stored: boolean): NextResponse {
  return NextResponse.json(
    stored ? { stored: true } : { stored: false, retry: true },
    { status: 200, headers: { "cache-control": "no-store" } }
  );
}

/**
 * Stores an app report for a trace that already has a sign-in observation.
 * A stored report returns a small acknowledgement. A rejected report returns 204.
 * It does not accept an account id, set a cookie, or grant access.
 */
export async function POST(req: Request) {
  if (!acceptedCaller(req)) return noContent();
  let raw = "";
  try {
    raw = await req.text();
  } catch {
    return noContent();
  }
  if (raw.length === 0 || raw.length > MAX_BODY_CHARS) return noContent();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return noContent();
  }
  const report = parseAuthRestoreNativeReport(parsed);
  if (!report) return noContent();
  try {
    const jar = await cookies();
    const cookieTrace = validAuthTrace(jar.get(AUTH_RESTORE_TRACE_COOKIE)?.value);
    if (cookieTrace && cookieTrace !== report.traceId) return noContent();
    const stored = await noteAuthRestoreNative(report.traceId, report);
    return acknowledgement(stored);
  } catch {
    return acknowledgement(false);
  }
}

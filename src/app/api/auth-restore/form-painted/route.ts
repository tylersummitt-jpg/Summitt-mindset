import { NextResponse } from "next/server";
import { noteAuthRestoreFormPainted } from "@/lib/auth-restore-diagnostic.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_CHARS = 200;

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

/**
 * Unauthenticated paint confirmation for /app/sign-in.
 * Always 204. It does not read a Clerk session, accept an account id,
 * or grant access. A rejected call is indistinguishable from a stored one.
 */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return new NextResponse(null, { status: 204 });
  let raw = "";
  try {
    raw = await req.text();
  } catch {
    return new NextResponse(null, { status: 204 });
  }
  if (raw.length > MAX_BODY_CHARS) return new NextResponse(null, { status: 204 });
  let parsed: unknown = null;
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return new NextResponse(null, { status: 204 });
    }
  }
  if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed) || parsed === null)) {
    return new NextResponse(null, { status: 204 });
  }
  if (parsed && Object.keys(parsed).length > 0) return new NextResponse(null, { status: 204 });
  try {
    await noteAuthRestoreFormPainted();
  } catch {
    // The form is already on screen. A diagnostic failure stays invisible.
  }
  return new NextResponse(null, { status: 204 });
}

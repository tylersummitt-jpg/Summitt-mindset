import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";
import {
  discoverWidgetInstallationRevision,
  parseWidgetInstallationRequest,
  registerWidgetInstallation,
  unregisterWidgetInstallation,
  WIDGET_INSTALLATION_MAX_BODY_CHARS,
} from "@/lib/widget-installations";

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function failureStatus(reason: string): number {
  if (reason === "invalid_input" || reason === "invalid_proof") return 400;
  if (reason === "account_deletion_blocked") return 403;
  if (reason === "not_found") return 404;
  if (reason === "stale_revision" || reason === "token_conflict") return 409;
  return 503;
}

export async function POST(req: Request) {
  const { userId, sessionId } = await auth();
  if (!userId || !sessionId) {
    return json({ ok: false, error: "Please sign in again.", reason: "unauthenticated" }, 401);
  }

  const raw = await req.text();
  if (raw.length === 0 || raw.length > WIDGET_INSTALLATION_MAX_BODY_CHARS) {
    return json({ ok: false, error: "That installation request is invalid.", reason: "invalid_input" }, 400);
  }

  let body: unknown = null;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "That installation request is invalid.", reason: "invalid_input" }, 400);
  }

  const parsed = parseWidgetInstallationRequest(body);
  if (!parsed.ok) {
    return json({ ok: false, error: "That installation request is invalid.", reason: "invalid_input" }, 400);
  }

  if (parsed.value.operation === "register") {
    let user: Awaited<ReturnType<typeof currentUser>>;
    try {
      user = await currentUser();
    } catch {
      return json(
        { ok: false, error: "Membership could not be verified. Please try again.", reason: "lookup_failed" },
        503
      );
    }
    if (!user || user.id !== userId) {
      return json(
        { ok: false, error: "Membership could not be verified. Please try again.", reason: "lookup_failed" },
        503
      );
    }
    if (!isSubscribedFromPublicMetadata(user.publicMetadata)) {
      return json(
        { ok: false, error: "An active membership is required.", reason: "membership_denied" },
        403
      );
    }
  }

  const result =
    parsed.value.operation === "discover"
      ? await discoverWidgetInstallationRevision({ request: parsed.value })
      : parsed.value.operation === "unregister"
        ? await unregisterWidgetInstallation({
            clerkUserId: userId,
            clerkSessionId: sessionId,
            request: parsed.value,
          })
        : await registerWidgetInstallation({
            clerkUserId: userId,
            clerkSessionId: sessionId,
            request: parsed.value,
          });

  if (!result.ok) {
    return json(
      {
        ok: false,
        error: "That installation could not be updated.",
        reason: result.reason,
        registrationRevision: result.registrationRevision,
      },
      failureStatus(result.reason)
    );
  }

  return json({
    ok: true,
    registrationRevision: result.registrationRevision,
    tokenGeneration: result.tokenGeneration,
    registered: result.registered,
    providerBound: result.providerBound,
    idempotent: result.idempotent === true,
  });
}

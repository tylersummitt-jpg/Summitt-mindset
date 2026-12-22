import { auth } from "@clerk/nextjs/server";
import type { OnboardingDiagnosticErrorCode } from "@/lib/onboarding-journey-diagnostics";
import { recordOnboardingApiEvent } from "@/lib/onboarding-journey-diagnostics.server";
import { runFinishSetup, type FinishSetupResult } from "@/lib/onboarding-finish-setup-coordinator";
import { readFinishSetupReceipt } from "@/lib/onboarding-finish-setup-receipt";

const NO_STORE = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
} as const;

const LEGACY_POST_ERROR =
  "This page is out of date. Refresh and check your setup.";

const SUBMIT_KEYS = [
  "kind",
  "renderedMemberId",
  "identityVersionId",
  "identityUpdatedAt",
  "commitmentId",
  "reviewAcknowledgedAt",
  "reviewBinding",
  "phoneNumber",
  "smsDisclosureAccepted",
  "timezone",
] as const;

const RESUME_KEYS = ["kind", "renderedMemberId"] as const;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: NO_STORE });
}

function fail(status: number, code: string, error: string): Response {
  return json(status, { ok: false, code, error });
}

function note(
  req: Request,
  clerkUserId: string,
  outcome:
    | "request_received"
    | "validation_blocked"
    | "save_failed"
    | "step_advanced"
    | "completion_attempted"
    | "completion_failed",
  errorCode: OnboardingDiagnosticErrorCode = "none"
): void {
  try {
    recordOnboardingApiEvent({
      request: req,
      clerkUserId,
      step: "texts",
      outcome,
      errorCode,
    });
  } catch {
    // Diagnostics must never skip or repeat setup.
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(body: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(body);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(body, key));
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function jsonMediaType(req: Request): boolean {
  const raw = req.headers.get("content-type");
  if (!raw) return false;
  return raw.split(";")[0].trim().toLowerCase() === "application/json";
}

function notePutResult(
  req: Request,
  clerkUserId: string,
  result: FinishSetupResult
): void {
  if (result.status === "verified_enrolled" || result.status === "verified_off") {
    note(req, clerkUserId, "step_advanced");
    return;
  }
  if (result.status === "verified_history") return;
  const reason = result.reason;
  if (
    reason === "prior_verification" ||
    reason === "historical_complete" ||
    reason === "receipt_changed" ||
    reason === "pending_requires_resume"
  ) {
    return;
  }
  if (
    reason === "missing_consent" ||
    reason === "invalid_phone" ||
    reason === "timezone_required"
  ) {
    note(req, clerkUserId, "validation_blocked", "invalid_input");
    return;
  }
  note(req, clerkUserId, "completion_failed", "server");
  if (
    reason === "unauthenticated" ||
    reason === "blocked_due_to_deletion" ||
    reason === "no_grant_found" ||
    reason === "subscription_projection_stale"
  ) {
    note(req, clerkUserId, "save_failed", "forbidden");
    return;
  }
  if (
    reason === "receipt_unreadable" ||
    reason === "clerk_unavailable" ||
    reason === "schedule_unreadable" ||
    reason === "setup_read_failed" ||
    reason === "lookup_failed" ||
    reason === "missing_clerk_user_id" ||
    reason === "stripe_unavailable" ||
    reason === "apple_unavailable" ||
    reason.endsWith("_unconfirmed") ||
    reason.endsWith("_unavailable")
  ) {
    note(req, clerkUserId, "save_failed", "server");
    return;
  }
  note(req, clerkUserId, "save_failed", "conflict");
}

function mapHold(reason: string): Response {
  if (reason === "missing_consent" || reason === "invalid_phone") {
    return fail(400, "invalid_input", "Check your mobile number and consent, then try again.");
  }
  if (reason === "timezone_required") {
    return fail(400, "choose_timezone", "Choose your time zone, then tap Finish Setup again.");
  }
  if (
    reason === "unauthenticated" ||
    reason === "blocked_due_to_deletion" ||
    reason === "no_grant_found" ||
    reason === "subscription_projection_stale"
  ) {
    return fail(403, "forbidden", "This setup cannot continue on this account right now.");
  }
  if (reason === "stale_form" || reason === "stale" || reason === "stale_review") {
    return fail(409, "stale", "This setup form is out of date. Check my setup.");
  }
  if (reason === "pending_requires_resume") {
    return fail(409, "pending_resume", "Setup is already in progress. Resume setup to continue.");
  }
  if (
    reason === "prior_verification" ||
    reason === "historical_complete" ||
    reason === "receipt_changed"
  ) {
    return fail(409, "recheck", "Check my setup to see the current status.");
  }
  if (
    reason === "receipt_unreadable" ||
    reason === "clerk_unavailable" ||
    reason === "schedule_unreadable" ||
    reason === "setup_read_failed" ||
    reason === "lookup_failed" ||
    reason === "missing_clerk_user_id" ||
    reason === "stripe_unavailable" ||
    reason === "apple_unavailable" ||
    reason.endsWith("_unconfirmed") ||
    reason.endsWith("_unavailable")
  ) {
    return fail(503, "unavailable", "Setup could not be confirmed. Check my setup.");
  }
  return fail(409, "conflict", "Setup needs a fresh check. Use Check my setup or contact support.");
}

function mapResult(result: FinishSetupResult): Response {
  if (result.status === "verified_enrolled" || result.status === "verified_off") {
    return json(200, { ok: true, code: "setup_verified" });
  }
  if (result.status === "verified_history") {
    return fail(409, "recheck", "Check my setup to see the current status.");
  }
  return mapHold(result.reason);
}

export async function POST() {
  try {
    const { userId } = await auth();
    if (!userId) {
      return fail(401, "unauthorized", "Sign in to continue.");
    }
    return fail(409, "recheck", LEGACY_POST_ERROR);
  } catch {
    return fail(503, "unavailable", "Setup could not be confirmed. Check my setup.");
  }
}

export async function PUT(req: Request) {
  let userId: string | null = null;
  try {
    const session = await auth();
    userId = session.userId ?? null;
    if (!userId) {
      return fail(401, "unauthorized", "Sign in to continue.");
    }

    note(req, userId, "request_received");

    if (!jsonMediaType(req)) {
      note(req, userId, "validation_blocked", "invalid_input");
      return fail(400, "invalid_input", "Check your setup details and try again.");
    }

    let parsed: unknown;
    try {
      parsed = await req.json();
    } catch {
      note(req, userId, "validation_blocked", "invalid_input");
      return fail(400, "invalid_input", "Check your setup details and try again.");
    }

    if (!isPlainObject(parsed)) {
      note(req, userId, "validation_blocked", "invalid_input");
      return fail(400, "invalid_input", "Check your setup details and try again.");
    }

    const kind = parsed.kind;
    if (kind === "submit") {
      if (!exactKeys(parsed, SUBMIT_KEYS)) {
        note(req, userId, "validation_blocked", "invalid_input");
        return fail(400, "invalid_input", "Check your setup details and try again.");
      }
      if (
        !boundedString(parsed.renderedMemberId, 128) ||
        !boundedString(parsed.identityVersionId, 64) ||
        !boundedString(parsed.identityUpdatedAt, 64) ||
        !boundedString(parsed.commitmentId, 64) ||
        !boundedString(parsed.reviewAcknowledgedAt, 64) ||
        !boundedString(parsed.reviewBinding, 64) ||
        typeof parsed.phoneNumber !== "string" ||
        parsed.phoneNumber.length > 32 ||
        parsed.smsDisclosureAccepted !== true ||
        typeof parsed.timezone !== "string" ||
        parsed.timezone.length > 80
      ) {
        note(req, userId, "validation_blocked", "invalid_input");
        return fail(400, "invalid_input", "Check your mobile number and consent, then try again.");
      }
      if (parsed.renderedMemberId !== userId) {
        note(req, userId, "validation_blocked", "conflict");
        return fail(409, "stale", "This setup form is out of date. Check my setup.");
      }

      note(req, userId, "completion_attempted");
      const result = await runFinishSetup(userId, {
        kind: "submit",
        renderedMemberId: parsed.renderedMemberId,
        identityVersionId: parsed.identityVersionId,
        identityUpdatedAt: parsed.identityUpdatedAt,
        commitmentId: parsed.commitmentId,
        reviewAcknowledgedAt: parsed.reviewAcknowledgedAt,
        reviewBinding: parsed.reviewBinding,
        phoneNumber: parsed.phoneNumber,
        smsDisclosureAccepted: true,
        timezone: parsed.timezone,
      });
      notePutResult(req, userId, result);
      return mapResult(result);
    }

    if (kind === "resume") {
      if (!exactKeys(parsed, RESUME_KEYS) || !boundedString(parsed.renderedMemberId, 128)) {
        note(req, userId, "validation_blocked", "invalid_input");
        return fail(400, "invalid_input", "Check your setup details and try again.");
      }
      if (parsed.renderedMemberId !== userId) {
        note(req, userId, "validation_blocked", "conflict");
        return fail(409, "stale", "This setup form is out of date. Check my setup.");
      }

      const receipt = await readFinishSetupReceipt(userId);
      if (receipt.state === "unreadable") {
        note(req, userId, "save_failed", "server");
        return fail(503, "unavailable", "Setup could not be confirmed. Check my setup.");
      }
      if (receipt.state !== "pending") {
        return fail(409, "recheck", "Check my setup to see the current status.");
      }

      note(req, userId, "completion_attempted");
      const result = await runFinishSetup(userId, {
        kind: "resume",
        renderedMemberId: parsed.renderedMemberId,
        expectedOperationId: receipt.operationId,
      });
      notePutResult(req, userId, result);
      return mapResult(result);
    }

    note(req, userId, "validation_blocked", "invalid_input");
    return fail(400, "invalid_input", "Check your setup details and try again.");
  } catch {
    if (userId) note(req, userId, "save_failed", "server");
    return fail(503, "unavailable", "Setup could not be confirmed. Check my setup.");
  }
}

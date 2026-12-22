import "server-only";

import {
  browserContextNote,
  currentAuthoritativeStateNote,
  diagnosticKind,
  journeyCompletenessNote,
  noSubsequentInteractionNote,
  reminderAdminNote,
  type JourneyCheckoutChoice,
  type JourneyHistoryCursor,
  type JourneyTimelineItem,
  type OnboardingJourneyView,
} from "@/lib/admin-onboarding-journey";
import { supabaseServer } from "@/lib/supabase-server";

const JOURNEY_EVENT_CAP = 80;
const FAILURE_CAP = 20;
const CHECKOUT_CAP = 5;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function validCursor(cursor: JourneyHistoryCursor | null | undefined): JourneyHistoryCursor | null {
  if (!cursor) return null;
  const at = cursor.at.trim();
  const id = cursor.id.trim();
  if (!at || !uuid.test(id) || !Number.isFinite(Date.parse(at))) return null;
  return { at, id };
}

function olderThan(column: string, cursor: JourneyHistoryCursor): string {
  return `${column}.lt.${cursor.at},and(${column}.eq.${cursor.at},id.lt.${cursor.id})`;
}

function pushMilestone(
  items: JourneyTimelineItem[],
  at: string | null,
  label: string,
  detail: string
): void {
  if (!at) return;
  items.push({
    at,
    source: "checkout",
    authority: "database",
    label,
    detail,
    kind: "recorded",
  });
}

function pageCursor(rows: Record<string, unknown>[], atKey: string, cap: number): {
  page: Record<string, unknown>[];
  earlier: JourneyHistoryCursor | null;
} {
  const extra = rows.length > cap;
  const page = extra ? rows.slice(0, cap) : rows;
  const last = page[page.length - 1];
  const at = last ? text(last[atKey]) : null;
  const id = last ? text(last.id) : null;
  return {
    page,
    earlier: extra && at && id ? { at, id } : null,
  };
}

export async function loadOnboardingJourney(args: {
  clerkUserId?: string | null;
  intentId?: string | null;
  diagnosticBefore?: JourneyHistoryCursor | null;
  failureBefore?: JourneyHistoryCursor | null;
  checkoutBefore?: JourneyHistoryCursor | null;
}): Promise<OnboardingJourneyView> {
  const clerkUserId = typeof args.clerkUserId === "string" ? args.clerkUserId.trim() : "";
  const intentId = typeof args.intentId === "string" ? args.intentId.trim() : "";
  if (!clerkUserId && !uuid.test(intentId)) {
    return { status: "unavailable", reason: "invalid_input" };
  }

  const diagnosticBefore = validCursor(args.diagnosticBefore);
  const failureBefore = validCursor(args.failureBefore);
  const checkoutBefore = validCursor(args.checkoutBefore);

  let checkoutQuery = supabaseServer
    .from("checkout_browser_intents")
    .select("id, clerk_user_id, created_at, stripe_trial_confirmed_at")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(CHECKOUT_CAP + 1);
  if (clerkUserId) checkoutQuery = checkoutQuery.eq("clerk_user_id", clerkUserId);
  else checkoutQuery = checkoutQuery.eq("id", intentId);
  if (checkoutBefore) checkoutQuery = checkoutQuery.or(olderThan("created_at", checkoutBefore));

  const checkoutRead = await checkoutQuery;
  if (checkoutRead.error) return { status: "unavailable", reason: "checkout_unreadable" };
  const checkoutRows = (Array.isArray(checkoutRead.data) ? checkoutRead.data : []) as Record<string, unknown>[];
  const checkoutPage = pageCursor(checkoutRows, "created_at", CHECKOUT_CAP);
  const checkouts: JourneyCheckoutChoice[] = checkoutPage.page.map((row) => ({
    intentId: text(row.id) ?? "",
    createdAt: text(row.created_at),
    confirmedAt: text(row.stripe_trial_confirmed_at),
  })).filter((row) => row.intentId);

  const selectedIntentId =
    uuid.test(intentId) ? intentId : checkouts[0]?.intentId ?? "";

  let intent: Record<string, unknown> | null = null;
  if (selectedIntentId) {
    const intentRead = await supabaseServer
      .from("checkout_browser_intents")
      .select(
        "id, clerk_user_id, checkout_initiated_at, stripe_trial_confirmed_at, clerk_user_provisioned_at, return_seen_at, return_unbound_at, activate_retry_at, sign_in_required_at, sign_in_redirected_at, session_started_at, auth_observed_at, hold_released_at, onboarding_reached_at, stripe_subscription_id, start_client_shell, start_device_class, start_browser_family, start_platform_family, start_in_app_host, return_client_shell, return_device_class, return_browser_family, return_platform_family, return_in_app_host, return_context_bound"
      )
      .eq("id", selectedIntentId)
      .maybeSingle();
    if (intentRead.error) return { status: "unavailable", reason: "checkout_unreadable" };
    intent = (intentRead.data ?? null) as Record<string, unknown> | null;
  }

  const intentClerk = text(intent?.clerk_user_id);
  if (clerkUserId && intentClerk && intentClerk !== clerkUserId) {
    return {
      status: "ready",
      clerkUserId,
      intentId: text(intent?.id),
      correlation: "uncertain",
      correlationNote:
        "Checkout and member records could not be safely correlated. The timeline does not combine them.",
      browserNote: "Browser context was not combined.",
      reminderNote: reminderAdminNote(null),
      currentStateNote: currentAuthoritativeStateNote({
        verifiedAt: null,
        acceptedAt: null,
        recoveryOutcome: null,
      }),
      completenessNote: "Checkout and member records could not be safely correlated.",
      items: [],
      checkouts: [],
      earlierDiagnostics: null,
      earlierFailures: null,
      earlierCheckouts: null,
    };
  }

  const items: JourneyTimelineItem[] = [];
  let earlierFailures: JourneyHistoryCursor | null = null;
  if (intent) {
    pushMilestone(items, text(intent.checkout_initiated_at), "Checkout initiated", "Checkout intent recorded.");
    pushMilestone(items, text(intent.stripe_trial_confirmed_at), "Trial confirmed", "Recorded trial confirmation.");
    pushMilestone(items, text(intent.clerk_user_provisioned_at), "Account provisioned", "Clerk account recorded.");
    pushMilestone(items, text(intent.return_seen_at), "Bound return observed", "A bound checkout return was recorded.");
    if (text(intent.return_unbound_at)) {
      items.push({
        at: text(intent.return_unbound_at),
        source: "checkout",
        authority: "database",
        label: "Unbound return signal",
        detail: "A return arrived without an accepted binding. This is not authenticated ownership evidence.",
        kind: "recorded",
      });
    }
    pushMilestone(items, text(intent.activate_retry_at), "Activation attempted", "An activation retry was recorded.");
    pushMilestone(
      items,
      text(intent.sign_in_required_at) ?? text(intent.sign_in_redirected_at),
      "Sign-in required",
      "Sign-in was required or redirected."
    );
    pushMilestone(
      items,
      text(intent.session_started_at) ?? text(intent.auth_observed_at),
      "Authentication or session observed",
      "A session or authentication observation was recorded."
    );
    pushMilestone(items, text(intent.hold_released_at), "Hold release recorded", "Hold release was recorded.");
    pushMilestone(items, text(intent.onboarding_reached_at), "Onboarding arrival", "Onboarding arrival was recorded.");

    let failureQuery = supabaseServer
      .from("checkout_signup_failures")
      .select("id, step, error_code, failed_at")
      .eq("checkout_intent_id", String(intent.id))
      .order("failed_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(FAILURE_CAP + 1);
    if (failureBefore) failureQuery = failureQuery.or(olderThan("failed_at", failureBefore));
    const failures = await failureQuery;
    if (failures.error) return { status: "unavailable", reason: "signup_failures_unreadable" };
    const failurePage = pageCursor(
      (Array.isArray(failures.data) ? failures.data : []) as Record<string, unknown>[],
      "failed_at",
      FAILURE_CAP
    );
    earlierFailures = failurePage.earlier;
    for (const row of failurePage.page) {
      items.push({
        at: text(row.failed_at),
        source: "signup_failure",
        authority: "server",
        label: "Checkout technical failure",
        detail: `${text(row.step) ?? "unknown"} ${text(row.error_code) ?? "unknown"}`,
        kind: "confirmed_technical_error",
      });
    }
  }

  let earlierDiagnostics: JourneyHistoryCursor | null = null;
  let verifiedAt: string | null = null;
  let acceptedAt: string | null = null;
  let recoveryOutcome: string | null = null;
  if (clerkUserId) {
    let diagnosticQuery = supabaseServer
      .from("onboarding_journey_diagnostics")
      .select(
        "id, recorded_at, step, outcome, error_code, source, journey_id, attempt_id, client_shell, device_class, browser_family, platform_family, in_app_host"
      )
      .eq("clerk_user_id", clerkUserId)
      .order("recorded_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(JOURNEY_EVENT_CAP + 1);
    if (diagnosticBefore) diagnosticQuery = diagnosticQuery.or(olderThan("recorded_at", diagnosticBefore));
    const diagnostics = await diagnosticQuery;
    if (diagnostics.error) return { status: "unavailable", reason: "diagnostics_unreadable" };
    const diagnosticPage = pageCursor(
      (Array.isArray(diagnostics.data) ? diagnostics.data : []) as Record<string, unknown>[],
      "recorded_at",
      JOURNEY_EVENT_CAP
    );
    earlierDiagnostics = diagnosticPage.earlier;
    for (const row of diagnosticPage.page) {
      const outcome = text(row.outcome) ?? "unknown";
      const errorCode = text(row.error_code) ?? "none";
      items.push({
        at: text(row.recorded_at),
        source: "diagnostic",
        authority: row.source === "client" ? "client" : "server",
        label: `${text(row.step) ?? "unknown"} ${outcome}`,
        detail: `Error ${errorCode}. Journey ${text(row.journey_id) ?? "unknown"}. Attempt ${text(row.attempt_id) ?? "unknown"}. ${text(row.platform_family) ?? "unknown"}, ${text(row.browser_family) ?? "unknown"}, ${text(row.client_shell) ?? "unknown"}, ${text(row.in_app_host) ?? "unknown"}.`,
        kind: diagnosticKind(outcome, errorCode),
      });
    }

    const receipt = await supabaseServer
      .from("sob_onboarding_finish_acceptance")
      .select("accepted_at, verified_at, last_recovery_outcome, last_recovery_at")
      .eq("clerk_user_id", clerkUserId)
      .maybeSingle();
    if (receipt.error) return { status: "unavailable", reason: "receipt_unreadable" };
    if (receipt.data) {
      const row = receipt.data as Record<string, unknown>;
      acceptedAt = text(row.accepted_at);
      verifiedAt = text(row.verified_at);
      recoveryOutcome = text(row.last_recovery_outcome);
      if (acceptedAt) {
        items.push({
          at: acceptedAt,
          source: "receipt",
          authority: "database",
          label: "Finish Setup acceptance",
          detail: "Acceptance receipt recorded.",
          kind: "recorded",
        });
      }
      if (verifiedAt) {
        items.push({
          at: verifiedAt,
          source: "receipt",
          authority: "database",
          label: "Verified completion",
          detail: "Finish Setup verification recorded.",
          kind: "verified_setup",
        });
      }
      if (recoveryOutcome) {
        items.push({
          at: text(row.last_recovery_at),
          source: "receipt",
          authority: "server",
          label: "Backend recovery outcome",
          detail: recoveryOutcome,
          kind: "recorded",
        });
      }
    }
  }

  let reminderNote = reminderAdminNote(null);
  const subscriptionId = text(intent?.stripe_subscription_id);
  if (subscriptionId) {
    const reminder = await supabaseServer
      .from("onboarding_unfinished_setup_reminders")
      .select("status, attempt_count, updated_at, last_error_code, accepted_at")
      .eq("stripe_subscription_id", subscriptionId)
      .maybeSingle();
    if (reminder.error) {
      reminderNote = "Reminder ledger could not be read. That is not proof an email was sent or skipped.";
    } else if (reminder.data) {
      const row = reminder.data as Record<string, unknown>;
      reminderNote = reminderAdminNote({
        status: text(row.status),
        attemptCount: typeof row.attempt_count === "number" ? row.attempt_count : null,
        updatedAt: text(row.updated_at),
        lastErrorCode: text(row.last_error_code),
        acceptedAt: text(row.accepted_at),
      });
      items.push({
        at: text(row.updated_at),
        source: "reminder",
        authority: "database",
        label: "Unfinished-setup reminder",
        detail: reminderNote,
        kind: "recorded",
      });
    }
  }

  if (!verifiedAt && items.length > 0) {
    const latest = [...items].sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")))[0];
    items.push({
      at: latest?.at ?? null,
      source: "diagnostic",
      authority: "database",
      label: noSubsequentInteractionNote(),
      detail: "No later verified completion is recorded after the latest retained event. That is not proof the customer chose to leave.",
      kind: "no_subsequent_interaction",
    });
  }

  items.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));

  const correlation =
    clerkUserId && intentClerk === clerkUserId
      ? "same_customer"
      : clerkUserId
        ? "uncertain"
        : "checkout_only";
  const correlationNote =
    correlation === "same_customer"
      ? "Checkout and diagnostic records share this Clerk customer."
      : correlation === "checkout_only"
        ? "This checkout has no Clerk account. Diagnostic onboarding events are not attached."
        : "No checkout row was correlated to this customer. Diagnostic events are shown only for this Clerk id.";

  return {
    status: "ready",
    clerkUserId: clerkUserId || intentClerk,
    intentId: text(intent?.id),
    correlation,
    correlationNote,
    browserNote: browserContextNote({
      startPlatform: text(intent?.start_platform_family),
      startBrowser: text(intent?.start_browser_family),
      startShell: text(intent?.start_client_shell),
      startHost: text(intent?.start_in_app_host),
      returnPlatform: text(intent?.return_platform_family),
      returnBrowser: text(intent?.return_browser_family),
      returnShell: text(intent?.return_client_shell),
      returnHost: text(intent?.return_in_app_host),
      returnBound: typeof intent?.return_context_bound === "boolean" ? intent.return_context_bound : null,
    }),
    reminderNote,
    currentStateNote: currentAuthoritativeStateNote({
      verifiedAt,
      acceptedAt,
      recoveryOutcome,
    }),
    completenessNote: journeyCompletenessNote({
      earlierDiagnostics: Boolean(earlierDiagnostics),
      earlierFailures: Boolean(earlierFailures),
      earlierCheckouts: Boolean(checkoutPage.earlier),
      itemCount: items.length,
      verified: Boolean(verifiedAt),
    }),
    items,
    checkouts,
    earlierDiagnostics,
    earlierFailures,
    earlierCheckouts: checkoutPage.earlier,
  };
}

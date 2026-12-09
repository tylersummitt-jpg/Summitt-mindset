/**
 * /api/cron/evening-sms
 *
 * Evening owner delivery for the member's resolved local instant, inside a 15-minute grace.
 * Does not use the old 19:00–21:00 window and does not branch into Morning daily-sms.
 */

import crypto from "crypto";
import { NextResponse } from "next/server";
import { loadEnabledSubscribedSmsAudience } from "@/lib/sms-audience-sync";
import { supabaseServer } from "@/lib/supabase-server";
import {
  evaluateOutboundSmsForAccountDeletion,
} from "@/lib/account-deletion/deletion-guards";
import {
  type TylerTextOverviewEveningSendRefusalCode,
} from "@/lib/tyler-text-overview-evening-send";
import {
  deliverScheduledDailyCoaching,
  orderPotentiallyDueMembers,
  SCHEDULED_SEND_CONCURRENCY,
  SCHEDULED_SEND_MEMBER_BUDGET_MS,
  SCHEDULED_SEND_TICK_BUDGET_MS,
} from "@/lib/tyler-text-overview-send";
import { dispatchCapacityLog } from "@/lib/operational-capacity";
import { SMS_DAILY_EVENING_PREVIEW_SEND_SLOT } from "@/lib/tyler-text-overview-types";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const CRON_SECRET = process.env.CRON_SECRET;
const ENV_SMS_DRY_RUN = process.env.SMS_DRY_RUN === "true";

function timingSafeEqualUtf8(a: string, b: string): boolean {
  try {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function validateCronSecret(req: Request): boolean {
  if (!CRON_SECRET) return false;

  const xCron = req.headers.get("x-cron-secret");
  if (xCron && timingSafeEqualUtf8(xCron, CRON_SECRET)) return true;

  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (token && timingSafeEqualUtf8(token, CRON_SECRET)) return true;
  }

  return false;
}

type SmsAudienceCronRow = {
  clerk_user_id: string;
  phone_number: string;
  sms_enabled: boolean;
  stopped_at: string | null;
  timezone: string | null;
  summitt_subscribed: boolean;
};

function bumpSkip(
  stats: {
    skippedTtoNoCurrentEveningDraft: number;
    skippedTtoBlankEveningBody: number;
    skippedTtoBodyTooLong: number;
    skippedTtoMissingGeneration: number;
    skippedTtoMachineShouldSendFalse: number;
    skippedOutsideEveningWindow: number;
    alreadyReservedOrSentToday: number;
    skippedOptedOut: number;
    skippedMissingIdentity: number;
    skippedUserPause: number;
    skippedNotFullyOnV2: number;
    skippedUserCompletedToday: number;
    skippedMissingTwilio: number;
    skippedAwaitingManualPatAnswer: number;
    dryRunWouldSend: number;
    failed: number;
    skippedOther: number;
  },
  code: TylerTextOverviewEveningSendRefusalCode | string
): void {
  switch (code) {
    case "tto_no_current_evening_draft":
      stats.skippedTtoNoCurrentEveningDraft += 1;
      break;
    case "tto_blank_evening_body":
    case "body_empty":
      stats.skippedTtoBlankEveningBody += 1;
      break;
    case "body_too_long":
      stats.skippedTtoBodyTooLong += 1;
      break;
    case "tto_missing_generation":
    case "preview_body_missing":
      stats.skippedTtoMissingGeneration += 1;
      break;
    case "tto_machine_should_send_false":
    case "machine_should_send_false":
      stats.skippedTtoMachineShouldSendFalse += 1;
      break;
    case "outside_evening_window":
      stats.skippedOutsideEveningWindow += 1;
      break;
    case "already_sent_evening_today":
    case "already_reserved_evening_today":
      stats.alreadyReservedOrSentToday += 1;
      break;
    case "stopped_or_unsubscribed":
    case "sms_disabled":
      stats.skippedOptedOut += 1;
      break;
    case "no_phone":
      stats.skippedMissingIdentity += 1;
      break;
    case "paused_or_canceled":
      stats.skippedUserPause += 1;
      break;
    case "not_fully_on_v2":
      stats.skippedNotFullyOnV2 += 1;
      break;
    case "user_completed_today":
      stats.skippedUserCompletedToday += 1;
      break;
    case "twilio_not_configured":
      stats.skippedMissingTwilio += 1;
      break;
    case "awaiting_manual_pat_answer":
      stats.skippedAwaitingManualPatAnswer += 1;
      break;
    case "dry_run":
      stats.dryRunWouldSend += 1;
      break;
    case "twilio_failed":
      stats.failed += 1;
      break;
    case "tto_draft_not_fresh":
      stats.failed += 1;
      break;
    default:
      stats.skippedOther += 1;
      break;
  }
}

export async function GET(req: Request) {
  if (!validateCronSecret(req)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const dryRunOverride = url.searchParams.get("dryRun") === "1";
  const dryRun = ENV_SMS_DRY_RUN || dryRunOverride;

  const stats = {
    ok: true as const,
    send_slot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
    scanned: 0,
    eligible: 0,
    sent: 0,
    failed: 0,
    dryRun: 0,
    dryRunWouldSend: 0,
    skippedOutsideEveningWindow: 0,
    skippedNotTime: 0,
    skippedMissingIdentity: 0,
    skippedOptedOut: 0,
    skippedUserPause: 0,
    skippedUserWeekendPolicy: 0,
    skippedNotFullyOnV2: 0,
    skippedUserCompletedToday: 0,
    skippedTtoNoCurrentEveningDraft: 0,
    skippedTtoBlankEveningBody: 0,
    skippedTtoBodyTooLong: 0,
    skippedTtoMissingGeneration: 0,
    skippedTtoMachineShouldSendFalse: 0,
    alreadyReservedOrSentToday: 0,
    skippedMissingTwilio: 0,
    skippedAwaitingManualPatAnswer: 0,
    skippedOther: 0,
    skippedDeletionBlocked: 0,
  };

  const audiencePage = await loadEnabledSubscribedSmsAudience({ requireNotStopped: true });
  if (!audiencePage.ok) {
    console.error("[evening-sms] sms_audience load failed", audiencePage.error);
    return NextResponse.json(
      { ok: false, error: `sms_audience_load_failed:${audiencePage.error}` },
      { status: 500 }
    );
  }
  const audienceRows = audiencePage.rows;

  const rows = (audienceRows ?? []).filter(
    (r): r is SmsAudienceCronRow =>
      typeof r.clerk_user_id === "string" &&
      typeof r.phone_number === "string" &&
      r.phone_number.trim().length > 0 &&
      r.sms_enabled === true &&
      r.summitt_subscribed === true &&
      (r.stopped_at == null || r.stopped_at === "")
  );

  const dueIds = await orderPotentiallyDueMembers({
    members: rows.map((audienceUser) => ({
      clerkUserId: audienceUser.clerk_user_id,
      audienceTimezone: audienceUser.timezone,
    })),
    sendSlot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
  });
  const tickStarted = Date.now();
  const tickDeadline = tickStarted + SCHEDULED_SEND_TICK_BUDGET_MS;
  let expiredWithoutSend = 0;
  let deferredMemberBudget = 0;
  let uncertainProvider = 0;
  let acceptanceNotDurable = 0;
  const audienceById = new Map(rows.map((audienceUser) => [audienceUser.clerk_user_id, audienceUser]));
  let dueCursor = 0;
  async function sendNextDueMember(): Promise<void> {
    while (dueCursor < dueIds.length && Date.now() < tickDeadline) {
      const clerkUserId = dueIds[dueCursor];
      dueCursor += 1;
      if (!clerkUserId) continue;
    const audienceUser = audienceById.get(clerkUserId);
    if (!audienceUser) continue;
    stats.scanned += 1;

    const deletion = await evaluateOutboundSmsForAccountDeletion(audienceUser.clerk_user_id);
    if (deletion.decision === "blocked_due_to_deletion") {
      stats.skippedDeletionBlocked += 1;
      continue;
    }
    if (deletion.decision === "lookup_failed" || deletion.decision === "missing_clerk_user_id") {
      stats.skippedOther += 1;
      continue;
    }

    stats.eligible += 1;
    const executionGate = { expired: false };
    let scheduledDelivery:
      | Awaited<ReturnType<typeof deliverScheduledDailyCoaching>>
      | { outcome: "deferred"; reason: "member_budget" };
    try {
      scheduledDelivery = await Promise.race([
        deliverScheduledDailyCoaching({
          clerkUserId: audienceUser.clerk_user_id,
          sendSlot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
          dryRun,
          executionGate,
        }),
        new Promise<{ outcome: "deferred"; reason: "member_budget" }>((resolve) => {
          setTimeout(() => {
            executionGate.expired = true;
            resolve({ outcome: "deferred", reason: "member_budget" });
          }, SCHEDULED_SEND_MEMBER_BUDGET_MS);
        }),
      ]);
    } catch (error) {
      console.error("[evening-sms] scheduled delivery threw", audienceUser.clerk_user_id, error);
      stats.skippedOther += 1;
      continue;
    }
    if (
      (scheduledDelivery.outcome === "missed" && scheduledDelivery.reason === "grace_elapsed")
      || (scheduledDelivery.outcome === "deferred" && scheduledDelivery.reason === "grace")
    ) expiredWithoutSend += 1;
    if (scheduledDelivery.outcome === "deferred" && (scheduledDelivery.reason === "member_budget" || scheduledDelivery.reason === "execution_expired")) {
      deferredMemberBudget += 1;
    }
    if (scheduledDelivery.outcome === "uncertain" && scheduledDelivery.reason === "acceptance_not_durable") acceptanceNotDurable += 1;
    else if (scheduledDelivery.outcome === "uncertain") uncertainProvider += 1;
    if (scheduledDelivery.outcome === "sent") stats.sent += 1;
    else if (scheduledDelivery.outcome === "dry_run") stats.dryRun += 1;
    else if (scheduledDelivery.outcome === "not_due" || scheduledDelivery.outcome === "not_this_owner") stats.skippedNotTime += 1;
    else if (scheduledDelivery.outcome === "unscheduled" && (scheduledDelivery.reason === "pause_indefinite" || scheduledDelivery.reason === "pause_until")) stats.skippedUserPause += 1;
    else stats.skippedOther += 1;
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(SCHEDULED_SEND_CONCURRENCY, Math.max(dueIds.length, 1)) }, () =>
      sendNextDueMember()
    )
  );

  console.log(
    JSON.stringify(
      dispatchCapacityLog({
        slot: "evening",
        due: dueIds.length,
        membersStarted: stats.scanned,
        sent: stats.sent,
        expiredWithoutSend,
        deferredMemberBudget,
        uncertainProvider,
        acceptanceNotDurable,
        notStarted: Math.max(0, dueIds.length - dueCursor),
        durationMs: Date.now() - tickStarted,
      })
    )
  );

  return NextResponse.json({
    ...stats,
    dry_run: dryRun,
  });
}

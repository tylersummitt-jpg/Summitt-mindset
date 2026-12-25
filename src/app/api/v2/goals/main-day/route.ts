import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";
import { getDateKeyInTimezone, localDayUtcRange, resolveUserTimezone } from "@/lib/timezone";
import { readMainGoalDay } from "@/lib/v2-main-goal-day";
import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function selectedDayKey(url: URL, todayKey: string): string | null {
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => key !== "dayKey")) return null;
  const values = url.searchParams.getAll("dayKey");
  if (values.length === 0) return todayKey;
  if (values.length !== 1) return null;
  const dayKey = values[0]?.trim() ?? "";
  if (!dayKey || !isValidOccurredOnDateKey(dayKey)) return null;
  return dayKey;
}

/** Current Main Goals for one selected local day. Identity comes from Clerk. */
export async function GET(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return json({ ok: false, error: "Please sign in again.", reason: "unauthenticated" }, 401);
  }

  let user: Awaited<ReturnType<typeof currentUser>>;
  try {
    user = await currentUser();
  } catch {
    return json(
      { ok: false, error: "Victory Room could not be verified. Please try again.", reason: "lookup_failed" },
      503
    );
  }
  if (!user || user.id !== userId) {
    return json(
      { ok: false, error: "Victory Room could not be verified. Please try again.", reason: "lookup_failed" },
      503
    );
  }
  if (!isSubscribedFromPublicMetadata(user.publicMetadata)) {
    return json(
      { ok: false, error: "An active membership is required.", reason: "membership_denied" },
      403
    );
  }

  const timeZone = resolveUserTimezone(
    user.publicMetadata && typeof user.publicMetadata === "object"
      ? (user.publicMetadata as { timezone?: unknown }).timezone
      : null
  );
  const todayKey = getDateKeyInTimezone(new Date(), timeZone);
  if (!isValidOccurredOnDateKey(todayKey)) {
    return json({ ok: false, error: "That day could not be read.", reason: "invalid_day" }, 400);
  }

  const url = new URL(req.url);
  const dayKey = selectedDayKey(url, todayKey);
  if (!dayKey) {
    return json({ ok: false, error: "Choose a valid day.", reason: "invalid_day" }, 400);
  }
  if (dayKey > todayKey) {
    return json({ ok: false, error: "A future day cannot be shown.", reason: "future" }, 400);
  }

  const todayRange = localDayUtcRange(todayKey, timeZone);
  if (!todayRange) {
    return json({ ok: false, error: "That day could not be read.", reason: "invalid_day" }, 400);
  }

  const read = await readMainGoalDay({
    clerkUserId: userId,
    dayKey,
    timeZone,
  });
  if (!read.ok) {
    if (read.reason === "account_deletion_blocked") {
      return json(
        { ok: false, error: "This account is being closed.", reason: "account_deletion_blocked" },
        403
      );
    }
    if (read.reason === "invalid_input" || read.reason === "invalid_day") {
      return json({ ok: false, error: "That day could not be read.", reason: read.reason }, 400);
    }
    return json(
      { ok: false, error: "That could not be loaded. Please try again.", reason: "unavailable" },
      503
    );
  }

  return json({
    ok: true,
    memberId: userId,
    timeZone,
    today: todayKey,
    day: dayKey,
    nextLocalMidnight: todayRange.endUtcIso,
    goals: read.goals,
  });
}

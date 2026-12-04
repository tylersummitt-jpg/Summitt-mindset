import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { buildDailyTextsSummary } from "@/components/daily-texts-section";
import { isClerkProfileHash } from "@/app/user/[[...user]]/user-account-client";
import {
  defaultWeeklySchedule,
  type SmsWeeklySchedule,
} from "@/lib/sms-account-schedule";

const base = {
  zoneLabel: "Eastern Time (ET)",
  stopped: false,
  paused: false,
  scheduleInvalid: false,
  explicitSchedule: true,
  cadenceOverride: null,
  weekendSendPolicy: null,
  canTextCoach: true,
};

function schedule(partial: Partial<SmsWeeklySchedule>): SmsWeeklySchedule {
  return { ...defaultWeeklySchedule(), ...partial };
}

describe("Daily Texts account section", () => {
  const account = readFileSync("src/app/user/[[...user]]/user-account-client.tsx", "utf8");
  const page = readFileSync("src/app/user/[[...user]]/page.tsx", "utf8");
  const section = readFileSync("src/components/daily-texts-section.tsx", "utf8");

  it("keeps Daily Texts behind the membership gate and the approved section order", () => {
    expect(page).toContain("isSubscribedFromPublicMetadata");
    expect(page).toContain("showDailyTexts={showDailyTexts}");
    expect(page).not.toContain("recomputeSummittMembershipEntitlement");
    expect(account).toContain("showDailyTexts ? <DailyTextsSection /> : null");
    const help = account.indexOf('title="Need Help?"');
    const daily = account.indexOf("showDailyTexts ? <DailyTextsSection");
    const texts = account.indexOf('title="Text Messages"');
    const profile = account.indexOf("<UserProfile");
    const membership = account.indexOf('title="Membership"');
    expect(help).toBeGreaterThan(-1);
    expect(help).toBeLessThan(daily);
    expect(daily).toBeLessThan(texts);
    expect(texts).toBeLessThan(profile);
    expect(profile).toBeLessThan(membership);
    expect(account).toContain("Text STOP to stop text messages.");
    expect(account).toContain("Text START to resume text messages.");
    expect(account).toContain("Text HELP for info.");
    expect(account).toContain("<UserProfile />");
    expect(account).toContain("ManageMembershipButton");
    expect(account).toContain("Subscribe Again");
    expect(account).toContain("isClerkProfileHash");
    expect(account).toContain("ref.current.open = true");
    expect(account).not.toContain("profileOpen &&");
    expect(account).not.toContain("AccountSmsBlock");
    expect(account).not.toContain("text-check-ins-section");
    expect(account).toContain('summittPlan === "paused"');
  });

  it("keeps the schedule editor on the existing save and pause behavior", () => {
    expect(section).toContain("Daily Texts");
    expect(section).toContain("Choose when Coach Pat texts you.");
    expect(section).toContain("Change my text schedule");
    expect(section).toContain("Save my text schedule");
    expect(section).toContain("Your text schedule has been saved.");
    expect(section).toContain("Pause daily texts");
    expect(section).toContain("Resume daily texts");
    expect(section).not.toContain("Pause All Texts");
    expect(section).toContain(
      "You can pause your daily texts and still text Coach Pat whenever you need coaching."
    );
    expect(section).toContain('view.relationshipStatus !== "not_configured"');
    expect(section).toContain("Text START to resume text messages");
    expect(section).toContain("Eastern Time (not confirmed)");
    expect(section).toContain("formatTimedPauseWhen");
    expect(section).toContain("displayScheduleForAccount");
    expect(section).toContain("buildDailyTextsSummary");
    expect(section).toContain("Which days?");
    expect(section).toContain("What time?");
    expect(section).toContain("Your time zone");
    expect(section).toContain("Same time on every selected day.");
    expect(section).toContain("Choose a different time for each day.");
    expect(section).not.toContain("No text");
    expect(section).toContain(
      "You are choosing to receive texts during nighttime or early morning hours. You can change your preferences or opt out at any time."
    );
    expect(section).not.toContain("AccountSmsBlock");
    expect(section).not.toContain("not yet");
    expect(section).not.toContain("coming soon");

    const pauseFn = section.slice(
      section.indexOf("async function onPause"),
      section.indexOf("async function onSave")
    );
    expect(pauseFn).toContain('account_pause: "until"');
    expect(pauseFn).toContain("resume_on: resumeOn");
    expect(pauseFn).toContain("account_pause: action");
    expect(pauseFn).toContain("setView(result.view)");
    expect(pauseFn).not.toContain("applyLoaded");
    expect(pauseFn).not.toContain("setSchedule");
    expect(section).toContain("How long would you like to pause?");
    expect(section).toContain("Until I turn them back on.");
    expect(section).toContain("On a certain date.");
    expect(section).toContain("Resume my texts on");
    expect(section).toContain("Your texts will stay paused until you turn them back on.");
    expect(section).toContain("Your regular text schedule will resume on");
    const closeFn = section.slice(
      section.indexOf("function closePauseChooser"),
      section.indexOf("async function onPause")
    );
    expect(closeFn).toContain("setPauseChooser(false)");
    expect(closeFn).not.toContain("fetch");
    expect(closeFn).not.toContain("postPreferences");

    const openFn = section.slice(section.indexOf("function openEditor"), section.indexOf("function onCancelEdit"));
    expect(openFn).toContain("setEditing(true)");
    expect(openFn).not.toContain("applySameTimeToEnabledDays");
    expect(openFn).not.toContain("setSchedule");

    const cancelFn = section.slice(section.indexOf("function onCancelEdit"), section.indexOf("async function postPreferences"));
    expect(cancelFn).toContain("scheduleFromView(view)");
    expect(cancelFn).toContain("setEditing(false)");
    expect(cancelFn).not.toContain("fetch");
    expect(cancelFn).not.toContain("postPreferences");

    const saveFn = section.slice(section.indexOf("async function onSave"), section.indexOf("const stopped"));
    expect(saveFn).toContain("buildDailyTextsSaveBody");
    expect(saveFn).toContain("setEditing(false)");
    expect(saveFn).toContain("SAVED_CONFIRMATION");
    expect(saveFn).toContain("setSaveMessage(SAVED_PARTIAL)");
    const partialBranch = saveFn.slice(saveFn.indexOf("confirmed_partial"), saveFn.indexOf("uncertain"));
    expect(partialBranch).not.toContain("setEditing(false)");
    expect(partialBranch).not.toContain("applyLoaded");
  });
});

describe("Clerk profile hash", () => {
  it("opens Profile and Security only for a Clerk profile hash", () => {
    expect(isClerkProfileHash("#/")).toBe(true);
    expect(isClerkProfileHash("#/security")).toBe(true);
    expect(isClerkProfileHash("#/account")).toBe(true);
    expect(isClerkProfileHash("")).toBe(false);
    expect(isClerkProfileHash("#")).toBe(false);
    expect(isClerkProfileHash("#security")).toBe(false);
  });
});

describe("Daily Texts summary", () => {
  it("describes every day, weekdays, one missing day, and an arbitrary set", () => {
    expect(buildDailyTextsSummary({ ...base, schedule: defaultWeeklySchedule() })).toMatchObject({
      status: "Your daily texts are on.",
      headlineTime: "7:00 AM",
      pattern: "Every day",
      meta: "Eastern Time (ET) · 7 days per week",
      groups: [],
    });

    const weekdays = schedule({ saturday: null, sunday: null });
    expect(buildDailyTextsSummary({ ...base, schedule: weekdays }).pattern).toBe(
      "Monday through Friday"
    );

    const exceptSaturday = schedule({ saturday: null });
    expect(buildDailyTextsSummary({ ...base, schedule: exceptSaturday })).toMatchObject({
      headlineTime: "7:00 AM",
      pattern: "Every day except Saturday",
      meta: "Eastern Time (ET) · 6 days per week",
    });

    const scattered = schedule({ tuesday: null, thursday: null, saturday: null, sunday: null });
    expect(buildDailyTextsSummary({ ...base, schedule: scattered }).pattern).toBe(
      "Monday, Wednesday, and Friday"
    );
  });

  it("groups identical times that are not next to each other", () => {
    const mixed = schedule({
      monday: 7 * 60,
      tuesday: 7 * 60,
      wednesday: 8 * 60,
      thursday: 7 * 60,
      friday: null,
      saturday: null,
      sunday: null,
    });
    const summary = buildDailyTextsSummary({ ...base, schedule: mixed });
    expect(summary.headlineTime).toBeNull();
    expect(summary.groups).toEqual([
      { days: "Monday, Tuesday, and Thursday", time: "7:00 AM" },
      { days: "Wednesday", time: "8:00 AM" },
    ]);
  });

  it("keeps paused, stopped, empty, unknown, invalid, and legacy limits honest", () => {
    expect(
      buildDailyTextsSummary({ ...base, schedule: defaultWeeklySchedule(), paused: true }).status
    ).toBe("Your daily texts are paused.");
    expect(
      buildDailyTextsSummary({ ...base, schedule: defaultWeeklySchedule(), stopped: true }).status
    ).toBe("Texts are stopped.");

    const none = schedule({
      monday: null,
      tuesday: null,
      wednesday: null,
      thursday: null,
      friday: null,
      saturday: null,
      sunday: null,
    });
    expect(buildDailyTextsSummary({ ...base, schedule: none })).toMatchObject({
      status: "Scheduled texts are off.",
      showSchedule: false,
      coachNote: "You can still text Coach Pat.",
    });
    expect(
      buildDailyTextsSummary({ ...base, schedule: none, canTextCoach: false }).coachNote
    ).toBeNull();

    expect(
      buildDailyTextsSummary({
        ...base,
        schedule: defaultWeeklySchedule(),
        zoneLabel: null,
      }).meta
    ).toBe("Time zone not confirmed · 7 days per week");

    const invalid = buildDailyTextsSummary({
      ...base,
      schedule: defaultWeeklySchedule(),
      scheduleInvalid: true,
    });
    expect(invalid.showSchedule).toBe(false);
    expect(invalid.headlineTime).toBeNull();
    expect(invalid.pattern).toBeNull();

    const limited = buildDailyTextsSummary({
      ...base,
      schedule: defaultWeeklySchedule(),
      explicitSchedule: false,
      cadenceOverride: "every_other_day",
    });
    expect(limited.pattern).toBe("Every day");
    expect(limited.caveat).toContain("every-other-day");

    const explicitLimit = buildDailyTextsSummary({
      ...base,
      schedule: defaultWeeklySchedule(),
      explicitSchedule: true,
      cadenceOverride: "every_other_day",
    });
    expect(explicitLimit.caveat).toBeNull();
  });
});

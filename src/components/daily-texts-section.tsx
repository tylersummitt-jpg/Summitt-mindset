"use client";

import { useEffect, useRef, useState } from "react";

import {
  utBody,
  utErrorPanel,
  utFormField,
  utSecondaryBtn,
} from "@/components/utility-page-visual";
import { VrIconCalendar } from "@/components/VictoryRoomIcons";
import {
  vrBody,
  vrBodyLarge,
  vrBodyMuted,
  vrSectionSubtitle,
  vrSectionTitle,
} from "@/components/victory-room-visual";
import {
  SMS_WEEKDAYS,
  applySameTimeToEnabledDays,
  buildDailyTextsSaveBody,
  canSaveDailyTexts,
  classifyPreferenceWriteResponse,
  confirmedAccountDeliveryZone,
  dailyTextsFrequencyCopy,
  defaultWeeklySchedule,
  displayScheduleForAccount,
  enabledDayCount,
  explicitTimezoneSelection,
  mergeAccountDailyTextsDraft,
  formatLocalMinuteLabel,
  formatTimedPauseWhen,
  nextLocalCalendarDateKey,
  pauseResumePresentation,
  quarterHourMinutes,
  sameTimeAcrossEnabledDays,
  scheduleHasNighttimeDelivery,
  timezoneChoices,
  timezoneLabel,
  type SmsWeekday,
  type SmsWeeklySchedule,
} from "@/lib/sms-account-schedule";
import type { SmsPreferencesView } from "@/lib/sms-preferences-types";

const DAY_NAMES: Record<SmsWeekday, string> = {
  monday: "Monday",
  tuesday: "Tuesday",
  wednesday: "Wednesday",
  thursday: "Thursday",
  friday: "Friday",
  saturday: "Saturday",
  sunday: "Sunday",
};

const NIGHT_NOTICE =
  "You are choosing to receive texts during nighttime or early morning hours. You can change your preferences or opt out at any time.";

const UNCERTAIN_SAVE =
  "We could not confirm whether that was saved. Refresh to check.";

const SAVED_PARTIAL = "Saved. Refresh to show the saved preferences.";

const SAVED_CONFIRMATION = "Your text schedule has been saved.";

const COACH_WHILE_PAUSED =
  "You can pause your daily texts and still text Coach Pat whenever you need coaching.";

export type DailyTextsSummaryModel = {
  status: string;
  showSchedule: boolean;
  headlineTime: string | null;
  pattern: string | null;
  groups: { days: string; time: string }[];
  meta: string | null;
  caveat: string | null;
  coachNote: string | null;
};

function joinDayNames(days: SmsWeekday[]): string {
  const names = days.map((day) => DAY_NAMES[day]);
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

function isMondayThroughFriday(schedule: SmsWeeklySchedule): boolean {
  return (
    schedule.monday != null &&
    schedule.tuesday != null &&
    schedule.wednesday != null &&
    schedule.thursday != null &&
    schedule.friday != null &&
    schedule.saturday == null &&
    schedule.sunday == null
  );
}

function sameTimePattern(schedule: SmsWeeklySchedule): string {
  const enabled = SMS_WEEKDAYS.filter((day) => schedule[day] != null);
  if (enabled.length === 7) return "Every day";
  if (isMondayThroughFriday(schedule)) return "Monday through Friday";
  const off = SMS_WEEKDAYS.filter((day) => schedule[day] == null);
  if (enabled.length === 6 && off.length === 1) {
    return `Every day except ${DAY_NAMES[off[0]]}`;
  }
  return joinDayNames(enabled);
}

function timeGroups(schedule: SmsWeeklySchedule): { days: SmsWeekday[]; minute: number }[] {
  const order: number[] = [];
  const daysByMinute = new Map<number, SmsWeekday[]>();
  for (const day of SMS_WEEKDAYS) {
    const minute = schedule[day];
    if (minute == null) continue;
    const existing = daysByMinute.get(minute);
    if (existing) {
      existing.push(day);
    } else {
      daysByMinute.set(minute, [day]);
      order.push(minute);
    }
  }
  return order.map((minute) => ({
    minute,
    days: daysByMinute.get(minute) ?? [],
  }));
}

export function buildDailyTextsSummary(args: {
  schedule: SmsWeeklySchedule;
  zoneLabel: string | null;
  stopped: boolean;
  paused: boolean;
  scheduleInvalid: boolean;
  explicitSchedule: boolean;
  cadenceOverride: string | null;
  weekendSendPolicy: string | null;
  canTextCoach: boolean;
}): DailyTextsSummaryModel {
  const empty: DailyTextsSummaryModel = {
    status: "",
    showSchedule: false,
    headlineTime: null,
    pattern: null,
    groups: [],
    meta: null,
    caveat: null,
    coachNote: null,
  };
  if (args.scheduleInvalid) return empty;

  const count = enabledDayCount(args.schedule);
  const caveatSource = dailyTextsFrequencyCopy({
    schedule: args.schedule,
    paused: false,
    stopped: false,
    explicitSchedule: args.explicitSchedule,
    cadenceOverride: args.cadenceOverride,
    weekendSendPolicy: args.weekendSendPolicy,
    canTextCoach: args.canTextCoach,
  });
  const caveat =
    !args.explicitSchedule &&
    (caveatSource.includes("limit is still on") ||
      caveatSource.includes("not a text every calendar day"))
      ? caveatSource
      : null;

  let status = "Your daily texts are on.";
  if (args.stopped) status = "Texts are stopped.";
  else if (args.paused) status = "Your daily texts are paused.";
  else if (count === 0) status = "Scheduled texts are off.";

  if (count === 0) {
    return {
      ...empty,
      status,
      coachNote:
        !args.stopped && !args.paused && args.canTextCoach
          ? "You can still text Coach Pat."
          : null,
      caveat,
    };
  }

  const zonePart = args.zoneLabel ?? "Time zone not confirmed";
  const dayPart = count === 1 ? "1 day per week" : `${count} days per week`;
  const meta = `${zonePart} · ${dayPart}`;
  const shared = sameTimeAcrossEnabledDays(args.schedule);
  if (shared) {
    const minute = SMS_WEEKDAYS.map((day) => args.schedule[day]).find(
      (value) => value != null
    );
    return {
      status,
      showSchedule: true,
      headlineTime: formatLocalMinuteLabel(minute ?? 0),
      pattern: sameTimePattern(args.schedule),
      groups: [],
      meta,
      caveat,
      coachNote: null,
    };
  }

  return {
    status,
    showSchedule: true,
    headlineTime: null,
    pattern: null,
    groups: timeGroups(args.schedule).map((group) => ({
      days: joinDayNames(group.days),
      time: formatLocalMinuteLabel(group.minute),
    })),
    meta,
    caveat,
    coachNote: null,
  };
}

function isPreferencesView(value: unknown): value is SmsPreferencesView {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    row.ok === true &&
    typeof row.smsEnabled === "boolean" &&
    typeof row.applicationPauseActive === "boolean" &&
    typeof row.weeklyScheduleExplicit === "boolean" &&
    typeof row.effectiveTimezoneSource === "string"
  );
}

function scheduleFromView(next: SmsPreferencesView): SmsWeeklySchedule {
  return next.scheduleInvalid
    ? defaultWeeklySchedule()
    : displayScheduleForAccount({
        explicitSchedule: next.weeklyScheduleExplicit ? next.weeklySchedule : null,
        weekendSendPolicy: next.weekendSendPolicy,
      });
}

const primaryBtn =
  "inline-flex min-h-14 w-full items-center justify-center rounded-xl bg-[#FF892E] px-5 py-3 text-base font-semibold text-white transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] disabled:cursor-not-allowed disabled:bg-stone-600 disabled:hover:brightness-100";

const quietBtn =
  "inline-flex min-h-14 w-full items-center justify-center rounded-xl border border-white/25 bg-transparent px-5 py-3 text-base font-semibold text-stone-100 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] disabled:cursor-not-allowed disabled:opacity-60";

export default function DailyTextsSection() {
  const [view, setView] = useState<SmsPreferencesView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [schedule, setSchedule] = useState<SmsWeeklySchedule>(defaultWeeklySchedule);
  const [sameTime, setSameTime] = useState(true);
  const [zone, setZone] = useState("America/New_York");
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [zoneDirty, setZoneDirty] = useState(false);
  const [zoneExplicit, setZoneExplicit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pauseSaving, setPauseSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pauseError, setPauseError] = useState<string | null>(null);
  const [pauseNotice, setPauseNotice] = useState<string | null>(null);
  const [pauseChooser, setPauseChooser] = useState(false);
  const [pauseChoice, setPauseChoice] = useState<"indefinite" | "date">("indefinite");
  const [resumeOn, setResumeOn] = useState("");
  const [offerRefresh, setOfferRefresh] = useState(false);
  const [editing, setEditing] = useState(false);
  const saveLock = useRef(false);
  const pauseLock = useRef(false);

  function applyLoaded(next: SmsPreferencesView) {
    const nextSchedule = scheduleFromView(next);
    const unknown = next.effectiveTimezoneSource === "unknown";
    setView(next);
    setSchedule(nextSchedule);
    setSameTime(sameTimeAcrossEnabledDays(nextSchedule));
    setZone(unknown ? "" : next.effectiveTimezone);
    setZoneExplicit(false);
    setScheduleDirty(false);
    setZoneDirty(false);
    setSaveMessage(null);
    setSaveError(null);
    setOfferRefresh(false);
    setPauseChooser(false);
    setPauseChoice("indefinite");
    setResumeOn("");
  }

  function mergeLoaded(next: SmsPreferencesView) {
    const unknown = next.effectiveTimezoneSource === "unknown";
    const merged = mergeAccountDailyTextsDraft({
      loadedSchedule: scheduleFromView(next),
      loadedZone: next.effectiveTimezone,
      sourceUnknown: unknown,
      draftSchedule: schedule,
      draftZone: zone,
      scheduleDirty,
      zoneDirty,
    });
    setView(next);
    setSchedule(merged.schedule);
    if (!scheduleDirty) setSameTime(sameTimeAcrossEnabledDays(merged.schedule));
    setZone(merged.zone);
    if (!zoneDirty) setZoneExplicit(false);
  }

  async function load(options?: { preserveDirty?: boolean }) {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch("/api/sms/preferences", { method: "GET" });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok || !isPreferencesView(body)) {
        if (!options?.preserveDirty) setView(null);
        setLoadError("Daily texts could not be loaded. The rest of your account is still available.");
        return;
      }
      if (options?.preserveDirty) {
        mergeLoaded(body);
        setSaveMessage(null);
        setPauseNotice(null);
        setOfferRefresh(false);
      } else {
        applyLoaded(body);
      }
    } catch {
      if (!options?.preserveDirty) setView(null);
      setLoadError("Daily texts could not be loaded. The rest of your account is still available.");
    } finally {
      setLoading(false);
    }
  }

  const loadOnMount = useRef(load);
  loadOnMount.current = load;
  useEffect(() => {
    void loadOnMount.current();
  }, []);

  function updateSchedule(next: SmsWeeklySchedule) {
    setSchedule(next);
    setScheduleDirty(true);
    setSaveMessage(null);
  }

  function toggleDay(day: SmsWeekday) {
    const next = { ...schedule };
    if (next[day] == null) {
      const enabled = SMS_WEEKDAYS.map((key) => schedule[key]).find((minute) => minute != null);
      next[day] = enabled ?? 7 * 60;
    } else {
      next[day] = null;
    }
    updateSchedule(sameTime ? applySameTimeToEnabledDays(next, sharedMinute(next)) : next);
  }

  function openEditor() {
    setEditing(true);
    setSaveMessage(null);
  }

  function onCancelEdit() {
    if (!view || saving) return;
    const nextSchedule = scheduleFromView(view);
    const unknown = view.effectiveTimezoneSource === "unknown";
    setSchedule(nextSchedule);
    setSameTime(sameTimeAcrossEnabledDays(nextSchedule));
    setZone(unknown ? "" : view.effectiveTimezone);
    setZoneExplicit(false);
    setScheduleDirty(false);
    setZoneDirty(false);
    setSaveMessage(null);
    setSaveError(null);
    setOfferRefresh(false);
    setEditing(false);
  }

  async function postPreferences(
    payload: unknown,
    kind: "save" | "pause"
  ): Promise<
    | { state: "confirmed"; view: SmsPreferencesView; refreshRequired: boolean }
    | { state: "confirmed_partial"; refreshRequired: true }
    | { state: "failed"; message: string }
    | { state: "uncertain"; message: string }
  > {
    const failedMessage =
      kind === "pause"
        ? "That did not save. Your text status is unchanged."
        : "Save did not complete. Your changes are still here.";
    let res: Response;
    try {
      res = await fetch("/api/sms/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch {
      return { state: "uncertain", message: UNCERTAIN_SAVE };
    }
    const body: unknown = await res.json().catch(() => null);
    const classified = classifyPreferenceWriteResponse({
      networkError: false,
      httpOk: res.ok,
      body,
    });
    if (classified.state === "uncertain" || body == null) {
      return { state: "uncertain", message: UNCERTAIN_SAVE };
    }
    if (classified.state === "confirmed" && isPreferencesView(body)) {
      return { state: "confirmed", view: body, refreshRequired: classified.refreshRequired };
    }
    if (classified.state === "confirmed") {
      return { state: "confirmed_partial", refreshRequired: true };
    }
    const message =
      body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
        ? (body as { error: string }).error
        : failedMessage;
    return { state: "failed", message };
  }

  function closePauseChooser() {
    setPauseChooser(false);
    setPauseChoice("indefinite");
    setResumeOn("");
    setPauseError(null);
  }

  async function onPause(action: "resume" | "indefinite" | "until") {
    if (!view || view.smsEnabled !== true || pauseLock.current || saveLock.current) return;
    if (action === "until" && !/^\d{4}-\d{2}-\d{2}$/.test(resumeOn)) return;
    pauseLock.current = true;
    setPauseSaving(true);
    setPauseError(null);
    setPauseNotice(null);
    const result = await postPreferences(
      action === "until"
        ? { account_pause: "until", resume_on: resumeOn }
        : { account_pause: action },
      "pause"
    );
    if (result.state === "confirmed") {
      setView(result.view);
      setPauseChooser(false);
      setPauseChoice("indefinite");
      setResumeOn("");
      setPauseNotice(result.refreshRequired ? "Saved. Refresh the page if other details look out of date." : null);
      setOfferRefresh(result.refreshRequired);
    } else if (result.state === "confirmed_partial") {
      setPauseNotice(SAVED_PARTIAL);
      setOfferRefresh(true);
    } else if (result.state === "uncertain") {
      setPauseNotice(result.message);
      setOfferRefresh(true);
    } else {
      setPauseError(result.message);
    }
    pauseLock.current = false;
    setPauseSaving(false);
  }

  async function onSave() {
    if (
      !view ||
      saveLock.current ||
      !canSaveDailyTexts({
        stopped: view.smsEnabled !== true,
        scheduleInvalid: view.scheduleInvalid,
        sourceUnknown: view.effectiveTimezoneSource === "unknown",
        zone,
        zoneExplicit,
      })
    ) {
      return;
    }
    const payload = buildDailyTextsSaveBody({
      schedule,
      timezone: zone,
      scheduleDirty,
      timezoneDirty: zoneDirty,
      explicitSchedule: view.weeklyScheduleExplicit,
    });
    if (!payload) {
      setSaveMessage("No changes to save.");
      setSaveError(null);
      return;
    }
    saveLock.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);
    const result = await postPreferences(payload, "save");
    if (result.state === "confirmed") {
      applyLoaded(result.view);
      setEditing(false);
      setSaveMessage(
        result.refreshRequired
          ? `${SAVED_CONFIRMATION} Refresh the page if other details look out of date.`
          : SAVED_CONFIRMATION
      );
      setOfferRefresh(result.refreshRequired);
    } else if (result.state === "confirmed_partial") {
      setSaveMessage(SAVED_PARTIAL);
      setOfferRefresh(true);
    } else if (result.state === "uncertain") {
      setSaveMessage(result.message);
      setOfferRefresh(true);
    } else {
      setSaveError(result.message);
    }
    saveLock.current = false;
    setSaving(false);
  }

  const stopped = view?.smsEnabled !== true;
  const paused = view?.applicationPauseActive === true;
  const sourceUnknown = view?.effectiveTimezoneSource === "unknown";
  const saveAllowed = view
    ? canSaveDailyTexts({
        stopped,
        scheduleInvalid: view.scheduleInvalid,
        sourceUnknown,
        zone,
        zoneExplicit,
      })
    : false;
  const canTextCoach =
    view?.smsEnabled === true && view.relationshipStatus !== "not_configured";
  const deliveryZone = view
    ? confirmedAccountDeliveryZone(view.effectiveTimezoneSource, view.effectiveTimezone)
    : null;
  const resumePresentation =
    view && view.timedPauseActive && view.pauseUntil && deliveryZone
      ? pauseResumePresentation(
          view.pauseUntil,
          deliveryZone,
          displayScheduleForAccount({
            explicitSchedule: view.weeklyScheduleExplicit ? view.weeklySchedule : null,
            weekendSendPolicy: view.weekendSendPolicy,
          })
        )
      : null;
  const timedPauseLabel =
    view && view.timedPauseActive && !view.pauseIndefinite && !resumePresentation?.calendar_date
      ? formatTimedPauseWhen(
          view.pauseUntil,
          view.effectiveTimezone,
          view.effectiveTimezoneSource !== "unknown" && view.effectiveTimezoneSource !== "default"
        )
      : null;
  const resumeDateReady = /^\d{4}-\d{2}-\d{2}$/.test(resumeOn);
  const earliestResume = deliveryZone ? nextLocalCalendarDateKey(deliveryZone) : null;
  const enabled = enabledDayCount(schedule);
  const shared = sharedMinute(schedule);
  const draftNight =
    enabled > 0 &&
    scheduleHasNighttimeDelivery(
      sameTime ? applySameTimeToEnabledDays(schedule, shared) : schedule
    );
  const savedSchedule =
    view && !view.scheduleInvalid
      ? displayScheduleForAccount({
          explicitSchedule: view.weeklyScheduleExplicit ? view.weeklySchedule : null,
          weekendSendPolicy: view.weekendSendPolicy,
        })
      : null;
  const summary = view
    ? buildDailyTextsSummary({
        schedule: savedSchedule ?? defaultWeeklySchedule(),
        zoneLabel:
          view.effectiveTimezoneSource === "unknown"
            ? null
            : timezoneLabel(view.effectiveTimezone),
        stopped,
        paused,
        scheduleInvalid: view.scheduleInvalid,
        explicitSchedule: view.weeklyScheduleExplicit,
        cadenceOverride: view.cadenceOverride,
        weekendSendPolicy: view.weekendSendPolicy,
        canTextCoach,
      })
    : null;
  const savedNight =
    savedSchedule != null && scheduleHasNighttimeDelivery(savedSchedule);

  return (
    <section className="rounded-2xl border border-white/10 bg-[#162131] p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#FF892E]/15 text-[#FF892E]">
          <VrIconCalendar className="h-6 w-6" />
        </span>
        <div className="min-w-0">
          <h2 className={vrSectionTitle}>Daily Texts</h2>
          <p className={vrSectionSubtitle}>Choose when Coach Pat texts you.</p>
        </div>
      </div>

      {loading ? <p className={`${vrBody} mt-4`}>Loading daily texts…</p> : null}

      {loadError ? (
        <div className="mt-4 space-y-3">
          <p className={utErrorPanel} role="alert">
            {loadError}
          </p>
          <button
            type="button"
            className={utSecondaryBtn}
            onClick={() => void load({ preserveDirty: true })}
          >
            Try again
          </button>
        </div>
      ) : null}

      {view && summary && !loading && !editing ? (
        <div className="mt-5 space-y-5">
          {view.scheduleInvalid ? (
            <p className={utErrorPanel} role="alert">
              The saved schedule could not be read. Retry before saving so a default is not written over it.
            </p>
          ) : (
            <div className="space-y-2">
              <p className={vrBodyLarge}>{summary.status}</p>
              {summary.showSchedule ? (
                <div className="space-y-2">
                  <p className="text-sm font-semibold uppercase tracking-[0.14em] text-[#FF892E]">
                    Your text schedule
                  </p>
                  {summary.headlineTime ? (
                    <p className="font-sans text-4xl font-bold leading-none text-white sm:text-5xl">
                      {summary.headlineTime}
                    </p>
                  ) : null}
                  {summary.pattern ? <p className={vrBodyLarge}>{summary.pattern}</p> : null}
                  {summary.groups.map((group) => (
                    <p key={`${group.days}-${group.time}`} className={vrBodyLarge}>
                      <span className="block font-sans text-3xl font-bold leading-none text-white">
                        {group.time}
                      </span>
                      <span className="mt-1 block">{group.days}</span>
                    </p>
                  ))}
                  {summary.meta ? <p className={vrBodyMuted}>{summary.meta}</p> : null}
                </div>
              ) : null}
              {summary.coachNote ? <p className={vrBody}>{summary.coachNote}</p> : null}
              {summary.caveat ? <p className={vrBody}>{summary.caveat}</p> : null}
              {savedNight ? <p className={vrBody}>{NIGHT_NOTICE}</p> : null}
            </div>
          )}
          {stopped ? (
            <p className={vrBody}>Text START to resume text messages. Text HELP for info.</p>
          ) : null}

          {saveMessage ? (
            <p className={vrBody} role="status">
              {saveMessage}
            </p>
          ) : null}
          {offerRefresh && !editing ? (
            <button
              type="button"
              className={quietBtn}
              onClick={() => void load({ preserveDirty: true })}
            >
              Refresh saved preferences
            </button>
          ) : null}

          {!stopped && !view.scheduleInvalid ? (
            <button type="button" className={primaryBtn} onClick={openEditor}>
              Change my text schedule
            </button>
          ) : null}

          {!stopped ? (
            <div className="space-y-3 border-t border-white/10 pt-5">
              <h3 className="text-xl font-bold text-white">
                {paused ? "Daily texts are paused" : "Need a break?"}
              </h3>
              <p className={vrBody}>
                {paused
                  ? canTextCoach
                    ? "You can still text Coach Pat while your scheduled texts are paused."
                    : "You can resume your daily texts when you are ready."
                  : canTextCoach
                    ? COACH_WHILE_PAUSED
                    : "You can pause your daily texts."}
              </p>
              {paused && view.pauseIndefinite ? (
                <p className={vrBody}>Your texts will stay paused until you turn them back on.</p>
              ) : null}
              {paused && !view.pauseIndefinite && resumePresentation?.calendar_date ? (
                <p className={vrBody}>
                  Your regular text schedule will resume on {resumePresentation.resume_on_label}.
                </p>
              ) : null}
              {paused && !view.pauseIndefinite && resumePresentation?.resume_weekday_enabled === false ? (
                <p className={vrBody}>
                  If that day is off in your schedule, your next text follows your next scheduled day.
                </p>
              ) : null}
              {timedPauseLabel ? (
                <p className={vrBody}>A timed pause is still on until {timedPauseLabel}.</p>
              ) : null}
              {!paused && pauseChooser ? (
                <fieldset className="space-y-3">
                  <legend className="text-lg font-semibold text-white">How long would you like to pause?</legend>
                  <label className="flex min-h-12 items-center gap-3 text-base text-stone-100">
                    <input
                      type="radio"
                      name="pause-length"
                      checked={pauseChoice === "indefinite"}
                      onChange={() => setPauseChoice("indefinite")}
                    />
                    Until I turn them back on.
                  </label>
                  <label className="flex min-h-12 items-center gap-3 text-base text-stone-100">
                    <input
                      type="radio"
                      name="pause-length"
                      checked={pauseChoice === "date"}
                      disabled={!deliveryZone}
                      onChange={() => setPauseChoice("date")}
                    />
                    On a certain date.
                  </label>
                  {!deliveryZone ? (
                    <p className={vrBody}>Confirm your time zone before choosing a resume date.</p>
                  ) : null}
                  {pauseChoice === "date" && deliveryZone ? (
                    <div className="space-y-2">
                      <label htmlFor="resume-on" className="block text-base font-semibold text-white">
                        Resume my texts on
                      </label>
                      <input
                        id="resume-on"
                        type="date"
                        className={utFormField}
                        value={resumeOn}
                        min={earliestResume ?? undefined}
                        onChange={(event) => setResumeOn(event.target.value)}
                      />
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className={primaryBtn}
                    onClick={() => void onPause(pauseChoice === "date" ? "until" : "indefinite")}
                    disabled={pauseSaving || saving || (pauseChoice === "date" && !resumeDateReady)}
                  >
                    {pauseSaving ? "Saving…" : "Pause daily texts"}
                  </button>
                  <button
                    type="button"
                    className={quietBtn}
                    onClick={closePauseChooser}
                    disabled={pauseSaving}
                  >
                    Cancel
                  </button>
                </fieldset>
              ) : (
                <button
                  type="button"
                  className={quietBtn}
                  onClick={() => {
                    if (paused) void onPause("resume");
                    else setPauseChooser(true);
                  }}
                  disabled={pauseSaving || saving}
                  aria-label={paused ? "Resume daily texts" : "Pause daily texts"}
                >
                  {pauseSaving ? "Saving…" : paused ? "Resume daily texts" : "Pause daily texts"}
                </button>
              )}
              {pauseNotice ? <p className={vrBody}>{pauseNotice}</p> : null}
              {pauseError ? (
                <p className={utErrorPanel} role="alert">
                  {pauseError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {view && !loading && editing ? (
        <div className="mt-5 space-y-6">
          <div className="space-y-3">
            <h3 className="text-xl font-bold text-white">Which days?</h3>
            <p className={vrBody}>Choose the days you want to hear from Coach Pat.</p>
            <div className="grid grid-cols-1 gap-3 min-[400px]:grid-cols-2" role="group" aria-label="Days">
              {SMS_WEEKDAYS.map((day) => {
                const selected = schedule[day] != null;
                return (
                  <button
                    key={day}
                    type="button"
                    aria-pressed={selected}
                    disabled={stopped || saving}
                    className={
                      selected
                        ? "flex min-h-14 items-center justify-between gap-3 rounded-xl bg-[#FF892E] px-4 py-3 text-left text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]"
                        : "flex min-h-14 items-center justify-between gap-3 rounded-xl border border-white/30 bg-transparent px-4 py-3 text-left text-stone-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]"
                    }
                    onClick={() => toggleDay(day)}
                  >
                    <span className="text-base font-bold">{DAY_NAMES[day]}</span>
                    <span className="text-base font-semibold">{selected ? "On" : "Off"}</span>
                  </button>
                );
              })}
            </div>
            <p className={vrBody}>
              {enabled === 1 ? "1 day selected" : `${enabled} days selected`}
            </p>
          </div>

          <div className="space-y-3 border-t border-white/10 pt-6">
            <h3 className="text-xl font-bold text-white">What time?</h3>
            {enabled > 0 ? (
              <>
                <div className="space-y-3" role="radiogroup" aria-label="What time?">
                  <label className="flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border border-white/20 px-4 py-3 text-base font-semibold text-stone-100">
                    <input
                      type="radio"
                      name="daily-text-time-mode"
                      className="h-5 w-5 shrink-0 accent-[#FF892E]"
                      checked={sameTime}
                      disabled={stopped || saving}
                      onChange={() => {
                        setSameTime(true);
                        updateSchedule(applySameTimeToEnabledDays(schedule, shared));
                      }}
                    />
                    Same time on every selected day.
                  </label>
                  <label className="flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border border-white/20 px-4 py-3 text-base font-semibold text-stone-100">
                    <input
                      type="radio"
                      name="daily-text-time-mode"
                      className="h-5 w-5 shrink-0 accent-[#FF892E]"
                      checked={!sameTime}
                      disabled={stopped || saving}
                      onChange={() => {
                        setSameTime(false);
                        setScheduleDirty(true);
                        setSaveMessage(null);
                      }}
                    />
                    Choose a different time for each day.
                  </label>
                </div>
                {sameTime ? (
                  <TimeSelect
                    id="daily-text-same-time"
                    label="Time"
                    minute={shared}
                    disabled={stopped || saving}
                    onChange={(minute) =>
                      updateSchedule(applySameTimeToEnabledDays(schedule, minute))
                    }
                  />
                ) : (
                  <div className="space-y-3">
                    {SMS_WEEKDAYS.filter((day) => schedule[day] != null).map((day) => (
                      <TimeSelect
                        key={day}
                        id={`daily-text-${day}`}
                        label={DAY_NAMES[day]}
                        minute={schedule[day] as number}
                        disabled={stopped || saving}
                        onChange={(minute) => updateSchedule({ ...schedule, [day]: minute })}
                      />
                    ))}
                  </div>
                )}
              </>
            ) : (
              <p className={vrBody}>Choose a day above to set a time.</p>
            )}
          </div>

          <div className="space-y-3 border-t border-white/10 pt-6">
            <h3 className="text-xl font-bold text-white">Your time zone</h3>
            <p className={vrBody}>Make sure this matches where you live.</p>
            <label className="block space-y-2" htmlFor="daily-text-timezone">
              <span className="sr-only">Your time zone</span>
              <select
                id="daily-text-timezone"
                className={utFormField}
                value={sourceUnknown && !zoneExplicit ? "" : zone}
                disabled={stopped || saving}
                onChange={(event) => {
                  const choice = explicitTimezoneSelection({ selectedZone: event.target.value });
                  setZone(choice.zone);
                  setZoneExplicit(choice.explicit);
                  setZoneDirty(choice.explicit);
                  setSaveMessage(null);
                }}
              >
                {sourceUnknown && !zoneExplicit ? (
                  <option value="">Eastern Time (not confirmed)</option>
                ) : null}
                {!zone && !(sourceUnknown && !zoneExplicit) ? (
                  <option value="">Time zone unavailable</option>
                ) : null}
                {timezoneChoices(zone || (sourceUnknown ? "America/New_York" : null)).map((option) => (
                  <option key={option.zone} value={option.zone}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {view.scheduleInvalid ? (
            <p className={utErrorPanel} role="alert">
              The saved schedule could not be read. Retry before saving so a default is not written over it.
            </p>
          ) : null}
          {draftNight ? <p className={vrBody}>{NIGHT_NOTICE}</p> : null}
          {saveError ? (
            <p className={utErrorPanel} role="alert">
              {saveError}
            </p>
          ) : null}
          {saveMessage ? <p className={utBody}>{saveMessage}</p> : null}
          {offerRefresh ? (
            <button
              type="button"
              className={quietBtn}
              onClick={() => void load({ preserveDirty: true })}
            >
              Refresh saved preferences
            </button>
          ) : null}

          <div className="space-y-3">
            <button
              type="button"
              className={primaryBtn}
              disabled={!saveAllowed || saving || pauseSaving}
              onClick={() => void onSave()}
            >
              {saving ? "Saving…" : "Save my text schedule"}
            </button>
            <button
              type="button"
              className={quietBtn}
              disabled={saving}
              onClick={onCancelEdit}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function sharedMinute(schedule: SmsWeeklySchedule): number {
  const found = SMS_WEEKDAYS.map((day) => schedule[day]).find((minute) => minute != null);
  return found ?? 7 * 60;
}

function TimeSelect({
  id,
  label,
  minute,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  minute: number;
  disabled: boolean;
  onChange: (minute: number) => void;
}) {
  return (
    <label className="block space-y-2" htmlFor={id}>
      <span className="text-base font-semibold text-stone-100">{label}</span>
      <select
        id={id}
        className={utFormField}
        disabled={disabled}
        value={String(minute)}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {quarterHourMinutes(minute).map((value) => (
          <option key={value} value={value}>
            {formatLocalMinuteLabel(value)}
          </option>
        ))}
      </select>
    </label>
  );
}

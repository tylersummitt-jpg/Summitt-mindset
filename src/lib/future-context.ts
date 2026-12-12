/**
 * Member-owned future context. One list of plans, commitments, and ongoing
 * circumstances. Not standing memory, not a win, and not a reminder queue.
 * OpenAI chooses the words. Code checks shape, dates, versions, and replay.
 */

import { createHash } from "node:crypto";
import { supabaseServer } from "@/lib/supabase-server";
import { lifetimeSourceBlocked, readLifetimeSourceExclusions } from "@/lib/lifetime-source-exclusions";
import { getDateKeyInTimezone } from "@/lib/timezone";
import { wholeCalendarDaysBetweenDayKeys } from "@/lib/v2-cadence";

function futureRequestUuid(parts: string): string {
  const hex = createHash("sha256").update(parts).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  const variantNibble = Number.parseInt(hex[16] ?? "0", 16);
  hex[16] = ["8", "9", "a", "b"][variantNibble % 4] ?? "8";
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export const FUTURE_CONTEXT_MEANING_MAX = 240 as const;
export const FUTURE_CONTEXT_TIMING_NOTE_MAX = 80 as const;
/** Proactive texts see the nearest relevant memories, not the whole list. */
export const FUTURE_CONTEXT_PROACTIVE_LIMIT = 12 as const;
/** Full reactive items, then compact addresses. Beyond this, Stage 9 must retrieve. */
export const FUTURE_CONTEXT_REACTIVE_ITEM_CHARS = 12000 as const;
export const FUTURE_CONTEXT_REACTIVE_OMITTED_CHARS = 12000 as const;
export const FUTURE_CONTEXT_OPS_PER_KIND = 3 as const;
export const FUTURE_CONTEXT_SOON_DAYS = 14 as const;
export const FUTURE_CONTEXT_PAST_FOLLOW_UP_DAYS = 14 as const;

export const FUTURE_CONTEXT_CAPTURE_LAW = `FUTURE CONTEXT

future_context is the active list of meaningful plans, upcoming events, member-stated commitments, and ongoing circumstances already remembered. Each item has context_id and version. Those are addresses. Copy them exactly when you change or close an item.

future_context_changes is null on most turns.

Return a change only when the newest message establishes something worth remembering for later coaching, or clearly changes, cancels, or resolves an item already in the list. Ordinary chatter, logistics, moods, and restatements of an item that is already accurate are null.

A plan is not a win. Do not put it in accomplishments. Closing or resolving an item is not an accomplishment. Accomplishments are decided separately.

Do not copy a pending goal confirmation or a temporary goal adjustment into this list. A member-stated plan about a goal may still be remembered when it does not change that goal's saved statement. A plan whose first day is after the current local date cannot be started later by the temporary overlay. Remember that upcoming plan when it does not change the saved goal, including the week the conversation establishes. When they mean the upcoming week, local_date is upcoming_week_monday and local_date_end is upcoming_week_sunday from the supplied calendar. Do not store the current week when they mean the later one. Do not ask the member to confirm an automatic switch. The regular goal continues until that plan is current. Remembering the plan does not schedule an automatic change. A remembered plan and the saved goal are different. Close or change the plan when they change the plan. Change the goal when they change the goal. Do both only when they authorize both. goal_id is copied from a supplied goal, or null. Never invent an id. When no goal is supplied, goal_id is null.

Use message_for as the clock. Resolve relative timing only when one calendar day follows from the member's words. Tomorrow and this Saturday may be one local_date. Next month or sometime in January is a local_date and local_date_end covering that month, never one invented day. If a relative phrase has more than one reasonable day, such as next Thursday when both this week's Thursday and the Thursday of next week fit, leave both dates null and keep the member's words in timing_note. Do not pick one. If the timing is unclear, leave both dates null and keep a short timing_note in the member's words, or null when they gave no timing.

meaning is one short grounded sentence, not a transcript and not a profile. For a sensitive circumstance, keep only the minimum needed to coach. Do not store diagnoses, legal detail, sexual detail, abuse detail, or a third person's private story. If the member says not to remember or discuss something, close that item when it is listed, and do not remember it. A subject already listed in subject_restrictions as do_not_remember stays restricted on a later mention. Do not remember a new plan about it. If you cannot tell whether a plan is that subject, do not remember it. A clearly unrelated plan may still be remembered.

remember adds a new item. If the list already has this plan, update that item instead of adding another. update replaces that item's meaning and timing. close removes it from active coaching when the member cancels it, resolves it, or does not want it remembered. Copy context_id and version from the supplied item. Do not close or update an item that was not supplied.

items are supplied in full. omitted_items are other active memories in compact form. Both are real. Copy context_id and version from either. unlisted_count means more active memories exist without addresses. They are not gone. Do not remember a new copy of a plan that may be one of those unlisted memories.`;

export const FUTURE_CONTEXT_USE_LAW = `FUTURE CONTEXT
future_context is remembered information, not a reminder queue and not proof that something happened.
Available does not mean mention. Use it only when it is the next best coaching move. A live human situation outranks every remembered plan and every goal.
timing_relation past means the supplied date has passed. It does not mean the event occurred. Say it happened only when the member has said so.
timing_relation unknown means the member did not give a date. freshness says how old that memory is. Do not treat aged or stale information as still current.
When the member used relative wording and did not state a calendar date, keep that wording. Do not announce a resolved calendar date.
Do not announce a future text, a follow-up schedule, or that you will remember. The exact thread shows what was already discussed. Do not ask again about something the member has already resolved or asked you not to discuss.
omitted_items are real. A nonzero unlisted_count means more active memories were not supplied. They are not gone.`;

export type FutureTimingPrecision = "date" | "range" | "unknown";
export type FutureTimingRelation = "upcoming" | "current" | "past" | "unknown";
export type FutureFreshness = "new" | "recent" | "aged" | "stale";
export type FutureCloseReason = "cancelled" | "resolved" | "do_not_remember";

export type FutureContextItem = {
  context_id: string;
  version: number;
  meaning: string;
  timing_note: string | null;
  timing_precision: FutureTimingPrecision;
  local_date: string | null;
  local_date_end: string | null;
  timing_relation: FutureTimingRelation;
  age_days: number;
  freshness: FutureFreshness;
  goal_id: string | null;
  learned_on: string;
};

/** Enough to recognize a memory and to change, cancel, or resolve it. */
export type FutureContextAddress = {
  context_id: string;
  version: number;
  meaning: string;
  timing_relation: FutureTimingRelation;
  local_date: string | null;
  local_date_end: string | null;
  freshness: FutureFreshness;
};

export type FutureContextView = {
  as_of_local_date: string;
  items: FutureContextItem[];
  /** Active memories that did not fit the full list. They exist and can be updated or closed. */
  omitted_items: FutureContextAddress[];
  /** Active memories beyond the compact list. Stage 9 must retrieve them. They exist. */
  unlisted_count: number;
};

export type FutureContextRemember = {
  meaning: string;
  timing_note: string | null;
  local_date: string | null;
  local_date_end: string | null;
  goal_id: string | null;
};

export type FutureContextUpdate = FutureContextRemember & {
  context_id: string;
  expected_version: number;
};

export type FutureContextClose = {
  context_id: string;
  expected_version: number;
  reason: FutureCloseReason;
};

export type FutureContextChanges = {
  remember: FutureContextRemember[];
  update: FutureContextUpdate[];
  close: FutureContextClose[];
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isFutureContextUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function isRealCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

function cleanText(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed || Array.from(trimmed).length > max) return null;
  return trimmed;
}

function cleanDate(raw: unknown): string | null | undefined {
  if (raw == null) return null;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!isRealCalendarDate(trimmed)) return undefined;
  return trimmed;
}

function precisionFromDates(
  start: string | null,
  end: string | null
): FutureTimingPrecision | null {
  if (!start && !end) return "unknown";
  if (start && !end) return "date";
  if (start && end && start <= end) return "range";
  return null;
}

export function futureTimingRelation(args: {
  precision: FutureTimingPrecision;
  localDate: string | null;
  localDateEnd: string | null;
  asOfLocalDate: string;
}): FutureTimingRelation {
  if (args.precision === "unknown" || !args.localDate) return "unknown";
  const end = args.precision === "range" ? args.localDateEnd ?? args.localDate : args.localDate;
  if (args.asOfLocalDate < args.localDate) return "upcoming";
  if (args.asOfLocalDate <= end) return "current";
  return "past";
}

export function futureFreshness(ageDays: number): FutureFreshness {
  if (ageDays < 7) return "new";
  if (ageDays < 30) return "recent";
  if (ageDays < 90) return "aged";
  return "stale";
}

export function projectFutureContextItem(
  row: {
    context_id: string;
    version: number;
    meaning: string;
    timing_note: string | null;
    timing_precision: FutureTimingPrecision;
    local_date: string | null;
    local_date_end: string | null;
    goal_id: string | null;
    learned_on: string;
  },
  asOfLocalDate: string
): FutureContextItem {
  const age = wholeCalendarDaysBetweenDayKeys(row.learned_on, asOfLocalDate);
  return {
    ...row,
    timing_relation: futureTimingRelation({
      precision: row.timing_precision,
      localDate: row.local_date,
      localDateEnd: row.local_date_end,
      asOfLocalDate,
    }),
    age_days: age,
    freshness: futureFreshness(age),
  };
}

function pastAge(item: FutureContextItem, asOf: string): number {
  const end = item.local_date_end ?? item.local_date ?? asOf;
  return wholeCalendarDaysBetweenDayKeys(end, asOf);
}

function daysUntil(day: string | null, asOf: string): number {
  return wholeCalendarDaysBetweenDayKeys(asOf, day ?? asOf);
}

/** Today, soon, recently passed, then ongoing. A long range does not sort by its start. */
function relevanceRank(item: FutureContextItem, asOf: string): number {
  if (item.timing_precision === "date" && item.local_date === asOf) return 0;
  if (
    item.timing_precision === "range" &&
    item.local_date === asOf &&
    item.local_date_end === asOf
  ) {
    return 0;
  }
  if (item.timing_relation === "upcoming") {
    return daysUntil(item.local_date, asOf) <= FUTURE_CONTEXT_SOON_DAYS ? 1 : 4;
  }
  if (item.timing_relation === "past") {
    return pastAge(item, asOf) <= FUTURE_CONTEXT_PAST_FOLLOW_UP_DAYS ? 2 : 6;
  }
  if (item.timing_relation === "current") return 3;
  if (item.freshness === "new" || item.freshness === "recent") return 3;
  if (item.freshness === "aged") return 5;
  return 7;
}

function nearKey(item: FutureContextItem, asOf: string, rank: number): number {
  if (rank === 1 || rank === 4) return daysUntil(item.local_date, asOf);
  if (rank === 2 || rank === 6) return pastAge(item, asOf);
  if (rank === 3 && item.local_date_end) return daysUntil(item.local_date_end, asOf);
  return item.age_days;
}

export function rankFutureContextItems(
  items: FutureContextItem[],
  asOfLocalDate: string
): FutureContextItem[] {
  return [...items].sort((a, b) => {
    const rankA = relevanceRank(a, asOfLocalDate);
    const rankB = relevanceRank(b, asOfLocalDate);
    if (rankA !== rankB) return rankA - rankB;
    const nearA = nearKey(a, asOfLocalDate, rankA);
    const nearB = nearKey(b, asOfLocalDate, rankB);
    if (nearA !== nearB) return nearA - nearB;
    return a.context_id < b.context_id ? -1 : a.context_id > b.context_id ? 1 : 0;
  });
}

function addressOf(item: FutureContextItem): FutureContextAddress {
  return {
    context_id: item.context_id,
    version: item.version,
    meaning: item.meaning,
    timing_relation: item.timing_relation,
    local_date: item.local_date,
    local_date_end: item.local_date_end,
    freshness: item.freshness,
  };
}

export function presentFutureContext(
  items: FutureContextItem[],
  asOfLocalDate: string,
  presentation: "reactive" | "proactive"
): FutureContextView {
  const ranked = rankFutureContextItems(items, asOfLocalDate);
  if (presentation === "proactive") {
    return {
      as_of_local_date: asOfLocalDate,
      items: ranked.slice(0, FUTURE_CONTEXT_PROACTIVE_LIMIT),
      omitted_items: [],
      unlisted_count: Math.max(0, ranked.length - FUTURE_CONTEXT_PROACTIVE_LIMIT),
    };
  }
  const shown: FutureContextItem[] = [];
  const omitted: FutureContextAddress[] = [];
  let shownChars = 2;
  let omittedChars = 2;
  let unlisted = 0;
  for (const item of ranked) {
    const fullChars = JSON.stringify(item).length + 1;
    if (shownChars + fullChars <= FUTURE_CONTEXT_REACTIVE_ITEM_CHARS) {
      shown.push(item);
      shownChars += fullChars;
      continue;
    }
    const compact = addressOf(item);
    const compactChars = JSON.stringify(compact).length + 1;
    if (omittedChars + compactChars <= FUTURE_CONTEXT_REACTIVE_OMITTED_CHARS) {
      omitted.push(compact);
      omittedChars += compactChars;
      continue;
    }
    unlisted += 1;
  }
  return {
    as_of_local_date: asOfLocalDate,
    items: shown,
    omitted_items: omitted,
    unlisted_count: unlisted,
  };
}

export function futureContextFingerprint(
  items: FutureContextItem[]
): string {
  const ordered = [...items].sort((a, b) => (a.context_id < b.context_id ? -1 : 1));
  if (ordered.length === 0) return "future:v1";
  const lines = ordered.map((item) =>
    [
      item.context_id,
      String(item.version),
      item.meaning,
      item.timing_note ?? "",
      item.timing_precision,
      item.local_date ?? "",
      item.local_date_end ?? "",
      item.timing_relation,
      item.freshness,
      item.goal_id ?? "",
    ].join(";")
  );
  return `future:v1 ${lines.join(" || ")}`;
}

export function appendFutureContextFingerprint(goalFingerprint: string, futureFingerprint: string): string {
  return `${goalFingerprint} || ${futureFingerprint}`;
}

function parseRemember(raw: unknown): FutureContextRemember | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const meaning = cleanText(row.meaning, FUTURE_CONTEXT_MEANING_MAX);
  if (!meaning) return null;
  const timing = row.timing_note == null ? null : cleanText(row.timing_note, FUTURE_CONTEXT_TIMING_NOTE_MAX);
  if (row.timing_note != null && timing == null) return null;
  const localDate = cleanDate(row.local_date);
  const localDateEnd = cleanDate(row.local_date_end);
  if (localDate === undefined || localDateEnd === undefined) return null;
  if (!precisionFromDates(localDate, localDateEnd)) return null;
  let goalId: string | null = null;
  if (row.goal_id != null) {
    if (typeof row.goal_id !== "string" || !isFutureContextUuid(row.goal_id.trim())) return null;
    goalId = row.goal_id.trim().toLowerCase();
  }
  return {
    meaning,
    timing_note: timing,
    local_date: localDate,
    local_date_end: localDateEnd,
    goal_id: goalId,
  };
}

export function parseFutureContextChanges(raw: unknown): FutureContextChanges | null {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const keys = Object.keys(row);
  if (keys.some((key) => key !== "remember" && key !== "update" && key !== "close")) return null;
  if (!Array.isArray(row.remember) || !Array.isArray(row.update) || !Array.isArray(row.close)) {
    return null;
  }
  if (
    row.remember.length > FUTURE_CONTEXT_OPS_PER_KIND ||
    row.update.length > FUTURE_CONTEXT_OPS_PER_KIND ||
    row.close.length > FUTURE_CONTEXT_OPS_PER_KIND
  ) {
    return null;
  }
  const remember: FutureContextRemember[] = [];
  for (const item of row.remember) {
    const parsed = parseRemember(item);
    if (!parsed) return null;
    remember.push(parsed);
  }
  const update: FutureContextUpdate[] = [];
  for (const item of row.update) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const base = parseRemember(item);
    const contextId = typeof rec.context_id === "string" ? rec.context_id.trim().toLowerCase() : "";
    const version = rec.expected_version;
    if (!base || !isFutureContextUuid(contextId)) return null;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
    update.push({ ...base, context_id: contextId, expected_version: version });
  }
  const close: FutureContextClose[] = [];
  for (const item of row.close) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const contextId = typeof rec.context_id === "string" ? rec.context_id.trim().toLowerCase() : "";
    const version = rec.expected_version;
    const reason = rec.reason;
    if (!isFutureContextUuid(contextId)) return null;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
    if (reason !== "cancelled" && reason !== "resolved" && reason !== "do_not_remember") return null;
    close.push({ context_id: contextId, expected_version: version, reason });
  }
  if (remember.length === 0 && update.length === 0 && close.length === 0) return null;
  return { remember, update, close };
}

type StoredFutureRow = {
  context_id: string;
  version: number;
  meaning: string;
  timing_note: string | null;
  timing_precision: FutureTimingPrecision;
  local_date: string | null;
  local_date_end: string | null;
  goal_id: string | null;
  learned_at: string;
  source_message_sid?: string | null;
};

function dateOnly(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = value.slice(0, 10);
  return isRealCalendarDate(day) ? day : null;
}

function learnedOnFromTimestamp(value: unknown, timezone: string, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return fallback;
  const local = getDateKeyInTimezone(parsed, timezone);
  return isRealCalendarDate(local) ? local : fallback;
}

async function nonDeletedGoalIds(clerk: string, goalIds: string[]): Promise<Set<string> | null> {
  const live = new Set<string>();
  for (let index = 0; index < goalIds.length; index += 100) {
    const slice = goalIds.slice(index, index + 100);
    const { data, error } = await supabaseServer
      .from("v2_commitment")
      .select("id")
      .eq("clerk_user_id", clerk)
      .is("member_deleted_at", null)
      .in("id", slice);
    if (error) return null;
    for (const row of data ?? []) {
      const id = typeof row.id === "string" ? row.id.trim().toLowerCase() : "";
      if (id) live.add(id);
    }
  }
  return live;
}

export async function loadActiveFutureContext(args: {
  clerkUserId: string;
  asOfLocalDate: string;
  timezone: string;
  presentation: "reactive" | "proactive";
}): Promise<
  | { ok: true; items: FutureContextItem[]; view: FutureContextView; fingerprint: string }
  | { ok: false; error: "database_failure" }
> {
  const clerk = args.clerkUserId.trim();
  if (!clerk || !isRealCalendarDate(args.asOfLocalDate)) {
    return { ok: false, error: "database_failure" };
  }
  const exclusions = await readLifetimeSourceExclusions(clerk);
  const rows: unknown[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseServer
      .from("v2_future_context")
      .select(
        "context_id, version, meaning, timing_note, timing_precision, local_date, local_date_end, goal_id, learned_at, source_message_sid"
      )
      .eq("clerk_user_id", clerk)
      .eq("status", "active")
      .order("context_id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) return { ok: false, error: "database_failure" };
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  const items: FutureContextItem[] = [];
  for (const raw of rows) {
    const row = raw as StoredFutureRow;
    const sourceSid = typeof row.source_message_sid === "string" ? row.source_message_sid.trim() : "";
    if (exclusions.status !== "ready") continue;
    if (sourceSid && lifetimeSourceBlocked(exclusions, "inbound", sourceSid)) continue;
    const contextId = typeof row.context_id === "string" ? row.context_id.trim().toLowerCase() : "";
    const meaning = cleanText(row.meaning, FUTURE_CONTEXT_MEANING_MAX);
    const precision = row.timing_precision;
    if (!isFutureContextUuid(contextId) || !meaning) continue;
    if (precision !== "date" && precision !== "range" && precision !== "unknown") continue;
    if (typeof row.version !== "number" || !Number.isInteger(row.version) || row.version < 1) continue;
    const localDate = dateOnly(row.local_date);
    const localDateEnd = dateOnly(row.local_date_end);
    if (precision === "date" && !localDate) continue;
    if (precision === "range" && (!localDate || !localDateEnd)) continue;
    items.push(
      projectFutureContextItem(
        {
          context_id: contextId,
          version: row.version,
          meaning,
          timing_note: cleanText(row.timing_note, FUTURE_CONTEXT_TIMING_NOTE_MAX),
          timing_precision: precision,
          local_date: precision === "unknown" ? null : localDate,
          local_date_end: precision === "range" ? localDateEnd : null,
          goal_id:
            typeof row.goal_id === "string" && isFutureContextUuid(row.goal_id)
              ? row.goal_id.toLowerCase()
              : null,
          learned_on: learnedOnFromTimestamp(row.learned_at, args.timezone, args.asOfLocalDate),
        },
        args.asOfLocalDate
      )
    );
  }
  const goalIds = [...new Set(items.flatMap((item) => (item.goal_id ? [item.goal_id] : [])))];
  const liveGoals = await nonDeletedGoalIds(clerk, goalIds);
  if (!liveGoals) return { ok: false, error: "database_failure" };
  const grounded = items.map((item) =>
    item.goal_id && liveGoals.has(item.goal_id) ? item : { ...item, goal_id: null }
  );
  return {
    ok: true,
    items: grounded,
    view: presentFutureContext(grounded, args.asOfLocalDate, args.presentation),
    fingerprint: futureContextFingerprint(grounded),
  };
}

export async function persistFutureContextChanges(args: {
  clerkUserId: string;
  messageSid: string;
  learnedAtIso: string;
  changes: FutureContextChanges | null;
  allowedGoalIds: ReadonlySet<string>;
  turn?: { messageSid: string; token: string } | null;
}): Promise<{
  status: "none" | "applied" | "superseded" | "account_deletion_blocked" | "validation_rejected" | "failed";
  reason: string | null;
}> {
  if (!args.changes) return { status: "none", reason: null };
  const clerk = args.clerkUserId.trim();
  const sid = args.messageSid.trim();
  if (!clerk || !sid) return { status: "validation_rejected", reason: "missing_identity" };
  const learnedAt = new Date(args.learnedAtIso);
  if (!Number.isFinite(learnedAt.getTime())) {
    return { status: "validation_rejected", reason: "learned_at" };
  }

  const goalOrNull = (goalId: string | null): string | null => {
    if (!goalId) return null;
    return args.allowedGoalIds.has(goalId) ? goalId : null;
  };

  const remember = args.changes.remember.map((item, index) => {
    const requestId = futureRequestUuid(`${sid}:future:remember:${index}`);
    return {
      context_id: requestId,
      request_id: requestId,
      meaning: item.meaning,
      timing_note: item.timing_note,
      timing_precision: precisionFromDates(item.local_date, item.local_date_end),
      local_date: item.local_date,
      local_date_end: item.local_date_end,
      goal_id: goalOrNull(item.goal_id),
    };
  });
  const update = args.changes.update.map((item, index) => ({
    context_id: item.context_id,
    request_id: futureRequestUuid(`${sid}:future:update:${index}`),
    expected_version: item.expected_version,
    meaning: item.meaning,
    timing_note: item.timing_note,
    timing_precision: precisionFromDates(item.local_date, item.local_date_end),
    local_date: item.local_date,
    local_date_end: item.local_date_end,
    goal_id: goalOrNull(item.goal_id),
  }));
  const close = args.changes.close.map((item, index) => ({
    context_id: item.context_id,
    request_id: futureRequestUuid(`${sid}:future:close:${index}`),
    expected_version: item.expected_version,
    reason: item.reason,
  }));
  if (
    remember.some((item) => !item.timing_precision) ||
    update.some((item) => !item.timing_precision)
  ) {
    return { status: "validation_rejected", reason: "timing" };
  }

  const { data, error } = await supabaseServer.rpc("v2_apply_future_context", {
    p_clerk_user_id: clerk,
    p_message_sid: sid,
    p_learned_at: learnedAt.toISOString(),
    p_operations: { remember, update, close },
    ...(args.turn?.token
      ? { p_turn_message_sid: args.turn.messageSid, p_turn_token: args.turn.token }
      : {}),
  });
  if (error) return { status: "failed", reason: error.message.slice(0, 120) };
  const row = Array.isArray(data) ? data[0] : data;
  const result = row && typeof row === "object" ? (row as { result?: string }).result : null;
  if (result === "applied") return { status: "applied", reason: null };
  if (result === "superseded") return { status: "superseded", reason: "not_applied" };
  if (result === "turn_lost") throw new Error("inbound_turn_lost");
  if (result === "account_deletion_blocked") {
    return { status: "account_deletion_blocked", reason: "account_deletion" };
  }
  return { status: "failed", reason: "malformed_rpc_result" };
}

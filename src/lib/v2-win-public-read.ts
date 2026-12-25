/**
 * Public Victory Room Wins — server-only reads from `public.v2_win`.
 * Service-role via supabaseServer; always scoped by clerk_user_id + status=active.
 * Does not weaken RLS or expose service credentials.
 */

import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import { localDayUtcRange, localMonthUtcRange } from "@/lib/timezone";
import {
  parseGoalDaySnapshot,
  presentActiveGoalCards,
  type GoalDaySnapshot,
  type PresentedActiveGoal,
} from "@/lib/v2-goal-day-completion";
import { readSavedAndHistoricalGoals, type SavedGoalCursor } from "@/lib/v2-goal-operations";
import {
  accomplishmentCalendarDay,
  coachedGoalIdsCompletedOnDay,
  dailyGoalCompletionId,
  explicitAccomplishmentLocalDate,
} from "@/lib/v2-victory-room-progress";
import { enrichPublicWinsWithMedia } from "@/lib/victory-media/enrich-public-wins-with-media";

/** Home "Your Wins" recent card cap. */
export const PUBLIC_WINS_RECENT_LIMIT = 7;

/** All Wins page page size. */
export const PUBLIC_WINS_PAGE_LIMIT = 50;

/** Columns selected from v2_win for public mapping (never returned raw to clients). */
export const PUBLIC_WIN_SELECT_COLUMNS =
  "id, occurred_at, display_title, display_body, supporting_quote, sensitivity_caution, celebration_appropriate, commitment_id, status, updated_at, source_type, user_edited_at, win_kind, display_body_is_archival_detail, occurred_local_date, occurred_time_known" as const;

/** Canonical public Victory type. Unexpected values map to null. */
export type PublicWinKind = "goal_win" | "proud_moment";

/** Month-marker query only — no card fields, quotes, or media. */
export const PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS =
  "id, occurred_at, occurred_local_date, win_kind" as const;

/** Optional Victory Media card presentation — never includes Storage paths. */
export type PublicWinMediaDto = {
  id: string;
  cardUrl: string;
  width: number;
  height: number;
};

export type PublicWinDto = {
  id: string;
  occurredAt: string;
  displayTitle: string;
  displayBody: string;
  /** Sanitized; null when omitted for sensitivity / celebration / blank. */
  supportingQuote: string | null;
  celebrationAppropriate: boolean;
  commitmentId: string | null;
  /** Concurrency token for Delete (and future card mutations). Not shown in UI copy. */
  updatedAt: string;
  /**
   * Presentation owner metadata only — not SMS payload, action_fact, or Win truth.
   * Card body visibility is already applied to `displayBody`; these fields are not required by UI.
   */
  sourceType?: string;
  userEditedAt?: string | null;
  /** Canonical type for card presentation. Null when missing or unexpected. */
  winKind?: PublicWinKind | null;
  /** Explicit calendar day when the victory stored one. Display prefers this over occurredAt. */
  occurredOn?: string | null;
  /** Optional signed card photo; omitted when absent or enrichment failed. */
  media?: PublicWinMediaDto;
};

export type PublicVictorySummaryCounts = {
  totalActiveWins: number;
  totalActiveGoalWins: number;
  totalActiveProudMoments: number;
};

export type PublicVictoryWinsHomeResult = {
  /** Null when either category count fails — never fake zeros. */
  summaryCounts: PublicVictorySummaryCounts | null;
  recentWins: PublicWinDto[];
};

/** Bounded retained Goal Win presence across every status, including hidden rows. */
export type RetainedGoalWinPresence = "none" | "one" | "multiple";

export type PublicWinsCursor = {
  occurredAt: string;
  id: string;
};

export type PublicAllWinsResult = {
  wins: PublicWinDto[];
  /** True when more active Wins exist after this page. */
  hasMore: boolean;
  /** Pass as searchParam `cursor` for the next page; null when no more. */
  nextCursor: string | null;
  pageLimit: number;
};

type WinRow = {
  id: string;
  occurred_at: string;
  display_title: string;
  display_body: string;
  supporting_quote: string | null;
  sensitivity_caution: boolean;
  celebration_appropriate: boolean;
  commitment_id: string | null;
  status: string;
  updated_at: string;
  source_type?: string | null;
  user_edited_at?: string | null;
  win_kind?: string | null;
  display_body_is_archival_detail?: boolean | null;
  occurred_local_date?: string | null;
  occurred_time_known?: boolean | null;
};

function requireClerkUserId(clerkUserId: string): string {
  const id = clerkUserId.trim();
  if (!id) {
    throw new Error("v2_win_public_read_requires_clerk_user_id");
  }
  return id;
}

/**
 * Deterministic public quote rules from persisted fields only.
 * Never substitutes raw inbound SMS.
 */
export function sanitizePublicWinSupportingQuote(args: {
  supportingQuote: string | null | undefined;
  sensitivityCaution: boolean;
  celebrationAppropriate: boolean;
}): string | null {
  if (args.sensitivityCaution) return null;
  if (!args.celebrationAppropriate) return null;
  const q = typeof args.supportingQuote === "string" ? args.supportingQuote.trim() : "";
  return q.length > 0 ? q : null;
}

function normalizeWinSourceType(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function normalizeWinUserEditedAt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function publicWinKindFromUnknown(raw: unknown): PublicWinKind | null {
  return raw === "goal_win" || raw === "proud_moment" ? raw : null;
}

/**
 * Owner-mode for Victory Room card presentation.
 * MANUAL: source_type === "manual"
 * EDITED SYSTEM: user_edited_at is set (typically sms_inbound)
 * UNEDITED SYSTEM: everything else, including sms_inbound with null user_edited_at
 */
export function isMemberOwnedWinPresentation(args: {
  sourceType: string | null | undefined;
  userEditedAt: string | null | undefined;
}): boolean {
  if (normalizeWinSourceType(args.sourceType) === "manual") return true;
  return normalizeWinUserEditedAt(args.userEditedAt) != null;
}

/**
 * Card `displayBody` visibility (server-side only).
 * Manual and user-edited SMS always show stored body.
 * Unedited SMS/AI shows stored body only when display_body_is_archival_detail is exactly true.
 * Missing/invalid marker is treated as false (historical and fallback bodies stay hidden).
 */
export function publicWinCardDisplayBody(args: {
  displayBody: string;
  sourceType: string | null | undefined;
  userEditedAt: string | null | undefined;
  displayBodyIsArchivalDetail?: boolean | null;
}): string {
  const body = args.displayBody.trim();
  if (!body) return "";
  if (normalizeWinSourceType(args.sourceType) === "manual") return body;
  if (normalizeWinUserEditedAt(args.userEditedAt) != null) return body;
  if (args.displayBodyIsArchivalDetail === true) return body;
  return "";
}

export function mapV2WinRowToPublicDto(row: WinRow): PublicWinDto {
  const sourceType = normalizeWinSourceType(row.source_type);
  const userEditedAt = normalizeWinUserEditedAt(row.user_edited_at);
  const occurrenceKnown = row.occurred_time_known !== false;
  const occurredOn = explicitAccomplishmentLocalDate(row.occurred_local_date);
  return {
    id: row.id,
    occurredAt: !occurrenceKnown && !occurredOn ? "" : row.occurred_at,
    displayTitle: row.display_title.trim(),
    displayBody: publicWinCardDisplayBody({
      displayBody: row.display_body,
      sourceType,
      userEditedAt,
      displayBodyIsArchivalDetail: row.display_body_is_archival_detail === true,
    }),
    supportingQuote: sanitizePublicWinSupportingQuote({
      supportingQuote: row.supporting_quote,
      sensitivityCaution: Boolean(row.sensitivity_caution),
      celebrationAppropriate: row.celebration_appropriate !== false,
    }),
    celebrationAppropriate: row.celebration_appropriate !== false,
    commitmentId: row.commitment_id,
    updatedAt: row.updated_at,
    occurredOn,
    sourceType,
    userEditedAt,
    winKind: publicWinKindFromUnknown(row.win_kind),
  };
}

function isWinRow(raw: unknown): raw is WinRow {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.occurred_at === "string" &&
    typeof r.display_title === "string" &&
    typeof r.display_body === "string" &&
    typeof r.updated_at === "string"
  );
}

export function encodePublicWinsCursor(cursor: PublicWinsCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodePublicWinsCursor(raw: string | null | undefined): PublicWinsCursor | null {
  if (raw == null || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const json = Buffer.from(trimmed, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (typeof o.occurredAt !== "string" || !o.occurredAt.trim()) return null;
    if (typeof o.id !== "string" || !o.id.trim()) return null;
    return { occurredAt: o.occurredAt.trim(), id: o.id.trim() };
  } catch {
    return null;
  }
}

/**
 * Embed a filter value in a PostgREST `.or()` / operator expression.
 * Values with reserved characters (`.`, `:`, `,`, `()`, `+`, spaces, etc.) must be
 * double-quoted; `\` and `"` inside the value are escaped per PostgREST grammar.
 * Does not strip or rewrite timestamp/UUID content.
 */
export function quotePostgrestFilterValue(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * PostgREST filter: rows strictly older than (occurredAt, id) under DESC ordering.
 * Tuple: occurred_at < cursor.occurredAt OR (occurred_at = cursor.occurredAt AND id < cursor.id)
 */
export function buildPublicWinsOlderThanOrFilter(cursor: PublicWinsCursor): string {
  const occurred = quotePostgrestFilterValue(cursor.occurredAt);
  const id = quotePostgrestFilterValue(cursor.id);
  return `occurred_at.lt.${occurred},and(occurred_at.eq.${occurred},id.lt.${id})`;
}

type ActiveWinKindCount = "goal_win" | "proud_moment";

async function countActiveWinsByKindForUser(
  clerkUserId: string,
  winKind: ActiveWinKindCount
): Promise<number | null> {
  const { count, error } = await supabaseServer
    .from("v2_win")
    .select("id", { count: "exact", head: true })
    .eq("clerk_user_id", clerkUserId)
    .eq("status", "active")
    .eq("win_kind", winKind);

  if (error) {
    console.error("[v2-win-public-read] active kind count failed", {
      clerk_user_id: clerkUserId,
      win_kind: winKind,
      message: error.message,
    });
    return null;
  }
  return typeof count === "number" ? count : null;
}

/**
 * Member-scoped historical Goal Win presence. Counts qualifying goal_win rows
 * across all goals and statuses, including hidden wins. Reads at most two ids.
 * Null when the read is unusable — never fake a zero.
 */
export async function loadRetainedGoalWinPresenceForUser(
  clerkUserId: string
): Promise<RetainedGoalWinPresence | null> {
  const id = requireClerkUserId(clerkUserId);
  const { data, error } = await supabaseServer
    .from("v2_win")
    .select("id")
    .eq("clerk_user_id", id)
    .eq("win_kind", "goal_win")
    .limit(2);

  if (error) {
    console.error("[v2-win-public-read] retained goal win presence failed", {
      clerk_user_id: id,
      message: error.message,
    });
    return null;
  }
  if (!Array.isArray(data)) return null;
  if (data.length === 0) return "none";
  if (data.length === 1) return "one";
  return "multiple";
}

/** Two exact active counts by canonical win_kind. Null if either query is unusable. */
async function loadActiveWinKindCountsForUser(
  clerkUserId: string
): Promise<{ goal: number; proud: number } | null> {
  const [goal, proud] = await Promise.all([
    countActiveWinsByKindForUser(clerkUserId, "goal_win"),
    countActiveWinsByKindForUser(clerkUserId, "proud_moment"),
  ]);
  if (goal == null || proud == null) return null;
  return { goal, proud };
}

async function fetchActiveWinsPage(args: {
  clerkUserId: string;
  limit: number;
  cursor: PublicWinsCursor | null;
}): Promise<WinRow[]> {
  let query = supabaseServer
    .from("v2_win")
    .select(PUBLIC_WIN_SELECT_COLUMNS)
    .eq("clerk_user_id", args.clerkUserId)
    .eq("status", "active")
    .order("occurred_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(args.limit);

  if (args.cursor) {
    query = query.or(buildPublicWinsOlderThanOrFilter(args.cursor));
  }

  const { data, error } = await query;

  if (error) {
    console.error("[v2-win-public-read] active wins page failed", {
      clerk_user_id: args.clerkUserId,
      message: error.message,
    });
    return [];
  }

  return (data ?? []).filter(isWinRow);
}

export async function loadPublicVictoryWinsForUser(args: {
  clerkUserId: string;
  recentLimit?: number;
}): Promise<PublicVictoryWinsHomeResult> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const recentLimit = Math.max(
    1,
    Math.min(args.recentLimit ?? PUBLIC_WINS_RECENT_LIMIT, PUBLIC_WINS_RECENT_LIMIT)
  );

  const [kindCounts, rows] = await Promise.all([
    loadActiveWinKindCountsForUser(clerkUserId),
    fetchActiveWinsPage({ clerkUserId, limit: recentLimit, cursor: null }),
  ]);

  const recentWins = await enrichPublicWinsWithMedia({
    clerkUserId,
    wins: rows.map(mapV2WinRowToPublicDto),
  });

  const summaryCounts: PublicVictorySummaryCounts | null =
    kindCounts == null
      ? null
      : {
          totalActiveWins: kindCounts.goal + kindCounts.proud,
          totalActiveGoalWins: kindCounts.goal,
          totalActiveProudMoments: kindCounts.proud,
        };

  return {
    summaryCounts,
    recentWins,
  };
}

export async function loadPublicAllWinsForUser(args: {
  clerkUserId: string;
  pageLimit?: number;
  /** Opaque cursor from prior `nextCursor` (searchParam). */
  cursorRaw?: string | null;
}): Promise<PublicAllWinsResult> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const pageLimit = Math.max(
    1,
    Math.min(args.pageLimit ?? PUBLIC_WINS_PAGE_LIMIT, PUBLIC_WINS_PAGE_LIMIT)
  );
  const cursor = decodePublicWinsCursor(args.cursorRaw ?? null);

  const rows = await fetchActiveWinsPage({
    clerkUserId,
    limit: pageLimit + 1,
    cursor,
  });

  const hasMore = rows.length > pageLimit;
  const pageRows = hasMore ? rows.slice(0, pageLimit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last
      ? encodePublicWinsCursor({ occurredAt: last.occurred_at, id: last.id })
      : null;

  const wins = await enrichPublicWinsWithMedia({
    clerkUserId,
    wins: pageRows.map(mapV2WinRowToPublicDto),
  });

  return {
    wins,
    hasMore,
    nextCursor,
    pageLimit,
  };
}

export type VictoryWinMonthDayMarker = {
  count: number;
  hasGoalWin: boolean;
  hasProudMoment: boolean;
};

export type VictoryWinMonthMarkerResult = {
  markers: Record<string, VictoryWinMonthDayMarker>;
};

type MonthMarkerRow = {
  id: string;
  occurred_at: string;
  occurred_local_date?: string | null;
  win_kind?: unknown;
};

function nextMonthKey(monthKey: string): string | null {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!year || month < 1 || month > 12) return null;
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
}

function addMonthMarker(
  markers: Record<string, VictoryWinMonthDayMarker>,
  dayKey: string,
  monthKey: string,
  kind: ReturnType<typeof publicWinKindFromUnknown>
): void {
  if (!dayKey.startsWith(`${monthKey}-`)) return;
  const existing = markers[dayKey];
  if (!existing) {
    markers[dayKey] = {
      count: 1,
      hasGoalWin: kind === "goal_win",
      hasProudMoment: kind === "proud_moment",
    };
    return;
  }
  existing.count += 1;
  if (kind === "goal_win") existing.hasGoalWin = true;
  if (kind === "proud_moment") existing.hasProudMoment = true;
}

/** Instant whose calendar day is the stored local date in US timezones. Ordering still uses occurredAt. */
export function victoryCardDateInstant(win: { occurredAt: string; occurredOn?: string | null }): string {
  if (win.occurredOn && /^\d{4}-\d{2}-\d{2}$/.test(win.occurredOn)) {
    return `${win.occurredOn}T12:00:00.000Z`;
  }
  return win.occurredAt;
}

function isMonthMarkerRow(raw: unknown): raw is MonthMarkerRow {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return typeof r.id === "string" && typeof r.occurred_at === "string";
}

/**
 * Lightweight active-Win markers for one member-local month.
 * Bounded by clerk_user_id + status=active + local month UTC range.
 * No media. No application row cap (range is the bound).
 */
export async function loadVictoryWinMonthMarkersForUser(args: {
  clerkUserId: string;
  timeZone: string;
  monthKey: string;
}): Promise<VictoryWinMonthMarkerResult> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const range = localMonthUtcRange(args.monthKey, args.timeZone);
  if (!range) {
    return { markers: {} };
  }

  const nextMonth = nextMonthKey(args.monthKey);
  if (!nextMonth) return { markers: {} };
  const scoped = () =>
    supabaseServer
      .from("v2_win")
      .select(PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS)
      .eq("clerk_user_id", clerkUserId)
      .eq("status", "active");
  const [dated, timed] = await Promise.all([
    scoped().gte("occurred_local_date", `${args.monthKey}-01`).lt("occurred_local_date", `${nextMonth}-01`),
    scoped().is("occurred_local_date", null).gte("occurred_at", range.startUtcIso).lt("occurred_at", range.endUtcIso),
  ]);

  if (dated.error || timed.error) {
    console.error("[v2-win-public-read] month markers failed", {
      clerk_user_id: clerkUserId,
      message: dated.error?.message ?? timed.error?.message,
    });
    return { markers: {} };
  }

  const markers: Record<string, VictoryWinMonthDayMarker> = {};
  for (const row of [...(dated.data ?? []), ...(timed.data ?? [])]) {
    if (!isMonthMarkerRow(row)) continue;
    const dayKey = accomplishmentCalendarDay({
      occurredAt: row.occurred_at,
      occurredLocalDate: row.occurred_local_date,
      timeZone: args.timeZone,
      timestampFallback: "always",
    });
    if (!dayKey) continue;
    addMonthMarker(markers, dayKey, args.monthKey, publicWinKindFromUnknown(row.win_kind));
  }

  return { markers };
}

/**
 * Page size for one goal's month markers.
 * This stays at the project's saved-goal page maximum, under the hosted
 * PostgREST default of 1000 rows. This repository does not set a lower db-max-rows.
 * The first page also asks for an exact count. A short page whose count is larger
 * is an incomplete month, not an empty one.
 */
export const GOAL_WIN_MARKER_PAGE_SIZE = 100;
const GOAL_WIN_MARKER_MAX_ROWS = 10_000;

async function readGoalWinMarkerBranch(
  openPage: () => PromiseLike<{ data: unknown[] | null; error: { message: string } | null; count: number | null }>,
  nextPage: (from: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>
): Promise<MonthMarkerRow[] | null> {
  const opened = await openPage();
  if (opened.error || typeof opened.count !== "number" || opened.count < 0) return null;
  if (opened.count === 0) return [];
  if (opened.count > GOAL_WIN_MARKER_MAX_ROWS) return null;
  const rows: MonthMarkerRow[] = [];
  const seen = new Set<string>();
  const take = (batch: unknown[] | null): boolean => {
    if (!batch) return false;
    for (const raw of batch) {
      if (!isMonthMarkerRow(raw) || seen.has(raw.id)) return false;
      if (publicWinKindFromUnknown(raw.win_kind) !== "goal_win") return false;
      seen.add(raw.id);
      rows.push(raw);
    }
    return true;
  };
  const firstBatch = opened.data ?? [];
  if (!take(firstBatch)) return null;
  if (firstBatch.length !== Math.min(GOAL_WIN_MARKER_PAGE_SIZE, opened.count)) return null;
  let from = firstBatch.length;
  while (rows.length < opened.count) {
    const next = await nextPage(from);
    if (next.error || !next.data) return null;
    const expected = Math.min(GOAL_WIN_MARKER_PAGE_SIZE, opened.count - rows.length);
    if (next.data.length !== expected || !take(next.data)) return null;
    from += next.data.length;
  }
  return rows.length === opened.count ? rows : null;
}

/**
 * Active Goal Win markers for one owned goal and one member-local month.
 * Null when either branch fails or a later page cannot complete the exact count.
 * A successful empty month is an empty marker map.
 */
export async function loadGoalWinMonthMarkersForCommitment(args: {
  clerkUserId: string;
  commitmentId: string;
  timeZone: string;
  monthKey: string;
}): Promise<VictoryWinMonthMarkerResult | null> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const commitmentId = args.commitmentId.trim();
  const range = localMonthUtcRange(args.monthKey, args.timeZone);
  const nextMonth = nextMonthKey(args.monthKey);
  if (!commitmentId || !range || !nextMonth) return null;

  const filtered = (headCount: boolean) => {
    const query = supabaseServer
      .from("v2_win")
      .select(
        PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS,
        headCount ? { count: "exact" } : undefined
      )
      .eq("clerk_user_id", clerkUserId)
      .eq("commitment_id", commitmentId)
      .eq("status", "active")
      .eq("win_kind", "goal_win");
    return query;
  };
  const page = (
    headCount: boolean,
    from: number,
    apply: (query: ReturnType<typeof filtered>) => ReturnType<typeof filtered>
  ) =>
    apply(filtered(headCount))
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + GOAL_WIN_MARKER_PAGE_SIZE - 1);

  const datedFilter = (query: ReturnType<typeof filtered>) =>
    query.gte("occurred_local_date", `${args.monthKey}-01`).lt("occurred_local_date", `${nextMonth}-01`);
  const timedFilter = (query: ReturnType<typeof filtered>) =>
    query.is("occurred_local_date", null).gte("occurred_at", range.startUtcIso).lt("occurred_at", range.endUtcIso);

  const [dated, timed] = await Promise.all([
    readGoalWinMarkerBranch(
      () => page(true, 0, datedFilter),
      (from) => page(false, from, datedFilter)
    ),
    readGoalWinMarkerBranch(
      () => page(true, 0, timedFilter),
      (from) => page(false, from, timedFilter)
    ),
  ]);
  if (!dated || !timed) return null;

  const markers: Record<string, VictoryWinMonthDayMarker> = {};
  const seen = new Set<string>();
  for (const row of [...dated, ...timed]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const dayKey = accomplishmentCalendarDay({
      occurredAt: row.occurred_at,
      occurredLocalDate: row.occurred_local_date,
      timeZone: args.timeZone,
      timestampFallback: "always",
    });
    if (!dayKey) continue;
    addMonthMarker(markers, dayKey, args.monthKey, "goal_win");
  }
  return { markers };
}

/**
 * Full public DTOs for one member-local day, with existing media enrichment.
 * An explicit occurred_local_date selects the calendar day. A win without one
 * belongs to the day only when occurred_at is inside the member-local UTC range.
 * The two sets are merged by id. Fail closed to [] when the range cannot be resolved.
 */
export async function loadPublicVictoryWinsForUserLocalDay(args: {
  clerkUserId: string;
  timeZone: string;
  dayKey: string;
}): Promise<PublicWinDto[]> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const range = localDayUtcRange(args.dayKey, args.timeZone);
  if (!range) {
    return [];
  }

  const scoped = () =>
    supabaseServer
      .from("v2_win")
      .select(PUBLIC_WIN_SELECT_COLUMNS)
      .eq("clerk_user_id", clerkUserId)
      .eq("status", "active");
  const [dated, timed] = await Promise.all([
    scoped()
      .eq("occurred_local_date", args.dayKey)
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(PUBLIC_WINS_PAGE_LIMIT),
    scoped()
      .is("occurred_local_date", null)
      .gte("occurred_at", range.startUtcIso)
      .lt("occurred_at", range.endUtcIso)
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(PUBLIC_WINS_PAGE_LIMIT),
  ]);

  if (dated.error || timed.error) {
    console.error("[v2-win-public-read] local-day wins failed", {
      clerk_user_id: clerkUserId,
      message: dated.error?.message ?? timed.error?.message,
    });
    return [];
  }

  const byId = new Map<string, WinRow>();
  for (const row of [...(dated.data ?? []), ...(timed.data ?? [])]) {
    if (!isWinRow(row) || byId.has(row.id)) continue;
    byId.set(row.id, row);
  }
  const ordered = [...byId.values()]
    .sort((a, b) => {
      if (a.occurred_at !== b.occurred_at) return a.occurred_at < b.occurred_at ? 1 : -1;
      if (a.id !== b.id) return a.id < b.id ? 1 : -1;
      return 0;
    })
    .slice(0, PUBLIC_WINS_PAGE_LIMIT);
  const dtos = ordered.map(mapV2WinRowToPublicDto);
  return enrichPublicWinsWithMedia({
    clerkUserId,
    wins: dtos,
  });
}

/**
 * Active Goal Wins for one owned goal on one member-local day.
 * Null when the day cannot be resolved or either branch fails.
 * The card list keeps the existing public page bound and is not the month marker source.
 */
export async function loadPublicGoalWinsForCommitmentLocalDay(args: {
  clerkUserId: string;
  commitmentId: string;
  timeZone: string;
  dayKey: string;
}): Promise<PublicWinDto[] | null> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const commitmentId = args.commitmentId.trim();
  const range = localDayUtcRange(args.dayKey, args.timeZone);
  if (!commitmentId || !range) return null;

  const scoped = () =>
    supabaseServer
      .from("v2_win")
      .select(PUBLIC_WIN_SELECT_COLUMNS)
      .eq("clerk_user_id", clerkUserId)
      .eq("commitment_id", commitmentId)
      .eq("status", "active")
      .eq("win_kind", "goal_win");
  const [dated, timed] = await Promise.all([
    scoped()
      .eq("occurred_local_date", args.dayKey)
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(PUBLIC_WINS_PAGE_LIMIT),
    scoped()
      .is("occurred_local_date", null)
      .gte("occurred_at", range.startUtcIso)
      .lt("occurred_at", range.endUtcIso)
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(PUBLIC_WINS_PAGE_LIMIT),
  ]);
  if (dated.error || timed.error) return null;

  const byId = new Map<string, WinRow>();
  for (const row of [...(dated.data ?? []), ...(timed.data ?? [])]) {
    if (!isWinRow(row) || byId.has(row.id)) continue;
    if (row.commitment_id !== commitmentId || publicWinKindFromUnknown(row.win_kind) !== "goal_win") continue;
    byId.set(row.id, row);
  }
  const ordered = [...byId.values()]
    .sort((a, b) => {
      if (a.occurred_at !== b.occurred_at) return a.occurred_at < b.occurred_at ? 1 : -1;
      if (a.id !== b.id) return a.id < b.id ? 1 : -1;
      return 0;
    })
    .slice(0, PUBLIC_WINS_PAGE_LIMIT);
  return enrichPublicWinsWithMedia({
    clerkUserId,
    wins: ordered.map(mapV2WinRowToPublicDto),
  });
}

/**
 * Distinct coached goals with an active Goal Win on the member's local day.
 * Null when the day cannot be resolved or the read fails. Partials and Proud Moments are excluded.
 */
export async function loadGoalWinCommitmentIdsOnLocalDay(args: {
  clerkUserId: string;
  commitmentIds: string[];
  timeZone: string;
  dayKey: string;
}): Promise<Set<string> | null> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const ids = [...new Set(args.commitmentIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) return new Set();
  const range = localDayUtcRange(args.dayKey, args.timeZone);
  if (!range) return null;

  const scoped = () =>
    supabaseServer
      .from("v2_win")
      .select("commitment_id")
      .eq("clerk_user_id", clerkUserId)
      .eq("status", "active")
      .eq("win_kind", "goal_win")
      .in("commitment_id", ids);

  const [byTime, byDate] = await Promise.all([
    scoped()
      .is("occurred_local_date", null)
      .gte("occurred_at", range.startUtcIso)
      .lt("occurred_at", range.endUtcIso),
    scoped().eq("occurred_local_date", args.dayKey),
  ]);
  if (byTime.error || byDate.error) {
    console.error("[v2-win-public-read] local-day goal wins failed", {
      clerk_user_id: clerkUserId,
    });
    return null;
  }

  const rows = [...(byTime.data ?? []), ...(byDate.data ?? [])].map((row) => {
    const commitmentId =
      row && typeof row === "object" && typeof (row as { commitment_id?: unknown }).commitment_id === "string"
        ? (row as { commitment_id: string }).commitment_id
        : null;
    return { commitmentId, winKind: "goal_win" };
  });
  return new Set(coachedGoalIdsCompletedOnDay(ids, rows));
}

/** Exact active Goal Win counts. A null value means that goal's count could not be read. */
export async function countActiveGoalWinsForCommitments(args: {
  clerkUserId: string;
  commitmentIds: string[];
}): Promise<Map<string, number | null>> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const ids = [...new Set(args.commitmentIds.map((id) => id.trim()).filter(Boolean))];
  const counts = new Map<string, number | null>();
  await Promise.all(
    ids.map(async (commitmentId) => {
      const { count, error } = await supabaseServer
        .from("v2_win")
        .select("id", { count: "exact", head: true })
        .eq("clerk_user_id", clerkUserId)
        .eq("commitment_id", commitmentId)
        .eq("status", "active")
        .eq("win_kind", "goal_win");
      if (error || typeof count !== "number") {
        console.error("[v2-win-public-read] goal win count failed", {
          clerk_user_id: clerkUserId,
        });
        counts.set(commitmentId, null);
        return;
      }
      counts.set(commitmentId, count);
    })
  );
  return counts;
}

/** Active Goal Wins for one owned goal. Null when the read fails. */
export async function loadPublicGoalWinsForCommitment(args: {
  clerkUserId: string;
  commitmentId: string;
  limit?: number;
}): Promise<PublicWinDto[] | null> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const commitmentId = args.commitmentId.trim();
  if (!commitmentId) return null;
  const limit = Math.max(1, Math.min(args.limit ?? PUBLIC_WINS_PAGE_LIMIT, PUBLIC_WINS_PAGE_LIMIT));
  const { data, error } = await supabaseServer
    .from("v2_win")
    .select(PUBLIC_WIN_SELECT_COLUMNS)
    .eq("clerk_user_id", clerkUserId)
    .eq("commitment_id", commitmentId)
    .eq("status", "active")
    .eq("win_kind", "goal_win")
    .order("occurred_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);
  if (error) {
    console.error("[v2-win-public-read] goal wins failed", { clerk_user_id: clerkUserId });
    return null;
  }
  const dtos = (data ?? []).filter(isWinRow).map(mapV2WinRowToPublicDto);
  return enrichPublicWinsWithMedia({ clerkUserId, wins: dtos });
}

/** Shared goal-day snapshots for the current goals. Null when the read fails. */
export async function loadGoalDaySnapshots(args: {
  clerkUserId: string;
  commitmentIds: string[];
  timeZone: string;
  dayKey: string;
}): Promise<Map<string, GoalDaySnapshot> | null> {
  const clerkUserId = requireClerkUserId(args.clerkUserId);
  const ids = [...new Set(args.commitmentIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) return new Map();
  const range = localDayUtcRange(args.dayKey, args.timeZone);
  if (!range) return null;
  const { data, error } = await supabaseServer.rpc("v2_goal_day_completion_snapshots", {
    p_clerk_user_id: clerkUserId,
    p_items: ids.map((commitmentId) => ({
      commitment_id: commitmentId,
      daily_accomplishment_id: dailyGoalCompletionId(commitmentId, args.dayKey),
    })),
    p_day_key: args.dayKey,
    p_day_start: range.startUtcIso,
    p_day_end: range.endUtcIso,
  });
  if (error || !Array.isArray(data)) {
    console.error("[v2-win-public-read] goal day snapshots failed", { clerk_user_id: clerkUserId });
    return null;
  }
  const snapshots = new Map<string, GoalDaySnapshot>();
  for (const item of data) {
    if (!item || typeof item !== "object") return null;
    const commitmentId =
      typeof (item as { commitment_id?: unknown }).commitment_id === "string"
        ? (item as { commitment_id: string }).commitment_id
        : "";
    const snapshot = parseGoalDaySnapshot((item as { snapshot?: unknown }).snapshot);
    if (!commitmentId || !snapshot) return null;
    snapshots.set(commitmentId, snapshot);
  }
  if (ids.some((id) => !snapshots.has(id))) return null;
  return snapshots;
}

/** Matches the snapshot batch maximum. Do not raise this without chunking. */
export const OTHER_GOALS_PAGE_SIZE = 10;

export type OtherGoalCompletionPage =
  | {
      ok: true;
      goals: PresentedActiveGoal[];
      hasMore: boolean;
      nextCursor: SavedGoalCursor | null;
    }
  | { ok: false; error: "invalid_input" | "database_failure" };

/**
 * One page of paused, non-deleted goals and their selected-day snapshots.
 * Lifetime counts come from the snapshot. This does not count wins per goal.
 */
export async function readOtherGoalCompletionPage(args: {
  clerkUserId: string;
  dayKey: string;
  timeZone: string;
  cursor?: SavedGoalCursor | null;
}): Promise<OtherGoalCompletionPage> {
  const page = await readSavedAndHistoricalGoals({
    clerkUserId: args.clerkUserId,
    pageSize: OTHER_GOALS_PAGE_SIZE,
    cursor: args.cursor ?? null,
    savedForLaterOnly: true,
  });
  if (!page.ok) {
    return {
      ok: false,
      error: page.error === "database_failure" ? "database_failure" : "invalid_input",
    };
  }
  const snapshots = await loadGoalDaySnapshots({
    clerkUserId: args.clerkUserId,
    commitmentIds: page.goals.map((goal) => goal.id),
    timeZone: args.timeZone,
    dayKey: args.dayKey,
  });
  if (page.goals.length > 0 && snapshots == null) {
    return { ok: false, error: "database_failure" };
  }
  return {
    ok: true,
    goals: presentActiveGoalCards({
      roster: page.goals.map((goal) => ({
        id: goal.id,
        behaviorStatement: goal.behaviorStatement,
        overarchingObjective: goal.overarchingObjective ?? null,
        objectivePosture: goal.objectivePosture ?? null,
        cadenceKind: goal.cadenceKind,
      })),
      snapshots: snapshots ?? new Map(),
      dayKey: args.dayKey,
    }),
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

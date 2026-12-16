import { isGoalUuid, isPreservedGoalTimestamp, type ManagedGoalCard } from "@/lib/manage-goal-purpose";

export const AMBIGUOUS_CHANGE = "We could not confirm that change.";
export const AMBIGUOUS_CREATE = "We could not confirm that your goal was saved.";
export const CREATE_RETRY_NOTE = "Retrying the original save will not create a duplicate goal.";
export const CREATE_MAYBE_SAVED =
  "This goal may already have been saved. Manage My Goals shows the goals currently on your lists.";
export const SAVED_UNVERIFIED = "Your goal was saved. Current goals could not be verified.";
export const UNVERIFIED_GOALS = "Current goals could not be verified.";

export type GoalWriteResult =
  | { status: "saved"; updatedAt: string | null }
  | { status: "rejected"; code: string; error: string }
  | { status: "ambiguous" };

/** Canonical outcomes that establish the writer did not apply this request. */
const NO_WRITE_CODES = new Set([
  "needs_outgoing",
  "single_active",
  "stale",
  "deleted",
  "pending",
  "deletion",
  "not_found",
  "invalid_input",
  "conflict_status",
  "sms_consent",
  "receipt_missing",
]);

export function createRequestTracker() {
  let requestId = crypto.randomUUID();
  let lastKey: string | null = null;
  return {
    idFor(payload: unknown) {
      const key = JSON.stringify(payload);
      if (lastKey !== null && lastKey !== key) requestId = crypto.randomUUID();
      lastKey = key;
      return requestId;
    },
    rotate() {
      requestId = crypto.randomUUID();
      lastKey = null;
    },
    current() {
      return requestId;
    },
  };
}

export async function postGoalOperation(body: Record<string, unknown>): Promise<GoalWriteResult> {
  let response: Response;
  try {
    response = await fetch("/api/v2/goals/operate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(body),
    });
  } catch {
    return { status: "ambiguous" };
  }
  let payload: { ok?: unknown; error?: unknown; code?: unknown; updatedAt?: unknown } | null = null;
  try {
    payload = (await response.json()) as { ok?: unknown; error?: unknown; code?: unknown; updatedAt?: unknown };
  } catch {
    payload = null;
  }
  if (response.status === 502 || response.status === 504 || response.status === 503) return { status: "ambiguous" };
  if (response.ok && payload?.ok === true) {
    return {
      status: "saved",
      updatedAt: typeof payload.updatedAt === "string" ? payload.updatedAt : null,
    };
  }
  const error = payload && typeof payload.error === "string" ? payload.error.trim() : "";
  const code = payload && typeof payload.code === "string" ? payload.code : "";
  // 400, 401, and 403 from this route are decided before the writer runs.
  if ((response.status === 400 || response.status === 401 || response.status === 403) && payload?.ok === false && error) {
    return { status: "rejected", code: code || "rejected", error };
  }
  if (response.status === 409 && payload?.ok === false && error && NO_WRITE_CODES.has(code)) {
    return { status: "rejected", code, error };
  }
  return { status: "ambiguous" };
}

export type ManagedRead =
  | { ok: true; view: "active"; cap: number | null; goals: ManagedGoalCard[] }
  | { ok: true; view: "paused"; goals: ManagedGoalCard[]; hasMore: boolean; nextCursor: { createdAt: string; id: string } | null }
  | { ok: true; view: "goal"; goal: ManagedGoalCard | null }
  | { ok: false };

function readCard(value: unknown): ManagedGoalCard | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !isGoalUuid(row.id)) return null;
  if (typeof row.behaviorStatement !== "string" || !row.behaviorStatement.trim()) return null;
  if (row.cadenceKind !== "daily" && row.cadenceKind !== "non_daily") return null;
  if (row.status !== "active" && row.status !== "paused") return null;
  if (typeof row.updatedAt !== "string" || !isPreservedGoalTimestamp(row.updatedAt)) return null;
  if (typeof row.createdAt !== "string" || !isPreservedGoalTimestamp(row.createdAt)) return null;
  if (row.goalWinCount != null && (typeof row.goalWinCount !== "number" || !Number.isInteger(row.goalWinCount) || row.goalWinCount < 0)) {
    return null;
  }
  const purpose = row.overarchingObjective;
  const posture = row.objectivePosture;
  return {
    id: row.id,
    behaviorStatement: row.behaviorStatement,
    overarchingObjective: typeof purpose === "string" ? purpose : null,
    objectivePosture: typeof posture === "string" ? posture : null,
    cadenceKind: row.cadenceKind,
    status: row.status,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    goalWinCount: typeof row.goalWinCount === "number" ? row.goalWinCount : null,
  };
}

function readCards(value: unknown): ManagedGoalCard[] | null {
  if (!Array.isArray(value)) return null;
  const cards: ManagedGoalCard[] = [];
  for (const entry of value) {
    const card = readCard(entry);
    if (!card) return null;
    cards.push(card);
  }
  return cards;
}

export async function readManagedView(query: string): Promise<ManagedRead> {
  let response: Response;
  try {
    response = await fetch(`/api/v2/goals/operate?${query}`, { cache: "no-store" });
  } catch {
    return { ok: false };
  }
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed = (await response.json()) as unknown;
    payload = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    payload = null;
  }
  if (!response.ok || !payload || payload.ok !== true) return { ok: false };
  if (payload.view === "active") {
    const goals = readCards(payload.goals);
    if (!goals) return { ok: false };
    const cap = payload.cap;
    if (cap != null && (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1)) return { ok: false };
    return { ok: true, view: "active", cap: typeof cap === "number" ? cap : null, goals };
  }
  if (payload.view === "paused") {
    const goals = readCards(payload.goals);
    if (!goals || typeof payload.hasMore !== "boolean") return { ok: false };
    const cursor = payload.nextCursor;
    if (cursor == null) return { ok: true, view: "paused", goals, hasMore: payload.hasMore, nextCursor: null };
    if (!cursor || typeof cursor !== "object") return { ok: false };
    const createdAt = (cursor as { createdAt?: unknown }).createdAt;
    const id = (cursor as { id?: unknown }).id;
    if (typeof createdAt !== "string" || typeof id !== "string") return { ok: false };
    if (!isPreservedGoalTimestamp(createdAt) || !isGoalUuid(id)) return { ok: false };
    return { ok: true, view: "paused", goals, hasMore: payload.hasMore, nextCursor: { createdAt, id } };
  }
  if (payload.view === "goal") {
    if (payload.goal == null) return { ok: true, view: "goal", goal: null };
    const goal = readCard(payload.goal);
    if (!goal) return { ok: false };
    return { ok: true, view: "goal", goal };
  }
  return { ok: false };
}

export function dedupeGoals(goals: ManagedGoalCard[]): ManagedGoalCard[] {
  const seen = new Set<string>();
  const rows: ManagedGoalCard[] = [];
  for (const goal of goals) {
    const id = goal.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push(goal);
  }
  return rows;
}

import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";

export const MANAGEMENT_OTHER_GOAL_PAGE_SIZE = 10;
export const MANAGEMENT_PURPOSE_MIN = 2;
export const MANAGEMENT_PURPOSE_MAX = 500;
export const MANAGEMENT_ROSTER_MAX = 8;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type PurposeWrite =
  | { posture: "established"; text: string }
  | { posture: "none"; text: null };

export type ReviewedRosterItem = {
  id: string;
  updatedAt: string;
};

export type ManagedGoalCard = {
  id: string;
  behaviorStatement: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  cadenceKind: "daily" | "non_daily";
  status: "active" | "paused";
  updatedAt: string;
  createdAt: string;
  goalWinCount: number | null;
};

/** Collapse whitespace, then trim. This is not a reading of the words. */
export function collapseThenTrim(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function isPreservedGoalTimestamp(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !isValidOccurredOnDateKey(match[1])) return false;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  return hour <= 23 && minute <= 59 && second <= 60;
}

/**
 * Omit means send neither purpose argument.
 * none is an explicit clear. A restored normalized value is omit, not a new event.
 * A real text change is established, including when the stored posture was achieved.
 */
export function purposeWriteForSave(args: {
  mode: "create" | "edit";
  originalText: string | null;
  entered: string;
}): PurposeWrite | null {
  const next = collapseThenTrim(args.entered);
  if (args.mode === "create") {
    if (!next) return null;
    return { posture: "established", text: next };
  }
  const original = collapseThenTrim(args.originalText ?? "");
  if (next === original) return null;
  if (!next) {
    if (!original) return null;
    return { posture: "none", text: null };
  }
  return { posture: "established", text: next };
}

/** Keep the stored Action Goal when the edit only changes whitespace. */
export function actionForSave(original: string | null, entered: string): string {
  const next = collapseThenTrim(entered);
  if (original != null && next === collapseThenTrim(original)) return original;
  return next;
}

export function readExplicitPurpose(
  body: Record<string, unknown>
): { state: "omit" } | { state: "invalid" } | { state: "write"; purpose: PurposeWrite } {
  const hasPosture = Object.prototype.hasOwnProperty.call(body, "objectivePosture");
  const hasText = Object.prototype.hasOwnProperty.call(body, "objectiveText");
  if (!hasPosture && !hasText) return { state: "omit" };
  if (!hasPosture || !hasText) return { state: "invalid" };
  if (body.objectivePosture === "none") {
    if (body.objectiveText != null && body.objectiveText !== "") return { state: "invalid" };
    return { state: "write", purpose: { posture: "none", text: null } };
  }
  if (body.objectivePosture !== "established" || typeof body.objectiveText !== "string") {
    return { state: "invalid" };
  }
  const text = collapseThenTrim(body.objectiveText);
  if (text.length < MANAGEMENT_PURPOSE_MIN || text.length > MANAGEMENT_PURPOSE_MAX) {
    return { state: "invalid" };
  }
  return { state: "write", purpose: { posture: "established", text } };
}

export function readReviewedRoster(
  body: Record<string, unknown>
): { state: "omit" } | { state: "invalid" } | { state: "roster"; items: ReviewedRosterItem[] } {
  if (!Object.prototype.hasOwnProperty.call(body, "expectedActiveRoster")) return { state: "omit" };
  const value = body.expectedActiveRoster;
  if (!Array.isArray(value) || value.length < 1 || value.length > MANAGEMENT_ROSTER_MAX) {
    return { state: "invalid" };
  }
  const seen = new Set<string>();
  const items: ReviewedRosterItem[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { state: "invalid" };
    const record = entry as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== 2 || !keys.includes("id") || !keys.includes("updatedAt")) return { state: "invalid" };
    if (typeof record.id !== "string" || typeof record.updatedAt !== "string") return { state: "invalid" };
    const id = record.id.trim();
    if (!UUID_RE.test(id) || !isPreservedGoalTimestamp(record.updatedAt)) return { state: "invalid" };
    const key = id.toLowerCase();
    if (seen.has(key)) return { state: "invalid" };
    seen.add(key);
    items.push({ id, updatedAt: record.updatedAt });
  }
  return { state: "roster", items };
}

export function isGoalUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

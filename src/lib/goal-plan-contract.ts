/**
 * Structured goal-plan contract.
 * The database executor is the authority. This module describes the payload
 * the server persists before execution. It does not interpret member language
 * and it does not mint receipts.
 *
 * Authorization state is required. A missing state is not authorized and it is
 * not pending. The caller supplies the state the server policy already decided.
 */

export const GOAL_PLAN_OPERATION_CEILING = 32;

export const GOAL_PLAN_OPERATION_TYPES = [
  "create_active",
  "create_saved",
  "refine",
  "pause",
  "reactivate",
  "complete",
  "replace_new",
  "replace_saved",
  "delete",
  "purpose",
] as const;

export type GoalPlanOperationType = (typeof GOAL_PLAN_OPERATION_TYPES)[number];

export type GoalPlanCadence = "daily" | "non_daily";

export const GOAL_PLAN_OPERATION_KEYS = [
  "op_id",
  "type",
  "depends_on",
  "alias",
  "action",
  "title",
  "cadence",
  "target_goal_id",
  "target_alias",
  "incoming_goal_id",
  "incoming_alias",
  "expected_updated_at",
  "incoming_expected_updated_at",
  "purpose_posture",
  "purpose_text",
] as const;

export const GOAL_PLAN_CANONICAL_KEYS = [
  "version",
  "plan_id",
  "originating_message_sid",
  "roster_precondition",
  "operations",
] as const;

export const GOAL_PLAN_AUTHORIZATION_KEYS = [
  "version",
  "state",
  "plan_id",
  "originating_message_sid",
  "canonical",
] as const;

export type GoalPlanOperation = {
  op_id: string;
  type: GoalPlanOperationType;
  depends_on: string[];
  alias: string | null;
  action: string | null;
  title: string | null;
  cadence: GoalPlanCadence | null;
  target_goal_id: string | null;
  target_alias: string | null;
  incoming_goal_id: string | null;
  incoming_alias: string | null;
  expected_updated_at: string | null;
  incoming_expected_updated_at: string | null;
  purpose_posture: string | null;
  purpose_text: string | null;
};

export type GoalPlanCanonical = {
  version: "goal_plan_v1";
  plan_id: string;
  originating_message_sid: string;
  roster_precondition: string[] | null;
  operations: GoalPlanOperation[];
};

export type GoalPlanAuthorizationState = "pending" | "authorized" | "withdraw" | "supersede";

export type GoalPlanAuthorization = {
  version: "goal_plan_authorization_v1";
  state: GoalPlanAuthorizationState;
  plan_id: string;
  originating_message_sid: string;
  canonical: GoalPlanCanonical;
};

export type GoalPlanOperationInput = Partial<Omit<GoalPlanOperation, "op_id" | "type">> & {
  op_id: string;
  type: GoalPlanOperationType;
};

const OP_ID = /^[a-z][a-z0-9_]{0,15}$/;
const ALIAS = /^new:[1-9][0-9]{0,2}$/;
const UUID_TEXT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_TEXT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const PURPOSE_POSTURES = ["established", "none", "declined", "deferred", "achieved"] as const;
const TEXT_POSTURES = new Set(["established", "achieved"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function chars(value: string): number {
  return Array.from(value).length;
}

function blank(value: string): boolean {
  return value.trim() === "";
}

function collapsed(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function sameKeys(value: Record<string, unknown>, keys: readonly string[]): "ok" | "missing" | "extra" {
  const present = Object.keys(value);
  if (present.some((key) => !keys.includes(key))) return "extra";
  if (keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) return "missing";
  return "ok";
}

function shareKeys(operation: GoalPlanOperation): string[] {
  return [
    operation.alias,
    operation.target_goal_id,
    operation.target_alias,
    operation.incoming_goal_id,
    operation.incoming_alias,
  ].filter((key): key is string => typeof key === "string" && key !== "");
}

function sharesTarget(left: GoalPlanOperation, right: GoalPlanOperation): boolean {
  const keys = new Set(shareKeys(left));
  return shareKeys(right).some((key) => keys.has(key));
}

function reaches(operations: GoalPlanOperation[], fromId: string, targetId: string): boolean {
  const byId = new Map(operations.map((operation) => [operation.op_id, operation]));
  const seen = new Set<string>();
  const stack = [...(byId.get(fromId)?.depends_on ?? [])];
  while (stack.length > 0) {
    const next = stack.pop();
    if (!next || seen.has(next)) continue;
    if (next === targetId) return true;
    seen.add(next);
    stack.push(...(byId.get(next)?.depends_on ?? []));
  }
  return false;
}

/**
 * Later operations that touch an earlier operation's goal wait for that earlier
 * operation. A later-listed producer is left alone when the earlier consumer
 * already depends on it, so the link does not become a cycle.
 */
export function withRequiredSharedDependencies(operations: GoalPlanOperation[]): GoalPlanOperation[] {
  const next = operations.map((operation) => ({ ...operation, depends_on: [...operation.depends_on] }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let later = 1; later < next.length; later += 1) {
      for (let earlier = 0; earlier < later; earlier += 1) {
        const before = next[earlier];
        const after = next[later];
        if (!before || !after || !sharesTarget(before, after)) continue;
        if (reaches(next, before.op_id, after.op_id) || reaches(next, after.op_id, before.op_id)) continue;
        after.depends_on.push(before.op_id);
        changed = true;
      }
    }
  }
  return next;
}

export function goalPlanOperation(input: GoalPlanOperationInput): GoalPlanOperation {
  return {
    op_id: input.op_id,
    type: input.type,
    depends_on: input.depends_on ?? [],
    alias: input.alias ?? null,
    action: input.action ?? null,
    title: input.title ?? null,
    cadence: input.cadence ?? null,
    target_goal_id: input.target_goal_id ?? null,
    target_alias: input.target_alias ?? null,
    incoming_goal_id: input.incoming_goal_id ?? null,
    incoming_alias: input.incoming_alias ?? null,
    expected_updated_at: input.expected_updated_at ?? null,
    incoming_expected_updated_at: input.incoming_expected_updated_at ?? null,
    purpose_posture: input.purpose_posture ?? null,
    purpose_text: input.purpose_text ?? null,
  };
}

export function buildGoalPlanAuthorization(args: {
  planId: string;
  originatingMessageSid: string;
  state: GoalPlanAuthorizationState;
  rosterPrecondition?: string[] | null;
  operations: GoalPlanOperationInput[];
}): GoalPlanAuthorization {
  const canonical: GoalPlanCanonical = {
    version: "goal_plan_v1",
    plan_id: args.planId,
    originating_message_sid: args.originatingMessageSid,
    roster_precondition: args.rosterPrecondition ?? null,
    operations: withRequiredSharedDependencies(args.operations.map((operation) => goalPlanOperation(operation))),
  };
  return {
    version: "goal_plan_authorization_v1",
    state: args.state,
    plan_id: args.planId,
    originating_message_sid: args.originatingMessageSid,
    canonical,
  };
}

export function decisionCarriesGoalPlan(decision: object): boolean {
  return isObject((decision as { goal_plan_authorization?: unknown }).goal_plan_authorization);
}

function versionText(value: unknown): boolean {
  return typeof value === "string" && VERSION_TEXT.test(value) && !Number.isNaN(Date.parse(value));
}

function stringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

type Check = { ok: true } | { ok: false; reason: string };

function fail(reason: string): Check {
  return { ok: false, reason };
}

function checkOperation(operation: Record<string, unknown>, operations: Record<string, unknown>[]): Check {
  const keyShape = sameKeys(operation, GOAL_PLAN_OPERATION_KEYS);
  if (keyShape === "extra") return fail("unsupported");
  if (keyShape === "missing") return fail("incomplete");
  if (typeof operation.op_id !== "string" || !OP_ID.test(operation.op_id)) return fail("incomplete");
  if (typeof operation.type !== "string" || !GOAL_PLAN_OPERATION_TYPES.includes(operation.type as GoalPlanOperationType)) {
    return fail("unsupported");
  }
  if (!Array.isArray(operation.depends_on) || operation.depends_on.some((dep) => typeof dep !== "string")) {
    return fail("incomplete");
  }
  const type = operation.type;
  const alias = operation.alias;
  const action = operation.action;
  const title = operation.title;
  const cadence = operation.cadence;
  const targetId = operation.target_goal_id;
  const targetAlias = operation.target_alias;
  const incomingId = operation.incoming_goal_id;
  const incomingAlias = operation.incoming_alias;
  const expected = operation.expected_updated_at;
  const incomingExpected = operation.incoming_expected_updated_at;
  const posture = operation.purpose_posture;
  const purposeText = operation.purpose_text;
  if (!stringOrNull(alias) || !stringOrNull(action) || !stringOrNull(title) || !stringOrNull(cadence)) {
    return fail("incomplete");
  }
  if (!stringOrNull(targetId) || !stringOrNull(targetAlias) || !stringOrNull(incomingId) || !stringOrNull(incomingAlias)) {
    return fail("incomplete");
  }
  if (!stringOrNull(expected) || !stringOrNull(incomingExpected) || !stringOrNull(posture) || !stringOrNull(purposeText)) {
    return fail("incomplete");
  }
  if (action != null && blank(action)) return fail("incomplete");
  if (title != null && blank(title)) return fail("incomplete");
  if (purposeText != null && blank(purposeText)) return fail("incomplete");
  if (alias != null && !ALIAS.test(alias)) return fail("ambiguous_alias");
  if (targetId != null && targetAlias != null) return fail("ambiguous_alias");
  if (incomingId != null && incomingAlias != null) return fail("ambiguous_alias");
  if (targetId != null && !UUID_TEXT.test(targetId)) return fail("incomplete");
  if (incomingId != null && !UUID_TEXT.test(incomingId)) return fail("incomplete");
  if (expected != null && !versionText(expected)) return fail("incomplete");
  if (incomingExpected != null && !versionText(incomingExpected)) return fail("incomplete");
  if (cadence != null && cadence !== "daily" && cadence !== "non_daily") return fail("incomplete");
  if (action != null && chars(action) > 4000) return fail("resource_ceiling");
  if (title != null && chars(title) > 200) return fail("resource_ceiling");
  if (purposeText != null && chars(purposeText) > 500) return fail("resource_ceiling");

  const hasTarget = targetId != null || targetAlias != null;
  const producer = (name: string | null): boolean =>
    name != null &&
    operations.some((candidate) => {
      if (candidate === operation || candidate.alias !== name) return false;
      const deps = operation.depends_on as string[];
      return (
        deps.includes(String(candidate.op_id)) &&
        (candidate.type === "create_active" || candidate.type === "create_saved" || candidate.type === "replace_new")
      );
    });

  if (targetAlias != null && !producer(targetAlias)) return fail("invalid_dependency");
  if (incomingAlias != null && !producer(incomingAlias)) return fail("invalid_dependency");
  if (targetId != null && expected == null) return fail("incomplete");
  if (targetAlias != null && expected != null) return fail("unsupported");
  if (incomingId != null && incomingExpected == null) return fail("incomplete");
  if (incomingAlias != null && incomingExpected != null) return fail("unsupported");

  if (type === "create_active" || type === "create_saved") {
    if (alias == null || action == null || title == null || cadence == null) return fail("incomplete");
    if (targetId || targetAlias || incomingId || incomingAlias || expected || incomingExpected || posture || purposeText) {
      return fail("unsupported");
    }
  }
  if (type === "pause" || type === "complete" || type === "reactivate" || type === "delete") {
    if (!hasTarget) return fail("incomplete");
    if (alias || action || title || cadence || incomingId || incomingAlias || posture || purposeText) return fail("unsupported");
  }
  if (type === "refine") {
    if (!hasTarget) return fail("incomplete");
    if (action == null && cadence == null && title == null) return fail("incomplete");
    if (alias || incomingId || incomingAlias || posture || purposeText) return fail("unsupported");
  }
  if (type === "replace_new") {
    if (alias == null || action == null || title == null || cadence == null || !hasTarget) return fail("incomplete");
    if (incomingId || incomingAlias || posture || purposeText) return fail("unsupported");
  }
  if (type === "replace_saved") {
    if (!hasTarget || (incomingId == null && incomingAlias == null)) return fail("incomplete");
    if (alias || action || title || cadence || posture || purposeText) return fail("unsupported");
  }
  if (type === "purpose") {
    if (!hasTarget || posture == null || !PURPOSE_POSTURES.includes(posture as (typeof PURPOSE_POSTURES)[number])) {
      return fail("incomplete");
    }
    if (TEXT_POSTURES.has(posture)) {
      if (purposeText == null || chars(collapsed(purposeText)) < 2) return fail("incomplete");
    } else if (purposeText != null) {
      return fail("unsupported");
    }
    if (alias || action || title || cadence || incomingId || incomingAlias) return fail("unsupported");
  }
  return { ok: true };
}

export function validateGoalPlanAuthorization(value: unknown): Check {
  if (!isObject(value)) return fail("incomplete");
  const authKeys = sameKeys(value, GOAL_PLAN_AUTHORIZATION_KEYS);
  if (authKeys === "extra") return fail("unsupported");
  if (authKeys === "missing") return fail("incomplete");
  if (value.version !== "goal_plan_authorization_v1") return fail("incomplete");
  if (value.state !== "pending" && value.state !== "authorized" && value.state !== "withdraw" && value.state !== "supersede") {
    return fail("incomplete");
  }
  if (typeof value.plan_id !== "string" || !UUID_TEXT.test(value.plan_id)) return fail("incomplete");
  if (typeof value.originating_message_sid !== "string" || value.originating_message_sid.trim() === "") {
    return fail("incomplete");
  }
  if (!isObject(value.canonical)) return fail("incomplete");
  const canonical = value.canonical;
  const canonicalKeys = sameKeys(canonical, GOAL_PLAN_CANONICAL_KEYS);
  if (canonicalKeys === "extra") return fail("unsupported");
  if (canonicalKeys === "missing") return fail("incomplete");
  if (canonical.version !== "goal_plan_v1") return fail("incomplete");
  if (canonical.plan_id !== value.plan_id) return fail("incomplete");
  if (canonical.originating_message_sid !== value.originating_message_sid) return fail("incomplete");
  if (canonical.roster_precondition !== null) {
    if (!Array.isArray(canonical.roster_precondition)) return fail("incomplete");
    const roster = canonical.roster_precondition;
    if (roster.some((id) => typeof id !== "string" || !UUID_TEXT.test(id))) return fail("incomplete");
    if (new Set(roster).size !== roster.length) return fail("incomplete");
  }
  if (!Array.isArray(canonical.operations)) return fail("incomplete");
  if (canonical.operations.length === 0) return fail("incomplete");
  if (canonical.operations.length > GOAL_PLAN_OPERATION_CEILING) return fail("resource_ceiling");

  const ids = new Set<string>();
  const aliases = new Set<string>();
  const records: Record<string, unknown>[] = [];
  for (const [index, operation] of canonical.operations.entries()) {
    if (!isObject(operation)) return fail("incomplete");
    if (typeof operation.type !== "string") return fail("incomplete");
    if (!GOAL_PLAN_OPERATION_TYPES.includes(operation.type as GoalPlanOperationType)) return fail("unsupported");
    const checked = checkOperation(operation, canonical.operations.filter(isObject));
    if (!checked.ok) return checked;
    if (ids.has(String(operation.op_id))) return fail("duplicate_op");
    ids.add(String(operation.op_id));
    if (typeof operation.alias === "string") {
      if (aliases.has(operation.alias)) return fail("ambiguous_alias");
      aliases.add(operation.alias);
    }
    records.push(operation);
  }

  const byId = new Map(records.map((operation) => [String(operation.op_id), operation]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (opId: string): boolean => {
    if (visited.has(opId)) return true;
    if (visiting.has(opId)) return false;
    visiting.add(opId);
    const operation = byId.get(opId);
    const deps = operation && Array.isArray(operation.depends_on) ? operation.depends_on : [];
    for (const dep of deps) {
      if (typeof dep !== "string" || !ids.has(dep) || dep === opId || !visit(dep)) return false;
    }
    visiting.delete(opId);
    visited.add(opId);
    return true;
  };
  for (const opId of ids) {
    if (!visit(opId)) return fail("cyclic");
  }

  const ordered = records.map((operation) => goalPlanOperation(operation as GoalPlanOperationInput));
  for (let later = 1; later < ordered.length; later += 1) {
    for (let earlier = 0; earlier < later; earlier += 1) {
      const before = ordered[earlier];
      const after = ordered[later];
      if (!before || !after || !sharesTarget(before, after)) continue;
      if (!reaches(ordered, before.op_id, after.op_id) && !reaches(ordered, after.op_id, before.op_id)) {
        return fail("order_conflict");
      }
    }
  }
  return { ok: true };
}

const STRIP_UNLESS_STORED = ["text_schedule_result", "goal_plan_receipt", "goal_plan_resolution"] as const;
const KEEP_STORED = ["text_schedule_plan"] as const;

/**
 * Copies server-owned decision keys from the locked row.
 * Schedule plans stay caller-supplied when the row has none, matching the saver.
 * Receipts and resolutions are removed when the row does not already have them.
 */
export function applyAuthoritativeDecisionKeys<T extends Record<string, unknown>>(
  incoming: T,
  current: unknown
): T {
  const next: Record<string, unknown> = { ...incoming };
  const row = isObject(current) ? current : {};
  for (const key of STRIP_UNLESS_STORED) {
    const existing = row[key];
    if (isObject(existing)) next[key] = existing;
    else delete next[key];
  }
  for (const key of KEEP_STORED) {
    const existing = row[key];
    if (isObject(existing)) next[key] = existing;
  }
  return next as T;
}

/**
 * Server-owned canonical plan. The semantic result names meaning.
 * This module mints plan identity, copies exact versions, and chooses authority.
 * It does not read member English.
 */

import { createHash } from "node:crypto";
import {
  buildGoalPlanAuthorization,
  validateGoalPlanAuthorization,
  type GoalPlanAuthorization,
  type GoalPlanOperationInput,
  type GoalPlanOperationType,
} from "@/lib/goal-plan-contract";
import {
  allocationAllowsTemporary,
  type SolGoalChangeSemanticResult,
  type SolGoalSemanticOperation,
} from "@/lib/sol-goal-change-semantic";

export type GoalPlanSourceGoal = {
  id: string;
  updated_at: string;
  status: string;
  statement: string;
  title: string | null;
  cadence: "daily" | "non_daily";
};

export function goalPlanBodySha256(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

const TITLE_MAX = 200;
const PENDING_MS = 7 * 24 * 60 * 60 * 1000;

export type BuiltGoalPlan =
  | { kind: "none" }
  | { kind: "clarification"; summary: string }
  | { kind: "confirm"; planId: string }
  | {
      kind: "held";
      held: GoalPlanHeld;
      predecessors: Record<string, { status: "superseded" | "withdrawn"; plan_id: string }> | null;
      clarification: string | null;
    }
  | {
      kind: "predecessors";
      predecessors: Record<string, { status: "superseded" | "withdrawn"; plan_id: string }>;
    }
  | {
      kind: "pending";
      authorization: GoalPlanAuthorization;
      pending: { plan_id: string; created_at: string; expires_at: string };
      clarification: string | null;
    }
  | {
      kind: "authorized";
      authorization: GoalPlanAuthorization;
      predecessors: Record<string, { status: "superseded" | "withdrawn"; plan_id: string }> | null;
      clarification: string | null;
      held: GoalPlanHeld | null;
    };

export type GoalPlanHeld = {
  version: "goal_plan_held_v1";
  plan_id: string;
  originating_message_sid: string;
  expires_at: string;
  confirmation_text: string;
  operations: GoalPlanAuthorization["canonical"]["operations"];
};

function titleFrom(operation: SolGoalSemanticOperation): string | null {
  const title = operation.title?.trim() || operation.action?.trim() || "";
  if (!title) return null;
  return title.length <= TITLE_MAX ? title : title.slice(0, TITLE_MAX).trim();
}

const NEW_GOAL_ALIAS = /^new:[1-9][0-9]{0,2}$/;
const NEW_GOAL_TYPES = new Set(["create_active", "create_saved", "replace_new"]);

function nextInternalAlias(used: Set<string>, reserved: Set<string>): string | null {
  for (let number = 1; number <= 999; number += 1) {
    const alias = `new:${number}`;
    if (!used.has(alias) && !reserved.has(alias)) return alias;
  }
  return null;
}

function referencedNewGoalAliases(operations: SolGoalSemanticOperation[]): Set<string> {
  const reserved = new Set<string>();
  const keep = (value: string | null | undefined) => {
    const text = value?.trim() ?? "";
    if (NEW_GOAL_ALIAS.test(text)) reserved.add(text);
  };
  for (const operation of operations) {
    keep(operation.target_alias);
    keep(operation.incoming_alias);
    for (const dependency of operation.depends_on ?? []) keep(dependency);
  }
  return reserved;
}

function producerIdsByAlias(operations: GoalPlanOperationInput[]): Map<string, string[]> {
  const byAlias = new Map<string, string[]>();
  for (const operation of operations) {
    if (!NEW_GOAL_TYPES.has(operation.type)) continue;
    const alias = operation.alias?.trim() ?? "";
    if (!NEW_GOAL_ALIAS.test(alias)) continue;
    const owners = byAlias.get(alias) ?? [];
    owners.push(operation.op_id);
    byAlias.set(alias, owners);
  }
  return byAlias;
}

/**
 * A dependency may name the unique producer by its new-goal alias.
 * That alias becomes the producer operation id. An operation id stays.
 * A missing, duplicate, or self reference stays unchanged and is rejected later.
 */
function normalizeDependencyAliases(
  operation: GoalPlanOperationInput,
  producers: Map<string, string[]>
): void {
  const next: string[] = [];
  for (const dependency of operation.depends_on ?? []) {
    const owners = producers.get(dependency.trim());
    const owner = owners?.length === 1 ? owners[0] : null;
    const resolved = owner && owner !== operation.op_id ? owner : dependency;
    if (resolved !== dependency && next.includes(resolved)) continue;
    next.push(resolved);
  }
  operation.depends_on = next;
}

/**
 * A new goal needs an internal label so later operations can point at it.
 * The member does not supply that label. A well-formed unused `new:N` that
 * arrived on this same operation, with no dependency and no other owner, is
 * that label. Anything that names another operation stays untouched.
 */
function claimNewGoalAlias(
  operation: SolGoalSemanticOperation,
  used: Set<string>,
  reserved: Set<string>
): { alias: string | null; incoming_alias: string | null } {
  if (!NEW_GOAL_TYPES.has(operation.type)) {
    return { alias: operation.alias, incoming_alias: operation.incoming_alias };
  }
  const supplied = operation.alias?.trim() ?? "";
  if (supplied) return { alias: operation.alias, incoming_alias: operation.incoming_alias };
  const incoming = operation.incoming_alias?.trim() ?? "";
  const depends = operation.depends_on ?? [];
  if (
    NEW_GOAL_ALIAS.test(incoming) &&
    !operation.incoming_goal_id &&
    depends.length === 0 &&
    !used.has(incoming)
  ) {
    used.add(incoming);
    return { alias: incoming, incoming_alias: null };
  }
  if (incoming || operation.incoming_goal_id) {
    return { alias: null, incoming_alias: operation.incoming_alias };
  }
  const hasTarget = Boolean(operation.goal_id || operation.target_alias);
  const complete =
    Boolean(operation.action?.trim() && titleFrom(operation) && operation.cadence) &&
    (operation.type !== "replace_new" || hasTarget);
  if (!complete) return { alias: null, incoming_alias: null };
  const minted = nextInternalAlias(used, reserved);
  if (minted) used.add(minted);
  return { alias: minted, incoming_alias: null };
}

function dependsOnBlocked(operation: GoalPlanOperationInput, blocked: Set<string>, byId: Map<string, GoalPlanOperationInput>): boolean {
  const seen = new Set<string>();
  const stack = [...(operation.depends_on ?? [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (blocked.has(current)) return true;
    stack.push(...(byId.get(current)?.depends_on ?? []));
  }
  return false;
}

export function buildGoalPlanFromSemantic(args: {
  planId: string;
  originatingMessageSid: string;
  semantic: SolGoalChangeSemanticResult;
  goals: GoalPlanSourceGoal[];
  activeGoalIds: string[];
  nowMs: number;
  suppliedPlanIds: string[];
}): BuiltGoalPlan {
  const operations = args.semantic.operations ?? [];
  if (operations.length === 0) {
    if (args.semantic.confirms_plan_id && args.suppliedPlanIds.includes(args.semantic.confirms_plan_id)) {
      return { kind: "confirm", planId: args.semantic.confirms_plan_id };
    }
    if (args.semantic.supersedes_plan_id && args.suppliedPlanIds.includes(args.semantic.supersedes_plan_id)) {
      const status = args.semantic.disposition === "withdrawal" ? "withdrawn" as const : "superseded" as const;
      return {
        kind: "predecessors",
        predecessors: {
          [args.semantic.supersedes_plan_id]: { status, plan_id: args.semantic.supersedes_plan_id },
        },
      };
    }
    return { kind: "none" };
  }
  if (args.semantic.disposition === "incomplete") {
    return { kind: "clarification", summary: "I need the rest of that request before I change anything." };
  }
  const byId = new Map(args.goals.map((goal) => [goal.id, goal]));
  const missing: string[] = [];
  const executable: GoalPlanOperationInput[] = [];
  const pendingDeletes: GoalPlanOperationInput[] = [];
  const blocked = new Set<string>();
  const grouped = new Map<string, SolGoalSemanticOperation[]>();
  for (const operation of operations) {
    const key = operation.group?.trim() || "";
    const list = grouped.get(key) ?? [];
    list.push(operation);
    grouped.set(key, list);
  }
  const blockedGroups = new Set<string>();
  const usedAliases = new Set<string>();
  const reservedAliases = referencedNewGoalAliases(operations);
  for (const operation of operations) {
    const supplied = operation.alias?.trim() ?? "";
    if (NEW_GOAL_ALIAS.test(supplied)) usedAliases.add(supplied);
  }

  for (const operation of operations) {
    if (operation.authority === "explore") {
      blocked.add(operation.op_id);
      blockedGroups.add(operation.group?.trim() || "");
      continue;
    }
    if (operation.authority === "proposal" && operation.type !== "delete") {
      blocked.add(operation.op_id);
      blockedGroups.add(operation.group?.trim() || "");
      missing.push(operation.missing?.trim() || "which goal");
      continue;
    }
    if (operation.authority === "missing" || operation.missing) {
      blocked.add(operation.op_id);
      blockedGroups.add(operation.group?.trim() || "");
      missing.push(operation.missing?.trim() || "which goal");
      continue;
    }
    const goal = operation.goal_id ? byId.get(operation.goal_id) : null;
    if (operation.goal_id && !goal) {
      blocked.add(operation.op_id);
      blockedGroups.add(operation.group?.trim() || "");
      missing.push("which goal");
      continue;
    }
    if (operation.incoming_goal_id && !byId.has(operation.incoming_goal_id)) {
      blocked.add(operation.op_id);
      blockedGroups.add(operation.group?.trim() || "");
      missing.push("which saved goal");
      continue;
    }
    const version = goal?.updated_at ?? null;
    if ((operation.goal_id || operation.incoming_goal_id) && !version && operation.goal_id) {
      blocked.add(operation.op_id);
      blockedGroups.add(operation.group?.trim() || "");
      missing.push("which goal");
      continue;
    }
    const incoming = operation.incoming_goal_id ? byId.get(operation.incoming_goal_id) : null;
    const claimed = claimNewGoalAlias(operation, usedAliases, reservedAliases);
    const input: GoalPlanOperationInput = {
      op_id: operation.op_id,
      type: operation.type as GoalPlanOperationType,
      depends_on: operation.depends_on,
      alias: claimed.alias,
      action: operation.type === "refine" && !operation.action?.trim() ? null : operation.action,
      title: operation.type === "refine" ? operation.title : titleFrom(operation),
      cadence: operation.cadence,
      target_goal_id: operation.target_alias ? null : operation.goal_id,
      target_alias: operation.target_alias,
      incoming_goal_id: claimed.incoming_alias ? null : operation.incoming_goal_id,
      incoming_alias: claimed.incoming_alias,
      expected_updated_at: operation.target_alias ? null : version,
      incoming_expected_updated_at: claimed.incoming_alias ? null : incoming?.updated_at ?? null,
      purpose_posture: operation.purpose_posture,
      purpose_text: operation.purpose_text,
    };
    if (operation.type === "create_active" || operation.type === "create_saved" || operation.type === "replace_new") {
      if (!input.action || !input.title || !input.cadence) {
        blocked.add(operation.op_id);
        blockedGroups.add(operation.group?.trim() || "");
        missing.push("the action and how often");
        continue;
      }
    }
    if (operation.type === "delete") {
      pendingDeletes.push(input);
      continue;
    }
    executable.push(input);
  }

  const producers = producerIdsByAlias([...executable, ...pendingDeletes]);
  for (const operation of executable) normalizeDependencyAliases(operation, producers);
  for (const operation of pendingDeletes) normalizeDependencyAliases(operation, producers);

  const dropped = new Set<string>();
  for (const [key, list] of grouped) {
    const groupBlocked = blockedGroups.has(key) || list.some((operation) => blocked.has(operation.op_id));
    if (groupBlocked) {
      for (const operation of list) dropped.add(operation.op_id);
    }
  }
  const kept = executable.filter((operation) => !dropped.has(operation.op_id));
  const keptDeletes = pendingDeletes.filter((operation) => !dropped.has(operation.op_id));
  executable.length = 0;
  executable.push(...kept);
  pendingDeletes.length = 0;
  pendingDeletes.push(...keptDeletes);

  const executableById = new Map(executable.map((operation) => [operation.op_id, operation]));
  const independent = executable.filter((operation) => !dependsOnBlocked(operation, blocked, executableById));
  const heldBack = executable.length !== independent.length;
  const clarification = missing.length > 0
    ? `I still need ${Array.from(new Set(missing)).join(", ")}.`
    : heldBack
      ? "I can do the part that stands on its own. The rest is waiting on something I don't have yet."
      : null;

  const predecessors =
    args.semantic.supersedes_plan_id && args.suppliedPlanIds.includes(args.semantic.supersedes_plan_id)
      ? {
          [args.semantic.supersedes_plan_id]: {
            status: args.semantic.disposition === "withdrawal" ? "withdrawn" as const : "superseded" as const,
            plan_id: args.semantic.supersedes_plan_id,
          },
        }
      : null;

  const heldInputs = [...pendingDeletes];
  for (const operation of independent) {
    const source = operations.find((item) => item.op_id === operation.op_id);
    const key = source?.group?.trim() || "";
    const list = grouped.get(key) ?? [];
    if (list.some((item) => item.type === "delete")) heldInputs.push(operation);
  }
  const heldOnlyIds = new Set(heldInputs.map((operation) => operation.op_id));
  const ordinary = independent.filter((operation) => !heldOnlyIds.has(operation.op_id));
  const confirmation = deletionConfirmationText(heldInputs, args.goals);
  if (heldInputs.length > 0 && !confirmation) {
    return { kind: "clarification", summary: "I can show that deletion in goal management. It is too much to confirm in one text." };
  }
  const held = heldInputs.length > 0 && confirmation
    ? heldRecord(args, heldInputs, confirmation)
    : null;

  if (ordinary.length === 0 && held) {
    return { kind: "held", held, predecessors, clarification: confirmation };
  }

  if (independent.length === 0 && pendingDeletes.length === 1 && pendingDeletes[0]) {
    const authorization = buildGoalPlanAuthorization({
      planId: args.planId,
      originatingMessageSid: args.originatingMessageSid,
      state: "pending",
      operations: pendingDeletes,
    });
    if (!validateGoalPlanAuthorization(authorization).ok) {
      return { kind: "clarification", summary: clarification ?? "I need a clearer goal before I delete one." };
    }
    return {
      kind: "pending",
      authorization,
      pending: {
        plan_id: args.planId,
        created_at: new Date(args.nowMs).toISOString(),
        expires_at: new Date(args.nowMs + PENDING_MS).toISOString(),
      },
      clarification,
    };
  }

  if (independent.length === 0) {
    if (args.semantic.disposition === "conversation" || args.semantic.disposition === "exploration" || operations.every((operation) => operation.authority === "explore")) {
      return { kind: "none" };
    }
    return { kind: "clarification", summary: clarification ?? "Tell me which goal you mean." };
  }

  const rosterWide = args.semantic.roster_scope === "all_active" && args.activeGoalIds.length > 0;
  const authorization = buildGoalPlanAuthorization({
    planId: args.planId,
    originatingMessageSid: args.originatingMessageSid,
    state: "authorized",
    rosterPrecondition: rosterWide ? [...args.activeGoalIds].sort() : null,
    operations: ordinary,
  });
  if (!validateGoalPlanAuthorization(authorization).ok) {
    return { kind: "clarification", summary: clarification ?? "I need a clearer goal before I change one." };
  }
  return {
    kind: "authorized",
    authorization,
    predecessors,
    clarification,
    held,
  };
}

function deletionConfirmationText(operations: GoalPlanOperationInput[], goals: GoalPlanSourceGoal[]): string | null {
  if (operations.length === 0) return null;
  const lines = operations.map((operation) => {
    const goal = goals.find((item) => item.id === operation.target_goal_id);
    const name = goal?.statement?.trim() || goal?.title?.trim() || "";
    if (operation.target_goal_id && !name) return null;
    const label = name ? `"${name}"` : operation.alias ?? operation.op_id;
    if (operation.type === "delete") return `delete ${label}`;
    if (operation.type === "pause") return `pause ${label}`;
    return `${operation.type} ${label}`;
  });
  if (lines.some((line) => line == null)) return null;
  const text = `Please confirm: ${lines.join("; ")}. Goal Wins stay. Reply yes to do exactly that, or no to keep the goals.`;
  return text.length <= 900 ? text : null;
}

function heldRecord(
  args: { planId: string; originatingMessageSid: string; nowMs: number },
  operations: GoalPlanOperationInput[],
  confirmation: string
): GoalPlanHeld | null {
  const hex = createHash("sha256").update(`held:${args.originatingMessageSid}`).digest("hex");
  const planId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const authorization = buildGoalPlanAuthorization({
    planId,
    originatingMessageSid: args.originatingMessageSid,
    state: "authorized",
    operations,
  });
  if (!validateGoalPlanAuthorization(authorization).ok) return null;
  return {
    version: "goal_plan_held_v1",
    plan_id: planId,
    originating_message_sid: args.originatingMessageSid,
    expires_at: new Date(args.nowMs + PENDING_MS).toISOString(),
    confirmation_text: confirmation,
    operations: authorization.canonical.operations,
  };
}

export type AcceptedGoalAuthority = {
  goal_interpretation: SolGoalChangeSemanticResult;
  goal_change: SolGoalChangeSemanticResult | null;
  goal_plan_authorization: GoalPlanAuthorization | null;
  goal_plan_held: GoalPlanHeld | null;
  goal_plan_predecessors: Record<string, { status: "superseded" | "withdrawn"; plan_id: string }> | null;
  goal_plan_pending: { plan_id: string; created_at: string; expires_at: string } | null;
  goal_plan_confirmed_origin: { plan_id: string; originating_message_sid: string } | null;
  clarification: string | null;
};

/**
 * The relationship turn and the application-path test both use this.
 * It is the production construction of accepted goal authority.
 */
/**
 * Execution authority is a purpose operation the model already marked authorized.
 * A dependency that names that operation's known existing target is redundant.
 * Every other dependency stays, so canonical validation can reject it.
 * Objective fields do not create a purpose operation.
 * Clarification leaves the interpretation untouched.
 */
function withValidatedPurposeOperation(
  interpreted: SolGoalChangeSemanticResult,
  goals: GoalPlanSourceGoal[]
): SolGoalChangeSemanticResult {
  if (interpreted.goal_change.needs_clarification) return interpreted;
  const operations = interpreted.operations ?? [];
  const knownGoals = new Set(goals.map((goal) => goal.id));
  let changed = false;
  const normalized = operations.map((operation) => {
    if (operation.type !== "purpose" || operation.authority !== "authorized") return operation;
    const goalId = operation.goal_id?.trim() || "";
    if (!goalId || !knownGoals.has(goalId)) return operation;
    const dependencies = operation.depends_on ?? [];
    if (!dependencies.includes(goalId)) return operation;
    changed = true;
    return { ...operation, depends_on: dependencies.filter((dependency) => dependency !== goalId) };
  });
  if (!changed) return interpreted;
  return { ...interpreted, operations: normalized };
}

export function acceptInterpretedGoalAuthority(args: {
  planId: string;
  messageSid: string;
  interpreted: SolGoalChangeSemanticResult;
  goals: GoalPlanSourceGoal[];
  activeGoalIds: string[];
  nowMs: number;
  suppliedPlanIds: string[];
  originHeld?: GoalPlanHeld | null;
}): AcceptedGoalAuthority {
  const interpreted = withValidatedPurposeOperation(args.interpreted, args.goals);
  const built = buildGoalPlanFromSemantic({
    planId: args.planId,
    originatingMessageSid: args.messageSid,
    semantic: interpreted,
    goals: args.goals,
    activeGoalIds: args.activeGoalIds,
    nowMs: args.nowMs,
    suppliedPlanIds: args.suppliedPlanIds,
  });
  const permanent = (interpreted.operations ?? []).some(
    (operation) => operation.type !== "delete" || operation.authority === "authorized"
  );
  const temporary =
    allocationAllowsTemporary(interpreted.answer_target) &&
    (interpreted.goal_change.intent === "temporary_adjustment" ||
      interpreted.goal_change.reverts_active_temporary_overlay === true ||
      interpreted.goal_change.confirms_existing_pending === true ||
      interpreted.goal_change.rejects_existing_pending === true ||
      interpreted.goal_change.modifies_existing_pending_candidate === true);
  const base: AcceptedGoalAuthority = {
    goal_interpretation: interpreted,
    goal_change: temporary && !permanent ? interpreted : null,
    goal_plan_authorization: null,
    goal_plan_held: null,
    goal_plan_predecessors: null,
    goal_plan_pending: null,
    goal_plan_confirmed_origin: null,
    clarification: null,
  };
  const origin = args.originHeld ?? null;
  if (origin && args.interpreted.confirms_plan_id === origin.plan_id) {
      const extraBuilt = (interpreted.operations ?? []).length === 0
      ? null
      : buildGoalPlanFromSemantic({
          planId: args.planId,
          originatingMessageSid: args.messageSid,
          semantic: { ...interpreted, confirms_plan_id: null, supersedes_plan_id: null },
          goals: args.goals,
          activeGoalIds: args.activeGoalIds,
          nowMs: args.nowMs,
          suppliedPlanIds: args.suppliedPlanIds,
        });
    const extra = extraBuilt?.kind === "authorized" ? extraBuilt.authorization.canonical.operations : [];
    const extraDelete = Boolean(
      extraBuilt && (extraBuilt.kind === "held" || (extraBuilt.kind === "authorized" && extraBuilt.held))
    );
    const shares = extra.some(
      (operation) =>
        operation.type === "delete" ||
        origin.operations.some(
          (held) => held.type === "delete" && held.target_goal_id && held.target_goal_id === operation.target_goal_id
        )
    );
    if (!extraDelete && !shares && extra.length === 0) {
      return {
        ...base,
        goal_change: null,
        goal_plan_authorization: buildGoalPlanAuthorization({
          planId: origin.plan_id,
          originatingMessageSid: origin.originating_message_sid,
          state: "authorized",
          operations: origin.operations,
        }),
      };
    }
    if (!extraDelete && !shares && extra.length > 0) {
      const combined = buildGoalPlanAuthorization({
        planId: args.planId,
        originatingMessageSid: args.messageSid,
        state: "authorized",
        operations: [...origin.operations, ...extra],
      });
      if (validateGoalPlanAuthorization(combined).ok) {
        return {
          ...base,
          goal_change: null,
          goal_plan_authorization: combined,
          goal_plan_confirmed_origin: {
            plan_id: origin.plan_id,
            originating_message_sid: origin.originating_message_sid,
          },
        };
      }
    }
    return {
      ...base,
      goal_change: null,
      goal_plan_authorization: extraBuilt?.kind === "authorized" ? extraBuilt.authorization : null,
      clarification: "The deletion was not performed.",
    };
  }
  if (built.kind === "authorized") {
    return {
      ...base,
      goal_change: temporary ? interpreted : null,
      goal_plan_authorization: built.authorization,
      goal_plan_held: built.held,
      goal_plan_predecessors: built.predecessors,
      clarification: built.clarification,
      goal_interpretation: built.clarification
        ? {
            ...interpreted,
            goal_change: {
              ...interpreted.goal_change,
              needs_clarification: true,
              member_meaning_summary: built.clarification,
            },
          }
        : args.interpreted,
    };
  }
  if (built.kind === "held") {
    return { ...base, goal_change: null, goal_plan_held: built.held, goal_plan_predecessors: built.predecessors, clarification: built.clarification };
  }
  if (built.kind === "predecessors") {
    return { ...base, goal_change: null, goal_plan_predecessors: built.predecessors };
  }
  if (built.kind === "pending") {
    return { ...base, goal_change: null, goal_plan_authorization: built.authorization, goal_plan_pending: built.pending };
  }
  if (built.kind === "clarification") {
    const summary = built.summary.trim();
    return {
      ...base,
      goal_change: null,
      clarification: summary || null,
      goal_interpretation: {
        ...interpreted,
        goal_change: {
          ...interpreted.goal_change,
          needs_clarification: true,
          member_meaning_summary: summary || interpreted.goal_change.member_meaning_summary,
        },
      },
    };
  }
  return base;
}

export function omitTemporaryGoalChangeBesidePlan<T extends {
  goal_change?: { goal_change?: { intent?: string | null; reverts_active_temporary_overlay?: boolean | null } | null } | null;
  goal_plan_authorization?: unknown;
  goal_plan_held?: unknown;
  goal_plan_predecessors?: unknown;
  goal_plan_pending?: unknown;
}>(decision: T): { decision: T; omitted: boolean } {
  const change = decision.goal_change?.goal_change;
  const temporary =
    change?.intent === "temporary_adjustment" ||
    change?.intent === "possible_saved_replace" ||
    change?.reverts_active_temporary_overlay === true;
  const plan = Boolean(
    decision.goal_plan_authorization ||
      decision.goal_plan_held ||
      decision.goal_plan_predecessors ||
      decision.goal_plan_pending
  );
  if (!temporary || !plan) return { decision, omitted: false };
  return { decision: { ...decision, goal_change: null }, omitted: true };
}

export function decisionFromInterpretedAuthority(
  requestId: string,
  authority: AcceptedGoalAuthority
): Record<string, unknown> {
  return {
    version: "inbound_sol_decision_v1",
    goal_request_id: requestId,
    brief: null,
    accomplishment_ids: [],
    goal_change: authority.goal_change,
    goal_interpretation: authority.goal_interpretation,
    ...(authority.goal_plan_authorization ? { goal_plan_authorization: authority.goal_plan_authorization } : {}),
    ...(authority.goal_plan_held ? { goal_plan_held: authority.goal_plan_held } : {}),
    ...(authority.goal_plan_predecessors ? { goal_plan_predecessors: authority.goal_plan_predecessors } : {}),
    ...(authority.goal_plan_pending ? { goal_plan_pending: authority.goal_plan_pending } : {}),
    ...(authority.goal_plan_confirmed_origin ? { goal_plan_confirmed_origin: authority.goal_plan_confirmed_origin } : {}),
    ...(authority.clarification ? { goal_plan_clarification: authority.clarification } : {}),
  };
}

export function trustedDeletionQuestionBody(confirmationText: string, writerBody: string): string | null {
  const text = confirmationText.trim();
  const body = writerBody.trim();
  if (!text || !body) return null;
  if (body === text) return text;
  if (body.includes(text)) return null;
  return `${body}\n${text}`;
}

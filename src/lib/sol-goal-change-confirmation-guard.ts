/**
 * Deterministic Goal Change body safety for machine inbound SMS.
 * Prompt law is not enough. Does not create pending. Does not mutate Current Goal.
 *
 * Three mutually exclusive writer states:
 * 1. Pending: confirmation authorized, apply false — ASK only.
 * 2. Applied: apply authorized, confirmation false — ACKNOWLEDGE persisted goal only.
 * 3. Neither: both false — clarify only; no binding ask, no applied claim.
 *
 * Apply authorization requires canonical mutation success AND post-mutation reload proof.
 * Apply=true does not disable this guard: the body still cannot claim a different goal.
 */

export type SolGoalChangeConfirmationAuthorization = {
  goal_change_confirmation_authorized: boolean;
  goal_change_apply_authorized: boolean;
  candidate_behavior_statement: string | null;
  canonical_behavior_statement: string;
  pending_state: "awaiting_confirmation" | "awaiting_candidate" | null;
  previous_behavior_statement: string | null;
  previous_commitment_id: string | null;
  active_commitment_id: string | null;
  pending_cleared: boolean;
  /** Slice 7B — omit on saved-replace path so saved tests stay exact. */
  temporary_adjustment_confirmation_authorized?: boolean;
  /** Slice 7C — overlay apply proven. Distinct from saved goal_change_apply_authorized. */
  temporary_adjustment_apply_authorized?: boolean;
  /** Slice 7F-1 — live temporary overlay cleared and reload-proved. */
  temporary_adjustment_reverted?: boolean;
  /** Slice 7F-2 — pending/applied replacement of a still-live temporary overlay. */
  replaces_active_temporary_overlay?: boolean;
  temporary_candidate_behavior_statement?: string | null;
  temporary_last_included_local_date?: string | null;
  temporary_expires_at?: string | null;
  temporary_duration_kind?: string | null;
  duration_clarification_required?: boolean;
  applied_operation?:
    | "create_active"
    | "create_saved"
    | "refine"
    | "pause"
    | "complete"
    | "reactivate"
    | "delete"
    | "replace"
    | null;
  /** A clear candidate is pending and the member has not chosen which current goal pauses. */
  outgoing_goal_required?: boolean;
  /** The operation waiting for confirmation. Not applied. */
  pending_operation?:
    | "add_coached"
    | "save_without_coaching"
    | "refine"
    | "pause"
    | "complete"
    | "reactivate"
    | "delete"
    | "replace"
    | null;
  /**
   * applied: a newly committed change whose current wording was reread.
   * replayed: an earlier commit whose current wording was reread. Not a new change.
   * recorded: a receipt was accepted and the current wording was not established.
   * unknown: the database response did not establish commitment or rejection.
   * unchanged: the receipt says nothing new was committed.
   * pending and needs_choice: waiting, not applied.
   */
  mutation_result?:
    | "applied"
    | "replayed"
    | "recorded"
    | "unknown"
    | "pending"
    | "needs_choice"
    | "unchanged"
    | null;
  /**
   * What the post-mutation reread established.
   * verified is the only observation that may be spoken as the current goal.
   * Absent when no mutation was attempted.
   */
  execution_observation?: "verified" | "differs" | "unavailable" | "unknown" | null;
  /**
   * Proof for this turn's larger aim. Absent when the turn did not request one.
   * applied and replayed are the only outcomes that authorize saying it was saved.
   */
  objective_outcome?: "applied" | "replayed" | "stale" | "skipped" | "unsuccessful" | null;
  objective_goal_id?: string | null;
  objective_posture?: string | null;
  objective_text?: string | null;
  /**
   * Present when this turn asked for clarification and no goal operation was staged.
   * The writer uses it to name the requests. It is not itself a saved change.
   */
  goal_change_clarification_summary?: string | null;
  /**
   * Compound execution evidence. The writer reports this. It does not authorize anything.
   */
  goal_plan?: {
    plan_id: string;
    outcome: "committed" | "replayed" | "pending" | "rejected" | "unknown" | "superseded" | "withdrawn";
    reason?: string | null;
    operations?: unknown[];
    /**
     * Saved instruction taken from the committed plan. Cadence is not coaching status.
     */
    committed_actions?: GoalPlanCommittedAction[];
  } | null;
  /** Revision the database actually stored after a plan write. */
  persisted_revision?: number;
};

export type GoalPlanCommittedAction = {
  op_id: string | null;
  type: string;
  action: string | null;
  cadence: "daily" | "non_daily" | null;
  coaching: "active" | "saved" | "paused" | "completed" | "deleted" | null;
};

function coachingForCommittedType(
  type: string
): GoalPlanCommittedAction["coaching"] {
  if (
    type === "create_active" ||
    type === "replace_new" ||
    type === "refine" ||
    type === "reactivate" ||
    type === "purpose"
  ) return "active";
  if (type === "create_saved") return "saved";
  if (type === "pause") return "paused";
  if (type === "complete") return "completed";
  if (type === "delete") return "deleted";
  return null;
}

function committedActionsFromReceipt(receipt: unknown): GoalPlanCommittedAction[] | undefined {
  const canonical = (receipt as { canonical?: { operations?: unknown[] } } | null)?.canonical?.operations;
  if (!Array.isArray(canonical) || canonical.length === 0) return undefined;
  const actions: GoalPlanCommittedAction[] = [];
  for (const item of canonical) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const type = typeof row.type === "string" ? row.type : "";
    if (!type) continue;
    actions.push({
      op_id: typeof row.op_id === "string" ? row.op_id : null,
      type,
      action: typeof row.action === "string" ? row.action : null,
      cadence: row.cadence === "daily" || row.cadence === "non_daily" ? row.cadence : null,
      coaching: coachingForCommittedType(type),
    });
  }
  return actions.length > 0 ? actions : undefined;
}

export function mapGoalPlanExecutionResult(
  data: unknown,
  planId: string
): SolGoalChangeConfirmationAuthorization {
  const body = (data ?? {}) as {
    ok?: boolean;
    outcome?: string;
    reason?: string | null;
    receipt?: { decision_revision?: number; evidence?: string; operations?: unknown[]; canonical?: { operations?: unknown[] } } | null;
    resolution?: { decision_revision?: number; status?: string } | null;
  };
  const revision = body.resolution?.decision_revision;
  const outcome = body.outcome ?? "";
  const evidence = body.receipt;
  const committedActions = committedActionsFromReceipt(body.receipt);
  if (outcome === "committed" || outcome === "replayed") {
    const fresh = outcome === "committed" && evidence?.evidence === "transaction";
    return {
      ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
      goal_change_apply_authorized: false,
      goal_change_confirmation_authorized: false,
      mutation_result: outcome === "replayed" ? "replayed" : fresh ? "applied" : "recorded",
      execution_observation: fresh ? "verified" : "unavailable",
      goal_plan: {
        plan_id: planId,
        outcome: outcome === "replayed" ? "replayed" : "committed",
        operations: Array.isArray(evidence?.operations) ? evidence.operations : [],
        ...(committedActions ? { committed_actions: committedActions } : {}),
      },
      ...(typeof revision === "number" ? { persisted_revision: revision } : {}),
    };
  }
  const rejected = body.reason === "superseded" || body.resolution?.status === "superseded"
    ? "superseded"
    : body.reason === "withdrawn" || body.resolution?.status === "withdrawn"
      ? "withdrawn"
      : "rejected";
  return {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    mutation_result: body.ok === false ? "unchanged" : "unknown",
    goal_plan: { plan_id: planId, outcome: rejected, reason: body.reason ?? null },
    ...(typeof revision === "number" ? { persisted_revision: revision } : {}),
  };
}

export const SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED: SolGoalChangeConfirmationAuthorization =
  {
    goal_change_confirmation_authorized: false,
    goal_change_apply_authorized: false,
    candidate_behavior_statement: null,
    canonical_behavior_statement: "",
    pending_state: null,
    previous_behavior_statement: null,
    previous_commitment_id: null,
    active_commitment_id: null,
    pending_cleared: false,
  };

export const UNAUTHORIZED_GOAL_CHANGE_BINDING_CLARIFICATION =
  "Are you talking about tonight only, or changing the goal going forward?";

/** Renders proven awaiting_candidate state. Not English interpretation. */
export const AUTHORIZED_AWAITING_CANDIDATE_ELICITATION_ASK =
  "What do you want your new goal to be?";

export const AUTHORIZED_TEMPORARY_DURATION_CLARIFICATION_ASK =
  "How long do you want me to hold you to that temporary target?";

export const AUTHORIZED_TEMPORARY_CANDIDATE_ELICITATION_ASK =
  "What temporary target should I hold you to?";

const BARE_DONE_SMS_RE = /^\s*done[.!]?\s*$/i;

const TEMP_PENDING_PERMANENCE_CLAIM_RES: RegExp[] = [
  /\bi\s+changed\s+your\s+current\s+goal\b/i,
  /\bgoing\s+forward\s+your\s+goal\s+is\b/i,
  /\bgoing\s+forward[,.]?\s+\d{1,2}:\d{2}\b/i,
  /\bi(?:['’]ll|\s+will)\s+hold\s+you\s+to\b/i,
  /\bis\s+locked\s+in\b/i,
  /\bit['’]?s\s+set\b/i,
  /\bis\s+active\s+through\b/i,
  /\byour\s+temporary\s+target\s+is\s+now\b/i,
];

export function bodyIsBareDoneSms(body: string): boolean {
  return BARE_DONE_SMS_RE.test(body.trim());
}

export function bodyClaimsTemporaryPendingAlreadyApplied(body: string): boolean {
  const t = body.trim();
  if (!t) return false;
  if (bodyIsBareDoneSms(t)) return true;
  return TEMP_PENDING_PERMANENCE_CLAIM_RES.some((re) => re.test(t));
}

const UNAUTHORIZED_BINDING_CONFIRMATION_RES: RegExp[] = [
  /\breplace\b[\s\S]{0,80}\bgoing\s+forward\b/i,
  /\bgoing\s+forward\b[\s\S]{0,80}\breplace\b/i,
  /\bdo\s+you\s+want\b[\s\S]{0,80}\breplace\b/i,
  /\b(?:change|update)\s+(?:your\s+)?(?:saved\s+|current\s+)?goal\s+to\b/i,
  /\bshould\s+i\s+change\s+your\s+saved\s+goal\b/i,
  /\block(?:\s+in)?\b[\s\S]{0,48}\b(?:new\s+)?goal\b/i,
  /\bwant\s+me\s+to\s+lock\s+in\b/i,
  /\bmake\b[\s\S]{0,48}\bthe\s+goal\s+going\s+forward\b/i,
];

/** Claims the saved Goal Change already happened. Narrow; not a general English parser. */
const FALSE_APPLIED_SAVED_GOAL_CHANGE_RES: RegExp[] = [
  /\byour\s+goal\s+is\s+now\b/i,
  /\byour\s+new\s+goal\s+is\b/i,
  /\byour\s+goal\s+going\s+forward\s+is\b/i,
  /\bwe(?:'ll|\s+will)\s+use\b[\s\S]{0,48}\bgoing\s+forward\b/i,
  /\bfrom\s+now\s+on\s+your\s+goal\b/i,
  /\bis\s+locked\s+in\b/i,
  /\blocked\s+in\s+as\s+(?:your\s+)?(?:the\s+)?(?:new\s+)?goal\b/i,
  /\bi(?:'ve|\s+have)\s+(?:just\s+)?(?:changed|updated)\s+your\s+(?:saved\s+)?goal\b/i,
  /\byour\s+(?:saved\s+)?goal\s+has\s+been\s+(?:changed|updated)\b/i,
  /\bdone\b[\s\S]{0,48}\b(?:saved\s+)?goal\b/i,
  /\b(?:saved\s+)?goal\b[\s\S]{0,48}\bdone\b/i,
];

export function bodyAsksBindingSavedGoalChangeConfirmation(body: string): boolean {
  const t = body.trim();
  if (!t) return false;
  return UNAUTHORIZED_BINDING_CONFIRMATION_RES.some((re) => re.test(t));
}

const POST_APPLY_REASK_RES: RegExp[] = [
  /\bare\s+you\s+sure\b/i,
  /\bshould\s+i\s+lock\s+(?:that|it|this)\s+in\b/i,
  /\bwant\s+(?:me\s+)?to\s+make\s+that\s+your\s+new\s+goal\b/i,
  /\bwant\s+to\s+make\s+that\s+your\s+new\s+goal\b/i,
  /\bmake\s+that\s+your\s+new\s+goal\b/i,
];

export function bodyAsksPostApplyGoalChangeReconfirmation(body: string): boolean {
  const t = body.trim();
  if (!t) return false;
  if (bodyAsksBindingSavedGoalChangeConfirmation(t)) return true;
  return POST_APPLY_REASK_RES.some((re) => re.test(t));
}

const GOAL_CHANGE_INTERNAL_MECHANICS_RES: RegExp[] = [
  /\bdatabase\b/i,
  /\bsupabase\b/i,
  /\brpc\b/i,
  /\bcanonical\b/i,
  /\bpending\s+state\b/i,
  /\bcommitment\s+id\b/i,
  /\bnew\s+chapter\s+id\b/i,
  /\bmutation\b/i,
  /\bserver\s+verification\b/i,
];

export function bodyLeaksGoalChangeInternalMechanics(body: string): boolean {
  const t = body.trim();
  if (!t) return false;
  return GOAL_CHANGE_INTERNAL_MECHANICS_RES.some((re) => re.test(t));
}

export function bodyClaimsSavedGoalChangeAlreadyApplied(body: string): boolean {
  const t = body.trim();
  if (!t) return false;
  return FALSE_APPLIED_SAVED_GOAL_CHANGE_RES.some((re) => re.test(t));
}

/** Outbound-only. Claims the saved goal was rewritten by ending the temp overlay. */
export function bodyClaimsCanonicalMutationAfterTemporaryRevert(body: string): boolean {
  const t = body.trim();
  if (!t) return false;
  return /\bchanged\s+your\s+(?:(?:saved|current|permanent)\s+)?goal\s+back\b/i.test(t);
}

export function bodyClaimsFalsePermanentAfterTemporaryApply(body: string): boolean {
  const t = body.trim();
  if (!t) return false;
  if (bodyClaimsSavedGoalChangeAlreadyApplied(t)) return true;
  return (
    /\byour\s+current\s+goal\s+is\s+now\b/i.test(t) ||
    /\byour\s+new\s+current\s+goal\b/i.test(t) ||
    /\bi\s+changed\s+your\s+(?:current\s+)?goal\s+to\b/i.test(t) ||
    /\bi(?:'ve|\s+have)\s+(?:just\s+)?changed\s+your\s+(?:current\s+)?goal\s+to\b/i.test(t) ||
    /\bchanged\s+your\s+goal[\s\S]{0,48}\bpermanently\b/i.test(t) ||
    /\bgoing\s+forward[,.]?\s+your\s+goal\s+is\b/i.test(t)
  );
}

export function buildAuthorizedTemporaryAppliedAck(
  authorization: SolGoalChangeConfirmationAuthorization
): string {
  const cand = (
    authorization.temporary_candidate_behavior_statement ??
    authorization.candidate_behavior_statement ??
    ""
  )
    .trim()
    .replace(/\.+$/, "");
  const canon = (authorization.canonical_behavior_statement ?? "").trim().replace(/\.+$/, "");
  const through = (authorization.temporary_last_included_local_date ?? "").trim();
  if (authorization.replaces_active_temporary_overlay === true && cand && canon && through) {
    return `I'll update the temporary target to ${cand} through ${through}. Your Current Goal stays ${canon}.`;
  }
  if (authorization.replaces_active_temporary_overlay === true && cand && canon) {
    return `I'll update the temporary target to ${cand}. Your Current Goal stays ${canon}.`;
  }
  if (cand && canon && through) {
    return `For now I'll coach you against ${cand} through ${through}. Your Current Goal stays ${canon}.`;
  }
  if (cand && canon) {
    return `I'll coach you against ${cand} for now. Your Current Goal stays ${canon}.`;
  }
  if (canon) {
    return `Temporary target is active. Your Current Goal stays ${canon}.`;
  }
  return "Temporary target is active. Your Current Goal is unchanged.";
}

export function buildAuthorizedTemporaryRejectedAck(
  authorization: SolGoalChangeConfirmationAuthorization
): string {
  const canon = (authorization.canonical_behavior_statement ?? "").trim().replace(/\.+$/, "");
  if (canon) {
    return `Okay. I won't apply that temporary adjustment. Your Current Goal stays ${canon}.`;
  }
  return "Okay. I won't apply that temporary adjustment. Your Current Goal is unchanged.";
}

export function buildAuthorizedTemporaryRevertedAck(
  authorization: SolGoalChangeConfirmationAuthorization
): string {
  const canon = (authorization.canonical_behavior_statement ?? "").trim().replace(/\.+$/, "");
  if (canon) {
    return `You're back to your regular goal: ${canon}.`;
  }
  return "You're back to your regular goal.";
}

/** Written HH:MM tokens only — do not convert am/pm, so "10:30" matches "10:30 pm". */
function clockHmTokens(text: string): string[] {
  const out: string[] = [];
  const re = /\b(\d{1,2}):(\d{2})\b/g;
  for (const m of text.matchAll(re)) {
    out.push(`${parseInt(m[1]!, 10)}:${m[2]}`);
  }
  return out;
}

const WEEKDAY_TOKEN_RE =
  /\b(mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\b/gi;

const NUMBER_WORD_TO_DIGIT: Record<string, string> = {
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
};

/**
 * Distinctive applied-goal tokens: clocks, weekdays, and quantities.
 * Skips "one" because Coach often says "make that one real".
 */
export function extractAppliedGoalDistinctiveTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  let rest = text.toLowerCase();
  rest = rest.replace(/\b(\d{1,2}):(\d{2})\b/g, (_m, h: string, m: string) => {
    tokens.add(`clock:${parseInt(h, 10)}:${m}`);
    return " ";
  });
  rest = rest.replace(WEEKDAY_TOKEN_RE, (m) => {
    tokens.add(`day:${m.replace(/s$/i, "").toLowerCase()}`);
    return " ";
  });
  rest = rest.replace(
    /\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/gi,
    (m) => {
      const digit = NUMBER_WORD_TO_DIGIT[m.toLowerCase()];
      if (digit) tokens.add(`num:${digit}`);
      return " ";
    }
  );
  rest = rest.replace(/\b(\d+)\b/g, (_m, n: string) => {
    tokens.add(`num:${String(parseInt(n, 10))}`);
    return " ";
  });
  return tokens;
}

export function bodyClockConflictsWithCanonicalActiveGoal(
  body: string,
  canonicalBehaviorStatement: string
): boolean {
  const bodyClocks = clockHmTokens(body);
  const canonClocks = clockHmTokens(canonicalBehaviorStatement);
  if (bodyClocks.length === 0 || canonClocks.length === 0) return false;
  return !bodyClocks.some((c) => canonClocks.includes(c));
}

/**
 * Post-apply wrong-goal seatbelt: distinctive body tokens must appear in the
 * active canonical goal, the previous canonical goal, or both.
 * Tokens in neither are invented and veto. Does not classify historical vs
 * present English — Sol owns that distinction.
 */
export function bodyConflictsWithAuthoritativeAppliedGoal(
  body: string,
  canonicalBehaviorStatement: string,
  previousBehaviorStatement?: string | null
): boolean {
  const bodyTok = extractAppliedGoalDistinctiveTokens(body);
  if (bodyTok.size === 0) return false;
  const allowed = new Set<string>([
    ...extractAppliedGoalDistinctiveTokens(canonicalBehaviorStatement),
    ...extractAppliedGoalDistinctiveTokens(previousBehaviorStatement ?? ""),
  ]);
  if (allowed.size === 0) return false;
  for (const t of bodyTok) {
    if (!allowed.has(t)) return true;
  }
  return false;
}

export function buildAuthorizedAppliedGoalAck(
  authorization: SolGoalChangeConfirmationAuthorization
): string {
  const canon = (authorization.canonical_behavior_statement ?? "").trim().replace(/\.+$/, "");
  const operation = authorization.applied_operation;
  if (operation === "create_active") {
    return canon ? `Got it. I'll coach that goal: ${canon}.` : "Got it. I'll coach that goal.";
  }
  if (operation === "create_saved") {
    return canon
      ? `Got it. I saved that goal without coaching it: ${canon}.`
      : "Got it. I saved that goal without coaching it.";
  }
  if (operation === "refine") {
    return canon ? `Got it. That goal now reads: ${canon}.` : "Got it. I updated that goal.";
  }
  if (operation === "pause") return canon ? `Got it. I paused ${canon}.` : "Got it. I paused that goal.";
  if (operation === "complete") {
    return canon ? `Got it. That goal is complete: ${canon}.` : "Got it. That goal is complete.";
  }
  if (operation === "reactivate") {
    return canon ? `Got it. I'm coaching ${canon} again.` : "Got it. I'm coaching that goal again.";
  }
  if (operation === "delete") return "Got it. I removed that goal. Your wins stay.";
  if (canon) {
    return `Got it. Your goal going forward is ${canon}.`;
  }
  return "Got it. Your saved goal is updated.";
}

export function buildAppliedGoalChangeAuthorization(args: {
  previousBehaviorStatement: string;
  previousCommitmentId: string;
  activeBehaviorStatement: string;
  activeCommitmentId: string;
}): SolGoalChangeConfirmationAuthorization {
  return {
    goal_change_confirmation_authorized: false,
    goal_change_apply_authorized: true,
    candidate_behavior_statement: null,
    canonical_behavior_statement: args.activeBehaviorStatement.trim(),
    pending_state: null,
    previous_behavior_statement: args.previousBehaviorStatement.trim(),
    previous_commitment_id: args.previousCommitmentId,
    active_commitment_id: args.activeCommitmentId,
    pending_cleared: true,
  };
}

/**
 * Slice 5 correction: Sol relationship writer failed after authoritative
 * Goal Change state exists. Renders proven server state only — not English.
 * Returns null unless reload-proven pending confirmation, awaiting-candidate
 * elicitation, or applied ack.
 * No pending / interpreter-down without proven hallway must not fake a binding ask.
 */
export function tryBuildAuthorizedGoalChangeWriterFailureFallback(
  authorization: SolGoalChangeConfirmationAuthorization
): string | null {
  if (authorization.goal_change_apply_authorized === true) {
    return authoritativeGoalAck(authorization);
  }
  if (authorization.temporary_adjustment_reverted === true) {
    return buildAuthorizedTemporaryRevertedAck(authorization);
  }
  if (authorization.temporary_adjustment_apply_authorized === true) {
    return buildAuthorizedTemporaryAppliedAck(authorization);
  }
  if (
    authorization.pending_cleared === true &&
    authorization.temporary_adjustment_confirmation_authorized !== true &&
    authorization.goal_change_confirmation_authorized !== true &&
    (authorization.canonical_behavior_statement ?? "").trim() &&
    (authorization.temporary_expires_at || authorization.temporary_candidate_behavior_statement)
  ) {
    return buildAuthorizedTemporaryRejectedAck(authorization);
  }
  if (authorization.temporary_adjustment_confirmation_authorized === true) {
    return buildAuthorizedTemporaryConfirmationAsk(authorization);
  }
  if (
    authorization.duration_clarification_required === true &&
    authorization.pending_state === "awaiting_candidate" &&
    authorization.goal_change_confirmation_authorized !== true
  ) {
    return AUTHORIZED_TEMPORARY_DURATION_CLARIFICATION_ASK;
  }
  if (
    authorization.pending_state === "awaiting_candidate" &&
    authorization.goal_change_confirmation_authorized !== true &&
    authorization.temporary_duration_kind != null &&
    !(authorization.candidate_behavior_statement ?? "").trim()
  ) {
    return AUTHORIZED_TEMPORARY_CANDIDATE_ELICITATION_ASK;
  }
  if (
    authorization.goal_change_confirmation_authorized === true &&
    authorization.pending_state === "awaiting_confirmation" &&
    (authorization.candidate_behavior_statement ?? "").trim() &&
    (authorization.canonical_behavior_statement ?? "").trim()
  ) {
    return buildAuthorizedPendingConfirmationAsk(authorization);
  }
  if (
    authorization.pending_state === "awaiting_candidate" &&
    authorization.goal_change_confirmation_authorized !== true &&
    !(authorization.candidate_behavior_statement ?? "").trim()
  ) {
    return AUTHORIZED_AWAITING_CANDIDATE_ELICITATION_ASK;
  }
  return recordedOrUnknownExecutionFallback(authorization);
}

/**
 * Writer-failure copy when a receipt is not current-state authority,
 * or when the database response itself was not received.
 * Does not name a goal statement.
 */
export function recordedOrUnknownExecutionFallback(
  authorization: SolGoalChangeConfirmationAuthorization
): string | null {
  if (authorization.goal_change_apply_authorized === true) return null;
  if (
    authorization.mutation_result === "unknown" ||
    authorization.execution_observation === "unknown"
  ) {
    return "I could not confirm whether that change was saved.";
  }
  if (authorization.mutation_result !== "recorded") return null;
  if (authorization.execution_observation === "differs") {
    return "That change was saved. I could not confirm the wording that is current now.";
  }
  return "That change was saved. I could not recheck the current wording.";
}

/** Current goal after a verified replay. It does not claim the change just happened. */
function buildVerifiedReplayAck(authorization: SolGoalChangeConfirmationAuthorization): string {
  const canon = (authorization.canonical_behavior_statement ?? "").trim().replace(/\.+$/, "");
  if (authorization.applied_operation === "delete") {
    return "Got it. That goal is already removed. Your wins stay.";
  }
  if (canon) return `Got it. That's already your goal: ${canon}.`;
  return "Got it. That change was already saved.";
}

function authoritativeGoalAck(authorization: SolGoalChangeConfirmationAuthorization): string {
  if (authorization.mutation_result === "replayed") return buildVerifiedReplayAck(authorization);
  return buildAuthorizedAppliedGoalAck(authorization);
}

export function buildAuthorizedPendingConfirmationAsk(
  authorization: SolGoalChangeConfirmationAuthorization
): string {
  const cand = (authorization.candidate_behavior_statement ?? "").trim().replace(/\.+$/, "");
  const canon = (authorization.canonical_behavior_statement ?? "").trim().replace(/\.+$/, "");
  if (cand && canon) {
    return `Do you want ${cand} to replace ${canon} going forward?`;
  }
  if (cand) {
    return `Do you want ${cand} to replace your current saved goal going forward?`;
  }
  return UNAUTHORIZED_GOAL_CHANGE_BINDING_CLARIFICATION;
}

export function buildAuthorizedTemporaryConfirmationAsk(
  authorization: SolGoalChangeConfirmationAuthorization
): string {
  const cand = (authorization.candidate_behavior_statement ?? "").trim().replace(/\.+$/, "");
  const canon = (authorization.canonical_behavior_statement ?? "").trim().replace(/\.+$/, "");
  const through = (authorization.temporary_last_included_local_date ?? "").trim();
  if (authorization.replaces_active_temporary_overlay === true && cand && through) {
    return `Do you want to switch the temporary target to ${cand} through ${through}?`;
  }
  if (authorization.replaces_active_temporary_overlay === true && cand) {
    return `Do you want to switch the temporary target to ${cand}?`;
  }
  if (cand && canon && through) {
    return `Do you want ${cand} to be your temporary target through ${through} while your Current Goal stays ${canon}?`;
  }
  if (cand && canon) {
    return `Do you want ${cand} to be your temporary target while your Current Goal stays ${canon}?`;
  }
  if (cand) {
    return `Do you want ${cand} to be your temporary target while your Current Goal stays unchanged?`;
  }
  return AUTHORIZED_TEMPORARY_DURATION_CLARIFICATION_ASK;
}

export function applyUnauthorizedGoalChangeBindingConfirmationGuard(args: {
  body: string;
  authorized: boolean;
}): { body: string; blocked: boolean; reason: string | null } {
  const body = args.body.trim();
  if (args.authorized) {
    return { body, blocked: false, reason: null };
  }
  if (!bodyAsksBindingSavedGoalChangeConfirmation(body)) {
    return { body, blocked: false, reason: null };
  }
  return {
    body: "",
    blocked: true,
    reason: "unauthorized_binding_goal_change_confirmation",
  };
}

/**
 * A verified compound receipt is permission to acknowledge that commit.
 * It is not singular goal-change apply authority.
 */
function verifiedCommittedPlan(authorization: SolGoalChangeConfirmationAuthorization): boolean {
  const plan = authorization.goal_plan;
  return (
    plan?.outcome === "committed" &&
    Array.isArray(plan.operations) &&
    plan.operations.length > 0 &&
    authorization.mutation_result === "applied" &&
    authorization.execution_observation === "verified"
  );
}

export function applyFalseAppliedGoalChangeGuard(args: {
  body: string;
  applyAuthorized: boolean;
  confirmationAuthorization: SolGoalChangeConfirmationAuthorization;
}): { body: string; blocked: boolean; reason: string | null } {
  const body = args.body.trim();
  if (args.applyAuthorized) {
    const canonical = args.confirmationAuthorization.canonical_behavior_statement ?? "";
    const previous = args.confirmationAuthorization.previous_behavior_statement ?? "";
    if (bodyConflictsWithAuthoritativeAppliedGoal(body, canonical, previous)) {
      return {
        body: authoritativeGoalAck(args.confirmationAuthorization),
        blocked: true,
        reason: "wrong_applied_goal_change_claim",
      };
    }
    return { body, blocked: false, reason: null };
  }
  if (!bodyClaimsSavedGoalChangeAlreadyApplied(body)) {
    return { body, blocked: false, reason: null };
  }
  if (verifiedCommittedPlan(args.confirmationAuthorization)) {
    return { body, blocked: false, reason: null };
  }
  const pendingAsk =
    args.confirmationAuthorization.goal_change_confirmation_authorized === true &&
    args.confirmationAuthorization.pending_state === "awaiting_confirmation";
  return {
    body: pendingAsk
      ? buildAuthorizedPendingConfirmationAsk(args.confirmationAuthorization)
      : "",
    blocked: true,
    reason: "false_applied_goal_change_claim",
  };
}

/**
 * Single machine-body safety path for Sol main, V3 main, and Wave4 handoff V3.
 * False-applied veto runs even when confirmation asking is authorized.
 */
export function applyGoalChangeMachineBodySafety(args: {
  body: string;
  authorization: SolGoalChangeConfirmationAuthorization | null | undefined;
}): { body: string; blocked: boolean; reason: string | null } {
  const authorization = args.authorization ?? {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
  };
  const applyAuthorized = authorization.goal_change_apply_authorized === true;

  if (authorization.temporary_adjustment_reverted === true) {
    const body = args.body.trim();
    if (
      bodyClaimsSavedGoalChangeAlreadyApplied(body) ||
      bodyAsksBindingSavedGoalChangeConfirmation(body) ||
      bodyClaimsFalsePermanentAfterTemporaryApply(body) ||
      bodyClaimsTemporaryPendingAlreadyApplied(body) ||
      bodyClaimsCanonicalMutationAfterTemporaryRevert(body)
    ) {
      return {
        body: buildAuthorizedTemporaryRevertedAck(authorization),
        blocked: true,
        reason: "temporary_reverted_false_saved_or_new_overlay_claim",
      };
    }
    if (bodyLeaksGoalChangeInternalMechanics(body)) {
      return {
        body: buildAuthorizedTemporaryRevertedAck(authorization),
        blocked: true,
        reason: "goal_change_internal_mechanics_leak",
      };
    }
    return { body, blocked: false, reason: null };
  }

  if (authorization.temporary_adjustment_apply_authorized === true) {
    const body = args.body.trim();
    if (bodyClaimsFalsePermanentAfterTemporaryApply(body) || bodyAsksBindingSavedGoalChangeConfirmation(body)) {
      return {
        body: buildAuthorizedTemporaryAppliedAck(authorization),
        blocked: true,
        reason: "temporary_applied_false_permanence_or_saved_binding_claim",
      };
    }
    if (bodyLeaksGoalChangeInternalMechanics(body)) {
      return {
        body: buildAuthorizedTemporaryAppliedAck(authorization),
        blocked: true,
        reason: "goal_change_internal_mechanics_leak",
      };
    }
    return { body, blocked: false, reason: null };
  }

  if (authorization.temporary_adjustment_confirmation_authorized === true) {
    const body = args.body.trim();
    if (
      bodyClaimsSavedGoalChangeAlreadyApplied(body) ||
      bodyAsksBindingSavedGoalChangeConfirmation(body) ||
      bodyClaimsTemporaryPendingAlreadyApplied(body)
    ) {
      return {
        body: buildAuthorizedTemporaryConfirmationAsk(authorization),
        blocked: true,
        reason: "temporary_pending_permanence_or_saved_binding_claim",
      };
    }
    return { body, blocked: false, reason: null };
  }

  if (
    authorization.duration_clarification_required === true &&
    authorization.pending_state === "awaiting_candidate" &&
    !applyAuthorized
  ) {
    const body = args.body.trim();
    if (
      bodyClaimsSavedGoalChangeAlreadyApplied(body) ||
      bodyAsksBindingSavedGoalChangeConfirmation(body) ||
      bodyClaimsTemporaryPendingAlreadyApplied(body)
    ) {
      return {
        body: AUTHORIZED_TEMPORARY_DURATION_CLARIFICATION_ASK,
        blocked: true,
        reason: "temporary_duration_clarification_permanence_claim",
      };
    }
  }

  if (applyAuthorized) {
    if (bodyAsksPostApplyGoalChangeReconfirmation(args.body)) {
      return {
        body: authoritativeGoalAck(authorization),
        blocked: true,
        reason: "post_apply_goal_change_reask",
      };
    }
    if (bodyLeaksGoalChangeInternalMechanics(args.body)) {
      return {
        body: authoritativeGoalAck(authorization),
        blocked: true,
        reason: "goal_change_internal_mechanics_leak",
      };
    }
  }
  const applied = applyFalseAppliedGoalChangeGuard({
    body: args.body,
    applyAuthorized,
    confirmationAuthorization: authorization,
  });
  if (applied.blocked) return applied;

  if (applyAuthorized) {
    return { body: applied.body, blocked: false, reason: null };
  }

  return applyUnauthorizedGoalChangeBindingConfirmationGuard({
    body: applied.body,
    authorized: authorization.goal_change_confirmation_authorized === true,
  });
}

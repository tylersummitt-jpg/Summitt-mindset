/**
 * Synthetic capacity arithmetic for the existing cron limits.
 * It does not send, generate, or read production. Callers pass the live constants.
 *
 * Assumptions, which are not measured production throughput:
 * - Every member in a dispatch scenario is due at the same UTC instant.
 * - A worker is held for min(per-member latency, the 12-second member budget).
 * - The 240-second tick starts after the due list is built. Audience and preference
 *   reads are outside this arithmetic.
 * - Grace stays open for three 5-minute ticks. A later tick continues only members
 *   that earlier ticks did not start. After grace, those members are no longer due.
 * - members_started is work begun. provider_accepted and sent are the same count:
 *   Twilio accepted the create. Neither means the carrier delivered the text.
 * - observed_grace_expiration and expired_without_send count only members this tick
 *   executed who returned grace_elapsed or a pre-provider grace stop. They do not
 *   count members who left the due list without being started.
 * - not_started_when_budget_ended is due work this tick did not begin.
 * - deferred_member_budget is a started member released by the 12-second budget.
 * - uncertain_provider is an attempted send with no trustworthy message id.
 *   acceptance_not_durable is a trustworthy id that could not be saved.
 *   Neither is a second send, and neither is confirmed delivery.
 * - Generation and reconsideration share one 48-slot cap. New-draft slots are
 *   max(0, 48 - reconsideration considered). The 45-second reserve is not usable
 *   for a new start. A 25-second member therefore starts 32, not 48.
 * - Inbound drain uses one pool. A second cron does not raise the live-turn cap.
 * - Memory indexing claims nothing when the generation or inbound tick has no time left.
 */

export const SMS_DISPATCH_CRON_INTERVAL_MS = 5 * 60 * 1000;
export const SCHEDULED_GENERATION_WINDOW_MS = 5 * 60 * 60 * 1000;
export const INBOUND_COACH_CRON_INTERVAL_MS = 60 * 1000;

export function dispatchTicksInsideGrace(graceMs: number, cronIntervalMs: number): number {
  if (graceMs <= 0 || cronIntervalMs <= 0) return 0;
  return Math.floor((graceMs - 1) / cronIntervalMs) + 1;
}

/** How many due members one tick can start. A worker is released at the member budget even if the provider call is slower. */
export function dispatchStartsInOneTick(args: {
  waiting: number;
  perMemberMs: number;
  concurrency: number;
  tickBudgetMs: number;
  memberBudgetMs: number;
}): number {
  if (args.waiting <= 0 || args.perMemberMs <= 0 || args.concurrency <= 0 || args.tickBudgetMs <= 0) return 0;
  const holdMs = Math.min(args.perMemberMs, Math.max(args.memberBudgetMs, 1));
  const starts = Math.floor((args.concurrency * args.tickBudgetMs) / holdMs);
  return Math.min(args.waiting, Math.max(0, starts));
}

export type ConcentratedDispatchResult = {
  ticksInsideGrace: number;
  started: number;
  expiredWithoutStart: number;
  startedByTick: number[];
};

/**
 * Every member is due at the same instant. Later ticks continue only the members
 * not started yet, and only while grace is still open. This is not measured throughput.
 */
export function simulateConcentratedDispatch(args: {
  members: number;
  perMemberMs: number;
  concurrency: number;
  tickBudgetMs: number;
  memberBudgetMs: number;
  graceMs: number;
  cronIntervalMs: number;
}): ConcentratedDispatchResult {
  const ticksInsideGrace = dispatchTicksInsideGrace(args.graceMs, args.cronIntervalMs);
  let waiting = Math.max(0, args.members);
  const startedByTick: number[] = [];
  for (let tick = 0; tick < ticksInsideGrace && waiting > 0; tick += 1) {
    const started = dispatchStartsInOneTick({ ...args, waiting });
    startedByTick.push(started);
    waiting -= started;
  }
  return {
    ticksInsideGrace,
    started: args.members - waiting,
    expiredWithoutStart: waiting,
    startedByTick,
  };
}

export function draftsStartedInOneTick(args: {
  waiting: number;
  reconsiderationConsidered: number;
  chunkCap: number;
  perMemberMs: number;
  concurrency: number;
  tickBudgetMs: number;
  startReserveMs: number;
}): number {
  const slots = Math.max(0, args.chunkCap - Math.max(0, args.reconsiderationConsidered));
  const usableMs = Math.max(0, args.tickBudgetMs - args.startReserveMs);
  if (args.waiting <= 0 || slots <= 0 || args.perMemberMs <= 0 || args.concurrency <= 0 || usableMs <= 0) {
    return 0;
  }
  const byTime = Math.floor((args.concurrency * usableMs) / args.perMemberMs);
  return Math.min(args.waiting, slots, Math.max(0, byTime));
}

export function generationTicksInWindow(windowMs: number, cronIntervalMs: number): number {
  if (windowMs <= 0 || cronIntervalMs <= 0) return 0;
  return Math.floor(windowMs / cronIntervalMs);
}

export type GenerationWindowResult = {
  ticks: number;
  started: number;
  unfinished: number;
  startsPerTick: number;
};

export function simulateGenerationWindow(args: {
  members: number;
  reconsiderationConsideredPerTick: number;
  perMemberMs: number;
  chunkCap: number;
  concurrency: number;
  tickBudgetMs: number;
  startReserveMs: number;
  windowMs: number;
  cronIntervalMs: number;
}): GenerationWindowResult {
  const ticks = generationTicksInWindow(args.windowMs, args.cronIntervalMs);
  const startsPerTick = draftsStartedInOneTick({
    waiting: args.members,
    reconsiderationConsidered: args.reconsiderationConsideredPerTick,
    chunkCap: args.chunkCap,
    perMemberMs: args.perMemberMs,
    concurrency: args.concurrency,
    tickBudgetMs: args.tickBudgetMs,
    startReserveMs: args.startReserveMs,
  });
  let waiting = Math.max(0, args.members);
  for (let tick = 0; tick < ticks && waiting > 0; tick += 1) {
    waiting -= draftsStartedInOneTick({ ...args, waiting, reconsiderationConsidered: args.reconsiderationConsideredPerTick });
  }
  return {
    ticks,
    started: args.members - waiting,
    unfinished: waiting,
    startsPerTick,
  };
}

/** One inbound pool. A second cron does not raise concurrency above the live-turn cap. */
export function inboundDrainMs(jobs: number, perJobMs: number, concurrency: number): number {
  if (jobs <= 0 || perJobMs <= 0 || concurrency <= 0) return 0;
  return Math.ceil(jobs / concurrency) * perJobMs;
}

export function dispatchCapacityLog(args: {
  slot: "morning" | "evening";
  due: number;
  membersStarted: number;
  sent: number;
  expiredWithoutSend: number;
  deferredMemberBudget: number;
  uncertainProvider: number;
  acceptanceNotDurable: number;
  notStarted: number;
  durationMs: number;
}): Record<string, string | number> {
  return {
    event: "scheduled_dispatch_capacity",
    slot: args.slot,
    due: args.due,
    members_started: args.membersStarted,
    provider_accepted: args.sent,
    sent: args.sent,
    observed_grace_expiration: args.expiredWithoutSend,
    expired_without_send: args.expiredWithoutSend,
    deferred_member_budget: args.deferredMemberBudget,
    uncertain_provider: args.uncertainProvider,
    acceptance_not_durable: args.acceptanceNotDurable,
    not_started_when_budget_ended: args.notStarted,
    duration_ms: args.durationMs,
  };
}

export function generationCapacityLog(args: {
  active: boolean;
  reconsiderationConsidered: number | null;
  processedThisInvocation: number | null;
  remaining: number | null;
  failed: number | null;
  relevantMemberCount: number | null;
  generationSlotCap: number;
  durationMs: number;
}): Record<string, string | number | boolean | null> {
  const newDraftSlots = args.reconsiderationConsidered == null
    ? null
    : Math.max(0, args.generationSlotCap - args.reconsiderationConsidered);
  return {
    event: "scheduled_generation_capacity",
    active: args.active,
    generation_slot_cap: args.generationSlotCap,
    reconsideration_considered: args.reconsiderationConsidered,
    new_draft_slots: newDraftSlots,
    processed_this_invocation: args.processedThisInvocation,
    remaining: args.remaining,
    failed: args.failed,
    relevant_member_count: args.relevantMemberCount,
    duration_ms: args.durationMs,
  };
}

/**
 * One Sol brief interpretation for an exceptional inbound lane.
 * The ordinary coaching turn is not called from here.
 * A durably accepted brief is reused. The model is not called again.
 */

import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { alignInboundBriefGoalToSuppliedContext } from "@/lib/inbound-sol-coaching-brief";
import { runInboundSolBriefInterpreter } from "@/lib/inbound-sol-brief-interpreter";
import { loadInboundRelationshipPacket } from "@/lib/inbound-relationship-packet";
import {
  ACCEPTED_COACHING_DECISION_VERSION,
  carryTextScheduleResult,
  loadAcceptedCoachingDecision,
  saveAcceptedCoachingDecision,
  stableRequestUuid,
  type AcceptedCoachingDecision,
} from "@/lib/inbound-sol-accepted-decision";
import {
  EMPTY_TEXT_SCHEDULE,
  buildTextSchedulePlan,
  executeTextSchedulePlan,
  writerFactFromPlan,
  type TextScheduleDecision,
  type TextScheduleNow,
  type TextSchedulePlan,
} from "@/lib/inbound-text-schedule";

export type ExceptionalStopLane = "identity_edit" | "relationship_exit" | "pending_completion";

export function selectExceptionalStopLane(args: {
  identityEditLaneActive: boolean;
  relationshipExitSuppressesOrdinaryCoaching: boolean;
  pendingCompletionSelected: boolean;
}): ExceptionalStopLane | null {
  // Frustration, identity discouragement, and billing-shaped phrases are not
  // conclusive. The ordinary relationship turn already judges a real text stop
  // before it commits a goal, a win, or a schedule. Running this brief as well
  // would be a second interpreter on the same turn.
  void args.identityEditLaneActive;
  void args.relationshipExitSuppressesOrdinaryCoaching;
  if (args.pendingCompletionSelected) return "pending_completion";
  return null;
}

export type ExceptionalStopProtection =
  | { action: "none"; interpreterCalls: number }
  | { action: "protective_stop"; interpreterCalls: number }
  | { action: "pause_saved"; confirmation: string | null; interpreterCalls: number }
  | { action: "pause_unconfirmed"; reason: string; notice: string | null; interpreterCalls: number };

const PAUSE_NOT_SAVED = "I was not able to save that pause.";
const PAUSE_NOT_CONFIRMED = "I could not confirm whether that pause was saved.";

export function exceptionalPauseDisposition(reason: string): "failed" | "unconfirmed" {
  return reason === "confirmed_failure" || reason === "failed" ? "failed" : "unconfirmed";
}

function pauseOnlyDecision(schedule: TextScheduleDecision | undefined): TextScheduleDecision | null {
  if (!schedule || (schedule.pause !== "until" && schedule.pause !== "indefinite")) return null;
  return {
    ...EMPTY_TEXT_SCHEDULE,
    pause: schedule.pause,
    pause_for_days: schedule.pause === "until" ? schedule.pause_for_days : null,
    pause_until_local_date: schedule.pause === "until" ? schedule.pause_until_local_date : null,
  };
}

export function exceptionalPauseNotice(decision: AcceptedCoachingDecision): string | null {
  const saved = exceptionalPauseConfirmation(decision);
  if (saved) return saved;
  if (!decision.exceptional_stop_lane) return null;
  const pause = decision.text_schedule_result?.outcomes.pause;
  if (decision.exceptional_pause_disposition === "failed" || pause === "failed") return PAUSE_NOT_SAVED;
  if (decision.exceptional_pause_disposition === "unconfirmed" || pause === "stale") return PAUSE_NOT_CONFIRMED;
  return null;
}

export function exceptionalPauseConfirmation(decision: AcceptedCoachingDecision): string | null {
  if (!decision.exceptional_stop_lane) return null;
  const receipt = decision.text_schedule_result;
  if (!receipt) return null;
  if (receipt.outcomes.pause !== "saved" && receipt.outcomes.pause !== "already_set") return null;
  if (receipt.saved.pause_indefinite) {
    return receipt.outcomes.pause === "already_set"
      ? "Your scheduled texts were already paused until you turn them back on."
      : "Your scheduled texts are paused until you turn them back on.";
  }
  const fact = writerFactFromPlan({
    plan: decision.text_schedule_plan ?? null,
    current: null,
    receipt,
    at: new Date(receipt.anchored_at),
  });
  const label = fact.confirmed_schedule?.resume_on_label;
  if (!label) return null;
  return receipt.outcomes.pause === "already_set"
    ? `Your scheduled texts were already paused until ${label}.`
    : `Your scheduled texts are paused until ${label}.`;
}

export async function exceptionalPauseConfirmationForJob(messageSid: string): Promise<string | null> {
  const stored = await loadAcceptedCoachingDecision(messageSid);
  if (!stored.ok || !stored.decision) return null;
  return exceptionalPauseNotice(stored.decision);
}

export async function protectExceptionalLaneStop(args: {
  lane: ExceptionalStopLane;
  messageSid: string;
  clerkUserId: string;
  timezone: string;
  clerkTimezone?: unknown;
  commitment: ActiveV2CommitmentRow | null;
  latestInboundText: string;
  receivedAt?: Date | string | null;
  currentTurnMessageSids?: string[];
  memberTurnToken: string | null;
}): Promise<ExceptionalStopProtection> {
  const stored = await loadAcceptedCoachingDecision(args.messageSid);
  if (!stored.ok) throw new Error("accepted_decision_read_failed");
  let interpreterCalls = 0;
  let decision: AcceptedCoachingDecision = stored.decision ?? {
    version: ACCEPTED_COACHING_DECISION_VERSION,
    goal_change: null,
    goal_request_id: stableRequestUuid(`${args.messageSid}:exceptional-stop`),
    brief: null,
    accomplishment_ids: [],
    exceptional_stop_lane: args.lane,
  };
  let persistedRevision: number | null = stored.decision ? (stored.decision.revision ?? 0) : null;
  const commit = async (next: AcceptedCoachingDecision): Promise<AcceptedCoachingDecision> => {
    const saved = await saveAcceptedCoachingDecision({
      messageSid: args.messageSid,
      decision: next,
      expectedRevision: persistedRevision,
      turnToken: args.memberTurnToken,
    });
    if (!saved.ok) {
      throw new Error(
        saved.error === "conflict" ? "accepted_decision_conflict" : "accepted_decision_write_failed"
      );
    }
    persistedRevision = saved.revision;
    return { ...next, revision: saved.revision };
  };

  let scheduleNow: TextScheduleNow | null = null;
  let anchoredAt = args.receivedAt ? new Date(args.receivedAt).toISOString() : new Date().toISOString();
  if (!decision.brief) {
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: args.clerkUserId,
      timezone: args.timezone,
      commitment: args.commitment,
      latestInboundText: args.latestInboundText,
      latestInboundMessageSid: args.messageSid,
      receivedAt: args.receivedAt,
      currentTurnMessageSids: args.currentTurnMessageSids,
      clerkTimezone: args.clerkTimezone,
    });
    if (!loaded.ok) throw new Error("exceptional_stop_packet_unresolved");
    const interpreted = await runInboundSolBriefInterpreter({ packet: loaded.packet });
    interpreterCalls += 1;
    if (!interpreted.ok || !interpreted.brief) {
      throw new Error("exceptional_stop_interpreter_unresolved");
    }
    anchoredAt = loaded.receivedAt.toISOString();
    scheduleNow = loaded.packet.text_schedule_now ?? null;
    decision = await commit({
      ...decision,
      brief: alignInboundBriefGoalToSuppliedContext(interpreted.brief, loaded.packet.coached_goals),
      exceptional_stop_lane: args.lane,
      accomplishment_ids: decision.accomplishment_ids ?? [],
    });
  } else if (decision.exceptional_stop_lane == null) {
    decision = await commit({ ...decision, exceptional_stop_lane: args.lane });
  }

  const brief = decision.brief;
  if (!brief) throw new Error("exceptional_stop_interpreter_unresolved");
  if (brief.inbound.likely_all_proactive_sms_stop === "yes") {
    return { action: "protective_stop", interpreterCalls };
  }

  const unconfirmed = async (
    reason: string
  ): Promise<Extract<ExceptionalStopProtection, { action: "pause_unconfirmed" }>> => {
    const disposition = exceptionalPauseDisposition(reason);
    if (decision.exceptional_pause_disposition !== disposition) {
      const { exceptional_pause_disposition: _previous, ...rest } = decision;
      decision = await commit({ ...rest, exceptional_pause_disposition: disposition });
    }
    return {
      action: "pause_unconfirmed",
      reason,
      notice: exceptionalPauseNotice(decision),
      interpreterCalls,
    };
  };

  const requested = pauseOnlyDecision(brief.inbound.text_schedule);
  if (!requested) return { action: "none", interpreterCalls };

  if (requested.pause === "until" && !decision.text_schedule_plan) {
    if (!scheduleNow) {
      const loaded = await loadInboundRelationshipPacket({
        clerkUserId: args.clerkUserId,
        timezone: args.timezone,
        commitment: args.commitment,
        latestInboundText: args.latestInboundText,
        latestInboundMessageSid: args.messageSid,
        receivedAt: args.receivedAt,
        currentTurnMessageSids: args.currentTurnMessageSids,
        clerkTimezone: args.clerkTimezone,
      });
      if (!loaded.ok) throw new Error("exceptional_stop_packet_unresolved");
      scheduleNow = loaded.packet.text_schedule_now ?? null;
      anchoredAt = loaded.receivedAt.toISOString();
    }
    if (!scheduleNow?.timezone_known) {
      return unconfirmed("timezone_unconfirmed");
    }
  }

  if (decision.text_schedule_result) {
    const pause = decision.text_schedule_result.outcomes.pause;
    if (pause === "saved" || pause === "already_set") {
      return {
        action: "pause_saved",
        confirmation: exceptionalPauseConfirmation(decision),
        interpreterCalls,
      };
    }
    return unconfirmed(pause);
  }

  if (!args.memberTurnToken) {
    return unconfirmed("missing_turn_token");
  }

  const storedPlan =
    decision.text_schedule_plan?.version === "text_schedule_plan_v1" ? decision.text_schedule_plan : null;
  let plan: TextSchedulePlan;
  if (storedPlan) {
    plan = storedPlan;
  } else {
    if (!scheduleNow) {
      const loaded = await loadInboundRelationshipPacket({
        clerkUserId: args.clerkUserId,
        timezone: args.timezone,
        commitment: args.commitment,
        latestInboundText: args.latestInboundText,
        latestInboundMessageSid: args.messageSid,
        receivedAt: args.receivedAt,
        currentTurnMessageSids: args.currentTurnMessageSids,
        clerkTimezone: args.clerkTimezone,
      });
      if (!loaded.ok) throw new Error("exceptional_stop_packet_unresolved");
      scheduleNow = loaded.packet.text_schedule_now ?? null;
      anchoredAt = loaded.receivedAt.toISOString();
    }
    if (!scheduleNow) {
      return unconfirmed("schedule_unread");
    }
    plan = buildTextSchedulePlan({
      decision: requested,
      now: scheduleNow,
      messageSid: args.messageSid,
      turnToken: args.memberTurnToken,
      expectedRevision: persistedRevision ?? 0,
      anchoredAt,
    });
    decision = await commit({ ...decision, text_schedule_plan: plan });
  }

  const pauseAction = plan.commit?.pause_action;
  if (!plan.commit || (pauseAction !== "until" && pauseAction !== "indefinite")) {
    return unconfirmed("pause_not_executable");
  }
  const executed = await executeTextSchedulePlan({
    clerkUserId: args.clerkUserId,
    plan: {
      ...plan,
      commit: { ...plan.commit, expected_revision: persistedRevision ?? 0 },
    },
  });
  if (!executed.ok) {
    return unconfirmed(executed.transport);
  }
  const { exceptional_pause_disposition: _cleared, ...savedDecision } = decision;
  decision = await commit(
    carryTextScheduleResult(
      { ...savedDecision, text_schedule_plan: plan },
      { revision: executed.revision, text_schedule_result: executed.receipt }
    )
  );
  const pauseOutcome = decision.text_schedule_result?.outcomes.pause;
  if (pauseOutcome === "saved" || pauseOutcome === "already_set") {
    return {
      action: "pause_saved",
      confirmation: exceptionalPauseConfirmation(decision),
      interpreterCalls,
    };
  }
  return unconfirmed(pauseOutcome ?? "unconfirmed");
}

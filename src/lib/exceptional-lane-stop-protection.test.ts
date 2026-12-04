import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_TEXT_SCHEDULE, type TextScheduleDecision, type TextScheduleNow } from "@/lib/inbound-text-schedule";
import { detectSmsIdentityEditIntent, isIdentityEditLaneActive } from "@/lib/sms-identity-edit-intent";
import {
  detectSmsRelationshipExitIntent,
  isRelationshipExitLaneActive,
} from "@/lib/sms-relationship-exit-intent";
import type { InboundCoachingBriefV1 } from "@/lib/inbound-sol-coaching-brief";

const decisions = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  revision: null as number | null,
  saves: [] as Array<Record<string, unknown>>,
}));

const interpreter = vi.hoisted(() => vi.fn());
const execute = vi.hoisted(() => vi.fn());
const packetLoads = vi.hoisted(() => vi.fn());

vi.mock("@/lib/inbound-sol-accepted-decision", async () => {
  const actual = await vi.importActual<typeof import("@/lib/inbound-sol-accepted-decision")>(
    "@/lib/inbound-sol-accepted-decision"
  );
  return {
    ...actual,
    loadAcceptedCoachingDecision: async () => ({ ok: true as const, decision: decisions.row }),
    saveAcceptedCoachingDecision: async (args: {
      decision: Record<string, unknown>;
      expectedRevision: number | null;
    }) => {
      if (decisions.revision !== args.expectedRevision) return { ok: false as const, error: "conflict" as const };
      const revision = (args.expectedRevision ?? 0) + 1;
      decisions.revision = revision;
      decisions.row = { ...args.decision, revision };
      decisions.saves.push(decisions.row);
      return { ok: true as const, revision };
    },
  };
});

vi.mock("@/lib/inbound-sol-brief-interpreter", () => ({
  runInboundSolBriefInterpreter: (...args: unknown[]) => interpreter(...args),
}));

vi.mock("@/lib/inbound-text-schedule", async () => {
  const actual = await vi.importActual<typeof import("@/lib/inbound-text-schedule")>(
    "@/lib/inbound-text-schedule"
  );
  return {
    ...actual,
    executeTextSchedulePlan: (...args: unknown[]) => execute(...args),
  };
});

vi.mock("@/lib/inbound-relationship-packet", () => ({
  loadInboundRelationshipPacket: (...args: unknown[]) => packetLoads(...args),
}));

const TOKEN = "11111111-1111-4111-8111-111111111111";
const ANCHOR = "2026-12-04T15:05:00.000Z";

function scheduleNow(): TextScheduleNow {
  return {
    readable: true,
    explicit: true,
    timezone: "America/Chicago",
    timezone_known: true,
    timezone_source: "schedule",
    days: [],
    paused: "no",
    pause_until: null,
    legacy_cadence: null,
    weekend_restriction: null,
    local_date: "2026-12-04",
    zone_local_dates: { "America/Chicago": "2026-12-04" },
    seen: {
      weekly_schedule: {
        monday: 420,
        tuesday: 420,
        wednesday: 420,
        thursday: 420,
        friday: 420,
        saturday: 420,
        sunday: 420,
      },
      schedule_timezone: "America/Chicago",
      pause_until: null,
      pause_indefinite: false,
      cadence_override: null,
      weekend_send_policy: null,
    },
  };
}

function brief(schedule: Partial<TextScheduleDecision>, stop: "yes" | "no"): InboundCoachingBriefV1 {
  return {
    goal_role_today: { goal_id: null, role: "none", canonical_goal: "" },
    inbound: {
      likely_all_proactive_sms_stop: stop,
      text_schedule: { ...EMPTY_TEXT_SCHEDULE, ...schedule },
      accomplishments: [{ kind: "life_win", summary: "Not processed here." }],
    },
  } as InboundCoachingBriefV1;
}

function packet() {
  return {
    ok: true as const,
    receivedAt: new Date(ANCHOR),
    packet: {
      coached_goals: [],
      text_schedule_now: scheduleNow(),
      exact_thread: { messages: [] },
    },
  };
}

function receipt(pause: "saved" | "already_set" | "failed", indefinite = false) {
  return {
    version: "text_schedule_result_v1" as const,
    message_sid: "SMexception",
    anchored_at: ANCHOR,
    outcomes: {
      schedule: "none" as const,
      pause,
      timezone: "none" as const,
      cadence: "none" as const,
    },
    saved: {
      weekly_schedule: scheduleNow().seen?.weekly_schedule ?? null,
      schedule_timezone: "America/Chicago",
      pause_until: indefinite ? null : "2026-12-20T06:00:00.000Z",
      pause_indefinite: indefinite,
      cadence_override: null,
      weekend_send_policy: null,
    },
  };
}

describe("exceptional lane stop protection", () => {
  beforeEach(() => {
    decisions.row = null;
    decisions.revision = null;
    decisions.saves = [];
    interpreter.mockReset();
    execute.mockReset();
    packetLoads.mockReset();
    packetLoads.mockResolvedValue(packet());
    execute.mockResolvedValue({
      ok: true,
      recovered: false,
      revision: 4,
      receipt: receipt("saved"),
    });
  });

  it("routes the three exceptional lanes and leaves ordinary and soft opt-out alone", async () => {
    const { selectExceptionalStopLane } = await import("@/lib/exceptional-lane-stop-protection");
    const identity = detectSmsIdentityEditIntent("Please change my identity.");
    const exit = detectSmsRelationshipExitIntent("Please change my identity.");
    expect(
      selectExceptionalStopLane({
        identityEditLaneActive: isIdentityEditLaneActive({
          detection: identity,
          relationshipExitLaneActive: isRelationshipExitLaneActive({
            detection: exit,
            deferToGoalHandoff: false,
          }),
        }),
        relationshipExitSuppressesOrdinaryCoaching: false,
        pendingCompletionSelected: false,
      })
    ).toBe("identity_edit");

    const billing = detectSmsRelationshipExitIntent("Cancel my membership and stop texting me.");
    const billingActive = isRelationshipExitLaneActive({
      detection: billing,
      deferToGoalHandoff: false,
    });
    expect(billing.category).toBe("subscription_billing");
    expect(
      selectExceptionalStopLane({
        identityEditLaneActive: false,
        relationshipExitSuppressesOrdinaryCoaching: billingActive && billing.category !== "texting_soft_opt_out",
        pendingCompletionSelected: false,
      })
    ).toBe("relationship_exit");

    const soft = detectSmsRelationshipExitIntent("Please stop texting me.");
    expect(soft.category).toBe("texting_soft_opt_out");
    expect(
      selectExceptionalStopLane({
        identityEditLaneActive: false,
        relationshipExitSuppressesOrdinaryCoaching: false,
        pendingCompletionSelected: false,
      })
    ).toBeNull();

    expect(
      selectExceptionalStopLane({
        identityEditLaneActive: false,
        relationshipExitSuppressesOrdinaryCoaching: false,
        pendingCompletionSelected: true,
      })
    ).toBe("pending_completion");

    const route = readFileSync("src/app/api/cron/sms-inbound-coach/route.ts", "utf8");
    const normal = route.indexOf("async function processV2NormalInboundOutcome");
    const protect = route.indexOf("protectExceptionalLaneStop", normal);
    const pending = route.indexOf("await processV2SmsInboundPendingResolution", normal);
    const sol = route.indexOf("await runInboundSolRelationshipTurn", pending);
    expect(protect).toBeGreaterThan(normal);
    expect(pending).toBeGreaterThan(protect);
    expect(sol).toBeGreaterThan(pending);
    const pendingFn = route.indexOf("async function processV2SmsInboundPendingResolution");
    const pendingProtect = route.indexOf("protectExceptionalLaneStop", pendingFn);
    const confirm = route.indexOf("await runSolGoalChangePendingConfirmForInbound", pendingFn);
    expect(pendingProtect).toBeGreaterThan(pendingFn);
    expect(confirm).toBeGreaterThan(pendingProtect);
    expect(route).not.toContain("runInboundSolBriefInterpreter");
    expect(readFileSync("src/lib/exceptional-lane-stop-protection.ts", "utf8")).not.toContain(
      "writeInboundSolBody"
    );
    expect(readFileSync("src/lib/exceptional-lane-stop-protection.ts", "utf8")).not.toContain(
      "runSolGoalChangeSemanticInterpreter"
    );
  });

  it.each(["identity_edit", "relationship_exit", "pending_completion"] as const)(
    "interprets %s once when there is no stop",
    async (lane) => {
      const { protectExceptionalLaneStop } = await import("@/lib/exceptional-lane-stop-protection");
      interpreter.mockResolvedValue({ ok: true, brief: brief({}, "no"), capture: { retry_occurred: false } });
      const result = await protectExceptionalLaneStop({
        lane,
        messageSid: `SM${lane}`,
        clerkUserId: "user_1",
        timezone: "America/Chicago",
        commitment: null,
        latestInboundText: "Please change my identity.",
        receivedAt: ANCHOR,
        memberTurnToken: TOKEN,
      });
      expect(result).toMatchObject({ action: "none", interpreterCalls: 1 });
      expect(interpreter).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
      expect(decisions.saves[0]?.accomplishment_ids).toEqual([]);
      expect(decisions.saves[0]?.exceptional_stop_lane).toBe(lane);
    }
  );

  it("saves only the pause when an identity edit also asks for a schedule change", async () => {
    const { protectExceptionalLaneStop } = await import("@/lib/exceptional-lane-stop-protection");
    interpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          pause: "until",
          pause_until_local_date: "2026-12-20",
          schedule: "replace",
          time_authority: "stated",
          days: [{ weekday: "monday", local_minute: 480 }],
        },
        "no"
      ),
      capture: { retry_occurred: false },
    });
    const result = await protectExceptionalLaneStop({
      lane: "identity_edit",
      messageSid: "SMpause",
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "Change my identity and pause texts until December 20.",
      receivedAt: ANCHOR,
      memberTurnToken: TOKEN,
    });
    expect(result.action).toBe("pause_saved");
    expect(interpreter).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    const commit = execute.mock.calls[0]?.[0]?.plan?.commit;
    expect(commit.pause_action).toBe("until");
    expect(commit.schedule_mode).toBe("none");
    expect(commit.replacement_schedule).toBeNull();
    expect(decisions.saves[0]?.text_schedule_result).toBeUndefined();
    expect(decisions.saves.at(-1)?.text_schedule_result).toMatchObject({ outcomes: { pause: "saved" } });
    if (result.action === "pause_saved") {
      expect(result.confirmation).toContain("paused until");
      expect(result.confirmation).not.toContain("identity");
    }
  });

  it("parks a consent-related stop and does not resume or pause", async () => {
    const { protectExceptionalLaneStop } = await import("@/lib/exceptional-lane-stop-protection");
    interpreter.mockResolvedValue({
      ok: true,
      brief: brief({ pause: "resume", schedule: "enabled_time", days: [{ weekday: "monday", local_minute: 480 }] }, "yes"),
      capture: { retry_occurred: false },
    });
    const result = await protectExceptionalLaneStop({
      lane: "relationship_exit",
      messageSid: "SMstop",
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "Cancel my membership and stop texting me.",
      receivedAt: ANCHOR,
      memberTurnToken: TOKEN,
    });
    expect(result).toMatchObject({ action: "protective_stop", interpreterCalls: 1 });
    expect(execute).not.toHaveBeenCalled();
    expect(decisions.saves).toHaveLength(1);
  });

  it("does not confirm a failed or uncertain pause", async () => {
    const { protectExceptionalLaneStop } = await import("@/lib/exceptional-lane-stop-protection");
    interpreter.mockResolvedValue({
      ok: true,
      brief: brief({ pause: "indefinite" }, "no"),
      capture: { retry_occurred: false },
    });
    execute.mockResolvedValueOnce({ ok: false, transport: "confirmed_failure", error: "inbound_commit_invalid" });
    const failed = await protectExceptionalLaneStop({
      lane: "pending_completion",
      messageSid: "SMfail",
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "Pause my daily texts. I finished the goal.",
      receivedAt: ANCHOR,
      memberTurnToken: TOKEN,
    });
    expect(failed).toMatchObject({
      action: "pause_unconfirmed",
      reason: "confirmed_failure",
      notice: "I was not able to save that pause.",
    });
    expect(decisions.row).toMatchObject({ exceptional_pause_disposition: "failed" });

    decisions.row = null;
    decisions.revision = null;
    decisions.saves = [];
    execute.mockResolvedValueOnce({ ok: false, transport: "uncertain", error: "timeout" });
    const uncertain = await protectExceptionalLaneStop({
      lane: "pending_completion",
      messageSid: "SMunclear",
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "Pause my daily texts.",
      receivedAt: ANCHOR,
      memberTurnToken: TOKEN,
    });
    expect(uncertain).toMatchObject({
      action: "pause_unconfirmed",
      reason: "uncertain",
      notice: "I could not confirm whether that pause was saved.",
    });
    expect(String(uncertain.notice)).not.toContain("was not able to save");
    expect(String(uncertain.notice)).not.toContain("are paused");
    expect(interpreter).toHaveBeenCalledTimes(2);
  });

  it("reuses an accepted decision after a lost response and does not reinterpret it", async () => {
    const { protectExceptionalLaneStop } = await import("@/lib/exceptional-lane-stop-protection");
    decisions.revision = 2;
    decisions.row = {
      version: "inbound_sol_decision_v1",
      goal_change: null,
      goal_request_id: "11111111-1111-4111-8111-111111111111",
      accomplishment_ids: [],
      exceptional_stop_lane: "identity_edit",
      revision: 2,
      brief: brief({ pause: "until", pause_until_local_date: "2026-12-20" }, "no"),
      text_schedule_plan: {
        version: "text_schedule_plan_v1",
        inquiry: "none",
        withheld: null,
        commit: {
          pause_action: "until",
          schedule_mode: "none",
          pause_until: "2026-12-20T06:00:00.000Z",
          message_sid: "SMlost",
          turn_token: TOKEN,
          expected_revision: 2,
          anchored_at: ANCHOR,
        },
      },
    };
    execute.mockResolvedValueOnce({
      ok: true,
      recovered: true,
      revision: 5,
      receipt: receipt("already_set"),
    });
    const recovered = await protectExceptionalLaneStop({
      lane: "identity_edit",
      messageSid: "SMlost",
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "Change my identity and pause texts until December 20.",
      receivedAt: ANCHOR,
      memberTurnToken: TOKEN,
    });
    expect(interpreter).not.toHaveBeenCalled();
    expect(packetLoads).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(recovered.action).toBe("pause_saved");
    if (recovered.action === "pause_saved") expect(recovered.confirmation).toContain("already paused");

    execute.mockClear();
    const retry = await protectExceptionalLaneStop({
      lane: "identity_edit",
      messageSid: "SMlost",
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "Change my identity and pause texts until December 20.",
      receivedAt: ANCHOR,
      memberTurnToken: TOKEN,
    });
    expect(interpreter).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(retry.action).toBe("pause_saved");
  });

  it("does not accept a failed interpreter call as no stop", async () => {
    const { protectExceptionalLaneStop } = await import("@/lib/exceptional-lane-stop-protection");
    interpreter.mockResolvedValue({ ok: false, brief: null, error: "transport", capture: { retry_occurred: true } });
    await expect(
      protectExceptionalLaneStop({
        lane: "relationship_exit",
        messageSid: "SMdown",
        clerkUserId: "user_1",
        timezone: "America/Chicago",
        commitment: null,
        latestInboundText: "Cancel my membership.",
        receivedAt: ANCHOR,
        memberTurnToken: TOKEN,
      })
    ).rejects.toThrow("exceptional_stop_interpreter_unresolved");
    expect(decisions.saves).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(interpreter).toHaveBeenCalledTimes(1);
  });

  it("does not time a pause when the delivery zone is unconfirmed", async () => {
    const { protectExceptionalLaneStop } = await import("@/lib/exceptional-lane-stop-protection");
    packetLoads.mockResolvedValue({
      ...packet(),
      packet: {
        ...packet().packet,
        text_schedule_now: { ...scheduleNow(), timezone: null, timezone_known: false, timezone_source: "unknown" },
      },
    });
    interpreter.mockResolvedValue({
      ok: true,
      brief: brief({ pause: "until", pause_until_local_date: "2026-12-20" }, "no"),
      capture: { retry_occurred: false },
    });
    const result = await protectExceptionalLaneStop({
      lane: "pending_completion",
      messageSid: "SMzone",
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "I finished that goal. Pause texts until December 20.",
      receivedAt: ANCHOR,
      memberTurnToken: TOKEN,
    });
    expect(result).toMatchObject({
      action: "pause_unconfirmed",
      reason: "timezone_unconfirmed",
      notice: "I could not confirm whether that pause was saved.",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps a lost exclusive lane out of ordinary coaching and on the review list", () => {
    const turn = readFileSync("src/lib/inbound-sol-relationship-turn.ts", "utf8");
    const retained = turn.indexOf('return noSend("exceptional_lane_retained"');
    const preference = turn.indexOf("if (!decision.text_schedule_result && args.memberTurnToken)");
    expect(retained).toBeGreaterThan(0);
    expect(preference).toBeGreaterThan(retained);
    const route = readFileSync("src/app/api/cron/sms-inbound-coach/route.ts", "utf8");
    const branch = route.indexOf('solTurn.noSendReason === "exceptional_lane_retained"');
    const recovered = route.indexOf("const recovered = await protectExceptionalLaneStop", branch);
    const review = route.indexOf("needs_manual_review", recovered);
    const ordinary = route.indexOf('solTurn.noSendReason === "manual_pat_answer_needed"', branch);
    expect(branch).toBeGreaterThan(0);
    expect(recovered).toBeGreaterThan(branch);
    expect(review).toBeGreaterThan(recovered);
    expect(ordinary).toBeGreaterThan(review);
    expect(route.slice(branch, ordinary)).toContain('recovered.action === "protective_stop"');
    expect(route.slice(branch, ordinary)).not.toContain('status: "cancelled"');
    const morning = readFileSync("src/app/admin/tyler-text-overview/morning/page.tsx", "utf8");
    expect(morning).toContain("InboundManualReviewPanel");
    const panel = readFileSync(
      "src/app/admin/tyler-text-overview/inbound-manual-review-panel.tsx",
      "utf8"
    );
    expect(panel).toContain("needs_manual_review");
    expect(panel).toContain("Manual Pat Answers");
    expect(panel).not.toContain("pending");
    expect(panel).not.toContain("raw_body");
  });
});

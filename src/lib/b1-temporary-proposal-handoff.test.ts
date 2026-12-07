import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";

type Row = Record<string, unknown>;

const tables = vi.hoisted(() => ({
  commitments: new Map<string, Row>(),
  failNextRead: false,
  rejectNextUpdate: false,
}));

function matches(row: Row, filters: Array<(row: Row) => boolean>): boolean {
  return filters.every((filter) => filter(row));
}

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      let patch: Row | null = null;
      const api = {
        select() {
          return api;
        },
        update(next: Row) {
          patch = next;
          return api;
        },
        eq(column: string, value: unknown) {
          filters.push((row) => row[column] === value);
          return api;
        },
        is(column: string, value: unknown) {
          filters.push((row) => (value == null ? row[column] == null : row[column] === value));
          return api;
        },
        gt(column: string, value: unknown) {
          filters.push((row) => String(row[column] ?? "") > String(value));
          return api;
        },
        not(column: string, operator: string, value: unknown) {
          if (operator === "is" && value == null) {
            filters.push((row) => row[column] != null);
          }
          return api;
        },
        order() {
          return api;
        },
        insert() {
          return Promise.resolve({ error: null });
        },
        maybeSingle() {
          return Promise.resolve(finish(true));
        },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(finish(false)).then(resolve, reject);
        },
      };

      function finish(single: boolean) {
        if (table !== "v2_commitment") {
          return { data: single ? null : [], error: null, count: 0 };
        }
        if (tables.failNextRead && !patch) {
          tables.failNextRead = false;
          return { data: null, error: { message: "read_failed" }, count: null };
        }
        const hits = [...tables.commitments.values()].filter((row) => matches(row, filters));
        if (patch) {
          if (tables.rejectNextUpdate) {
            tables.rejectNextUpdate = false;
            return { data: null, error: null, count: 0 };
          }
          if (hits.length !== 1) return { data: null, error: null, count: 0 };
          const next = { ...hits[0], ...patch };
          tables.commitments.set(String(next.id), next);
          return { data: single ? next : [next], error: null, count: 1 };
        }
        return {
          data: single ? hits[0] ?? null : hits,
          error: null,
          count: hits.length,
        };
      }

      return api;
    },
    rpc(name: string, params?: Record<string, unknown>) {
      if (name !== "v2_apply_overlay_consent_mutation" || !params) {
        return Promise.resolve({ data: null, error: { message: "rpc_missing" } });
      }
      const id = String(params.p_commitment_id ?? "");
      const current = tables.commitments.get(id);
      if (!current) return Promise.resolve({ data: [{ result: "not_found" }], error: null });
      const updatedAt = new Date().toISOString();
      const next = {
        ...current,
        adaptive_ask_text: params.p_proposal_text,
        adaptive_ask_active_from: updatedAt,
        adaptive_ask_expires_at: params.p_overlay_expires_at,
        adaptive_proposal_text: null,
        adaptive_proposal_created_at: null,
        adaptive_proposal_expires_at: null,
        updated_at: updatedAt,
      };
      tables.commitments.set(id, next);
      return Promise.resolve({ data: [{ result: "applied", updated_at: updatedAt }], error: null });
    },
  },
}));

import { buildAuthorizedTemporaryConfirmationAsk } from "@/lib/sol-goal-change-confirmation-guard";
import { emptySolGoalChangeSemanticResult } from "@/lib/sol-goal-change-semantic";
import { resolveTemporaryOverlayExpiry } from "@/lib/sol-goal-change-temporary-duration";
import { runSolTemporaryOverlayConfirmForInbound } from "@/lib/sol-goal-change-temporary-confirm";
import {
  handStandaloneAdaptiveProposalToTemporaryPending,
  recordCommunicatedTemporaryConfirmationPrompt,
} from "@/lib/sol-goal-change-temporary-pending";
import { applySolActiveTemporaryOverlayRevert } from "@/lib/sol-goal-change-temporary-revert";
import { releaseObsoleteBlockerWindowForRefine } from "@/lib/v2-commitment";

const NOW = Date.parse("2026-12-06T18:00:00.000Z");
const PROPOSAL_EXPIRES = "2026-12-08T18:00:00.000Z";
const CANONICAL = "Practice guitar for thirty minutes";
const PROPOSAL = "Practice guitar for ten minutes";

function row(overrides: Row = {}): Row {
  return {
    id: "goal-1",
    clerk_user_id: "user-1",
    status: "active",
    behavior_statement: CANONICAL,
    title: "Guitar",
    success_criteria: null,
    blocker_capture_expires_at: null,
    blocker_capture_after_event: null,
    adaptive_ask_text: null,
    adaptive_ask_active_from: null,
    adaptive_ask_expires_at: null,
    adaptive_proposal_text: PROPOSAL,
    adaptive_proposal_created_at: "2026-12-06T12:00:00.000Z",
    adaptive_proposal_expires_at: PROPOSAL_EXPIRES,
    accountability_phase: "active_accountability",
    reactivation_entered_at: null,
    reactivation_last_sent_at: null,
    reactivation_entry_reason_code: null,
    refresh_session: null,
    commitment_refresh_last_prompted_at: null,
    pending_resolution_kind: null,
    pending_resolution_created_at: null,
    pending_resolution_expires_at: null,
    pending_resolution_payload: null,
    updated_at: "2026-12-06T12:00:00.000Z",
    started_at: "2026-08-01T00:00:00.000Z",
    created_at: "2026-08-01T00:00:00.000Z",
    cadence_kind: "daily",
    member_deleted_at: null,
    overarching_objective: null,
    objective_posture: null,
    ...overrides,
  };
}

function stored(): Row {
  const found = tables.commitments.get("goal-1");
  if (!found) throw new Error("missing goal");
  return found;
}

function payloadOf(found: Row): Record<string, unknown> {
  return found.pending_resolution_payload as Record<string, unknown>;
}

describe("standalone proposal handoff", () => {
  beforeEach(() => {
    tables.commitments.clear();
    tables.failNextRead = false;
    tables.rejectNextUpdate = false;
    tables.commitments.set("goal-1", row());
  });

  async function hand(commitmentOverrides?: Row) {
    const commitment = {
      ...(stored() as unknown as ActiveV2CommitmentRow),
      ...commitmentOverrides,
    } as ActiveV2CommitmentRow;
    return handStandaloneAdaptiveProposalToTemporaryPending({
      clerkUserId: commitment.clerk_user_id,
      commitment,
      nowMs: NOW,
    });
  }

  it("makes a valid proposal available to SOL without consent or activation", async () => {
    const result = await hand();
    expect(result).toEqual({ ok: true, outcome: "established" });
    const saved = stored();
    expect(saved.behavior_statement).toBe(CANONICAL);
    expect(saved.adaptive_ask_text).toBeNull();
    expect(saved.adaptive_proposal_text).toBeNull();
    expect(saved.pending_resolution_kind).toBe("commitment_tighten");
    expect(saved.pending_resolution_expires_at).toBe(PROPOSAL_EXPIRES);
    const payload = payloadOf(saved);
    expect(payload.candidate_behavior_statement).toBe(PROPOSAL);
    expect(payload.sol_temporary_overlay).toBe(true);
    expect(payload.temporary_duration_days).toBe(7);
    expect(payload.temporary_expires_at).toBeNull();
    expect(payload.confirmation_prompt_sent_at).toBeNull();
    expect(payload.raw_user_text).toBe("");
    expect(payload.inbound_message_sid).toBe("");
    expect(payload.canonical_behavior_snapshot).toBe(CANONICAL);
  });

  it("repeats safely after the canonical pending is established", async () => {
    expect(await hand()).toEqual({ ok: true, outcome: "established" });
    const again = await handStandaloneAdaptiveProposalToTemporaryPending({
      clerkUserId: "user-1",
      commitment: stored() as unknown as ActiveV2CommitmentRow,
      nowMs: NOW,
    });
    expect(again).toEqual({ ok: true, outcome: "already_established" });
    expect(stored().adaptive_ask_text).toBeNull();
    expect(stored().pending_resolution_kind).toBe("commitment_tighten");
    expect(payloadOf(stored()).candidate_behavior_statement).toBe(PROPOSAL);
  });

  it("does not overwrite a different actionable pending", async () => {
    tables.commitments.set(
      "goal-1",
      row({
        pending_resolution_kind: "commitment_replace",
        pending_resolution_created_at: "2026-12-06T12:00:00.000Z",
        pending_resolution_expires_at: "2026-12-20T12:00:00.000Z",
        pending_resolution_payload: {
          source: "sms_inbound",
          detected_intent: "sms_replace_request",
          raw_user_text: "Make guitar the saved goal",
          inbound_message_sid: "SMlive",
          ai_confidence: null,
          sms_state: "awaiting_confirmation",
          candidate_behavior_statement: "Play one song a day",
          sol_goal_id: "goal-1",
        },
      })
    );
    const before = structuredClone(stored());
    expect(await hand()).toEqual({ ok: false, outcome: "pending_conflict" });
    expect(stored()).toEqual(before);
  });

  it("does not resurrect an expired proposal", async () => {
    tables.commitments.set(
      "goal-1",
      row({ adaptive_proposal_expires_at: "2026-12-01T00:00:00.000Z" })
    );
    const before = structuredClone(stored());
    expect(await hand()).toEqual({ ok: false, outcome: "expired" });
    expect(stored()).toEqual(before);
  });

  it("keeps the proposal when the conversion write does not land", async () => {
    tables.rejectNextUpdate = true;
    expect(await hand()).toEqual({ ok: false, outcome: "cas_mismatch" });
    expect(stored().adaptive_proposal_text).toBe(PROPOSAL);
    expect(stored().pending_resolution_kind).toBeNull();
  });

  it("clears an expired pending and still hands off a valid proposal", async () => {
    tables.commitments.set(
      "goal-1",
      row({
        pending_resolution_kind: "commitment_replace",
        pending_resolution_created_at: "2026-11-01T00:00:00.000Z",
        pending_resolution_expires_at: "2026-12-01T00:00:00.000Z",
        pending_resolution_payload: {
          source: "sms_inbound",
          sms_state: "awaiting_confirmation",
          detected_intent: "sms_replace_request",
          raw_user_text: "Change the saved goal",
          inbound_message_sid: "SMold",
          ai_confidence: null,
          candidate_behavior_statement: "Play one song a day",
        },
      })
    );
    const result = await hand();
    expect(result).toEqual({ ok: true, outcome: "established" });
    expect(payloadOf(stored()).candidate_behavior_statement).toBe(PROPOSAL);
    expect(stored().adaptive_proposal_text).toBeNull();
  });

  it("rejects a proposal that belongs to someone else", async () => {
    expect(
      await handStandaloneAdaptiveProposalToTemporaryPending({
        clerkUserId: "user-2",
        commitment: stored() as unknown as ActiveV2CommitmentRow,
        nowMs: NOW,
      })
    ).toEqual({ ok: false, outcome: "not_applied" });
    expect(stored().adaptive_proposal_text).toBe(PROPOSAL);
  });
});

describe("handed-off temporary confirmation", () => {
  const timezone = "America/New_York";

  function confirmingSemantic() {
    const semantic = emptySolGoalChangeSemanticResult();
    semantic.goal_change.intent = "temporary_adjustment";
    semantic.goal_change.confirms_existing_pending = true;
    semantic.goal_change.goal_id = "goal-1";
    return semantic;
  }

  beforeEach(() => {
    tables.commitments.clear();
    tables.failNextRead = false;
    tables.rejectNextUpdate = false;
    tables.commitments.set("goal-1", row());
  });

  it("asks before a prompt and activates for seven days only after that prompt is accepted", async () => {
    expect(
      await handStandaloneAdaptiveProposalToTemporaryPending({
        clerkUserId: "user-1",
        commitment: stored() as unknown as ActiveV2CommitmentRow,
        nowMs: NOW,
      })
    ).toEqual({ ok: true, outcome: "established" });
    expect(payloadOf(stored()).confirmation_prompt_sent_at).toBeNull();
    expect(payloadOf(stored()).temporary_expires_at).toBeNull();

    const unrelated = await runSolTemporaryOverlayConfirmForInbound({
      clerkUserId: "user-1",
      commitment: stored() as unknown as ActiveV2CommitmentRow,
      inboundRaw: "Yes",
      messageSid: "SMunrelated",
      timezone,
      now: new Date(NOW),
      mutationClock: () => NOW,
      semanticResult: confirmingSemantic(),
    });
    expect(unrelated.consequence).toBe("ambiguous");
    expect(unrelated.authorization.temporary_adjustment_apply_authorized).not.toBe(true);
    expect(unrelated.authorization.temporary_adjustment_confirmation_authorized).toBe(true);
    expect(stored().adaptive_ask_text).toBeNull();
    expect(stored().behavior_statement).toBe(CANONICAL);
    expect(payloadOf(stored()).confirmation_prompt_sent_at).toBeNull();

    const acceptedAt = "2026-12-06T18:05:00.000Z";
    const asked = buildAuthorizedTemporaryConfirmationAsk(unrelated.authorization);
    await recordCommunicatedTemporaryConfirmationPrompt({
      clerkUserId: "user-1",
      commitmentId: "goal-1",
      acceptedAtIso: acceptedAt,
      acceptedBody: asked,
    });
    expect(payloadOf(stored()).confirmation_prompt_sent_at).toBe(acceptedAt);

    const acceptanceMs = Date.parse("2026-12-06T19:00:00.000Z");
    const expected = resolveTemporaryOverlayExpiry({
      temporary_duration_kind: "days",
      temporary_duration_days: 7,
      temporary_weekday: null,
      temporary_end_local_date: null,
      timezone,
      now: new Date(acceptanceMs),
    });
    const confirmed = await runSolTemporaryOverlayConfirmForInbound({
      clerkUserId: "user-1",
      commitment: stored() as unknown as ActiveV2CommitmentRow,
      inboundRaw: "Yes",
      messageSid: "SMconfirm",
      timezone,
      now: new Date(acceptanceMs),
      mutationClock: () => acceptanceMs,
      semanticResult: confirmingSemantic(),
    });
    expect(confirmed.consequence).toBe("applied");
    expect(confirmed.authorization.temporary_adjustment_apply_authorized).toBe(true);
    expect(stored().behavior_statement).toBe(CANONICAL);
    expect(stored().adaptive_ask_text).toBe(PROPOSAL);
    expect(stored().adaptive_ask_expires_at).toBe(expected.expires_at_utc);
    expect(stored().pending_resolution_kind).toBeNull();

    const reverted = await applySolActiveTemporaryOverlayRevert({
      clerkUserId: "user-1",
      commitment: stored() as unknown as ActiveV2CommitmentRow,
      inboundMessageSid: "SMrevert",
      mutationClock: () => acceptanceMs + 1000,
    });
    expect(reverted.forensics.overlay_revert_proved).toBe(true);
    expect(stored().adaptive_ask_text).toBeNull();
    expect(stored().adaptive_ask_expires_at).toBeNull();
    expect(stored().behavior_statement).toBe(CANONICAL);
  });

  it("does not treat an unrelated accepted outbound as the confirmation question", async () => {
    expect(
      await handStandaloneAdaptiveProposalToTemporaryPending({
        clerkUserId: "user-1",
        commitment: stored() as unknown as ActiveV2CommitmentRow,
        nowMs: NOW,
      })
    ).toEqual({ ok: true, outcome: "established" });
    await recordCommunicatedTemporaryConfirmationPrompt({
      clerkUserId: "user-1",
      commitmentId: "goal-1",
      acceptedAtIso: "2026-12-06T18:05:00.000Z",
      acceptedBody: "How did practice go today?",
    });
    expect(payloadOf(stored()).confirmation_prompt_sent_at).toBeNull();

    const unrelated = await runSolTemporaryOverlayConfirmForInbound({
      clerkUserId: "user-1",
      commitment: stored() as unknown as ActiveV2CommitmentRow,
      inboundRaw: "Yes",
      messageSid: "SMunrelated",
      timezone,
      now: new Date(NOW),
      mutationClock: () => NOW,
      semanticResult: confirmingSemantic(),
    });
    expect(unrelated.consequence).toBe("ambiguous");
    expect(unrelated.authorization.temporary_adjustment_apply_authorized).not.toBe(true);
    expect(stored().adaptive_ask_text).toBeNull();
    expect(stored().behavior_statement).toBe(CANONICAL);
    expect(payloadOf(stored()).confirmation_prompt_sent_at).toBeNull();
  });

  it("does not stamp a proposal that changed before the outbound was accepted", async () => {
    expect(
      await handStandaloneAdaptiveProposalToTemporaryPending({
        clerkUserId: "user-1",
        commitment: stored() as unknown as ActiveV2CommitmentRow,
        nowMs: NOW,
      })
    ).toEqual({ ok: true, outcome: "established" });
    const asked = buildAuthorizedTemporaryConfirmationAsk({
      goal_change_confirmation_authorized: false,
      goal_change_apply_authorized: false,
      candidate_behavior_statement: PROPOSAL,
      canonical_behavior_statement: CANONICAL,
      pending_state: "awaiting_confirmation",
      previous_behavior_statement: null,
      previous_commitment_id: null,
      active_commitment_id: "goal-1",
      pending_cleared: false,
      temporary_adjustment_confirmation_authorized: true,
      temporary_last_included_local_date: null,
    });
    const payload = payloadOf(stored());
    payload.candidate_behavior_statement = "Practice guitar for five minutes";
    payload.candidate_tightened_bar = "Practice guitar for five minutes";
    await recordCommunicatedTemporaryConfirmationPrompt({
      clerkUserId: "user-1",
      commitmentId: "goal-1",
      acceptedAtIso: "2026-12-06T18:05:00.000Z",
      acceptedBody: asked,
    });
    expect(payloadOf(stored()).confirmation_prompt_sent_at).toBeNull();
    expect(payloadOf(stored()).candidate_behavior_statement).toBe(
      "Practice guitar for five minutes"
    );
    expect(stored().adaptive_ask_text).toBeNull();
    expect(stored().behavior_statement).toBe(CANONICAL);
  });
});

describe("obsolete blocker window before refine", () => {
  beforeEach(() => {
    tables.commitments.clear();
    tables.failNextRead = false;
    tables.rejectNextUpdate = false;
  });

  it("clears only the matching unexpired window and returns the new version", async () => {
    tables.commitments.set(
      "goal-1",
      row({
        adaptive_proposal_text: null,
        adaptive_proposal_created_at: null,
        adaptive_proposal_expires_at: null,
        blocker_capture_expires_at: "2099-01-01T00:00:00.000Z",
        blocker_capture_after_event: "user_no",
        updated_at: "2026-12-06T12:00:00.000Z",
      })
    );
    const next = await releaseObsoleteBlockerWindowForRefine({
      clerkUserId: "user-1",
      commitmentId: "goal-1",
      expectedUpdatedAt: "2026-12-06T12:00:00.000Z",
    });
    expect(next).not.toBe("2026-12-06T12:00:00.000Z");
    expect(stored().blocker_capture_expires_at).toBeNull();
    expect(stored().blocker_capture_after_event).toBeNull();
    expect(stored().updated_at).toBe(next);
  });

  it("leaves the window when the version or a live proposal does not match", async () => {
    tables.commitments.set(
      "goal-1",
      row({
        blocker_capture_expires_at: "2099-01-01T00:00:00.000Z",
        blocker_capture_after_event: "user_partial",
        adaptive_proposal_expires_at: "2099-01-01T00:00:00.000Z",
      })
    );
    const stale = await releaseObsoleteBlockerWindowForRefine({
      clerkUserId: "user-1",
      commitmentId: "goal-1",
      expectedUpdatedAt: "2026-12-05T00:00:00.000Z",
    });
    expect(stale).toBe("2026-12-05T00:00:00.000Z");
    expect(stored().blocker_capture_expires_at).toBe("2099-01-01T00:00:00.000Z");

    const blocked = await releaseObsoleteBlockerWindowForRefine({
      clerkUserId: "user-1",
      commitmentId: "goal-1",
      expectedUpdatedAt: "2026-12-06T12:00:00.000Z",
    });
    expect(blocked).toBe("2026-12-06T12:00:00.000Z");
    expect(stored().blocker_capture_expires_at).toBe("2099-01-01T00:00:00.000Z");
    expect(stored().adaptive_proposal_text).toBe(PROPOSAL);
  });

  it("does not clear another member or a deleted account", async () => {
    tables.commitments.set(
      "goal-1",
      row({
        adaptive_proposal_text: null,
        adaptive_proposal_created_at: null,
        adaptive_proposal_expires_at: null,
        blocker_capture_expires_at: "2099-01-01T00:00:00.000Z",
        blocker_capture_after_event: "user_no",
      })
    );
    const otherMember = await releaseObsoleteBlockerWindowForRefine({
      clerkUserId: "user-2",
      commitmentId: "goal-1",
      expectedUpdatedAt: "2026-12-06T12:00:00.000Z",
    });
    expect(otherMember).toBe("2026-12-06T12:00:00.000Z");
    expect(stored().blocker_capture_expires_at).toBe("2099-01-01T00:00:00.000Z");

    tables.commitments.set(
      "goal-1",
      row({
        adaptive_proposal_text: null,
        adaptive_proposal_created_at: null,
        adaptive_proposal_expires_at: null,
        blocker_capture_expires_at: "2099-01-01T00:00:00.000Z",
        blocker_capture_after_event: "user_no",
        member_deleted_at: "2026-12-06T11:00:00.000Z",
      })
    );
    const deleted = await releaseObsoleteBlockerWindowForRefine({
      clerkUserId: "user-1",
      commitmentId: "goal-1",
      expectedUpdatedAt: "2026-12-06T12:00:00.000Z",
    });
    expect(deleted).toBe("2026-12-06T12:00:00.000Z");
    expect(stored().blocker_capture_expires_at).toBe("2099-01-01T00:00:00.000Z");
    expect(stored().member_deleted_at).toBe("2026-12-06T11:00:00.000Z");
  });

  it("fails closed when the goal read fails", async () => {
    tables.failNextRead = true;
    tables.commitments.set("goal-1", row());
    await expect(
      releaseObsoleteBlockerWindowForRefine({
        clerkUserId: "user-1",
        commitmentId: "goal-1",
        expectedUpdatedAt: "2026-12-06T12:00:00.000Z",
      })
    ).rejects.toThrow("goal_read_failed");
  });
});

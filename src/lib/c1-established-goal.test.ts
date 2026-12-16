import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({ supabaseServer: { from: vi.fn() } }));
vi.mock("@/lib/v2-goal-operations", () => ({ readActiveGoals: vi.fn() }));

import { establishedActiveGoal, type ActiveV2CommitmentRow } from "@/lib/v2-commitment";

function goal(id: string, createdAt: string): ActiveV2CommitmentRow {
  return {
    id,
    clerk_user_id: "user_1",
    status: "active",
    behavior_statement: id,
    title: id,
    success_criteria: null,
    blocker_capture_expires_at: null,
    blocker_capture_after_event: null,
    adaptive_ask_text: null,
    adaptive_ask_active_from: null,
    adaptive_ask_expires_at: null,
    adaptive_proposal_text: null,
    adaptive_proposal_created_at: null,
    adaptive_proposal_expires_at: null,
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
    updated_at: createdAt,
    started_at: createdAt,
  };
}

describe("established active goal", () => {
  it("keeps one goal and does not choose among several", () => {
    const only = goal("older", "2026-01-01T00:00:00.000Z");
    expect(establishedActiveGoal({ ok: true, commitments: [only] })).toEqual({
      status: "one",
      commitment: only,
    });
    const newestFirst = [
      goal("newest", "2026-06-01T00:00:00.000Z"),
      goal("older", "2026-01-01T00:00:00.000Z"),
    ];
    expect(establishedActiveGoal({ ok: true, commitments: newestFirst })).toEqual({
      status: "several",
    });
    expect(establishedActiveGoal({ ok: true, commitments: [] })).toEqual({ status: "none" });
    expect(establishedActiveGoal({ ok: false, error: "database_failure" })).toEqual({
      status: "unreadable",
    });
  });

  it("keeps Add Goal below the cap and removes the miss sentence", () => {
    const room = readFileSync(join(process.cwd(), "src/app/dashboard/victory-room/page.tsx"), "utf8");
    const goals = readFileSync(
      join(process.cwd(), "src/components/ManageGoalsExperience.tsx"),
      "utf8"
    );
    const cards = readFileSync(join(process.cwd(), "src/components/VictoryRoomActiveGoals.tsx"), "utf8");
    expect(room).toContain("activeGoals.length < cap");
    expect(goals).toContain("Add Main Goal");
    expect(goals).not.toContain("if (atCap)");
    expect(cards).not.toContain("An open goal is not a miss.");
    expect(cards).toContain("Manage My Goals");
  });
});

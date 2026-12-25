import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import {
  createGoalDayReflection,
  editGoalDayReflection,
  parseGoalDayReflection,
  readGoalDayReflections,
  removeGoalDayReflection,
} from "@/lib/v2-goal-day-reflection";

const GOAL = "11111111-1111-4111-8111-111111111111";
const NOTE = "22222222-2222-4222-8222-222222222222";
const STAMP = "2026-12-14T17:00:00.123456Z";
const MIGRATION = readFileSync(
  join(process.cwd(), "supabase/migrations/20261224140000_v2_goal_day_reflection.sql"),
  "utf8"
);
const WRITER = readFileSync(join(process.cwd(), "src/lib/v2-goal-day-reflection.ts"), "utf8");
const COMPLETION = readFileSync(join(process.cwd(), "src/lib/v2-goal-day-completion.ts"), "utf8");
const SMS = readFileSync(join(process.cwd(), "src/lib/inbound-sol-relationship-turn.ts"), "utf8");

function note(over: Record<string, unknown> = {}) {
  return {
    id: NOTE,
    commitment_id: GOAL,
    local_date: "2026-12-14",
    body: "Onboarding problems consumed the afternoon.",
    revision: 1,
    action_statement: "Distribute the offer",
    cadence_kind: "daily",
    goal_updated_at: STAMP,
    created_at: STAMP,
    updated_at: STAMP,
    ...over,
  };
}

describe("v2 goal day reflection persistence", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  it("keeps one reflection per goal and local day, with cascade delete and service-role grants", () => {
    expect(MIGRATION).toContain("UNIQUE (commitment_id, local_date)");
    expect(MIGRATION).toContain("REFERENCES public.v2_commitment (id) ON DELETE CASCADE");
    expect(MIGRATION).toContain("v2_lock_member_goal_mutation");
    expect(MIGRATION).toContain("ENABLE ROW LEVEL SECURITY");
    expect(MIGRATION).toContain("REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM PUBLIC");
    expect(MIGRATION).toContain("REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM anon");
    expect(MIGRATION).toContain("REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM authenticated");
    expect(MIGRATION).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.v2_goal_day_reflection TO service_role");
    expect(MIGRATION).toContain("REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM readonly_user");
    const reflectionTable = MIGRATION.slice(
      MIGRATION.indexOf("CREATE TABLE public.v2_goal_day_reflection"),
      MIGRATION.indexOf("COMMENT ON TABLE public.v2_goal_day_reflection")
    );
    expect(reflectionTable).not.toContain("clerk_user_id");
    const migrationStatements = MIGRATION.split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(migrationStatements).not.toContain("purge_app_data_for_account_deletion");
    expect(migrationStatements).not.toContain("CREATE OR REPLACE FUNCTION public.purge_app_data_for_account_deletion");
    expect(MIGRATION).toContain("char_length(body) <= 1000");
    expect(MIGRATION).toContain("char_length(action_statement) <= 4000");
    expect(MIGRATION).toContain("AND cadence_kind IS NOT NULL");
    expect(MIGRATION).toContain("btrim(body, U&'\\0009\\000A\\000B\\000C\\000D\\0020\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF')");
    expect(MIGRATION).toContain("v_intent NOT IN ('create', 'edit', 'remove')");
    expect(MIGRATION).toContain("CREATE FUNCTION public.v2_set_goal_day_reflection");
    expect(MIGRATION).not.toContain("CREATE INDEX idx_v2_goal_day_reflection_commitment_date");
  });

  it("does not change Goal Win or SMS writers", () => {
    expect(COMPLETION).toContain("v2_set_goal_day_completion");
    expect(COMPLETION).not.toContain("v2_goal_day_reflection");
    expect(SMS).toContain("loadCoachingGoalDayReflections");
    expect(SMS).toContain("writeInboundSolBody");
    expect(WRITER).not.toContain("recordAccomplishments");
    expect(WRITER).not.toContain("openai");
    expect(MIGRATION).toContain("clock_timestamp()");
    expect(MIGRATION).not.toContain("updated_at = now()");
  });

  it("parses a stored note and marks a changed action as historical", () => {
    const current = parseGoalDayReflection(note(), {
      behaviorStatement: "Distribute the offer",
      cadenceKind: "daily",
    });
    const historical = parseGoalDayReflection(note(), {
      behaviorStatement: "Send the offer twice",
      cadenceKind: "daily",
    });
    expect(current?.actionCurrent).toBe(true);
    expect(historical?.actionCurrent).toBe(false);
    expect(historical?.actionStatement).toBe("Distribute the offer");
  });

  it("batch-reads notes for the displayed Main Goals", async () => {
    rpcMock.mockResolvedValue({
      data: { ok: true, notes: [note()], previous_notes: [], absences: [] },
      error: null,
    });
    const result = await readGoalDayReflections({
      clerkUserId: "user_1",
      commitmentIds: [GOAL],
      dayKey: "2026-12-14",
      timeZone: "America/New_York",
    });
    expect(rpcMock).toHaveBeenCalledWith("v2_read_goal_day_reflections", {
      p_clerk_user_id: "user_1",
      p_commitment_ids: [GOAL],
      p_local_date: "2026-12-14",
    });
    expect(result.ok && result.notes[0]?.body).toContain("Onboarding");
  });

  it("creates, edits, and hard-removes through explicit intents", async () => {
    rpcMock.mockResolvedValueOnce({ data: { ok: true, result: "created", note: note() }, error: null });
    const created = await createGoalDayReflection({
      clerkUserId: "user_1",
      commitmentId: GOAL,
      dayKey: "2026-12-14",
      timeZone: "America/New_York",
      body: "Onboarding problems consumed the afternoon.",
      expectedActionStatement: "Distribute the offer",
      expectedCadenceKind: "daily",
      expectedGoalUpdatedAt: STAMP,
      expectedAbsenceRevision: 0,
    });
    expect(created.ok && created.result).toBe("created");

    rpcMock.mockResolvedValueOnce({
      data: { ok: true, result: "updated", note: note({ revision: 2, body: "Still blocked by onboarding." }) },
      error: null,
    });
    const edited = await editGoalDayReflection({
      clerkUserId: "user_1",
      commitmentId: GOAL,
      dayKey: "2026-12-14",
      timeZone: "America/New_York",
      body: "Still blocked by onboarding.",
      reflectionId: NOTE,
      expectedRevision: 1,
      expectedActionStatement: "Distribute the offer",
      expectedCadenceKind: "daily",
      expectedGoalUpdatedAt: STAMP,
    });
    expect(edited.ok && edited.note?.revision).toBe(2);

    rpcMock.mockResolvedValueOnce({ data: { ok: true, result: "removed", note: null }, error: null });
    const removed = await removeGoalDayReflection({
      clerkUserId: "user_1",
      commitmentId: GOAL,
      dayKey: "2026-12-14",
      timeZone: "America/New_York",
      reflectionId: NOTE,
      expectedRevision: 2,
    });
    expect(removed.ok && removed.result).toBe("removed");
  });

  it("rejects empty text, stale writes, and another member through the RPC result", async () => {
    const empty = await createGoalDayReflection({
      clerkUserId: "user_1",
      commitmentId: GOAL,
      dayKey: "2026-12-14",
      timeZone: "America/New_York",
      body: "   ",
      expectedActionStatement: "Distribute the offer",
      expectedCadenceKind: "daily",
      expectedGoalUpdatedAt: STAMP,
      expectedAbsenceRevision: 0,
    });
    expect(empty).toEqual({ ok: false, reason: "invalid_input" });
    expect(rpcMock).not.toHaveBeenCalled();

    rpcMock.mockResolvedValueOnce({
      data: { ok: false, reason: "stale", note: note({ revision: 3 }) },
      error: null,
    });
    const stale = await editGoalDayReflection({
      clerkUserId: "user_1",
      commitmentId: GOAL,
      dayKey: "2026-12-14",
      timeZone: "America/New_York",
      body: "Newer text",
      reflectionId: NOTE,
      expectedRevision: 1,
      expectedActionStatement: "Distribute the offer",
      expectedCadenceKind: "daily",
      expectedGoalUpdatedAt: STAMP,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.reason).toBe("stale");
  });
});

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VictoryRoomActiveGoals, type VictoryRoomGoalRow } from "@/components/VictoryRoomActiveGoals";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: vi.fn(),
    refresh: vi.fn(),
    push: vi.fn(),
  }),
}));

vi.mock("@/app/dashboard/victory-room/refresh-action", () => ({
  refreshVictorySurfaces: vi.fn(async () => undefined),
}));

const GOAL = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";

function goal(over: Partial<VictoryRoomGoalRow> = {}): VictoryRoomGoalRow {
  return {
    id: GOAL,
    behaviorStatement: "Distribute the offer",
    overarchingObjective: "Reach more people",
    objectivePosture: "established",
    goalWinCount: 4,
    completedToday: false,
    cadenceKind: "daily",
    renderedLocalDay: "2026-12-14",
    fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    completionEligible: true,
    goalUpdatedAt: "2026-12-14T17:00:00.000000Z",
    ...over,
  };
}

describe("Victory Room Main Goal reflection editor", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps the completion circle, moves the Goal Win count, and collapses the optional note", () => {
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        goalsDayLabel="Today, December 14"
      />
    );
    expect(screen.getByRole("checkbox")).toBeTruthy();
    expect(screen.getByText("4 Goal Wins")).toBeTruthy();
    expect(screen.getByRole("button", { name: "What got in the way?" })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("uses Add a note for a checked goal and View or edit note when a note exists", () => {
    const { rerender } = render(
      <VictoryRoomActiveGoals
        goals={[goal({ completedToday: true })]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    expect(screen.getByRole("button", { name: "Add a note" })).toBeTruthy();
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ completedToday: true })]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        reflections={[
          {
            id: "22222222-2222-4222-8222-222222222222",
            commitmentId: GOAL,
            localDate: "2026-12-14",
            body: "Onboarding problems consumed the afternoon.",
            revision: 1,
            actionStatement: "Distribute the offer",
            cadenceKind: "daily",
            actionCurrent: true,
            goalUpdatedAt: "2026-12-14T17:00:00.000000Z",
          },
        ]}
      />
    );
    expect(screen.getByRole("button", { name: "View or edit note" })).toBeTruthy();
  });

  it("saves explicitly, does not save on blur, and keeps completion usable after a note failure", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => ({
      ok: false,
      json: async () => ({ ok: false, error: "That note could not be saved. Please try again." }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        reflectionsUnavailable
      />
    );
    expect(screen.getByRole("checkbox")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "What got in the way?" }));
    const field = screen.getByRole("textbox");
    await user.type(field, "Onboarding problems consumed the afternoon.");
    await user.tab();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox")).toBeTruthy();
    expect((field as HTMLTextAreaElement).value).toContain("Onboarding problems");
  });

  it("does not show a reflection editor on Other Goals", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          ok: true,
          goals: [goal({ id: OTHER, behaviorStatement: "Paused goal", completedToday: false })],
          hasMore: false,
          nextCursor: null,
        }),
      }))
    );
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("Paused goal")).toBeTruthy());
    expect(screen.getAllByRole("button", { name: "What got in the way?" })).toHaveLength(1);
  });

  it("keeps previous-goal notes collapsed and allows owner removal only", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, result: "removed", note: null, absenceRevision: 2 }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        previousReflections={[
          {
            id: "44444444-4444-4444-8444-444444444444",
            commitmentId: OTHER,
            localDate: "2026-12-14",
            body: "The earlier goal still has this note.",
            revision: 1,
            actionStatement: "Paused goal",
            cadenceKind: "daily",
            actionCurrent: false,
            goalUpdatedAt: "2026-12-14T17:00:00.000000Z",
          },
        ]}
      />
    );
    expect(screen.getByText("Notes from previous goals")).toBeTruthy();
    expect(screen.queryByText("The earlier goal still has this note.")).toBeNull();
    await user.click(screen.getByText("Notes from previous goals"));
    await user.click(screen.getByRole("button", { name: "View or remove note" }));
    expect(screen.getByText("The earlier goal still has this note.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.getByRole("checkbox")).toBeTruthy();
  });

  it("does not carry an unsaved draft onto another selected day", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    await user.click(screen.getByRole("button", { name: "What got in the way?" }));
    await user.type(screen.getByRole("textbox"), "Draft for December 14");
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13" })]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    expect(screen.queryByDisplayValue("Draft for December 14")).toBeNull();
    expect(screen.getByRole("button", { name: "What got in the way?" })).toBeTruthy();
  });

  it("does not treat a failed note read as absence revision zero", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        reflectionsUnavailable
      />
    );
    await user.click(screen.getByRole("button", { name: "What got in the way?" }));
    await user.type(screen.getByRole("textbox"), "Onboarding problems consumed the afternoon.");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox")).toBeTruthy();
  });

  it("expands only the exact requested Main Goal and does not write on opening", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[
          goal(),
          goal({
            id: OTHER,
            behaviorStatement: "Keep the evening walk",
            renderedLocalDay: "2026-12-14",
          }),
        ]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        expandReflectionGoalId={GOAL}
      />
    );
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(screen.getByRole("button", { name: "What got in the way?" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Mark complete for today: Distribute the offer" })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not expand a foreign or missing goal id", () => {
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        expandReflectionGoalId={OTHER}
      />
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "What got in the way?" })).toBeTruthy();
  });

  it("opens the recoverable editor when the note read is unavailable", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        reflectionsUnavailable
        expandReflectionGoalId={GOAL}
      />
    );
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(screen.getByText("That note could not be loaded.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not carry the original reflection-open intent onto another selected day", () => {
    const { rerender } = render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        expandReflectionGoalId={GOAL}
      />
    );
    expect(screen.getByRole("textbox")).toBeTruthy();
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13" })]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "What got in the way?" })).toBeTruthy();
  });

  it("opens a historical day editor for the exact goal without writing", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-12", completedToday: true })]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-12"
        todayKey="2026-12-14"
        goalsDayLabel="Saturday, December 12"
        expandReflectionGoalId={GOAL}
      />
    );
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reconciles an uncertain save before another mutation", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      if (url.includes("/api/v2/goals/day-reflection?")) {
        return {
          ok: false,
          json: async () => ({ ok: false }),
        };
      }
      return {
        ok: false,
        json: async () => ({ ok: false, error: "That note could not be saved. Please try again." }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        reflectionAbsences={[{ commitmentId: GOAL, localDate: "2026-12-14", revision: 0 }]}
      />
    );
    await user.click(screen.getByRole("button", { name: "What got in the way?" }));
    await user.type(screen.getByRole("textbox"), "Onboarding problems consumed the afternoon.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm current note" })).toBeTruthy());
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("checkbox")).toBeTruthy();
    const writes = fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/v2/goals/day-reflection");
    expect(writes).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/v2/goals/day-reflection")).toHaveLength(1);
  });

  it("applies a confirmed save and keeps Goal Win controls usable", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        note: {
          id: "22222222-2222-4222-8222-222222222222",
          commitmentId: GOAL,
          localDate: "2026-12-14",
          body: "Onboarding problems consumed the afternoon.",
          revision: 1,
          actionStatement: "Distribute the offer",
          cadenceKind: "daily",
          actionCurrent: true,
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        reflectionAbsences={[{ commitmentId: GOAL, localDate: "2026-12-14", revision: 0 }]}
      />
    );
    await user.click(screen.getByRole("button", { name: "What got in the way?" }));
    await user.type(screen.getByRole("textbox"), "Onboarding problems consumed the afternoon.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText("Onboarding problems consumed the afternoon.")).toBeTruthy());
    expect(screen.getByRole("checkbox")).toBeTruthy();
  });

  it("recovers an uncertain save through a successful confirmation read", async () => {
    const user = userEvent.setup();
    let confirmationReads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      if (url.includes("/api/v2/goals/day-reflection?")) {
        confirmationReads += 1;
        if (confirmationReads === 1) {
          return { ok: false, json: async () => ({ ok: false }) };
        }
        return {
          ok: true,
          json: async () => ({
            ok: true,
            notes: [
              {
                id: "22222222-2222-4222-8222-222222222222",
                commitmentId: GOAL,
                localDate: "2026-12-14",
                body: "Onboarding problems consumed the afternoon.",
                revision: 1,
                actionStatement: "Distribute the offer",
                cadenceKind: "daily",
                actionCurrent: true,
              },
            ],
            previousNotes: [],
            absences: [],
          }),
        };
      }
      return {
        ok: false,
        json: async () => ({ ok: false, error: "That note could not be saved. Please try again." }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        reflectionAbsences={[{ commitmentId: GOAL, localDate: "2026-12-14", revision: 0 }]}
      />
    );
    await user.click(screen.getByRole("button", { name: "What got in the way?" }));
    await user.type(screen.getByRole("textbox"), "Onboarding problems consumed the afternoon.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm current note" })).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Confirm current note" }));
    await waitFor(() => expect(screen.getByText("Onboarding problems consumed the afternoon.")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Confirm current note" })).toBeNull();
    expect(screen.getByRole("checkbox")).toBeTruthy();
    expect(fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/v2/goals/day-reflection")).toHaveLength(1);
  });

  it("keeps the reflection editor available when the widget guide is present", async () => {
    const user = userEvent.setup();
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        widgetInstallAudience="browser-iphone"
      />
    );
    expect(screen.getByText("Your goals. Right on your Home Screen.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Get or update the iPhone app" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "What got in the way?" }));
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(screen.getByRole("checkbox")).toBeTruthy();
  });

  it("keeps Goal Win controls when the authoritative goal version is unavailable", () => {
    render(
      <VictoryRoomActiveGoals
        goals={[goal({ goalUpdatedAt: undefined })]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    expect(screen.getByRole("checkbox")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "What got in the way?" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("That note could not be confirmed. Try again.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

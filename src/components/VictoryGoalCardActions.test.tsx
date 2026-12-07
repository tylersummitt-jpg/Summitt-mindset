/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VictoryGoalCardActions, type VictoryGoalCardModel } from "@/components/VictoryGoalCardActions";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

vi.mock("@/app/dashboard/victory-room/refresh-action", () => ({
  refreshVictorySurfaces: vi.fn(async () => undefined),
}));

const incoming: VictoryGoalCardModel = {
  id: "incoming",
  behaviorStatement: "Read one page before bed",
  updatedAt: "2026-08-02T00:00:00.000Z",
  status: "paused",
  goalWinCount: 0,
  coachingAction: "Start Coaching",
};

const choices = [
  { id: "walk", behaviorStatement: "Walk after dinner", updatedAt: "2026-08-01T00:00:00.000Z" },
  { id: "stretch", behaviorStatement: "Stretch at noon", updatedAt: "2026-08-01T01:00:00.000Z" },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("VictoryGoalCardActions replacement", () => {
  it("requires an explicit outgoing goal and a confirmation click", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <VictoryGoalCardActions goal={incoming} pauseChoices={choices} atCap />
    );

    await user.click(screen.getByRole("button", { name: "Start Coaching" }));
    expect(screen.getByText(/Read one page before bed/)).toBeTruthy();
    expect(screen.getByText(/Incoming goal:/)).toBeTruthy();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    expect((screen.getByRole("button", { name: "Confirm Replacement" }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText("Incoming goal:")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Start Coaching" }));
    await user.click(screen.getByRole("radio", { name: "Walk after dinner" }));
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    });
    await user.click(screen.getByRole("button", { name: "Confirm Replacement" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined;
    const body = JSON.parse(String(sent?.body));
    expect(body.operation).toBe("replace_with_existing");
    expect(body.outgoingCommitmentId).toBe("walk");
    expect(body.outgoingExpectedUpdatedAt).toBe("2026-08-01T00:00:00.000Z");
    expect(body.incomingCommitmentId).toBe("incoming");
    expect(body.incomingExpectedUpdatedAt).toBe("2026-08-02T00:00:00.000Z");
  });

  it("does not send a second replacement while the first is in flight", async () => {
    const user = userEvent.setup();
    let release: (value: { ok: boolean; json: () => Promise<{ ok: boolean }> }) => void = () => undefined;
    const pending = new Promise<{ ok: boolean; json: () => Promise<{ ok: boolean }> }>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(() => pending);
    vi.stubGlobal("fetch", fetchMock);

    render(<VictoryGoalCardActions goal={incoming} pauseChoices={choices} atCap />);
    await user.click(screen.getByRole("button", { name: "Start Coaching" }));
    await user.click(screen.getByRole("radio", { name: "Stretch at noon" }));
    const confirm = screen.getByRole("button", { name: "Confirm Replacement" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release({ ok: true, json: async () => ({ ok: true }) });
  });

  it("reactivates directly when a coached place is open", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ ok: true }),
      init,
    }));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <VictoryGoalCardActions
        goal={{ ...incoming, coachingAction: "Resume Coaching" }}
        pauseChoices={choices}
        atCap={false}
      />
    );
    await user.click(screen.getByRole("button", { name: "Resume Coaching" }));
    expect(screen.queryByRole("button", { name: "Confirm Replacement" })).toBeNull();
    const sent = fetchMock.mock.calls[0]?.[1];
    const body = JSON.parse(String(sent?.body));
    expect(body.operation).toBe("reactivate");
    expect(body.commitmentId).toBe("incoming");
  });
});

describe("VictoryGoalCardActions cadence reporting", () => {
  const active: VictoryGoalCardModel = {
    ...incoming,
    status: "active",
    cadenceKind: "daily",
  };

  it("offers a partial report only for an every-day goal", () => {
    render(<VictoryGoalCardActions goal={active} reporting />);
    expect(screen.getByRole("button", { name: "I partly did this" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "I did not do this" })).toBeTruthy();
    cleanup();
    render(
      <VictoryGoalCardActions goal={{ ...active, cadenceKind: "non_daily" }} reporting />
    );
    expect(screen.queryByRole("button", { name: "I partly did this" })).toBeNull();
    expect(screen.getByRole("button", { name: "I missed an agreed action" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "I did this" })).toBeTruthy();
  });
});

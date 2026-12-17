/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
  id: "33333333-3333-4333-8333-333333333333",
  behaviorStatement: "Read one page before bed",
  overarchingObjective: "Read more",
  objectivePosture: "established",
  updatedAt: "2026-08-02T00:00:00.000000Z",
  status: "paused",
  goalWinCount: 0,
  cadenceKind: "daily",
};

const choices = [
  {
    id: "44444444-4444-4444-8444-444444444444",
    behaviorStatement: "Walk after dinner",
    overarchingObjective: "Feel stronger",
    objectivePosture: "established",
    updatedAt: "2026-08-01T00:00:00.123456Z",
    goalWinCount: 2,
  },
  {
    id: "55555555-5555-4555-8555-555555555555",
    behaviorStatement: "Stretch at noon",
    updatedAt: "2026-08-01T01:00:00.000Z",
    goalWinCount: null,
  },
];

const baseProps = {
  category: "other" as const,
  atCap: true,
  mainChoices: choices,
  onRoster: vi.fn(async () => ({ kind: "full" as const, choices })),
  onSettled: vi.fn(),
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("VictoryGoalCardActions replacement", () => {
  it("requires an explicit outgoing goal and sends the reviewed roster once", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<VictoryGoalCardActions goal={incoming} {...baseProps} />);

    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    expect(screen.getByRole("heading", { name: "Switch Main Goals" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Switch Main Goals" }));
    expect(screen.getByText("Read one page before bed")).toBeTruthy();
    expect(screen.getAllByText("0 Goal Wins").length).toBeGreaterThan(0);
    expect(screen.getByText("2 Goal Wins")).toBeTruthy();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    expect((screen.getByRole("button", { name: "Switch Main Goals" }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Walk after dinner/ }));
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined;
    const body = JSON.parse(String(sent?.body));
    expect(body.operation).toBe("replace_with_existing");
    expect(body.outgoingCommitmentId).toBe(choices[0]?.id);
    expect(body.outgoingExpectedUpdatedAt).toBe("2026-08-01T00:00:00.123456Z");
    expect(body.incomingCommitmentId).toBe(incoming.id);
    expect(body.incomingExpectedUpdatedAt).toBe("2026-08-02T00:00:00.000000Z");
    expect(body.expectedActiveRoster).toEqual([
      { id: choices[0]?.id, updatedAt: "2026-08-01T00:00:00.123456Z" },
      { id: choices[1]?.id, updatedAt: "2026-08-01T01:00:00.000Z" },
    ]);
    expect(String(sent?.body)).not.toContain("2026-08-01T00:00:00.123Z");
  });

  it("does not send a second replacement while the first is in flight", async () => {
    const user = userEvent.setup();
    let release: (value: { ok: boolean; status: number; json: () => Promise<{ ok: boolean }> }) => void = () => undefined;
    const pending = new Promise<{ ok: boolean; status: number; json: () => Promise<{ ok: boolean }> }>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(() => pending);
    vi.stubGlobal("fetch", fetchMock);

    render(<VictoryGoalCardActions goal={incoming} {...baseProps} />);
    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Stretch at noon/ }));
    const confirm = screen.getByRole("button", { name: "Switch Main Goals" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release({ ok: true, status: 200, json: async () => ({ ok: true }) });
  });

  it("closes a stale replacement when the reviewed roster has room and does not write again", async () => {
    const user = userEvent.setup();
    let reviews = 0;
    const onRoster = vi.fn(async () => {
      reviews += 1;
      if (reviews === 1) return { kind: "full" as const, choices };
      return { kind: "room" as const };
    });
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryGoalCardActions goal={incoming} {...baseProps} onRoster={onRoster} />);
    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Walk after dinner/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText("You have room for another Main Goal. No need to move one out.")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("requires a new choice when a stale roster is still full", async () => {
    const user = userEvent.setup();
    let reviews = 0;
    const refreshed = choices.map((choice) => ({ ...choice, updatedAt: "2026-08-03T00:00:00.000000Z" }));
    const onRoster = vi.fn(async () => {
      reviews += 1;
      return { kind: "full" as const, choices: reviews === 1 ? choices : refreshed };
    });
    let posts = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      posts += 1;
      if (posts === 1) {
        return {
          ok: false,
          status: 409,
          json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryGoalCardActions goal={incoming} {...baseProps} onRoster={onRoster} />);
    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Walk after dinner/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    expect((screen.getByRole("button", { name: "Switch Main Goals" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("radio", { name: /Walk after dinner/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(body.outgoingExpectedUpdatedAt).toBe("2026-08-03T00:00:00.000000Z");
    expect(body.expectedActiveRoster[0].updatedAt).toBe("2026-08-03T00:00:00.000000Z");
  });

  it("closes the chooser when the fresh roster cannot be read", async () => {
    const user = userEvent.setup();
    let reviews = 0;
    const onRoster = vi.fn(async () => {
      reviews += 1;
      return reviews === 1 ? { kind: "full" as const, choices } : { kind: "unreadable" as const };
    });
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryGoalCardActions goal={incoming} {...baseProps} onRoster={onRoster} />);
    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Stretch at noon/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    expect(screen.getByText("Current goals could not be verified.")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("makes a Main Goal directly when a place is open", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    render(<VictoryGoalCardActions goal={incoming} {...baseProps} atCap={false} />);
    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.operation).toBe("reactivate");
    expect(body.commitmentId).toBe(incoming.id);
  });
});

describe("VictoryGoalCardActions management menu", () => {
  it("moves a Main Goal without a confirmation and does not offer completion or reporting", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryGoalCardActions
        goal={{ ...incoming, status: "active", goalWinCount: 1 }}
        {...baseProps}
        category="main"
      />
    );
    expect(screen.getByText("1 Goal Win")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "I did this" })).toBeNull();
    expect(screen.queryByRole("button", { name: "I did not do this" })).toBeNull();
    expect(screen.queryByRole("button", { name: "I partly did this" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Complete" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Complete Goal" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Move to Other Goals" }));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.operation).toBe("pause");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks before deleting and cancel writes nothing", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryGoalCardActions goal={incoming} {...baseProps} atCap={false} />);
    await user.click(screen.getByRole("button", { name: "Delete Goal" }));
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(dialog);
    expect(within(dialog).getByText(/previously earned Goal Wins will remain/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete Goal" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete Goal" }));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.operation).toBe("soft_delete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the same request id when the result cannot be confirmed", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: false,
      status: 502,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryGoalCardActions goal={{ ...incoming, status: "active" }} {...baseProps} category="main" />);
    await user.click(screen.getByRole("button", { name: "Move to Other Goals" }));
    expect(screen.getByText("We could not confirm that change.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move to Other Goals" }));
    const first = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const second = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(second.requestId).toBe(first.requestId);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

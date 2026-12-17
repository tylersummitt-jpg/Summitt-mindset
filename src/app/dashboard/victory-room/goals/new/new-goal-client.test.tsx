/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import NewGoalClient from "./new-goal-client";
import EditGoalClient from "../[goalId]/edit/edit-goal-client";

const push = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

vi.mock("@/app/dashboard/victory-room/refresh-action", () => ({
  refreshVictorySurfaces: vi.fn(async () => undefined),
}));

const ACTION = "Walk 10,000 steps every day before breakfast.";
const GOAL = "22222222-2222-4222-8222-222222222222";
const MAIN = "33333333-3333-4333-8333-333333333333";
const STAMP = "2026-12-16T12:38:23.730829Z";

function activeGoals(count = 1) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      view: "active",
      cap: 3,
      goals: Array.from({ length: count }, (_, index) => ({
        id: index === 0 ? MAIN : `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`,
        behaviorStatement: `Main action ${index} stays fully worded.`,
        overarchingObjective: "Feel stronger",
        objectivePosture: "established",
        cadenceKind: "daily",
        status: "active",
        updatedAt: STAMP,
        createdAt: STAMP,
        goalWinCount: 2,
      })),
    }),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockReset();
  refresh.mockReset();
  vi.mocked(refreshVictorySurfaces).mockReset();
  vi.mocked(refreshVictorySurfaces).mockResolvedValue(undefined);
});

async function fill(user: ReturnType<typeof userEvent.setup>, purpose = "") {
  if (purpose) await user.type(screen.getByLabelText("What are you working toward?"), purpose);
  await user.type(screen.getByLabelText("What will you do to get there?"), ACTION);
}

describe("Add Goal", () => {
  it("creates a Main Goal below capacity without a purpose or a title", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("view=active")) return activeGoals(1);
      void init;
      return { ok: true, status: 200, json: async () => ({ ok: true, updatedAt: STAMP }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{ day: "2026-12-16", month: "2026-12" }} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
    const body = JSON.parse(String(post?.[1]?.body));
    expect(body.operation).toBe("create_active");
    expect(body.behaviorStatement).toBe(ACTION);
    expect(body.cadence).toBe("daily");
    expect(body.title).toBeUndefined();
    expect(body.objectivePosture).toBeUndefined();
    expect(body.objectiveText).toBeUndefined();
    expect(push).toHaveBeenCalledWith("/dashboard/victory-room/goals?month=2026-12&day=2026-12-16");
  });

  it("creates an Other Goal with a purpose and does not change the words", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="other" context={{}} />);
    await fill(user, "Lose 25 pounds");
    await user.click(screen.getByRole("radio", { name: "Not every day" }));
    expect(screen.getByText(/three times a week or every weekday/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add Other Goal" }));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.operation).toBe("create_saved");
    expect(body.objectivePosture).toBe("established");
    expect(body.objectiveText).toBe("Lose 25 pounds");
    expect(body.behaviorStatement).toBe(ACTION);
    expect(body.cadence).toBe("non_daily");
  });

  it("does not write a second goal when the first create cannot be confirmed", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes("view=active")) return activeGoals(1);
      throw new Error("network");
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    expect(screen.getByRole("heading", { name: "We could not confirm that your goal was saved." })).toBeTruthy();
    expect(screen.getByText("Retrying the original save will not create a duplicate goal.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add Main Goal" })).toBeNull();
    const posts = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Retry Save" }));
    const again = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(again).toHaveLength(2);
    const first = JSON.parse(String(posts[0]?.[1]?.body));
    const second = JSON.parse(String(again[1]?.[1]?.body));
    expect(second.requestId).toBe(first.requestId);
    expect(second.behaviorStatement).toBe(first.behaviorStatement);
  });

  it("does not create another goal when the Action Goal changes after an unresolved create", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes("view=active")) return activeGoals(1);
      throw new Error("network");
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    const action = screen.queryByLabelText("What will you do to get there?") as HTMLTextAreaElement | null;
    if (action && !action.disabled) {
      await user.clear(action);
      await user.type(action, "A different action that must not create another goal today.");
    }
    const addAgain = screen.queryByRole("button", { name: "Add Main Goal" });
    if (addAgain) await user.click(addAgain);
    else await user.click(screen.getByRole("button", { name: "Retry Save" }));
    const posts = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts.length).toBeGreaterThan(1);
    const first = JSON.parse(String(posts[0]?.[1]?.body));
    const second = JSON.parse(String(posts[1]?.[1]?.body));
    expect(second.requestId).toBe(first.requestId);
    expect(second.behaviorStatement).toBe(first.behaviorStatement);
    expect(second.operation).toBe("create_active");
  });

  it("keeps the original create frozen when an exact retry is rejected before the writer", async () => {
    const user = userEvent.setup();
    let posts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes("view=active")) return activeGoals(1);
      posts += 1;
      if (posts === 1) throw new Error("network");
      return { ok: false, status: 401, json: async () => ({ ok: false, error: "Please sign in again." }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    expect(screen.getByRole("heading", { name: "We could not confirm that your goal was saved." })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry Save" }));
    expect(screen.getByRole("heading", { name: "We could not confirm that your goal was saved." })).toBeTruthy();
    expect(screen.getByText("Please sign in again.")).toBeTruthy();
    expect(screen.getByText("Retrying the original save will not create a duplicate goal.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add Main Goal" })).toBeNull();
    expect(screen.queryByLabelText("What will you do to get there?")).toBeNull();
    expect(screen.getByRole("link", { name: "Back to Manage My Goals" }).getAttribute("href")).toBe(
      "/dashboard/victory-room/goals"
    );
    const sent = fetchMock.mock.calls
      .filter((call) => call[1]?.method === "POST")
      .map((call) => JSON.parse(String(call[1]?.body)));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0].operation).toBe("create_active");
    expect(sent[0].behaviorStatement).toBe(ACTION);
    expect(sent[1].requestId).toBe(sent[0].requestId);
    await user.click(screen.getByRole("button", { name: "Retry Save" }));
    const again = fetchMock.mock.calls
      .filter((call) => call[1]?.method === "POST")
      .map((call) => JSON.parse(String(call[1]?.body)));
    expect(again).toHaveLength(3);
    expect(again[2]).toEqual(sent[0]);
    expect(screen.queryByRole("button", { name: "Add Main Goal" })).toBeNull();
  });

  it("resolves an unresolved Main Goal when the original request is replayed", async () => {
    const user = userEvent.setup();
    let posts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes("view=active")) return activeGoals(1);
      posts += 1;
      if (posts === 1) return { ok: false, status: 200, json: async () => ({ ok: false, code: "recorded", error: "That goal was already saved." }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, updatedAt: STAMP }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{ day: "2026-12-16", month: "2026-12" }} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    expect(screen.queryByRole("button", { name: "Add Main Goal" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry Save" }));
    const bodies = fetchMock.mock.calls
      .filter((call) => call[1]?.method === "POST")
      .map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies).toHaveLength(2);
    expect(bodies[1].requestId).toBe(bodies[0].requestId);
    expect(bodies[1].behaviorStatement).toBe(ACTION);
    expect(push).toHaveBeenCalledWith("/dashboard/victory-room/goals?month=2026-12&day=2026-12-16");
  });

  it("keeps an unresolved Other Goal on the original purpose and request", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: false,
      status: 504,
      json: async () => ({ message: "gateway" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="other" context={{}} />);
    await fill(user, "Lose 25 pounds");
    await user.click(screen.getByRole("radio", { name: "Not every day" }));
    await user.click(screen.getByRole("button", { name: "Add Other Goal" }));
    expect(screen.queryByLabelText("What will you do to get there?")).toBeNull();
    const back = screen.getByRole("link", { name: "Back to Manage My Goals" });
    expect(back.getAttribute("href")).toBe("/dashboard/victory-room/goals");
    await user.click(back);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Retry Save" }));
    const posts = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    const first = JSON.parse(String(posts[0]?.[1]?.body));
    const second = JSON.parse(String(posts[1]?.[1]?.body));
    expect(second).toEqual(first);
    expect(second.operation).toBe("create_saved");
    expect(second.objectiveText).toBe("Lose 25 pounds");
    expect(second.cadence).toBe("non_daily");
  });

  it("retries a Main Goal switch with the frozen roster and does not choose a different goal", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return activeGoals(3);
      return { ok: false, status: 502, json: async () => ({ error: "bad gateway" }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user, "Lose 25 pounds");
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Main action 0/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText(/Main action 0 stays fully worded/)).toBeTruthy();
    const beforeRetry = fetchMock.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Retry Save" }));
    const posts = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts).toHaveLength(2);
    const first = JSON.parse(String(posts[0]?.[1]?.body));
    const second = JSON.parse(String(posts[1]?.[1]?.body));
    expect(second).toEqual(first);
    expect(second.operation).toBe("replace_with_new");
    expect(second.outgoingCommitmentId).toBe(MAIN);
    expect(second.outgoingExpectedUpdatedAt).toBe(STAMP);
    expect(second.expectedActiveRoster).toHaveLength(3);
    expect(JSON.stringify(second.expectedActiveRoster)).toContain("730829Z");
    expect(fetchMock.mock.calls.slice(beforeRetry).every((call) => call[1]?.method === "POST")).toBe(true);
  });

  it("does not create another goal when refresh fails after a confirmed save", async () => {
    const user = userEvent.setup();
    vi.mocked(refreshVictorySurfaces).mockRejectedValueOnce(new Error("refresh down"));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method) return activeGoals(1);
      return { ok: true, status: 200, json: async () => ({ ok: true, updatedAt: STAMP }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    expect(screen.getByRole("heading", { name: "Your goal was saved. Current goals could not be verified." })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add Main Goal" })).toBeNull();
    expect(push).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(push).toHaveBeenCalledWith("/dashboard/victory-room/goals");
  });

  it("does not navigate from an obsolete create or restore that draft on a new visit", async () => {
    const user = userEvent.setup();
    let release: (value: { ok: boolean; status: number; json: () => Promise<{ ok: boolean }> }) => void = () => undefined;
    const pending = new Promise<{ ok: boolean; status: number; json: () => Promise<{ ok: boolean }> }>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method) return activeGoals(1);
      return pending;
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = render(<NewGoalClient category="main" context={{}} />);
    await fill(user);
    const pendingClick = user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(true));
    first.unmount();
    await act(async () => {
      release({ ok: true, status: 200, json: async () => ({ ok: true, updatedAt: STAMP }) });
      await pendingClick;
    });
    expect(push).not.toHaveBeenCalled();
    render(<NewGoalClient category="main" context={{}} />);
    expect((screen.getByLabelText("What will you do to get there?") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByText(ACTION)).toBeNull();
  });

  it("switches a new Main Goal only after an outgoing goal is chosen", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method) return activeGoals(3);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user, "Lose 25 pounds");
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    expect(screen.getByRole("heading", { name: "Switch Main Goals" })).toBeTruthy();
    expect(screen.getByText("0 Goal Wins")).toBeTruthy();
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("What will you do to get there?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Main action 0/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
    const body = JSON.parse(String(post?.[1]?.body));
    expect(body.operation).toBe("replace_with_new");
    expect(body.expectedActiveRoster).toHaveLength(3);
    expect(body.outgoingExpectedUpdatedAt).toBe(STAMP);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("closes a stale Main Goal switch when the fresh roster has room and does not write", async () => {
    const user = userEvent.setup();
    let activeReads = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
        };
      }
      activeReads += 1;
      return activeGoals(activeReads === 1 ? 3 : 2);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user, "Lose 25 pounds");
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Main action 0/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    expect(screen.getByText("You have room for another Main Goal. No need to move one out.")).toBeTruthy();
    expect((screen.getByLabelText("What will you do to get there?") as HTMLTextAreaElement).value).toBe(ACTION);
    expect((screen.getByLabelText("What are you working toward?") as HTMLTextAreaElement).value).toBe("Lose 25 pounds");
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    const posts = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts).toHaveLength(2);
    const body = JSON.parse(String(posts[1]?.[1]?.body));
    expect(body.operation).toBe("create_active");
    expect(body.behaviorStatement).toBe(ACTION);
    expect(body.objectiveText).toBe("Lose 25 pounds");
    expect(body.outgoingCommitmentId).toBeUndefined();
    expect(body.expectedActiveRoster).toBeUndefined();
    expect(body.requestId).not.toBe(JSON.parse(String(posts[0]?.[1]?.body)).requestId);
  });

  it("closes a stale Main Goal switch when the roster cannot be read and keeps the draft", async () => {
    const user = userEvent.setup();
    let activeReads = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
        };
      }
      activeReads += 1;
      if (activeReads === 1) return activeGoals(3);
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user, "Lose 25 pounds");
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Main action 0/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    expect(screen.getByText("Current goals could not be verified.")).toBeTruthy();
    expect((screen.getByLabelText("What will you do to get there?") as HTMLTextAreaElement).value).toBe(ACTION);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("does not automatically retry a stale Main Goal switch", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return activeGoals(3);
      return {
        ok: false,
        status: 409,
        json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NewGoalClient category="main" context={{}} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Add Main Goal" }));
    await user.click(screen.getByRole("radio", { name: /Main action 0/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(screen.getByText(/Review the current Main Goals before switching/)).toBeTruthy();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    expect((screen.getByRole("button", { name: "Switch Main Goals" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Edit Goal", () => {
  function renderEdit(purpose: string | null = "Lose 25 pounds") {
    render(
      <EditGoalClient
        goalId={GOAL}
        expectedUpdatedAt={STAMP}
        behaviorStatement={ACTION}
        cadence="daily"
        purposeText={purpose}
        category="main"
        context={{ day: "2026-12-16", month: "2026-12" }}
      />
    );
  }

  it("saves one refine and omits an untouched purpose and title", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true as boolean }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    renderEdit();
    expect((screen.getByLabelText("What are you working toward?") as HTMLTextAreaElement).value).toBe("Lose 25 pounds");
    await user.clear(screen.getByLabelText("What will you do to get there?"));
    await user.type(screen.getByLabelText("What will you do to get there?"), "Read one chapter every night before bed.");
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.operation).toBe("refine");
    expect(body.behaviorStatement).toBe("Read one chapter every night before bed.");
    expect(body.expectedUpdatedAt).toBe(STAMP);
    expect(body.title).toBeUndefined();
    expect(body.objectivePosture).toBeUndefined();
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("/objective");
  });

  it("sends none when a purpose is cleared and established when achieved text changes", async () => {
    const user = userEvent.setup();
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return { ok: true, status: 200, json: async () => ({ ok: true as boolean }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    renderEdit("Lose 25 pounds");
    await user.clear(screen.getByLabelText("What are you working toward?"));
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(bodies[0]?.objectivePosture).toBe("none");
    expect(bodies[0]?.objectiveText).toBeNull();
    cleanup();
    renderEdit("Lose 25 pounds");
    await user.clear(screen.getByLabelText("What are you working toward?"));
    await user.type(screen.getByLabelText("What are you working toward?"), "Lose 50 pounds");
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(bodies[1]?.objectivePosture).toBe("established");
    expect(bodies[1]?.objectiveText).toBe("Lose 50 pounds");
  });

  it("does not overwrite a stale goal until the member reviews it", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<{ ok: boolean; status: number; json: () => Promise<Record<string, unknown>> }> => {
      if (init?.method === "POST") {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          view: "goal",
          goal: {
            id: GOAL,
            behaviorStatement: "The newer action stays on the server.",
            overarchingObjective: "Lose 25 pounds",
            objectivePosture: "achieved",
            cadenceKind: "daily",
            status: "active",
            updatedAt: "2026-12-16T18:00:00.000001Z",
            createdAt: STAMP,
            goalWinCount: 4,
          },
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    renderEdit();
    await user.clear(screen.getByLabelText("What will you do to get there?"));
    await user.type(screen.getByLabelText("What will you do to get there?"), "Keep my unsaved evening walk after dinner.");
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect((screen.getByLabelText("What will you do to get there?") as HTMLTextAreaElement).value).toContain("unsaved evening walk");
    expect(screen.getByText("The newer action stays on the server.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save Changes" }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "This goal changed" }));
    await user.click(screen.getByRole("button", { name: "Review the current goal" }));
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, error: "", code: "" }),
    }));
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    const posts = fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts).toHaveLength(2);
    const first = JSON.parse(String(posts[0]?.[1]?.body));
    const second = JSON.parse(String(posts[1]?.[1]?.body));
    expect(second.expectedUpdatedAt).toBe("2026-12-16T18:00:00.000001Z");
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.behaviorStatement).toContain("unsaved evening walk");
  });

  it("leaves a blank declined purpose omitted", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    renderEdit(null);
    await user.click(screen.getByRole("radio", { name: "Not every day" }));
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.cadence).toBe("non_daily");
    expect(body.behaviorStatement).toBe(ACTION);
    expect(body.objectivePosture).toBeUndefined();
    expect(body.title).toBeUndefined();
  });
});

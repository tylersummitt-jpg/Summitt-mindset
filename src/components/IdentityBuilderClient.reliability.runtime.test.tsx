import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  IdentityBuilderClient,
  ONBOARDING_AUTHORITATIVE_CONTINUE_HREF,
  ONBOARDING_COMPLETED_CODE,
  ONBOARDING_IDENTITY_ACCOUNT_EXIT,
  ONBOARDING_IDENTITY_AMBIGUOUS_ERROR,
  ONBOARDING_IDENTITY_AMBIGUOUS_RELOAD,
  ONBOARDING_IDENTITY_COMPLETED_MESSAGE,
  ONBOARDING_IDENTITY_LENGTH_ERROR,
  ONBOARDING_IDENTITY_RELOAD_DISCARD,
  ONBOARDING_IDENTITY_SAVE_DEADLINE_MS,
  ONBOARDING_IDENTITY_SAVED_MESSAGE,
} from "@/components/IdentityBuilderClient";
import IdentityClient from "@/app/onboarding/identity/identity-client";

const IDENTITY =
  "A steadier parent who follows through on small promises every day.";
const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const EMPTY_START = {
  kind: "empty" as const,
  clerkUserId: "user_1",
  importantPeople: [] as { display_name: string; relationship_type: string }[],
};
const EXISTING_START = {
  kind: "existing" as const,
  clerkUserId: "user_1",
  versionId: IDENTITY_VERSION,
  preferredName: "Alex",
  identityAnchor: IDENTITY,
  identityUpdatedAt: "2026-12-18T12:00:00.123456+00:00",
  ingredientIds: [] as string[],
  otherText: null,
  intakeOrigin: "user_written" as const,
  useMineAnyway: false,
  importantPeople: [] as { display_name: string; relationship_type: string }[],
  responsibility: null,
};

const assign = vi.fn();
const reload = vi.fn();

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  }) => React.createElement("a", { href, ...rest }, children),
}));

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function identityPuts(fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>) {
  return fetchMock.mock.calls.filter(
    ([input, init]) =>
      input === "/api/onboarding/identity" &&
      typeof init === "object" &&
      init !== null &&
      "method" in init &&
      init.method === "PUT"
  );
}

function renderOnboarding(
  props: Partial<React.ComponentProps<typeof IdentityBuilderClient>> = {}
) {
  const onSaveSuccess = props.onSaveSuccess ?? vi.fn();
  render(
    <IdentityBuilderClient
      mode="onboarding"
      saveEndpoint="/api/onboarding/identity"
      saveMethod="PUT"
      backHref="/onboarding"
      continueLabel="Continue to My Current Goal →"
      initialPreferredName="Alex"
      initialIdentityAnchor={IDENTITY}
      initialIntakeOrigin="user_written"
      initialUseMineAnyway={false}
      onboardingSaveStart={EMPTY_START}
      {...props}
      onSaveSuccess={onSaveSuccess}
    />
  );
  return onSaveSuccess;
}

describe("IdentityBuilderClient onboarding reliability", () => {
  beforeEach(() => {
    assign.mockReset();
    reload.mockReset();
    vi.stubGlobal("fetch", vi.fn());
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { assign, reload, href: "http://localhost/onboarding/identity" },
    });
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("preserves over-length identity text and blocks submission", async () => {
    const longIdentity = `I am becoming ${"steady ".repeat(40)}`.trim();
    expect(longIdentity.length).toBeGreaterThan(220);
    const fetchMock = vi.mocked(fetch);
    renderOnboarding({
      initialIdentityAnchor: longIdentity,
      initialEditorMode: "write-own",
    });
    expect(screen.getByDisplayValue(longIdentity)).toBeTruthy();
    expect(screen.getAllByText(ONBOARDING_IDENTITY_LENGTH_ERROR).length).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    ).toHaveProperty("disabled", true);
    expect(identityPuts(fetchMock)).toHaveLength(0);
  });

  it("accepts exactly 220 canonical characters", async () => {
    const identity = `I am becoming ${"a".repeat(206)}`;
    expect(identity.length).toBe(220);
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: identity,
      })
    );
    const onSaveSuccess = renderOnboarding({ initialIdentityAnchor: identity });
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    await waitFor(() => {
      expect(onSaveSuccess).toHaveBeenCalled();
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
  });

  it("opens the editor for a long generated identity without another generation request", async () => {
    const longOption = `I am becoming ${"present ".repeat(35)}`.trim();
    expect(longOption.length).toBeGreaterThan(220);
    renderOnboarding({
      initialIdentityAnchor: "",
      initialGeneratedOptions: [longOption, IDENTITY],
      initialIngredientIds: ["discipline"],
    });
    await userEvent.click(screen.getAllByRole("button", { name: "Use this" })[0]!);
    expect(screen.getByDisplayValue(longOption)).toBeTruthy();
    expect(screen.getAllByText(ONBOARDING_IDENTITY_LENGTH_ERROR).length).toBeGreaterThan(0);
    expect(
      vi.mocked(fetch).mock.calls.filter(([input]) => input === "/api/onboarding/generate-identity-options")
    ).toHaveLength(0);
  });

  it("sends only one identity PUT for a rapid double submission", async () => {
    let resolveSave: ((value: Response) => void) | undefined;
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveSave = resolve;
        })
    );
    renderOnboarding();
    const button = screen.getByRole("button", { name: "Continue to My Current Goal →" });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(identityPuts(vi.mocked(fetch))).toHaveLength(1);
    resolveSave?.(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
  });

  it("ignores a late generation result after save starts", async () => {
    let resolveGenerate: ((value: Response) => void) | undefined;
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation((input) => {
      if (input === "/api/onboarding/generate-identity-options") {
        return new Promise<Response>((resolve) => {
          resolveGenerate = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse(200, {
          ok: true,
          versionId: IDENTITY_VERSION,
          identity_anchor_text: IDENTITY,
        })
      );
    });
    renderOnboarding({ initialIngredientIds: ["discipline"] });
    await userEvent.click(screen.getByRole("button", { name: "Generate more" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    resolveGenerate?.(
      jsonResponse(200, {
        options: ["A late generated identity that must not replace the save."],
        source: "model",
      })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    expect(screen.queryByText("A late generated identity that must not replace the save.")).toBeNull();
  });

  it("keeps saved fallback navigation from issuing another identity PUT", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityClient
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIntakeOrigin="user_written"
        onboardingSaveStart={EMPTY_START}
      />
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    const fallback = screen.getByRole("link", { name: "Continue to My Current Goal" });
    expect(fallback.getAttribute("href")).toBe("/onboarding/commitment");
    await userEvent.click(fallback);
    expect(identityPuts(vi.mocked(fetch))).toHaveLength(1);
  });

  it("keeps saved state if navigation throws", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const onSaveSuccess = vi.fn(() => {
      throw new Error("navigation blocked");
    });
    renderOnboarding({ onSaveSuccess });
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Continue to My Current Goal" })).toBeTruthy();
  });

  it("retries the identical captured payload after a lost response", async () => {
    const fetchMock = vi.mocked(fetch);
    let identityAttempts = 0;
    fetchMock.mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      identityAttempts += 1;
      if (identityAttempts === 1) {
        return Promise.reject(new Error("network"));
      }
      return Promise.resolve(
        jsonResponse(200, {
          ok: true,
          versionId: IDENTITY_VERSION,
          identity_anchor_text: IDENTITY,
        })
      );
    });
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    const firstBody = identityPuts(fetchMock)[0]?.[1];
    await userEvent.click(screen.getByRole("button", { name: "Retry the same save" }));
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    const secondBody = identityPuts(fetchMock)[1]?.[1];
    expect(JSON.parse(String((firstBody as RequestInit).body))).toEqual(
      JSON.parse(String((secondBody as RequestInit).body))
    );
  });

  it("offers reload rather than another retry after a second ambiguous response", async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      return Promise.reject(new Error("network"));
    });
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    await userEvent.click(await screen.findByRole("button", { name: "Retry the same save" }));
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_RELOAD)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry the same save" })).toBeNull();
    expect(screen.getByText(ONBOARDING_IDENTITY_RELOAD_DISCARD)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Reload My Identity" }));
    expect(reload).toHaveBeenCalled();
  });

  it("rejects a wrong existing version ID as an unverified response", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: "22222222-2222-4222-8222-222222222222",
        identity_anchor_text: IDENTITY,
      })
    );
    const onSaveSuccess = renderOnboarding({ onboardingSaveStart: EXISTING_START });
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    expect(onSaveSuccess).not.toHaveBeenCalled();
  });

  it("rejects an invalid UUID and a mismatched returned identity", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: "not-a-uuid",
        identity_anchor_text: IDENTITY,
      })
    );
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    cleanup();

    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: "A different identity statement that was not approved.",
      })
    );
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
  });

  it("shows stale reload recovery and does not resubmit the unusable snapshot", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(409, {
        error: "This identity changed since the page loaded. Reload My Identity to continue.",
        code: "stale",
      })
    );
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(
      await screen.findByText(
        "This identity changed since the page loaded. Reload My Identity to continue."
      )
    ).toBeTruthy();
    expect(screen.getByText(ONBOARDING_IDENTITY_RELOAD_DISCARD)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Continue to My Current Goal →" })
    ).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Reload My Identity" }));
    expect(reload).toHaveBeenCalled();
    expect(identityPuts(vi.mocked(fetch))).toHaveLength(1);
  });

  it("does not offer identical retry for account deletion restriction", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(409, {
        error: "This account cannot save identity right now.",
        code: "account_deletion_blocked",
      })
    );
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(
      await screen.findByText("This account cannot save identity right now.")
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry the same save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload My Identity" })).toBeNull();
    expect(
      screen.getByRole("link", { name: ONBOARDING_IDENTITY_ACCOUNT_EXIT }).getAttribute("href")
    ).toBe("/onboarding");
  });

  it("keeps a validation failure distinct from an ambiguous save", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(400, { error: "Add what Coach Pat should call you." })
    );
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText("Add what Coach Pat should call you.")).toBeTruthy();
    expect(screen.queryByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    ).toHaveProperty("disabled", false);
  });

  it("recovers from a hung identity fetch after the save deadline", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      return new Promise(() => undefined);
    });
    renderOnboarding();
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Saving…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Retry the same save" })).toBeTruthy();
    vi.useRealTimers();
  });

  it("recovers from hung response-body parsing after the save deadline", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(() => undefined),
      } as Response);
    });
    renderOnboarding();
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry the same save" })).toBeTruthy();
    vi.useRealTimers();
  });

  it("preserves the captured payload when a timed-out save is retried identically", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    let identityAttempts = 0;
    fetchMock.mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      identityAttempts += 1;
      if (identityAttempts === 1) return new Promise(() => undefined);
      return Promise.resolve(
        jsonResponse(200, {
          ok: true,
          versionId: IDENTITY_VERSION,
          identity_anchor_text: IDENTITY,
        })
      );
    });
    renderOnboarding();
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    const firstBody = identityPuts(fetchMock)[0]?.[1];
    fireEvent.click(screen.getByRole("button", { name: "Retry the same save" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    const secondBody = identityPuts(fetchMock)[1]?.[1];
    expect(JSON.parse(String((firstBody as RequestInit).body))).toEqual(
      JSON.parse(String((secondBody as RequestInit).body))
    );
    vi.useRealTimers();
  });

  it("offers reload when the identical retry also times out", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      return new Promise(() => undefined);
    });
    renderOnboarding();
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry the same save" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_AMBIGUOUS_RELOAD)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload My Identity" })).toBeTruthy();
    vi.useRealTimers();
  });

  it("ignores an original save that completes after the deadline", async () => {
    vi.useFakeTimers();
    let resolveSave: ((value: Response) => void) | undefined;
    vi.mocked(fetch).mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      return new Promise<Response>((resolve) => {
        resolveSave = resolve;
      });
    });
    const onSaveSuccess = renderOnboarding();
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    await act(async () => {
      resolveSave?.(
        jsonResponse(200, {
          ok: true,
          versionId: IDENTITY_VERSION,
          identity_anchor_text: IDENTITY,
        })
      );
      await Promise.resolve();
    });
    expect(onSaveSuccess).not.toHaveBeenCalled();
    expect(screen.queryByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry the same save" })).toBeTruthy();
    vi.useRealTimers();
  });

  it("ignores an original save that completes during an identical retry", async () => {
    vi.useFakeTimers();
    let resolveOriginal: ((value: Response) => void) | undefined;
    let resolveRetry: ((value: Response) => void) | undefined;
    let identityAttempts = 0;
    vi.mocked(fetch).mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      identityAttempts += 1;
      return new Promise<Response>((resolve) => {
        if (identityAttempts === 1) resolveOriginal = resolve;
        else resolveRetry = resolve;
      });
    });
    const onSaveSuccess = renderOnboarding();
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry the same save" }));
    await act(async () => {
      resolveOriginal?.(
        jsonResponse(200, {
          ok: true,
          versionId: IDENTITY_VERSION,
          identity_anchor_text: IDENTITY,
        })
      );
      await Promise.resolve();
    });
    expect(onSaveSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    await act(async () => {
      resolveRetry?.(
        jsonResponse(200, {
          ok: true,
          versionId: IDENTITY_VERSION,
          identity_anchor_text: IDENTITY,
        })
      );
      await Promise.resolve();
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    vi.useRealTimers();
  });

  it("does not let a late response undo verified success", async () => {
    vi.useFakeTimers();
    let resolveSave: ((value: Response) => void) | undefined;
    vi.mocked(fetch).mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      return new Promise<Response>((resolve) => {
        resolveSave = resolve;
      });
    });
    const onSaveSuccess = renderOnboarding();
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    await act(async () => {
      resolveSave?.(
        jsonResponse(200, {
          ok: true,
          versionId: IDENTITY_VERSION,
          identity_anchor_text: IDENTITY,
        })
      );
      await Promise.resolve();
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    expect(onSaveSuccess).toHaveBeenCalledTimes(1);
    expect(screen.getByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    expect(screen.queryByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeNull();
    vi.useRealTimers();
  });

  it("clears the save timer after success and unmount", async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(global, "clearTimeout");
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const view = render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIntakeOrigin="user_written"
        onboardingSaveStart={EMPTY_START}
        onSaveSuccess={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue to My Current Goal →" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    expect(clearSpy).toHaveBeenCalled();
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    clearSpy.mockRestore();
    vi.useRealTimers();
  });

  it("treats authoritative completed-onboarding 403 as a gated exit", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(403, {
        error: ONBOARDING_IDENTITY_COMPLETED_MESSAGE,
        code: ONBOARDING_COMPLETED_CODE,
      })
    );
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_COMPLETED_MESSAGE)).toBeTruthy();
    expect(screen.queryByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry the same save" })).toBeNull();
    expect(screen.getByRole("link", { name: "Continue" }).getAttribute("href")).toBe(
      ONBOARDING_AUTHORITATIVE_CONTINUE_HREF
    );
    expect(identityPuts(vi.mocked(fetch))).toHaveLength(1);
  });

  it("keeps an unknown 403 distinct from completed onboarding", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(403, { error: "Forbidden" }));
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Continue" })).toBeNull();
  });

  it("keeps 404 and 429 on the ambiguous recovery path", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(404, { error: "missing" }));
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    cleanup();

    vi.mocked(fetch).mockResolvedValue(jsonResponse(429, { error: "slow down" }));
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
  });

  it("unlocks the form after expired authentication", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(401, { error: "Your session expired. Please sign in again." })
    );
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText("Your session expired. Please sign in again.")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    ).toHaveProperty("disabled", false);
  });

  it("treats a 409 with a missing code as a stale reload", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(409, { error: "conflict" }));
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText("This page is out of date. Reload My Identity to continue.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload My Identity" })).toBeTruthy();
  });

  it("sends only one identical retry for a rapid double retry click", async () => {
    const fetchMock = vi.mocked(fetch);
    let identityAttempts = 0;
    fetchMock.mockImplementation((input) => {
      if (input !== "/api/onboarding/identity") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      identityAttempts += 1;
      if (identityAttempts === 1) return Promise.reject(new Error("network"));
      return new Promise(() => undefined);
    });
    renderOnboarding();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const retry = await screen.findByRole("button", { name: "Retry the same save" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(identityPuts(fetchMock)).toHaveLength(2);
  });

  it("lets a shortened long generated identity save exactly without regenerating", async () => {
    const longOption = `I am becoming ${"present ".repeat(35)}`.trim();
    const shortened = "I am becoming a present parent who follows through.";
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation((input) => {
      if (input === "/api/onboarding/identity") {
        return Promise.resolve(
          jsonResponse(200, {
            ok: true,
            versionId: IDENTITY_VERSION,
            identity_anchor_text: shortened,
          })
        );
      }
      return Promise.resolve(jsonResponse(200, { ok: true }));
    });
    renderOnboarding({
      initialIdentityAnchor: "",
      initialGeneratedOptions: [longOption, IDENTITY],
      initialIngredientIds: ["discipline"],
    });
    await userEvent.click(screen.getAllByRole("button", { name: "Use this" })[0]!);
    const editor = screen.getByDisplayValue(longOption);
    await userEvent.clear(editor);
    await userEvent.type(editor, shortened);
    expect(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    ).toHaveProperty("disabled", false);
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
    const body = JSON.parse(String((identityPuts(fetchMock)[0]?.[1] as RequestInit).body)) as {
      identity_anchor_text: string;
    };
    expect(body.identity_anchor_text).toBe(shortened);
    expect(
      fetchMock.mock.calls.filter(([input]) => input === "/api/onboarding/generate-identity-options")
    ).toHaveLength(0);
  });

  it("still accepts an ordinary short generated option", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    renderOnboarding({
      initialIdentityAnchor: "",
      initialGeneratedOptions: [IDENTITY],
      initialIngredientIds: ["discipline"],
    });
    await userEvent.click(screen.getByRole("button", { name: "Use this" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
  });
});

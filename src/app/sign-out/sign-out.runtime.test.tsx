/** @vitest-environment jsdom */

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SignOutPage from "./page";

vi.mock("@clerk/nextjs", () => ({
  SignOutButton: ({
    children,
    redirectUrl,
  }: {
    children: unknown;
    redirectUrl?: string;
  }) => <div data-redirect-url={redirectUrl}>{children as never}</div>,
}));

describe("canonical sign-out page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/sign-out");
  });

  it("preserves the iOS and Android native sign-out notification", async () => {
    const iosPost = vi.fn();
    const androidPost = vi.fn();
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { smNativeAuth: { postMessage: iosPost } } },
    });
    Object.defineProperty(window, "smNativeAuth", {
      configurable: true,
      value: { postMessage: androidPost },
    });

    render(<SignOutPage />);

    await waitFor(() => {
      expect(iosPost).toHaveBeenCalledWith({ kind: "signOut" });
    });
    expect(androidPost).toHaveBeenCalledWith(JSON.stringify({ kind: "signOut" }));
  });

  it("returns another-email Android sign-out only to /app/sign-in", async () => {
    window.history.replaceState({}, "", "/sign-out?return=/app/sign-in");
    const { container } = render(<SignOutPage />);
    await waitFor(() => {
      expect(
        container.querySelector("[data-redirect-url]")?.getAttribute("data-redirect-url")
      ).toBe("/app/sign-in");
    });
  });

  it("rejects an open redirect return destination", async () => {
    window.history.replaceState({}, "", "/sign-out?return=https://evil.example");
    const { container } = render(<SignOutPage />);
    await waitFor(() => {
      expect(
        container.querySelector("[data-redirect-url]")?.getAttribute("data-redirect-url")
      ).toBe("/");
    });
  });
});

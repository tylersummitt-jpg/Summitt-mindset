/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeAppProvider } from "@/components/native-app/NativeAppProvider";
import SignInWithAnotherAccountButton from "./SignInWithAnotherAccountButton";

vi.mock("@clerk/nextjs", () => ({
  SignOutButton: ({
    children,
    redirectUrl,
  }: {
    children: unknown;
    redirectUrl?: string;
  }) => <div data-redirect-url={redirectUrl}>{children as never}</div>,
}));

describe("SignInWithAnotherAccountButton", () => {
  afterEach(() => {
    cleanup();
  });

  it("preserves browser and iOS Clerk sign-out to /app/sign-in", () => {
    render(
      <NativeAppProvider isNativeSummittMindsetApp platform="ios">
        <SignInWithAnotherAccountButton />
      </NativeAppProvider>
    );
    expect(
      screen.getByRole("button", { name: "Sign in with another email" }).closest(
        "[data-redirect-url]"
      )?.getAttribute("data-redirect-url")
    ).toBe("/app/sign-in");
  });

  it("sends Android another-email through the canonical sign-out route", () => {
    render(
      <NativeAppProvider isNativeSummittMindsetApp platform="android">
        <SignInWithAnotherAccountButton />
      </NativeAppProvider>
    );
    expect(
      screen.getByRole("button", { name: "Sign in with another email" }).closest(
        "[data-redirect-url]"
      )
    ).toBeNull();
  });
});

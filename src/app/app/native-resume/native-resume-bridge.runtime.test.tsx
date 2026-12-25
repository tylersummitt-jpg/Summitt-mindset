/** @vitest-environment jsdom */

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import NativeResumeBridge from "./native-resume-bridge";

describe("NativeResumeBridge", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("preserves the iOS identity notification and posts the same payload to Android", async () => {
    const iosPost = vi.fn();
    const androidPost = vi.fn();
    vi.stubGlobal("webkit", {
      messageHandlers: { smNativeAuth: { postMessage: iosPost } },
    });
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { smNativeAuth: { postMessage: iosPost } } },
    });
    Object.defineProperty(window, "smNativeAuth", {
      configurable: true,
      value: { postMessage: androidPost },
    });

    render(<NativeResumeBridge userId="user_member" failed={false} />);

    await waitFor(() => {
      expect(iosPost).toHaveBeenCalledWith({
        kind: "identity",
        userId: "user_member",
        failed: false,
        source: "page",
        path: "/app/native-resume",
      });
    });
    expect(androidPost).toHaveBeenCalledWith(
      JSON.stringify({
        kind: "identity",
        userId: "user_member",
        failed: false,
        source: "page",
        path: "/app/native-resume",
      })
    );
  });
});

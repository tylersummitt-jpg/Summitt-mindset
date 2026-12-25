import { describe, expect, it, vi } from "vitest";
import { notifyNativeSignOut } from "./native-sign-out-signal";

describe("notifyNativeSignOut", () => {
  it("preserves the iOS webkit notification contract", () => {
    const postMessage = vi.fn();
    const target = {
      webkit: { messageHandlers: { smNativeAuth: { postMessage } } },
    };
    notifyNativeSignOut(target as never);
    expect(postMessage).toHaveBeenCalledWith({ kind: "signOut" });
  });

  it("also posts the same sign-out intent to the Android message object", () => {
    const iosPost = vi.fn();
    const androidPost = vi.fn();
    const target = {
      webkit: { messageHandlers: { smNativeAuth: { postMessage: iosPost } } },
      smNativeAuth: { postMessage: androidPost },
    };
    notifyNativeSignOut(target as never);
    expect(iosPost).toHaveBeenCalledWith({ kind: "signOut" });
    expect(androidPost).toHaveBeenCalledWith(JSON.stringify({ kind: "signOut" }));
  });

  it("remains a no-op in a browser", () => {
    expect(() => notifyNativeSignOut({} as never)).not.toThrow();
  });
});

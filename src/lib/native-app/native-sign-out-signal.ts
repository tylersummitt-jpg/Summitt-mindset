type NativeSignOutWindow = Window & {
  webkit?: {
    messageHandlers?: Record<string, { postMessage: (body: unknown) => void }>;
  };
};

/** Tells the iPhone shell that the member deliberately signed out. No-op in a browser. */
export function notifyNativeSignOut(
  target: NativeSignOutWindow | null = typeof window === "undefined" ? null : window
): void {
  target?.webkit?.messageHandlers?.smNativeAuth?.postMessage({ kind: "signOut" });
}

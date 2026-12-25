type NativeSignOutWindow = Window & {
  webkit?: {
    messageHandlers?: Record<string, { postMessage: (body: unknown) => void }>;
  };
  smNativeAuth?: {
    postMessage: (body: string) => void;
  };
};

function postAndroidNativeAuth(
  target: NativeSignOutWindow,
  body: Record<string, unknown>
): void {
  if (typeof target.smNativeAuth?.postMessage !== "function") return;
  target.smNativeAuth.postMessage(JSON.stringify(body));
}

/** Tells the iPhone shell that the member deliberately signed out. No-op in a browser. */
export function notifyNativeSignOut(
  target: NativeSignOutWindow | null = typeof window === "undefined" ? null : window
): void {
  if (!target) return;
  target.webkit?.messageHandlers?.smNativeAuth?.postMessage({ kind: "signOut" });
  postAndroidNativeAuth(target, { kind: "signOut" });
}

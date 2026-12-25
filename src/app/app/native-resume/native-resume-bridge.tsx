"use client";

import { useEffect } from "react";

type NativeAuthWindow = Window & {
  webkit?: {
    messageHandlers?: Record<string, { postMessage: (body: unknown) => void }>;
  };
  smNativeAuth?: {
    postMessage: (body: string) => void;
  };
};

export default function NativeResumeBridge({
  userId,
  failed,
}: {
  userId: string | null;
  failed: boolean;
}) {
  useEffect(() => {
    const target = window as NativeAuthWindow;
    const payload = {
      kind: "identity",
      userId,
      failed,
      source: "page",
      path: "/app/native-resume",
    };
    target.webkit?.messageHandlers?.smNativeAuth?.postMessage(payload);
    if (typeof target.smNativeAuth?.postMessage === "function") {
      target.smNativeAuth.postMessage(JSON.stringify(payload));
    }
  }, [failed, userId]);

  const message = failed
    ? "Checking the connection…"
    : userId
      ? "You're signed in."
      : "You're not signed in.";

  return (
    <main
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#0B1F33",
        color: "#ffffff",
        padding: 24,
      }}
    >
      <p style={{ fontSize: 17, textAlign: "center" }}>{message}</p>
    </main>
  );
}

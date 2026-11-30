"use client";

import { useEffect } from "react";

/**
 * Confirms the sign-in form was painted and lets the response set the trace cookie.
 * Failure changes nothing on screen. The trace is an opaque id, not an account.
 */
export function AuthRestoreFormBeacon({ traceId }: { traceId: string }) {
  useEffect(() => {
    void fetch("/api/auth-restore/form-painted", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      keepalive: true,
      body: JSON.stringify({ traceId }),
    }).catch(() => undefined);
  }, [traceId]);
  return null;
}

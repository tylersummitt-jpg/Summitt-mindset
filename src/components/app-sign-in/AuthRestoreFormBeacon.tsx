"use client";

import { useEffect } from "react";

/**
 * Confirms the sign-in form was painted. Failure changes nothing on screen.
 */
export function AuthRestoreFormBeacon() {
  useEffect(() => {
    void fetch("/api/auth-restore/form-painted", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      keepalive: true,
      body: "{}",
    }).catch(() => undefined);
  }, []);
  return null;
}

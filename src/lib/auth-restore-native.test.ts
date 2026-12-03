import { describe, expect, it } from "vitest";
import { applyNativeReport, parseAuthRestoreNativeReport } from "@/lib/auth-restore-native";

const TRACE = "11111111-1111-4111-8111-111111111111";

function cookie(when: "before" | "after") {
  return {
    name: "__session",
    domain: "summittmindset.com",
    secure: true,
    httpOnly: true,
    expires: "future",
    when,
    suffixed: false,
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    appVersion: "1.0.4",
    appBuild: "12",
    persistentStore: "default",
    dataStorePersistent: true,
    clientBefore: "present",
    clientAfter: "present",
    clientChange: "remained",
    navigationFailed: false,
    openedOutsideApp: false,
    finalSurface: "member_path",
    finalHost: "summittmindset.com",
    finalPath: "/dashboard",
    statusCodes: [200],
    decisions: [{ action: "allow", host: "summittmindset.com", path: "/app/sign-in" }],
    redirects: [],
    errorDomain: null,
    errorCode: null,
    traceId: TRACE,
    observationWindowMs: 8000,
    handshakeObservedFinished: false,
    cookies: [cookie("before"), cookie("after")],
    ...overrides,
  };
}

function explanation(report: NonNullable<ReturnType<typeof parseAuthRestoreNativeReport>>) {
  return applyNativeReport(
    {
      happened: "The sign-in page was shown.",
      evidence: ["Website observation."],
      proven: null,
      unknown: [],
      next: "No app report is attached to this arrival.",
      verdict: "unknown",
    },
    report
  );
}

describe("native report contract for iOS 1.0.4", () => {
  it("accepts a complete eight-second observation", () => {
    const parsed = parseAuthRestoreNativeReport(report());
    expect(parsed?.observationWindowMs).toBe(8000);
    expect(explanation(parsed!).evidence.join(" ")).toContain("after snapshot waited 8000 ms");
  });

  it("accepts a zero-window partial saved before the after snapshot", () => {
    const parsed = parseAuthRestoreNativeReport(
      report({
        clientAfter: "unreadable",
        clientChange: "unreadable",
        observationWindowMs: 0,
        cookies: [cookie("before")],
      })
    );
    expect(parsed?.observationWindowMs).toBe(0);
    expect(parsed?.cookies).toHaveLength(1);
    expect(explanation(parsed!).evidence.join(" ")).toContain("partial report saved before the after snapshot");
  });

  it("accepts a twenty-second stalled partial", () => {
    const parsed = parseAuthRestoreNativeReport(
      report({
        clientAfter: "unreadable",
        clientChange: "unreadable",
        observationWindowMs: 20000,
        cookies: [cookie("before")],
      })
    );
    expect(parsed?.observationWindowMs).toBe(20000);
    expect(explanation(parsed!).evidence.join(" ")).toContain("stalled at 20000 ms");
  });

  it("accepts twelve cookies in each snapshot and rejects a thirteenth", () => {
    const full = parseAuthRestoreNativeReport(
      report({ cookies: [...Array.from({ length: 12 }, () => cookie("before")), ...Array.from({ length: 12 }, () => cookie("after"))] })
    );
    expect(full?.cookies).toHaveLength(24);
    expect(JSON.stringify(full)).not.toContain("value");
    expect(
      parseAuthRestoreNativeReport(report({ cookies: Array.from({ length: 13 }, () => cookie("before")) }))
    ).toBeNull();
    expect(
      parseAuthRestoreNativeReport(report({ cookies: Array.from({ length: 13 }, () => cookie("after")) }))
    ).toBeNull();
  });

  it("rejects a window the released app does not send and a cookie value", () => {
    expect(parseAuthRestoreNativeReport(report({ observationWindowMs: 15000 }))).toBeNull();
    expect(parseAuthRestoreNativeReport(report({ observationWindowMs: 1 }))).toBeNull();
    expect(
      parseAuthRestoreNativeReport(
        report({ cookies: [{ ...cookie("before"), value: "secret-value" }] })
      )
    ).toBeNull();
    expect(parseAuthRestoreNativeReport(report({ clerkUserId: "user_tyler" }))).toBeNull();
  });
});

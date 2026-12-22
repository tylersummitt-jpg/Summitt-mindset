import { describe, expect, it } from "vitest";

import {
  browserContextNote,
  currentAuthoritativeStateNote,
  diagnosticKind,
  journeyCompletenessNote,
  missingRecentCheckoutNote,
  reminderAdminNote,
} from "@/lib/admin-onboarding-journey";

describe("onboarding journey interpretation", () => {
  it("does not call missing recent checkout evidence historical unknown", () => {
    expect(missingRecentCheckoutNote()).toContain("missing recent evidence");
    expect(missingRecentCheckoutNote()).not.toContain("historical unknown");
    expect(missingRecentCheckoutNote()).toContain("not proof the customer left");
  });

  it("distinguishes validation, technical failure, and an attempt with no outcome", () => {
    expect(diagnosticKind("validation_blocked", "missing_consent")).toBe("validation_blocked");
    expect(diagnosticKind("save_failed", "persistence")).toBe("confirmed_technical_error");
    expect(diagnosticKind("save_failed", "conflict")).toBe("protected_conflict");
    expect(diagnosticKind("save_failed", "account_deletion")).toBe("account_restriction");
    expect(diagnosticKind("client_error", "request_failed")).toBe("confirmed_technical_error");
    expect(diagnosticKind("generation_attempted", "none")).toBe("operation_attempted_no_outcome");
    expect(diagnosticKind("acknowledgment_failed", "invalid_input")).toBe("validation_blocked");
    expect(diagnosticKind("acknowledgment_failed", "server")).toBe("confirmed_technical_error");
  });

  it("does not treat a missing reminder row as a send or a skip", () => {
    expect(reminderAdminNote(null)).toContain("not proof an email was sent, skipped, or ineligible");
    expect(
      reminderAdminNote({
        status: "accepted",
        attemptCount: 1,
        updatedAt: "2026-12-22T00:00:00.000Z",
        lastErrorCode: null,
        acceptedAt: "2026-12-22T00:00:00.000Z",
      })
    ).toContain("Provider acceptance is not delivery");
    expect(
      reminderAdminNote({
        status: "skipped",
        attemptCount: 1,
        updatedAt: "2026-12-22T00:00:00.000Z",
        lastErrorCode: "suppressed",
        acceptedAt: null,
      })
    ).toContain("explicitly skipped");
  });

  it("reports a browser change only from observed coarse context", () => {
    const note = browserContextNote({
      startPlatform: "iphone",
      startBrowser: "safari",
      startShell: "in_app_browser",
      startHost: "instagram",
      returnPlatform: "mac",
      returnBrowser: "chrome",
      returnShell: "browser",
      returnHost: "none",
      returnBound: false,
    });
    expect(note).toContain("Observed browser context changed");
    expect(note).toContain("not ownership evidence");
    expect(note).not.toContain("advertis");
  });

  it("keeps current verified status independent of earlier technical errors", () => {
    expect(
      currentAuthoritativeStateNote({
        verifiedAt: "2026-12-22T01:00:00.000Z",
        acceptedAt: "2026-12-22T00:50:00.000Z",
        recoveryOutcome: null,
      })
    ).toContain("verified completion");
    expect(
      journeyCompletenessNote({
        earlierDiagnostics: true,
        earlierFailures: false,
        earlierCheckouts: false,
        itemCount: 80,
        verified: false,
      })
    ).toContain("not the complete customer journey");
  });
});

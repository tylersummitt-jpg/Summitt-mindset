import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = process.cwd();
const ROUTE_PATH = path.join(REPO_ROOT, "src/app/api/onboarding/sms/route.ts");

const BANNED_RELATIONSHIP_IMPORTS = [
  "refineMachineSmsBodyWithV3RefineLane",
  "finalizeNorthStarCoachSms",
  "finalizeNorthStarCoachSmsAsync",
  "applyFinalVoiceOwnershipGate",
  "produceWeeklyV3RelationshipSms",
  "produceInboundV3RelationshipSms",
  "v3-daily-relationship-lane",
  "v3_daily_relationship_lane",
];

const REMOVED_WELCOME_COPY = [
  "So awesome to meet you",
  "I will text you about your current goal. All you have to do is reply honestly to the check-ins.",
  "Message frequency varies. Msg & data rates may apply. Reply STOP to opt out. Reply HELP for help.",
];

describe("Onboarding SMS route — no outbound send (static)", () => {
  it("route source does not reference relationship voice / NS / FVG / refine entrypoints", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    for (const needle of BANNED_RELATIONSHIP_IMPORTS) {
      expect(src.includes(needle), `unexpected reference: ${needle}`).toBe(false);
    }
    expect(src).not.toMatch(/from\s+["']@\/lib\/v3-daily-relationship-lane["']/);
    expect(src).not.toMatch(/from\s+["']@\/lib\/north-star-coach-sms-openai["']/);
    expect(src).not.toMatch(/from\s+["']@\/lib\/v3-sms-voice-ownership["']/);
  });

  it("does not send a welcome, confirmation, or replacement onboarding SMS", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    expect(src).not.toMatch(/\bsendSMS\s*\(/);
    expect(src).not.toContain("isTwilioReady");
    expect(src).not.toMatch(/from\s+["']@\/lib\/twilio["']/);
    for (const needle of REMOVED_WELCOME_COPY) {
      expect(src).not.toContain(needle);
    }
    expect(src).not.toContain("You're all set");
    expect(src).not.toContain("onboarding_consent_sms_sent");
    expect(src).not.toContain("buildOnboardingTransactionalSmsDeliverySnapshot");
  });

  it("does not write a fake consent-SMS success latch", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    expect(src).not.toContain("onboardingTransactionalConsentLatchFields");
    expect(src).not.toContain("onboardingTransactionalConsentSmsSentAt");
    expect(src).not.toContain("onboardingTransactionalConsentSmsPhoneE164");
    expect(src).not.toContain("shouldSkipOnboardingTransactionalConsentSms");
  });

  it("does not manually seed sms_last_outbound_context", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    expect(src).not.toContain("sms_last_outbound_context");
  });

  it("requires literal smsDisclosureAccepted true on a fresh submit", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    expect(src).toContain("parsed.smsDisclosureAccepted !== true");
    expect(src).toContain("smsDisclosureAccepted: true");
  });

  it("forwards the five reviewed fields and refuses mixed or extra keys", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    expect(src).toContain("reviewAcknowledgedAt");
    expect(src).toContain("reviewBinding");
    expect(src).toContain("identityUpdatedAt");
    expect(src).toContain("runFinishSetup");
    expect(src).not.toContain("...parsed");
    expect(src).not.toMatch(/\|\s*"needs_why"/);
    expect(src).not.toMatch(/\.from\(["']life_desires/);
    expect(src).not.toContain("/api/onboarding/why");
  });

  it("does not persist consent, phone, identity, delivery state, or audience in the route", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    expect(src).toContain("runFinishSetup");
    expect(src).not.toContain("updateClerkPublicMetadata");
    expect(src).not.toContain("loadOrCreateSmsDeliveryState");
    expect(src).not.toContain("sms_identities");
    expect(src).not.toContain("syncSmsAudience");
  });

  it("does not write v2_commitment_sms_thread_memory or use sms_send_events", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    expect(src).not.toContain("v2_commitment_sms_thread_memory");
    expect(src).not.toContain("sms_send_events");
  });

  it("leaves deletion and membership checks to the coordinator", () => {
    const src = fs.readFileSync(ROUTE_PATH, "utf8");
    const coordinator = fs.readFileSync(
      path.join(REPO_ROOT, "src/lib/onboarding-finish-setup-coordinator.ts"),
      "utf8"
    );
    expect(src).toContain("runFinishSetup");
    expect(src).not.toContain("evaluateOutboundSmsForAccountDeletion");
    expect(coordinator).toContain("evaluateEntitlementRestorationForAccountDeletion");
    expect(coordinator).toContain("readFinishSetupMembership");
  });

  it("SMS client continues to Complete only after verified setup", () => {
    const client = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/onboarding/sms/sms-client.tsx"),
      "utf8"
    );
    expect(client).toContain('fetch("/api/onboarding/sms"');
    expect(client).toContain('method: "PUT"');
    expect(client).toContain('payload.code === "setup_verified"');
    expect(client).toContain('window.location.replace("/onboarding/complete")');
    expect(client).not.toContain('method: "POST"');
  });

  it("Complete POST refuses without activating onboarding", () => {
    const complete = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/api/onboarding/complete/route.ts"),
      "utf8"
    );
    expect(complete).toContain("This page is out of date. Refresh and check your setup.");
    expect(complete).not.toContain("runSobCompleteOnboardingActivation");
    expect(complete).not.toContain("onboardingCompleted: true");
    expect(complete).not.toMatch(/\bsendSMS\s*\(/);
  });

  it("Morning/Evening/Weekly TTO send paths are unchanged by this slice", () => {
    const daily = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/api/cron/daily-sms/route.ts"),
      "utf8"
    );
    const evening = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/api/cron/evening-sms/route.ts"),
      "utf8"
    );
    const weekly = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/api/cron/weekly-sms/route.ts"),
      "utf8"
    );
    const dailyProduction = daily.slice(daily.indexOf("export async function GET"));
    const eveningProduction = evening.slice(evening.indexOf("export async function GET"));
    expect(dailyProduction).toContain("deliverScheduledDailyCoaching");
    expect(dailyProduction).not.toContain("[07:00, 09:00)");
    expect(eveningProduction).toContain("deliverScheduledDailyCoaching");
    expect(eveningProduction).not.toContain("[19:00, 21:00)");
    expect(weekly).toContain("weekly_delivery_retired");
    expect(weekly).not.toContain("sendWeeklyTtoDraftAuthoritative");
  });

  it("inbound STOP/HELP/START still resolve identity via sms_identities", () => {
    const inbound = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/api/twilio/inbound/route.ts"),
      "utf8"
    );
    expect(inbound).toContain("You have been unsubscribed. Reply START to rejoin.");
    expect(inbound).toContain("HELP_TWIML_BODY");
    expect(inbound).toContain("START_TWIML_BODY");
    expect(inbound).toContain("sms_identities");
  });

  it("inbound Coach can proceed without a prior onboarding last-outbound row", () => {
    const coach = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/api/cron/sms-inbound-coach/route.ts"),
      "utf8"
    );
    expect(coach).toContain("sms_last_outbound_context");
    expect(coach).toContain(".maybeSingle()");
    expect(coach).toMatch(
      /typeof lastCtx\?\.full_body === "string" \? lastCtx\.full_body : ""/
    );
  });

  it("activation analytics still require check_sent, not onboarding welcome", () => {
    const activation = fs.readFileSync(
      path.join(REPO_ROOT, "src/lib/admin-growth-activation.ts"),
      "utf8"
    );
    expect(activation).toContain('.eq("event_type", "check_sent")');
    expect(activation).not.toContain("onboardingTransactionalConsentSmsSentAt");
    expect(activation).not.toContain("So awesome to meet you");
  });
});

const authMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

const diagnosticMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/onboarding-journey-diagnostics.server", () => ({
  recordOnboardingApiEvent: (...args: unknown[]) => diagnosticMock(...args),
}));

const runFinishSetupMock = vi.fn();
vi.mock("@/lib/onboarding-finish-setup-coordinator", () => ({
  runFinishSetup: (...args: unknown[]) => runFinishSetupMock(...args),
}));

const receiptMock = vi.fn();
vi.mock("@/lib/onboarding-finish-setup-receipt", () => ({
  readFinishSetupReceipt: (...args: unknown[]) => receiptMock(...args),
}));

const sendSMSMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/twilio", () => ({
  sendSMS: (...args: unknown[]) => sendSMSMock(...args),
  isTwilioReady: () => true,
}));

const VALID_SUBMIT = {
  kind: "submit",
  renderedMemberId: "user_onb_1",
  identityVersionId: "11111111-1111-4111-8111-111111111111",
  identityUpdatedAt: "2026-12-18T12:00:00.123456+00:00",
  commitmentId: "22222222-2222-4222-8222-222222222222",
  reviewAcknowledgedAt: "2026-12-18T12:05:00.654321+00:00",
  reviewBinding: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  phoneNumber: "5551234567",
  smsDisclosureAccepted: true,
  timezone: "America/Chicago",
};

function putOnboardingSms(body: unknown, contentType: string | null = "application/json") {
  const headers: Record<string, string> = {};
  if (contentType != null) headers["Content-Type"] = contentType;
  return new Request("http://localhost/api/onboarding/sms", {
    method: "PUT",
    body: JSON.stringify(body),
    headers,
  });
}

function postOnboardingSms(body: Record<string, unknown>) {
  return new Request("http://localhost/api/onboarding/sms", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

describe("Onboarding SMS PUT — one coordinator call", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_onb_1" });
    runFinishSetupMock.mockResolvedValue({
      status: "verified_enrolled",
      operationId: "33333333-3333-4333-8333-333333333333",
    });
    receiptMock.mockResolvedValue({
      state: "pending",
      operationId: "33333333-3333-4333-8333-333333333333",
    });
    sendSMSMock.mockResolvedValue({ sid: "SM_should_not_send" });
    diagnosticMock.mockReset();
  });

  it("returns setup_verified for a direct verified_enrolled result", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, code: "setup_verified" });
    expect(runFinishSetupMock).toHaveBeenCalledTimes(1);
    expect(runFinishSetupMock).toHaveBeenCalledWith("user_onb_1", VALID_SUBMIT);
    expect(sendSMSMock).not.toHaveBeenCalled();
  });

  it("returns setup_verified for verified_off", async () => {
    runFinishSetupMock.mockResolvedValue({
      status: "verified_off",
      operationId: "33333333-3333-4333-8333-333333333333",
    });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, code: "setup_verified" });
  });

  it("does not treat verified_history as success", async () => {
    runFinishSetupMock.mockResolvedValue({
      status: "verified_history",
      operationId: "33333333-3333-4333-8333-333333333333",
    });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "recheck" });
  });

  it("maps timezone_required to choose_timezone", async () => {
    runFinishSetupMock.mockResolvedValue({ status: "hold", reason: "timezone_required" });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms({ ...VALID_SUBMIT, timezone: "" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code: "choose_timezone" });
  });

  it("does not convert a pending submit into Resume", async () => {
    runFinishSetupMock.mockResolvedValue({ status: "hold", reason: "pending_requires_resume" });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "pending_resume" });
    expect(runFinishSetupMock).toHaveBeenCalledTimes(1);
    expect(runFinishSetupMock.mock.calls[0][1]).toMatchObject({ kind: "submit" });
  });

  it("refuses a stale rendered member before the coordinator", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms({ ...VALID_SUBMIT, renderedMemberId: "user_other" }));
    expect(res.status).toBe(409);
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("refuses mixed bodies and extra keys before the coordinator", async () => {
    const { PUT } = await import("./route");
    const mixed = await PUT(
      putOnboardingSms({ ...VALID_SUBMIT, expectedOperationId: "33333333-3333-4333-8333-333333333333" })
    );
    expect(mixed.status).toBe(400);
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("refuses missing consent before the coordinator", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms({ ...VALID_SUBMIT, smsDisclosureAccepted: false }));
    expect(res.status).toBe(400);
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("explicit Resume uses the server pending operation id", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      putOnboardingSms({ kind: "resume", renderedMemberId: "user_onb_1" })
    );
    expect(res.status).toBe(200);
    expect(runFinishSetupMock).toHaveBeenCalledTimes(1);
    expect(runFinishSetupMock).toHaveBeenCalledWith("user_onb_1", {
      kind: "resume",
      renderedMemberId: "user_onb_1",
      expectedOperationId: "33333333-3333-4333-8333-333333333333",
    });
  });

  it("Resume does not start a new operation when the receipt is not pending", async () => {
    receiptMock.mockResolvedValue({ state: "absent" });
    const { PUT } = await import("./route");
    const res = await PUT(
      putOnboardingSms({ kind: "resume", renderedMemberId: "user_onb_1" })
    );
    expect(res.status).toBe(409);
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("returns 401 when there is no session", async () => {
    authMock.mockResolvedValue({ userId: null });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(401);
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("accepts JSON with a charset parameter", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT, "application/json; charset=utf-8"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, code: "setup_verified" });
    expect(runFinishSetupMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing or non-JSON media type before the coordinator", async () => {
    const { PUT } = await import("./route");
    const missingReq = new Request("http://localhost/api/onboarding/sms", {
      method: "PUT",
      body: JSON.stringify(VALID_SUBMIT),
    });
    missingReq.headers.delete("content-type");
    expect(missingReq.headers.get("content-type")).toBeNull();
    const missing = await PUT(missingReq);
    expect(missing.status).toBe(400);
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
    expect(await missing.json()).toMatchObject({ ok: false, code: "invalid_input" });

    const plain = await PUT(putOnboardingSms(VALID_SUBMIT, "text/plain"));
    expect(plain.status).toBe(400);
    expect(await plain.json()).toMatchObject({ ok: false, code: "invalid_input" });
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("refuses omitted consent before the coordinator", async () => {
    const { PUT } = await import("./route");
    const { smsDisclosureAccepted: _omit, ...withoutConsent } = VALID_SUBMIT;
    const res = await PUT(putOnboardingSms(withoutConsent));
    expect(res.status).toBe(400);
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("refuses a Resume body that carries submit fields", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      putOnboardingSms({
        kind: "resume",
        renderedMemberId: "user_onb_1",
        phoneNumber: "5551234567",
      })
    );
    expect(res.status).toBe(400);
    expect(runFinishSetupMock).not.toHaveBeenCalled();
  });

  it("does not treat a coordinator hold as success", async () => {
    runFinishSetupMock.mockResolvedValue({ status: "hold", reason: "activation_confirmed" });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).not.toBe(200);
    expect(await res.json()).toMatchObject({ ok: false });
  });

  it("keeps pending_requires_resume as a neutral pending_resume hold", async () => {
    runFinishSetupMock.mockResolvedValue({ status: "hold", reason: "pending_requires_resume" });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "pending_resume" });
    const outcomes = diagnosticMock.mock.calls.map((call) => call[0] as { outcome: string; errorCode?: string });
    expect(outcomes.some((event) => event.outcome === "request_received")).toBe(true);
    expect(outcomes.some((event) => event.outcome === "save_failed")).toBe(false);
    expect(outcomes.some((event) => event.outcome === "step_advanced")).toBe(false);
  });

  it("keeps verified_history and prior or receipt recheck holds diagnostically neutral", async () => {
    const { PUT } = await import("./route");
    for (const result of [
      { status: "verified_history", operationId: "33333333-3333-4333-8333-333333333333" },
      { status: "hold", reason: "prior_verification" },
      { status: "hold", reason: "historical_complete" },
      { status: "hold", reason: "receipt_changed" },
    ] as const) {
      diagnosticMock.mockClear();
      runFinishSetupMock.mockResolvedValue(result);
      const res = await PUT(putOnboardingSms(VALID_SUBMIT));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, code: "recheck" });
      const outcomes = diagnosticMock.mock.calls.map((call) => call[0] as { outcome: string });
      expect(outcomes.some((event) => event.outcome === "save_failed")).toBe(false);
      expect(outcomes.some((event) => event.outcome === "step_advanced")).toBe(false);
    }
  });

  it("records a real conflict hold as save_failed conflict", async () => {
    runFinishSetupMock.mockResolvedValue({ status: "hold", reason: "clerk_conflict" });
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "conflict" });
    const outcomes = diagnosticMock.mock.calls.map(
      (call) => call[0] as { outcome: string; errorCode?: string }
    );
    expect(outcomes).toContainEqual(
      expect.objectContaining({ outcome: "save_failed", errorCode: "conflict" })
    );
    expect(outcomes.some((event) => event.outcome === "step_advanced")).toBe(false);
  });

  it("still advances diagnostics on direct verified success", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(putOnboardingSms(VALID_SUBMIT));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, code: "setup_verified" });
    const outcomes = diagnosticMock.mock.calls.map((call) => call[0] as { outcome: string });
    expect(outcomes.some((event) => event.outcome === "step_advanced")).toBe(true);
  });

  it("legacy POST refuses without calling the coordinator", async () => {
    const { POST } = await import("./route");
    const postHandler: (req: Request) => Promise<Response> = POST;
    const res = await postHandler(postOnboardingSms({ smsEnabled: true }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("Refresh and check your setup");
    expect(runFinishSetupMock).not.toHaveBeenCalled();
    expect(sendSMSMock).not.toHaveBeenCalled();
  });
});

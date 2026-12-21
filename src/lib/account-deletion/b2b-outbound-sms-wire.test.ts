import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO = process.cwd();

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), "utf8");
}

describe("APP-041B2b path hardening wire", () => {
  it("daily self-heal evaluates deletion before push", () => {
    const src = read("src/app/api/cron/daily-sms/route.ts");
    expect(src).toContain("evaluateOutboundSmsForAccountDeletion");
    expect(src).toContain("never heal/push deleting users");
    expect(src).toContain("reservedSendEventPatchForDeletionError");
    expect(src).toContain("isAccountDeletionOutboundSmsError");
  });

  it("weekly authoritative send has deletion refusal codes", () => {
    const retired = read("src/lib/tyler-text-overview-weekly-send.ts");
    expect(retired).toContain("weekly_delivery_retired");
    expect(retired).not.toContain("sendSMS(");
    const sender = read("src/lib/tyler-text-overview-send.ts");
    expect(sender).toContain("evaluateOutboundSmsForAccountDeletion");
    expect(sender).toContain("account_deletion");
    expect(sender).toContain("deletion_lookup_failed");
  });

  it("evening manual send stays disabled; cron path has deletion guards before Twilio", () => {
    const src = read("src/lib/tyler-text-overview-evening-send.ts");
    expect(src).toContain("evening_proactive_send_disabled");
    expect(src).toContain("EVENING_PROACTIVE_SEND_DISABLED_CODE");
    expect(src).toContain("sendEveningTtoAuthoritativeCronSend");
    expect(src).toContain("evaluateOutboundSmsForAccountDeletion");
    expect(src).toContain("isAccountDeletionOutboundSmsError");
    const fnStart = src.indexOf("export async function sendTylerTextOverviewEveningDraft");
    expect(fnStart).toBeGreaterThanOrEqual(0);
    const fnBody = src.slice(fnStart, fnStart + 600);
    expect(fnBody).toContain("return refuse(");
    expect(fnBody).toContain("EVENING_PROACTIVE_SEND_DISABLED_CODE");
    expect(fnBody).not.toMatch(/await sendSMS/);
  });

  it("guided shrink has early and pre-send deletion checks", () => {
    const src = read("src/lib/v2-adaptive-contract.ts");
    expect(src).toContain("early deletion check before expensive generation");
    expect(src).toContain("account_deletion_blocks_sms");
    expect(src).toContain("isAccountDeletionOutboundSmsError");
  });

  it("onboarding Finish Setup enforces deletion before activation and in finalize", () => {
    const route = read("src/app/api/onboarding/sms/route.ts");
    const coordinator = read("src/lib/onboarding-finish-setup-coordinator.ts");
    const sql = read("supabase/migrations/20261218140000_sob_finish_setup.sql");
    expect(route).toContain("runFinishSetup");
    expect(route).not.toContain("evaluateOutboundSmsForAccountDeletion");
    expect(route).not.toContain("isAccountDeletionOutboundSmsError");
    expect(coordinator).toContain("evaluateEntitlementRestorationForAccountDeletion");
    const throughActivation = coordinator.indexOf("async function runFinishSetupThroughActivation");
    const finishActivation = coordinator.indexOf("async function finishActivation");
    const submitFresh = coordinator.indexOf("async function submitFresh");
    const finishAfter = coordinator.indexOf("async function finishAfterActivation");
    const resultType = coordinator.indexOf("export type FinishSetupResult");
    expect(throughActivation).toBeGreaterThanOrEqual(0);
    expect(finishActivation).toBeGreaterThanOrEqual(0);
    expect(submitFresh).toBeGreaterThan(finishActivation);
    expect(resultType).toBeGreaterThan(throughActivation);
    expect(finishAfter).toBeGreaterThanOrEqual(0);
    const entry = coordinator.slice(throughActivation, resultType);
    const activate = coordinator.slice(finishActivation, submitFresh);
    const after = coordinator.slice(finishAfter);
    expect(entry).toContain("evaluateEntitlementRestorationForAccountDeletion");
    expect(activate).toContain("evaluateEntitlementRestorationForAccountDeletion");
    expect(after).toContain("evaluateEntitlementRestorationForAccountDeletion");
    expect(after.indexOf("evaluateEntitlementRestorationForAccountDeletion")).toBeLessThan(
      after.indexOf("finalizeSetup")
    );
    const sqlFinalizeStart = sql.indexOf("CREATE FUNCTION public.sob_finish_setup_finalize");
    const sqlFinalizeEnd = sql.indexOf("$sob_finish_setup_finalize$;");
    expect(sqlFinalizeStart).toBeGreaterThanOrEqual(0);
    expect(sqlFinalizeEnd).toBeGreaterThan(sqlFinalizeStart);
    const sqlFinalize = sql.slice(sqlFinalizeStart, sqlFinalizeEnd);
    expect(sqlFinalize).toContain("sms_account_deletion_member_blocked");
    expect(sqlFinalize).toContain("account_deletion_blocked");
  });

  it("inbound coach maps transport deletion to cancelled terminal", () => {
    const src = read("src/app/api/cron/sms-inbound-coach/route.ts");
    expect(src).toContain("dispositionInboundCoachDeletionSendError");
    expect(src).toContain("retryable_rethrow");
    expect(src).toContain("send cancelled (account deletion)");
    expect(src).toContain("send deferred (deletion_lookup_failed)");
  });

  it("live Twilio send surfaces use reservedSendEventPatchForDeletionError; Evening does not (disabled)", () => {
    expect(read("src/app/api/cron/daily-sms/route.ts")).toContain(
      "reservedSendEventPatchForDeletionError"
    );
    const sender = read("src/lib/tyler-text-overview-send.ts");
    expect(sender).toContain("evaluateOutboundSmsForAccountDeletion");
    expect(sender).toContain("account_deletion");
    expect(read("src/lib/tyler-text-overview-weekly-send.ts")).not.toContain("sendSMS(");
    // Evening manual admin send fails closed; cron path uses sendSMS via shared twilio.ts.
    const evening = read("src/lib/tyler-text-overview-evening-send.ts");
    expect(evening).toContain("evening_proactive_send_disabled");
    expect(evening).toContain("sendEveningTtoAuthoritativeCronSend");
    expect(evening).toContain("evaluateOutboundSmsForAccountDeletion");
    const manualFn = evening.slice(
      evening.indexOf("export async function sendTylerTextOverviewEveningDraft"),
      evening.indexOf("export async function sendTylerTextOverviewEveningDraft") + 600
    );
    expect(manualFn).not.toMatch(/await sendSMS/);
  });

  it("35. messages.create remains only in twilio transport", () => {
    const twilio = read("src/lib/twilio.ts");
    expect(twilio).toContain("messages.create");
    expect(twilio).toContain("assertOutboundSmsAllowedForAccountDeletion");

    const allowlist = [
      "src/app/api/cron/daily-sms/route.ts",
      "src/app/api/cron/sms-inbound-coach/route.ts",
      "src/lib/tyler-text-overview-weekly-send.ts",
      "src/lib/tyler-text-overview-evening-send.ts",
      "src/app/api/onboarding/sms/route.ts",
      "src/lib/v2-adaptive-contract.ts",
    ];
    for (const rel of allowlist) {
      expect(read(rel)).not.toMatch(/messages\.create\s*\(/);
    }
  });
});

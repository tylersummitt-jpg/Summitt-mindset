import "server-only";

import {
  runFinishSetup,
  type FinishSetupResult,
} from "@/lib/onboarding-finish-setup-coordinator";
import { readFinishSetupReceipt } from "@/lib/onboarding-finish-setup-receipt";

export {
  classifyFinishSetupRecoveryResult,
  isFinishSetupAutomaticRetryableOutcome,
  isFinishSetupPermanentHoldOutcome,
  isFinishSetupProviderUnavailable,
  type FinishSetupRecoveryClass,
} from "@/lib/onboarding-finish-setup-recovery-outcomes";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Resume only. Never Submit, never invent a receipt, never accept new customer choices.
export async function resumePendingFinishSetup(
  member: string,
  expectedOperationId: string,
): Promise<FinishSetupResult> {
  if (typeof member !== "string" || !member || member.trim() !== member) {
    return { status: "hold", reason: "unauthenticated" };
  }
  if (typeof expectedOperationId !== "string" || !uuid.test(expectedOperationId)) {
    return { status: "hold", reason: "invalid_resume" };
  }

  const receipt = await readFinishSetupReceipt(member);
  if (receipt.state === "unreadable") return { status: "hold", reason: "receipt_unreadable" };
  if (receipt.state === "absent") return { status: "hold", reason: "receipt_changed" };
  if (receipt.operationId !== expectedOperationId) {
    return { status: "hold", reason: "receipt_changed" };
  }
  if (receipt.state === "verified") {
    return { status: "verified_history", operationId: receipt.operationId };
  }
  if (receipt.state !== "pending") return { status: "hold", reason: "receipt_unreadable" };

  return runFinishSetup(member, {
    kind: "resume",
    renderedMemberId: member,
    expectedOperationId: receipt.operationId,
  });
}

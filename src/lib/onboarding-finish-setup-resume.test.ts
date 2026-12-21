import { beforeEach, describe, expect, it, vi } from "vitest";

const receiptMock = vi.hoisted(() => vi.fn());
const runMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/onboarding-finish-setup-receipt", () => ({
  readFinishSetupReceipt: (...args: unknown[]) => receiptMock(...args),
}));

vi.mock("@/lib/onboarding-finish-setup-coordinator", () => ({
  runFinishSetup: (...args: unknown[]) => runMock(...args),
}));

import { resumePendingFinishSetup } from "@/lib/onboarding-finish-setup-resume";

const MEMBER = "user_resume_1";
const OPERATION = "33333333-3333-4333-8333-333333333333";
const OTHER = "55555555-5555-4555-8555-555555555555";

describe("resumePendingFinishSetup", () => {
  beforeEach(() => {
    receiptMock.mockReset();
    runMock.mockReset();
    runMock.mockResolvedValue({ status: "verified_enrolled", operationId: OPERATION });
  });

  it("refuses a missing receipt and does not submit", async () => {
    receiptMock.mockResolvedValue({ state: "absent" });
    expect(await resumePendingFinishSetup(MEMBER, OPERATION)).toEqual({
      status: "hold",
      reason: "receipt_changed",
    });
    expect(runMock).not.toHaveBeenCalled();
  });

  it("returns verified history without repeating setup", async () => {
    receiptMock.mockResolvedValue({ state: "verified", operationId: OPERATION });
    expect(await resumePendingFinishSetup(MEMBER, OPERATION)).toEqual({
      status: "verified_history",
      operationId: OPERATION,
    });
    expect(runMock).not.toHaveBeenCalled();
  });

  it("refuses a mismatched operation identity", async () => {
    receiptMock.mockResolvedValue({ state: "pending", operationId: OPERATION });
    expect(await resumePendingFinishSetup(MEMBER, OTHER)).toEqual({
      status: "hold",
      reason: "receipt_changed",
    });
    expect(runMock).not.toHaveBeenCalled();
  });

  it("reconsiders a pending operation after a previous hold without creating a receipt", async () => {
    receiptMock.mockResolvedValue({
      state: "pending",
      operationId: OPERATION,
      lastRecoveryOutcome: "consent_conflict",
    });
    expect(await resumePendingFinishSetup(MEMBER, OPERATION)).toEqual({
      status: "verified_enrolled",
      operationId: OPERATION,
    });
    expect(runMock).toHaveBeenCalledWith(MEMBER, {
      kind: "resume",
      renderedMemberId: MEMBER,
      expectedOperationId: OPERATION,
    });
  });

  it("resumes only the exact pending operation", async () => {
    receiptMock.mockResolvedValue({ state: "pending", operationId: OPERATION });
    expect(await resumePendingFinishSetup(MEMBER, OPERATION)).toEqual({
      status: "verified_enrolled",
      operationId: OPERATION,
    });
    expect(runMock).toHaveBeenCalledWith(MEMBER, {
      kind: "resume",
      renderedMemberId: MEMBER,
      expectedOperationId: OPERATION,
    });
  });
});

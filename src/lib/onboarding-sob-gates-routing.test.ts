import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getOnboardingSobStatus,
  getOnboardingVisitDecision,
  MEMBER_APP_HOME_PATH,
  ONBOARDING_PATH_RANK,
  resolveOnboardingSobRedirect,
} from "@/lib/onboarding-sob-gates";

const fromMock = vi.fn();
const receiptMock = vi.fn();
const membershipMock = vi.fn();
const deletionMock = vi.fn();
const bindingMock = vi.fn();

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (...args: unknown[]) => fromMock(...args),
  },
}));

vi.mock("@/lib/onboarding-subscription-metadata", () => ({
  isSubscribedFromPublicMetadata: () => true,
}));

vi.mock("@/lib/onboarding-sms-consent", () => ({
  hasValidSmsConsent: (md: Record<string, unknown>) =>
    md.smsEnabled === true &&
    typeof md.phoneNumber === "string" &&
    md.phoneNumber.length > 0 &&
    md.smsDisclosureAccepted === true,
}));

vi.mock("@/lib/onboarding-finish-setup-receipt", () => ({
  readFinishSetupReceipt: (...args: unknown[]) => receiptMock(...args),
}));

vi.mock("@/lib/onboarding-finish-setup-membership", () => ({
  readFinishSetupMembership: (...args: unknown[]) => membershipMock(...args),
}));

vi.mock("@/lib/account-deletion/deletion-guards", () => ({
  evaluateEntitlementRestorationForAccountDeletion: (...args: unknown[]) => deletionMock(...args),
}));

vi.mock("@/lib/onboarding-persist-commitment", () => ({
  onboardingReviewBindingMatches: (...args: unknown[]) => bindingMock(...args),
}));

const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";
const REVIEW_AT = "2026-12-18T12:00:00.123456+00:00";
const REVIEW_BINDING = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function chainMaybeSingle(result: { data: unknown; error?: unknown }) {
  const maybeSingle = () => Promise.resolve({ error: null, ...result });
  const eq2 = () => ({ maybeSingle });
  const eq1 = () => ({ eq: eq2, maybeSingle });
  return {
    select: () => ({ eq: eq1, maybeSingle }),
    maybeSingle,
  };
}

function proposedAndActive(proposedRows: unknown, active: unknown) {
  return {
    select: (columns: string) => {
      if (columns.includes("title")) {
        return {
          eq: () => ({
            eq: () => ({
              is: async () => ({ data: proposedRows, error: null }),
            }),
          }),
        };
      }
      return {
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: active, error: null }),
            is: async () => ({
              data: active ? [active] : [],
              error: null,
            }),
          }),
        }),
      };
    },
  };
}

function incompleteProposalMocks(intake: unknown, coherence: unknown) {
  fromMock.mockImplementation((table: string) => {
    if (table === "user_profiles") {
      return chainMaybeSingle({
        data: {
          preferred_name: "Alex",
          identity_anchor_text: "I am becoming steadier.",
          active_identity_version_id: IDENTITY_VERSION,
        },
      });
    }
    if (table === "user_identity_version") {
      return chainMaybeSingle({
        data: {
          id: IDENTITY_VERSION,
          clerk_user_id: "user_1",
          identity_anchor_text: "I am becoming steadier.",
          is_active: true,
          updated_at: "2026-12-18T12:00:00.123456+00:00",
        },
      });
    }
    if (table === "v2_commitment") {
      return proposedAndActive(
        [
          {
            id: COMMITMENT_ID,
            title: "Be present after work",
            behavior_statement: "I will put my phone away after I get home.",
          },
        ],
        null
      );
    }
    if (table === "v2_commitment_intake") {
      return chainMaybeSingle({ data: intake });
    }
    if (table === "goal_coherence_log") {
      return chainMaybeSingle({ data: coherence });
    }
    return chainMaybeSingle({ data: null });
  });
}

describe("resolveOnboardingSobRedirect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    receiptMock.mockResolvedValue({ state: "absent" });
    membershipMock.mockResolvedValue({ status: "granted" });
    deletionMock.mockResolvedValue({ decision: "allowed" });
    bindingMock.mockReturnValue(false);
  });

  it("redirects SMS skip-ahead to review when review not acknowledged", async () => {
    incompleteProposalMocks(
      {
        review_acknowledged_at: null,
        review_binding: null,
        selected_area_id: "parenting",
        selected_template_id: null,
        intake_origin: "user_written",
        use_mine_anyway: false,
        identity_version_id: IDENTITY_VERSION,
        clerk_user_id: "user_1",
      },
      {
        commitment_id: COMMITMENT_ID,
        clerk_user_id: "user_1",
        identity_version_id: IDENTITY_VERSION,
      }
    );

    const md = { onboardingCompleted: false };
    const dest = await resolveOnboardingSobRedirect("user_1", md, "/onboarding/sms");
    expect(dest).toBe("/onboarding/review");
  });

  it("allows review page when review is required", async () => {
    incompleteProposalMocks(
      {
        review_acknowledged_at: null,
        review_binding: null,
        selected_area_id: "parenting",
        selected_template_id: null,
        intake_origin: "user_written",
        use_mine_anyway: false,
        identity_version_id: IDENTITY_VERSION,
        clerk_user_id: "user_1",
      },
      {
        commitment_id: COMMITMENT_ID,
        clerk_user_id: "user_1",
        identity_version_id: IDENTITY_VERSION,
      }
    );

    const dest = await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding/review");
    expect(dest).toBeNull();
  });

  it("allows Goal after Back when review is required", async () => {
    incompleteProposalMocks(
      {
        review_acknowledged_at: null,
        review_binding: null,
        selected_area_id: "parenting",
        selected_template_id: null,
        intake_origin: "user_written",
        use_mine_anyway: false,
        identity_version_id: IDENTITY_VERSION,
        clerk_user_id: "user_1",
      },
      {
        commitment_id: COMMITMENT_ID,
        clerk_user_id: "user_1",
        identity_version_id: IDENTITY_VERSION,
      }
    );

    const dest = await resolveOnboardingSobRedirect(
      "user_1",
      { onboardingCompleted: false },
      "/onboarding/commitment"
    );
    expect(dest).toBeNull();
  });

  it("sends a matching approved proposal to Texts, including a Review bookmark", async () => {
    bindingMock.mockReturnValue(true);
    incompleteProposalMocks(
      {
        review_acknowledged_at: REVIEW_AT,
        review_binding: REVIEW_BINDING,
        selected_area_id: "parenting",
        selected_template_id: null,
        intake_origin: "user_written",
        use_mine_anyway: false,
        identity_version_id: IDENTITY_VERSION,
        clerk_user_id: "user_1",
      },
      {
        commitment_id: COMMITMENT_ID,
        clerk_user_id: "user_1",
        identity_version_id: IDENTITY_VERSION,
      }
    );

    const md = {
      onboardingCompleted: false,
      smsEnabled: true,
      phoneNumber: "+15551234567",
      smsDisclosureAccepted: true,
    };
    expect(await resolveOnboardingSobRedirect("user_1", md, "/onboarding/sms")).toBeNull();
    expect(await resolveOnboardingSobRedirect("user_1", md, "/onboarding/complete")).toBe(
      "/onboarding/sms"
    );
    expect(await resolveOnboardingSobRedirect("user_1", md, "/onboarding/review")).toBe(
      "/onboarding/sms"
    );
  });

  it("sends a legacy acknowledgment with a null binding to Review", async () => {
    incompleteProposalMocks(
      {
        review_acknowledged_at: "2026-12-01T00:00:00.000Z",
        review_binding: null,
        selected_area_id: "parenting",
        selected_template_id: null,
        intake_origin: "user_written",
        use_mine_anyway: false,
        identity_version_id: IDENTITY_VERSION,
        clerk_user_id: "user_1",
      },
      {
        commitment_id: COMMITMENT_ID,
        clerk_user_id: "user_1",
        identity_version_id: IDENTITY_VERSION,
      }
    );

    const gate = await getOnboardingSobStatus("user_1", { onboardingCompleted: false });
    expect(gate.status).toBe("needs_review");
    expect(await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding/sms")).toBe(
      "/onboarding/review"
    );
  });

  it("redirects partial users away from welcome hub", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return chainMaybeSingle({
          data: {
            preferred_name: "Alex",
            identity_anchor_text: "I am becoming steadier.",
            active_identity_version_id: IDENTITY_VERSION,
          },
        });
      }
      if (table === "user_identity_version") {
        return chainMaybeSingle({
          data: {
            id: IDENTITY_VERSION,
            clerk_user_id: "user_1",
            identity_anchor_text: "I am becoming steadier.",
            is_active: true,
            updated_at: "2026-12-18T12:00:00.123456+00:00",
          },
        });
      }
      if (table === "v2_commitment") {
        return proposedAndActive([], null);
      }
      return chainMaybeSingle({ data: null });
    });

    const dest = await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding");
    expect(dest).toBe("/onboarding/commitment");
  });

  it("keeps historical completed members on Texts for an explicit check and sends other onboarding paths home", async () => {
    const sms = await resolveOnboardingSobRedirect(
      "user_1",
      { onboardingCompleted: true },
      "/onboarding/sms"
    );
    expect(sms).toBeNull();
    const complete = await resolveOnboardingSobRedirect(
      "user_1",
      { onboardingCompleted: true },
      "/onboarding/complete"
    );
    expect(complete).toBe(MEMBER_APP_HOME_PATH);
  });

  it("sends a pending receipt to Texts even when Clerk says complete", async () => {
    receiptMock.mockResolvedValue({
      state: "pending",
      operationId: "33333333-3333-4333-8333-333333333333",
    });
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: true }, "/onboarding/complete")
    ).toBe("/onboarding/sms");
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding/sms")
    ).toBeNull();
  });

  it("sends an unreadable receipt to Texts without treating it as absent", async () => {
    receiptMock.mockResolvedValue({ state: "unreadable" });
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding/identity")
    ).toBe("/onboarding/sms");
  });

  it("allows the welcome only for a verified receipt with current Clerk completion", async () => {
    receiptMock.mockResolvedValue({
      state: "verified",
      operationId: "33333333-3333-4333-8333-333333333333",
    });
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: true }, "/onboarding/complete")
    ).toBeNull();
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding/complete")
    ).toBe("/onboarding/sms");
  });

  it("holds an active goal with no receipt instead of restarting setup", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return chainMaybeSingle({
          data: {
            preferred_name: "Alex",
            identity_anchor_text: "I am becoming steadier.",
            active_identity_version_id: IDENTITY_VERSION,
          },
        });
      }
      if (table === "user_identity_version") {
        return chainMaybeSingle({
          data: {
            id: IDENTITY_VERSION,
            clerk_user_id: "user_1",
            identity_anchor_text: "I am becoming steadier.",
            is_active: true,
            updated_at: "2026-12-18T12:00:00.123456+00:00",
          },
        });
      }
      if (table === "v2_commitment") {
        return proposedAndActive([], { id: COMMITMENT_ID });
      }
      return chainMaybeSingle({ data: null });
    });

    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding/sms")
    ).toBeNull();
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: false }, "/onboarding/complete")
    ).toBe("/onboarding/sms");
  });

  it("lets unfinished setup continue without a live membership lookup", async () => {
    membershipMock.mockResolvedValue({ status: "unresolved", reason: "stripe_unavailable" });
    fromMock.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return chainMaybeSingle({ data: null });
      }
      return chainMaybeSingle({ data: null });
    });

    const identity = await getOnboardingVisitDecision("user_1", { onboardingCompleted: false });
    expect(identity.status).toBe("needs_identity");
    expect(identity.redirectTo).toBe("/onboarding/identity");
    expect(membershipMock).not.toHaveBeenCalled();
    expect(deletionMock).toHaveBeenCalledWith("user_1");

    bindingMock.mockReturnValue(true);
    incompleteProposalMocks(
      {
        review_acknowledged_at: REVIEW_AT,
        review_binding: REVIEW_BINDING,
        selected_area_id: "parenting",
        selected_template_id: null,
        intake_origin: "user_written",
        use_mine_anyway: false,
        identity_version_id: IDENTITY_VERSION,
        clerk_user_id: "user_1",
      },
      {
        commitment_id: COMMITMENT_ID,
        clerk_user_id: "user_1",
        identity_version_id: IDENTITY_VERSION,
      }
    );
    const texts = await getOnboardingVisitDecision("user_1", { onboardingCompleted: false });
    expect(texts.status).toBe("needs_sms");
    expect(texts.redirectTo).toBe("/onboarding/sms");
    expect(texts.reviewed?.commitmentId).toBe(COMMITMENT_ID);
    expect(membershipMock).not.toHaveBeenCalled();
  });

  it("holds unfinished setup when deletion is blocked, unreadable, or thrown", async () => {
    fromMock.mockImplementation(() => chainMaybeSingle({ data: null }));

    deletionMock.mockResolvedValue({ decision: "blocked_due_to_deletion", scope: "unresolved" });
    expect(await getOnboardingVisitDecision("user_1", { onboardingCompleted: false })).toEqual({
      status: "recheck_help",
      redirectTo: "/onboarding/sms",
      reviewed: null,
    });

    deletionMock.mockResolvedValue({ decision: "lookup_failed" });
    expect(await getOnboardingVisitDecision("user_1", { onboardingCompleted: false })).toEqual({
      status: "setup_unreadable",
      redirectTo: "/onboarding/sms",
      reviewed: null,
    });

    deletionMock.mockRejectedValue(new Error("deletion_lookup"));
    expect(await getOnboardingVisitDecision("user_1", { onboardingCompleted: false })).toEqual({
      status: "setup_unreadable",
      redirectTo: "/onboarding/sms",
      reviewed: null,
    });
    expect(membershipMock).not.toHaveBeenCalled();
  });

  it("keeps a verified receipt off the private recap when live membership is denied or unreadable", async () => {
    receiptMock.mockResolvedValue({
      state: "verified",
      operationId: "33333333-3333-4333-8333-333333333333",
    });
    membershipMock.mockResolvedValue({ status: "no_grant_found" });
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: true }, "/onboarding/complete")
    ).toBe("/onboarding/sms");

    membershipMock.mockResolvedValue({ status: "unresolved", reason: "stripe_unavailable" });
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: true }, "/onboarding/complete")
    ).toBe("/onboarding/sms");
    expect(membershipMock).toHaveBeenCalled();
  });

  it("keeps the Clerk-complete historical fast path without a membership lookup", async () => {
    membershipMock.mockResolvedValue({ status: "unresolved", reason: "stripe_unavailable" });
    expect(
      await resolveOnboardingSobRedirect("user_1", { onboardingCompleted: true }, "/onboarding/complete")
    ).toBe(MEMBER_APP_HOME_PATH);
    expect(membershipMock).not.toHaveBeenCalled();
    expect(deletionMock).not.toHaveBeenCalled();
  });

  it("getOnboardingSobStatus complete redirect points to Victory Room", async () => {
    const gate = await getOnboardingSobStatus("user_1", {
      onboardingCompleted: true,
      smsEnabled: true,
      phoneNumber: "+15551234567",
      smsDisclosureAccepted: true,
    });
    expect(gate.status).toBe("complete");
    expect(gate.redirectTo).toBe(MEMBER_APP_HOME_PATH);
    expect(receiptMock).not.toHaveBeenCalled();
  });
});

describe("ONBOARDING_PATH_RANK", () => {
  it("orders review before sms", () => {
    expect(ONBOARDING_PATH_RANK["/onboarding/review"]).toBeLessThan(
      ONBOARDING_PATH_RANK["/onboarding/sms"]
    );
  });
});

describe("getOnboardingSobStatus types", () => {
  it("source does not define needs_why status", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(process.cwd(), "src/lib/onboarding-sob-gates.ts"), "utf8");
    expect(src).not.toMatch(/\|\s*"needs_why"/);
    expect(src).toContain("getOnboardingVisitDecision");
    expect(src).toContain("readFinishSetupReceipt");
  });
});

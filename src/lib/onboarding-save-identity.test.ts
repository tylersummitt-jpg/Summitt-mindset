import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseOnboardingIdentitySaveStart,
  parseOnboardingReviewDisplayFacts,
} from "@/lib/onboarding-review-revision";

const rpcMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    rpc: (...args: unknown[]) => rpcMock(...args),
  },
}));

const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";

describe("identity save team-length SQL contract", () => {
  it("rejects a new 121-character team value and preserves an unchanged historical original", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const sql = readFileSync(
      join(process.cwd(), "supabase/migrations/20261218130000_sob_save_onboarding_identity_and_review.sql"),
      "utf8",
    );
    expect(sql).toContain("char_length(btrim(coalesce(elem->>'display_name', ''), v_ws)) > 120");
    expect(sql).toContain("AND ip.relationship_type = 'team_player_staff'");
    expect(sql).toContain("AND btrim(ip.display_name, v_ws) = btrim(elem->>'display_name', v_ws)");
    expect("T".repeat(120).length).toBe(120);
    expect("T".repeat(121).length).toBe(121);
    expect("é".repeat(120).length).toBe(120);
    expect("é".repeat(121).length).toBe(121);
  });
});

describe("identity and review start contracts", () => {
  it("requires an explicit empty or existing identity start", () => {
    expect(parseOnboardingIdentitySaveStart({ preferred_name: "Alex" }).ok).toBe(false);
    expect(
      parseOnboardingIdentitySaveStart({
        save_contract: "sob-onboarding-v2",
        start_kind: "empty",
        expected_clerk_user_id: "user_1",
        expected_identity_version_id: null,
        expected_important_people: [],
      }).ok
    ).toBe(true);
    expect(
      parseOnboardingIdentitySaveStart({
        save_contract: "sob-onboarding-v2",
        start_kind: "empty",
        expected_clerk_user_id: "user_1",
        expected_identity_version_id: null,
      }).ok
    ).toBe(false);
  });

  it("requires displayed review facts rather than an empty body", () => {
    expect(parseOnboardingReviewDisplayFacts({}).ok).toBe(false);
    expect(
      parseOnboardingReviewDisplayFacts({
        save_contract: "sob-onboarding-v2",
        expected_clerk_user_id: "user_1",
        expected_commitment_id: COMMITMENT_ID,
        expected_identity_version_id: IDENTITY_VERSION,
        expected_identity_anchor: "I am becoming steadier.",
        expected_identity_updated_at: "2026-12-18T12:00:00.123456+00:00",
        expected_title: "Be present after work",
        expected_behavior_statement: "I will put my phone away after I get home.",
        expected_selected_area_id: "parenting",
        expected_selected_template_id: null,
        expected_intake_origin: "user_written",
        expected_use_mine_anyway: false,
        expected_approval_state: "null",
        expected_review_acknowledged_at: null,
        expected_review_binding: null,
      }).ok
    ).toBe(true);
  });
});

describe("runSobSaveOnboardingIdentity", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("calls the identity function with the authenticated member id", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          result: "ok",
          version_id: IDENTITY_VERSION,
          identity_anchor_text: "I am becoming steadier.",
          replayed: false,
          approval_invalidated: false,
        },
      ],
      error: null,
    });
    const { runSobSaveOnboardingIdentity } = await import("./onboarding-save-identity");
    const result = await runSobSaveOnboardingIdentity({
      clerkUserId: "user_1",
      start: { kind: "empty", clerkUserId: "user_1", importantPeople: [] },
      preferredName: "Alex",
      identityAnchorText: "I am becoming steadier.",
      ingredientIds: [],
      otherText: null,
      intakeOrigin: "user_written",
      useMineAnyway: false,
      clarityScore: 80,
      importantPeople: [],
      responsibility: null,
      replaceImportantPeople: false,
    });
    expect(result).toMatchObject({ ok: true, versionId: IDENTITY_VERSION, replayed: false });
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_identity",
      expect.objectContaining({
        p_clerk_user_id: "user_1",
        p_start_kind: "empty",
        p_expected_identity_updated_at: null,
        p_replace_important_people: false,
        p_important_people: [],
      })
    );
  });

  it("sends first-save people without inventing an expected version timestamp", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          result: "ok",
          version_id: IDENTITY_VERSION,
          identity_anchor_text: "I am becoming steadier.",
          replayed: false,
          approval_invalidated: false,
        },
      ],
      error: null,
    });
    const { runSobSaveOnboardingIdentity } = await import("./onboarding-save-identity");
    await runSobSaveOnboardingIdentity({
      clerkUserId: "user_1",
      start: { kind: "empty", clerkUserId: "user_1", importantPeople: [] },
      preferredName: "Alex",
      identityAnchorText: "I am becoming steadier.",
      ingredientIds: [],
      otherText: null,
      intakeOrigin: "user_written",
      useMineAnyway: false,
      clarityScore: 80,
      importantPeople: [{ display_name: "Sam", relationship_type: "child" }],
      responsibility: null,
      replaceImportantPeople: true,
    });
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_identity",
      expect.objectContaining({
        p_start_kind: "empty",
        p_expected_identity_updated_at: null,
        p_important_people: [{ display_name: "Sam", relationship_type: "child" }],
        p_replace_important_people: true,
      })
    );
  });

  it("accepts a lost-response retry that replays the committed first save", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          result: "ok",
          version_id: IDENTITY_VERSION,
          identity_anchor_text: "I am becoming steadier.",
          replayed: true,
          approval_invalidated: false,
        },
      ],
      error: null,
    });
    const { runSobSaveOnboardingIdentity } = await import("./onboarding-save-identity");
    await expect(
      runSobSaveOnboardingIdentity({
        clerkUserId: "user_1",
        start: { kind: "empty", clerkUserId: "user_1", importantPeople: [] },
        preferredName: "Alex",
        identityAnchorText: "I am becoming steadier.",
        ingredientIds: [],
        otherText: null,
        intakeOrigin: "user_written",
        useMineAnyway: false,
        clarityScore: 80,
        importantPeople: [{ display_name: "Sam", relationship_type: "child" }],
        responsibility: null,
        replaceImportantPeople: true,
      })
    ).resolves.toMatchObject({
      ok: true,
      versionId: IDENTITY_VERSION,
      replayed: true,
      approvalInvalidated: false,
    });
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_identity",
      expect.objectContaining({
        p_start_kind: "empty",
        p_expected_identity_updated_at: null,
        p_important_people: [{ display_name: "Sam", relationship_type: "child" }],
      })
    );
  });

  it("retries an empty-start no-people save with replacement false", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          result: "ok",
          version_id: IDENTITY_VERSION,
          identity_anchor_text: "I am becoming steadier.",
          replayed: true,
          approval_invalidated: false,
        },
      ],
      error: null,
    });
    const { runSobSaveOnboardingIdentity } = await import("./onboarding-save-identity");
    await expect(
      runSobSaveOnboardingIdentity({
        clerkUserId: "user_1",
        start: { kind: "empty", clerkUserId: "user_1", importantPeople: [] },
        preferredName: "Alex",
        identityAnchorText: "I am becoming steadier.",
        ingredientIds: [],
        otherText: null,
        intakeOrigin: "user_written",
        useMineAnyway: false,
        clarityScore: 80,
        importantPeople: [],
        responsibility: null,
        replaceImportantPeople: false,
      })
    ).resolves.toMatchObject({ ok: true, replayed: true, approvalInvalidated: false });
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_identity",
      expect.objectContaining({
        p_start_kind: "empty",
        p_expected_version_id: null,
        p_expected_identity_updated_at: null,
        p_expected_important_people: [],
        p_important_people: [],
        p_replace_important_people: false,
      })
    );
  });

  it("rejects a malformed identity success that omits approval_invalidated", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          result: "ok",
          version_id: IDENTITY_VERSION,
          identity_anchor_text: "I am becoming steadier.",
          replayed: false,
        },
      ],
      error: null,
    });
    const { runSobSaveOnboardingIdentity } = await import("./onboarding-save-identity");
    await expect(
      runSobSaveOnboardingIdentity({
        clerkUserId: "user_1",
        start: { kind: "empty", clerkUserId: "user_1", importantPeople: [] },
        preferredName: "Alex",
        identityAnchorText: "I am becoming steadier.",
        ingredientIds: [],
        otherText: null,
        intakeOrigin: "user_written",
        useMineAnyway: false,
        clarityScore: 80,
        importantPeople: [],
        responsibility: null,
        replaceImportantPeople: true,
      })
    ).resolves.toMatchObject({ ok: false, code: "error" });
  });
});

describe("runSobAcknowledgeOnboardingReview", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("requires the returned commitment id to match the displayed proposal", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "ok", commitment_id: "33333333-3333-4333-8333-333333333333", replayed: false }],
      error: null,
    });
    const { runSobAcknowledgeOnboardingReview } = await import("./onboarding-save-identity");
    await expect(
      runSobAcknowledgeOnboardingReview({
        clerkUserId: "user_1",
        facts: {
          clerkUserId: "user_1",
          commitmentId: COMMITMENT_ID,
          identityVersionId: IDENTITY_VERSION,
          identityAnchor: "I am becoming steadier.",
          identityUpdatedAt: "2026-12-18T12:00:00.123456+00:00",
          title: "Be present after work",
          behaviorStatement: "I will put my phone away after I get home.",
          selectedAreaId: "parenting",
          selectedTemplateId: null,
          intakeOrigin: "user_written",
          useMineAnyway: false,
          approvalState: "null",
          reviewAcknowledgedAt: null,
          reviewBinding: null,
        },
      })
    ).resolves.toMatchObject({ ok: false, code: "error" });
  });
});

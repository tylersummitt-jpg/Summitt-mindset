import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fromMock = vi.fn();

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (...args: unknown[]) => fromMock(...args),
  },
}));

vi.mock("@/lib/onboarding-subscription-metadata", () => ({
  isSubscribedFromPublicMetadata: () => true,
}));

vi.mock("@/lib/onboarding-sms-consent", () => ({
  hasValidSmsConsent: () => true,
}));

import { getOnboardingSobStatus } from "@/lib/onboarding-sob-gates";

const MEMBER = "user_1";
const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";

function chainMaybeSingle(
  columns: string,
  filters: Array<[string, unknown]>,
  result: { data: unknown; error?: null }
) {
  return {
    select: (selected: string) => {
      if (selected !== columns) {
        throw new Error(`unexpected select ${selected}; expected ${columns}`);
      }
      let index = 0;
      const next = (): { eq: (column: string, value: unknown) => unknown; maybeSingle?: () => Promise<{ data: unknown; error: null }> } => {
        if (index >= filters.length) {
          return {
            eq: () => {
              throw new Error("unexpected extra eq");
            },
            maybeSingle: async () => ({ error: null, ...result }),
          };
        }
        return {
          eq: (column: string, value: unknown) => {
            const [expectedColumn, expectedValue] = filters[index]!;
            if (column !== expectedColumn || value !== expectedValue) {
              throw new Error(
                `unexpected eq ${column}=${String(value)}; expected ${expectedColumn}=${String(expectedValue)}`
              );
            }
            index += 1;
            return next();
          },
        };
      };
      return next();
    },
  };
}

function commitmentFrom(proposedRows: unknown, active: unknown) {
  return {
    select: (columns: string) => {
      if (columns === "id, title, behavior_statement") {
        return {
          eq: (column: string, value: unknown) => {
            if (column !== "clerk_user_id" || value !== MEMBER) {
              throw new Error(`unexpected proposed eq ${column}=${String(value)}`);
            }
            return {
              eq: (statusColumn: string, statusValue: unknown) => {
                if (statusColumn !== "status" || statusValue !== "proposed") {
                  throw new Error(`unexpected proposed status ${statusColumn}=${String(statusValue)}`);
                }
                return {
                  is: async (deletedColumn: string, deletedValue: unknown) => {
                    if (deletedColumn !== "member_deleted_at" || deletedValue !== null) {
                      throw new Error(`unexpected proposed is ${deletedColumn}=${String(deletedValue)}`);
                    }
                    return { data: proposedRows, error: null };
                  },
                };
              },
            };
          },
        };
      }
      if (columns === "id") {
        return {
          eq: (column: string, value: unknown) => {
            if (column !== "clerk_user_id" || value !== MEMBER) {
              throw new Error(`unexpected active eq ${column}=${String(value)}`);
            }
            return {
              eq: (statusColumn: string, statusValue: unknown) => {
                if (statusColumn !== "status" || statusValue !== "active") {
                  throw new Error(`unexpected active status ${statusColumn}=${String(statusValue)}`);
                }
                return {
                  maybeSingle: async () => ({ data: active, error: null }),
                };
              },
            };
          },
        };
      }
      throw new Error(`unexpected v2_commitment select ${columns}`);
    },
  };
}

describe("goal save keeps review safety without deleting the proposal", () => {
  const commitmentRoute = readFileSync(
    join(process.cwd(), "src/app/api/onboarding/commitment/route.ts"),
    "utf8"
  );
  const persistSrc = readFileSync(
    join(process.cwd(), "src/lib/onboarding-persist-commitment.ts"),
    "utf8"
  );
  const saveHelper = readFileSync(
    join(process.cwd(), "src/lib/onboarding-save-commitment.ts"),
    "utf8"
  );
  const goalSql = readFileSync(
    join(process.cwd(), "supabase/migrations/20261218120000_sob_save_onboarding_commitment.sql"),
    "utf8"
  );
  const identitySql = readFileSync(
    join(
      process.cwd(),
      "supabase/migrations/20261218130000_sob_save_onboarding_identity_and_review.sql"
    ),
    "utf8"
  );
  const persistenceMigration = readFileSync(
    join(process.cwd(), "supabase/migrations/20260601120000_sob_onboarding_persistence.sql"),
    "utf8"
  );

  it("commitment API no longer deletes proposed commitments before insert", () => {
    expect(commitmentRoute).not.toContain(".delete()");
    expect(commitmentRoute).toMatch(/await runSobSaveOnboardingCommitment\s*\(/);
    expect(saveHelper).toMatch(/\.rpc\(\s*"sob_save_onboarding_commitment"/);
    expect(saveHelper).not.toContain(".delete()");
    expect(commitmentRoute).toContain("export async function PUT");
    expect(commitmentRoute).toContain("export async function POST");
  });

  it("v2_commitment_intake still cascades when a commitment row is deleted", () => {
    expect(persistenceMigration).toContain(
      "commitment_id UUID PRIMARY KEY REFERENCES v2_commitment (id) ON DELETE CASCADE"
    );
  });

  it("fresh intake insert records review_acknowledged_at and review_binding with the goal save", () => {
    expect(goalSql).toContain("review_acknowledged_at");
    expect(goalSql).toContain("review_binding");
    expect(goalSql).toContain("sob_onboarding_review_binding");
    expect(persistSrc).not.toContain("persistCommitmentSidecar");
    expect(persistSrc).toContain("buildCoherenceForCommitment");
  });

  it("SQL can establish a new acknowledgment when the prior acknowledgment is null", () => {
    expect(goalSql).toContain("p_expected_approval_state = 'null'");
    expect(goalSql).toContain("v_intake.review_acknowledged_at IS NULL");
    expect(goalSql).not.toContain("IF NOT v_side_complete THEN");
    expect(goalSql).toContain("IF p_start_kind = 'empty' THEN");
  });

  it("identity SQL preserves approval on an identical retry and clears it only after a content change", () => {
    expect(identitySql).toContain("IF NOT v_content_changed THEN");
    expect(identitySql).toContain("review_acknowledged_at = NULL");
    expect(identitySql).toContain("review_binding = NULL");
    expect(identitySql).toContain("ip.is_active IS TRUE");
    expect(identitySql).toContain("array_append(v_parts, 'your team'::text)");
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("gate still sends a proposed goal with a null acknowledgment to Review", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return chainMaybeSingle(
          "preferred_name, identity_anchor_text, active_identity_version_id",
          [["clerk_user_id", MEMBER]],
          {
            data: {
              preferred_name: "Alex",
              identity_anchor_text: "I am becoming steadier.",
              active_identity_version_id: IDENTITY_VERSION,
            },
          }
        );
      }
      if (table === "user_identity_version") {
        return chainMaybeSingle(
          "id, clerk_user_id, identity_anchor_text, is_active, updated_at",
          [
            ["id", IDENTITY_VERSION],
            ["clerk_user_id", MEMBER],
          ],
          {
            data: {
              id: IDENTITY_VERSION,
              clerk_user_id: MEMBER,
              identity_anchor_text: "I am becoming steadier.",
              is_active: true,
              updated_at: "2026-12-18T12:00:00.123456+00:00",
            },
          }
        );
      }
      if (table === "v2_commitment") {
        return commitmentFrom(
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
        return chainMaybeSingle(
          "review_acknowledged_at, review_binding, selected_area_id, selected_template_id, intake_origin, use_mine_anyway, identity_version_id, clerk_user_id",
          [["commitment_id", COMMITMENT_ID]],
          {
            data: {
              review_acknowledged_at: null,
              review_binding: null,
              selected_area_id: "parenting",
              selected_template_id: null,
              intake_origin: "user_written",
              use_mine_anyway: false,
              identity_version_id: IDENTITY_VERSION,
              clerk_user_id: MEMBER,
            },
          }
        );
      }
      if (table === "goal_coherence_log") {
        return chainMaybeSingle(
          "commitment_id, clerk_user_id, identity_version_id",
          [["commitment_id", COMMITMENT_ID]],
          {
            data: {
              commitment_id: COMMITMENT_ID,
              clerk_user_id: MEMBER,
              identity_version_id: IDENTITY_VERSION,
            },
          }
        );
      }
      throw new Error(`unexpected table ${table}`);
    });

    const gate = await getOnboardingSobStatus("user_1", { onboardingCompleted: false });
    expect(gate.status).toBe("needs_review");
    expect(gate.redirectTo).toBe("/onboarding/review");
  });

  it("gate sends a missing intake back to My Current Goal instead of Review", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return chainMaybeSingle(
          "preferred_name, identity_anchor_text, active_identity_version_id",
          [["clerk_user_id", MEMBER]],
          {
            data: {
              preferred_name: "Alex",
              identity_anchor_text: "I am becoming steadier.",
              active_identity_version_id: IDENTITY_VERSION,
            },
          }
        );
      }
      if (table === "user_identity_version") {
        return chainMaybeSingle(
          "id, clerk_user_id, identity_anchor_text, is_active, updated_at",
          [
            ["id", IDENTITY_VERSION],
            ["clerk_user_id", MEMBER],
          ],
          {
            data: {
              id: IDENTITY_VERSION,
              clerk_user_id: MEMBER,
              identity_anchor_text: "I am becoming steadier.",
              is_active: true,
              updated_at: "2026-12-18T12:00:00.123456+00:00",
            },
          }
        );
      }
      if (table === "v2_commitment") {
        return commitmentFrom(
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
        return chainMaybeSingle(
          "review_acknowledged_at, review_binding, selected_area_id, selected_template_id, intake_origin, use_mine_anyway, identity_version_id, clerk_user_id",
          [["commitment_id", COMMITMENT_ID]],
          { data: null }
        );
      }
      if (table === "goal_coherence_log") {
        return chainMaybeSingle(
          "commitment_id, clerk_user_id, identity_version_id",
          [["commitment_id", COMMITMENT_ID]],
          { data: null }
        );
      }
      throw new Error(`unexpected table ${table}`);
    });

    const gate = await getOnboardingSobStatus("user_1", { onboardingCompleted: false });
    expect(gate.status).toBe("needs_current_goal");
    expect(gate.redirectTo).toBe("/onboarding/commitment");
  });
});

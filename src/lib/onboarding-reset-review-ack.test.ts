import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("identity save invalidates or preserves review approval", () => {
  const identitySql = readFileSync(
    join(
      process.cwd(),
      "supabase/migrations/20261218130000_sob_save_onboarding_identity_and_review.sql"
    ),
    "utf8"
  );
  const resetModule = readFileSync(
    join(process.cwd(), "src/lib/onboarding-reset-review-ack.ts"),
    "utf8"
  );
  const identityRoute = readFileSync(
    join(process.cwd(), "src/app/api/onboarding/identity/route.ts"),
    "utf8"
  );

  it("no longer clears acknowledgment through a separate helper", () => {
    expect(resetModule).not.toContain("clearProposedCommitmentReviewAcknowledgment");
    expect(identityRoute).not.toContain("clearProposedCommitmentReviewAcknowledgment");
  });

  it("keeps approval on an identical identity retry", () => {
    expect(identitySql).toContain("IF NOT v_content_changed THEN");
    expect(identitySql).toContain(
      "RETURN QUERY SELECT 'ok'::text, v_identity.id, v_anchor, true, false;"
    );
  });

  it("clears acknowledgment and binding together after a real identity change", () => {
    expect(identitySql).toContain("IF v_content_changed AND v_intake_found THEN");
    expect(identitySql).toContain("review_acknowledged_at = NULL");
    expect(identitySql).toContain("review_binding = NULL");
  });

  it("does not replace people on a name-only or anchor-only edit", () => {
    expect(identitySql).toContain("v_people_changed := coalesce(array_length(v_changed_types, 1), 0) > 0");
    expect(identitySql).toContain("IF v_people_changed THEN");
    expect(identitySql).toContain("AND ip.relationship_type = ANY (v_changed_types)");
    expect(identitySql).toContain("IF v_locked_group IS DISTINCT FROM v_requested_group THEN");
  });

  it("preserves unseen people on an empty start and keeps unchanged siblings", () => {
    expect(identitySql).toContain("AND NOT v_identity_found");
    expect(identitySql).toContain("FROM jsonb_array_elements(v_expected_people) AS elem");
    expect(identitySql).toContain("WHERE elem->>'relationship_type' IN ('family_member', 'other')");
    expect(identitySql).toContain("v_changed_types := ARRAY[]::text[]");
    expect(identitySql).toContain("generate_series(1, greatest(requested.n - coalesce(kept.n, 0), 0))");
  });

  it("treats an empty-start no-replacement retry as no people change", () => {
    expect(identitySql).toContain("AND NOT v_identity_found");
    expect(identitySql).toContain("AND v_identity_found");
    expect(identitySql).toContain("AND p_replace_important_people IS FALSE");
    expect(identitySql).toContain("AND p_expected_version_id IS NULL");
    expect(identitySql).toContain("AND p_expected_identity_updated_at IS NULL");
    expect(identitySql).toContain("AND p_important_people IS NOT NULL");
    expect(identitySql).toContain("AND jsonb_array_length(p_important_people) = 0");
    expect(identitySql).toContain("AND p_expected_important_people IS NOT NULL");
    expect(identitySql).toContain("AND jsonb_array_length(p_expected_important_people) = 0");
    expect(identitySql).toContain("IF v_people_changed AND p_replace_important_people IS NOT TRUE THEN");
    expect(identitySql).toContain("IF NOT v_content_changed THEN");
    expect(identitySql).toContain("IF p_start_kind = 'empty' THEN");
    expect(identitySql).toContain("RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;");
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: vi.fn() },
}));

import {
  hashWidgetOwnershipProof,
  isCanonicalWidgetOwnershipProof,
  parseWidgetInstallationRequest,
} from "@/lib/widget-installations";

const PROOF = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
const NONCANONICAL_PROOF = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQB";
const GENERATION = "11111111-1111-4111-8111-111111111111";
const MIGRATION = readFileSync(
  join(process.cwd(), "supabase/migrations/20261222153000_widget_refresh_foundation.sql"),
  "utf8"
);
const INDEXES = readFileSync(
  join(process.cwd(), "supabase/migrations/20261222153100_widget_source_updated_at_indexes.sql"),
  "utf8"
);
const WRITER = readFileSync(
  join(process.cwd(), "supabase/migrations/20261215210000_v2_universal_goal_day_completion.sql"),
  "utf8"
);
const WIN_EDIT = readFileSync(
  join(process.cwd(), "supabase/migrations/20261206120000_v2_accomplishment_integrity.sql"),
  "utf8"
);

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    operation: "register",
    platform: "ios",
    installationId: "install-phone-1",
    ownershipProof: PROOF,
    expectedRevision: 0,
    authGeneration: GENERATION,
    providerToken: "aa".repeat(16),
    providerNamespace: "production",
    ...overrides,
  };
}

describe("widget installation request contract", () => {
  it("accepts a bounded register body and hashes the ownership proof", () => {
    const parsed = parseWidgetInstallationRequest(validBody());
    expect(parsed.ok).toBe(true);
    expect(isCanonicalWidgetOwnershipProof(PROOF)).toBe(true);
    expect(hashWidgetOwnershipProof(PROOF)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashWidgetOwnershipProof(PROOF)).not.toContain(PROOF);
  });

  it("rejects client-supplied member or session identity and unsupported fields", () => {
    expect(parseWidgetInstallationRequest(validBody({ clerkUserId: "user_other" })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ sessionId: "sess_other" })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ userId: "user_other" })).ok).toBe(false);
    expect(
      parseWidgetInstallationRequest({
        operation: "discover",
        platform: "ios",
        installationId: "install-phone-1",
        ownershipProof: PROOF,
        expectedRevision: 0,
      }).ok
    ).toBe(false);
  });

  it("rejects malformed, non-canonical, and wrongly sized ownership proofs", () => {
    expect(parseWidgetInstallationRequest(validBody({ ownershipProof: "short" })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ ownershipProof: NONCANONICAL_PROOF })).ok).toBe(
      false
    );
    expect(parseWidgetInstallationRequest(validBody({ ownershipProof: `${PROOF}=` })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ authGeneration: "not-a-uuid" })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ expectedRevision: -1 })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ providerToken: "x" })).ok).toBe(false);
  });

  it("accepts only platform-valid routing namespaces and rejects client endpoint selection", () => {
    expect(parseWidgetInstallationRequest(validBody({ providerNamespace: "sandbox" })).ok).toBe(true);
    expect(parseWidgetInstallationRequest(validBody({ providerNamespace: "production" })).ok).toBe(true);
    expect(parseWidgetInstallationRequest(validBody({ providerNamespace: undefined })).ok).toBe(false);
    expect(
      parseWidgetInstallationRequest(validBody({ platform: "android", providerToken: "fid-installation-1" })).ok
    ).toBe(true);
    expect(
      parseWidgetInstallationRequest(validBody({ platform: "android", providerNamespace: "sandbox" })).ok
    ).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ providerNamespace: "staging" })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ providerToken: "not-hex-token" })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ apnsTopic: "com.example" })).ok).toBe(false);
    expect(parseWidgetInstallationRequest(validBody({ endpoint: "https://example.invalid" })).ok).toBe(
      false
    );
  });

  it("accepts discover and unregister without register-only fields", () => {
    expect(
      parseWidgetInstallationRequest({
        operation: "discover",
        platform: "ios",
        installationId: "install-phone-1",
        ownershipProof: PROOF,
      }).ok
    ).toBe(true);
    expect(
      parseWidgetInstallationRequest({
        operation: "unregister",
        platform: "ios",
        installationId: "install-phone-1",
        ownershipProof: PROOF,
        expectedRevision: 1,
        authGeneration: GENERATION,
      }).ok
    ).toBe(true);
  });
});

describe("widget foundation migration contracts", () => {
  it("creates only the approved widget tables and keeps Goal Win writers unchanged", () => {
    expect(MIGRATION).toContain("CREATE TABLE public.widget_installations");
    expect(MIGRATION).toContain("CREATE TABLE public.widget_change_observations");
    expect(MIGRATION).toContain("CREATE TABLE public.widget_detector_state");
    expect(MIGRATION).toContain("CREATE TABLE public.widget_provider_cooldowns");
    expect(MIGRATION).not.toContain("CREATE OR REPLACE FUNCTION public.v2_set_goal_day_completion");
    expect(MIGRATION).not.toContain("CREATE OR REPLACE FUNCTION public.set_v2_win_updated_at");
    expect(MIGRATION).not.toContain("sms_audience");
    expect(WRITER).toContain("v2_set_goal_day_completion");
    expect(WIN_EDIT).toContain("v2_win");
  });

  it("uses compare-and-set registration, proof hashes, and token uniqueness", () => {
    expect(MIGRATION).toContain("p_expected_revision");
    expect(MIGRATION).toContain("ownership_proof_hash");
    expect(MIGRATION).toContain("widget_installations_active_provider_token");
    expect(MIGRATION).toContain("token_conflict");
    expect(MIGRATION).toContain("sms_account_deletion_member_blocked");
    expect(MIGRATION).toContain("widget_installations_member_binding");
    expect(MIGRATION).not.toContain("cleanup_after_id");
    expect(MIGRATION).not.toContain("IF NOT EXISTS");
  });

  it("keeps concurrent source indexes out of the transactional migration", () => {
    expect(MIGRATION).not.toContain("idx_v2_win_updated_at_id");
    expect(INDEXES).toContain("CREATE INDEX CONCURRENTLY idx_v2_win_updated_at_id");
    expect(INDEXES).toContain("CREATE INDEX CONCURRENTLY idx_v2_commitment_updated_at_id");
    expect(INDEXES).not.toContain("BEGIN;");
    const indexStatements = INDEXES.split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(indexStatements).not.toContain("IF NOT EXISTS");
    expect(INDEXES).not.toContain("v2_win_revision");
  });
});

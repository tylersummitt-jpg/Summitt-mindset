import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import { claimWidgetRefreshBatch } from "@/lib/widget-refresh-claims";

const MIGRATION = readFileSync(
  join(process.cwd(), "supabase/migrations/20261222153000_widget_refresh_foundation.sql"),
  "utf8"
);
const CLAIMS = readFileSync(join(process.cwd(), "src/lib/widget-refresh-claims.ts"), "utf8");

describe("widget refresh claim and outcome contracts", () => {
  it("derives due work from versions, claim timing, and deletion authority", () => {
    expect(MIGRATION).toContain("required_version > inst.accepted_version");
    expect(MIGRATION).toContain("required_version > inst.exhausted_version");
    expect(MIGRATION).toContain("sms_account_deletion_member_blocked");
    expect(MIGRATION).toContain("FOR UPDATE OF inst SKIP LOCKED");
    expect(MIGRATION).toContain("LIMIT v_limit");
    expect(MIGRATION).not.toContain("refresh_state");
  });

  it("applies outcomes only to the exact claim identity and never treats acceptance as device refresh", () => {
    expect(MIGRATION).toContain("v_row.claim_epoch IS DISTINCT FROM p_claim_epoch");
    expect(MIGRATION).toContain("v_row.registration_revision IS DISTINCT FROM p_registration_revision");
    expect(MIGRATION).toContain("v_row.token_generation IS DISTINCT FROM p_token_generation");
    expect(MIGRATION).toContain("accepted_version = GREATEST(accepted_version, p_claimed_version)");
    expect(MIGRATION).toContain("WHEN required_version > p_claimed_version THEN clock_timestamp()");
    expect(MIGRATION).toContain("registration_revision = registration_revision + 1");
    expect(CLAIMS).toContain("Provider acceptance is not proof that a phone refreshed");
  });

  it("associates retries with the claimed version and treats expiration as unknown", () => {
    expect(MIGRATION).toContain("WHEN claimed_version IS DISTINCT FROM required_version THEN 0");
    expect(MIGRATION).toContain("widget_begin_provider_attempt");
    expect(MIGRATION).toContain("widget_release_unused_claim");
    expect(MIGRATION).toContain("attempt_started_at IS NULL");
    expect(MIGRATION).toContain("already_started");
    expect(MIGRATION).toContain("expired_claim");
    expect(MIGRATION).toContain("p_known_unsubmitted");
    expect(MIGRATION).toContain("ELSE attempt_count + 1");
    expect(MIGRATION).toContain("attempt_count >= 6");
    expect(MIGRATION).toContain("interval '30 minutes'");
    expect(MIGRATION).toContain("expired_unknown");
    expect(MIGRATION).toContain("ELSE inst.next_attempt_at");
    expect(MIGRATION).toContain("WHEN v_rebind OR v_token_changed THEN clock_timestamp()");
    expect(MIGRATION).toContain("exhausted_version = p_claimed_version");
    expect(MIGRATION).toContain("last_provider_outcome = 'expired_unknown'");
  });
});

describe("widget refresh RPC deadline bounds", () => {
  it("J. does not start an RPC after the supplied deadline", async () => {
    rpcMock.mockReset();
    const result = await claimWidgetRefreshBatch({
      owner: "deadline-expired",
      wait: { deadlineMs: 10, nowMs: () => 10 },
    });
    expect(result).toEqual({ ok: false, reason: "unavailable" });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("K. returns a bounded failure when a deadline is supplied but abortSignal is unavailable", async () => {
    rpcMock.mockReset();
    rpcMock.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    const result = await claimWidgetRefreshBatch({
      owner: "abort-unavailable",
      wait: { deadlineMs: Date.now() + 5_000, nowMs: Date.now },
    });
    expect(result).toEqual({ ok: false, reason: "unavailable" });
    expect(Date.now() - started).toBeLessThan(500);
  });
});

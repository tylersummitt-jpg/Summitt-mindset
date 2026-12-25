import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import { runWidgetChangeDetectorTick } from "@/lib/widget-change-detector";

const MIGRATION = readFileSync(
  join(process.cwd(), "supabase/migrations/20261222153000_widget_refresh_foundation.sql"),
  "utf8"
);

describe("widget detector SQL contract", () => {
  it("uses inclusive overlap, first-page predicates, and fenced page transactions", () => {
    expect(MIGRATION).toContain("checkpoint_ts - interval '15 minutes'");
    expect(MIGRATION).toContain("w.updated_at >= v_state.scan_lower_ts");
    expect(MIGRATION).toContain("(w.updated_at, w.id) > (v_state.cursor_ts, v_state.cursor_id)");
    expect(MIGRATION).not.toContain("''::uuid");
    expect(MIGRATION).toContain("FOR UPDATE");
    expect(MIGRATION).toContain("clock_timestamp()");
    expect(MIGRATION).toContain("lease_epoch");
    expect(MIGRATION).toContain("ON CONFLICT (source, row_id, version_ts) DO NOTHING");
    expect(MIGRATION).toContain("version_ts < v_state.scan_upper_ts - interval '15 minutes'");
    expect(MIGRATION).toContain("checkpoint_ts = v_state.scan_upper_ts");
    expect(MIGRATION).toContain("RAISE EXCEPTION 'widget_detector_fenced'");
    const processPage = MIGRATION.slice(
      MIGRATION.indexOf("CREATE FUNCTION public.widget_detector_process_page"),
      MIGRATION.indexOf("CREATE FUNCTION public.widget_claim_refresh_batch")
    );
    expect(processPage).toContain("required_version = inst.required_version + 1");
    expect(processPage).not.toContain("attempt_count");
  });

  it("does not complete an unfinished scan from application code", () => {
    const helper = readFileSync(join(process.cwd(), "src/lib/widget-change-detector.ts"), "utf8");
    expect(helper).toContain("widget_detector_process_page");
    expect(helper).not.toContain("widget_detector_complete_scan");
    expect(helper).toContain("A finite 15-minute overlap is not a guarantee");
  });
});

describe("widget detector orchestration", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  it("gives both sources a processing opportunity and releases fenced leases", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "widget_detector_acquire") {
        return { data: { ok: true, leaseEpoch: 1 }, error: null };
      }
      if (name === "widget_detector_process_page") {
        return { data: { ok: true, scanComplete: true, pageCount: 0 }, error: null };
      }
      if (name === "widget_reconcile_deleted_installations") {
        return { data: { ok: true, removed: 0 }, error: null };
      }
      if (name === "widget_detector_release") {
        return { data: { ok: true }, error: null };
      }
      return { data: null, error: { code: "unexpected" } };
    });

    const result = await runWidgetChangeDetectorTick({
      owner: "detector-test",
      budgetMs: 40_000,
    });

    const sources = rpcMock.mock.calls
      .filter((call) => call[0] === "widget_detector_process_page")
      .map((call) => call[1].p_source);
    expect(sources).toContain("v2_win");
    expect(sources).toContain("v2_commitment");
    expect(result.completedSources).toEqual(["v2_win", "v2_commitment"]);
    expect(rpcMock.mock.calls.some((call) => call[0] === "widget_detector_release")).toBe(true);
  });

  it("gives the commitment source a first page before draining a win backlog", async () => {
    const winPages = { count: 0 };
    rpcMock.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "widget_detector_acquire") {
        return { data: { ok: true, leaseEpoch: 1 }, error: null };
      }
      if (name === "widget_detector_process_page") {
        if (args.p_source === "v2_win") {
          winPages.count += 1;
          return {
            data: { ok: true, scanComplete: winPages.count >= 3, pageCount: 200 },
            error: null,
          };
        }
        return { data: { ok: true, scanComplete: true, pageCount: 1 }, error: null };
      }
      if (name === "widget_reconcile_deleted_installations") {
        return { data: { ok: true, removed: 0 }, error: null };
      }
      if (name === "widget_detector_release") {
        return { data: { ok: true }, error: null };
      }
      return { data: null, error: { code: "unexpected" } };
    });

    await runWidgetChangeDetectorTick({
      owner: "detector-fairness",
      budgetMs: 40_000,
    });

    const sources = rpcMock.mock.calls
      .filter((call) => call[0] === "widget_detector_process_page")
      .map((call) => call[1].p_source);
    expect(sources[0]).toBe("v2_win");
    expect(sources[1]).toBe("v2_commitment");
    expect(sources.slice(2)).toContain("v2_win");
  });

  it("releases an acquired lease after a handled page failure", async () => {
    rpcMock.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "widget_detector_acquire") {
        return { data: { ok: true, leaseEpoch: 1 }, error: null };
      }
      if (name === "widget_detector_process_page" && args.p_source === "v2_win") {
        return { data: { ok: false, reason: "unavailable" }, error: null };
      }
      if (name === "widget_detector_process_page") {
        return { data: { ok: true, scanComplete: true, pageCount: 0 }, error: null };
      }
      if (name === "widget_reconcile_deleted_installations") {
        return { data: { ok: true, removed: 0 }, error: null };
      }
      if (name === "widget_detector_release") {
        return { data: { ok: true }, error: null };
      }
      return { data: null, error: { code: "unexpected" } };
    });

    await runWidgetChangeDetectorTick({
      owner: "detector-failure",
      budgetMs: 40_000,
    });

    const released = rpcMock.mock.calls
      .filter((call) => call[0] === "widget_detector_release")
      .map((call) => call[1].p_source);
    expect(released).toContain("v2_win");
    expect(released).toContain("v2_commitment");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const resumeMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/onboarding-finish-setup-resume", () => ({
  resumePendingFinishSetup: (...args: unknown[]) => resumeMock(...args),
}));

type Row = Record<string, unknown>;
type Filter = { op: "eq" | "is" | "gte" | "lte" | "in"; column: string; value: unknown };

const db = vi.hoisted(() => {
  const rows: Row[] = [];
  let failAfterClaim = false;
  let failList = false;

  function matches(row: Row, filters: Filter[]) {
    return filters.every((filter) => {
      const current = row[filter.column];
      if (filter.op === "eq" || filter.op === "is") return current === filter.value;
      if (filter.op === "in") return Array.isArray(filter.value) && filter.value.includes(current);
      if (typeof current !== "string" || typeof filter.value !== "string") return false;
      if (filter.op === "gte") return current >= filter.value;
      return current <= filter.value;
    });
  }

  function from(table: string) {
    if (table !== "sob_onboarding_finish_acceptance") {
      throw new Error(`unexpected table ${table}`);
    }
    const filters: Filter[] = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];
    let mode: "select" | "update" = "select";
    let patch: Row = {};
    let rangeFrom = 0;
    let rangeTo = Number.POSITIVE_INFINITY;
    const builder = {
      select() {
        return builder;
      },
      update(value: Row) {
        mode = "update";
        patch = value;
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push({ op: "eq", column, value });
        return builder;
      },
      is(column: string, value: unknown) {
        filters.push({ op: "is", column, value });
        return builder;
      },
      gte(column: string, value: unknown) {
        filters.push({ op: "gte", column, value });
        return builder;
      },
      lte(column: string, value: unknown) {
        filters.push({ op: "lte", column, value });
        return builder;
      },
      in(column: string, value: unknown[]) {
        filters.push({ op: "in", column, value });
        return builder;
      },
      order(column: string, options?: { ascending?: boolean }) {
        orders.push({ column, ascending: options?.ascending !== false });
        return builder;
      },
      range(fromIndex: number, toIndex: number) {
        rangeFrom = fromIndex;
        rangeTo = toIndex;
        return builder;
      },
      then(
        resolve: (value: { data: Row[] | null; error: unknown; status: number }) => unknown,
        reject?: (reason: unknown) => unknown,
      ) {
        if (failList && mode === "select" && filters.some((filter) => filter.column === "verified_at")) {
          return Promise.resolve({ data: null, error: { message: "unreadable" }, status: 500 }).then(resolve, reject);
        }
        const matched = rows.filter((row) => matches(row, filters));
        matched.sort((a, b) => {
          for (const order of orders) {
            const compared = String(a[order.column] ?? "").localeCompare(String(b[order.column] ?? ""));
            if (compared !== 0) return order.ascending ? compared : -compared;
          }
          return 0;
        });
        if (mode === "update") {
          for (const row of matched) Object.assign(row, patch);
          if (failAfterClaim && patch.last_recovery_outcome === "in_progress") {
            failAfterClaim = false;
            return Promise.reject(new Error("claim recorded then crashed")).then(resolve, reject);
          }
        }
        const page = Number.isFinite(rangeTo) ? matched.slice(rangeFrom, rangeTo + 1) : matched;
        return Promise.resolve({
          data: page.map((row) => ({ ...row })),
          error: null,
          status: 200,
        }).then(resolve, reject);
      },
    };
    return builder;
  }

  return {
    rows,
    from,
    get failAfterClaim() {
      return failAfterClaim;
    },
    set failAfterClaim(value: boolean) {
      failAfterClaim = value;
    },
    get failList() {
      return failList;
    },
    set failList(value: boolean) {
      failList = value;
    },
  };
});

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (table: string) => db.from(table),
  },
}));

import { runFinishSetupRecoveryPass } from "@/lib/onboarding-finish-setup-recovery.server";

const MEMBER = "user_recovery_1";
const OPERATION = "33333333-3333-4333-8333-333333333333";

function pending(overrides: Row = {}): Row {
  return {
    clerk_user_id: MEMBER,
    operation_id: OPERATION,
    operation_version: "sob-finish-v1",
    accepted_at: "2026-12-21T14:00:00.000Z",
    verified_at: null,
    last_recovery_outcome: null,
    last_recovery_at: null,
    ...overrides,
  };
}

describe("finish setup recovery pass", () => {
  beforeEach(() => {
    db.rows.length = 0;
    db.failAfterClaim = false;
    db.failList = false;
    resumeMock.mockReset();
    resumeMock.mockResolvedValue({ status: "verified_enrolled", operationId: OPERATION });
  });

  it("records an attempt before resume and keeps a crashed in_progress receipt discoverable later", async () => {
    db.rows.push(pending());
    db.failAfterClaim = true;
    await expect(
      runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") }),
    ).rejects.toThrow("claim recorded then crashed");
    expect(db.rows[0]?.last_recovery_outcome).toBe("in_progress");
    expect(resumeMock).not.toHaveBeenCalled();

    db.rows[0]!.last_recovery_at = "2026-12-21T14:20:00.000Z";
    const later = await runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") });
    expect(later.ok).toBe(true);
    expect(later.attempted).toBe(1);
    expect(resumeMock).toHaveBeenCalledTimes(1);
  });

  it("does not immediately reclaim a receipt already marked in_progress", async () => {
    db.rows.push(
      pending({
        last_recovery_outcome: "in_progress",
        last_recovery_at: "2026-12-21T14:50:00.000Z",
      }),
    );
    const result = await runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") });
    expect(result.attempted).toBe(0);
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it("stops the pass when the provider is unavailable", async () => {
    db.rows.push(pending());
    db.rows.push(
      pending({
        clerk_user_id: "user_recovery_2",
        operation_id: "44444444-4444-4444-8444-444444444444",
      }),
    );
    resumeMock.mockResolvedValue({ status: "hold", reason: "stripe_unavailable" });
    const result = await runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") });
    expect(result.stoppedForProvider).toBe(true);
    expect(result.attempted).toBe(1);
    expect(resumeMock).toHaveBeenCalledTimes(1);
    expect(db.rows[0]?.last_recovery_outcome).toBe("stripe_unavailable");
  });

  it("selects a later valid candidate after permanent holds and skips an unreadable row", async () => {
    for (let index = 0; index < 12; index += 1) {
      db.rows.push(
        pending({
          clerk_user_id: `user_hold_${index}`,
          operation_id: `33333333-3333-4333-8333-3333333333${String(index).padStart(2, "0")}`,
          accepted_at: `2026-12-21T13:${String(index).padStart(2, "0")}:00.000Z`,
          last_recovery_outcome: "consent_conflict",
          last_recovery_at: "2026-12-21T13:30:00.000Z",
        }),
      );
    }
    db.rows.push(
      pending({
        clerk_user_id: "user_bad",
        operation_id: "bad",
        accepted_at: "2026-12-21T13:00:00.000Z",
      }),
    );
    db.rows.push(
      pending({
        clerk_user_id: "user_valid",
        accepted_at: "2026-12-21T14:00:00.000Z",
      }),
    );
    const result = await runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") });
    expect(result.ok).toBe(true);
    expect(result.attempted).toBe(1);
    expect(result.skipped).toBeGreaterThan(0);
    expect(resumeMock).toHaveBeenCalledWith("user_valid", OPERATION);
    expect(db.rows.find((row) => row.clerk_user_id === "user_bad")?.last_recovery_outcome).toBeNull();
  });

  it("does not let unsupported receipt versions occupy the bounded eligible scan", async () => {
    for (let index = 0; index < 210; index += 1) {
      db.rows.push(
        pending({
          clerk_user_id: `user_corrupt_${String(index).padStart(3, "0")}`,
          operation_id: `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`,
          operation_version: "corrupt-v0",
          accepted_at: `2026-12-21T13:${String(index % 60).padStart(2, "0")}:00.000Z`,
        }),
      );
    }
    db.rows.push(
      pending({
        clerk_user_id: "user_valid",
        accepted_at: "2026-12-21T14:00:00.000Z",
      }),
    );
    const result = await runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") });
    expect(result.ok).toBe(true);
    expect(result.attempted).toBe(1);
    expect(resumeMock).toHaveBeenCalledWith("user_valid", OPERATION);
    expect(db.rows.find((row) => row.clerk_user_id === "user_corrupt_000")?.last_recovery_outcome).toBeNull();
    expect(db.rows.find((row) => row.clerk_user_id === "user_valid")?.last_recovery_outcome).toBe(
      "verified_enrolled",
    );
  });

  it("does not recover a failed acceptance that never created a receipt", async () => {
    const result = await runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") });
    expect(result.ok).toBe(true);
    expect(result.attempted).toBe(0);
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it("returns unavailable when the pending receipt query fails", async () => {
    db.failList = true;
    const result = await runFinishSetupRecoveryPass({ now: new Date("2026-12-21T15:00:00.000Z") });
    expect(result.ok).toBe(false);
    expect(resumeMock).not.toHaveBeenCalled();
  });
});

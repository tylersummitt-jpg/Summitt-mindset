import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import { runWidgetRefreshWorker } from "@/lib/widget-refresh-worker";

function claimRow(id: string, platform: "ios" | "android", namespace: string) {
  return {
    id,
    platform,
    providerNamespace: namespace,
    providerToken: platform === "ios" ? "aa".repeat(16) : `fid-${id}`,
    registrationRevision: 1,
    tokenGeneration: 1,
    claimedVersion: 1,
    claimEpoch: 1,
    attemptCount: 0,
    lastRegisteredAt: "2026-12-22T00:00:00.000Z",
  };
}

function rpcBuilder(
  run: (signal?: AbortSignal) => Promise<{ data: unknown; error: { code?: string } | null }>
) {
  let signal: AbortSignal | undefined;
  const builder = {
    abortSignal(next: AbortSignal) {
      signal = next;
      return builder;
    },
    then(
      onFulfilled?: (value: { data: unknown; error: { code?: string } | null }) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) {
      return Promise.resolve()
        .then(() => run(signal))
        .then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function baseRpc(
  overrides?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ) => unknown
) {
  rpcMock.mockImplementation((name: string, args: Record<string, unknown>) =>
    rpcBuilder(async (signal) => {
      const custom = overrides?.(name, args, signal);
      if (custom !== undefined) return (await custom) as { data: unknown; error: { code?: string } | null };
      if (name === "widget_detector_acquire") return { data: { ok: true, leaseEpoch: 1 }, error: null };
      if (name === "widget_detector_process_page") {
        return { data: { ok: true, scanComplete: true, pageCount: 0 }, error: null };
      }
      if (name === "widget_reconcile_deleted_installations") {
        return { data: { ok: true, removed: 0 }, error: null };
      }
      if (name === "widget_get_provider_cooldowns") {
        return {
          data: {
            ok: true,
            cooldowns: [
              { namespace: "apns_production", active: false },
              { namespace: "apns_sandbox", active: false },
              { namespace: "fcm", active: false },
            ],
          },
          error: null,
        };
      }
      if (name === "widget_claim_refresh_batch") {
        return { data: { ok: true, claims: [], handled: 0 }, error: null };
      }
      if (name === "widget_begin_provider_attempt") {
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_apply_provider_outcome") {
        return { data: { ok: true, applied: args.p_outcome }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      if (name === "widget_set_provider_cooldown") return { data: { ok: true }, error: null };
      if (name === "widget_detector_release") return { data: { ok: true }, error: null };
      return { data: { ok: true }, error: null };
    })
  );
}

const iosCreds = {
  environment: "production" as const,
  teamId: "TEAM",
  keyId: "KEY",
  privateKey: "unused",
};
const fcmCreds = {
  projectId: "demo",
  clientEmail: "svc@example.invalid",
  privateKey: "unused",
};

function readyDeps(extra: Record<string, unknown> = {}) {
  return {
    loadApns: (environment: "production" | "sandbox") => ({ ...iosCreds, environment }),
    loadFcm: () => fcmCreds,
    prepareApns: async () => ({ ok: true as const, jwt: "jwt", client: {} as never }),
    prepareFcm: async () => ({ ok: true as const, token: "oauth" }),
    sendApns: async () => ({
      status: 200,
      reason: null,
      invalidationTimestampMs: null,
      retryAfter: null,
      networkUnknown: false,
    }),
    sendFcm: async () => ({
      status: 200,
      errorCode: null,
      errorType: null,
      quotaScope: null,
      responseName: "projects/demo/messages/1",
      retryAfter: null,
      networkUnknown: false,
    }),
    ...extra,
  };
}

function emptyClaimBatch() {
  return { data: { ok: true, claims: [], handled: 0 }, error: null };
}

function takeQueuedClaims(
  queues: Map<string, Array<ReturnType<typeof claimRow>>>,
  args: Record<string, unknown>
) {
  const key = `${String(args.p_platform)}:${String(args.p_provider_namespace)}`;
  const queue = queues.get(key) ?? [];
  const limit = Math.max(0, Number(args.p_limit) || 0);
  const claims = queue.splice(0, Math.min(limit, queue.length));
  queues.set(key, queue);
  return { data: { ok: true, claims, handled: claims.length }, error: null };
}

describe("widget refresh worker orchestration", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  it("does not claim a cooling namespace and still offers the other lanes", async () => {
    const claimedLanes: string[] = [];
    baseRpc((name, args) => {
      if (name === "widget_get_provider_cooldowns") {
        return {
          data: {
            ok: true,
            cooldowns: [
              { namespace: "apns_production", active: true, cooldownUntil: "2099-01-01T00:00:00.000Z", reason: "temporary_failure" },
              { namespace: "apns_sandbox", active: false, cooldownUntil: null, reason: null },
              { namespace: "fcm", active: false, cooldownUntil: null, reason: null },
            ],
          },
          error: null,
        };
      }
      if (name === "widget_claim_refresh_batch") {
        claimedLanes.push(`${args.p_platform}:${args.p_provider_namespace}`);
        return { data: { ok: true, claims: [], handled: 0 }, error: null };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-cooldown",
      usefulDeadlineMs: 45_000,
      deps: readyDeps(),
    });

    expect(claimedLanes).not.toContain("ios:production");
    expect(claimedLanes).toContain("ios:sandbox");
    expect(claimedLanes).toContain("android:production");
  });

  it("releases unused claims when the send cutoff arrives before submission", async () => {
    let now = 0;
    const released: string[] = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-1", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        now = 40_000;
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_release_unused_claim") {
        released.push(String(args.p_installation_row_id));
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-deadline",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        sendApns: async () => {
          throw new Error("provider submission should not start after the send cutoff");
        },
      }),
    });

    expect(released).toEqual(["row-1"]);
    expect(result.submitted).toBe(0);
    expect(result.releasedUnused).toBe(1);
  });

  it("records unknown outcomes after a provider timeout and does not treat them as unused", async () => {
    const outcomes: string[] = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-timeout", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_apply_provider_outcome") {
        outcomes.push(String(args.p_outcome));
        return { data: { ok: true, applied: args.p_outcome }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        throw new Error("timeouts must not release unused claims");
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-timeout",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => ({
          status: null,
          reason: null,
          invalidationTimestampMs: null,
          retryAfter: null,
          networkUnknown: true,
        }),
      }),
    });

    expect(outcomes).toEqual(["unknown"]);
  });

  it("skips every provider lane when both providers lack credentials", async () => {
    const claimedLanes: string[] = [];
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        claimedLanes.push(`${args.p_platform}:${args.p_provider_namespace}`);
        return { data: { ok: true, claims: [], handled: 0 }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-missing-creds",
      usefulDeadlineMs: 45_000,
      deps: {
        loadApns: () => null,
        loadFcm: () => null,
      },
    });

    expect(claimedLanes).toEqual([]);
    expect(result.status).toBe("no_work");
  });

  it("does not let a detector backlog skip pending provider delivery", async () => {
    let winPages = 0;
    let claimed = false;
    baseRpc((name, args) => {
      if (name === "widget_detector_process_page") {
        if (args.p_source === "v2_win") {
          winPages += 1;
          return {
            data: { ok: true, scanComplete: winPages >= 3, pageCount: winPages >= 3 ? 0 : 200 },
            error: null,
          };
        }
        return { data: { ok: true, scanComplete: true, pageCount: 0 }, error: null };
      }
      if (name === "widget_claim_refresh_batch") {
        claimed = true;
        return { data: { ok: true, claims: [], handled: 0 }, error: null };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-fairness",
      usefulDeadlineMs: 45_000,
      deps: readyDeps(),
    });

    expect(winPages).toBeGreaterThan(0);
    expect(claimed).toBe(true);
  });

  it("A. continues delivery after a detector RPC outlasts its scheduling slice", async () => {
    let now = 0;
    let claimed = false;
    baseRpc((name) => {
      if (name === "widget_detector_process_page") {
        now = 9_000;
        return { data: { ok: true, scanComplete: true, pageCount: 1 }, error: null };
      }
      if (name === "widget_claim_refresh_batch") {
        claimed = true;
        return { data: { ok: true, claims: [], handled: 0 }, error: null };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-detector-overrun",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps(),
    });
    expect(claimed).toBe(true);
  });

  it("B. does not start an ordinary ten-second send after a slow begin", async () => {
    let now = 0;
    let sent = 0;
    const released: Array<Record<string, unknown>> = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-late-begin", "ios", "production")]],
      ["ios:sandbox", [claimRow("row-late-begin", "ios", "sandbox")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        now = 36_000;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-late-begin",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          sent += 1;
          throw new Error("must not submit with only one second remaining");
        },
      }),
    });

    expect(sent).toBe(0);
    expect(result.submitted).toBe(0);
    expect(released[0]?.p_known_unsubmitted).toBe(true);
  });

  it("C. slow OAuth acquisition does not cause a late provider submission", async () => {
    let now = 0;
    let sent = 0;
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["android:production", [claimRow("row-oauth", "android", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-slow-oauth",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadApns: () => null,
        prepareFcm: async () => {
          now = 38_000;
          return { ok: true as const, token: "late-oauth" };
        },
        sendFcm: async () => {
          sent += 1;
          return {
            status: 200,
            errorCode: null,
            errorType: null,
            quotaScope: null,
            responseName: "projects/demo/messages/1",
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(sent).toBe(0);
  });

  it("D. provider waiting ends before the outcome reserve", async () => {
    const deadlines: number[] = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-wait", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-wait-cutoff",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async (args: { deadlineMs?: number }) => {
          deadlines.push(args.deadlineMs ?? 0);
          return {
            status: 200,
            reason: null,
            invalidationTimestampMs: null,
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(deadlines[0]).toBeLessThanOrEqual(10_000);
  });

  it("E. a slow Apple lane does not starve FCM", async () => {
    let fcmSent = 0;
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("ios-1", "ios", "production")]],
      ["android:production", [claimRow("and-1", "android", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-cross-namespace",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        sendApns: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return {
            status: 200,
            reason: null,
            invalidationTimestampMs: null,
            retryAfter: null,
            networkUnknown: false,
          };
        },
        sendFcm: async () => {
          fcmSent += 1;
          return {
            status: 200,
            errorCode: null,
            errorType: null,
            quotaScope: null,
            responseName: "projects/demo/messages/1",
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(fcmSent).toBeGreaterThan(0);
  });

  it("F. both detector sources receive progress", async () => {
    const sources: string[] = [];
    const pages = new Map<string, number>();
    baseRpc((name, args) => {
      if (name === "widget_detector_process_page") {
        const source = String(args.p_source);
        sources.push(source);
        const count = (pages.get(source) ?? 0) + 1;
        pages.set(source, count);
        return {
          data: { ok: true, scanComplete: count >= 2, pageCount: count >= 2 ? 0 : 1 },
          error: null,
        };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-detector-fair",
      usefulDeadlineMs: 45_000,
      deps: readyDeps(),
    });

    expect(sources).toContain("v2_win");
    expect(sources).toContain("v2_commitment");
  });

  it("G. a recovery-only claim batch permits bounded continuation", async () => {
    let claims = 0;
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch" && args.p_platform === "android") {
        claims += 1;
        if (claims === 1) return { data: { ok: true, claims: [], handled: 4 }, error: null };
        if (claims === 2) {
          return { data: { ok: true, claims: [claimRow("after-recovery", "android", "production")], handled: 1 }, error: null };
        }
        return emptyClaimBatch();
      }
      if (name === "widget_claim_refresh_batch") return emptyClaimBatch();
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-recovery",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({ loadApns: () => null }),
    });

    expect(claims).toBeGreaterThan(1);
    expect(result.submitted).toBe(1);
  });

  it("H. continues a synthetic 2,500-installation workload across invocations", async () => {
    let remaining = 2500;
    let now = 0;
    const claimCounts: number[] = [];
    const runOnce = async () => {
      let claimedThisRun = 0;
      now = 0;
      baseRpc((name, args) => {
        if (name === "widget_claim_refresh_batch" && args.p_platform === "android") {
          const take = Math.min(Number(args.p_limit) || 0, remaining);
          remaining -= take;
          claimedThisRun += take;
          now += 400;
          return {
            data: {
              ok: true,
              handled: take,
              claims: Array.from({ length: take }, (_, index) =>
                claimRow(`and-${remaining + index}`, "android", "production")
              ),
            },
            error: null,
          };
        }
        return undefined;
      });
      await runWidgetRefreshWorker({
        owner: `worker-2500-${claimCounts.length}`,
        nowMs: () => now,
        usefulDeadlineMs: 45_000,
        deps: readyDeps({
          loadApns: () => null,
          sendFcm: async () => {
            now += 400;
            return {
              status: 200,
              errorCode: null,
              errorType: null,
              quotaScope: null,
              responseName: "projects/demo/messages/1",
              retryAfter: null,
              networkUnknown: false,
            };
          },
        }),
      });
      claimCounts.push(claimedThisRun);
    };

    await runOnce();
    const afterFirst = remaining;
    await runOnce();
    expect(claimCounts[0]).toBeGreaterThan(0);
    expect(claimCounts[0]).toBeLessThan(2500);
    expect(afterFirst).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(afterFirst);
  });

  it("O. known preparation failure consumes no installation attempt", async () => {
    let began = 0;
    const released: Array<Record<string, unknown>> = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("bad-token", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        began += 1;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-prep-fail",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        prepareApns: async () => ({ ok: false as const, reason: "invalid_token" as const }),
      }),
    });

    expect(began).toBe(0);
    expect(released[0]?.p_defer_retry).toBe(true);
  });

  it("P. known unused work after late begin preserves attempt accounting", async () => {
    let now = 0;
    const released: Array<Record<string, unknown>> = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("late-unused", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        now = 37_000;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-late-unused",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          throw new Error("must not submit after cutoff");
        },
      }),
    });

    expect(result.submitted).toBe(0);
    expect(released[0]?.p_known_unsubmitted).toBe(true);
  });

  it("W. isolates a provider transport exception from sibling tasks", async () => {
    let fcmSent = 0;
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("ios-throw", "ios", "production")]],
      ["android:production", [claimRow("and-ok", "android", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-isolate",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        sendApns: async () => {
          throw new Error("apns transport exploded");
        },
        sendFcm: async () => {
          fcmSent += 1;
          return {
            status: 200,
            errorCode: null,
            errorType: null,
            quotaScope: null,
            responseName: "projects/demo/messages/1",
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(fcmSent).toBeGreaterThan(0);
  });

  it("N1-A. begin returning with 1ms remaining does not submit or consume the attempt", async () => {
    let now = 0;
    let sent = 0;
    const released: Array<Record<string, unknown>> = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-1ms", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        now = 36_999;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-1ms-begin",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          sent += 1;
          throw new Error("must not submit with 1ms remaining");
        },
      }),
    });

    expect(sent).toBe(0);
    expect(result.submitted).toBe(0);
    expect(released[0]?.p_known_unsubmitted).toBe(true);
  });

  it("N1-B. begin returning with 1s remaining does not submit or consume the attempt", async () => {
    let now = 0;
    let sent = 0;
    const released: Array<Record<string, unknown>> = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-1s", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        now = 36_000;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-1s-begin",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          sent += 1;
          throw new Error("must not submit with 1s remaining");
        },
      }),
    });

    expect(sent).toBe(0);
    expect(result.submitted).toBe(0);
    expect(released[0]?.p_known_unsubmitted).toBe(true);
  });

  it("N1-C. begin returning with the full submission window still starts a ten-second send", async () => {
    const deadlines: number[] = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-full-window", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-full-window",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async (args: { deadlineMs?: number }) => {
          deadlines.push(args.deadlineMs ?? 0);
          return {
            status: 200,
            reason: null,
            invalidationTimestampMs: null,
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(result.submitted).toBe(1);
    expect(deadlines[0]).toBe(10_000);
  });

  it("N1-E. begin returning with 9.999 seconds remaining does not submit", async () => {
    let now = 0;
    let sent = 0;
    const released: Array<Record<string, unknown>> = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-9999", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        now = 27_001;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-9999-begin",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          sent += 1;
          throw new Error("must not submit with 9.999 seconds remaining");
        },
      }),
    });

    expect(sent).toBe(0);
    expect(result.submitted).toBe(0);
    expect(released[0]?.p_known_unsubmitted).toBe(true);
  });

  it("N1-F. begin returning with exactly 10 seconds remaining starts a ten-second send", async () => {
    let now = 0;
    const deadlines: number[] = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-10s", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        now = 27_000;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-10s-begin",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async (args: { deadlineMs?: number }) => {
          deadlines.push(args.deadlineMs ?? 0);
          return {
            status: 200,
            reason: null,
            invalidationTimestampMs: null,
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(result.submitted).toBe(1);
    expect(deadlines[0]).toBe(10_000);
  });

  it("N1-G. insufficient_submission_window releases known-unsubmitted work instead of recording unknown", async () => {
    let now = 0;
    let began = false;
    let postBeginReads = 0;
    let sent = 0;
    const outcomes: string[] = [];
    const released: Array<Record<string, unknown>> = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-window-race", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_begin_provider_attempt") {
        began = true;
        now = 27_000;
        return { data: { ok: true, attemptCount: 1 }, error: null };
      }
      if (name === "widget_apply_provider_outcome") {
        outcomes.push(String(args.p_outcome));
        return { data: { ok: true, applied: args.p_outcome }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-window-race",
      nowMs: () => {
        if (!began) return now;
        postBeginReads += 1;
        // After begin returns, the next clock read is the post-begin window check.
        return postBeginReads === 1 ? 27_000 : 27_001;
      },
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          sent += 1;
          throw new Error("must not submit after the window closes");
        },
      }),
    });

    expect(sent).toBe(0);
    expect(result.submitted).toBe(0);
    expect(outcomes).toEqual([]);
    expect(released[0]?.p_known_unsubmitted).toBe(true);
  });

  it("N1-D. known-unsubmitted release is requested after a late begin", async () => {
    let now = 0;
    const released: Array<Record<string, unknown>> = [];
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        if (args.p_platform === "ios" && args.p_provider_namespace === "production" && !released.length) {
          return {
            data: {
              ok: true,
              claims: [{ ...claimRow("row-history", "ios", "production"), attemptCount: 2, claimedVersion: 4 }],
              handled: 1,
            },
            error: null,
          };
        }
        return emptyClaimBatch();
      }
      if (name === "widget_begin_provider_attempt") {
        now = 36_500;
        return { data: { ok: true, attemptCount: 3 }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        released.push(args);
        return { data: { ok: true, applied: "unused_claim" }, error: null };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-history",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          throw new Error("must not submit after a late begin");
        },
      }),
    });

    expect(released[0]?.p_known_unsubmitted).toBe(true);
    expect(released[0]?.p_claimed_version).toBe(4);
  });

  it("N2-E. a slow APNs production claim does not prevent Firebase claim and submission", async () => {
    let fcmClaimed = false;
    let fcmSent = 0;
    baseRpc((name, args, signal) => {
      if (name === "widget_claim_refresh_batch") {
        if (args.p_platform === "ios" && args.p_provider_namespace === "production") {
          return new Promise((resolve) => {
            const timer = setTimeout(() => {
              resolve({
                data: { ok: true, claims: [claimRow("ios-slow", "ios", "production")], handled: 1 },
                error: null,
              });
            }, 20_000);
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve({ data: null, error: { code: "aborted" } });
            });
          });
        }
        if (args.p_platform === "android") {
          if (fcmClaimed) return emptyClaimBatch();
          fcmClaimed = true;
          return { data: { ok: true, claims: [claimRow("and-fast", "android", "production")], handled: 1 }, error: null };
        }
        return emptyClaimBatch();
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-slow-apns-claim",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        sendFcm: async () => {
          fcmSent += 1;
          return {
            status: 200,
            errorCode: null,
            errorType: null,
            quotaScope: null,
            responseName: "projects/demo/messages/1",
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(fcmClaimed).toBe(true);
    expect(fcmSent).toBeGreaterThan(0);
  }, 15_000);

  it("N2-F. global provider concurrency remains eight", async () => {
    let inflight = 0;
    let maxInflight = 0;
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      [
        "ios:production",
        Array.from({ length: 8 }, (_, index) => claimRow(`ios-production-${index}`, "ios", "production")),
      ],
      [
        "ios:sandbox",
        Array.from({ length: 8 }, (_, index) => claimRow(`ios-sandbox-${index}`, "ios", "sandbox")),
      ],
      [
        "android:production",
        Array.from({ length: 8 }, (_, index) => claimRow(`android-production-${index}`, "android", "production")),
      ],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        return takeQueuedClaims(queues, args);
      }
      return undefined;
    });

    const track = async () => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inflight -= 1;
    };

    await runWidgetRefreshWorker({
      owner: "worker-concurrency",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        sendApns: async () => {
          await track();
          return {
            status: 200,
            reason: null,
            invalidationTimestampMs: null,
            retryAfter: null,
            networkUnknown: false,
          };
        },
        sendFcm: async () => {
          await track();
          return {
            status: 200,
            errorCode: null,
            errorType: null,
            quotaScope: null,
            responseName: "projects/demo/messages/1",
            retryAfter: null,
            networkUnknown: false,
          };
        },
      }),
    });

    expect(maxInflight).toBeGreaterThan(0);
    expect(maxInflight).toBeLessThanOrEqual(8);
  });

  it("N2-G. a lone eligible namespace can use available capacity", async () => {
    const limits: number[] = [];
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch" && args.p_platform === "android") {
        limits.push(Number(args.p_limit) || 0);
        return { data: { ok: true, claims: [], handled: 0 }, error: null };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-lone-lane",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({ loadApns: () => null }),
    });

    expect(limits[0]).toBe(8);
  });

  it("N2-H. recovery-only claim batches remain bounded", async () => {
    let now = 0;
    let claims = 0;
    baseRpc((name) => {
      if (name === "widget_claim_refresh_batch") {
        claims += 1;
        now += 250;
        return { data: { ok: true, claims: [], handled: 4 }, error: null };
      }
      return undefined;
    });

    await runWidgetRefreshWorker({
      owner: "worker-recovery-bound",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps(),
    });

    expect(claims).toBeGreaterThan(0);
    expect(claims).toBeLessThan(200);
  });

  it("N2-I. the starting lane rotates across invocations", async () => {
    const firstLanes: string[] = [];
    const runAt = async (started: number) => {
      let seen = false;
      baseRpc((name, args) => {
        if (name === "widget_claim_refresh_batch" && !seen) {
          seen = true;
          firstLanes.push(`${args.p_platform}:${args.p_provider_namespace}`);
        }
        if (name === "widget_claim_refresh_batch") {
          return { data: { ok: true, claims: [], handled: 0 }, error: null };
        }
        return undefined;
      });
      await runWidgetRefreshWorker({
        owner: `worker-rotate-${started}`,
        nowMs: () => started,
        usefulDeadlineMs: 45_000,
        deps: readyDeps(),
      });
    };

    await runAt(0);
    await runAt(60_000);
    await runAt(120_000);
    expect(firstLanes).toEqual([
      "ios:production",
      "ios:sandbox",
      "android:production",
    ]);
  });

  it("adversarial: unsuccessful unused-claim release is not counted as released", async () => {
    let now = 0;
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-release-fail", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") {
        now = 40_000;
        return takeQueuedClaims(queues, args);
      }
      if (name === "widget_release_unused_claim") {
        return { data: { ok: false, reason: "fenced" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-release-fail",
      nowMs: () => now,
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        sendApns: async () => {
          throw new Error("must not submit after cutoff");
        },
      }),
    });

    expect(result.submitted).toBe(0);
    expect(result.releasedUnused).toBe(0);
    expect(result.status).toBe("partial");
  });

  it("adversarial: a failed outcome RPC marks the invocation degraded", async () => {
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-outcome-fail", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") return takeQueuedClaims(queues, args);
      if (name === "widget_apply_provider_outcome") {
        return { data: { ok: false, reason: "fenced" }, error: null };
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-outcome-fail",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({ loadFcm: () => null }),
    });

    expect(result.submitted).toBe(1);
    expect(result.outcomesRecorded).toBe(0);
    expect(result.status).toBe("degraded");
  });

  it("adversarial: a provider transport failure records unknown and does not release unused", async () => {
    const outcomes: string[] = [];
    const queues = new Map<string, Array<ReturnType<typeof claimRow>>>([
      ["ios:production", [claimRow("row-provider-fail", "ios", "production")]],
    ]);
    baseRpc((name, args) => {
      if (name === "widget_claim_refresh_batch") return takeQueuedClaims(queues, args);
      if (name === "widget_apply_provider_outcome") {
        outcomes.push(String(args.p_outcome));
        return { data: { ok: true, applied: args.p_outcome }, error: null };
      }
      if (name === "widget_release_unused_claim") {
        throw new Error("provider failures must not release unused claims");
      }
      return undefined;
    });

    const result = await runWidgetRefreshWorker({
      owner: "worker-provider-fail",
      usefulDeadlineMs: 45_000,
      deps: readyDeps({
        loadFcm: () => null,
        sendApns: async () => {
          throw new Error("apns transport exploded");
        },
      }),
    });

    expect(outcomes).toEqual(["unknown"]);
    expect(result.submitted).toBe(1);
    expect(result.releasedUnused).toBe(0);
  });

  it("adversarial: deadline exhaustion stops new submissions and a later invocation can continue", async () => {
    let now = 0;
    const remaining = ["row-a", "row-b"];
    const submittedIds: string[] = [];
    const runOnce = async (owner: string) => {
      now = 0;
      baseRpc((name, args) => {
        if (name === "widget_claim_refresh_batch" && args.p_platform === "ios" && args.p_provider_namespace === "production") {
          const next = remaining[0];
          if (!next) return emptyClaimBatch();
          remaining.shift();
          return { data: { ok: true, claims: [claimRow(next, "ios", "production")], handled: 1 }, error: null };
        }
        if (name === "widget_claim_refresh_batch") return emptyClaimBatch();
        return undefined;
      });
      return runWidgetRefreshWorker({
        owner,
        nowMs: () => now,
        usefulDeadlineMs: 45_000,
        deps: readyDeps({
          loadFcm: () => null,
          sendApns: async () => {
            submittedIds.push(submittedIds.length === 0 ? "row-a" : "row-b");
            now = 37_000;
            return {
              status: 200,
              reason: null,
              invalidationTimestampMs: null,
              retryAfter: null,
              networkUnknown: false,
            };
          },
        }),
      });
    };

    const first = await runOnce("worker-deadline-1");
    expect(first.submitted).toBe(1);
    const second = await runOnce("worker-deadline-2");
    expect(second.submitted).toBe(1);
    expect(submittedIds).toEqual(["row-a", "row-b"]);
  });
});

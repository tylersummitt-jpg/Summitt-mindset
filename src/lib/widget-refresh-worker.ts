/**
 * Combined widget refresh worker.
 * One absolute useful-work deadline covers detection, deletion cleanup,
 * provider delivery, and outcome recording.
 * Provider waiting finishes by the send cutoff. The outcome reserve is
 * separate. A provider submission starts only when the ordinary ten-second
 * request window still remains. Aborting an HTTP wait does not guarantee
 * PostgreSQL stopped. Provider acceptance is not proof that a phone refreshed.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import {
  acquireWidgetDetectorLease,
  processWidgetDetectorPage,
  reconcileDeletedWidgetInstallations,
  releaseWidgetDetectorLease,
  WIDGET_DETECTOR_SOURCES,
  type WidgetDetectorSource,
} from "@/lib/widget-change-detector";
import {
  sendApnsWidgetRefresh,
  prepareApnsSubmission,
  createApnsSessionOwner,
  apnsEnvironmentForNamespace,
  type ApnsSessionOwner,
} from "@/lib/widget-apns";
import { sendFcmWidgetRefresh, prepareFcmAccessToken } from "@/lib/widget-fcm";
import {
  loadApnsCredentials,
  loadFcmCredentials,
} from "@/lib/widget-provider-credentials";
import {
  classifyApnsResponse,
  classifyFcmResponse,
  missingCredentialOutcome,
  parseRetryAfterMs,
  type WidgetClassifiedOutcome,
} from "@/lib/widget-provider-outcomes";
import {
  applyWidgetProviderOutcome,
  beginWidgetProviderAttempt,
  claimWidgetRefreshBatch,
  cooldownNamespaceForClaim,
  getWidgetProviderCooldowns,
  releaseUnusedWidgetClaim,
  setWidgetProviderCooldown,
  type WidgetRefreshClaim,
} from "@/lib/widget-refresh-claims";

export const WIDGET_WORKER_MAX_DURATION_SECONDS = 60;
export const WIDGET_WORKER_USEFUL_DEADLINE_MS = 45_000;
export const WIDGET_WORKER_DETECTOR_BUDGET_MS = 8_000;
export const WIDGET_WORKER_DELETION_BUDGET_MS = 4_000;
export const WIDGET_WORKER_DELIVERY_RESERVE_MS = 25_000;
export const WIDGET_WORKER_OUTCOME_RESERVE_MS = 8_000;
export const WIDGET_WORKER_PROVIDER_CONCURRENCY = 8;
export const WIDGET_WORKER_PROVIDER_DEADLINE_MS = 10_000;
export const WIDGET_WORKER_CLAIM_ROUND_MS = 3_000;
export const WIDGET_WORKER_RECOVERY_CONTINUATION_LIMIT = 3;

export const WIDGET_DELIVERY_LANES = [
  { platform: "ios" as const, providerNamespace: "production", cooldown: "apns_production" as const },
  { platform: "ios" as const, providerNamespace: "sandbox", cooldown: "apns_sandbox" as const },
  { platform: "android" as const, providerNamespace: "production", cooldown: "fcm" as const },
];

export type WidgetWorkerStatus =
  | "ok"
  | "no_work"
  | "cooling"
  | "partial"
  | "degraded"
  | "fatal";

export type WidgetRefreshWorkerResult = {
  ok: boolean;
  status: WidgetWorkerStatus;
  owner: string;
  detectorPages: number;
  deletionRemoved: number;
  claimed: number;
  submitted: number;
  accepted: number;
  releasedUnused: number;
  outcomesRecorded: number;
  deadlineReached: boolean;
};

type PreparedIos = {
  platform: "ios";
  credentials: NonNullable<ReturnType<typeof loadApnsCredentials>>;
  jwt: string;
  client: import("node:http2").ClientHttp2Session;
};

type PreparedAndroid = {
  platform: "android";
  credentials: NonNullable<ReturnType<typeof loadFcmCredentials>>;
  accessToken: string;
};

type WorkerDeps = {
  nowMs: () => number;
  sendApns: typeof sendApnsWidgetRefresh;
  sendFcm: typeof sendFcmWidgetRefresh;
  prepareApns: typeof prepareApnsSubmission;
  prepareFcm: typeof prepareFcmAccessToken;
  loadApns: typeof loadApnsCredentials;
  loadFcm: typeof loadFcmCredentials;
};

const defaultDeps: WorkerDeps = {
  nowMs: Date.now,
  sendApns: sendApnsWidgetRefresh,
  sendFcm: sendFcmWidgetRefresh,
  prepareApns: prepareApnsSubmission,
  prepareFcm: prepareFcmAccessToken,
  loadApns: loadApnsCredentials,
  loadFcm: loadFcmCredentials,
};

function remaining(deadlineMs: number, nowMs: () => number): number {
  return deadlineMs - nowMs();
}

function waitUntil(deadlineMs: number, nowMs: () => number) {
  return { deadlineMs, nowMs };
}

async function runDetectorSlice(args: {
  owner: string;
  leases: Map<WidgetDetectorSource, number>;
  completed: Set<WidgetDetectorSource>;
  untilMs: number;
  nowMs: () => number;
  sourceOffset: { value: number };
}): Promise<number> {
  let pages = 0;
  const sources = WIDGET_DETECTOR_SOURCES.map(
    (_, index) => WIDGET_DETECTOR_SOURCES[(args.sourceOffset.value + index) % WIDGET_DETECTOR_SOURCES.length]
  );

  for (const source of sources) {
    if (args.nowMs() >= args.untilMs) break;
    if (!args.leases.has(source)) {
      const acquired = await acquireWidgetDetectorLease(
        source,
        args.owner,
        waitUntil(args.untilMs, args.nowMs)
      );
      if (acquired.ok) args.leases.set(source, acquired.leaseEpoch);
    }
  }

  let progressed = true;
  while (progressed && args.nowMs() < args.untilMs) {
    progressed = false;
    const unfinished = sources.filter(
      (source) => !args.completed.has(source) && args.leases.has(source)
    );
    if (unfinished.length === 0) break;
    const sliceRemaining = remaining(args.untilMs, args.nowMs);
    const share = Math.max(1, Math.floor(sliceRemaining / unfinished.length));

    for (const source of unfinished) {
      if (args.nowMs() >= args.untilMs) break;
      const leaseEpoch = args.leases.get(source);
      if (leaseEpoch == null) continue;
      const sourceUntil = Math.min(args.untilMs, args.nowMs() + share);
      const page = await processWidgetDetectorPage({
        source,
        owner: args.owner,
        leaseEpoch,
        wait: waitUntil(sourceUntil, args.nowMs),
      });
      if (!page.ok) continue;
      pages += 1;
      progressed = true;
      if (page.scanComplete) args.completed.add(source);
    }
  }
  args.sourceOffset.value = (args.sourceOffset.value + 1) % WIDGET_DETECTOR_SOURCES.length;
  return pages;
}

async function mapPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      try {
        await worker(current);
      } catch {
        // Independent provider tasks must not abandon sibling work.
      }
    }
  });
  await Promise.all(runners);
}

async function prepareClaim(args: {
  claim: WidgetRefreshClaim;
  deps: WorkerDeps;
  sessions: ApnsSessionOwner;
  deadlineMs: number;
}): Promise<
  | { ok: true; prepared: PreparedIos | PreparedAndroid }
  | { ok: false; kind: "invalid_token" | "configuration" | "deadline" }
> {
  if (args.deps.nowMs() >= args.deadlineMs) return { ok: false, kind: "deadline" };

  if (args.claim.platform === "ios") {
    const environment = apnsEnvironmentForNamespace(args.claim.providerNamespace);
    const credentials = environment ? args.deps.loadApns(environment) : null;
    if (!credentials) return { ok: false, kind: "configuration" };
    const prepared = await args.deps.prepareApns({
      credentials,
      deviceToken: args.claim.providerToken,
      deadlineMs: args.deadlineMs,
      sessions: args.sessions,
      nowMs: args.deps.nowMs,
    });
    if (!prepared.ok) {
      if (prepared.reason === "invalid_token") return { ok: false, kind: "invalid_token" };
      if (prepared.reason === "deadline") return { ok: false, kind: "deadline" };
      return { ok: false, kind: "configuration" };
    }
    return {
      ok: true,
      prepared: { platform: "ios", credentials, jwt: prepared.jwt, client: prepared.client },
    };
  }

  const credentials = args.deps.loadFcm();
  if (!credentials) return { ok: false, kind: "configuration" };
  if (!args.claim.providerToken) return { ok: false, kind: "invalid_token" };
  const prepared = await args.deps.prepareFcm({
    credentials,
    deadlineMs: args.deadlineMs,
    nowMs: args.deps.nowMs,
  });
  if (!prepared.ok) {
    if (prepared.reason === "deadline") return { ok: false, kind: "deadline" };
    return { ok: false, kind: "configuration" };
  }
  return {
    ok: true,
    prepared: { platform: "android", credentials, accessToken: prepared.token },
  };
}

async function submitPrepared(args: {
  claim: WidgetRefreshClaim;
  prepared: PreparedIos | PreparedAndroid;
  deps: WorkerDeps;
  deadlineMs: number;
}): Promise<WidgetClassifiedOutcome> {
  const remainingMs = args.deadlineMs - args.deps.nowMs();
  if (remainingMs < WIDGET_WORKER_PROVIDER_DEADLINE_MS) {
    throw new Error("insufficient_submission_window");
  }
  const requestDeadline = WIDGET_WORKER_PROVIDER_DEADLINE_MS;

  if (args.prepared.platform === "ios") {
    const result = await args.deps.sendApns({
      credentials: args.prepared.credentials,
      deviceToken: args.claim.providerToken,
      deadlineMs: requestDeadline,
      jwt: args.prepared.jwt,
      client: args.prepared.client,
    });
    return classifyApnsResponse({
      status: result.status,
      reason: result.reason,
      invalidationTimestampMs: result.invalidationTimestampMs,
      lastRegisteredAt: args.claim.lastRegisteredAt,
      retryAfterMs: parseRetryAfterMs(result.retryAfter, args.deps.nowMs()),
      networkUnknown: result.networkUnknown,
    });
  }

  const result = await args.deps.sendFcm({
    credentials: args.prepared.credentials,
    fid: args.claim.providerToken,
    deadlineMs: requestDeadline,
    accessToken: args.prepared.accessToken,
  });
  return classifyFcmResponse({
    status: result.status,
    errorCode: result.errorCode,
    errorType: result.errorType,
    quotaScope: result.quotaScope,
    responseName: result.responseName,
    retryAfterMs: parseRetryAfterMs(result.retryAfter, args.deps.nowMs()),
    networkUnknown: result.networkUnknown,
  });
}

export async function runWidgetRefreshWorker(args?: {
  owner?: string;
  nowMs?: () => number;
  usefulDeadlineMs?: number;
  deps?: Partial<WorkerDeps>;
}): Promise<WidgetRefreshWorkerResult> {
  const deps: WorkerDeps = { ...defaultDeps, ...args?.deps, nowMs: args?.nowMs ?? args?.deps?.nowMs ?? Date.now };
  const owner = args?.owner?.trim() || `widget-refresh:${randomUUID()}`;
  const started = deps.nowMs();
  const usefulDeadline = started + (args?.usefulDeadlineMs ?? WIDGET_WORKER_USEFUL_DEADLINE_MS);
  const sendCutoff = usefulDeadline - WIDGET_WORKER_OUTCOME_RESERVE_MS;
  const submitFloor = sendCutoff - WIDGET_WORKER_PROVIDER_DEADLINE_MS;
  const hasSubmissionWindow = () => remaining(sendCutoff, deps.nowMs) >= WIDGET_WORKER_PROVIDER_DEADLINE_MS;
  const leases = new Map<WidgetDetectorSource, number>();
  const completed = new Set<WidgetDetectorSource>();
  const unusedClaims: Array<{ claim: WidgetRefreshClaim; knownUnsubmitted: boolean; deferRetry: boolean }> = [];
  const sessions = createApnsSessionOwner();
  const sourceOffset = { value: 0 };

  let detectorPages = 0;
  let deletionRemoved = 0;
  let claimed = 0;
  let submitted = 0;
  let accepted = 0;
  let releasedUnused = 0;
  let outcomesRecorded = 0;
  let degraded = false;
  let coolingOnly = false;
  let fatal = false;

  const summary = (status: WidgetWorkerStatus): WidgetRefreshWorkerResult => ({
    ok: status !== "fatal" && status !== "degraded",
    status,
    owner,
    detectorPages,
    deletionRemoved,
    claimed,
    submitted,
    accepted,
    releasedUnused,
    outcomesRecorded,
    deadlineReached: deps.nowMs() >= usefulDeadline,
  });

  try {
    detectorPages += await runDetectorSlice({
      owner,
      leases,
      completed,
      untilMs: Math.min(started + WIDGET_WORKER_DETECTOR_BUDGET_MS, sendCutoff),
      nowMs: deps.nowMs,
      sourceOffset,
    });

    const deletionUntil = Math.min(
      deps.nowMs() + WIDGET_WORKER_DELETION_BUDGET_MS,
      sendCutoff
    );
    if (deps.nowMs() < deletionUntil) {
      const cleanup = await reconcileDeletedWidgetInstallations({
        limit: 50,
        wait: waitUntil(deletionUntil, deps.nowMs),
      });
      if (cleanup.ok) deletionRemoved = cleanup.removed;
      else degraded = true;
    }

    let laneIndex = Math.floor(started / 60_000) % WIDGET_DELIVERY_LANES.length;
    while (hasSubmissionWindow()) {
      const cooldowns = await getWidgetProviderCooldowns(waitUntil(submitFloor, deps.nowMs));
      if (!cooldowns.ok) degraded = true;
      const active = new Set(
        cooldowns.ok ? cooldowns.cooldowns.filter((row) => row.active).map((row) => row.namespace) : []
      );

      const eligible = [];
      for (let offset = 0; offset < WIDGET_DELIVERY_LANES.length; offset += 1) {
        const lane = WIDGET_DELIVERY_LANES[(laneIndex + offset) % WIDGET_DELIVERY_LANES.length];
        if (cooldowns.ok && active.has(lane.cooldown)) continue;
        if (lane.platform === "ios") {
          const environment = apnsEnvironmentForNamespace(lane.providerNamespace);
          if (!environment || !deps.loadApns(environment)) continue;
        } else if (!deps.loadFcm()) {
          continue;
        }
        eligible.push(lane);
      }

      if (eligible.length === 0) {
        coolingOnly = cooldowns.ok && active.size > 0;
        break;
      }

      if (!hasSubmissionWindow()) break;

      const claimRoundUntil = Math.min(
        deps.nowMs() + WIDGET_WORKER_CLAIM_ROUND_MS,
        submitFloor
      );
      if (deps.nowMs() >= claimRoundUntil) break;

      const share = Math.max(1, Math.floor(WIDGET_WORKER_PROVIDER_CONCURRENCY / eligible.length));
      let slots = WIDGET_WORKER_PROVIDER_CONCURRENCY;
      const laneTakes = eligible.map(() => {
        const take = Math.min(share, slots);
        slots -= take;
        return take;
      });
      const ready: WidgetRefreshClaim[] = [];
      let recoveryProgress = 0;
      let claimedThisRound = 0;

      const laneResults = await Promise.all(
        eligible.map(async (lane, laneOffset) => {
          const take = laneTakes[laneOffset] ?? 0;
          const laneReady: WidgetRefreshClaim[] = [];
          let laneRecovery = 0;
          let laneClaimed = 0;
          let recovered = 0;
          while (
            recovered <= WIDGET_WORKER_RECOVERY_CONTINUATION_LIMIT &&
            take > 0 &&
            deps.nowMs() < claimRoundUntil &&
            hasSubmissionWindow()
          ) {
            const batch = await claimWidgetRefreshBatch({
              owner,
              limit: take,
              platform: lane.platform,
              providerNamespace: lane.providerNamespace,
              wait: waitUntil(claimRoundUntil, deps.nowMs),
            });
            if (!batch.ok) {
              return { ok: false as const, laneReady, laneRecovery, laneClaimed };
            }
            if (batch.claims.length === 0) {
              if (batch.handled > 0) {
                laneRecovery += batch.handled;
                recovered += 1;
                continue;
              }
              break;
            }
            laneClaimed += batch.claims.length;
            for (const claim of batch.claims) {
              if (!hasSubmissionWindow()) {
                unusedClaims.push({ claim, knownUnsubmitted: false, deferRetry: false });
                continue;
              }
              laneReady.push(claim);
            }
            break;
          }
          return { ok: true as const, laneReady, laneRecovery, laneClaimed };
        })
      );

      for (const laneResult of laneResults) {
        if (!laneResult.ok) degraded = true;
        recoveryProgress += laneResult.laneRecovery;
        claimedThisRound += laneResult.laneClaimed;
        claimed += laneResult.laneClaimed;
        ready.push(...laneResult.laneReady);
      }

      await mapPool(ready, WIDGET_WORKER_PROVIDER_CONCURRENCY, async (claim) => {
        if (!hasSubmissionWindow()) {
          unusedClaims.push({ claim, knownUnsubmitted: false, deferRetry: false });
          return;
        }

        let prepared;
        try {
          prepared = await prepareClaim({
            claim,
            deps,
            sessions,
            deadlineMs: submitFloor,
          });
        } catch {
          unusedClaims.push({ claim, knownUnsubmitted: false, deferRetry: true });
          const namespace = cooldownNamespaceForClaim(claim);
          if (namespace) {
            await setWidgetProviderCooldown({
              namespace,
              cooldownUntil: new Date(deps.nowMs() + 15 * 60 * 1000),
              reason: "configuration_failure",
              wait: waitUntil(usefulDeadline, deps.nowMs),
            });
          }
          return;
        }

        if (!hasSubmissionWindow()) {
          unusedClaims.push({ claim, knownUnsubmitted: false, deferRetry: false });
          return;
        }

        if (!prepared.ok) {
          if (prepared.kind === "configuration") {
            const outcome = missingCredentialOutcome();
            const namespace = cooldownNamespaceForClaim(claim);
            if (namespace && outcome.namespaceCooldownMs && outcome.namespaceCooldownReason) {
              await setWidgetProviderCooldown({
                namespace,
                cooldownUntil: new Date(deps.nowMs() + outcome.namespaceCooldownMs),
                reason: outcome.namespaceCooldownReason,
                wait: waitUntil(usefulDeadline, deps.nowMs),
              });
            }
          }
          unusedClaims.push({
            claim,
            knownUnsubmitted: false,
            deferRetry: prepared.kind === "invalid_token",
          });
          return;
        }

        if (!hasSubmissionWindow()) {
          unusedClaims.push({ claim, knownUnsubmitted: false, deferRetry: false });
          return;
        }

        const begun = await beginWidgetProviderAttempt({
          claim,
          owner,
          wait: waitUntil(submitFloor, deps.nowMs),
        });
        if (!begun.ok) {
          unusedClaims.push({ claim, knownUnsubmitted: false, deferRetry: false });
          return;
        }

        if (!hasSubmissionWindow()) {
          unusedClaims.push({ claim, knownUnsubmitted: true, deferRetry: false });
          return;
        }

        submitted += 1;
        let classified: WidgetClassifiedOutcome;
        try {
          classified = await submitPrepared({
            claim: { ...claim, attemptCount: begun.attemptCount },
            prepared: prepared.prepared,
            deps,
            deadlineMs: sendCutoff,
          });
        } catch (error) {
          if (error instanceof Error && error.message === "insufficient_submission_window") {
            submitted -= 1;
            unusedClaims.push({ claim, knownUnsubmitted: true, deferRetry: false });
            return;
          }
          classified = {
            outcome: "unknown",
            classification: "unknown",
            retireToken: false,
            namespaceCooldownMs: null,
            namespaceCooldownReason: null,
          };
        }

        if (classified.namespaceCooldownMs && classified.namespaceCooldownReason) {
          const namespace = cooldownNamespaceForClaim(claim);
          if (namespace) {
            await setWidgetProviderCooldown({
              namespace,
              cooldownUntil: new Date(deps.nowMs() + classified.namespaceCooldownMs),
              reason: classified.namespaceCooldownReason,
              wait: waitUntil(usefulDeadline, deps.nowMs),
            });
          }
        }

        const applied = await applyWidgetProviderOutcome({
          claim,
          owner,
          outcome: classified.retireToken ? "invalid_token" : classified.outcome,
          classification: classified.classification,
          wait: waitUntil(usefulDeadline, deps.nowMs),
        });
        if (applied.ok) {
          outcomesRecorded += 1;
          if (classified.outcome === "accepted") accepted += 1;
        } else {
          degraded = true;
        }
      });

      laneIndex = (laneIndex + 1) % WIDGET_DELIVERY_LANES.length;
      if (claimedThisRound === 0 && recoveryProgress === 0) break;
    }

    if (deps.nowMs() < sendCutoff) {
      detectorPages += await runDetectorSlice({
        owner,
        leases,
        completed,
        untilMs: sendCutoff,
        nowMs: deps.nowMs,
        sourceOffset,
      });
    }
  } catch {
    fatal = true;
  } finally {
    for (const item of unusedClaims) {
      if (deps.nowMs() >= usefulDeadline) break;
      const released = await releaseUnusedWidgetClaim({
        claim: item.claim,
        owner,
        knownUnsubmitted: item.knownUnsubmitted,
        deferRetry: item.deferRetry,
        wait: waitUntil(usefulDeadline, deps.nowMs),
      });
      if (released.ok) releasedUnused += 1;
    }
    for (const [source, leaseEpoch] of leases) {
      if (deps.nowMs() >= usefulDeadline) break;
      await releaseWidgetDetectorLease({
        source,
        owner,
        leaseEpoch,
        wait: waitUntil(usefulDeadline, deps.nowMs),
      });
    }
    sessions.close();
  }

  if (fatal) return summary("fatal");
  if (degraded) return summary("degraded");
  if (deps.nowMs() >= sendCutoff && (claimed > submitted || unusedClaims.length > releasedUnused)) {
    return summary("partial");
  }
  if (coolingOnly && claimed === 0) return summary("cooling");
  if (claimed === 0 && submitted === 0) return summary("no_work");
  return summary("ok");
}

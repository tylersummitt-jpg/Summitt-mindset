/**
 * Durable widget refresh claim and outcome primitives.
 * Provider network calls happen after a claim transaction commits.
 * Provider acceptance is not proof that a phone refreshed.
 * Attempt counts increment only when a provider submission is authorized.
 * A supplied deadline requires abortSignal; an unbounded wait is not used.
 * Aborting an HTTP wait does not guarantee PostgreSQL stopped executing.
 */

import "server-only";

import { supabaseServer } from "@/lib/supabase-server";

export const WIDGET_REFRESH_CLAIM_BATCH = 50;
export const WIDGET_REFRESH_MAX_ATTEMPTS = 6;
export const WIDGET_REFRESH_BACKOFF_CAP_MINUTES = 30;

export type WidgetRefreshClaim = {
  id: string;
  platform: "ios" | "android";
  providerNamespace: string;
  providerToken: string;
  registrationRevision: number;
  tokenGeneration: number;
  claimedVersion: number;
  claimEpoch: number;
  attemptCount: number;
  lastRegisteredAt: string | null;
};

export type WidgetProviderOutcome = "accepted" | "retryable_failure" | "invalid_token" | "unknown";

export type WidgetProviderClassification =
  | "accepted"
  | "invalid_token"
  | "retryable_failure"
  | "rate_limited"
  | "configuration_failure"
  | "payload_failure"
  | "unknown"
  | "no_attempt";

export type WidgetCooldownNamespace = "apns_production" | "apns_sandbox" | "fcm";

export type WidgetRpcWait = {
  deadlineMs?: number;
  nowMs?: () => number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function presentClaim(value: unknown): WidgetRefreshClaim | null {
  const row = asRecord(value);
  if (!row) return null;
  if (row.platform !== "ios" && row.platform !== "android") return null;
  if (typeof row.id !== "string" || typeof row.providerToken !== "string") return null;
  if (typeof row.providerNamespace !== "string") return null;
  if (
    typeof row.registrationRevision !== "number" ||
    typeof row.tokenGeneration !== "number" ||
    typeof row.claimedVersion !== "number" ||
    typeof row.claimEpoch !== "number" ||
    typeof row.attemptCount !== "number"
  ) {
    return null;
  }
  return {
    id: row.id,
    platform: row.platform,
    providerNamespace: row.providerNamespace,
    providerToken: row.providerToken,
    registrationRevision: row.registrationRevision,
    tokenGeneration: row.tokenGeneration,
    claimedVersion: row.claimedVersion,
    claimEpoch: row.claimEpoch,
    attemptCount: row.attemptCount,
    lastRegisteredAt: typeof row.lastRegisteredAt === "string" ? row.lastRegisteredAt : null,
  };
}

async function rpc(
  name: string,
  args: Record<string, unknown>,
  wait?: WidgetRpcWait
): Promise<Record<string, unknown> | null> {
  const nowMs = wait?.nowMs ?? Date.now;
  if (wait?.deadlineMs != null && nowMs() >= wait.deadlineMs) {
    return null;
  }

  const builder: {
    abortSignal?: (signal: AbortSignal) => unknown;
  } & PromiseLike<{ data: unknown; error: { code?: string } | null }> = supabaseServer.rpc(
    name,
    args
  ) as never;

  if (wait?.deadlineMs != null) {
    if (typeof builder.abortSignal !== "function") {
      console.error("[widget-refresh-claims] database_failure", {
        operation: name,
        code: "deadline_abort_unavailable",
      });
      return null;
    }
    const remaining = Math.max(1, Math.floor(wait.deadlineMs - nowMs()));
    const bounded = builder.abortSignal(AbortSignal.timeout(remaining)) as typeof builder;
    const { data, error } = await bounded;
    if (error) {
      console.error("[widget-refresh-claims] database_failure", {
        operation: name,
        code: error.code ?? "unknown",
      });
      return null;
    }
    return asRecord(data);
  }

  const { data, error } = await builder;
  if (error) {
    console.error("[widget-refresh-claims] database_failure", {
      operation: name,
      code: error.code ?? "unknown",
    });
    return null;
  }
  return asRecord(data);
}

export async function claimWidgetRefreshBatch(args: {
  owner: string;
  limit?: number;
  platform?: "ios" | "android";
  providerNamespace?: string;
  wait?: WidgetRpcWait;
}): Promise<
  | { ok: true; claims: WidgetRefreshClaim[]; handled: number }
  | { ok: false; reason: string }
> {
  const data = await rpc(
    "widget_claim_refresh_batch",
    {
      p_claim_owner: args.owner,
      p_limit: args.limit ?? WIDGET_REFRESH_CLAIM_BATCH,
      p_platform: args.platform ?? null,
      p_provider_namespace: args.providerNamespace ?? null,
    },
    args.wait
  );
  if (!data || data.ok !== true || !Array.isArray(data.claims)) {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  const claims: WidgetRefreshClaim[] = [];
  for (const item of data.claims) {
    const claim = presentClaim(item);
    if (!claim) return { ok: false, reason: "unavailable" };
    claims.push(claim);
  }
  return {
    ok: true,
    claims,
    handled: typeof data.handled === "number" ? data.handled : claims.length,
  };
}

function claimFenceArgs(claim: WidgetRefreshClaim, owner: string): Record<string, unknown> {
  return {
    p_installation_row_id: claim.id,
    p_claim_owner: owner,
    p_claim_epoch: claim.claimEpoch,
    p_registration_revision: claim.registrationRevision,
    p_token_generation: claim.tokenGeneration,
    p_claimed_version: claim.claimedVersion,
  };
}

export async function beginWidgetProviderAttempt(args: {
  claim: WidgetRefreshClaim;
  owner: string;
  wait?: WidgetRpcWait;
}): Promise<{ ok: true; attemptCount: number } | { ok: false; reason: string }> {
  const data = await rpc("widget_begin_provider_attempt", claimFenceArgs(args.claim, args.owner), args.wait);
  if (!data || data.ok !== true || typeof data.attemptCount !== "number") {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  if (data.alreadyStarted === true) {
    return { ok: false, reason: "already_started" };
  }
  return { ok: true, attemptCount: data.attemptCount };
}

export async function releaseUnusedWidgetClaim(args: {
  claim: WidgetRefreshClaim;
  owner: string;
  knownUnsubmitted?: boolean;
  deferRetry?: boolean;
  wait?: WidgetRpcWait;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const data = await rpc(
    "widget_release_unused_claim",
    {
      ...claimFenceArgs(args.claim, args.owner),
      p_known_unsubmitted: args.knownUnsubmitted === true,
      p_defer_retry: args.deferRetry === true,
    },
    args.wait
  );
  if (!data || data.ok !== true) {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  return { ok: true };
}

export async function applyWidgetProviderOutcome(args: {
  claim: WidgetRefreshClaim;
  owner: string;
  outcome: WidgetProviderOutcome;
  classification?: WidgetProviderClassification;
  wait?: WidgetRpcWait;
}): Promise<{ ok: true; applied: string } | { ok: false; reason: string }> {
  const data = await rpc(
    "widget_apply_provider_outcome",
    {
      ...claimFenceArgs(args.claim, args.owner),
      p_outcome: args.outcome,
      p_classification: args.classification ?? args.outcome,
    },
    args.wait
  );
  if (!data || data.ok !== true || typeof data.applied !== "string") {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  return { ok: true, applied: data.applied };
}

export async function getWidgetProviderCooldowns(wait?: WidgetRpcWait): Promise<
  | {
      ok: true;
      cooldowns: Array<{
        namespace: WidgetCooldownNamespace;
        active: boolean;
        cooldownUntil: string | null;
        reason: string | null;
      }>;
    }
  | { ok: false; reason: string }
> {
  const data = await rpc("widget_get_provider_cooldowns", {}, wait);
  if (!data || data.ok !== true || !Array.isArray(data.cooldowns)) {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  const cooldowns: Array<{
    namespace: WidgetCooldownNamespace;
    active: boolean;
    cooldownUntil: string | null;
    reason: string | null;
  }> = [];
  for (const item of data.cooldowns) {
    const row = asRecord(item);
    if (
      !row ||
      (row.namespace !== "apns_production" &&
        row.namespace !== "apns_sandbox" &&
        row.namespace !== "fcm")
    ) {
      return { ok: false, reason: "unavailable" };
    }
    cooldowns.push({
      namespace: row.namespace,
      active: row.active === true,
      cooldownUntil: typeof row.cooldownUntil === "string" ? row.cooldownUntil : null,
      reason: typeof row.reason === "string" ? row.reason : null,
    });
  }
  return { ok: true, cooldowns };
}

export async function setWidgetProviderCooldown(args: {
  namespace: WidgetCooldownNamespace;
  cooldownUntil: Date;
  reason: "temporary_failure" | "rate_limited" | "configuration_failure" | "quota";
  wait?: WidgetRpcWait;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const data = await rpc(
    "widget_set_provider_cooldown",
    {
      p_namespace: args.namespace,
      p_cooldown_until: args.cooldownUntil.toISOString(),
      p_reason: args.reason,
    },
    args.wait
  );
  if (!data || data.ok !== true) {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  return { ok: true };
}

export function cooldownNamespaceForClaim(claim: {
  platform: "ios" | "android";
  providerNamespace: string;
}): WidgetCooldownNamespace | null {
  if (claim.platform === "ios" && claim.providerNamespace === "production") return "apns_production";
  if (claim.platform === "ios" && claim.providerNamespace === "sandbox") return "apns_sandbox";
  if (claim.platform === "android" && claim.providerNamespace === "production") return "fcm";
  return null;
}

/**
 * Independent widget change detector orchestration.
 * Each lease, page, completion, and release is one database RPC transaction.
 * This module does not send provider notifications.
 *
 * A finite 15-minute overlap is not a guarantee against arbitrarily delayed
 * commits. Missed late commits remain recoverable through later authenticated
 * widget reads.
 * A supplied deadline requires abortSignal; an unbounded wait is not used.
 * Aborting an HTTP wait does not guarantee PostgreSQL stopped executing.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { supabaseServer } from "@/lib/supabase-server";

export const WIDGET_DETECTOR_SOURCES = ["v2_win", "v2_commitment"] as const;
export const WIDGET_DETECTOR_WORK_BUDGET_MS = 40_000;
export const WIDGET_DETECTOR_PAGE_SIZE = 200;
export const WIDGET_DETECTOR_LOOKBACK_MINUTES = 15;

export type WidgetDetectorSource = (typeof WIDGET_DETECTOR_SOURCES)[number];

export type WidgetDetectorTickResult = {
  ok: boolean;
  owner: string;
  pages: number;
  completedSources: WidgetDetectorSource[];
  unfinishedSources: WidgetDetectorSource[];
  deletionRemoved: number;
  reason?: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export type WidgetDetectorRpcWait = {
  deadlineMs?: number;
  nowMs?: () => number;
};

async function rpc(
  name: string,
  args: Record<string, unknown>,
  wait?: WidgetDetectorRpcWait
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
      console.error("[widget-change-detector] database_failure", {
        operation: name,
        code: "deadline_abort_unavailable",
      });
      return null;
    }
    const remaining = Math.max(1, Math.floor(wait.deadlineMs - nowMs()));
    const bounded = builder.abortSignal(AbortSignal.timeout(remaining)) as typeof builder;
    const { data, error } = await bounded;
    if (error) {
      console.error("[widget-change-detector] database_failure", {
        operation: name,
        code: error.code ?? "unknown",
      });
      return null;
    }
    return asRecord(data);
  }

  const { data, error } = await builder;
  if (error) {
    console.error("[widget-change-detector] database_failure", {
      operation: name,
      code: error.code ?? "unknown",
    });
    return null;
  }
  return asRecord(data);
}

export async function acquireWidgetDetectorLease(
  source: WidgetDetectorSource,
  owner: string,
  wait?: WidgetDetectorRpcWait
): Promise<{ ok: true; leaseEpoch: number } | { ok: false; reason: string }> {
  const data = await rpc(
    "widget_detector_acquire",
    {
      p_source: source,
      p_lease_owner: owner,
    },
    wait
  );
  if (!data || data.ok !== true || typeof data.leaseEpoch !== "number") {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  return { ok: true, leaseEpoch: data.leaseEpoch };
}

export async function processWidgetDetectorPage(args: {
  source: WidgetDetectorSource;
  owner: string;
  leaseEpoch: number;
  wait?: WidgetDetectorRpcWait;
}): Promise<{ ok: true; scanComplete: boolean; pageCount: number } | { ok: false; reason: string }> {
  const data = await rpc(
    "widget_detector_process_page",
    {
      p_source: args.source,
      p_lease_owner: args.owner,
      p_lease_epoch: args.leaseEpoch,
    },
    args.wait
  );
  if (!data || data.ok !== true) {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  return {
    ok: true,
    scanComplete: data.scanComplete === true,
    pageCount: typeof data.pageCount === "number" ? data.pageCount : 0,
  };
}

export async function releaseWidgetDetectorLease(args: {
  source: WidgetDetectorSource;
  owner: string;
  leaseEpoch: number;
  wait?: WidgetDetectorRpcWait;
}): Promise<boolean> {
  const data = await rpc(
    "widget_detector_release",
    {
      p_source: args.source,
      p_lease_owner: args.owner,
      p_lease_epoch: args.leaseEpoch,
    },
    args.wait
  );
  return data?.ok === true;
}

export async function reconcileDeletedWidgetInstallations(args?: {
  limit?: number;
  wait?: WidgetDetectorRpcWait;
}): Promise<{ ok: true; removed: number } | { ok: false; reason: string }> {
  const data = await rpc(
    "widget_reconcile_deleted_installations",
    {
      p_limit: args?.limit ?? 50,
    },
    args?.wait
  );
  if (!data || data.ok !== true) {
    return { ok: false, reason: typeof data?.reason === "string" ? data.reason : "unavailable" };
  }
  return {
    ok: true,
    removed: typeof data.removed === "number" ? data.removed : 0,
  };
}

async function processSourcePage(args: {
  source: WidgetDetectorSource;
  owner: string;
  leases: Map<WidgetDetectorSource, number>;
  completed: Set<WidgetDetectorSource>;
}): Promise<boolean> {
  if (args.completed.has(args.source)) return false;
  const leaseEpoch = args.leases.get(args.source);
  if (leaseEpoch == null) return false;
  const page = await processWidgetDetectorPage({
    source: args.source,
    owner: args.owner,
    leaseEpoch,
  });
  if (!page.ok) {
    await releaseWidgetDetectorLease({
      source: args.source,
      owner: args.owner,
      leaseEpoch,
    });
    args.leases.delete(args.source);
    return false;
  }
  if (page.scanComplete) args.completed.add(args.source);
  return true;
}

export async function runWidgetChangeDetectorTick(args?: {
  owner?: string;
  budgetMs?: number;
  nowMs?: () => number;
}): Promise<WidgetDetectorTickResult> {
  const owner = args?.owner?.trim() || `widget-detector:${randomUUID()}`;
  const budgetMs = args?.budgetMs ?? WIDGET_DETECTOR_WORK_BUDGET_MS;
  const nowMs = args?.nowMs ?? Date.now;
  const started = nowMs();
  const leases = new Map<WidgetDetectorSource, number>();
  const completed = new Set<WidgetDetectorSource>();
  let pages = 0;
  let deletionRemoved = 0;

  for (const source of WIDGET_DETECTOR_SOURCES) {
    const acquired = await acquireWidgetDetectorLease(source, owner);
    if (acquired.ok) leases.set(source, acquired.leaseEpoch);
  }

  try {
    for (const source of WIDGET_DETECTOR_SOURCES) {
      if (nowMs() - started >= budgetMs) break;
      if (await processSourcePage({ source, owner, leases, completed })) pages += 1;
    }

    let sourceOffset = 0;
    while (nowMs() - started < budgetMs) {
      let progressed = false;
      for (let i = 0; i < WIDGET_DETECTOR_SOURCES.length; i += 1) {
        const source = WIDGET_DETECTOR_SOURCES[(sourceOffset + i) % WIDGET_DETECTOR_SOURCES.length];
        if (nowMs() - started >= budgetMs) break;
        if (await processSourcePage({ source, owner, leases, completed })) {
          pages += 1;
          progressed = true;
        }
      }
      sourceOffset = (sourceOffset + 1) % WIDGET_DETECTOR_SOURCES.length;
      if (!progressed) break;
      if (WIDGET_DETECTOR_SOURCES.every((source) => completed.has(source) || !leases.has(source))) {
        break;
      }
    }

    const cleanup = await reconcileDeletedWidgetInstallations();
    if (cleanup.ok) deletionRemoved = cleanup.removed;
  } finally {
    for (const [source, leaseEpoch] of leases) {
      await releaseWidgetDetectorLease({ source, owner, leaseEpoch });
    }
  }

  return {
    ok: leases.size > 0 || completed.size > 0,
    owner,
    pages,
    completedSources: [...completed],
    unfinishedSources: WIDGET_DETECTOR_SOURCES.filter((source) => !completed.has(source)),
    deletionRemoved,
  };
}

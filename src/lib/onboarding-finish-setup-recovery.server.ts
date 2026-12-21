import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import {
  classifyFinishSetupRecoveryResult,
  FINISH_SETUP_AUTOMATIC_RETRY_OUTCOMES,
  isFinishSetupAutomaticRetryableOutcome,
  isFinishSetupPermanentHoldOutcome,
  isFinishSetupProviderUnavailable,
} from "@/lib/onboarding-finish-setup-recovery-outcomes";
import { resumePendingFinishSetup } from "@/lib/onboarding-finish-setup-resume";

export const FINISH_SETUP_RECOVERY_MIN_AGE_MS = 5 * 60 * 1000;
export const FINISH_SETUP_RECOVERY_RETRY_MS = 30 * 60 * 1000;
export const FINISH_SETUP_RECOVERY_HORIZON_MS = 24 * 60 * 60 * 1000;
export const FINISH_SETUP_RECOVERY_BATCH = 10;
export const FINISH_SETUP_RECOVERY_BUDGET_MS = 240_000;
const FINISH_SETUP_RECOVERY_SCAN_PAGES = 20;
const FINISH_SETUP_RECOVERY_PAGE = 10;

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export type PendingRecoveryReceipt = {
  clerkUserId: string;
  operationId: string;
  acceptedAt: string;
  lastRecoveryOutcome: string | null;
  lastRecoveryAt: string | null;
};

export type FinishSetupRecoveryPassResult = {
  ok: boolean;
  examined: number;
  attempted: number;
  succeeded: number;
  held: number;
  temporary: number;
  skipped: number;
  stoppedForProvider: boolean;
  stoppedForBudget: boolean;
};

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && timestamp.test(value) && Number.isFinite(Date.parse(value));
}

function ageMs(now: Date, stamp: string): number | null {
  const parsed = Date.parse(stamp);
  if (!Number.isFinite(parsed)) return null;
  return now.getTime() - parsed;
}

export function selectFinishSetupRecoveryCandidates(args: {
  receipts: PendingRecoveryReceipt[];
  now: Date;
  batchSize?: number;
}): PendingRecoveryReceipt[] {
  const batchSize = args.batchSize ?? FINISH_SETUP_RECOVERY_BATCH;
  const fresh: PendingRecoveryReceipt[] = [];
  const retries: PendingRecoveryReceipt[] = [];

  for (const receipt of args.receipts) {
    const acceptedAge = ageMs(args.now, receipt.acceptedAt);
    if (acceptedAge == null || acceptedAge < FINISH_SETUP_RECOVERY_MIN_AGE_MS) continue;
    if (acceptedAge > FINISH_SETUP_RECOVERY_HORIZON_MS) continue;
    if (isFinishSetupPermanentHoldOutcome(receipt.lastRecoveryOutcome)) continue;
    if (receipt.lastRecoveryOutcome != null &&
        !isFinishSetupAutomaticRetryableOutcome(receipt.lastRecoveryOutcome) &&
        receipt.lastRecoveryOutcome !== "attention") {
      continue;
    }
    if (receipt.lastRecoveryOutcome === "attention") continue;

    if (receipt.lastRecoveryOutcome == null && receipt.lastRecoveryAt == null) {
      fresh.push(receipt);
      continue;
    }
    if (!isFinishSetupAutomaticRetryableOutcome(receipt.lastRecoveryOutcome)) continue;
    if (!receipt.lastRecoveryAt) continue;
    const retryAge = ageMs(args.now, receipt.lastRecoveryAt);
    if (retryAge == null || retryAge < FINISH_SETUP_RECOVERY_RETRY_MS) continue;
    retries.push(receipt);
  }

  fresh.sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt) || a.clerkUserId.localeCompare(b.clerkUserId));
  retries.sort((a, b) => (a.lastRecoveryAt ?? "").localeCompare(b.lastRecoveryAt ?? "") || a.clerkUserId.localeCompare(b.clerkUserId));

  const selected: PendingRecoveryReceipt[] = [];
  let freshIndex = 0;
  let retryIndex = 0;
  let preferFresh = true;
  while (selected.length < batchSize && (freshIndex < fresh.length || retryIndex < retries.length)) {
    if (preferFresh && freshIndex < fresh.length) {
      selected.push(fresh[freshIndex++]!);
    } else if (!preferFresh && retryIndex < retries.length) {
      selected.push(retries[retryIndex++]!);
    } else if (freshIndex < fresh.length) {
      selected.push(fresh[freshIndex++]!);
    } else if (retryIndex < retries.length) {
      selected.push(retries[retryIndex++]!);
    }
    preferFresh = !preferFresh;
  }
  return selected;
}

function parsePendingRow(row: unknown): PendingRecoveryReceipt | "unreadable" {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "unreadable";
  const r = row as Record<string, unknown>;
  if (
    typeof r.clerk_user_id !== "string" || !r.clerk_user_id || r.clerk_user_id.trim() !== r.clerk_user_id ||
    typeof r.operation_id !== "string" || !uuid.test(r.operation_id) ||
    r.operation_version !== "sob-finish-v1" ||
    r.verified_at !== null ||
    !isTimestamp(r.accepted_at)
  ) {
    return "unreadable";
  }
  const outcome = r.last_recovery_outcome;
  const recoveredAt = r.last_recovery_at;
  if (outcome == null && recoveredAt == null) {
    return {
      clerkUserId: r.clerk_user_id,
      operationId: r.operation_id,
      acceptedAt: r.accepted_at,
      lastRecoveryOutcome: null,
      lastRecoveryAt: null,
    };
  }
  if (typeof outcome !== "string" || !outcome || outcome.trim() !== outcome || !isTimestamp(recoveredAt)) {
    return "unreadable";
  }
  return {
    clerkUserId: r.clerk_user_id,
    operationId: r.operation_id,
    acceptedAt: r.accepted_at,
    lastRecoveryOutcome: outcome,
    lastRecoveryAt: recoveredAt,
  };
}

async function listBoundedCandidates(args: {
  now: Date;
  lane: "fresh" | "retry";
}): Promise<{ ok: true; receipts: PendingRecoveryReceipt[]; examined: number; skipped: number } | { ok: false }> {
  const horizonStart = new Date(args.now.getTime() - FINISH_SETUP_RECOVERY_HORIZON_MS).toISOString();
  const minAgeCutoff = new Date(args.now.getTime() - FINISH_SETUP_RECOVERY_MIN_AGE_MS).toISOString();
  const retryCutoff = new Date(args.now.getTime() - FINISH_SETUP_RECOVERY_RETRY_MS).toISOString();
  const receipts: PendingRecoveryReceipt[] = [];
  let examined = 0;
  let skipped = 0;

  for (let pageIndex = 0; pageIndex < FINISH_SETUP_RECOVERY_SCAN_PAGES; pageIndex += 1) {
    const from = pageIndex * FINISH_SETUP_RECOVERY_PAGE;
    const to = from + FINISH_SETUP_RECOVERY_PAGE - 1;
    let query = supabaseServer
      .from("sob_onboarding_finish_acceptance")
      .select("clerk_user_id,operation_id,operation_version,accepted_at,verified_at,last_recovery_outcome,last_recovery_at")
      .eq("operation_version", "sob-finish-v1")
      .is("verified_at", null)
      .gte("accepted_at", horizonStart)
      .lte("accepted_at", minAgeCutoff);

    if (args.lane === "fresh") {
      query = query.is("last_recovery_outcome", null).is("last_recovery_at", null).order("accepted_at", { ascending: true });
    } else {
      query = query
        .in("last_recovery_outcome", [...FINISH_SETUP_AUTOMATIC_RETRY_OUTCOMES])
        .lte("last_recovery_at", retryCutoff)
        .order("last_recovery_at", { ascending: true });
    }

    const { data, error, status } = await query.order("clerk_user_id", { ascending: true }).range(from, to);
    if (error !== null || status !== 200 || !Array.isArray(data)) return { ok: false };
    examined += data.length;
    for (const row of data) {
      const parsed = parsePendingRow(row);
      if (parsed === "unreadable") {
        skipped += 1;
        continue;
      }
      receipts.push(parsed);
    }
    if (receipts.length >= FINISH_SETUP_RECOVERY_BATCH || data.length < FINISH_SETUP_RECOVERY_PAGE) break;
  }

  return { ok: true, receipts, examined, skipped };
}

async function claimRecoveryAttempt(receipt: PendingRecoveryReceipt): Promise<boolean> {
  let query = supabaseServer
    .from("sob_onboarding_finish_acceptance")
    .update({
      last_recovery_outcome: "in_progress",
      last_recovery_at: new Date().toISOString(),
    })
    .eq("clerk_user_id", receipt.clerkUserId)
    .eq("operation_id", receipt.operationId)
    .eq("operation_version", "sob-finish-v1")
    .is("verified_at", null);

  query = receipt.lastRecoveryOutcome == null
    ? query.is("last_recovery_outcome", null)
    : query.eq("last_recovery_outcome", receipt.lastRecoveryOutcome);
  query = receipt.lastRecoveryAt == null
    ? query.is("last_recovery_at", null)
    : query.eq("last_recovery_at", receipt.lastRecoveryAt);

  const { data, error, status } = await query.select("clerk_user_id,operation_id");
  return error === null && status === 200 && Array.isArray(data) && data.length === 1;
}

async function recordRecoveryOutcome(
  receipt: PendingRecoveryReceipt,
  outcome: string,
): Promise<void> {
  await supabaseServer
    .from("sob_onboarding_finish_acceptance")
    .update({
      last_recovery_outcome: outcome,
      last_recovery_at: new Date().toISOString(),
    })
    .eq("clerk_user_id", receipt.clerkUserId)
    .eq("operation_id", receipt.operationId)
    .eq("operation_version", "sob-finish-v1")
    .eq("last_recovery_outcome", "in_progress");
}

export async function runFinishSetupRecoveryPass(args?: {
  now?: Date;
  startedAtMs?: number;
  budgetMs?: number;
}): Promise<FinishSetupRecoveryPassResult> {
  const now = args?.now ?? new Date();
  const startedAtMs = args?.startedAtMs ?? Date.now();
  const budgetMs = args?.budgetMs ?? FINISH_SETUP_RECOVERY_BUDGET_MS;
  const empty: FinishSetupRecoveryPassResult = {
    ok: true,
    examined: 0,
    attempted: 0,
    succeeded: 0,
    held: 0,
    temporary: 0,
    skipped: 0,
    stoppedForProvider: false,
    stoppedForBudget: false,
  };

  const [fresh, retries] = await Promise.all([
    listBoundedCandidates({ now, lane: "fresh" }),
    listBoundedCandidates({ now, lane: "retry" }),
  ]);
  if (!fresh.ok || !retries.ok) return { ...empty, ok: false };

  const candidates = selectFinishSetupRecoveryCandidates({
    receipts: [...fresh.receipts, ...retries.receipts],
    now,
  });
  const result = {
    ...empty,
    examined: fresh.examined + retries.examined,
    skipped: fresh.skipped + retries.skipped,
  };

  for (const receipt of candidates) {
    if (Date.now() - startedAtMs > budgetMs) {
      result.stoppedForBudget = true;
      break;
    }
    const claimed = await claimRecoveryAttempt(receipt);
    if (!claimed) {
      result.skipped += 1;
      continue;
    }

    const resume = await resumePendingFinishSetup(receipt.clerkUserId, receipt.operationId);
    const classified = classifyFinishSetupRecoveryResult(resume);
    const outcome =
      resume.status === "hold" ? resume.reason :
      resume.status === "verified_history" ? "verified_history" :
      resume.status;
    await recordRecoveryOutcome(receipt, outcome.slice(0, 64));
    result.attempted += 1;

    if (classified === "success") result.succeeded += 1;
    else if (classified === "temporary") result.temporary += 1;
    else result.held += 1;

    if (resume.status === "hold" && isFinishSetupProviderUnavailable(resume.reason)) {
      result.stoppedForProvider = true;
      break;
    }
  }

  return result;
}

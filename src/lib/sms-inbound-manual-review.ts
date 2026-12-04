/**
 * Visibility for sms_inbound_coach_jobs.status = needs_manual_review.
 * This is not a Manual Pat answer and not an SMS consent review.
 * There is no retry action: resetting a job to pending can repeat a send
 * or a preference write, and no existing control does that safely.
 */

import { supabaseServer } from "@/lib/supabase-server";

export type InboundManualReviewRow = {
  messageSid: string;
  clerkUserId: string;
  attemptCount: number | null;
  reason: string;
  createdAt: string | null;
  updatedAt: string | null;
  lane: string | null;
  pauseDisposition: string | null;
  accountDeletion: "requested" | "none" | "unknown";
};

const REVIEW_LIMIT = 50;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function presentInboundManualReviewRow(
  row: Record<string, unknown>,
  deletion: "requested" | "none" | "unknown"
): InboundManualReviewRow | null {
  const messageSid = text(row.message_sid);
  const clerkUserId = text(row.clerk_user_id);
  if (!messageSid || !clerkUserId) return null;
  const decision =
    row.accepted_coaching_decision &&
    typeof row.accepted_coaching_decision === "object" &&
    !Array.isArray(row.accepted_coaching_decision)
      ? (row.accepted_coaching_decision as Record<string, unknown>)
      : null;
  const attempt = row.attempt_count;
  return {
    messageSid,
    clerkUserId,
    attemptCount: typeof attempt === "number" && Number.isFinite(attempt) ? attempt : null,
    reason: text(row.last_error) ?? "No reason was recorded.",
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
    lane: text(decision?.exceptional_stop_lane),
    pauseDisposition: text(decision?.exceptional_pause_disposition),
    accountDeletion: deletion,
  };
}

export async function listInboundManualReviewJobs(): Promise<
  { ok: true; rows: InboundManualReviewRow[] } | { ok: false; error: string }
> {
  const { data, error } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select(
      "message_sid, clerk_user_id, attempt_count, last_error, created_at, updated_at, accepted_coaching_decision"
    )
    .eq("status", "needs_manual_review")
    .order("updated_at", { ascending: false })
    .limit(REVIEW_LIMIT);
  if (error) return { ok: false, error: error.message };
  const jobs = (data ?? []) as Record<string, unknown>[];
  const clerks = [...new Set(jobs.map((row) => text(row.clerk_user_id)).filter((id): id is string => Boolean(id)))];
  const deleting = new Set<string>();
  let deletionKnown = true;
  if (clerks.length > 0) {
    const deletion = await supabaseServer
      .from("account_deletion_requests")
      .select("clerk_user_id")
      .in("clerk_user_id", clerks);
    if (deletion.error) deletionKnown = false;
    else {
      for (const row of deletion.data ?? []) {
        const id = text((row as { clerk_user_id?: unknown }).clerk_user_id);
        if (id) deleting.add(id);
      }
    }
  }
  const rows: InboundManualReviewRow[] = [];
  for (const job of jobs) {
    const clerk = text(job.clerk_user_id);
    const presented = presentInboundManualReviewRow(
      job,
      !deletionKnown ? "unknown" : clerk && deleting.has(clerk) ? "requested" : "none"
    );
    if (presented) rows.push(presented);
  }
  return { ok: true, rows };
}

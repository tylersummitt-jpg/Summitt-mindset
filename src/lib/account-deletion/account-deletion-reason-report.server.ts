import "server-only";

import { exitSurveyReasonLabel } from "@/lib/exit-survey";
import { supabaseServer } from "@/lib/supabase-server";

export type DeletionReasonReport =
  | {
      status: "ready";
      completedTotal: number | null;
      withheld: boolean;
      rows: Array<{ code: string; label: string; count: number | null }>;
    }
  | { status: "unavailable" };

/** Reads the existing aggregate view. A failure is not zero. */
export async function loadAccountDeletionReasonReport(): Promise<DeletionReasonReport> {
  const { data, error } = await supabaseServer
    .from("account_deletion_reason_report")
    .select("reason_code, completed_total, recorded_total, missing_total, reason_count, breakdown_withheld");
  if (error || !data) return { status: "unavailable" };
  const rows = data.map((row) => {
    const code = typeof row.reason_code === "string" ? row.reason_code : "unknown";
    return {
      code,
      label: code === "skipped" ? "Skipped the reason question" : exitSurveyReasonLabel(code),
      count: typeof row.reason_count === "number" ? row.reason_count : null,
    };
  });
  const first = data[0];
  const withheld = data.some((row) => row.breakdown_withheld === true);
  const completedTotal = typeof first?.completed_total === "number" ? first.completed_total : null;
  return { status: "ready", completedTotal, withheld, rows };
}

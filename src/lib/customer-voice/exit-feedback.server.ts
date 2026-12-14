import "server-only";

import { supabaseServer } from "@/lib/supabase-server";

export type PrivateExitMoment =
  | "apple_exit_unconfirmed"
  | "pause_offer_accepted"
  | "cancel_attempt"
  | "cancel_feedback_recovered";

export type PrivateExitFeedbackResult = {
  saved: boolean;
  outcome: "inserted" | "already_recorded" | "account_deletion" | "invalid" | "unavailable";
};

type ExitRpcRow = {
  outcome?: string;
  saved?: boolean;
};

/**
 * Persists one private exit row inside the deletion-fenced database function.
 * A failure is not reported as saved. Billing callers continue after this returns.
 */
export async function recordPrivateExitFeedback(input: {
  clerkUserId: string;
  moment: PrivateExitMoment;
  reasonCode: string | null;
  message: string | null;
  metadata: Record<string, unknown>;
}): Promise<PrivateExitFeedbackResult> {
  try {
    const { data, error } = await supabaseServer.rpc("record_private_exit_feedback", {
      p_clerk_user_id: input.clerkUserId,
      p_moment: input.moment,
      p_reason_code: input.reasonCode,
      p_message: input.message,
      p_metadata: input.metadata,
    });
    if (error) {
      console.error("[exit-feedback] write failed", { moment: input.moment });
      return { saved: false, outcome: "unavailable" };
    }
    const row = (data ?? null) as ExitRpcRow | null;
    if (row?.outcome === "inserted" && row.saved === true) {
      return { saved: true, outcome: "inserted" };
    }
    if (
      row?.outcome === "already_recorded" ||
      row?.outcome === "account_deletion" ||
      row?.outcome === "invalid"
    ) {
      return { saved: false, outcome: row.outcome };
    }
    return { saved: false, outcome: "unavailable" };
  } catch (err) {
    console.error("[exit-feedback] write threw", {
      moment: input.moment,
      name: err instanceof Error ? err.name : "write_threw",
    });
    return { saved: false, outcome: "unavailable" };
  }
}

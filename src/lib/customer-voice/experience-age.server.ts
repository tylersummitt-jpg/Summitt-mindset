import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import { experienceDayFromIntake } from "./experience-age";

/** Reads the stored onboarding completion time. Does not invent a start date. */
export async function readCustomerVoiceExperienceDay(input: {
  clerkUserId: string;
  timeZone: unknown;
  now?: Date;
}): Promise<number | null> {
  const { data, error } = await supabaseServer
    .from("user_profiles")
    .select("identity_intake_completed_at")
    .eq("clerk_user_id", input.clerkUserId)
    .maybeSingle();
  if (error) {
    throw new Error("customer_voice_experience_age_unavailable");
  }
  const completedAt =
    typeof data?.identity_intake_completed_at === "string"
      ? data.identity_intake_completed_at
      : null;
  return experienceDayFromIntake(completedAt, input.now ?? new Date(), input.timeZone);
}

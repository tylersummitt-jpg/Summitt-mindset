import "server-only";

import { redirect } from "next/navigation";
import {
  resolveOnboardingVisit,
  type OnboardingVisitDecision,
} from "@/lib/onboarding-sob-gates";
import type { ClerkSmsMetadata } from "@/lib/onboarding-sms-consent";

export async function requireOnboardingSobPath(
  clerkUserId: string,
  md: ClerkSmsMetadata,
  currentPath: string
): Promise<OnboardingVisitDecision> {
  const visit = await resolveOnboardingVisit(clerkUserId, md, currentPath);
  if (visit.redirectTo) {
    redirect(visit.redirectTo);
  }
  return visit.decision;
}

"use client";

import { useEffect, type ReactElement } from "react";
import GoalBuilderClient, {
  type GoalBuilderCopy,
} from "@/components/GoalBuilderClient";
import type { GoalAreaId } from "@/lib/onboarding-goal-templates";
import type { GoalPersonalizationInput } from "@/lib/onboarding-goal-personalization";
import type {
  OnboardingGoalIntakeOrigin,
  OnboardingGoalSaveStart,
} from "@/lib/onboarding-review-revision";

export type CommitmentClientInitial = {
  initialTitle?: string | null;
  initialBehaviorStatement?: string | null;
  initialSelectedAreaId?: GoalAreaId | "" | null;
  initialSelectedTemplateId?: string | null;
  initialIntakeOrigin?: OnboardingGoalIntakeOrigin | null;
  initialWarnMessage?: string | null;
  initialWeakAccept?: boolean;
  identityAnchor?: string | null;
  saveStart?: OnboardingGoalSaveStart | null;
  personalizationContext?: GoalPersonalizationInput;
};

export default function CommitmentClient({
  initialTitle,
  initialBehaviorStatement,
  initialSelectedAreaId = "",
  initialSelectedTemplateId = null,
  initialIntakeOrigin = "user_written",
  initialWarnMessage = null,
  initialWeakAccept = false,
  identityAnchor,
  saveStart = null,
  personalizationContext = {},
}: CommitmentClientInitial = {}): ReactElement {
  const copy: GoalBuilderCopy = {
    focusAreaPrompt: "Choose one focus area",
    continueLabel: "Continue to Daily Texts →",
    backLabel: "Back",
  };

  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  return (
    <GoalBuilderClient
      mode="onboarding"
      identityAnchor={identityAnchor}
      personalizationContext={personalizationContext}
      generateEndpoint="/api/onboarding/generate-goal-options"
      initialTitle={initialTitle}
      initialBehaviorStatement={initialBehaviorStatement}
      initialSelectedAreaId={initialSelectedAreaId}
      initialSelectedTemplateId={initialSelectedTemplateId}
      initialIntakeOrigin={initialIntakeOrigin}
      initialWarnMessage={initialWarnMessage}
      initialWeakAccept={initialWeakAccept}
      onboardingSaveStart={saveStart}
      backHref="/onboarding/identity"
      copy={copy}
    />
  );
}

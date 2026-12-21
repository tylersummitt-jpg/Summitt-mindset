"use client";

import { useEffect, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import {
  IdentityBuilderClient,
  EDIT_GENERATED_OPTION_LABEL,
  GENERATION_FAILURE_ESCAPE_MESSAGE,
  type IdentityBuilderInitial,
} from "@/components/IdentityBuilderClient";
import type { OnboardingIdentitySaveStart } from "@/lib/onboarding-review-revision";

export { EDIT_GENERATED_OPTION_LABEL, GENERATION_FAILURE_ESCAPE_MESSAGE };
export type IdentityClientInitial = IdentityBuilderInitial & {
  onboardingSaveStart?: OnboardingIdentitySaveStart | null;
  initialIntakeOrigin?: "user_written" | "generated" | "template";
  initialUseMineAnyway?: boolean;
};

export default function IdentityClient(props: IdentityClientInitial = {}): ReactElement {
  const router = useRouter();
  const { onboardingSaveStart = null, ...builderProps } = props;

  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  return (
    <IdentityBuilderClient
      {...builderProps}
      mode="onboarding"
      saveEndpoint="/api/onboarding/identity"
      saveMethod="PUT"
      onboardingSaveStart={onboardingSaveStart}
      backHref="/onboarding"
      continueLabel="Continue to My Current Goal →"
      onSaveSuccess={() => {
        router.push("/onboarding/commitment");
        router.refresh();
      }}
    />
  );
}

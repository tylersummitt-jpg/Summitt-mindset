import type { ReactElement } from "react";
import { headers } from "next/headers";
import { currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import OnboardingProgress from "@/components/onboarding-progress";
import { scheduleOnboardingDiagnostic } from "@/lib/onboarding-journey-diagnostics.server";
import { requireOnboardingSobPath } from "@/lib/onboarding-sob-page-guard";
import { MEMBER_APP_HOME_PATH } from "@/lib/member-app-home-path";
import SmsClient from "./sms-client";

/**
 * SMS Consent Step (Twilio-facing Compliance Screen)
 * Finish Setup is the last required action. This GET never writes.
 */

export const dynamic = "force-dynamic";

function noteTextsReached(clerkUserId: string, userAgent: string | null): void {
  try {
    scheduleOnboardingDiagnostic({
      clerkUserId,
      step: "texts",
      outcome: "step_reached",
      journeyId: "server",
      attemptId: crypto.randomUUID(),
      userAgent,
      source: "server",
    });
  } catch {
    // Diagnostics must never block the Texts page.
  }
}

export default async function SmsPage(): Promise<ReactElement> {
  const user = await currentUser();

  if (!user) {
    redirect("/sign-in");
  }

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  const decision = await requireOnboardingSobPath(user.id, md, "/onboarding/sms");
  noteTextsReached(user.id, (await headers()).get("user-agent"));

  const initialPhone = typeof md?.phoneNumber === "string" ? md.phoneNumber : null;
  const initialConsentAccepted = md?.smsDisclosureAccepted === true ? true : null;

  if (decision.status === "needs_resume") {
    return (
      <div>
        <OnboardingProgress currentStep={3} />
        <h1 className="text-3xl font-bold mb-4">Daily Accountability Texts</h1>
        <p className="text-gray-600 mb-8">
          Setup is already in progress. Resume setup to finish the same request.
        </p>
        <SmsClient key={`${user.id}:resume`} mode="resume" renderedMemberId={user.id} />
        <p className="mt-6 space-x-4">
          <a href="/support" className="underline">
            Support
          </a>
          <a href="/user" className="underline">
            Account
          </a>
        </p>
      </div>
    );
  }

  if (decision.status === "welcome_ready") {
    return (
      <div>
        <OnboardingProgress currentStep={3} />
        <h1 className="text-3xl font-bold mb-4">Setup confirmed</h1>
        <p className="text-gray-600 mb-6">
          Your setup is confirmed. You can open the optional welcome or go home.
        </p>
        <p className="space-x-4">
          <a href="/onboarding/complete" className="underline">
            Open welcome
          </a>
          <a href={MEMBER_APP_HOME_PATH} className="underline">
            Go home
          </a>
        </p>
      </div>
    );
  }

  if (decision.status === "historical_complete") {
    return (
      <div>
        <h1 className="text-3xl font-bold mb-4">Onboarding is already complete</h1>
        <p className="text-gray-600 mb-6">
          This account already finished setup. You can go home from here.
        </p>
        <a href={MEMBER_APP_HOME_PATH} className="underline">
          Go home
        </a>
      </div>
    );
  }

  if (decision.status === "setup_unreadable") {
    return (
      <div>
        <h1 className="text-3xl font-bold mb-4">We could not confirm setup</h1>
        <p className="text-gray-600 mb-6">
          Setup could not be read just now. Check my setup, or contact support.
          This page will not start a new setup attempt.
        </p>
        <p className="space-x-4">
          <a href="/onboarding/sms" className="underline">
            Check my setup
          </a>
          <a href="/support" className="underline">
            Support
          </a>
          <a href="/user" className="underline">
            Account
          </a>
        </p>
      </div>
    );
  }

  if (
    decision.status === "recheck_help" ||
    decision.status === "inconsistent_state" ||
    (decision.status === "needs_sms" && !decision.reviewed)
  ) {
    return (
      <div>
        <h1 className="text-3xl font-bold mb-4">Setup needs a fresh check</h1>
        <p className="text-gray-600 mb-6">
          This account cannot continue from the current setup state. Check my
          setup, open Account, or contact support. This page will not start a
          new setup attempt.
        </p>
        <p className="space-x-4">
          <a href="/onboarding/sms" className="underline">
            Check my setup
          </a>
          <a href="/user" className="underline">
            Account
          </a>
          <a href="/support" className="underline">
            Support
          </a>
        </p>
      </div>
    );
  }

  if (decision.status !== "needs_sms" || !decision.reviewed) {
    return (
      <div>
        <h1 className="text-3xl font-bold mb-4">Check your setup</h1>
        <p className="text-gray-600 mb-6">
          Check my setup to see the current status.
        </p>
        <a href="/onboarding/sms" className="underline">
          Check my setup
        </a>
      </div>
    );
  }

  return (
    <div>
      <OnboardingProgress currentStep={3} />

      <h1 className="text-3xl font-bold mb-4">Daily Accountability Texts</h1>

      <p className="text-gray-600 mb-8">
        This is where Summitt Mindset does its best work — daily accountability
        texts from Coach Pat.
      </p>

      <SmsClient
        key={`${user.id}:form:${decision.reviewed.commitmentId}:${decision.reviewed.reviewBinding}`}
        mode="form"
        renderedMemberId={user.id}
        identityVersionId={decision.reviewed.identityVersionId}
        identityUpdatedAt={decision.reviewed.identityUpdatedAt}
        commitmentId={decision.reviewed.commitmentId}
        reviewAcknowledgedAt={decision.reviewed.reviewAcknowledgedAt}
        reviewBinding={decision.reviewed.reviewBinding}
        initialPhone={initialPhone}
        initialConsentAccepted={initialConsentAccepted}
      />
    </div>
  );
}

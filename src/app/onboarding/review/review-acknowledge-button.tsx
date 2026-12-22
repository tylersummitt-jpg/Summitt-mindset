"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  isOnboardingGoalUuid,
  onboardingReviewDisplayPayload,
  type OnboardingReviewDisplayFacts,
} from "@/lib/onboarding-review-revision";
import {
  newOnboardingAttemptId,
  onboardingDiagnosticHeaders,
  reportOnboardingClient,
} from "@/lib/onboarding-journey-diagnostics-client";

export default function ReviewAcknowledgeButton({
  displayFacts,
}: {
  displayFacts: OnboardingReviewDisplayFacts;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  async function handleLooksRight() {
    if (loading) return;
    setError(null);
    setLoading(true);
    const attemptId = newOnboardingAttemptId();
    reportOnboardingClient({
      step: "review",
      outcome: "acknowledgment_attempted",
      attemptId,
    });

    try {
      const res = await fetch("/api/onboarding/review", {
        method: "PUT",
        headers: onboardingDiagnosticHeaders(attemptId),
        credentials: "include",
        body: JSON.stringify(onboardingReviewDisplayPayload(displayFacts)),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setError(typeof data?.error === "string" ? data.error : "Something went wrong.");
        setLoading(false);
        return;
      }

      if (
        data?.ok !== true ||
        typeof data.commitmentId !== "string" ||
        !isOnboardingGoalUuid(data.commitmentId) ||
        data.commitmentId !== displayFacts.commitmentId
      ) {
        setError("Reload Review your setup and try again.");
        setLoading(false);
        return;
      }

      router.push("/onboarding/sms");
      router.refresh();
    } catch {
      setError("Something went wrong.");
      setLoading(false);
    }
  }

  return (
    <div className="flex-1">
      <button
        type="button"
        onClick={handleLooksRight}
        disabled={loading}
        className="w-full text-center bg-[var(--brand)] text-white rounded-md py-3 text-sm font-semibold disabled:opacity-50"
      >
        {loading ? "Saving…" : "Looks Right — Next: Daily Texts →"}
      </button>
      {error ? <p className="mt-2 text-sm text-red-600 text-center">{error}</p> : null}
    </div>
  );
}

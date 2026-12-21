"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { STANDARD_SMS_TIME_ZONES } from "@/lib/sms-account-schedule";
import {
  newOnboardingAttemptId,
  onboardingDiagnosticHeaders,
  reportOnboardingClient,
} from "@/lib/onboarding-journey-diagnostics-client";

function strFromSaved(v: string | null | undefined): string {
  return typeof v === "string" ? v : "";
}

function browserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" ? zone : "";
  } catch {
    return "";
  }
}

function safeAttemptId(): string {
  try {
    return newOnboardingAttemptId();
  } catch {
    return "";
  }
}

function safeHeaders(attemptId: string): Record<string, string> {
  try {
    if (!attemptId) return { "Content-Type": "application/json" };
    return onboardingDiagnosticHeaders(attemptId);
  } catch {
    return { "Content-Type": "application/json" };
  }
}

function jsonMediaType(header: string): boolean {
  return header.split(";")[0].trim().toLowerCase() === "application/json";
}

function safeReport(args: {
  outcome: "client_initialized" | "submission_attempted" | "validation_blocked" | "client_error" | "step_advanced";
  errorCode?: "invalid_phone" | "invalid_input" | "missing_consent" | "request_failed" | "conflict";
  attemptId: string;
}): void {
  try {
    if (!args.attemptId) return;
    reportOnboardingClient({
      step: "texts",
      outcome: args.outcome,
      errorCode: args.errorCode,
      attemptId: args.attemptId,
    });
  } catch {
    // Diagnostics must never block setup.
  }
}

export type SmsClientProps = {
  mode: "form" | "resume";
  renderedMemberId: string;
  identityVersionId?: string;
  identityUpdatedAt?: string;
  commitmentId?: string;
  reviewAcknowledgedAt?: string;
  reviewBinding?: string;
  initialPhone?: string | null;
  initialConsentAccepted?: boolean | null;
};

export default function SmsClient({
  mode,
  renderedMemberId,
  identityVersionId,
  identityUpdatedAt,
  commitmentId,
  reviewAcknowledgedAt,
  reviewBinding,
  initialPhone,
  initialConsentAccepted,
}: SmsClientProps) {
  const router = useRouter();
  const savedPhone = strFromSaved(initialPhone);

  const [phoneInput, setPhoneInput] = useState(() => savedPhone);
  const [consentChecked, setConsentChecked] = useState(
    () => initialConsentAccepted === true && savedPhone.trim().length > 0
  );
  const [timezoneChoice, setTimezoneChoice] = useState("");
  const [needsTimezone, setNeedsTimezone] = useState(false);

  const inFlight = useRef(false);
  const mounted = useRef(true);
  const requestSeq = useRef(0);
  const timerRef = useRef<number | null>(null);

  const [saving, setSaving] = useState(false);
  const [writeHold, setWriteHold] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCheck, setShowCheck] = useState(false);
  const writesDisabled = saving || writeHold;

  useEffect(() => {
    mounted.current = true;
    safeReport({ outcome: "client_initialized", attemptId: safeAttemptId() });
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => {
      mounted.current = false;
      window.removeEventListener("pageshow", onShow);
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    };
  }, []);

  function checkMySetup() {
    window.location.assign("/onboarding/sms");
  }

  function holdWrites(message: string, attemptId: string, reportFailure = true) {
    setSaving(false);
    setWriteHold(true);
    setError(message);
    setShowCheck(true);
    setStatus(null);
    if (reportFailure) {
      safeReport({ outcome: "client_error", errorCode: "request_failed", attemptId });
    }
  }

  async function putSetup(body: Record<string, unknown>) {
    if (inFlight.current) return;
    inFlight.current = true;
    const seq = ++requestSeq.current;
    const attemptId = safeAttemptId();
    setSaving(true);
    setWriteHold(false);
    setError(null);
    setShowCheck(false);
    setStatus(mode === "resume" ? "Resuming setup…" : "Finishing setup…");
    safeReport({ outcome: "submission_attempted", attemptId });

    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (!mounted.current || seq !== requestSeq.current) return;
      setStatus("This is taking longer than usual. You can Check my setup. This does not start a second attempt.");
      setShowCheck(true);
    }, 45000);

    try {
      const res = await fetch("/api/onboarding/sms", {
        method: "PUT",
        headers: safeHeaders(attemptId),
        credentials: "include",
        redirect: "error",
        body: JSON.stringify(body),
      });

      if (!mounted.current || seq !== requestSeq.current) return;

      const contentType = res.headers.get("content-type") || "";
      if (!jsonMediaType(contentType)) {
        holdWrites("Setup could not be confirmed. Check my setup.", attemptId);
        return;
      }

      let data: unknown;
      try {
        data = await res.json();
      } catch {
        if (!mounted.current || seq !== requestSeq.current) return;
        holdWrites("Setup could not be confirmed. Check my setup.", attemptId);
        return;
      }

      if (!mounted.current || seq !== requestSeq.current) return;

      const payload = data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : null;

      if (res.status === 200 && payload?.ok === true && payload.code === "setup_verified") {
        safeReport({ outcome: "step_advanced", attemptId });
        window.location.replace("/onboarding/complete");
        return;
      }

      const code = typeof payload?.code === "string" ? payload.code : "";
      const message =
        typeof payload?.error === "string"
          ? payload.error
          : "Setup could not be confirmed. Check my setup.";

      if (mode === "form" && res.status === 400 && payload?.ok === false && code === "choose_timezone") {
        setNeedsTimezone(true);
        setError(message);
        setStatus(null);
        setShowCheck(false);
        setWriteHold(false);
        inFlight.current = false;
        setSaving(false);
        return;
      }

      if (mode === "form" && res.status === 400 && payload?.ok === false && code === "invalid_input") {
        setError(message);
        setShowCheck(false);
        setStatus(null);
        setWriteHold(false);
        inFlight.current = false;
        setSaving(false);
        safeReport({ outcome: "validation_blocked", errorCode: "invalid_input", attemptId });
        return;
      }

      if (
        res.status === 409 &&
        payload?.ok === false &&
        (code === "recheck" || code === "pending_resume")
      ) {
        holdWrites(message, attemptId, false);
        return;
      }

      holdWrites(message, attemptId);
    } catch {
      if (!mounted.current || seq !== requestSeq.current) return;
      holdWrites("Setup could not be confirmed. Check my setup.", attemptId);
    } finally {
      if (seq === requestSeq.current && timerRef.current != null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }
  }

  async function handleFinishSetup() {
    setError(null);
    if (!phoneInput.trim()) {
      setError("Please enter a valid mobile number.");
      safeReport({
        outcome: "validation_blocked",
        errorCode: "invalid_phone",
        attemptId: safeAttemptId(),
      });
      return;
    }
    if (!consentChecked) {
      setError("Please confirm consent to receive training texts.");
      safeReport({
        outcome: "validation_blocked",
        errorCode: "missing_consent",
        attemptId: safeAttemptId(),
      });
      return;
    }
    if (needsTimezone && !timezoneChoice) {
      setError("Choose your time zone, then tap Finish Setup again.");
      return;
    }
    if (
      !identityVersionId ||
      !identityUpdatedAt ||
      !commitmentId ||
      !reviewAcknowledgedAt ||
      !reviewBinding
    ) {
      setError("This setup form is out of date. Check my setup.");
      setShowCheck(true);
      return;
    }

    await putSetup({
      kind: "submit",
      renderedMemberId,
      identityVersionId,
      identityUpdatedAt,
      commitmentId,
      reviewAcknowledgedAt,
      reviewBinding,
      phoneNumber: phoneInput.trim(),
      smsDisclosureAccepted: true,
      timezone: needsTimezone ? timezoneChoice : browserTimeZone(),
    });
  }

  async function handleResume() {
    await putSetup({
      kind: "resume",
      renderedMemberId,
    });
  }

  const legalLinkClass =
    "text-blue-600 underline underline-offset-4 hover:text-blue-700 break-all";

  if (mode === "resume") {
    return (
      <div className="space-y-8">
        <button
          type="button"
          onClick={handleResume}
          disabled={writesDisabled}
          className={[
            "px-6 py-3 rounded-md text-white font-semibold transition focus:outline-none focus:ring-2 focus:ring-[var(--ring)] focus:ring-offset-2 focus:ring-offset-white",
            saving ? "cursor-wait bg-gray-400" : writesDisabled ? "bg-gray-400" : "bg-[var(--brand)] hover:opacity-90",
          ].join(" ")}
        >
          {saving ? "Resuming…" : "Resume setup"}
        </button>
        {status && <p className="text-sm text-gray-700">{status}</p>}
        {error && <p className="text-sm text-red-600">{error}</p>}
        {showCheck ? (
          <button type="button" onClick={checkMySetup} className="text-sm underline text-gray-700">
            Check my setup
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div className="border rounded-xl bg-white shadow-sm p-6 space-y-5">
        <p className="text-sm font-semibold text-gray-900 leading-snug">
          Daily accountability texts about the commitment you just chose.
        </p>

        <div className="space-y-3">
          <div>
            <label className="text-sm font-medium text-gray-900">Mobile Number</label>
            <input
              type="tel"
              value={phoneInput}
              disabled={writesDisabled}
              onChange={(e) => {
                setPhoneInput(e.target.value);
                setConsentChecked(false);
              }}
              placeholder="(614) 555-1234"
              className="mt-2 w-full border rounded-lg p-3 text-sm"
            />
          </div>

          <div className="flex items-start gap-3">
            <input
              id="onboarding-sms-consent"
              type="checkbox"
              checked={consentChecked}
              disabled={writesDisabled}
              onChange={(e) => setConsentChecked(e.target.checked)}
              className="mt-1 shrink-0"
            />
            <label
              htmlFor="onboarding-sms-consent"
              className="min-w-0 flex-1 cursor-pointer text-[13px] leading-relaxed text-gray-600 sm:text-sm"
            >
              By checking this box, I agree to receive recurring membership SMS
              messages from Summitt Mindset, LLC related to my training, including
              daily practice reminders and coaching prompts. Message frequency
              varies. Msg &amp; data rates may apply. Reply STOP to opt out at any
              time. Reply HELP for help. Consent is not a condition of purchase.
              Summitt Mindset does not send marketing or promotional SMS messages
              and does not share mobile opt-in data with third parties for
              marketing purposes. Privacy:{" "}
              <a href="/privacy" className={legalLinkClass}>
                Privacy Policy
              </a>{" "}
              • Terms:{" "}
              <a href="/terms" className={legalLinkClass}>
                Terms
              </a>{" "}
              • SMS:{" "}
              <a href="/sms" className={legalLinkClass}>
                SMS Disclosure
              </a>
              .
            </label>
          </div>

          {needsTimezone ? (
            <div>
              <label className="text-sm font-medium text-gray-900" htmlFor="onboarding-sms-timezone">
                Time zone
              </label>
              <select
                id="onboarding-sms-timezone"
                value={timezoneChoice}
                disabled={writesDisabled}
                onChange={(e) => setTimezoneChoice(e.target.value)}
                className="mt-2 w-full border rounded-lg p-3 text-sm"
              >
                <option value="">Choose a time zone</option>
                {STANDARD_SMS_TIME_ZONES.map((option) => (
                  <option key={option.zone} value={option.zone}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex justify-between items-center">
        <button
          type="button"
          onClick={() => router.push("/onboarding/commitment")}
          disabled={writesDisabled}
          className="text-sm underline text-gray-500"
        >
          ← Back
        </button>

        <button
          type="button"
          onClick={handleFinishSetup}
          disabled={writesDisabled}
          className={[
            "px-6 py-3 rounded-md text-white font-semibold transition focus:outline-none focus:ring-2 focus:ring-[var(--ring)] focus:ring-offset-2 focus:ring-offset-white",
            saving ? "cursor-wait bg-gray-400" : writesDisabled ? "bg-gray-400" : "bg-[var(--brand)] hover:opacity-90",
          ].join(" ")}
        >
          {saving ? "Finishing…" : "Finish Setup"}
        </button>
      </div>

      {status && <p className="text-sm text-gray-700">{status}</p>}
      {error && <p className="text-sm text-red-600">{error}</p>}
      {showCheck ? (
        <button type="button" onClick={checkMySetup} className="text-sm underline text-gray-700">
          Check my setup
        </button>
      ) : null}
      {writeHold || error ? (
        <p className="space-x-4">
          <a href="/support" className="text-sm underline text-gray-700">
            Support
          </a>
          <a href="/user" className="text-sm underline text-gray-700">
            Account
          </a>
        </p>
      ) : null}

      <div className="border-t border-gray-200 pt-8 mt-2">
        <div className="rounded-xl bg-gray-50 px-4 py-4 text-center">
          <p className="text-sm text-gray-600 italic">
            &ldquo;The absolute heart of loyalty is to value those people who tell you
            the truth, not just those people who tell you what you want to
            hear.&rdquo;
            <br />
            <span className="not-italic">— Pat Summitt</span>
          </p>
        </div>
      </div>
    </div>
  );
}

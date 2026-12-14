"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  CUSTOMER_VOICE_STORY_MAX,
  EARLY_EXPERIENCE_RATINGS,
  composePrivateFeedbackMessage,
  normalizeCustomerVoiceText,
  type EarlyExperienceRating,
} from "@/lib/customer-voice/feedback-contract";
import {
  MARKETING_PERMISSION_LABEL,
  PERMISSION_OPTIONAL_NOTE,
  REVIEW_BEFORE_PUBLIC_NOTE,
  STORY_CONSENT_VERSION,
  WEBSITE_PERMISSION_LABEL,
} from "@/lib/customer-voice/prompts";
import { utErrorPanel, utFormField, utPrimaryBtn, utSecondaryBtn } from "@/components/utility-page-visual";

export type CustomerVoiceSurface = "victory" | "account";

export type StorySaveResult = {
  disposition: "private" | "permissioned";
  acceptedQuote: string | null;
  acceptedDisplayName: string | null;
  anonymousAttribution: boolean;
  websitePermission: boolean;
  marketingPermission: boolean;
};

export type PrivateSaveResult = {
  acceptedQuote: string | null;
  acceptedRating: number | null;
};

const victoryField =
  "w-full rounded-lg border border-white/15 bg-[#0f172a] px-4 py-3 text-base text-stone-100 placeholder:text-stone-500 focus:outline-none focus:ring-2 focus:ring-[var(--ring)] focus:ring-offset-2 focus:ring-offset-[#162131]";

const victoryPrimary =
  "inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-[#FF892E] px-4 text-base font-semibold text-white transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] disabled:cursor-not-allowed disabled:bg-stone-600 sm:w-auto";

const accountPrimary = `${utPrimaryBtn} min-h-11 w-full text-base sm:w-auto`;

const quietButton =
  "inline-flex min-h-11 items-center justify-center rounded-xl px-3 text-base font-semibold text-stone-300 underline-offset-4 hover:text-white hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] disabled:opacity-60";

function primaryClass(surface: CustomerVoiceSurface): string {
  return surface === "victory" ? victoryPrimary : accountPrimary;
}

function fieldClass(surface: CustomerVoiceSurface): string {
  return surface === "victory" ? victoryField : utFormField;
}

function failureMessage(reason: unknown): string {
  if (reason === "idempotency_conflict") {
    return "That response was already saved with different wording.";
  }
  if (reason === "invitation_invalid" || reason === "invitation_closed") {
    return "This invitation is no longer open.";
  }
  if (reason === "account_deletion_in_progress") {
    return "Account deletion is in progress, so this can't be saved.";
  }
  if (reason === "quote_too_long" || reason === "message_too_long") {
    return "That is longer than we can save. Shorten it and try again.";
  }
  return "We couldn't save that. Your words are still here.";
}

function newKey(): string {
  return crypto.randomUUID();
}

export function CustomerVoiceThankYou({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div data-testid="customer-voice-thanks">
      <h3 className="text-base font-bold text-white sm:text-lg">{title}</h3>
      {children ? <div className="mt-2 space-y-2 text-base leading-relaxed text-stone-300">{children}</div> : null}
    </div>
  );
}

export function PrivateFeedbackForm({
  surface,
  moment,
  invitationId,
  heading,
  questions,
  scale,
  onSuccess,
  onCancel,
}: {
  surface: CustomerVoiceSurface;
  moment: string;
  invitationId: string | null;
  heading: string;
  questions: string[];
  scale: boolean;
  onSuccess: (result: PrivateSaveResult) => void;
  onCancel?: () => void;
}) {
  const keyRef = useRef(newKey());
  const [rating, setRating] = useState<EarlyExperienceRating | null>(null);
  const [answers, setAnswers] = useState<string[]>(() => questions.map(() => ""));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [locked, setLocked] = useState(false);
  const message = composePrivateFeedbackMessage(answers);
  const showSaved =
    message != null &&
    (answers.filter((answer) => normalizeCustomerVoiceText(answer).length > 0).length > 1 ||
      answers.some((answer) => answer !== normalizeCustomerVoiceText(answer) && normalizeCustomerVoiceText(answer).length > 0));

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting || locked) return;
    if (scale && rating == null) {
      setError("Choose the answer that fits best.");
      return;
    }
    if (!scale && !message) {
      setError("Write a short note before sending.");
      return;
    }
    if (message == null && answers.some((answer) => normalizeCustomerVoiceText(answer).length > 0)) {
      setError("That is longer than we can save. Shorten it and try again.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/feedback", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "app",
          type: "friction",
          moment,
          rating: scale ? rating : null,
          message,
          idempotencyKey: keyRef.current,
          invitationId,
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.ok !== true) {
        if (body?.reason === "idempotency_conflict") setLocked(true);
        setError(failureMessage(body?.reason));
        return;
      }
      onSuccess({
        acceptedQuote: typeof body.acceptedQuote === "string" ? body.acceptedQuote : message,
        acceptedRating: typeof body.acceptedRating === "number" ? body.acceptedRating : rating,
      });
    } catch {
      setError("We couldn't save that. Your words are still here.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" data-testid="customer-voice-private-form">
      {heading ? <h3 className="text-base font-bold text-white sm:text-lg">{heading}</h3> : null}
      {scale ? (
        <div role="radiogroup" aria-label="How has your experience with Summitt Mindset been so far?" className="flex flex-wrap gap-2">
          {EARLY_EXPERIENCE_RATINGS.map((choice) => {
            const selected = rating === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setRating(choice.value)}
                className={`min-h-11 rounded-xl border px-3 text-base font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] ${
                  selected
                    ? "border-[#FF892E] bg-[#FF892E]/15 text-white"
                    : "border-white/15 bg-transparent text-stone-200 hover:border-white/30"
                }`}
              >
                {choice.label}
              </button>
            );
          })}
        </div>
      ) : null}
      {questions.map((question, index) => (
        <label key={question} className="block">
          <span className="text-base font-semibold text-stone-100">{question}</span>
          <textarea
            value={answers[index] ?? ""}
            onChange={(event) => {
              const next = answers.slice();
              next[index] = event.target.value;
              setAnswers(next);
            }}
            rows={3}
            className={`${fieldClass(surface)} mt-2`}
          />
        </label>
      ))}
      {showSaved && message ? (
        <div className="rounded-xl border border-white/10 bg-[#1C2C42] p-4">
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#FF892E]">We'll save this</p>
          <p className="mt-2 whitespace-pre-wrap break-words text-base text-stone-100">{message}</p>
        </div>
      ) : null}
      {error ? <p className={utErrorPanel} role="alert">{error}</p> : null}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <button type="submit" className={primaryClass(surface)} disabled={submitting || locked}>
          {submitting ? "Sending…" : "Send"}
        </button>
        {onCancel ? (
          <button type="button" className={surface === "account" ? `${utSecondaryBtn} min-h-11 text-base` : quietButton} onClick={onCancel} disabled={submitting}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

export function StoryForm({
  surface,
  invitationId,
  heading,
  question,
  permissions,
  onSuccess,
  onCancel,
}: {
  surface: CustomerVoiceSurface;
  invitationId: string | null;
  heading: string;
  question: string;
  permissions: "optional" | "hidden";
  onSuccess: (result: StorySaveResult) => void;
  onCancel?: () => void;
}) {
  const keyRef = useRef(newKey());
  const [quote, setQuote] = useState("");
  const [website, setWebsite] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [attribution, setAttribution] = useState<"unset" | "name" | "anonymous">("unset");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [locked, setLocked] = useState(false);
  const storedQuote = normalizeCustomerVoiceText(quote);
  const storedName = normalizeCustomerVoiceText(displayName);
  const permissioned = permissions === "optional" && (website || marketing);
  const tooLong = storedQuote.length > CUSTOMER_VOICE_STORY_MAX;
  const nameTooLong = storedName.length > 80;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting || locked) return;
    if (!storedQuote) {
      setError("Write your story before sending.");
      return;
    }
    if (tooLong || nameTooLong) {
      setError("That is longer than we can save. Shorten it and try again.");
      return;
    }
    if (permissioned && attribution === "unset") {
      setError("Choose a name, or choose to share it without your name.");
      return;
    }
    if (permissioned && attribution === "name" && !storedName) {
      setError("Add the name you want us to use, or choose to share it without your name.");
      return;
    }
    const anonymous = permissioned && attribution === "anonymous";
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/customer-voice/story", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          quote: storedQuote,
          displayName: anonymous ? null : storedName || null,
          anonymousAttribution: anonymous,
          websitePermission: permissions === "optional" ? website : false,
          marketingPermission: permissions === "optional" ? marketing : false,
          idempotencyKey: keyRef.current,
          invitationId,
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.ok !== true) {
        if (body?.reason === "idempotency_conflict") setLocked(true);
        setError(failureMessage(body?.reason));
        return;
      }
      onSuccess({
        disposition: body.disposition === "permissioned" ? "permissioned" : "private",
        acceptedQuote: typeof body.acceptedQuote === "string" ? body.acceptedQuote : storedQuote,
        acceptedDisplayName: typeof body.acceptedDisplayName === "string" ? body.acceptedDisplayName : null,
        anonymousAttribution: body.anonymousAttribution === true,
        websitePermission: body.websitePermission === true,
        marketingPermission: body.marketingPermission === true,
      });
    } catch {
      setError("We couldn't save that. Your words are still here.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" data-testid="customer-voice-story-form" data-consent-version={STORY_CONSENT_VERSION}>
      {heading ? <h3 className="text-base font-bold text-white sm:text-lg">{heading}</h3> : null}
      <label className="block">
        <span className="text-base font-semibold text-stone-100">{question}</span>
        <textarea
          value={quote}
          onChange={(event) => setQuote(event.target.value)}
          rows={5}
          aria-describedby="customer-voice-story-count"
          className={`${fieldClass(surface)} mt-2`}
        />
      </label>
      <p id="customer-voice-story-count" className={`text-sm tabular-nums ${tooLong ? "text-red-300" : "text-stone-400"}`}>
        {storedQuote.length} / {CUSTOMER_VOICE_STORY_MAX}
      </p>
      {permissions === "optional" ? (
        <div className="space-y-3">
          <p className="text-base leading-relaxed text-stone-300">{PERMISSION_OPTIONAL_NOTE}</p>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={website}
              onChange={(event) => setWebsite(event.target.checked)}
              className="mt-1 h-5 w-5 shrink-0 accent-[#FF892E]"
            />
            <span className="text-base leading-relaxed text-stone-100">{WEBSITE_PERMISSION_LABEL}</span>
          </label>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={marketing}
              onChange={(event) => setMarketing(event.target.checked)}
              className="mt-1 h-5 w-5 shrink-0 accent-[#FF892E]"
            />
            <span className="text-base leading-relaxed text-stone-100">{MARKETING_PERMISSION_LABEL}</span>
          </label>
          {permissioned ? (
            <fieldset className="space-y-3">
              <legend className="text-base font-semibold text-white">How should we attribute this?</legend>
              <label className="flex items-start gap-3">
                <input
                  type="radio"
                  name="customer-voice-attribution"
                  checked={attribution === "name"}
                  onChange={() => setAttribution("name")}
                  className="mt-1 h-5 w-5 shrink-0 accent-[#FF892E]"
                />
                <span className="text-base text-stone-100">Use this name</span>
              </label>
              {attribution === "name" ? (
                <input
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  aria-label="Name to show with your story"
                  className={fieldClass(surface)}
                />
              ) : null}
              <label className="flex items-start gap-3">
                <input
                  type="radio"
                  name="customer-voice-attribution"
                  checked={attribution === "anonymous"}
                  onChange={() => setAttribution("anonymous")}
                  className="mt-1 h-5 w-5 shrink-0 accent-[#FF892E]"
                />
                <span className="text-base text-stone-100">Share it without my name</span>
              </label>
            </fieldset>
          ) : null}
        </div>
      ) : (
        <p className="text-base leading-relaxed text-stone-300">This stays private.</p>
      )}
      {storedQuote && !tooLong && (!permissioned || attribution !== "unset") ? (
        <div className="rounded-xl border border-white/10 bg-[#1C2C42] p-4" data-testid="customer-voice-authorization">
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#FF892E]">
            {permissioned ? "What you're authorizing" : "What we'll save"}
          </p>
          <p className="mt-2 whitespace-pre-wrap break-words text-base text-white">{storedQuote}</p>
          {permissioned ? (
            <>
              <p className="mt-2 text-base text-stone-200">
                {attribution === "anonymous" ? "Without your name" : storedName}
              </p>
              <p className="mt-2 text-sm leading-relaxed text-stone-300">
                Website: {website ? "yes" : "no"}. Marketing: {marketing ? "yes" : "no"}.
              </p>
              <p className="mt-2 text-sm leading-relaxed text-stone-400">{REVIEW_BEFORE_PUBLIC_NOTE}</p>
            </>
          ) : (
            <p className="mt-2 text-sm leading-relaxed text-stone-400">This stays private.</p>
          )}
        </div>
      ) : null}
      {nameTooLong ? <p className="text-sm text-red-300">Use 80 characters or fewer for the name.</p> : null}
      {error ? <p className={utErrorPanel} role="alert">{error}</p> : null}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <button type="submit" className={primaryClass(surface)} disabled={submitting || locked}>
          {submitting ? "Sending…" : permissioned ? "Share this story" : "Save privately"}
        </button>
        {onCancel ? (
          <button type="button" className={surface === "account" ? `${utSecondaryBtn} min-h-11 text-base` : quietButton} onClick={onCancel} disabled={submitting}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

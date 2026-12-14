"use client";

import { useEffect, useState } from "react";
import {
  PrivateFeedbackForm,
  StoryForm,
  CustomerVoiceThankYou,
  type PrivateSaveResult,
  type StorySaveResult,
} from "@/components/customer-voice/customer-voice-forms";
import { EARLY_EXPERIENCE_RATINGS } from "@/lib/customer-voice/feedback-contract";
import {
  requestCustomerVoiceInvitation,
  type CustomerVoiceClaim,
} from "@/lib/customer-voice/invitation-client";
import { PRIVATE_QUESTIONS, invitationPrompt, type InvitationPrompt } from "@/lib/customer-voice/prompts";

const primaryButton =
  "inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-[#FF892E] px-4 text-base font-semibold text-white transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] disabled:cursor-not-allowed disabled:bg-stone-600 sm:w-auto";

const quietButton =
  "inline-flex min-h-11 items-center justify-center px-1 text-base font-semibold text-stone-300 underline-offset-4 hover:text-white hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] disabled:opacity-60";

const choiceButton =
  "min-h-11 w-full rounded-xl border border-white/15 px-3 text-left text-base font-semibold text-stone-100 transition hover:border-[#FF892E]/60 hover:bg-[#FF892E]/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]";

function ratingLabel(rating: number | null): string | null {
  return EARLY_EXPERIENCE_RATINGS.find((choice) => choice.value === rating)?.label ?? null;
}

function Thanks({
  story,
  feedback,
}: {
  story: StorySaveResult | null;
  feedback: PrivateSaveResult | null;
}) {
  if (story?.disposition === "permissioned") {
    const attribution = story.anonymousAttribution
      ? "Without your name"
      : story.acceptedDisplayName;
    return (
      <CustomerVoiceThankYou title="Thank you.">
        <p>We'll review this before using it publicly.</p>
        {story.acceptedQuote ? (
          <p className="whitespace-pre-wrap break-words text-white">{story.acceptedQuote}</p>
        ) : null}
        {attribution ? <p>{attribution}</p> : null}
      </CustomerVoiceThankYou>
    );
  }
  const savedRating = ratingLabel(feedback?.acceptedRating ?? null);
  return (
    <CustomerVoiceThankYou title="Thank you.">
      <p>This stays private.</p>
      {savedRating ? <p>Saved as {savedRating}.</p> : null}
      {feedback?.acceptedQuote ? (
        <p className="whitespace-pre-wrap break-words text-white">{feedback.acceptedQuote}</p>
      ) : null}
      {story?.acceptedQuote ? (
        <p className="whitespace-pre-wrap break-words text-white">{story.acceptedQuote}</p>
      ) : null}
    </CustomerVoiceThankYou>
  );
}

export function CustomerVoiceInviteCard({
  claim,
  prompt,
}: {
  claim: Extract<CustomerVoiceClaim, { show: true }>;
  prompt: InvitationPrompt;
}) {
  const [phase, setPhase] = useState<"invite" | "open" | "story" | "private" | "thanks" | "closed">("invite");
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [story, setStory] = useState<StorySaveResult | null>(null);
  const [feedback, setFeedback] = useState<PrivateSaveResult | null>(null);

  useEffect(() => {
    void fetch("/api/customer-voice/invitation/presented", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invitationId: claim.id }),
    }).catch(() => undefined);
  }, [claim.id]);

  async function close(path: "dismiss" | "decline") {
    if (closing) return;
    setClosing(true);
    setError(null);
    try {
      const response = await fetch(`/api/customer-voice/invitation/${path}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invitationId: claim.id }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.ok !== true) {
        setError("We couldn't close this. You can try again.");
        return;
      }
      setPhase("closed");
    } catch {
      setError("We couldn't close this. You can try again.");
    } finally {
      setClosing(false);
    }
  }

  if (phase === "closed") return null;

  const moment =
    prompt.flow === "early"
      ? "early_private_feedback"
      : prompt.flow === "long_term"
        ? "long_term_private_feedback"
        : prompt.flow === "improvement"
          ? claim.milestoneKey.startsWith("alternate_private_")
            ? "alternate_private_feedback"
            : "improvement_private_feedback"
          : null;

  return (
    <section
      className="mb-5 rounded-2xl border border-white/10 bg-[#162131] px-4 py-4 sm:mb-6 sm:px-5"
      data-testid="customer-voice-invitation"
    >
      {phase !== "thanks" ? (
        <div className="flex items-start gap-3">
          <h2 className="min-w-0 flex-1 text-base font-bold text-white sm:text-lg">{prompt.heading}</h2>
          <button
            type="button"
            aria-label="Dismiss"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-xl leading-none text-stone-300 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E]"
            onClick={() => void close("dismiss")}
            disabled={closing}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      ) : null}
      {phase === "invite" ? (
        <>
          <p className="mt-1.5 text-base leading-relaxed text-stone-300">{prompt.invitation}</p>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
            <button type="button" className={primaryButton} onClick={() => setPhase("open")}>
              {prompt.primaryLabel}
            </button>
            <button type="button" className={quietButton} onClick={() => void close("decline")} disabled={closing}>
              Not right now
            </button>
          </div>
        </>
      ) : null}
      {phase === "open" && prompt.flow === "progress" ? (
        <div className="mt-4 space-y-2">
          <p className="text-base leading-relaxed text-stone-300">{prompt.invitation}</p>
          <button type="button" className={choiceButton} onClick={() => setPhase("story")}>
            Yes, absolutely!
          </button>
          <button type="button" className={choiceButton} onClick={() => setPhase("private")}>
            Somewhat
          </button>
          <button type="button" className={choiceButton} onClick={() => setPhase("private")}>
            Not yet
          </button>
        </div>
      ) : null}
      {phase === "open" && moment ? (
        <div className="mt-4">
          <PrivateFeedbackForm
            surface="victory"
            moment={moment}
            invitationId={claim.id}
            heading={prompt.flow === "early" ? prompt.invitation : ""}
            questions={
              prompt.flow === "early"
                ? [PRIVATE_QUESTIONS.early]
                : prompt.flow === "long_term"
                  ? [PRIVATE_QUESTIONS.valuable, PRIVATE_QUESTIONS.better]
                  : [PRIVATE_QUESTIONS.improvement]
            }
            scale={prompt.flow === "early"}
            onSuccess={(result) => {
              setFeedback(result);
              setPhase("thanks");
            }}
            onCancel={() => setPhase("invite")}
          />
        </div>
      ) : null}
      {phase === "story" ? (
        <div className="mt-4">
          <StoryForm
            surface="victory"
            invitationId={claim.id}
            heading="We'd love to hear your story."
            question={prompt.storyQuestion}
            permissions="optional"
            onSuccess={(result) => {
              setStory(result);
              setPhase("thanks");
            }}
            onCancel={() => setPhase(prompt.flow === "progress" ? "open" : "invite")}
          />
        </div>
      ) : null}
      {phase === "private" ? (
        <div className="mt-4">
          <StoryForm
            surface="victory"
            invitationId={claim.id}
            heading="Help us make this more valuable."
            question={PRIVATE_QUESTIONS.constructive}
            permissions="hidden"
            onSuccess={(result) => {
              setStory(result);
              setPhase("thanks");
            }}
            onCancel={() => setPhase("open")}
          />
        </div>
      ) : null}
      {phase === "open" && (prompt.flow === "story") ? (
        <div className="mt-4">
          <StoryForm
            surface="victory"
            invitationId={claim.id}
            heading=""
            question={prompt.storyQuestion}
            permissions="optional"
            onSuccess={(result) => {
              setStory(result);
              setPhase("thanks");
            }}
            onCancel={() => setPhase("invite")}
          />
        </div>
      ) : null}
      {phase === "thanks" ? <Thanks story={story} feedback={feedback} /> : null}
      {error ? <p className="mt-3 text-base text-red-300" role="alert">{error}</p> : null}
    </section>
  );
}

export function CustomerVoiceInvitation() {
  const [claim, setClaim] = useState<CustomerVoiceClaim | null>(null);

  useEffect(() => {
    let alive = true;
    void requestCustomerVoiceInvitation().then((result) => {
      if (alive) setClaim(result);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!claim?.show) return null;
  const prompt = invitationPrompt(claim.milestoneKey, claim.kind);
  if (!prompt) return null;
  return <CustomerVoiceInviteCard claim={claim} prompt={prompt} />;
}

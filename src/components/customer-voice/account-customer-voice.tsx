"use client";

import { useEffect, useState } from "react";
import {
  PrivateFeedbackForm,
  StoryForm,
  CustomerVoiceThankYou,
  type StorySaveResult,
} from "@/components/customer-voice/customer-voice-forms";
import { PRIVATE_QUESTIONS, WITHDRAWAL_LIMIT_NOTE } from "@/lib/customer-voice/prompts";
import { utErrorPanel, utSecondaryBtn } from "@/components/utility-page-visual";

type SharedStory = {
  id: string;
  quote: string;
  displayName: string | null;
  anonymousAttribution: boolean;
  websitePermission: boolean;
  marketingPermission: boolean;
  withdrawn: boolean;
};

type Panel = "none" | "feedback" | "story" | "thanks";

export function AccountCustomerVoice() {
  const [panel, setPanel] = useState<Panel>("none");
  const [thanks, setThanks] = useState<string>("");
  const [storyResult, setStoryResult] = useState<StorySaveResult | null>(null);
  const [preference, setPreference] = useState<"loading" | "ready" | "unavailable">("loading");
  const [optedOut, setOptedOut] = useState(false);
  const [savingPreference, setSavingPreference] = useState(false);
  const [preferenceNote, setPreferenceNote] = useState<string | null>(null);
  const [stories, setStories] = useState<SharedStory[] | null>(null);
  const [storiesError, setStoriesError] = useState(false);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void fetch("/api/customer-voice/preferences", { credentials: "same-origin" })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!alive) return;
        if (!response.ok || !body?.ok) {
          setPreference("unavailable");
          return;
        }
        setOptedOut(body.proactiveOptOut === true);
        setPreference("ready");
      })
      .catch(() => {
        if (alive) setPreference("unavailable");
      });
    void fetch("/api/customer-voice/stories", { credentials: "same-origin" })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!alive) return;
        if (!response.ok || !body?.ok || !Array.isArray(body.stories)) {
          setStoriesError(true);
          setStories([]);
          return;
        }
        setStories(body.stories as SharedStory[]);
      })
      .catch(() => {
        if (!alive) return;
        setStoriesError(true);
        setStories([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function savePreference(next: boolean) {
    if (savingPreference) return;
    setSavingPreference(true);
    setPreferenceNote(null);
    try {
      const response = await fetch("/api/customer-voice/preferences", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proactiveOptOut: next }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) {
        setPreferenceNote("We couldn't save that preference. Try again.");
        return;
      }
      setOptedOut(next);
      setPreferenceNote("Saved.");
    } catch {
      setPreferenceNote("We couldn't save that preference. Try again.");
    } finally {
      setSavingPreference(false);
    }
  }

  async function withdraw(story: SharedStory, scope: "website" | "marketing" | "all") {
    const token = `${story.id}:${scope}`;
    if (withdrawing) return;
    setWithdrawing(token);
    setWithdrawError(null);
    try {
      const response = await fetch("/api/customer-voice/withdraw", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ testimonialId: story.id, scope }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) {
        setWithdrawError(
          body?.reason === "not_found"
            ? "That story is no longer available."
            : "We couldn't update that permission. Try again."
        );
        return;
      }
      setStories((current) =>
        (current ?? []).map((row) => {
          if (row.id !== story.id) return row;
          const websitePermission = scope === "marketing" ? row.websitePermission : false;
          const marketingPermission = scope === "website" ? row.marketingPermission : false;
          return {
            ...row,
            websitePermission,
            marketingPermission,
            withdrawn: !websitePermission && !marketingPermission ? true : row.withdrawn,
          };
        })
      );
    } catch {
      setWithdrawError("We couldn't update that permission. Try again.");
    } finally {
      setWithdrawing(null);
    }
  }

  const visibleStories = (stories ?? []).filter(
    (story) => story.websitePermission || story.marketingPermission || story.withdrawn
  );

  return (
    <div className="space-y-5" data-testid="account-customer-voice">
      {panel === "none" ? (
        <div className="flex flex-col gap-3">
          <button type="button" className={`${utSecondaryBtn} min-h-11 text-base`} onClick={() => setPanel("feedback")}>
            Share feedback
          </button>
          <p className="text-base leading-relaxed text-stone-300">{PRIVATE_QUESTIONS.voluntary}</p>
          <button type="button" className={`${utSecondaryBtn} min-h-11 text-base`} onClick={() => setPanel("story")}>
            Share your story
          </button>
          <p className="text-base leading-relaxed text-stone-300">{PRIVATE_QUESTIONS.storyInvite}</p>
        </div>
      ) : null}
      {panel === "feedback" ? (
        <PrivateFeedbackForm
          surface="account"
          moment="voluntary_private_feedback"
          invitationId={null}
          heading="Share feedback"
          questions={[PRIVATE_QUESTIONS.voluntary]}
          scale={false}
          onSuccess={() => {
            setThanks("Thank you. This stays private.");
            setPanel("thanks");
          }}
          onCancel={() => setPanel("none")}
        />
      ) : null}
      {panel === "story" ? (
        <StoryForm
          surface="account"
          invitationId={null}
          heading="Share your story"
          question={PRIVATE_QUESTIONS.storyInvite}
          permissions="optional"
          onSuccess={(result) => {
            setStoryResult(result);
            setPanel("thanks");
          }}
          onCancel={() => setPanel("none")}
        />
      ) : null}
      {panel === "thanks" ? (
        <CustomerVoiceThankYou title="Thank you.">
          {storyResult?.disposition === "permissioned" ? (
            <>
              <p>We'll review this before using it publicly.</p>
              {storyResult.acceptedQuote ? (
                <p className="whitespace-pre-wrap break-words text-white">{storyResult.acceptedQuote}</p>
              ) : null}
              <p>
                {storyResult.anonymousAttribution
                  ? "Without your name"
                  : storyResult.acceptedDisplayName}
              </p>
            </>
          ) : (
            <p>{thanks || "This stays private."}</p>
          )}
        </CustomerVoiceThankYou>
      ) : null}

      <div className="border-t border-white/10 pt-5">
        <h3 className="text-base font-bold text-white">Feedback and story preferences</h3>
        {preference === "loading" ? <p className="mt-2 text-base text-stone-400">Loading preference…</p> : null}
        {preference === "unavailable" ? (
          <p className="mt-2 text-base text-stone-300">We couldn't load your invitation preference.</p>
        ) : null}
        {preference === "ready" ? (
          <label className="mt-3 flex items-start gap-3">
            <input
              type="checkbox"
              checked={optedOut}
              disabled={savingPreference}
              onChange={(event) => void savePreference(event.target.checked)}
              className="mt-1 h-5 w-5 shrink-0 accent-[#FF892E]"
            />
            <span className="text-base leading-relaxed text-stone-100">
              Don't show automatic invitations in the Victory Room. You can still share feedback and stories here.
            </span>
          </label>
        ) : null}
        {preferenceNote ? <p className="mt-2 text-base text-stone-300">{preferenceNote}</p> : null}
      </div>

      {visibleStories.length > 0 ? (
        <div className="border-t border-white/10 pt-5">
          <h3 className="text-base font-bold text-white">Manage shared stories</h3>
          <p className="mt-2 text-base leading-relaxed text-stone-300">{WITHDRAWAL_LIMIT_NOTE}</p>
          <div className="mt-4 space-y-4">
            {visibleStories.map((story) => (
              <article key={story.id} className="rounded-xl border border-white/10 bg-[#1C2C42] p-4">
                <p className="whitespace-pre-wrap break-words text-base text-white">{story.quote}</p>
                <p className="mt-2 text-sm text-stone-300">
                  {story.anonymousAttribution
                    ? "Without your name"
                    : story.displayName || "No public name"}
                </p>
                <p className="mt-1 text-sm text-stone-400">
                  Website: {story.websitePermission ? "allowed" : "not allowed"}. Marketing:{" "}
                  {story.marketingPermission ? "allowed" : "not allowed"}.
                </p>
                {story.websitePermission || story.marketingPermission ? (
                  <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                    {story.websitePermission ? (
                      <button
                        type="button"
                        className={`${utSecondaryBtn} min-h-11 text-base`}
                        disabled={withdrawing != null}
                        onClick={() => void withdraw(story, "website")}
                      >
                        Stop website use
                      </button>
                    ) : null}
                    {story.marketingPermission ? (
                      <button
                        type="button"
                        className={`${utSecondaryBtn} min-h-11 text-base`}
                        disabled={withdrawing != null}
                        onClick={() => void withdraw(story, "marketing")}
                      >
                        Stop marketing use
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`${utSecondaryBtn} min-h-11 text-base`}
                      disabled={withdrawing != null}
                      onClick={() => void withdraw(story, "all")}
                    >
                      Stop all future use
                    </button>
                  </div>
                ) : (
                  <p className="mt-2 text-sm text-stone-300">Future permission has been withdrawn.</p>
                )}
              </article>
            ))}
          </div>
          {withdrawError ? <p className={`${utErrorPanel} mt-3`} role="alert">{withdrawError}</p> : null}
        </div>
      ) : null}
      {storiesError && visibleStories.length === 0 ? (
        <p className="text-base text-stone-300">We couldn't load your shared stories.</p>
      ) : null}
    </div>
  );
}

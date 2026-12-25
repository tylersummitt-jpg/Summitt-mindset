"use client";

import {
  UserProfile,
  SignedIn,
  SignedOut,
  RedirectToSignIn,
  useUser,
} from "@clerk/nextjs";
import Link from "next/link";
import CanonicalSignOutLink from "@/components/native-app/CanonicalSignOutLink";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { AccountCustomerVoice } from "@/components/customer-voice/account-customer-voice";
import DailyTextsSection from "@/components/daily-texts-section";
import ManageMembershipButton from "@/components/manage-membership-button";
import ResumeMembershipButton from "@/components/resume-membership-button";
import {
  VrIconChevron,
  VrIconIdentity,
  VrIconInfo,
  VrIconProof,
  VrIconStar,
  VrIconTrophy,
} from "@/components/VictoryRoomIcons";
import { vrAccentLink, vrBody } from "@/components/victory-room-visual";
import { SUBSCRIBE_AGAIN_HREF } from "@/lib/subscribe-again-eligibility";
import {
  ACCOUNT_DELETION_SUPPORT_EMAIL_DISPLAY,
  ACCOUNT_DELETION_SUPPORT_EMAIL_HREF,
} from "@/lib/legal/account-deletion-public-availability";
import {
  utClerkShell,
  utPageCanvas,
  utPageInnerAccount,
  utPageTitle,
  utSecondaryBtn,
} from "@/components/utility-page-visual";

const summaryClass =
  "flex min-h-[4.5rem] w-full cursor-pointer list-none items-center gap-3 px-4 py-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131] [&::-webkit-details-marker]:hidden";

export function isClerkProfileHash(hash: string): boolean {
  return /^#\/[A-Za-z0-9/_-]*$/.test(hash);
}

function AccountCard({
  title,
  description,
  icon,
  autoOpen = false,
  children,
}: {
  title: string;
  description: string;
  icon: ReactNode;
  autoOpen?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const didAutoOpen = useRef(false);

  useEffect(() => {
    if (!autoOpen || didAutoOpen.current || !ref.current) return;
    didAutoOpen.current = true;
    ref.current.open = true;
  }, [autoOpen]);

  return (
    <details
      ref={ref}
      className="group overflow-hidden rounded-2xl border border-white/10 bg-[#162131]"
    >
      <summary className={summaryClass}>
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#FF892E]/15 text-[#FF892E]">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <h2 className="text-xl font-bold text-white sm:text-2xl">{title}</h2>
          <p className="mt-0.5 text-base leading-snug text-stone-300">{description}</p>
        </span>
        <VrIconChevron className="h-6 w-6 shrink-0 text-[#FF892E] motion-safe:transition-transform group-open:rotate-180" />
      </summary>
      <div className="border-t border-white/10 px-4 py-5 text-base sm:px-5">{children}</div>
    </details>
  );
}

function TextInstruction({ sentence, word }: { sentence: string; word: string }) {
  const splitAt = sentence.indexOf(word);
  if (splitAt < 0) return <p className={vrBody}>{sentence}</p>;
  return (
    <p className={vrBody}>
      {sentence.slice(0, splitAt)}
      <strong className="text-white">{word}</strong>
      {sentence.slice(splitAt + word.length)}
    </p>
  );
}

function capitalizeDisplay(s: string): string {
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function AccountMembershipRows() {
  const { user, isLoaded } = useUser();
  const md = user?.publicMetadata as Record<string, unknown> | undefined;

  const planRaw = md?.summittPlan;
  const planStr = typeof planRaw === "string" ? planRaw : "";
  const subscribed = md?.summittSubscribed === true;
  const isPaused = planStr === "paused";

  let status: string;
  if (!isLoaded) {
    status = "—";
  } else if (isPaused) {
    status = "Paused";
  } else if (subscribed) {
    status = "Active";
  } else {
    status = "Inactive";
  }

  let plan: string;
  if (!isLoaded) {
    plan = "—";
  } else if (planStr === "monthly") {
    plan = "Monthly";
  } else if (planStr === "yearly" || planStr === "annual") {
    plan = "Yearly";
  } else if (isPaused) {
    plan = "Paused";
  } else if (planStr.trim() !== "") {
    plan = capitalizeDisplay(planStr);
  } else {
    plan = "Unknown";
  }

  return (
    <div className="space-y-3">
      <div className="grid w-fit max-w-full grid-cols-[auto_auto] gap-x-8 gap-y-2 text-base">
        <span className="text-stone-400">Membership Status</span>
        <span className="font-semibold text-stone-100">{status}</span>
        <span className="text-stone-400">Plan</span>
        <span className="font-semibold text-stone-100">{plan}</span>
      </div>
      {isPaused ? (
        <div className="max-w-md space-y-3">
          <p className="text-base leading-relaxed text-stone-200">
            Your membership is paused. Resume to continue on your existing plan.
          </p>
          <ResumeMembershipButton variant="account" />
        </div>
      ) : null}
    </div>
  );
}

function UpdatePaymentMethodButton() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleUpdatePaymentMethod() {
    if (loading) return;
    setLoading(true);
    setError(null);

    try {
      const res = await fetch("/api/stripe/customer-portal", {
        method: "POST",
        credentials: "include",
      });
      const body = await res.json().catch(() => ({}));
      const url = typeof body?.url === "string" ? body.url : "";
      let portalUrl: URL | null = null;
      try {
        portalUrl = new URL(url);
      } catch {
        portalUrl = null;
      }
      if (
        !res.ok ||
        portalUrl?.protocol !== "https:" ||
        portalUrl.hostname !== "billing.stripe.com"
      ) {
        setError("We couldn’t open payment update right now. Please try again.");
        setLoading(false);
        return;
      }
      window.location.assign(portalUrl.toString());
    } catch {
      setError("We couldn’t open payment update right now. Please try again.");
      setLoading(false);
    }
  }

  return (
    <div className="flex w-full flex-col gap-2">
      <button
        type="button"
        onClick={handleUpdatePaymentMethod}
        disabled={loading}
        className={`${utSecondaryBtn} min-h-12 w-full text-base sm:w-auto`}
        data-testid="update-payment-method"
      >
        {loading ? "Opening…" : "Update payment method"}
      </button>
      {error ? (
        <p className="max-w-md break-words text-base text-red-400">{error}</p>
      ) : null}
    </div>
  );
}

function AccountTopCard({
  dangerZone,
  showDailyTexts = false,
  showSubscribeAgain = false,
  showUpdatePaymentMethod = false,
}: {
  dangerZone?: ReactNode;
  showDailyTexts?: boolean;
  showSubscribeAgain?: boolean;
  showUpdatePaymentMethod?: boolean;
}) {
  const { user, isLoaded } = useUser();
  const md = user?.publicMetadata as Record<string, unknown> | undefined;
  const isPaused = isLoaded && md?.summittPlan === "paused";
  const [openProfileForHash, setOpenProfileForHash] = useState(false);

  useEffect(() => {
    setOpenProfileForHash(isClerkProfileHash(window.location.hash));
  }, []);

  const membershipDescription = dangerZone
    ? "Manage your membership, billing, or delete your account."
    : "Manage your Summitt Mindset membership.";

  return (
    <>
      <SignedIn>
        <main className={utPageCanvas}>
          <div className={`${utPageInnerAccount} gap-5`}>
            <header className="text-center">
              <h1 className={utPageTitle}>Account</h1>
            </header>

            <AccountCard
              title="Need Help?"
              description="We're here for you."
              icon={<VrIconInfo className="h-6 w-6" />}
            >
              <p className={vrBody}>
                Email us anytime —{" "}
                <a href={ACCOUNT_DELETION_SUPPORT_EMAIL_HREF} className={`${vrAccentLink} break-all`}>
                  {ACCOUNT_DELETION_SUPPORT_EMAIL_DISPLAY}
                </a>
              </p>
              <p className={vrBody}>
                <a href="/onboarding/sms">Check my setup</a>
              </p>
            </AccountCard>

            {showDailyTexts ? <DailyTextsSection /> : null}

            <AccountCard
              title="Text Messages"
              description="Stop, start or get help with texts."
              icon={<VrIconProof className="h-6 w-6" />}
            >
              <div className="space-y-3">
                <TextInstruction sentence="Text STOP to stop text messages." word="STOP" />
                <TextInstruction sentence="Text START to resume text messages." word="START" />
                <TextInstruction sentence="Text HELP for info." word="HELP" />
              </div>
            </AccountCard>

            <AccountCard
              title="Help us improve"
              description="Feedback, your story, and what we can share."
              icon={<VrIconTrophy className="h-6 w-6" />}
            >
              <AccountCustomerVoice />
            </AccountCard>

            <AccountCard
              title="Profile & Security"
              description="Manage your personal information."
              icon={<VrIconIdentity className="h-6 w-6" />}
              autoOpen={openProfileForHash}
            >
              <div className={utClerkShell}>
                <UserProfile />
              </div>
            </AccountCard>

            <AccountCard
              title="Membership"
              description={membershipDescription}
              icon={<VrIconStar className="h-6 w-6" />}
              autoOpen={isPaused}
            >
              <div className="space-y-5">
                <AccountMembershipRows />
                <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
                  <CanonicalSignOutLink className={`${utSecondaryBtn} min-h-12 text-base`}>
                    Sign out
                  </CanonicalSignOutLink>
                  {showSubscribeAgain ? (
                    <Link
                      href={SUBSCRIBE_AGAIN_HREF}
                      className={`${utSecondaryBtn} min-h-12 text-base`}
                      data-testid="subscribe-again"
                    >
                      Subscribe Again
                    </Link>
                  ) : null}
                  {!isPaused && !showSubscribeAgain ? (
                    <div className="w-full sm:w-auto [&>div]:w-full sm:[&>div]:w-auto [&_button]:w-full sm:[&_button]:w-auto [&_button]:min-h-12 [&_button]:border-white/20 [&_button]:bg-transparent [&_button]:text-base [&_button]:text-stone-100 [&_button]:hover:bg-white [&_button]:hover:text-gray-900">
                      <ManageMembershipButton />
                    </div>
                  ) : null}
                  {showUpdatePaymentMethod ? <UpdatePaymentMethodButton /> : null}
                </div>
                {dangerZone ? (
                  <div className="border-t border-white/10 pt-5">
                    <section data-testid="account-danger-zone-slot">{dangerZone}</section>
                  </div>
                ) : null}
              </div>
            </AccountCard>
          </div>
        </main>
      </SignedIn>

      <SignedOut>
        <RedirectToSignIn />
      </SignedOut>
    </>
  );
}

export default function UserAccountClient(props: {
  dangerZone?: ReactNode;
  showDailyTexts?: boolean;
  showSubscribeAgain?: boolean;
  showUpdatePaymentMethod?: boolean;
}) {
  return <AccountTopCard {...props} />;
}

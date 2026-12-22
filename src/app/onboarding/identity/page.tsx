import type { ReactElement } from "react";
import { headers } from "next/headers";
import { currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import OnboardingProgress from "@/components/onboarding-progress";
import { scheduleOnboardingDiagnostic } from "@/lib/onboarding-journey-diagnostics.server";
import { requireOnboardingSobPath } from "@/lib/onboarding-sob-page-guard";
import { noteOnboardingReached } from "@/lib/stripe-first-checkout/signup-diagnostics";
import { supabaseServer } from "@/lib/supabase-server";
import { normalizeIngredientIds } from "@/lib/onboarding-identity-templates";
import { loadActiveOnboardingImportantPeople } from "@/lib/onboarding-persist-identity";
import {
  normalizeOnboardingGoalText,
  preserveExactTimestamp,
  type OnboardingIdentitySaveStart,
} from "@/lib/onboarding-review-revision";
import IdentityClient from "./identity-client";

export const dynamic = "force-dynamic";

function noteIdentityLoadFailure(clerkUserId: string): void {
  try {
    scheduleOnboardingDiagnostic({
      clerkUserId,
      step: "identity",
      outcome: "load_failed",
      errorCode: "render_failed",
      journeyId: "server",
      attemptId: crypto.randomUUID(),
      source: "server",
    });
  } catch {
    // A missing diagnostic must not hide the reload message.
  }
}

function IdentityLoadError({ clerkUserId }: { clerkUserId: string }): ReactElement {
  noteIdentityLoadFailure(clerkUserId);
  return (
    <div>
      <OnboardingProgress currentStep={1} />
      <h1 className="text-3xl font-bold mb-3">My Identity</h1>
      <p className="text-gray-700">Could not load your identity. Reload this page to try again.</p>
    </div>
  );
}

export default async function IdentityPage(): Promise<ReactElement> {
  const user = await currentUser();

  if (!user) {
    redirect("/sign-in");
  }

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  await requireOnboardingSobPath(user.id, md, "/onboarding/identity");
  await noteOnboardingReached(user.id);
  scheduleOnboardingDiagnostic({
    clerkUserId: user.id,
    step: "identity",
    outcome: "step_reached",
    journeyId: "server",
    attemptId: crypto.randomUUID(),
    userAgent: (await headers()).get("user-agent"),
    source: "server",
  });

  const { data: profile, error: profileError } = await supabaseServer
    .from("user_profiles")
    .select("preferred_name, identity_anchor_text, active_identity_version_id, responsibility")
    .eq("clerk_user_id", user.id)
    .maybeSingle();

  if (profileError) {
    return <IdentityLoadError clerkUserId={user.id} />;
  }

  const versionId =
    typeof profile?.active_identity_version_id === "string"
      ? profile.active_identity_version_id
      : null;

  if (!versionId) {
    const { data: historyRows, error: historyError } = await supabaseServer
      .from("user_identity_version")
      .select("id")
      .eq("clerk_user_id", user.id)
      .limit(1);

    if (historyError || !Array.isArray(historyRows)) {
      return <IdentityLoadError clerkUserId={user.id} />;
    }
    if (historyRows.length > 0) {
      return <IdentityLoadError clerkUserId={user.id} />;
    }

    const people = await loadActiveOnboardingImportantPeople(user.id);
    if (!people.ok) {
      return <IdentityLoadError clerkUserId={user.id} />;
    }

    const saveStart: OnboardingIdentitySaveStart = {
      kind: "empty",
      clerkUserId: user.id,
      importantPeople: people.people,
    };

    return (
      <div>
        <OnboardingProgress currentStep={1} />
        <IdentityClient
          key={`empty:${user.id}`}
          initialPreferredName={
            typeof profile?.preferred_name === "string" ? profile.preferred_name : null
          }
          initialIdentityAnchor={null}
          initialIngredientIds={[]}
          initialOtherText={null}
          initialImportantPeople={people.people}
          initialIntakeOrigin="user_written"
          initialUseMineAnyway={false}
          onboardingSaveStart={saveStart}
        />
      </div>
    );
  }

  const { data: version, error: versionError } = await supabaseServer
    .from("user_identity_version")
    .select(
      "id, clerk_user_id, identity_anchor_text, ingredient_ids, other_text, intake_origin, use_mine_anyway, is_active, updated_at"
    )
    .eq("id", versionId)
    .eq("clerk_user_id", user.id)
    .maybeSingle();

  if (versionError) {
    return <IdentityLoadError clerkUserId={user.id} />;
  }

  const identityUpdatedAt = preserveExactTimestamp(version?.updated_at);
  const versionAnchor =
    typeof version?.identity_anchor_text === "string" ? version.identity_anchor_text : "";
  const profileAnchor =
    typeof profile?.identity_anchor_text === "string" ? profile.identity_anchor_text : "";

  if (
    !version?.id ||
    version.clerk_user_id !== user.id ||
    version.is_active !== true ||
    !identityUpdatedAt ||
    !normalizeOnboardingGoalText(versionAnchor) ||
    normalizeOnboardingGoalText(profileAnchor) !== normalizeOnboardingGoalText(versionAnchor) ||
    (version.intake_origin !== "user_written" &&
      version.intake_origin !== "generated" &&
      version.intake_origin !== "template") ||
    typeof version.use_mine_anyway !== "boolean" ||
    typeof profile?.preferred_name !== "string"
  ) {
    return <IdentityLoadError clerkUserId={user.id} />;
  }

  const people = await loadActiveOnboardingImportantPeople(user.id);
  if (!people.ok) {
    return <IdentityLoadError clerkUserId={user.id} />;
  }
  const importantPeople = people.people;

  const ingredientIds = normalizeIngredientIds(version.ingredient_ids);
  const otherText =
    typeof version.other_text === "string" && version.other_text.trim()
      ? version.other_text.trim()
      : null;
  const responsibility =
    typeof profile.responsibility === "string" && profile.responsibility.trim()
      ? profile.responsibility.trim()
      : null;

  const saveStart: OnboardingIdentitySaveStart = {
    kind: "existing",
    clerkUserId: user.id,
    versionId: version.id,
    preferredName: profile.preferred_name,
    identityAnchor: versionAnchor,
    identityUpdatedAt,
    ingredientIds,
    otherText,
    intakeOrigin: version.intake_origin,
    useMineAnyway: version.use_mine_anyway,
    importantPeople,
    responsibility,
  };

  return (
    <div>
      <OnboardingProgress currentStep={1} />
      <IdentityClient
        key={`${user.id}:${version.id}:${identityUpdatedAt}`}
        initialPreferredName={profile.preferred_name}
        initialIdentityAnchor={versionAnchor}
        initialIngredientIds={ingredientIds}
        initialOtherText={otherText}
        initialImportantPeople={importantPeople}
        initialIntakeOrigin={version.intake_origin}
        initialUseMineAnyway={version.use_mine_anyway}
        onboardingSaveStart={saveStart}
      />
    </div>
  );
}

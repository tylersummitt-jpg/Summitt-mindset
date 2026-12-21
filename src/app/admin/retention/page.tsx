import { requireTylerAdmin, isTylerOwnerSession } from "@/lib/auth/require-tyler-admin";
import { loadCancellationComments, type CancellationCommentView } from "@/lib/cancellation-comments.server";
import {
  loadDeletionComments,
  type DeletionCommentView,
} from "@/lib/account-deletion/account-deletion-comment.server";
import { loadOperatingSnapshot } from "@/lib/admin-operating-snapshot.server";
import { loadAuthRestoreAdminSummary } from "@/lib/auth-restore-diagnostic.server";
import type { AuthRestoreAdminSummary } from "@/lib/auth-restore-diagnostic";
import { loadOnboardingHealth } from "@/lib/admin-onboarding-health.server";
import type { OnboardingHealthView } from "@/lib/admin-onboarding-health-display";

import { OperatingScreen } from "../operating-screen";

export const dynamic = "force-dynamic";

export default async function AdminRetentionPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireTylerAdmin();
  const canGenerateReport = await isTylerOwnerSession();
  const resolved = searchParams ? await searchParams : {};
  const snapshot = await loadOperatingSnapshot({ searchParams: resolved });
  let cancellationComments: CancellationCommentView = { status: "unavailable" };
  try {
    cancellationComments = await loadCancellationComments();
  } catch {
    cancellationComments = { status: "unavailable" };
  }
  let deletionComments: DeletionCommentView = { status: "unavailable" };
  try {
    deletionComments = await loadDeletionComments();
  } catch {
    deletionComments = { status: "unavailable" };
  }
  const authWindow =
    snapshot.range === "today"
      ? { days: 1, label: "Today" }
      : snapshot.range === "last_30"
        ? { days: 30, label: "Last 30 days" }
        : snapshot.range === "all_time"
          ? { days: 120, label: "Last 120 days" }
          : { days: 7, label: "Last 7 days" };
  let authRestore: AuthRestoreAdminSummary = {
    status: "unavailable",
    windowDays: authWindow.days,
    windowLabel: authWindow.label,
    platforms: [],
    recentIosPrompts: [],
  };
  try {
    authRestore = await loadAuthRestoreAdminSummary(undefined, authWindow);
  } catch {
    authRestore = {
      status: "unavailable",
      windowDays: authWindow.days,
      windowLabel: authWindow.label,
      platforms: [],
      recentIosPrompts: [],
    };
  }
  let onboardingHealth: OnboardingHealthView = {
    status: "unavailable",
    reason: "receipt_unreadable",
  };
  try {
    onboardingHealth = await loadOnboardingHealth();
  } catch {
    onboardingHealth = { status: "unavailable", reason: "receipt_unreadable" };
  }
  return (
    <OperatingScreen
      focus="retention"
      snapshot={snapshot}
      canGenerateReport={canGenerateReport}
      cancellationComments={cancellationComments}
      deletionComments={deletionComments}
      authRestore={authRestore}
      onboardingHealth={onboardingHealth}
    />
  );
}

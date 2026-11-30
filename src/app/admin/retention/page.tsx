import { requireTylerAdmin, isTylerOwnerSession } from "@/lib/auth/require-tyler-admin";
import { loadCancellationComments, type CancellationCommentView } from "@/lib/cancellation-comments.server";
import {
  loadDeletionComments,
  type DeletionCommentView,
} from "@/lib/account-deletion/account-deletion-comment.server";
import { loadOperatingSnapshot } from "@/lib/admin-operating-snapshot.server";
import { loadAuthRestoreAdminSummary } from "@/lib/auth-restore-diagnostic.server";
import type { AuthRestoreAdminSummary } from "@/lib/auth-restore-diagnostic";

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
  let authRestore: AuthRestoreAdminSummary = {
    status: "unavailable",
    windowDays: 7,
    platforms: [],
    recentIosPrompts: [],
  };
  try {
    authRestore = await loadAuthRestoreAdminSummary();
  } catch {
    authRestore = { status: "unavailable", windowDays: 7, platforms: [], recentIosPrompts: [] };
  }
  return (
    <OperatingScreen
      focus="retention"
      snapshot={snapshot}
      canGenerateReport={canGenerateReport}
      cancellationComments={cancellationComments}
      deletionComments={deletionComments}
      authRestore={authRestore}
    />
  );
}

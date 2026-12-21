"use client";

import { useMemo, useState } from "react";

import {
  ONBOARDING_HEALTH_COMMUNICATION_LABEL,
  ONBOARDING_HEALTH_PAGE_SIZE,
  ONBOARDING_HEALTH_SETUP_LABEL,
  onboardingHealthMemberMatchesSearch,
  type OnboardingHealthSetupState,
  type OnboardingHealthView,
} from "@/lib/admin-onboarding-health-display";

export function OnboardingHealthSection({ view }: { view: OnboardingHealthView }) {
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState<"all" | OnboardingHealthSetupState>("all");
  const [search, setSearch] = useState("");

  const filtered = useMemo(() => {
    if (view.status !== "ready") return [];
    return view.members.filter((member) => {
      if (filter !== "all" && member.setupState !== filter) return false;
      return onboardingHealthMemberMatchesSearch(member, search);
    });
  }, [filter, search, view]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / ONBOARDING_HEALTH_PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const start = safePage * ONBOARDING_HEALTH_PAGE_SIZE;
  const visible = filtered.slice(start, start + ONBOARDING_HEALTH_PAGE_SIZE);

  return (
    <section className="space-y-3 rounded border border-gray-200 bg-white px-4 py-4 text-sm text-gray-800">
      <h2 className="text-xl font-semibold text-gray-900">Onboarding Health</h2>
      <p>
        These rows use saved setup, receipts, consent, schedule, draft, and send-event facts.
        Missing records are not treated as abandonment. A draft, protected occurrence, reservation,
        or populated SID is not confirmed delivery.
      </p>
      {view.status === "unavailable" ? (
        <p>Onboarding Health could not be read. That is not zero, and the rest of retention administration is unchanged.</p>
      ) : (
        <>
          {!view.clerkListAvailable ? (
            <p>The currently subscribed Clerk list could not be read. Pending receipts are still shown.</p>
          ) : null}
          {view.members.length === 0 ? <p>No onboarding-health members are currently listed.</p> : null}
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-600">
            <label>
              Search{" "}
              <input
                className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800"
                type="search"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(0);
                }}
                placeholder="Name, email, or Clerk ID"
              />
            </label>
            <label>
              Filter{" "}
              <select
                className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800"
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value as "all" | OnboardingHealthSetupState);
                  setPage(0);
                }}
              >
                <option value="all">All relevant members</option>
                {Object.entries(ONBOARDING_HEALTH_SETUP_LABEL).map(([state, label]) => (
                  <option key={state} value={state}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <p>
              Showing {visible.length === 0 ? 0 : start + 1}–{start + visible.length} of {filtered.length}{" "}
              matching members. {view.members.length} relevant members in total.
            </p>
          </div>
          <div className="space-y-3">
            {visible.map((member) => (
              <div key={member.clerkUserId} className="rounded border border-gray-100 px-3 py-2">
                <p className="font-medium text-gray-900">{member.displayName}</p>
                {member.email && member.email !== member.displayName ? (
                  <p className="text-xs text-gray-600">{member.email}</p>
                ) : null}
                <p className="text-xs text-gray-500">Clerk ID {member.clerkUserId}</p>
                <p>{ONBOARDING_HEALTH_SETUP_LABEL[member.setupState]}</p>
                <p>{ONBOARDING_HEALTH_COMMUNICATION_LABEL[member.communicationState]}</p>
                {member.lastRecoveryOutcome ? (
                  <p className="text-xs text-gray-500">
                    Last automatic recovery: {member.lastRecoveryOutcome}
                    {member.lastRecoveryAt ? ` at ${member.lastRecoveryAt}` : ""}
                  </p>
                ) : null}
                <p className="text-xs text-gray-600">{member.firstText.detail}</p>
                {member.resumeEligible && member.pendingOperationId ? (
                  <AdminResumeButton
                    clerkUserId={member.clerkUserId}
                    expectedOperationId={member.pendingOperationId}
                    historicalHold={
                      member.setupState === "attention_required" ||
                      Boolean(member.lastRecoveryOutcome && member.lastRecoveryOutcome !== "in_progress")
                    }
                  />
                ) : null}
              </div>
            ))}
          </div>
          {filtered.length > ONBOARDING_HEALTH_PAGE_SIZE ? (
            <div className="flex gap-2">
              <button
                type="button"
                className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 disabled:opacity-50"
                disabled={safePage === 0}
                onClick={() => setPage((current) => Math.max(0, current - 1))}
              >
                Previous members
              </button>
              <button
                type="button"
                className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 disabled:opacity-50"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage((current) => current + 1)}
              >
                Next members
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function AdminResumeButton({
  clerkUserId,
  expectedOperationId,
  historicalHold,
}: {
  clerkUserId: string;
  expectedOperationId: string;
  historicalHold: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function resume() {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/onboarding-health/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clerkUserId, expectedOperationId }),
      });
      const body = (await response.json()) as {
        ok?: boolean;
        error?: string;
        result?: { status?: string; reason?: string };
      };
      if (!response.ok) {
        setMessage(body.error ?? "Resume could not be completed.");
        return;
      }
      const status = body.result?.status ?? "unknown";
      const reason = body.result?.reason ? ` (${body.result.reason})` : "";
      setMessage(`Current recheck: ${status}${reason}`);
    } catch {
      setMessage("Resume could not be completed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2">
      <p className="text-xs text-gray-600">
        Rechecking does not override a current conflict. The historical automatic recovery outcome
        stays visible above; the result below is the current operator recheck.
      </p>
      <button
        type="button"
        className="mt-1 rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 disabled:opacity-50"
        disabled={busy}
        onClick={() => void resume()}
      >
        {busy ? "Rechecking…" : historicalHold ? "Recheck pending setup" : "Resume pending setup"}
      </button>
      {message ? <p className="mt-1 text-xs text-gray-600">{message}</p> : null}
    </div>
  );
}

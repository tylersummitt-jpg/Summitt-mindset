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
          {view.checkoutReadAvailable === false ? (
            <p>Recent checkout milestones could not be read. That is not proof a checkout is missing.</p>
          ) : null}
          {(view.unresolvedCheckouts ?? []).length > 0 ? (
            <div className="space-y-2 rounded border border-gray-100 px-3 py-2">
              <p className="font-medium text-gray-900">Confirmed checkouts without an account</p>
              <p className="text-xs text-gray-600">
                These are separate from subscribed members. A missing account is not a completed setup.
              </p>
              {(view.unresolvedCheckouts ?? []).map((checkout) => (
                <div key={checkout.intentId} className="text-xs text-gray-700">
                  <p>
                    {checkout.label}. Confirmed {checkout.confirmedAt}. Intent {checkout.intentId}.
                  </p>
                  <AdminJourneyButton intentId={checkout.intentId} />
                </div>
              ))}
            </div>
          ) : null}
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
                {member.checkout ? (
                  <p className="text-xs text-gray-600">
                    Checkout recorded. Account {member.checkout.accountProvisioned}. Session{" "}
                    {member.checkout.sessionStarted}. Onboarding {member.checkout.onboardingReached}. Hold release{" "}
                    {member.checkout.holdReleased}. {member.checkout.billingNote}
                  </p>
                ) : view.checkoutReadAvailable === true ? (
                  <p className="text-xs text-gray-500">
                    No checkout milestone was observed in the last 14 days. That is missing recent evidence, not a failed setup and not proof the customer left.
                  </p>
                ) : null}
                <AdminJourneyButton clerkUserId={member.clerkUserId} />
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

type JourneyCursor = { at: string; id: string };
type JourneyItem = { at: string | null; label: string; detail: string; kind: string; authority: string };
type JourneyPayload = {
  intentId: string | null;
  correlationNote: string;
  browserNote: string;
  reminderNote: string;
  currentStateNote: string;
  completenessNote: string;
  items: JourneyItem[];
  checkouts: Array<{ intentId: string; createdAt: string | null; confirmedAt: string | null }>;
  earlierDiagnostics: JourneyCursor | null;
  earlierFailures: JourneyCursor | null;
  earlierCheckouts: JourneyCursor | null;
};

function mergeJourneyItems(current: JourneyItem[], incoming: JourneyItem[]): JourneyItem[] {
  const seen = new Set(current.map((item) => `${item.at ?? ""}|${item.label}|${item.detail}`));
  const merged = [...current];
  for (const item of incoming) {
    const key = `${item.at ?? ""}|${item.label}|${item.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
}

function AdminJourneyButton({
  clerkUserId,
  intentId,
}: {
  clerkUserId?: string;
  intentId?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [journey, setJourney] = useState<JourneyPayload | null>(null);

  async function inspect(extra?: {
    selectedIntentId?: string;
    diagnosticBefore?: JourneyCursor | null;
    failureBefore?: JourneyCursor | null;
    checkoutBefore?: JourneyCursor | null;
    append?: boolean;
  }) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (clerkUserId) params.set("clerkUserId", clerkUserId);
      const selectedIntentId = extra?.selectedIntentId ?? intentId ?? journey?.intentId ?? undefined;
      if (selectedIntentId) params.set("intentId", selectedIntentId);
      if (extra?.diagnosticBefore) {
        params.set("diagnosticBeforeAt", extra.diagnosticBefore.at);
        params.set("diagnosticBeforeId", extra.diagnosticBefore.id);
      }
      if (extra?.failureBefore) {
        params.set("failureBeforeAt", extra.failureBefore.at);
        params.set("failureBeforeId", extra.failureBefore.id);
      }
      if (extra?.checkoutBefore) {
        params.set("checkoutBeforeAt", extra.checkoutBefore.at);
        params.set("checkoutBeforeId", extra.checkoutBefore.id);
      }
      const response = await fetch(`/api/admin/onboarding-health?${params.toString()}`);
      const body = (await response.json()) as { ok?: boolean; error?: string; journey?: JourneyPayload };
      if (!response.ok || !body.journey) {
        setError(body.error ?? "Journey could not be read.");
        return;
      }
      setJourney((current) => {
        if (!extra?.append || !current) return body.journey ?? null;
        const next = body.journey!;
        const earlierDiagnostics = extra.diagnosticBefore ? next.earlierDiagnostics : current.earlierDiagnostics;
        const earlierFailures = extra.failureBefore ? next.earlierFailures : current.earlierFailures;
        const earlierCheckouts = extra.checkoutBefore ? next.earlierCheckouts : current.earlierCheckouts;
        const partial = Boolean(earlierDiagnostics || earlierFailures || earlierCheckouts);
        return {
          ...next,
          currentStateNote: next.currentStateNote,
          completenessNote: partial
            ? "This page is not the complete customer journey. Earlier retained events exist and can be retrieved."
            : next.completenessNote,
          items: mergeJourneyItems(current.items, next.items),
          checkouts: extra.checkoutBefore
            ? [
                ...current.checkouts,
                ...next.checkouts.filter((row) => !current.checkouts.some((seen) => seen.intentId === row.intentId)),
              ]
            : current.checkouts,
          earlierDiagnostics,
          earlierFailures,
          earlierCheckouts,
        };
      });
    } catch {
      setError("Journey could not be read.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2">
      <button
        type="button"
        className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 disabled:opacity-50"
        disabled={busy}
        onClick={() => void inspect()}
      >
        {busy ? "Loading journey…" : "Inspect journey"}
      </button>
      {error ? <p className="mt-1 text-xs text-gray-600">{error}</p> : null}
      {journey ? (
        <div className="mt-2 space-y-1 text-xs text-gray-700">
          <p>{journey.currentStateNote}</p>
          <p>{journey.completenessNote}</p>
          <p>{journey.correlationNote}</p>
          <p>{journey.browserNote}</p>
          <p>{journey.reminderNote}</p>
          {journey.checkouts.length > 1 || journey.earlierCheckouts ? (
            <div className="space-y-1">
              <p>Retained checkout records for this inspection:</p>
              {journey.checkouts.map((checkout) => (
                <button
                  key={checkout.intentId}
                  type="button"
                  className="mr-2 rounded border border-gray-300 px-2 py-1 text-xs text-gray-800"
                  onClick={() => void inspect({ selectedIntentId: checkout.intentId })}
                >
                  Inspect checkout {checkout.intentId}
                </button>
              ))}
            </div>
          ) : null}
          {journey.items.length === 0 ? (
            <p>No chronological events were observed. That is not proof the customer left.</p>
          ) : (
            journey.items.map((item, index) => (
              <p key={`${item.label}-${item.at ?? "none"}-${index}`}>
                {item.at ?? "time unknown"} · {item.label} · {item.authority} · {item.kind}. {item.detail}
              </p>
            ))
          )}
          {journey.earlierDiagnostics ? (
            <button
              type="button"
              className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 disabled:opacity-50"
              disabled={busy}
              onClick={() => void inspect({ diagnosticBefore: journey.earlierDiagnostics, append: true })}
            >
              Load earlier diagnostic events
            </button>
          ) : null}
          {journey.earlierFailures ? (
            <button
              type="button"
              className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 disabled:opacity-50"
              disabled={busy}
              onClick={() => void inspect({ failureBefore: journey.earlierFailures, append: true })}
            >
              Load earlier technical failures
            </button>
          ) : null}
          {journey.earlierCheckouts ? (
            <button
              type="button"
              className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 disabled:opacity-50"
              disabled={busy}
              onClick={() => void inspect({ checkoutBefore: journey.earlierCheckouts, append: true })}
            >
              Load earlier checkout records
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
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

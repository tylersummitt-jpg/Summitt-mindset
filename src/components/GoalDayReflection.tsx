"use client";

import { useEffect, useRef, useState } from "react";

export type GoalDayReflectionView = {
  id: string;
  commitmentId: string;
  localDate: string;
  body: string;
  revision: number;
  actionStatement: string;
  cadenceKind: string;
  actionCurrent: boolean;
  goalUpdatedAt: string;
};

export type GoalDayReflectionAbsenceView = {
  commitmentId: string;
  localDate: string;
  revision: number;
};

type GoalDayReflectionProps = {
  goalId: string;
  dayKey: string;
  dayLabel: string;
  checked: boolean;
  behaviorStatement: string;
  cadenceKind: string;
  goalUpdatedAt: string;
  note: GoalDayReflectionView | null;
  absenceRevision: number | null;
  loadFailed: boolean;
  removeOnly?: boolean;
  initiallyOpen?: boolean;
};

const MAX = 1000;

function collapsedLabel(checked: boolean, hasNote: boolean, removeOnly: boolean): string {
  if (hasNote) return removeOnly ? "View or remove note" : "View or edit note";
  return checked ? "Add a note" : "What got in the way?";
}

export function GoalDayReflection({
  goalId,
  dayKey,
  dayLabel,
  checked,
  behaviorStatement,
  cadenceKind,
  goalUpdatedAt,
  note,
  absenceRevision,
  loadFailed,
  removeOnly = false,
  initiallyOpen = false,
}: GoalDayReflectionProps) {
  const [current, setCurrent] = useState(note);
  const [absence, setAbsence] = useState(absenceRevision);
  const [open, setOpen] = useState(initiallyOpen);
  const [editing, setEditing] = useState(initiallyOpen && !removeOnly && !note);
  const [draft, setDraft] = useState(note?.body ?? "");
  const [busy, setBusy] = useState(false);
  const [needsReconcile, setNeedsReconcile] = useState(false);
  const [error, setError] = useState<string | null>(loadFailed ? "That note could not be loaded." : null);
  const owner = useRef(`${goalId}:${dayKey}`);

  useEffect(() => {
    const nextOwner = `${goalId}:${dayKey}`;
    if (owner.current !== nextOwner) {
      owner.current = nextOwner;
      setCurrent(note);
      setAbsence(absenceRevision);
      setOpen(initiallyOpen);
      setEditing(initiallyOpen && !removeOnly && !note);
      setDraft(note?.body ?? "");
      setBusy(false);
      setNeedsReconcile(false);
      setError(loadFailed ? "That note could not be loaded." : null);
      return;
    }
    setCurrent(note);
    setAbsence(absenceRevision);
    if (!open) setDraft(note?.body ?? "");
  }, [goalId, dayKey, note, absenceRevision, loadFailed, open, initiallyOpen, removeOnly]);

  async function reconcile() {
    const requestOwner = owner.current;
    const res = await fetch(
      `/api/v2/goals/day-reflection?dayKey=${encodeURIComponent(dayKey)}&commitmentId=${encodeURIComponent(goalId)}`,
      { cache: "no-store" }
    );
    const body = (await res.json().catch(() => null)) as
      | {
          ok?: boolean;
          notes?: GoalDayReflectionView[];
          previousNotes?: GoalDayReflectionView[];
          absences?: GoalDayReflectionAbsenceView[];
        }
      | null;
    if (owner.current !== requestOwner) return false;
    if (!res.ok || !body?.ok || !Array.isArray(body.notes)) {
      setError("That note could not be confirmed. Try again.");
      setNeedsReconcile(true);
      return false;
    }
    const pool = [...body.notes, ...(Array.isArray(body.previousNotes) ? body.previousNotes : [])];
    const next = pool.find((item) => item.commitmentId === goalId && item.localDate === dayKey) ?? null;
    const observedAbsence = body.absences?.find(
      (item) => item.commitmentId === goalId && item.localDate === dayKey
    );
    if (!next && (observedAbsence == null || !Number.isInteger(observedAbsence.revision) || observedAbsence.revision < 0)) {
      setError("That note could not be confirmed. Try again.");
      setNeedsReconcile(true);
      return false;
    }
    setCurrent(next);
    setAbsence(next ? null : observedAbsence!.revision);
    setNeedsReconcile(false);
    return true;
  }

  async function mutate(intent: "create" | "edit" | "remove") {
    if (busy || needsReconcile) return;
    if (removeOnly && intent !== "remove") return;
    if (intent === "create" && (absence == null || !Number.isInteger(absence) || absence < 0)) {
      setError("That note could not be confirmed. Try again.");
      setNeedsReconcile(true);
      return;
    }
    const requestOwner = owner.current;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v2/goals/day-reflection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          intent,
          commitmentId: goalId,
          dayKey,
          body: intent === "remove" ? undefined : draft,
          reflectionId: current?.id,
          expectedRevision: current?.revision,
          expectedAbsenceRevision: intent === "create" ? absence : undefined,
          expectedActionStatement: behaviorStatement,
          expectedCadenceKind: cadenceKind,
          expectedGoalUpdatedAt: goalUpdatedAt,
        }),
      });
      const payload = (await res.json().catch(() => null)) as
        | {
            ok?: boolean;
            error?: string;
            note?: GoalDayReflectionView | null;
            result?: string;
            absenceRevision?: number | null;
          }
        | null;
      if (owner.current !== requestOwner) return;
      if (!res.ok || !payload?.ok) {
        const confirmed = await reconcile();
        if (!confirmed) return;
        setError(payload?.error || "That note could not be saved. Please try again.");
        return;
      }
      setCurrent(payload.note ?? null);
      if (intent === "remove") {
        if (typeof payload.absenceRevision !== "number" || !Number.isInteger(payload.absenceRevision) || payload.absenceRevision < 1) {
          const confirmed = await reconcile();
          if (!confirmed) return;
        } else {
          setAbsence(payload.absenceRevision);
        }
      } else {
        setAbsence(null);
      }
      setDraft(payload.note?.body ?? "");
      setEditing(false);
      if (intent === "remove") setOpen(false);
    } catch {
      if (owner.current !== requestOwner) return;
      const confirmed = await reconcile();
      if (!confirmed) return;
      setError("That note could not be saved. Please try again.");
    } finally {
      if (owner.current === requestOwner) setBusy(false);
    }
  }

  const hasNote = Boolean(current);
  const canEdit = !removeOnly && Boolean(current?.actionCurrent !== false);
  const label = collapsedLabel(checked, hasNote, removeOnly);

  if (removeOnly && !hasNote && !loadFailed) return null;

  return (
    <div className="mt-3 border-t border-white/10 pt-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-stone-400">{dayLabel}</p>
      {!open ? (
        <button
          type="button"
          className="mt-1 inline-flex min-h-11 items-center text-left text-sm font-semibold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]"
          onClick={() => {
            setOpen(true);
            setEditing(!removeOnly && !hasNote);
            setDraft(current?.body ?? draft);
            setError(loadFailed ? "That note could not be loaded." : null);
          }}
        >
          {label}
        </button>
      ) : (
        <div className="mt-2 space-y-3">
          {hasNote && !editing ? (
            <>
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-stone-200">{current?.body}</p>
              {current && (!current.actionCurrent || removeOnly) ? (
                <p className="text-sm text-stone-400">
                  This note belongs to an earlier version of the goal. You can remove it.
                </p>
              ) : null}
              <div className="flex flex-wrap gap-3">
                {canEdit ? (
                  <button
                    type="button"
                    className="inline-flex min-h-11 items-center text-sm font-bold text-[#FF892E]"
                    onClick={() => {
                      setEditing(true);
                      setDraft(current?.body ?? "");
                    }}
                  >
                    Edit
                  </button>
                ) : null}
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center text-sm font-bold text-stone-200"
                  disabled={busy || needsReconcile}
                  onClick={() => void mutate("remove")}
                >
                  Remove
                </button>
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center text-sm font-bold text-stone-300"
                  onClick={() => {
                    setOpen(false);
                    setEditing(false);
                    setDraft(current?.body ?? "");
                    setError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </>
          ) : (
            <>
              <label className="block text-sm font-semibold text-stone-200" htmlFor={`goal-note-${goalId}-${dayKey}`}>
                {hasNote ? "Edit note" : label}
              </label>
              <textarea
                id={`goal-note-${goalId}-${dayKey}`}
                value={draft}
                maxLength={MAX}
                rows={3}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
                className="w-full rounded-xl border border-white/15 bg-[#0C121D] px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E]"
              />
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center text-sm font-bold text-[#FF892E] disabled:opacity-60"
                  disabled={busy || needsReconcile || !draft.trim() || (!hasNote && absence == null)}
                  onClick={() => void mutate(hasNote ? "edit" : "create")}
                >
                  Save
                </button>
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center text-sm font-bold text-stone-300"
                  disabled={busy}
                  onClick={() => {
                    setOpen(false);
                    setEditing(false);
                    setDraft(current?.body ?? "");
                    setError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </>
          )}
          {error ? (
            <p role="alert" className="text-sm text-stone-300">
              {error}
            </p>
          ) : null}
          {needsReconcile ? (
            <button
              type="button"
              className="inline-flex min-h-11 items-center text-sm font-bold text-[#FF892E]"
              onClick={() => void reconcile()}
            >
              Confirm current note
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

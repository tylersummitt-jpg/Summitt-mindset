"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { actionForSave, purposeWriteForSave, type PurposeWrite } from "@/lib/manage-goal-purpose";
import {
  V2_COMMITMENT_INTAKE_BEHAVIOR_MAX,
  validateBehaviorStatementIntake,
} from "@/lib/v2-commitment-intake-validation";

export type GoalFormDraft = {
  purpose: string;
  behavior: string;
  cadence: "daily" | "non_daily";
};

const fieldClass =
  "mt-2 w-full rounded-xl border border-white/15 bg-[#0C121D] px-3 py-3 text-base text-white outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E]";

export function ManageGoalForm(props: {
  category: "main" | "other";
  mode: "create" | "edit";
  originalPurpose: string | null;
  originalBehavior: string | null;
  value: GoalFormDraft;
  onChange: (next: GoalFormDraft) => void;
  busy: boolean;
  submitDisabled?: boolean;
  error?: string | null;
  submitLabel: string;
  cancelHref: string;
  onSubmit: (result: { behavior: string; cadence: "daily" | "non_daily"; purpose: PurposeWrite | null }) => void;
}) {
  const [fieldError, setFieldError] = useState<string | null>(null);
  const purpose = props.value.purpose;
  const behaviorError = validateBehaviorStatementIntake(props.value.behavior);
  const purposeLength = purpose.replace(/\s+/g, " ").trim().length;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (props.busy || props.submitDisabled) return;
    if (behaviorError) {
      setFieldError(behaviorError);
      return;
    }
    if (purposeLength > 500) {
      setFieldError("Keep the purpose to 500 characters.");
      return;
    }
    if (purposeLength === 1) {
      setFieldError("Add a little more to the purpose, or leave it blank.");
      return;
    }
    if (props.value.behavior.length > V2_COMMITMENT_INTAKE_BEHAVIOR_MAX) {
      setFieldError("Keep the Action Goal within 4,000 characters.");
      return;
    }
    setFieldError(null);
    props.onSubmit({
      behavior: actionForSave(props.originalBehavior, props.value.behavior),
      cadence: props.value.cadence,
      purpose: purposeWriteForSave({
        mode: props.mode,
        originalText: props.originalPurpose,
        entered: purpose,
      }),
    });
  }

  return (
    <form onSubmit={submit} className="rounded-2xl border border-white/10 bg-[#162131] p-4 sm:p-5">
      <label className="block text-base font-bold text-white" htmlFor="goal-purpose">
        What are you working toward?
      </label>
      <p className="mt-1 text-sm text-stone-300">Optional. For example: Lose 25 pounds. Become a more present husband and father. Grow my business to 2,500 subscribers.</p>
      <textarea
        id="goal-purpose"
        value={purpose}
        rows={3}
        onChange={(event) => props.onChange({ ...props.value, purpose: event.target.value })}
        className={fieldClass}
      />
      <label className="mt-5 block text-base font-bold text-white" htmlFor="goal-action">
        What will you do to get there?
      </label>
      <p className="mt-1 text-sm text-stone-300">
        For example: Walk 10,000 steps every day. Put my phone away during family dinner. Spend one hour growing my business each weekday.
      </p>
      <p className="mt-1 text-sm text-stone-300">
        {props.category === "main"
          ? "Coach Pat can help hold you accountable to this Action Goal."
          : "This is an Action Goal you want to hold yourself accountable to."}
      </p>
      <textarea
        id="goal-action"
        value={props.value.behavior}
        rows={4}
        required
        onChange={(event) => props.onChange({ ...props.value, behavior: event.target.value })}
        className={fieldClass}
      />
      <fieldset className="mt-5">
        <legend className="text-base font-bold text-white">How often?</legend>
        <label className="mt-3 flex min-h-11 items-center gap-3 text-base text-white">
          <input
            type="radio"
            name="goal-cadence"
            className="h-5 w-5 accent-[#FF892E]"
            checked={props.value.cadence === "daily"}
            onChange={() => props.onChange({ ...props.value, cadence: "daily" })}
          />
          Every day
        </label>
        <label className="mt-2 flex min-h-11 items-center gap-3 text-base text-white">
          <input
            type="radio"
            name="goal-cadence"
            className="h-5 w-5 accent-[#FF892E]"
            checked={props.value.cadence === "non_daily"}
            onChange={() => props.onChange({ ...props.value, cadence: "non_daily" })}
          />
          Not every day
        </label>
        {props.value.cadence === "non_daily" ? (
          <p className="mt-2 text-sm text-stone-300">
            Consider including when or how often you want to accomplish your Action Goal, such as three times a week or every weekday.
          </p>
        ) : null}
      </fieldset>
      {fieldError || props.error ? (
        <p role="alert" className="mt-4 text-sm text-stone-200">
          {fieldError || props.error}
        </p>
      ) : null}
      <div className="mt-5 flex flex-wrap gap-3">
        <button
          type="submit"
          disabled={props.busy || props.submitDisabled}
          className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#FF892E] px-4 text-base font-bold text-[#0C121D] disabled:opacity-50"
        >
          {props.submitLabel}
        </button>
        <Link
          href={props.cancelHref}
          className="inline-flex min-h-11 items-center justify-center rounded-xl px-4 text-base font-bold text-[#FF892E]"
        >
          Cancel
        </Link>
      </div>
    </form>
  );
}

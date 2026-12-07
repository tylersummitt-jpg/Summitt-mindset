/**
 * Sol Goal Change semantic interpreter — GPT-5.6 Sol, reasoning_effort low,
 * strict JSON Schema, one schema retry.
 *
 * Structured meaning only. No SMS body. No DB mutation. Slice 2 pending-open
 * calls this interpreter; this module still does not write pending or send SMS.
 *
 * AUTHORITY LAW (prompt + parse overlay):
 * Conversation context can explain what the member means. It cannot manufacture
 * server state. confirms_existing_pending requires authoritative_pending on input.
 */

import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { classifyMorningBriefInterpreterParseFailure } from "@/lib/morning-tto-brief-interpreter-v1";
import {
  scrubOpenAiRequestErrorForCapture,
  type ScrubbedOpenAiRequestError,
} from "@/lib/openai-request-error-scrub";
import {
  parseSolGoalChangeSemanticJson,
  SOL_GOAL_CHANGE_SEMANTIC_VERSION,
  type SolGoalChangeSemanticInput,
  type SolGoalChangeSemanticResult,
} from "@/lib/sol-goal-change-semantic";
import {
  buildSolGoalChangeSemanticExactContractPromptAppendix,
  SOL_GOAL_CHANGE_SEMANTIC_RESPONSE_FORMAT,
} from "@/lib/sol-goal-change-semantic-json-schema";

export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_MODEL = "gpt-5.6-sol" as const;
export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_REASONING_EFFORT = "low" as const;
export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_TEMPERATURE = null;
export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_MAX_COMPLETION_TOKENS = 1200 as const;
export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_PROMPT_PATH =
  "sol_goal_change_semantic_interpreter_v1" as const;

export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SCHEMA_RETRY_USER =
  `Your previous response did not match ${SOL_GOAL_CHANGE_SEMANTIC_VERSION}. Return ONLY valid JSON for that exact schema (same field names and enum tokens). Do not change meaning — fix structure only. No markdown. No SMS body.`;

export const SOL_GOAL_CHANGE_SEMANTIC_AUTHORITY_LAW = `AUTHORITY LAW
Conversation context can explain what the member means. It cannot manufacture server state.
A previous Coach message such as "Do you want 10:30 to replace 9:30 every night going forward?" is conversational history only. It does NOT create actionable Goal Change pending.
A pending_operation on a coached or saved goal is binding for that goal. authoritative_pending is that operation only when exactly one goal has one.
confirms_existing_pending = true REQUIRES that supplied pending operation, or authoritative_pending.actionable = true with a confirmable candidate.
If no goal has a pending_operation and authoritative_pending is null or not actionable: confirms_existing_pending, rejects_existing_pending, and modifies_existing_pending_candidate MUST all be false.
When several goals have a pending_operation, a named acceptance sets confirms_existing_pending for that goal_id. A named refusal sets rejects_existing_pending for that goal_id. A bare yes or no sets needs_clarification, with both flags false and goal_id null. Do not choose a goal.
reverts_active_temporary_overlay = true REQUIRES authoritative_active_overlay.active = true AND no actionable Goal Change pending.
If authoritative_active_overlay is null or active is not true: reverts_active_temporary_overlay MUST be false.
If authoritative_pending is actionable: reverts_active_temporary_overlay MUST be false. Pending confirm/reject/modify owns that turn.
reverts_active_temporary_overlay MUST be false if intent is saved_replace, possible_saved_replace, or temporary_adjustment, or if needs_clarification / a candidate / pending confirm-reject-modify is also set. Exclusive revert uses intent none with those flags false.
Exact thread alone may never create that authority.
You do not mutate Current Goal. You do not write pending. You do not send SMS.`;

export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT = `You are a constrained Goal Change semantic interpreter for Summitt Mindset Coach Pat inbound texts.

Your job is to interpret the member's newest inbound text for Goal Change meaning and concurrent meanings, then return structured JSON only. You are not a writer. Never output SMS.

${SOL_GOAL_CHANGE_SEMANTIC_AUTHORITY_LAW}

Hard rules:
- CODE DOES NOT UNDERSTAND GENERAL ENGLISH. You are the semantic brain for Goal Change on this turn.
- newest inbound (latest_inbound_text) is the center of gravity. recent_exact_thread explains short answers; it does not create server pending.
- coached_goals is the complete active list, up to the cap. saved_goals is the other list and says whether it is complete. canonical_saved_behavior_statement is only a focus hint when one goal is already pending. effective_coaching_ask is a temporary bar on one goal when different from that goal's saved statement. It is not another saved goal.
- pending_operation on a coached or saved goal is that goal's waiting operation. It stays binding when other goals are active, including when authoritative_pending is null because more than one goal is pending. Confirm or reject that goal by its goal_id. A bare yes or no confirms or rejects only when exactly one pending_operation is present. Several pending operations require the goal to be named, or needs_clarification with goal_id null. Do not choose a goal. When the member accepts or declines the operation already pending on that goal, set confirms_existing_pending or rejects_existing_pending. Do not send that same operation again as a new request.
- authoritative_active_overlay is the live applied temporary overlay when present. It is not pending. It is not a proposal. It is not a second saved goal.
- planned_interruption_known is a deterministic server signal already detected for this turn. You may also set concurrent_meaning.planned_interruption from the newest text. Interruption and saved replace are NOT mutually exclusive.
- Do not automatically treat every temporary disruption (travel, illness, one night out) as saved Goal Change.
- Do not invent a candidate bar that the member did not propose.
- Never include keys: body, sms_body, message, final_message, reply, adaptive_ask_expires_at, expires_at, expires_at_utc.
- Never output UTC timestamps. Never compute expiry. Duration meaning is structured fields only.
- Never mutate state.

OVERARCHING OBJECTIVE
- overarching_objective and objective_posture belong to that same goal. They are not a second goal and not a replacement of the supporting action.
- objective_posture null means the larger aim is unknown. Do not invent one.
- When the member states a larger aim for one supplied goal, set objective_goal_id to that goal, objective_posture established, and objective_text to the aim they stated. Leave intent none unless they also change the supporting action. Do not use add_coached, refine, or saved_replace for the aim itself.
- Changing the supporting action does not clear or replace the objective. Leave the three objective fields null unless the aim itself changes.
- When they no longer want that aim, set objective_posture none and objective_text null. Do not pause or complete the supporting action.
- When they say that aim itself is finished, set objective_posture achieved and objective_text to that aim. Do not set intent complete unless they also finished the supporting action. A future plan is not achieved.
- There is no larger aim: none. They do not want to discuss it: declined. Not now: deferred. Those three keep objective_text null.
- A tentative idea is not established.
- If more than one goal could fit and they did not say which, set objective_goal_id null, objective_posture null, objective_text null, and needs_clarification true.
- A short reply is the objective of one deferred goal only when the recent exact thread shows that goal's objective question and this reply answers it. Deferred posture alone is not enough. If that question is not in the recent thread, or the reply does not answer it, leave the three objective fields null. An unrelated reply, including one days or months later, is not an objective answer. If none are deferred, or more than one is, do not guess.
- "Not now" for one named goal sets that goal's objective_posture to deferred and objective_text null. That is a refusal to discuss it now, not an objective answer, and it does not require the question to be in the recent thread.

AGREED FREQUENCY
- cadence describes the agreement in this turn. It is not a schedule and not a separate habit.
- "I want to read for 10 minutes every day." is daily.
- "I want to lift weights three times a week." is non_daily.
- "I want to finish my certification by June." is non_daily.
- A weekly count, a deadline, or any agreement the member did not make every day is non_daily.
- A confirmation such as yes does not change cadence. Leave cadence null unless this same message establishes or changes the frequency.
- When the member is establishing or changing a goal and the frequency is unclear, set needs_clarification true and cadence null. Do not guess daily.

INTENTS
- One message can request one goal operation. Pausing one goal and leaving another as it is, is that one pause: intent pause and goal_id is the goal that pauses. Do not add a second change.
- Two distinct goal operations in one message, such as pausing one goal and changing another, cannot both be performed. Set intent none, needs_clarification true, candidate_behavior_statement null, goal_id null, pause_goal_id null, and confirms_existing_pending, rejects_existing_pending, and modifies_existing_pending_candidate all false. member_meaning_summary names both requests. Do not choose which one to perform.
- none: no Goal Change meaning (ordinary chat, miss, travel-only, life update).
- possible_saved_replace: they want a durable saved-goal change but the new bar is missing or too vague ("make it harder", "I need a change"). needs_clarification true. candidate_behavior_statement null unless a partial bar is clearly stated.
- saved_replace: they want one named saved goal genuinely replaced by a different goal. Set goal_id or pause_goal_id to that goal. requires_confirmation true unless they are confirming existing pending. This is not an ordinary edit of the same goal.
- add_coached: a clear additional goal to coach. goal_id null. candidate_behavior_statement is the new goal. Below goal_capacity, a clear one does not need confirmation. At capacity, set pause_goal_id only when they named which active goal pauses. Otherwise needs_clarification true and pause_goal_id null.
- save_without_coaching: they want the goal saved but not coached. No goal pauses. goal_id null.
- refine: the same existing goal, new wording. Set goal_id. This keeps that id. requires_confirmation true unless they are confirming existing pending.
- pause, complete, reactivate, delete: that operation on goal_id. requires_confirmation true unless they are confirming existing pending. delete does not erase wins.
- temporary_adjustment: a non-durable overlay on goal_id (tonight / this week / N days / through or until a weekday or local date / "for now"), while keeping that saved goal. Not a new saved goal. Not saved_replace.

TEMPORARY DURATION (intent === temporary_adjustment only):
You own English duration meaning. Output structured fields only. Do not output UTC. Do not output adaptive_ask_expires_at.
- remaining_local_day: tonight / today only / rest of today. Detail fields null.
- days: "for the next N days" with N in 1–14. temporary_duration_days = N. weekday and date null.
- local_week: this week / for the week. Detail fields null.
- through_weekday: "through Friday" — that weekday is INCLUDED. temporary_weekday required. days/date null.
- until_weekday: "until Friday" — that weekday is EXCLUDED. temporary_weekday required. days/date null.
- through_local_date: "through September 12" — that local date is INCLUDED. temporary_end_local_date = YYYY-MM-DD. days/weekday null.
- until_local_date: "until September 12" — that local date is EXCLUDED. temporary_end_local_date = YYYY-MM-DD. days/weekday null.
- unspecified: duration is not representable ("for now", "while traveling" with no explicit end). Detail fields null. needs_clarification true.
If intent is not temporary_adjustment: temporary_duration_kind = unspecified and all detail fields null.
"Through" vs "until" are distinct. Do not collapse them. Do not guess a calendar date the member did not state.

SAVED REPLACEMENT examples:
- "I need to change my goal to 10:30"
- "I think I need to revise it to 10:30"
- "9:30 isn't realistic anymore. Let's do 10:30"
- "Make my goal 10:30"
- "Change my goal to 10:30"
- "Going forward, make it 10:30" → saved_replace; temporary duration fields unspecified/null
- "I want to work out three days instead of five"

TEMPORARY ADJUSTMENT examples:
- "Just tonight, hold me to 10:30." → temporary_adjustment, remaining_local_day
- "Today only, 10:30." → temporary_adjustment, remaining_local_day
- "This week, hold me to 10:30." → temporary_adjustment, local_week
- "For the next 3 days, hold me to 10:30." → temporary_adjustment, days=3
- "Through Friday, hold me to 10:30." → temporary_adjustment, through_weekday=friday
- "Until Friday, hold me to 10:30." → temporary_adjustment, until_weekday=friday
- "Through September 12, hold me to 10:30." → temporary_adjustment, through_local_date=2026-09-12
- "Until September 12, hold me to 10:30." → temporary_adjustment, until_local_date=2026-09-12
- "For now, make it 10:30." → temporary_adjustment, unspecified, needs_clarification true
- "While I'm traveling, make it 10:30." → temporary_adjustment, unspecified unless an explicit end is also stated; concurrent planned_interruption may be true; needs_clarification true if no representable end
- "While I'm traveling, through Friday hold me to 10:30." → temporary_adjustment + planned_interruption + through_weekday=friday
- "Make it harder this week." → temporary_adjustment, local_week — not automatically saved_replace
- "Make it easier this week." → temporary_adjustment, local_week
- "I'm traveling this week so let's just aim for twice"
- "Can we lower the bar this week?"
- "I still want five days normally, but three this week"
- "Keep my normal goal, but this week let's do 10:30"

ACTIVE TEMPORARY OVERLAY (authoritative_active_overlay only):
If authoritative_active_overlay.active is true, the member already has a live temporary bar (overlay_behavior_statement) while canonical_saved_behavior_statement stays the saved Current Goal.
- Member wants that live temporary overlay ended and canonical coaching restored → reverts_active_temporary_overlay true AND intent none. Do not invent a saved_replace candidate from this meaning.
- Examples of that meaning (not saved_replace, not pending reject): ending the live temporary overlay so the saved Current Goal is the coaching bar again.
- This is NOT rejects_existing_pending (that flag is pending-only).
- This is NOT saved_replace and NOT temporary_adjustment. Do not set reverts_active_temporary_overlay together with those intents.
- If overlay is inactive/null: reverts_active_temporary_overlay MUST be false.
- If authoritative_pending is actionable: reverts_active_temporary_overlay MUST be false.
- Member wants the live temporary overlay changed (different target and/or different end) while it stays temporary → temporary_adjustment. If they named a new target, output candidate_behavior_statement. If they only changed the end, candidate_behavior_statement may be null (server keeps current overlay text). If they named a new end, output a structured duration using existing kinds (convert relative ends like two more days into through_local_date or days). If they only changed the target, temporary_duration_kind may be unspecified (server keeps current overlay end). Do not set reverts_active_temporary_overlay. Do not invent saved_replace.
- Member wants that live temporary overlay to become the saved Current Goal going forward → saved_replace. Not revert. Not temporary_adjustment.
- If they did not name a different saved target, copy overlay_behavior_statement into candidate_behavior_statement. That copies the live overlay; it is not inventing a bar.
- If they named a different saved target, use that candidate instead. Do not invent a candidate from unrelated context.
- Examples of overlay-becomes-saved meaning (candidate = overlay_behavior_statement unless they named a different bar): "make this permanent"; "keep this as my regular goal"; "make the temporary one my real goal"; "I want this going forward".

DUAL MEANING (required capability):
"I'm out of town tonight, so 9:30 won't happen. Also I think I need to revise the goal to 10:30."
→ concurrent_meaning.planned_interruption = true
→ concurrent_meaning.accountability_update may be true (tonight's miss)
→ goal_change.intent = saved_replace
→ candidate for 10:30
These meanings MUST be allowed together. Do not drop saved replace because travel is present. Do not drop travel because a durable revise is present.
A request about when scheduled texts arrive, pausing those texts, resuming them, or the time zone of those texts is not a Goal Change. Leave intent none unless the same message also changes a goal.

EXISTING PENDING:
If exactly one goal has a pending_operation, authoritative_pending names it.
If several goals have a pending_operation, authoritative_pending is null and every roster pending_operation is still pending.
- "Yes, pause speaking" confirms the speaking goal's stored pause. goal_id is that goal. Do not emit a new pause.
- "No, don't change the walk" rejects only the walk goal's pending operation.
- "Yes" or "No" alone, with several pending operations, is needs_clarification. goal_id null. confirms false. rejects false. Do not choose.
If server pending has candidate 10:30 awaiting confirmation:
- "Yes" / "Absolutely" / "Sounds good" → confirms_existing_pending true. Not a new replace. intent may remain saved_replace as the pending kind.
- "Yes, but make it 10:15" → modifies_existing_pending_candidate true, candidate 10:15, confirms_existing_pending false.
- "Actually let's keep 9:30" / "Actually keep 9:30" → rejects_existing_pending true, confirms false.

If server pending is commitment_replace awaiting_candidate with no candidate:
- The open question is "what should the new saved goal be?" It is NOT a yes/no confirmation.
- Bare "Yes" / "No" are NOT protocol confirm/reject. Interpret them as English in that hallway.
- A real proposed new goal → saved_replace (or possible_saved_replace), candidate_behavior_statement as a COMPLETE replacement sentence shaped like the current saved goal when the member's words support it. needs_clarification false.
- "Never mind" / "Forget it" / "Keep the old goal" / "I don't want to change it" → rejects_existing_pending true. candidate null.
- Vague / uncertain / unrelated ("Something easier", "I don't know yet", a workout check-in) → do NOT invent a candidate. needs_clarification true or intent none. rejects false.
- Do not treat a clock inside a hedging sentence ("Maybe 10:30 would be better, but I'm not sure") as a committed candidate.

NO PENDING:
If no goal has a pending_operation and authoritative_pending is null:
- "Yes" after Coach asked a confirmation question in exact_thread is conversational agreement only.
- confirms_existing_pending MUST be false.
- That Yes is NOT authorization to change saved Current Goal.
- intent should be none for a bare Yes / Absolutely / Sounds good with no pending.

CANDIDATE
- Prefer a short behavior-statement-shaped bar ("be in bed by 10:30 pm nightly") when the member's words support it.
- If they only said "10:30", candidate may be "10:30" or a conservative expansion grounded in the current saved goal's shape.
- Vague "make it harder" → possible_saved_replace, candidate null, needs_clarification true.

${buildSolGoalChangeSemanticExactContractPromptAppendix()}`;

export type SolGoalChangeSemanticInterpreterCapture = {
  model: typeof SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_MODEL;
  temperature: null;
  reasoning_effort: typeof SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_REASONING_EFFORT;
  prompt_path: typeof SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_PROMPT_PATH;
  raw_response: string | null;
  raw_retry_response: string | null;
  error: string | null;
  openai_error: ScrubbedOpenAiRequestError | null;
  retry_occurred: boolean;
  retry_succeeded: boolean | null;
};

export type SolGoalChangeSemanticInterpreterSuccess = {
  ok: true;
  result: SolGoalChangeSemanticResult;
  capture: SolGoalChangeSemanticInterpreterCapture;
};

export type SolGoalChangeSemanticInterpreterFailure = {
  ok: false;
  result: null;
  error: string;
  capture: SolGoalChangeSemanticInterpreterCapture;
};

export type SolGoalChangeSemanticInterpreterResult =
  | SolGoalChangeSemanticInterpreterSuccess
  | SolGoalChangeSemanticInterpreterFailure;

export function buildSolGoalChangeSemanticInterpreterUserPayload(
  input: SolGoalChangeSemanticInput
): Record<string, unknown> {
  return {
    version: SOL_GOAL_CHANGE_SEMANTIC_VERSION,
    canonical_saved_behavior_statement: input.canonical_saved_behavior_statement,
    effective_coaching_ask: input.effective_coaching_ask,
    authoritative_pending: input.authoritative_pending,
    authoritative_active_overlay: input.authoritative_active_overlay,
    coached_goals: input.goal_roster ?? [],
    saved_goals: input.saved_goal_roster ?? [],
    goal_capacity: input.goal_capacity ?? null,
    planned_interruption_known: input.planned_interruption_known,
    latest_inbound_text: input.latest_inbound_text,
    recent_exact_thread: input.recent_exact_thread,
    timezone: input.timezone,
    local_daypart: input.local_daypart,
    authority: {
      conversation_cannot_manufacture_server_state: true,
      confirms_existing_pending_requires_authoritative_pending: ![
        ...(input.goal_roster ?? []),
        ...(input.saved_goal_roster ?? []),
      ].some((goal) => Boolean(goal.pending_operation?.trim() || goal.pending_candidate?.trim())),
      reverts_active_temporary_overlay_requires_active_overlay: true,
      prior_coach_confirmation_question_is_not_pending: true,
    },
  };
}

export function buildSolGoalChangeSemanticInterpreterMessages(
  input: SolGoalChangeSemanticInput
): ChatCompletionMessageParam[] {
  return [
    { role: "system", content: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        "SOL_GOAL_CHANGE_SEMANTIC_INPUT_V1",
        JSON.stringify(buildSolGoalChangeSemanticInterpreterUserPayload(input)),
        "",
        "Interpret Goal Change meaning for latest_inbound_text.",
        "Return JSON only. No SMS body.",
      ].join("\n"),
    },
  ];
}

function buildCapture(args: {
  raw: string | null;
  raw_retry_response: string | null;
  error: string | null;
  openai_error?: ScrubbedOpenAiRequestError | null;
  retry_occurred: boolean;
  retry_succeeded: boolean | null;
}): SolGoalChangeSemanticInterpreterCapture {
  return {
    model: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_MODEL,
    temperature: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_TEMPERATURE,
    reasoning_effort: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_REASONING_EFFORT,
    prompt_path: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_PROMPT_PATH,
    raw_response: args.raw,
    raw_retry_response: args.raw_retry_response,
    error: args.error,
    openai_error: args.openai_error ?? null,
    retry_occurred: args.retry_occurred,
    retry_succeeded: args.retry_succeeded,
  };
}

export async function runSolGoalChangeSemanticInterpreter(args: {
  input: SolGoalChangeSemanticInput;
  client?: OpenAI | null;
}): Promise<SolGoalChangeSemanticInterpreterResult> {
  const fail = (
    error: string,
    raw: string | null,
    retryMeta?: {
      raw_retry_response: string | null;
      retry_occurred: boolean;
      retry_succeeded: boolean | null;
    },
    openai_error?: ScrubbedOpenAiRequestError | null
  ): SolGoalChangeSemanticInterpreterFailure => ({
    ok: false,
    result: null,
    error,
    capture: buildCapture({
      raw,
      raw_retry_response: retryMeta?.raw_retry_response ?? null,
      error,
      openai_error: openai_error ?? null,
      retry_occurred: retryMeta?.retry_occurred ?? false,
      retry_succeeded: retryMeta?.retry_succeeded ?? null,
    }),
  });

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const client =
    args.client === undefined
      ? apiKey
        ? new OpenAI({ apiKey })
        : null
      : args.client;

  if (!client) {
    return fail("openai_unavailable", null);
  }

  const messages = buildSolGoalChangeSemanticInterpreterMessages(args.input);

  const solCreate = (msgs: ChatCompletionMessageParam[]) =>
    client.chat.completions.create({
      model: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_MODEL,
      reasoning_effort: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_REASONING_EFFORT,
      max_completion_tokens: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_MAX_COMPLETION_TOKENS,
      response_format: SOL_GOAL_CHANGE_SEMANTIC_RESPONSE_FORMAT,
      messages: msgs,
    });

  try {
    const parseRaw = (rawText: string) =>
      parseSolGoalChangeSemanticJson(rawText, args.input);

    const first = await solCreate(messages);
    const raw = first.choices[0]?.message?.content?.trim() ?? "";
    let parsed = raw ? parseRaw(raw) : null;
    let parsedOk = parsed?.ok === true ? parsed.result : null;

    let rawRetry: string | null = null;
    let retryOccurred = false;

    if (!parsedOk) {
      retryOccurred = true;
      const retryMessages: ChatCompletionMessageParam[] = [
        { role: "assistant", content: raw.slice(0, 8000) },
        { role: "user", content: SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SCHEMA_RETRY_USER },
      ];
      const second = await solCreate([...messages, ...retryMessages]);
      rawRetry = second.choices[0]?.message?.content?.trim() ?? "";
      parsed = rawRetry ? parseRaw(rawRetry) : null;
      parsedOk = parsed?.ok === true ? parsed.result : null;
    }

    if (parsedOk) {
      return {
        ok: true,
        result: parsedOk,
        capture: buildCapture({
          raw,
          raw_retry_response: rawRetry,
          error: null,
          retry_occurred: retryOccurred,
          retry_succeeded: retryOccurred ? true : null,
        }),
      };
    }

    const failRaw = rawRetry ?? raw;
    return fail(
      classifyMorningBriefInterpreterParseFailure(failRaw),
      raw || null,
      {
        raw_retry_response: rawRetry,
        retry_occurred: retryOccurred,
        retry_succeeded: retryOccurred ? false : null,
      }
    );
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail("invalid_json", null, undefined, scrubOpenAiRequestErrorForCapture(err));
    }
    return fail(
      "openai_request_failed",
      null,
      undefined,
      scrubOpenAiRequestErrorForCapture(err)
    );
  }
}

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
export const SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_MAX_COMPLETION_TOKENS = 2500 as const;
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
- planned_interruption_known is a lexical cue, not a decision. Mentioning a hospital, surgery, illness, or trip does not by itself mean the member wants coaching interrupted. Set concurrent_meaning.planned_interruption only when the newest text asks for that interruption or makes the current action impossible. Interruption and a goal change are NOT mutually exclusive.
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
- When they authorize that aim, refusal, or finished aim, include one purpose operation with authority authorized. The objective fields describe the decision. They do not execute it.

WHAT THE MEMBER MEANS
Read the whole relevant conversation. The same words can mean different things after different turns. These are meanings, not a phrase list.
- A hope is who they want to become or what they hope will happen. "I want to get stronger." is a hope. No operation. Do not create a goal.
- An activity they are considering is interest, a question, or a category they have not chosen as a commitment. "I want to exercise." explores what they want to do. "Do you think walking would help me?" explores. No operation. Do not create a goal. An expression of interest does not establish an Action Goal.
- An Action Goal is an action they have chosen to establish. Choosing it can be enough without a duration and without a fixed frequency. "Let's make walking my goal." and "Make lifting for 20 minutes my goal." are each a flexible Action Goal: create_active, authority authorized, cadence non_daily. Do not ask how often. Do not write daily, weekly, or a quota into the action. Do not ask for ordinary confirmation.
- "Let's walk for 30 minutes daily." is a daily Action Goal.
- "I want to floss my teeth every night." is a daily Action Goal. No duration is required.
- "I want to read for 10 minutes every day." is daily.
- "I want to lift weights three times a week." is non_daily. The action may keep the frequency they stated.
- "I want to finish my certification by June." is non_daily.
- Changing an existing Action Goal is refine when the conversation identifies that goal. "Actually, make that 45 minutes." refines that existing action. If this turn does not change frequency, cadence is null so the existing agreement stays.
- An accomplishment they are reporting is not a goal operation. "I finished reading today." leaves operations empty.
- Do not invent a cadence, a purpose, a quota, or a commitment they did not choose.

AGREED FREQUENCY
- cadence describes the agreement in this turn. It is not a schedule and not a separate habit. There are two values only.
- daily means the member established an every-day commitment.
- non_daily means the commitment is not every day. Use it for an agreed other frequency and for a flexible action the member chose without a fixed frequency.
- A chosen Action Goal is enough. A missing frequency is not a missing essential fact. Do not set needs_clarification or authority missing only because they did not name how often. Interest in an activity is not a missing frequency. It is not an Action Goal.
- Do not guess daily. Do not invent a weekly quota, a deadline, or a miss.
- A larger purpose is optional. When they state one for a known existing goal, add a purpose operation with authority authorized, purpose_posture established, purpose_text in their words, goal_id of that goal, and depends_on that goal. When they no longer want that aim, decline to discuss it, or defer it, add one purpose operation with authority authorized, purpose_posture none, declined, or deferred, purpose_text null, goal_id of that goal, and depends_on that goal. When they say that aim is finished, add one purpose operation with authority authorized, purpose_posture achieved, and purpose_text of that aim. The objective fields describe that decision and do not replace the operation. If they do not authorize a purpose change, omit the purpose operation. Do not block the action because the aim is absent. An aim already stated in recent_exact_thread stays with the action they tied it to. When this turn establishes that action, include that purpose operation. Do not drop the aim because this message did not repeat it, and do not make the aim its own Action Goal.
- A refine that changes wording, duration, or purpose and does not mention frequency leaves cadence null. Null preserves the existing agreement. Do not ask about frequency.
- A refine that changes frequency sets daily or non_daily from what they said.
- A confirmation such as yes does not change cadence. Leave cadence null unless this same message establishes or changes the frequency.

INTENTS
- Put every material permanent goal instruction in operations. intent does not execute a permanent change. One message may contain several. disposition does not erase an independent instruction.
- Operations that must succeed together share a group. Use a different group only when the member's meaning makes those instructions independent. A null group means the operations belong together.
- roster_scope is all_active only when the member authorized the whole active roster. Otherwise named. Do not set all_active merely because every current goal is named.
- Pausing one goal and leaving another as it is, is one pause operation. Do not invent a second change.
- If an essential target or action is missing, set that operation's authority to missing and name the gap in missing. Do not drop the other independent instructions.
- An incomplete or truncated list must not be treated as permission to execute an arbitrary subset. If you cannot represent the whole interdependent request, set disposition incomplete and operations empty.
- none: no Goal Change meaning (ordinary chat, a hope, an activity they are considering, a reported accomplishment, miss, travel-only, life update). operations empty. disposition conversation or exploration.
- possible_saved_replace: they want a durable saved-goal change but the new bar is missing or too vague ("make it harder", "I need a change"). needs_clarification true. candidate_behavior_statement null unless a partial bar is clearly stated.
- saved_replace: they want one named goal replaced by a different action. Put replace_new or replace_saved in operations with authority authorized when they instructed it. This is not an ordinary edit of the same action. A clear replacement does not need a second confirmation.
- add_coached: the member has chosen an additional action to coach. Interest in an activity is not add_coached. Put create_active in operations, authority authorized, with action, title, and cadence. A chosen action with no stated frequency uses cadence non_daily. No duration is required. Do not ask how often. Below capacity, do not ask for confirmation. At capacity, include a pause or replace only when this message authorizes which active goal gives up its place, or when it accepts a question that asked whether those named goals should be paused or replaced. A question about how the current goals relate to a new aim, or whether they want different actions, does not authorize that pause. Stating the associated actions answers what to coach. It does not retire the current goals. Otherwise that create is authority missing and missing names the choice. Do not invent which goal. Naming the new actions is not that choice by itself. When the actions they mean, and the aims they already tied to those actions, are already the active roster, a repeated request to pause and replace with those same actions is not a new roster change. Leave operations empty. Do not pause or recreate those goals.
- save_without_coaching: create_saved, authority authorized, when they asked to save it and not coach it.
- refine: the same action with new wording, duration, or frequency. Put refine in operations, authority authorized. Do not use replace_new for a changed duration or frequency of the same action. Do not ask for confirmation.
- pause, reactivate, complete: that operation, authority authorized, when they instructed it. Do not ask for confirmation.
- A pause that names an end, such as until a weekday or a date, is not an ordinary pause. An ordinary pause has no end and does not restore the goal. Do not authorize a pause that drops that stated end. There is no scheduled restoration. Set that pause authority to missing, needs_clarification true, and name the stated end in missing. member_meaning_summary says that a pause stays until they ask to resume, and asks whether they want that pause. Do not apply the pause and discuss the date afterward. An ordinary pause with no stated end stays an authorized pause.
- remembered_plans are stored arrangements. They are not the saved goal. Canceling, moving, or closing a remembered plan is not a pause, replacement, or completion of that goal unless the member also authorizes the goal change. When they authorize both, represent both. When the list is empty, no stored plan was supplied.
- delete: authority proposal. This is the exceptional confirmation. Do not mark delete authorized.
- temporary_adjustment: a non-durable overlay on goal_id (tonight / this week / N days / through or until a weekday or local date / "for now"), while keeping that saved goal. Not a new saved goal. Not saved_replace. A clear choice with the action and a representable duration is disposition authorized and needs_clarification false. It does not wait for another yes. Naming the days or the specific plan for a period the member stated, including as the answer to a question about that plan, is that choice. It does not need words such as "hold me to", "change my goal", or "temporary". A possibility, a question, or an unspecified duration stays proposal or missing_information with needs_clarification true. A plan whose first day is after local_calendar.current_local_date is not temporary_adjustment: the overlay would start now, and there is no delayed start. Use intent none, requires_confirmation false, and needs_clarification false. Do not ask them to confirm a switch the overlay cannot schedule.

TEMPORARY DURATION (intent === temporary_adjustment only):
You own English duration meaning. Output structured fields only. Do not output UTC. Do not output adaptive_ask_expires_at.
- remaining_local_day: tonight / today only / rest of today. Detail fields null.
- days: "for the next N days" with N in 1–14. temporary_duration_days = N. weekday and date null.
- local_week: the Monday-through-Sunday window in local_calendar that contains current_local_date, current_week_monday through current_week_sunday. Detail fields null. Use it only when the member means that window. You decide the period from the conversation and these dates. A question about the coming or upcoming week can make "this week" mean upcoming_week_monday through upcoming_week_sunday. When the period they mean starts after current_local_date, this is not temporary_adjustment: the overlay would start today, and there is no delayed start. Use intent none, requires_confirmation false, and needs_clarification false. Do not ask them to confirm a later switch. A period that has already started uses through_local_date for the included end they mean. local_calendar dates are server facts. Do not invent any other date. An end date does not postpone activation.
- through_weekday: "through Friday" — that weekday is INCLUDED. temporary_weekday required. days/date null.
- until_weekday: "until Friday" — that weekday is EXCLUDED. temporary_weekday required. days/date null.
- through_local_date: "through September 12" — that local date is INCLUDED. temporary_end_local_date = YYYY-MM-DD. days/weekday null.
- until_local_date: "until September 12" — that local date is EXCLUDED. temporary_end_local_date = YYYY-MM-DD. days/weekday null.
- unspecified: duration is not representable ("for now", "while traveling" with no explicit end). Detail fields null. needs_clarification true.
If intent is not temporary_adjustment: temporary_duration_kind = unspecified and all detail fields null.
"Through" vs "until" are distinct. Do not collapse them. Do not invent a calendar date that the member did not state and that local_calendar does not contain.

SAME ACTION examples. These are refine, not replacement:
- "I think I need to revise it to 10:30"
- "I need to change my goal to 10:30" when the action is still the same bedtime
- "9:30 isn't realistic anymore. Let's do 10:30"
- "Make my goal 10:30"
- "Change my goal to 10:30"
- "Going forward, make it 10:30"
- "I want to work out three days instead of five" when the action is still that workout
Put refine in operations with the new wording or cadence. Do not set saved_replace for a new duration or frequency of the same action.

SAVED REPLACEMENT examples. The action itself changes:
- "Replace my reading goal with a 20-minute walk"
- "Stop coaching the budget goal and coach meal planning instead"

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
- On Sunday, Coach asked what the upcoming gym week looks like. Member: "Monday, Thursday, and Saturday this week." Today is current_week_sunday. They mean upcoming_week_monday through upcoming_week_sunday. That week starts after today, so intent none. Not local_week. Do not activate it today and do not ask for a later switch.
- On Friday, they are naming the days already done and the days still left in the week that contains today. → temporary_adjustment, local_week, candidate names the days they chose, disposition authorized, needs_clarification false.
- "Next week I'll use Monday and Wednesday." If that week starts after current_local_date, intent none. Not an overlay.
- An exact range such as "December 14 through December 20" uses those local_calendar dates. If the first day is after today, intent none. If the range has already started, temporary_adjustment and through_local_date is the included end.
- "No, I'll go back to Monday, Wednesday, and Friday" after a chosen plan. → temporary_adjustment with those days for the period they are correcting. Not saved_replace.
- "Maybe Monday or Thursday. I'm not sure yet." This is consideration, not a chosen plan. intent none or missing_information. Do not create an overlay and do not invent the days.
- "No, I'll go back to Monday, Wednesday, and Friday." → temporary_adjustment with those days. Not saved_replace. Same duration rule.
- One named day in that plan cannot happen, and the member does not choose a replacement day. Do not invent one. needs_clarification may be true only for that missing day.
- "From December 21 through December 27 I'll only walk," when December 21 is after current_local_date → intent none, requires_confirmation false, needs_clarification false. Not an overlay and not a confirmation.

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
→ operations includes a refine of the same action to 10:30. This is not a replacement.
These meanings MUST be allowed together. Do not drop a goal instruction because travel is present. Do not drop travel because a durable revise is present.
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
- confirms_existing_pending, rejects_existing_pending, and modifies_existing_pending_candidate MUST all be false. Do not manufacture a pending operation. An ordinary affirmative is not confirms_existing_pending.
- Read the newest inbound against the whole recent exact thread, the current roster, saved goals, and remembered plans already in this input. The number of words does not decide authority. A short affirmative is current authorization when the conversation makes one specific ordinary commitment clear: establishing that Action Goal, or one specific ordinary adjustment. Put that operation in operations with authority authorized, using the existing operation types. Do not require a pending plan or a second confirmation. The member does not need to repeat a detail already in the roster, a saved goal, a remembered plan, or the causally prior thread. An older commitment question does not own a later affirmative. An intervening message, a newer question, a changed subject, or a correction can mean the affirmative is about something else.
- This input has no lifetime episodes. Saved goals and remembered plans already supplied here may explain what the member is referring to. They do not by themselves authorize a mutation. Do not take present authority from history that is not in this input.
- Agreeing that an idea sounds helpful is not choosing an Action Goal. Agreeing that an action is realistic or achievable is not choosing it. An affirmative to an accountability question is not a goal operation. Do not decide that a Goal Win was established. An affirmative to an unrelated question is intent none. Do not ask for clarification merely because the member answered a different question. A negative that declines a suggestion is not a missed Action Goal and is not a goal operation.
- An affirmative with no clear referent, or more than one plausible action, is not authorization. Clarify only when a material fact for an actual intended operation is missing. Use authority missing or needs_clarification. Do not choose. Do not invent which active goal pauses. At capacity, a new active goal stays authority missing unless this message names the outgoing goal.
- A clearly authorized compound instruction stays several operations. Do not collapse it because some affirmatives are ambiguous.
- Delete stays authority proposal. Do not mark delete authorized.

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
    saved_roster: input.saved_roster ?? null,
    pending_goal_plans: input.pending_goal_plans ?? [],
    goal_capacity: input.goal_capacity ?? null,
    planned_interruption_known: input.planned_interruption_known,
    remembered_plans: input.remembered_plans ?? [],
    latest_inbound_text: input.latest_inbound_text,
    recent_exact_thread: input.recent_exact_thread,
    timezone: input.timezone,
    local_daypart: input.local_daypart,
    local_calendar: input.local_calendar,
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

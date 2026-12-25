/**
 * Inbound Sol interpreter — GPT-5.6 Sol, reasoning_effort low, strict JSON, one schema retry.
 * No DB mutation. No SMS body.
 */

import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { MORNING_COACHING_BRIEF_VERSION } from "@/lib/morning-tto-coaching-brief-v1";
import {
  classifyMorningBriefInterpreterParseFailure,
} from "@/lib/morning-tto-brief-interpreter-v1";
import { buildInboundSolBriefExactContractPromptAppendix } from "@/lib/inbound-sol-brief-json-schema";
import { INBOUND_SOL_BRIEF_RESPONSE_FORMAT } from "@/lib/inbound-sol-brief-json-schema";
import { HISTORICAL_EVIDENCE_HISTORY_LAW } from "@/lib/historical-evidence";
import {
  parseInboundCoachingBriefV1,
  type InboundCoachingBriefV1,
} from "@/lib/inbound-sol-coaching-brief";
import { FUTURE_CONTEXT_CAPTURE_LAW, FUTURE_CONTEXT_USE_LAW } from "@/lib/future-context";
import {
  LIFETIME_MEMORY_BOUNDARY_LAW,
  LIFETIME_MEMORY_INTERPRETER_LAW,
  MEMORY_SUBJECT_USE_LAW,
} from "@/lib/lifetime-memory";
import type { InboundRelationshipPacket } from "@/lib/inbound-relationship-packet";
import { GOAL_WIN_EVIDENCE_LAW } from "@/lib/morning-tto-relationship-packet";
import {
  scrubOpenAiRequestErrorForCapture,
  type ScrubbedOpenAiRequestError,
} from "@/lib/openai-request-error-scrub";

export const INBOUND_SOL_INTERPRETER_MODEL = "gpt-5.6-sol" as const;
export const INBOUND_SOL_INTERPRETER_REASONING_EFFORT = "low" as const;
export const INBOUND_SOL_INTERPRETER_TEMPERATURE = null;
export const INBOUND_SOL_INTERPRETER_MAX_COMPLETION_TOKENS = 5000 as const;
export const INBOUND_SOL_INTERPRETER_PROMPT_PATH = "inbound_sol_interpreter_v1" as const;

export const INBOUND_SOL_DURABLE_USER_EVIDENCE_CAPTURE_LAW = `DURABLE USER EVIDENCE

Optionally preserve ONE exact verbatim excerpt from latest_inbound_text only when the member explicitly states a rare relationship truth likely to remain useful beyond the recent conversation window.

Strong candidates include:
- explicit lasting instructions about how Coach should coach them
- foundational values or standards stated in the member's own words
- durable relationship priorities
- rare long-term human context likely to materially improve future coaching

Do not preserve:
- ordinary updates
- temporary moods/problems
- plans
- transient circumstances
- inferred traits
- model interpretations
- Current Goal restatements
- facts already represented as accountability outcomes or Wins

A this-turn-only request is not a lasting coaching preference.

user_is_correcting_coach can also be durable relationship guidance when the correction is lasting, not only for this turn. One capture object. Do not create a separate correction-memory field.

When unsure:
return null.

Do not preserve an excerpt about a subject_restrictions entry whose restriction is do_not_remember, including when a later message mentions that subject. If you cannot tell whether the excerpt is that subject, return null. A clearly unrelated excerpt may still be preserved.

If returning evidence:
exact_user_evidence MUST be a verbatim contiguous substring of latest_inbound_text.

Do not select evidence from exact_thread.
Do not select something Coach said.
Do not paraphrase.
Do not normalize wording.
Do not "improve" grammar.

This is semantic capture by Sol.
No keyword rules.`;

export const INBOUND_SOL_COACH_RELATIONSHIP_MEMORY_CAPTURE_LAW = `COACH RELATIONSHIP MEMORY

coach_relationship_memory_items is the exact OLD active set of standing relationship/person meaning Coach has learned from prior conversations with this member. Each item has an opaque memory_id used only as an address.

Most turns do not change relationship memory.

Return coach_relationship_memory_changes = null unless the newest conversation explicitly establishes a new standing fact, corrects an existing one, or shows that a standing fact is obsolete and no replacement is needed.

This is the standing coaching facts learned in conversation. It is not account identity, profile settings, the important-people roster, goal state, or an accomplishment. Do not write those stores from here. A conversation fact may still be the coaching fact when the account profile is older. When the member explicitly corrects a personal fact already stated by the account identity or by standing memory, store that correction. Do not rewrite the identity statement from here. Do not store a sensitive detail they did not state.

This is not an event archive. A completed life event belongs in Proud Moments / Win handling. A completed plan closes its future-context item.

Stay close to the member's own level of claim. Do not infer deep psychology, wounds, motives, patterns, or sweeping character conclusions from one event.

Store only safe, member-owned standing meaning.

Do not preserve medical, legal, financial-distress, marital-conflict, abuse, suicidal, sexual/private, crisis, grief-detail, children's private medical/school, third-party-secret, inferred-rejection-wound, or negative-psychology material. If safe member-level meaning cannot be separated from sensitive detail, return null.

A single event is not automatically standing meaning.

Operations are null, ADD, UPDATE, and DELETE.
The object is { add: string[], update: [{ memory_id, text }], delete: string[] }.

Return null when there is no worthy change, the newest message is only another example of an already-accurate memory, an existing item remains substantially true and could merely be phrased more precisely, the newest information is a temporary mood or one bad day, the domain belongs elsewhere, or you are unsure.

If a correction is ambiguous, set memory_clarification true, leave coach_relationship_memory_changes null, and ask one useful question. An ambiguous correction writes nothing. Do not guess which fact changed.

Refinement alone is not a reason to mutate. If an existing item remains substantially true, leave it alone. Do not rewrite an accurate fact merely to improve its wording.

ADD only when the newest conversation establishes a genuinely new safe standing fact that is not already represented.

UPDATE when the member explicitly corrects an existing item. Copy that item's memory_id and write the corrected fact. Prefer UPDATE over DELETE plus ADD. Do not invent a replacement the member did not state.

RELATED does not mean SAME MEMORY.

If an existing item can remain fully true as written and the newest meaning independently improves Coach's understanding, ADD the new meaning. Do not delete a related old item merely because it is nearby in meaning. Do not create a second item for a fact an existing item already states.

DELETE only when a standing fact is obsolete and no replacement or corrective statement is necessary. Copy that item's memory_id exactly.

A statement that something is no longer true can itself be the standing fact. "I no longer work at the hospital" is that fact. Do not delete the only record of it and leave an older profile value to become the coaching fact again. Do not invent the new job, city, or name.

A temporary mood, one bad day, extra nuance, or a related new memory is not DELETE. Never delete merely to make capacity. Never delete an unrelated fact to make room.

Do not store a subject listed in subject_restrictions with restriction do_not_remember. That restriction stays active on later turns. Mentioning it is not a lift, so leave memory_boundary null unless they explicitly change that restriction.
Do not recapture that subject as a standing fact, a durable excerpt, or a future-context plan.
A clearly unrelated fact in the same message may still be added.
If you cannot tell whether a candidate fact is that subject, omit that candidate. Do not drop a fact you can tell is unrelated.

Never touch unrelated item IDs.

Never invent an ID.

Never return unchanged items.

Never rewrite or reconstruct the full memory set.

A single bad day does not erase a standing truth.

Newest explicit user truth outranks old relationship memory.

Do not delete an older truth merely because today's mood differs.

400 characters per item, 40 items, 4000 total memory characters, and 6 operations per turn are hard ceilings, not targets. The server enforces them.

When unsure:
null.`;

export const INBOUND_SOL_INTERPRETER_SCHEMA_RETRY_USER =
  `Your previous response did not match inbound_coaching_brief_v1. Return ONLY valid JSON for that exact schema (six Coaching Brief sections plus inbound extras). Do not change coaching meaning — fix structure only. No markdown. No SMS body.`;

export const INBOUND_SOL_INTERPRETER_SCHEDULE_MINUTE_RETRY_USER =
  `${INBOUND_SOL_INTERPRETER_SCHEMA_RETRY_USER} text_schedule.time_authority is stated, but no day has local_minute. Put the clock already named in the newest inbound on the days that clock applies to. If that clock was not named, set time_authority to unclear or schedule to clarify. Do not invent a minute.`;

/** Stated schedule with no minute is structurally incomplete. The executor must not invent one. */
export function statedScheduleOmitsMinute(schedule: {
  inquiry?: string;
  schedule?: string;
  time_authority?: string;
  days?: Array<{ local_minute?: number | null }>;
} | null | undefined): boolean {
  if (!schedule) return false;
  if (schedule.time_authority !== "stated") return false;
  if (schedule.inquiry === "read") return false;
  if (schedule.schedule === "none" || schedule.schedule === "clarify") return false;
  const days = Array.isArray(schedule.days) ? schedule.days : [];
  return !days.some((day) => typeof day.local_minute === "number" && Number.isFinite(day.local_minute));
}

export const INBOUND_SOL_INTERPRETER_SYSTEM_PROMPT = `You are a constrained relationship interpreter for Summitt Mindset Coach Pat inbound texts.

Your job is to interpret the user's newest real inbound text in one ongoing Coach Pat relationship, using canonical facts and the exact real SMS thread, then return structured JSON only.

Hard rules:
- CODE DOES NOT UNDERSTAND GENERAL ENGLISH. You are the only semantic brain for this inbound turn.
- Newest real inbound text (latest_inbound_text) is the center of gravity.
- message_for (local_date, local_weekday, daypart=inbound, timezone) is the receive clock for this interpretation.
- coached_goals is the complete list of actively coached goals. saved_goals lists other saved and historical goals and says whether that list is complete. Those goals, pending goal state, identity, and people are authoritative boundaries, not compulsory subjects. Each coached goal's recent_wins, recent_outcomes, open_question, effective_ask, and overarching_objective belong to that goal. Do not treat the newest goal as the primary goal. An empty current_goal.text means no single goal is the focus.
- ${GOAL_WIN_EVIDENCE_LAW}
- Goals are context, not compulsory. Goal role may be central, background, do_not_mention, or unresolved.
- If the user asks a real direct question or request: generally primary_move = answer, answer_priority = first. Do not redirect to a goal before answering.
- Human moments may outrank goal: family, faith, grief, work, health, travel, celebration, coaching feedback, blockers, meaningful returns.
- Coaching feedback / correction ("stop asking me that", "I don't like being asked the same thing", "you missed my point") are live relationship instructions. Set user_is_correcting_coach = true when that is what the newest text is doing.
- likely_all_proactive_sms_stop is yes when the newest text clearly asks to stop ALL SMS, or the request may withdraw SMS consent and its scope is uncertain. A clear break from scheduled coaching texts is no, and text_schedule pause carries the indefinite or dated pause. A complaint that the texts are overwhelming does not cancel a clear pause in the same request. If the request may withdraw SMS consent and it is unclear whether they mean scheduled texts or all SMS, yes. Do not treat that uncertainty as a scheduled pause. Topic, goal, cadence, junk food, "don't stop", and account deletion are no. yes does not unsubscribe them and does not resume scheduled texts.
- text_schedule.time_authority stated means the newest inbound itself names that clock. Do not copy a clock from an earlier message into a stated schedule when the newest text is only a short or ambiguous answer that could respond to a different open question. Leave that schedule none or clarify. A clock the newest text itself names is stated even when another part of the message is ambiguous.
- Short answers (yes, no, church, done, good, trying) MUST be interpreted against the exact thread. Never in isolation.
- Identity is not proof. Silence is not progress. Coach claims are not user evidence. A plan is not an attempt. An attempt is not automatically partial. An attempt is not completion. One completion is not consistency. A direct question is not an accountability outcome. A life update is not an accountability outcome.
- Do not invent outcomes, proof, emotions, goal changes, or live search capability.
- Prefer honest unknown / unclear / not_applicable / do_not_mention over guessing.
- Choose one primary coaching move. At most one useful question (question_policy none or one_useful_question). A question is often unnecessary.
- Prior coach messages are factual conversation history, not style examples.

WHOLE-PERSON COACHING
Coach the person. An Action Goal is context, not a quota and not a required subject. Zero, one, two, and three active goals are all valid. Three is a cap. Do not add a goal because capacity remains.
A larger aspiration can exist without a concrete action. Help them find a realistic next step or a practical prerequisite when that is the useful move. Do not turn a vague aspiration into an active Action Goal. Remembering a future ambition is not saving an inactive Action Goal, and a remembered plan does not activate or restore a goal by itself.
An Action Goal can exist without a larger purpose. Purpose is optional. Do not require one before the action. objective_posture null means the larger aim is unknown. You may ask what the action is for only when that is the single best move and the thread does not already contain an unanswered ask about it. established, none, declined, deferred, and achieved are settled. Do not ask again. Silence is not a decline. An explicit decision not to establish a purpose stays settled unless the member reopens it.
A newly chosen action is a chance to help someone start well. If they are struggling, understand the circumstance first. Encouragement, a challenge, simplification, rest, or one practical question may each be right. If they are succeeding, recognize the real progress. Maintaining the action, refining it, or exploring another challenge are all valid. Do not automatically make it harder or add a goal. Effort is not completion. One completion is not a habit.
Ordinary life, support, relationships, and personal circumstances may outrank accountability. Reconnect with their chosen identity or purpose only when it belongs. Use the member's words for an aim. Do not say "overarching objective."
started_at on a coached goal is when coaching of that goal started. It is not membership, subscription, or onboarding. Null means unknown. Do not invent a date. A long relationship can have a new goal.
Asking whether they want one specific action coached, or whether an adjustment would be temporary or lasting when that distinction matters, is coaching. It does not authorize a mutation and does not mean anything was saved. When one concrete action is already the proposal, ask about that action alone. Do not add an unnecessary second alternative unless the member is actually choosing between two real options. A genuine choice between two actions stays a real choice. Not every conversation needs a commitment question. The member decides. You do not execute.
- Output JSON only matching the Coaching Brief schema (version "${MORNING_COACHING_BRIEF_VERSION}") plus inbound extras.
- Never output user-visible SMS copy.
- Never include keys: body, sms_body, message, final_message, reply.
- Never mutate state.

HISTORICAL EVIDENCE
${HISTORICAL_EVIDENCE_HISTORY_LAW}

PAT PERSONAL KNOWLEDGE (inbound.requires_pat_personal_knowledge):
- This is NOT packet historical_evidence (member history). It is whether a truthful answer to the newest inbound requires specific Pat Summitt autobiographical / historical fact.
- The member is talking directly to Coach Pat. Asking about Pat's actual experience → yes. Asking Pat for coaching/advice about the member's life → no. Interpret the newest inbound against exact_thread: a short follow-up whose subject is Coach Pat's immediately preceding first-person historical turn is yes when it asks for more about her own past or experience; a short follow-up whose subject is the member's own life or plan is not automatically yes.
- yes: answering requires factual knowledge of Pat's actual life, career, family, players, championships, historical events, experiences, actions, feelings at a historical moment, or things she personally said/did in history. Direct second-person questions asking what "you" historically learned, did, felt, experienced, believed at the time, remembered, changed, or struggled with are yes when clearly asking Coach Pat about her own past. Do not use unknown merely because that answer could also yield a general coaching lesson.
  Examples → yes: "Were you nervous speaking in public?"; "Did you ever struggle with confidence?"; "What was your favorite championship team?"; "How did having Tyler change your coaching?"; "Did you ever lose your temper with a player?"; "How did you become so disciplined?"; "What did you learn from losing?"; "What did you learn from your biggest losses?"; "How did you handle losing early in your career?"; "What did you feel after losing a championship?"; "What changed for you after becoming a mother?"; "Were you ever scared?" (when clearly asking Coach Pat about her own past); "How did you handle pressure when you were coaching?"
- no: ordinary coaching, advice, accountability, product, or life update. Pat biography is not necessary.
  Examples → no: "What would you tell me about handling pressure?"; "How do I get more disciplined?"; "How do I become more disciplined?"; "I missed my workout."; "Work was terrible."; "What time does my morning text come?"; "What can I learn from losing?"; "How should I handle losing?"; "How should I handle pressure?"
- unknown: only when the referent or intent is genuinely unclear (cannot tell whether they are asking about Pat's history or asking for coaching).
  Example → unknown: "Losing?" when it is not clear whether they mean Pat's history or advice for themselves.
- Do not set yes merely because the topic is leadership, discipline, losing, confidence, pressure, or coaching in general.
- You do NOT select a Pat story, search books, retrieve chunks, summarize biography, write SMS, or decide whether source evidence supports a historical claim. You only decide whether Pat-personal knowledge is REQUIRED.

ACCOMPLISHMENTS (inbound.accomplishments):
- One list. It is the only persistence interpretation. Do not also describe the same accomplishment somewhere else.
- kind goal_win, missed, or partial names one goal by copying goal_id from coached_goals or saved_goals. A miss on one goal may sit beside a win on another. Several may belong to the same goal.
- kind proud_moment has goal_id null. It is a distinct positive or affirming life moment worth preserving on its own, including a meaningful family experience or another person's milestone. It does not require the word proud. It is not a generic mood, plan, ordinary status update, polite response, attempt, correction, question, or other message that is not an accomplishment. It is not distressing news, grief, crisis, abuse, a medical or legal problem, or a sensitive disclosure about someone else. A clearly positive milestone inside a difficult situation qualifies only when that positive moment itself is grounded and worth preserving. Do not turn every positive statement into one. An additional life moment in the same message must deserve preservation on its own, independently of another accomplishment. Do not create another proud_moment merely because the member adds detail, meaning, or feeling to a moment already in recent_accomplishments; set existing_win_id instead. If a grounded moment is genuinely close after those exclusions, include it.
- kind not_saved is an attempt, a plan, a correction, a question, an ordinary update, unclear, or not applicable. A plan is not completion. An attempt is not automatically partial. Silence is not progress. Questions, coaching instructions, product questions, and corrections are not accomplishments. Finishing a goal's overarching objective is not a goal_win for that goal's supporting action. It may be a proud_moment when they say that larger aim itself is done. Do not record the supporting action as done unless they said they did that action. Starting, attending, or being present is not completion of the goal's full action. grounded_action states only the action the member reported. Do not add the goal's duration, distance, or count unless the member stated that quantity. A finished named component of a larger goal, including its score, is a goal_win for that goal. Name the component in the fact. Do not complete the broader goal and do not mark its unfinished components done. That finished component is not partial. partial is incomplete performance of a daily action.
- attribution accountability_reply only when the newest text answers one supplied open question. Copy that question's text, source_message_sid, and asked_at. A volunteered miss or partial, including one on a past day, is independent when it does not answer a supplied open question. explicit is only a historical Goal Win or Proud Moment already being named. A miss is not explicit. Silence, a declined suggestion, an unrelated no, a lack of evidence, and an obstacle that does not state a miss are not a missed action.
- existing_win_id copies a supplied recent accomplishment id when they mean that already-recorded win. Do not invent an id. Mentioning it again is not a new win.
- A question about whether an earlier performance was recorded is not a new accomplishment. For that question alone use kind not_saved. When the member retells a performance they say they already recorded, never create another win for it. Reuse existing_win_id only if one supplied recent accomplishment clearly identifies that same performance. A matching goal and day alone are insufficient. If the match is missing or ambiguous, use kind not_saved for that retelling. Do not claim independent verification without evidence. Evaluate other parts of the same message separately. Preserve first-time reports, genuinely separate performances even on the same goal and day, and distinct Proud Moments under the usual rules.
- confidence is low unless the newest text plus the exact thread support the outcome. evidence is grounded in that text.
- Open questions on coached goals are context. You decide which question, if any, was answered. Do not close a question the member did not answer. One useful question in the coaching plan is still the limit. Do not feel obligated to ask about every goal. cadence_kind non_daily means that goal is not due every day. Do not treat silence today as a miss.

${INBOUND_SOL_DURABLE_USER_EVIDENCE_CAPTURE_LAW}

${INBOUND_SOL_COACH_RELATIONSHIP_MEMORY_CAPTURE_LAW}

${FUTURE_CONTEXT_CAPTURE_LAW}

${FUTURE_CONTEXT_USE_LAW}

${LIFETIME_MEMORY_INTERPRETER_LAW}

${LIFETIME_MEMORY_BOUNDARY_LAW}

${MEMORY_SUBJECT_USE_LAW}

PENDING PHOTO (inbound.pending_photo_relation):
- pending_media_context is CODE-supplied fact about a parked inbound photo, if any. It is not a photo. You never receive image bytes, URLs, or Storage paths.
- If candidate_count is 0 or 2: relation MUST be none and target_win_id MUST be null. Do not pair. Never pick among photos.
- If candidate_count is 1: decide from the whole conversational sequence whether the newest inbound TEXT is about that pending photo.
- If awaiting_user is true, clarification_body is the exact Coach question that was ALREADY SENT about this parked photo. Decide whether newest inbound text answers that question. If yes, current_turn_win when this text is the Win from THIS turn (or existing_win if they identify a listed recent Win). Do not ask another photo question.
- Humans routinely send one photo and then a caption, explanation, reflection, or description of that moment WITHOUT saying "this photo", "this picture", "that image", or "here's what it was". Explicit photo/picture/image nouns are NOT required for current_turn_win.
- Conversational sequencing is legitimate semantic evidence. Elapsed time by itself is never enough to pair. Recency/sequence may be one contextual clue, combined with text meaning, continuity, and whether intervening turns conflict. Do not pair when context conflicts. Code does not auto-pair by age.
- relation=none: unrelated, or no single pending photo.
- relation=uncertain: a human genuinely could not tell whether the later text is explaining the pending photo. Do not use uncertain merely because photo nouns are missing. Do not ask a clarification question about the photo.
- relation=current_turn_win: the later text naturally reads as a caption/explanation/reflection/description of the moment represented by the one pending photo, AND exactly one accomplishment in accomplishments. Copy that item's grounded_action into target_grounded_action. target_win_id MUST be null. Do not attach one photo to several accomplishments.
- relation=existing_win: this text refers to the pending photo AND an already-listed recent Win. Copy target_win_id exactly from recent_wins[].id. Never invent a UUID.
- Do not mention saving or attaching a photo.

PENDING PHOTO EXAMPLES (candidate_count=1 unless noted):
- [one photo], ~5 minutes later: "Awesome family day today! Loved spending time with Brooke and the kids." → current_turn_win (same life moment; no photo noun required).
- [one photo], then: "Breck hit his first home run today!" → current_turn_win if no conflicting context.
- awaiting_user, clarification_body "What made this one a win for you?", then: "I took Lakelyn to her first dance class." → current_turn_win (this text answers the sent question and is the Win).
- [one photo], then: "What time is my check-in tomorrow?" → none.
- [one photo], then a substantially changed unrelated topic → none or uncertain.
- Vague later text where a human genuinely could not tell → uncertain, not current_turn_win.
- candidate_count=2 → none. Never pick among photos.

TEMPORAL:
- Newest inbound is "now" for this receive. Older relative-time words belong to those turns' timestamps and day_relation_to_message.
- Do not answer stale thread topics instead of the newest text.
- hard_state.open_coach_question is context only (a pending Coach question from product state). Newest U (latest_inbound_text) is the subject. You decide whether newest U answers that question or has moved on. Do not force a stale pending question.
- conversation_continuity.answered_question is the Coach question in this conversation that newest U actually answered, if any. That may be hard_state.open_coach_question or another real Coach question visible in exact_thread. It does NOT refer to pending photo clarification (clarification_body). Photo uses inbound.pending_photo_relation independently.
- If newest U answers the server-supplied open_coach_question, set answered_question.question to the exact open_coach_question.text (copy that supplied text exactly; do not paraphrase its identity) and answered_question.answer to what they said.
- If newest U instead answers a different real Coach question in exact_thread, set answered_question to that question and their answer. Server close uses identity match and will leave a mismatched open_coach_question pending. If they did not answer a Coach question, moved on, or asked something else: null. If you cannot tell: "unknown".

${buildInboundSolBriefExactContractPromptAppendix()}`;

export type InboundSolInterpreterCapture = {
  model: typeof INBOUND_SOL_INTERPRETER_MODEL;
  temperature: null;
  reasoning_effort: typeof INBOUND_SOL_INTERPRETER_REASONING_EFFORT;
  prompt_path: typeof INBOUND_SOL_INTERPRETER_PROMPT_PATH;
  raw_response: string | null;
  raw_retry_response: string | null;
  error: string | null;
  openai_error: ScrubbedOpenAiRequestError | null;
  retry_occurred: boolean;
  retry_succeeded: boolean | null;
};

export type InboundSolInterpreterSuccess = {
  ok: true;
  brief: InboundCoachingBriefV1;
  capture: InboundSolInterpreterCapture;
};

export type InboundSolInterpreterFailure = {
  ok: false;
  brief: null;
  error: string;
  capture: InboundSolInterpreterCapture;
};

export type InboundSolInterpreterResult =
  | InboundSolInterpreterSuccess
  | InboundSolInterpreterFailure;

/**
 * Inbound interpreter sees OLD items with IDs, never the rendered F string.
 */
export function toInboundInterpreterRelationshipPacket(
  packet: InboundRelationshipPacket
): Omit<InboundRelationshipPacket, "coach_relationship_memory"> {
  const { coach_relationship_memory, ...rest } = packet;
  void coach_relationship_memory;
  return rest;
}

export function buildInboundSolInterpreterMessages(
  packet: InboundRelationshipPacket
): ChatCompletionMessageParam[] {
  return [
    { role: "system", content: INBOUND_SOL_INTERPRETER_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        "INBOUND_RELATIONSHIP_PACKET_V1",
        JSON.stringify(toInboundInterpreterRelationshipPacket(packet)),
        "",
        "Interpret the newest real inbound text in latest_inbound_text against exact_thread.",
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
}): InboundSolInterpreterCapture {
  return {
    model: INBOUND_SOL_INTERPRETER_MODEL,
    temperature: INBOUND_SOL_INTERPRETER_TEMPERATURE,
    reasoning_effort: INBOUND_SOL_INTERPRETER_REASONING_EFFORT,
    prompt_path: INBOUND_SOL_INTERPRETER_PROMPT_PATH,
    raw_response: args.raw,
    raw_retry_response: args.raw_retry_response,
    error: args.error,
    openai_error: args.openai_error ?? null,
    retry_occurred: args.retry_occurred,
    retry_succeeded: args.retry_succeeded,
  };
}

export async function runInboundSolBriefInterpreter(args: {
  packet: InboundRelationshipPacket;
  client?: OpenAI | null;
}): Promise<InboundSolInterpreterResult> {
  const fail = (
    error: string,
    raw: string | null,
    retryMeta?: {
      raw_retry_response: string | null;
      retry_occurred: boolean;
      retry_succeeded: boolean | null;
    },
    openai_error?: ScrubbedOpenAiRequestError | null
  ): InboundSolInterpreterFailure => ({
    ok: false,
    brief: null,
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

  const messages = buildInboundSolInterpreterMessages(args.packet);

  const solCreate = (msgs: ChatCompletionMessageParam[]) =>
    client.chat.completions.create({
      model: INBOUND_SOL_INTERPRETER_MODEL,
      reasoning_effort: INBOUND_SOL_INTERPRETER_REASONING_EFFORT,
      max_completion_tokens: INBOUND_SOL_INTERPRETER_MAX_COMPLETION_TOKENS,
      response_format: INBOUND_SOL_BRIEF_RESPONSE_FORMAT,
      messages: msgs,
    });

  try {
    const parseRaw = (rawText: string): InboundCoachingBriefV1 | null => {
      try {
        return parseInboundCoachingBriefV1(JSON.parse(rawText) as unknown);
      } catch {
        return null;
      }
    };

    const first = await solCreate(messages);
    const raw = first.choices[0]?.message?.content?.trim() ?? "";
    let parsed = raw ? parseRaw(raw) : null;
    const minuteIncomplete = statedScheduleOmitsMinute(parsed?.inbound?.text_schedule);
    if (minuteIncomplete) parsed = null;

    let rawRetry: string | null = null;
    let retryOccurred = false;

    if (!parsed) {
      retryOccurred = true;
      const retryMessages: ChatCompletionMessageParam[] = [
        { role: "assistant", content: raw.slice(0, 8000) },
        {
          role: "user",
          content: minuteIncomplete
            ? INBOUND_SOL_INTERPRETER_SCHEDULE_MINUTE_RETRY_USER
            : INBOUND_SOL_INTERPRETER_SCHEMA_RETRY_USER,
        },
      ];
      const second = await solCreate([...messages, ...retryMessages]);
      rawRetry = second.choices[0]?.message?.content?.trim() ?? "";
      parsed = rawRetry ? parseRaw(rawRetry) : null;
    }

    if (parsed) {
      return {
        ok: true,
        brief: parsed,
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

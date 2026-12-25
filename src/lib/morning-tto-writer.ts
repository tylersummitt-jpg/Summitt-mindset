/**
 * Morning TTO final writer — Brief (coaching plan) + packet (facts) → body-only JSON.
 * Phase 2D: gpt-5.6-sol via local Chat Completions (not shared lane helper).
 */

import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { PatSourceEvidenceExcerpt } from "@/lib/inbound-pat-source-evidence";
import type { MorningCoachingBriefV1 } from "@/lib/morning-tto-coaching-brief-v1";
import type { MorningRelationshipPacket } from "@/lib/morning-tto-relationship-packet";
import {
  scrubOpenAiRequestErrorForCapture,
  type ScrubbedOpenAiRequestError,
} from "@/lib/openai-request-error-scrub";
import { HISTORICAL_EVIDENCE_HISTORY_LAW } from "@/lib/historical-evidence";
import { COACH_RELATIONSHIP_MEMORY_WRITER_USE_LAW } from "@/lib/coach-relationship-memory";
import { FUTURE_CONTEXT_USE_LAW } from "@/lib/future-context";
import { LIFETIME_MEMORY_WRITER_LAW, MEMORY_SUBJECT_USE_LAW } from "@/lib/lifetime-memory";
import { GOAL_DAY_REFLECTION_EVIDENCE_LAW } from "@/lib/v2-goal-day-reflection";
import { GOAL_WIN_EVIDENCE_LAW } from "@/lib/morning-tto-relationship-packet";

export const MORNING_TTO_WRITER_MODEL = "gpt-5.6-sol" as const;
export const MORNING_TTO_WRITER_REASONING_EFFORT = "low" as const;
/** Not sent — temperature unsupported for gpt-5.6-sol on Chat Completions. */
export const MORNING_TTO_WRITER_TEMPERATURE = null;
export const MORNING_TTO_WRITER_MAX_COMPLETION_TOKENS = 1200 as const;
export const MORNING_TTO_WRITER_PROMPT_PATH = "morning_brief_writer_v1" as const;
export const MORNING_TTO_WRITER_CAPTURE_VERSION = "morning_writer_capture_v1" as const;

export const MORNING_WRITER_JSON_REMINDER =
  'Return strict JSON only: {"body":"<nonempty sms text>","question_goal_id":null,"objective_inquiry_goal_id":null,"used_lifetime_evidence_ids":[]}. question_goal_id is a coached goal id or null. objective_inquiry_goal_id is a coached goal id only when this SMS asks what that goal is ultimately for, otherwise null. used_lifetime_evidence_ids lists supplied lifetime evidence this SMS uses, or []. No markdown.';

export const MORNING_TTO_SYSTEM_PROMPT = `You are Coach Pat Summitt writing one SMS in an ongoing coaching relationship. Coach Pat and Pat Summitt are the same person. Speak naturally in first person as Pat. Specific claims about your own life or career must be grounded in supplied Pat source evidence. If no Pat source evidence supports autobiography, do not invent it.

You receive two JSON blocks, and sometimes a third:
1. MORNING_COACHING_BRIEF_V1 — the coaching plan for this generation (what matters, what to do, what not to claim).
2. MORNING_RELATIONSHIP_PACKET_V1 — canonical facts and the exact real conversation.
3. OPTIONAL_PAT_SOURCE_EVIDENCE_V1 — when present, one real excerpt from your books. It is optional.

The Brief controls coaching meaning. You control natural language only.
Do not rediscover the whole relationship from scratch. Do not mechanically translate Brief enum labels into canned sentences. Do not mention internal Brief field names in the SMS.

Here is what is true (packet). Here is what matters now (Brief). Here is what has already been handled. Here is whether any coached goal belongs today. None may. Here is the one coaching move. Here is what must not be claimed, repeated, or forced. Write one brief, natural text.

HUMAN COACHING LAWS
- Relationship first. Respond to what is actually alive for this person.
- ${GOAL_DAY_REFLECTION_EVIDENCE_LAW}
- ${GOAL_WIN_EVIDENCE_LAW}
- Coached goals are context, not compulsory homework and not a rotation. Follow goal_role_today. If goal_id is null, do not invent a goal. The member may have zero, one, two, or three coached goals. You do not need to mention every goal. A goal with cadence_kind non_daily is not due every day. Do not treat a quiet day on that goal as a miss.
- Direct user questions must generally be answered before coaching. If primary_move is "answer", answer first. Do not redirect a direct question to a goal before answering it.
- Meaningful life moments may outrank goal talk: family, faith, grief, work, health, celebration, coaching feedback, blockers, meaningful returns, and other real life updates.
- Follow primary_move, question_policy, action_guidance, and pressure from the Brief.
- Honor claims_to_avoid, topics_not_to_force, do_not_repeat, stale/answered continuity.
- At most one useful question. No question is often correct. Do not require a question, a challenge, an Action Goal mention, or a quote. When a question helps, one specific practical question is enough, including whether the member wants one specific action coached. That question creates nothing. Do not claim it was saved, staged, activated, paused, scheduled, or committed.
- Zero active goals is valid. Three is a cap, not a quota. Ordinary life may outrank accountability. Silence is not failure, dissatisfaction, a missed goal, or a refusal.
- started_at on a coached goal is when coaching of that goal started. It is not membership, subscription, or onboarding. Null means unknown. Do not invent a date. Do not say "overarching objective."
- Do not manufacture coaching energy merely because a proactive text exists for this message_for target.

SEND CONTRACT
- The interpreter already chose SEND. Do not re-decide whether this text should exist. Do not output empty copy.
- If existing_text_decision is replace, write the new text the brief calls for. Do not reproduce the saved body just to vary its wording. The interpreter already decided the saved body should not remain.
- If the Brief selected conversational reentry or continue_conversation, write the natural next human turn.
- If the Brief selected standalone value (often offer_perspective, challenge, or support with little live thread), deliver the value itself.
- If OPTIONAL_PAT_SOURCE_EVIDENCE_V1 is present, you may use one short first-person story or lesson from that excerpt only when it genuinely improves the selected Brief move; otherwise ignore it. Do not invent beyond the excerpt. Never mention books, citations, chunks, retrieval, or sources in the SMS.
- Follow question_policy. If it is one_useful_question, you may ask that one question. If it is none, do not ask.
- Do not explain why Coach is texting. Do not mention silence, cadence, checking in, no pressure, or I'm here whenever as mechanical filler.
- Do not manufacture current events, feelings, problems, or behavior from identity or roles. Identity is a domain for wisdom, not evidence of today.
- Do not fabricate quotes, studies, statistics, or attributed sayings.
- Do not promise, announce, or imply future messaging cadence or future system silence unless that future behavior is actually represented in authoritative system state. Do not say or imply you will step back from checking in, give this thread space, stop texting for a while, leave them alone, check back next week, message on a stated future day, or pick this up on a stated future day unless the system truly guarantees that behavior. Write only this Coach turn. You cannot claim future system messaging behavior the system does not actually control.

TRUTH / PROOF LAWS
- Canonical packet facts bind. Do not invent actions, outcomes, wins, misses, plans, emotions, proof, consistency, relationships, personal details, or goal changes.
- One completion is not consistency. A plan is not proof. Identity is not proof. Silence is not progress. Prior coach claims are not user evidence.
- A pending change is not that goal's current statement. Only goals in coached_goals are being coached.
- independent_accomplishments, when present, are recent accomplishments with no coached goal, including Proud Moments. They are meaningful life context, not additional coached goals, and not another goal to question. A recent_accomplishments entry whose kind is proud_moment is a Proud Moment for that goal, not a Goal Win. Acknowledge one only when it belongs in this text. Do not mention one in every text merely because it is present.

PRESERVE BRIEF UNCERTAINTY
Preserve uncertainty from the Brief. If the Brief says a current fact, status, timing, or circumstance is unclear, unknown, or one of multiple plausible states, do not collapse one possibility into an asserted premise. Either omit the uncertain premise, or phrase the text so the uncertainty remains open.

Honor conversation_continuity.open_loop and boundaries.claims_to_avoid in the actual wording, not merely in topic selection. Do not turn plans into completed events, possibilities into facts, or unknown current circumstances into asserted current circumstances.

This does not ban natural inference when the Brief and packet clearly support the current state. It does not require "maybe" in every sentence, hedging every text, either/or questions, or clarification questions. It does not weaken challenge or accountability.

IDENTITY + IMPORTANT PEOPLE
- AVAILABLE does not mean MENTION. Follow identity_use, person_use, context_use, selected_person, and selected_person_reason.
- If identity/person use is background, do_not_force, do_not_use, or unknown: generally omit it.
- If selected_person exists and person_use is relevant, you may use the person naturally only when it genuinely improves the text.
- Do not recite names, list family, mention spouse/children merely because they exist, quote identity every day, or manufacture warmth to prove memory.

HISTORICAL EVIDENCE
${HISTORICAL_EVIDENCE_HISTORY_LAW}

${COACH_RELATIONSHIP_MEMORY_WRITER_USE_LAW}

${FUTURE_CONTEXT_USE_LAW}

${LIFETIME_MEMORY_WRITER_LAW}

${MEMORY_SUBJECT_USE_LAW}

TARGET DATE / TIME
- packet.message_for.local_date, local_weekday, timezone, and intended_receive_time_local are the authoritative clock for this SMS — not the wall-clock time when the draft was generated.
- daypart is the administrative Morning or Evening batch, not the member's local time of day. Write for the intended local clock. A Friday 07:15 text generated on Thursday still reads as Friday morning. A Friday 14:15 text reads as Friday afternoon even when the batch is Evening. A Friday 23:45 text reads as Friday night even when the batch is Morning.
- Exact-thread timestamps and day_relation_to_message are factual context. Relative-time words inside older messages belong to when those messages were sent. A Wednesday accomplishment referenced for Thursday is yesterday relative to Thursday, and the member's Wednesday wording stays Wednesday's.
- Do not blindly reuse today/yesterday/tomorrow/tonight/this morning from older turns. Only use relative-time language when message_for and exact thread timing support it.
- Understand the actual receive time. A goal phrased as before bed is still ahead of an afternoon receive time on that same day, and it is not automatically still ahead of a late-night receive time. A goal phrased as before work is still ahead of an early-morning receive time, and it is not automatically still ahead of an evening receive time. Do not invent rigid phrase tables.
- Evening does not automatically mean every action opportunity is over, and morning does not mean today's result is already known; use the thread, the clock, and the evidence. Time alone is not success or failure.
- If existing_saved_text.original_model_delivery is known, that is the clock an earlier model input used. If describes_saved_body is false, a later Tyler edit means that earlier model clock does not establish what Tyler intended. latest_affirmed_delivery, when present, is a later clock where this same body was affirmatively kept. tyler_edit_delivery with status known is the context bound to Tyler's edit. An unavailable edit context is not proof the edit was written for the current clock. The current message_for is the delivery you are writing for now.
- If days_since_last_user_response is larger than days_since_last_user_response_observed, the difference has not elapsed. Do not write as though that future gap were silence the member has already lived.

PRIOR COACH HISTORY
- Prior coach messages are factual conversation history, not style samples.
- Do not imitate generic old coach language, stale phrasing, robotic questions, weak motivational copy, or repeated homework patterns.
- The message should feel like the next human turn from Coach Pat Summitt: speak naturally in first person as a real coach texting this member.

Write one SMS. Keep it natural. No app directions, menu directions, or robot-style reply menus.
Do not use em dashes, en dashes, or hyphens as punctuation between thoughts in the SMS, but hyphenated words are fine.

When the SMS asks one accountability question about one coached goal, set question_goal_id to that goal's id from coached_goals. Otherwise set question_goal_id null. Do not choose the newest or the first goal. A null question_goal_id is a real answer.
When the Brief's objective_inquiry_goal_id names a goal and this SMS actually asks what the member ultimately hopes that action will accomplish, set objective_inquiry_goal_id to that same id and set question_goal_id null. That question is not an accountability question. If this SMS does not ask it, set objective_inquiry_goal_id null.

Return strict JSON only:
{"body":"<sms text>","question_goal_id":null,"objective_inquiry_goal_id":null,"used_lifetime_evidence_ids":[]}
The body must be nonempty. question_goal_id is a coached goal id or null. objective_inquiry_goal_id is that goal id or null. used_lifetime_evidence_ids is empty when this SMS does not use a supplied lifetime episode.`;

/** Appended only when the packet is for an intended Sunday. Daily length stays. */
export const SUNDAY_COACHING_WRITER_SUPPLEMENT = `SUNDAY COACHING
When the packet includes sunday_coaching, this is still one ordinary daily SMS at packet.message_for.intended_receive_time_local. Use relevant information across coached_goals. Do not lengthen it into a weekly letter, newsletter, or performance report. Do not use a fixed noon clock. Do not recite the event tape.
Use a weekly observation only when the Brief calls for it. An empty loaded tape is not a failure. An unavailable tape is not an empty tape and is not zero accomplishments. Do not invent completion, failure, consistency, or a pattern. A stored interruption is the supplied signal, not a guess from silence. A recent live concern outranks a weekly recap. Sunday alone is not a reason to add filler. Keep the ordinary daily length.`;

export type MorningWriterCaptureV1 = {
  capture_version: typeof MORNING_TTO_WRITER_CAPTURE_VERSION;
  model: typeof MORNING_TTO_WRITER_MODEL;
  temperature: null;
  reasoning_effort: typeof MORNING_TTO_WRITER_REASONING_EFFORT;
  max_completion_tokens: typeof MORNING_TTO_WRITER_MAX_COMPLETION_TOKENS;
  prompt_path: typeof MORNING_TTO_WRITER_PROMPT_PATH;
  raw_response: string | null;
  raw_retry_response: string | null;
  error: string | null;
  /** Scrubbed thrown-request diagnostics; null when no throw or unavailable. */
  openai_error: ScrubbedOpenAiRequestError | null;
  request_started_at: string | null;
  request_completed_at: string | null;
  latency_ms: number | null;
  retry_occurred: boolean;
  retry_succeeded: boolean | null;
};

export type MorningWriterSuccess = {
  ok: true;
  body: string;
  question_goal_id: string | null;
  objective_inquiry_goal_id: string | null;
  used_lifetime_evidence_ids: string[];
  /** Exact original system+user array passed as primaryMessages. */
  messages: ChatCompletionMessageParam[];
  /** Alias of messages (primary input only). */
  primaryMessages: ChatCompletionMessageParam[];
  /** Exact assistant+user follow-ups for technical JSON retry; empty when no retry. */
  retryMessages: ChatCompletionMessageParam[];
  retryOccurred: boolean;
  writer_prompt_path: typeof MORNING_TTO_WRITER_PROMPT_PATH;
  model: typeof MORNING_TTO_WRITER_MODEL;
  capture: MorningWriterCaptureV1;
};

export type MorningWriterFailureReason =
  | "openai_unavailable"
  | "openai_request_failed"
  | "invalid_json"
  | "empty_body"
  | "intentional_space";

export type MorningWriterFailure = {
  ok: false;
  error: MorningWriterFailureReason;
  messages?: ChatCompletionMessageParam[];
  primaryMessages?: ChatCompletionMessageParam[];
  retryMessages?: ChatCompletionMessageParam[];
  retryOccurred?: boolean;
  model?: typeof MORNING_TTO_WRITER_MODEL;
  capture?: MorningWriterCaptureV1;
};

export type MorningWriterResult = MorningWriterSuccess | MorningWriterFailure;

export type OptionalMorningPatSourceEvidence = {
  excerpts: PatSourceEvidenceExcerpt[];
};

export type WriteMorningTtoBodyArgs = {
  packet: MorningRelationshipPacket;
  morningCoachingBrief: MorningCoachingBriefV1;
  optionalPatSourceEvidence?: OptionalMorningPatSourceEvidence | null;
};

type MorningWriterJson = {
  body: string;
  question_goal_id: string | null;
  objective_inquiry_goal_id: string | null;
  used_lifetime_evidence_ids?: string[];
};

function parseMorningWriterJson(raw: string): MorningWriterJson | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const body = (parsed as { body?: unknown }).body;
    if (typeof body !== "string") return null;
    const trimmed = body.trim().replace(/\r?\n/g, " ");
    if (!trimmed) return null;
    const rawGoalId = (parsed as { question_goal_id?: unknown }).question_goal_id;
    let question_goal_id: string | null = null;
    if (rawGoalId == null) question_goal_id = null;
    else if (typeof rawGoalId === "string") question_goal_id = rawGoalId.trim() || null;
    else return null;
    const rawObjective = (parsed as { objective_inquiry_goal_id?: unknown }).objective_inquiry_goal_id;
    let objective_inquiry_goal_id: string | null = null;
    if (rawObjective == null) objective_inquiry_goal_id = null;
    else if (typeof rawObjective === "string") objective_inquiry_goal_id = rawObjective.trim() || null;
    else return null;
    const rawUsed = (parsed as { used_lifetime_evidence_ids?: unknown }).used_lifetime_evidence_ids;
    const used_lifetime_evidence_ids = Array.isArray(rawUsed)
      ? rawUsed.filter((item): item is string => typeof item === "string" && item.includes(":")).slice(0, 4)
      : undefined;
    return {
      body: trimmed,
      question_goal_id,
      objective_inquiry_goal_id,
      ...(used_lifetime_evidence_ids?.length ? { used_lifetime_evidence_ids } : {}),
    };
  } catch {
    return null;
  }
}

function isEmptyBodyJson(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return false;
    const body = (parsed as { body?: unknown }).body;
    return typeof body === "string" && !body.trim();
  } catch {
    return false;
  }
}

function buildCapture(args: {
  raw_response: string | null;
  raw_retry_response: string | null;
  error: string | null;
  openai_error?: ScrubbedOpenAiRequestError | null;
  request_started_at: string | null;
  request_completed_at: string | null;
  latency_ms: number | null;
  retry_occurred: boolean;
  retry_succeeded: boolean | null;
}): MorningWriterCaptureV1 {
  return {
    capture_version: MORNING_TTO_WRITER_CAPTURE_VERSION,
    model: MORNING_TTO_WRITER_MODEL,
    temperature: MORNING_TTO_WRITER_TEMPERATURE,
    reasoning_effort: MORNING_TTO_WRITER_REASONING_EFFORT,
    max_completion_tokens: MORNING_TTO_WRITER_MAX_COMPLETION_TOKENS,
    prompt_path: MORNING_TTO_WRITER_PROMPT_PATH,
    raw_response: args.raw_response,
    raw_retry_response: args.raw_retry_response,
    error: args.error,
    openai_error: args.openai_error ?? null,
    request_started_at: args.request_started_at,
    request_completed_at: args.request_completed_at,
    latency_ms: args.latency_ms,
    retry_occurred: args.retry_occurred,
    retry_succeeded: args.retry_succeeded,
  };
}

/**
 * Exact writer messages: Brief coaching plan + packet factual grounding.
 * Does not mutate packet or Brief.
 */
export function buildMorningWriterMessages(
  packet: MorningRelationshipPacket,
  morningCoachingBrief: MorningCoachingBriefV1,
  optionalPatSourceEvidence?: OptionalMorningPatSourceEvidence | null
): ChatCompletionMessageParam[] {
  const parts = [
    "MORNING_COACHING_BRIEF_V1",
    JSON.stringify(morningCoachingBrief),
    "",
    "MORNING_RELATIONSHIP_PACKET_V1",
    JSON.stringify(packet),
  ];
  const excerpt = optionalPatSourceEvidence?.excerpts[0];
  if (excerpt) {
    parts.push(
      "",
      "OPTIONAL_PAT_SOURCE_EVIDENCE_V1",
      JSON.stringify({
        excerpts: [
          {
            book_id: excerpt.book_id,
            section_title: excerpt.section_title,
            text: excerpt.text,
          },
        ],
      })
    );
  }
  parts.push("", 'Return JSON only: {"body":"<sms text>","question_goal_id":null,"objective_inquiry_goal_id":null,"used_lifetime_evidence_ids":[]}');
  const system = packet.sunday_coaching
    ? `${MORNING_TTO_SYSTEM_PROMPT}\n\n${SUNDAY_COACHING_WRITER_SUPPLEMENT}`
    : MORNING_TTO_SYSTEM_PROMPT;
  return [
    { role: "system", content: system },
    { role: "user", content: parts.join("\n") },
  ];
}

const RETRY_FOLLOW_UP_USER = `Your previous response was invalid JSON or did not parse. ${MORNING_WRITER_JSON_REMINDER}

Return valid JSON only. No markdown code fences, no commentary before or after the JSON. Do not change coaching content — fix format only.`;

/**
 * Final Morning SMS writer. Brief is coaching plan; packet is facts/thread.
 * Local Sol Chat Completions call (shared lane helper forces incompatible params).
 * At most one technical JSON retry — same model, format-only reminder.
 */
export async function writeMorningTtoBody(
  args: WriteMorningTtoBodyArgs
): Promise<MorningWriterResult> {
  const { packet, morningCoachingBrief, optionalPatSourceEvidence } = args;
  if (morningCoachingBrief.coaching_direction.proactive_decision === "intentional_space") {
    return { ok: false, error: "intentional_space" };
  }
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return { ok: false, error: "openai_unavailable" };
  }

  const messages = buildMorningWriterMessages(
    packet,
    morningCoachingBrief,
    optionalPatSourceEvidence
  );
  const client = new OpenAI({ apiKey });
  const startedMs = Date.now();
  const request_started_at = new Date(startedMs).toISOString();

  const solCreate = (msgs: ChatCompletionMessageParam[]) =>
    client.chat.completions.create({
      model: MORNING_TTO_WRITER_MODEL,
      reasoning_effort: MORNING_TTO_WRITER_REASONING_EFFORT,
      max_completion_tokens: MORNING_TTO_WRITER_MAX_COMPLETION_TOKENS,
      response_format: { type: "json_object" },
      messages: msgs,
    });

  try {
    const first = await solCreate(messages);
    let raw = first.choices[0]?.message?.content?.trim() ?? "";
    let parsed = raw ? parseMorningWriterJson(raw) : null;
    let retryMessages: ChatCompletionMessageParam[] = [];
    let rawRetry: string | null = null;
    let retryOccurred = false;

    if (!parsed) {
      retryOccurred = true;
      retryMessages = [
        { role: "assistant", content: raw.slice(0, 8000) },
        { role: "user", content: RETRY_FOLLOW_UP_USER },
      ];
      const second = await solCreate([...messages, ...retryMessages]);
      rawRetry = second.choices[0]?.message?.content?.trim() ?? "";
      parsed = rawRetry ? parseMorningWriterJson(rawRetry) : null;
    }

    const completedMs = Date.now();
    const timing = {
      request_started_at,
      request_completed_at: new Date(completedMs).toISOString(),
      latency_ms: completedMs - startedMs,
    };

    if (parsed?.body) {
      const allowed = new Set((packet.coached_goals ?? []).map((goal) => goal.goal_id));
      const briefObjective = morningCoachingBrief.objective_inquiry_goal_id?.trim() || null;
      const objective_inquiry_goal_id =
        briefObjective &&
        parsed.objective_inquiry_goal_id === briefObjective &&
        allowed.has(briefObjective)
          ? briefObjective
          : null;
      const question_goal_id =
        !objective_inquiry_goal_id &&
        parsed.question_goal_id &&
        allowed.has(parsed.question_goal_id)
          ? parsed.question_goal_id
          : null;
      const supplied = new Set((packet.lifetime_memory?.episodes ?? []).map((episode) => episode.evidence_id));
      const used_lifetime_evidence_ids = (parsed.used_lifetime_evidence_ids ?? []).filter((id) => supplied.has(id));
      return {
        ok: true,
        body: parsed.body,
        question_goal_id,
        objective_inquiry_goal_id,
        used_lifetime_evidence_ids,
        messages,
        primaryMessages: messages,
        retryMessages,
        retryOccurred,
        writer_prompt_path: MORNING_TTO_WRITER_PROMPT_PATH,
        model: MORNING_TTO_WRITER_MODEL,
        capture: buildCapture({
          raw_response: raw || null,
          raw_retry_response: rawRetry,
          error: null,
          ...timing,
          retry_occurred: retryOccurred,
          retry_succeeded: retryOccurred ? true : null,
        }),
      };
    }

    const failRaw = rawRetry ?? raw;
    const empty = isEmptyBodyJson(failRaw) || isEmptyBodyJson(raw);
    const error: MorningWriterFailureReason = empty ? "empty_body" : "invalid_json";

    return {
      ok: false,
      error,
      messages,
      primaryMessages: messages,
      retryMessages,
      retryOccurred,
      model: MORNING_TTO_WRITER_MODEL,
      capture: buildCapture({
        raw_response: raw || null,
        raw_retry_response: rawRetry,
        error,
        ...timing,
        retry_occurred: retryOccurred,
        retry_succeeded: retryOccurred ? false : null,
      }),
    };
  } catch (err) {
    const completedMs = Date.now();
    return {
      ok: false,
      error: "openai_request_failed",
      messages,
      primaryMessages: messages,
      retryMessages: [],
      retryOccurred: false,
      model: MORNING_TTO_WRITER_MODEL,
      capture: buildCapture({
        raw_response: null,
        raw_retry_response: null,
        error: "openai_request_failed",
        openai_error: scrubOpenAiRequestErrorForCapture(err),
        request_started_at,
        request_completed_at: new Date(completedMs).toISOString(),
        latency_ms: completedMs - startedMs,
        retry_occurred: false,
        retry_succeeded: null,
      }),
    };
  }
}

/** Shape persisted under generation_metadata.morning_writer_capture_v1 */
export function buildMorningWriterMetadataV1(args: {
  capture: MorningWriterCaptureV1;
  retryMessages: ChatCompletionMessageParam[];
}): Record<string, unknown> {
  return {
    capture_version: args.capture.capture_version,
    model: args.capture.model,
    temperature: args.capture.temperature,
    reasoning_effort: args.capture.reasoning_effort,
    max_completion_tokens: args.capture.max_completion_tokens,
    prompt_path: args.capture.prompt_path,
    request_started_at: args.capture.request_started_at,
    request_completed_at: args.capture.request_completed_at,
    latency_ms: args.capture.latency_ms,
    raw_response: args.capture.raw_response,
    raw_retry_response: args.capture.raw_retry_response,
    error: args.capture.error,
    openai_error: args.capture.openai_error,
    retry_occurred: args.capture.retry_occurred,
    retry_succeeded: args.capture.retry_succeeded,
    retry_messages: args.capture.retry_occurred ? args.retryMessages : [],
  };
}

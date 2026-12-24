import { describe, expect, it, vi } from "vitest";
import type OpenAI from "openai";
import {
  INBOUND_SOL_WRITER_JSON_REMINDER,
  INBOUND_SOL_WRITER_SYSTEM_PROMPT,
  buildInboundSolWriterMessages,
  parseInboundSolWriterJson,
  validatePatPersonalAnswerGrounding,
  writeInboundSolBody,
} from "@/lib/inbound-sol-writer";
import { parseInboundCoachingBriefV1 } from "@/lib/inbound-sol-coaching-brief";
import { runInboundSolBriefInterpreter } from "@/lib/inbound-sol-brief-interpreter";
import { buildTextSchedulePlan, EMPTY_TEXT_SCHEDULE } from "@/lib/inbound-text-schedule";
import { MORNING_COACHING_BRIEF_VERSION } from "@/lib/morning-tto-coaching-brief-v1";
import type { InboundRelationshipPacket } from "@/lib/inbound-relationship-packet";
import type { PatSourceEvidencePacketV1 } from "@/lib/inbound-pat-source-evidence";
import { buildRelationshipExitLaneGuardrails } from "@/lib/sms-relationship-exit-intent";

function packet(latest: string): InboundRelationshipPacket {
  return {
    version: "inbound_relationship_v1",
    message_for: {
      timezone: "America/Chicago",
      local_date: "2026-08-18",
      local_weekday: "Tuesday",
      daypart: "inbound",
      current_local_time: "11:00",
    },
    local_calendar: null,
    preferred_name: "Brooke",
    current_goal: { text: "Lift 30 minutes" },
    coached_goals: [],
    goal_capacity: { cap: 3, active_count: 1, at_capacity: false },
    saved_goals: { complete: true, omitted_count: 0, goals: [] },
    recent_accomplishments: [],
    current_identity: { text: null },
    personal_context: [],
    hard_state: { pending_goal_change: null, open_coach_question: null },
    latest_inbound_text: latest,
    latest_inbound_message_sid: "SMx",
    pending_media_context: {
      candidate_count: 0,
      candidate: null,
      recent_wins: [],
    },
    historical_evidence: [],
    coach_relationship_memory: null,
    coach_relationship_memory_items: [],
    exact_thread: {
      window_days: 21,
      max_messages: 30,
      omitted_older_turn_count: 0,
      messages: [],
    },
  };
}

function briefRaw(textSchedule?: Record<string, unknown>) {
  return {
    version: MORNING_COACHING_BRIEF_VERSION,
    confidence: "high",
    human_situation: {
      most_alive: "Newest inbound",
      direct_question_or_need: null,
      relevant_life_event: null,
      context_use: "relevant",
      identity_use: "background",
      person_use: "do_not_force",
      selected_person: null,
      selected_person_reason: null,
    },
    truth_and_evidence: {
      latest_user_truth: "newest",
      outcome: "unknown",
      evidence_note: "unknown",
      evidence_strength: "none",
      consistency_supported: false,
      proof_claims_allowed: {
        completion: false,
        miss: false,
        partial: false,
        proof: false,
      },
    },
    conversation_continuity: {
      already_acknowledged: [],
      answered_question: null,
      open_loop: null,
      stale_or_exhausted_topics: [],
      do_not_repeat: [],
    },
    goal_role_today: {
      canonical_goal: "Lift 30 minutes",
      pending_goal: null,
      goal_alignment: "aligned",
      role: "background",
      note: "unknown",
    },
    coaching_direction: {
      primary_move: "answer",
      question_policy: "none",
      action_guidance: "none",
      pressure: "normal",
      proactive_decision: "send",
    },
    boundaries: {
      claims_to_avoid: [],
      topics_not_to_force: [],
      unsupported_capabilities: [],
      goal_authority_boundaries: [],
      identity_people_boundaries: [],
      coach_history_is_not_style: "History is not style.",
    },
    inbound: {
      answer_priority: "first",
      coaching_after_answer: "no",
      requires_pat_personal_knowledge: "yes",
      user_is_correcting_coach: false,
      accomplishments: [],
      pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
      durable_user_evidence: null,
      win_presentation: {
        mode: "none",
        win_id: null,
        win_kind: null,
        title: null,
        occurred_on: null,
        one_sentence_summary: null,
      },
      ...(textSchedule ? { text_schedule: textSchedule } : {}),
    },
  };
}

function brief(textSchedule?: Record<string, unknown>) {
  return parseInboundCoachingBriefV1(briefRaw(textSchedule))!;
}

function mockClient(contents: string[]): OpenAI {
  let i = 0;
  return {
    chat: {
      completions: {
        create: vi.fn(async () => {
          const content = contents[Math.min(i, contents.length - 1)] ?? "";
          i += 1;
          return { choices: [{ message: { content } }] };
        }),
      },
    },
  } as unknown as OpenAI;
}

const unrelatedEvidence: PatSourceEvidencePacketV1 = {
  required: true,
  retrieval_status: "ok",
  excerpts: [
    {
      source_id: "PAT_0048",
      book_id: "reach_for_the_summit",
      section_title: "CHAPTER 4",
      text: "Communication is paramount in a game or pressure situation.",
    },
  ],
};

const confidenceEvidence: PatSourceEvidencePacketV1 = {
  required: true,
  retrieval_status: "ok",
  excerpts: [
    {
      source_id: "PAT_0339",
      book_id: "sum_it_up",
      section_title: "SUM IT UP CHAPTER 4",
      text: "I was an insecure young coach. I overcompensated. I had to project confidence I did not always feel.",
    },
  ],
};

describe("parseInboundSolWriterJson", () => {
  it("A: nonempty body with needs_manual_pat_answer false is valid normal", () => {
    expect(
      parseInboundSolWriterJson(
        JSON.stringify({ body: "Yes. Early on I wondered whether I was ready.", needs_manual_pat_answer: false })
      )
    ).toEqual({
      body: "Yes. Early on I wondered whether I was ready.",
      needs_manual_pat_answer: false,
      needs_manual_pat_answer_explicit: true,
      photo_requested: false,
      question_goal_id: null,
      used_pat_sources: undefined,
    });
  });

  it("B: nonempty body with flag omitted defaults to false", () => {
    expect(parseInboundSolWriterJson(JSON.stringify({ body: "Yes ..." }))).toEqual({
      body: "Yes ...",
      needs_manual_pat_answer: false,
      needs_manual_pat_answer_explicit: false,
      photo_requested: false,
      question_goal_id: null,
      used_pat_sources: undefined,
    });
  });

  it("C: empty body with needs_manual_pat_answer true is valid manual", () => {
    expect(
      parseInboundSolWriterJson(JSON.stringify({ body: "", needs_manual_pat_answer: true }))
    ).toEqual({
      body: "",
      needs_manual_pat_answer: true,
      needs_manual_pat_answer_explicit: true,
      photo_requested: false,
      question_goal_id: null,
      used_pat_sources: undefined,
    });
    expect(
      parseInboundSolWriterJson(JSON.stringify({ body: "   ", needs_manual_pat_answer: true }))
    ).toEqual({
      body: "",
      needs_manual_pat_answer: true,
      needs_manual_pat_answer_explicit: true,
      photo_requested: false,
      question_goal_id: null,
      used_pat_sources: undefined,
    });
  });

  it("D: empty body without the flag is invalid", () => {
    expect(parseInboundSolWriterJson(JSON.stringify({ body: "" }))).toBeNull();
    expect(parseInboundSolWriterJson(JSON.stringify({ body: "  " }))).toBeNull();
  });

  it("E: nonempty body with needs_manual_pat_answer true is invalid", () => {
    expect(
      parseInboundSolWriterJson(
        JSON.stringify({
          body: "I don't remember whether I routinely set an alarm at night.",
          needs_manual_pat_answer: true,
        })
      )
    ).toBeNull();
  });

  it("F: invalid flag type is invalid", () => {
    expect(
      parseInboundSolWriterJson(JSON.stringify({ body: "Yes ...", needs_manual_pat_answer: "yes" }))
    ).toBeNull();
    expect(parseInboundSolWriterJson("not json")).toBeNull();
    expect(parseInboundSolWriterJson(JSON.stringify({ needs_manual_pat_answer: false }))).toBeNull();
  });

  it("old JSON without photo_requested still parses as false", () => {
    expect(
      parseInboundSolWriterJson(
        JSON.stringify({ body: "Proud of that.", needs_manual_pat_answer: false })
      )?.photo_requested
    ).toBe(false);
  });

  it("optional photo_requested true parses; malformed/non-boolean is false", () => {
    expect(
      parseInboundSolWriterJson(
        JSON.stringify({
          body: "That's a keeper. Got a picture from tonight?",
          photo_requested: true,
        })
      )
    ).toEqual({
      body: "That's a keeper. Got a picture from tonight?",
      needs_manual_pat_answer: false,
      needs_manual_pat_answer_explicit: false,
      photo_requested: true,
      question_goal_id: null,
      used_pat_sources: undefined,
    });
    expect(
      parseInboundSolWriterJson(
        JSON.stringify({ body: "Proud of that.", photo_requested: "yes" })
      )?.photo_requested
    ).toBe(false);
  });
});

describe("writer contract via writeInboundSolBody", () => {
  it("accepts omitted flag as a normal nonempty body without retry", async () => {
    const client = mockClient([JSON.stringify({ body: "Proud you got the lift in." })]);
    const result = await writeInboundSolBody({
      packet: packet("Got the lift in."),
      brief: brief(),
      client,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBe("Proud you got the lift in.");
    expect(result.needs_manual_pat_answer).toBe(false);
    expect(result.photo_requested).toBe(false);
    expect(result.capture.retry_occurred).toBe(false);
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
  });

  it("accepts photo_requested true on a nonempty body without retry", async () => {
    const client = mockClient([
      JSON.stringify({
        body: "That's a keeper. Got a picture from tonight?",
        photo_requested: true,
      }),
    ]);
    const result = await writeInboundSolBody({
      packet: packet("My daughter scored her first goal tonight!"),
      brief: brief(),
      photoRequestAllowed: true,
      client,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.photo_requested).toBe(true);
    expect(result.capture.retry_occurred).toBe(false);
  });

  it("accepts manual empty body without retry", async () => {
    const client = mockClient([JSON.stringify({ body: "", needs_manual_pat_answer: true })]);
    const result = await writeInboundSolBody({
      packet: packet("Did you set alarms at night?"),
      brief: brief(),
      patSourceEvidence: unrelatedEvidence,
      client,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBe("");
    expect(result.needs_manual_pat_answer).toBe(true);
    expect(result.capture.retry_occurred).toBe(false);
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
  });

  it("empty body without flag is writer failure after the existing JSON retry only", async () => {
    const client = mockClient([
      JSON.stringify({ body: "" }),
      JSON.stringify({ body: "" }),
    ]);
    const result = await writeInboundSolBody({
      packet: packet("Did you set alarms at night?"),
      brief: brief(),
      client,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("empty_body");
    expect(result.body).toBeNull();
    expect(result.capture.retry_occurred).toBe(true);
    expect(client.chat.completions.create).toHaveBeenCalledTimes(2);
  });

  it("conflicting nonempty body + manual flag retries once then invalid_json", async () => {
    const bad = JSON.stringify({
      body: "I don't remember...",
      needs_manual_pat_answer: true,
    });
    const client = mockClient([bad, bad]);
    const result = await writeInboundSolBody({
      packet: packet("Did you set alarms at night?"),
      brief: brief(),
      client,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("invalid_json");
    expect(result.capture.retry_occurred).toBe(true);
    expect(client.chat.completions.create).toHaveBeenCalledTimes(2);
  });

  it("invalid flag type uses existing JSON retry only, not a second writer", async () => {
    const bad = JSON.stringify({ body: "Yes", needs_manual_pat_answer: "yes" });
    const client = mockClient([bad, bad]);
    const result = await writeInboundSolBody({
      packet: packet("How did having Tyler change your coaching?"),
      brief: brief(),
      client,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("invalid_json");
    expect(client.chat.completions.create).toHaveBeenCalledTimes(2);
  });
});

describe("writer prompt contract (semantic fixtures, not live GPT)", () => {
  it("relationship-exit guardrails are present only when the turn passes them", () => {
    const guardrails = buildRelationshipExitLaneGuardrails();
    const withBoundary = String(
      buildInboundSolWriterMessages(packet("Leave me alone."), brief(), null, null, null, guardrails)[1]
        ?.content
    );
    const ordinary = String(
      buildInboundSolWriterMessages(packet("Got the lift in."), brief())[1]?.content
    );
    expect(withBoundary).toContain("RELATIONSHIP_EXIT_GUARDRAILS");
    expect(withBoundary).toContain("do NOT congratulate");
    expect(withBoundary).toContain("Do NOT convert non-exact");
    expect(ordinary).not.toContain("RELATIONSHIP_EXIT_GUARDRAILS");
  });

  it("writer packet JSON includes inbound current_local_time from message_for", () => {
    const user = String(buildInboundSolWriterMessages(packet("Need a 5 passenger SUV"), brief())[1]?.content);
    expect(user).toContain('"current_local_time":"11:00"');
    expect(user).not.toContain("intended_receive_time_local");
  });
  it("instructs manual handoff only when PAT_SOURCE_EVIDENCE cannot support the fact", () => {
    const p = INBOUND_SOL_WRITER_SYSTEM_PROMPT;
    expect(p).toContain("Did you set alarms at night?");
    expect(p).toContain("Did you drink a lot of water every day?");
    expect(p).toContain("What time did you normally wake up?");
    expect(p).toContain("Did you struggle with confidence early in coaching?");
    expect(p).toContain("How did having Tyler change your coaching?");
    expect(p).toContain("What did you learn from losing?");
    expect(p).toContain("needs_manual_pat_answer");
    expect(p).toContain('I don\'t remember');
    expect(p).toContain("I won't make it up");
    expect(p).toContain("Never set needs_manual_pat_answer true");
    expect(p).toContain("Do not use em dashes, en dashes, or hyphens as punctuation between thoughts in the SMS, but hyphenated words are fine.");
    expect(p).toContain("ordinary coaching-judgment uncertainty");
    expect(p).toContain("Exact wording match is NOT required");
    expect(p).not.toContain("decline a favorite-team");
    expect(INBOUND_SOL_WRITER_JSON_REMINDER).toContain("needs_manual_pat_answer");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("used_pat_sources");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("supporting_quote");
  });

  it("authorizes temporary overlay revert copy only from structured proof", () => {
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("mutation_result recorded");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("mutation_result replayed");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("mutation_result unknown");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("Nothing new was committed");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("It does not prove a later change");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).not.toContain("the goal has moved");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("temporary_adjustment_reverted");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain(
      "The live temporary overlay was cleared and reload-proved"
    );
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain(
      "Temporary reverted language is allowed only when temporary_adjustment_reverted is true"
    );
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("I changed your goal back");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("replaces_active_temporary_overlay");
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain(
      "you may say the temporary goal/target was updated"
    );
  });

  it("unauthorized Neither follows the Brief and may ask one ordinary commitment question", () => {
    const p = INBOUND_SOL_WRITER_SYSTEM_PROMPT;
    expect(p).toContain("Follow the Brief");
    expect(p).toContain("ask whether the member wants one specific action to become an Action Goal");
    expect(p).not.toContain("Do not start a Goal Change conversation");
    expect(p).toContain("Do not claim a goal changed");
    expect(p).toContain("Do not ask a binding staged confirmation");
    expect(p).toContain(
      "If pending_state is awaiting_candidate and goal_change_confirmation_authorized is not true: ask what the new saved goal should be"
    );
    expect(p).not.toContain("You may clarify tonight-only vs going-forward");
  });

  it("names unsupported vs supported fixture questions without requiring one SMS sentence", () => {
    void unrelatedEvidence;
    void confidenceEvidence;
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toMatch(
      /Did you set alarms at night\?[\s\S]*manual/
    );
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toMatch(
      /Did you struggle with confidence early in coaching\?[\s\S]*normal body/
    );
  });

  it("does not inherit the Morning/Evening first-person next-turn line", () => {
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).not.toContain(
      "The message should feel like the next human turn from Coach Pat Summitt: speak naturally in first person as a real coach texting this member."
    );
  });

  it("always includes Victory Room capture proven facts, never internal persist terms", async () => {
    const none = String(buildInboundSolWriterMessages(packet("Got the lift in."), brief())[1]?.content ?? "");
    expect(none).toContain("VICTORY_ROOM_CAPTURE_STATE");
    expect(none).toContain('"goal_win_freshly_inserted":false');
    expect(none).toContain('"life_win_freshly_inserted":false');
    expect(none).toContain('"photo_request_allowed":false');
    expect(none).toContain("Persisted Wins are displayed in the member's Victory Room.");
    expect(none).not.toContain("v2_win");
    expect(none).not.toContain("whole_life");
    expect(none).not.toContain("idempotency");
    const client = mockClient([JSON.stringify({ body: "Proud of that moment." })]);
    await writeInboundSolBody({
      packet: packet("Sat on the dock with Dad."),
      brief: brief(),
      goalWinFreshlyInserted: false,
      lifeWinFreshlyInserted: true,
      client,
    });
    const create = client.chat.completions.create as unknown as {
      mock: { calls: Array<[{ messages: Array<{ content: string }> }]> };
    };
    const user = String(create.mock.calls[0]?.[0]?.messages?.[1]?.content ?? "");
    expect(user).toContain('"life_win_freshly_inserted":true');
    expect(user).toContain('"goal_win_freshly_inserted":false');
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
  });

  it("writer OpenAI messages keep OLD rendered F and strip nonempty items/changes", async () => {
    const memoryId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const oldText = "Quiet one-on-one time with Brooke matters more than elaborate plans.";
    const newText = "Breck initiating time together is especially meaningful to Tyler.";
    const p = packet("It means a lot when Breck asks me to do things.");
    p.coach_relationship_memory = oldText;
    p.coach_relationship_memory_items = [{ memory_id: memoryId, text: oldText }];
    const b = brief();
    b.inbound.coach_relationship_memory_changes = {
      add: [newText],
      delete: [],
    };
    const assembled = String(buildInboundSolWriterMessages(p, b)[1]?.content ?? "");
    expect(assembled).toContain(oldText);
    expect(assembled).not.toContain(memoryId);
    expect(assembled).not.toContain("coach_relationship_memory_items");
    expect(assembled).not.toContain("coach_relationship_memory_changes");
    expect(assembled).not.toContain(newText);

    const client = mockClient([JSON.stringify({ body: "Proud he asked." })]);
    await writeInboundSolBody({ packet: p, brief: b, client });
    const create = client.chat.completions.create as unknown as {
      mock: { calls: Array<[{ messages: Array<{ content: string }> }]> };
    };
    const liveUser = String(create.mock.calls[0]?.[0]?.messages?.[1]?.content ?? "");
    const liveSystem = String(create.mock.calls[0]?.[0]?.messages?.[0]?.content ?? "");
    expect(liveUser).toContain(oldText);
    expect(liveUser).not.toContain(memoryId);
    expect(liveUser).not.toContain("coach_relationship_memory_items");
    expect(liveUser).not.toContain("coach_relationship_memory_changes");
    expect(liveUser).not.toContain(newText);
    expect(liveSystem).not.toContain("coach_relationship_memory_items");
    expect(liveSystem).not.toContain(memoryId);
  });

  it("photo_request_allowed is optional, not required, and false prohibits the ask", () => {
    const p = INBOUND_SOL_WRITER_SYSTEM_PROMPT;
    expect(p).toContain(
      "When photo_request_allowed is true, normally use your otherwise-unused optional question to ask for a picture of the newly saved moment when a picture would naturally help preserve the memory; do not let a photo ask replace answering, support, or real coaching."
    );
    expect(p).toContain("If photo_request_allowed is false, do not ask for a picture.");
    expect(p).toContain("Set photo_requested true only if the body actually includes that optional picture ask");
    expect(p).toContain("Ask for a picture, not a video.");
    expect(p).toContain("Do not promise the picture will be saved, attached, or added to the Victory Room.");
    expect(p).not.toContain("photo-worthy");
    expect(p).not.toContain("major event");
    expect(p).not.toContain("I'll save it with this moment");
    expect(p).not.toContain("I'll add it to your Victory Room");
    expect(INBOUND_SOL_WRITER_JSON_REMINDER).toContain("photo_requested");
    const allowed = String(
      buildInboundSolWriterMessages(packet("Daughter scored her first goal."), brief(), null, null, {
        goalWinFreshlyInserted: false,
        lifeWinFreshlyInserted: true,
        photoRequestAllowed: true,
      })[1]?.content ?? ""
    );
    expect(allowed).toContain('"photo_request_allowed":true');
    expect(allowed).not.toContain("cccccccc-3333-4333-8333-333333333333");
  });

  it("keeps a miss, another goal's win, a schedule receipt, and an unsaved aim as separate facts", () => {
    const prompt = INBOUND_SOL_WRITER_SYSTEM_PROMPT;
    expect(prompt).toContain("objective_outcome is the only proof a larger aim was saved");
    expect(prompt).toContain('Never use the phrase "big goal"');
    expect(prompt).toContain("ask which to handle first");
    expect(prompt).toContain("no goal is primary");
    const relationship = packet("I missed my run, practiced guitar, and text me at 8.");
    relationship.current_goal = { text: "" };
    relationship.coached_goals = [
      {
        goal_id: "goal-run",
        statement: "Run three times a week",
        effective_ask: null,
        pending_goal_change: null,
        open_question: null,
        recent_wins: [],
        overarching_objective: "Finish a 5K",
        objective_posture: "established",
        started_at: null,
      },
      {
        goal_id: "goal-guitar",
        statement: "Practice guitar",
        effective_ask: null,
        pending_goal_change: null,
        open_question: null,
        recent_wins: [],
        started_at: null,
      },
    ];
    const user = String(
      buildInboundSolWriterMessages(
        relationship,
        brief(),
        null,
        {
          goal_change_confirmation_authorized: false,
          goal_change_apply_authorized: false,
          candidate_behavior_statement: null,
          canonical_behavior_statement: "",
          pending_state: null,
          previous_behavior_statement: null,
          active_commitment_id: null,
          previous_commitment_id: null,
          pending_cleared: false,
          applied_operation: null,
          pending_operation: null,
          mutation_result: "unchanged",
          objective_outcome: "stale",
          objective_goal_id: "goal-run",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          goal_change_clarification_summary: "Pause running and change guitar to fifteen minutes",
        },
        {
          goalWinFreshlyInserted: true,
          lifeWinFreshlyInserted: false,
          photoRequestAllowed: false,
          savedAccomplishments: [{ kind: "goal_win", goal_id: "goal-guitar" }],
          unsavedAccomplishments: [{ kind: "miss", goal_id: "goal-run" }],
        },
        null,
        {
          transport: "receipt",
          inquiry: "none",
          receipt: null,
          current: null,
          confirmed_schedule: null,
          current_schedule: null,
          confirmed_error: null,
        }
      )[1]?.content ?? ""
    );
    expect(user).toContain("VICTORY_ROOM_CAPTURE_STATE");
    expect(user).toContain('"kind":"miss"');
    expect(user).toContain('"goal_id":"goal-guitar"');
    expect(user).toContain("TEXT_SCHEDULE_RESULT");
    expect(user).toContain('"transport":"receipt"');
    expect(user).toContain('"objective_outcome":"stale"');
    expect(user).toContain("Pause running and change guitar to fifteen minutes");
    expect(user).toContain('"text":""');
    expect(user).not.toContain("big goal");
  });

  it("carries two saved accomplishments beside one applied new goal", () => {
    const user = String(
      buildInboundSolWriterMessages(
        packet("I walked, practiced guitar, and I want to start reading."),
        brief(),
        null,
        {
          goal_change_confirmation_authorized: false,
          goal_change_apply_authorized: true,
          candidate_behavior_statement: null,
          canonical_behavior_statement: "Read ten pages",
          pending_state: null,
          previous_behavior_statement: null,
          active_commitment_id: "goal-read",
          previous_commitment_id: null,
          pending_cleared: true,
          applied_operation: "create_active",
          pending_operation: null,
          mutation_result: "applied",
          objective_outcome: "applied",
          objective_goal_id: "goal-read",
          objective_posture: "established",
          objective_text: "Finish the book",
        },
        {
          goalWinFreshlyInserted: true,
          lifeWinFreshlyInserted: false,
          photoRequestAllowed: false,
          savedAccomplishments: [
            { kind: "goal_win", goal_id: "goal-walk" },
            { kind: "goal_win", goal_id: "goal-guitar" },
          ],
        }
      )[1]?.content ?? ""
    );
    expect(user).toContain('"goal_id":"goal-walk"');
    expect(user).toContain('"goal_id":"goal-guitar"');
    expect(user).toContain('"applied_operation":"create_active"');
    expect(user).toContain('"active_commitment_id":"goal-read"');
    expect(user).toContain('"objective_outcome":"applied"');
    expect(user).toContain('"objective_goal_id":"goal-read"');
  });

  it("keeps a committed goal plan separate from a failed schedule and an unconfirmed deletion", () => {
    const prompt = INBOUND_SOL_WRITER_SYSTEM_PROMPT;
    expect(prompt).toContain("committed means the whole plan was saved");
    expect(prompt).toContain("Cadence is not coaching status");
    expect(prompt).toContain("coaching active means that action is coached now, including when cadence is non_daily");
    expect(prompt).toContain("A follow-up question after a committed change is optional");
    expect(prompt).toContain("pending means a deletion is waiting for confirmation");
    expect(prompt).toContain("verified is the only observation that may be spoken as the current roster");
    expect(prompt).toContain("failed, stale, and uncertain are not success");
    const committed = String(
      buildInboundSolWriterMessages(
        packet("Move my text to 8 and pause the walk."),
        brief(),
        null,
        {
          goal_change_confirmation_authorized: false,
          goal_change_apply_authorized: false,
          candidate_behavior_statement: null,
          canonical_behavior_statement: "Walk for 20 minutes",
          pending_state: null,
          previous_behavior_statement: null,
          active_commitment_id: null,
          previous_commitment_id: null,
          pending_cleared: false,
          mutation_result: "applied",
          execution_observation: "verified",
          goal_plan: {
            plan_id: "11111111-1111-4111-8111-111111111111",
            outcome: "committed",
            operations: [{ type: "pause", op_id: "p1", outcome: "paused" }],
          },
        },
        null,
        null,
        {
          transport: "confirmed_failure",
          inquiry: "none",
          receipt: null,
          current: null,
          confirmed_schedule: null,
          current_schedule: null,
          confirmed_error: "stale",
        }
      )[1]?.content ?? ""
    );
    expect(committed).toContain('"outcome":"committed"');
    expect(committed).toContain('"type":"pause"');
    expect(committed).not.toContain('"type":"delete"');
    expect(committed).toContain('"transport":"confirmed_failure"');
    expect(committed).toContain('"confirmed_error":"stale"');
    const pending = String(
      buildInboundSolWriterMessages(
        packet("Delete the reading goal."),
        brief(),
        null,
        {
          goal_change_confirmation_authorized: true,
          goal_change_apply_authorized: false,
          candidate_behavior_statement: null,
          canonical_behavior_statement: "Read for 20 minutes",
          pending_state: "awaiting_confirmation",
          pending_operation: "delete",
          previous_behavior_statement: null,
          active_commitment_id: null,
          previous_commitment_id: null,
          pending_cleared: false,
          mutation_result: "pending",
          goal_plan: { plan_id: "22222222-2222-4222-8222-222222222222", outcome: "pending" },
        }
      )[1]?.content ?? ""
    );
    expect(pending).toContain('"outcome":"pending"');
    expect(pending).toContain('"pending_operation":"delete"');
    expect(pending).not.toContain('"outcome":"committed"');
  });
});

describe("validatePatPersonalAnswerGrounding", () => {
  const packet = confidenceEvidence;
  const quote = "I was an insecure young coach.";

  it("accepts explicit false plus exact supplied source and quote", () => {
    expect(
      validatePatPersonalAnswerGrounding({
        packet,
        body: "Early on I was still finding my footing.",
        needsManualPatAnswer: false,
        needsManualPatAnswerExplicit: true,
        usedPatSources: [{ source_id: "PAT_0339", supporting_quote: quote }],
      })
    ).toEqual({ ok: true });
  });

  it("fails closed on missing fields, unknown IDs, invented quotes, and mixed evidence", () => {
    expect(
      validatePatPersonalAnswerGrounding({
        packet,
        body: "Early on I was still finding my footing.",
        needsManualPatAnswer: false,
        needsManualPatAnswerExplicit: false,
        usedPatSources: [{ source_id: "PAT_0339", supporting_quote: quote }],
      }).ok
    ).toBe(false);
    expect(
      validatePatPersonalAnswerGrounding({
        packet,
        body: "Early on I was still finding my footing.",
        needsManualPatAnswer: false,
        needsManualPatAnswerExplicit: true,
        usedPatSources: undefined,
      }).ok
    ).toBe(false);
    expect(
      validatePatPersonalAnswerGrounding({
        packet,
        body: "Early on I was still finding my footing.",
        needsManualPatAnswer: false,
        needsManualPatAnswerExplicit: true,
        usedPatSources: [{ source_id: "PAT_UNKNOWN", supporting_quote: quote }],
      }).ok
    ).toBe(false);
    expect(
      validatePatPersonalAnswerGrounding({
        packet,
        body: "Early on I was still finding my footing.",
        needsManualPatAnswer: false,
        needsManualPatAnswerExplicit: true,
        usedPatSources: [{ source_id: "PAT_0339", supporting_quote: "I woke the team at 5:30 A.M." }],
      }).ok
    ).toBe(false);
    expect(
      validatePatPersonalAnswerGrounding({
        packet,
        body: "Early on I was still finding my footing.",
        needsManualPatAnswer: false,
        needsManualPatAnswerExplicit: true,
        usedPatSources: [
          { source_id: "PAT_0339", supporting_quote: quote },
          { source_id: "PAT_UNKNOWN", supporting_quote: quote },
        ],
      }).ok
    ).toBe(false);
  });
});

describe("stated schedule missing a minute", () => {
  const malformed = {
    ...EMPTY_TEXT_SCHEDULE,
    schedule: "enabled_time",
    time_authority: "stated",
    days: [],
  };
  const corrected = {
    ...malformed,
    days: [
      { weekday: "monday", local_minute: 390 },
      { weekday: "tuesday", local_minute: 390 },
      { weekday: "wednesday", local_minute: 390 },
      { weekday: "thursday", local_minute: 390 },
      { weekday: "friday", local_minute: 390 },
      { weekday: "saturday", local_minute: 390 },
      { weekday: "sunday", local_minute: 390 },
    ],
  };

  it("retries once and accepts the repaired minute", async () => {
    const client = mockClient([
      JSON.stringify(briefRaw(malformed)),
      JSON.stringify(briefRaw(corrected)),
    ]);
    const result = await runInboundSolBriefInterpreter({ packet: packet("Text me at 6:30."), client });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.capture.retry_occurred).toBe(true);
    expect(result.brief.inbound.text_schedule?.days[0]?.local_minute).toBe(390);
    const plan = buildTextSchedulePlan({
      decision: result.brief.inbound.text_schedule!,
      now: {
        readable: true,
        explicit: true,
        timezone: "America/New_York",
        timezone_known: true,
        timezone_source: "schedule",
        days: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((weekday) => ({
          weekday: weekday as "monday",
          local_minute: 420,
        })),
        paused: "no",
        pause_until: null,
        legacy_cadence: null,
        weekend_restriction: null,
        seen: {
          weekly_schedule: { monday: 420, tuesday: 420, wednesday: 420, thursday: 420, friday: 420, saturday: 420, sunday: 420 },
          schedule_timezone: "America/New_York",
          pause_until: null,
          pause_indefinite: false,
          cadence_override: null,
          weekend_send_policy: null,
        },
        local_date: "2026-12-10",
        zone_local_dates: { "America/New_York": "2026-12-10" },
      },
      messageSid: "SMrepair",
      turnToken: "11111111-1111-4111-8111-111111111111",
      expectedRevision: 1,
      anchoredAt: "2026-12-10T19:00:00.000Z",
    });
    expect(plan.commit).toBeTruthy();
  });

  it("does not invent a minute when the repair stays incomplete", async () => {
    const client = mockClient([
      JSON.stringify(briefRaw(malformed)),
      JSON.stringify(briefRaw(malformed)),
    ]);
    const result = await runInboundSolBriefInterpreter({ packet: packet("Text me at 6:30."), client });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.capture.retry_occurred).toBe(true);
    expect(result.brief.inbound.text_schedule?.days).toEqual([]);
    const plan = buildTextSchedulePlan({
      decision: result.brief.inbound.text_schedule!,
      now: {
        readable: true,
        explicit: true,
        timezone: "America/New_York",
        timezone_known: true,
        timezone_source: "schedule",
        days: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((weekday) => ({
          weekday: weekday as "monday",
          local_minute: 420,
        })),
        paused: "no",
        pause_until: null,
        legacy_cadence: null,
        weekend_restriction: null,
        seen: {
          weekly_schedule: { monday: 420, tuesday: 420, wednesday: 420, thursday: 420, friday: 420, saturday: 420, sunday: 420 },
          schedule_timezone: "America/New_York",
          pause_until: null,
          pause_indefinite: false,
          cadence_override: null,
          weekend_send_policy: null,
        },
        local_date: "2026-12-10",
        zone_local_dates: { "America/New_York": "2026-12-10" },
      },
      messageSid: "SMrepair2",
      turnToken: "11111111-1111-4111-8111-111111111111",
      expectedRevision: 1,
      anchoredAt: "2026-12-10T19:00:00.000Z",
    });
    expect(plan.commit?.replacement_schedule).toBeNull();
    expect(plan.commit?.day_patch).toBeNull();
    expect(plan.commit?.schedule_mode).toBe("clarify");
  });
});

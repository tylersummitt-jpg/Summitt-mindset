/**
 * Strict JSON Schema for sol_goal_change_semantic_v1.
 * Aligned with parseSolGoalChangeSemanticResult — not a parallel type.
 */

import {
  SOL_GOAL_CHANGE_INTENTS,
  SOL_GOAL_CHANGE_SEMANTIC_VERSION,
  SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MAX,
  SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MIN,
  SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS,
  SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS,
} from "@/lib/sol-goal-change-semantic";

export const SOL_GOAL_CHANGE_SEMANTIC_JSON_SCHEMA_NAME =
  "sol_goal_change_semantic_v1" as const;

export const SOL_GOAL_CHANGE_SEMANTIC_OPENAI_JSON_SCHEMA_V1 = {
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "goal_change",
    "concurrent_meaning",
    "disposition",
    "operations",
    "confirms_plan_id",
    "supersedes_plan_id",
    "roster_scope",
    "answer_target",
  ],
  properties: {
    version: {
      type: "string",
      enum: [SOL_GOAL_CHANGE_SEMANTIC_VERSION],
    },
    goal_change: {
      type: "object",
      additionalProperties: false,
      required: [
        "intent",
        "candidate_behavior_statement",
        "needs_clarification",
        "requires_confirmation",
        "confirms_existing_pending",
        "rejects_existing_pending",
        "modifies_existing_pending_candidate",
        "reverts_active_temporary_overlay",
        "member_meaning_summary",
        "temporary_duration_kind",
        "temporary_duration_days",
        "temporary_weekday",
        "temporary_end_local_date",
        "goal_id",
        "pause_goal_id",
        "objective_posture",
        "objective_text",
        "objective_goal_id",
        "cadence",
      ],
      properties: {
        intent: { type: "string", enum: [...SOL_GOAL_CHANGE_INTENTS] },
        candidate_behavior_statement: {
          anyOf: [{ type: "string" }, { type: "null" }],
        },
        needs_clarification: { type: "boolean" },
        requires_confirmation: { type: "boolean" },
        confirms_existing_pending: { type: "boolean" },
        rejects_existing_pending: { type: "boolean" },
        modifies_existing_pending_candidate: { type: "boolean" },
        reverts_active_temporary_overlay: { type: "boolean" },
        member_meaning_summary: {
          anyOf: [{ type: "string" }, { type: "null" }],
        },
        temporary_duration_kind: {
          type: "string",
          enum: [...SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS],
        },
        temporary_duration_days: {
          anyOf: [
            {
              type: "integer",
              minimum: SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MIN,
              maximum: SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MAX,
            },
            { type: "null" },
          ],
        },
        temporary_weekday: {
          anyOf: [
            { type: "string", enum: [...SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS] },
            { type: "null" },
          ],
        },
        temporary_end_local_date: {
          anyOf: [{ type: "string" }, { type: "null" }],
        },
        goal_id: { anyOf: [{ type: "string" }, { type: "null" }] },
        pause_goal_id: { anyOf: [{ type: "string" }, { type: "null" }] },
        objective_posture: {
          anyOf: [
            {
              type: "string",
              enum: ["established", "none", "declined", "deferred", "achieved"],
            },
            { type: "null" },
          ],
        },
        objective_text: { anyOf: [{ type: "string" }, { type: "null" }] },
        objective_goal_id: { anyOf: [{ type: "string" }, { type: "null" }] },
        cadence: {
          anyOf: [{ type: "string", enum: ["daily", "non_daily"] }, { type: "null" }],
        },
      },
    },
    concurrent_meaning: {
      type: "object",
      additionalProperties: false,
      required: ["planned_interruption", "accountability_update"],
      properties: {
        planned_interruption: { type: "boolean" },
        accountability_update: { type: "boolean" },
      },
    },
    disposition: {
      type: "string",
      enum: [
        "conversation",
        "exploration",
        "authorized",
        "missing_information",
        "proposal",
        "confirmation",
        "correction",
        "withdrawal",
        "incomplete",
      ],
    },
    operations: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "op_id",
          "type",
          "authority",
          "action",
          "title",
          "cadence",
          "goal_id",
          "alias",
          "target_alias",
          "incoming_goal_id",
          "incoming_alias",
          "purpose_posture",
          "purpose_text",
          "depends_on",
          "missing",
          "group",
        ],
        properties: {
          op_id: { type: "string" },
          type: {
            type: "string",
            enum: [
              "create_active",
              "create_saved",
              "refine",
              "pause",
              "reactivate",
              "complete",
              "replace_new",
              "replace_saved",
              "delete",
              "purpose",
            ],
          },
          authority: { type: "string", enum: ["authorized", "proposal", "missing", "explore"] },
          action: { anyOf: [{ type: "string" }, { type: "null" }] },
          title: { anyOf: [{ type: "string" }, { type: "null" }] },
          cadence: { anyOf: [{ type: "string", enum: ["daily", "non_daily"] }, { type: "null" }] },
          goal_id: { anyOf: [{ type: "string" }, { type: "null" }] },
          alias: { anyOf: [{ type: "string" }, { type: "null" }] },
          target_alias: { anyOf: [{ type: "string" }, { type: "null" }] },
          incoming_goal_id: { anyOf: [{ type: "string" }, { type: "null" }] },
          incoming_alias: { anyOf: [{ type: "string" }, { type: "null" }] },
          purpose_posture: {
            anyOf: [
              { type: "string", enum: ["established", "none", "declined", "deferred", "achieved"] },
              { type: "null" },
            ],
          },
          purpose_text: { anyOf: [{ type: "string" }, { type: "null" }] },
          depends_on: { type: "array", items: { type: "string" } },
          missing: { anyOf: [{ type: "string" }, { type: "null" }] },
          group: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
    },
    confirms_plan_id: { anyOf: [{ type: "string" }, { type: "null" }] },
    supersedes_plan_id: { anyOf: [{ type: "string" }, { type: "null" }] },
    roster_scope: { anyOf: [{ type: "string", enum: ["named", "all_active"] }, { type: "null" }] },
    answer_target: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "plan_id", "goal_id"],
      properties: {
        kind: { type: "string", enum: ["none", "goal_plan", "accountability", "schedule", "temporary", "ambiguous"] },
        plan_id: { anyOf: [{ type: "string" }, { type: "null" }] },
        goal_id: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
    },
  },
} as const;

export const SOL_GOAL_CHANGE_SEMANTIC_RESPONSE_FORMAT = {
  type: "json_schema" as const,
  json_schema: {
    name: SOL_GOAL_CHANGE_SEMANTIC_JSON_SCHEMA_NAME,
    strict: true as const,
    schema: SOL_GOAL_CHANGE_SEMANTIC_OPENAI_JSON_SCHEMA_V1,
  },
};

export function buildSolGoalChangeSemanticExactContractPromptAppendix(): string {
  return [
    "EXACT SCHEMA CONTRACT (field names + enums only — do not invent synonyms):",
    `version must be "${SOL_GOAL_CHANGE_SEMANTIC_VERSION}".`,
    "Use ONLY these field names. Do not invent keys like body, sms_body, reply, should_apply, mutate, pending_created, adaptive_ask_expires_at, expires_at, expires_at_utc.",
    `goal_change.intent: ${SOL_GOAL_CHANGE_INTENTS.join(" | ")}`,
    "goal_change.candidate_behavior_statement: string | null — proposed durable saved bar when known; otherwise null.",
    "goal_change.needs_clarification: boolean",
    "goal_change.requires_confirmation: boolean",
    "goal_change.confirms_existing_pending: boolean",
    "goal_change.rejects_existing_pending: boolean",
    "goal_change.modifies_existing_pending_candidate: boolean",
    "goal_change.reverts_active_temporary_overlay: boolean — true ONLY when authoritative_active_overlay.active is true AND the member wants that live temporary overlay ended so canonical coaching is restored AND intent is none with no saved_replace/temporary_adjustment/pending/clarification/candidate. False when overlay is inactive/null. False when authoritative_pending is actionable. False when any other Goal Change transition is also set. False for ordinary coaching.",
    "goal_change.member_meaning_summary: string | null — short description of member meaning, not SMS copy.",
    `goal_change.temporary_duration_kind: ${SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS.join(" | ")}`,
    "goal_change.temporary_duration_days: integer 1–14 | null — only when kind is days.",
    `goal_change.temporary_weekday: ${SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS.join(" | ")} | null — only when kind is through_weekday or until_weekday.`,
    "goal_change.temporary_end_local_date: YYYY-MM-DD string | null — only when kind is through_local_date or until_local_date. Never UTC. Never a timestamp.",
    "goal_change.goal_id: string | null — copy a supplied goal id this intent applies to. Null when creating a new goal or when no supplied goal applies. Never invent an id.",
    "goal_change.pause_goal_id: string | null — copy the supplied active goal id that must pause before another goal is activated at capacity, or the outgoing goal of a genuine replacement. Else null.",
    "goal_change.objective_posture: established | none | declined | deferred | achieved | null. Null when this turn does not change the larger aim.",
    "goal_change.objective_text: string | null. Required for established and achieved. Null for none, declined, and deferred.",
    "goal_change.objective_goal_id: string | null — copy the supplied goal id whose larger aim changed. Null when none did, or when which goal is ambiguous.",
    "goal_change.cadence: daily | non_daily | null. daily means an every-day commitment. non_daily means not every day: an agreed other frequency, or a flexible action the member chose with no fixed frequency yet. null means this turn does not establish or change frequency, including a refinement of another aspect. A chosen Action Goal with no stated frequency is non_daily, not null. An aspiration or an activity the member is only considering is not a goal. Do not invent an every-day agreement, a weekly quota, or a deadline.",
    "Temporary duration fields are meaningful ONLY when intent is temporary_adjustment. For every other intent: temporary_duration_kind=unspecified and the three detail fields null.",
    "Never output UTC timestamps. Never output adaptive_ask_expires_at. Server owns expiry calendar math.",
    "concurrent_meaning.planned_interruption: boolean",
    "concurrent_meaning.accountability_update: boolean",
    "Never output user-visible SMS. Never include body / sms_body / message / reply.",
    "disposition is the goal-plan posture. It does not erase a separate temporary adjustment or an accomplishment.",
    "operations lists every material goal instruction. An empty array means this message has no goal mutation. Do not put a temporary adjustment in operations.",
    "authority authorized means the member instructed the change. explore means they are only considering it. missing means an essential fact is absent. proposal is only for a destructive deletion that still needs confirmation.",
    "Same action with a new duration or frequency is refine, not replace_new. A different action can be replace_new. A temporary change stays intent temporary_adjustment and is not an operation.",
    "op_id is a short local label such as a1. alias is new:1 only for a goal created in this list. goal_id copies a supplied id. Never invent a goal id, plan id, or version.",
    "confirms_plan_id and supersedes_plan_id copy a supplied pending_goal_plans plan_id, or null.",
    "Delete is the only operation that uses authority proposal. Pause, refine, reactivate, complete, create, purpose, and a clearly authorized replacement use authority authorized.",
    "operations are the only permanent goal instructions. intent does not execute a permanent change. A temporary adjustment stays on intent and is not an operation.",
    "group is a short shared label for instructions that must succeed together. Use different groups only when the member's meaning makes the instructions independent. Null group means those operations belong together.",
    "roster_scope all_active only when the member authorized the change against the whole active roster. Otherwise named. Naming every current goal is not all_active.",
  ].join("\n");
}

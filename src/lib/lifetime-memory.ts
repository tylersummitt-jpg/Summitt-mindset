/**
 * Member lifetime memory. One index of accepted member and Coach Pat messages.
 * Each vector is one speaker. Embeddings find candidates. The existing interpreters decide meaning.
 * Retrieval is optional. A failure leaves the Hallway unchanged.
 */

import { createHash } from "node:crypto";
import OpenAI from "openai";
import { supabaseServer } from "@/lib/supabase-server";
import { readLifetimeSourceExclusions } from "@/lib/lifetime-source-exclusions";

export const LIFETIME_MEMORY_EMBEDDING_MODEL = "text-embedding-3-small" as const;
export const LIFETIME_MEMORY_EMBEDDING_DIMENSIONS = 1536 as const;
export const LIFETIME_MEMORY_INTERPRETER_TOKEN_BUDGET = 1200 as const;
export const LIFETIME_MEMORY_WRITER_TOKEN_BUDGET = 500 as const;
export const LIFETIME_MEMORY_MAX_EPISODES = 4 as const;
export const LIFETIME_MEMORY_NEIGHBOR_RADIUS = 3 as const;
/** Database claim ceiling. A worker asks for fewer rows when less time remains. */
export const LIFETIME_MEMORY_INDEX_BATCH = 20 as const;
/** Leave this much of the worker deadline for the response after an embedding call. */
export const LIFETIME_MEMORY_INDEX_RESERVE_MS = 3_000 as const;
/** Temporary pause for a source we will not send. Not a failure and not a retrieval withhold. */
export const LIFETIME_MEMORY_INDEX_DEFER_MS = 60 * 60 * 1000;
export const LIFETIME_MEMORY_RETRIEVAL_DEADLINE_MS = 3500 as const;
export const LIFETIME_MEMORY_EMBED_TIMEOUT_MS = 2000 as const;
export const LIFETIME_MEMORY_DISCUSSED_LOOKBACK_DAYS = 180 as const;
/**
 * Not an eligibility cutoff. A post-cutover message stays incrementally eligible
 * after this many days. Messages before the indexing floor stay on reviewed history.
 */
export const LIFETIME_MEMORY_RECONCILE_LOOKBACK_DAYS = 21 as const;

/**
 * Automatic repair may index only messages received at or after this instant.
 * Null keeps repair closed so the 21-day window cannot index unreviewed history.
 * Set it at cutover, after that member's historical boundary review, to the
 * instant new messages become eligible. Reviewed backfill is the only path for older messages.
 */
export const LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE: string | null = "2026-12-08T15:39:22.000Z";

export const LIFETIME_MEMORY_CONCEPTS = [
  {
    id: "dreams_aspirations",
    text: "A personal dream, aspiration, or something this person has always wanted to do or become.",
  },
  {
    id: "courage_adversity",
    text: "Courage, fear, adversity, a struggle this person worked through, or perseverance.",
  },
  {
    id: "important_relationships",
    text: "An important relationship with a person who matters in this member's life.",
  },
  {
    id: "personal_growth",
    text: "Personal growth, a change in how this person sees themselves, or becoming more capable.",
  },
  {
    id: "interests_passions",
    text: "A personal interest, passion, hobby, or subject this person cares about.",
  },
  {
    id: "unresolved_commitments",
    text: "A meaningful commitment, promise, or intention this person has not finished.",
  },
  {
    id: "milestones",
    text: "A personal milestone, accomplishment, or moment this person was proud of.",
  },
] as const;

export const LIFETIME_MEMORY_INTERPRETER_LAW = `LIFETIME MEMORY
lifetime_memory episodes are optional additional candidates from this member's older texts. They are not the current conversation and not an assignment.
An empty list, or no lifetime_memory field, means no additional lifetime episode was retrieved. It does not mean Coach Pat lacks memory.
Standing relationship memory, durable evidence, historical victories, future context, the recent exact conversation, identity, and important people remain usable exactly as their own laws say.
Ground dates, quotations, and outcomes for a lifetime episode only in that episode's supplied turns. Do not invent a lifetime episode that was not supplied.
Choose one supplied evidence_id for the SMS. Add another only when that same move cannot be grounded without every selected episode. If you are unsure, choose one. Selecting no evidence is appropriate when nothing useful is available. A memory is an opportunity, not an obligation.
Do not force nostalgia, a quota of historical references, or a mention merely because a candidate was supplied.
A direct question, a live human situation, grief, crisis, or a more useful current move outranks every episode.
Turns are original texts. speaker member is the member. speaker coach is a prior Coach Pat text, not a confirmed member fact. omitted_earlier_count and omitted_later_count mean neighboring texts exist and were not quoted.
later_member_statements are newer member texts supplied beside the episode. You decide whether they confirm, correct, cancel, or leave the older text uncertain. A newer text is not a contradiction merely because it is newer. A past plan is not proof it happened. An old aspiration is not automatically current. An old struggle is not automatically current. When the supplied text does not settle the current meaning, do not assert it.
recently_discussed true means a delivered text already used this episode. Do not resurface it unless the member brought it up again.
future_context_id and future_context_version, when present, address the current version of a remembered plan tied to a message in this episode. Copy them exactly if you update or close it. Do not invent an id. If they are absent, do not guess which plan it is.
If an episode cannot be used without inventing a date, a quote, a feeling, or an outcome, leave it out.`;

export const LIFETIME_MEMORY_WRITER_LAW = `LIFETIME MEMORY
Standing relationship memory, durable evidence, historical victories, future context, the recent exact conversation, identity, and important people stay available under their own laws when lifetime_memory is absent or empty and lifetime_boundary is absent.
lifetime_memory, when present, is the historical evidence for this text. Use only those supplied turns. Do not mention a lifetime episode whose evidence_id is not in that object.
Do not invent dates, quotations, experiences, feelings, or outcomes for a lifetime episode. Do not add an episode that was not supplied.
A coach turn is prior Coach Pat wording, not a member fact. omitted counts mean unquoted neighbors, not quoted text. A newer supplied member turn is evidence you judge. It does not automatically erase the older wording.
used_lifetime_evidence_ids lists the supplied evidence_id values whose episode this SMS actually uses. An empty array means this SMS does not use a lifetime episode. Do not list an id you did not use.
A supplied memory is still optional. A direct answer or a live human situation comes first.
If the Brief names a historical episode and lifetime_memory does not contain that episode, do not mention it and do not invent the missing evidence.
When lifetime_boundary is present, it outranks the Brief's historical move. Do not use a lifetime episode, and do not restore a historical message, durable quote, or future plan that is absent from this packet. The current incoming member message remains available. If lifetime_boundary.persistence is failed, do not say the memory was deleted or that a restriction was saved.
An older lifetime episode does not prove a newer standing correction wrong.`;

export const MEMORY_SUBJECT_USE_LAW = `SUBJECT RESTRICTIONS
subject_restrictions is an array when the member's restrictions were read, and null when they could not be read.
Each entry has subject_id, text, and restriction.
do_not_discuss means do not bring that subject up in this text. The current member message may still be answered. Mentioning the subject is not permission to raise it in a later text.
do_not_remember means do not use that information for coaching. Do not treat it as a standing fact, a profile detail, a quote, a plan, or a reason to mention a goal or accomplishment.
Apply this to profile facts, standing coaching facts, the recent conversation, durable evidence, future context, and lifetime episodes. Goals and identity remain available when the text is not about a restricted subject.
When subject_restrictions is null, do not use standing memory, profile facts, or historical optional memory to introduce a subject. Do not say a subject restriction was saved.
Acknowledge a stored subject restriction only when that entry is present in the array.
Do not say records were erased. A subject lift does not restore an excluded message.
Deciding whether a sentence is about a listed subject is your judgment. The list is not a keyword filter.`;

export const LIFETIME_MEMORY_BOUNDARY_LAW = `MEMORY BOUNDARY
memory_boundary is null on ordinary turns, including when the member only mentions a restricted subject.
Set it when the newest text explicitly asks not to discuss a subject, not to remember or retrieve a subject, to withhold historical coaching memory, or to change one identified restriction.
action do_not_discuss: do not proactively discuss that subject. source_ids copy supplied evidence_id or exact-thread source_id values that carry it. withhold_historical_retrieval stays false unless they ask to withhold historical coaching memory as a whole.
action do_not_remember: do not retain or retrieve that information. withhold_historical_retrieval is true only for a member-wide historical restriction, not for one subject or one message.
subject_changes is null when the subject list does not change. add stores the subject in the member's words and do_not_discuss or do_not_remember. lift copies subject_id from subject_restrictions and removes only that restriction. set_restriction may strengthen do_not_discuss to do_not_remember. Never change do_not_remember into do_not_discuss.
lift_withhold is true only when they explicitly lift the member-wide historical restriction. It does not restore excluded messages. An ambiguous lift is memory_boundary null.
Do not invent an id. Do not store a retelling. A mention of a restricted subject is not a lift.`;

export type LifetimeMemoryTurn = {
  speaker: "member" | "coach";
  occurred_at: string;
  body: string;
  source_id: string;
};

export type LifetimeMemoryEpisode = {
  evidence_id: string;
  occurred_at: string;
  recently_discussed: boolean;
  future_context_id: string | null;
  future_context_version: number | null;
  turns: LifetimeMemoryTurn[];
  /** Neighboring texts that exist and were not included. They are not quoted. */
  omitted_earlier_count: number;
  omitted_later_count: number;
  later_member_statements: Array<{
    evidence_id: string;
    occurred_at: string;
    body: string;
  }>;
};

export type LifetimeMemoryInterpreterView = {
  episodes: LifetimeMemoryEpisode[];
};

export type LifetimeMemoryBoundaryState = {
  persistence: "applied" | "failed";
};

export type LifetimeMemoryDiagnostics = {
  attempted: boolean;
  skipped_reason: string | null;
  candidate_count: number;
  /** Evidence ids chosen before episode packing. Present on a completed retrieval. */
  candidate_source_ids?: string[];
  supplied_count: number;
  estimated_tokens: number;
  embedding_prompt_tokens: number | null;
  latency_ms: number;
  failure: string | null;
  boundary_excluded: boolean;
};

export type LifetimeMemoryRetrieval = {
  status: "supplied" | "empty" | "skipped" | "failed" | "boundary_excluded";
  diagnostics: LifetimeMemoryDiagnostics;
  interpreter: LifetimeMemoryInterpreterView | null;
};

export type MemorySubjectRestrictionKind = "do_not_discuss" | "do_not_remember";

export type MemorySubjectRestriction = {
  subject_id: string;
  text: string;
  restriction: MemorySubjectRestrictionKind;
};

export type MemorySubjectChanges = {
  add: Array<{ text: string; restriction: MemorySubjectRestrictionKind }>;
  lift: string[];
  set_restriction: Array<{ subject_id: string; restriction: MemorySubjectRestrictionKind }>;
};

export type LifetimeMemoryBoundaryRequest = {
  action: "do_not_remember" | "do_not_discuss";
  source_ids: string[];
  withhold_historical_retrieval: boolean;
  subject_changes?: MemorySubjectChanges | null;
  lift_withhold?: boolean;
};

type Hit = {
  source_kind: "inbound" | "outbound";
  source_id: string;
  occurred_at: string;
  distance: number;
  embedding: number[] | null;
};

export function lifetimeSpeakerEmbeddingText(
  sourceKind: "inbound" | "outbound",
  body: string
): string {
  const text = body.trim();
  return sourceKind === "outbound" ? `coach: ${text}` : `member: ${text}`;
}

/** Absolute instant. Invalid input is not a cutoff and must not become an unbounded search. */
export function finiteCausalCutoffIso(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** Same strict comparison the vector search already uses: occurred_at < cutoff. */
export function occurredBeforeCausalCutoff(occurredAt: string, cutoffIso: string): boolean {
  const at = Date.parse(occurredAt);
  const cutoff = Date.parse(cutoffIso);
  return Number.isFinite(at) && Number.isFinite(cutoff) && at < cutoff;
}

/**
 * Proactive evidence ends at generation, or at an earlier intended instant when
 * that instant is already in the past. A later delivery time is not the boundary.
 */
export function proactiveMemoryCutoffIso(args: {
  generationNow: Date;
  intendedUtcInstant?: string | null;
}): string | null {
  const nowMs = args.generationNow.getTime();
  if (!Number.isFinite(nowMs)) return null;
  const intended = finiteCausalCutoffIso(args.intendedUtcInstant ?? null);
  const intendedMs = intended ? Date.parse(intended) : Number.NaN;
  if (Number.isFinite(intendedMs) && intendedMs < nowMs) return intended;
  return new Date(nowMs).toISOString();
}

/**
 * Latest canonical receipt among the owned turn, including a combined burst.
 * A missing or unreadable receipt is not replaced with enqueue time or now.
 */
export async function authoritativeOwnedTurnReceiptIso(args: {
  clerkUserId: string;
  messageSids: readonly string[];
}): Promise<string | null> {
  const clerk = args.clerkUserId.trim();
  const sids = [...new Set(args.messageSids.map((sid) => sid.trim()).filter(Boolean))];
  if (!clerk || sids.length === 0) return null;
  let max = Number.NEGATIVE_INFINITY;
  for (const sid of sids) {
    const row = await supabaseServer
      .from("sms_inbound_messages")
      .select("received_at")
      .eq("clerk_user_id", clerk)
      .eq("message_sid", sid)
      .maybeSingle();
    if (row.error) return null;
    const receivedAt = typeof row.data?.received_at === "string" ? row.data.received_at : "";
    const ms = Date.parse(receivedAt);
    if (!Number.isFinite(ms)) return null;
    if (ms > max) max = ms;
  }
  return new Date(max).toISOString();
}

/**
 * Drops evidence at or after the cutoff. Does not rewrite a stored decision.
 * A missing cutoff projects nothing. The caller decides whether a snapshot
 * that needed a drop is still safe to show.
 */
export function boundLifetimeInterpreter(args: {
  interpreter: LifetimeMemoryInterpreterView | null;
  cutoffIso: string | null;
}): { interpreter: LifetimeMemoryInterpreterView | null; removedOutOfBound: boolean } {
  const episodes = args.interpreter?.episodes ?? [];
  if (!args.cutoffIso) {
    return { interpreter: null, removedOutOfBound: episodes.length > 0 };
  }
  let removed = false;
  const kept: LifetimeMemoryEpisode[] = [];
  for (const episode of episodes) {
    if (!occurredBeforeCausalCutoff(episode.occurred_at, args.cutoffIso)) {
      removed = true;
      continue;
    }
    const turns = episode.turns.filter((turn) => occurredBeforeCausalCutoff(turn.occurred_at, args.cutoffIso!));
    const later = episode.later_member_statements.filter((item) =>
      occurredBeforeCausalCutoff(item.occurred_at, args.cutoffIso!)
    );
    if (turns.length !== episode.turns.length || later.length !== episode.later_member_statements.length) {
      removed = true;
    }
    if (!turns.some((turn) => turn.source_id === episode.evidence_id)) {
      removed = true;
      continue;
    }
    kept.push({ ...episode, turns, later_member_statements: later });
  }
  return {
    interpreter: kept.length > 0 ? { episodes: kept } : null,
    removedOutOfBound: removed,
  };
}

function hitEvidence(hit: Pick<Hit, "source_kind" | "source_id">): string {
  return lifetimeEvidenceId(hit.source_kind, hit.source_id);
}

function sameHit(a: Pick<Hit, "source_kind" | "source_id">, b: Pick<Hit, "source_kind" | "source_id">): boolean {
  return a.source_kind === b.source_kind && a.source_id === b.source_id;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function estimateTokens(value: string): number {
  return Math.ceil(value.length / 4);
}

export function lifetimeEvidenceId(sourceKind: "inbound" | "outbound", sourceId: string): string {
  return `${sourceKind}:${sourceId}`;
}

export function parseLifetimeEvidenceId(
  evidenceId: string
): { sourceKind: "inbound" | "outbound"; sourceId: string } | null {
  const raw = evidenceId.trim();
  const split = raw.indexOf(":");
  if (split <= 0) return null;
  const sourceKind = raw.slice(0, split);
  const sourceId = raw.slice(split + 1).trim();
  if ((sourceKind !== "inbound" && sourceKind !== "outbound") || !sourceId) return null;
  return { sourceKind, sourceId };
}

function missingRelation(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const message = (error.message ?? "").toLowerCase();
  return error.code === "42P01" || error.code === "PGRST205" || message.includes("does not exist");
}

function withSignal<T>(query: T, signal?: AbortSignal): T {
  if (!signal) return query;
  const builder = query as T & { abortSignal?: (signal: AbortSignal) => T };
  return typeof builder.abortSignal === "function" ? builder.abortSignal(signal) : query;
}

function vectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}

function parseVector(value: unknown): number[] | null {
  if (Array.isArray(value) && value.every((item) => typeof item === "number")) return value;
  if (typeof value !== "string" || !value.startsWith("[")) return null;
  const numbers = value
    .slice(1, -1)
    .split(",")
    .map((item) => Number(item));
  if (numbers.some((item) => !Number.isFinite(item))) return null;
  return numbers;
}

function cosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  let a2 = 0;
  let b2 = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    a2 += av * av;
    b2 += bv * bv;
  }
  if (a2 === 0 || b2 === 0) return 1;
  return 1 - dot / (Math.sqrt(a2) * Math.sqrt(b2));
}

type EmbeddingFailure = "embedding_timeout" | "embedding_unavailable";

export function classifyLifetimeEmbeddingFailure(
  err: unknown,
  signal?: AbortSignal
): EmbeddingFailure {
  if (signal?.aborted) return "embedding_timeout";
  const status =
    err && typeof err === "object" && "status" in err && typeof err.status === "number" ? err.status : null;
  if (status === 429) return "embedding_unavailable";
  const name = err instanceof Error ? err.name : "";
  if (/timeout|abort/i.test(name)) return "embedding_timeout";
  return "embedding_unavailable";
}

/**
 * How many queue rows one invocation can claim and still finish inside the remaining
 * worker time. One embedding request is budgeted at the provider timeout. Zero means
 * do not claim. This is a planning bound, not a measured production rate.
 */
export function indexClaimLimitForRemainingMs(remainingMs: number): number {
  if (!Number.isFinite(remainingMs)) return 0;
  const usable = remainingMs - LIFETIME_MEMORY_INDEX_RESERVE_MS - LIFETIME_MEMORY_EMBED_TIMEOUT_MS;
  if (usable < 500) return 0;
  return Math.min(LIFETIME_MEMORY_INDEX_BATCH, Math.floor(usable / 250));
}

async function embedTexts(
  texts: string[],
  signal?: AbortSignal
): Promise<{
  vectors: number[][] | null;
  promptTokens: number | null;
  failure: EmbeddingFailure | null;
}> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey || texts.length === 0) return { vectors: null, promptTokens: null, failure: null };
  if (signal?.aborted) return { vectors: null, promptTokens: null, failure: "embedding_timeout" };
  try {
    const client = new OpenAI({ apiKey, timeout: LIFETIME_MEMORY_EMBED_TIMEOUT_MS, maxRetries: 0 });
    const response = await client.embeddings.create(
      {
        model: LIFETIME_MEMORY_EMBEDDING_MODEL,
        input: texts,
      },
      { signal }
    );
    const byIndex = new Map<number, number[]>();
    for (const item of response.data) {
      if (!Number.isInteger(item.index) || item.index < 0 || item.index >= texts.length) {
        return { vectors: null, promptTokens: null, failure: "embedding_unavailable" };
      }
      if (byIndex.has(item.index)) {
        return { vectors: null, promptTokens: null, failure: "embedding_unavailable" };
      }
      if (!Array.isArray(item.embedding) || item.embedding.length !== 1536) {
        return { vectors: null, promptTokens: null, failure: "embedding_unavailable" };
      }
      byIndex.set(item.index, item.embedding);
    }
    if (byIndex.size !== texts.length) {
      return { vectors: null, promptTokens: null, failure: "embedding_unavailable" };
    }
    const vectors: number[][] = [];
    for (let index = 0; index < texts.length; index += 1) {
      const vector = byIndex.get(index);
      if (!vector) return { vectors: null, promptTokens: null, failure: "embedding_unavailable" };
      vectors.push(vector);
    }
    const promptTokens =
      typeof response.usage?.prompt_tokens === "number" ? response.usage.prompt_tokens : null;
    return { vectors, promptTokens, failure: null };
  } catch (err) {
    return { vectors: null, promptTokens: null, failure: classifyLifetimeEmbeddingFailure(err, signal) };
  }
}

export async function readMemoryBoundaryEpoch(clerkUserId: string, signal?: AbortSignal): Promise<{
  ok: boolean;
  epoch: number;
  withhold: boolean;
  missing: boolean;
  lastRequestId: string | null;
  updatedAt: string | null;
}> {
  const clerk = clerkUserId.trim();
  if (!clerk) return { ok: true, epoch: 0, withhold: false, missing: false, lastRequestId: null, updatedAt: null };
  const { data, error } = await withSignal(
    supabaseServer
      .from("v2_member_memory_boundary")
      .select("epoch, withhold_retrieval, last_request_id, updated_at")
      .eq("clerk_user_id", clerk)
      .maybeSingle(),
    signal
  );
  if (error) {
    return { ok: false, epoch: 0, withhold: false, missing: missingRelation(error), lastRequestId: null, updatedAt: null };
  }
  const epoch = typeof data?.epoch === "number" ? data.epoch : 0;
  const lastRequestId =
    data && typeof (data as { last_request_id?: unknown }).last_request_id === "string"
      ? (data as { last_request_id: string }).last_request_id
      : null;
  const updatedAt =
    data && typeof (data as { updated_at?: unknown }).updated_at === "string"
      ? (data as { updated_at: string }).updated_at
      : null;
  return {
    ok: true,
    epoch,
    withhold: data?.withhold_retrieval === true,
    missing: false,
    lastRequestId,
    updatedAt,
  };
}

async function excludedSourceIds(
  clerkUserId: string
): Promise<{ ok: true; ids: Set<string> } | { ok: false }> {
  const exclusions = await readLifetimeSourceExclusions(clerkUserId);
  if (exclusions.status !== "ready") return { ok: false };
  const ids = new Set<string>();
  for (const sourceId of exclusions.inboundIds) ids.add(lifetimeEvidenceId("inbound", sourceId));
  for (const sourceId of exclusions.outboundIds) ids.add(lifetimeEvidenceId("outbound", sourceId));
  return { ok: true, ids };
}

function collectEvidenceIds(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) into.add(item.trim());
    }
    return;
  }
  if (value && typeof value === "object") {
    collectEvidenceIds((value as { lifetime_evidence_ids?: unknown }).lifetime_evidence_ids, into);
  }
}

async function recentDiscussedEvidenceIds(clerkUserId: string, signal?: AbortSignal): Promise<Set<string>> {
  const ids = new Set<string>();
  const since = new Date(Date.now() - LIFETIME_MEMORY_DISCUSSED_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const [sends, jobs] = await Promise.all([
    withSignal(
      supabaseServer
        .from("sms_send_events")
        .select("metadata, created_at")
        .eq("clerk_user_id", clerkUserId)
        .eq("status", "sent")
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(80),
      signal
    ),
    withSignal(
      supabaseServer
        .from("sms_inbound_coach_jobs")
        .select("delivered_lifetime_evidence, sent_at")
        .eq("clerk_user_id", clerkUserId)
        .eq("status", "sent")
        .gte("sent_at", since)
        .order("sent_at", { ascending: false })
        .limit(80),
      signal
    ),
  ]);
  if (!sends.error && Array.isArray(sends.data)) {
    for (const row of sends.data) collectEvidenceIds(row.metadata, ids);
  }
  if (!jobs.error && Array.isArray(jobs.data)) {
    for (const row of jobs.data) collectEvidenceIds(row.delivered_lifetime_evidence, ids);
  }
  return ids;
}

async function cachedOrEmbed(
  clerkUserId: string,
  text: string,
  signal?: AbortSignal
): Promise<{
  vector: number[] | null;
  promptTokens: number | null;
  failure: EmbeddingFailure | null;
}> {
  const queryHash = sha256(`${LIFETIME_MEMORY_EMBEDDING_MODEL}\n${text}`);
  const cached = await withSignal(
    supabaseServer
      .from("v2_member_memory_query_cache")
      .select("embedding")
      .eq("clerk_user_id", clerkUserId)
      .eq("query_hash", queryHash)
      .eq("embedding_model", LIFETIME_MEMORY_EMBEDDING_MODEL)
      .maybeSingle(),
    signal
  );
  if (!cached.error && cached.data?.embedding) {
    const vector = parseVector(cached.data.embedding);
    if (vector && vector.length === 1536) return { vector, promptTokens: 0, failure: null };
  }
  const embedded = await embedTexts([text], signal);
  const vector = embedded.vectors?.[0] ?? null;
  if (!vector) return { vector: null, promptTokens: embedded.promptTokens, failure: embedded.failure };
  await supabaseServer.rpc("v2_upsert_member_memory_query_cache", {
    p_clerk_user_id: clerkUserId,
    p_query_hash: queryHash,
    p_embedding_model: LIFETIME_MEMORY_EMBEDDING_MODEL,
    p_embedding: vectorLiteral(vector),
  });
  return { vector, promptTokens: embedded.promptTokens, failure: null };
}

function sourceKindFromRow(value: unknown): "inbound" | "outbound" | null {
  if (value === "outbound" || value === "inbound") return value;
  return null;
}

async function searchVectors(args: {
  clerkUserId: string;
  vector: number[];
  limit: number;
  after?: string | null;
  before?: string | null;
  sourceKinds?: "inbound" | "outbound" | "both";
  signal?: AbortSignal;
}): Promise<Hit[]> {
  const sourceKinds = args.sourceKinds ?? "both";
  const before = finiteCausalCutoffIso(args.before);
  if (!before) return [];
  const { data, error } = await withSignal(supabaseServer.rpc("v2_search_member_memory_embedding", {
    p_clerk_user_id: args.clerkUserId,
    p_query: vectorLiteral(args.vector),
    p_limit: args.limit,
    p_after: args.after ?? null,
    p_before: before,
    p_source_kinds: sourceKinds,
  }), args.signal);
  if (error || !Array.isArray(data)) return [];
  const hits: Hit[] = [];
  for (const row of data as Array<Record<string, unknown>>) {
    const sourceId = typeof row.source_id === "string" ? row.source_id : "";
    const occurredAt = typeof row.occurred_at === "string" ? row.occurred_at : "";
    const distance = typeof row.distance === "number" ? row.distance : Number(row.distance);
    const sourceKind = sourceKindFromRow(row.source_kind) ?? (sourceKinds === "outbound" ? "outbound" : "inbound");
    if (!sourceId || !occurredAt || !Number.isFinite(distance)) continue;
    if (!occurredBeforeCausalCutoff(occurredAt, before)) continue;
    hits.push({
      source_kind: sourceKind,
      source_id: sourceId,
      occurred_at: occurredAt,
      distance,
      embedding: parseVector(row.embedding),
    });
  }
  return hits;
}

async function searchText(args: {
  clerkUserId: string;
  query: string;
  after?: string | null;
  before: string | null;
  signal?: AbortSignal;
  sourceKinds?: "inbound" | "outbound" | "both";
}): Promise<Hit[]> {
  const sourceKinds = args.sourceKinds ?? "both";
  const before = finiteCausalCutoffIso(args.before);
  const trimmed = args.query.trim().slice(0, 200);
  if (!before || trimmed.length < 3) return [];
  const { data, error } = await withSignal(supabaseServer.rpc("v2_member_memory_text_hits", {
    p_clerk_user_id: args.clerkUserId,
    p_query: trimmed,
    p_limit: 4,
    p_after: args.after ?? null,
    p_before: before,
    p_source_kinds: sourceKinds,
  }), args.signal);
  if (error || !Array.isArray(data)) return [];
  const hits: Hit[] = [];
  for (const row of data as Array<Record<string, unknown>>) {
    const sourceId = typeof row.source_id === "string" ? row.source_id : "";
    const occurredAt = typeof row.occurred_at === "string" ? row.occurred_at : "";
    const sourceKind = sourceKindFromRow(row.source_kind) ?? (sourceKinds === "outbound" ? "outbound" : "inbound");
    if (!sourceId || !occurredAt || !occurredBeforeCausalCutoff(occurredAt, before)) continue;
    hits.push({
      source_kind: sourceKind,
      source_id: sourceId,
      occurred_at: occurredAt,
      distance: 0.5,
      embedding: null,
    });
  }
  return hits;
}

async function ensureConceptEmbeddings(signal?: AbortSignal): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  const { data, error } = await withSignal(
    supabaseServer.from("v2_member_memory_concept_embedding").select("concept_id, content_hash, embedding"),
    signal
  );
  if (error) return out;
  const have = new Map<string, { hash: string; embedding: number[] }>();
  if (Array.isArray(data)) {
    for (const row of data) {
      const id = typeof row.concept_id === "string" ? row.concept_id : "";
      const hash = typeof row.content_hash === "string" ? row.content_hash : "";
      const embedding = parseVector(row.embedding);
      if (id && embedding) have.set(id, { hash, embedding });
    }
  }
  const missing = LIFETIME_MEMORY_CONCEPTS.filter((concept) => {
    const row = have.get(concept.id);
    return !row || row.hash !== sha256(concept.text);
  });
  if (missing.length > 0) {
    const embedded = await embedTexts(missing.map((concept) => concept.text), signal);
    if (embedded.vectors) {
      for (let i = 0; i < missing.length; i += 1) {
        const concept = missing[i]!;
        const vector = embedded.vectors[i];
        if (!vector) continue;
        await supabaseServer.from("v2_member_memory_concept_embedding").upsert({
          concept_id: concept.id,
          embedding_model: LIFETIME_MEMORY_EMBEDDING_MODEL,
          content_hash: sha256(concept.text),
          embedding: vectorLiteral(vector),
        });
        have.set(concept.id, { hash: sha256(concept.text), embedding: vector });
      }
    }
  }
  for (const concept of LIFETIME_MEMORY_CONCEPTS) {
    const row = have.get(concept.id);
    if (row) out.set(concept.id, row.embedding);
  }
  return out;
}

function diversify(hits: Hit[], limit: number): Hit[] {
  const chosen: Hit[] = [];
  for (const hit of hits) {
    if (chosen.length >= limit) break;
    const near = chosen.some((item) => {
      if (sameHit(item, hit)) return true;
      if (item.embedding && hit.embedding) return cosineDistance(item.embedding, hit.embedding) < 0.12;
      return false;
    });
    if (near) continue;
    chosen.push(hit);
  }
  return chosen;
}

async function loadWindow(args: {
  clerkUserId: string;
  anchorSourceKind: "inbound" | "outbound";
  anchorSourceId: string;
  occurredAt: string;
  before: string;
  signal?: AbortSignal;
}): Promise<LifetimeMemoryTurn[]> {
  const before = finiteCausalCutoffIso(args.before);
  if (!before) return [];
  const { data, error } = await withSignal(supabaseServer.rpc("v2_member_memory_window", {
    p_clerk_user_id: args.clerkUserId,
    p_anchor_source_id: args.anchorSourceId,
    p_at: args.occurredAt,
    p_radius: LIFETIME_MEMORY_NEIGHBOR_RADIUS,
    p_anchor_source_kind: args.anchorSourceKind,
    p_before: before,
  }), args.signal);
  if (error || !Array.isArray(data)) return [];
  const turns: LifetimeMemoryTurn[] = [];
  for (const row of data as Array<Record<string, unknown>>) {
    const speaker = row.speaker === "coach" ? "coach" : row.speaker === "member" ? "member" : null;
    const body = typeof row.body === "string" ? row.body.trim() : "";
    const sourceId = typeof row.source_id === "string" ? row.source_id : "";
    const occurredAt = typeof row.occurred_at === "string" ? row.occurred_at : "";
    const kind = row.source_kind === "outbound" ? "outbound" : "inbound";
    if (!speaker || !body || !sourceId || !occurredAt || !occurredBeforeCausalCutoff(occurredAt, before)) continue;
    turns.push({
      speaker,
      occurred_at: occurredAt,
      body: body.slice(0, 480),
      source_id: lifetimeEvidenceId(kind, sourceId),
    });
  }
  turns.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.source_id.localeCompare(b.source_id));
  const seen = new Set<string>();
  return turns.filter((turn) => {
    if (seen.has(turn.source_id)) return false;
    seen.add(turn.source_id);
    return true;
  });
}

async function laterStatements(args: {
  clerkUserId: string;
  vector: number[] | null;
  anchorBody: string;
  after: string;
  before: string;
  anchorSourceKind: "inbound" | "outbound";
  anchorSourceId: string;
  signal?: AbortSignal;
}): Promise<LifetimeMemoryEpisode["later_member_statements"]> {
  const before = finiteCausalCutoffIso(args.before);
  if (!before) return [];
  const [semantic, lexical] = await Promise.all([
    args.vector
      ? searchVectors({
          clerkUserId: args.clerkUserId,
          vector: args.vector,
          limit: 4,
          after: args.after,
          before,
          sourceKinds: "inbound",
          signal: args.signal,
        })
      : Promise.resolve([] as Hit[]),
    searchText({
      clerkUserId: args.clerkUserId,
      query: args.anchorBody,
      after: args.after,
      before,
      signal: args.signal,
      sourceKinds: "inbound",
    }),
  ]);
  const ranked = new Map<string, { at: string; rank: number }>();
  semantic.forEach((hit, index) => {
    if (hit.source_kind === args.anchorSourceKind && hit.source_id === args.anchorSourceId) return;
    if (!occurredBeforeCausalCutoff(hit.occurred_at, before)) return;
    ranked.set(hit.source_id, { at: hit.occurred_at, rank: index });
  });
  lexical.forEach((hit, index) => {
    if (hit.source_kind === args.anchorSourceKind && hit.source_id === args.anchorSourceId) return;
    if (!occurredBeforeCausalCutoff(hit.occurred_at, before)) return;
    const existing = ranked.get(hit.source_id);
    ranked.set(hit.source_id, { at: hit.occurred_at, rank: Math.min(existing?.rank ?? 9, index) });
  });
  const ordered = [...ranked.entries()].sort((a, b) => a[1].rank - b[1].rank || b[1].at.localeCompare(a[1].at));
  const newest = [...ranked.entries()].sort((a, b) => b[1].at.localeCompare(a[1].at))[0];
  const chosen: string[] = [];
  for (const [sourceId] of ordered) {
    if (!chosen.includes(sourceId)) chosen.push(sourceId);
    if (chosen.length >= 2) break;
  }
  if (newest && !chosen.includes(newest[0]) && chosen.length < 3) chosen.push(newest[0]);
  const statements: LifetimeMemoryEpisode["later_member_statements"] = [];
  await Promise.all(
    chosen.map(async (sourceId) => {
      const { data, error } = await withSignal(
        supabaseServer
          .from("sms_inbound_messages")
          .select("raw_body, received_at")
          .eq("clerk_user_id", args.clerkUserId)
          .eq("message_sid", sourceId)
          .maybeSingle(),
        args.signal
      );
      if (error || !data) return;
      const body = typeof data.raw_body === "string" ? data.raw_body.trim() : "";
      const occurredAt = typeof data.received_at === "string" ? data.received_at : "";
      if (!body || !occurredBeforeCausalCutoff(occurredAt, before)) return;
      statements.push({
        evidence_id: lifetimeEvidenceId("inbound", sourceId),
        occurred_at: occurredAt,
        body,
      });
    })
  );
  statements.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  return statements.slice(0, 3);
}

function episodeTokens(episode: LifetimeMemoryEpisode): number {
  return estimateTokens(JSON.stringify(episode));
}

function shapeEpisode(args: {
  evidenceId: string;
  anchor: LifetimeMemoryTurn;
  turns: LifetimeMemoryTurn[];
  later: LifetimeMemoryEpisode["later_member_statements"];
  recentlyDiscussed: boolean;
  futureContextId: string | null;
  futureContextVersion: number | null;
}): LifetimeMemoryEpisode | null {
  const anchorTokens = estimateTokens(args.anchor.body) + 80;
  const laterTokens = args.later.reduce((sum, item) => sum + estimateTokens(item.body) + 40, 0);
  if (anchorTokens + laterTokens > LIFETIME_MEMORY_WRITER_TOKEN_BUDGET) return null;
  const before = args.turns.filter((turn) => turn.occurred_at < args.anchor.occurred_at || (turn.occurred_at === args.anchor.occurred_at && turn.source_id < args.anchor.source_id));
  const after = args.turns.filter((turn) => turn.source_id !== args.anchor.source_id && !before.includes(turn));
  const selected: LifetimeMemoryTurn[] = [args.anchor];
  let used = anchorTokens + laterTokens;
  const consider = [...before.slice(-3).reverse(), ...after.slice(0, 3)];
  const skippedBefore = new Set(before.map((turn) => turn.source_id));
  const skippedAfter = new Set(after.map((turn) => turn.source_id));
  for (const turn of consider) {
    const cost = estimateTokens(turn.body) + 40;
    if (used + cost > LIFETIME_MEMORY_WRITER_TOKEN_BUDGET) continue;
    selected.push(turn);
    used += cost;
    if (turn.occurred_at <= args.anchor.occurred_at) skippedBefore.delete(turn.source_id);
    else skippedAfter.delete(turn.source_id);
  }
  selected.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.source_id.localeCompare(b.source_id));
  return {
    evidence_id: args.evidenceId,
    occurred_at: args.anchor.occurred_at,
    recently_discussed: args.recentlyDiscussed,
    future_context_id: args.futureContextId,
    future_context_version: args.futureContextVersion,
    turns: selected,
    omitted_earlier_count: skippedBefore.size,
    omitted_later_count: skippedAfter.size,
    later_member_statements: args.later,
  };
}

function packEpisodes(episodes: LifetimeMemoryEpisode[], budgetTokens: number): {
  episodes: LifetimeMemoryEpisode[];
  tokens: number;
} {
  const packed: LifetimeMemoryEpisode[] = [];
  let used = 0;
  for (const episode of episodes) {
    if (packed.length >= LIFETIME_MEMORY_MAX_EPISODES) break;
    const tokens = episodeTokens(episode);
    if (tokens > LIFETIME_MEMORY_WRITER_TOKEN_BUDGET) continue;
    if (used + tokens > budgetTokens) continue;
    packed.push(episode);
    used += tokens;
  }
  return { episodes: packed, tokens: used };
}

function stableDayRank(clerkUserId: string, localDate: string, sourceId: string): number {
  return Number.parseInt(sha256(`${clerkUserId}|${localDate}|${sourceId}`).slice(0, 8), 16);
}

function routineFragment(anchorBody: string, turns: LifetimeMemoryTurn[], anchorId: string): boolean {
  if (anchorBody.trim().length >= 40) return false;
  return !turns.some(
    (turn) => turn.speaker === "member" && turn.source_id !== anchorId && turn.body.trim().length >= 40
  );
}

function emptyDiagnostics(started: number): LifetimeMemoryDiagnostics {
  return {
    attempted: true,
    skipped_reason: null,
    candidate_count: 0,
    supplied_count: 0,
    estimated_tokens: 0,
    embedding_prompt_tokens: null,
    latency_ms: Date.now() - started,
    failure: null,
    boundary_excluded: false,
  };
}

async function raceRetrieval(
  args: {
    clerkUserId: string;
    mode: "reactive" | "proactive";
    queryText: string;
    excludeEvidenceIds: string[];
    threadBodies?: string[];
    beforeIso?: string | null;
    localDate?: string | null;
  }
): Promise<LifetimeMemoryRetrieval> {
  const started = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<LifetimeMemoryRetrieval>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        status: "failed",
        diagnostics: {
          ...emptyDiagnostics(started),
          failure: "deadline",
          latency_ms: Date.now() - started,
        },
        interpreter: null,
      });
    }, LIFETIME_MEMORY_RETRIEVAL_DEADLINE_MS);
  });
  const work = retrieveLifetimeMemory({ ...args, signal: controller.signal }).catch((err: unknown) => ({
    status: "failed" as const,
    diagnostics: {
      ...emptyDiagnostics(started),
      failure: err instanceof Error ? err.message.slice(0, 120) : "retrieval_failed",
      latency_ms: Date.now() - started,
    },
    interpreter: null,
  }));
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function retrieveLifetimeMemory(args: {
  clerkUserId: string;
  mode: "reactive" | "proactive";
  queryText: string;
  excludeEvidenceIds: string[];
  threadBodies?: string[];
  beforeIso?: string | null;
  /** Member-local date. Stable spontaneous choice for this day. */
  localDate?: string | null;
  /** Set only by the deadline wrapper. Callers leave this unset. */
  signal?: AbortSignal;
}): Promise<LifetimeMemoryRetrieval> {
  if (!args.signal) return raceRetrieval(args);
  const signal = args.signal;
  const started = Date.now();
  const clerk = args.clerkUserId.trim();
  const diagnostics = emptyDiagnostics(started);
  if (!clerk) {
    return {
      status: "skipped",
      diagnostics: { ...diagnostics, attempted: false, skipped_reason: "missing_member" },
      interpreter: null,
    };
  }
  try {
    const deletion = await establishAccountDeletion(clerk);
    if (deletion !== "clear") {
      return {
        status: "failed",
        diagnostics: {
          ...diagnostics,
          failure: deletion === "blocked" ? "account_deletion_blocked" : "deletion_check_failed",
          latency_ms: Date.now() - started,
        },
        interpreter: null,
      };
    }
    const boundary = await readLifetimeBoundaryGate(clerk, signal);
    if (!boundary.ok) {
      return {
        status: "failed",
        diagnostics: {
          ...diagnostics,
          failure: boundary.missing ? "boundary_unreadable" : "boundary_read_failed",
          latency_ms: Date.now() - started,
        },
        interpreter: null,
      };
    }
    if (boundary.withhold || boundary.pending || boundary.recentUnreadable) {
      return {
        status: "boundary_excluded",
        diagnostics: {
          ...diagnostics,
          boundary_excluded: true,
          skipped_reason: boundary.withhold ? "withhold_retrieval" : "boundary_pending",
          latency_ms: Date.now() - started,
        },
        interpreter: null,
      };
    }
    const cutoff = finiteCausalCutoffIso(args.beforeIso);
    if (!cutoff) {
      return {
        status: "skipped",
        diagnostics: {
          ...diagnostics,
          attempted: false,
          skipped_reason: "missing_causal_boundary",
          latency_ms: Date.now() - started,
        },
        interpreter: null,
      };
    }
    const expired = () => signal.aborted || Date.now() - started > LIFETIME_MEMORY_RETRIEVAL_DEADLINE_MS;
    const [excludedRead, discussed] = await Promise.all([
      excludedSourceIds(clerk),
      recentDiscussedEvidenceIds(clerk, signal),
    ]);
    if (!excludedRead.ok) {
      return {
        status: "failed",
        diagnostics: { ...diagnostics, failure: "exclusion_read_failed", latency_ms: Date.now() - started },
        interpreter: null,
      };
    }
    const excluded = excludedRead.ids;
    for (const id of args.excludeEvidenceIds) excluded.add(id);
    const query = args.queryText.trim().slice(0, 1500);
    let promptTokens: number | null = null;
    const contextual: Hit[] = [];
    const spontaneous: Hit[] = [];
    if (expired()) {
      return {
        status: "failed",
        diagnostics: { ...diagnostics, failure: "deadline", latency_ms: Date.now() - started },
        interpreter: null,
      };
    }
    const contextualWork = (async () => {
      if (!query) return;
      const embedded = await cachedOrEmbed(clerk, query, signal);
      promptTokens = embedded.promptTokens;
      if (embedded.failure) diagnostics.failure = embedded.failure;
      if (!embedded.vector) return;
      const [vectors, texts] = await Promise.all([
        searchVectors({
          clerkUserId: clerk,
          vector: embedded.vector,
          limit: 6,
          before: cutoff,
          signal,
        }),
        searchText({ clerkUserId: clerk, query, before: cutoff, signal }),
      ]);
      contextual.push(...vectors, ...texts);
    })();
    const spontaneousWork = (async () => {
      if (args.mode !== "proactive") return;
      const concepts = await ensureConceptEmbeddings(signal);
      const buckets = await Promise.all(
        [...concepts.values()].map((vector) =>
          searchVectors({ clerkUserId: clerk, vector, limit: 3, before: cutoff, signal })
        )
      );
      const max = Math.max(0, ...buckets.map((bucket) => bucket.length));
      for (let i = 0; i < max; i += 1) {
        for (const bucket of buckets) {
          const hit = bucket[i];
          if (hit) spontaneous.push(hit);
        }
      }
    })();
    await Promise.all([contextualWork, spontaneousWork]);
    const allowDiscussed = (hit: Hit) => {
      if (!discussed.has(hitEvidence(hit))) return true;
      return args.mode === "reactive";
    };
    const freshSpontaneous = spontaneous.filter((hit) => !discussed.has(hitEvidence(hit)));
    const day = args.localDate?.trim() || new Date().toISOString().slice(0, 10);
    const variedSpontaneous = [...freshSpontaneous].sort((a, b) => {
      const close = Math.abs(a.distance - b.distance) <= 0.05;
      if (!close) return a.distance - b.distance;
      return stableDayRank(clerk, day, a.source_id) - stableDayRank(clerk, day, b.source_id);
    });
    const picked: Hit[] = [];
    const take = (pool: Hit[], count: number) => {
      for (const hit of diversify([...picked, ...pool], picked.length + count)) {
        if (picked.some((item) => sameHit(item, hit))) continue;
        if (!occurredBeforeCausalCutoff(hit.occurred_at, cutoff)) continue;
        if (excluded.has(hitEvidence(hit))) continue;
        picked.push(hit);
        if (picked.filter((item) => pool.includes(item)).length >= count) break;
      }
    };
    take(contextual.filter(allowDiscussed), 2);
    take(variedSpontaneous, 2);
    for (const hit of [...contextual.filter(allowDiscussed), ...variedSpontaneous, ...contextual]) {
      if (picked.length >= 8) break;
      if (picked.some((item) => sameHit(item, hit))) continue;
      if (!occurredBeforeCausalCutoff(hit.occurred_at, cutoff)) continue;
      if (excluded.has(hitEvidence(hit))) continue;
      if (picked.some((item) => item.embedding && hit.embedding && cosineDistance(item.embedding, hit.embedding) < 0.12)) {
        continue;
      }
      picked.push(hit);
    }
    const unique = picked;
    diagnostics.candidate_count = unique.length;
    diagnostics.candidate_source_ids = unique.map((hit) => hitEvidence(hit));
    diagnostics.embedding_prompt_tokens = promptTokens;
    const episodes: LifetimeMemoryEpisode[] = [];
    const futureIds = unique
      .filter((hit) => hit.source_kind === "inbound")
      .map((hit) => hit.source_id);
    const futureBySid = new Map<string, { id: string; version: number }>();
    if (futureIds.length > 0) {
      const future = await withSignal(
        supabaseServer
          .from("v2_future_context")
          .select("context_id, version, source_message_sid")
          .eq("clerk_user_id", clerk)
          .eq("status", "active")
          .in("source_message_sid", futureIds),
        signal
      );
      if (!future.error && Array.isArray(future.data)) {
        for (const row of future.data) {
          const sid = typeof row.source_message_sid === "string" ? row.source_message_sid : "";
          const id = typeof row.context_id === "string" ? row.context_id : "";
          const version = typeof row.version === "number" ? row.version : null;
          if (sid && id && version != null) futureBySid.set(sid, { id, version });
        }
      }
    }
    const windows = await Promise.all(
      unique.map(async (hit) => ({
        hit,
        turns: expired()
          ? []
          : await loadWindow({
              clerkUserId: clerk,
              anchorSourceKind: hit.source_kind,
              anchorSourceId: hit.source_id,
              occurredAt: hit.occurred_at,
              before: cutoff,
              signal,
            }),
      }))
    );
    const classified: Array<{ item: (typeof windows)[number]; routine: boolean }> = [];
    for (const window of windows) {
      const evidenceId = hitEvidence(window.hit);
      if (excluded.has(evidenceId) || window.turns.length === 0) continue;
      const item = {
        ...window,
        turns: window.turns.filter(
          (turn) =>
            occurredBeforeCausalCutoff(turn.occurred_at, cutoff) &&
            (turn.source_id === evidenceId || !excluded.has(turn.source_id))
        ),
      };
      const anchor = item.turns.find((turn) => turn.source_id === evidenceId);
      if (!anchor) continue;
      const alreadyVisible = (args.threadBodies ?? []).some((body) => {
        const text = body.trim();
        return text.length > 0 && (text === anchor.body || (anchor.body.length >= 24 && text.includes(anchor.body)));
      });
      if (alreadyVisible) continue;
      classified.push({ item, routine: routineFragment(anchor.body, item.turns, evidenceId) });
    }
    const hasMeaningful = classified.some((row) => !row.routine);
    const seenTurns = new Set<string>();
    const orderedWindows: typeof windows = [];
    for (const entry of [...classified.filter((row) => !row.routine), ...classified.filter((row) => row.routine)]) {
      if (entry.routine && hasMeaningful) continue;
      const anchorId = hitEvidence(entry.item.hit);
      if (seenTurns.has(anchorId)) continue;
      const turns = entry.item.turns.filter(
        (turn) => turn.source_id === anchorId || !seenTurns.has(turn.source_id)
      );
      if (!turns.some((turn) => turn.source_id === anchorId)) continue;
      for (const turn of turns) seenTurns.add(turn.source_id);
      orderedWindows.push({ ...entry.item, turns });
    }
    const turnSids = [
      ...new Set(
        orderedWindows.flatMap((item) =>
          item.turns.flatMap((turn) => {
            const parsed = parseLifetimeEvidenceId(turn.source_id);
            return parsed?.sourceKind === "inbound" ? [parsed.sourceId] : [];
          })
        )
      ),
    ];
    if (turnSids.length > 0) {
      const future = await withSignal(
        supabaseServer
          .from("v2_future_context")
          .select("context_id, version, source_message_sid")
          .eq("clerk_user_id", clerk)
          .eq("status", "active")
          .in("source_message_sid", turnSids),
        signal
      );
      if (!future.error && Array.isArray(future.data)) {
        for (const row of future.data) {
          const sid = typeof row.source_message_sid === "string" ? row.source_message_sid : "";
          const id = typeof row.context_id === "string" ? row.context_id : "";
          const version = typeof row.version === "number" ? row.version : null;
          if (sid && id && version != null && !futureBySid.has(sid)) futureBySid.set(sid, { id, version });
        }
      }
    }
    for (const item of orderedWindows) {
      if (episodes.length >= LIFETIME_MEMORY_MAX_EPISODES) break;
      if (expired()) break;
      const evidenceId = hitEvidence(item.hit);
      const anchor = item.turns.find((turn) => turn.source_id === evidenceId);
      if (!anchor) continue;
      let vector = item.hit.embedding;
      if (!vector) {
        const embedded = await cachedOrEmbed(clerk, anchor.body, signal);
        vector = embedded.vector;
      }
      const later = (await laterStatements({
        clerkUserId: clerk,
        vector,
        anchorBody: anchor.body,
        after: item.hit.occurred_at,
        before: cutoff,
        anchorSourceKind: item.hit.source_kind,
        anchorSourceId: item.hit.source_id,
        signal,
      })).filter(
        (statement) =>
          occurredBeforeCausalCutoff(statement.occurred_at, cutoff) && !excluded.has(statement.evidence_id)
      );
      const turnSids = item.turns.flatMap((turn) => {
        const parsed = parseLifetimeEvidenceId(turn.source_id);
        return parsed?.sourceKind === "inbound" ? [parsed.sourceId] : [];
      });
      const linked =
        (item.hit.source_kind === "inbound" ? futureBySid.get(item.hit.source_id) : undefined) ??
        turnSids.map((sid) => futureBySid.get(sid)).find(Boolean) ??
        null;
      const episode = shapeEpisode({
        evidenceId,
        anchor,
        turns: item.turns,
        later,
        recentlyDiscussed: discussed.has(evidenceId) || item.turns.some((turn) => discussed.has(turn.source_id)),
        futureContextId: linked?.id ?? null,
        futureContextVersion: linked?.version ?? null,
      });
      if (episode) episodes.push(episode);
    }
    const packed = packEpisodes(episodes, LIFETIME_MEMORY_INTERPRETER_TOKEN_BUDGET);
    diagnostics.supplied_count = packed.episodes.length;
    diagnostics.estimated_tokens = packed.tokens;
    diagnostics.latency_ms = Date.now() - started;
    if (packed.episodes.length === 0) {
      return { status: "empty", diagnostics, interpreter: { episodes: [] } };
    }
    return { status: "supplied", diagnostics, interpreter: { episodes: packed.episodes } };
  } catch (err) {
    return {
      status: "failed",
      diagnostics: {
        ...diagnostics,
        failure: err instanceof Error ? err.message.slice(0, 120) : "retrieval_failed",
        latency_ms: Date.now() - started,
      },
      interpreter: null,
    };
  }
}

/** The Brief named historical evidence the writer will not receive. */
export function writerLifetimeEvidenceUnavailable(args: {
  requestedIds: string[];
  supplied: { episodes: { evidence_id: string }[] } | null;
}): boolean {
  if (args.requestedIds.length === 0) return false;
  if (!args.supplied || args.supplied.episodes.length === 0) return true;
  const got = new Set(args.supplied.episodes.map((episode) => episode.evidence_id));
  return args.requestedIds.some((id) => !got.has(id));
}

export function selectLifetimeMemoryForWriter(args: {
  interpreter: LifetimeMemoryInterpreterView | null;
  selectedIds: string[];
}): LifetimeMemoryInterpreterView | null {
  if (!args.interpreter) return null;
  const byId = new Map(args.interpreter.episodes.map((episode) => [episode.evidence_id, episode]));
  const ordered: LifetimeMemoryEpisode[] = [];
  const seen = new Set<string>();
  for (const id of args.selectedIds) {
    if (seen.has(id)) continue;
    const episode = byId.get(id);
    if (!episode) continue;
    seen.add(id);
    ordered.push(episode);
  }
  if (ordered.length === 0) return null;
  const kept: LifetimeMemoryEpisode[] = [];
  let tokens = 0;
  for (const episode of ordered) {
    const cost = episodeTokens(episode);
    if (tokens + cost > LIFETIME_MEMORY_WRITER_TOKEN_BUDGET) continue;
    kept.push(episode);
    tokens += cost;
  }
  return kept.length > 0 ? { episodes: kept } : null;
}

/**
 * Highest-priority episodes that fit the writer budget.
 * Omitted evidence ids are not returned. Callers clear historical claims when any requested id is omitted.
 */
export function writerLifetimeDelivery(args: {
  requestedIds: string[];
  interpreter: LifetimeMemoryInterpreterView | null;
}): {
  memory: LifetimeMemoryInterpreterView | null;
  evidenceIds: string[];
  withholdHistoricalClaims: boolean;
} {
  const memory = selectLifetimeMemoryForWriter({
    interpreter: args.interpreter,
    selectedIds: args.requestedIds,
  });
  const evidenceIds = memory?.episodes.map((episode) => episode.evidence_id) ?? [];
  const omitted = args.requestedIds.filter((id) => !evidenceIds.includes(id));
  const noneRetained = args.requestedIds.length > 0 && evidenceIds.length === 0;
  return {
    memory: noneRetained ? null : memory,
    evidenceIds: noneRetained ? [] : evidenceIds,
    withholdHistoricalClaims: omitted.length > 0,
  };
}

export function parseLifetimeEvidenceIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || !parseLifetimeEvidenceId(id)) continue;
    ids.push(id);
    if (ids.length >= LIFETIME_MEMORY_MAX_EPISODES) break;
  }
  return ids;
}

function parseSubjectRestriction(value: unknown): "do_not_discuss" | "do_not_remember" | null {
  if (value === "do_not_discuss" || value === "do_not_remember") return value;
  return null;
}

export function parseMemorySubjectChanges(value: unknown): MemorySubjectChanges | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!Array.isArray(row.add) || !Array.isArray(row.lift) || !Array.isArray(row.set_restriction)) {
    return null;
  }
  const add: MemorySubjectChanges["add"] = [];
  for (const item of row.add) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const subject = item as Record<string, unknown>;
    const restriction = parseSubjectRestriction(subject.restriction);
    if (typeof subject.text !== "string" || !restriction) return null;
    const text = subject.text.trim();
    if (!text || text.length > 160) return null;
    add.push({ text, restriction });
  }
  const lift: string[] = [];
  for (const item of row.lift) {
    if (typeof item !== "string" || !item.trim()) return null;
    lift.push(item.trim());
  }
  const set_restriction: MemorySubjectChanges["set_restriction"] = [];
  for (const item of row.set_restriction) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const subject = item as Record<string, unknown>;
    const restriction = parseSubjectRestriction(subject.restriction);
    if (typeof subject.subject_id !== "string" || !restriction) return null;
    set_restriction.push({ subject_id: subject.subject_id.trim(), restriction });
  }
  return { add, lift, set_restriction };
}

export function boundaryRequestIsMaterial(request: LifetimeMemoryBoundaryRequest | null): boolean {
  if (!request) return false;
  if (request.withhold_historical_retrieval || request.lift_withhold) return true;
  if (request.source_ids.length > 0) return true;
  const subjects = request.subject_changes;
  if (!subjects) return false;
  return (
    subjects.add.length > 0 ||
    subjects.lift.length > 0 ||
    subjects.set_restriction.length > 0
  );
}

/** A do-not-remember turn must not create new standing memory or durable evidence. */
export function boundaryForgetsNewCapture(request: LifetimeMemoryBoundaryRequest | null): boolean {
  if (!request) return false;
  if (request.action === "do_not_remember" || request.withhold_historical_retrieval) return true;
  const subjects = request.subject_changes;
  if (!subjects) return false;
  return (
    subjects.add.some((item) => item.restriction === "do_not_remember") ||
    subjects.set_restriction.some((item) => item.restriction === "do_not_remember")
  );
}

export function parseMemoryBoundaryRequest(value: unknown): LifetimeMemoryBoundaryRequest | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.action !== "do_not_remember" && row.action !== "do_not_discuss") return null;
  const sourceIds = Array.isArray(row.source_ids)
    ? row.source_ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 12)
    : [];
  let subject_changes: MemorySubjectChanges | null = null;
  if (row.subject_changes != null) {
    subject_changes = parseMemorySubjectChanges(row.subject_changes);
    if (!subject_changes) return null;
  }
  if (row.lift_withhold != null && typeof row.lift_withhold !== "boolean") return null;
  return {
    action: row.action,
    source_ids: sourceIds.map((item) => item.trim()),
    withhold_historical_retrieval: row.withhold_historical_retrieval === true,
    subject_changes,
    lift_withhold: row.lift_withhold === true,
  };
}

export async function persistMemoryBoundary(args: {
  clerkUserId: string;
  request: LifetimeMemoryBoundaryRequest | null;
  allowedEvidenceIds: string[];
  /** Same inbound message retries the same id and does not increment the epoch again. */
  requestId?: string | null;
  turn?: { messageSid: string; token: string } | null;
}): Promise<"none" | "applied" | "failed" | "account_deletion_blocked"> {
  if (!args.request || !boundaryRequestIsMaterial(args.request)) return "none";
  const clerk = args.clerkUserId.trim();
  if (!clerk) return "failed";
  const allowed = new Set(args.allowedEvidenceIds);
  const sources = args.request.source_ids
    .map(parseLifetimeEvidenceId)
    .filter((item): item is { sourceKind: "inbound" | "outbound"; sourceId: string } => item != null)
    .filter((item) => allowed.has(lifetimeEvidenceId(item.sourceKind, item.sourceId)));
  try {
    const persisted = await supabaseServer.rpc("v2_persist_member_memory_boundary", {
      p_clerk_user_id: clerk,
      p_request_id: args.requestId?.trim() || null,
      p_sources: sources.map((source) => ({
        source_kind: source.sourceKind,
        source_id: source.sourceId,
        reason: args.request?.action,
      })),
      p_withhold_retrieval: args.request.withhold_historical_retrieval === true,
      p_subject_changes: args.request.subject_changes ?? null,
      p_lift_withhold: args.request.lift_withhold === true,
      ...(args.turn?.token
        ? { p_turn_message_sid: args.turn.messageSid, p_turn_token: args.turn.token }
        : {}),
    });
    if (persisted.data === "turn_lost") throw new Error("inbound_turn_lost");
    if (persisted.error) return "failed";
    if (persisted.data === "account_deletion_blocked") return "account_deletion_blocked";
    if (persisted.data === "applied") return "applied";
    if (persisted.data === "none") return "none";
    return "failed";
  } catch (err) {
    if (err instanceof Error && err.message === "inbound_turn_lost") throw err;
    return "failed";
  }
}

function boundaryRequestFromDecision(raw: unknown): LifetimeMemoryBoundaryRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const brief = (raw as { brief?: unknown }).brief;
  if (!brief || typeof brief !== "object" || Array.isArray(brief)) return null;
  const inbound = (brief as { inbound?: unknown }).inbound;
  if (!inbound || typeof inbound !== "object" || Array.isArray(inbound)) return null;
  return parseMemoryBoundaryRequest((inbound as { memory_boundary?: unknown }).memory_boundary);
}

function missingDecisionColumn(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const message = (error.message ?? "").toLowerCase();
  return (
    error.code === "42703" ||
    error.code === "PGRST204" ||
    message.includes("accepted_coaching_decision")
  );
}

export type LifetimeBoundaryGate = {
  ok: boolean;
  missing: boolean;
  withhold: boolean;
  /** A recognized boundary is not durably stored yet. Optional lifetime retrieval stays off. */
  pending: boolean;
  /** The unstored request is a member-wide historical withhold, not one subject. */
  pendingWithhold: boolean;
  /** Recent decisions could not be read, so optional lifetime retrieval stays off. */
  recentUnreadable: boolean;
  epoch: number;
  lastRequestId: string | null;
  updatedAt: string | null;
  boundaryMessageSid: string | null;
  boundaryMessageAt: string | null;
};

/**
 * Member-level boundary state. A recognized request that has not been stored is pending.
 * Pending suppresses optional lifetime retrieval. It does not delete other memory sources.
 * The same request id is used so a retry does not increment the epoch twice.
 */
export async function readLifetimeBoundaryGate(
  clerkUserId: string,
  signal?: AbortSignal
): Promise<LifetimeBoundaryGate> {
  const stored = await readMemoryBoundaryEpoch(clerkUserId, signal);
  const gate: LifetimeBoundaryGate = {
    ok: stored.ok,
    missing: stored.missing,
    withhold: stored.withhold,
    pending: false,
    pendingWithhold: false,
    recentUnreadable: false,
    epoch: stored.epoch,
    lastRequestId: stored.lastRequestId,
    updatedAt: stored.updatedAt,
    boundaryMessageSid: stored.lastRequestId,
    boundaryMessageAt: stored.updatedAt,
  };
  if (!stored.ok && !stored.missing) return gate;
  const clerk = clerkUserId.trim();
  if (!clerk) return gate;
  const recent = await withSignal(
    supabaseServer
      .from("sms_inbound_coach_jobs")
      .select("message_sid, created_at, accepted_coaching_decision")
      .eq("clerk_user_id", clerk)
      .order("created_at", { ascending: false })
      .limit(8),
    signal
  );
  if (recent.error) {
    if (!missingDecisionColumn(recent.error) && !missingRelation(recent.error)) gate.recentUnreadable = true;
    return gate;
  }
  const rows = Array.isArray(recent.data) ? recent.data : [];
  let requestJob: { sid: string; at: string | null; request: LifetimeMemoryBoundaryRequest } | null = null;
  for (const row of rows) {
    const request = boundaryRequestFromDecision(row.accepted_coaching_decision);
    const sid = typeof row.message_sid === "string" ? row.message_sid : "";
    if (!request || !sid) continue;
    requestJob = { sid, at: typeof row.created_at === "string" ? row.created_at : null, request };
    break;
  }
  if (!requestJob) return gate;
  gate.boundaryMessageSid = requestJob.sid;
  gate.boundaryMessageAt = requestJob.at ?? gate.updatedAt;
  if (stored.lastRequestId === requestJob.sid) return gate;
  if (!boundaryRequestIsMaterial(requestJob.request)) return gate;
  const persisted = await persistMemoryBoundary({
    clerkUserId: clerk,
    request: requestJob.request,
    requestId: requestJob.sid,
    allowedEvidenceIds: requestJob.request.source_ids,
  });
  if (persisted === "none") {
    gate.pending = false;
    return gate;
  }
  if (persisted === "applied") {
    const again = await readMemoryBoundaryEpoch(clerk);
    gate.ok = again.ok;
    gate.missing = again.missing;
    gate.withhold = again.withhold;
    gate.epoch = again.epoch;
    gate.lastRequestId = again.lastRequestId;
    gate.updatedAt = again.updatedAt;
    gate.pending = again.lastRequestId !== requestJob.sid;
    gate.pendingWithhold =
      gate.pending &&
      (again.withhold ||
        requestJob.request.withhold_historical_retrieval ||
        requestJob.request.lift_withhold === true);
    return gate;
  }
  gate.pending = persisted !== "account_deletion_blocked";
  gate.pendingWithhold =
    gate.pending &&
    (requestJob.request.withhold_historical_retrieval || requestJob.request.lift_withhold === true);
  return gate;
}

type AccountDeletionEstablishment = "clear" | "blocked" | "unknown";

/** True, false, or unknown. Anything other than an explicit false blocks transmission. */
async function establishAccountDeletion(clerkUserId: string): Promise<AccountDeletionEstablishment> {
  try {
    const blocked = await supabaseServer.rpc("sms_account_deletion_member_blocked", {
      p_clerk_user_id: clerkUserId,
    });
    if (blocked.error) return "unknown";
    if (blocked.data === true) return "blocked";
    if (blocked.data === false) return "clear";
    return "unknown";
  } catch {
    return "unknown";
  }
}

type IndexDisposition = "indexed" | "skipped" | "failed" | "blocked" | "deferred";

type ClaimedMemoryJob = {
  clerkUserId: string;
  sourceKind: "inbound" | "outbound";
  sourceId: string;
  eligibility: string;
  attempts: number;
  claimedUntil: string | null;
};

type PreparedMemoryIndex =
  | { kind: "done"; job: ClaimedMemoryJob; disposition: IndexDisposition }
  | {
      kind: "embed";
      job: ClaimedMemoryJob;
      embedInput: string;
      contentHash: string;
      occurredAt: string;
    };

export type MemberMemoryIndexBatchResult = {
  processed: number;
  indexed: number;
  skipped: number;
  blocked: number;
  deferred: number;
  failed: number;
  embedRequests: number;
  embedLatencyMs: number | null;
};

function emptyIndexResult(): MemberMemoryIndexBatchResult {
  return {
    processed: 0,
    indexed: 0,
    skipped: 0,
    blocked: 0,
    deferred: 0,
    failed: 0,
    embedRequests: 0,
    embedLatencyMs: null,
  };
}

function leaseStamp(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return null;
}

/**
 * Exact source ids are deterministic: they are stored as a local zero vector and are not sent.
 * An active do_not_remember subject does not name every affected message. No keyword list and
 * no extra model call can prove an unnamed source is unrelated, so that source is deferred.
 * do_not_discuss does not by itself defer indexing. A withhold already set on the boundary
 * defers indexing without writing a new exclusion. A request already sent cannot be withdrawn.
 */
function rememberRestrictionBlocksUnnamedSource(
  subjects: { restriction: string }[]
): boolean {
  return subjects.some((subject) => subject.restriction === "do_not_remember");
}

async function storeIndexedSource(args: {
  job: ClaimedMemoryJob;
  occurredAt: string;
  contentHash: string;
  preparedText: string;
  status: "active" | "excluded";
  embedding: number[];
  notBefore: string;
}): Promise<IndexDisposition> {
  const stored = await supabaseServer.rpc("v2_upsert_member_memory_embedding", {
    p_clerk_user_id: args.job.clerkUserId,
    p_source_id: args.job.sourceId,
    p_occurred_at: args.occurredAt,
    p_content_hash: args.contentHash,
    p_embedding_model: LIFETIME_MEMORY_EMBEDDING_MODEL,
    p_embedding: vectorLiteral(args.embedding),
    p_status: args.status,
    p_eligibility: args.job.eligibility === "reviewed_historical" ? "reviewed_historical" : "incremental",
    p_not_before: args.job.eligibility === "reviewed_historical" ? null : args.notBefore,
    p_source_kind: args.job.sourceKind,
    p_claimed_until: args.job.claimedUntil,
    p_prepared_text: args.preparedText,
  });
  if (stored.error) return "failed";
  return memberMemoryUpsertDisposition(typeof stored.data === "string" ? stored.data : null);
}

async function exactSourceExcludedNow(job: ClaimedMemoryJob): Promise<boolean | null> {
  const exclusion = await supabaseServer
    .from("v2_member_memory_boundary_source")
    .select("source_id")
    .eq("clerk_user_id", job.clerkUserId)
    .eq("source_kind", job.sourceKind)
    .eq("source_id", job.sourceId)
    .maybeSingle();
  if (exclusion.error) return null;
  return Boolean(exclusion.data?.source_id);
}

async function authoritativeIndexText(job: ClaimedMemoryJob): Promise<{
  contentHash: string;
  occurredAt: string;
} | null> {
  const resolved = await supabaseServer.rpc("v2_member_memory_accepted_messages", {
    p_clerk_user_id: job.clerkUserId,
    p_source_kind: job.sourceKind,
    p_source_id: job.sourceId,
  });
  if (resolved.error || !Array.isArray(resolved.data)) return null;
  const row = resolved.data[0] as
    | { resolution?: unknown; body?: unknown; occurred_at?: unknown; clerk_user_id?: unknown; source_kind?: unknown; source_id?: unknown }
    | undefined;
  if (!row || row.resolution !== "ready") return null;
  if (typeof row.clerk_user_id === "string" && row.clerk_user_id !== job.clerkUserId) return null;
  if (
    (row.source_kind === "inbound" || row.source_kind === "outbound") &&
    row.source_kind !== job.sourceKind
  ) {
    return null;
  }
  if (typeof row.source_id === "string" && row.source_id !== job.sourceId) return null;
  const body = typeof row.body === "string" ? row.body.trim() : "";
  const occurredAt = typeof row.occurred_at === "string" ? row.occurred_at : "";
  if (!body || !occurredAt) return null;
  return { contentHash: sha256(lifetimeSpeakerEmbeddingText(job.sourceKind, body)), occurredAt };
}

async function storedEmbeddingHash(job: ClaimedMemoryJob): Promise<
  { status: string; contentHash: string } | null | "error"
> {
  const existing = await supabaseServer
    .from("v2_member_memory_embedding")
    .select("content_hash, status")
    .eq("clerk_user_id", job.clerkUserId)
    .eq("source_kind", job.sourceKind)
    .eq("source_id", job.sourceId)
    .maybeSingle();
  if (existing.error) return "error";
  if (!existing.data) return null;
  const contentHash = typeof existing.data.content_hash === "string" ? existing.data.content_hash : "";
  const status = typeof existing.data.status === "string" ? existing.data.status : "";
  if (!contentHash || !status) return "error";
  return { status, contentHash };
}

async function prepareMemoryIndex(
  job: ClaimedMemoryJob,
  notBefore: string
): Promise<PreparedMemoryIndex> {
  const done = (disposition: IndexDisposition): PreparedMemoryIndex => ({ kind: "done", job, disposition });
  const deletion = await establishAccountDeletion(job.clerkUserId);
  if (deletion === "blocked") return done("blocked");
  if (deletion !== "clear") return done("failed");
  const resolved = await supabaseServer.rpc("v2_member_memory_accepted_messages", {
    p_clerk_user_id: job.clerkUserId,
    p_source_kind: job.sourceKind,
    p_source_id: job.sourceId,
  });
  if (resolved.error || !Array.isArray(resolved.data)) return done("failed");
  const row = resolved.data[0] as
    | { resolution?: unknown; body?: unknown; occurred_at?: unknown; clerk_user_id?: unknown; source_kind?: unknown; source_id?: unknown }
    | undefined;
  if (!row) return done("skipped");
  if (row.resolution === "conflict" || row.resolution !== "ready") return done("skipped");
  if (
    (typeof row.clerk_user_id === "string" && row.clerk_user_id !== job.clerkUserId) ||
    (row.source_kind === "inbound" || row.source_kind === "outbound"
      ? row.source_kind !== job.sourceKind
      : false) ||
    (typeof row.source_id === "string" && row.source_id !== job.sourceId)
  ) {
    return done("failed");
  }
  const body = typeof row.body === "string" ? row.body.trim() : "";
  const occurredAt = typeof row.occurred_at === "string" ? row.occurred_at : "";
  if (!body || !occurredAt) return done("skipped");
  if (job.eligibility === "reviewed_historical") {
    const review = await supabaseServer
      .from("v2_member_memory_review")
      .select("status, confirmed_at")
      .eq("clerk_user_id", job.clerkUserId)
      .maybeSingle();
    if (review.error) return done("failed");
    const confirmedAt = review.data?.confirmed_at;
    const confirmed =
      review.data?.status === "confirmed" &&
      ((typeof confirmedAt === "string" && confirmedAt.trim().length > 0) || confirmedAt instanceof Date);
    if (!confirmed) return done("skipped");
  } else if (job.eligibility !== "incremental") {
    return done("failed");
  }
  const named = await exactSourceExcludedNow(job);
  if (named == null) return done("failed");
  const restrictions = await readLifetimeSourceExclusions(job.clerkUserId);
  if (restrictions.status !== "ready") return done("failed");
  const boundary = await readMemoryBoundaryEpoch(job.clerkUserId);
  if (!boundary.ok) return done("failed");
  const sourceExcluded =
    named ||
    (job.sourceKind === "inbound"
      ? restrictions.inboundIds.has(job.sourceId)
      : restrictions.outboundIds.has(job.sourceId));
  const embedInput = lifetimeSpeakerEmbeddingText(job.sourceKind, body);
  const contentHash = sha256(embedInput);
  if (sourceExcluded) {
    const stored = await storeIndexedSource({
      job,
      occurredAt,
      contentHash,
      preparedText: embedInput,
      status: "excluded",
      embedding: new Array(1536).fill(0),
      notBefore,
    });
    return done(stored);
  }
  if (boundary.withhold || restrictions.withhold) return done("deferred");
  if (rememberRestrictionBlocksUnnamedSource(restrictions.subjects)) return done("deferred");
  const existing = await supabaseServer
    .from("v2_member_memory_embedding")
    .select("content_hash, status")
    .eq("clerk_user_id", job.clerkUserId)
    .eq("source_kind", job.sourceKind)
    .eq("source_id", job.sourceId)
    .maybeSingle();
  if (existing.error) return done("failed");
  if (existing.data?.status === "excluded") return done("skipped");
  if (existing.data?.content_hash === contentHash && existing.data.status === "active") return done("indexed");
  return { kind: "embed", job, embedInput, contentHash, occurredAt };
}

async function settleClaimedJob(
  job: ClaimedMemoryJob,
  action: "complete" | "retry" | "defer" | "release"
): Promise<void> {
  const table = supabaseServer.from("v2_member_memory_index_queue");
  if (action === "complete") {
    const removed = table
      .delete()
      .eq("clerk_user_id", job.clerkUserId)
      .eq("source_kind", job.sourceKind)
      .eq("source_id", job.sourceId);
    await (job.claimedUntil ? removed.eq("claimed_until", job.claimedUntil) : removed);
    return;
  }
  const patch =
    action === "retry"
      ? { attempts: job.attempts + 1 }
      : action === "defer"
        ? { claimed_until: new Date(Date.now() + LIFETIME_MEMORY_INDEX_DEFER_MS).toISOString() }
        : { claimed_until: null };
  const updated = table
    .update(patch)
    .eq("clerk_user_id", job.clerkUserId)
    .eq("source_kind", job.sourceKind)
    .eq("source_id", job.sourceId);
  await (job.claimedUntil ? updated.eq("claimed_until", job.claimedUntil) : updated);
}

export function memberMemoryUpsertDisposition(
  data: string | null
): "indexed" | "skipped" | "blocked" | "failed" {
  if (data === "blocked") return "blocked";
  if (data === "not_eligible" || data === "excluded" || data === "missing" || data === "conflict") {
    return "skipped";
  }
  return data === "indexed" ? "indexed" : "failed";
}

export async function enqueueMemberMemoryIndex(
  clerkUserId: string,
  sourceId: string,
  occurredAt?: string | null,
  /** Test-only cutoff. Production callers omit this and keep the null floor. */
  notBefore?: string | null,
  sourceKind: "inbound" | "outbound" = "inbound"
): Promise<boolean> {
  const clerk = clerkUserId.trim();
  const id = sourceId.trim();
  if (!clerk || !id) return false;
  const floor = notBefore === undefined ? LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE : notBefore;
  if (!floor) return false;
  const occurred = occurredAt?.trim() || "";
  if (!occurred || Number.isNaN(Date.parse(occurred)) || Date.parse(occurred) < Date.parse(floor)) {
    return false;
  }
  try {
    const inserted = await supabaseServer.rpc("v2_enqueue_member_memory_index", {
      p_clerk_user_id: clerk,
      p_source_id: id,
      p_not_before: floor,
      p_source_kind: sourceKind,
    });
    return !inserted.error && inserted.data === "enqueued";
  } catch {
    return false;
  }
}

export async function processMemberMemoryIndexQueue(
  limit: number,
  /** Test-only cutoff. Production callers omit this and keep the null floor. */
  notBefore?: string | null,
  /** Worker deadline. Omitted only by tests. Indexing stops before this instant. */
  deadlineMs?: number
): Promise<MemberMemoryIndexBatchResult> {
  const cutoff = notBefore === undefined ? LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE : notBefore;
  if (!cutoff) return emptyIndexResult();
  const remainingMs = deadlineMs == null ? Number.POSITIVE_INFINITY : deadlineMs - Date.now();
  const budget = deadlineMs == null ? LIFETIME_MEMORY_INDEX_BATCH : indexClaimLimitForRemainingMs(remainingMs);
  const cap = Math.max(0, Math.min(limit, budget));
  if (cap === 0) return emptyIndexResult();
  const result = emptyIndexResult();
  try {
    const claimed = await supabaseServer.rpc("v2_claim_member_memory_index", {
      p_limit: cap,
      p_lease_seconds: 120,
    });
    const data = claimed.data;
    const error = claimed.error;
    if (error || !Array.isArray(data)) return result;
    const jobs: ClaimedMemoryJob[] = [];
    for (const row of data as Array<Record<string, unknown>>) {
      const clerkUserId = typeof row.clerk_user_id === "string" ? row.clerk_user_id : "";
      const sourceId = typeof row.source_id === "string" ? row.source_id : "";
      if (!clerkUserId || !sourceId) continue;
      jobs.push({
        clerkUserId,
        sourceId,
        sourceKind: row.source_kind === "outbound" ? "outbound" : "inbound",
        eligibility: typeof row.eligibility === "string" ? row.eligibility : "incremental",
        attempts: typeof row.attempts === "number" ? row.attempts : 0,
        claimedUntil: leaseStamp(row.claimed_until),
      });
    }
    const outOfTime = () =>
      indexingPastDeadline(deadlineMs, LIFETIME_MEMORY_EMBED_TIMEOUT_MS + LIFETIME_MEMORY_INDEX_RESERVE_MS);
    const prepared: PreparedMemoryIndex[] = [];
    for (const job of jobs) {
      if (outOfTime()) {
        await settleClaimedJob(job, "release");
        result.processed += 1;
        continue;
      }
      prepared.push(await prepareMemoryIndex(job, cutoff));
    }
    const embeddable: Array<Extract<PreparedMemoryIndex, { kind: "embed" }>> = [];
    for (const item of prepared) {
      if (item.kind === "done") {
        await finishPrepared(item.job, item.disposition, result);
        continue;
      }
      embeddable.push(item);
    }
    if (embeddable.length === 0 || outOfTime()) {
      for (const item of embeddable) {
        await settleClaimedJob(item.job, "release");
        result.processed += 1;
      }
      logIndexBatch(result, deadlineMs);
      return result;
    }
    const sending: typeof embeddable = [];
    const deletionByClerk = new Map<string, "clear" | "blocked" | "unknown">();
    for (const item of embeddable) {
      if (outOfTime()) {
        await settleClaimedJob(item.job, "release");
        result.processed += 1;
        continue;
      }
      let deletion = deletionByClerk.get(item.job.clerkUserId);
      if (!deletion) {
        deletion = await establishAccountDeletion(item.job.clerkUserId);
        deletionByClerk.set(item.job.clerkUserId, deletion);
      }
      if (deletion !== "clear") {
        await finishPrepared(item.job, deletion === "blocked" ? "blocked" : "failed", result);
        continue;
      }
      const named = await exactSourceExcludedNow(item.job);
      if (named == null) {
        await finishPrepared(item.job, "failed", result);
        continue;
      }
      if (named) {
        const stored = await storeIndexedSource({
          job: item.job,
          occurredAt: item.occurredAt,
          contentHash: item.contentHash,
          preparedText: item.embedInput,
          status: "excluded",
          embedding: new Array(1536).fill(0),
          notBefore: cutoff,
        });
        await finishPrepared(item.job, stored, result);
        continue;
      }
      const current = await authoritativeIndexText(item.job);
      if (!current || current.contentHash !== item.contentHash) {
        await finishPrepared(item.job, "failed", result);
        continue;
      }
      sending.push(item);
    }
    if (sending.length === 0 || outOfTime()) {
      for (const item of sending) {
        await settleClaimedJob(item.job, "release");
        result.processed += 1;
      }
      logIndexBatch(result, deadlineMs);
      return result;
    }
    const started = Date.now();
    const remaining = deadlineMs == null ? LIFETIME_MEMORY_EMBED_TIMEOUT_MS : deadlineMs - Date.now() - LIFETIME_MEMORY_INDEX_RESERVE_MS;
    const signal = AbortSignal.timeout(Math.max(1, Math.min(LIFETIME_MEMORY_EMBED_TIMEOUT_MS, remaining)));
    const embedded = await embedTexts(
      sending.map((item) => item.embedInput),
      signal
    );
    result.embedRequests = 1;
    result.embedLatencyMs = Date.now() - started;
    const vectors = embedded.vectors;
    if (embedded.failure || !vectors || vectors.length !== sending.length) {
      for (const item of sending) await finishPrepared(item.job, "failed", result);
      logIndexBatch(result, deadlineMs);
      return result;
    }
    const deletionAfter = new Map<string, "clear" | "blocked" | "unknown">();
    let persistStopped = false;
    for (let index = 0; index < sending.length; index += 1) {
      const item = sending[index];
      const vector = vectors[index];
      if (!item) continue;
      if (persistStopped || indexingPastDeadline(deadlineMs, LIFETIME_MEMORY_INDEX_RESERVE_MS)) {
        persistStopped = true;
        await settleClaimedJob(item.job, "release");
        result.processed += 1;
        continue;
      }
      if (!vector || vector.length !== 1536) {
        await finishPrepared(item.job, "failed", result);
        continue;
      }
      let deletion = deletionAfter.get(item.job.clerkUserId);
      if (!deletion) {
        deletion = await establishAccountDeletion(item.job.clerkUserId);
        deletionAfter.set(item.job.clerkUserId, deletion);
      }
      if (deletion !== "clear") {
        await finishPrepared(item.job, deletion === "blocked" ? "blocked" : "failed", result);
        continue;
      }
      const named = await exactSourceExcludedNow(item.job);
      if (named == null) {
        await finishPrepared(item.job, "failed", result);
        continue;
      }
      const current = await authoritativeIndexText(item.job);
      if (!current || current.contentHash !== item.contentHash) {
        await finishPrepared(item.job, "failed", result);
        continue;
      }
      const storedHash = await storedEmbeddingHash(item.job);
      if (storedHash === "error") {
        await finishPrepared(item.job, "failed", result);
        continue;
      }
      if (storedHash?.status === "excluded") {
        await finishPrepared(item.job, "skipped", result);
        continue;
      }
      if (storedHash?.status === "active" && storedHash.contentHash === current.contentHash) {
        await finishPrepared(item.job, "indexed", result);
        continue;
      }
      const stored = await storeIndexedSource({
        job: item.job,
        occurredAt: current.occurredAt,
        contentHash: item.contentHash,
        preparedText: item.embedInput,
        status: named ? "excluded" : "active",
        embedding: named ? new Array(1536).fill(0) : vector,
        notBefore: cutoff,
      });
      await finishPrepared(item.job, stored, result);
    }
    logIndexBatch(result, deadlineMs);
    return result;
  } catch {
    return result;
  }
}

async function finishPrepared(
  job: ClaimedMemoryJob,
  disposition: IndexDisposition,
  result: MemberMemoryIndexBatchResult
): Promise<void> {
  if (disposition === "deferred") await settleClaimedJob(job, "defer");
  else if (disposition === "failed") await settleClaimedJob(job, "retry");
  else await settleClaimedJob(job, "complete");
  result.processed += 1;
  if (disposition === "indexed") result.indexed += 1;
  else if (disposition === "skipped") result.skipped += 1;
  else if (disposition === "blocked") result.blocked += 1;
  else if (disposition === "deferred") result.deferred += 1;
  else result.failed += 1;
}

function logIndexBatch(result: MemberMemoryIndexBatchResult, deadlineMs?: number): void {
  console.info("[lifetime-memory-index]", {
    claimed: result.processed,
    indexed: result.indexed,
    skipped: result.skipped,
    blocked: result.blocked,
    deferred: result.deferred,
    failed: result.failed,
    embed_requests: result.embedRequests,
    embed_latency_ms: result.embedLatencyMs,
    remaining_ms: deadlineMs == null ? null : Math.max(0, deadlineMs - Date.now()),
  });
}

/** Spare worker time. Does not claim a job or send message text. */
export function logIndexingSpareTime(deadlineMs: number): number {
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  const indexBudget = indexClaimLimitForRemainingMs(remainingMs);
  console.info("[lifetime-memory-index]", {
    indexing_enabled: LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE != null,
    remaining_ms: remainingMs,
    index_budget: indexBudget,
    claimed: 0,
    embed_requests: 0,
  });
  return indexBudget;
}

function indexingPastDeadline(deadlineMs: number | undefined, minimumRemainingMs: number): boolean {
  return deadlineMs != null && deadlineMs - Date.now() < minimumRemainingMs;
}

/**
 * Idempotent historical backfill. Not called by a cron.
 * Do not run this against production until Stage 9 verification asks for it.
 */
export async function backfillMemberLifetimeMemory(args: {
  limit: number;
  clerkUserId?: string;
  afterReceivedAt?: string | null;
  afterMessageSid?: string | null;
  afterSourceKind?: "inbound" | "outbound" | null;
  /** Global continuation only. Per-member pages ignore it and keep the three-part cursor. */
  afterClerkUserId?: string | null;
  /** Required. Historical rows are indexed only after that member's boundary review is confirmed. */
  historicalReviewConfirmed?: boolean;
}): Promise<{
  enqueued: number;
  processed: number;
  nextReceivedAt: string | null;
  nextMessageSid: string | null;
  nextSourceKind: "inbound" | "outbound" | null;
  done: boolean;
}> {
  const cap = Math.max(0, Math.min(args.limit, 50));
  const empty = {
    enqueued: 0,
    processed: 0,
    nextReceivedAt: null,
    nextMessageSid: null,
    nextSourceKind: null,
    done: true,
  };
  const clerk = args.clerkUserId?.trim() || "";
  if (cap === 0 || !clerk || args.historicalReviewConfirmed !== true) return { ...empty, done: false };
  const review = await supabaseServer
    .from("v2_member_memory_review")
    .select("status, confirmed_at")
    .eq("clerk_user_id", clerk)
    .maybeSingle();
  if (
    review.error ||
    review.data?.status !== "confirmed" ||
    typeof review.data.confirmed_at !== "string" ||
    !review.data.confirmed_at
  ) {
    return { ...empty, done: false };
  }
  const page = await supabaseServer.rpc("v2_member_memory_backfill_page", {
    p_clerk_user_id: clerk,
    p_after: args.afterReceivedAt ?? null,
    p_after_sid: args.afterMessageSid ?? null,
    p_limit: cap,
    p_not_before: null,
    p_source_kinds: "both",
    p_after_kind: args.afterSourceKind ?? "inbound",
    p_after_clerk: args.afterClerkUserId ?? null,
  });
  if (page.error || !Array.isArray(page.data)) return { ...empty, done: false };
  let enqueued = 0;
  let nextReceivedAt: string | null = null;
  let nextMessageSid: string | null = null;
  let nextSourceKind: "inbound" | "outbound" | null = null;
  for (const row of page.data as Array<Record<string, unknown>>) {
    const rowClerk = typeof row.clerk_user_id === "string" ? row.clerk_user_id : "";
    const sid = typeof row.message_sid === "string" ? row.message_sid : "";
    const at = typeof row.received_at === "string" ? row.received_at : "";
    const kind = row.source_kind === "outbound" ? "outbound" : "inbound";
    if (!rowClerk || !sid) continue;
    nextReceivedAt = at || nextReceivedAt;
    nextMessageSid = sid;
    nextSourceKind = kind;
    const inserted = await supabaseServer.rpc("v2_enqueue_reviewed_member_memory_index", {
      p_clerk_user_id: rowClerk,
      p_source_id: sid,
      p_source_kind: kind,
    });
    if (!inserted.error && inserted.data === "enqueued") enqueued += 1;
  }
  const processed = await processMemberMemoryIndexQueue(Math.min(enqueued, LIFETIME_MEMORY_INDEX_BATCH));
  return {
    enqueued,
    processed: processed.processed,
    nextReceivedAt,
    nextMessageSid,
    nextSourceKind,
    done: page.data.length === 0,
  };
}

/**
 * Enqueue accepted messages missing an index row. Does not embed them.
 * The indexing floor is the lower bound. A message after that instant stays eligible
 * even when it has waited longer than 21 days. Messages before the floor stay on reviewed history.
 * One failed row does not stop the rest of the page. The pass stops at the cleanup reserve.
 */
export async function reconcileMissingMemberMemoryIndex(
  limit: number,
  /** Test-only cutoff. Production callers omit this and keep the null floor. */
  notBefore?: string | null,
  deadlineMs?: number
): Promise<{ enqueued: number }> {
  const floor = notBefore === undefined ? LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE : notBefore;
  const cap = Math.max(0, Math.min(limit, LIFETIME_MEMORY_INDEX_BATCH));
  if (cap === 0 || !floor) return { enqueued: 0 };
  let enqueued = 0;
  let after: string | null = null;
  let afterSid: string | null = null;
  let afterKind: "inbound" | "outbound" = "inbound";
  let afterClerk: string | null = null;
  try {
    for (let pageNumber = 0; pageNumber < 3 && enqueued < cap; pageNumber += 1) {
      if (indexingPastDeadline(deadlineMs, LIFETIME_MEMORY_INDEX_RESERVE_MS)) break;
      const pageLimit = cap - enqueued;
      const page: { data: unknown; error: { message?: string } | null } = await supabaseServer.rpc(
        "v2_member_memory_backfill_page",
        {
        p_clerk_user_id: null,
        p_after: after,
        p_after_sid: afterSid,
        p_limit: pageLimit,
        p_not_before: floor,
        p_source_kinds: "both",
        p_after_kind: afterKind,
        p_after_clerk: afterClerk,
      });
      if (page.error || !Array.isArray(page.data) || page.data.length === 0) break;
      for (const row of page.data as Array<Record<string, unknown>>) {
        if (indexingPastDeadline(deadlineMs, LIFETIME_MEMORY_INDEX_RESERVE_MS)) break;
        const clerk = typeof row.clerk_user_id === "string" ? row.clerk_user_id : "";
        const sid = typeof row.message_sid === "string" ? row.message_sid : "";
        const kind = row.source_kind === "outbound" ? "outbound" : "inbound";
        const received = typeof row.received_at === "string" ? row.received_at : null;
        if (clerk && sid && received) {
          after = received;
          afterSid = sid;
          afterKind = kind;
          afterClerk = clerk;
          if (await enqueueMemberMemoryIndex(clerk, sid, received, floor, kind)) enqueued += 1;
        }
      }
      if (!Array.isArray(page.data) || page.data.length < pageLimit) break;
    }
  } catch {
    return { enqueued };
  }
  return { enqueued };
}

/**
 * What may be stored on the accepted send. Writer evidence is not copied onto a Tyler edit.
 * A missing writer field stays unknown. An empty machine list is recorded as none.
 */
export function acceptedSendLifetimeEvidencePatch(args: {
  editedByTyler: boolean;
  bodySource: string | null;
  writerEvidenceIds: unknown;
}): Record<string, unknown> | null {
  if (args.editedByTyler || args.bodySource === "tyler_edit") {
    return { lifetime_evidence_association: "tyler_edit" };
  }
  if (args.bodySource !== "machine" || !Array.isArray(args.writerEvidenceIds)) return null;
  const ids = args.writerEvidenceIds
    .filter((id): id is string => typeof id === "string" && id.includes(":"))
    .slice(0, LIFETIME_MEMORY_MAX_EPISODES);
  if (args.writerEvidenceIds.length > 0 && ids.length === 0) return null;
  if (ids.length === 0) {
    return { lifetime_evidence_association: "recorded_none", lifetime_evidence_ids: [] };
  }
  return { lifetime_evidence_association: "recorded_reference", lifetime_evidence_ids: ids };
}

export function allowedLifetimeEvidenceIds(args: {
  episodes: LifetimeMemoryEpisode[] | undefined;
  threadSourceIds: string[];
}): string[] {
  const ids = new Set<string>();
  for (const id of args.threadSourceIds) if (id.trim()) ids.add(id.trim());
  for (const episode of args.episodes ?? []) {
    ids.add(episode.evidence_id);
    for (const turn of episode.turns) ids.add(turn.source_id);
    for (const later of episode.later_member_statements) ids.add(later.evidence_id);
  }
  return [...ids];
}

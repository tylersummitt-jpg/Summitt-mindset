/**
 * Authoritative lifetime exclusions.
 * A failed or incomplete read is not an empty restriction list.
 * Historical conversation, source-linked evidence, answered links, and future
 * context stay out of coaching until the list is confirmed. A verified empty
 * list keeps them. The current incoming message stays available.
 */

import { supabaseServer } from "@/lib/supabase-server";

export type StoredSubjectRestriction = {
  subject_id: string;
  text: string;
  restriction: "do_not_discuss" | "do_not_remember";
};

export type LifetimeSourceExclusions =
  | {
      status: "ready";
      withhold: boolean;
      inboundIds: Set<string>;
      outboundIds: Set<string>;
      subjects: StoredSubjectRestriction[];
    }
  | { status: "unavailable" };

export function parseStoredSubjectRestrictions(value: unknown): StoredSubjectRestriction[] | null {
  if (!Array.isArray(value)) return null;
  const subjects: StoredSubjectRestriction[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.subject_id !== "string" || typeof row.text !== "string") return null;
    if (row.restriction !== "do_not_discuss" && row.restriction !== "do_not_remember") return null;
    const subject_id = row.subject_id.trim();
    const text = row.text.trim();
    if (!subject_id || !text) return null;
    subjects.push({ subject_id, text, restriction: row.restriction });
  }
  return subjects;
}

function missingRelation(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const message = (error.message ?? "").toLowerCase();
  return error.code === "42P01" || error.code === "PGRST205" || message.includes("does not exist");
}

export function parseLifetimeEvidenceSource(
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

export function lifetimeSourceBlocked(
  exclusions: LifetimeSourceExclusions,
  sourceKind: "inbound" | "outbound",
  sourceId: string
): boolean {
  if (exclusions.status !== "ready") return false;
  const id = sourceId.trim();
  if (!id) return false;
  return sourceKind === "inbound" ? exclusions.inboundIds.has(id) : exclusions.outboundIds.has(id);
}

/** True when this draft recorded a source that is now excluded. */
export function draftRecordsRestrictedSource(args: {
  metadata: Record<string, unknown> | null;
  exclusions: LifetimeSourceExclusions;
}): boolean {
  if (args.exclusions.status !== "ready") return false;
  const ids = recordedDraftSourceIds(args.metadata);
  for (const id of ids) {
    const parsed = parseLifetimeEvidenceSource(id);
    if (parsed) {
      if (lifetimeSourceBlocked(args.exclusions, parsed.sourceKind, parsed.sourceId)) return true;
      continue;
    }
    if (args.exclusions.inboundIds.has(id) || args.exclusions.outboundIds.has(id)) return true;
  }
  return false;
}

function pushId(into: Set<string>, value: unknown): void {
  if (typeof value !== "string") return;
  const id = value.trim();
  if (id) into.add(id);
}

function collectEvidenceIds(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") pushId(into, item);
      else if (item && typeof item === "object") {
        pushId(into, (item as { evidence_id?: unknown }).evidence_id);
        pushId(into, (item as { source_id?: unknown }).source_id);
      }
    }
    return;
  }
  if (value && typeof value === "object") {
    collectEvidenceIds((value as { lifetime_evidence_ids?: unknown }).lifetime_evidence_ids, into);
    collectEvidenceIds((value as { episodes?: unknown }).episodes, into);
  }
}

export function recordedDraftSourceIds(metadata: Record<string, unknown> | null): string[] {
  const ids = new Set<string>();
  if (!metadata) return [];
  collectEvidenceIds(metadata.lifetime_evidence_ids_used, ids);
  collectEvidenceIds(metadata.lifetime_memory_for_writer, ids);
  const input = metadata.input_evidence;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    collectEvidenceIds((input as { considered_source_ids?: unknown }).considered_source_ids, ids);
    const tail = (input as { thread_tail?: unknown }).thread_tail;
    if (tail && typeof tail === "object" && !Array.isArray(tail)) {
      pushId(ids, (tail as { source_id?: unknown }).source_id);
    }
  }
  return [...ids];
}

/**
 * Reads the member-wide boundary and the exact source list.
 * Unavailable means the read failed or the tables could not be confirmed.
 */
export async function readLifetimeSourceExclusions(
  clerkUserId: string
): Promise<LifetimeSourceExclusions> {
  const clerk = clerkUserId.trim();
  if (!clerk) return { status: "unavailable" };
  try {
    const [boundary, sources] = await Promise.all([
      supabaseServer
        .from("v2_member_memory_boundary")
        .select("withhold_retrieval, subjects")
        .eq("clerk_user_id", clerk)
        .maybeSingle(),
      supabaseServer
        .from("v2_member_memory_boundary_source")
        .select("source_kind, source_id")
        .eq("clerk_user_id", clerk),
    ]);
    if (boundary.error || sources.error || missingRelation(boundary.error) || missingRelation(sources.error)) {
      return { status: "unavailable" };
    }
    if (!Array.isArray(sources.data)) return { status: "unavailable" };
    const inboundIds = new Set<string>();
    const outboundIds = new Set<string>();
    for (const row of sources.data) {
      const kind = row.source_kind === "outbound" ? "outbound" : row.source_kind === "inbound" ? "inbound" : null;
      const sourceId = typeof row.source_id === "string" ? row.source_id.trim() : "";
      if (!kind || !sourceId) continue;
      if (kind === "inbound") inboundIds.add(sourceId);
      else outboundIds.add(sourceId);
    }
    const subjects = parseStoredSubjectRestrictions(
      (boundary.data as { subjects?: unknown } | null)?.subjects ?? []
    );
    if (!subjects) return { status: "unavailable" };
    return {
      status: "ready",
      withhold: boundary.data?.withhold_retrieval === true,
      inboundIds,
      outboundIds,
      subjects,
    };
  } catch {
    return { status: "unavailable" };
  }
}

function keepSourceIdSet(ids: ReadonlySet<string> | readonly string[] | undefined): Set<string> {
  const keep = new Set<string>();
  if (!ids) return keep;
  for (const id of ids) {
    const trimmed = id.trim();
    if (trimmed) keep.add(trimmed);
  }
  return keep;
}

/** Exact ids named on this turn. A raw sid is checked as both inbound and outbound. */
export function exclusionsForNamedSources(sourceIds: readonly string[]): LifetimeSourceExclusions {
  const inboundIds = new Set<string>();
  const outboundIds = new Set<string>();
  for (const raw of sourceIds) {
    const parsed = parseLifetimeEvidenceSource(raw);
    if (parsed) {
      if (parsed.sourceKind === "inbound") inboundIds.add(parsed.sourceId);
      else outboundIds.add(parsed.sourceId);
      continue;
    }
    const id = raw.trim();
    if (!id) continue;
    inboundIds.add(id);
    outboundIds.add(id);
  }
  return { status: "ready", withhold: false, inboundIds, outboundIds, subjects: [] };
}

export function omitExcludedThreadMessages<
  T extends { sender: "coach" | "user"; source_id?: string | null },
>(
  messages: readonly T[],
  exclusions: LifetimeSourceExclusions,
  options?: { keepSourceIds?: ReadonlySet<string> | readonly string[] }
): T[] {
  const keep = keepSourceIdSet(options?.keepSourceIds);
  if (exclusions.status !== "ready") {
    if (keep.size === 0) return [];
    return messages.filter((message) => {
      const id = typeof message.source_id === "string" ? message.source_id.trim() : "";
      return id.length > 0 && keep.has(id);
    });
  }
  return messages.filter((message) => {
    const id = typeof message.source_id === "string" ? message.source_id.trim() : "";
    if (id && keep.has(id)) return true;
    if (!id) return true;
    const kind = message.sender === "coach" ? "outbound" : "inbound";
    return !lifetimeSourceBlocked(exclusions, kind, id);
  });
}

export function omitExcludedAnsweredLinks<
  T extends { inbound_message_sid: string; outbound_message_sid: string },
>(links: readonly T[], exclusions: LifetimeSourceExclusions): T[] {
  if (exclusions.status !== "ready") return [];
  return links.filter(
    (link) =>
      !lifetimeSourceBlocked(exclusions, "inbound", link.inbound_message_sid) &&
      !lifetimeSourceBlocked(exclusions, "outbound", link.outbound_message_sid)
  );
}

export function omitExcludedInboundSourceRows<T extends { source_message_sid?: string | null }>(
  rows: readonly T[],
  exclusions: LifetimeSourceExclusions
): T[] {
  if (exclusions.status !== "ready") {
    return rows.filter((row) => {
      const id = typeof row.source_message_sid === "string" ? row.source_message_sid.trim() : "";
      return id.length === 0;
    });
  }
  return rows.filter((row) => {
    const id = typeof row.source_message_sid === "string" ? row.source_message_sid.trim() : "";
    if (!id) return true;
    return !lifetimeSourceBlocked(exclusions, "inbound", id);
  });
}

/**
 * Removes exact sources named on this turn from the writer packet.
 * The current message sid stays. A durable quote is removed only when its text
 * is the exact body of a removed source. Wins and other accomplishment rows stay.
 */
export function withoutNamedExactSources<
  M extends { sender: "coach" | "user"; source_id?: string | null; body: string },
  H extends { source: string; evidence: string; user_quote?: string },
>(args: {
  messages: readonly M[];
  historicalEvidence: readonly H[];
  episodes?: readonly { evidence_id: string; turns: readonly { body: string }[] }[];
  sourceIds: readonly string[];
  keepSourceIds: readonly string[];
}): { messages: M[]; historicalEvidence: H[] } {
  const exclusions = exclusionsForNamedSources(args.sourceIds);
  const messages = omitExcludedThreadMessages(args.messages, exclusions, {
    keepSourceIds: args.keepSourceIds,
  });
  const kept = new Set<M>(messages);
  const removedBodies = new Set<string>();
  for (const message of args.messages) {
    if (kept.has(message)) continue;
    const body = message.body.trim();
    if (body) removedBodies.add(body);
  }
  for (const episode of args.episodes ?? []) {
    const parsed = parseLifetimeEvidenceSource(episode.evidence_id);
    if (!parsed || !lifetimeSourceBlocked(exclusions, parsed.sourceKind, parsed.sourceId)) continue;
    for (const turn of episode.turns) {
      const body = turn.body.trim();
      if (body) removedBodies.add(body);
    }
  }
  const historicalEvidence = args.historicalEvidence.filter((item) => {
    if (item.source !== "user_message") return true;
    const quote = item.user_quote?.trim() ?? "";
    const evidence = item.evidence.trim();
    if (quote && removedBodies.has(quote)) return false;
    if (evidence && removedBodies.has(evidence)) return false;
    return true;
  });
  return { messages, historicalEvidence };
}

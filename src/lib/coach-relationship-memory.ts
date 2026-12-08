/**
 * Coach Relationship Memory (F) — item types, renderer, fail-soft parse,
 * mechanical validator, writer use law.
 * Sol owns English meaning. Code owns type/length/IDs/bounds only.
 * Server load lives in coach-relationship-memory-load.ts so parsers/prompts
 * can import this module without a Supabase client.
 */

export const COACH_RELATIONSHIP_MEMORY_MAX_ITEM_CHARS = 400 as const;
export const COACH_RELATIONSHIP_MEMORY_MAX_ITEMS = 40 as const;
export const COACH_RELATIONSHIP_MEMORY_MAX_TOTAL_CHARS = 4000 as const;
export const COACH_RELATIONSHIP_MEMORY_MAX_OPS = 6 as const;

/** @deprecated Blob-era alias. Use COACH_RELATIONSHIP_MEMORY_MAX_TOTAL_CHARS. */
export const COACH_RELATIONSHIP_MEMORY_MAX_CHARS =
  COACH_RELATIONSHIP_MEMORY_MAX_TOTAL_CHARS;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CoachRelationshipMemoryItem = {
  memory_id: string;
  text: string;
  /** When this standing fact was last confirmed. Absent on older in-memory fixtures. */
  updated_at?: string | null;
};

export type CoachRelationshipMemoryUpdate = {
  memory_id: string;
  text: string;
};

export type CoachRelationshipMemorySnapshot = {
  items: CoachRelationshipMemoryItem[];
  rendered: string | null;
};

export type CoachRelationshipMemoryChanges = {
  add: string[];
  /** Explicit corrections of an existing item. Absent on briefs stored before updates. */
  update?: CoachRelationshipMemoryUpdate[];
  delete: string[];
};

export type CoachRelationshipMemoryReceipt =
  | "none"
  | "applied_addition"
  | "applied_correction"
  | "applied_removal"
  | "validation_rejected"
  | "failed"
  | "applied_unverified"
  | "ambiguous";

export function relationshipMemoryUpdates(
  changes: CoachRelationshipMemoryChanges | null | undefined
): CoachRelationshipMemoryUpdate[] {
  return changes?.update ?? [];
}

/** Counts from a successful mutation. A replacement is a correction. */
export function relationshipMemoryReceiptFromCounts(args: {
  addCount: number;
  updateCount: number;
  deleteCount: number;
}): CoachRelationshipMemoryReceipt {
  if (args.updateCount > 0 || (args.addCount > 0 && args.deleteCount > 0)) {
    return "applied_correction";
  }
  if (args.deleteCount > 0) return "applied_removal";
  if (args.addCount > 0) return "applied_addition";
  return "none";
}

export const EMPTY_COACH_RELATIONSHIP_MEMORY_SNAPSHOT: CoachRelationshipMemorySnapshot =
  {
    items: [],
    rendered: null,
  };

export const COACH_RELATIONSHIP_MEMORY_WRITER_USE_LAW = `COACH RELATIONSHIP MEMORY
coach_relationship_memory is background relationship context, not content you are required to mention.

CURRENT TURN FIRST.
Newest explicit user truth outranks old memory.
Direct user questions, urgent or live issues, grief or crisis, Goal Change, a clear accountability miss, an important open loop, current action, support or product questions, and newest explicit user truth outrank relationship memory.

Use relationship memory only when it naturally improves the next coaching move.
Most good uses should be silent personalization: better judgment, better relevance, better question choice, better continuity.

AVAILABLE DOES NOT MEAN MENTION.
Never recite memory to prove Coach remembers.
Never force a person's name, a family reference, a callback, or a historical detail into an unrelated message.

F alone does NOT prove repetition or a pattern.
F alone cannot justify "lately", "you keep", "you always", or "this is becoming a pattern".
Pattern claims require repeated evidence visible in current context.

FACT PRECEDENCE
The current member message is the newest explicit statement.
coach_relationship_memory is the confirmed standing coaching facts. coach_relationship_memory_facts lists each fact with updated_at, the time that fact was confirmed.
personal_context is the account profile. A text does not change it. A confirmed standing fact can supersede a stale profile value for coaching. A newer explicit statement in the current message outranks both the standing fact and the profile. An older quotation, thread line, or lifetime episode does not prove a newer correction wrong.
Do not treat an older standing fact as a permanent override of a newer explicit correction. There is no per-field profile edit time in this packet.

coach_relationship_memory_receipt is the only authority for whether this turn saved a fact.
none: nothing changed. Do not say it was saved.
applied_addition, applied_correction, or applied_removal: the standing memory in this packet was reloaded after the write. You may acknowledge that save or correction.
applied_unverified: the database accepted the change, but the saved wording could not be reloaded. coach_relationship_memory is empty because the earlier copy is stale. Do not invent the saved wording. Do not say you verified it. The current message remains available. Continue the coaching reply.
validation_rejected or failed: the write did not succeed. Standing memory in the packet is the last confirmed copy. Do not say it was saved. Continue the coaching reply.
ambiguous: ask one useful question. Do not say it was saved.

subject_restrictions is an array of member instructions when the list was read, and null when it could not be read.
do_not_discuss: do not bring that subject up. You may answer the current message. A mention is not permission to raise it later.
do_not_remember: do not use that information for coaching.
null: do not use standing memory, profile facts, or historical optional memory to introduce a subject. Goals, identity, and the current message remain available.
Do not say records were erased. Deciding whether a sentence is about a listed subject is your judgment. The list is not a keyword filter.`;

export function isCoachRelationshipMemoryUuid(raw: string): boolean {
  return UUID_RE.test(raw);
}

/**
 * Address-format canonicalization only. Lowercases a syntactically valid UUID.
 * Does not invent IDs or rewrite any character except case.
 */
export function canonicalizeCoachRelationshipMemoryUuid(
  raw: string
): string | null {
  const trimmed = raw.trim();
  if (!isCoachRelationshipMemoryUuid(trimmed)) return null;
  return trimmed.toLowerCase();
}

/**
 * Postgres char_length equivalent for F capacity: Unicode code points,
 * not UTF-16 code units and not grapheme clusters.
 */
export function coachRelationshipMemoryCharCount(text: string): number {
  return Array.from(text).length;
}

/**
 * Mechanical item-text gate. Preserves internal newlines. Trims only ends.
 * Over-cap is rejected, never sliced.
 */
export function normalizeCoachRelationshipMemoryItemText(
  raw: unknown
): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    coachRelationshipMemoryCharCount(trimmed) >
    COACH_RELATIONSHIP_MEMORY_MAX_ITEM_CHARS
  ) {
    return null;
  }
  return trimmed;
}

export function renderCoachRelationshipMemory(
  items: readonly CoachRelationshipMemoryItem[]
): string | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const joined = items.map((item) => item.text).join("\n");
  return joined.length > 0 ? joined : null;
}

export function coachRelationshipMemoryTotalChars(
  items: readonly CoachRelationshipMemoryItem[]
): number {
  let total = 0;
  for (const item of items) total += coachRelationshipMemoryCharCount(item.text);
  return total;
}

export function isCoachRelationshipMemoryChangesNoop(
  changes: CoachRelationshipMemoryChanges | null | undefined
): boolean {
  if (changes == null) return true;
  return (
    changes.add.length === 0 &&
    relationshipMemoryUpdates(changes).length === 0 &&
    changes.delete.length === 0
  );
}

export function isCoachRelationshipMemoryChangesProposed(
  changes: CoachRelationshipMemoryChanges | null | undefined
): boolean {
  return !isCoachRelationshipMemoryChangesNoop(changes);
}

/**
 * Structural parse only. Malformed shape → null. Does not invalidate extras.
 * Length, UUID, OLD-set membership, and caps belong to the validator.
 */
export function parseCoachRelationshipMemoryChanges(
  raw: unknown
): CoachRelationshipMemoryChanges | null {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.some((k) => k !== "add" && k !== "update" && k !== "delete")) return null;
  if (!Array.isArray(o.add) || !Array.isArray(o.delete)) {
    return null;
  }
  if (o.update != null && !Array.isArray(o.update)) return null;

  const add: string[] = [];
  for (const item of o.add) {
    if (typeof item !== "string") return null;
    add.push(item);
  }

  const update: CoachRelationshipMemoryUpdate[] = [];
  if (Array.isArray(o.update)) {
    for (const item of o.update) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const row = item as Record<string, unknown>;
      if (typeof row.memory_id !== "string" || typeof row.text !== "string") return null;
      update.push({ memory_id: row.memory_id, text: row.text });
    }
  }

  const del: string[] = [];
  for (const id of o.delete) {
    if (typeof id !== "string") return null;
    del.push(id);
  }

  return { add, update, delete: del };
}

export type CoachRelationshipMemoryValidationOk = {
  ok: true;
  changes: CoachRelationshipMemoryChanges;
  resulting_item_count: number;
  resulting_total_chars: number;
};

export type CoachRelationshipMemoryValidationFail = {
  ok: false;
  reason: string;
};

export type CoachRelationshipMemoryValidation =
  | CoachRelationshipMemoryValidationOk
  | CoachRelationshipMemoryValidationFail;

/**
 * Mechanical mutation check against the exact OLD item set shown to Sol.
 * No English similarity, importance, contradiction, or eviction.
 */
export function validateCoachRelationshipMemoryChanges(
  changes: CoachRelationshipMemoryChanges,
  oldItems: readonly CoachRelationshipMemoryItem[]
): CoachRelationshipMemoryValidation {
  const updates = relationshipMemoryUpdates(changes);
  const addCount = changes.add.length;
  const updateCount = updates.length;
  const deleteCount = changes.delete.length;
  if (addCount + updateCount + deleteCount > COACH_RELATIONSHIP_MEMORY_MAX_OPS) {
    return { ok: false, reason: "op_cap" };
  }

  const oldIds = new Set<string>();
  const remaining = new Map<string, string>();
  for (const item of oldItems) {
    const id = canonicalizeCoachRelationshipMemoryUuid(item.memory_id);
    if (id == null) continue;
    oldIds.add(id);
    remaining.set(id, item.text);
  }

  const seenUpdate = new Set<string>();
  const normalizedUpdates: CoachRelationshipMemoryUpdate[] = [];
  for (const raw of updates) {
    const memoryId = canonicalizeCoachRelationshipMemoryUuid(raw.memory_id);
    if (memoryId == null) return { ok: false, reason: "invalid_id" };
    if (seenUpdate.has(memoryId)) return { ok: false, reason: "duplicate_update_id" };
    if (!oldIds.has(memoryId)) return { ok: false, reason: "id_not_in_old_set" };
    const text = normalizeCoachRelationshipMemoryItemText(raw.text);
    if (text == null) {
      return {
        ok: false,
        reason:
          typeof raw.text === "string" && raw.text.trim().length > 0
            ? "update_text_too_long"
            : "empty_update_text",
      };
    }
    seenUpdate.add(memoryId);
    normalizedUpdates.push({ memory_id: memoryId, text });
  }

  const seenDelete = new Set<string>();
  const normalizedDeletes: string[] = [];
  for (const rawId of changes.delete) {
    const memoryId = canonicalizeCoachRelationshipMemoryUuid(rawId);
    if (memoryId == null) {
      return { ok: false, reason: "invalid_id" };
    }
    if (seenDelete.has(memoryId)) {
      return { ok: false, reason: "duplicate_delete_id" };
    }
    if (!oldIds.has(memoryId)) {
      return { ok: false, reason: "id_not_in_old_set" };
    }
    if (seenUpdate.has(memoryId)) {
      return { ok: false, reason: "id_conflict" };
    }
    seenDelete.add(memoryId);
    normalizedDeletes.push(memoryId);
  }

  const normalizedAdds: string[] = [];
  for (const raw of changes.add) {
    const text = normalizeCoachRelationshipMemoryItemText(raw);
    if (text == null) {
      return {
        ok: false,
        reason:
          typeof raw === "string" && raw.trim().length > 0
            ? "add_text_too_long"
            : "empty_add_text",
      };
    }
    normalizedAdds.push(text);
  }

  for (const id of normalizedDeletes) remaining.delete(id);
  for (const update of normalizedUpdates) remaining.set(update.memory_id, update.text);

  const resultingItemCount = remaining.size + normalizedAdds.length;
  if (resultingItemCount > COACH_RELATIONSHIP_MEMORY_MAX_ITEMS) {
    return { ok: false, reason: "item_cap" };
  }

  let resultingTotalChars = 0;
  for (const text of remaining.values()) {
    resultingTotalChars += coachRelationshipMemoryCharCount(text);
  }
  for (const text of normalizedAdds) {
    resultingTotalChars += coachRelationshipMemoryCharCount(text);
  }
  if (resultingTotalChars > COACH_RELATIONSHIP_MEMORY_MAX_TOTAL_CHARS) {
    return { ok: false, reason: "char_cap" };
  }

  return {
    ok: true,
    changes: {
      add: normalizedAdds,
      update: normalizedUpdates,
      delete: normalizedDeletes,
    },
    resulting_item_count: resultingItemCount,
    resulting_total_chars: resultingTotalChars,
  };
}

import "server-only";

import {
  isImportantPeopleRelationshipType,
  type ImportantPeopleRelationshipType,
} from "@/lib/onboarding-people-summary";
import {
  ONBOARDING_PERSON_NAME_MAX,
  ONBOARDING_TEAM_NAME_MAX,
  type ImportantPersonRow,
} from "@/lib/onboarding-identity-ui";
import {
  isEditableOnboardingPeopleType,
  isPreservedOnboardingPeopleType,
  type OnboardingIdentitySaveStart,
} from "@/lib/onboarding-review-revision";
import { runSobSaveOnboardingIdentity } from "@/lib/onboarding-save-identity";
import { supabaseServer } from "@/lib/supabase-server";

export type ImportantPersonInput = {
  display_name: string;
  relationship_type: ImportantPeopleRelationshipType;
};

export type PersistIdentityInput = {
  clerkUserId: string;
  start: OnboardingIdentitySaveStart;
  preferredName: string;
  identityAnchorText: string;
  ingredientIds: string[];
  otherText: string | null;
  intakeOrigin: "user_written" | "generated" | "template";
  useMineAnyway: boolean;
  clarityScore: number | null;
  importantPeople: ImportantPersonInput[];
  responsibility: string | null;
  replaceImportantPeople: boolean;
};

export type PersistOnboardingIdentityFailureCode =
  | "stale"
  | "unsafe"
  | "account_deletion_blocked"
  | "invalid"
  | "error";

export async function persistOnboardingIdentity(
  input: PersistIdentityInput
): Promise<
  | { ok: true; versionId: string; identityAnchorText: string }
  | {
      ok: false;
      error: string;
      status?: number;
      code: PersistOnboardingIdentityFailureCode;
    }
> {
  const saved = await runSobSaveOnboardingIdentity(input);
  if (!saved.ok) {
    const status =
      saved.code === "stale" ||
      saved.code === "unsafe" ||
      saved.code === "account_deletion_blocked"
        ? 409
        : saved.code === "invalid"
          ? 400
          : 500;
    return { ok: false, error: saved.message, status, code: saved.code };
  }
  if (
    (input.start.kind === "existing" && saved.versionId !== input.start.versionId) ||
    saved.identityAnchorText !== input.identityAnchorText
  ) {
    return {
      ok: false,
      error: "We couldn’t save this step. Please try again.",
      status: 500,
      code: "error",
    };
  }
  return {
    ok: true,
    versionId: saved.versionId,
    identityAnchorText: saved.identityAnchorText,
  };
}

export function parseImportantPeopleFromBody(
  raw: unknown
): ImportantPersonInput[] {
  if (!Array.isArray(raw)) return [];
  const out: ImportantPersonInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rel = rec.relationship_type;
    if (!isImportantPeopleRelationshipType(rel)) continue;
    const name =
      typeof rec.display_name === "string" ? rec.display_name.trim() : "";
    const max =
      rel === "team_player_staff" ? ONBOARDING_TEAM_NAME_MAX : ONBOARDING_PERSON_NAME_MAX;
    if (!name || name.length > max) continue;
    out.push({ display_name: name, relationship_type: rel });
  }
  return out;
}

export function parseOnboardingImportantPeopleFromBody(
  raw: unknown
):
  | { ok: true; people: ImportantPersonInput[] }
  | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Reload My Identity and try again." };
  }
  const people: ImportantPersonInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      return { ok: false, error: "Reload My Identity and try again." };
    }
    const rec = item as Record<string, unknown>;
    const name =
      typeof rec.display_name === "string" ? rec.display_name.trim() : "";
    const rel = rec.relationship_type;
    if (!name || !isImportantPeopleRelationshipType(rel)) {
      return { ok: false, error: "Reload My Identity and try again." };
    }
    people.push({ display_name: name, relationship_type: rel });
  }
  return { ok: true, people };
}

export function onboardingPeopleLengthError(
  people: ImportantPersonInput[],
  originalPeople: Array<{ display_name: string; relationship_type: string }>
): string | null {
  const unusedOriginals = originalPeople.map((original) => ({
    display_name: original.display_name,
    relationship_type: original.relationship_type,
    used: false,
  }));
  for (const person of people) {
    const carried = unusedOriginals.find(
      (original) =>
        !original.used &&
        original.relationship_type === person.relationship_type &&
        original.display_name === person.display_name
    );
    if (carried) {
      carried.used = true;
      continue;
    }
    const max =
      person.relationship_type === "team_player_staff"
        ? ONBOARDING_TEAM_NAME_MAX
        : ONBOARDING_PERSON_NAME_MAX;
    if (person.display_name.length > max) {
      if (person.relationship_type === "team_player_staff") {
        return "Keep who you lead or serve to 120 characters.";
      }
      if (person.relationship_type === "spouse_partner") {
        return "Keep the spouse or partner name to 40 characters.";
      }
      if (person.relationship_type === "grandchild") {
        return "Keep each grandchild's name to 40 characters.";
      }
      if (person.relationship_type === "child") {
        return "Keep each child's name to 40 characters.";
      }
      return "Keep each name within the allowed length.";
    }
  }
  return null;
}

export function parseActiveOnboardingImportantPeople(
  rows: unknown
): ImportantPersonRow[] | null {
  if (!Array.isArray(rows)) return null;
  const people: ImportantPersonRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") return null;
    const rec = row as Record<string, unknown>;
    const name = typeof rec.display_name === "string" ? rec.display_name.trim() : "";
    const rel = typeof rec.relationship_type === "string" ? rec.relationship_type : "";
    if (!name || (!isEditableOnboardingPeopleType(rel) && !isPreservedOnboardingPeopleType(rel))) {
      return null;
    }
    people.push({ display_name: name, relationship_type: rel });
  }
  return people;
}

export async function loadActiveOnboardingImportantPeople(
  clerkUserId: string
): Promise<{ ok: true; people: ImportantPersonRow[] } | { ok: false }> {
  const { data: peopleRows, error: peopleError } = await supabaseServer
    .from("important_people")
    .select("display_name, relationship_type")
    .eq("clerk_user_id", clerkUserId)
    .eq("source", "onboarding")
    .eq("is_active", true)
    .is("removed_at", null);

  if (peopleError) return { ok: false };
  const people = parseActiveOnboardingImportantPeople(peopleRows);
  if (!people) return { ok: false };
  return { ok: true, people };
}

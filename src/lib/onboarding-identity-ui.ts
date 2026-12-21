import type { ImportantPeopleRelationshipType } from "@/lib/onboarding-people-summary";
import {
  isGrandparentCategoryIngredient,
  isParentCategoryIngredient,
  isSpouseCategoryIngredient,
} from "@/lib/onboarding-identity-templates";

export type ImportantPersonRow = {
  display_name: string;
  relationship_type: ImportantPeopleRelationshipType;
};

export type ImportantPeopleFieldValues = {
  kidsNames: string;
  spouseName: string;
  grandkidsNames: string;
  leadServeText: string;
};

export const WEAK_IDENTITY_PROMPT =
  "That works as a starting point. Want Coach Pat to make it stronger?";

export const WEAK_IDENTITY_SUGGESTIONS = [
  "I am becoming a disciplined, present version of myself.",
  "I am building the kind of life I can be proud of.",
  "I am choosing to become someone who keeps his word.",
] as const;

export function isGenericWeakIdentityAnchor(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return /\b(best version|best me|better person|better man|better woman)\b/.test(lower);
}

export function splitImportantPeopleNames(text: string): string[] {
  return text
    .split(/[,;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function showsKidsNamesField(selectedIngredientIds: string[]): boolean {
  return selectedIngredientIds.some(isParentCategoryIngredient);
}

export function showsSpouseNameField(selectedIngredientIds: string[]): boolean {
  return selectedIngredientIds.some(isSpouseCategoryIngredient);
}

export function showsGrandkidsNamesField(selectedIngredientIds: string[]): boolean {
  return selectedIngredientIds.some(isGrandparentCategoryIngredient);
}

export function showsLeadServeField(selectedIngredientIds: string[]): boolean {
  return selectedIngredientIds.some((id) =>
    ["coach", "leader", "teacher_mentor"].includes(id)
  );
}

export function importantPeopleFieldsFromRows(
  rows: ImportantPersonRow[]
): ImportantPeopleFieldValues {
  const kids = rows
    .filter((r) => r.relationship_type === "child")
    .map((r) => r.display_name);
  const spouse = rows.find((r) => r.relationship_type === "spouse_partner")?.display_name ?? "";
  const grandkids = rows
    .filter((r) => r.relationship_type === "grandchild")
    .map((r) => r.display_name);
  const leadServe =
    rows.find((r) => r.relationship_type === "team_player_staff")?.display_name ?? "";

  return {
    kidsNames: kids.join(", "),
    spouseName: spouse,
    grandkidsNames: grandkids.join(", "),
    leadServeText: leadServe,
  };
}

export function buildImportantPeopleFromFields(
  selectedIngredientIds: string[],
  fields: ImportantPeopleFieldValues
): ImportantPersonRow[] {
  const out: ImportantPersonRow[] = [];

  if (showsKidsNamesField(selectedIngredientIds)) {
    for (const name of splitImportantPeopleNames(fields.kidsNames)) {
      out.push({
        display_name: name.slice(0, 40),
        relationship_type: "child",
      });
    }
  }

  if (showsSpouseNameField(selectedIngredientIds)) {
    const spouse = fields.spouseName.trim().slice(0, 40);
    if (spouse) {
      out.push({ display_name: spouse, relationship_type: "spouse_partner" });
    }
  }

  if (showsGrandkidsNamesField(selectedIngredientIds)) {
    for (const name of splitImportantPeopleNames(fields.grandkidsNames)) {
      out.push({
        display_name: name.slice(0, 40),
        relationship_type: "grandchild",
      });
    }
  }

  if (showsLeadServeField(selectedIngredientIds)) {
    const lead = fields.leadServeText.trim().slice(0, 120);
    if (lead) {
      out.push({ display_name: lead, relationship_type: "team_player_staff" });
    }
  }

  return out;
}

export const ONBOARDING_PERSON_NAME_MAX = 40;
export const ONBOARDING_TEAM_NAME_MAX = 120;

export type OnboardingEditablePeopleType =
  | "spouse_partner"
  | "child"
  | "grandchild"
  | "team_player_staff";

export type OnboardingPeopleFieldKey = keyof ImportantPeopleFieldValues;

const ONBOARDING_FIELD_TYPES: Record<OnboardingPeopleFieldKey, OnboardingEditablePeopleType> = {
  kidsNames: "child",
  spouseName: "spouse_partner",
  grandkidsNames: "grandchild",
  leadServeText: "team_player_staff",
};

export function onboardingPeopleNameMax(relationshipType: string): number {
  return relationshipType === "team_player_staff"
    ? ONBOARDING_TEAM_NAME_MAX
    : ONBOARDING_PERSON_NAME_MAX;
}

export function onboardingPeopleFieldError(
  field: OnboardingPeopleFieldKey,
  kind: "length" | "ambiguous" | "empty"
): string {
  if (kind === "ambiguous") {
    if (field === "kidsNames") {
      return "These saved kids' names cannot be edited safely in this field. Keep the original names and continue.";
    }
    if (field === "spouseName") {
      return "These saved spouse or partner names cannot be edited safely in this field. Keep the original name and continue.";
    }
    if (field === "grandkidsNames") {
      return "These saved grandkids' names cannot be edited safely in this field. Keep the original names and continue.";
    }
    return "These saved team names cannot be edited safely in this field. Keep the original value and continue.";
  }
  if (kind === "empty") {
    return "Enter a name, or leave the field blank.";
  }
  if (field === "leadServeText") {
    return "Keep who you lead or serve to 120 characters.";
  }
  if (field === "spouseName") {
    return "Keep the spouse or partner name to 40 characters.";
  }
  if (field === "grandkidsNames") {
    return "Keep each grandchild's name to 40 characters.";
  }
  return "Keep each child's name to 40 characters.";
}

function rowsOfType(
  rows: ImportantPersonRow[],
  relationshipType: OnboardingEditablePeopleType
): ImportantPersonRow[] {
  return rows.filter((row) => row.relationship_type === relationshipType);
}

function namesEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((name, index) => name === sortedRight[index]);
}

export function isOnboardingPeopleGroupFaithfullyDisplayed(
  relationshipType: OnboardingEditablePeopleType,
  rows: ImportantPersonRow[]
): boolean {
  const group = rowsOfType(rows, relationshipType);
  if (relationshipType === "spouse_partner" || relationshipType === "team_player_staff") {
    return group.length <= 1;
  }
  const names = group.map((row) => row.display_name);
  if (names.some((name) => /[,;\n]/.test(name))) return false;
  const displayed = names.join(", ");
  return namesEqual(splitImportantPeopleNames(displayed), names);
}

function parseEditedOnboardingField(
  field: OnboardingPeopleFieldKey,
  value: string
): { ok: true; rows: ImportantPersonRow[] } | { ok: false; error: string } {
  const relationshipType = ONBOARDING_FIELD_TYPES[field];
  const max = onboardingPeopleNameMax(relationshipType);
  if (field === "kidsNames" || field === "grandkidsNames") {
    const names = splitImportantPeopleNames(value);
    if (value.trim() && names.length === 0) {
      return { ok: false, error: onboardingPeopleFieldError(field, "empty") };
    }
    for (const name of names) {
      if (name.length > max) {
        return { ok: false, error: onboardingPeopleFieldError(field, "length") };
      }
    }
    return {
      ok: true,
      rows: names.map((display_name) => ({ display_name, relationship_type: relationshipType })),
    };
  }

  const name = value.trim();
  if (!name) {
    return { ok: true, rows: [] };
  }
  if (name.length > max) {
    return { ok: false, error: onboardingPeopleFieldError(field, "length") };
  }
  return { ok: true, rows: [{ display_name: name, relationship_type: relationshipType }] };
}

export function buildOnboardingPeopleSaveIntent(input: {
  originalPeople: ImportantPersonRow[];
  initialFields: ImportantPeopleFieldValues;
  currentFields: ImportantPeopleFieldValues;
  visible: {
    kids: boolean;
    spouse: boolean;
    grandkids: boolean;
    team: boolean;
  };
}):
  | {
      ok: true;
      people: ImportantPersonRow[];
      editedTypes: OnboardingEditablePeopleType[];
      replaceImportantPeople: boolean;
    }
  | { ok: false; field: OnboardingPeopleFieldKey; error: string; ambiguous: boolean } {
  const visibleByField: Record<OnboardingPeopleFieldKey, boolean> = {
    kidsNames: input.visible.kids,
    spouseName: input.visible.spouse,
    grandkidsNames: input.visible.grandkids,
    leadServeText: input.visible.team,
  };
  const editedTypes: OnboardingEditablePeopleType[] = [];
  const nextEditable: ImportantPersonRow[] = [];

  for (const field of Object.keys(ONBOARDING_FIELD_TYPES) as OnboardingPeopleFieldKey[]) {
    const relationshipType = ONBOARDING_FIELD_TYPES[field];
    const originalGroup = rowsOfType(input.originalPeople, relationshipType);
    const visible = visibleByField[field];
    const unchangedDisplay = input.currentFields[field] === input.initialFields[field];

    if (!visible || unchangedDisplay) {
      nextEditable.push(...originalGroup);
      continue;
    }

    if (!isOnboardingPeopleGroupFaithfullyDisplayed(relationshipType, input.originalPeople)) {
      return {
        ok: false,
        field,
        error: onboardingPeopleFieldError(field, "ambiguous"),
        ambiguous: true,
      };
    }

    const parsed = parseEditedOnboardingField(field, input.currentFields[field]);
    if (!parsed.ok) {
      return { ok: false, field, error: parsed.error, ambiguous: false };
    }

    const originalNames = originalGroup.map((row) => row.display_name);
    const nextNames = parsed.rows.map((row) => row.display_name);
    if (namesEqual(originalNames, nextNames)) {
      nextEditable.push(...originalGroup);
      continue;
    }

    editedTypes.push(relationshipType);
    nextEditable.push(...parsed.rows);
  }

  const preserved = input.originalPeople.filter(
    (row) => row.relationship_type === "family_member" || row.relationship_type === "other"
  );

  return {
    ok: true,
    people: [...nextEditable, ...preserved],
    editedTypes,
    replaceImportantPeople: editedTypes.length > 0,
  };
}

/**
 * Canonical comparison of the My Current Goal facts loaded by the page.
 * The review binding is a digest of these same member-bound facts.
 * Finish Setup can reuse the same canonical string and digest.
 */

export const ONBOARDING_SAVE_CONTRACT = "sob-onboarding-v2";
export const ONBOARDING_REVIEW_BINDING_VERSION = "sob-review-v1";

/** Exact JavaScript whitespace set used for reviewed onboarding text. U+200B is excluded. */
export const ONBOARDING_REVIEW_WHITESPACE =
  "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

export const ONBOARDING_EDITABLE_PEOPLE_TYPES = [
  "spouse_partner",
  "child",
  "grandchild",
  "team_player_staff",
] as const;

export const ONBOARDING_PRESERVED_PEOPLE_TYPES = ["family_member", "other"] as const;

export const ONBOARDING_GOAL_INTAKE_ORIGINS = [
  "user_written",
  "generated",
  "template",
  "recommended",
] as const;

export type OnboardingGoalIntakeOrigin = (typeof ONBOARDING_GOAL_INTAKE_ORIGINS)[number];

export type OnboardingApprovalState = "absent" | "null" | "present";

export type OnboardingGoalSaveStartEmpty = {
  kind: "empty";
  clerkUserId: string;
  identityVersionId: string;
  identityAnchor: string;
  identityUpdatedAt: string;
  approvalState: "absent";
};

export type OnboardingGoalSaveStartExisting = {
  kind: "existing";
  clerkUserId: string;
  commitmentId: string;
  title: string;
  behaviorStatement: string;
  selectedAreaId: string;
  selectedTemplateId: string | null;
  intakeOrigin: OnboardingGoalIntakeOrigin;
  useMineAnyway: boolean;
  identityVersionId: string;
  identityAnchor: string;
  identityUpdatedAt: string;
  approvalState: "null" | "present";
  reviewAcknowledgedAt: string | null;
  reviewBinding: string | null;
};

export type OnboardingGoalSaveStartRepair = {
  kind: "repair";
  clerkUserId: string;
  commitmentId: string;
  title: string;
  behaviorStatement: string;
  selectedAreaId: string | null;
  selectedTemplateId: string | null;
  intakeOrigin: OnboardingGoalIntakeOrigin | null;
  useMineAnyway: boolean | null;
  identityVersionId: string;
  identityAnchor: string;
  identityUpdatedAt: string;
  intakeMissing: boolean;
  coherenceMissing: boolean;
  approvalState: "absent" | "null" | "present";
  reviewAcknowledgedAt: string | null;
  reviewBinding: string | null;
};

export type OnboardingGoalSaveStart =
  | OnboardingGoalSaveStartEmpty
  | OnboardingGoalSaveStartExisting
  | OnboardingGoalSaveStartRepair;

export type OnboardingGoalRequestedFacts = {
  title: string;
  behaviorStatement: string;
  selectedAreaId: string;
  selectedTemplateId: string | null;
  intakeOrigin: OnboardingGoalIntakeOrigin;
  useMineAnyway: boolean;
};

export type OnboardingIdentityPerson = {
  display_name: string;
  relationship_type: string;
};

export type OnboardingIdentitySaveStartEmpty = {
  kind: "empty";
  clerkUserId: string;
  importantPeople: OnboardingIdentityPerson[];
};

export type OnboardingIdentitySaveStartExisting = {
  kind: "existing";
  clerkUserId: string;
  versionId: string;
  preferredName: string;
  identityAnchor: string;
  identityUpdatedAt: string;
  ingredientIds: string[];
  otherText: string | null;
  intakeOrigin: "user_written" | "generated" | "template";
  useMineAnyway: boolean;
  importantPeople: OnboardingIdentityPerson[];
  responsibility: string | null;
};

export type OnboardingIdentitySaveStart =
  | OnboardingIdentitySaveStartEmpty
  | OnboardingIdentitySaveStartExisting;

export type OnboardingReviewDisplayFacts = {
  clerkUserId: string;
  commitmentId: string;
  identityVersionId: string;
  identityAnchor: string;
  identityUpdatedAt: string;
  title: string;
  behaviorStatement: string;
  selectedAreaId: string;
  selectedTemplateId: string | null;
  intakeOrigin: OnboardingGoalIntakeOrigin;
  useMineAnyway: boolean;
  approvalState: "null" | "present";
  reviewAcknowledgedAt: string | null;
  reviewBinding: string | null;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isOnboardingGoalIntakeOrigin(
  value: unknown
): value is OnboardingGoalIntakeOrigin {
  return (
    typeof value === "string" &&
    (ONBOARDING_GOAL_INTAKE_ORIGINS as readonly string[]).includes(value)
  );
}

function isOnboardingReviewWhitespace(char: string): boolean {
  return ONBOARDING_REVIEW_WHITESPACE.includes(char);
}

export function trimOnboardingReviewText(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isOnboardingReviewWhitespace(value[start] ?? "")) start += 1;
  while (end > start && isOnboardingReviewWhitespace(value[end - 1] ?? "")) end -= 1;
  return value.slice(start, end);
}

export function normalizeOnboardingGoalText(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = trimOnboardingReviewText(value);
  let collapsed = "";
  let inWhitespace = false;
  for (const char of trimmed) {
    if (isOnboardingReviewWhitespace(char)) {
      if (!inWhitespace) collapsed += " ";
      inWhitespace = true;
    } else {
      collapsed += char;
      inWhitespace = false;
    }
  }
  return collapsed;
}

export function normalizeOnboardingTemplateId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = trimOnboardingReviewText(value);
  return trimmed.length > 0 ? trimmed : null;
}

export function isOnboardingGoalUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function normalizeOnboardingUuid(value: string): string {
  return trimOnboardingReviewText(value).toLowerCase();
}

export function preserveExactTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.length > 0 ? value : null;
}

export function isEditableOnboardingPeopleType(
  value: string
): value is (typeof ONBOARDING_EDITABLE_PEOPLE_TYPES)[number] {
  return (ONBOARDING_EDITABLE_PEOPLE_TYPES as readonly string[]).includes(value);
}

export function isPreservedOnboardingPeopleType(
  value: string
): value is (typeof ONBOARDING_PRESERVED_PEOPLE_TYPES)[number] {
  return (ONBOARDING_PRESERVED_PEOPLE_TYPES as readonly string[]).includes(value);
}

export function mergeOnboardingPeopleForSave(
  editablePeople: OnboardingIdentityPerson[],
  originalPeople: OnboardingIdentityPerson[]
): OnboardingIdentityPerson[] {
  const preserved = originalPeople.filter((person) =>
    isPreservedOnboardingPeopleType(person.relationship_type)
  );
  return [...editablePeople, ...preserved];
}

export function mergeOnboardingPeopleByEditedTypes(
  originalPeople: OnboardingIdentityPerson[],
  editedPeople: OnboardingIdentityPerson[],
  editedTypes: string[]
): OnboardingIdentityPerson[] {
  const edited = new Set(editedTypes);
  const retained = originalPeople.filter((person) => {
    if (isPreservedOnboardingPeopleType(person.relationship_type)) return true;
    return (
      isEditableOnboardingPeopleType(person.relationship_type) &&
      !edited.has(person.relationship_type)
    );
  });
  const replacements = editedPeople.filter((person) => edited.has(person.relationship_type));
  return [...replacements, ...retained];
}

export function isOnboardingSaveContract(value: unknown): boolean {
  return value === ONBOARDING_SAVE_CONTRACT;
}

function parseApprovalState(value: unknown): OnboardingApprovalState | null {
  if (value === "absent" || value === "null" || value === "present") return value;
  return null;
}

function parseNullableTimestamp(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string" && value.length > 0) return value;
  return undefined;
}

function parseRequiredTimestamp(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseClerkUserId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseNullableBinding(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  return undefined;
}

export function parseOnboardingGoalSaveStart(
  body: unknown
): { ok: true; start: OnboardingGoalSaveStart } | { ok: false } {
  if (!body || typeof body !== "object") return { ok: false };
  const raw = body as Record<string, unknown>;
  if (!isOnboardingSaveContract(raw.save_contract)) return { ok: false };

  const kind = raw.start_kind;
  const clerkUserId = parseClerkUserId(raw.expected_clerk_user_id);
  const identityVersionId =
    typeof raw.expected_identity_version_id === "string"
      ? raw.expected_identity_version_id.trim()
      : "";
  const identityAnchor = normalizeOnboardingGoalText(raw.expected_identity_anchor);
  const identityUpdatedAt = parseRequiredTimestamp(raw.expected_identity_updated_at);
  const approvalState = parseApprovalState(raw.expected_approval_state);

  if (kind === "empty") {
    if (raw.expected_commitment_id != null && raw.expected_commitment_id !== "") {
      return { ok: false };
    }
    if (
      !clerkUserId ||
      !isOnboardingGoalUuid(identityVersionId) ||
      !identityAnchor ||
      !identityUpdatedAt ||
      approvalState !== "absent"
    ) {
      return { ok: false };
    }
    if (raw.expected_review_acknowledged_at != null) return { ok: false };
    if (raw.expected_review_binding != null) return { ok: false };
    return {
      ok: true,
      start: {
        kind: "empty",
        clerkUserId,
        identityVersionId,
        identityAnchor,
        identityUpdatedAt,
        approvalState: "absent",
      },
    };
  }

  const commitmentId =
    typeof raw.expected_commitment_id === "string" ? raw.expected_commitment_id.trim() : "";
  const title = normalizeOnboardingGoalText(raw.expected_title);
  const behaviorStatement = normalizeOnboardingGoalText(raw.expected_behavior_statement);
  const acknowledgedAt = parseNullableTimestamp(raw.expected_review_acknowledged_at);
  const binding = parseNullableBinding(raw.expected_review_binding);

  if (kind === "existing") {
    const selectedAreaId =
      typeof raw.expected_selected_area_id === "string"
        ? raw.expected_selected_area_id.trim()
        : "";
    const intakeOrigin = raw.expected_intake_origin;
    if (
      !isOnboardingGoalUuid(commitmentId) ||
      !title ||
      !behaviorStatement ||
      !selectedAreaId ||
      !isOnboardingGoalIntakeOrigin(intakeOrigin) ||
      typeof raw.expected_use_mine_anyway !== "boolean" ||
      !clerkUserId ||
      !isOnboardingGoalUuid(identityVersionId) ||
      !identityAnchor ||
      !identityUpdatedAt ||
      (approvalState !== "null" && approvalState !== "present") ||
      acknowledgedAt === undefined ||
      binding === undefined
    ) {
      return { ok: false };
    }
    if (approvalState === "null" && acknowledgedAt !== null) {
      return { ok: false };
    }
    if (approvalState === "present" && acknowledgedAt === null) {
      return { ok: false };
    }
    return {
      ok: true,
      start: {
        kind: "existing",
        clerkUserId,
        commitmentId,
        title,
        behaviorStatement,
        selectedAreaId,
        selectedTemplateId: normalizeOnboardingTemplateId(raw.expected_selected_template_id),
        intakeOrigin,
        useMineAnyway: raw.expected_use_mine_anyway,
        identityVersionId,
        identityAnchor,
        identityUpdatedAt,
        approvalState,
        reviewAcknowledgedAt: acknowledgedAt,
        reviewBinding: binding,
      },
    };
  }

  if (kind !== "repair") return { ok: false };

  if (
    !clerkUserId ||
    !isOnboardingGoalUuid(commitmentId) ||
    !title ||
    !behaviorStatement ||
    !isOnboardingGoalUuid(identityVersionId) ||
    !identityAnchor ||
    !identityUpdatedAt ||
    typeof raw.expected_intake_missing !== "boolean" ||
    typeof raw.expected_coherence_missing !== "boolean" ||
    (!raw.expected_intake_missing && !raw.expected_coherence_missing) ||
    approvalState == null ||
    acknowledgedAt === undefined ||
    binding === undefined
  ) {
    return { ok: false };
  }

  const intakeMissing = raw.expected_intake_missing;
  const selectedAreaId =
    typeof raw.expected_selected_area_id === "string" &&
    raw.expected_selected_area_id.trim().length > 0
      ? raw.expected_selected_area_id.trim()
      : null;
  const intakeOrigin = isOnboardingGoalIntakeOrigin(raw.expected_intake_origin)
    ? raw.expected_intake_origin
    : null;
  const useMineAnyway =
    typeof raw.expected_use_mine_anyway === "boolean" ? raw.expected_use_mine_anyway : null;

  if (!intakeMissing) {
    if (
      !selectedAreaId ||
      !intakeOrigin ||
      useMineAnyway == null ||
      (approvalState !== "null" && approvalState !== "present")
    ) {
      return { ok: false };
    }
  } else if (approvalState !== "absent") {
    return { ok: false };
  }

  return {
    ok: true,
    start: {
      kind: "repair",
      clerkUserId,
      commitmentId,
      title,
      behaviorStatement,
      selectedAreaId,
      selectedTemplateId: normalizeOnboardingTemplateId(raw.expected_selected_template_id),
      intakeOrigin,
      useMineAnyway,
      identityVersionId,
      identityAnchor,
      identityUpdatedAt,
      intakeMissing,
      coherenceMissing: raw.expected_coherence_missing,
      approvalState,
      reviewAcknowledgedAt: acknowledgedAt,
      reviewBinding: binding,
    },
  };
}

export function onboardingGoalSaveStartPayload(
  start: OnboardingGoalSaveStart
): Record<string, unknown> {
  if (start.kind === "empty") {
    return {
      save_contract: ONBOARDING_SAVE_CONTRACT,
      start_kind: "empty",
      expected_clerk_user_id: start.clerkUserId,
      expected_commitment_id: null,
      expected_identity_version_id: start.identityVersionId,
      expected_identity_anchor: start.identityAnchor,
      expected_identity_updated_at: start.identityUpdatedAt,
      expected_approval_state: "absent",
      expected_review_acknowledged_at: null,
      expected_review_binding: null,
    };
  }

  if (start.kind === "repair") {
    return {
      save_contract: ONBOARDING_SAVE_CONTRACT,
      start_kind: "repair",
      expected_clerk_user_id: start.clerkUserId,
      expected_commitment_id: start.commitmentId,
      expected_title: start.title,
      expected_behavior_statement: start.behaviorStatement,
      expected_selected_area_id: start.selectedAreaId,
      expected_selected_template_id: start.selectedTemplateId,
      expected_intake_origin: start.intakeOrigin,
      expected_use_mine_anyway: start.useMineAnyway,
      expected_identity_version_id: start.identityVersionId,
      expected_identity_anchor: start.identityAnchor,
      expected_identity_updated_at: start.identityUpdatedAt,
      expected_intake_missing: start.intakeMissing,
      expected_coherence_missing: start.coherenceMissing,
      expected_approval_state: start.approvalState,
      expected_review_acknowledged_at: start.reviewAcknowledgedAt,
      expected_review_binding: start.reviewBinding,
    };
  }

  return {
    save_contract: ONBOARDING_SAVE_CONTRACT,
    start_kind: "existing",
    expected_clerk_user_id: start.clerkUserId,
    expected_commitment_id: start.commitmentId,
    expected_title: start.title,
    expected_behavior_statement: start.behaviorStatement,
    expected_selected_area_id: start.selectedAreaId,
    expected_selected_template_id: start.selectedTemplateId,
    expected_intake_origin: start.intakeOrigin,
    expected_use_mine_anyway: start.useMineAnyway,
    expected_identity_version_id: start.identityVersionId,
    expected_identity_anchor: start.identityAnchor,
    expected_identity_updated_at: start.identityUpdatedAt,
    expected_approval_state: start.approvalState,
    expected_review_acknowledged_at: start.reviewAcknowledgedAt,
    expected_review_binding: start.reviewBinding,
  };
}

export function onboardingGoalFactsEqual(
  left: OnboardingGoalRequestedFacts,
  right: OnboardingGoalRequestedFacts
): boolean {
  return (
    normalizeOnboardingGoalText(left.title) === normalizeOnboardingGoalText(right.title) &&
    normalizeOnboardingGoalText(left.behaviorStatement) ===
      normalizeOnboardingGoalText(right.behaviorStatement) &&
    left.selectedAreaId === right.selectedAreaId &&
    normalizeOnboardingTemplateId(left.selectedTemplateId) ===
      normalizeOnboardingTemplateId(right.selectedTemplateId) &&
    left.intakeOrigin === right.intakeOrigin &&
    left.useMineAnyway === right.useMineAnyway
  );
}

export function buildOnboardingReviewBindingCanonical(input: {
  clerkUserId: string;
  identityVersionId: string;
  identityAnchor: string;
  commitmentId: string;
  title: string;
  behaviorStatement: string;
  selectedAreaId: string;
  selectedTemplateId: string | null;
  intakeOrigin: string;
  useMineAnyway: boolean;
}): string | null {
  const clerkUserId = input.clerkUserId.trim();
  const identityVersionId = isOnboardingGoalUuid(input.identityVersionId)
    ? normalizeOnboardingUuid(input.identityVersionId)
    : "";
  const commitmentId = isOnboardingGoalUuid(input.commitmentId)
    ? normalizeOnboardingUuid(input.commitmentId)
    : "";
  const identityAnchor = normalizeOnboardingGoalText(input.identityAnchor);
  const title = normalizeOnboardingGoalText(input.title);
  const behaviorStatement = normalizeOnboardingGoalText(input.behaviorStatement);
  const selectedAreaId = input.selectedAreaId.trim();
  const selectedTemplateId = normalizeOnboardingTemplateId(input.selectedTemplateId) ?? "";
  const intakeOrigin = input.intakeOrigin.trim();
  if (
    !clerkUserId ||
    !identityVersionId ||
    !commitmentId ||
    !identityAnchor ||
    !title ||
    !behaviorStatement ||
    !selectedAreaId ||
    !intakeOrigin
  ) {
    return null;
  }

  return [
    ONBOARDING_REVIEW_BINDING_VERSION,
    `clerk_user_id=${clerkUserId}`,
    `identity_version_id=${identityVersionId}`,
    `identity_anchor=${identityAnchor}`,
    `commitment_id=${commitmentId}`,
    `title=${title}`,
    `behavior=${behaviorStatement}`,
    `area=${selectedAreaId}`,
    `template=${selectedTemplateId}`,
    `origin=${intakeOrigin}`,
    `use_mine_anyway=${input.useMineAnyway ? "true" : "false"}`,
  ].join("\n");
}

function parseIdentityOrigin(
  value: unknown
): "user_written" | "generated" | "template" | null {
  if (value === "user_written" || value === "generated" || value === "template") {
    return value;
  }
  return null;
}

function parseIdentityPeople(value: unknown): OnboardingIdentityPerson[] | null {
  if (!Array.isArray(value)) return null;
  const out: OnboardingIdentityPerson[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.display_name === "string" ? rec.display_name.trim() : "";
    const rel = typeof rec.relationship_type === "string" ? rec.relationship_type : "";
    if (!name || !rel) return null;
    out.push({ display_name: name, relationship_type: rel });
  }
  return out;
}

export function parseEditedImportantPeopleTypes(
  value: unknown
): { ok: true; types: string[] } | { ok: false } {
  if (!Array.isArray(value)) return { ok: false };
  const types: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isEditableOnboardingPeopleType(item)) {
      return { ok: false };
    }
    if (types.includes(item)) return { ok: false };
    types.push(item);
  }
  return { ok: true, types };
}

function peopleOfType(
  people: OnboardingIdentityPerson[],
  relationshipType: string
): OnboardingIdentityPerson[] {
  return people.filter((person) => person.relationship_type === relationshipType);
}

function peopleGroupKey(people: OnboardingIdentityPerson[]): string {
  return people
    .map((person) => `${person.relationship_type}\u0000${person.display_name}`)
    .sort()
    .join("\u0001");
}

export function onboardingPeopleGroupsEqual(
  left: OnboardingIdentityPerson[],
  right: OnboardingIdentityPerson[]
): boolean {
  return peopleGroupKey(left) === peopleGroupKey(right);
}

export function onboardingPeopleSubmissionAgrees(input: {
  originalPeople: OnboardingIdentityPerson[];
  requestedPeople: OnboardingIdentityPerson[];
  editedTypes: string[];
  replaceImportantPeople: boolean;
}): boolean {
  if (input.replaceImportantPeople !== input.editedTypes.length > 0) {
    return false;
  }

  const originalPreserved = input.originalPeople.filter((person) =>
    isPreservedOnboardingPeopleType(person.relationship_type)
  );
  const requestedPreserved = input.requestedPeople.filter((person) =>
    isPreservedOnboardingPeopleType(person.relationship_type)
  );
  if (!onboardingPeopleGroupsEqual(originalPreserved, requestedPreserved)) {
    return false;
  }

  for (const relationshipType of ONBOARDING_EDITABLE_PEOPLE_TYPES) {
    const originalGroup = peopleOfType(input.originalPeople, relationshipType);
    const requestedGroup = peopleOfType(input.requestedPeople, relationshipType);
    const edited = input.editedTypes.includes(relationshipType);
    if (!edited && !onboardingPeopleGroupsEqual(originalGroup, requestedGroup)) {
      return false;
    }
    if (edited && onboardingPeopleGroupsEqual(originalGroup, requestedGroup)) {
      return false;
    }
  }

  for (const person of input.requestedPeople) {
    if (
      !isEditableOnboardingPeopleType(person.relationship_type) &&
      !isPreservedOnboardingPeopleType(person.relationship_type)
    ) {
      return false;
    }
  }

  return true;
}

export function parseOnboardingIdentitySaveStart(
  body: unknown
): { ok: true; start: OnboardingIdentitySaveStart } | { ok: false } {
  if (!body || typeof body !== "object") return { ok: false };
  const raw = body as Record<string, unknown>;
  if (!isOnboardingSaveContract(raw.save_contract)) return { ok: false };
  const clerkUserId = parseClerkUserId(raw.expected_clerk_user_id);
  if (!clerkUserId) return { ok: false };
  if (raw.start_kind === "empty") {
    if (raw.expected_identity_version_id != null && raw.expected_identity_version_id !== "") {
      return { ok: false };
    }
    const people = parseIdentityPeople(raw.expected_important_people);
    if (people == null) return { ok: false };
    return { ok: true, start: { kind: "empty", clerkUserId, importantPeople: people } };
  }
  if (raw.start_kind !== "existing") return { ok: false };
  const versionId =
    typeof raw.expected_identity_version_id === "string"
      ? raw.expected_identity_version_id.trim()
      : "";
  const preferredName = normalizeOnboardingGoalText(raw.expected_preferred_name);
  const identityAnchor = normalizeOnboardingGoalText(raw.expected_identity_anchor);
  const identityUpdatedAt = parseRequiredTimestamp(raw.expected_identity_updated_at);
  const intakeOrigin = parseIdentityOrigin(raw.expected_intake_origin);
  const people = parseIdentityPeople(raw.expected_important_people);
  const ingredientIds = Array.isArray(raw.expected_ingredient_ids)
    ? raw.expected_ingredient_ids.filter((id): id is string => typeof id === "string")
    : null;
  if (
    !isOnboardingGoalUuid(versionId) ||
    !preferredName ||
    !identityAnchor ||
    !identityUpdatedAt ||
    !intakeOrigin ||
    typeof raw.expected_use_mine_anyway !== "boolean" ||
    people == null ||
    ingredientIds == null
  ) {
    return { ok: false };
  }
  const otherText =
    raw.expected_other_text == null
      ? null
      : typeof raw.expected_other_text === "string"
        ? raw.expected_other_text.trim() || null
        : null;
  if (raw.expected_other_text != null && typeof raw.expected_other_text !== "string") {
    return { ok: false };
  }
  const responsibility =
    raw.expected_responsibility == null
      ? null
      : typeof raw.expected_responsibility === "string"
        ? raw.expected_responsibility.trim() || null
        : null;
  if (
    raw.expected_responsibility != null &&
    typeof raw.expected_responsibility !== "string"
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    start: {
      kind: "existing",
      clerkUserId,
      versionId,
      preferredName,
      identityAnchor,
      identityUpdatedAt,
      ingredientIds,
      otherText,
      intakeOrigin,
      useMineAnyway: raw.expected_use_mine_anyway,
      importantPeople: people,
      responsibility,
    },
  };
}

export function onboardingIdentitySaveStartPayload(
  start: OnboardingIdentitySaveStart
): Record<string, unknown> {
  if (start.kind === "empty") {
    return {
      save_contract: ONBOARDING_SAVE_CONTRACT,
      start_kind: "empty",
      expected_clerk_user_id: start.clerkUserId,
      expected_identity_version_id: null,
      expected_important_people: start.importantPeople,
    };
  }
  return {
    save_contract: ONBOARDING_SAVE_CONTRACT,
    start_kind: "existing",
    expected_clerk_user_id: start.clerkUserId,
    expected_identity_version_id: start.versionId,
    expected_preferred_name: start.preferredName,
    expected_identity_anchor: start.identityAnchor,
    expected_identity_updated_at: start.identityUpdatedAt,
    expected_ingredient_ids: start.ingredientIds,
    expected_other_text: start.otherText,
    expected_intake_origin: start.intakeOrigin,
    expected_use_mine_anyway: start.useMineAnyway,
    expected_important_people: start.importantPeople,
    expected_responsibility: start.responsibility,
  };
}

export function parseOnboardingReviewDisplayFacts(
  body: unknown
): { ok: true; facts: OnboardingReviewDisplayFacts } | { ok: false } {
  if (!body || typeof body !== "object") return { ok: false };
  const raw = body as Record<string, unknown>;
  if (!isOnboardingSaveContract(raw.save_contract)) return { ok: false };
  const clerkUserId = parseClerkUserId(raw.expected_clerk_user_id);
  const commitmentId =
    typeof raw.expected_commitment_id === "string" ? raw.expected_commitment_id.trim() : "";
  const identityVersionId =
    typeof raw.expected_identity_version_id === "string"
      ? raw.expected_identity_version_id.trim()
      : "";
  const identityAnchor = normalizeOnboardingGoalText(raw.expected_identity_anchor);
  const identityUpdatedAt = parseRequiredTimestamp(raw.expected_identity_updated_at);
  const title = normalizeOnboardingGoalText(raw.expected_title);
  const behaviorStatement = normalizeOnboardingGoalText(raw.expected_behavior_statement);
  const selectedAreaId =
    typeof raw.expected_selected_area_id === "string"
      ? raw.expected_selected_area_id.trim()
      : "";
  const intakeOrigin = raw.expected_intake_origin;
  const approvalState = parseApprovalState(raw.expected_approval_state);
  const acknowledgedAt = parseNullableTimestamp(raw.expected_review_acknowledged_at);
  const binding = parseNullableBinding(raw.expected_review_binding);
  if (
    !clerkUserId ||
    !isOnboardingGoalUuid(commitmentId) ||
    !isOnboardingGoalUuid(identityVersionId) ||
    !identityAnchor ||
    !identityUpdatedAt ||
    !title ||
    !behaviorStatement ||
    !selectedAreaId ||
    !isOnboardingGoalIntakeOrigin(intakeOrigin) ||
    typeof raw.expected_use_mine_anyway !== "boolean" ||
    (approvalState !== "null" && approvalState !== "present") ||
    acknowledgedAt === undefined ||
    binding === undefined
  ) {
    return { ok: false };
  }
  if (approvalState === "null" && acknowledgedAt !== null) return { ok: false };
  if (approvalState === "present" && acknowledgedAt === null) return { ok: false };
  return {
    ok: true,
    facts: {
      clerkUserId,
      commitmentId,
      identityVersionId,
      identityAnchor,
      identityUpdatedAt,
      title,
      behaviorStatement,
      selectedAreaId,
      selectedTemplateId: normalizeOnboardingTemplateId(raw.expected_selected_template_id),
      intakeOrigin,
      useMineAnyway: raw.expected_use_mine_anyway,
      approvalState,
      reviewAcknowledgedAt: acknowledgedAt,
      reviewBinding: binding,
    },
  };
}

export function onboardingReviewDisplayPayload(
  facts: OnboardingReviewDisplayFacts
): Record<string, unknown> {
  return {
    save_contract: ONBOARDING_SAVE_CONTRACT,
    expected_clerk_user_id: facts.clerkUserId,
    expected_commitment_id: facts.commitmentId,
    expected_identity_version_id: facts.identityVersionId,
    expected_identity_anchor: facts.identityAnchor,
    expected_identity_updated_at: facts.identityUpdatedAt,
    expected_title: facts.title,
    expected_behavior_statement: facts.behaviorStatement,
    expected_selected_area_id: facts.selectedAreaId,
    expected_selected_template_id: facts.selectedTemplateId,
    expected_intake_origin: facts.intakeOrigin,
    expected_use_mine_anyway: facts.useMineAnyway,
    expected_approval_state: facts.approvalState,
    expected_review_acknowledged_at: facts.reviewAcknowledgedAt,
    expected_review_binding: facts.reviewBinding,
  };
}

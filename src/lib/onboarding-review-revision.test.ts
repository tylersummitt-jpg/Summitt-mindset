import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ONBOARDING_REVIEW_WHITESPACE,
  buildOnboardingReviewBindingCanonical,
  mergeOnboardingPeopleByEditedTypes,
  mergeOnboardingPeopleForSave,
  normalizeOnboardingGoalText,
  onboardingPeopleSubmissionAgrees,
  parseEditedImportantPeopleTypes,
  parseOnboardingGoalSaveStart,
  preserveExactTimestamp,
} from "@/lib/onboarding-review-revision";
import {
  buildOnboardingPeopleSaveIntent,
  importantPeopleFieldsFromRows,
  type ImportantPersonRow,
} from "@/lib/onboarding-identity-ui";

const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";

describe("onboarding review binding canonical form", () => {
  it("normalizes whitespace, uuid case, null template, and boolean text", () => {
    const canonical = buildOnboardingReviewBindingCanonical({
      clerkUserId: "user_1",
      identityVersionId: IDENTITY_VERSION.toUpperCase(),
      identityAnchor: "  I am becoming   steadier. ",
      commitmentId: COMMITMENT_ID.toUpperCase(),
      title: " Be present after work ",
      behaviorStatement: "I will put my phone away after I get home.",
      selectedAreaId: "parenting",
      selectedTemplateId: "  ",
      intakeOrigin: "user_written",
      useMineAnyway: false,
    });
    expect(canonical).toBe(
      [
        "sob-review-v1",
        "clerk_user_id=user_1",
        `identity_version_id=${IDENTITY_VERSION}`,
        "identity_anchor=I am becoming steadier.",
        `commitment_id=${COMMITMENT_ID}`,
        "title=Be present after work",
        "behavior=I will put my phone away after I get home.",
        "area=parenting",
        "template=",
        "origin=user_written",
        "use_mine_anyway=false",
      ].join("\n")
    );
  });

  it("returns null when a required reviewed fact is missing", () => {
    expect(
      buildOnboardingReviewBindingCanonical({
        clerkUserId: "user_1",
        identityVersionId: IDENTITY_VERSION,
        identityAnchor: "",
        commitmentId: COMMITMENT_ID,
        title: "Be present after work",
        behaviorStatement: "I will put my phone away after I get home.",
        selectedAreaId: "parenting",
        selectedTemplateId: null,
        intakeOrigin: "user_written",
        useMineAnyway: false,
      })
    ).toBeNull();
  });
});

describe("stale empty goal start", () => {
  it("does not accept an empty start that claims a present approval", () => {
    expect(
      parseOnboardingGoalSaveStart({
        save_contract: "sob-onboarding-v2",
        start_kind: "empty",
        expected_clerk_user_id: "user_1",
        expected_commitment_id: null,
        expected_identity_version_id: IDENTITY_VERSION,
        expected_identity_anchor: "I am becoming steadier.",
        expected_identity_updated_at: "2026-12-18T12:00:00.123456+00:00",
        expected_approval_state: "present",
        expected_review_acknowledged_at: "2026-12-18T12:00:00.000Z",
        expected_review_binding: "abc",
      }).ok
    ).toBe(false);
  });
});

describe("review whitespace and people preservation", () => {
  it("collapses the shared whitespace set and keeps U+200B", () => {
    expect(normalizeOnboardingGoalText("\uFEFF I am\u00A0becoming\u2028steadier. ")).toBe(
      "I am becoming steadier."
    );
    expect(normalizeOnboardingGoalText("I am\u200Bbecoming steadier.")).toBe(
      "I am\u200Bbecoming steadier."
    );
    expect(ONBOARDING_REVIEW_WHITESPACE.includes("\u200B")).toBe(false);
    expect(ONBOARDING_REVIEW_WHITESPACE.includes("\uFEFF")).toBe(true);
  });

  it("keeps SQL and TypeScript on the same whitespace constant", () => {
    const sql = [
      readFileSync(
        join(process.cwd(), "supabase/migrations/20261218120000_sob_save_onboarding_commitment.sql"),
        "utf8"
      ),
      readFileSync(
        join(
          process.cwd(),
          "supabase/migrations/20261218130000_sob_save_onboarding_identity_and_review.sql"
        ),
        "utf8"
      ),
    ].join("\n");
    expect(sql).toContain(
      "U&'\\0009\\000A\\000B\\000C\\000D\\0020\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF'"
    );
    expect(sql).not.toContain("'\\s+'");
  });

  it("preserves family and other people when the four-field form cannot represent them", () => {
    expect(
      mergeOnboardingPeopleForSave(
        [{ display_name: "Sam", relationship_type: "child" }] satisfies ImportantPersonRow[],
        [
          { display_name: "Sam", relationship_type: "child" },
          { display_name: "Pat", relationship_type: "family_member" },
          { display_name: "Lee", relationship_type: "other" },
        ] satisfies ImportantPersonRow[]
      )
    ).toEqual([
      { display_name: "Sam", relationship_type: "child" },
      { display_name: "Pat", relationship_type: "family_member" },
      { display_name: "Lee", relationship_type: "other" },
    ]);
  });

  it("keeps microsecond timestamps as exact strings", () => {
    expect(preserveExactTimestamp("2026-12-18T12:00:00.123456+00:00")).toBe(
      "2026-12-18T12:00:00.123456+00:00"
    );
  });

  it("keeps untouched groups, including punctuation names and hidden other rows", () => {
    const original = [
      { display_name: "Ann, Jr", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
      { display_name: "Night shift", relationship_type: "team_player_staff" },
      { display_name: "Lee", relationship_type: "other" },
    ] satisfies ImportantPersonRow[];
    const intent = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields: importantPeopleFieldsFromRows(original),
      currentFields: importantPeopleFieldsFromRows(original),
      visible: { kids: true, spouse: true, grandkids: false, team: true },
    });
    expect(intent).toEqual({
      ok: true,
      people: original,
      editedTypes: [],
      replaceImportantPeople: false,
    });
  });

  it("keeps a hidden punctuation child and restores it when Parent returns", () => {
    const original = [
      { display_name: "Ann, Jr", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
    ] satisfies ImportantPersonRow[];
    const fields = importantPeopleFieldsFromRows(original);
    const hidden = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields: fields,
      currentFields: { ...fields, kidsNames: "typed while hidden" },
      visible: { kids: false, spouse: true, grandkids: false, team: false },
    });
    expect(hidden.ok).toBe(true);
    if (hidden.ok) {
      expect(hidden.people).toEqual(original);
      expect(hidden.replaceImportantPeople).toBe(false);
    }
    const restored = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields: fields,
      currentFields: fields,
      visible: { kids: true, spouse: true, grandkids: false, team: false },
    });
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.people).toEqual(original);
      expect(restored.editedTypes).toEqual([]);
    }
  });

  it("does not drop a hidden child group when Parent is deselected", () => {
    const original = [
      { display_name: "Sam", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
    ] satisfies ImportantPersonRow[];
    const fields = importantPeopleFieldsFromRows(original);
    const intent = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields: fields,
      currentFields: fields,
      visible: { kids: false, spouse: true, grandkids: false, team: false },
    });
    expect(intent.ok).toBe(true);
    if (intent.ok) {
      expect(intent.people).toEqual(original);
      expect(intent.replaceImportantPeople).toBe(false);
    }
  });

  it("treats a restored field and whitespace-only blank as unchanged", () => {
    const original = [{ display_name: "Sam", relationship_type: "child" }] satisfies ImportantPersonRow[];
    const initialFields = importantPeopleFieldsFromRows(original);
    const restored = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields,
      currentFields: initialFields,
      visible: { kids: true, spouse: false, grandkids: false, team: false },
    });
    expect(restored).toEqual({
      ok: true,
      people: original,
      editedTypes: [],
      replaceImportantPeople: false,
    });

    const blank = buildOnboardingPeopleSaveIntent({
      originalPeople: [],
      initialFields: importantPeopleFieldsFromRows([]),
      currentFields: {
        kidsNames: "   ",
        spouseName: "",
        grandkidsNames: "",
        leadServeText: "",
      },
      visible: { kids: true, spouse: false, grandkids: false, team: false },
    });
    expect(blank).toEqual({
      ok: true,
      people: [],
      editedTypes: [],
      replaceImportantPeople: false,
    });
  });

  it("clears only a visible emptied child group", () => {
    const original = [
      { display_name: "Sam", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
      { display_name: "Lee", relationship_type: "other" },
    ] satisfies ImportantPersonRow[];
    const initialFields = importantPeopleFieldsFromRows(original);
    const intent = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields,
      currentFields: { ...initialFields, kidsNames: "" },
      visible: { kids: true, spouse: true, grandkids: false, team: false },
    });
    expect(intent).toEqual({
      ok: true,
      people: [
        { display_name: "Riley", relationship_type: "spouse_partner" },
        { display_name: "Lee", relationship_type: "other" },
      ],
      editedTypes: ["child"],
      replaceImportantPeople: true,
    });
  });

  it("keeps duplicate spouse rows on an unrelated save and refuses a direct spouse edit", () => {
    const original = [
      { display_name: "Riley", relationship_type: "spouse_partner" },
      { display_name: "Casey", relationship_type: "spouse_partner" },
      { display_name: "Night shift", relationship_type: "team_player_staff" },
      { display_name: "Lee", relationship_type: "other" },
    ] satisfies ImportantPersonRow[];
    const initialFields = importantPeopleFieldsFromRows(original);
    const unrelated = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields,
      currentFields: { ...initialFields, leadServeText: "Day shift" },
      visible: { kids: false, spouse: true, grandkids: false, team: true },
    });
    expect(unrelated.ok).toBe(true);
    if (unrelated.ok) {
      expect(unrelated.editedTypes).toEqual(["team_player_staff"]);
      expect(unrelated.people).toEqual([
        { display_name: "Riley", relationship_type: "spouse_partner" },
        { display_name: "Casey", relationship_type: "spouse_partner" },
        { display_name: "Day shift", relationship_type: "team_player_staff" },
        { display_name: "Lee", relationship_type: "other" },
      ]);
    }

    const ambiguous = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields,
      currentFields: { ...initialFields, spouseName: "Jordan" },
      visible: { kids: false, spouse: true, grandkids: false, team: true },
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.ambiguous).toBe(true);
      expect(ambiguous.field).toBe("spouseName");
    }
  });

  it("clears only children and keeps spouse, grandchild, team and hidden other", () => {
    const original = [
      { display_name: "Ann, Jr", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
      { display_name: "Ava", relationship_type: "grandchild" },
      { display_name: "Night shift", relationship_type: "team_player_staff" },
      { display_name: "Lee", relationship_type: "other" },
    ] satisfies ImportantPersonRow[];
    const unambiguous = [
      { display_name: "Sam", relationship_type: "child" },
      { display_name: "Jordan", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
      { display_name: "Ava", relationship_type: "grandchild" },
      { display_name: "Night shift", relationship_type: "team_player_staff" },
      { display_name: "Lee", relationship_type: "other" },
    ] satisfies ImportantPersonRow[];
    const initialFields = importantPeopleFieldsFromRows(unambiguous);
    const cleared = buildOnboardingPeopleSaveIntent({
      originalPeople: unambiguous,
      initialFields,
      currentFields: { ...initialFields, kidsNames: "" },
      visible: { kids: true, spouse: true, grandkids: true, team: true },
    });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.editedTypes).toEqual(["child"]);
      expect(cleared.people).toEqual([
        { display_name: "Riley", relationship_type: "spouse_partner" },
        { display_name: "Ava", relationship_type: "grandchild" },
        { display_name: "Night shift", relationship_type: "team_player_staff" },
        { display_name: "Lee", relationship_type: "other" },
      ]);
    }
    expect(original[0]?.display_name).toBe("Ann, Jr");
  });

  it("refuses an ambiguous edit of a child named with a comma", () => {
    const original = [{ display_name: "Ann, Jr", relationship_type: "child" }] satisfies ImportantPersonRow[];
    const initialFields = importantPeopleFieldsFromRows(original);
    const intent = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields,
      currentFields: { ...initialFields, kidsNames: "Ann" },
      visible: { kids: true, spouse: false, grandkids: false, team: false },
    });
    expect(intent.ok).toBe(false);
    if (!intent.ok) {
      expect(intent.ambiguous).toBe(true);
      expect(intent.error).toContain("Keep the original names and continue");
    }
  });

  it("changes only the team group and leaves the other saved people in place", () => {
    const original = [
      { display_name: "Ann, Jr", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
      { display_name: "Ava", relationship_type: "grandchild" },
      { display_name: "Night shift", relationship_type: "team_player_staff" },
      { display_name: "Lee", relationship_type: "other" },
    ] satisfies ImportantPersonRow[];
    const initialFields = importantPeopleFieldsFromRows(original);
    const intent = buildOnboardingPeopleSaveIntent({
      originalPeople: original,
      initialFields,
      currentFields: { ...initialFields, leadServeText: "Day shift" },
      visible: { kids: true, spouse: true, grandkids: true, team: true },
    });
    expect(intent.ok).toBe(true);
    if (intent.ok) {
      expect(intent.editedTypes).toEqual(["team_player_staff"]);
      expect(intent.people).toEqual([
        { display_name: "Ann, Jr", relationship_type: "child" },
        { display_name: "Riley", relationship_type: "spouse_partner" },
        { display_name: "Ava", relationship_type: "grandchild" },
        { display_name: "Day shift", relationship_type: "team_player_staff" },
        { display_name: "Lee", relationship_type: "other" },
      ]);
    }
  });

  it("rejects a missing edited-type list and disagrees when unchanged groups move", () => {
    expect(parseEditedImportantPeopleTypes(null).ok).toBe(false);
    expect(parseEditedImportantPeopleTypes(["child", "child"]).ok).toBe(false);
    expect(
      onboardingPeopleSubmissionAgrees({
        originalPeople: [
          { display_name: "Sam", relationship_type: "child" },
          { display_name: "Riley", relationship_type: "spouse_partner" },
        ] satisfies ImportantPersonRow[],
        requestedPeople: [{ display_name: "Sam", relationship_type: "child" }] satisfies ImportantPersonRow[],
        editedTypes: [],
        replaceImportantPeople: false,
      })
    ).toBe(false);
  });

  it("keeps an existing-start explicit child clear distinct from an empty retry list", () => {
    expect(parseEditedImportantPeopleTypes(["child"]).ok).toBe(true);
    expect(
      onboardingPeopleSubmissionAgrees({
        originalPeople: [{ display_name: "Sam", relationship_type: "child" }] satisfies ImportantPersonRow[],
        requestedPeople: [],
        editedTypes: ["child"],
        replaceImportantPeople: true,
      })
    ).toBe(true);
    expect(
      onboardingPeopleSubmissionAgrees({
        originalPeople: [{ display_name: "Sam", relationship_type: "child" }] satisfies ImportantPersonRow[],
        requestedPeople: [],
        editedTypes: [],
        replaceImportantPeople: false,
      })
    ).toBe(false);
  });

  it("merges only the edited group and keeps the untouched spouse", () => {
    expect(
      mergeOnboardingPeopleByEditedTypes(
        [
          { display_name: "Sam", relationship_type: "child" },
          { display_name: "Riley", relationship_type: "spouse_partner" },
        ] satisfies ImportantPersonRow[],
        [{ display_name: "Jules", relationship_type: "child" }] satisfies ImportantPersonRow[],
        ["child"]
      )
    ).toEqual([
      { display_name: "Jules", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
    ]);
  });
});

import { describe, expect, it, vi, beforeEach } from "vitest";
import { buildPeopleSummaryMirror } from "@/lib/onboarding-people-summary";
import {
  loadActiveOnboardingImportantPeople,
  onboardingPeopleLengthError,
  parseImportantPeopleFromBody,
} from "@/lib/onboarding-persist-identity";

const authMock = vi.hoisted(() => vi.fn());
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

const getClerkPublicMetadataMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: (...args: unknown[]) => getClerkPublicMetadataMock(...args),
}));

const peopleLoad = vi.hoisted(() => ({
  rows: [] as unknown[],
  error: null as unknown,
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (table: string) => {
      if (table !== "important_people") {
        throw new Error(`unexpected table ${table}`);
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                is: () =>
                  Promise.resolve({
                    data: peopleLoad.error ? null : peopleLoad.rows,
                    error: peopleLoad.error,
                  }),
              }),
            }),
          }),
        }),
      };
    },
  },
}));

const persistMock = vi.hoisted(() => vi.fn());
const recordOnboardingApiEventMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/onboarding-journey-diagnostics.server", () => ({
  recordOnboardingApiEvent: (...args: unknown[]) => recordOnboardingApiEventMock(...args),
}));
vi.mock("@/lib/onboarding-persist-identity", async () => {
  const actual = await vi.importActual<typeof import("@/lib/onboarding-persist-identity")>(
    "@/lib/onboarding-persist-identity"
  );
  return {
    ...actual,
    persistOnboardingIdentity: (...args: unknown[]) => persistMock(...args),
  };
});

const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";

const validBody = {
  save_contract: "sob-onboarding-v2",
  start_kind: "empty",
  expected_clerk_user_id: "user_2abc",
  expected_identity_version_id: null,
  expected_important_people: [],
  preferred_name: "Alex",
  identity_anchor_text:
    "A steadier parent who follows through on small promises every day.",
  intake_origin: "user_written",
  use_mine_anyway: false,
  important_people: [],
  replace_important_people: false,
  edited_important_people_types: [],
};

const existingStart = {
  save_contract: "sob-onboarding-v2",
  start_kind: "existing",
  expected_clerk_user_id: "user_2abc",
  expected_identity_version_id: IDENTITY_VERSION,
  expected_preferred_name: "Alex",
  expected_identity_anchor:
    "A steadier parent who follows through on small promises every day.",
  expected_identity_updated_at: "2026-12-18T12:00:00.123456+00:00",
  expected_ingredient_ids: [],
  expected_other_text: null,
  expected_intake_origin: "user_written",
  expected_use_mine_anyway: false,
  expected_important_people: [],
  expected_responsibility: null,
};

describe("PUT /api/onboarding/identity", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.mockResolvedValue({ userId: "user_2abc" });
    getClerkPublicMetadataMock.mockResolvedValue({ onboardingCompleted: false });
    peopleLoad.rows = [];
    peopleLoad.error = null;
    persistMock.mockResolvedValue({
      ok: true,
      versionId: IDENTITY_VERSION,
      identityAnchorText: validBody.identity_anchor_text,
    });
    recordOnboardingApiEventMock.mockReset();
  });

  it("rejects an empty-start save that omits the original people snapshot", async () => {
    const { PUT } = await import("./route");
    const { expected_important_people: _omitted, ...withoutSnapshot } = validBody;
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(withoutSnapshot),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("rejects an obsolete POST before any customer write", async () => {
    const { POST } = await import("./route");
    const res = await POST();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "This page is out of date. Reload My Identity and try again.",
    });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("returns session-safe error when unauthenticated", async () => {
    authMock.mockResolvedValue({ userId: null });
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: "{}",
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "Your session expired. Please sign in again.",
    });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("persists ingredient_ids and important_people on save", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          ingredient_ids: ["parent", "discipline", "other"],
          other_text: "builder",
          important_people: [{ display_name: "Sam", relationship_type: "child" }],
          replace_important_people: true,
          edited_important_people_types: ["child"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      versionId: IDENTITY_VERSION,
      identity_anchor_text: validBody.identity_anchor_text,
    });
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ingredientIds: ["parent", "discipline", "other"],
        otherText: "builder",
        importantPeople: [{ display_name: "Sam", relationship_type: "child" }],
        identityAnchorText: validBody.identity_anchor_text,
        start: { kind: "empty", clerkUserId: "user_2abc", importantPeople: [] },
      })
    );
  });

  it("does not require people_summary", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalled();
  });

  it("preserves validation error for missing preferred name", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          preferred_name: "",
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Add what Coach Pat should call you.");
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("returns 403 for completed users with edit-identity redirect message", async () => {
    getClerkPublicMetadataMock.mockResolvedValue({ onboardingCompleted: true });
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Use Edit identity in Victory Room to update your identity.");
    expect(body.code).toBe("onboarding_completed");
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("sends an existing start for an unchanged Back save", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          ...existingStart,
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        start: expect.objectContaining({
          kind: "existing",
          versionId: IDENTITY_VERSION,
        }),
      })
    );
  });

  it("fails closed when the start contract is missing", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          preferred_name: "Alex",
          identity_anchor_text: validBody.identity_anchor_text,
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("blocks unsafe other_text when Other is selected", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          ingredient_ids: ["other"],
          other_text: "I want to kill myself",
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("accepts safe vague other_text when Other is selected", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          ingredient_ids: ["other"],
          other_text: "artist",
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        otherText: "artist",
      })
    );
  });

  it("blocks unsafe identity anchor text on save", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          identity_anchor_text: "I want to kill myself",
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("allows weak identity anchor when use_mine_anyway is set", async () => {
    const weakAnchor = "I am becoming the best me I can be.";
    persistMock.mockResolvedValue({
      ok: true,
      versionId: IDENTITY_VERSION,
      identityAnchorText: weakAnchor,
    });
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          identity_anchor_text: weakAnchor,
          intake_weak_accept: true,
          use_mine_anyway: true,
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        identityAnchorText: weakAnchor,
        useMineAnyway: true,
      })
    );
    expect(await res.json()).toEqual({
      ok: true,
      versionId: IDENTITY_VERSION,
      identity_anchor_text: weakAnchor,
    });
  });

  it("rejects a persisted identity anchor that does not match the submitted wording", async () => {
    persistMock.mockResolvedValue({
      ok: true,
      versionId: IDENTITY_VERSION,
      identityAnchorText: "A different persisted identity statement.",
    });
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(500);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        identityAnchorText: validBody.identity_anchor_text,
      })
    );
  });

  it("returns the normalized persisted identity_anchor_text on success", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          preferred_name: "  Alex  ",
          identity_anchor_text:
            "  A steadier parent who follows through on small promises every day.  ",
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredName: "Alex",
        identityAnchorText: validBody.identity_anchor_text,
      })
    );
    expect(await res.json()).toEqual({
      ok: true,
      versionId: IDENTITY_VERSION,
      identity_anchor_text: validBody.identity_anchor_text,
    });
  });

  it("returns persist error without treating save as success", async () => {
    persistMock.mockResolvedValue({
      ok: false,
      error: "We couldn’t save this step. Please try again.",
      status: 500,
      code: "error",
    });
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "We couldn’t save this step. Please try again.",
    });
  });

  it("returns 409 for a stale identity page", async () => {
    persistMock.mockResolvedValue({
      ok: false,
      error: "This identity changed since the page loaded. Reload My Identity to continue.",
      status: 409,
      code: "stale",
    });
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({ ...validBody, ...existingStart }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "This identity changed since the page loaded. Reload My Identity to continue.",
      code: "stale",
    });
    expect(recordOnboardingApiEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "save_failed", errorCode: "conflict" })
    );
  });

  it("rejects a mismatched account start before writing", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          expected_clerk_user_id: "user_other",
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("rejects a missing people payload instead of treating it as an empty answer", async () => {
    const { PUT } = await import("./route");
    const { important_people: _omitted, ...withoutPeople } = validBody;
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(withoutPeople),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("accepts a 120-character team name and rejects 121 with a field explanation", async () => {
    const { PUT } = await import("./route");
    const team120 = "T".repeat(120);
    const accepted = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          important_people: [{ display_name: team120, relationship_type: "team_player_staff" }],
          replace_important_people: true,
          edited_important_people_types: ["team_player_staff"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(accepted.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        importantPeople: [{ display_name: team120, relationship_type: "team_player_staff" }],
      })
    );

    persistMock.mockClear();
    const rejected = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          important_people: [
            { display_name: "T".repeat(121), relationship_type: "team_player_staff" },
          ],
          replace_important_people: true,
          edited_important_people_types: ["team_player_staff"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({
      error: "Keep who you lead or serve to 120 characters.",
    });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("accepts team names of 40 and 41 characters", async () => {
    const { PUT } = await import("./route");
    for (const length of [40, 41]) {
      persistMock.mockClear();
      const res = await PUT(
        new Request("http://localhost/api/onboarding/identity", {
          method: "PUT",
          body: JSON.stringify({
            ...validBody,
            important_people: [
              { display_name: "T".repeat(length), relationship_type: "team_player_staff" },
            ],
            replace_important_people: true,
            edited_important_people_types: ["team_player_staff"],
          }),
          headers: { "Content-Type": "application/json" },
        })
      );
      expect(res.status).toBe(200);
      expect(persistMock).toHaveBeenCalled();
    }
  });

  it("accepts a 40-character child name", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          important_people: [{ display_name: "C".repeat(40), relationship_type: "child" }],
          replace_important_people: true,
          edited_important_people_types: ["child"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalled();
  });

  it("rejects a 41-character child name without asking for a reload", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          important_people: [{ display_name: "C".repeat(41), relationship_type: "child" }],
          replace_important_people: true,
          edited_important_people_types: ["child"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Keep each child's name to 40 characters.",
    });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed edited-type list and a whitespace-only name", async () => {
    const { PUT } = await import("./route");
    const malformed = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          edited_important_people_types: ["family_member"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(malformed.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();

    const blank = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          important_people: [{ display_name: "   ", relationship_type: "child" }],
          replace_important_people: true,
          edited_important_people_types: ["child"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(blank.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("rejects a missing edited-type list and a replace flag that disagrees with intent", async () => {
    const { PUT } = await import("./route");
    const { edited_important_people_types: _omittedTypes, ...withoutEditedTypes } = validBody;
    const missing = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(withoutEditedTypes),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(missing.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();

    const disagreed = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          important_people: [{ display_name: "Sam", relationship_type: "child" }],
          replace_important_people: false,
          edited_important_people_types: ["child"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(disagreed.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("carries a saved long team name through an unchanged existing start", async () => {
    const team120 = "T".repeat(120);
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          ...existingStart,
          expected_important_people: [
            { display_name: team120, relationship_type: "team_player_staff" },
          ],
          important_people: [{ display_name: team120, relationship_type: "team_player_staff" }],
          replace_important_people: false,
          edited_important_people_types: [],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        importantPeople: [{ display_name: team120, relationship_type: "team_player_staff" }],
        replaceImportantPeople: false,
      })
    );
  });

  it("parses team names through 120 and keeps other names at 40", () => {
    expect(
      parseImportantPeopleFromBody([
        { display_name: "T".repeat(40), relationship_type: "team_player_staff" },
        { display_name: "U".repeat(41), relationship_type: "team_player_staff" },
        { display_name: "V".repeat(120), relationship_type: "team_player_staff" },
        { display_name: "W".repeat(121), relationship_type: "team_player_staff" },
        { display_name: "C".repeat(40), relationship_type: "child" },
        { display_name: "D".repeat(41), relationship_type: "child" },
        { display_name: "S".repeat(40), relationship_type: "spouse_partner" },
        { display_name: "P".repeat(41), relationship_type: "spouse_partner" },
      ])
    ).toEqual([
      { display_name: "T".repeat(40), relationship_type: "team_player_staff" },
      { display_name: "U".repeat(41), relationship_type: "team_player_staff" },
      { display_name: "V".repeat(120), relationship_type: "team_player_staff" },
      { display_name: "C".repeat(40), relationship_type: "child" },
      { display_name: "S".repeat(40), relationship_type: "spouse_partner" },
    ]);
  });

  it("builds a generation summary from a 41-character team without private names", () => {
    const team = "Night shift crew covering the late gym floor 41";
    expect(team.length).toBeGreaterThan(40);
    const people = parseImportantPeopleFromBody([
      { display_name: team, relationship_type: "team_player_staff" },
    ]);
    const mirror = buildPeopleSummaryMirror(
      people.map((person) => ({ relationship_type: person.relationship_type }))
    );
    expect(mirror).toBe("Showing up for your team");
    expect(mirror).not.toContain(team);
  });

  it("lets one carried overlength child exempt only one matching copy", () => {
    const stored = "X".repeat(50);
    expect(
      onboardingPeopleLengthError(
        [{ display_name: stored, relationship_type: "child" }],
        [{ display_name: stored, relationship_type: "child" }]
      )
    ).toBeNull();
    expect(
      onboardingPeopleLengthError(
        [
          { display_name: stored, relationship_type: "child" },
          { display_name: stored, relationship_type: "child" },
        ],
        [{ display_name: stored, relationship_type: "child" }]
      )
    ).toBe("Keep each child's name to 40 characters.");
  });

  it("rejects an added identical overlength copy on an existing start", async () => {
    const stored = "X".repeat(50);
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          ...existingStart,
          expected_important_people: [{ display_name: stored, relationship_type: "child" }],
          important_people: [
            { display_name: stored, relationship_type: "child" },
            { display_name: stored, relationship_type: "child" },
          ],
          replace_important_people: true,
          edited_important_people_types: ["child"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Keep each child's name to 40 characters.",
    });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("retries an empty-start no-people save and still rejects a missing replace flag", async () => {
    const { PUT } = await import("./route");
    const retry = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(retry.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        start: { kind: "empty", clerkUserId: "user_2abc", importantPeople: [] },
        importantPeople: [],
        replaceImportantPeople: false,
      })
    );

    persistMock.mockClear();
    const { replace_important_people: _omittedReplace, ...withoutReplace } = validBody;
    const missing = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(withoutReplace),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(missing.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("accepts an empty-start save that carries hidden people and a newly added spouse", async () => {
    peopleLoad.rows = [{ display_name: "Pat", relationship_type: "family_member" }];
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          expected_important_people: [
            { display_name: "Pat", relationship_type: "family_member" },
          ],
          important_people: [
            { display_name: "Riley", relationship_type: "spouse_partner" },
            { display_name: "Pat", relationship_type: "family_member" },
          ],
          replace_important_people: true,
          edited_important_people_types: ["spouse_partner"],
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        importantPeople: [
          { display_name: "Riley", relationship_type: "spouse_partner" },
          { display_name: "Pat", relationship_type: "family_member" },
        ],
        start: {
          kind: "empty",
          clerkUserId: "user_2abc",
          importantPeople: [{ display_name: "Pat", relationship_type: "family_member" }],
        },
      })
    );
  });

  it("does not persist an empty-start save when existing people cannot be read", async () => {
    peopleLoad.error = { message: "unreadable" };
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(500);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("preserves template origin and a stored use_mine_anyway choice", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          ...existingStart,
          intake_origin: "template",
          use_mine_anyway: true,
          intake_weak_accept: true,
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        intakeOrigin: "template",
        useMineAnyway: true,
      })
    );
  });

  it("fail-closed loads hidden family_member and other rows", async () => {
    peopleLoad.rows = [
      { display_name: "Pat", relationship_type: "family_member" },
      { display_name: "Lee", relationship_type: "other" },
    ];
    await expect(loadActiveOnboardingImportantPeople("user_2abc")).resolves.toEqual({
      ok: true,
      people: [
        { display_name: "Pat", relationship_type: "family_member" },
        { display_name: "Lee", relationship_type: "other" },
      ],
    });
  });

  it("does not treat an unreadable people row as an empty identity", async () => {
    peopleLoad.rows = [{ display_name: "", relationship_type: "family_member" }];
    await expect(loadActiveOnboardingImportantPeople("user_2abc")).resolves.toEqual({
      ok: false,
    });
  });

  it("accepts exactly 220 canonical identity characters", async () => {
    const identity = `I am becoming ${"a".repeat(206)}`;
    expect(identity.length).toBe(220);
    persistMock.mockResolvedValue({
      ok: true,
      versionId: IDENTITY_VERSION,
      identityAnchorText: identity,
    });
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({ ...validBody, identity_anchor_text: identity }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({ identityAnchorText: identity })
    );
  });

  it("rejects 221 canonical identity characters before persistence", async () => {
    const identity = `I am becoming ${"a".repeat(207)}`;
    expect(identity.length).toBe(221);
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({ ...validBody, identity_anchor_text: identity }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Keep your identity to 220 characters.",
    });
    expect(persistMock).not.toHaveBeenCalled();
    expect(recordOnboardingApiEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "validation_blocked", errorCode: "invalid_input" })
    );
  });

  it("normalizes NBSP and line breaks to the same canonical identity", async () => {
    const { PUT } = await import("./route");
    const res = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify({
          ...validBody,
          identity_anchor_text:
            "  A steadier parent who follows through\u00A0on small promises every day.  \n",
        }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).toBe(200);
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({
        identityAnchorText: validBody.identity_anchor_text,
      })
    );
  });

  it("returns machine-readable codes for unsafe and account deletion conflicts", async () => {
    const { PUT } = await import("./route");
    persistMock.mockResolvedValue({
      ok: false,
      error: "This identity cannot be changed from onboarding. Reload My Identity or contact support if this continues.",
      status: 409,
      code: "unsafe",
    });
    const unsafe = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(unsafe.status).toBe(409);
    expect(await unsafe.json()).toEqual({
      error:
        "This identity cannot be changed from onboarding. Reload My Identity or contact support if this continues.",
      code: "unsafe",
    });

    persistMock.mockResolvedValue({
      ok: false,
      error: "This account cannot save identity right now.",
      status: 409,
      code: "account_deletion_blocked",
    });
    const blocked = await PUT(
      new Request("http://localhost/api/onboarding/identity", {
        method: "PUT",
        body: JSON.stringify(validBody),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({
      error: "This account cannot save identity right now.",
      code: "account_deletion_blocked",
    });
    expect(recordOnboardingApiEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "save_failed", errorCode: "account_deletion" })
    );
  });
});

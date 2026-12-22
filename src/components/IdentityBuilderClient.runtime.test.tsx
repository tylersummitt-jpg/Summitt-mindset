import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  IdentityBuilderClient,
  ONBOARDING_IDENTITY_AMBIGUOUS_ERROR,
  ONBOARDING_IDENTITY_SAVED_MESSAGE,
} from "@/components/IdentityBuilderClient";
import IdentityClient from "@/app/onboarding/identity/identity-client";

const IDENTITY =
  "A steadier parent who follows through on small promises every day.";
const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const SAVE_FALSE_FAILURE = "We couldn’t save your identity. Please try again.";
const EMPTY_START = { kind: "empty" as const, clerkUserId: "user_1", importantPeople: [] as { display_name: string; relationship_type: string }[] };
const EXISTING_START = {
  kind: "existing" as const,
  clerkUserId: "user_1",
  versionId: IDENTITY_VERSION,
  preferredName: "Alex",
  identityAnchor: IDENTITY,
  identityUpdatedAt: "2026-12-18T12:00:00.123456+00:00",
  ingredientIds: [] as string[],
  otherText: null,
  intakeOrigin: "template" as const,
  useMineAnyway: true,
  importantPeople: [] as { display_name: string; relationship_type: string }[],
  responsibility: null,
};

const assign = vi.fn();
const reload = vi.fn();

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  }) => React.createElement("a", { href, ...rest }, children),
}));

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const ONBOARDING_IDENTITY_SAVE_PATH = "/api/onboarding/identity";
const COMMA_KIDS_ERROR =
  "These saved kids' names cannot be edited safely in this field. Keep the original names and continue.";
const TEAM_LENGTH_ERROR = "Keep who you lead or serve to 120 characters.";

function fetchCallPath(input: unknown): string | null {
  return typeof input === "string" ? input : null;
}

function fetchCallMethod(init: unknown): string | undefined {
  if (typeof init !== "object" || init === null || !("method" in init)) return undefined;
  return typeof init.method === "string" ? init.method : undefined;
}

function fetchCallBody(init: unknown): unknown {
  if (typeof init !== "object" || init === null || !("body" in init)) return undefined;
  return init.body;
}

function onboardingIdentityEndpointCalls(
  fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>
) {
  return fetchMock.mock.calls.filter(
    ([input]) => fetchCallPath(input) === ONBOARDING_IDENTITY_SAVE_PATH
  );
}

function onboardingIdentityPuts(fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>) {
  return onboardingIdentityEndpointCalls(fetchMock).filter(
    ([, init]) => fetchCallMethod(init) === "PUT"
  );
}

async function readSingleOnboardingIdentitySave(
  fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>
) {
  await waitFor(() => {
    expect(onboardingIdentityPuts(fetchMock)).toHaveLength(1);
  });
  expect(onboardingIdentityEndpointCalls(fetchMock)).toHaveLength(1);
  const body = fetchCallBody(onboardingIdentityPuts(fetchMock)[0]?.[1]);
  expect(typeof body).toBe("string");
  if (typeof body !== "string") {
    throw new Error("onboarding identity save body was not readable");
  }
  return JSON.parse(body);
}

function expectSingleOnboardingIdentityWrite(
  fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>
) {
  expect(onboardingIdentityPuts(fetchMock)).toHaveLength(1);
  expect(onboardingIdentityEndpointCalls(fetchMock)).toHaveLength(1);
}

function expectNoOnboardingIdentityWrite(
  fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>
) {
  expect(onboardingIdentityEndpointCalls(fetchMock)).toHaveLength(0);
}

function peopleFieldRegion(placeholder: string): HTMLElement {
  const input = screen.getByPlaceholderText(placeholder);
  const region = input.parentElement;
  expect(region).toBeTruthy();
  if (!region) {
    throw new Error("people field region missing");
  }
  return region;
}


describe("IdentityBuilderClient save success contract", () => {
  beforeEach(() => {
    assign.mockReset();
    reload.mockReset();
    vi.stubGlobal("fetch", vi.fn());
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { assign, reload, href: "http://localhost/onboarding/identity" },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("onboarding canonical 200 calls onSaveSuccess and does not show false-failure", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const onSaveSuccess = vi.fn();
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={EMPTY_START}
        onSaveSuccess={onSaveSuccess}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );

    await waitFor(() => {
      expect(onSaveSuccess).toHaveBeenCalledWith({
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      });
    });
    expect(screen.queryByText(SAVE_FALSE_FAILURE)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/onboarding/identity",
      expect.objectContaining({ method: "PUT", credentials: "include" })
    );
  });

  it("onboarding IdentityClient advances to Current Goal on canonical 200", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityClient
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIntakeOrigin="generated"
        initialUseMineAnyway={false}
        onboardingSaveStart={EMPTY_START}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );

    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith("/onboarding/commitment");
    });
    expect(screen.queryByText(SAVE_FALSE_FAILURE)).toBeNull();
    expect(await screen.findByText(ONBOARDING_IDENTITY_SAVED_MESSAGE)).toBeTruthy();
  });

  it("rejects the pre-fix 200 { success, versionId } body as a false failure", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(200, { success: true, versionId: IDENTITY_VERSION })
    );
    const onSaveSuccess = vi.fn();
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        onboardingSaveStart={EMPTY_START}
        onSaveSuccess={onSaveSuccess}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );

    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    expect(screen.queryByText(SAVE_FALSE_FAILURE)).toBeNull();
    expect(onSaveSuccess).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("surfaces 500 persistence failure without calling onSaveSuccess", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse(500, {
        error: "We couldn’t save this step. Please try again.",
      })
    );
    const onSaveSuccess = vi.fn();
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        onboardingSaveStart={EMPTY_START}
        onSaveSuccess={onSaveSuccess}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );

    expect(await screen.findByText(ONBOARDING_IDENTITY_AMBIGUOUS_ERROR)).toBeTruthy();
    expect(screen.queryByText(SAVE_FALSE_FAILURE)).toBeNull();
    expect(onSaveSuccess).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Retry the same save" })
    ).toBeTruthy();
  });

  it("Edit Identity still succeeds only on canonical 200", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: "ver_edit",
        identity_anchor_text: IDENTITY,
      })
    );
    const onSaveSuccess = vi.fn();
    render(
      <IdentityBuilderClient
        mode="app_edit"
        saveEndpoint="/api/v2/identity/edit"
        backHref="/dashboard"
        continueLabel="Save identity"
        expectedActiveVersionId="ver_old"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        onSaveSuccess={onSaveSuccess}
      />
    );

    await userEvent.click(screen.getByRole("button", { name: "Save identity" }));

    await waitFor(() => {
      expect(onSaveSuccess).toHaveBeenCalledWith({
        versionId: "ver_edit",
        identity_anchor_text: IDENTITY,
      });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v2/identity/edit",
      expect.objectContaining({ method: "POST" })
    );
    const posted = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string
    ) as { expected_active_version_id?: string };
    expect(posted.expected_active_version_id).toBe("ver_old");
    expect(screen.queryByText(SAVE_FALSE_FAILURE)).toBeNull();
  });

  it("restores a stored template origin and use_mine_anyway choice on an existing start", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIntakeOrigin="template"
        initialUseMineAnyway={true}
        onboardingSaveStart={EXISTING_START}
        onSaveSuccess={vi.fn()}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );

    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      intake_origin?: string;
      use_mine_anyway?: boolean;
      expected_identity_updated_at?: string;
      expected_clerk_user_id?: string;
      replace_important_people?: boolean;
      edited_important_people_types?: string[];
      preferred_name?: string;
    };
    expect(posted.intake_origin).toBe("template");
    expect(posted.use_mine_anyway).toBe(true);
    expect(posted.expected_identity_updated_at).toBe(EXISTING_START.identityUpdatedAt);
    expect(posted.expected_clerk_user_id).toBe("user_1");
    expect(posted.replace_important_people).toBe(false);
    expect(posted.edited_important_people_types).toEqual([]);
    expect(posted.preferred_name).toBe("Alex");
    expectSingleOnboardingIdentityWrite(fetchMock);
  });

  it("keeps saved people on an unchanged Back continue", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const people = [
      { display_name: "Ann, Jr", relationship_type: "child" as const },
      { display_name: "Riley", relationship_type: "spouse_partner" as const },
      { display_name: "Night shift", relationship_type: "team_player_staff" as const },
      { display_name: "Lee", relationship_type: "other" as const },
    ];
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent", "spouse", "coach"]}
        initialImportantPeople={people}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{ ...EXISTING_START, importantPeople: people, ingredientIds: ["parent", "spouse", "coach"] }}
        onSaveSuccess={vi.fn()}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
      replace_important_people?: boolean;
      edited_important_people_types?: unknown;
    };
    expect(posted.important_people).toEqual(people);
    expect(posted.replace_important_people).toBe(false);
    expect(posted.edited_important_people_types).toEqual([]);
    expectSingleOnboardingIdentityWrite(fetchMock);
  });

  it("keeps saved people when only the preferred name changes", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const people = [
      { display_name: "Sam", relationship_type: "child" as const },
      { display_name: "Riley", relationship_type: "spouse_partner" as const },
    ];
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent", "spouse"]}
        initialImportantPeople={people}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{
          ...EXISTING_START,
          importantPeople: people,
          ingredientIds: ["parent", "spouse"],
        }}
        onSaveSuccess={vi.fn()}
      />
    );

    const name = screen.getByDisplayValue("Alex");
    await userEvent.clear(name);
    await userEvent.type(name, "Alexandra");
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
      replace_important_people?: boolean;
      edited_important_people_types?: unknown;
      preferred_name?: string;
    };
    expect(posted.preferred_name).toBe("Alexandra");
    expect(posted.important_people).toEqual(people);
    expect(posted.replace_important_people).toBe(false);
    expect(posted.edited_important_people_types).toEqual([]);
    expectSingleOnboardingIdentityWrite(fetchMock);
  });

  it("keeps a hidden child after Parent is deselected and restored", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const people = [
      { display_name: "Ann, Jr", relationship_type: "child" as const },
      { display_name: "Riley", relationship_type: "spouse_partner" as const },
    ];
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent", "spouse"]}
        initialImportantPeople={people}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{
          ...EXISTING_START,
          importantPeople: people,
          ingredientIds: ["parent", "spouse"],
        }}
        onSaveSuccess={vi.fn()}
      />
    );

    await userEvent.click(screen.getByRole("button", { name: "Parent" }));
    expect(screen.queryByPlaceholderText("Child name(s)")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Parent" }));
    expect((screen.getByPlaceholderText("Child name(s)") as HTMLInputElement).value).toBe(
      "Ann, Jr"
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
      replace_important_people?: boolean;
      edited_important_people_types?: unknown;
    };
    expect(posted.important_people).toEqual(people);
    expect(posted.replace_important_people).toBe(false);
    expect(posted.edited_important_people_types).toEqual([]);
    expectSingleOnboardingIdentityWrite(fetchMock);
  });

  it("changes only one unambiguous child and keeps the sibling and spouse", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const people = [
      { display_name: "Sam", relationship_type: "child" as const },
      { display_name: "Jordan", relationship_type: "child" as const },
      { display_name: "Riley", relationship_type: "spouse_partner" as const },
    ];
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent", "spouse"]}
        initialImportantPeople={people}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{ ...EXISTING_START, importantPeople: people, ingredientIds: ["parent", "spouse"] }}
        onSaveSuccess={vi.fn()}
      />
    );

    const kids = screen.getByPlaceholderText("Child name(s)");
    await userEvent.clear(kids);
    await userEvent.type(kids, "Sam, Jules");
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: Array<{ display_name: string; relationship_type: string }>;
      edited_important_people_types?: string[];
    };
    expect(posted.edited_important_people_types).toEqual(["child"]);
    expect(posted.important_people).toEqual([
      { display_name: "Sam", relationship_type: "child" },
      { display_name: "Jules", relationship_type: "child" },
      { display_name: "Riley", relationship_type: "spouse_partner" },
    ]);
    expectSingleOnboardingIdentityWrite(fetchMock);
  });

  it("refuses an ambiguous comma-name edit and can restore the original value", async () => {
    const fetchMock = vi.mocked(fetch);
    const people = [{ display_name: "Ann, Jr", relationship_type: "child" as const }];
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent"]}
        initialImportantPeople={people}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{ ...EXISTING_START, importantPeople: people, ingredientIds: ["parent"] }}
        onSaveSuccess={vi.fn()}
      />
    );

    const kids = screen.getByPlaceholderText("Child name(s)");
    await userEvent.clear(kids);
    await userEvent.type(kids, "Ann");
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const kidsRegion = peopleFieldRegion("Child name(s)");
    expect(await within(kidsRegion).findByText(COMMA_KIDS_ERROR)).toBeTruthy();
    expectNoOnboardingIdentityWrite(fetchMock);
    await userEvent.click(screen.getByRole("button", { name: "Keep original kids' names" }));
    expect((kids as HTMLInputElement).value).toBe("Ann, Jr");
  });

  it("reloads a saved 120-character team name and submits it unchanged", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    const team120 = "T".repeat(120);
    const people = [{ display_name: team120, relationship_type: "team_player_staff" as const }];
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["coach"]}
        initialImportantPeople={people}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{
          ...EXISTING_START,
          importantPeople: people,
          ingredientIds: ["coach"],
        }}
        onSaveSuccess={vi.fn()}
      />
    );

    expect(
      (screen.getByPlaceholderText("My team, players, students, staff, etc.") as HTMLInputElement)
        .value
    ).toBe(team120);
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
      replace_important_people?: boolean;
    };
    expect(posted.important_people).toEqual(people);
    expect(posted.replace_important_people).toBe(false);
    expectSingleOnboardingIdentityWrite(fetchMock);
  });

  it("rejects a 121-character team value without submitting", async () => {
    const fetchMock = vi.mocked(fetch);
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["coach"]}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={EMPTY_START}
        onSaveSuccess={vi.fn()}
      />
    );

    await userEvent.type(
      screen.getByPlaceholderText("My team, players, students, staff, etc."),
      "T".repeat(121)
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const teamRegion = peopleFieldRegion("My team, players, students, staff, etc.");
    expect(await within(teamRegion).findByText(TEAM_LENGTH_ERROR)).toBeTruthy();
    expectNoOnboardingIdentityWrite(fetchMock);
  });

  it("keeps app-edit people parsing on the shared 40-character helper", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: "ver_edit",
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="app_edit"
        saveEndpoint="/api/v2/identity/edit"
        backHref="/dashboard"
        continueLabel="Save identity"
        expectedActiveVersionId="ver_old"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["coach"]}
        onSaveSuccess={vi.fn()}
      />
    );
    await userEvent.type(
      screen.getByPlaceholderText("My team, players, students, staff, etc."),
      "T".repeat(50)
    );
    await userEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const posted = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string
    ) as {
      important_people?: Array<{ display_name: string }>;
      replace_important_people?: boolean;
      edited_important_people_types?: unknown;
    };
    expect(posted.replace_important_people).toBe(true);
    expect(posted.edited_important_people_types).toBeUndefined();
    expect(posted.important_people?.[0]?.display_name).toHaveLength(50);
  });

  it("saves an unchanged 41-character team on app edit", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: "ver_edit",
        identity_anchor_text: IDENTITY,
      })
    );
    const team41 = "T".repeat(41);
    render(
      <IdentityBuilderClient
        mode="app_edit"
        saveEndpoint="/api/v2/identity/edit"
        backHref="/dashboard"
        continueLabel="Save identity"
        expectedActiveVersionId="ver_old"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["coach"]}
        initialImportantPeople={[{ display_name: team41, relationship_type: "team_player_staff" }]}
        onSaveSuccess={vi.fn()}
      />
    );
    await userEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const posted = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string
    ) as { important_people?: Array<{ display_name: string; relationship_type: string }> };
    expect(posted.important_people).toEqual([
      { display_name: team41, relationship_type: "team_player_staff" },
    ]);
  });

  it("keeps a hidden previously saved team on an unrelated app-edit save", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: "ver_edit",
        identity_anchor_text: IDENTITY,
      })
    );
    const team41 = "T".repeat(41);
    render(
      <IdentityBuilderClient
        mode="app_edit"
        saveEndpoint="/api/v2/identity/edit"
        backHref="/dashboard"
        continueLabel="Save identity"
        expectedActiveVersionId="ver_old"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent"]}
        initialImportantPeople={[
          { display_name: "Sam", relationship_type: "child" },
          { display_name: team41, relationship_type: "team_player_staff" },
        ]}
        onSaveSuccess={vi.fn()}
      />
    );
    expect(screen.queryByPlaceholderText("My team, players, students, staff, etc.")).toBeNull();
    const kids = screen.getByPlaceholderText("Child name(s)");
    await userEvent.clear(kids);
    await userEvent.type(kids, "Jules");
    await userEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const posted = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string
    ) as { important_people?: Array<{ display_name: string; relationship_type: string }> };
    expect(posted.important_people).toEqual([
      { display_name: "Jules", relationship_type: "child" },
      { display_name: team41, relationship_type: "team_player_staff" },
    ]);
  });

  it("clears a visible team on app edit when the field is emptied", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: "ver_edit",
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="app_edit"
        saveEndpoint="/api/v2/identity/edit"
        backHref="/dashboard"
        continueLabel="Save identity"
        expectedActiveVersionId="ver_old"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["coach"]}
        initialImportantPeople={[
          { display_name: "Night shift", relationship_type: "team_player_staff" },
        ]}
        onSaveSuccess={vi.fn()}
      />
    );
    await userEvent.clear(screen.getByPlaceholderText("My team, players, students, staff, etc."));
    await userEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const posted = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string
    ) as { important_people?: unknown };
    expect(posted.important_people).toEqual([]);
  });

  it("keeps a hidden previously saved team on Generate", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        options: [IDENTITY],
      })
    );
    const team41 = "T".repeat(41);
    render(
      <IdentityBuilderClient
        mode="app_edit"
        saveEndpoint="/api/v2/identity/edit"
        backHref="/dashboard"
        continueLabel="Save identity"
        expectedActiveVersionId="ver_old"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent"]}
        initialImportantPeople={[
          { display_name: "Sam", relationship_type: "child" },
          { display_name: team41, relationship_type: "team_player_staff" },
        ]}
        onSaveSuccess={vi.fn()}
      />
    );
    expect(screen.queryByPlaceholderText("My team, players, students, staff, etc.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Generate more" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const posted = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string
    ) as { important_people?: Array<{ display_name: string; relationship_type: string }> };
    expect(posted.important_people).toEqual([
      { display_name: "Sam", relationship_type: "child" },
      { display_name: team41, relationship_type: "team_player_staff" },
    ]);
  });

  it("rejects a raw 121-character app-edit team before slicing or saving", async () => {
    const fetchMock = vi.mocked(fetch);
    render(
      <IdentityBuilderClient
        mode="app_edit"
        saveEndpoint="/api/v2/identity/edit"
        backHref="/dashboard"
        continueLabel="Save identity"
        expectedActiveVersionId="ver_old"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["coach"]}
        onSaveSuccess={vi.fn()}
      />
    );
    await userEvent.type(
      screen.getByPlaceholderText("My team, players, students, staff, etc."),
      "T".repeat(121)
    );
    await userEvent.click(screen.getByRole("button", { name: "Save identity" }));
    expect(await screen.findByText("Keep who you lead or serve to 120 characters.")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps a truly empty identity functional on empty start", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialImportantPeople={[]}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={EMPTY_START}
        onSaveSuccess={vi.fn()}
      />
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
      start_kind?: string;
    };
    expect(posted.start_kind).toBe("empty");
    expect(posted.important_people).toEqual([]);
  });

  it("adds a spouse on empty start while preserving a hidden family_member row", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["spouse"]}
        initialImportantPeople={[{ display_name: "Pat", relationship_type: "family_member" }]}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{
          ...EMPTY_START,
          importantPeople: [{ display_name: "Pat", relationship_type: "family_member" }],
        }}
        onSaveSuccess={vi.fn()}
      />
    );
    expect(screen.queryByDisplayValue("Pat")).toBeNull();
    await userEvent.type(screen.getByPlaceholderText("Your spouse or partner's first name"), "Riley");
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
      expected_important_people?: unknown;
    };
    expect(posted.important_people).toEqual([
      { display_name: "Riley", relationship_type: "spouse_partner" },
      { display_name: "Pat", relationship_type: "family_member" },
    ]);
    expect(posted.expected_important_people).toEqual([
      { display_name: "Pat", relationship_type: "family_member" },
    ]);
  });

  it("adds a child on empty start while preserving a hidden other row", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["parent"]}
        initialImportantPeople={[{ display_name: "Lee", relationship_type: "other" }]}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{
          ...EMPTY_START,
          importantPeople: [{ display_name: "Lee", relationship_type: "other" }],
        }}
        onSaveSuccess={vi.fn()}
      />
    );
    await userEvent.type(screen.getByPlaceholderText("Child name(s)"), "Sam");
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
    };
    expect(posted.important_people).toEqual([
      { display_name: "Sam", relationship_type: "child" },
      { display_name: "Lee", relationship_type: "other" },
    ]);
  });

  it("adds team information on empty start while preserving hidden rows", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialIngredientIds={["coach"]}
        initialImportantPeople={[
          { display_name: "Pat", relationship_type: "family_member" },
          { display_name: "Lee", relationship_type: "other" },
        ]}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{
          ...EMPTY_START,
          importantPeople: [
            { display_name: "Pat", relationship_type: "family_member" },
            { display_name: "Lee", relationship_type: "other" },
          ],
        }}
        onSaveSuccess={vi.fn()}
      />
    );
    await userEvent.type(
      screen.getByPlaceholderText("My team, players, students, staff, etc."),
      "Night shift"
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
    };
    expect(posted.important_people).toEqual([
      { display_name: "Night shift", relationship_type: "team_player_staff" },
      { display_name: "Pat", relationship_type: "family_member" },
      { display_name: "Lee", relationship_type: "other" },
    ]);
  });

  it("preserves hidden people when only the preferred name changes on empty start", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ok: true,
        versionId: IDENTITY_VERSION,
        identity_anchor_text: IDENTITY,
      })
    );
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName="Alex"
        initialIdentityAnchor={IDENTITY}
        initialImportantPeople={[
          { display_name: "Pat", relationship_type: "family_member" },
          { display_name: "Lee", relationship_type: "other" },
        ]}
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={{
          ...EMPTY_START,
          importantPeople: [
            { display_name: "Pat", relationship_type: "family_member" },
            { display_name: "Lee", relationship_type: "other" },
          ],
        }}
        onSaveSuccess={vi.fn()}
      />
    );
    const name = screen.getByDisplayValue("Alex");
    await userEvent.clear(name);
    await userEvent.type(name, "Alexandra");
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to My Current Goal →" })
    );
    const posted = (await readSingleOnboardingIdentitySave(fetchMock)) as {
      important_people?: unknown;
      replace_important_people?: boolean;
      preferred_name?: string;
    };
    expect(posted.preferred_name).toBe("Alexandra");
    expect(posted.important_people).toEqual([
      { display_name: "Pat", relationship_type: "family_member" },
      { display_name: "Lee", relationship_type: "other" },
    ]);
    expect(posted.replace_important_people).toBe(false);
  });

  it("shows Write my own before generation and explains a disabled Continue", async () => {
    render(
      <IdentityBuilderClient
        mode="onboarding"
        saveEndpoint="/api/onboarding/identity"
        saveMethod="PUT"
        backHref="/onboarding"
        continueLabel="Continue to My Current Goal →"
        initialPreferredName=""
        initialIdentityAnchor=""
        initialIntakeOrigin="user_written"
        initialUseMineAnyway={false}
        onboardingSaveStart={EMPTY_START}
        onSaveSuccess={vi.fn()}
      />
    );
    expect(screen.getByRole("button", { name: "Write my own" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue to My Current Goal →" })).toHaveProperty(
      "disabled",
      true
    );
    expect(screen.getByText("Add what Coach Pat should call you before continuing.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Write my own" }));
    expect(screen.getByLabelText("Write your identity statement")).toBeTruthy();
  });
});

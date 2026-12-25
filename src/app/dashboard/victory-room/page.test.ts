import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PROUD_MOMENT_STAT_QUOTE } from "@/lib/v2-victory-room-display";

const retainedGoalWinRead = vi.hoisted(() => vi.fn());
const publicWinsRead = vi.hoisted(() => vi.fn());
const userAgentState = vi.hoisted(() => ({
  value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
}));
const nativePlatformState = vi.hoisted(() => ({ value: "none" as "none" | "ios" | "android" }));

vi.mock("server-only", () => ({}));

vi.mock("@clerk/nextjs/server", () => ({
  currentUser: async () => ({
    id: "user_member",
    publicMetadata: { timezone: "America/New_York" },
  }),
}));

vi.mock("next/headers", () => ({
  headers: async () => ({
    get: (name: string) => (name === "user-agent" ? userAgentState.value : null),
  }),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/native-app/is-native-summitt-mindset-app-request", () => ({
  detectSummittMindsetPlatformRequest: async () => nativePlatformState.value,
}));

vi.mock("@/lib/v2-victory-room-view", () => ({
  loadVictoryRoomView: async () => ({
    profile: { preferred_name: "Tyler", identity_anchor_text: "I keep my word." },
  }),
}));

vi.mock("@/lib/v2-goal-operations", () => ({
  readActiveGoals: async () => ({
    ok: true,
    goals: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        clerkUserId: "user_member",
        status: "active",
        title: "Walk",
        behaviorStatement: "Walk after lunch",
        cadenceKind: "daily",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        startedAt: "2026-12-01T00:00:00.000Z",
        endedAt: null,
        overarchingObjective: null,
        objectivePosture: null,
      },
    ],
  }),
  readCoachedGoalCap: async () => ({ ok: true, cap: 3 }),
}));

vi.mock("@/lib/v2-goal-day-reflection", () => ({
  readGoalDayReflections: async () => ({
    ok: true,
    notes: [],
    previousNotes: [],
    absences: [],
  }),
}));

vi.mock("@/lib/v2-victory-evolution-nudge", () => ({
  loadVictoryEvolutionNudge: async () => null,
}));

vi.mock("@/lib/member-experience-event", () => ({
  memberExperiencePlatform: () => "web",
  recordMemberExperienceEvent: async () => ({ status: "skipped" }),
}));

vi.mock("@/lib/v2-win-public-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-win-public-read")>();
  return {
    ...actual,
    loadPublicVictoryWinsForUser: (...args: unknown[]) => publicWinsRead(...args),
    loadRetainedGoalWinPresenceForUser: (...args: unknown[]) => retainedGoalWinRead(...args),
    loadGoalDaySnapshots: async () => new Map(),
    loadPublicVictoryWinsForUserLocalDay: async () => [],
    loadVictoryWinMonthMarkersForUser: async () => ({ markers: {} }),
  };
});

vi.mock("@/components/customer-voice/customer-voice-invitation", () => ({
  CustomerVoiceInvitation: () => null,
}));

vi.mock("@/components/mobile-measurement-client", () => ({
  UsableScreenMarker: () => null,
}));

import VictoryRoomPage from "@/app/dashboard/victory-room/page";

function publicWins(activeGoalWins: number) {
  return {
    summaryCounts: {
      totalActiveWins: activeGoalWins,
      totalActiveGoalWins: activeGoalWins,
      totalActiveProudMoments: 0,
    },
    recentWins: [],
  };
}

async function renderVictoryRoom() {
  return renderToStaticMarkup(await VictoryRoomPage({}));
}

describe("Victory Room main — legacy proof surface retirement", () => {
  const pageSrc = fs.readFileSync(
    path.join(process.cwd(), "src/app/dashboard/victory-room/page.tsx"),
    "utf8"
  );

  it("keeps victories and All Goals and hides Coach Pat Feedback and Pat Principles", () => {
    expect(pageSrc).toContain("VictoryRecentProofSection");
    expect(pageSrc).toContain("readActiveGoals");
    expect(pageSrc).not.toContain("VictorySeasonsSection");
    expect(pageSrc).not.toContain("loadVictorySeasonListForRoom");
    expect(pageSrc).toContain("VictoryRoomTopCard");
    expect(pageSrc).not.toContain("VictoryPatReadSection");
    expect(pageSrc).not.toContain("VictoryPatPrinciplesSection");
    expect(pageSrc).not.toContain("loadPatReadForVictoryRoom");
    expect(pageSrc).not.toContain("loadPatPrinciplesForVictoryRoom");
    expect(pageSrc).not.toContain("v2-victory-pat-read-persist");
    expect(pageSrc).not.toContain("v2-victory-principles-persist");
  });

  it("hides Earlier Chapters proof-history link from primary Victory Room", () => {
    expect(pageSrc).not.toContain("VictoryEarlierHistoryLinkSection");
    expect(pageSrc).not.toContain("hasEarlierChapterHistory");
  });
});

describe("Victory Room Victory Calendar wiring", () => {
  const pageSrc = fs.readFileSync(
    path.join(process.cwd(), "src/app/dashboard/victory-room/page.tsx"),
    "utf8"
  );

  it("resolves month/day from Clerk TZ helpers and Slice 1 clamp, not sms_audience", () => {
    expect(pageSrc).toContain("getDateKeyInTimezone");
    expect(pageSrc).toContain("resolveUserTimezone");
    expect(pageSrc).toContain("resolveVictoryCalendarPageState");
    expect(pageSrc).toContain("loadVictoryWinMonthMarkersForUser");
    expect(pageSrc).toContain("loadPublicVictoryWinsForUserLocalDay");
    expect(pageSrc).toContain("loadPublicVictoryWinsForUser");
    expect(pageSrc).toContain("recentLimit: 3");
    expect(pageSrc).not.toContain("PUBLIC_WINS_RECENT_LIMIT");
    expect(pageSrc).not.toContain(".slice(0, 3)");
    expect(pageSrc).not.toContain("sms_audience");
    expect(pageSrc).not.toContain("resolveSmsUserTimezone");
  });

  it("places the calendar inside Your Victories via RecentProof, not an EditChrome slot", () => {
    expect(pageSrc).toContain("VictoryCalendarSection");
    expect(pageSrc).toContain("calendar={");
    expect(pageSrc).not.toContain("betweenToolbarAndList");
    const top = pageSrc.indexOf("<VictoryRoomTopCard");
    const wins = pageSrc.indexOf("<VictoryRecentProofSection");
    const cal = pageSrc.indexOf("<VictoryCalendarSection");
    expect(top).toBeGreaterThan(-1);
    expect(wins).toBeGreaterThan(top);
    expect(cal).toBeGreaterThan(wins);
    expect((pageSrc.match(/<VictoryCalendarSection/g) ?? []).length).toBe(1);
    expect(pageSrc.slice(wins)).toContain("<VictoryCalendarSection");
    expect(pageSrc).not.toContain("VictorySeasonsSection");
    expect(pageSrc).not.toMatch(
      /<VictoryRecentProofSection[\s\S]*?\/>\s*<VictoryCalendarSection/
    );
    expect(pageSrc).not.toContain("Not quite ready");
    expect(pageSrc).toContain("calendarState.selectedDay");
    expect(pageSrc).toContain("requestedGoalsDay: params.goalsDay");
    expect(pageSrc).toContain("dayKey: calendarState.selectedDay");
    expect(pageSrc).toContain("calendarMarkers={calendarMarkers}");
    expect(pageSrc).toContain("markers={calendarMarkers}");
    expect((pageSrc.match(/loadVictoryWinMonthMarkersForUser\(/g) ?? []).length).toBe(1);
    expect(pageSrc).not.toContain("goalsDay=");
    const calendarSrc = fs.readFileSync(
      path.join(process.cwd(), "src/components/VictoryCalendarSection.tsx"),
      "utf8"
    );
    expect(calendarSrc).not.toContain("VictoryRoomSectionShell");
    expect(calendarSrc).not.toContain('title="Victory Calendar"');
    expect(calendarSrc).not.toContain("Your victories, one day at a time.");
    const recentSrc = fs.readFileSync(
      path.join(process.cwd(), "src/components/VictoryRecentProofSection.tsx"),
      "utf8"
    );
    expect(recentSrc).toContain('title="Your Victories"');
    expect(recentSrc).toContain("VictorySummaryCounts");
    expect(recentSrc).toContain("{calendar}");
    expect((recentSrc.match(/<VictoryProudMomentsEditChrome/g) ?? []).length).toBe(1);
    expect(recentSrc).not.toContain("betweenToolbarAndList");
    expect(recentSrc).not.toContain("toolbarSectionTitle");
  });

  it("keeps a single page H1 outside the foundation card", () => {
    const headerMatches = pageSrc.match(/<h1\b/g) ?? [];
    expect(headerMatches).toHaveLength(1);
    const h1 = pageSrc.indexOf("<h1");
    const top = pageSrc.indexOf("<VictoryRoomTopCard");
    const wins = pageSrc.indexOf("<VictoryRecentProofSection");
    expect(h1).toBeGreaterThan(-1);
    expect(top).toBeGreaterThan(h1);
    expect(wins).toBeGreaterThan(top);
    expect(pageSrc).toContain(">Victory Room<");
    expect(pageSrc).toContain("VictoryRoomInfoButton");
    expect(pageSrc).not.toContain("memberLocalDateLabel");
    expect(pageSrc).not.toContain("readSavedAndHistoricalGoals");
    expect(pageSrc).not.toContain("countActiveGoalWinsForCommitments");
    expect(pageSrc).not.toContain("PROUD_MOMENT_STAT_QUOTE");
    expect(pageSrc).not.toContain("Build your identity one day at a time.");
    const infoSrc = fs.readFileSync(
      path.join(process.cwd(), "src/components/VictoryRoomInfoButton.tsx"),
      "utf8"
    );
    expect(infoSrc).toContain("PROUD_MOMENT_STAT_QUOTE");
    expect(infoSrc).toContain("— Pat Summitt");
    expect(infoSrc).toContain("personal stack of evidence for who you");
    expect(PROUD_MOMENT_STAT_QUOTE).toBe(
      "Confidence comes from seeing a stack of evidence from your own life that proves what you’re capable of."
    );
    expect(PROUD_MOMENT_STAT_QUOTE).not.toContain("Pat Summitt");
    expect(pageSrc).not.toContain("vrSectionSubtitle");
    expect(pageSrc).not.toContain("A place to remember who you&apos;re becoming");
    expect(pageSrc).not.toContain("saved from your");
    expect(pageSrc).not.toContain("real choices.");
    expect(pageSrc).not.toContain("mt-1.5 mb-6 max-w-2xl text-sm text-stone-400 sm:mb-8 sm:text-base");
    expect(pageSrc).toContain("mb-5 sm:mb-6");
    const topCard = fs.readFileSync(
      path.join(process.cwd(), "src/components/VictoryRoomTopCard.tsx"),
      "utf8"
    );
    expect(topCard).not.toContain("<h1");
    expect(topCard).not.toContain(">Victory Room<");
  });
});

describe("Victory Room widget reflection handoff", () => {
  const pageSrc = fs.readFileSync(
    path.join(process.cwd(), "src/app/dashboard/victory-room/page.tsx"),
    "utf8"
  );

  it("opens only an exact owned Main Goal on the explicitly requested valid day", () => {
    expect(pageSrc).toContain("reflectGoal?: string | string[]");
    expect(pageSrc).toContain("typeof args.requestedReflectGoal !== \"string\"");
    expect(pageSrc).toContain("isGoalUuid(goalId)");
    expect(pageSrc).toContain("typeof args.requestedDay !== \"string\"");
    expect(pageSrc).toContain("!isValidOccurredOnDateKey(requestedDay) || requestedDay > args.todayKey");
    expect(pageSrc).toContain("requestedDay !== args.selectedDay");
    expect(pageSrc).toContain("args.activeGoalIds.some((id) => id.toLowerCase() === goalId)");
    expect(pageSrc).toContain("requestedDay: params.day");
    expect(pageSrc).toContain("requestedReflectGoal: params.reflectGoal");
    expect(pageSrc).toContain("expandReflectionGoalId={expandReflectionGoalId}");
    expect(pageSrc).not.toContain("Coach Pat may use");
    expect(pageSrc).not.toContain("/api/v2/goals/day-reflection");
  });
});

describe("Victory Room widget installation guidance", () => {
  const pageSrc = fs.readFileSync(
    path.join(process.cwd(), "src/app/dashboard/victory-room/page.tsx"),
    "utf8"
  );
  const goalsSrc = fs.readFileSync(
    path.join(process.cwd(), "src/components/VictoryRoomActiveGoals.tsx"),
    "utf8"
  );
  const guideSrc = fs.readFileSync(
    path.join(process.cwd(), "src/components/VictoryRoomWidgetInstallGuide.tsx"),
    "utf8"
  );

  it("places the shared guide beneath My Main Goals and the first-win reminder near Your Victories", () => {
    const mainGoals = goalsSrc.indexOf('aria-labelledby="my-goals-heading"');
    const guide = goalsSrc.indexOf("<VictoryRoomWidgetInstallGuide");
    const otherGoals = goalsSrc.indexOf('aria-labelledby="other-goals-heading"');
    expect(mainGoals).toBeGreaterThan(-1);
    expect(guide).toBeGreaterThan(mainGoals);
    expect(otherGoals).toBeGreaterThan(guide);
    const top = pageSrc.indexOf("<VictoryRoomTopCard");
    const reminder = pageSrc.indexOf("<VictoryRoomFirstWinWidgetReminder");
    const wins = pageSrc.indexOf("<VictoryRecentProofSection");
    expect(reminder).toBeGreaterThan(top);
    expect(wins).toBeGreaterThan(reminder);
    expect(pageSrc).toContain("loadRetainedGoalWinPresenceForUser");
    expect(pageSrc).toContain("totalActiveGoalWins");
    expect(pageSrc).toContain("shouldShowFirstWinWidgetReminder");
    expect(guideSrc).toContain("Your goals. Right on your Home Screen.");
    expect(guideSrc).toContain("Add the Summitt Mindset widget.");
    expect(guideSrc).toContain("Nice work! Keep that momentum going with your Home Screen widget.");
    expect(guideSrc).toContain("How to add the widget");
    expect(guideSrc).toContain("https://apps.apple.com/us/app/summitt-mindset/id6795223891");
    expect(guideSrc).toContain("https://play.google.com/store/apps/details?id=com.summittmindset.app");
    expect(guideSrc).not.toContain("Add to Home Screen");
  });

  it("keeps Goal Win and reflection controls on the Main Goals list", () => {
    expect(goalsSrc).toContain("GoalDayCircleButton");
    expect(goalsSrc).toContain("submitGoalDayCompletion");
    expect(goalsSrc).toContain("GoalDayReflection");
    expect(goalsSrc).toContain("GoalDayRemovalChooser");
    expect(pageSrc).toContain("loadPublicVictoryWinsForUser");
    expect(pageSrc).not.toContain("/api/v2/goals/day-completion");
    expect(pageSrc).not.toContain("submitGoalDayCompletion");
  });
});

describe("Victory Room first-win historical read isolation", () => {
  beforeEach(() => {
    retainedGoalWinRead.mockReset();
    publicWinsRead.mockReset();
    publicWinsRead.mockResolvedValue(publicWins(1));
    retainedGoalWinRead.mockResolvedValue("one");
    userAgentState.value =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15";
    nativePlatformState.value = "none";
  });

  it("shows the reminder after a successful eligible historical read", async () => {
    const html = await renderVictoryRoom();
    expect(retainedGoalWinRead).toHaveBeenCalledTimes(1);
    expect(retainedGoalWinRead).toHaveBeenCalledWith("user_member");
    expect(html).toContain("Victory Room");
    expect(html).toContain("Your goals. Right on your Home Screen.");
    expect(html).toContain("Nice work! Keep that momentum going with your Home Screen widget.");
    expect(html).toContain("How to add the widget");
    expect(html).toContain("Walk after lunch");
  });

  it("suppresses only the reminder when the historical read throws", async () => {
    retainedGoalWinRead.mockRejectedValue(new Error("historical read failed"));
    const html = await renderVictoryRoom();
    expect(retainedGoalWinRead).toHaveBeenCalledTimes(1);
    expect(html).toContain("Victory Room");
    expect(html).toContain("Your goals. Right on your Home Screen.");
    expect(html).toContain("Walk after lunch");
    expect(html).not.toContain("Nice work! Keep that momentum going with your Home Screen widget.");
  });

  it("skips the historical read for an ineligible desktop audience", async () => {
    userAgentState.value =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
    const html = await renderVictoryRoom();
    expect(retainedGoalWinRead).not.toHaveBeenCalled();
    expect(html).toContain("Victory Room");
    expect(html).toContain("Walk after lunch");
    expect(html).not.toContain("Your goals. Right on your Home Screen.");
    expect(html).not.toContain("Nice work! Keep that momentum going with your Home Screen widget.");
  });

  it("skips the historical read when the active overall Goal Win count is not one", async () => {
    publicWinsRead.mockResolvedValue(publicWins(2));
    const html = await renderVictoryRoom();
    expect(retainedGoalWinRead).not.toHaveBeenCalled();
    expect(html).toContain("Victory Room");
    expect(html).toContain("Your goals. Right on your Home Screen.");
    expect(html).not.toContain("Nice work! Keep that momentum going with your Home Screen widget.");
  });
});

describe("Victory Room Proud Moments vocabulary", () => {
  const files = [
    "src/components/Navbar.tsx",
    "src/components/VictoryRoomTopCard.tsx",
    "src/components/VictoryRecentProofSection.tsx",
    "src/components/VictoryCalendarSection.tsx",
    "src/components/VictoryCalendarGrid.tsx",
    "src/components/VictoryAllProofSection.tsx",
    "src/components/VictorySeasonWinsSection.tsx",
    "src/components/VictorySeasonsSection.tsx",
    "src/components/VictoryWinCard.tsx",
    "src/components/VictoryWinCardActions.tsx",
    "src/components/VictoryProudMomentsEditChrome.tsx",
    "src/components/VictorySummaryCounts.tsx",
    "src/components/VictoryWinMediaImage.tsx",
    "src/components/VictoryPatReadSection.tsx",
    "src/app/dashboard/victory-room/page.tsx",
    "src/app/dashboard/victory-room/add-win/add-win-client.tsx",
    "src/app/dashboard/victory-room/wins/[winId]/edit/edit-win-client.tsx",
    "src/app/dashboard/victory-room/seasons/[seasonId]/page.tsx",
  ];

  function read(rel: string) {
    return fs.readFileSync(path.join(process.cwd(), rel), "utf8");
  }

  it("keeps Victory Room as the product name in nav and H1", () => {
    expect(read("src/components/Navbar.tsx")).toContain('label: "Victory Room"');
    expect(read("src/app/dashboard/victory-room/page.tsx")).toContain(">Victory Room<");
    expect(read("src/components/VictoryRoomTopCard.tsx")).not.toContain(">Victory Room<");
    expect(read("src/components/VictoryPatReadSection.tsx")).toContain("What I'm proud of");
  });

  it("does not keep retired Win archive labels in production Victory Room UI", () => {
    const forbidden = [
      "Your Wins",
      "Add a Win",
      "All Wins",
      "View all Wins",
      "No Wins yet",
      "Edit Win",
      "Delete Win",
      "Delete this Win?",
      "Win actions",
      "Save Win",
      "Saving Win",
      "Your Win was saved",
      "Overall only",
      "Wins from this season",
    ];
    for (const rel of files) {
      const src = read(rel);
      for (const phrase of forbidden) {
        expect(src, `${rel} still contains ${JSON.stringify(phrase)}`).not.toContain(phrase);
      }
    }
  });
});

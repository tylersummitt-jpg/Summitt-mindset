import { beforeEach, describe, expect, it, vi } from "vitest";
import { utcInstantForLocalMinute } from "@/lib/sms-proactive-schedule";
import type { SmsWeeklySchedule } from "@/lib/sms-account-schedule";
import { defaultWeeklySchedule } from "@/lib/sms-account-schedule";

const USER = "user_cross";

const h = vi.hoisted(() => ({
  batches: [] as Array<Record<string, any>>,
  events: [] as Array<Record<string, any>>,
  eventError: false,
  audienceError: false,
  audienceZone: "America/New_York" as string | null,
  clerkThrows: false,
  clerkUsers: [] as Array<{ id: string; public_metadata?: { timezone?: string } }>,
  preference: null as Record<string, unknown> | null,
  members: [] as Array<Record<string, unknown>>,
  enabled: [] as Array<Record<string, unknown>>,
  holdSid: null as string | null,
  drafts: [] as Array<Record<string, unknown>>,
  generations: [] as Array<Record<string, unknown>>,
  discovery: null as Record<string, unknown> | null,
  loadAudience: vi.fn(async () => h.members),
  generateMorning: vi.fn(),
  generateEvening: vi.fn(),
  sendable: vi.fn(),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from(table: string) {
      const filters: Array<{ op: string; column: string; value: unknown }> = [];
      let mode: "list" | "single" = "list";
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.select = chain;
      builder.eq = (column: string, value: unknown) => {
        filters.push({ op: "eq", column, value });
        return builder;
      };
      builder.in = (column: string, value: unknown) => {
        filters.push({ op: "in", column, value });
        return builder;
      };
      builder.is = chain;
      builder.or = chain;
      builder.order = chain;
      builder.limit = chain;
      builder.gt = chain;
      builder.range = chain;
      builder.maybeSingle = () => {
        mode = "single";
        return builder;
      };
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(readTable(table, filters, mode)).then(resolve, reject);
      return builder;
    },
    rpc(name: string, args: Record<string, any>) {
      if (name === "tto_generation_batch_open") {
        const row = {
          id: `${args.p_send_slot}:${args.p_batch_date}`,
          batch_date: args.p_batch_date,
          send_slot: args.p_send_slot,
          opened_trigger: args.p_opened_trigger,
          window_ends_at: args.p_window_ends_at,
          started_at: "2026-12-01T00:00:00.000Z",
          initial_completed_at: null,
          initial_completed_trigger: null,
          relevant_member_count: args.p_relevant_member_count,
          scheduled_member_count: args.p_scheduled_member_count,
          scheduled_occurrence_count: args.p_scheduled_occurrence_count,
          occurrences: args.p_occurrences,
          non_scheduled: args.p_non_scheduled,
        };
        h.batches.push(row);
        return Promise.resolve({ data: row, error: null });
      }
      if (name === "tto_generation_batch_patch") {
        const row = h.batches.find(
          (batch) => batch.batch_date === args.p_batch_date && batch.send_slot === args.p_send_slot
        );
        if (!row) return Promise.resolve({ data: null, error: { message: "missing_batch" } });
        for (const patch of args.p_patches ?? []) {
          const index = row.occurrences.findIndex(
            (occurrence: Record<string, unknown>) =>
              occurrence.clerk_user_id === patch.clerk_user_id &&
              occurrence.member_local_date === patch.member_local_date
          );
          if (index >= 0) row.occurrences[index] = { ...row.occurrences[index], ...patch };
          else row.occurrences.push(patch);
        }
        for (const appended of args.p_append ?? []) row.occurrences.push(appended);
        row.scheduled_occurrence_count = row.occurrences.length;
        return Promise.resolve({ data: row, error: null });
      }
      if (name === "tto_reconsideration_conversation_discovery") {
        return Promise.resolve({ data: h.discovery, error: null });
      }
      if (name === "tto_claim_scheduled_generation") {
        return Promise.resolve({
          data: {
            outcome: "claimed",
            generation_id: "gen-cross",
            claim_expires_at: new Date(Date.now() + 60_000).toISOString(),
            reason: null,
          },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: null });
    },
  },
}));

vi.mock("@/lib/clerk-rest", () => ({
  getClerkUser: async (id: string) => {
    if (h.clerkThrows) throw new Error("clerk_down");
    const user = h.clerkUsers.find((item) => item.id === id);
    if (!user) throw new Error("clerk_missing");
    return user;
  },
  listClerkUsersByIds: async (ids: string[]) => {
    if (h.clerkThrows) throw new Error("clerk_down");
    return h.clerkUsers.filter((user) => ids.includes(user.id));
  },
}));

vi.mock("@/lib/sms-audience-sync", () => ({
  loadEnabledSubscribedSmsAudience: async () => ({ ok: true as const, rows: h.enabled }),
}));

vi.mock("@/lib/v2-sms-comms-preferences", async () => {
  const actual = await vi.importActual<typeof import("@/lib/v2-sms-comms-preferences")>(
    "@/lib/v2-sms-comms-preferences"
  );
  return {
    ...actual,
    readV2UserSmsCommsPreferences: async () =>
      h.preference ? { ok: true as const, row: h.preference } : { ok: true as const, row: null },
    readSchedulingPreferencesByClerkIds: async (ids: string[]) => ({
      ok: true as const,
      rows: new Map(h.preference ? ids.map((id) => [id, h.preference]) : []),
    }),
  };
});

vi.mock("@/lib/tyler-text-overview-admin", async () => {
  const actual = await vi.importActual<typeof import("@/lib/tyler-text-overview-admin")>(
    "@/lib/tyler-text-overview-admin"
  );
  return {
    ...actual,
    loadSendableTylerTextOverviewAudienceMembers: (...args: unknown[]) => h.loadAudience(...args),
    readMemberSmsSendability: (...args: unknown[]) => h.sendable(...args),
  };
});

vi.mock("@/lib/tyler-text-overview-generate", async () => {
  const actual = await vi.importActual<typeof import("@/lib/tyler-text-overview-generate")>(
    "@/lib/tyler-text-overview-generate"
  );
  return {
    ...actual,
    generateTylerTextOverviewDraftForUser: (...args: unknown[]) => h.generateMorning(...args),
    generateTylerTextOverviewEveningPreviewForUser: (...args: unknown[]) => h.generateEvening(...args),
  };
});

vi.mock("@/lib/lifetime-memory", async () => {
  const actual = await vi.importActual<typeof import("@/lib/lifetime-memory")>("@/lib/lifetime-memory");
  return {
    ...actual,
    processMemberMemoryIndexQueue: vi.fn(async () => undefined),
  };
});

function readTable(
  table: string,
  filters: Array<{ op: string; column: string; value: unknown }>,
  mode: "list" | "single"
) {
  if (table === "v2_commitment") return { data: [], error: null, count: 0 };
  if (table === "sms_inbound_coach_jobs") {
    return { data: h.holdSid ? { message_sid: h.holdSid } : null, error: null };
  }
  if (table === "sms_send_events") {
    if (h.eventError) return { data: null, error: { message: "send_event_read_failed" } };
    const rows = h.events.filter((event) =>
      filters.every((filter) =>
        filter.op === "eq"
          ? event[filter.column] === filter.value
          : filter.op === "in"
            ? (filter.value as unknown[]).includes(event[filter.column])
            : true
      )
    );
    return { data: rows, error: null };
  }
  if (table === "sms_audience") {
    if (h.audienceError) return { data: null, error: { message: "audience_read_failed" } };
    const rows = [
      {
        clerk_user_id: USER,
        timezone: h.audienceZone,
        phone_number: "+15555550123",
        sms_enabled: true,
        stopped_at: null,
        summitt_subscribed: true,
      },
    ].filter((row) =>
      filters.every((filter) =>
        filter.op === "eq"
          ? row[filter.column as keyof typeof row] === filter.value
          : filter.op === "in"
            ? (filter.value as unknown[]).includes(row[filter.column as keyof typeof row])
            : true
      )
    );
    return mode === "single"
      ? { data: rows[0] ?? null, error: null }
      : { data: rows, error: null };
  }
  if (table === "sms_daily_drafts") {
    const rows = h.drafts.filter((row) =>
      filters.every((filter) =>
        filter.op === "eq"
          ? row[filter.column] === filter.value
          : filter.op === "in"
            ? (filter.value as unknown[]).includes(row[filter.column])
            : true
      )
    );
    return { data: rows, error: null };
  }
  if (table === "sms_daily_draft_generations") {
    const rows = h.generations.filter((row) =>
      filters.every((filter) =>
        filter.op === "eq"
          ? row[filter.column] === filter.value
          : filter.op === "in"
            ? (filter.value as unknown[]).includes(row[filter.column])
            : true
      )
    );
    return { data: rows, error: null };
  }
  if (table === "sms_tto_generation_batches") {
    const rows = h.batches.filter((batch) =>
      filters.every((filter) =>
        filter.op === "eq"
          ? batch[filter.column] === filter.value
          : filter.op === "in"
            ? (filter.value as unknown[]).includes(batch[filter.column])
            : true
      )
    );
    return mode === "single"
      ? { data: rows[0] ?? null, error: null }
      : { data: rows, error: null };
  }
  return { data: [], error: null, count: 0 };
}

function ymd(date: Date, zone = "America/New_York"): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function addDays(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  const utc = new Date(Date.UTC(year!, month! - 1, date! + days));
  return utc.toISOString().slice(0, 10);
}

function weekday(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date!)).getUTCDay();
}

function onOrAfter(start: string, target: number): string {
  let cursor = start;
  for (let step = 0; step < 7; step += 1) {
    if (weekday(cursor) === target) return cursor;
    cursor = addDays(cursor, 1);
  }
  return cursor;
}

function atZone(day: string, minute: number, zone = "America/New_York"): Date {
  const instant = utcInstantForLocalMinute(day, minute, zone);
  if (!instant) throw new Error(`missing instant ${day} ${minute} ${zone}`);
  return new Date(instant);
}

function week(days: Partial<SmsWeeklySchedule>): SmsWeeklySchedule {
  const schedule = defaultWeeklySchedule();
  for (const key of Object.keys(schedule) as (keyof SmsWeeklySchedule)[]) schedule[key] = null;
  return { ...schedule, ...days };
}

function preference(schedule: SmsWeeklySchedule, extra: Record<string, unknown> = {}) {
  h.preference = {
    clerk_user_id: USER,
    pause_until: null,
    pause_reason_category: null,
    cadence_override: null,
    weekend_send_policy: null,
    preferred_send_window: null,
    preferred_local_hour: null,
    source_message_sid: null,
    resume_prompt_sent_at: null,
    weekly_schedule: schedule,
    weekly_schedule_invalid: false,
    schedule_timezone: "America/New_York",
    pause_indefinite: false,
    created_at: "",
    updated_at: "",
    ...extra,
  };
}

function member() {
  h.members = [
    {
      clerkUserId: USER,
      phoneNumber: "+15555550123",
      timezone: h.audienceZone,
      preferredName: "Alex",
      activeGoals: [],
      textingPreferenceNote: null,
    },
  ];
  h.enabled = [
    {
      clerk_user_id: USER,
      timezone: h.audienceZone,
      phone_number: "+15555550123",
      sms_enabled: true,
      stopped_at: null,
      summitt_subscribed: true,
    },
  ];
}

function seedOccurrence(args: {
  batchDate: string;
  slot: "morning" | "evening_checkin";
  memberLocalDate: string;
  minute: number;
  zone?: string;
  state?: string;
}) {
  const zone = args.zone ?? "America/New_York";
  h.batches.push({
    id: `${args.slot}:${args.batchDate}`,
    batch_date: args.batchDate,
    send_slot: args.slot,
    opened_trigger: "automatic_schedule",
    window_ends_at: "2026-12-01T00:00:00.000Z",
    started_at: "2026-12-01T00:00:00.000Z",
    initial_completed_at: null,
    initial_completed_trigger: null,
    relevant_member_count: 1,
    scheduled_member_count: 1,
    scheduled_occurrence_count: 1,
    occurrences: [
      {
        clerk_user_id: USER,
        member_local_date: args.memberLocalDate,
        utc_instant: utcInstantForLocalMinute(args.memberLocalDate, args.minute, zone),
        selected_local_minute: args.minute,
        effective_local_minute: args.minute,
        time_zone: zone,
        state: args.state ?? "ineligible",
        initial_set: true,
        claim_owner_id: null,
        claim_expires_at: null,
        detail: "no_longer_in_batch",
      },
    ],
    non_scheduled: [],
  });
}

function generatedBodies(): string[] {
  return [...h.generateMorning.mock.calls, ...h.generateEvening.mock.calls].map(() => "called");
}

describe("cross-TTO recovery execution", () => {
  const start = ymd(new Date(Date.now() + 10 * 24 * 60 * 60 * 1000));
  const thursday = onOrAfter(start, 4);
  const tuesday = onOrAfter(thursday, 2) > thursday ? onOrAfter(addDays(thursday, 1), 2) : onOrAfter(thursday, 2);
  const friday = addDays(thursday, 1);

  beforeEach(() => {
    process.env.TYLER_TEXT_OVERVIEW_ENABLED = "true";
    h.batches = [];
    h.events = [];
    h.eventError = false;
    h.audienceError = false;
    h.audienceZone = "America/New_York";
    h.clerkThrows = false;
    h.clerkUsers = [{ id: USER, public_metadata: {} }];
    h.preference = null;
    h.members = [];
    h.enabled = [];
    h.holdSid = null;
    h.drafts = [];
    h.generations = [];
    h.discovery = null;
    h.loadAudience.mockReset();
    h.loadAudience.mockImplementation(async () => h.members);
    h.generateMorning.mockReset();
    h.generateEvening.mockReset();
    h.sendable.mockReset();
    h.generateMorning.mockResolvedValue({
      ok: true,
      draftForDayKey: thursday,
      generationId: "gen-morning",
      body: "Fresh morning draft for this delivery.",
      machineShouldSend: true,
      writerPromptPath: null,
      supersedeFailed: false,
    });
    h.generateEvening.mockResolvedValue({
      ok: true,
      draftForDayKey: thursday,
      generationId: "gen-evening",
      body: "Fresh evening draft for this delivery.",
      machineShouldSend: true,
      writerPromptPath: null,
      supersedeFailed: false,
    });
    h.sendable.mockImplementation(async () => ({
      ok: true,
      sendable: true,
      timezone: h.audienceZone,
    }));
    member();
  });

  it("keeps Tuesday morning and Thursday evening on their owners", async () => {
    const { resolveProactiveSchedule } = await import("@/lib/sms-proactive-schedule");
    const schedule = week({ tuesday: 6 * 60, thursday: 20 * 60 });
    const read = {
      ok: true as const,
      row: {
        weekly_schedule: schedule,
        schedule_timezone: "America/New_York",
        pause_indefinite: false,
        pause_until: null,
        cadence_override: null,
        weekend_send_policy: null,
      },
    };
    const morning = resolveProactiveSchedule({
      preferenceRead: read,
      clerkTimezone: null,
      audienceTimezone: "America/New_York",
      memberLocalDate: tuesday,
      proactiveDeliveryAllowed: true,
    });
    const evening = resolveProactiveSchedule({
      preferenceRead: read,
      clerkTimezone: null,
      audienceTimezone: "America/New_York",
      memberLocalDate: thursday,
      proactiveDeliveryAllowed: true,
    });
    expect(morning).toMatchObject({ kind: "scheduled", owner: "morning", batchDate: tuesday, timeZone: "America/New_York" });
    expect(evening).toMatchObject({ kind: "scheduled", owner: "evening", batchDate: thursday, timeZone: "America/New_York" });
  });

  it("creates the evening occurrence after the evening window has closed", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    preference(week({ thursday: 20 * 60 }));
    seedOccurrence({ batchDate: thursday, slot: "morning", memberLocalDate: thursday, minute: 6 * 60 });
    const now = atZone(thursday, 11 * 60);
    const result = await runAutomaticScheduledGeneration({ now });
    expect(result.status).toBe(200);
    expect(h.generateEvening).toHaveBeenCalledTimes(1);
    expect(h.generateMorning).not.toHaveBeenCalled();
    const created = h.batches.find((batch) => batch.send_slot === "evening_checkin" && batch.batch_date === thursday);
    const occurrence = created?.occurrences.find(
      (item: Record<string, unknown>) => item.member_local_date === thursday && item.state === "generated"
    );
    expect(occurrence?.time_zone).toBe("America/New_York");
    expect(occurrence?.selected_local_minute).toBe(20 * 60);
    expect(h.generateEvening.mock.calls[0]?.[0]?.draftForDayKey).toBe(thursday);
  });

  it("creates the morning occurrence after the morning window has closed", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    preference(week({ friday: 6 * 60 }));
    seedOccurrence({
      batchDate: friday,
      slot: "evening_checkin",
      memberLocalDate: friday,
      minute: 20 * 60,
    });
    const now = atZone(thursday, 22 * 60);
    const result = await runAutomaticScheduledGeneration({ now });
    expect(result.status).toBe(200);
    expect(h.generateMorning).toHaveBeenCalledTimes(1);
    expect(h.generateEvening).not.toHaveBeenCalled();
    const created = h.batches.find((batch) => batch.send_slot === "morning" && batch.batch_date === friday);
    expect(
      created?.occurrences.some(
        (item: Record<string, unknown>) => item.member_local_date === friday && item.state === "generated"
      )
    ).toBe(true);
  });

  it("does not let the old occurrence deliver after ownership changes", async () => {
    const { revalidatePendingOccurrence } = await import("@/lib/tto-scheduled-generate");
    const old = {
      clerkUserId: USER,
      memberLocalDate: thursday,
      utcInstant: atZone(thursday, 6 * 60).toISOString(),
      selectedLocalMinute: 6 * 60,
      effectiveLocalMinute: 6 * 60,
      timeZone: "America/New_York",
      state: "pending" as const,
      initialSet: true,
      claimOwnerId: null,
      claimExpiresAt: null,
      detail: null,
    };
    preference(week({ thursday: 20 * 60 }));
    const result = await revalidatePendingOccurrence({
      occurrence: old,
      owner: "morning",
      batchDate: thursday,
      now: atZone(thursday, 11 * 60),
    });
    expect(result).toEqual({ action: "ineligible", reason: "no_longer_in_batch" });
  });

  it("lets the open destination window create the occurrence once", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    preference(week({ thursday: 20 * 60 }));
    seedOccurrence({ batchDate: thursday, slot: "morning", memberLocalDate: thursday, minute: 6 * 60 });
    const now = atZone(thursday, 7 * 60);
    const result = await runAutomaticScheduledGeneration({ now });
    expect(result.body.active).toBe(true);
    expect(result.body.owner).toBe("evening");
    expect(h.generateEvening).toHaveBeenCalledTimes(1);
    expect(h.generateMorning).not.toHaveBeenCalled();
  });

  it("does not generate before the destination window opens", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    preference(week({ thursday: 20 * 60 }));
    seedOccurrence({ batchDate: thursday, slot: "morning", memberLocalDate: thursday, minute: 6 * 60 });
    const now = atZone(addDays(thursday, -1), 10 * 60);
    await runAutomaticScheduledGeneration({ now });
    expect(generatedBodies()).toEqual([]);
  });

  it("does not create a late send after the destination delivery", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    const { evaluateScheduledDeliveryGrace } = await import("@/lib/daily-sms-scheduling");
    preference(week({ thursday: 20 * 60 }));
    seedOccurrence({ batchDate: thursday, slot: "morning", memberLocalDate: thursday, minute: 6 * 60 });
    const now = atZone(thursday, 21 * 60);
    await runAutomaticScheduledGeneration({ now });
    expect(generatedBodies()).toEqual([]);
    const grace = evaluateScheduledDeliveryGrace({
      now,
      utcInstant: atZone(thursday, 20 * 60).toISOString(),
      memberLocalDate: thursday,
      timeZone: "America/New_York",
    });
    expect(grace).toEqual({ due: false, reason: "grace_elapsed" });
  });

  it("does not replace a delivery that is already sent or provider-attempted", async () => {
    const { runAutomaticScheduledGeneration, scheduledMemberLocalDeliveryIsClosed } = await import(
      "@/lib/tto-scheduled-generate"
    );
    preference(week({ thursday: 20 * 60 }));
    seedOccurrence({ batchDate: thursday, slot: "morning", memberLocalDate: thursday, minute: 6 * 60 });
    h.events = [
      {
        clerk_user_id: USER,
        status: "sent",
        message_sid: "SMclosed",
        day_key: thursday,
        send_slot: "morning",
        metadata: { member_local_date: thursday },
      },
    ];
    await runAutomaticScheduledGeneration({ now: atZone(thursday, 11 * 60) });
    expect(generatedBodies()).toEqual([]);
    expect(
      scheduledMemberLocalDeliveryIsClosed(h.events[0]!, thursday)
    ).toBe(true);

    h.events = [
      {
        clerk_user_id: USER,
        status: "send_failed",
        message_sid: null,
        day_key: thursday,
        send_slot: "morning",
        metadata: { member_local_date: thursday, twilio_send_attempted: true },
      },
    ];
    await runAutomaticScheduledGeneration({ now: atZone(thursday, 11 * 60) });
    expect(generatedBodies()).toEqual([]);
    expect(scheduledMemberLocalDeliveryIsClosed(h.events[0]!, thursday)).toBe(true);
  });

  it("still recovers a proven pre-provider failure", async () => {
    const { runAutomaticScheduledGeneration, scheduledMemberLocalDeliveryIsClosed } = await import(
      "@/lib/tto-scheduled-generate"
    );
    preference(week({ thursday: 20 * 60 }));
    seedOccurrence({ batchDate: thursday, slot: "morning", memberLocalDate: thursday, minute: 6 * 60 });
    const event = {
      clerk_user_id: USER,
      status: "send_failed",
      message_sid: "",
      day_key: thursday,
      send_slot: "morning",
      metadata: { member_local_date: thursday, twilio_send_attempted: false, notes: "twilio_not_ready" },
    };
    h.events = [event];
    expect(scheduledMemberLocalDeliveryIsClosed(event, thursday)).toBe(false);
    await runAutomaticScheduledGeneration({ now: atZone(thursday, 11 * 60) });
    expect(h.generateEvening).toHaveBeenCalledTimes(1);
  });

  it("uses an audience time zone and does not turn a failed Clerk read into Eastern", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    h.audienceZone = "Pacific/Honolulu";
    member();
    preference(week({ thursday: 6 * 60 }), { schedule_timezone: null });
    seedOccurrence({
      batchDate: thursday,
      slot: "morning",
      memberLocalDate: thursday,
      minute: 6 * 60,
      zone: "America/New_York",
    });
    const now = atZone(thursday, 10 * 60 + 30);
    await runAutomaticScheduledGeneration({ now });
    expect(h.generateEvening).toHaveBeenCalledTimes(1);
    const created = h.batches.find((batch) => batch.send_slot === "evening_checkin");
    const occurrence = created?.occurrences.find(
      (item: Record<string, unknown>) => item.member_local_date === thursday && item.state === "generated"
    );
    expect(occurrence?.time_zone).toBe("Pacific/Honolulu");

    h.batches = [];
    h.generateEvening.mockClear();
    h.clerkThrows = true;
    seedOccurrence({
      batchDate: thursday,
      slot: "morning",
      memberLocalDate: thursday,
      minute: 6 * 60,
      zone: "America/New_York",
    });
    await runAutomaticScheduledGeneration({ now });
    expect(h.generateEvening).not.toHaveBeenCalled();
    expect(h.generateMorning).not.toHaveBeenCalled();
    expect(h.batches.some((batch) => batch.send_slot === "evening_checkin")).toBe(false);
  });

  it("moves a 9 PM Eastern delivery onto the next morning batch date", async () => {
    const { resolveProactiveSchedule } = await import("@/lib/sms-proactive-schedule");
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    const read = {
      ok: true as const,
      row: {
        weekly_schedule: week({ thursday: 21 * 60 }),
        schedule_timezone: "America/New_York",
        pause_indefinite: false,
        pause_until: null,
        cadence_override: null,
        weekend_send_policy: null,
      },
    };
    const resolved = resolveProactiveSchedule({
      preferenceRead: read,
      clerkTimezone: null,
      audienceTimezone: null,
      memberLocalDate: thursday,
      proactiveDeliveryAllowed: true,
    });
    expect(resolved).toMatchObject({
      kind: "scheduled",
      owner: "morning",
      batchDate: friday,
      memberLocalDate: thursday,
    });
    preference(week({ thursday: 21 * 60 }));
    seedOccurrence({
      batchDate: thursday,
      slot: "evening_checkin",
      memberLocalDate: thursday,
      minute: 20 * 60,
    });
    await runAutomaticScheduledGeneration({ now: atZone(thursday, 17 * 60) });
    expect(h.generateMorning).toHaveBeenCalledTimes(1);
    expect(h.generateEvening).not.toHaveBeenCalled();
    const created = h.batches.find((batch) => batch.send_slot === "morning" && batch.batch_date === friday);
    expect(created?.occurrences.some((item: Record<string, unknown>) => item.member_local_date === thursday)).toBe(
      true
    );

    h.generateMorning.mockClear();
    await runAutomaticScheduledGeneration({ now: atZone(thursday, 21 * 60 + 30) });
    expect(h.generateMorning).not.toHaveBeenCalled();
  });

  it("does not replace a closed delivery when the member zone changes", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    h.audienceZone = "Pacific/Honolulu";
    member();
    preference(week({ thursday: 6 * 60 }), { schedule_timezone: null });
    seedOccurrence({
      batchDate: thursday,
      slot: "morning",
      memberLocalDate: thursday,
      minute: 6 * 60,
    });
    h.events = [
      {
        clerk_user_id: USER,
        status: "sent",
        message_sid: "SMzone",
        day_key: thursday,
        send_slot: "morning",
        metadata: { member_local_date: thursday },
      },
    ];
    await runAutomaticScheduledGeneration({ now: atZone(thursday, 10 * 60 + 30) });
    expect(generatedBodies()).toEqual([]);
  });

  it("keeps Tyler transfer and does not copy a machine body", async () => {
    const { shouldTransferCrossOwnerSource } = await import("@/lib/tto-scheduled-generate");
    const tyler = {
      sourceDraftId: "draft-tyler",
      sourceGenerationId: "gen-tyler",
      sourceBodyHash: "hash",
      sourceEditedAt: "2026-12-04T15:00:00.000Z",
      sourceBodySource: "tyler_edit",
      sourceEditedByTyler: true,
    };
    expect(
      shouldTransferCrossOwnerSource({
        sourceIsTyler: true,
        source: tyler,
        targetIsTyler: false,
        targetEditedAt: null,
        evaluated: null,
      })
    ).toBe(true);
    expect(
      shouldTransferCrossOwnerSource({
        sourceIsTyler: false,
        source: { ...tyler, sourceEditedByTyler: false, sourceBodySource: "model" },
        targetIsTyler: false,
        targetEditedAt: null,
        evaluated: null,
      })
    ).toBe(false);
  });

  it("does not generate a second draft when recovery runs again", async () => {
    const { runAutomaticScheduledGeneration } = await import("@/lib/tto-scheduled-generate");
    preference(week({ thursday: 20 * 60 }));
    seedOccurrence({ batchDate: thursday, slot: "morning", memberLocalDate: thursday, minute: 6 * 60 });
    const now = atZone(thursday, 11 * 60);
    const first = await runAutomaticScheduledGeneration({ now });
    expect(first.body.ok).toBe(true);
    const instant = utcInstantForLocalMinute(thursday, 20 * 60, "America/New_York");
    h.drafts.push({
      id: "draft-evening",
      clerk_user_id: USER,
      draft_for_day_key: thursday,
      send_slot: "evening_checkin",
      status: "current",
      current_generation_id: "gen-evening",
      current_body_to_send: "Fresh evening draft for this delivery.",
      current_body_source: "machine",
      current_body_hash: "hash-evening",
      edited_by_tyler: false,
      edited_at: null,
    });
    h.generations.push({
      id: "gen-evening",
      generated_at: now.toISOString(),
      machine_no_send_reason: null,
      generation_metadata: {
        input_evidence: {
          succeeded: true,
          considered_source_ids: [],
          goal_text: "goals:v1 || future:v1",
          existing_body_sha256: null,
          existing_body_source: null,
          edited_by_tyler: false,
          edited_at: null,
          thread_tail: null,
          memory_boundary_epoch: 0,
          delivery: {
            utc_instant: instant,
            member_local_date: thursday,
            effective_local_minute: 20 * 60,
            time_zone: "America/New_York",
            send_slot: "evening_checkin",
            preference_updated_at: null,
          },
          attempt_id: "gen-evening",
        },
      },
    });
    h.discovery = { inbound: [], coach: [], proactive: [], weekly: [] };
    const second = await runAutomaticScheduledGeneration({ now });
    expect(h.generateEvening).toHaveBeenCalledTimes(1);
    const reconsideration = second.body.reconsideration as {
      skipped_unchanged?: number;
      error?: unknown;
      diagnostic?: { interpreter_calls?: number; unchanged?: number; conversation_discovery?: string };
    };
    expect(reconsideration.error).toBeNull();
    expect(reconsideration.diagnostic?.conversation_discovery).toBe("ok");
    expect(reconsideration.diagnostic?.interpreter_calls ?? 0).toBe(0);
    expect(reconsideration.skipped_unchanged ?? 0).toBeGreaterThan(0);
    const active = h.batches
      .flatMap((batch) => batch.occurrences)
      .filter(
        (occurrence: Record<string, unknown>) =>
          occurrence.member_local_date === thursday &&
          occurrence.state !== "expired" &&
          occurrence.state !== "ineligible" &&
          occurrence.state !== "failed"
      );
    const evening = active.filter((occurrence: Record<string, unknown>) => occurrence.time_zone === "America/New_York");
    expect(evening.length).toBe(1);
  });
});

describe("resume morning generation", () => {
  const start = ymd(new Date(Date.now() + 12 * 24 * 60 * 60 * 1000));
  const tuesday = onOrAfter(start, 2);
  const monday = addDays(tuesday, -1);

  beforeEach(() => {
    process.env.TYLER_TEXT_OVERVIEW_ENABLED = "true";
    h.batches = [];
    h.events = [];
    h.eventError = false;
    h.audienceError = false;
    h.audienceZone = "America/New_York";
    h.clerkThrows = false;
    h.clerkUsers = [{ id: USER, public_metadata: {} }];
    h.holdSid = null;
    h.drafts = [];
    h.generations = [];
    h.discovery = null;
    h.loadAudience.mockReset();
    h.loadAudience.mockImplementation(async () => h.members);
    h.generateMorning.mockReset();
    h.generateEvening.mockReset();
    h.sendable.mockReset();
    h.generateMorning.mockResolvedValue({
      ok: true,
      draftForDayKey: tuesday,
      generationId: "gen-resume",
      body: "Tuesday morning draft.",
      machineShouldSend: true,
      writerPromptPath: null,
      supersedeFailed: false,
    });
    h.generateEvening.mockResolvedValue({
      ok: true,
      draftForDayKey: tuesday,
      generationId: "gen-evening",
      body: "Evening draft.",
      machineShouldSend: true,
      writerPromptPath: null,
      supersedeFailed: false,
    });
    h.sendable.mockImplementation(async () => ({ ok: true, sendable: true, timezone: h.audienceZone }));
    member();
  });

  it("prepares a 6 AM text whose pause ends at local midnight", async () => {
    const { runAutomaticScheduledGeneration, revalidatePendingOccurrence } = await import(
      "@/lib/tto-scheduled-generate"
    );
    preference(week({
      monday: 6 * 60,
      tuesday: 6 * 60,
      wednesday: 6 * 60,
      thursday: 6 * 60,
      friday: 6 * 60,
      saturday: 6 * 60,
      sunday: 6 * 60,
    }), { pause_until: atZone(tuesday, 0).toISOString() });
    const now = atZone(monday, 17 * 60);
    const result = await runAutomaticScheduledGeneration({ now });
    expect(result.body.active).toBe(true);
    expect(result.body.owner).toBe("morning");
    expect(result.body.batch_date).toBe(tuesday);
    expect(h.generateMorning).toHaveBeenCalledTimes(1);
    expect(h.loadAudience).toHaveBeenCalledWith(expect.any(Date), { includeCurrentlyPaused: true });
    const occurrence = h.batches
      .find((batch) => batch.send_slot === "morning" && batch.batch_date === tuesday)
      ?.occurrences.find((item: Record<string, unknown>) => item.member_local_date === tuesday);
    expect(occurrence?.state).toBe("generated");
    const revalidated = await revalidatePendingOccurrence({
      occurrence: {
        clerkUserId: USER,
        memberLocalDate: tuesday,
        utcInstant: String(occurrence.utc_instant),
        selectedLocalMinute: 6 * 60,
        effectiveLocalMinute: 6 * 60,
        timeZone: "America/New_York",
        state: "generated",
        initialSet: true,
        claimOwnerId: null,
        claimExpiresAt: null,
        detail: null,
      },
      owner: "morning",
      batchDate: tuesday,
      now: atZone(tuesday, 5 * 60 + 30),
    });
    expect(revalidated.action).toBe("ready");
  });

  it("keeps an indefinite pause, a later pause, and a disabled weekday undelivered", async () => {
    const { resolveProactiveSchedule } = await import("@/lib/sms-proactive-schedule");
    const { runAutomaticScheduledGeneration: generate } = await import("@/lib/tto-scheduled-generate");
    const daily = week({
      monday: 6 * 60,
      tuesday: 6 * 60,
      wednesday: 6 * 60,
      thursday: 6 * 60,
      friday: 6 * 60,
      saturday: 6 * 60,
      sunday: 6 * 60,
    });
    const read = {
      ok: true as const,
      row: {
        weekly_schedule: daily,
        schedule_timezone: "America/New_York",
        pause_indefinite: true,
        pause_until: null,
        cadence_override: null,
        weekend_send_policy: null,
      },
    };
    expect(
      resolveProactiveSchedule({
        preferenceRead: read,
        clerkTimezone: null,
        audienceTimezone: null,
        memberLocalDate: tuesday,
        proactiveDeliveryAllowed: true,
      })
    ).toMatchObject({ kind: "unscheduled", reason: "pause_indefinite" });
    preference(daily, { pause_indefinite: true });
    await generate({ now: atZone(monday, 17 * 60) });
    expect(h.generateMorning).not.toHaveBeenCalled();

    h.batches = [];
    preference(daily, { pause_indefinite: false, pause_until: atZone(tuesday, 7 * 60).toISOString() });
    await generate({ now: atZone(monday, 17 * 60) });
    expect(h.generateMorning).not.toHaveBeenCalled();

    h.batches = [];
    preference(week({ monday: 6 * 60, wednesday: 6 * 60 }));
    await generate({ now: atZone(monday, 17 * 60) });
    expect(h.generateMorning).not.toHaveBeenCalled();
  });

  it("keeps consent, a stopped member, and an opt-out hold from producing a text", async () => {
    const { resolveProactiveSchedule } = await import("@/lib/sms-proactive-schedule");
    const { revalidatePendingOccurrence, runAutomaticScheduledGeneration } = await import(
      "@/lib/tto-scheduled-generate"
    );
    const { hasAwaitingSmsOptOutReview } = await import("@/lib/sms-opt-out-review-hold");
    const daily = week({ tuesday: 6 * 60 });
    expect(
      resolveProactiveSchedule({
        preferenceRead: {
          ok: true,
          row: {
            weekly_schedule: daily,
            schedule_timezone: "America/New_York",
            pause_indefinite: false,
            pause_until: null,
            cadence_override: null,
            weekend_send_policy: null,
          },
        },
        clerkTimezone: null,
        audienceTimezone: null,
        memberLocalDate: tuesday,
        proactiveDeliveryAllowed: false,
      })
    ).toMatchObject({ kind: "unscheduled", reason: "consent_ineligible" });

    h.members = [];
    h.enabled = [];
    preference(daily);
    await runAutomaticScheduledGeneration({ now: atZone(monday, 17 * 60) });
    expect(h.generateMorning).not.toHaveBeenCalled();

    const stopped = await revalidatePendingOccurrence({
      occurrence: {
        clerkUserId: USER,
        memberLocalDate: tuesday,
        utcInstant: atZone(tuesday, 6 * 60).toISOString(),
        selectedLocalMinute: 6 * 60,
        effectiveLocalMinute: 6 * 60,
        timeZone: "America/New_York",
        state: "pending",
        initialSet: true,
        claimOwnerId: null,
        claimExpiresAt: null,
        detail: null,
      },
      owner: "morning",
      batchDate: tuesday,
      now: atZone(monday, 17 * 60),
      loaded: {
        preferenceRead: { ok: true, row: h.preference as never },
        commitmentRead: { ok: true, commitment: null },
        clerkTimezone: null,
        clerkReadOk: true,
        audienceTimezone: "America/New_York",
        audienceUnreadable: false,
        historyByUser: new Map(),
        sms: { ok: true, sendable: false, reason: "stopped" },
      },
    });
    expect(stopped).toEqual({ action: "ineligible", reason: "stopped" });

    h.holdSid = "SMhold";
    expect(await hasAwaitingSmsOptOutReview(USER)).toBe(true);
    h.holdSid = null;
    expect(await hasAwaitingSmsOptOutReview(USER)).toBe(false);
  });
});

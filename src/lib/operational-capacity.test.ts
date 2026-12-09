import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { SCHEDULED_DAILY_DELIVERY_GRACE_MS } from "@/lib/daily-sms-scheduling";
import { indexClaimLimitForRemainingMs } from "@/lib/lifetime-memory";
import {
  dispatchCapacityLog,
  draftsStartedInOneTick,
  generationCapacityLog,
  inboundDrainMs,
  simulateConcentratedDispatch,
  simulateGenerationWindow,
  SMS_DISPATCH_CRON_INTERVAL_MS,
  SCHEDULED_GENERATION_WINDOW_MS,
} from "@/lib/operational-capacity";
import {
  SCHEDULED_SEND_CONCURRENCY,
  SCHEDULED_SEND_MEMBER_BUDGET_MS,
  SCHEDULED_SEND_TICK_BUDGET_MS,
} from "@/lib/tyler-text-overview-send";
import {
  TTO_GENERATE_ALL_CHUNK_USER_CAP,
  TTO_GENERATE_ALL_CONCURRENCY,
  TTO_GENERATE_ALL_TIME_BUDGET_MS,
  TTO_GENERATE_START_RESERVE_MS,
} from "@/lib/tyler-text-overview-generate-all";

const SIZES = [100, 250, 500, 1_000, 2_500] as const;
const DISPATCH_LATENCIES_MS = [2_000, 4_000, 8_000, 12_000, 25_000] as const;

function dispatchAt(members: number, perMemberMs: number) {
  return simulateConcentratedDispatch({
    members,
    perMemberMs,
    concurrency: SCHEDULED_SEND_CONCURRENCY,
    tickBudgetMs: SCHEDULED_SEND_TICK_BUDGET_MS,
    memberBudgetMs: SCHEDULED_SEND_MEMBER_BUDGET_MS,
    graceMs: SCHEDULED_DAILY_DELIVERY_GRACE_MS,
    cronIntervalMs: SMS_DISPATCH_CRON_INTERVAL_MS,
  });
}

function generateAt(members: number, perMemberMs: number, reconsiderationConsideredPerTick: number) {
  return simulateGenerationWindow({
    members,
    reconsiderationConsideredPerTick,
    perMemberMs,
    chunkCap: TTO_GENERATE_ALL_CHUNK_USER_CAP,
    concurrency: TTO_GENERATE_ALL_CONCURRENCY,
    tickBudgetMs: TTO_GENERATE_ALL_TIME_BUDGET_MS,
    startReserveMs: TTO_GENERATE_START_RESERVE_MS,
    windowMs: SCHEDULED_GENERATION_WINDOW_MS,
    cronIntervalMs: SMS_DISPATCH_CRON_INTERVAL_MS,
  });
}

describe("synthetic scheduled capacity", () => {
  it("uses the production dispatch and generation limits", () => {
    expect(SCHEDULED_SEND_CONCURRENCY).toBe(8);
    expect(SCHEDULED_SEND_TICK_BUDGET_MS).toBe(240_000);
    expect(SCHEDULED_SEND_MEMBER_BUDGET_MS).toBe(12_000);
    expect(SCHEDULED_DAILY_DELIVERY_GRACE_MS).toBe(15 * 60 * 1000);
    expect(TTO_GENERATE_ALL_CHUNK_USER_CAP).toBe(48);
    expect(TTO_GENERATE_ALL_CONCURRENCY).toBe(6);
    expect(TTO_GENERATE_ALL_TIME_BUDGET_MS).toBe(180_000);
    expect(TTO_GENERATE_START_RESERVE_MS).toBe(45_000);
    const vercel = readFileSync(join(process.cwd(), "vercel.json"), "utf8");
    expect(vercel).toContain('"/api/cron/daily-sms"');
    expect(vercel).toContain('"schedule": "*/5 * * * *"');
    expect(vercel).toContain('"/api/cron/tto-scheduled-generate"');
  });

  it("finishes a shared delivery instant for the next few hundred members at a few seconds each", () => {
    for (const members of [100, 250, 500] as const) {
      for (const latency of [2_000, 4_000, 8_000] as const) {
        const result = dispatchAt(members, latency);
        expect(result.expiredWithoutStart, `${members} at ${latency}ms`).toBe(0);
        expect(result.ticksInsideGrace).toBe(3);
      }
    }
  });

  it("does not finish 2500 members who share one instant when each send holds a worker for 4 seconds or more", () => {
    expect(dispatchAt(2_500, 2_000).expiredWithoutStart).toBe(0);
    expect(dispatchAt(2_500, 4_000).expiredWithoutStart).toBeGreaterThan(0);
    expect(dispatchAt(1_000, 12_000).expiredWithoutStart).toBeGreaterThan(0);
    expect(dispatchAt(500, 12_000).started).toBe(480);
    expect(dispatchAt(500, 12_000).expiredWithoutStart).toBe(20);
  });

  it("releases the worker at the member budget when the provider call is slower than 12 seconds", () => {
    const atBudget = dispatchAt(2_500, 12_000);
    const slower = dispatchAt(2_500, 25_000);
    expect(slower.started).toBe(atBudget.started);
    expect(slower.startedByTick[0]).toBe(8 * Math.floor(240_000 / 12_000));
  });

  it("gives later cron ticks only the members not started, and none after grace", () => {
    const result = dispatchAt(1_000, 12_000);
    expect(result.startedByTick).toEqual([160, 160, 160]);
    expect(result.expiredWithoutStart).toBe(1_000 - 480);
    expect(result.ticksInsideGrace).toBe(3);
  });

  it("finishes draft generation for 1000 members across the five-hour window when reconsideration is idle", () => {
    expect(generateAt(100, 25_000, 0).unfinished).toBe(0);
    expect(generateAt(250, 25_000, 0).unfinished).toBe(0);
    expect(generateAt(500, 25_000, 0).unfinished).toBe(0);
    expect(generateAt(1_000, 25_000, 0).unfinished).toBe(0);
    expect(generateAt(2_500, 10_000, 0).unfinished).toBe(0);
  });

  it("leaves 2500 drafts unfinished at the stated 25-second member, and leaves zero new drafts when reconsideration takes the cap", () => {
    const slow = generateAt(2_500, 25_000, 0);
    expect(slow.startsPerTick).toBe(draftsStartedInOneTick({
      waiting: 2_500,
      reconsiderationConsidered: 0,
      chunkCap: 48,
      perMemberMs: 25_000,
      concurrency: 6,
      tickBudgetMs: 180_000,
      startReserveMs: 45_000,
    }));
    expect(slow.startsPerTick).toBeLessThan(48);
    expect(slow.unfinished).toBeGreaterThan(0);
    expect(generateAt(100, 10_000, 48).started).toBe(0);
    expect(generateAt(500, 10_000, 48).unfinished).toBe(500);
  });

  it("starves lifetime-memory indexing when generation uses the whole tick", () => {
    expect(indexClaimLimitForRemainingMs(0)).toBe(0);
    expect(indexClaimLimitForRemainingMs(TTO_GENERATE_ALL_TIME_BUDGET_MS - TTO_GENERATE_ALL_TIME_BUDGET_MS)).toBe(0);
    expect(indexClaimLimitForRemainingMs(10_000)).toBeGreaterThan(0);
  });

  it("drains an inbound burst on one pool of 8 and does not assume a second cron doubles it", () => {
    expect(inboundDrainMs(100, 30_000, 8)).toBe(Math.ceil(100 / 8) * 30_000);
    expect(inboundDrainMs(2_500, 30_000, 8)).toBeGreaterThan(2 * 60 * 60 * 1000);
    expect(inboundDrainMs(88, 30_000, 8)).toBeLessThan(10 * 60 * 1000);
  });

  it("keeps aggregate diagnostics free of member identifiers", () => {
    const dispatch = dispatchCapacityLog({
      slot: "morning",
      due: 88,
      membersStarted: 88,
      sent: 80,
      expiredWithoutSend: 0,
      deferredMemberBudget: 1,
      uncertainProvider: 2,
      acceptanceNotDurable: 1,
      notStarted: 0,
      durationMs: 12_000,
    });
    const generation = generationCapacityLog({
      active: true,
      reconsiderationConsidered: 10,
      processedThisInvocation: 38,
      remaining: 40,
      failed: 0,
      relevantMemberCount: 88,
      generationSlotCap: 48,
      durationMs: 90_000,
    });
    expect(generation.new_draft_slots).toBe(38);
    expect(generation.members_started).toBeUndefined();
    expect(dispatch.members_started).toBe(88);
    expect(dispatch.provider_accepted).toBe(80);
    expect(dispatch.sent).toBe(80);
    expect(dispatch.uncertain_provider).toBe(2);
    expect(dispatch.acceptance_not_durable).toBe(1);
    expect(JSON.stringify(dispatch)).not.toMatch(/user_|clerk|body/);
    expect(JSON.stringify(generation)).not.toMatch(/user_|clerk|trace/);
    expect(generation.reconsideration_considered).toBe(10);
  });

  it("keeps a provider message id before finalization and refuses a second slot", () => {
    const root = process.cwd();
    const send = readFileSync(join(root, "src/lib/tyler-text-overview-send.ts"), "utf8");
    const acceptance = send.indexOf("const acceptanceDurable = await persistProviderAcceptance");
    const finalize = send.indexOf('supabaseServer.rpc("tto_finalize_scheduled_daily_acceptance"', acceptance);
    expect(acceptance).toBeGreaterThan(0);
    expect(finalize).toBeGreaterThan(acceptance);
    expect(send).toContain('reason: "accepted_unfinalized"');
    const reservation = readFileSync(
      join(root, "supabase/migrations/20260706120000_sms_daily_send_slot_phase1.sql"),
      "utf8"
    );
    expect(reservation).toContain("sms_send_events_user_day_slot_unique");
  });
});

describe("latency table", () => {
  it("records the synthetic result for each requested population", () => {
    const rows = SIZES.map((members) => ({
      members,
      dispatchUnsentAt4s: dispatchAt(members, 4_000).expiredWithoutStart,
      generationUnfinishedAt25s: generateAt(members, 25_000, 0).unfinished,
    }));
    expect(rows.find((row) => row.members === 500)?.dispatchUnsentAt4s).toBe(0);
    expect(rows.find((row) => row.members === 2_500)?.generationUnfinishedAt25s).toBeGreaterThan(0);
    expect(DISPATCH_LATENCIES_MS).toContain(2_000);
    expect(SCHEDULED_GENERATION_WINDOW_MS).toBe(5 * 60 * 60 * 1000);
  });
});

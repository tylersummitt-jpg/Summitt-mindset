import "server-only";

import { listAllSubscribedClerkUsers } from "@/lib/admin-customers-dashboard";
import {
  cadenceRequired,
  classifyFirstTextEvidence,
  classifyOnboardingCommunicationState,
  adminIdentityIsComplete,
  classifyOnboardingSetupState,
  resolveFirstScheduledOpportunity,
  type OnboardingHealthMember,
  type OnboardingHealthView,
} from "@/lib/admin-onboarding-health";
import type {
  OnboardingCheckoutRecord,
  UnresolvedCheckoutIntent,
} from "@/lib/admin-onboarding-health-display";
import { extractPrimaryEmail } from "@/lib/quotes-book-fulfillment-reminder";
import { resolvePreferredName } from "@/lib/resolve-preferred-name";
import {
  proactiveSendSlotForOwner,
  resolveProactiveSchedule,
  type ProactiveSchedulePreferenceRead,
  type ProactiveSchedulePreferenceRow,
} from "@/lib/sms-proactive-schedule";
import { dayKeyOffset } from "@/lib/sms-temporal-contract-v1";
import { supabaseServer } from "@/lib/supabase-server";
import { getDateKeyInTimezone } from "@/lib/timezone";
import { readSchedulingPreferencesByClerkIds } from "@/lib/v2-sms-comms-preferences";

const CHUNK = 100;
const PAGE = 250;
const CHECKOUT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const CHECKOUT_BILLING_NOTE =
  "Recorded checkout milestones are signup facts. They are not current Stripe billing truth.";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type ReceiptRow = {
  clerk_user_id: string;
  operation_id: string;
  operation_version: string;
  accepted_at: string;
  verified_at: string | null;
  timezone: string;
  last_recovery_outcome: string | null;
  last_recovery_at: string | null;
};

type QueryPage = {
  data: unknown;
  error: unknown;
  status: number;
  count?: number | null;
};

type FirstTextLookup = {
  clerkUserId: string;
  memberLocalDate: string;
  sendSlot: string;
  batchDate: string;
};

async function readExactPages<T>(
  run: (from: number, to: number, withCount: boolean) => PromiseLike<QueryPage>,
): Promise<{ ok: true; rows: T[] } | { ok: false }> {
  const rows: T[] = [];
  let from = 0;
  let expected: number | null = null;
  for (;;) {
    const page = await run(from, from + PAGE - 1, from === 0);
    if (page.error !== null || page.status !== 200 || !Array.isArray(page.data)) return { ok: false };
    if (from === 0) {
      if (typeof page.count !== "number") return { ok: false };
      expected = page.count;
    }
    rows.push(...(page.data as T[]));
    if (page.data.length < PAGE) break;
    from += PAGE;
    if (expected != null && from > expected) return { ok: false };
  }
  if (expected == null || rows.length !== expected) return { ok: false };
  return { ok: true, rows };
}

async function readAllReceipts(): Promise<{ ok: true; rows: unknown[] } | { ok: false }> {
  return readExactPages((from, to, withCount) =>
    supabaseServer
      .from("sob_onboarding_finish_acceptance")
      .select(
        "clerk_user_id,operation_id,operation_version,accepted_at,verified_at,timezone,last_recovery_outcome,last_recovery_at",
        withCount ? { count: "exact" } : undefined,
      )
      .order("clerk_user_id", { ascending: true })
      .range(from, to),
  );
}

async function readInChunks<T>(
  table: string,
  columns: string,
  ids: string[],
): Promise<{ ok: true; rows: T[] } | { ok: false }> {
  const rows: T[] = [];
  for (let index = 0; index < ids.length; index += CHUNK) {
    const chunk = ids.slice(index, index + CHUNK);
    const page = await readExactPages<T>((from, to, withCount) =>
      supabaseServer
        .from(table)
        .select(columns, withCount ? { count: "exact" } : undefined)
        .in("clerk_user_id", chunk)
        .order("clerk_user_id", { ascending: true })
        .range(from, to),
    );
    if (!page.ok) return { ok: false };
    rows.push(...page.rows);
  }
  return { ok: true, rows };
}

async function readBatches(
  batchDates: string[],
): Promise<{ ok: true; rows: unknown[] } | { ok: false }> {
  const rows: unknown[] = [];
  for (let index = 0; index < batchDates.length; index += CHUNK) {
    const chunk = batchDates.slice(index, index + CHUNK);
    const page = await readExactPages<unknown>((from, to, withCount) =>
      supabaseServer
        .from("sms_tto_generation_batches")
        .select("batch_date,send_slot,occurrences", withCount ? { count: "exact" } : undefined)
        .in("batch_date", chunk)
        .order("batch_date", { ascending: true })
        .range(from, to),
    );
    if (!page.ok) return { ok: false };
    rows.push(...page.rows);
  }
  return { ok: true, rows };
}

function preferenceReadFromRow(
  row: Record<string, unknown> | undefined,
  failed: boolean,
): ProactiveSchedulePreferenceRead {
  if (failed) return { ok: false };
  if (!row) return { ok: true, row: null };
  const mapped: ProactiveSchedulePreferenceRow = {
    weekly_schedule: row.weekly_schedule ?? null,
    schedule_timezone: typeof row.schedule_timezone === "string" ? row.schedule_timezone : null,
    pause_indefinite: row.pause_indefinite === true,
    pause_until: typeof row.pause_until === "string" ? row.pause_until : null,
    cadence_override:
      row.cadence_override === "daily" ||
      row.cadence_override === "every_other_day" ||
      row.cadence_override === "every_3_days"
        ? row.cadence_override
        : null,
    weekend_send_policy:
      row.weekend_send_policy === "all" || row.weekend_send_policy === "weekdays_only"
        ? row.weekend_send_policy
        : null,
  };
  return { ok: true, row: mapped };
}

function parseReceipt(raw: unknown): ReceiptRow | "unreadable" {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unreadable";
  const row = raw as Record<string, unknown>;
  if (
    typeof row.clerk_user_id !== "string" ||
    !row.clerk_user_id ||
    typeof row.operation_id !== "string" ||
    !uuid.test(row.operation_id) ||
    row.operation_version !== "sob-finish-v1" ||
    typeof row.accepted_at !== "string" ||
    typeof row.timezone !== "string"
  ) {
    return "unreadable";
  }
  return {
    clerk_user_id: row.clerk_user_id,
    operation_id: row.operation_id,
    operation_version: row.operation_version,
    accepted_at: row.accepted_at,
    verified_at: typeof row.verified_at === "string" ? row.verified_at : null,
    timezone: row.timezone,
    last_recovery_outcome:
      typeof row.last_recovery_outcome === "string" ? row.last_recovery_outcome : null,
    last_recovery_at: typeof row.last_recovery_at === "string" ? row.last_recovery_at : null,
  };
}

function stoppedAtFromRows(
  identity: { stopped_at: string | null } | undefined,
  audience: { stopped_at: string | null } | undefined,
): string | null {
  if (typeof identity?.stopped_at === "string" && identity.stopped_at.trim()) {
    return identity.stopped_at;
  }
  if (typeof audience?.stopped_at === "string" && audience.stopped_at.trim()) {
    return audience.stopped_at;
  }
  return null;
}

function cadenceWindowLookups(args: {
  clerkUserId: string;
  acceptedAt: string;
  preferenceRead: ProactiveSchedulePreferenceRead;
  clerkTimezone: unknown;
  audienceTimezone: unknown;
}): FirstTextLookup[] {
  if (!cadenceRequired(args.preferenceRead)) return [];
  const acceptedMs = Date.parse(args.acceptedAt);
  if (!Number.isFinite(acceptedMs) || !args.preferenceRead.ok) return [];
  const zoneGuess =
    (typeof args.preferenceRead.row?.schedule_timezone === "string" &&
      args.preferenceRead.row.schedule_timezone) ||
    (typeof args.clerkTimezone === "string" && args.clerkTimezone) ||
    (typeof args.audienceTimezone === "string" && args.audienceTimezone) ||
    null;
  if (!zoneGuess) return [];
  let localDate: string;
  try {
    localDate = getDateKeyInTimezone(new Date(acceptedMs), zoneGuess);
  } catch {
    return [];
  }
  const lookups: FirstTextLookup[] = [];
  for (let offset = 0; offset < 8; offset += 1) {
    const memberLocalDate = dayKeyOffset(localDate, offset);
    const probe = resolveProactiveSchedule({
      preferenceRead: args.preferenceRead,
      clerkTimezone: args.clerkTimezone,
      audienceTimezone: args.audienceTimezone,
      memberLocalDate,
      proactiveDeliveryAllowed: true,
      legacyCadenceEligible: true,
    });
    if (probe.kind === "scheduled" && Date.parse(probe.utcInstant) >= acceptedMs) {
      lookups.push({
        clerkUserId: args.clerkUserId,
        memberLocalDate: probe.memberLocalDate,
        sendSlot: proactiveSendSlotForOwner(probe.owner),
        batchDate: probe.batchDate,
      });
    }
  }
  return lookups;
}

export async function loadOnboardingHealth(now = new Date()): Promise<OnboardingHealthView> {
  const receiptRead = await readAllReceipts();
  if (!receiptRead.ok) {
    return { status: "unavailable", reason: "receipt_unreadable" };
  }

  const receipts = new Map<string, ReceiptRow>();
  const unreadableReceiptIds = new Set<string>();
  for (const raw of receiptRead.rows) {
    const parsed = parseReceipt(raw);
    if (parsed === "unreadable") {
      const clerkUserId =
        raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as { clerk_user_id?: unknown }).clerk_user_id === "string"
          ? (raw as { clerk_user_id: string }).clerk_user_id
          : null;
      if (clerkUserId) unreadableReceiptIds.add(clerkUserId);
      continue;
    }
    receipts.set(parsed.clerk_user_id, parsed);
  }

  let clerkListAvailable = true;
  const clerkById = new Map<
    string,
    { onboardingCompleted: boolean; timezone: unknown; firstName: string | null; email: string | null }
  >();
  try {
    const subscribed = await listAllSubscribedClerkUsers();
    for (const user of subscribed) {
      const md = (user.public_metadata || {}) as Record<string, unknown>;
      clerkById.set(user.id, {
        onboardingCompleted: md.onboardingCompleted === true,
        timezone: md.timezone,
        firstName: typeof user.first_name === "string" ? user.first_name : null,
        email: extractPrimaryEmail(user),
      });
    }
  } catch {
    clerkListAvailable = false;
  }

  const memberIds = [...new Set([...clerkById.keys(), ...receipts.keys(), ...unreadableReceiptIds])];
  if (memberIds.length === 0) {
    const checkout = await readRecentCheckoutFacts([], now);
    return {
      status: "ready",
      clerkListAvailable,
      members: [],
      unresolvedCheckouts: checkout.unresolved,
      checkoutReadAvailable: checkout.ok,
    };
  }

  const [profiles, commitments, identities, audiences, prefs] = await Promise.all([
    readInChunks<{
      clerk_user_id: string;
      preferred_name: string | null;
      identity_anchor_text: string | null;
      active_identity_version_id: string | null;
    }>(
      "user_profiles",
      "clerk_user_id,preferred_name,identity_anchor_text,active_identity_version_id",
      memberIds,
    ),
    readInChunks<{ clerk_user_id: string; id: string; status: string }>(
      "v2_commitment",
      "clerk_user_id,id,status",
      memberIds,
    ),
    readInChunks<{
      clerk_user_id: string;
      sms_enabled: boolean | null;
      stopped_at: string | null;
    }>("sms_identities", "clerk_user_id,sms_enabled,stopped_at", memberIds),
    readInChunks<{
      clerk_user_id: string;
      timezone: string | null;
      sms_enabled: boolean | null;
      stopped_at: string | null;
    }>("sms_audience", "clerk_user_id,timezone,sms_enabled,stopped_at", memberIds),
    readSchedulingPreferencesByClerkIds(memberIds),
  ]);
  if (!profiles.ok || !commitments.ok || !identities.ok || !audiences.ok || !prefs.ok) {
    return { status: "unavailable", reason: "setup_unreadable" };
  }

  const profileById = new Map(profiles.rows.map((row) => [row.clerk_user_id, row]));
  const goalsById = new Map<string, boolean>();
  for (const row of commitments.rows) {
    if (row.status === "proposed" || row.status === "active") goalsById.set(row.clerk_user_id, true);
  }
  const identityById = new Map(identities.rows.map((row) => [row.clerk_user_id, row]));
  const audienceById = new Map(audiences.rows.map((row) => [row.clerk_user_id, row]));

  const firstTextLookups: FirstTextLookup[] = [];
  const cadenceEvidenceLookups = new Map<string, FirstTextLookup[]>();

  const members: OnboardingHealthMember[] = [];
  for (const clerkUserId of memberIds) {
    const receipt = receipts.get(clerkUserId) ?? null;
    const profile = profileById.get(clerkUserId);
    const identity = identityById.get(clerkUserId);
    const audience = audienceById.get(clerkUserId);
    const prefRow = prefs.rows.get(clerkUserId);
    const clerk = clerkById.get(clerkUserId);
    const paused =
      prefRow?.pause_indefinite === true ||
      (typeof prefRow?.pause_until === "string" && Date.parse(prefRow.pause_until) > now.getTime());
    const smsEnabled =
      typeof identity?.sms_enabled === "boolean"
        ? identity.sms_enabled
        : typeof audience?.sms_enabled === "boolean"
          ? audience.sms_enabled
          : null;
    const receiptState = unreadableReceiptIds.has(clerkUserId)
      ? "unreadable"
      : receipt
        ? receipt.verified_at
          ? "verified"
          : "pending"
        : "absent";
    const setupState = classifyOnboardingSetupState({
      hasIdentity: adminIdentityIsComplete(profile),
      hasGoal: goalsById.get(clerkUserId) === true,
      onboardingCompleted: clerk?.onboardingCompleted === true,
      receipt: receiptState,
      lastRecoveryOutcome: receipt?.last_recovery_outcome ?? null,
    });
    const communicationState = classifyOnboardingCommunicationState({
      smsEnabled,
      stoppedAt: stoppedAtFromRows(identity, audience),
      paused,
    });

    const preferenceRead = preferenceReadFromRow(prefRow, false);
    const prefsChanged =
      Boolean(receipt) &&
      typeof prefRow?.updated_at === "string" &&
      Date.parse(prefRow.updated_at) > Date.parse(receipt!.accepted_at);
    const smsEligible = smsEnabled === true && !paused;
    const opportunity = receipt
      ? resolveFirstScheduledOpportunity({
          acceptedAt: receipt.accepted_at,
          preferenceRead,
          clerkTimezone: clerk?.timezone ?? receipt.timezone,
          audienceTimezone: audience?.timezone ?? null,
          smsEligible,
          preferencesChangedAfterAcceptance: prefsChanged,
        })
      : { grounded: false, schedule: null };

    if (
      opportunity.grounded &&
      opportunity.schedule?.kind === "scheduled"
    ) {
      firstTextLookups.push({
        clerkUserId,
        memberLocalDate: opportunity.schedule.memberLocalDate,
        sendSlot: proactiveSendSlotForOwner(opportunity.schedule.owner),
        batchDate: opportunity.schedule.batchDate,
      });
    } else if (receipt && !prefsChanged && cadenceRequired(preferenceRead)) {
      const windowLookups = cadenceWindowLookups({
        clerkUserId,
        acceptedAt: receipt.accepted_at,
        preferenceRead,
        clerkTimezone: clerk?.timezone ?? receipt.timezone,
        audienceTimezone: audience?.timezone ?? null,
      });
      if (windowLookups.length > 0) cadenceEvidenceLookups.set(clerkUserId, windowLookups);
    }

    const email = clerk?.email ?? null;
    const resolvedName = resolvePreferredName(profile?.preferred_name, clerk?.firstName);
    members.push({
      clerkUserId,
      displayName: resolvedName ?? email ?? clerkUserId,
      email,
      setupState,
      communicationState,
      pendingOperationId: receipt && !receipt.verified_at ? receipt.operation_id : null,
      lastRecoveryOutcome: receipt?.last_recovery_outcome ?? null,
      lastRecoveryAt: receipt?.last_recovery_at ?? null,
      firstText: receiptState === "unreadable"
        ? {
            originalExpectation: "unavailable",
            outcome: "unavailable",
            memberLocalDate: null,
            sendSlot: null,
            detail: "The saved setup receipt could not be read. That is not completion.",
          }
        : classifyFirstTextEvidence({
            schedule: opportunity.schedule,
            originalExpectationGrounded: opportunity.grounded,
            occurrence: null,
            draft: null,
            send: null,
            now,
            smsEligible,
          }),
      resumeEligible: Boolean(receipt && !receipt.verified_at),
    });
  }

  const evidenceLookups = [
    ...firstTextLookups,
    ...[...cadenceEvidenceLookups.values()].flat(),
  ];
  if (evidenceLookups.length > 0) {
    const draftIds = [...new Set(evidenceLookups.map((item) => item.clerkUserId))];
    const [drafts, sends, batches] = await Promise.all([
      readInChunks<{
        clerk_user_id: string;
        draft_for_day_key: string;
        send_slot: string;
        status: string | null;
        current_body_to_send: string | null;
        twilio_message_sid: string | null;
      }>(
        "sms_daily_drafts",
        "clerk_user_id,draft_for_day_key,send_slot,status,current_body_to_send,twilio_message_sid",
        draftIds,
      ),
      readInChunks<{
        clerk_user_id: string;
        day_key: string;
        send_slot: string;
        status: string | null;
        message_sid: string | null;
        delivery_state: string | null;
      }>(
        "sms_send_events",
        "clerk_user_id,day_key,send_slot,status,message_sid,delivery_state",
        draftIds,
      ),
      readBatches([...new Set(evidenceLookups.map((item) => item.batchDate))]),
    ]);
    if (!drafts.ok || !sends.ok || !batches.ok) {
      return { status: "unavailable", reason: "first_text_unreadable" };
    }

    const batchOccurrences = new Map<string, { clerkUserId: string; memberLocalDate: string; state: string }[]>();
    for (const raw of batches.rows) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const row = raw as Record<string, unknown>;
      if (typeof row.batch_date !== "string" || typeof row.send_slot !== "string" || !Array.isArray(row.occurrences)) {
        continue;
      }
      const parsed: { clerkUserId: string; memberLocalDate: string; state: string }[] = [];
      for (const item of row.occurrences) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const occurrence = item as Record<string, unknown>;
        const clerkUserId =
          typeof occurrence.clerk_user_id === "string"
            ? occurrence.clerk_user_id
            : typeof occurrence.clerkUserId === "string"
              ? occurrence.clerkUserId
              : null;
        const memberLocalDate =
          typeof occurrence.member_local_date === "string"
            ? occurrence.member_local_date
            : typeof occurrence.memberLocalDate === "string"
              ? occurrence.memberLocalDate
              : null;
        const state = typeof occurrence.state === "string" ? occurrence.state : null;
        if (clerkUserId && memberLocalDate && state) {
          parsed.push({ clerkUserId, memberLocalDate, state });
        }
      }
      batchOccurrences.set(`${row.batch_date}:${row.send_slot}`, parsed);
    }

    const evidenceFor = (lookup: FirstTextLookup) => {
      const draft = drafts.rows.find(
        (row) =>
          row.clerk_user_id === lookup.clerkUserId &&
          row.draft_for_day_key === lookup.memberLocalDate &&
          row.send_slot === lookup.sendSlot,
      );
      const send = sends.rows.find(
        (row) =>
          row.clerk_user_id === lookup.clerkUserId &&
          row.day_key === lookup.memberLocalDate &&
          row.send_slot === lookup.sendSlot,
      );
      const occurrence = (batchOccurrences.get(`${lookup.batchDate}:${lookup.sendSlot}`) ?? []).find(
        (item) => item.clerkUserId === lookup.clerkUserId && item.memberLocalDate === lookup.memberLocalDate,
      );
      return { draft, send, occurrence };
    };

    for (const member of members) {
      const lookup = firstTextLookups.find((item) => item.clerkUserId === member.clerkUserId);
      if (lookup) {
        const receipt = receipts.get(member.clerkUserId);
        if (!receipt) continue;
        const identity = identityById.get(member.clerkUserId);
        const audience = audienceById.get(member.clerkUserId);
        const prefRow = prefs.rows.get(member.clerkUserId);
        const clerk = clerkById.get(member.clerkUserId);
        const paused =
          prefRow?.pause_indefinite === true ||
          (typeof prefRow?.pause_until === "string" && Date.parse(prefRow.pause_until) > now.getTime());
        const smsEnabled =
          typeof identity?.sms_enabled === "boolean"
            ? identity.sms_enabled
            : typeof audience?.sms_enabled === "boolean"
              ? audience.sms_enabled
              : null;
        const prefsChanged =
          typeof prefRow?.updated_at === "string" &&
          Date.parse(prefRow.updated_at) > Date.parse(receipt.accepted_at);
        const opportunity = resolveFirstScheduledOpportunity({
          acceptedAt: receipt.accepted_at,
          preferenceRead: preferenceReadFromRow(prefRow, false),
          clerkTimezone: clerk?.timezone ?? receipt.timezone,
          audienceTimezone: audience?.timezone ?? null,
          smsEligible: smsEnabled === true && !paused,
          preferencesChangedAfterAcceptance: prefsChanged,
        });
        const evidence = evidenceFor(lookup);
        member.firstText = classifyFirstTextEvidence({
          schedule: opportunity.schedule,
          originalExpectationGrounded: opportunity.grounded,
          occurrence: evidence.occurrence ? { state: evidence.occurrence.state } : null,
          draft: evidence.draft
            ? {
                status: evidence.draft.status,
                body: evidence.draft.current_body_to_send,
                messageSid: evidence.draft.twilio_message_sid,
              }
            : null,
          send: evidence.send
            ? {
                status: evidence.send.status,
                messageSid: evidence.send.message_sid,
                deliveryState: evidence.send.delivery_state,
              }
            : null,
          now,
          smsEligible: smsEnabled === true && !paused,
        });
        continue;
      }

      const cadenceLookups = cadenceEvidenceLookups.get(member.clerkUserId);
      if (!cadenceLookups) continue;
      const matched = cadenceLookups.find((item) => {
        const evidence = evidenceFor(item);
        return Boolean(evidence.send || evidence.draft || evidence.occurrence);
      });
      if (!matched) continue;
      const evidence = evidenceFor(matched);
      member.firstText = classifyFirstTextEvidence({
        schedule: {
          kind: "unresolved",
          reason: "cadence_eligibility_required",
          memberLocalDate: matched.memberLocalDate,
        },
        originalExpectationGrounded: false,
        occurrence: evidence.occurrence ? { state: evidence.occurrence.state } : null,
        draft: evidence.draft
          ? {
              status: evidence.draft.status,
              body: evidence.draft.current_body_to_send,
              messageSid: evidence.draft.twilio_message_sid,
            }
          : null,
        send: evidence.send
          ? {
              status: evidence.send.status,
              messageSid: evidence.send.message_sid,
              deliveryState: evidence.send.delivery_state,
            }
          : null,
        now,
        smsEligible: true,
      });
    }
  }

  members.sort((a, b) => {
    const rank = (state: OnboardingHealthMember["setupState"]) => {
      if (state === "attention_required") return 0;
      if (state === "accepted_pending" || state === "automatic_recovery_pending") return 1;
      if (state === "automatic_recovery_temporarily_unavailable") return 2;
      if (state === "identity_saved" || state === "goal_saved_not_accepted") return 3;
      return 4;
    };
    return rank(a.setupState) - rank(b.setupState) || a.clerkUserId.localeCompare(b.clerkUserId);
  });

  const checkout = await readRecentCheckoutFacts(members.map((member) => member.clerkUserId), now);
  if (checkout.ok) {
    for (const member of members) {
      member.checkout = checkout.byClerk.get(member.clerkUserId) ?? null;
    }
  }

  return {
    status: "ready",
    clerkListAvailable,
    members,
    unresolvedCheckouts: checkout.unresolved,
    checkoutReadAvailable: checkout.ok,
  };
}

function milestone(value: string | null | undefined): "recorded" | "not_recorded" {
  return typeof value === "string" && value.trim() ? "recorded" : "not_recorded";
}

async function readRecentCheckoutFacts(
  clerkUserIds: string[],
  now: Date
): Promise<{
  ok: boolean;
  byClerk: Map<string, OnboardingCheckoutRecord>;
  unresolved: UnresolvedCheckoutIntent[];
}> {
  const since = new Date(now.getTime() - CHECKOUT_WINDOW_MS).toISOString();
  const rows: unknown[] = [];
  for (let from = 0; from < PAGE * 20; from += PAGE) {
    const { data, error } = await supabaseServer
      .from("checkout_browser_intents")
      .select(
        "id, clerk_user_id, stripe_trial_confirmed_at, clerk_user_provisioned_at, session_started_at, onboarding_reached_at, hold_released_at"
      )
      .eq("livemode", true)
      .gte("stripe_trial_confirmed_at", since)
      .order("stripe_trial_confirmed_at", { ascending: false })
      .range(from, from + PAGE - 1);
    if (error || !Array.isArray(data)) {
      return { ok: false, byClerk: new Map(), unresolved: [] };
    }
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  const wanted = new Set(clerkUserIds);
  const byClerk = new Map<string, OnboardingCheckoutRecord>();
  const unresolved: UnresolvedCheckoutIntent[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const confirmedAt = typeof row.stripe_trial_confirmed_at === "string" ? row.stripe_trial_confirmed_at : "";
    if (!confirmedAt) continue;
    const clerkUserId = typeof row.clerk_user_id === "string" ? row.clerk_user_id : "";
    if (!clerkUserId) {
      if (typeof row.id === "string" && unresolved.length < 40) {
        unresolved.push({
          intentId: row.id,
          confirmedAt,
          label: "Account not provisioned",
        });
      }
      continue;
    }
    if (!wanted.has(clerkUserId) || byClerk.has(clerkUserId)) continue;
    byClerk.set(clerkUserId, {
      trialConfirmed: "recorded",
      accountProvisioned: milestone(typeof row.clerk_user_provisioned_at === "string" ? row.clerk_user_provisioned_at : null),
      sessionStarted: milestone(typeof row.session_started_at === "string" ? row.session_started_at : null),
      onboardingReached: milestone(typeof row.onboarding_reached_at === "string" ? row.onboarding_reached_at : null),
      holdReleased: milestone(typeof row.hold_released_at === "string" ? row.hold_released_at : null),
      billingNote: CHECKOUT_BILLING_NOTE,
    });
  }
  return { ok: true, byClerk, unresolved };
}

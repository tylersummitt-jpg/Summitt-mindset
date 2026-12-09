import "server-only";

import { recordFencedMemberEvent } from "@/lib/retention-instrument-write";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";
import type { SummittMindsetPlatform } from "@/lib/native-app/platform";
import { isMemberSurface, type MemberSurface } from "@/lib/member-surface";

export const MEMBER_EXPERIENCE_SOURCE = "member_experience" as const;

export type MemberExperienceEventType =
  | "victory_room_visited"
  | "film_room_played"
  | "member_surface_visited";

export type FilmProgressMilestone = "reached_75" | "ended";

export type { MemberSurface };

export type MemberExperiencePlatform = "web" | "ios" | "android";

export type MemberExperienceWriteResult =
  | { status: "recorded" | "duplicate" | "skipped" }
  | { status: "rejected" | "failed" };

const LOCAL_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function memberExperiencePlatform(
  detected: SummittMindsetPlatform
): MemberExperiencePlatform {
  if (detected === "ios" || detected === "android") return detected;
  return "web";
}

export function memberExperienceLocalDay(timeZone: unknown, now = new Date()): string {
  return getDateKeyInTimezone(now, resolveUserTimezone(timeZone));
}

function validClerkId(clerkUserId: string): boolean {
  const id = clerkUserId.trim();
  return id.length > 0 && id.length <= 128 && !/\s/.test(id);
}

function validLocalDay(localDay: string): boolean {
  const match = LOCAL_DAY.exec(localDay);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function validFilmId(filmId: string): boolean {
  const id = filmId.trim();
  return id.length > 0 && id.length <= 128 && !/\s/.test(id);
}

export function memberExperienceIdempotencyKey(args: {
  eventType: MemberExperienceEventType;
  clerkUserId: string;
  localDay: string;
  filmId?: string;
  platform?: MemberExperiencePlatform;
  surface?: MemberSurface;
}): string {
  const member = encodeURIComponent(args.clerkUserId.trim());
  if (args.eventType === "film_room_played") {
    return `film_room_played:${member}:${args.localDay}:${encodeURIComponent((args.filmId ?? "").trim())}`;
  }
  if (args.eventType === "member_surface_visited") {
    return `member_surface_visited:${member}:${args.localDay}:${args.surface}:${args.platform}`;
  }
  return `victory_room_visited:${member}:${args.localDay}`;
}

export async function recordMemberExperienceEvent(args: {
  clerkUserId: string;
  metadata: unknown;
  eventType: MemberExperienceEventType;
  platform: MemberExperiencePlatform;
  filmId?: string;
  surface?: MemberSurface;
  now?: Date;
}): Promise<MemberExperienceWriteResult> {
  if (!validClerkId(args.clerkUserId) || !isSubscribedFromPublicMetadata(args.metadata)) {
    return { status: "rejected" };
  }
  const now = args.now ?? new Date();
  const timeZone =
    args.metadata && typeof args.metadata === "object"
      ? (args.metadata as { timezone?: unknown }).timezone
      : undefined;
  const localDay = memberExperienceLocalDay(timeZone, now);
  if (!validLocalDay(localDay)) return { status: "rejected" };
  if (args.eventType === "film_room_played" && !validFilmId(args.filmId ?? "")) {
    return { status: "rejected" };
  }
  if (args.eventType === "member_surface_visited" && !isMemberSurface(args.surface)) {
    return { status: "rejected" };
  }

  const filmId = args.filmId?.trim();
  const payload =
    args.eventType === "film_room_played"
      ? { platform: args.platform, filmId }
      : args.eventType === "member_surface_visited"
        ? { platform: args.platform, surface: args.surface }
        : { platform: args.platform };
  return experienceWrite({
    clerkUserId: args.clerkUserId,
    eventType: args.eventType,
    idempotencyKey: memberExperienceIdempotencyKey({
      eventType: args.eventType,
      clerkUserId: args.clerkUserId,
      localDay,
      filmId,
      platform: args.platform,
      surface: args.surface,
    }),
    occurredAt: now.toISOString(),
    payload,
  });
}

export async function recordFilmRoomProgress(args: {
  clerkUserId: string;
  metadata: unknown;
  filmId: string;
  platform: MemberExperiencePlatform;
  milestone: FilmProgressMilestone;
  now?: Date;
}): Promise<MemberExperienceWriteResult> {
  if (!validClerkId(args.clerkUserId) || !isSubscribedFromPublicMetadata(args.metadata)) {
    return { status: "rejected" };
  }
  if (!validFilmId(args.filmId) || (args.milestone !== "reached_75" && args.milestone !== "ended")) {
    return { status: "rejected" };
  }
  const now = args.now ?? new Date();
  const timeZone =
    args.metadata && typeof args.metadata === "object"
      ? (args.metadata as { timezone?: unknown }).timezone
      : undefined;
  const localDay = memberExperienceLocalDay(timeZone, now);
  if (!validLocalDay(localDay)) return { status: "rejected" };
  const filmId = args.filmId.trim();
  const member = encodeURIComponent(args.clerkUserId.trim());
  return experienceWrite({
    clerkUserId: args.clerkUserId,
    eventType: "film_room_progress",
    idempotencyKey: `film_room_progress:${member}:${localDay}:${encodeURIComponent(filmId)}:${args.milestone}`,
    occurredAt: now.toISOString(),
    payload: { platform: args.platform, filmId, milestone: args.milestone },
  });
}

async function experienceWrite(args: {
  clerkUserId: string;
  eventType: string;
  idempotencyKey: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}): Promise<MemberExperienceWriteResult> {
  const status = await recordFencedMemberEvent({
    ...args,
    source: MEMBER_EXPERIENCE_SOURCE,
  });
  if (status === "failed") return { status: "failed" };
  return { status };
}

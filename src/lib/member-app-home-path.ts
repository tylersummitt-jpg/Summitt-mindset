import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";

/** Primary member app home after onboarding is complete (client-safe constant). */
export const MEMBER_APP_HOME_PATH = "/dashboard/victory-room" as const;

export type VictoryNavigationContext = {
  day?: string;
  month?: string;
};

function monthKey(value: string): boolean {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

/** Validated Victory Room month and day. Anything else is dropped. */
export function readVictoryNavigationContext(params: {
  day?: string | string[] | null;
  month?: string | string[] | null;
}): VictoryNavigationContext {
  const day = typeof params.day === "string" && isValidOccurredOnDateKey(params.day) ? params.day : undefined;
  const month = typeof params.month === "string" && monthKey(params.month) ? params.month : undefined;
  return { day, month };
}

/** Internal Victory Room context only. Not an open redirect. */
export function withVictoryContext(path: string, context: VictoryNavigationContext): string {
  const target = path.startsWith("/") && !path.startsWith("//") && !path.includes("://") ? path : MEMBER_APP_HOME_PATH;
  const safe = readVictoryNavigationContext(context);
  const params = new URLSearchParams();
  if (safe.month) params.set("month", safe.month);
  if (safe.day) params.set("day", safe.day);
  const query = params.toString();
  return query ? `${target}${target.includes("?") ? "&" : "?"}${query}` : target;
}

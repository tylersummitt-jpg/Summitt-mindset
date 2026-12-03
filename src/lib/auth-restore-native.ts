/**
 * App-reported sign-in facts. Cookie presence is not validity.
 * Nothing here grants a session or accepts a member id.
 */

export const AUTH_RESTORE_NATIVE_EVENT = "auth_restore_native" as const;

const HOSTS = new Set(["summittmindset.com", "www.summittmindset.com", "clerk.summittmindset.com", "other"]);
const FINAL_HOSTS = new Set(["summittmindset.com", "www.summittmindset.com", "clerk.summittmindset.com"]);
const COOKIE_NAMES = new Set([
  "__client",
  "__session",
  "__refresh",
  "__client_uat",
  "__clerk_handshake",
  "__clerk_handshake_nonce",
  "__clerk_redirect_count",
  "sm_auth_trace",
  "sm_auth_prompt",
  "sm_prior_auth",
]);
const COOKIE_DOMAINS = new Set(["summittmindset.com", "www.summittmindset.com", "clerk.summittmindset.com"]);
const TRACE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Values the released iOS 1.0.4 reporter actually writes. */
const OBSERVATION_WINDOWS = new Set([0, 8000, 20000]);
/** Each native snapshot is capped at 12. A report can carry both snapshots. */
const COOKIE_SNAPSHOT_LIMIT = 12;
const TOP_KEYS = [
  "appBuild",
  "appVersion",
  "clientAfter",
  "clientBefore",
  "clientChange",
  "cookies",
  "dataStorePersistent",
  "decisions",
  "errorCode",
  "errorDomain",
  "finalHost",
  "finalPath",
  "finalSurface",
  "handshakeObservedFinished",
  "navigationFailed",
  "observationWindowMs",
  "openedOutsideApp",
  "persistentStore",
  "redirects",
  "statusCodes",
  "traceId",
].sort();
const DECISION_KEYS = ["action", "host", "path"];
const REDIRECT_KEYS = ["host", "path"];
const COOKIE_KEYS = ["domain", "expires", "httpOnly", "name", "secure", "suffixed", "when"];

export type AuthRestoreNativeReport = {
  appVersion: string;
  appBuild: string;
  persistentStore: "default" | "other" | "unknown";
  dataStorePersistent: boolean;
  clientBefore: "present" | "absent" | "unreadable";
  clientAfter: "present" | "absent" | "unreadable";
  clientChange: "missing_before" | "disappeared" | "remained" | "appeared" | "unreadable";
  navigationFailed: boolean;
  openedOutsideApp: boolean;
  finalSurface: "sign_in" | "member_path" | "other" | "external" | "error" | "unknown";
  finalHost: string | null;
  finalPath: string | null;
  statusCodes: number[];
  decisions: Array<{ action: "allow" | "cancel" | "external"; host: string; path: string }>;
  redirects: Array<{ host: string; path: string }>;
  errorDomain: "url" | "webkit" | "other" | null;
  errorCode: number | null;
  traceId: string;
  observationWindowMs: number;
  handshakeObservedFinished: false;
  cookies: Array<{
    name: string;
    domain: string;
    secure: boolean;
    httpOnly: boolean;
    expires: "session" | "past" | "future" | "unknown";
    when: "before" | "after";
    suffixed: boolean;
  }>;
};

type Explanation = {
  happened: string;
  evidence: string[];
  proven: string | null;
  unknown: string[];
  next: string;
  verdict: string;
};

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const got = Object.keys(value).sort();
  return got.length === keys.length && got.every((key, index) => key === keys[index]);
}

function plainToken(value: unknown): string | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9.]{1,32}$/.test(value)) return null;
  if (/user_|eyJ|code=|token=/i.test(value)) return null;
  return value;
}

function safePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 180 || !value.startsWith("/")) return null;
  if (!/^\/[A-Za-z0-9._~/-]*$/.test(value)) return null;
  if (/user_|eyJ|code=|token=|\?|#/.test(value)) return null;
  return value;
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function locationList(
  value: unknown,
  keys: string[],
  limit: number
): Array<Record<string, string>> | null {
  if (!Array.isArray(value) || value.length > limit) return null;
  const rows: Array<Record<string, string>> = [];
  for (const item of value) {
    const row = record(item);
    if (!row || !exactKeys(row, keys)) return null;
    const host = enumValue(row.host, [...HOSTS]);
    const path = safePath(row.path);
    if (!host || !path) return null;
    if (keys.includes("action")) {
      const action = enumValue(row.action, ["allow", "cancel", "external"] as const);
      if (!action) return null;
      rows.push({ action, host, path });
    } else {
      rows.push({ host, path });
    }
  }
  return rows;
}

export function parseAuthRestoreNativeReport(value: unknown): AuthRestoreNativeReport | null {
  const row = record(value);
  if (!row || !exactKeys(row, TOP_KEYS)) return null;
  const appVersion = plainToken(row.appVersion);
  const appBuild = plainToken(row.appBuild);
  const persistentStore = enumValue(row.persistentStore, ["default", "other", "unknown"] as const);
  const clientBefore = enumValue(row.clientBefore, ["present", "absent", "unreadable"] as const);
  const clientAfter = enumValue(row.clientAfter, ["present", "absent", "unreadable"] as const);
  const clientChange = enumValue(row.clientChange, [
    "missing_before",
    "disappeared",
    "remained",
    "appeared",
    "unreadable",
  ] as const);
  const finalSurface = enumValue(row.finalSurface, [
    "sign_in",
    "member_path",
    "other",
    "external",
    "error",
    "unknown",
  ] as const);
  const errorDomain =
    row.errorDomain === null ? null : enumValue(row.errorDomain, ["url", "webkit", "other"] as const);
  if (
    !appVersion ||
    !appBuild ||
    !persistentStore ||
    !clientBefore ||
    !clientAfter ||
    !clientChange ||
    !finalSurface ||
    errorDomain === undefined ||
    typeof row.dataStorePersistent !== "boolean" ||
    typeof row.navigationFailed !== "boolean" ||
    typeof row.openedOutsideApp !== "boolean"
  ) {
    return null;
  }
  const finalHost = row.finalHost === null ? null : enumValue(row.finalHost, [...FINAL_HOSTS]);
  const finalPath = row.finalPath === null ? null : safePath(row.finalPath);
  if (finalHost === undefined || finalPath === undefined || (row.finalHost === null) !== (row.finalPath === null)) {
    return null;
  }
  if (!Array.isArray(row.statusCodes) || row.statusCodes.length > 6) return null;
  const statusCodes: number[] = [];
  for (const code of row.statusCodes) {
    if (typeof code !== "number" || !Number.isInteger(code) || code < 100 || code > 599) return null;
    statusCodes.push(code);
  }
  const errorCode =
    row.errorCode === null
      ? null
      : typeof row.errorCode === "number" &&
          Number.isInteger(row.errorCode) &&
          row.errorCode >= -100000 &&
          row.errorCode <= 100000
        ? row.errorCode
        : undefined;
  if (errorCode === undefined) return null;
  if (typeof row.traceId !== "string" || !TRACE_ID.test(row.traceId)) return null;
  if (
    typeof row.observationWindowMs !== "number" ||
    !Number.isInteger(row.observationWindowMs) ||
    !OBSERVATION_WINDOWS.has(row.observationWindowMs)
  ) {
    return null;
  }
  if (row.handshakeObservedFinished !== false) return null;
  const decisions = locationList(row.decisions, DECISION_KEYS, 8);
  const redirects = locationList(row.redirects, REDIRECT_KEYS, 6);
  if (!decisions || !redirects || !Array.isArray(row.cookies) || row.cookies.length > COOKIE_SNAPSHOT_LIMIT * 2) {
    return null;
  }
  const cookies: AuthRestoreNativeReport["cookies"] = [];
  for (const item of row.cookies) {
    const cookie = record(item);
    if (!cookie || !exactKeys(cookie, COOKIE_KEYS)) return null;
    const name = enumValue(cookie.name, [...COOKIE_NAMES]);
    const domain = enumValue(cookie.domain, [...COOKIE_DOMAINS]);
    const expires = enumValue(cookie.expires, ["session", "past", "future", "unknown"] as const);
    const when = enumValue(cookie.when, ["before", "after"] as const);
    if (!name || !domain || !expires || !when) return null;
    if (typeof cookie.secure !== "boolean" || typeof cookie.httpOnly !== "boolean" || typeof cookie.suffixed !== "boolean") {
      return null;
    }
    cookies.push({
      name,
      domain,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      expires,
      when,
      suffixed: cookie.suffixed,
    });
  }
  const beforeCount = cookies.filter((cookie) => cookie.when === "before").length;
  const afterCount = cookies.filter((cookie) => cookie.when === "after").length;
  if (beforeCount > COOKIE_SNAPSHOT_LIMIT || afterCount > COOKIE_SNAPSHOT_LIMIT) return null;
  return {
    appVersion,
    appBuild,
    persistentStore,
    dataStorePersistent: row.dataStorePersistent,
    clientBefore,
    clientAfter,
    clientChange,
    navigationFailed: row.navigationFailed,
    openedOutsideApp: row.openedOutsideApp,
    finalSurface,
    finalHost,
    finalPath,
    statusCodes,
    decisions: decisions as AuthRestoreNativeReport["decisions"],
    redirects: redirects as AuthRestoreNativeReport["redirects"],
    errorDomain,
    errorCode,
    traceId: row.traceId.toLowerCase(),
    observationWindowMs: row.observationWindowMs,
    handshakeObservedFinished: false,
    cookies,
  };
}

function clientLine(report: AuthRestoreNativeReport): string {
  if (report.clientBefore === "unreadable" || report.clientAfter === "unreadable") {
    const which =
      report.clientBefore === "unreadable" && report.clientAfter === "unreadable"
        ? "before and after navigation"
        : report.clientBefore === "unreadable"
          ? "before navigation"
          : "after navigation";
    return `The app could not read the cookie store ${which}. __client is unknown, not absent.`;
  }
  const fact = report.cookies.find((cookie) => cookie.name === "__client");
  const attributes = fact
    ? ` Reported attributes: domain ${fact.domain}, secure ${fact.secure}, httpOnly ${fact.httpOnly}, expires ${fact.expires}.`
    : "";
  if (report.clientChange === "missing_before") {
    return `Before navigation, the app saw no Clerk-domain __client cookie. It was still absent afterward.${attributes} The value was not read.`;
  }
  if (report.clientChange === "disappeared") {
    return `The app saw a Clerk-domain __client cookie before navigation and did not see it afterward.${attributes} The value was not read. This does not prove a valid session was deleted.`;
  }
  if (report.clientChange === "remained") {
    return `The app saw a Clerk-domain __client cookie before and after navigation.${attributes} The value was not read. Presence does not prove it was valid.`;
  }
  if (report.clientChange === "appeared") {
    return `The app did not see a Clerk-domain __client cookie before navigation and did see one afterward.${attributes} The value was not read.`;
  }
  return "The app could not read the cookie store before navigation, so it cannot say whether __client was already missing.";
}

function navigationLine(report: AuthRestoreNativeReport): string {
  const where =
    report.finalSurface === "sign_in"
      ? "The last main-frame location was the sign-in path."
      : report.finalSurface === "member_path"
        ? "The last main-frame location was a member path. That is not proof the session was valid."
        : report.finalSurface === "external"
          ? "The last main-frame location was outside the allowed hosts. The address was not stored."
          : report.finalSurface === "error"
            ? "The main frame did not finish on an allowed page."
            : "The last main-frame location was not classified.";
  const failure = report.navigationFailed
    ? ` A main-frame failure was observed${report.errorDomain ? ` (${report.errorDomain} ${report.errorCode ?? "no code"})` : ""}. The address was not stored.`
    : " No main-frame failure was observed. Subresource requests were not visible.";
  const outside = report.openedOutsideApp
    ? " At least one off-site top-level navigation was cancelled and opened outside the app."
    : "";
  const statuses = report.statusCodes.length > 0 ? ` Main-frame status codes: ${report.statusCodes.join(", ")}.` : "";
  const observation =
    report.observationWindowMs === 0
      ? " This is a partial report saved before the after snapshot."
      : report.observationWindowMs === 20000
        ? " The observation stalled at 20000 ms before the after snapshot finished."
        : ` The after snapshot waited ${report.observationWindowMs} ms after the last main-frame event.`;
  return `${where}${failure}${outside}${statuses}${observation} It does not prove a Clerk handshake finished.`;
}

const OBSERVED_UNKNOWNS = new Set([
  "Whether __client was present on the Clerk domain.",
  "Whether the app cancelled navigation or opened an external browser.",
  "App version and build were not attached to this arrival.",
  "The long-lived __client cookie was not visible to this server.",
]);

export function applyNativeReport<T extends Explanation>(explanation: T, report: AuthRestoreNativeReport | null): T {
  if (!report) return explanation;
  const store = report.dataStorePersistent
    ? report.persistentStore === "default"
      ? "The app used the default persistent data store."
      : "The app used a persistent data store that was not identified as the default store."
    : "The app was not using a persistent data store.";
  const evidence = explanation.evidence.slice();
  evidence[0] = `iPhone app ${report.appVersion} (${report.appBuild}) reported this launch. ${store} Cookie values were not included.`;
  evidence.push(clientLine(report));
  evidence.push(navigationLine(report));
  const next =
    explanation.next.includes("future app release") || explanation.next.includes("No app report is attached")
      ? "The app report is attached to this arrival. Cookie presence is not proof the cookie was valid."
      : explanation.next;
  return {
    ...explanation,
    evidence,
    unknown: [
      ...explanation.unknown.filter((line) => !OBSERVED_UNKNOWNS.has(line)),
      "The app reported cookie presence and navigation only. That does not prove a cookie was valid, expired, or revoked.",
    ],
    next,
    proven: explanation.proven,
    verdict: explanation.verdict,
  };
}

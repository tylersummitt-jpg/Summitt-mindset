/**
 * Server-only APNs WidgetKit delivery.
 * HTTP 200 means provider acceptance only.
 * Sessions are owned by one worker invocation.
 */

import "server-only";

import { createPrivateKey, createSign } from "node:crypto";
import http2 from "node:http2";

import {
  apnsHost,
  type ApnsCredentials,
  type ApnsEnvironment,
} from "@/lib/widget-provider-credentials";

export const APNS_WIDGET_TOPIC = "com.summittmindset.ios.push-type.widgets";
export const APNS_WIDGET_PAYLOAD = '{"aps":{"content-changed":true}}';
export const APNS_WIDGET_COLLAPSE_ID = "widget-refresh";
export const APNS_WIDGET_PRIORITY = "5";
export const APNS_WIDGET_EXPIRATION_SECONDS = 300;
export const APNS_JWT_RENEW_AFTER_MS = 50 * 60 * 1000;
export const APNS_REQUEST_DEADLINE_MS = 10_000;
export const APNS_INVALIDATION_MS_MIN = 1_000_000_000_000;

export type ApnsSendResult = {
  status: number | null;
  reason: string | null;
  invalidationTimestampMs: number | null;
  retryAfter: string | null;
  networkUnknown: boolean;
};

export type ApnsPreparedSubmission =
  | {
      ok: true;
      jwt: string;
      client: http2.ClientHttp2Session;
    }
  | {
      ok: false;
      reason: "invalid_token" | "credentials" | "connect" | "deadline";
    };

type CachedJwt = {
  token: string;
  issuedAtMs: number;
};

type CachedSession = {
  client: http2.ClientHttp2Session;
};

const jwtCache = new Map<string, CachedJwt>();
const jwtInflight = new Map<string, Promise<string>>();
const expiredJwtKeys = new Set<string>();

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function jwtCacheKey(credentials: ApnsCredentials): string {
  return `${credentials.environment}:${credentials.teamId}:${credentials.keyId}`;
}

export function createApnsProviderJwt(credentials: ApnsCredentials, nowMs = Date.now()): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: credentials.keyId }));
  const payload = base64url(
    JSON.stringify({
      iss: credentials.teamId,
      iat: Math.floor(nowMs / 1000),
    })
  );
  const signer = createSign("SHA256");
  signer.update(`${header}.${payload}`);
  signer.end();
  const signature = signer.sign({
    key: createPrivateKey(credentials.privateKey),
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${payload}.${base64url(signature)}`;
}

export async function getCachedApnsProviderJwt(
  credentials: ApnsCredentials,
  nowMs = Date.now()
): Promise<string> {
  const cacheKey = jwtCacheKey(credentials);
  const cached = jwtCache.get(cacheKey);
  if (
    cached &&
    !expiredJwtKeys.has(cacheKey) &&
    nowMs - cached.issuedAtMs < APNS_JWT_RENEW_AFTER_MS
  ) {
    return cached.token;
  }

  const inflight = jwtInflight.get(cacheKey);
  if (inflight) return inflight;

  const pending = Promise.resolve().then(() => {
    const token = createApnsProviderJwt(credentials, nowMs);
    jwtCache.set(cacheKey, { token, issuedAtMs: nowMs });
    expiredJwtKeys.delete(cacheKey);
    jwtInflight.delete(cacheKey);
    return token;
  });
  jwtInflight.set(cacheKey, pending);
  try {
    return await pending;
  } catch (error) {
    jwtInflight.delete(cacheKey);
    throw error;
  }
}

export function invalidateApnsProviderJwt(credentials: ApnsCredentials): void {
  const cacheKey = jwtCacheKey(credentials);
  jwtCache.delete(cacheKey);
  expiredJwtKeys.add(cacheKey);
}

export function resetApnsProviderStateForTests(): void {
  jwtCache.clear();
  jwtInflight.clear();
  expiredJwtKeys.clear();
}

export function isHexWidgetToken(token: string): boolean {
  return /^[0-9a-fA-F]+$/.test(token) && token.length >= 8 && token.length % 2 === 0;
}

export function isApnsInvalidationTimestampMs(value: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= APNS_INVALIDATION_MS_MIN;
}

export type ApnsSessionOwner = {
  prepare: (credentials: ApnsCredentials, deadlineMs: number, nowMs?: () => number) => Promise<http2.ClientHttp2Session | null>;
  close: () => void;
};

function sessionCacheKey(credentials: ApnsCredentials): string {
  return `${credentials.environment}:${credentials.teamId}:${credentials.keyId}`;
}

export function createApnsSessionOwner(): ApnsSessionOwner {
  const sessions = new Map<string, CachedSession>();

  const close = () => {
    for (const session of sessions.values()) {
      session.client.close();
    }
    sessions.clear();
  };

  const prepare = async (
    credentials: ApnsCredentials,
    deadlineMs: number,
    nowMs: () => number = Date.now
  ): Promise<http2.ClientHttp2Session | null> => {
    const cacheKey = sessionCacheKey(credentials);
    const existing = sessions.get(cacheKey);
    if (existing && !existing.client.closed && !existing.client.destroyed) {
      return existing.client;
    }

    const remaining = deadlineMs - nowMs();
    if (remaining <= 0) return null;

    const client = http2.connect(`https://${apnsHost(credentials.environment)}`);
    sessions.set(cacheKey, { client });
    client.on("goaway", () => {
      client.close();
      sessions.delete(cacheKey);
    });
    client.on("error", () => {
      client.close();
      sessions.delete(cacheKey);
    });
    client.on("close", () => {
      sessions.delete(cacheKey);
    });

    const connected = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), remaining);
      client.once("connect", () => finish(true));
      client.once("error", () => finish(false));
      client.once("close", () => finish(false));
    });

    if (!connected || client.closed || client.destroyed) {
      client.close();
      sessions.delete(cacheKey);
      return null;
    }
    return client;
  };

  return { prepare, close };
}

export async function prepareApnsSubmission(args: {
  credentials: ApnsCredentials;
  deviceToken: string;
  deadlineMs: number;
  sessions: ApnsSessionOwner;
  nowMs?: () => number;
}): Promise<ApnsPreparedSubmission> {
  const nowMs = args.nowMs ?? Date.now;
  if (!isHexWidgetToken(args.deviceToken)) {
    return { ok: false, reason: "invalid_token" };
  }
  if (nowMs() >= args.deadlineMs) {
    return { ok: false, reason: "deadline" };
  }

  let jwt: string;
  try {
    jwt = await getCachedApnsProviderJwt(args.credentials, nowMs());
  } catch {
    return { ok: false, reason: "credentials" };
  }
  if (nowMs() >= args.deadlineMs) {
    return { ok: false, reason: "deadline" };
  }

  const client = await args.sessions.prepare(args.credentials, args.deadlineMs, nowMs);
  if (!client) {
    return { ok: false, reason: nowMs() >= args.deadlineMs ? "deadline" : "connect" };
  }
  return { ok: true, jwt, client };
}

export async function sendApnsWidgetRefresh(args: {
  credentials: ApnsCredentials;
  deviceToken: string;
  deadlineMs?: number;
  nowMs?: number;
  jwt?: string;
  client?: http2.ClientHttp2Session;
  sessions?: ApnsSessionOwner;
}): Promise<ApnsSendResult> {
  const unknown = (): ApnsSendResult => ({
    status: null,
    reason: null,
    invalidationTimestampMs: null,
    retryAfter: null,
    networkUnknown: true,
  });

  if (!isHexWidgetToken(args.deviceToken)) {
    return {
      status: 400,
      reason: "BadDeviceToken",
      invalidationTimestampMs: null,
      retryAfter: null,
      networkUnknown: false,
    };
  }

  const deadlineMs = args.deadlineMs ?? APNS_REQUEST_DEADLINE_MS;
  const now = args.nowMs ?? Date.now();
  let jwt = args.jwt;
  let client = args.client;
  if (!jwt || !client) {
    const owner = args.sessions ?? createApnsSessionOwner();
    const prepared = await prepareApnsSubmission({
      credentials: args.credentials,
      deviceToken: args.deviceToken,
      deadlineMs: now + deadlineMs,
      sessions: owner,
      nowMs: () => Date.now(),
    });
    if (!prepared.ok) return unknown();
    jwt = prepared.jwt;
    client = prepared.client;
  }

  const expiration = Math.floor(now / 1000) + APNS_WIDGET_EXPIRATION_SECONDS;

  return await new Promise<ApnsSendResult>((resolve) => {
    let settled = false;
    const finish = (result: ApnsSendResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let request: http2.ClientHttp2Stream;
    try {
      request = client.request({
        ":method": "POST",
        ":path": `/3/device/${args.deviceToken.toLowerCase()}`,
        authorization: `bearer ${jwt}`,
        "apns-topic": APNS_WIDGET_TOPIC,
        "apns-push-type": "widgets",
        "apns-priority": APNS_WIDGET_PRIORITY,
        "apns-expiration": String(expiration),
        "apns-collapse-id": APNS_WIDGET_COLLAPSE_ID,
        "content-type": "application/json",
      });
    } catch {
      finish(unknown());
      return;
    }

    const timer = setTimeout(() => {
      request.close(http2.constants.NGHTTP2_CANCEL);
      finish(unknown());
    }, Math.max(1, deadlineMs));

    let status: number | null = null;
    let retryAfter: string | null = null;
    const chunks: Buffer[] = [];

    request.on("response", (headers) => {
      const rawStatus = headers[":status"];
      status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus);
      const retry = headers["retry-after"];
      retryAfter = typeof retry === "string" ? retry : null;
    });
    request.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    request.on("error", () => {
      clearTimeout(timer);
      finish(unknown());
    });
    request.on("end", () => {
      clearTimeout(timer);
      let reason: string | null = null;
      let invalidationTimestampMs: number | null = null;
      const body = Buffer.concat(chunks).toString("utf8");
      if (body) {
        try {
          const parsed = JSON.parse(body) as { reason?: unknown; timestamp?: unknown };
          reason = typeof parsed.reason === "string" ? parsed.reason : null;
          invalidationTimestampMs =
            typeof parsed.timestamp === "number" ? parsed.timestamp : null;
        } catch {
          reason = null;
        }
      }
      if (reason === "ExpiredProviderToken") {
        invalidateApnsProviderJwt(args.credentials);
      }
      finish({
        status: Number.isFinite(status) ? status : null,
        reason,
        invalidationTimestampMs,
        retryAfter,
        networkUnknown: status == null,
      });
    });

    request.end(APNS_WIDGET_PAYLOAD);
  });
}

export function apnsEnvironmentForNamespace(namespace: string): ApnsEnvironment | null {
  if (namespace === "production") return "production";
  if (namespace === "sandbox") return "sandbox";
  return null;
}

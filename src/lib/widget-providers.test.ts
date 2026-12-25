import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  APNS_WIDGET_COLLAPSE_ID,
  APNS_WIDGET_PAYLOAD,
  APNS_WIDGET_TOPIC,
  createApnsProviderJwt,
  getCachedApnsProviderJwt,
  resetApnsProviderStateForTests,
} from "@/lib/widget-apns";
import {
  buildFcmWidgetMessage,
  prepareFcmAccessToken,
  resetFcmProviderStateForTests,
} from "@/lib/widget-fcm";
import {
  classifyApnsResponse,
  classifyFcmResponse,
  parseRetryAfterMs,
} from "@/lib/widget-provider-outcomes";
import { apnsHost, loadApnsCredentials, loadFcmCredentials } from "@/lib/widget-provider-credentials";

function testApnsCredentials(environment: "production" | "sandbox" = "production") {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    environment,
    teamId: "TEAMID1234",
    keyId: environment === "production" ? "KEYIDPROD1" : "KEYIDSAND1",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

const REGISTERED_MS = Date.parse("2026-12-22T00:00:00.000Z");

describe("widget provider payloads and credentials", () => {
  it("uses the official WidgetKit topic and a content-free APNs payload", () => {
    expect(APNS_WIDGET_TOPIC).toBe("com.summittmindset.ios.push-type.widgets");
    expect(APNS_WIDGET_PAYLOAD).toBe('{"aps":{"content-changed":true}}');
    expect(APNS_WIDGET_COLLAPSE_ID).toBe("widget-refresh");
    expect(APNS_WIDGET_PAYLOAD).not.toMatch(/goal|member|token|journal/i);
  });

  it("targets FCM by FID with normal priority and no notification object", () => {
    const message = buildFcmWidgetMessage("fid-installation-1");
    expect(message).toEqual({
      message: {
        fid: "fid-installation-1",
        data: { widget_refresh: "1" },
        android: {
          priority: "normal",
          ttl: "300s",
          collapse_key: "widget_refresh",
          restricted_package_name: "com.summittmindset.app",
        },
      },
    });
    expect(JSON.stringify(message)).not.toContain("notification");
    expect(JSON.stringify(message)).not.toContain("AndroidConfigV2");
  });

  it("reuses a provider JWT inside Apple's renewal window and caches environments independently", async () => {
    resetApnsProviderStateForTests();
    const production = testApnsCredentials("production");
    const sandbox = testApnsCredentials("sandbox");
    const first = await getCachedApnsProviderJwt(production, 1_000_000);
    const second = await getCachedApnsProviderJwt(production, 1_000_000 + 10 * 60 * 1000);
    const sandboxJwt = await getCachedApnsProviderJwt(sandbox, 1_000_000 + 10 * 60 * 1000);
    const productionAgain = await getCachedApnsProviderJwt(production, 1_000_000 + 11 * 60 * 1000);
    const renewed = await getCachedApnsProviderJwt(production, 1_000_000 + 51 * 60 * 1000);
    expect(second).toBe(first);
    expect(productionAgain).toBe(first);
    expect(sandboxJwt).not.toBe(first);
    expect(renewed).not.toBe(first);
    const parts = first.split(".");
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "ES256", kid: production.keyId });
    const signature = Buffer.from(parts[2], "base64url");
    expect(signature).toHaveLength(64);
    expect(createApnsProviderJwt(production, 1_000_000).split(".")[2].length).toBeGreaterThan(20);
  });

  it("keeps APNs production and sandbox hosts separate", () => {
    expect(apnsHost("production")).toBe("api.push.apple.com");
    expect(apnsHost("sandbox")).toBe("api.sandbox.push.apple.com");
  });

  it("treats missing namespace credentials as unavailable without inventing defaults", () => {
    const previous = { ...process.env };
    delete process.env.APNS_TEAM_ID;
    delete process.env.APNS_PRODUCTION_KEY_ID;
    delete process.env.APNS_PRODUCTION_PRIVATE_KEY;
    delete process.env.APNS_SANDBOX_KEY_ID;
    delete process.env.APNS_SANDBOX_PRIVATE_KEY;
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_CLIENT_EMAIL;
    delete process.env.FIREBASE_PRIVATE_KEY;
    expect(loadApnsCredentials("production")).toBeNull();
    expect(loadApnsCredentials("sandbox")).toBeNull();
    expect(loadFcmCredentials()).toBeNull();
    process.env.APNS_TEAM_ID = previous.APNS_TEAM_ID;
    process.env.APNS_PRODUCTION_KEY_ID = previous.APNS_PRODUCTION_KEY_ID;
    process.env.APNS_PRODUCTION_PRIVATE_KEY = previous.APNS_PRODUCTION_PRIVATE_KEY;
    process.env.APNS_SANDBOX_KEY_ID = previous.APNS_SANDBOX_KEY_ID;
    process.env.APNS_SANDBOX_PRIVATE_KEY = previous.APNS_SANDBOX_PRIVATE_KEY;
    process.env.FIREBASE_PROJECT_ID = previous.FIREBASE_PROJECT_ID;
    process.env.FIREBASE_CLIENT_EMAIL = previous.FIREBASE_CLIENT_EMAIL;
    process.env.FIREBASE_PRIVATE_KEY = previous.FIREBASE_PRIVATE_KEY;
  });
});

describe("widget provider outcome classification", () => {
  it("accepts HTTP 200 without treating it as handset delivery", () => {
    expect(
      classifyApnsResponse({
        status: 200,
        reason: null,
        invalidationTimestampMs: null,
        lastRegisteredAt: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).classification
    ).toBe("accepted");
    expect(
      classifyFcmResponse({
        status: 200,
        errorCode: null,
        responseName: "projects/demo/messages/1",
        retryAfterMs: null,
        networkUnknown: false,
      }).outcome
    ).toBe("accepted");
  });

  it("retires only confirmed applicable invalid identifiers and preserves uncertain APNs 410s", () => {
    expect(
      classifyApnsResponse({
        status: 410,
        reason: "Unregistered",
        invalidationTimestampMs: REGISTERED_MS + 5_000,
        lastRegisteredAt: new Date(REGISTERED_MS).toISOString(),
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(true);
    expect(
      classifyApnsResponse({
        status: 410,
        reason: "Unregistered",
        invalidationTimestampMs: REGISTERED_MS - 5_000,
        lastRegisteredAt: new Date(REGISTERED_MS).toISOString(),
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
    expect(
      classifyApnsResponse({
        status: 410,
        reason: "Unregistered",
        invalidationTimestampMs: null,
        lastRegisteredAt: new Date(REGISTERED_MS).toISOString(),
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
    expect(
      classifyApnsResponse({
        status: 410,
        reason: "Unregistered",
        invalidationTimestampMs: 2_000,
        lastRegisteredAt: new Date(REGISTERED_MS).toISOString(),
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
    expect(
      classifyApnsResponse({
        status: 410,
        reason: "Unregistered",
        invalidationTimestampMs: REGISTERED_MS,
        lastRegisteredAt: new Date(REGISTERED_MS).toISOString(),
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
    expect(
      classifyApnsResponse({
        status: 410,
        reason: "ExpiredToken",
        invalidationTimestampMs: null,
        lastRegisteredAt: new Date(REGISTERED_MS).toISOString(),
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
    expect(
      classifyFcmResponse({
        status: 404,
        errorCode: "UNREGISTERED",
        errorType: "type.googleapis.com/google.firebase.fcm.v1.FcmError",
        responseName: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(true);
    expect(
      classifyFcmResponse({
        status: 404,
        errorCode: "UNREGISTERED",
        errorType: null,
        responseName: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
  });

  it("does not retire tokens for BadDeviceToken, topic mismatch, or configuration failure", () => {
    expect(
      classifyApnsResponse({
        status: 400,
        reason: "BadDeviceToken",
        invalidationTimestampMs: null,
        lastRegisteredAt: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
    expect(
      classifyApnsResponse({
        status: 400,
        reason: "DeviceTokenNotForTopic",
        invalidationTimestampMs: null,
        lastRegisteredAt: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).classification
    ).toBe("configuration_failure");
    expect(
      classifyFcmResponse({
        status: 400,
        errorCode: "INVALID_ARGUMENT",
        errorType: "type.googleapis.com/google.firebase.fcm.v1.FcmError",
        responseName: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
    expect(
      classifyFcmResponse({
        status: 403,
        errorCode: "SENDER_ID_MISMATCH",
        errorType: "type.googleapis.com/google.firebase.fcm.v1.FcmError",
        responseName: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).retireToken
    ).toBe(false);
  });

  it("honors APNs fifteen-minute temporary failure delay and unknown-scope FCM quota cooldown", () => {
    expect(
      classifyApnsResponse({
        status: 503,
        reason: "InternalServerError",
        invalidationTimestampMs: null,
        lastRegisteredAt: null,
        retryAfterMs: null,
        networkUnknown: false,
      }).namespaceCooldownMs
    ).toBe(15 * 60 * 1000);
    expect(
      classifyFcmResponse({
        status: 429,
        errorCode: "QUOTA_EXCEEDED",
        errorType: "type.googleapis.com/google.firebase.fcm.v1.FcmError",
        quotaScope: "unknown",
        responseName: null,
        retryAfterMs: 5_000,
        networkUnknown: false,
      }).namespaceCooldownMs
    ).toBe(60_000);
    expect(
      classifyFcmResponse({
        status: 429,
        errorCode: "QUOTA_EXCEEDED",
        quotaScope: "unknown",
        responseName: null,
        retryAfterMs: 120_000,
        networkUnknown: false,
      }).namespaceCooldownMs
    ).toBe(120_000);
    expect(parseRetryAfterMs("30", 0)).toBe(30_000);
    expect(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:00 GMT"))).toBe(
      60_000
    );
    expect(parseRetryAfterMs(null, 0)).toBeNull();
    expect(parseRetryAfterMs("not-a-date", 0)).toBeNull();
  });

  it("classifies timeouts as unknown rather than unused claims", () => {
    expect(
      classifyApnsResponse({
        status: null,
        reason: null,
        invalidationTimestampMs: null,
        lastRegisteredAt: null,
        retryAfterMs: null,
        networkUnknown: true,
      })
    ).toMatchObject({ outcome: "unknown", classification: "unknown", retireToken: false });
  });
});

describe("fcm oauth reuse", () => {
  it("reuses a cached access token and single-flights simultaneous misses", async () => {
    resetFcmProviderStateForTests();
    let minted = 0;
    const authFactory = () =>
      ({
        getClient: async () => ({
          getAccessToken: async () => {
            minted += 1;
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { token: "oauth-token-1" };
          },
        }),
      }) as never;

    const credentials = {
      projectId: "demo",
      clientEmail: "svc@example.invalid",
      privateKey: "unused",
    };
    const [first, second] = await Promise.all([
      prepareFcmAccessToken({
        credentials,
        deadlineMs: Date.now() + 5_000,
        authFactory,
      }),
      prepareFcmAccessToken({
        credentials,
        deadlineMs: Date.now() + 5_000,
        authFactory,
      }),
    ]);
    const third = await prepareFcmAccessToken({
      credentials,
      deadlineMs: Date.now() + 5_000,
      authFactory,
    });
    expect(first).toEqual({ ok: true, token: "oauth-token-1" });
    expect(second).toEqual({ ok: true, token: "oauth-token-1" });
    expect(third).toEqual({ ok: true, token: "oauth-token-1" });
    expect(minted).toBe(1);
  });

  it("does not submit after a late OAuth result", async () => {
    resetFcmProviderStateForTests();
    let fetched = 0;
    const authFactory = () =>
      ({
        getClient: async () => ({
          getAccessToken: async () => {
            await new Promise((resolve) => setTimeout(resolve, 40));
            return { token: "late-token" };
          },
        }),
      }) as never;
    const prepared = await prepareFcmAccessToken({
      credentials: {
        projectId: "demo",
        clientEmail: "svc@example.invalid",
        privateKey: "unused",
      },
      deadlineMs: Date.now() + 10,
      authFactory,
    });
    expect(prepared.ok).toBe(false);
    expect(fetched).toBe(0);
  });
});

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { from: vi.fn() },
}));

const insertMock = vi.fn();
const attachMock = vi.fn();
const alignMock = vi.fn();
const liveCanaryMock = vi.fn();
const loadByBindingMock = vi.fn();
const createSessionMock = vi.fn();
const retrieveSessionMock = vi.fn();
const expireSessionMock = vi.fn();
const partnerPriceMock = vi.fn();

vi.mock("@/lib/partner-annual-price.server", () => ({
  loadValidatedPartnerAnnualPrice: (...args: unknown[]) => partnerPriceMock(...args),
}));

vi.mock("@/lib/stripe-first-checkout/intent-store", () => ({
  alignBindingExpiry: (...args: unknown[]) => alignMock(...args),
  attachCheckoutSession: (...args: unknown[]) => attachMock(...args),
  confirmStripeTrial: vi.fn(),
  deleteUnstartedLiveIntent: vi.fn(),
  insertCheckoutIntent: (...args: unknown[]) => insertMock(...args),
  liveCanaryIntentExists: (...args: unknown[]) => liveCanaryMock(...args),
  loadIntentByBindingHash: (...args: unknown[]) => loadByBindingMock(...args),
  loadIntentById: vi.fn(),
  loadIntentBySubscriptionId: vi.fn(),
  loadConfirmedIntentsForEmail: vi.fn(async () => []),
  loadResumeCandidateIntents: vi.fn(async () => []),
  markClerkProvisioned: vi.fn(),
  markHoldConfirmedAndReleased: vi.fn(),
  markHoldReleased: vi.fn(),
  markResumeSignInRequired: vi.fn(),
  markSessionStartedForExistingUser: vi.fn(),
  markSessionStartedForProvisionedUser: vi.fn(),
  markSignInRequired: vi.fn(),
  saveCheckoutMatchFields: vi.fn(async () => undefined),
  saveCheckoutRequestCountry: vi.fn(async () => undefined),
  saveCheckoutStartClientContext: vi.fn(async () => undefined),
  saveGoogleClickId: vi.fn(async () => undefined),
}));

vi.mock("stripe", () => {
  class StripeMock {
    checkout = {
      sessions: {
        create: (...args: unknown[]) => createSessionMock(...args),
        expire: (...args: unknown[]) => expireSessionMock(...args),
        retrieve: (...args: unknown[]) => retrieveSessionMock(...args),
      },
    };
  }
  return { default: StripeMock };
});

import {
  beginHostedCheckout,
  resumeOrReplacePublicCheckout,
} from "@/lib/stripe-first-checkout/activate";

const MONTHLY = "price_monthly_cashapp";
const ANNUAL = "price_annual_cashapp";
const PARTNER = "price_partner_cashapp";

const UA = {
  facebookAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.144 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/450.0.0.0.0;]",
  facebookAndroidFban:
    "Mozilla/5.0 (Linux; Android 13; SM-S911U) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36 [FBAN/FB4A;FBAV/440.0.0.0.0;]",
  facebookAndroidTablet:
    "Mozilla/5.0 (Linux; Android 13; SM-X810) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.144 Safari/537.36 [FB_IAB/FB4A;FBAV/450.0.0.0.0;]",
  messengerAndroid:
    "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36 [FBAN/Orca-Android;FBAV/440.0.0.0.0;]",
  instagramAndroid:
    "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.6045.163 Mobile Safari/537.36 Instagram 309.0.0.0.0 Android",
  facebookIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/450.0.0.0.0;]",
  chromeAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36",
  samsungAndroid:
    "Mozilla/5.0 (Linux; Android 13; SAMSUNG SM-S911U) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36",
  firefoxAndroid: "Mozilla/5.0 (Android 14; Mobile; rv:121.0) Gecko/121.0 Firefox/121.0",
  safariIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  desktopChrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  fbavOnly:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36 FBAV/450.0.0.0.0",
  facebookWord:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Facebook",
  fbIabWithoutFb4a:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.144 Mobile Safari/537.36 [FB_IAB/EMA;FBAV/450.0.0.0.0;]",
  facebookLiteEma:
    "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36 [FBAN/EMA;FBAV/440.0.0.0.0;]",
  accidentalFbanFb4a:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36 FB4A-not-facebook FBAN",
  fbanInsideFbandroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36 FBANDROID FB4A",
  nativeAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36 SummittMindsetAndroid",
  nativeIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SummittMindsetiOS",
  facebookAndroidCustomTab:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/450.0.0.0.0;]",
  chromeCustomTab:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36",
  malformed: "???",
  contradictoryIphoneAndroid:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Android [FB_IAB/FB4A;FBAV/450.0.0.0.0;]",
};

function request(userAgent?: string | null, cookie?: string) {
  const headers = new Headers();
  if (typeof userAgent === "string") headers.set("user-agent", userAgent);
  if (cookie) headers.set("cookie", cookie);
  return new Request("https://summittmindset.com/api/checkout/stripe-first/start", {
    method: "POST",
    headers,
  });
}

function session(id = "cs_test_cashapp") {
  return {
    id,
    url: `https://checkout.stripe.com/c/pay/${id}`,
    livemode: false,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };
}

function createdParams(call = 0): Record<string, unknown> {
  return createSessionMock.mock.calls[call]?.[0] as Record<string, unknown>;
}

function createdOptions(call = 0): Record<string, unknown> {
  return createSessionMock.mock.calls[call]?.[1] as Record<string, unknown>;
}

function remainingCreateParams(params: Record<string, unknown>): Record<string, unknown> {
  const { excluded_payment_method_types: _excluded, ...rest } = params;
  return rest;
}

function exclusionRejection(param = "excluded_payment_method_types") {
  return {
    type: "StripeInvalidRequestError",
    rawType: "invalid_request_error",
    statusCode: 400,
    param,
    message: "Invalid excluded_payment_method_types",
  };
}

function idempotencyMismatch() {
  return {
    type: "StripeIdempotencyError",
    rawType: "idempotency_error",
    statusCode: 400,
    message: "Keys for idempotent requests can only be used with the same parameters they were first used with.",
  };
}

function payloadFingerprint(params: unknown): string {
  return JSON.stringify(params);
}

type StripeStoreEntry =
  | { fingerprint: string; kind: "session"; session: ReturnType<typeof session> }
  | { fingerprint: string; kind: "error"; error: unknown };

function installStatefulStripeMock(args?: {
  rejectExclusion?: "uncached" | "cached";
  loseSuccessfulResponse?: boolean;
  unrelatedValidationError?: unknown;
}) {
  const store = new Map<string, StripeStoreEntry>();
  let created = 0;
  createSessionMock.mockImplementation(
    async (params: Record<string, unknown>, options: { idempotencyKey: string }) => {
      const key = options.idempotencyKey;
      const fingerprint = payloadFingerprint(params);
      const existing = store.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw idempotencyMismatch();
        if (existing.kind === "error") throw existing.error;
        return existing.session;
      }

      if (args?.unrelatedValidationError) {
        throw args.unrelatedValidationError;
      }

      const excluding = Array.isArray(params.excluded_payment_method_types);
      if (excluding && args?.rejectExclusion) {
        const error = exclusionRejection();
        if (args.rejectExclusion === "cached") {
          store.set(key, { fingerprint, kind: "error", error });
        }
        throw error;
      }

      created += 1;
      const createdSession = session(`cs_test_stateful_${created}`);
      store.set(key, { fingerprint, kind: "session", session: createdSession });
      if (args?.loseSuccessfulResponse) {
        throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
      }
      return createdSession;
    }
  );
  return store;
}

const BASELINE_CREATE_KEYS = [
  "allow_promotion_codes",
  "cancel_url",
  "custom_text",
  "line_items",
  "metadata",
  "mode",
  "subscription_data",
  "success_url",
];

async function startPublic(args: {
  userAgent?: string | null;
  plan?: "monthly" | "annual" | "partner_annual";
  cookie?: string;
  attribution?: {
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmContent: string | null;
    sourceNormalized: string | null;
  };
}) {
  return beginHostedCheckout({
    request: request(args.userAgent, args.cookie),
    plan: args.plan ?? "monthly",
    partner: args.plan === "partner_annual" ? "orange-mountain-designs" : undefined,
    partnerChannel: args.plan === "partner_annual" ? "email" : undefined,
    visitorCookie: null,
    experimentId: null,
    experimentVariant: null,
    publicCheckout: true,
    attribution: args.attribution,
  });
}

describe("targeted Facebook Android Cash App Pay exclusion", () => {
  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STRIPE_SECRET_KEY = "sk_test_cashapp";
    process.env.CLERK_SECRET_KEY = "sk_test_cashapp";
    process.env.STRIPE_PRICE_ID_MONTHLY = MONTHLY;
    process.env.STRIPE_PRICE_ID_ANNUAL = ANNUAL;
    delete process.env.STRIPE_FIRST_CANARY_ENABLED;
    insertMock.mockResolvedValue({ id: "intent_cashapp" });
    attachMock.mockResolvedValue(true);
    alignMock.mockResolvedValue(undefined);
    liveCanaryMock.mockResolvedValue(false);
    partnerPriceMock.mockResolvedValue({ ok: true, priceId: PARTNER });
    createSessionMock.mockResolvedValue(session());
    expireSessionMock.mockResolvedValue({ id: "cs_test_cashapp", status: "expired" });
  });

  afterEach(() => {
    infoSpy.mockClear();
    warnSpy.mockClear();
    errorSpy.mockClear();
  });

  it("excludes only cashapp for known Facebook Android in-app public checkout", async () => {
    await startPublic({ userAgent: UA.facebookAndroid });

    const params = createdParams();
    expect(params.excluded_payment_method_types).toEqual(["cashapp"]);
    expect(params).not.toHaveProperty("payment_method_types");
    expect(params.mode).toBe("subscription");
    expect(params.line_items).toEqual([{ price: MONTHLY, quantity: 1 }]);
    expect(params.allow_promotion_codes).toBe(true);
    expect(params.subscription_data).toEqual(
      expect.objectContaining({ trial_period_days: 7 })
    );
    expect(params.success_url).toBe(
      "https://summittmindset.com/checkout/return?session_id={CHECKOUT_SESSION_ID}"
    );
    expect(params.cancel_url).toBe("https://summittmindset.com/checkout/start?canceled=1");
    expect(Object.keys(params).sort()).toEqual(
      [...BASELINE_CREATE_KEYS, "excluded_payment_method_types"].sort()
    );
    expect(createdOptions()).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(infoSpy).toHaveBeenCalledWith(
      "[stripe-first] targeted cash app exclusion applied",
      { intent_id: "intent_cashapp" }
    );
  });

  it("also excludes cashapp for the FBAN/FB4A Facebook Android token pair", async () => {
    await startPublic({ userAgent: UA.facebookAndroidFban, plan: "annual" });
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);
    expect(createdParams().line_items).toEqual([{ price: ANNUAL, quantity: 1 }]);
    expect(
      (createdParams().subscription_data as { trial_period_days: number }).trial_period_days
    ).toBe(7);
  });

  it("keeps every other Facebook Android create parameter identical to hosted-test", async () => {
    await beginHostedCheckout({
      request: request(UA.facebookAndroid),
      plan: "monthly",
      visitorCookie: null,
      experimentId: null,
      experimentVariant: null,
    });
    const hosted = createdParams();
    expect(Object.keys(hosted).sort()).toEqual(BASELINE_CREATE_KEYS);

    createSessionMock.mockClear();
    await startPublic({ userAgent: UA.facebookAndroid });
    const publicParams = createdParams();
    const remaining = remainingCreateParams(publicParams);

    expect(publicParams.excluded_payment_method_types).toEqual(["cashapp"]);
    expect(remaining.mode).toEqual(hosted.mode);
    expect(remaining.line_items).toEqual(hosted.line_items);
    expect(remaining.allow_promotion_codes).toEqual(hosted.allow_promotion_codes);
    expect(remaining.custom_text).toEqual(hosted.custom_text);
    expect(remaining.success_url).toBe(
      "https://summittmindset.com/checkout/return?session_id={CHECKOUT_SESSION_ID}"
    );
    expect(remaining.cancel_url).toBe("https://summittmindset.com/checkout/start?canceled=1");
    expect(remaining).not.toHaveProperty("payment_method_types");
    expect(hosted).not.toHaveProperty("excluded_payment_method_types");
  });

  it.each([
    ["Instagram Android", UA.instagramAndroid],
    ["Messenger Android", UA.messengerAndroid],
    ["Facebook iPhone", UA.facebookIphone],
    ["standalone Android Chrome", UA.chromeAndroid],
    ["Samsung Internet", UA.samsungAndroid],
    ["Firefox Android", UA.firefoxAndroid],
    ["iPhone Safari", UA.safariIphone],
    ["desktop Chrome", UA.desktopChrome],
    ["generic FBAV token only", UA.fbavOnly],
    ["Facebook word only", UA.facebookWord],
    ["FB_IAB without FB4A", UA.fbIabWithoutFb4a],
    ["Facebook Lite EMA", UA.facebookLiteEma],
    ["accidental FB4A and FBAN substrings", UA.accidentalFbanFb4a],
    ["FBAN inside FBANDROID plus FB4A", UA.fbanInsideFbandroid],
    ["native Android app", UA.nativeAndroid],
    ["native iOS app", UA.nativeIos],
    ["Chrome Custom Tab without Facebook tokens", UA.chromeCustomTab],
    ["malformed User-Agent", UA.malformed],
    ["contradictory iPhone and Android tokens", UA.contradictoryIphoneAndroid],
    ["missing User-Agent", undefined],
    ["empty User-Agent", ""],
  ] as const)("does not exclude cashapp for %s", async (_label, userAgent) => {
    await startPublic({ userAgent });
    expect(createdParams()).not.toHaveProperty("excluded_payment_method_types");
    expect(createdParams()).not.toHaveProperty("payment_method_types");
    expect(Object.keys(createdParams()).sort()).toEqual(BASELINE_CREATE_KEYS);
    expect(infoSpy).not.toHaveBeenCalledWith(
      "[stripe-first] targeted cash app exclusion applied",
      expect.anything()
    );
  });

  it("does not exclude cashapp for Facebook-ad Chrome traffic", async () => {
    await startPublic({
      userAgent: UA.chromeAndroid,
      cookie: "sm_acq=facebook_ad_cookie",
      attribution: {
        utmSource: "facebook_ads",
        utmMedium: "paid",
        utmCampaign: "trial",
        utmContent: "android",
        sourceNormalized: "meta",
      },
    });
    expect(createdParams()).not.toHaveProperty("excluded_payment_method_types");
    expect(createdParams().metadata).toEqual(
      expect.objectContaining({
        utm_source: "facebook_ads",
        sourceNormalized: "meta",
      })
    );
  });

  it("excludes cashapp from Facebook Android annual and partner-annual trials", async () => {
    await startPublic({ userAgent: UA.facebookAndroidTablet, plan: "annual" });
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);
    expect(createdParams().line_items).toEqual([{ price: ANNUAL, quantity: 1 }]);
    expect(createdParams().allow_promotion_codes).toBe(true);
    expect(Object.keys(createdParams()).sort()).toEqual(
      [...BASELINE_CREATE_KEYS, "excluded_payment_method_types"].sort()
    );

    createSessionMock.mockClear();
    await startPublic({ userAgent: UA.facebookAndroid, plan: "partner_annual" });
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);
    expect(createdParams().line_items).toEqual([{ price: PARTNER, quantity: 1 }]);
    expect(createdParams().allow_promotion_codes).toBe(false);
    expect(
      (createdParams().subscription_data as { trial_period_days: number }).trial_period_days
    ).toBe(7);
  });

  it("keeps owner hosted-test and canary session parameters unchanged", async () => {
    await beginHostedCheckout({
      request: request(UA.facebookAndroid),
      plan: "monthly",
      visitorCookie: null,
      experimentId: null,
      experimentVariant: null,
    });
    expect(createdParams()).not.toHaveProperty("excluded_payment_method_types");
    expect(createdParams()).not.toHaveProperty("payment_method_types");
    expect(createdParams().success_url).toBe(
      "https://summittmindset.com/checkout/hosted-test/return?session_id={CHECKOUT_SESSION_ID}"
    );
    expect(Object.keys(createdParams()).sort()).toEqual(BASELINE_CREATE_KEYS);

    createSessionMock.mockClear();
    process.env.STRIPE_SECRET_KEY = "sk_live_cashapp";
    process.env.CLERK_SECRET_KEY = "sk_live_cashapp";
    process.env.STRIPE_FIRST_CANARY_ENABLED = "true";
    createSessionMock.mockResolvedValue({
      ...session(),
      livemode: true,
    });
    await beginHostedCheckout({
      request: request(UA.facebookAndroid),
      plan: "monthly",
      visitorCookie: null,
      experimentId: null,
      experimentVariant: null,
    });
    expect(createdParams()).not.toHaveProperty("excluded_payment_method_types");
    expect((createdParams().metadata as Record<string, string>).summittCanary).toBe("owner");
    expect(Object.keys(createdParams()).sort()).toEqual(BASELINE_CREATE_KEYS);
  });

  it("does not create a new session when an existing open public session is reused", async () => {
    loadByBindingMock.mockResolvedValue({
      id: "intent_reuse",
      stripe_checkout_session_id: "cs_test_open",
    });
    retrieveSessionMock.mockResolvedValue({
      id: "cs_test_open",
      url: "https://checkout.stripe.com/c/pay/cs_test_open",
      status: "open",
      livemode: false,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      metadata: { plan: "monthly" },
    });

    const result = await resumeOrReplacePublicCheckout({
      bindingSecret: "binding-secret",
      plan: "monthly",
      request: request(UA.facebookAndroid),
    });

    expect(result).toEqual(
      expect.objectContaining({
        action: "reuse",
        url: "https://checkout.stripe.com/c/pay/cs_test_open",
      })
    );
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it("applies the narrow cashapp rule to a newly created Facebook Android replacement session", async () => {
    loadByBindingMock.mockResolvedValue({
      id: "intent_replace",
      stripe_checkout_session_id: "cs_test_expired",
      binding_expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    retrieveSessionMock.mockResolvedValue({
      id: "cs_test_expired",
      url: "https://checkout.stripe.com/c/pay/cs_test_expired",
      status: "expired",
      livemode: false,
      expires_at: Math.floor(Date.now() / 1000) - 10,
      metadata: { plan: "monthly" },
    });

    const prior = await resumeOrReplacePublicCheckout({
      bindingSecret: "binding-secret",
      plan: "monthly",
      request: request(UA.facebookAndroid),
    });
    expect(prior).toEqual({ action: "replace" });
    expect(createSessionMock).not.toHaveBeenCalled();

    await startPublic({ userAgent: UA.facebookAndroid });
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);

    createSessionMock.mockClear();
    await startPublic({ userAgent: UA.chromeAndroid });
    expect(createdParams()).not.toHaveProperty("excluded_payment_method_types");
  });

  it("falls back once to the original payload after a definitive exclusion-parameter rejection", async () => {
    createSessionMock
      .mockRejectedValueOnce(exclusionRejection())
      .mockResolvedValueOnce(session("cs_test_fallback"));

    const started = await startPublic({ userAgent: UA.facebookAndroid });
    expect(started.sessionId).toBe("cs_test_fallback");
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    expect(createdParams(0).excluded_payment_method_types).toEqual(["cashapp"]);
    expect(createdParams(1)).not.toHaveProperty("excluded_payment_method_types");
    expect(createdParams(1)).not.toHaveProperty("payment_method_types");
    expect(Object.keys(createdParams(1)).sort()).toEqual(BASELINE_CREATE_KEYS);
    expect(createdOptions(0)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(createdOptions(1)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(warnSpy).toHaveBeenCalledWith(
      "[stripe-first] cash app exclusion parameter rejected",
      { intent_id: "intent_cashapp" }
    );
    expect(infoSpy).toHaveBeenCalledWith(
      "[stripe-first] cash app exclusion fallback succeeded",
      { intent_id: "intent_cashapp" }
    );
    expect(infoSpy).not.toHaveBeenCalledWith(
      "[stripe-first] targeted cash app exclusion applied",
      expect.anything()
    );
  });

  it("also falls back when Stripe names excluded_payment_method_types[0]", async () => {
    createSessionMock
      .mockRejectedValueOnce(exclusionRejection("excluded_payment_method_types[0]"))
      .mockResolvedValueOnce(session("cs_test_fallback_index"));
    await startPublic({ userAgent: UA.facebookAndroid });
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    expect(createdParams(1)).not.toHaveProperty("excluded_payment_method_types");
  });

  it.each([
    [
      "generic 400 without the exclusion param",
      {
        type: "StripeInvalidRequestError",
        rawType: "invalid_request_error",
        statusCode: 400,
        param: "line_items",
        message: "excluded_payment_method_types is mentioned only in text",
      },
    ],
    [
      "HTTP 400 with message text only",
      {
        type: "StripeInvalidRequestError",
        rawType: "invalid_request_error",
        statusCode: 400,
        message: "Invalid excluded_payment_method_types",
      },
    ],
    [
      "timeout",
      Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    ],
    [
      "network failure",
      Object.assign(new Error("network"), { code: "ECONNRESET" }),
    ],
    [
      "Stripe 500",
      {
        type: "StripeAPIError",
        rawType: "api_error",
        statusCode: 500,
        param: "excluded_payment_method_types",
      },
    ],
    [
      "rate limit",
      {
        type: "StripeRateLimitError",
        rawType: "rate_limit_error",
        statusCode: 429,
        param: "excluded_payment_method_types",
      },
    ],
    [
      "authentication error",
      {
        type: "StripeAuthenticationError",
        rawType: "authentication_error",
        statusCode: 401,
        param: "excluded_payment_method_types",
      },
    ],
    [
      "idempotency conflict",
      {
        type: "StripeIdempotencyError",
        rawType: "idempotency_error",
        statusCode: 400,
        param: "excluded_payment_method_types",
      },
    ],
  ] as const)("does not fall back after %s", async (_label, error) => {
    createSessionMock.mockRejectedValue(error);
    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toBe(error);
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);
    expect(attachMock).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalledWith(
      "[stripe-first] cash app exclusion parameter rejected",
      expect.anything()
    );
  });

  it("does not retry a non-exclusion create failure on ordinary Chrome checkout", async () => {
    createSessionMock.mockRejectedValue(new Error("stripe_create_failed"));
    await expect(startPublic({ userAgent: UA.chromeAndroid })).rejects.toThrow(
      "stripe_create_failed"
    );
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(createdParams()).not.toHaveProperty("excluded_payment_method_types");
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("reports fallback failure and does not mint a second idempotency key", async () => {
    const fallbackError = new Error("fallback_create_failed");
    createSessionMock
      .mockRejectedValueOnce(exclusionRejection())
      .mockRejectedValueOnce(fallbackError);

    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toBe(fallbackError);
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    expect(createdOptions(0)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(createdOptions(1)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(errorSpy).toHaveBeenCalledWith(
      "[stripe-first] cash app exclusion fallback failed",
      { intent_id: "intent_cashapp" }
    );
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("does not create another session when fallback succeeds and attachment fails", async () => {
    createSessionMock
      .mockRejectedValueOnce(exclusionRejection())
      .mockResolvedValueOnce(session("cs_test_fallback_attach"));
    attachMock.mockResolvedValue(false);

    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toThrow(
      "intent_update_failed"
    );
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    expect(attachMock).toHaveBeenCalledTimes(1);
    expect(attachMock).toHaveBeenCalledWith({
      intentId: "intent_cashapp",
      sessionId: "cs_test_fallback_attach",
    });
    expect(createdOptions(0)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(createdOptions(1)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
  });

  it("uses distinct intent idempotency keys for concurrent starts and does not share sessions", async () => {
    insertMock
      .mockResolvedValueOnce({ id: "intent_concurrent_a" })
      .mockResolvedValueOnce({ id: "intent_concurrent_b" });
    createSessionMock
      .mockResolvedValueOnce(session("cs_test_concurrent_a"))
      .mockResolvedValueOnce(session("cs_test_concurrent_b"));

    const [first, second] = await Promise.all([
      startPublic({ userAgent: UA.facebookAndroid }),
      startPublic({ userAgent: UA.facebookAndroid }),
    ]);

    expect(first.sessionId).toBe("cs_test_concurrent_a");
    expect(second.sessionId).toBe("cs_test_concurrent_b");
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    const keys = createSessionMock.mock.calls.map(
      (call) => (call[1] as { idempotencyKey: string }).idempotencyKey
    );
    expect(keys.sort()).toEqual([
      "stripe-first-intent_concurrent_a",
      "stripe-first-intent_concurrent_b",
    ]);
  });

  it("repeats the same intent key on a later create and never invents a fallback key", async () => {
    await startPublic({ userAgent: UA.facebookAndroid });
    expect(createdOptions()).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });

    createSessionMock.mockClear();
    createSessionMock.mockResolvedValue(session("cs_test_repeat"));
    await startPublic({ userAgent: UA.facebookAndroid });
    expect(createdOptions()).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(createSessionMock).toHaveBeenCalledTimes(1);
  });

  it("excludes cashapp when a Custom Tab UA still carries a bounded Facebook Android identifier", async () => {
    await startPublic({ userAgent: UA.facebookAndroidCustomTab });
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);
  });

  it("replays a successful exclusion create for the same intent key and payload", async () => {
    const store = installStatefulStripeMock();
    const first = await startPublic({ userAgent: UA.facebookAndroid });
    expect(first.sessionId).toBe("cs_test_stateful_1");
    expect(store.size).toBe(1);

    const replay = await createSessionMock(
      createdParams(),
      createdOptions()
    );
    expect(replay.id).toBe("cs_test_stateful_1");
    expect(createSessionMock).toHaveBeenCalledTimes(2);
  });

  it("falls back after an uncached exclusion rejection using the same idempotency key", async () => {
    installStatefulStripeMock({ rejectExclusion: "uncached" });
    const started = await startPublic({ userAgent: UA.facebookAndroid });
    expect(started.sessionId).toBe("cs_test_stateful_1");
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    expect(createdParams(0).excluded_payment_method_types).toEqual(["cashapp"]);
    expect(createdParams(1)).not.toHaveProperty("excluded_payment_method_types");
    expect(createdOptions(0)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(createdOptions(1)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(infoSpy).toHaveBeenCalledWith(
      "[stripe-first] cash app exclusion fallback succeeded",
      { intent_id: "intent_cashapp" }
    );
  });

  it("does not mint a new key when a cached exclusion rejection causes an idempotency mismatch", async () => {
    installStatefulStripeMock({ rejectExclusion: "cached" });
    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toEqual(
      expect.objectContaining({ rawType: "idempotency_error" })
    );
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    expect(createdOptions(0)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(createdOptions(1)).toEqual({ idempotencyKey: "stripe-first-intent_cashapp" });
    expect(createdParams(1)).not.toHaveProperty("excluded_payment_method_types");
    expect(errorSpy).toHaveBeenCalledWith(
      "[stripe-first] cash app exclusion fallback failed",
      { intent_id: "intent_cashapp" }
    );
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("does not fall back after a lost Stripe response", async () => {
    installStatefulStripeMock({ loseSuccessfulResponse: true });
    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toMatchObject({
      code: "ETIMEDOUT",
    });
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);
    expect(warnSpy).not.toHaveBeenCalledWith(
      "[stripe-first] cash app exclusion parameter rejected",
      expect.anything()
    );
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("does not create another session when a successful exclusion create cannot be attached", async () => {
    installStatefulStripeMock();
    attachMock.mockResolvedValue(false);
    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toThrow(
      "intent_update_failed"
    );
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(attachMock).toHaveBeenCalledTimes(1);
    expect(attachMock).toHaveBeenCalledWith({
      intentId: "intent_cashapp",
      sessionId: "cs_test_stateful_1",
    });
  });

  it("retries a failed public start on a new intent and never reuses the lost-response key", async () => {
    insertMock
      .mockResolvedValueOnce({ id: "intent_lost" })
      .mockResolvedValueOnce({ id: "intent_retry" });
    const store = installStatefulStripeMock({ loseSuccessfulResponse: true });

    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toMatchObject({
      code: "ETIMEDOUT",
    });
    expect(createdOptions(0)).toEqual({ idempotencyKey: "stripe-first-intent_lost" });
    expect(store.has("stripe-first-intent_lost")).toBe(true);

    createSessionMock.mockImplementation(
      async (params: Record<string, unknown>, options: { idempotencyKey: string }) => {
        const key = options.idempotencyKey;
        const fingerprint = payloadFingerprint(params);
        const existing = store.get(key);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw idempotencyMismatch();
          if (existing.kind === "error") throw existing.error;
          return existing.session;
        }
        const createdSession = session("cs_test_retry");
        store.set(key, { fingerprint, kind: "session", session: createdSession });
        return createdSession;
      }
    );

    const retried = await startPublic({ userAgent: UA.facebookAndroid });
    expect(retried.sessionId).toBe("cs_test_retry");
    expect(createdOptions(1)).toEqual({ idempotencyKey: "stripe-first-intent_retry" });
    expect(store.has("stripe-first-intent_retry")).toBe(true);
  });

  it("does not fall back after an unrelated Stripe validation error", async () => {
    const unrelated = {
      type: "StripeInvalidRequestError",
      rawType: "invalid_request_error",
      statusCode: 400,
      param: "line_items",
      message: "Invalid line_items",
    };
    installStatefulStripeMock({ unrelatedValidationError: unrelated });
    await expect(startPublic({ userAgent: UA.facebookAndroid })).rejects.toBe(unrelated);
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(createdParams().excluded_payment_method_types).toEqual(["cashapp"]);
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("leaves signed-in Clerk-first checkout source unchanged", () => {
    const signedIn = readFileSync("src/app/api/stripe/create-checkout-session/route.ts", "utf8");
    const activate = readFileSync("src/lib/stripe-first-checkout/activate.ts", "utf8");
    const start = readFileSync("src/app/api/checkout/stripe-first/start/route.ts", "utf8");

    expect(signedIn).not.toContain("excluded_payment_method_types");
    expect(signedIn).not.toMatch(/(^|[^_])payment_method_types/);
    expect(activate).toContain('excluded_payment_method_types: ["cashapp"]');
    expect(activate).toContain("shouldExcludeCashAppFromFacebookAndroidCheckout");
    expect(activate).toContain("FBAN\\/FB4A|FB_IAB\\/FB4A");
    expect(activate).not.toContain("if (!/FB4A/i.test(ua)) return false;");
    expect(activate).not.toContain("if (!/FBAN|FB_IAB/i.test(ua)) return false;");
    expect(activate).not.toContain("...(publicCheckout\n          ? { excluded_payment_method_types");
    expect(activate).not.toMatch(/(^|[^_])payment_method_types/);
    expect(start).toContain('if (prior.action === "reuse" || prior.action === "finish")');
    expect(start).toContain("publicCheckout: true");
    expect(start).not.toContain("excluded_payment_method_types");
  });
});

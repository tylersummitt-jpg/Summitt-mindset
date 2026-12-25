/**
 * Structured provider outcome classification.
 * Provider acceptance is not proof that a phone refreshed.
 */

export type WidgetClassifiedOutcome = {
  outcome: "accepted" | "retryable_failure" | "invalid_token" | "unknown";
  classification:
    | "accepted"
    | "invalid_token"
    | "retryable_failure"
    | "rate_limited"
    | "configuration_failure"
    | "payload_failure"
    | "unknown"
    | "no_attempt";
  retireToken: boolean;
  namespaceCooldownMs: number | null;
  namespaceCooldownReason: "temporary_failure" | "rate_limited" | "configuration_failure" | "quota" | null;
};

const APNS_TEMPORARY_COOLDOWN_MS = 15 * 60 * 1000;
const CONFIGURATION_COOLDOWN_MS = 15 * 60 * 1000;
const FCM_QUOTA_MINIMUM_MS = 60 * 1000;

export function parseRetryAfterMs(header: string | null | undefined, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

function conservativeKeep(classification: WidgetClassifiedOutcome["classification"] = "unknown"): WidgetClassifiedOutcome {
  return {
    outcome: classification === "unknown" ? "unknown" : "retryable_failure",
    classification,
    retireToken: false,
    namespaceCooldownMs: null,
    namespaceCooldownReason: null,
  };
}

function apnsInvalidationApplies(args: {
  invalidationTimestampMs: number | null;
  lastRegisteredAt: string | null;
}): boolean {
  if (
    typeof args.invalidationTimestampMs !== "number" ||
    !Number.isFinite(args.invalidationTimestampMs) ||
    args.invalidationTimestampMs < 1_000_000_000_000
  ) {
    return false;
  }
  if (!args.lastRegisteredAt) return false;
  const registeredMs = Date.parse(args.lastRegisteredAt);
  if (Number.isNaN(registeredMs)) return false;
  return args.invalidationTimestampMs > registeredMs;
}

export function classifyApnsResponse(args: {
  status: number | null;
  reason: string | null;
  invalidationTimestampMs: number | null;
  lastRegisteredAt: string | null;
  retryAfterMs: number | null;
  networkUnknown: boolean;
}): WidgetClassifiedOutcome {
  if (args.networkUnknown || args.status == null) {
    return {
      outcome: "unknown",
      classification: "unknown",
      retireToken: false,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  if (args.status === 200) {
    return {
      outcome: "accepted",
      classification: "accepted",
      retireToken: false,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  if (args.status === 410 && (args.reason === "Unregistered" || args.reason === "ExpiredToken")) {
    if (!apnsInvalidationApplies(args)) {
      return conservativeKeep("unknown");
    }
    return {
      outcome: "invalid_token",
      classification: "invalid_token",
      retireToken: true,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  if (args.status === 429) {
    const providerWide = args.reason === "TooManyProviderTokenUpdates";
    return {
      outcome: "retryable_failure",
      classification: "rate_limited",
      retireToken: false,
      namespaceCooldownMs: providerWide ? Math.max(args.retryAfterMs ?? 60_000, 60_000) : null,
      namespaceCooldownReason: providerWide ? "rate_limited" : null,
    };
  }

  if (args.status >= 500) {
    return {
      outcome: "retryable_failure",
      classification: "retryable_failure",
      retireToken: false,
      namespaceCooldownMs: Math.max(args.retryAfterMs ?? 0, APNS_TEMPORARY_COOLDOWN_MS),
      namespaceCooldownReason: "temporary_failure",
    };
  }

  if (
    args.reason === "ExpiredProviderToken" ||
    args.reason === "InvalidProviderToken" ||
    args.reason === "MissingProviderToken" ||
    args.status === 403
  ) {
    return {
      outcome: "retryable_failure",
      classification: "configuration_failure",
      retireToken: false,
      namespaceCooldownMs: CONFIGURATION_COOLDOWN_MS,
      namespaceCooldownReason: "configuration_failure",
    };
  }

  if (
    args.reason === "BadDeviceToken" ||
    args.reason === "DeviceTokenNotForTopic" ||
    args.reason === "TopicDisallowed" ||
    args.reason === "BadTopic" ||
    args.reason === "BadEnvironmentKeyInToken" ||
    args.reason === "BadCertificateEnvironment"
  ) {
    return {
      outcome: "retryable_failure",
      classification: args.reason === "BadDeviceToken" ? "payload_failure" : "configuration_failure",
      retireToken: false,
      namespaceCooldownMs:
        args.reason === "BadDeviceToken" ? null : CONFIGURATION_COOLDOWN_MS,
      namespaceCooldownReason: args.reason === "BadDeviceToken" ? null : "configuration_failure",
    };
  }

  if (args.status === 400 || args.status === 413) {
    return {
      outcome: "retryable_failure",
      classification: "payload_failure",
      retireToken: false,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  return {
    outcome: "unknown",
    classification: "unknown",
    retireToken: false,
    namespaceCooldownMs: null,
    namespaceCooldownReason: null,
  };
}

export function classifyFcmResponse(args: {
  status: number | null;
  errorCode: string | null;
  errorType?: string | null;
  quotaScope?: "device" | "provider" | "unknown" | null;
  responseName: string | null;
  retryAfterMs: number | null;
  networkUnknown: boolean;
}): WidgetClassifiedOutcome {
  if (args.networkUnknown || args.status == null) {
    return {
      outcome: "unknown",
      classification: "unknown",
      retireToken: false,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  if (args.status === 200 && typeof args.responseName === "string" && args.responseName.length > 0) {
    return {
      outcome: "accepted",
      classification: "accepted",
      retireToken: false,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  if (
    args.status === 404 &&
    args.errorType === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
    args.errorCode === "UNREGISTERED"
  ) {
    return {
      outcome: "invalid_token",
      classification: "invalid_token",
      retireToken: true,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  if (args.status === 429 || args.errorCode === "QUOTA_EXCEEDED") {
    // Parser-supplied quota scope is currently unknown. Device-specific
    // exemption is unreachable until typed device evidence exists.
    const deviceOnly = args.quotaScope === "device";
    return {
      outcome: "retryable_failure",
      classification: "rate_limited",
      retireToken: false,
      namespaceCooldownMs: deviceOnly ? null : Math.max(args.retryAfterMs ?? 0, FCM_QUOTA_MINIMUM_MS),
      namespaceCooldownReason: deviceOnly ? null : "quota",
    };
  }

  if (args.status >= 500 || args.errorCode === "UNAVAILABLE" || args.errorCode === "INTERNAL") {
    return {
      outcome: "retryable_failure",
      classification: "retryable_failure",
      retireToken: false,
      namespaceCooldownMs: Math.max(args.retryAfterMs ?? 0, 60_000),
      namespaceCooldownReason: "temporary_failure",
    };
  }

  if (
    args.status === 401 ||
    args.status === 403 ||
    args.errorCode === "THIRD_PARTY_AUTH_ERROR" ||
    args.errorCode === "SENDER_ID_MISMATCH"
  ) {
    return {
      outcome: "retryable_failure",
      classification: "configuration_failure",
      retireToken: false,
      namespaceCooldownMs: CONFIGURATION_COOLDOWN_MS,
      namespaceCooldownReason: "configuration_failure",
    };
  }

  if (args.errorCode === "INVALID_ARGUMENT" || args.status === 400) {
    return {
      outcome: "retryable_failure",
      classification: "payload_failure",
      retireToken: false,
      namespaceCooldownMs: null,
      namespaceCooldownReason: null,
    };
  }

  return {
    outcome: "unknown",
    classification: "unknown",
    retireToken: false,
    namespaceCooldownMs: null,
    namespaceCooldownReason: null,
  };
}

export function missingCredentialOutcome(): WidgetClassifiedOutcome {
  return {
    outcome: "unknown",
    classification: "no_attempt",
    retireToken: false,
    namespaceCooldownMs: CONFIGURATION_COOLDOWN_MS,
    namespaceCooldownReason: "configuration_failure",
  };
}

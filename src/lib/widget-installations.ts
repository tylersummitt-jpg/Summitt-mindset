/**
 * Server-side widget installation registration.
 * Member and session identity come from verified Clerk auth.
 * The installation proof authorizes control of one registration only.
 */

import "server-only";

import { createHash } from "node:crypto";

import { supabaseServer } from "@/lib/supabase-server";

export const WIDGET_PROVIDER_NAMESPACES = ["production", "sandbox"] as const;
export type WidgetProviderNamespace = (typeof WIDGET_PROVIDER_NAMESPACES)[number];
export const WIDGET_INSTALLATION_MAX_BODY_CHARS = 8192;
export const WIDGET_AUTH_GENERATION_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const WIDGET_INSTALLATION_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

const DISCOVER_FIELDS = ["operation", "platform", "installationId", "ownershipProof"] as const;
const REGISTER_FIELDS = [
  "operation",
  "platform",
  "installationId",
  "ownershipProof",
  "expectedRevision",
  "authGeneration",
  "providerToken",
  "widgetKind",
  "providerNamespace",
  "reassert",
] as const;
const UNREGISTER_FIELDS = [
  "operation",
  "platform",
  "installationId",
  "ownershipProof",
  "expectedRevision",
  "authGeneration",
] as const;

export type WidgetPlatform = "ios" | "android";
export type WidgetInstallationOperation = "register" | "discover" | "unregister";

export type WidgetInstallationRequest = {
  operation: WidgetInstallationOperation;
  platform: WidgetPlatform;
  installationId: string;
  ownershipProof: string;
  expectedRevision: number;
  authGeneration: string | null;
  providerToken: string | null;
  widgetKind: string | null;
  providerNamespace: WidgetProviderNamespace;
  reassert: boolean;
};

export function resolveWidgetProviderNamespace(
  platform: WidgetPlatform,
  namespace: unknown
): WidgetProviderNamespace | null {
  if (platform === "ios") {
    if (namespace !== "production" && namespace !== "sandbox") return null;
    return namespace;
  }
  if (namespace == null || namespace === "") return "production";
  if (namespace !== "production") return null;
  return "production";
}

export type WidgetInstallationRpcSuccess = {
  ok: true;
  registrationRevision: number;
  tokenGeneration?: number;
  registered?: boolean;
  providerBound?: boolean;
  idempotent?: boolean;
};

export type WidgetInstallationRpcFailure = {
  ok: false;
  reason:
    | "invalid_input"
    | "invalid_proof"
    | "stale_revision"
    | "token_conflict"
    | "account_deletion_blocked"
    | "not_found"
    | "unavailable";
  registrationRevision?: number;
};

export type WidgetInstallationRpcResult =
  | WidgetInstallationRpcSuccess
  | WidgetInstallationRpcFailure;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function allowedFields(operation: WidgetInstallationOperation): readonly string[] {
  if (operation === "discover") return DISCOVER_FIELDS;
  if (operation === "unregister") return UNREGISTER_FIELDS;
  return REGISTER_FIELDS;
}

export function isCanonicalWidgetOwnershipProof(proof: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
  try {
    const decoded = Buffer.from(proof, "base64url");
    return decoded.length === 32 && decoded.toString("base64url") === proof;
  } catch {
    return false;
  }
}

export function hashWidgetOwnershipProof(proof: string): string {
  return createHash("sha256").update(proof, "utf8").digest("hex");
}

export function parseWidgetInstallationRequest(
  body: unknown
): { ok: true; value: WidgetInstallationRequest } | { ok: false } {
  const row = asRecord(body);
  if (!row) return { ok: false };

  const operation = row.operation;
  if (operation !== "register" && operation !== "discover" && operation !== "unregister") {
    return { ok: false };
  }
  if (Object.keys(row).some((key) => !allowedFields(operation).includes(key))) {
    return { ok: false };
  }
  if (row.platform !== "ios" && row.platform !== "android") return { ok: false };
  if (typeof row.installationId !== "string" || !WIDGET_INSTALLATION_ID_RE.test(row.installationId)) {
    return { ok: false };
  }
  if (typeof row.ownershipProof !== "string" || !isCanonicalWidgetOwnershipProof(row.ownershipProof)) {
    return { ok: false };
  }

  let expectedRevision = 0;
  if (operation !== "discover") {
    if (
      typeof row.expectedRevision !== "number" ||
      !Number.isInteger(row.expectedRevision) ||
      row.expectedRevision < 0 ||
      row.expectedRevision > 1_000_000_000
    ) {
      return { ok: false };
    }
    expectedRevision = row.expectedRevision;
  }

  let authGeneration: string | null = null;
  if (operation !== "discover") {
    if (typeof row.authGeneration !== "string") return { ok: false };
    authGeneration = row.authGeneration.trim().toLowerCase();
    if (!WIDGET_AUTH_GENERATION_RE.test(authGeneration)) return { ok: false };
  }

  let providerToken: string | null = null;
  if (operation === "register" && row.providerToken != null) {
    if (typeof row.providerToken !== "string") return { ok: false };
    const token = row.providerToken.trim();
    if (token.length < 8 || token.length > 4096) return { ok: false };
    if (row.platform === "ios" && (!/^[0-9a-fA-F]+$/.test(token) || token.length % 2 !== 0)) {
      return { ok: false };
    }
    providerToken = token;
  }

  let widgetKind: string | null = null;
  if (operation === "register" && row.widgetKind != null) {
    if (typeof row.widgetKind !== "string") return { ok: false };
    const kind = row.widgetKind.trim();
    if (kind.length < 1 || kind.length > 64) return { ok: false };
    widgetKind = kind;
  }

  if (operation === "unregister" && expectedRevision < 1) return { ok: false };

  let reassert = false;
  if (operation === "register" && row.reassert != null) {
    if (row.reassert !== true && row.reassert !== false) return { ok: false };
    reassert = row.reassert === true;
  }
  if (reassert) {
    if (row.platform !== "android") return { ok: false };
    if (expectedRevision < 1) return { ok: false };
    if (providerToken == null) return { ok: false };
    if (widgetKind !== "SummittMindsetWidget") return { ok: false };
  }

  const providerNamespace = resolveWidgetProviderNamespace(
    row.platform,
    operation === "register" ? row.providerNamespace : "production"
  );
  if (!providerNamespace) return { ok: false };
  if (reassert && providerNamespace !== "production") return { ok: false };

  return {
    ok: true,
    value: {
      operation,
      platform: row.platform,
      installationId: row.installationId,
      ownershipProof: row.ownershipProof,
      expectedRevision,
      authGeneration,
      providerToken,
      widgetKind,
      providerNamespace,
      reassert,
    },
  };
}

function presentRpcResult(value: unknown): WidgetInstallationRpcResult {
  const row = asRecord(value);
  if (!row) return { ok: false, reason: "unavailable" };
  if (row.ok === true && typeof row.registrationRevision === "number") {
    return {
      ok: true,
      registrationRevision: row.registrationRevision,
      tokenGeneration: typeof row.tokenGeneration === "number" ? row.tokenGeneration : undefined,
      registered: typeof row.registered === "boolean" ? row.registered : undefined,
      providerBound: typeof row.providerBound === "boolean" ? row.providerBound : undefined,
      idempotent: row.idempotent === true,
    };
  }
  const reason = typeof row.reason === "string" ? row.reason : "unavailable";
  if (
    reason === "invalid_input" ||
    reason === "invalid_proof" ||
    reason === "stale_revision" ||
    reason === "token_conflict" ||
    reason === "account_deletion_blocked" ||
    reason === "not_found"
  ) {
    return {
      ok: false,
      reason,
      registrationRevision:
        typeof row.registrationRevision === "number" ? row.registrationRevision : undefined,
    };
  }
  return { ok: false, reason: "unavailable" };
}

async function callInstallationRpc(
  name: string,
  args: Record<string, unknown>
): Promise<WidgetInstallationRpcResult> {
  const { data, error } = await supabaseServer.rpc(name, args);
  if (error) {
    console.error("[widget-installations] database_failure", {
      operation: name,
      code: error.code ?? "unknown",
    });
    return { ok: false, reason: "unavailable" };
  }
  return presentRpcResult(data);
}

export async function registerWidgetInstallation(args: {
  clerkUserId: string;
  clerkSessionId: string;
  request: WidgetInstallationRequest;
}): Promise<WidgetInstallationRpcResult> {
  return callInstallationRpc("widget_register_installation", {
    p_clerk_user_id: args.clerkUserId,
    p_clerk_session_id: args.clerkSessionId,
    p_platform: args.request.platform,
    p_installation_id: args.request.installationId,
    p_ownership_proof_hash: hashWidgetOwnershipProof(args.request.ownershipProof),
    p_auth_generation: args.request.authGeneration,
    p_provider_token: args.request.providerToken,
    p_expected_revision: args.request.expectedRevision,
    p_widget_kind: args.request.widgetKind,
    p_provider_namespace: args.request.providerNamespace,
    p_reassert: args.request.reassert === true,
  });
}

export async function discoverWidgetInstallationRevision(args: {
  request: WidgetInstallationRequest;
}): Promise<WidgetInstallationRpcResult> {
  return callInstallationRpc("widget_discover_installation_revision", {
    p_platform: args.request.platform,
    p_installation_id: args.request.installationId,
    p_ownership_proof_hash: hashWidgetOwnershipProof(args.request.ownershipProof),
  });
}

export async function unregisterWidgetInstallation(args: {
  clerkUserId: string;
  clerkSessionId: string;
  request: WidgetInstallationRequest;
}): Promise<WidgetInstallationRpcResult> {
  return callInstallationRpc("widget_unregister_installation", {
    p_clerk_user_id: args.clerkUserId,
    p_clerk_session_id: args.clerkSessionId,
    p_platform: args.request.platform,
    p_installation_id: args.request.installationId,
    p_ownership_proof_hash: hashWidgetOwnershipProof(args.request.ownershipProof),
    p_auth_generation: args.request.authGeneration,
    p_expected_revision: args.request.expectedRevision,
  });
}

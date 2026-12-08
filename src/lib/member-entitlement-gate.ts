import "server-only";

import { currentUser } from "@clerk/nextjs/server";
import { getClerkUserOrNull } from "@/lib/clerk-rest";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";

/**
 * Current Clerk public metadata, read at the moment of the check.
 * A failed lookup is not a confirmed cancellation and must not be written back.
 */
export type ClerkMembershipProjection =
  | { status: "entitled"; metadata: Record<string, unknown> }
  | { status: "unentitled" }
  | { status: "lookup_failed" };

export async function readClerkMembershipProjection(
  userId: string
): Promise<ClerkMembershipProjection> {
  const id = userId.trim();
  if (!id) return { status: "unentitled" };
  try {
    const user = await getClerkUserOrNull(id);
    if (!user) return { status: "unentitled" };
    const metadata = (user.public_metadata ?? {}) as Record<string, unknown>;
    return isSubscribedFromPublicMetadata(metadata)
      ? { status: "entitled", metadata }
      : { status: "unentitled" };
  } catch {
    return { status: "lookup_failed" };
  }
}

export type SessionMembershipEntitlement =
  | { status: "entitled" }
  | { status: "unentitled" }
  | { status: "lookup_failed" };

/** Session projection for a signed-in request. Uses the same metadata rule. */
export async function readSessionMembershipEntitlement(
  userId: string
): Promise<SessionMembershipEntitlement> {
  try {
    const user = await currentUser();
    if (!user || user.id !== userId) return { status: "lookup_failed" };
    return isSubscribedFromPublicMetadata(user.publicMetadata)
      ? { status: "entitled" }
      : { status: "unentitled" };
  } catch {
    return { status: "lookup_failed" };
  }
}

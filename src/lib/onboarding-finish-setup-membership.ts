import "server-only";

import Stripe from "stripe";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import {
  combineMembershipGrants,
  resolveStripeMembershipGrantFromSubscription,
  type MembershipGrant,
} from "@/lib/summitt-membership-entitlement";
import { resolveAppleMembershipGrantForUser } from "@/lib/summitt-membership-entitlement.server";
import { customerIdFromSubscription } from "@/lib/summitt-subscription-membership";

type StripeIssue =
  | "stripe_link_missing"
  | "stripe_link_conflict"
  | "stripe_owner_unverified"
  | "stripe_unavailable";

export type FinishSetupMembership =
  | { status: "granted" }
  | { status: "no_grant_found" }
  | {
      status: "unresolved";
      reason: StripeIssue | "invalid_member" | "clerk_unavailable" | "apple_unavailable";
    };

async function readStripeGrant(
  memberId: string,
  metadata: Record<string, unknown>,
): Promise<MembershipGrant | StripeIssue> {
  const id = metadata.stripeSubscriptionId;
  if (id == null || id === "") return "stripe_link_missing";
  if (typeof id !== "string" || id.trim() !== id) return "stripe_link_conflict";

  try {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) return "stripe_unavailable";
    const stripe = new Stripe(key);
    const sub = await stripe.subscriptions.retrieve(id);
    if (sub.id !== id) return "stripe_link_conflict";

    const customerId = customerIdFromSubscription(sub);
    const expectedCustomer = metadata.stripeCustomerId;
    if (expectedCustomer != null && expectedCustomer !== "" && expectedCustomer !== customerId) {
      return "stripe_link_conflict";
    }

    const owner = sub.metadata?.userId;
    if (owner != null && owner !== "") {
      if (owner !== memberId) return "stripe_link_conflict";
    } else {
      if (!customerId) return "stripe_owner_unverified";
      const customer = await stripe.customers.retrieve(customerId);
      if (customer.id !== customerId) return "stripe_link_conflict";
      if (("deleted" in customer && customer.deleted === true) || !("metadata" in customer)) {
        return "stripe_owner_unverified";
      }
      const fallbackOwner = customer.metadata?.userId;
      if (fallbackOwner == null || fallbackOwner === "") return "stripe_owner_unverified";
      if (fallbackOwner !== memberId) return "stripe_link_conflict";
    }

    return resolveStripeMembershipGrantFromSubscription(sub) ?? "stripe_unavailable";
  } catch {
    return "stripe_unavailable";
  }
}

// Only for Finish Setup. The caller authenticates the member and checks deletion separately.
// No grant found describes the records checked. It cannot prove there is no newer subscription.
export async function readFinishSetupMembership(
  clerkUserId: string,
): Promise<FinishSetupMembership> {
  if (typeof clerkUserId !== "string" || !clerkUserId || clerkUserId.trim() !== clerkUserId) {
    return { status: "unresolved", reason: "invalid_member" };
  }

  let metadata: Record<string, unknown>;
  try {
    metadata = await getClerkPublicMetadata(clerkUserId);
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      return { status: "unresolved", reason: "clerk_unavailable" };
    }
  } catch {
    return { status: "unresolved", reason: "clerk_unavailable" };
  }

  const stripe = await readStripeGrant(clerkUserId, metadata);
  if (stripe === "stripe_link_conflict") {
    return { status: "unresolved", reason: stripe };
  }

  const stripeGrant = typeof stripe === "string" ? null : stripe;
  let appleGrant: MembershipGrant | null = null;
  if (stripeGrant?.grantsAccess !== true) {
    try {
      appleGrant = await resolveAppleMembershipGrantForUser(clerkUserId);
    } catch {
      return { status: "unresolved", reason: "apple_unavailable" };
    }
  }

  if (combineMembershipGrants(stripeGrant, appleGrant).summittSubscribed === true) {
    return { status: "granted" };
  }
  if (typeof stripe === "string") return { status: "unresolved", reason: stripe };
  return { status: "no_grant_found" };
}

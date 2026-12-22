import "server-only";

import Stripe from "stripe";

import { hashCheckoutBinding } from "@/lib/stripe-first-checkout/binding";
import { hostedCompletionBrowserPresent } from "@/lib/stripe-first-checkout/credentials";
import { loadIntentByBindingHash } from "@/lib/stripe-first-checkout/intent-store";

export type CheckoutBindingAccess = "recovery" | "bound";

/**
 * Missing, unknown, or fully expired bindings use sign-in recovery.
 * A lookup or Stripe read failure stays on the existing bound retry path.
 * A session id is never an authorization credential.
 */
export async function checkoutBindingAccess(
  bindingCookie: string | undefined
): Promise<CheckoutBindingAccess> {
  if (!hostedCompletionBrowserPresent(bindingCookie)) return "recovery";
  try {
    const intent = await loadIntentByBindingHash(hashCheckoutBinding(bindingCookie));
    if (!intent || !intent.stripe_checkout_session_id) return "recovery";
    if (Date.parse(intent.binding_expires_at) >= Date.now()) return "bound";
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) return "bound";
    try {
      const session = await new Stripe(key).checkout.sessions.retrieve(
        intent.stripe_checkout_session_id
      );
      const sessionExpiresMs = (session.expires_at ?? 0) * 1000;
      if (!sessionExpiresMs || sessionExpiresMs < Date.now()) return "recovery";
      return "bound";
    } catch {
      return "bound";
    }
  } catch {
    return "bound";
  }
}

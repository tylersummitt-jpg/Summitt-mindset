import Link from "next/link";
import type { ReactElement } from "react";

/**
 * Unauthenticated checkout return. The Checkout Session id is not shown and
 * is not used to claim a membership. The customer signs in with the email
 * they entered at checkout; post-sign-in resume handles the existing account.
 */
export function CheckoutSignInRecovery(): ReactElement {
  return (
    <main className="mx-auto max-w-lg px-6 py-16 text-gray-900">
      <h1 className="text-2xl font-semibold">Sign in to finish setup</h1>
      <p className="mt-4 text-sm leading-6 text-gray-700">
        Your checkout can continue after you sign in with the email address you used to join.
        This page does not open an account by itself.
      </p>
      <Link
        href="/sign-in"
        className="mt-6 inline-flex min-h-11 items-center rounded-md bg-[var(--brand)] px-5 py-3 text-sm font-semibold text-white"
      >
        Sign in
      </Link>
    </main>
  );
}

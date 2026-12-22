import { Suspense } from "react";
import { cookies, headers } from "next/headers";

import { CheckoutSignInRecovery } from "@/app/checkout/checkout-sign-in-recovery";
import { HostedTestReturnClient } from "@/app/checkout/hosted-test/return/hosted-test-return-client";
import { checkoutBindingAccess } from "@/lib/stripe-first-checkout/binding-recovery";
import { CHECKOUT_BINDING_COOKIE } from "@/lib/stripe-first-checkout/constants";
import { recordCheckoutReturn } from "@/lib/stripe-first-checkout/signup-diagnostics";

export const dynamic = "force-dynamic";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Finishing checkout",
};

export default async function PublicCheckoutReturnPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string | string[] }>;
}) {
  const jar = await cookies();
  const binding = jar.get(CHECKOUT_BINDING_COOKIE)?.value;
  const params = await searchParams;
  const sessionId = typeof params.session_id === "string" ? params.session_id : undefined;
  const access = await checkoutBindingAccess(binding);
  await recordCheckoutReturn({
    bindingCookie: binding,
    sessionId,
    userAgent: (await headers()).get("user-agent"),
    bound: access === "bound",
  });
  if (access === "recovery") {
    return <CheckoutSignInRecovery />;
  }
  return (
    <Suspense fallback={<div className="px-6 py-16 text-sm text-gray-700">Loading checkout…</div>}>
      <HostedTestReturnClient
        activatePath="/api/checkout/stripe-first/activate"
        confirmPath="/api/checkout/stripe-first/confirm-session"
      />
    </Suspense>
  );
}

import type { ReactElement } from "react";
import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { CheckoutSignInRecovery } from "@/app/checkout/checkout-sign-in-recovery";
import { HostedTestContinueClient } from "@/app/checkout/hosted-test/continue/hosted-test-continue-client";
import { checkoutBindingAccess } from "@/lib/stripe-first-checkout/binding-recovery";
import {
  CHECKOUT_BINDING_COOKIE,
  PUBLIC_CHECKOUT_CONTINUE_PATH,
} from "@/lib/stripe-first-checkout/constants";
import { signInUrlPreservingInternalRedirect } from "@/lib/safe-redirect";
import { noteSignInRedirectIssued } from "@/lib/stripe-first-checkout/signup-diagnostics";

export const dynamic = "force-dynamic";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Finish your membership",
};

export default async function PublicCheckoutContinuePage(): Promise<ReactElement> {
  const jar = await cookies();
  if ((await checkoutBindingAccess(jar.get(CHECKOUT_BINDING_COOKIE)?.value)) === "recovery") {
    return <CheckoutSignInRecovery />;
  }
  const { userId } = await auth();
  if (!userId) {
    const binding = jar.get(CHECKOUT_BINDING_COOKIE)?.value;
    if (binding) await noteSignInRedirectIssued(binding);
    redirect(signInUrlPreservingInternalRedirect(PUBLIC_CHECKOUT_CONTINUE_PATH));
  }
  return <HostedTestContinueClient linkPath="/api/checkout/stripe-first/link" />;
}

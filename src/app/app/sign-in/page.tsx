import type { Metadata } from "next";
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import AppEmailCodeSignIn from "@/components/app-sign-in/AppEmailCodeSignIn";
import { AuthRestoreFormBeacon } from "@/components/app-sign-in/AuthRestoreFormBeacon";
import { InteractiveAuthMarker } from "@/components/mobile-measurement-client";
import { APP_POST_AUTH_PATH } from "@/lib/app-sign-in/app-sign-in-constants";
import {
  AUTH_RESTORE_GATE_PARAM,
  AUTH_RESTORE_HANDSHAKE_NONCE_PARAM,
  AUTH_RESTORE_HANDSHAKE_PARAM,
  AUTH_RESTORE_HANDSHAKE_TOKEN_PARAM,
  oneQueryValue,
  queryPresent,
  readClerkReason,
} from "@/lib/auth-restore-diagnostic";
import { observeAppSignIn } from "@/lib/auth-restore-diagnostic.server";

export const metadata: Metadata = {
  title: "Sign in",
  description:
    "Sign in or create a Summitt Mindset account with your email.",
  robots: {
    index: false,
    follow: false,
  },
};

/**
 * Dedicated native-app auth surface (DEC-018 / APP-061).
 * Public. Email verification-code Sign in + Create account.
 * Same Clerk instance as the website. No social providers. No purchase.
 * Ignores client-supplied redirect query params — post-auth uses /post-sign-in.
 */
export const dynamic = "force-dynamic";

export default async function AppSignInPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const authState = await auth();
  const params = searchParams ? await searchParams : {};
  const traceId = await observeAppSignIn({
    userId: authState.userId,
    clerkReason: readClerkReason(authState),
    entryParam: oneQueryValue(params[AUTH_RESTORE_GATE_PARAM]),
    handshakeReason: oneQueryValue(params[AUTH_RESTORE_HANDSHAKE_PARAM]),
    handshakeNonceOnQuery: queryPresent(params[AUTH_RESTORE_HANDSHAKE_NONCE_PARAM]),
    handshakeTokenOnQuery: queryPresent(params[AUTH_RESTORE_HANDSHAKE_TOKEN_PARAM]),
  });
  if (authState.userId) {
    redirect(APP_POST_AUTH_PATH);
  }

  return (
    <main className="min-h-[70vh] w-full overflow-x-hidden bg-[var(--bg)]">
      <InteractiveAuthMarker />
      {traceId ? <AuthRestoreFormBeacon traceId={traceId} /> : null}
      <AppEmailCodeSignIn />
    </main>
  );
}

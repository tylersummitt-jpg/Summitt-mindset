"use client";

import { SignOutButton } from "@clerk/nextjs";
import { APP_SIGN_IN_PATH } from "@/lib/app-sign-in/app-sign-in-constants";
import { ANDROID_ANOTHER_EMAIL_SIGN_OUT_HREF } from "@/lib/native-app/canonical-sign-out";
import { notifyNativeSignOut } from "@/lib/native-app/native-sign-out-signal";
import { useNativeSummittMindsetPlatform } from "@/components/native-app/NativeAppProvider";

/**
 * Signs out with the same Clerk SignOutButton the app already uses,
 * then opens the app sign-in screen so the member can try another email.
 * Android uses a real navigation to the canonical /sign-out route so the
 * host can observe explicit intent even if the bridge message is lost.
 */
export default function SignInWithAnotherAccountButton({
  prominence = "primary",
}: {
  prominence?: "primary" | "quiet";
}) {
  const platform = useNativeSummittMindsetPlatform();
  const className =
    prominence === "primary"
      ? "w-full rounded-md bg-[var(--text)] px-4 py-3 text-base font-semibold text-[var(--bg)]"
      : "w-full rounded-md px-4 py-3 text-base font-medium text-[var(--text)] underline underline-offset-4";

  if (platform === "android") {
    return (
      <button
        type="button"
        className={className}
        onClick={() => {
          notifyNativeSignOut();
          window.location.assign(ANDROID_ANOTHER_EMAIL_SIGN_OUT_HREF);
        }}
      >
        Sign in with another email
      </button>
    );
  }

  return (
    <SignOutButton redirectUrl={APP_SIGN_IN_PATH}>
      <button type="button" className={className} onClickCapture={() => notifyNativeSignOut()}>
        Sign in with another email
      </button>
    </SignOutButton>
  );
}

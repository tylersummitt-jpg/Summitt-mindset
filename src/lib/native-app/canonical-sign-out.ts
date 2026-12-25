import { APP_SIGN_IN_PATH } from "@/lib/app-sign-in/app-sign-in-constants";

export const CANONICAL_SIGN_OUT_PATH = "/sign-out" as const;
export const ANDROID_ANOTHER_EMAIL_SIGN_OUT_HREF =
  "/sign-out?return=/app/sign-in" as const;

/** Only the another-email Android return destination is accepted. */
export function signOutRedirectUrl(
  returnPath: string | null | undefined
): "/" | typeof APP_SIGN_IN_PATH {
  return returnPath === APP_SIGN_IN_PATH ? APP_SIGN_IN_PATH : "/";
}

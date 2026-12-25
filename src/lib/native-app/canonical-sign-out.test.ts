import { describe, expect, it } from "vitest";
import {
  ANDROID_ANOTHER_EMAIL_SIGN_OUT_HREF,
  CANONICAL_SIGN_OUT_PATH,
  signOutRedirectUrl,
} from "./canonical-sign-out";

describe("canonical sign-out routing", () => {
  it("accepts only the another-email return destination", () => {
    expect(signOutRedirectUrl("/app/sign-in")).toBe("/app/sign-in");
    expect(signOutRedirectUrl("/")).toBe("/");
    expect(signOutRedirectUrl("https://evil.example")).toBe("/");
    expect(signOutRedirectUrl("/user")).toBe("/");
    expect(signOutRedirectUrl(null)).toBe("/");
  });

  it("keeps the canonical Android another-email href on /sign-out", () => {
    expect(CANONICAL_SIGN_OUT_PATH).toBe("/sign-out");
    expect(ANDROID_ANOTHER_EMAIL_SIGN_OUT_HREF).toBe(
      "/sign-out?return=/app/sign-in"
    );
  });
});

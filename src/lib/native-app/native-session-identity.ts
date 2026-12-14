/**
 * Clerk user id returned to the iPhone shell so it can compare identities.
 * This is not an email, a session token, or a membership decision.
 */
export function nativeSessionUserId(userId: string | null | undefined): string | null {
  if (!userId || userId.length < 6 || userId.length > 80) return null;
  if (!/^user_[A-Za-z0-9_]+$/.test(userId)) return null;
  return userId;
}

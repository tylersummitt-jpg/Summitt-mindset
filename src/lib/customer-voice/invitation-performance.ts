export type InvitationCountRow = {
  uniqueMembers: number;
  reservedCount: number;
  presentedStatusCount: number;
  presentedAcknowledgedCount: number;
  respondedCount: number;
  respondedAfterPresentationCount: number;
  dismissedCount: number;
  declinedCount: number;
  expiredStatusCount: number;
  openPastExpiryCount: number;
};

/** Responses among acknowledged presentations. Reservations and all subscribers are not the denominator. */
export function invitationResponseRate(counts: InvitationCountRow): {
  responses: number;
  presentations: number;
  rate: number | null;
} {
  const presentations = counts.presentedAcknowledgedCount;
  const responses = counts.respondedAfterPresentationCount;
  if (presentations <= 0) return { responses, presentations, rate: null };
  return { responses, presentations, rate: responses / presentations };
}

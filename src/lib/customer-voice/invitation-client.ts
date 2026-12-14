export type CustomerVoiceClaim =
  | {
      show: true;
      id: string;
      milestoneKey: string;
      kind: "private_feedback" | "member_story";
    }
  | { show: false };

let pending: Promise<CustomerVoiceClaim> | null = null;

export function resetCustomerVoiceInvitationRequest(): void {
  pending = null;
}

function parseClaim(body: unknown): CustomerVoiceClaim {
  if (!body || typeof body !== "object") return { show: false };
  const record = body as Record<string, unknown>;
  if (record.show !== true || record.ok !== true) return { show: false };
  if (typeof record.id !== "string" || typeof record.milestoneKey !== "string") {
    return { show: false };
  }
  if (record.kind !== "private_feedback" && record.kind !== "member_story") {
    return { show: false };
  }
  return {
    show: true,
    id: record.id,
    milestoneKey: record.milestoneKey,
    kind: record.kind,
  };
}

/** One in-flight claim per page load. The browser does not send a membership day. */
export function requestCustomerVoiceInvitation(): Promise<CustomerVoiceClaim> {
  if (!pending) {
    const flight = fetch("/api/customer-voice/invitation/claim", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then(async (response) => parseClaim(await response.json().catch(() => null)))
      .catch(() => ({ show: false }) as CustomerVoiceClaim)
      .finally(() => {
        setTimeout(() => {
          if (pending === flight) pending = null;
        }, 0);
      });
    pending = flight;
  }
  return pending;
}

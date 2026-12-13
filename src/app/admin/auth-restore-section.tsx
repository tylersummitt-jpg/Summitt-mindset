import {
  AUTH_RESTORE_CAUSE_LABEL,
  AUTH_RESTORE_VERDICT_LABEL,
  type AuthRestoreAdminSummary,
  type AuthRestorePlatform,
} from "@/lib/auth-restore-diagnostic";

const PLATFORM_LABEL: Record<AuthRestorePlatform, string> = {
  ios: "iPhone app",
  android: "Android app",
  browser: "Browser",
  unknown: "Unknown client",
};

function countLine(label: string, value: number, note: string) {
  return (
    <p key={label}>
      <span className="font-medium text-gray-900">{label}: </span>
      {value}. {note}
    </p>
  );
}

export function AuthRestoreRetentionSection({ view }: { view: AuthRestoreAdminSummary }) {
  return (
    <section className="space-y-3 rounded border border-gray-200 bg-white px-4 py-4 text-sm text-gray-800">
      <h2 className="text-xl font-semibold text-gray-900">App sign-in restoration</h2>
      <p>
        {view.windowLabel}. Each arrival is the request that reached the sign-in page
        after Clerk had already decided whether to handshake. A documented handshake reason is
        recorded only when this sign-in page is the return from that handshake. The temporary
        cookie then expires. A later sign-in does not inherit it, and a refresh on another page
        is not attached here. A missing reason is unknown. This server cannot see the long-lived
        __client cookie on the Clerk domain. A 60-second token is not a 180-day session. Expired
        and revoked are shown only when this evidence proves them. It does not.
      </p>
      <p>
        A direct open is what a cold launch does. Reloading that page looks the same, so a direct
        open is not proof of a cold launch by itself. Unauthenticated arrivals are listed first.
        Signed-in arrivals stay below them for comparison. When the app report is missing, this
        section says no report is attached. It does not call that build an old release. Cookie
        presence in an app report is not proof the cookie was valid.
      </p>
      <p>
        A missing prior-sign-in marker is not a first visit, and it is not an expired or revoked
        session. The arrival is recorded before the form paints and before anyone signs in. An
        unknown row is not a diagnosis. When a protected page sends the iPhone app here, the
        Clerk reason on that request is stored on its own row. That reason is separate from the
        handshake reason carried from an earlier redirect, and separate from the result of this
        sign-in page.
      </p>
      {view.status === "unavailable" ? (
        <p>These sign-in facts could not be read. That is not zero.</p>
      ) : null}
      {view.status === "partial" ? (
        <p>This read hit its cap. The counts are incomplete. Do not treat them as the full week.</p>
      ) : null}
      {view.status !== "unavailable"
        ? view.platforms.map((platform) => {
            const activity =
              platform.directAuthenticated +
              platform.directUnauthenticated +
              platform.gateUnauthenticated +
              platform.formPainted +
              platform.completedAfterPrompt;
            if (activity === 0) return null;
            return (
              <div key={platform.platform} className="space-y-1">
                <h3 className="font-medium text-gray-900">{PLATFORM_LABEL[platform.platform]}</h3>
                {countLine(
                  "Session accepted on a direct open",
                  platform.directAuthenticated,
                  "Clerk authenticated the request before the form was sent."
                )}
                {countLine(
                  "Sign-in form sent on a direct open",
                  platform.directUnauthenticated,
                  "Each count is one recorded arrival, not one member."
                )}
                {countLine(
                  "Sent to sign-in from a protected page",
                  platform.gateUnauthenticated,
                  "The app asked for a member page and Clerk did not authenticate it."
                )}
                {countLine(
                  "Form confirmed on screen",
                  platform.formPainted,
                  "The sign-in page's script ran. A missing confirmation does not mean the form was absent."
                )}
                {countLine(
                  "Signed in after that form",
                  platform.completedAfterPrompt,
                  "The same installation later reached the signed-in router."
                )}
                {countLine(
                  "Repeat prompts with a prior sign-in marker",
                  platform.repeatPromptTraces,
                  "This installation had finished sign-in here before, and the form was sent again."
                )}
                {countLine(
                  "Known members in those repeat prompts",
                  platform.repeatMembers,
                  "Counted only after a later successful sign-in. Prompts that nobody finishes stay unassigned."
                )}
                {platform.causes.length > 0 ? (
                  <ul className="list-disc pl-5">
                    {platform.causes.map((cause) => (
                      <li key={cause.cause}>
                        {cause.count} unauthenticated arrivals. {AUTH_RESTORE_CAUSE_LABEL[cause.cause]}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            );
          })
        : null}
      {view.status !== "unavailable" && view.recentIosPrompts.length === 0 ? (
        <p>No iPhone sign-in arrivals are stored in this window.</p>
      ) : null}
      {view.recentIosPrompts.length > 0 ? (
        <div className="space-y-3">
          <h3 className="font-medium text-gray-900">iPhone arrivals</h3>
          <p>Unauthenticated arrivals are first. Signed-in arrivals follow for comparison.</p>
          <ul className="space-y-4">
            {view.recentIosPrompts.map((prompt) => (
              <li key={`${prompt.at}-${prompt.tracePrefix}`} className="space-y-1">
                <p>
                  {prompt.at}. iPhone app. Trace {prompt.tracePrefix}.{" "}
                  {AUTH_RESTORE_VERDICT_LABEL[prompt.explanation.verdict]}.
                </p>
                <p>
                  <span className="font-medium text-gray-900">What happened. </span>
                  {prompt.explanation.happened}
                </p>
                <p>
                  <span className="font-medium text-gray-900">Evidence. </span>
                  {AUTH_RESTORE_CAUSE_LABEL[prompt.cause]}
                </p>
                <ul className="list-disc pl-5">
                  {prompt.explanation.evidence.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                <p>
                  <span className="font-medium text-gray-900">Cause. </span>
                  {prompt.explanation.proven ?? "Not proven. This is not a diagnosis."}
                </p>
                <p>
                  <span className="font-medium text-gray-900">Still unknown. </span>
                </p>
                <ul className="list-disc pl-5">
                  {prompt.explanation.unknown.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                <p>
                  <span className="font-medium text-gray-900">Next. </span>
                  {prompt.explanation.next}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

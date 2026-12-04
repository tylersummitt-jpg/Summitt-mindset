import { listInboundManualReviewJobs } from "@/lib/sms-inbound-manual-review";

function when(iso: string | null): string {
  if (!iso) return "Unknown time";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "Unknown time";
  return new Date(parsed).toLocaleString("en-US", { timeZone: "America/New_York" });
}

export default async function InboundManualReviewPanel() {
  const listed = await listInboundManualReviewJobs();
  return (
    <section className="rounded-lg border border-gray-200 bg-white p-4">
      <h2 className="text-lg font-semibold text-gray-900">Inbound jobs needing review</h2>
      <p className="mt-1 text-sm text-gray-600">
        These jobs are in needs_manual_review. That is separate from Manual Pat Answers and from
        SMS opt-out reviews. Automatic retry has stopped. There is no reset button here, because
        returning a job to the automatic queue could repeat a text or a preference write.
      </p>
      {!listed.ok ? (
        <p className="mt-3 text-sm text-red-700">Could not load these jobs. {listed.error}</p>
      ) : listed.rows.length === 0 ? (
        <p className="mt-3 text-sm text-gray-600">No inbound jobs are waiting in this state.</p>
      ) : (
        <ul className="mt-3 space-y-3">
          {listed.rows.map((row) => (
            <li key={row.messageSid} className="rounded border border-gray-100 p-3 text-sm text-gray-800">
              <p className="font-medium text-gray-900">{row.messageSid}</p>
              <p>Member {row.clerkUserId}</p>
              <p>Updated {when(row.updatedAt)} Eastern. Created {when(row.createdAt)} Eastern.</p>
              <p>Attempts {row.attemptCount ?? "unknown"}.</p>
              <p>Lane {row.lane ?? "none recorded"}.</p>
              <p>Pause result {row.pauseDisposition ?? "none recorded"}.</p>
              <p>
                Account deletion{" "}
                {row.accountDeletion === "requested"
                  ? "requested"
                  : row.accountDeletion === "unknown"
                    ? "could not be read"
                    : "not requested"}
                .
              </p>
              <p className="mt-1 whitespace-pre-wrap break-words text-gray-700">{row.reason}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

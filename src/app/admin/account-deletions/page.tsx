import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";
import {
  clampAccountDeletionAdminLimit,
  parseAccountDeletionAdminStatusFilter,
} from "@/lib/account-deletion/admin-observability";
import { listAccountDeletionRequestsForAdmin } from "@/lib/account-deletion/list-account-deletion-admin";
import { loadAccountDeletionReasonReport } from "@/lib/account-deletion/account-deletion-reason-report.server";

import AccountDeletionsDashboard from "./account-deletions-dashboard";

/** Never cache admin deletion observability across sessions/users. */
export const dynamic = "force-dynamic";

/**
 * APP-041E4a — Tyler-only read-only account deletion observability.
 * No create / retry / unlock / process actions.
 */
export default async function AdminAccountDeletionsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireTylerAdmin();

  const resolved = searchParams ? await searchParams : {};
  const statusRaw = Array.isArray(resolved.status)
    ? resolved.status[0]
    : resolved.status;
  const limitRaw = Array.isArray(resolved.limit)
    ? resolved.limit[0]
    : resolved.limit;

  const status = parseAccountDeletionAdminStatusFilter(statusRaw);
  const parsedLimit =
    limitRaw != null && limitRaw !== "" ? Number(limitRaw) : undefined;
  const limit = clampAccountDeletionAdminLimit(
    Number.isFinite(parsedLimit) ? parsedLimit : undefined
  );

  const result = await listAccountDeletionRequestsForAdmin({
    status,
    limit,
  });
  const reasons = await loadAccountDeletionReasonReport();

  if (!result.ok) {
    throw Object.assign(new Error("ACCOUNT_DELETION_ADMIN_LIST_FAILED"), {
      status: 500,
    });
  }

  return (
    <div className="max-w-6xl space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-gray-900">
          Account Deletion Operations
        </h1>
        <p className="mt-2 text-sm text-gray-600">
          Sanitized observability only. Discoverable does not mean safe to
          process automatically.
        </p>
      </div>

      <section className="space-y-2 text-sm text-gray-800">
        <h2 className="text-lg font-semibold text-gray-900">Deletion reasons</h2>
        <p>
          Anonymous completed-deletion counts from the existing reason report. This is not a second ledger.
        </p>
        {reasons.status === "unavailable" ? (
          <p>Deletion reason counts could not be read. That is not zero.</p>
        ) : (
          <>
            <p>
              Completed deletions: {reasons.completedTotal == null ? "Unavailable" : reasons.completedTotal}.
            </p>
            {reasons.withheld ? (
              <p>The reason breakdown is withheld because a small count could identify someone.</p>
            ) : (
              <ul className="list-disc pl-5">
                {reasons.rows.map((row) => (
                  <li key={row.code}>
                    {row.label}: {row.count == null ? "Withheld" : row.count}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <p>
          <a href="/admin/feedback" className="underline">
            Customer Voice
          </a>
        </p>
      </section>

      <AccountDeletionsDashboard
        rows={result.value.rows}
        summary={result.value.summary}
        appliedStatus={result.value.appliedStatus}
        appliedLimit={result.value.appliedLimit}
      />
    </div>
  );
}

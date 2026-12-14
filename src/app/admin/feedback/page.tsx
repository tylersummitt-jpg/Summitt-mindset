import Link from "next/link";
import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";
import {
  loadAdminFeedback,
  loadAdminTestimonials,
  loadInvitationPerformance,
} from "@/lib/customer-voice/admin-read.server";
import { TestimonialActions } from "./testimonial-actions";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function areaOf(value: string | undefined): "feedback" | "testimonials" | "invitations" {
  if (value === "testimonials" || value === "invitations") return value;
  return "feedback";
}

export default async function AdminFeedbackPage({
  searchParams,
}: {
  searchParams?: Promise<Search>;
}) {
  await requireTylerAdmin();
  const resolved = searchParams ? await searchParams : {};
  const area = areaOf(one(resolved.area));
  const page = one(resolved.page);
  const moment = one(resolved.moment);
  const from = one(resolved.from);
  const to = one(resolved.to);
  const status = one(resolved.status);

  const feedback = area === "feedback" ? await loadAdminFeedback({ page, moment, from, to }) : null;
  const testimonials = area === "testimonials" ? await loadAdminTestimonials({ page, status }) : null;
  const invitations = area === "invitations" ? await loadInvitationPerformance() : null;

  return (
    <div data-admin-wide className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-gray-900">Customer Voice</h1>
        <p className="mt-2 text-sm text-gray-600">
          Private feedback, testimonial permission, and invitation records. Approval means eligible
          for the use the member authorized. It does not mean the story is already on the website.
        </p>
        <p className="mt-2 text-sm">
          <Link href="/admin/retention" className="text-gray-800 underline">
            Retention
          </Link>
          <span className="text-gray-500"> · confirmed cancellation counts stay there. </span>
          <Link href="/admin/account-deletions" className="text-gray-800 underline">
            Account deletions
          </Link>
        </p>
      </div>

      <nav className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <Link href="/admin/feedback?area=feedback" className="text-gray-800 underline">
          Private feedback
        </Link>
        <Link href="/admin/feedback?area=testimonials" className="text-gray-800 underline">
          Testimonials
        </Link>
        <Link href="/admin/feedback?area=invitations" className="text-gray-800 underline">
          Invitation performance
        </Link>
      </nav>

      {area === "feedback" ? (
        <section className="space-y-4">
          <form className="flex flex-wrap items-end gap-3 text-sm" method="get">
            <input type="hidden" name="area" value="feedback" />
            <label className="block">
              <span className="text-gray-600">Moment</span>
              <input name="moment" defaultValue={moment ?? ""} className="mt-1 block rounded-md border px-2 py-2" />
            </label>
            <label className="block">
              <span className="text-gray-600">From</span>
              <input name="from" type="date" defaultValue={from ?? ""} className="mt-1 block rounded-md border px-2 py-2" />
            </label>
            <label className="block">
              <span className="text-gray-600">To</span>
              <input name="to" type="date" defaultValue={to ?? ""} className="mt-1 block rounded-md border px-2 py-2" />
            </label>
            <button type="submit" className="rounded-md border px-3 py-2">
              Filter
            </button>
          </form>
          <p className="text-sm text-gray-600">
            Confirmed cancellation comments are on{" "}
            <Link href="/admin/retention" className="underline">
              Retention
            </Link>
            . They are not repeated here.
          </p>
          {feedback?.status === "unavailable" ? (
            <p className="text-sm text-gray-800">Private feedback could not be read. That is not an empty list.</p>
          ) : null}
          {feedback?.status === "empty" ? (
            <p className="text-sm text-gray-800">No feedback in this view.</p>
          ) : null}
          {feedback?.status === "ready"
            ? feedback.rows.map((row, index) => (
                <article key={`${row.createdAt}-${index}`} className="rounded-lg border bg-white p-4">
                  <p className="text-sm text-gray-500">
                    {row.createdAt.slice(0, 10) || "Date unavailable"} · {row.moment || "Unknown moment"} ·{" "}
                    {row.source || "Unknown source"}
                    {row.dayNumber != null ? ` · day ${row.dayNumber}` : ""}
                    {row.rating != null ? ` · rating ${row.rating}` : ""}
                    {row.reasonCode ? ` · ${row.reasonCode}` : ""}
                  </p>
                  {row.message ? (
                    <p className="mt-2 whitespace-pre-wrap break-words text-sm text-gray-900">{row.message}</p>
                  ) : (
                    <p className="mt-2 text-sm text-gray-500">No written answer.</p>
                  )}
                </article>
              ))
            : null}
          {feedback?.status === "ready" && feedback.hasMore ? (
            <Link
              href={`/admin/feedback?area=feedback&page=${feedback.page + 1}${moment ? `&moment=${encodeURIComponent(moment)}` : ""}`}
              className="text-sm text-gray-800 underline"
            >
              Next page
            </Link>
          ) : null}
        </section>
      ) : null}

      {area === "testimonials" ? (
        <section className="space-y-4">
          <nav className="flex flex-wrap gap-x-4 text-sm">
            <Link href="/admin/feedback?area=testimonials&status=awaiting" className="underline">
              Awaiting approval
            </Link>
            <Link href="/admin/feedback?area=testimonials&status=approved" className="underline">
              Approved
            </Link>
            <Link href="/admin/feedback?area=testimonials&status=withdrawn" className="underline">
              Withdrawn
            </Link>
            <Link href="/admin/feedback?area=testimonials&status=other" className="underline">
              Other unapproved
            </Link>
          </nav>
          {testimonials?.status === "unavailable" ? (
            <p className="text-sm text-gray-800">Testimonials could not be read. That is not an empty list.</p>
          ) : null}
          {testimonials?.status === "empty" ? (
            <p className="text-sm text-gray-800">No testimonials in this view.</p>
          ) : null}
          {testimonials?.status === "ready"
            ? testimonials.rows.map((row) => (
                <article key={row.id} className="rounded-lg border bg-white p-4">
                  <p className="whitespace-pre-wrap break-words text-sm text-gray-900">{row.quote}</p>
                  <p className="mt-2 text-sm font-semibold text-gray-900">{row.attribution}</p>
                  <p className="mt-2 text-sm text-gray-600">
                    {row.createdAt.slice(0, 10) || "Date unavailable"}
                    {" · "}Website {row.websitePermission ? "yes" : "no"}
                    {" · "}Marketing {row.marketingPermission ? "yes" : "no"}
                    {" · "}Consent {row.consentedAt ? row.consentedAt.slice(0, 10) : "missing"}
                    {row.consentVersion ? ` · ${row.consentVersion}` : ""}
                    {" · "}
                    {row.withdrawnAt
                      ? "Withdrawn"
                      : row.approved
                        ? "Approved for authorized use"
                        : "Not approved"}
                  </p>
                  <TestimonialActions
                    id={row.id}
                    quote={row.quote}
                    attribution={row.attribution}
                    websitePermission={row.websitePermission}
                    marketingPermission={row.marketingPermission}
                    canApprove={row.canApprove}
                    approved={row.approved}
                    withdrawn={Boolean(row.withdrawnAt)}
                  />
                </article>
              ))
            : null}
        </section>
      ) : null}

      {area === "invitations" ? (
        <section className="space-y-3 text-sm text-gray-800">
          {invitations?.status === "unavailable" ? (
            <p>Invitation records could not be read. That is not zero.</p>
          ) : null}
          {invitations?.status === "ready" ? (
            <>
              <p>Unique members with an invitation record: {invitations.counts.uniqueMembers}.</p>
              <p>Currently reserved, not yet acknowledged: {invitations.counts.reservedCount}. A reservation is not a view.</p>
              <p>Currently in presented status: {invitations.counts.presentedStatusCount}.</p>
              <p>
                Presentation acknowledged, including later responses, dismissals, and declines:{" "}
                {invitations.counts.presentedAcknowledgedCount}. An acknowledgment means the card rendered. It does not
                prove the member read it.
              </p>
              <p>Responses: {invitations.counts.respondedCount}.</p>
              <p>Responses after a presentation acknowledgment: {invitations.counts.respondedAfterPresentationCount}.</p>
              <p>Dismissals: {invitations.counts.dismissedCount}. Declines: {invitations.counts.declinedCount}.</p>
              <p>Stored expired status: {invitations.counts.expiredStatusCount}.</p>
              <p>Still open and past the expiry time: {invitations.counts.openPastExpiryCount}.</p>
              <p>
                {invitations.rate == null
                  ? "No presentation acknowledgements yet, so there is no response rate. Unpresented reservations are not views."
                  : `${invitations.responses} of ${invitations.presentations} acknowledged presentations have a response. Subscribers who were not shown an invitation are not in this rate.`}
              </p>
            </>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

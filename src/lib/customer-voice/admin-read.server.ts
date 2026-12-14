import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import {
  invitationResponseRate,
  type InvitationCountRow,
} from "./invitation-performance";

export const CUSTOMER_VOICE_ADMIN_PAGE_SIZE = 25;

const FEEDBACK_MOMENTS = [
  "ask_pat_helpfulness",
  "ask_pat_missing",
  "early_private_feedback",
  "progress_private_feedback",
  "long_term_private_feedback",
  "improvement_private_feedback",
  "voluntary_private_feedback",
  "alternate_private_feedback",
  "story_window_private",
  "pause_offer_accepted",
  "apple_exit_unconfirmed",
  "cancel_feedback_recovered",
  "day7_completion",
  "day7_promoter_seed",
  "day8_detractor_lever",
  "day14_completion",
  "day30_story_permission",
] as const;

export type AdminFeedbackRow = {
  createdAt: string;
  moment: string;
  source: string;
  dayNumber: number | null;
  rating: number | null;
  reasonCode: string | null;
  message: string | null;
};

export type AdminTestimonialRow = {
  id: string;
  quote: string;
  attribution: string;
  anonymous: boolean;
  createdAt: string;
  websitePermission: boolean;
  marketingPermission: boolean;
  consentedAt: string | null;
  consentVersion: string | null;
  approved: boolean;
  withdrawnAt: string | null;
  canApprove: boolean;
};

export type AdminPage<T> =
  | { status: "ready"; rows: T[]; page: number; hasMore: boolean }
  | { status: "empty"; page: number }
  | { status: "unavailable" };

function pageNumber(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) return 1;
  return parsed;
}

function dayStamp(value: string | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return value;
}

export async function loadAdminFeedback(args: {
  page?: string;
  moment?: string;
  from?: string;
  to?: string;
}): Promise<AdminPage<AdminFeedbackRow>> {
  const page = pageNumber(args.page);
  const from = (page - 1) * CUSTOMER_VOICE_ADMIN_PAGE_SIZE;
  const to = from + CUSTOMER_VOICE_ADMIN_PAGE_SIZE - 1;
  let query = supabaseServer
    .from("feedback_events")
    .select("created_at, source, moment, day_number, rating, reason_code, message", { count: "exact" })
    .neq("moment", "cancel_attempt")
    .order("created_at", { ascending: false });
  const moment = FEEDBACK_MOMENTS.find((item) => item === args.moment);
  if (moment) query = query.eq("moment", moment);
  const start = dayStamp(args.from);
  const end = dayStamp(args.to);
  if (start) query = query.gte("created_at", `${start}T00:00:00.000Z`);
  if (end) query = query.lte("created_at", `${end}T23:59:59.999Z`);
  const { data, error } = await query.range(from, to);
  if (error) return { status: "unavailable" };
  const rows: AdminFeedbackRow[] = (data ?? []).map((row) => ({
    createdAt: typeof row.created_at === "string" ? row.created_at : "",
    moment: typeof row.moment === "string" ? row.moment : "",
    source: typeof row.source === "string" ? row.source : "",
    dayNumber: typeof row.day_number === "number" ? row.day_number : null,
    rating: typeof row.rating === "number" ? row.rating : null,
    reasonCode: typeof row.reason_code === "string" ? row.reason_code : null,
    message: typeof row.message === "string" ? row.message : null,
  }));
  if (rows.length === 0) return { status: "empty", page };
  return { status: "ready", rows, page, hasMore: rows.length === CUSTOMER_VOICE_ADMIN_PAGE_SIZE };
}

function testimonialQuery(status: string) {
  let query = supabaseServer
    .from("testimonials")
    .select(
      "id, quote, display_name, anonymous_attribution, created_at, website_permission, marketing_permission, consented_at, consent_version, approved, withdrawn_at, approved_at"
    )
    .order("created_at", { ascending: false });
  if (status === "approved") {
    query = query.eq("approved", true).is("withdrawn_at", null);
  } else if (status === "withdrawn") {
    query = query.not("withdrawn_at", "is", null);
  } else if (status === "other") {
    query = query.eq("approved", false).is("withdrawn_at", null).eq("website_permission", false).eq("marketing_permission", false);
  } else {
    query = query
      .eq("approved", false)
      .is("withdrawn_at", null)
      .or("website_permission.eq.true,marketing_permission.eq.true");
  }
  return query;
}

export async function loadAdminTestimonials(args: {
  page?: string;
  status?: string;
}): Promise<AdminPage<AdminTestimonialRow>> {
  const page = pageNumber(args.page);
  const status = ["approved", "withdrawn", "other", "awaiting"].includes(args.status ?? "")
    ? (args.status as string)
    : "awaiting";
  const from = (page - 1) * CUSTOMER_VOICE_ADMIN_PAGE_SIZE;
  const to = from + CUSTOMER_VOICE_ADMIN_PAGE_SIZE - 1;
  const { data, error } = await testimonialQuery(status).range(from, to);
  if (error) return { status: "unavailable" };
  const rows: AdminTestimonialRow[] = (data ?? []).map((row) => {
    const anonymous = row.anonymous_attribution === true;
    const name = typeof row.display_name === "string" ? row.display_name.trim() : "";
    const website = row.website_permission === true;
    const marketing = row.marketing_permission === true;
    const consented = typeof row.consented_at === "string" && typeof row.consent_version === "string" && row.consent_version.length > 0;
    const attributable = anonymous ? !name : name.length > 0;
    const withdrawnAt = typeof row.withdrawn_at === "string" ? row.withdrawn_at : null;
    return {
      id: String(row.id),
      quote: typeof row.quote === "string" ? row.quote : "",
      attribution: anonymous ? "Anonymous" : name || "No authorized name",
      anonymous,
      createdAt: typeof row.created_at === "string" ? row.created_at : "",
      websitePermission: website,
      marketingPermission: marketing,
      consentedAt: typeof row.consented_at === "string" ? row.consented_at : null,
      consentVersion: typeof row.consent_version === "string" ? row.consent_version : null,
      approved: row.approved === true,
      withdrawnAt,
      canApprove: !withdrawnAt && consented && attributable && (website || marketing) && row.approved !== true,
    };
  });
  if (rows.length === 0) return { status: "empty", page };
  return { status: "ready", rows, page, hasMore: rows.length === CUSTOMER_VOICE_ADMIN_PAGE_SIZE };
}

export type InvitationPerformanceView =
  | { status: "ready"; counts: InvitationCountRow; responses: number; presentations: number; rate: number | null }
  | { status: "unavailable" };

export async function loadInvitationPerformance(): Promise<InvitationPerformanceView> {
  const { data, error } = await supabaseServer.rpc("customer_voice_admin_invitation_counts");
  const row = Array.isArray(data) ? data[0] : data;
  if (error || !row || typeof row !== "object") return { status: "unavailable" };
  const record = row as Record<string, unknown>;
  const num = (key: string) => {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
    return null;
  };
  const uniqueMembers = num("unique_members");
  const reservedCount = num("reserved_count");
  const presentedStatusCount = num("presented_status_count");
  const presentedAcknowledgedCount = num("presented_acknowledged_count");
  const respondedCount = num("responded_count");
  const respondedAfterPresentationCount = num("responded_after_presentation_count");
  const dismissedCount = num("dismissed_count");
  const declinedCount = num("declined_count");
  const expiredStatusCount = num("expired_status_count");
  const openPastExpiryCount = num("open_past_expiry_count");
  const values = [
    uniqueMembers,
    reservedCount,
    presentedStatusCount,
    presentedAcknowledgedCount,
    respondedCount,
    respondedAfterPresentationCount,
    dismissedCount,
    declinedCount,
    expiredStatusCount,
    openPastExpiryCount,
  ];
  if (values.some((value) => value == null)) return { status: "unavailable" };
  const [
    members,
    reserved,
    presentedStatus,
    presentedAcknowledged,
    responded,
    respondedAfterPresentation,
    dismissed,
    declined,
    expiredStatus,
    openPastExpiry,
  ] = values as number[];
  const counts: InvitationCountRow = {
    uniqueMembers: members,
    reservedCount: reserved,
    presentedStatusCount: presentedStatus,
    presentedAcknowledgedCount: presentedAcknowledged,
    respondedCount: responded,
    respondedAfterPresentationCount: respondedAfterPresentation,
    dismissedCount: dismissed,
    declinedCount: declined,
    expiredStatusCount: expiredStatus,
    openPastExpiryCount: openPastExpiry,
  };
  const rate = invitationResponseRate(counts);
  return { status: "ready", counts, ...rate };
}

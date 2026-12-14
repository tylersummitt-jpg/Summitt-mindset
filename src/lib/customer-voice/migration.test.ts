import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  join(process.cwd(), "supabase/migrations/20261213180000_customer_voice_foundation.sql"),
  "utf8"
);

describe("customer voice migration contract", () => {
  it("keeps legacy unkeyed uniqueness and adds keyed idempotency", () => {
    expect(sql).toContain("DROP INDEX public.feedback_events_unique_moment_day");
    expect(sql).toContain(
      "WHERE idempotency_key IS NULL AND day_number IS NOT NULL"
    );
    expect(sql).toContain(
      "ON public.feedback_events (clerk_user_id, idempotency_key)\n  WHERE idempotency_key IS NOT NULL"
    );
  });

  it("fails closed on testimonial permission and does not invent a day", () => {
    expect(sql).toContain("website_permission boolean NOT NULL DEFAULT false");
    expect(sql).toContain("marketing_permission boolean NOT NULL DEFAULT false");
    expect(sql).toContain("approved IS NOT TRUE");
    expect(sql).toContain("ALTER COLUMN day_number DROP NOT NULL");
    expect(sql).not.toContain("day_number ?? 0");
    expect(sql).toContain("v_clerk, NULL, v_quote");
  });

  it("serializes invitation claims per member and does not redisplay an open reservation", () => {
    const claim = sql.slice(
      sql.indexOf("CREATE FUNCTION public.claim_customer_voice_invitation"),
      sql.indexOf("CREATE FUNCTION public.acknowledge_customer_voice_presentation")
    );
    const lockAt = claim.indexOf("pg_advisory_xact_lock(hashtext('customer_voice_member')");
    const insertAt = claim.indexOf("INSERT INTO public.customer_voice_invitations");
    expect(lockAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(lockAt);
    expect(claim).toContain("'already_open', 'show', false");
    expect(claim).toContain("created_at > now() - interval '14 days'");
    expect(sql).toContain("IF p_day IS NULL OR p_day < 5 THEN");
    expect(claim.split("INSERT INTO public.customer_voice_invitations").length - 1).toBe(1);
  });

  it("keeps the deletion fence and replaces purge only after the Query 780 fingerprint", () => {
    expect(sql).toContain("pg_advisory_xact_lock_shared");
    expect(sql).toContain("sms_account_deletion_member_blocked");
    expect(sql).toContain("b4b125c41a05fb922164c7467e32d136");
    const testimonialsDelete = sql.indexOf("DELETE FROM public.testimonials WHERE clerk_user_id = v_clerk;");
    const invitationDelete = sql.indexOf("DELETE FROM public.customer_voice_invitations WHERE clerk_user_id = v_clerk;");
    const preferenceDelete = sql.indexOf("DELETE FROM public.customer_voice_preferences WHERE clerk_user_id = v_clerk;");
    expect(testimonialsDelete).toBeGreaterThan(-1);
    expect(invitationDelete).toBeGreaterThan(testimonialsDelete);
    expect(preferenceDelete).toBeGreaterThan(invitationDelete);
    expect(sql).toContain("DELETE FROM public.v2_event WHERE clerk_user_id = v_clerk");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.claim_customer_voice_invitation(text, integer, text) FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.claim_customer_voice_invitation(text, integer, text) TO service_role");
    expect(sql).not.toContain("CREATE POLICY");
  });

  it("blocks approval without consent, permission increases, and quote rewrites", () => {
    expect(sql).toContain("customer_voice_authorized_content_immutable");
    expect(sql).toContain("v_invitation_state = 'responded'");
    expect(sql).toContain("p_rating NOT IN (1, 2, 3, 4, 5)");
    expect(sql).not.toContain(
      "v_moment NOT IN ('ask_pat_helpfulness', 'ask_pat_missing') AND p_rating IS NOT NULL"
    );
    expect(sql).toContain("customer_voice_permission_increase");
    expect(sql).toContain("customer_voice_withdrawal_reversal");
    expect(sql).toContain("WHEN v_complete THEN false ELSE approved END");
  });

  it("does not count a reservation as presentation", () => {
    const ack = sql.slice(
      sql.indexOf("CREATE FUNCTION public.acknowledge_customer_voice_presentation"),
      sql.indexOf("CREATE FUNCTION public.close_customer_voice_invitation")
    );
    expect(ack).toContain("v_row.status = 'presented'");
    expect(ack).toContain("status = 'presented'");
    expect(ack).toContain("v_row.status IS DISTINCT FROM 'reserved'");
  });

  it("fences exit feedback in the same function as the deletion lock", () => {
    const exitFn = sql.slice(
      sql.indexOf("CREATE FUNCTION public.record_private_exit_feedback"),
      sql.indexOf("CREATE FUNCTION public.record_legacy_no_send_marker")
    );
    const assertAt = exitFn.indexOf("PERFORM public.customer_voice_assert_member_writable(v_clerk)");
    const insertAt = exitFn.indexOf("INSERT INTO public.feedback_events");
    expect(assertAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(assertAt);
    expect(exitFn).toContain("'apple_exit_unconfirmed'");
    expect(exitFn).toContain("'pause_offer_accepted'");
    expect(exitFn).toContain("'cancel_attempt'");
    expect(exitFn).toContain("'cancel_feedback_recovered'");
    expect(exitFn).toContain("v_reason IS DISTINCT FROM 'pause_instead'");
    expect(exitFn).toContain("confirmed_stripe_cancel");
    expect(exitFn).toContain("'account_deletion', 'saved', false");
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.record_private_exit_feedback(text, text, text, text, jsonb) TO service_role"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.record_legacy_no_send_marker(text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated"
    );
  });

  it("counts acknowledged presentations after the invitation later closes", () => {
    expect(sql).toContain("CREATE FUNCTION public.customer_voice_admin_invitation_counts()");
    expect(sql).toContain("count(*) FILTER (WHERE presented_at IS NOT NULL)");
    expect(sql).toContain("count(*) FILTER (WHERE status = 'responded' AND presented_at IS NOT NULL)");
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.customer_voice_admin_invitation_counts() TO service_role"
    );
  });
});

-- Manual Pat Answers workflow.
-- Additive provenance only. This migration does not stamp existing waiting
-- questions and does not adopt leftover ownership tokens.

ALTER TABLE public.sms_inbound_coach_jobs
  ADD COLUMN IF NOT EXISTS manual_pat_parked_at timestamptz;

COMMENT ON COLUMN public.sms_inbound_coach_jobs.manual_pat_parked_at IS
  'Deterministic Manual Pat Answers provenance. Set once when a job is parked. Not a conversation timestamp.';

CREATE OR REPLACE FUNCTION public.v2_manual_pat_receipt_authorized(
  p_clerk_user_id text,
  p_phone_number text,
  p_message_sid text
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_phone text := btrim(coalesce(p_phone_number, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_id public.sms_identities%ROWTYPE;
  v_received timestamptz;
  v_after timestamptz;
  v_last_kind text;
  v_last_at timestamptz;
  v_last_sid text;
  v_stop record;
  v_cmd text;
BEGIN
  IF v_clerk = '' OR v_phone = '' OR v_sid = '' THEN
    RETURN 'receipt_missing';
  END IF;

  SELECT * INTO v_id
  FROM public.sms_identities
  WHERE phone_number = v_phone
    AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND
     OR v_id.sms_enabled IS NOT TRUE
     OR v_id.stopped_at IS NOT NULL
     OR NOT public.v2_sms_consent_boundary_ok(v_id.sms_consent_boundary) THEN
    RETURN 'sms_consent';
  END IF;

  SELECT received_at INTO v_received
  FROM public.sms_inbound_messages
  WHERE message_sid = v_sid
    AND clerk_user_id = v_clerk
    AND phone_number = v_phone;
  IF v_received IS NULL THEN
    RETURN 'receipt_missing';
  END IF;

  v_after := (v_id.sms_consent_boundary->>'eligible_after')::timestamptz;
  IF v_after IS NULL OR NOT (v_received > v_after) THEN
    RETURN 'sms_consent';
  END IF;

  v_last_kind := v_id.sms_consent_boundary->'last_event'->>'kind';
  v_last_at := (v_id.sms_consent_boundary->'last_event'->>'ordered_at')::timestamptz;
  v_last_sid := nullif(v_id.sms_consent_boundary->'last_event'->>'message_sid', '');

  FOR v_stop IN
    SELECT m.message_sid, m.received_at, m.raw_body
    FROM public.sms_inbound_messages AS m
    WHERE m.clerk_user_id = v_clerk
      AND m.phone_number = v_phone
      AND (
        m.received_at > v_received
        OR (m.received_at = v_received AND m.message_sid > v_sid)
      )
  LOOP
    v_cmd := public.v2_sms_compliance_command(v_stop.raw_body);
    -- NULL is the ordinary non-compliance result. It is not an authorization failure.
    IF v_cmd IS NULL THEN
      CONTINUE;
    END IF;
    IF v_cmd IS DISTINCT FROM 'stop' THEN
      CONTINUE;
    END IF;
    -- Migration baseline does not obsolete earlier commands by last_event order.
    IF coalesce(v_last_kind, '') IS DISTINCT FROM 'migration_baseline'
       AND v_last_at IS NOT NULL
       AND (
         v_stop.received_at < v_last_at
         OR (
           v_stop.received_at = v_last_at
           AND coalesce(v_stop.message_sid, '') < coalesce(v_last_sid, '')
         )
       ) THEN
      CONTINUE;
    END IF;
    -- An uncommitted START does not obsolete this STOP. A committed later
    -- same-state START advances last_event and makes the earlier STOP obsolete.
    RETURN 'unresolved_stop';
  END LOOP;

  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN 'sms_consent';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_manual_pat_receipt_authorized(text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_manual_pat_receipt_authorized(text, text, text)
  TO service_role;

-- last_error alone is not deletion authority. The matching request must be in
-- the installed suppression state.
CREATE OR REPLACE FUNCTION public.v2_manual_pat_deletion_suppress_authorized(
  p_clerk_user_id text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.account_deletion_requests AS r
    WHERE r.clerk_user_id = btrim(coalesce(p_clerk_user_id, ''))
      AND r.orchestration_version = 1
      AND r.status = 'suppressing_sms'
      AND r.current_step = 'suppressing_sms'
  );
$$;

REVOKE ALL ON FUNCTION public.v2_manual_pat_deletion_suppress_authorized(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_manual_pat_deletion_suppress_authorized(text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_park_inbound_for_manual_pat_answer(
  p_message_sid text,
  p_turn_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_clerk text;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_count integer := 0;
BEGIN
  IF v_sid = '' OR p_turn_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'account_deletion_blocked');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF v_job.status = 'awaiting_manual_pat_answer'
     AND v_job.manual_pat_parked_at IS NOT NULL
     AND v_job.member_turn_token IS NULL
     AND v_job.sent_at IS NULL
     AND v_job.outbound_message_sid IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'outcome', 'already_parked');
  END IF;

  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL
     OR v_job.manual_pat_parked_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  IF v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'lease_expired');
  END IF;

  UPDATE public.sms_inbound_coach_jobs
  SET status = 'awaiting_manual_pat_answer',
      manual_pat_parked_at = clock_timestamp(),
      member_turn_token = NULL,
      member_turn_lease_until = NULL,
      reply_body = NULL,
      last_error = jsonb_build_object(
        'tag', 'inbound_sol_awaiting_manual_pat_answer',
        'no_send_reason', 'manual_pat_answer_needed'
      )::text,
      next_retry_at = clock_timestamp() + interval '100 years',
      updated_at = clock_timestamp()
  WHERE message_sid = v_sid
    AND member_turn_token = p_turn_token
    AND status = 'processing'
    AND sent_at IS NULL
    AND outbound_message_sid IS NULL
    AND manual_pat_parked_at IS NULL
    AND member_turn_lease_until > clock_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  RETURN jsonb_build_object('ok', true, 'outcome', 'parked');
END;
$$;

REVOKE ALL ON FUNCTION public.v2_park_inbound_for_manual_pat_answer(text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_park_inbound_for_manual_pat_answer(text, uuid)
  TO service_role;

DROP FUNCTION IF EXISTS public.v2_begin_manual_pat_answer_send(text, text);

CREATE OR REPLACE FUNCTION public.v2_begin_manual_pat_answer_send(
  p_message_sid text,
  p_reply_body text,
  p_turn_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_clerk text;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_token uuid := p_turn_token;
  v_until timestamptz;
  v_auth text;
  v_count integer := 0;
BEGIN
  IF v_sid = '' OR p_reply_body IS NULL OR v_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'invalid_input');
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'account_deletion_blocked');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF v_job.status = 'sending'
     AND v_job.manual_pat_parked_at IS NOT NULL
     AND v_job.member_turn_token IS NOT DISTINCT FROM v_token
     AND v_job.reply_body IS NOT DISTINCT FROM p_reply_body
     AND v_job.sent_at IS NULL
     AND v_job.outbound_message_sid IS NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'outcome', 'sending',
      'turn_token', v_token,
      'lease_until', v_job.member_turn_lease_until,
      'reply_body', p_reply_body
    );
  END IF;

  IF v_job.manual_pat_parked_at IS NULL
     OR v_job.status IS DISTINCT FROM 'awaiting_manual_pat_answer'
     OR v_job.member_turn_token IS NOT NULL
     OR v_job.member_turn_lease_until IS NOT NULL
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_waiting');
  END IF;

  IF v_job.reply_body IS DISTINCT FROM p_reply_body THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'draft_mismatch');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sms_inbound_coach_jobs AS other
    WHERE other.clerk_user_id = v_job.clerk_user_id
      AND other.message_sid <> v_job.message_sid
      AND other.sent_at IS NULL
      AND other.outbound_message_sid IS NULL
      AND other.status IN ('processing', 'generating_reply', 'reply_ready', 'sending')
      AND (
        (other.member_turn_lease_until IS NOT NULL AND other.member_turn_lease_until > clock_timestamp())
        OR (
          other.member_turn_lease_until IS NULL
          AND other.updated_at > clock_timestamp() - interval '15 minutes'
        )
      )
  ) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'member_busy');
  END IF;

  -- Manual claims only. A marked uncertain sibling with a live attempt token
  -- temporarily defers a new manual send. Lease validity uses wall-clock time
  -- after the member jobs are locked. Expiry does not make the uncertain
  -- question itself retryable, and NULL-lease rows do not use the 15-minute
  -- compatibility fallback.
  IF EXISTS (
    SELECT 1
    FROM public.sms_inbound_coach_jobs AS uncertain
    WHERE uncertain.clerk_user_id = v_job.clerk_user_id
      AND uncertain.message_sid <> v_job.message_sid
      AND uncertain.manual_pat_parked_at IS NOT NULL
      AND uncertain.status = 'provider_uncertain'
      AND uncertain.member_turn_token IS NOT NULL
      AND uncertain.member_turn_lease_until IS NOT NULL
      AND uncertain.member_turn_lease_until > clock_timestamp()
  ) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'member_busy');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sms_inbound_coach_jobs AS review
    WHERE review.clerk_user_id = v_job.clerk_user_id
      AND review.status = 'awaiting_sms_opt_out_review'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'opt_out_review');
  END IF;

  v_auth := public.v2_manual_pat_receipt_authorized(
    v_job.clerk_user_id,
    v_job.from_phone,
    v_sid
  );
  IF v_auth IS DISTINCT FROM 'ok' THEN
    RETURN jsonb_build_object('ok', false, 'outcome', v_auth);
  END IF;

  v_until := clock_timestamp() + interval '240 seconds';

  UPDATE public.sms_inbound_coach_jobs
  SET status = 'sending',
      member_turn_token = v_token,
      member_turn_lease_until = v_until,
      updated_at = clock_timestamp()
  WHERE message_sid = v_sid
    AND status = 'awaiting_manual_pat_answer'
    AND manual_pat_parked_at IS NOT NULL
    AND member_turn_token IS NULL
    AND member_turn_lease_until IS NULL
    AND sent_at IS NULL
    AND outbound_message_sid IS NULL
    AND reply_body IS NOT DISTINCT FROM p_reply_body;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_waiting');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'outcome', 'sending',
    'turn_token', v_token,
    'lease_until', v_until,
    'reply_body', p_reply_body
  );
END;
$$;

REVOKE ALL ON FUNCTION public.v2_begin_manual_pat_answer_send(text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_begin_manual_pat_answer_send(text, text, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_authorize_manual_pat_answer_dispatch(
  p_message_sid text,
  p_turn_token uuid,
  p_reply_body text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_clerk text;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_auth text;
BEGIN
  IF v_sid = '' OR p_turn_token IS NULL OR p_reply_body IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_authorized');
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'account_deletion_blocked');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF v_job.manual_pat_parked_at IS NULL
     OR v_job.status IS DISTINCT FROM 'sending'
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.reply_body IS DISTINCT FROM p_reply_body
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_authorized');
  END IF;

  IF v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'lease_expired');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sms_inbound_coach_jobs AS review
    WHERE review.clerk_user_id = v_job.clerk_user_id
      AND review.status = 'awaiting_sms_opt_out_review'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'opt_out_review');
  END IF;

  v_auth := public.v2_manual_pat_receipt_authorized(
    v_job.clerk_user_id,
    v_job.from_phone,
    v_sid
  );
  IF v_auth IS DISTINCT FROM 'ok' THEN
    RETURN jsonb_build_object('ok', false, 'outcome', v_auth);
  END IF;

  RETURN jsonb_build_object('ok', true, 'outcome', 'authorized');
END;
$$;

REVOKE ALL ON FUNCTION public.v2_authorize_manual_pat_answer_dispatch(text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_authorize_manual_pat_answer_dispatch(text, uuid, text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_reject_manual_pat_answer_send(
  p_message_sid text,
  p_turn_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_clerk text;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_count integer := 0;
BEGIN
  IF v_sid = '' OR p_turn_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF v_job.status = 'provider_uncertain' THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'already_uncertain');
  END IF;

  IF v_job.manual_pat_parked_at IS NULL
     OR v_job.status IS DISTINCT FROM 'sending'
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  UPDATE public.sms_inbound_coach_jobs
  SET status = 'awaiting_manual_pat_answer',
      member_turn_token = NULL,
      member_turn_lease_until = NULL,
      last_error = 'manual_pat_send_rejected:' || md5(p_turn_token::text),
      updated_at = clock_timestamp()
  WHERE message_sid = v_sid
    AND status = 'sending'
    AND member_turn_token = p_turn_token
    AND manual_pat_parked_at IS NOT NULL
    AND sent_at IS NULL
    AND outbound_message_sid IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  RETURN jsonb_build_object('ok', true, 'outcome', 'awaiting');
END;
$$;

REVOKE ALL ON FUNCTION public.v2_reject_manual_pat_answer_send(text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_reject_manual_pat_answer_send(text, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_mark_manual_pat_answer_uncertain(
  p_message_sid text,
  p_turn_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_clerk text;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_count integer := 0;
BEGIN
  IF v_sid = '' OR p_turn_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF v_job.status = 'provider_uncertain'
     AND v_job.member_turn_token IS NOT DISTINCT FROM p_turn_token
     AND v_job.manual_pat_parked_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'outcome', 'already_uncertain');
  END IF;

  IF v_job.manual_pat_parked_at IS NULL
     OR v_job.status IS DISTINCT FROM 'sending'
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.sent_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  UPDATE public.sms_inbound_coach_jobs
  SET status = 'provider_uncertain',
      last_error = 'provider_outcome_uncertain',
      next_retry_at = clock_timestamp() + interval '100 years',
      updated_at = clock_timestamp()
  WHERE message_sid = v_sid
    AND status = 'sending'
    AND member_turn_token = p_turn_token
    AND manual_pat_parked_at IS NOT NULL
    AND sent_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  RETURN jsonb_build_object('ok', true, 'outcome', 'provider_uncertain');
END;
$$;

REVOKE ALL ON FUNCTION public.v2_mark_manual_pat_answer_uncertain(text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_mark_manual_pat_answer_uncertain(text, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_accept_manual_pat_answer_send(
  p_message_sid text,
  p_turn_token uuid,
  p_outbound_message_sid text,
  p_accepted_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_out text := btrim(coalesce(p_outbound_message_sid, ''));
  v_clerk text;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_count integer := 0;
BEGIN
  IF v_sid = '' OR p_turn_token IS NULL OR v_out = '' OR p_accepted_at IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'invalid_input');
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'missing');
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF v_job.status = 'sent'
     AND v_job.manual_pat_parked_at IS NOT NULL
     AND v_job.member_turn_token IS NOT DISTINCT FROM p_turn_token
     AND v_job.outbound_message_sid IS NOT DISTINCT FROM v_out
     AND v_job.sent_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'outcome', 'already_sent');
  END IF;

  IF v_job.manual_pat_parked_at IS NULL
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.status NOT IN ('sending', 'provider_uncertain') THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  IF v_job.outbound_message_sid IS NOT NULL
     AND v_job.outbound_message_sid IS DISTINCT FROM v_out THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'sid_conflict');
  END IF;

  IF v_job.sent_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'already_sent_conflict');
  END IF;

  UPDATE public.sms_inbound_coach_jobs
  SET outbound_message_sid = v_out,
      status = 'sent',
      sent_at = p_accepted_at,
      last_error = NULL,
      updated_at = clock_timestamp()
  WHERE message_sid = v_sid
    AND member_turn_token = p_turn_token
    AND manual_pat_parked_at IS NOT NULL
    AND status IN ('sending', 'provider_uncertain')
    AND sent_at IS NULL
    AND (
      outbound_message_sid IS NULL
      OR outbound_message_sid = v_out
    );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_owner');
  END IF;

  RETURN jsonb_build_object('ok', true, 'outcome', 'sent');
END;
$$;

REVOKE ALL ON FUNCTION public.v2_accept_manual_pat_answer_send(text, uuid, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_accept_manual_pat_answer_send(text, uuid, text, timestamptz)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_manual_pat_identity_frozen(
  p_old public.sms_inbound_coach_jobs,
  p_new public.sms_inbound_coach_jobs
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT p_new.message_sid IS NOT DISTINCT FROM p_old.message_sid
     AND p_new.clerk_user_id IS NOT DISTINCT FROM p_old.clerk_user_id
     AND p_new.from_phone IS NOT DISTINCT FROM p_old.from_phone
     AND p_new.raw_body IS NOT DISTINCT FROM p_old.raw_body
     AND p_new.created_at IS NOT DISTINCT FROM p_old.created_at
     AND p_new.accepted_coaching_decision IS NOT DISTINCT FROM p_old.accepted_coaching_decision
     AND p_new.manual_pat_parked_at IS NOT DISTINCT FROM p_old.manual_pat_parked_at;
$$;

REVOKE ALL ON FUNCTION public.v2_manual_pat_identity_frozen(public.sms_inbound_coach_jobs, public.sms_inbound_coach_jobs)
  FROM PUBLIC, anon, authenticated, readonly_user;
GRANT EXECUTE ON FUNCTION public.v2_manual_pat_identity_frozen(public.sms_inbound_coach_jobs, public.sms_inbound_coach_jobs)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_inbound_job_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- Legitimate account-deletion suppression, including expired marked leases.
  IF OLD.manual_pat_parked_at IS NOT NULL
     AND NEW.manual_pat_parked_at IS NOT DISTINCT FROM OLD.manual_pat_parked_at
     AND OLD.status IN ('awaiting_manual_pat_answer', 'sending', 'provider_uncertain')
     AND NEW.status = 'cancelled'
     AND NEW.last_error IS NOT DISTINCT FROM 'account_deletion_sms_suppress'
     AND NEW.next_retry_at = 'infinity'::timestamptz
     AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
     AND NEW.member_turn_lease_until IS NOT DISTINCT FROM OLD.member_turn_lease_until
     AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
     AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
     AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
     AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
     AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence
     AND public.v2_manual_pat_identity_frozen(OLD, NEW)
     AND public.v2_manual_pat_deletion_suppress_authorized(OLD.clerk_user_id) THEN
    RETURN NEW;
  END IF;

  -- Controlled adoption of an already-awaiting unmarked question.
  -- Live ownership cannot be stolen. Token NULL, or leftover token with expired lease.
  IF OLD.manual_pat_parked_at IS NULL
     AND NEW.manual_pat_parked_at IS NOT NULL
     AND OLD.status = 'awaiting_manual_pat_answer'
     AND NEW.status = 'awaiting_manual_pat_answer'
     AND OLD.sent_at IS NULL
     AND OLD.outbound_message_sid IS NULL
     AND NEW.sent_at IS NULL
     AND NEW.outbound_message_sid IS NULL
     AND NEW.member_turn_token IS NULL
     AND NEW.member_turn_lease_until IS NULL
     AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
     AND NEW.message_sid IS NOT DISTINCT FROM OLD.message_sid
     AND NEW.clerk_user_id IS NOT DISTINCT FROM OLD.clerk_user_id
     AND NEW.from_phone IS NOT DISTINCT FROM OLD.from_phone
     AND NEW.raw_body IS NOT DISTINCT FROM OLD.raw_body
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND NEW.accepted_coaching_decision IS NOT DISTINCT FROM OLD.accepted_coaching_decision
     AND (
       OLD.member_turn_token IS NULL
       OR (
         OLD.member_turn_lease_until IS NOT NULL
         AND OLD.member_turn_lease_until <= now()
       )
     ) THEN
    RETURN NEW;
  END IF;

  -- First park: processing + live token -> awaiting, provenance set, token/lease cleared.
  -- Evaluated before the live-token-clear rejection. The RPC authenticates the caller.
  IF OLD.manual_pat_parked_at IS NULL
     AND NEW.manual_pat_parked_at IS NOT NULL
     AND OLD.status = 'processing'
     AND NEW.status = 'awaiting_manual_pat_answer'
     AND OLD.member_turn_token IS NOT NULL
     AND NEW.member_turn_token IS NULL
     AND NEW.member_turn_lease_until IS NULL
     AND OLD.sent_at IS NULL
     AND OLD.outbound_message_sid IS NULL
     AND NEW.sent_at IS NULL
     AND NEW.outbound_message_sid IS NULL
     AND OLD.member_turn_lease_until IS NOT NULL
     AND OLD.member_turn_lease_until > now() THEN
    RETURN NEW;
  END IF;

  -- Marked definite rejection: sending -> awaiting, token/lease cleared, no send evidence.
  IF OLD.manual_pat_parked_at IS NOT NULL
     AND NEW.manual_pat_parked_at IS NOT DISTINCT FROM OLD.manual_pat_parked_at
     AND OLD.status = 'sending'
     AND NEW.status = 'awaiting_manual_pat_answer'
     AND OLD.member_turn_token IS NOT NULL
     AND NEW.member_turn_token IS NULL
     AND NEW.member_turn_lease_until IS NULL
     AND OLD.sent_at IS NULL
     AND OLD.outbound_message_sid IS NULL
     AND NEW.sent_at IS NULL
     AND NEW.outbound_message_sid IS NULL
     AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
     AND NEW.last_error IS NOT DISTINCT FROM
       ('manual_pat_send_rejected:' || md5(OLD.member_turn_token::text))
     AND NEW.last_error IS DISTINCT FROM OLD.last_error THEN
    RETURN NEW;
  END IF;

  -- Marked late acceptance, including after lease expiry.
  IF OLD.manual_pat_parked_at IS NOT NULL
     AND NEW.manual_pat_parked_at IS NOT DISTINCT FROM OLD.manual_pat_parked_at
     AND OLD.status IN ('sending', 'provider_uncertain')
     AND NEW.status = 'sent'
     AND NEW.sent_at IS NOT NULL
     AND NEW.outbound_message_sid IS NOT NULL
     AND (
       OLD.outbound_message_sid IS NULL
       OR NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
     )
     AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
     AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body THEN
    RETURN NEW;
  END IF;

  IF OLD.member_turn_token IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.member_turn_token IS DISTINCT FROM OLD.member_turn_token THEN
    IF OLD.status IN ('sending', 'provider_uncertain', 'sent')
       OR OLD.sent_at IS NOT NULL
       OR OLD.outbound_message_sid IS NOT NULL
       OR (OLD.member_turn_lease_until IS NOT NULL AND OLD.member_turn_lease_until > now()) THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.member_turn_lease_until IS NOT NULL AND OLD.member_turn_lease_until > now() THEN
    RETURN NEW;
  END IF;

  IF OLD.outbound_message_sid IS NOT NULL
     AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
     AND NEW.status = 'sent'
     AND NEW.sent_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'sending'
     AND NEW.status = 'provider_uncertain'
     AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
     AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'generating_reply'
     AND NEW.status = 'needs_manual_review'
     AND OLD.reply_body IS NULL THEN
    RETURN NEW;
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.v2_manual_pat_marked_state_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF OLD.manual_pat_parked_at IS NULL AND NEW.manual_pat_parked_at IS NULL THEN
    RETURN NEW;
  END IF;

  -- Provenance is immutable once set.
  IF OLD.manual_pat_parked_at IS NOT NULL
     AND NEW.manual_pat_parked_at IS DISTINCT FROM OLD.manual_pat_parked_at THEN
    RETURN NULL;
  END IF;

  -- Controlled adoption: stamp an already-awaiting unmarked question.
  IF OLD.manual_pat_parked_at IS NULL AND NEW.manual_pat_parked_at IS NOT NULL THEN
    IF OLD.status = 'awaiting_manual_pat_answer'
       AND NEW.status = 'awaiting_manual_pat_answer'
       AND OLD.sent_at IS NULL
       AND OLD.outbound_message_sid IS NULL
       AND NEW.sent_at IS NULL
       AND NEW.outbound_message_sid IS NULL
       AND NEW.member_turn_token IS NULL
       AND NEW.member_turn_lease_until IS NULL
       AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
       AND NEW.clerk_user_id IS NOT DISTINCT FROM OLD.clerk_user_id
       AND NEW.from_phone IS NOT DISTINCT FROM OLD.from_phone
       AND NEW.raw_body IS NOT DISTINCT FROM OLD.raw_body
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
       AND NEW.message_sid IS NOT DISTINCT FROM OLD.message_sid
       AND NEW.accepted_coaching_decision IS NOT DISTINCT FROM OLD.accepted_coaching_decision
       AND (
         OLD.member_turn_token IS NULL
         OR (
           OLD.member_turn_lease_until IS NOT NULL
           AND OLD.member_turn_lease_until <= now()
         )
       ) THEN
      RETURN NEW;
    END IF;
    IF OLD.status = 'processing'
       AND NEW.status = 'awaiting_manual_pat_answer'
       AND NEW.member_turn_token IS NULL
       AND NEW.member_turn_lease_until IS NULL
       AND NEW.sent_at IS NULL
       AND NEW.outbound_message_sid IS NULL
       AND NEW.clerk_user_id IS NOT DISTINCT FROM OLD.clerk_user_id
       AND NEW.from_phone IS NOT DISTINCT FROM OLD.from_phone
       AND NEW.raw_body IS NOT DISTINCT FROM OLD.raw_body
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
       AND NEW.message_sid IS NOT DISTINCT FROM OLD.message_sid
       AND NEW.accepted_coaching_decision IS NOT DISTINCT FROM OLD.accepted_coaching_decision THEN
      RETURN NEW;
    END IF;
    RETURN NULL;
  END IF;

  IF NOT public.v2_manual_pat_identity_frozen(OLD, NEW) THEN
    RETURN NULL;
  END IF;

  IF OLD.status IN ('awaiting_manual_pat_answer', 'sending', 'provider_uncertain')
     AND NEW.status = 'cancelled'
     AND NEW.last_error IS NOT DISTINCT FROM 'account_deletion_sms_suppress'
     AND NEW.next_retry_at = 'infinity'::timestamptz
     AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
     AND NEW.member_turn_lease_until IS NOT DISTINCT FROM OLD.member_turn_lease_until
     AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
     AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
     AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
     AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
     AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence
     AND public.v2_manual_pat_deletion_suppress_authorized(OLD.clerk_user_id) THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'awaiting_manual_pat_answer' THEN
    IF NEW.status = 'awaiting_manual_pat_answer'
       AND NEW.member_turn_token IS NULL
       AND NEW.member_turn_lease_until IS NULL
       AND NEW.sent_at IS NULL
       AND NEW.outbound_message_sid IS NULL
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
       AND NEW.next_retry_at IS NOT DISTINCT FROM OLD.next_retry_at
       AND NEW.last_error IS NOT DISTINCT FROM OLD.last_error
       AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence THEN
      RETURN NEW;
    END IF;
    IF NEW.status = 'sending'
       AND NEW.member_turn_token IS NOT NULL
       AND NEW.member_turn_lease_until IS NOT NULL
       AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
       AND NEW.sent_at IS NULL
       AND NEW.outbound_message_sid IS NULL
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
       AND NEW.last_error IS NOT DISTINCT FROM OLD.last_error
       AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence THEN
      RETURN NEW;
    END IF;
    RETURN NULL;
  END IF;

  IF OLD.status = 'sending' THEN
    IF NEW.reply_body IS DISTINCT FROM OLD.reply_body THEN
      RETURN NULL;
    END IF;
    IF NEW.status = 'sending'
       AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
       AND NEW.member_turn_lease_until IS NOT DISTINCT FROM OLD.member_turn_lease_until
       AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
       AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
       AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence THEN
      RETURN NEW;
    END IF;
    IF NEW.status = 'awaiting_manual_pat_answer'
       AND OLD.member_turn_token IS NOT NULL
       AND NEW.member_turn_token IS NULL
       AND NEW.member_turn_lease_until IS NULL
       AND NEW.sent_at IS NULL
       AND NEW.outbound_message_sid IS NULL
       AND NEW.last_error IS NOT DISTINCT FROM
         ('manual_pat_send_rejected:' || md5(OLD.member_turn_token::text))
       AND NEW.last_error IS DISTINCT FROM OLD.last_error
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
       AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence THEN
      RETURN NEW;
    END IF;
    IF NEW.status = 'provider_uncertain'
       AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
       AND NEW.member_turn_lease_until IS NOT DISTINCT FROM OLD.member_turn_lease_until
       AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
       AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
       AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence THEN
      RETURN NEW;
    END IF;
    IF NEW.status = 'sent'
       AND NEW.sent_at IS NOT NULL
       AND NEW.outbound_message_sid IS NOT NULL
       AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
       AND (
         OLD.outbound_message_sid IS NULL
         OR NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
       )
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count THEN
      RETURN NEW;
    END IF;
    RETURN NULL;
  END IF;

  IF OLD.status = 'provider_uncertain' THEN
    IF NEW.status = 'provider_uncertain'
       AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
       AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
       AND NEW.member_turn_lease_until IS NOT DISTINCT FROM OLD.member_turn_lease_until
       AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
       AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count
       AND NEW.delivered_lifetime_evidence IS NOT DISTINCT FROM OLD.delivered_lifetime_evidence THEN
      RETURN NEW;
    END IF;
    IF NEW.status = 'sent'
       AND NEW.sent_at IS NOT NULL
       AND NEW.outbound_message_sid IS NOT NULL
       AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
       AND (
         OLD.outbound_message_sid IS NULL
         OR NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
       )
       AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count THEN
      RETURN NEW;
    END IF;
    RETURN NULL;
  END IF;

  IF OLD.status = 'sent' THEN
    IF NEW.status = 'sent'
       AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
       AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
       AND NEW.reply_body IS NOT DISTINCT FROM OLD.reply_body
       AND NEW.member_turn_token IS NOT DISTINCT FROM OLD.member_turn_token
       AND NEW.member_turn_lease_until IS NOT DISTINCT FROM OLD.member_turn_lease_until
       AND NEW.attempt_count IS NOT DISTINCT FROM OLD.attempt_count THEN
      RETURN NEW;
    END IF;
    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_manual_pat_marked_state_guard()
  FROM PUBLIC, anon, authenticated, readonly_user;
GRANT EXECUTE ON FUNCTION public.v2_manual_pat_marked_state_guard()
  TO service_role;

DROP TRIGGER IF EXISTS sms_inbound_coach_jobs_manual_pat_marked_state ON public.sms_inbound_coach_jobs;
CREATE TRIGGER sms_inbound_coach_jobs_manual_pat_marked_state
  BEFORE UPDATE ON public.sms_inbound_coach_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.v2_manual_pat_marked_state_guard();

-- Reproduce the installed suppress_sms_for_account_deletion definition.
-- The only change is the exclusive member fence used by purge, acquired after
-- input validation and before any deletion-request, identity, or job row lock.
CREATE OR REPLACE FUNCTION public.suppress_sms_for_account_deletion(
  p_clerk_user_id TEXT,
  p_deletion_request_id UUID
)
RETURNS TABLE (result TEXT)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk TEXT := trim(coalesce(p_clerk_user_id, ''));
  v_req public.account_deletion_requests%ROWTYPE;
  v_identity_exists BOOLEAN := false;
BEGIN
  IF length(v_clerk) = 0 THEN
    RAISE EXCEPTION 'invalid_clerk_user_id'
      USING ERRCODE = '22023';
  END IF;
  IF p_deletion_request_id IS NULL THEN
    RAISE EXCEPTION 'invalid_deletion_request_id'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );

  SELECT *
    INTO v_req
  FROM public.account_deletion_requests AS r
  WHERE r.id = p_deletion_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_deletion_request_not_found'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_req.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RAISE EXCEPTION 'account_deletion_request_user_mismatch'
      USING ERRCODE = '22023';
  END IF;

  IF v_req.orchestration_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'unsupported_orchestration_version'
      USING ERRCODE = '22023';
  END IF;

  IF v_req.status IS DISTINCT FROM 'suppressing_sms' THEN
    RAISE EXCEPTION 'account_deletion_request_not_suppressing_sms'
      USING ERRCODE = '22023';
  END IF;

  IF v_req.current_step IS DISTINCT FROM 'suppressing_sms' THEN
    RAISE EXCEPTION 'account_deletion_request_current_step_mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- Lock live identity if present (PK is phone_number; lock via clerk_user_id unique).
  PERFORM 1
  FROM public.sms_identities AS i
  WHERE i.clerk_user_id = v_clerk
  FOR UPDATE;

  v_identity_exists := FOUND;

  DELETE FROM public.sms_audience
  WHERE clerk_user_id = v_clerk;

  -- Cancel every status that can still progress to a Twilio send.
  -- Proven statuses from sms-inbound-coach processor (no persisted "claimed").
  UPDATE public.sms_inbound_coach_jobs
  SET
    status = 'cancelled',
    last_error = 'account_deletion_sms_suppress',
    updated_at = now(),
    next_retry_at = 'infinity'::timestamptz
  WHERE clerk_user_id = v_clerk
    AND status NOT IN ('sent', 'cancelled');

  DELETE FROM public.sms_identities
  WHERE clerk_user_id = v_clerk;

  -- Durable unlink evidence in the same transaction as identity deletion.
  -- No phone / email / clerk id / Twilio id in the marker.
  IF v_identity_exists THEN
    UPDATE public.account_deletion_requests AS r
    SET
      steps = coalesce(r.steps, '{}'::jsonb) || jsonb_build_object(
        'sms_binding_removed',
        jsonb_build_object(
          'ok', true,
          'code', 'identity_removed',
          'at', to_char((now() AT TIME ZONE 'utc'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
      ),
      updated_at = now()
    WHERE r.id = p_deletion_request_id;

    RETURN QUERY SELECT 'removed'::TEXT;
  ELSE
    RETURN QUERY SELECT 'already_absent'::TEXT;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.suppress_sms_for_account_deletion(TEXT, UUID) IS
  'APP-041B2a: atomically remove sms_audience + cancel nonterminal coach jobs + delete sms_identities. '
  'No STOP insert. No phone returned. Service-role only.';

REVOKE ALL ON FUNCTION public.suppress_sms_for_account_deletion(TEXT, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.suppress_sms_for_account_deletion(TEXT, UUID) FROM anon;
REVOKE ALL ON FUNCTION public.suppress_sms_for_account_deletion(TEXT, UUID) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.suppress_sms_for_account_deletion(TEXT, UUID) TO service_role;

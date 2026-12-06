-- A3: one authoritative writer for a goal's open accountability question.
-- Additive. Does not replace tto_record_scheduled_post_send_bookkeeping,
-- tto_finalize_scheduled_daily_acceptance, v2_record_accomplishments, or either
-- one-active index. The function reads persisted acceptance evidence itself.
-- It does not lock sms_send_events or sms_inbound_coach_jobs.
-- SHA-256 uses extensions.digest from pgcrypto. This migration does not create
-- that extension.

CREATE OR REPLACE FUNCTION public.v2_record_outbound_accountability_question(
  p_clerk_user_id text,
  p_source text,
  p_source_id text
)
RETURNS TABLE (outcome text, reason text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_record_question$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_source text := btrim(coalesce(p_source, ''));
  v_source_id text := btrim(coalesce(p_source_id, ''));
  v_lock text;
  v_event_id uuid;
  v_goal uuid;
  v_sid text;
  v_body text;
  v_accepted timestamptz;
  v_status text;
  v_deleted timestamptz;
  v_goal_text text;
  v_raw_time text;
  v_stored_digest text;
  v_final_body text;
  v_decision_body text;
  v_mem public.v2_commitment_sms_thread_memory%ROWTYPE;
  v_inserted boolean := false;
BEGIN
  IF v_clerk = '' OR v_source = '' OR v_source_id = '' THEN
    RETURN QUERY SELECT 'invalid'::text, 'invalid_input'::text;
    RETURN;
  END IF;

  IF v_source NOT IN ('scheduled_send_event', 'inbound_coach_job') THEN
    RETURN QUERY SELECT 'invalid'::text, 'invalid_source'::text;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT
      CASE
        WHEN v_lock = 'account_deletion_blocked' THEN 'account_deletion_blocked'
        ELSE 'invalid'
      END::text,
      v_lock;
    RETURN;
  END IF;

  IF v_source = 'scheduled_send_event' THEN
    BEGIN
      v_event_id := v_source_id::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RETURN QUERY SELECT 'invalid'::text, 'invalid_source_id'::text;
        RETURN;
    END;

    SELECT
      btrim(coalesce(e.message_sid, '')),
      e.sms_body,
      e.metadata->>'final_body_sent',
      e.metadata->>'acceptance_recorded_at',
      e.metadata->>'question_goal_id',
      e.metadata->>'question_body_sha256',
      e.status
    INTO v_sid, v_body, v_final_body, v_raw_time, v_goal_text, v_stored_digest, v_status
    FROM public.sms_send_events e
    WHERE e.id = v_event_id
      AND e.clerk_user_id = v_clerk;

    IF NOT FOUND OR v_status IS DISTINCT FROM 'sent' OR v_sid = '' THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_acceptance'::text;
      RETURN;
    END IF;

    IF v_body IS NULL OR v_final_body IS NULL OR v_body IS DISTINCT FROM v_final_body OR length(v_body) = 0 THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'body_mismatch'::text;
      RETURN;
    END IF;

    IF v_stored_digest IS NULL OR btrim(v_stored_digest) = '' THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_body_digest'::text;
      RETURN;
    END IF;

    IF btrim(v_stored_digest) IS DISTINCT FROM encode(extensions.digest(convert_to(v_body, 'UTF8'), 'sha256'), 'hex') THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'body_digest_mismatch'::text;
      RETURN;
    END IF;
  ELSE
    SELECT
      btrim(coalesce(j.outbound_message_sid, '')),
      j.reply_body,
      j.sent_at,
      j.status,
      btrim(coalesce(j.accepted_coaching_decision #>> '{outbound_reply,body}', '')),
      btrim(coalesce(j.accepted_coaching_decision #>> '{outbound_reply,question_goal_id}', ''))
    INTO v_sid, v_body, v_accepted, v_status, v_decision_body, v_goal_text
    FROM public.sms_inbound_coach_jobs j
    WHERE j.message_sid = v_source_id
      AND j.clerk_user_id = v_clerk;

    IF NOT FOUND
       OR v_status IS DISTINCT FROM 'sent'
       OR v_sid = ''
       OR v_accepted IS NULL
       OR v_body IS NULL
       OR length(btrim(v_body)) = 0
       OR v_decision_body = ''
       OR btrim(v_body) IS DISTINCT FROM v_decision_body THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_acceptance'::text;
      RETURN;
    END IF;
  END IF;

  IF v_goal_text IS NULL OR btrim(v_goal_text) = '' THEN
    RETURN QUERY SELECT 'not_attributable'::text, 'missing_goal'::text;
    RETURN;
  END IF;

  BEGIN
    v_goal := btrim(v_goal_text)::uuid;
  EXCEPTION
    WHEN invalid_text_representation THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'malformed_goal'::text;
      RETURN;
  END;

  IF v_source = 'scheduled_send_event' THEN
    BEGIN
      v_accepted := v_raw_time::timestamptz;
    EXCEPTION
      WHEN invalid_datetime_format
        OR datetime_field_overflow
        OR invalid_text_representation
        OR invalid_time_zone_displacement_value THEN
        RETURN QUERY SELECT 'not_attributable'::text, 'malformed_acceptance_time'::text;
        RETURN;
    END;
    IF v_accepted IS NULL THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_acceptance_time'::text;
      RETURN;
    END IF;
  END IF;

  IF v_accepted IS NOT NULL AND NOT isfinite(v_accepted) THEN
    RETURN QUERY SELECT 'not_attributable'::text, 'malformed_acceptance_time'::text;
    RETURN;
  END IF;

  SELECT c.status, c.member_deleted_at
  INTO v_status, v_deleted
  FROM public.v2_commitment c
  WHERE c.id = v_goal
    AND c.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR v_deleted IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, 'goal_not_active'::text;
    RETURN;
  END IF;

  SELECT m.*
  INTO v_mem
  FROM public.v2_commitment_sms_thread_memory m
  WHERE m.commitment_id = v_goal
  FOR UPDATE;

  IF FOUND
     AND v_mem.clerk_user_id IS NOT DISTINCT FROM v_clerk
     AND btrim(coalesce(v_mem.open_question_source_message_sid, '')) = v_sid THEN
    RETURN QUERY SELECT 'already_recorded'::text, 'same_sid'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.v2_commitment_event e
    WHERE e.commitment_id = v_goal
      AND e.clerk_user_id = v_clerk
      AND e.source = 'v2_accomplishment'
      AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
      AND e.payload_json->>'attribution' = 'accountability_reply'
      AND btrim(coalesce(e.payload_json->>'question_source_message_sid', '')) = v_sid
  ) THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'accomplishment_closed'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.v2_commitment_event e
    WHERE e.commitment_id = v_goal
      AND e.clerk_user_id = v_clerk
      AND e.occurred_at >= v_accepted
      AND (
        e.event_type IN (
          'goal_paused',
          'goal_completed_by_member',
          'goal_soft_deleted',
          'goal_reactivated',
          'goal_replaced',
          'activated'
        )
        OR (
          e.event_type = 'goal_operation_unchanged'
          AND e.payload_json->>'operation' IN ('pause', 'complete', 'soft_delete')
        )
      )
  ) THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'goal_lifecycle'::text;
    RETURN;
  END IF;

  SELECT m.*
  INTO v_mem
  FROM public.v2_commitment_sms_thread_memory m
  WHERE m.commitment_id = v_goal
  FOR UPDATE;

  IF NOT FOUND THEN
    BEGIN
      INSERT INTO public.v2_commitment_sms_thread_memory (
        commitment_id,
        clerk_user_id,
        open_question_text,
        open_question_pending,
        open_question_asked_at,
        open_question_source_message_sid,
        open_question_expected_answer_type,
        open_question_answer_text,
        open_question_answered_at
      )
      VALUES (
        v_goal,
        v_clerk,
        v_body,
        true,
        v_accepted,
        v_sid,
        NULL,
        NULL,
        NULL
      );
      v_inserted := true;
    EXCEPTION
      WHEN unique_violation THEN
        SELECT m.*
        INTO v_mem
        FROM public.v2_commitment_sms_thread_memory m
        WHERE m.commitment_id = v_goal
        FOR UPDATE;
    END;
  END IF;

  IF v_inserted THEN
    RETURN QUERY SELECT 'recorded'::text, 'created'::text;
    RETURN;
  END IF;

  IF v_mem.commitment_id IS NULL THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'thread_unavailable'::text;
    RETURN;
  END IF;

  IF v_mem.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'thread_owner_mismatch'::text;
    RETURN;
  END IF;

  IF btrim(coalesce(v_mem.open_question_source_message_sid, '')) = v_sid THEN
    RETURN QUERY SELECT 'already_recorded'::text, 'same_sid'::text;
    RETURN;
  END IF;

  IF v_mem.open_question_pending IS TRUE AND v_mem.open_question_asked_at IS NULL THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'unknown_asked_at'::text;
    RETURN;
  END IF;

  IF v_mem.open_question_asked_at IS NOT NULL AND v_accepted <= v_mem.open_question_asked_at THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'not_newer'::text;
    RETURN;
  END IF;

  UPDATE public.v2_commitment_sms_thread_memory
  SET open_question_text = v_body,
      open_question_pending = true,
      open_question_asked_at = v_accepted,
      open_question_source_message_sid = v_sid,
      open_question_expected_answer_type = NULL,
      open_question_answer_text = NULL,
      open_question_answered_at = NULL,
      updated_at = clock_timestamp()
  WHERE commitment_id = v_goal
    AND clerk_user_id = v_clerk;

  RETURN QUERY SELECT 'recorded'::text, 'replaced'::text;
END;
$v2_record_question$;

COMMENT ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) IS
  'Records one open accountability question from persisted scheduled or reactive acceptance evidence. Same outbound SID keeps the original asked-at, pending flag, and answer. A newer SID replaces the question only when the goal is active and no accomplishment or lifecycle event blocks it. Does not lock the source send or job row.';

REVOKE ALL ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) FROM anon;
REVOKE ALL ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) TO service_role;

DO $v2_record_question_owner$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    ALTER FUNCTION public.v2_record_outbound_accountability_question(text, text, text) OWNER TO postgres;
  END IF;
END;
$v2_record_question_owner$;

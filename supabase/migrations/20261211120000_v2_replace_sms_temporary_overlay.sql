-- Candidate only. Not applied to production.
-- Replaces one live temporary overlay in the same transaction that checks
-- the owned SMS turn. A failure leaves the previous overlay in place.
-- Lock order matches v2_execute_goal_plan: deletion advisory, job, identity,
-- member goal advisory, then the goal row.
-- Execution time is clock_timestamp(). p_now is not authority.
-- temporary_authority on the accepted decision is the instruction.
-- A plan, a raw interpretation, and an older pending row are not.
-- A turn token alone is not.

CREATE OR REPLACE FUNCTION public.v2_sms_overlay_instruction_ok(
  p_decision jsonb,
  p_commitment_id uuid,
  p_text text,
  p_op text,
  p_pending jsonb,
  p_pending_kind text,
  p_pending_expires timestamptz,
  p_expires timestamptz,
  p_goal_updated_at timestamptz
) RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_text text := btrim(coalesce(p_text, ''));
  v_auth jsonb := p_decision->'temporary_authority';
  v_goal text;
  v_candidate text;
  v_expires timestamptz;
BEGIN
  IF v_text = '' OR p_commitment_id IS NULL OR p_op IS NULL THEN
    RETURN 'unauthorized';
  END IF;
  IF v_auth IS NULL OR jsonb_typeof(v_auth) IS DISTINCT FROM 'object' THEN
    RETURN 'unauthorized';
  END IF;
  IF coalesce(v_auth->>'operation', '') IS DISTINCT FROM p_op THEN
    RETURN 'unauthorized';
  END IF;
  v_goal := nullif(btrim(coalesce(v_auth->>'goal_id', '')), '');
  v_candidate := btrim(coalesce(v_auth->>'candidate', ''));
  IF v_goal IS DISTINCT FROM p_commitment_id::text OR v_candidate IS DISTINCT FROM v_text THEN
    RETURN 'unauthorized';
  END IF;
  IF p_op IN ('activate', 'replace', 'accept') THEN
    IF p_expires IS NULL OR nullif(btrim(coalesce(v_auth->>'expires_at', '')), '') IS NULL THEN
      RETURN 'unauthorized';
    END IF;
    BEGIN
      v_expires := (v_auth->>'expires_at')::timestamptz;
    EXCEPTION WHEN others THEN
      RETURN 'unauthorized';
    END;
    IF v_expires IS DISTINCT FROM p_expires OR v_expires <= clock_timestamp() THEN
      RETURN 'unauthorized';
    END IF;
  END IF;
  IF nullif(btrim(coalesce(v_auth->>'goal_updated_at', '')), '') IS NULL THEN
    RETURN 'unauthorized';
  END IF;
  BEGIN
    IF (v_auth->>'goal_updated_at')::timestamptz IS DISTINCT FROM p_goal_updated_at THEN
      RETURN 'unauthorized';
    END IF;
  EXCEPTION WHEN others THEN
    RETURN 'unauthorized';
  END;
  RETURN 'ok';
END;
$$;

DROP FUNCTION IF EXISTS public.v2_sms_overlay_instruction_ok(
  jsonb, uuid, text, text, jsonb, text, timestamptz
);
DROP FUNCTION IF EXISTS public.v2_sms_overlay_instruction_ok(
  jsonb, uuid, text, text, jsonb, text, timestamptz, timestamptz
);
REVOKE ALL ON FUNCTION public.v2_sms_overlay_instruction_ok(
  jsonb, uuid, text, text, jsonb, text, timestamptz, timestamptz, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_sms_overlay_instruction_ok(
  jsonb, uuid, text, text, jsonb, text, timestamptz, timestamptz, timestamptz
) TO service_role;

CREATE OR REPLACE FUNCTION public.v2_replace_sms_temporary_overlay(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_message_sid text,
  p_turn_token uuid,
  p_expected_updated_at timestamptz,
  p_candidate_text text,
  p_overlay_expires_at timestamptz,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE(result text, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_candidate text := btrim(coalesce(p_candidate_text, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_row public.v2_commitment%ROWTYPE;
  v_reason text;
  v_lock text;
  v_key text;
  v_at timestamptz;
  v_written timestamptz;
BEGIN
  IF v_clerk = '' OR v_sid = '' OR p_turn_token IS NULL OR p_commitment_id IS NULL
     OR p_expected_updated_at IS NULL OR v_candidate = '' OR p_overlay_expires_at IS NULL
     OR p_overlay_expires_at <= clock_timestamp() THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND
     OR v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_row
  FROM public.v2_commitment
  WHERE id = p_commitment_id
    AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.status IS DISTINCT FROM 'active' OR v_row.member_deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, v_row.updated_at;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, v_row.updated_at;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, v_row.updated_at;
    RETURN;
  END IF;
  IF public.v2_sms_overlay_instruction_ok(
    v_job.accepted_coaching_decision, p_commitment_id, v_candidate, 'replace',
    v_row.pending_resolution_payload, v_row.pending_resolution_kind, v_row.pending_resolution_expires_at,
    p_overlay_expires_at, p_expected_updated_at
  ) IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_key := 'v2_contract_overlay_replaced:' || p_commitment_id::text || ':' || v_sid || ':'
    || md5(v_candidate || '|' || p_overlay_expires_at::text);

  IF EXISTS (
    SELECT 1 FROM public.v2_commitment_event WHERE idempotency_key = v_key
  ) THEN
    IF btrim(coalesce(v_row.adaptive_ask_text, '')) = v_candidate
       AND v_row.adaptive_ask_expires_at IS NOT DISTINCT FROM p_overlay_expires_at THEN
      RETURN QUERY SELECT 'already_applied'::text, v_row.updated_at;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'stale_overlay'::text, v_row.updated_at;
    RETURN;
  END IF;

  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  IF btrim(coalesce(v_row.adaptive_ask_text, '')) = '' THEN
    RETURN QUERY SELECT 'overlay_missing'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_at := clock_timestamp();
  IF p_overlay_expires_at <= v_at THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;
  UPDATE public.v2_commitment AS goal
  SET adaptive_ask_text = v_candidate,
      adaptive_ask_active_from = v_at,
      adaptive_ask_expires_at = p_overlay_expires_at,
      adaptive_proposal_text = NULL,
      adaptive_proposal_created_at = NULL,
      adaptive_proposal_expires_at = NULL,
      updated_at = v_at
  WHERE goal.id = v_row.id
    AND goal.updated_at = p_expected_updated_at
    AND goal.status = 'active'
  RETURNING goal.updated_at INTO v_written;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  INSERT INTO public.v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    occurred_at,
    source,
    payload_json,
    idempotency_key
  ) VALUES (
    v_row.id,
    v_clerk,
    'contract_overlay_activated',
    v_written,
    'sms_v2_accountability',
    jsonb_build_object(
      'contract_kind', 'sol_temporary_overlay',
      'adaptive_ask_text', v_candidate,
      'adaptive_ask_expires_at', p_overlay_expires_at,
      'replaced_overlay_behavior_statement', v_row.adaptive_ask_text,
      'consent_inbound_message_sid', v_sid
    ),
    v_key
  );

  RETURN QUERY SELECT 'applied'::text, v_written;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_replace_sms_temporary_overlay(
  text, uuid, text, uuid, timestamptz, text, timestamptz, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_replace_sms_temporary_overlay(
  text, uuid, text, uuid, timestamptz, text, timestamptz, timestamptz
) TO service_role;

-- First activation of a temporary overlay for the current SMS instruction.
-- Does not accept an unrelated proposal. The candidate and expiry are the
-- instruction. A later retry does not revive an expired or replaced overlay.

CREATE OR REPLACE FUNCTION public.v2_activate_sms_temporary_overlay(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_message_sid text,
  p_turn_token uuid,
  p_expected_updated_at timestamptz,
  p_candidate_text text,
  p_overlay_expires_at timestamptz,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE(result text, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_candidate text := btrim(coalesce(p_candidate_text, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_row public.v2_commitment%ROWTYPE;
  v_reason text;
  v_lock text;
  v_key text;
  v_at timestamptz;
  v_written timestamptz;
BEGIN
  IF v_clerk = '' OR v_sid = '' OR p_turn_token IS NULL OR p_commitment_id IS NULL
     OR p_expected_updated_at IS NULL OR v_candidate = '' OR p_overlay_expires_at IS NULL
     OR p_overlay_expires_at <= clock_timestamp() THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND
     OR v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_row
  FROM public.v2_commitment
  WHERE id = p_commitment_id
    AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.status IS DISTINCT FROM 'active' OR v_row.member_deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, v_row.updated_at;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, v_row.updated_at;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, v_row.updated_at;
    RETURN;
  END IF;
  IF public.v2_sms_overlay_instruction_ok(
    v_job.accepted_coaching_decision, p_commitment_id, v_candidate, 'activate',
    v_row.pending_resolution_payload, v_row.pending_resolution_kind, v_row.pending_resolution_expires_at,
    p_overlay_expires_at, p_expected_updated_at
  ) IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_key := 'v2_contract_overlay_sms_activated:' || p_commitment_id::text || ':' || v_sid || ':'
    || md5(v_candidate || '|' || p_overlay_expires_at::text);

  IF EXISTS (SELECT 1 FROM public.v2_commitment_event WHERE idempotency_key = v_key) THEN
    IF btrim(coalesce(v_row.adaptive_ask_text, '')) = v_candidate
       AND v_row.adaptive_ask_expires_at IS NOT DISTINCT FROM p_overlay_expires_at
       AND v_row.adaptive_ask_expires_at > clock_timestamp() THEN
      RETURN QUERY SELECT 'already_applied'::text, v_row.updated_at;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'stale_overlay'::text, v_row.updated_at;
    RETURN;
  END IF;

  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF btrim(coalesce(v_row.adaptive_ask_text, '')) <> '' THEN
    RETURN QUERY SELECT 'overlay_present'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_at := clock_timestamp();
  IF p_overlay_expires_at <= v_at THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;
  UPDATE public.v2_commitment AS goal
  SET adaptive_ask_text = v_candidate,
      adaptive_ask_active_from = v_at,
      adaptive_ask_expires_at = p_overlay_expires_at,
      adaptive_proposal_text = NULL,
      adaptive_proposal_created_at = NULL,
      adaptive_proposal_expires_at = NULL,
      updated_at = v_at
  WHERE goal.id = v_row.id
    AND goal.updated_at = p_expected_updated_at
    AND goal.status = 'active'
    AND btrim(coalesce(goal.adaptive_ask_text, '')) = ''
  RETURNING goal.updated_at INTO v_written;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  INSERT INTO public.v2_commitment_event (
    commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
  ) VALUES (
    v_row.id, v_clerk, 'contract_overlay_activated', v_written, 'sms_v2_accountability',
    jsonb_build_object(
      'contract_kind', 'sol_temporary_overlay',
      'adaptive_ask_text', v_candidate,
      'adaptive_ask_expires_at', p_overlay_expires_at,
      'consent_inbound_message_sid', v_sid
    ),
    v_key
  );
  RETURN QUERY SELECT 'applied'::text, v_written;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_activate_sms_temporary_overlay(
  text, uuid, text, uuid, timestamptz, text, timestamptz, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_activate_sms_temporary_overlay(
  text, uuid, text, uuid, timestamptz, text, timestamptz, timestamptz
) TO service_role;

-- Withdraws one live overlay when its text still matches the instruction.
-- A newer adjustment is left in place. No new event type is introduced.

CREATE OR REPLACE FUNCTION public.v2_withdraw_sms_temporary_overlay(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_message_sid text,
  p_turn_token uuid,
  p_expected_updated_at timestamptz,
  p_expected_ask_text text,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE(result text, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_expected text := btrim(coalesce(p_expected_ask_text, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_row public.v2_commitment%ROWTYPE;
  v_reason text;
  v_lock text;
  v_at timestamptz;
  v_written timestamptz;
  v_count integer;
BEGIN
  IF v_clerk = '' OR v_sid = '' OR p_turn_token IS NULL OR p_commitment_id IS NULL
     OR p_expected_updated_at IS NULL OR v_expected = '' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND
     OR v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_row
  FROM public.v2_commitment
  WHERE id = p_commitment_id AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.status IS DISTINCT FROM 'active' OR v_row.member_deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, v_row.updated_at;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, v_row.updated_at;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, v_row.updated_at;
    RETURN;
  END IF;

  IF btrim(coalesce(v_row.adaptive_ask_text, '')) = '' THEN
    IF v_job.accepted_coaching_decision #>> '{overlay_execution,withdraw,message_sid}' = v_sid
       AND v_job.accepted_coaching_decision #>> '{overlay_execution,withdraw,commitment_id}' = p_commitment_id::text
       AND btrim(coalesce(v_job.accepted_coaching_decision #>> '{overlay_execution,withdraw,text}', '')) = v_expected THEN
      RETURN QUERY SELECT 'already_applied'::text, v_row.updated_at;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'state_matches'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF public.v2_sms_overlay_instruction_ok(
    v_job.accepted_coaching_decision, p_commitment_id, v_expected, 'withdraw',
    v_row.pending_resolution_payload, v_row.pending_resolution_kind, v_row.pending_resolution_expires_at,
    NULL, p_expected_updated_at
  ) IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF btrim(v_row.adaptive_ask_text) <> v_expected THEN
    RETURN QUERY SELECT 'stale_overlay'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_at := clock_timestamp();
  UPDATE public.v2_commitment AS goal
  SET adaptive_ask_text = NULL,
      adaptive_ask_active_from = NULL,
      adaptive_ask_expires_at = NULL,
      updated_at = v_at
  WHERE goal.id = v_row.id
    AND goal.updated_at = p_expected_updated_at
    AND btrim(coalesce(goal.adaptive_ask_text, '')) = v_expected
  RETURNING goal.updated_at INTO v_written;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  PERFORM set_config('summitt.decision_authority', 'overlay_receipt', true);
  UPDATE public.sms_inbound_coach_jobs
  SET accepted_coaching_decision = jsonb_set(
    jsonb_set(
      coalesce(accepted_coaching_decision, '{}'::jsonb),
      '{overlay_execution}',
      coalesce(accepted_coaching_decision->'overlay_execution', '{}'::jsonb) || jsonb_build_object(
        'withdraw', jsonb_build_object(
          'commitment_id', p_commitment_id,
          'text', v_expected,
          'message_sid', v_sid
        )
      ),
      true
    ),
    '{revision}',
    to_jsonb(coalesce((accepted_coaching_decision->>'revision')::int, 0) + 1),
    true
  )
  WHERE message_sid = v_sid;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('summitt.decision_authority', 'off', true);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'overlay_receipt_missing' USING ERRCODE = 'check_violation';
  END IF;

  RETURN QUERY SELECT 'applied'::text, v_written;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_withdraw_sms_temporary_overlay(
  text, uuid, text, uuid, timestamptz, text, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_withdraw_sms_temporary_overlay(
  text, uuid, text, uuid, timestamptz, text, timestamptz
) TO service_role;

-- Accepts one stored proposal into a blank overlay. The proposal text is the
-- instruction. A turn token alone cannot accept a different candidate.

CREATE OR REPLACE FUNCTION public.v2_accept_sms_overlay_proposal(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_message_sid text,
  p_turn_token uuid,
  p_expected_updated_at timestamptz,
  p_proposal_text text,
  p_overlay_expires_at timestamptz DEFAULT NULL
)
RETURNS TABLE(result text, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_proposal text := btrim(coalesce(p_proposal_text, ''));
  v_expires timestamptz;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_row public.v2_commitment%ROWTYPE;
  v_reason text;
  v_lock text;
  v_key text;
  v_now timestamptz := clock_timestamp();
  v_written timestamptz;
BEGIN
  IF v_clerk = '' OR v_sid = '' OR p_turn_token IS NULL OR p_commitment_id IS NULL
     OR p_expected_updated_at IS NULL OR v_proposal = '' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtext('sms_account_deletion_member'), hashtext(v_clerk));
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF NOT FOUND OR v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_row FROM public.v2_commitment
  WHERE id = p_commitment_id AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.status IS DISTINCT FROM 'active' OR v_row.member_deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, v_row.updated_at;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, v_row.updated_at;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, v_row.updated_at;
    RETURN;
  END IF;
  v_expires := p_overlay_expires_at;
  IF v_expires IS NULL THEN
    BEGIN
      SELECT (payload_json->>'adaptive_ask_expires_at')::timestamptz INTO v_expires
      FROM public.v2_commitment_event
      WHERE commitment_id = p_commitment_id
        AND clerk_user_id = v_clerk
        AND event_type = 'contract_overlay_activated'
        AND payload_json->>'consent_inbound_message_sid' = v_sid
        AND payload_json->>'adaptive_ask_text' = v_proposal
        AND idempotency_key LIKE 'v2_contract_overlay_sms_accepted:' || p_commitment_id::text || ':' || v_sid || ':%'
      ORDER BY occurred_at DESC
      LIMIT 1;
    EXCEPTION WHEN others THEN
      v_expires := NULL;
    END;
  END IF;
  IF v_expires IS NULL THEN
    BEGIN
      v_expires := nullif(
        btrim(coalesce(v_job.accepted_coaching_decision #>> '{temporary_authority,expires_at}', '')),
        ''
      )::timestamptz;
    EXCEPTION WHEN others THEN
      v_expires := NULL;
    END;
  END IF;

  IF public.v2_sms_overlay_instruction_ok(
    v_job.accepted_coaching_decision, p_commitment_id, v_proposal, 'accept',
    v_row.pending_resolution_payload, v_row.pending_resolution_kind, v_row.pending_resolution_expires_at,
    v_expires, p_expected_updated_at
  ) IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_key := 'v2_contract_overlay_sms_accepted:' || p_commitment_id::text || ':' || v_sid || ':'
    || md5(v_proposal || '|' || v_expires::text);

  IF EXISTS (SELECT 1 FROM public.v2_commitment_event WHERE idempotency_key = v_key) THEN
    IF btrim(coalesce(v_row.adaptive_ask_text, '')) = v_proposal
       AND v_row.adaptive_ask_expires_at IS NOT DISTINCT FROM v_expires
       AND v_row.adaptive_ask_expires_at > clock_timestamp() THEN
      RETURN QUERY SELECT 'already_applied'::text, v_row.updated_at;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'stale_overlay'::text, v_row.updated_at;
    RETURN;
  END IF;

  IF btrim(coalesce(v_row.adaptive_proposal_text, '')) <> v_proposal THEN
    RETURN QUERY SELECT 'state_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF v_row.adaptive_proposal_expires_at IS NULL
     OR v_row.adaptive_proposal_expires_at <= clock_timestamp() THEN
    RETURN QUERY SELECT 'expired'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF btrim(coalesce(v_row.adaptive_ask_text, '')) <> '' THEN
    RETURN QUERY SELECT 'overlay_present'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_now := clock_timestamp();
  IF v_expires <= v_now OR v_row.adaptive_proposal_expires_at IS NULL
     OR v_row.adaptive_proposal_expires_at <= v_now THEN
    RETURN QUERY SELECT 'expired'::text, v_row.updated_at;
    RETURN;
  END IF;
  UPDATE public.v2_commitment AS goal
  SET adaptive_ask_text = v_proposal,
      adaptive_ask_active_from = v_now,
      adaptive_ask_expires_at = v_expires,
      adaptive_proposal_text = NULL,
      adaptive_proposal_created_at = NULL,
      adaptive_proposal_expires_at = NULL,
      updated_at = v_now
  WHERE goal.id = v_row.id
    AND goal.updated_at = p_expected_updated_at
    AND btrim(coalesce(goal.adaptive_proposal_text, '')) = v_proposal
    AND btrim(coalesce(goal.adaptive_ask_text, '')) = ''
  RETURNING goal.updated_at INTO v_written;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  INSERT INTO public.v2_commitment_event (
    commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
  ) VALUES (
    v_row.id, v_clerk, 'contract_overlay_activated', v_written, 'sms_v2_accountability',
    jsonb_build_object(
      'contract_kind', 'sol_temporary_overlay',
      'adaptive_ask_text', v_proposal,
      'adaptive_ask_expires_at', v_expires,
      'consent_inbound_message_sid', v_sid
    ),
    v_key
  );
  RETURN QUERY SELECT 'applied'::text, v_written;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_accept_sms_overlay_proposal(
  text, uuid, text, uuid, timestamptz, text, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_accept_sms_overlay_proposal(
  text, uuid, text, uuid, timestamptz, text, timestamptz
) TO service_role;

-- Declines one matching proposal. Does not clear a live overlay.

CREATE OR REPLACE FUNCTION public.v2_decline_sms_overlay_proposal(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_message_sid text,
  p_turn_token uuid,
  p_expected_updated_at timestamptz,
  p_proposal_text text
)
RETURNS TABLE(result text, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_proposal text := btrim(coalesce(p_proposal_text, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_row public.v2_commitment%ROWTYPE;
  v_reason text;
  v_lock text;
  v_key text;
  v_now timestamptz := clock_timestamp();
  v_written timestamptz;
BEGIN
  IF v_clerk = '' OR v_sid = '' OR p_turn_token IS NULL OR p_commitment_id IS NULL
     OR p_expected_updated_at IS NULL OR v_proposal = '' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtext('sms_account_deletion_member'), hashtext(v_clerk));
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF NOT FOUND OR v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_row FROM public.v2_commitment
  WHERE id = p_commitment_id AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.status IS DISTINCT FROM 'active' OR v_row.member_deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, v_row.updated_at;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, v_row.updated_at;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, v_row.updated_at;
    RETURN;
  END IF;
  IF public.v2_sms_overlay_instruction_ok(
    v_job.accepted_coaching_decision, p_commitment_id, v_proposal, 'decline',
    v_row.pending_resolution_payload, v_row.pending_resolution_kind, v_row.pending_resolution_expires_at,
    NULL, p_expected_updated_at
  ) IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_key := 'v2_contract_overlay_sms_declined:' || p_commitment_id::text || ':' || v_sid || ':'
    || md5(v_proposal);

  IF btrim(coalesce(v_row.adaptive_proposal_text, '')) = '' THEN
    IF EXISTS (SELECT 1 FROM public.v2_commitment_event WHERE idempotency_key = v_key) THEN
      RETURN QUERY SELECT 'already_applied'::text, v_row.updated_at;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'state_matches'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF btrim(v_row.adaptive_proposal_text) <> v_proposal THEN
    RETURN QUERY SELECT 'state_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.v2_commitment_event WHERE idempotency_key = v_key) THEN
    RETURN QUERY SELECT 'already_applied'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_now := clock_timestamp();
  UPDATE public.v2_commitment AS goal
  SET adaptive_proposal_text = NULL,
      adaptive_proposal_created_at = NULL,
      adaptive_proposal_expires_at = NULL,
      updated_at = v_now
  WHERE goal.id = v_row.id
    AND goal.updated_at = p_expected_updated_at
    AND btrim(coalesce(goal.adaptive_proposal_text, '')) = v_proposal
  RETURNING goal.updated_at INTO v_written;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  INSERT INTO public.v2_commitment_event (
    commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
  ) VALUES (
    v_row.id, v_clerk, 'contract_overlay_declined', v_written, 'sms_v2_accountability',
    jsonb_build_object(
      'contract_kind', 'sol_temporary_overlay',
      'proposal_text', v_proposal,
      'consent_inbound_message_sid', v_sid
    ),
    v_key
  );
  RETURN QUERY SELECT 'applied'::text, v_written;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_decline_sms_overlay_proposal(
  text, uuid, text, uuid, timestamptz, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_decline_sms_overlay_proposal(
  text, uuid, text, uuid, timestamptz, text
) TO service_role;

-- Reserves one proposal. Does not change the saved goal or a live overlay.
-- The supplied text is the proposal being stored. It cannot activate the ask.

CREATE OR REPLACE FUNCTION public.v2_reserve_sms_overlay_proposal(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_message_sid text,
  p_turn_token uuid,
  p_expected_updated_at timestamptz,
  p_proposal_text text
)
RETURNS TABLE(result text, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_proposal text := btrim(coalesce(p_proposal_text, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_row public.v2_commitment%ROWTYPE;
  v_reason text;
  v_lock text;
  v_key text;
  v_now timestamptz := clock_timestamp();
  v_written timestamptz;
  v_expires timestamptz := clock_timestamp() + interval '48 hours';
BEGIN
  IF v_clerk = '' OR v_sid = '' OR p_turn_token IS NULL OR p_commitment_id IS NULL
     OR p_expected_updated_at IS NULL OR v_proposal = '' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtext('sms_account_deletion_member'), hashtext(v_clerk));
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF NOT FOUND OR v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_row FROM public.v2_commitment
  WHERE id = p_commitment_id AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.status IS DISTINCT FROM 'active' OR v_row.member_deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, v_row.updated_at;
    RETURN;
  END IF;

  SELECT * INTO v_job FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN QUERY SELECT 'turn_lost'::text, v_row.updated_at;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT v_reason, v_row.updated_at;
    RETURN;
  END IF;
  IF public.v2_sms_overlay_instruction_ok(
    v_job.accepted_coaching_decision, p_commitment_id, v_proposal, 'reserve',
    v_row.pending_resolution_payload, v_row.pending_resolution_kind, v_row.pending_resolution_expires_at,
    NULL, p_expected_updated_at
  ) IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'unauthorized'::text, v_row.updated_at;
    RETURN;
  END IF;

  IF btrim(coalesce(v_row.adaptive_ask_text, '')) <> ''
     AND v_row.adaptive_ask_expires_at IS NOT NULL
     AND v_row.adaptive_ask_expires_at > v_now THEN
    RETURN QUERY SELECT 'overlay_present'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF btrim(coalesce(v_row.adaptive_proposal_text, '')) = v_proposal THEN
    IF EXISTS (
      SELECT 1 FROM public.v2_commitment_event
      WHERE idempotency_key = 'v2_contract_overlay_sms_reserved:' || p_commitment_id::text
        || ':' || v_sid || ':' || md5(v_proposal)
    ) THEN
      RETURN QUERY SELECT 'already_applied'::text, v_row.updated_at;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'state_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF btrim(coalesce(v_row.adaptive_proposal_text, '')) <> '' THEN
    RETURN QUERY SELECT 'state_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;
  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  v_now := clock_timestamp();
  v_expires := v_now + interval '48 hours';
  v_key := 'v2_contract_overlay_sms_reserved:' || p_commitment_id::text || ':' || v_sid || ':'
    || md5(v_proposal);

  UPDATE public.v2_commitment AS goal
  SET adaptive_proposal_text = v_proposal,
      adaptive_proposal_created_at = v_now,
      adaptive_proposal_expires_at = v_expires,
      updated_at = v_now
  WHERE goal.id = v_row.id
    AND goal.updated_at = p_expected_updated_at
    AND goal.clerk_user_id = v_clerk
    AND btrim(coalesce(goal.adaptive_proposal_text, '')) = ''
    AND btrim(coalesce(goal.behavior_statement, '')) = btrim(coalesce(v_row.behavior_statement, ''))
  RETURNING goal.updated_at INTO v_written;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'revision_conflict'::text, v_row.updated_at;
    RETURN;
  END IF;

  INSERT INTO public.v2_commitment_event (
    commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
  ) VALUES (
    v_row.id, v_clerk, 'contract_overlay_proposed', v_now, 'sms_v2_accountability',
    jsonb_build_object(
      'contract_kind', 'shrink_ask',
      'proposal_text', v_proposal,
      'proposal_expires_at', v_expires,
      'consent_inbound_message_sid', v_sid
    ),
    v_key
  );
  RETURN QUERY SELECT 'applied'::text, v_written;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_reserve_sms_overlay_proposal(
  text, uuid, text, uuid, timestamptz, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_reserve_sms_overlay_proposal(
  text, uuid, text, uuid, timestamptz, text
) TO service_role;

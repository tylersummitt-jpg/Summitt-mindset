-- Overarching objective on the existing goal row.
-- Null posture means unknown. No backfill. Account purge already deletes v2_commitment,
-- so these columns leave with the row. Soft delete keeps the row and the objective.
-- This does not add a goal, a Goal Win, or an event type.

ALTER TABLE public.v2_commitment
  ADD COLUMN IF NOT EXISTS overarching_objective text,
  ADD COLUMN IF NOT EXISTS objective_posture text;

COMMENT ON COLUMN public.v2_commitment.overarching_objective IS
  'Current larger aim of this same goal. Null when unknown, absent, declined, or deferred. Kept when established or achieved.';

COMMENT ON COLUMN public.v2_commitment.objective_posture IS
  'null unknown; established; none; declined; deferred; achieved. Deferred is written only after a provider accepts the objective question.';

ALTER TABLE public.v2_commitment
  DROP CONSTRAINT IF EXISTS v2_commitment_objective_pair_chk;

ALTER TABLE public.v2_commitment
  ADD CONSTRAINT v2_commitment_objective_pair_chk CHECK (
    (
      (
        objective_posture IS NULL
        AND overarching_objective IS NULL
      )
      OR (
        objective_posture IN ('none', 'declined', 'deferred')
        AND overarching_objective IS NULL
      )
      OR (
        objective_posture IN ('established', 'achieved')
        AND overarching_objective IS NOT NULL
        AND char_length(btrim(overarching_objective)) >= 2
      )
    ) IS TRUE
  );

-- Member correction of the objective. Does not change the supporting action, status, or wins.
-- A matching objective is a replay even when updated_at has moved.
-- A different objective with a different updated_at is stale and is not written.

CREATE OR REPLACE FUNCTION public.v2_apply_goal_objective(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_posture text,
  p_objective_text text,
  p_expected_updated_at timestamptz,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL
)
RETURNS TABLE (outcome text, current_updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_apply_goal_objective$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_posture text := nullif(lower(trim(coalesce(p_posture, ''))), '');
  v_text text := nullif(regexp_replace(trim(coalesce(p_objective_text, '')), '\s+', ' ', 'g'), '');
  v_lock text;
  v_row public.v2_commitment%ROWTYPE;
  v_new timestamptz;
BEGIN
  IF v_clerk = '' OR p_commitment_id IS NULL OR p_expected_updated_at IS NULL THEN
    outcome := 'invalid_input';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_posture IS NULL OR v_posture NOT IN ('established', 'none', 'declined', 'deferred', 'achieved') THEN
    outcome := 'invalid_input';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_posture IN ('established', 'achieved') THEN
    IF v_text IS NULL OR char_length(v_text) < 2 OR char_length(v_text) > 500 THEN
      outcome := 'invalid_input';
      current_updated_at := NULL;
      RETURN NEXT;
      RETURN;
    END IF;
  ELSE
    v_text := NULL;
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240) THEN
    outcome := 'turn_lost';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    outcome := 'account_deletion_blocked';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_lock <> 'ok' THEN
    outcome := 'invalid_input';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO v_row
  FROM public.v2_commitment
  WHERE id = p_commitment_id
    AND clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    outcome := 'not_found';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.member_deleted_at IS NOT NULL THEN
    outcome := 'conflict_deleted';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.status NOT IN ('active', 'paused', 'completed') THEN
    outcome := 'conflict_status';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.objective_posture IS NOT DISTINCT FROM v_posture
     AND v_row.overarching_objective IS NOT DISTINCT FROM v_text THEN
    outcome := 'replayed';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    outcome := 'stale';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE public.v2_commitment
  SET overarching_objective = v_text,
      objective_posture = v_posture,
      updated_at = clock_timestamp()
  WHERE id = p_commitment_id
    AND clerk_user_id = v_clerk
    AND updated_at IS NOT DISTINCT FROM p_expected_updated_at
  RETURNING updated_at INTO v_new;

  IF v_new IS NULL THEN
    outcome := 'stale';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  outcome := 'applied';
  current_updated_at := v_new;
  RETURN NEXT;
END;
$v2_apply_goal_objective$;

REVOKE ALL ON FUNCTION public.v2_apply_goal_objective(text, uuid, text, text, timestamptz, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_goal_objective(text, uuid, text, text, timestamptz, text, uuid)
  TO service_role;

-- Provider acceptance of an objective question. Does not bump updated_at, so an
-- answer already in flight can still land. Never overwrites a posture the member set.
-- A second call is unchanged.

CREATE OR REPLACE FUNCTION public.v2_note_accepted_objective_question(
  p_clerk_user_id text,
  p_commitment_id uuid
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_note_objective_question$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_lock text;
  v_count integer := 0;
BEGIN
  IF v_clerk = '' OR p_commitment_id IS NULL THEN
    RETURN 'invalid_input';
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN 'account_deletion_blocked';
  END IF;
  IF v_lock <> 'ok' THEN
    RETURN 'invalid_input';
  END IF;

  UPDATE public.v2_commitment
  SET objective_posture = 'deferred',
      overarching_objective = NULL
  WHERE id = p_commitment_id
    AND clerk_user_id = v_clerk
    AND member_deleted_at IS NULL
    AND status IN ('active', 'paused', 'completed')
    AND objective_posture IS NULL
    AND overarching_objective IS NULL;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RETURN 'unchanged';
  END IF;
  RETURN 'noted';
END;
$v2_note_objective_question$;

REVOKE ALL ON FUNCTION public.v2_note_accepted_objective_question(text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_note_accepted_objective_question(text, uuid)
  TO service_role;

-- Same acceptance function. An objective question id is honored only in this
-- accepted-send update. A bad id cannot roll back the send.

CREATE OR REPLACE FUNCTION public.tto_finalize_scheduled_daily_acceptance(
  p_event_id uuid,
  p_reservation_owner_id uuid,
  p_message_sid text,
  p_body text,
  p_clerk_user_id text DEFAULT NULL,
  p_lifetime_evidence jsonb DEFAULT NULL
)
RETURNS TABLE (outcome text, reason text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $tto_finalize_objective$
DECLARE
  v_row public.sms_send_events%ROWTYPE;
  v_clerk text;
  v_evidence jsonb := '{}'::jsonb;
  v_goal text;
BEGIN
  IF p_message_sid IS NULL OR btrim(p_message_sid) = '' THEN
    RETURN QUERY SELECT 'refused'::text, 'missing_sid'::text;
    RETURN;
  END IF;
  v_clerk := nullif(btrim(coalesce(p_clerk_user_id, '')), '');
  IF v_clerk IS NULL THEN
    SELECT clerk_user_id INTO v_clerk
    FROM public.sms_send_events
    WHERE id = p_event_id;
  END IF;
  IF v_clerk IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(
      hashtext('sms_account_deletion_member'),
      hashtext(v_clerk)
    );
    IF public.sms_account_deletion_member_blocked(v_clerk) THEN
      RETURN QUERY SELECT 'lost'::text, 'account_deletion'::text;
      RETURN;
    END IF;
  END IF;
  IF p_clerk_user_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext(p_clerk_user_id), hashtext('scheduled-daily-member'));
  END IF;
  SELECT * INTO v_row FROM public.sms_send_events WHERE id = p_event_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RETURN QUERY SELECT 'lost'::text, 'missing'::text;
    RETURN;
  END IF;
  IF v_row.metadata->>'reservation_owner_id' IS DISTINCT FROM p_reservation_owner_id::text THEN
    RETURN QUERY SELECT 'lost'::text, 'other_owner'::text;
    RETURN;
  END IF;
  IF coalesce(v_row.metadata->>'twilio_send_attempted', '') IS DISTINCT FROM 'true' THEN
    RETURN QUERY SELECT 'lost'::text, 'attempt_not_marked'::text;
    RETURN;
  END IF;
  IF v_row.message_sid IS NOT NULL AND v_row.message_sid IS DISTINCT FROM p_message_sid THEN
    RETURN QUERY SELECT 'blocked'::text, 'different_sid'::text;
    RETURN;
  END IF;
  IF p_lifetime_evidence IS NOT NULL AND jsonb_typeof(p_lifetime_evidence) = 'object' THEN
    IF p_lifetime_evidence ? 'lifetime_evidence_association' THEN
      v_evidence := v_evidence || jsonb_build_object(
        'lifetime_evidence_association',
        p_lifetime_evidence->'lifetime_evidence_association'
      );
    END IF;
    IF p_lifetime_evidence ? 'lifetime_evidence_ids'
       AND jsonb_typeof(p_lifetime_evidence->'lifetime_evidence_ids') = 'array' THEN
      v_evidence := v_evidence || jsonb_build_object(
        'lifetime_evidence_ids',
        p_lifetime_evidence->'lifetime_evidence_ids'
      );
    END IF;
  END IF;
  UPDATE public.sms_send_events
  SET status = 'sent',
      message_sid = p_message_sid,
      sms_body = p_body,
      metadata = v_row.metadata || v_evidence || jsonb_build_object(
        'twilio_send_attempted', true,
        'note', 'scheduled_daily_sent',
        'sent_at', to_jsonb(clock_timestamp()),
        'final_body_sent', p_body
      )
  WHERE id = p_event_id
    AND metadata->>'reservation_owner_id' = p_reservation_owner_id::text;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'lost'::text, 'not_finalized'::text;
    RETURN;
  END IF;
  IF v_clerk IS NOT NULL
     AND p_lifetime_evidence IS NOT NULL
     AND jsonb_typeof(p_lifetime_evidence) = 'object'
     AND p_lifetime_evidence ? 'objective_inquiry_goal_id' THEN
    v_goal := nullif(btrim(coalesce(p_lifetime_evidence->>'objective_inquiry_goal_id', '')), '');
    IF v_goal IS NOT NULL THEN
      BEGIN
        PERFORM public.v2_note_accepted_objective_question(v_clerk, v_goal::uuid);
      EXCEPTION WHEN invalid_text_representation OR check_violation THEN
        NULL;
      END;
    END IF;
  END IF;
  RETURN QUERY SELECT 'sent'::text, 'accepted'::text;
END;
$tto_finalize_objective$;

REVOKE ALL ON FUNCTION public.tto_finalize_scheduled_daily_acceptance(uuid, uuid, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tto_finalize_scheduled_daily_acceptance(uuid, uuid, text, text, text, jsonb)
  TO service_role;

-- First-setup acceptance and guarded goal activation. No production caller yet.
-- Depends on the Goal and Identity/Review migrations. Keep acceptance and
-- activation in separate transactions. Neither result means verified setup.
-- Do not connect or apply independently. Pending coaching holds, live server
-- authorization, deletion coordination and final verification are required.

-- The receipt and its service read grant are defined in 20261218120000.
-- This grant also meets the update privilege requirement of FOR UPDATE.
GRANT UPDATE (verified_at, last_recovery_outcome, last_recovery_at)
  ON TABLE public.sob_onboarding_finish_acceptance TO service_role;

-- Snapshot only. A later consent change must be evaluated from current evidence.
-- Do not let the caller insert a verification marker or supply accepted_at.
GRANT INSERT (
  clerk_user_id, operation_id, operation_version, identity_version_id,
  identity_updated_at, commitment_id, review_acknowledged_at, review_binding,
  phone_e164, accepted_sms_eligible_after, timezone, sms_time_preference,
  sms_disclosure_accepted, disclosure_shown_at
) ON TABLE public.sob_onboarding_finish_acceptance TO service_role;

-- Shared locked decision. No writes. All callers first take the member lock.
-- ready = eligible fresh proposal. matched = proven prior activation.
CREATE FUNCTION public.sob_finish_setup_precheck(
  p_clerk_user_id text,
  p_identity_version_id uuid,
  p_identity_updated_at timestamptz,
  p_commitment_id uuid,
  p_review_acknowledged_at timestamptz,
  p_review_binding text
)
RETURNS TABLE (
  result text,
  commitment_id uuid,
  season_id uuid,
  replayed boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $sob_finish_setup_precheck$
#variable_conflict use_column
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''), v_ws);
  v_profile public.user_profiles%ROWTYPE;
  v_identity public.user_identity_version%ROWTYPE;
  v_commitment public.v2_commitment%ROWTYPE;
  v_intake public.v2_commitment_intake%ROWTYPE;
  v_coherence public.goal_coherence_log%ROWTYPE;
  v_locked_anchor text;
  v_profile_anchor text;
  v_binding text;
  v_active_count integer;
  v_proposed_count integer;
  v_event_count integer;
  v_created_count integer;
  v_activated_count integer;
  v_season_count integer;
  v_active_season_count integer;
  v_replay_commitment_id uuid;
  v_replay_season_id uuid;
  v_season_id uuid;
  v_season_commitment_id uuid;
  v_season_clerk text;
  v_season_identity uuid;
BEGIN
  IF v_clerk = '' OR p_identity_version_id IS NULL OR p_identity_updated_at IS NULL
     OR p_commitment_id IS NULL OR p_review_acknowledged_at IS NULL
     OR p_review_binding IS NULL OR p_review_binding !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_profile
  FROM public.user_profiles AS up
  WHERE up.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_profile.active_identity_version_id IS NULL
     OR v_profile.active_identity_version_id IS DISTINCT FROM p_identity_version_id THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_identity
  FROM public.user_identity_version AS uiv
  WHERE uiv.id = v_profile.active_identity_version_id
    AND uiv.clerk_user_id = v_clerk
    AND uiv.is_active = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  v_locked_anchor := btrim(regexp_replace(coalesce(v_identity.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_profile_anchor := btrim(regexp_replace(coalesce(v_profile.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'));
  IF v_locked_anchor = '' OR v_profile_anchor = '' THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_profile_anchor IS DISTINCT FROM v_locked_anchor THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_identity.id IS DISTINCT FROM p_identity_version_id
     OR v_identity.updated_at IS DISTINCT FROM p_identity_updated_at THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
  ORDER BY c.id
  FOR UPDATE;

  SELECT *
  INTO v_commitment
  FROM public.v2_commitment AS c
  WHERE c.id = p_commitment_id
    AND c.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_commitment'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_intake
  FROM public.v2_commitment_intake AS i
  WHERE i.commitment_id = p_commitment_id
    AND i.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_coherence
  FROM public.goal_coherence_log AS g
  WHERE g.commitment_id = p_commitment_id
    AND g.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND
     OR v_coherence.identity_version_id IS DISTINCT FROM p_identity_version_id
     OR v_intake.identity_version_id IS DISTINCT FROM p_identity_version_id
     OR v_intake.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_coherence.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_intake.review_acknowledged_at IS NULL
     OR v_intake.review_binding IS NULL
     OR v_intake.review_acknowledged_at IS DISTINCT FROM p_review_acknowledged_at
     OR v_intake.review_binding IS DISTINCT FROM p_review_binding
     OR v_intake.use_mine_anyway IS NULL THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  v_binding := public.sob_onboarding_review_binding(
    v_clerk,
    v_identity.id,
    v_locked_anchor,
    v_commitment.id,
    v_commitment.title,
    v_commitment.behavior_statement,
    v_intake.selected_area_id,
    v_intake.selected_template_id,
    v_intake.intake_origin,
    v_intake.use_mine_anyway
  );

  IF v_binding IS NULL
     OR v_binding IS DISTINCT FROM v_intake.review_binding
     OR v_binding IS DISTINCT FROM p_review_binding THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  -- A fresh success must be the pair the canonical retry would select.
  SELECT e.commitment_id, uas.id
  INTO v_replay_commitment_id, v_replay_season_id
  FROM public.v2_commitment_event AS e
  INNER JOIN public.user_accountability_season AS uas
    ON uas.commitment_id = e.commitment_id
   AND uas.clerk_user_id = e.clerk_user_id
  INNER JOIN public.v2_commitment AS c
    ON c.id = e.commitment_id
   AND c.clerk_user_id = e.clerk_user_id
  WHERE e.clerk_user_id = v_clerk
    AND e.event_type = 'activated'
    AND e.source = 'onboarding_v2'
    AND e.idempotency_key = 'onboarding_activated:' || e.commitment_id::text
  ORDER BY e.occurred_at ASC, e.id ASC
  LIMIT 1;

  IF v_profile.identity_intake_completed_at IS NULL AND v_replay_commitment_id IS NOT NULL THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_profile.identity_intake_completed_at IS NOT NULL THEN
    IF v_replay_commitment_id IS NULL
       OR v_replay_season_id IS NULL
       OR v_replay_commitment_id IS DISTINCT FROM p_commitment_id
       OR v_commitment.id IS DISTINCT FROM p_commitment_id
       OR v_commitment.clerk_user_id IS DISTINCT FROM v_clerk
       OR v_commitment.status IS DISTINCT FROM 'active'
       OR v_commitment.member_deleted_at IS NOT NULL
       OR v_commitment.ended_at IS NOT NULL THEN
      RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;

    SELECT count(*)::integer
    INTO v_activated_count
    FROM public.v2_commitment_event AS e
    WHERE e.clerk_user_id = v_clerk
      AND e.commitment_id = p_commitment_id
      AND e.event_type = 'activated'
      AND e.source = 'onboarding_v2'
      AND e.idempotency_key = 'onboarding_activated:' || p_commitment_id::text;

    SELECT uas.id, uas.commitment_id, uas.clerk_user_id, uas.identity_version_id
    INTO v_season_id, v_season_commitment_id, v_season_clerk, v_season_identity
    FROM public.user_accountability_season AS uas
    WHERE uas.commitment_id = p_commitment_id
      AND uas.clerk_user_id = v_clerk
      AND uas.status = 'active'
      AND uas.ended_at IS NULL
    FOR UPDATE;

    SELECT count(*)::integer
    INTO v_season_count
    FROM public.user_accountability_season AS uas
    WHERE uas.commitment_id = p_commitment_id;

    IF v_activated_count IS DISTINCT FROM 1
       OR v_season_count IS DISTINCT FROM 1
       OR v_season_id IS NULL
       OR v_season_id IS DISTINCT FROM v_replay_season_id
       OR v_season_commitment_id IS DISTINCT FROM p_commitment_id
       OR v_season_clerk IS DISTINCT FROM v_clerk
       OR v_season_identity IS DISTINCT FROM p_identity_version_id THEN
      RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;

    IF public.sms_account_deletion_member_blocked(v_clerk) THEN
      RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;

    RETURN QUERY SELECT 'matched'::text, p_commitment_id, v_season_id, true;
    RETURN;
  END IF;

  SELECT count(*)::integer
  INTO v_active_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  IF v_active_count > 0 THEN
    RETURN QUERY SELECT 'active_goal'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT count(*)::integer
  INTO v_proposed_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'proposed'
    AND c.member_deleted_at IS NULL;

  IF v_proposed_count IS DISTINCT FROM 1
     OR v_commitment.id IS DISTINCT FROM p_commitment_id
     OR v_commitment.status IS DISTINCT FROM 'proposed'
     OR v_commitment.member_deleted_at IS NOT NULL
     OR v_commitment.source IS DISTINCT FROM 'onboarding_v2'
     OR v_commitment.commitment_type IS DISTINCT FROM 'accountability'
     OR v_commitment.cadence_kind IS DISTINCT FROM 'daily'
     OR v_commitment.ended_at IS NOT NULL
     OR v_commitment.supersedes_commitment_id IS NOT NULL
     OR v_commitment.evolution_kind IS NOT NULL
     OR v_commitment.evolution_reason_code IS NOT NULL
     OR v_commitment.evolution_notes IS NOT NULL
     OR v_commitment.pending_resolution_kind IS NOT NULL
     OR v_commitment.refresh_session IS NOT NULL
     OR v_commitment.adaptive_ask_text IS NOT NULL
     OR v_commitment.adaptive_proposal_text IS NOT NULL
     OR v_commitment.blocker_capture_expires_at IS NOT NULL
     OR v_commitment.overarching_objective IS NOT NULL
     OR v_commitment.objective_posture IS NOT NULL
     OR v_commitment.accountability_phase IS DISTINCT FROM 'active_accountability' THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT count(*)::integer
  INTO v_event_count
  FROM public.v2_commitment_event AS e
  WHERE e.commitment_id = v_commitment.id;

  SELECT count(*)::integer
  INTO v_created_count
  FROM public.v2_commitment_event AS e
  WHERE e.commitment_id = v_commitment.id
    AND e.clerk_user_id = v_clerk
    AND e.event_type = 'created'
    AND e.source = 'onboarding_v2'
    AND e.idempotency_key = 'onboarding_commitment_created:' || v_commitment.id::text;

  IF v_event_count IS DISTINCT FROM 1 OR v_created_count IS DISTINCT FROM 1 THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.v2_commitment_event AS e
    WHERE e.commitment_id = v_commitment.id
      AND e.event_type = 'activated'
  ) OR EXISTS (
    SELECT 1
    FROM public.user_accountability_season AS s
    WHERE s.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_win AS w
    WHERE w.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_commitment_coaching_memory AS m
    WHERE m.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_commitment_sms_thread_memory AS t
    WHERE t.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_victory_pat_read_snapshot AS r
    WHERE r.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_victory_pat_principles_snapshot AS p
    WHERE p.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_victory_season_summary_snapshot AS vs
    WHERE vs.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_refresh_outbound_intent_snapshot AS ro
    WHERE ro.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_check_sent_outbound_intent_snapshot AS cs
    WHERE cs.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_commitment_evolution_recommendation AS er
    WHERE er.commitment_id = v_commitment.id
  ) OR EXISTS (
    SELECT 1
    FROM public.v2_commitment AS other
    WHERE other.supersedes_commitment_id = v_commitment.id
  ) THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT count(*)::integer
  INTO v_active_season_count
  FROM public.user_accountability_season AS s
  WHERE s.clerk_user_id = v_clerk
    AND s.status = 'active';

  IF v_active_season_count > 0 THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'ready'::text, p_commitment_id, NULL::uuid, false;
END;
$sob_finish_setup_precheck$;

REVOKE ALL ON FUNCTION public.sob_finish_setup_precheck(
  text, uuid, timestamptz, uuid, timestamptz, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sob_finish_setup_precheck(
  text, uuid, timestamptz, uuid, timestamptz, text
) TO service_role;

CREATE FUNCTION public.sob_finish_setup_activate(
  p_clerk_user_id text,
  p_operation_id uuid
)
RETURNS TABLE (
  result text,
  commitment_id uuid,
  season_id uuid,
  replayed boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $sob_finish_setup_activate$
#variable_conflict use_column
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''), v_ws);
  v_lock text;
  v_accept public.sob_onboarding_finish_acceptance%ROWTYPE;
  v_existing_operation uuid;
  v_profile public.user_profiles%ROWTYPE;
  v_identity public.user_identity_version%ROWTYPE;
  v_commitment public.v2_commitment%ROWTYPE;
  v_intake public.v2_commitment_intake%ROWTYPE;
  v_locked_anchor text;
  v_binding text;
  v_activated_count integer;
  v_season_count integer;
  v_inner_count integer := 0;
  v_inner_result text;
  v_inner_commitment_id uuid;
  v_inner_season_id uuid;
  v_inner_was_activated boolean;
  v_inner_event_inserted boolean;
  v_inner_prior_archived integer;
  v_season_id uuid;
  v_season_commitment_id uuid;
  v_season_clerk text;
  v_season_identity uuid;
  v_check record;
  v_phone text;
  v_sms public.sms_identities%ROWTYPE;
  v_aud public.sms_audience%ROWTYPE;
  v_sms_count integer;
  v_aud_count integer;
  v_has_aud boolean;
  v_boundary jsonb;
  v_kind text;
  v_after timestamptz;
  v_enabled boolean;
BEGIN
  IF v_clerk = '' OR p_operation_id IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'error'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_accept
  FROM public.sob_onboarding_finish_acceptance AS a
  WHERE a.clerk_user_id = v_clerk
    AND a.operation_id = p_operation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT a.operation_id
    INTO v_existing_operation
    FROM public.sob_onboarding_finish_acceptance AS a
    WHERE a.clerk_user_id = v_clerk
    FOR UPDATE;

    IF FOUND AND v_existing_operation IS DISTINCT FROM p_operation_id THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;

    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_accept.verified_at IS NOT NULL THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_accept.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_accept.operation_id IS DISTINCT FROM p_operation_id
     OR v_accept.operation_version IS DISTINCT FROM 'sob-finish-v1'
     OR v_accept.accepted_at IS NULL
     OR v_accept.identity_version_id IS NULL
     OR v_accept.identity_updated_at IS NULL
     OR v_accept.commitment_id IS NULL
     OR v_accept.review_acknowledged_at IS NULL
     OR v_accept.review_binding IS NULL
     OR v_accept.review_binding !~ '^[0-9a-f]{64}$'
     OR v_accept.phone_e164 IS NULL
     OR v_accept.phone_e164 !~ '^\+[0-9]{11,15}$'
     OR v_accept.timezone IS NULL
     OR btrim(v_accept.timezone) = ''
     OR v_accept.sms_time_preference IS NULL
     OR btrim(v_accept.sms_time_preference) = ''
     OR v_accept.sms_disclosure_accepted IS DISTINCT FROM true
     OR v_accept.disclosure_shown_at IS NULL
     OR v_accept.accepted_sms_eligible_after IS NULL
     OR NOT isfinite(v_accept.accepted_at)
     OR NOT isfinite(v_accept.disclosure_shown_at)
     OR NOT isfinite(v_accept.accepted_sms_eligible_after) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  v_phone := v_accept.phone_e164;
  PERFORM pg_advisory_xact_lock(hashtext('sob_finish_setup_phone'), hashtext(v_phone));

  SELECT count(*)::integer
  INTO v_sms_count
  FROM public.sms_identities AS i
  WHERE i.clerk_user_id = v_clerk;
  IF v_sms_count IS DISTINCT FROM 1 THEN
    RETURN QUERY SELECT 'identity_conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT i.*
  INTO v_sms
  FROM public.sms_identities AS i
  WHERE i.clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND OR v_sms.phone_number IS DISTINCT FROM v_phone THEN
    RETURN QUERY SELECT 'identity_conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.sms_identities AS i
    WHERE i.phone_number = v_phone AND i.clerk_user_id IS DISTINCT FROM v_clerk
  ) OR EXISTS (
    SELECT 1 FROM public.sms_audience AS a
    WHERE a.phone_number = v_phone AND a.clerk_user_id IS DISTINCT FROM v_clerk
  ) THEN
    RETURN QUERY SELECT 'phone_in_use'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  v_boundary := v_sms.sms_consent_boundary;
  v_kind := v_boundary #>> '{last_event,kind}';
  IF public.v2_sms_consent_boundary_ok(v_boundary) IS DISTINCT FROM true
     OR v_kind IS NULL
     OR jsonb_typeof(v_boundary->'eligible_after') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_boundary #> '{last_event,ordered_at}') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_boundary #> '{last_event,applied_at}') IS DISTINCT FROM 'string' THEN
    RETURN QUERY SELECT 'consent_conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;
  v_after := (v_boundary->>'eligible_after')::timestamptz;
  IF isfinite(v_after) IS DISTINCT FROM true
     OR isfinite((v_boundary #>> '{last_event,ordered_at}')::timestamptz) IS DISTINCT FROM true
     OR isfinite((v_boundary #>> '{last_event,applied_at}')::timestamptz) IS DISTINCT FROM true
     OR v_after < v_accept.accepted_sms_eligible_after THEN
    RETURN QUERY SELECT 'consent_conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT count(*)::integer
  INTO v_aud_count
  FROM public.sms_audience AS a
  WHERE a.clerk_user_id = v_clerk;
  IF v_aud_count > 1 THEN
    RETURN QUERY SELECT 'audience_conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;
  v_has_aud := v_aud_count = 1;
  IF v_has_aud THEN
    SELECT a.*
    INTO v_aud
    FROM public.sms_audience AS a
    WHERE a.clerk_user_id = v_clerk
    FOR UPDATE;
    IF NOT FOUND OR v_aud.phone_number IS DISTINCT FROM v_phone THEN
      RETURN QUERY SELECT 'audience_conflict'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.sms_audience AS other
    WHERE other.phone_number = v_phone AND other.clerk_user_id IS DISTINCT FROM v_clerk
  ) THEN
    RETURN QUERY SELECT 'audience_conflict'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  v_enabled := v_sms.sms_enabled IS TRUE AND v_sms.stopped_at IS NULL;
  IF v_enabled THEN
    IF v_kind IN ('stop', 'revoke')
       OR (v_has_aud AND (v_aud.sms_enabled IS DISTINCT FROM true OR v_aud.stopped_at IS NOT NULL)) THEN
      RETURN QUERY SELECT 'consent_conflict'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;
    IF v_after IS DISTINCT FROM v_accept.accepted_sms_eligible_after THEN
      RETURN QUERY SELECT 'consent_review_required'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;
    IF v_has_aud AND v_aud.summitt_subscribed IS DISTINCT FROM true THEN
      RETURN QUERY SELECT 'membership_conflict'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;
    IF v_has_aud AND (
         (v_aud.timezone IS NOT NULL AND v_aud.timezone IS DISTINCT FROM v_accept.timezone)
         OR (v_aud.sms_time_preference IS NOT NULL
             AND v_aud.sms_time_preference IS DISTINCT FROM v_accept.sms_time_preference)
       ) THEN
      RETURN QUERY SELECT 'schedule_conflict'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;
  ELSE
    -- Coherent later disable only. Do not clear STOP or require an enabled snapshot.
    -- This keeps first activation and matched replay able to reach verified_off.
    IF v_sms.sms_enabled IS DISTINCT FROM false
       OR isfinite(v_sms.stopped_at) IS DISTINCT FROM true
       OR v_kind NOT IN ('stop', 'revoke', 'same_state')
       OR v_after <= v_accept.accepted_sms_eligible_after
       OR (v_has_aud AND (v_aud.sms_enabled IS DISTINCT FROM false
                          OR isfinite(v_aud.stopped_at) IS DISTINCT FROM true)) THEN
      RETURN QUERY SELECT 'consent_conflict'::text, NULL::uuid, NULL::uuid, false;
      RETURN;
    END IF;
  END IF;

  IF public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT pc.* INTO STRICT v_check
  FROM public.sob_finish_setup_precheck(
    v_clerk, v_accept.identity_version_id, v_accept.identity_updated_at,
    v_accept.commitment_id, v_accept.review_acknowledged_at, v_accept.review_binding
  ) AS pc;

  IF v_check.result = 'matched' AND v_check.replayed IS TRUE
     AND v_check.commitment_id IS NOT DISTINCT FROM v_accept.commitment_id
     AND v_check.season_id IS NOT NULL THEN
    RETURN QUERY SELECT 'ok'::text, v_accept.commitment_id, v_check.season_id, true;
    RETURN;
  END IF;
  IF v_check.result IS DISTINCT FROM 'ready' THEN
    RETURN QUERY SELECT
      CASE WHEN v_check.result IN ('invalid','stale','conflict','unsafe','no_identity',
             'no_commitment','active_goal','account_deletion_blocked')
           THEN v_check.result ELSE 'error'::text END, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;
  IF v_check.replayed IS DISTINCT FROM false OR v_check.season_id IS NOT NULL
     OR v_check.commitment_id IS DISTINCT FROM v_accept.commitment_id THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::uuid, false;
    RETURN;
  END IF;

  FOR v_inner_result, v_inner_commitment_id, v_inner_season_id, v_inner_was_activated, v_inner_event_inserted, v_inner_prior_archived IN
    SELECT
      inner_row.result,
      inner_row.commitment_id,
      inner_row.season_id,
      inner_row.commitment_was_activated,
      inner_row.activated_event_inserted,
      inner_row.prior_seasons_archived
    FROM public.sob_complete_onboarding_activation(v_clerk) AS inner_row
  LOOP
    v_inner_count := v_inner_count + 1;
  END LOOP;

  IF v_inner_count IS DISTINCT FROM 1
     OR v_inner_result IS DISTINCT FROM 'ok'
     OR v_inner_commitment_id IS DISTINCT FROM v_accept.commitment_id
     OR v_inner_season_id IS NULL
     OR v_inner_was_activated IS DISTINCT FROM true
     OR v_inner_event_inserted IS DISTINCT FROM true
     OR v_inner_prior_archived IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'sob_finish_setup_activate_inner_failed'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT *
  INTO v_commitment
  FROM public.v2_commitment AS c
  WHERE c.id = v_accept.commitment_id
    AND c.clerk_user_id = v_clerk;

  SELECT *
  INTO v_profile
  FROM public.user_profiles AS up
  WHERE up.clerk_user_id = v_clerk;

  SELECT *
  INTO v_identity
  FROM public.user_identity_version AS uiv
  WHERE uiv.id = v_accept.identity_version_id
    AND uiv.clerk_user_id = v_clerk
    AND uiv.is_active = true;

  SELECT *
  INTO v_intake
  FROM public.v2_commitment_intake AS i
  WHERE i.commitment_id = v_accept.commitment_id
    AND i.clerk_user_id = v_clerk;

  SELECT *
  INTO v_accept
  FROM public.sob_onboarding_finish_acceptance AS a
  WHERE a.clerk_user_id = v_clerk
    AND a.operation_id = p_operation_id;

  SELECT count(*)::integer
  INTO v_activated_count
  FROM public.v2_commitment_event AS e
  WHERE e.clerk_user_id = v_clerk
    AND e.commitment_id = v_accept.commitment_id
    AND e.event_type = 'activated'
    AND e.source = 'onboarding_v2'
    AND e.idempotency_key = 'onboarding_activated:' || v_accept.commitment_id::text;

  SELECT uas.id, uas.commitment_id, uas.clerk_user_id, uas.identity_version_id
  INTO v_season_id, v_season_commitment_id, v_season_clerk, v_season_identity
  FROM public.user_accountability_season AS uas
  WHERE uas.commitment_id = v_accept.commitment_id
    AND uas.clerk_user_id = v_clerk
    AND uas.status = 'active'
    AND uas.ended_at IS NULL;

  SELECT count(*)::integer
  INTO v_season_count
  FROM public.user_accountability_season AS uas
  WHERE uas.commitment_id = v_accept.commitment_id;

  v_locked_anchor := btrim(regexp_replace(coalesce(v_identity.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_binding := public.sob_onboarding_review_binding(
    v_clerk,
    v_identity.id,
    v_locked_anchor,
    v_commitment.id,
    v_commitment.title,
    v_commitment.behavior_statement,
    v_intake.selected_area_id,
    v_intake.selected_template_id,
    v_intake.intake_origin,
    v_intake.use_mine_anyway
  );

  IF v_commitment.id IS NULL
     OR v_commitment.status IS DISTINCT FROM 'active'
     OR v_commitment.member_deleted_at IS NOT NULL
     OR v_commitment.ended_at IS NOT NULL
     OR v_profile.identity_intake_completed_at IS NULL
     OR v_profile.active_identity_version_id IS DISTINCT FROM v_accept.identity_version_id
     OR v_identity.updated_at IS DISTINCT FROM v_accept.identity_updated_at
     OR v_intake.review_acknowledged_at IS DISTINCT FROM v_accept.review_acknowledged_at
     OR v_intake.review_binding IS DISTINCT FROM v_accept.review_binding
     OR v_binding IS NULL
     OR v_binding IS DISTINCT FROM v_accept.review_binding
     OR v_accept.verified_at IS NOT NULL
     OR v_accept.operation_id IS DISTINCT FROM p_operation_id
     OR v_activated_count IS DISTINCT FROM 1
     OR v_season_count IS DISTINCT FROM 1
     OR v_season_id IS NULL
     OR v_season_id IS DISTINCT FROM v_inner_season_id
     OR v_season_commitment_id IS DISTINCT FROM v_accept.commitment_id
     OR v_season_clerk IS DISTINCT FROM v_clerk
     OR v_season_identity IS DISTINCT FROM v_accept.identity_version_id
     OR public.sms_account_deletion_member_blocked(v_clerk) THEN
    RAISE EXCEPTION 'sob_finish_setup_activate_postcondition'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY SELECT 'ok'::text, v_accept.commitment_id, v_season_id, false;
END;
$sob_finish_setup_activate$;

COMMENT ON FUNCTION public.sob_finish_setup_activate(text, uuid) IS
  'Guarded first-setup activation for one pending acceptance operation. Reuses sob_complete_onboarding_activation inside this transaction. ok proves only the accepted goal activation. It is not setup success, SMS authority, or permission to show You''re In.';

REVOKE ALL ON FUNCTION public.sob_finish_setup_activate(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sob_finish_setup_activate(text, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.sob_finish_setup_activate(text, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sob_finish_setup_activate(text, uuid) TO service_role;

-- Only the authenticated server can supply the member, linked entitlement,
-- current disclosure evidence, validated IANA zone and permitted preference.
-- This function records acceptance. It never authorizes coaching or activation.
CREATE FUNCTION public.sob_accept_onboarding_finish_setup(
  p_clerk_user_id text,
  p_operation_id uuid,
  p_operation_version text,
  p_identity_version_id uuid,
  p_identity_updated_at timestamptz,
  p_commitment_id uuid,
  p_review_acknowledged_at timestamptz,
  p_review_binding text,
  p_phone_e164 text,
  p_timezone text,
  p_sms_time_preference text,
  p_sms_disclosure_accepted boolean,
  p_disclosure_shown_at timestamptz
)
RETURNS TABLE (
  result text,
  operation_id uuid,
  accepted_at timestamptz,
  commitment_id uuid,
  replayed boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $sob_accept_onboarding_finish_setup$
#variable_conflict use_column
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''), v_ws);
  v_lock text;
  v_accept public.sob_onboarding_finish_acceptance%ROWTYPE;
  v_check record;
  v_sms public.sms_identities%ROWTYPE;
  v_audience public.sms_audience%ROWTYPE;
  v_has_identity boolean;
  v_eligible_after timestamptz;
BEGIN
  replayed := false;
  IF v_clerk = '' OR p_clerk_user_id IS DISTINCT FROM v_clerk
     OR p_operation_id IS NULL OR p_operation_version IS DISTINCT FROM 'sob-finish-v1'
     OR p_identity_version_id IS NULL OR p_identity_updated_at IS NULL
     OR NOT isfinite(p_identity_updated_at) OR p_commitment_id IS NULL
     OR p_review_acknowledged_at IS NULL OR NOT isfinite(p_review_acknowledged_at)
     OR p_review_binding IS NULL OR p_review_binding !~ '^[0-9a-f]{64}$'
     OR p_phone_e164 IS NULL OR p_phone_e164 !~ '^\+[0-9]{11,15}$'
     OR p_timezone IS NULL OR p_timezone = '' OR p_timezone <> btrim(p_timezone, v_ws)
     OR p_sms_time_preference IS NULL OR p_sms_time_preference = ''
     OR p_sms_time_preference <> btrim(p_sms_time_preference, v_ws)
     OR p_sms_disclosure_accepted IS DISTINCT FROM true
     OR p_disclosure_shown_at IS NULL OR NOT isfinite(p_disclosure_shown_at) THEN
    result := 'invalid';
    RETURN NEXT;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock IS DISTINCT FROM 'ok' THEN
    result := CASE WHEN v_lock = 'account_deletion_blocked' THEN v_lock ELSE 'error' END;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Serialize concurrent signups for this number. The unique keys remain
  -- authoritative against all writers, including those outside this lock.
  PERFORM pg_advisory_xact_lock(hashtext('sob_finish_setup_phone'), hashtext(p_phone_e164));

  SELECT a.* INTO v_accept
  FROM public.sob_onboarding_finish_acceptance AS a
  WHERE a.clerk_user_id = v_clerk
  FOR UPDATE;

  IF FOUND THEN
    -- The original receipt time, disclosure time and operation ID win.
    -- Replay reports only that the same intent was accepted. Current consent,
    -- identity, entitlement and deletion must be rechecked before later work.
    IF v_accept.verified_at IS NOT NULL THEN
      result := 'already_verified';
    ELSIF v_accept.operation_version IS DISTINCT FROM p_operation_version
       OR v_accept.identity_version_id IS DISTINCT FROM p_identity_version_id
       OR v_accept.identity_updated_at IS DISTINCT FROM p_identity_updated_at
       OR v_accept.commitment_id IS DISTINCT FROM p_commitment_id
       OR v_accept.review_acknowledged_at IS DISTINCT FROM p_review_acknowledged_at
       OR v_accept.review_binding IS DISTINCT FROM p_review_binding
       OR v_accept.phone_e164 IS DISTINCT FROM p_phone_e164
       OR v_accept.timezone IS DISTINCT FROM p_timezone
       OR v_accept.sms_time_preference IS DISTINCT FROM p_sms_time_preference
       OR v_accept.sms_disclosure_accepted IS DISTINCT FROM p_sms_disclosure_accepted THEN
      result := 'conflict';
    ELSIF public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
      result := 'account_deletion_blocked';
    ELSE
      result := 'accepted';
      operation_id := v_accept.operation_id;
      accepted_at := v_accept.accepted_at;
      commitment_id := v_accept.commitment_id;
      replayed := true;
    END IF;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT pc.* INTO STRICT v_check
  FROM public.sob_finish_setup_precheck(
    v_clerk, p_identity_version_id, p_identity_updated_at, p_commitment_id,
    p_review_acknowledged_at, p_review_binding
  ) AS pc;

  IF v_check.result IS DISTINCT FROM 'ready' THEN
    result := CASE WHEN v_check.result = 'matched' THEN 'conflict'
                   WHEN v_check.result IN ('invalid','stale','conflict','unsafe','no_identity',
                     'no_commitment','active_goal','account_deletion_blocked') THEN v_check.result
                   ELSE 'error' END;
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_check.replayed IS DISTINCT FROM false OR v_check.season_id IS NOT NULL
     OR v_check.commitment_id IS DISTINCT FROM p_commitment_id THEN
    result := 'unsafe';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT i.* INTO v_sms
  FROM public.sms_identities AS i
  WHERE i.clerk_user_id = v_clerk
  FOR UPDATE;
  v_has_identity := FOUND;
  IF v_has_identity AND v_sms.phone_number IS DISTINCT FROM p_phone_e164 THEN
    result := 'conflict';
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_has_identity AND (v_sms.sms_enabled IS DISTINCT FROM true OR v_sms.stopped_at IS NOT NULL) THEN
    result := 'consent_conflict';
    RETURN NEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.sms_identities AS i
    WHERE i.phone_number = p_phone_e164 AND i.clerk_user_id IS DISTINCT FROM v_clerk
  ) OR EXISTS (
    SELECT 1 FROM public.sms_audience AS a
    WHERE a.phone_number = p_phone_e164 AND a.clerk_user_id IS DISTINCT FROM v_clerk
  ) THEN
    result := 'phone_in_use';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT a.* INTO v_audience
  FROM public.sms_audience AS a
  WHERE a.clerk_user_id = v_clerk
  FOR UPDATE;
  IF FOUND THEN
    IF NOT v_has_identity OR v_audience.phone_number IS DISTINCT FROM p_phone_e164 THEN
      result := 'conflict';
      RETURN NEXT;
      RETURN;
    END IF;
    IF v_audience.stopped_at IS NOT NULL OR v_audience.sms_enabled IS DISTINCT FROM true THEN
      result := 'consent_conflict';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  IF public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
    result := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;

  IF NOT v_has_identity THEN
    -- Never transfer a phone or change an existing consent state.
    INSERT INTO public.sms_identities AS i (phone_number, clerk_user_id, sms_enabled)
    VALUES (p_phone_e164, v_clerk, true)
    ON CONFLICT DO NOTHING
    RETURNING i.* INTO v_sms;
    IF NOT FOUND THEN
      -- No row inserted. There have been no writes in this call.
      IF EXISTS (
        SELECT 1 FROM public.sms_identities AS i
        WHERE i.phone_number = p_phone_e164 AND i.clerk_user_id IS DISTINCT FROM v_clerk
      ) THEN
        result := 'phone_in_use';
      ELSE
        result := 'conflict';
      END IF;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  -- After a possible write, every failure aborts the whole transaction.
  IF v_sms.phone_number IS DISTINCT FROM p_phone_e164
     OR v_sms.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_sms.sms_enabled IS DISTINCT FROM true OR v_sms.stopped_at IS NOT NULL
     OR (v_sms.sms_consent_boundary->>'version') IS DISTINCT FROM 'sms_consent_boundary_v1'
     OR jsonb_typeof(v_sms.sms_consent_boundary->'eligible_after') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'sob_finish_setup_identity_mismatch';
  END IF;
  v_eligible_after := (v_sms.sms_consent_boundary->>'eligible_after')::timestamptz;
  IF v_eligible_after IS NULL OR NOT isfinite(v_eligible_after) THEN
    RAISE EXCEPTION 'sob_finish_setup_boundary_invalid';
  END IF;

  INSERT INTO public.sob_onboarding_finish_acceptance AS a (
    clerk_user_id, operation_id, operation_version, identity_version_id,
    identity_updated_at, commitment_id, review_acknowledged_at, review_binding,
    phone_e164, accepted_sms_eligible_after, timezone, sms_time_preference,
    sms_disclosure_accepted, disclosure_shown_at
  ) VALUES (
    v_clerk, p_operation_id, p_operation_version, p_identity_version_id,
    p_identity_updated_at, p_commitment_id, p_review_acknowledged_at, p_review_binding,
    p_phone_e164, v_eligible_after, p_timezone, p_sms_time_preference,
    true, p_disclosure_shown_at
  ) RETURNING a.* INTO STRICT v_accept;

  IF v_accept.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_accept.operation_id IS DISTINCT FROM p_operation_id
     OR v_accept.commitment_id IS DISTINCT FROM p_commitment_id
     OR v_accept.accepted_at IS NULL OR v_accept.verified_at IS NOT NULL
     OR v_accept.phone_e164 IS DISTINCT FROM p_phone_e164
     OR v_accept.accepted_sms_eligible_after IS DISTINCT FROM v_eligible_after
     OR public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'sob_finish_setup_acceptance_mismatch';
  END IF;

  result := 'accepted';
  operation_id := v_accept.operation_id;
  accepted_at := v_accept.accepted_at;
  commitment_id := v_accept.commitment_id;
  RETURN NEXT;
END;
$sob_accept_onboarding_finish_setup$;

REVOKE ALL ON FUNCTION public.sob_accept_onboarding_finish_setup(
  text, uuid, text, uuid, timestamptz, uuid, timestamptz, text,
  text, text, text, boolean, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sob_accept_onboarding_finish_setup(
  text, uuid, text, uuid, timestamptz, uuid, timestamptz, text,
  text, text, text, boolean, timestamptz
) TO service_role;

-- Server only. Requires current external entitlement and Clerk readback
-- for this operation. Expected values are server comparisons only.
-- Keep disconnected until pending holds and deletion coordination exist.
-- No activation, identity changes, consent commands or coaching here.
CREATE FUNCTION public.sob_finish_setup_finalize(
  p_clerk_user_id text,
  p_operation_id uuid,
  p_expected_sms_consent_boundary jsonb,
  p_expected_sms_enabled boolean,
  p_expected_timezone text,
  p_expected_sms_time_preference text
)
RETURNS TABLE (result text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $sob_finish_setup_finalize$
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := p_clerk_user_id;
  v_lock text;
  v_phone text;
  v_accept public.sob_onboarding_finish_acceptance%ROWTYPE;
  v_check record;
  v_sms public.sms_identities%ROWTYPE;
  v_aud public.sms_audience%ROWTYPE;
  v_has_aud boolean;
  v_boundary jsonb;
  v_kind text;
  v_after timestamptz;
  v_verified timestamptz;
BEGIN
  IF v_clerk IS NULL OR btrim(v_clerk, v_ws) = '' OR btrim(v_clerk, v_ws) <> v_clerk
     OR p_operation_id IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT CASE WHEN v_lock = 'account_deletion_blocked'
      THEN 'account_deletion_blocked'::text ELSE 'error'::text END;
    RETURN;
  END IF;

  -- Get the phone lock key under the member lock. Match acceptance lock order.
  SELECT a.phone_e164 INTO v_phone
  FROM public.sob_onboarding_finish_acceptance AS a
  WHERE a.clerk_user_id = v_clerk AND a.operation_id = p_operation_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'stale'::text;
    RETURN;
  END IF;
  IF v_phone IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('sob_finish_setup_phone'), hashtext(v_phone));
  END IF;

  SELECT a.* INTO v_accept
  FROM public.sob_onboarding_finish_acceptance AS a
  WHERE a.clerk_user_id = v_clerk AND a.operation_id = p_operation_id
  FOR UPDATE;
  IF NOT FOUND OR v_accept.operation_version IS DISTINCT FROM 'sob-finish-v1'
     OR v_accept.phone_e164 IS DISTINCT FROM v_phone THEN
    RETURN QUERY SELECT 'stale'::text;
    RETURN;
  END IF;
  IF public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text;
    RETURN;
  END IF;
  IF v_accept.verified_at IS NOT NULL THEN
    -- This is historical evidence only. No claim about current SMS or access.
    RETURN QUERY SELECT 'already_verified'::text;
    RETURN;
  END IF;
  IF v_phone IS NULL OR v_accept.sms_disclosure_accepted IS DISTINCT FROM true
     OR NOT isfinite(v_accept.accepted_at) OR NOT isfinite(v_accept.disclosure_shown_at)
     OR NOT isfinite(v_accept.accepted_sms_eligible_after)
     OR p_expected_sms_enabled IS NULL OR p_expected_sms_consent_boundary IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text;
    RETURN;
  END IF;

  SELECT pc.* INTO STRICT v_check
  FROM public.sob_finish_setup_precheck(
    v_clerk, v_accept.identity_version_id, v_accept.identity_updated_at,
    v_accept.commitment_id, v_accept.review_acknowledged_at, v_accept.review_binding
  ) AS pc;
  IF v_check.result IS DISTINCT FROM 'matched' OR v_check.replayed IS DISTINCT FROM true
     OR v_check.commitment_id IS DISTINCT FROM v_accept.commitment_id
     OR v_check.season_id IS NULL THEN
    RETURN QUERY SELECT CASE WHEN v_check.result = 'account_deletion_blocked'
      THEN 'account_deletion_blocked'::text ELSE 'activation_unconfirmed'::text END;
    RETURN;
  END IF;

  SELECT i.* INTO v_sms FROM public.sms_identities AS i
  WHERE i.clerk_user_id = v_clerk FOR UPDATE;
  IF NOT FOUND OR v_sms.phone_number IS DISTINCT FROM v_phone THEN
    RETURN QUERY SELECT 'identity_conflict'::text;
    RETURN;
  END IF;
  -- Compare the exact server snapshot, including a same-state last_event.
  v_boundary := v_sms.sms_consent_boundary;
  IF v_boundary IS DISTINCT FROM p_expected_sms_consent_boundary
     OR v_sms.sms_enabled IS DISTINCT FROM p_expected_sms_enabled THEN
    RETURN QUERY SELECT 'consent_changed'::text;
    RETURN;
  END IF;
  -- The shared validator alone can accept a missing kind or infinite dates.
  v_kind := v_boundary #>> '{last_event,kind}';
  IF public.v2_sms_consent_boundary_ok(v_boundary) IS DISTINCT FROM true
     OR v_kind IS NULL
     OR jsonb_typeof(v_boundary->'eligible_after') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_boundary #> '{last_event,ordered_at}') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_boundary #> '{last_event,applied_at}') IS DISTINCT FROM 'string' THEN
    RETURN QUERY SELECT 'consent_conflict'::text;
    RETURN;
  END IF;
  v_after := (v_boundary->>'eligible_after')::timestamptz;
  IF isfinite(v_after) IS DISTINCT FROM true
     OR isfinite((v_boundary #>> '{last_event,ordered_at}')::timestamptz) IS DISTINCT FROM true
     OR isfinite((v_boundary #>> '{last_event,applied_at}')::timestamptz) IS DISTINCT FROM true
     OR v_after < v_accept.accepted_sms_eligible_after THEN
    RETURN QUERY SELECT 'consent_conflict'::text;
    RETURN;
  END IF;

  SELECT a.* INTO v_aud FROM public.sms_audience AS a
  WHERE a.clerk_user_id = v_clerk FOR UPDATE;
  v_has_aud := FOUND;
  IF (v_has_aud AND v_aud.phone_number IS DISTINCT FROM v_phone) OR EXISTS (
    SELECT 1 FROM public.sms_audience AS other
    WHERE other.phone_number = v_phone AND other.clerk_user_id IS DISTINCT FROM v_clerk
  ) THEN
    RETURN QUERY SELECT 'audience_conflict'::text;
    RETURN;
  END IF;

  IF p_expected_sms_enabled THEN
    IF v_sms.stopped_at IS NOT NULL OR v_kind IN ('stop', 'revoke')
       OR (v_has_aud AND (v_aud.sms_enabled IS DISTINCT FROM true OR v_aud.stopped_at IS NOT NULL)) THEN
      RETURN QUERY SELECT 'consent_conflict'::text;
      RETURN;
    END IF;
    -- An old setup receipt cannot authorize a later re-enable.
    IF v_after IS DISTINCT FROM v_accept.accepted_sms_eligible_after THEN
      RETURN QUERY SELECT 'consent_review_required'::text;
      RETURN;
    END IF;
    IF v_has_aud AND v_aud.summitt_subscribed IS DISTINCT FROM true THEN
      RETURN QUERY SELECT 'membership_conflict'::text;
      RETURN;
    END IF;
    -- The server must validate zone and preference against current sources.
    -- Preserve existing settings. Only NULL may be filled from acceptance.
    IF p_expected_timezone IS NULL OR p_expected_timezone = ''
       OR btrim(p_expected_timezone, v_ws) IS DISTINCT FROM p_expected_timezone
       OR p_expected_sms_time_preference IS NULL OR p_expected_sms_time_preference = ''
       OR btrim(p_expected_sms_time_preference, v_ws) IS DISTINCT FROM p_expected_sms_time_preference
       OR coalesce(v_aud.timezone, v_accept.timezone) IS DISTINCT FROM p_expected_timezone
       OR coalesce(v_aud.sms_time_preference, v_accept.sms_time_preference)
          IS DISTINCT FROM p_expected_sms_time_preference THEN
      RETURN QUERY SELECT 'schedule_conflict'::text;
      RETURN;
    END IF;
  ELSE
    -- Confirmed later disable only. Leave both records entirely untouched.
    IF isfinite(v_sms.stopped_at) IS DISTINCT FROM true
       OR v_kind NOT IN ('stop', 'revoke', 'same_state')
       OR v_after <= v_accept.accepted_sms_eligible_after
       OR (v_has_aud AND (v_aud.sms_enabled IS DISTINCT FROM false
                          OR isfinite(v_aud.stopped_at) IS DISTINCT FROM true)) THEN
      RETURN QUERY SELECT 'consent_conflict'::text;
      RETURN;
    END IF;
  END IF;

  IF public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text;
    RETURN;
  END IF;

  -- Any failure from here must abort all writes in this call.
  IF p_expected_sms_enabled THEN
    IF NOT v_has_aud THEN
      INSERT INTO public.sms_audience (
        clerk_user_id, phone_number, sms_enabled, stopped_at, summitt_subscribed,
        timezone, sms_time_preference
      ) VALUES (
        v_clerk, v_phone, true, NULL, true, v_accept.timezone, v_accept.sms_time_preference
      );
    ELSIF v_aud.timezone IS NULL OR v_aud.sms_time_preference IS NULL THEN
      UPDATE public.sms_audience AS a SET
        timezone = coalesce(a.timezone, v_accept.timezone),
        sms_time_preference = coalesce(a.sms_time_preference, v_accept.sms_time_preference)
      WHERE a.clerk_user_id = v_clerk AND a.phone_number = v_phone
        AND a.sms_enabled IS TRUE AND a.stopped_at IS NULL AND a.summitt_subscribed IS TRUE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'sob_finish_setup_audience_changed';
      END IF;
    END IF;
    SELECT a.* INTO STRICT v_aud FROM public.sms_audience AS a
    WHERE a.clerk_user_id = v_clerk FOR UPDATE;
    IF v_aud.phone_number IS DISTINCT FROM v_phone OR v_aud.sms_enabled IS DISTINCT FROM true
       OR v_aud.stopped_at IS NOT NULL OR v_aud.summitt_subscribed IS DISTINCT FROM true
       OR v_aud.timezone IS DISTINCT FROM p_expected_timezone
       OR v_aud.sms_time_preference IS DISTINCT FROM p_expected_sms_time_preference THEN
      RAISE EXCEPTION 'sob_finish_setup_audience_mismatch';
    END IF;
  END IF;

  UPDATE public.sob_onboarding_finish_acceptance AS a SET verified_at = clock_timestamp()
  WHERE a.clerk_user_id = v_clerk AND a.operation_id = p_operation_id
    AND a.verified_at IS NULL
  RETURNING a.verified_at INTO STRICT v_verified;
  IF v_verified IS NULL OR NOT isfinite(v_verified) OR v_verified < v_accept.accepted_at
     OR (p_expected_sms_enabled IS FALSE AND EXISTS (
       SELECT 1 FROM public.sms_audience AS a
       WHERE a.clerk_user_id = v_clerk AND (
         a.phone_number IS DISTINCT FROM v_phone OR a.sms_enabled IS DISTINCT FROM false
         OR isfinite(a.stopped_at) IS DISTINCT FROM true
       )
     ))
     OR public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false
     OR EXISTS (
       SELECT 1 FROM public.sms_audience AS other
       WHERE other.phone_number = v_phone AND other.clerk_user_id IS DISTINCT FROM v_clerk
     ) THEN
    RAISE EXCEPTION 'sob_finish_setup_verification_mismatch';
  END IF;

  RETURN QUERY SELECT CASE WHEN p_expected_sms_enabled
    THEN 'verified_enrolled'::text ELSE 'verified_off'::text END;
END;
$sob_finish_setup_finalize$;

REVOKE ALL ON FUNCTION public.sob_finish_setup_finalize(text, uuid, jsonb, boolean, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sob_finish_setup_finalize(text, uuid, jsonb, boolean, text, text)
  TO service_role;

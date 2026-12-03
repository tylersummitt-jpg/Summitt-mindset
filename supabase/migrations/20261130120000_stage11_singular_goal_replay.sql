-- Stage 11. Correct two older singular-goal functions.
-- Do not drop uq_v2_commitment_one_active_per_user.
-- Do not drop the active season index.
-- Idempotent goal-change replay returns the goal stored on the original event.
-- Onboarding does not choose a goal when more than one proposed or active goal exists.

CREATE OR REPLACE FUNCTION v2_apply_sms_goal_change_with_season_mutation(
  p_old_commitment_id UUID,
  p_clerk_user_id TEXT,
  p_new_behavior_statement TEXT,
  p_season_mode TEXT,
  p_expected_old_updated_at TIMESTAMPTZ DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS TABLE (
  result TEXT,
  commitment_replace_applied BOOLEAN,
  old_commitment_id UUID,
  new_commitment_id UUID,
  season_transition_applied BOOLEAN,
  season_transition_action TEXT,
  old_season_id UUID,
  new_season_id UUID,
  old_season_name TEXT,
  new_season_name TEXT,
  same_season_goal_snapshot_synced BOOLEAN,
  idempotent_replay BOOLEAN,
  warning_code TEXT
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_now TIMESTAMPTZ := coalesce(p_now, now());
  v_new_behavior TEXT;
  v_old v2_commitment%ROWTYPE;
  v_active_season user_accountability_season%ROWTYPE;
  v_profile user_profiles%ROWTYPE;
  v_identity user_identity_version%ROWTYPE;
  v_idem TEXT;
  v_replace_result TEXT;
  v_replace_old UUID;
  v_replace_new UUID;
  v_season_count INTEGER;
  v_season_name TEXT;
  v_identity_snapshot JSONB;
  v_goal_snapshot JSONB;
  v_new_season_id UUID;
  v_old_season_id UUID;
  v_old_season_name TEXT;
  v_effective_mode TEXT;
BEGIN
  v_new_behavior := trim(coalesce(p_new_behavior_statement, ''));
  v_idem := 'sms_goal_season_bundle:' || trim(coalesce(p_idempotency_key, ''));

  IF v_new_behavior = '' OR trim(coalesce(p_clerk_user_id, '')) = '' OR p_old_commitment_id IS NULL THEN
    RETURN QUERY SELECT
      'error'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, 'invalid_args'::TEXT;
    RETURN;
  END IF;

  -- Compatibility: accept legacy same_season_sync, but always execute new_chapter.
  IF p_season_mode NOT IN ('same_season_sync', 'new_chapter') THEN
    RETURN QUERY SELECT
      'error'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, 'invalid_season_mode'::TEXT;
    RETURN;
  END IF;

  v_effective_mode := 'new_chapter';

  IF trim(coalesce(p_idempotency_key, '')) = '' THEN
    RETURN QUERY SELECT
      'error'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, 'missing_idempotency_key'::TEXT;
    RETURN;
  END IF;

  -- Idempotent replay returns the goal stored on the original operation.
  IF EXISTS (SELECT 1 FROM v2_commitment_event e WHERE e.idempotency_key = v_idem) THEN
    SELECT e.commitment_id INTO v_replace_new
    FROM v2_commitment_event e
    WHERE e.idempotency_key = v_idem
      AND e.clerk_user_id = p_clerk_user_id
    LIMIT 1;

    SELECT s.id, s.season_name
    INTO v_new_season_id, v_season_name
    FROM user_accountability_season s
    WHERE s.clerk_user_id = p_clerk_user_id AND s.status = 'active'
    LIMIT 1;

    IF v_replace_new IS NULL THEN
      -- The deployed application treats already_applied as success and substitutes
      -- the old goal when new_commitment_id is null. An unresolved replay must not
      -- be a success result for that application or for the new one.
      RETURN QUERY SELECT
        'replay_goal_unresolved'::TEXT,
        false,
        p_old_commitment_id,
        NULL::UUID,
        false,
        NULL::TEXT,
        NULL::UUID,
        NULL::UUID,
        NULL::TEXT,
        NULL::TEXT,
        false,
        true,
        'replay_goal_unresolved'::TEXT;
      RETURN;
    END IF;

    RETURN QUERY SELECT
      'already_applied'::TEXT,
      true,
      p_old_commitment_id,
      v_replace_new,
      true,
      v_effective_mode,
      NULL::UUID,
      v_new_season_id,
      NULL::TEXT,
      v_season_name,
      false,
      true,
      NULL::TEXT;
    RETURN;
  END IF;

  SELECT *
  INTO v_old
  FROM v2_commitment c
  WHERE c.id = p_old_commitment_id
    AND c.clerk_user_id = p_clerk_user_id
    AND c.status = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      'error'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, 'commitment_not_active'::TEXT;
    RETURN;
  END IF;

  IF p_expected_old_updated_at IS NOT NULL AND v_old.updated_at IS DISTINCT FROM p_expected_old_updated_at THEN
    RETURN QUERY SELECT
      'stale_commitment'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, NULL::TEXT;
    RETURN;
  END IF;

  IF v_old.pending_resolution_kind IS DISTINCT FROM 'commitment_replace' THEN
    RETURN QUERY SELECT
      'invalid_pending_kind'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, NULL::TEXT;
    RETURN;
  END IF;

  -- new_chapter (sole mutation path for saved Current Goal replacement)
  SELECT s.*
  INTO v_active_season
  FROM user_accountability_season s
  WHERE s.clerk_user_id = p_clerk_user_id
    AND s.status = 'active'
  FOR UPDATE;

  IF FOUND THEN
    v_old_season_id := v_active_season.id;
    v_old_season_name := v_active_season.season_name;
    UPDATE user_accountability_season
    SET status = 'completed',
        ended_at = v_now
    WHERE id = v_active_season.id;
  END IF;

  SELECT r.result, r.old_commitment_id, r.new_commitment_id
  INTO v_replace_result, v_replace_old, v_replace_new
  FROM v2_apply_guided_commitment_replace_mutation(
    p_old_commitment_id,
    p_clerk_user_id,
    v_new_behavior,
    p_expected_old_updated_at,
    v_now
  ) AS r
  LIMIT 1;

  IF v_replace_result IS NULL OR v_replace_result NOT IN ('applied', 'already_applied') THEN
    RAISE EXCEPTION 'replace_mutation_failed:%', coalesce(v_replace_result, 'null');
  END IF;

  IF v_replace_new IS NULL THEN
    RETURN QUERY SELECT
      'error'::TEXT, false, v_replace_old, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, 'missing_new_commitment'::TEXT;
    RETURN;
  END IF;

  SELECT *
  INTO v_profile
  FROM user_profiles
  WHERE clerk_user_id = p_clerk_user_id;

  IF NOT FOUND OR v_profile.active_identity_version_id IS NULL THEN
    RAISE EXCEPTION 'missing_identity';
  END IF;

  SELECT *
  INTO v_identity
  FROM user_identity_version
  WHERE id = v_profile.active_identity_version_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'missing_identity';
  END IF;

  SELECT count(*)::INTEGER
  INTO v_season_count
  FROM user_accountability_season
  WHERE clerk_user_id = p_clerk_user_id;

  v_season_name := 'Season ' || (GREATEST(v_season_count, 0) + 1)::TEXT;

  v_identity_snapshot := jsonb_build_object(
    'preferred_name', v_profile.preferred_name,
    'identity_anchor_text', v_identity.identity_anchor_text,
    'identity_version_id', v_identity.id,
    'captured_at', v_now
  );

  SELECT jsonb_build_object(
    'title', c.title,
    'behavior_statement', c.behavior_statement,
    'commitment_id', c.id,
    'captured_at', v_now
  )
  INTO v_goal_snapshot
  FROM v2_commitment c
  WHERE c.id = v_replace_new;

  INSERT INTO user_accountability_season (
    clerk_user_id,
    commitment_id,
    identity_version_id,
    season_name,
    identity_snapshot,
    goal_snapshot,
    started_at,
    status
  )
  VALUES (
    p_clerk_user_id,
    v_replace_new,
    v_identity.id,
    v_season_name,
    v_identity_snapshot,
    v_goal_snapshot,
    v_now,
    'active'
  )
  ON CONFLICT (commitment_id) DO NOTHING
  RETURNING id INTO v_new_season_id;

  IF v_new_season_id IS NULL THEN
    SELECT s.id INTO v_new_season_id
    FROM user_accountability_season s
    WHERE s.commitment_id = v_replace_new;
  END IF;

  INSERT INTO v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    occurred_at,
    source,
    payload_json,
    idempotency_key
  )
  VALUES (
    v_replace_new,
    p_clerk_user_id,
    'sms_memory_signal',
    v_now,
    'server',
    jsonb_build_object(
      'season_lifecycle', true,
      'exclude_from_proof_curation', true,
      'season_transition_action', 'new_chapter',
      'season_mode', 'new_chapter',
      'requested_season_mode', p_season_mode,
      'old_season_id', v_old_season_id,
      'new_season_id', v_new_season_id,
      'old_season_name', v_old_season_name,
      'new_season_name', v_season_name,
      'memory_signal', jsonb_build_object('season_lifecycle', true)
    ),
    v_idem
  )
  ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  RETURN QUERY SELECT
    CASE WHEN v_replace_result = 'already_applied' THEN 'already_applied' ELSE 'applied' END::TEXT,
    true,
    v_replace_old,
    v_replace_new,
    true,
    v_effective_mode,
    v_old_season_id,
    v_new_season_id,
    v_old_season_name,
    v_season_name,
    false,
    (v_replace_result = 'already_applied'),
    NULL::TEXT;
END;
$$;

REVOKE ALL ON FUNCTION v2_apply_sms_goal_change_with_season_mutation(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION v2_apply_sms_goal_change_with_season_mutation(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.sob_complete_onboarding_activation(p_clerk_user_id TEXT)
RETURNS TABLE (
  result TEXT,
  commitment_id UUID,
  season_id UUID,
  commitment_was_activated BOOLEAN,
  activated_event_inserted BOOLEAN,
  prior_seasons_archived INTEGER
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_now TIMESTAMPTZ := now();
  v_profile user_profiles%ROWTYPE;
  v_identity user_identity_version%ROWTYPE;
  v_commitment_id UUID;
  v_commitment_status TEXT;
  v_commitment_was_activated BOOLEAN := false;
  v_activated_event_inserted BOOLEAN := false;
  v_prior_archived INTEGER := 0;
  v_season_id UUID;
  v_season_count INTEGER;
  v_season_name TEXT;
  v_identity_snapshot JSONB;
  v_goal_snapshot JSONB;
  v_event_key TEXT;
  v_rows INTEGER;
BEGIN
  IF p_clerk_user_id IS NULL OR length(trim(p_clerk_user_id)) = 0 THEN
    RETURN QUERY SELECT 'error'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  SELECT *
  INTO v_profile
  FROM user_profiles AS up
  WHERE up.clerk_user_id = p_clerk_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_identity'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  IF v_profile.active_identity_version_id IS NULL THEN
    RETURN QUERY SELECT 'no_identity'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  SELECT *
  INTO v_identity
  FROM user_identity_version AS uiv
  WHERE uiv.id = v_profile.active_identity_version_id
    AND uiv.clerk_user_id = p_clerk_user_id
    AND uiv.is_active = true;

  IF NOT FOUND OR length(trim(v_identity.identity_anchor_text)) = 0 THEN
    RETURN QUERY SELECT 'no_identity'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  SELECT count(*)::INTEGER
  INTO v_rows
  FROM v2_commitment AS c
  WHERE c.clerk_user_id = p_clerk_user_id
    AND c.status = 'proposed';

  IF v_rows > 1 THEN
    RETURN QUERY SELECT 'ambiguous_goals'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  IF v_rows = 1 THEN
    SELECT c.id, c.status
    INTO v_commitment_id, v_commitment_status
    FROM v2_commitment AS c
    WHERE c.clerk_user_id = p_clerk_user_id
      AND c.status = 'proposed'
    FOR UPDATE;
  ELSE
    SELECT count(*)::INTEGER
    INTO v_rows
    FROM v2_commitment AS c
    WHERE c.clerk_user_id = p_clerk_user_id
      AND c.status = 'active';

    IF v_rows > 1 THEN
      RETURN QUERY SELECT 'ambiguous_goals'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
      RETURN;
    END IF;

    IF v_rows = 1 THEN
      SELECT c.id, c.status
      INTO v_commitment_id, v_commitment_status
      FROM v2_commitment AS c
      WHERE c.clerk_user_id = p_clerk_user_id
        AND c.status = 'active';
    END IF;
  END IF;

  IF v_commitment_id IS NULL THEN
    RETURN QUERY SELECT 'no_commitment'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  IF v_commitment_status = 'proposed' THEN
    UPDATE v2_commitment AS c
    SET status = 'active',
        started_at = v_now,
        updated_at = v_now
    WHERE c.id = v_commitment_id
      AND c.clerk_user_id = p_clerk_user_id
      AND c.status = 'proposed';

    IF NOT FOUND THEN
      SELECT c.status
      INTO v_commitment_status
      FROM v2_commitment AS c
      WHERE c.id = v_commitment_id;

      IF v_commitment_status IS DISTINCT FROM 'active' THEN
        RETURN QUERY SELECT 'conflict'::TEXT, v_commitment_id, NULL::UUID, false, false, 0;
        RETURN;
      END IF;
    ELSE
      v_commitment_was_activated := true;
      v_commitment_status := 'active';
    END IF;
  ELSIF v_commitment_status <> 'active' THEN
    RETURN QUERY SELECT 'conflict'::TEXT, v_commitment_id, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  v_event_key := 'onboarding_activated:' || v_commitment_id::TEXT;

  INSERT INTO v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    source,
    payload_json,
    idempotency_key
  )
  SELECT
    v_commitment_id,
    p_clerk_user_id,
    'activated',
    'onboarding_v2',
    '{}'::jsonb,
    v_event_key
  ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  v_activated_event_inserted := (v_rows > 0);

  UPDATE user_accountability_season AS uas
  SET status = 'completed',
      ended_at = v_now
  WHERE uas.clerk_user_id = p_clerk_user_id
    AND uas.status = 'active'
    AND uas.commitment_id IS DISTINCT FROM v_commitment_id;

  GET DIAGNOSTICS v_prior_archived = ROW_COUNT;

  SELECT count(*)::INTEGER
  INTO v_season_count
  FROM user_accountability_season AS uas
  WHERE uas.clerk_user_id = p_clerk_user_id;

  v_season_name := 'Season ' || (GREATEST(v_season_count, 0) + 1)::TEXT;

  v_identity_snapshot := jsonb_build_object(
    'preferred_name', v_profile.preferred_name,
    'identity_anchor_text', v_identity.identity_anchor_text,
    'identity_version_id', v_identity.id,
    'captured_at', v_now
  );

  SELECT jsonb_build_object(
    'title', c.title,
    'behavior_statement', c.behavior_statement,
    'commitment_id', c.id,
    'captured_at', v_now
  )
  INTO v_goal_snapshot
  FROM v2_commitment AS c
  WHERE c.id = v_commitment_id;

  INSERT INTO user_accountability_season (
    clerk_user_id,
    commitment_id,
    identity_version_id,
    season_name,
    identity_snapshot,
    goal_snapshot,
    started_at,
    status
  )
  SELECT
    p_clerk_user_id,
    v_commitment_id,
    v_identity.id,
    v_season_name,
    v_identity_snapshot,
    v_goal_snapshot,
    v_now,
    'active'
  ON CONFLICT ON CONSTRAINT user_accountability_season_commitment_id_uniq DO NOTHING;

  SELECT uas.id
  INTO v_season_id
  FROM user_accountability_season AS uas
  WHERE uas.commitment_id = v_commitment_id;

  IF v_season_id IS NULL THEN
    RETURN QUERY SELECT 'error'::TEXT, v_commitment_id, NULL::UUID, v_commitment_was_activated, v_activated_event_inserted, v_prior_archived;
    RETURN;
  END IF;

  UPDATE user_profiles AS up
  SET identity_intake_completed_at = COALESCE(up.identity_intake_completed_at, v_now)
  WHERE up.clerk_user_id = p_clerk_user_id;

  RETURN QUERY SELECT
    'ok'::TEXT,
    v_commitment_id,
    v_season_id,
    v_commitment_was_activated,
    v_activated_event_inserted,
    v_prior_archived;
END;
$$;

REVOKE ALL ON FUNCTION public.sob_complete_onboarding_activation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sob_complete_onboarding_activation(TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.sob_complete_onboarding_activation(TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sob_complete_onboarding_activation(TEXT) TO service_role;

-- Accepted-send lifetime evidence is written in the same update that stores the provider SID.
-- The extra argument defaults to null, so a caller that does not have it still finalizes.
-- Evidence keys cannot overwrite sent_at or the provider SID.

DROP FUNCTION IF EXISTS public.tto_finalize_scheduled_daily_acceptance(uuid, uuid, text, text, text);

CREATE FUNCTION public.tto_finalize_scheduled_daily_acceptance(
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
AS $$
DECLARE
  v_row public.sms_send_events%ROWTYPE;
  v_clerk text;
  v_evidence jsonb := '{}'::jsonb;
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
  RETURN QUERY SELECT 'sent'::text, 'accepted'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.tto_finalize_scheduled_daily_acceptance(uuid, uuid, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tto_finalize_scheduled_daily_acceptance(uuid, uuid, text, text, text, jsonb)
  TO service_role;

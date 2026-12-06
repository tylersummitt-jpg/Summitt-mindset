-- A1 authoritative goal activation boundaries.
-- One forward migration. Does not drop uq_v2_commitment_one_active_per_user.
-- Does not drop uq_user_accountability_season_one_active_per_user.
-- Does not add a capacity trigger.
-- Does not replace v2_apply_goal_operation, v2_lock_member_goal_mutation,
-- or v2_coached_goal_cap.
--
-- Compatible with the currently deployed application: callers that do not
-- know v2_write_initial_cutover_goal keep working, and the one-active-goal
-- index still rejects a second active row. Replaced functions keep their
-- existing argument lists and result strings.
--
-- Recovery:
-- Keep both uq_v2_commitment_one_active_per_user and
-- uq_user_accountability_season_one_active_per_user.
-- Keep v2_write_initial_cutover_goal for as long as a deployed application
-- calls it. Drop or replace that function only after those callers have been
-- removed or rolled back.
-- Do not restore an older body of sob_complete_onboarding_activation,
-- v2_apply_guided_commitment_replace_mutation,
-- v2_apply_sms_goal_change_with_season_mutation, or
-- v2_apply_refresh_prompted_post_send_bookkeeping_mutation underneath a
-- deployed application that calls the behavior in this migration.
-- Before those callers are deployed, recovery of the four replaced functions
-- must install the production definitions verified with pg_get_functiondef.
-- Do not copy those bodies from a historical migration file. The verified
-- production pg_get_functiondef MD5 checksums are:
--   sob_complete_onboarding_activation
--     febf2b0864f19ae66db954a82435d5f3
--   v2_apply_guided_commitment_replace_mutation
--     849d7c054f4d8861c10aafcf64d25fc4
--   v2_apply_sms_goal_change_with_season_mutation
--     b73ac8defa5e4ab71e28bcfa977fe993
--   v2_apply_refresh_prompted_post_send_bookkeeping_mutation
--     eafb8e0b0820f97c9eb14f696b5ab1ab
-- Those checksums identify the previous production definitions. They are not
-- permission to install those definitions while the new callers are deployed.

-- ---------------------------------------------------------------------------
-- Onboarding completion.
-- Lock order: member mutation lock, then user_profiles, then the chosen
-- commitment row. A completed intake never activates another goal, archives
-- another season, or writes another activation event.
-- Completed intake returns the earliest member-owned activation whose
-- commitment-specific key has a season owned by that same member. Intake is
-- set once, so that earliest matched pair is the completion the caller must
-- identify. An older event without a season is not completion evidence.
-- The caller requires both returned ids before it treats the result as
-- success. A missing season after the completion writes aborts the
-- transaction instead of returning an error that would commit those writes.
-- ---------------------------------------------------------------------------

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
  v_lock TEXT;
  v_constraint TEXT;
  v_active_count INTEGER;
BEGIN
  IF p_clerk_user_id IS NULL OR length(trim(p_clerk_user_id)) = 0 THEN
    RETURN QUERY SELECT 'error'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(p_clerk_user_id);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'conflict'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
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

  -- Completed intake is a retry. The earliest matched activation is the
  -- completion that set intake. Skip an older unmatched event instead of
  -- returning conflict before a later valid pair is considered.
  IF v_profile.identity_intake_completed_at IS NOT NULL THEN
    SELECT e.commitment_id, uas.id
    INTO v_commitment_id, v_season_id
    FROM v2_commitment_event AS e
    INNER JOIN user_accountability_season AS uas
      ON uas.commitment_id = e.commitment_id
     AND uas.clerk_user_id = e.clerk_user_id
    INNER JOIN v2_commitment AS c
      ON c.id = e.commitment_id
     AND c.clerk_user_id = e.clerk_user_id
    WHERE e.clerk_user_id = p_clerk_user_id
      AND e.event_type = 'activated'
      AND e.source = 'onboarding_v2'
      AND e.idempotency_key = 'onboarding_activated:' || e.commitment_id::TEXT
    ORDER BY e.occurred_at ASC, e.id ASC
    LIMIT 1;

    IF v_commitment_id IS NULL OR v_season_id IS NULL THEN
      RETURN QUERY SELECT 'conflict'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
      RETURN;
    END IF;

    RETURN QUERY SELECT
      'ok'::TEXT,
      v_commitment_id,
      v_season_id,
      false,
      false,
      0;
    RETURN;
  END IF;

  SELECT count(*)::INTEGER
  INTO v_rows
  FROM v2_commitment AS c
  WHERE c.clerk_user_id = p_clerk_user_id
    AND c.status = 'proposed'
    AND c.member_deleted_at IS NULL;

  IF v_rows > 1 THEN
    RETURN QUERY SELECT 'ambiguous_goals'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  SELECT count(*)::INTEGER
  INTO v_active_count
  FROM v2_commitment AS c
  WHERE c.clerk_user_id = p_clerk_user_id
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  IF v_active_count > 1 THEN
    RETURN QUERY SELECT 'ambiguous_goals'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  IF v_active_count = 1 THEN
    -- Finish onboarding on the existing active goal. A leftover proposed goal
    -- stays proposed.
    SELECT c.id, c.status
    INTO v_commitment_id, v_commitment_status
    FROM v2_commitment AS c
    WHERE c.clerk_user_id = p_clerk_user_id
      AND c.status = 'active'
      AND c.member_deleted_at IS NULL
    FOR UPDATE;
  ELSIF v_rows = 1 THEN
    SELECT c.id, c.status
    INTO v_commitment_id, v_commitment_status
    FROM v2_commitment AS c
    WHERE c.clerk_user_id = p_clerk_user_id
      AND c.status = 'proposed'
      AND c.member_deleted_at IS NULL
    FOR UPDATE;

    IF v_commitment_id IS NULL THEN
      RETURN QUERY SELECT 'conflict'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
      RETURN;
    END IF;

    BEGIN
      UPDATE v2_commitment AS c
      SET status = 'active',
          started_at = v_now,
          updated_at = v_now
      WHERE c.id = v_commitment_id
        AND c.clerk_user_id = p_clerk_user_id
        AND c.status = 'proposed'
        AND c.member_deleted_at IS NULL;

      IF NOT FOUND THEN
        SELECT c.status
        INTO v_commitment_status
        FROM v2_commitment AS c
        WHERE c.id = v_commitment_id
          AND c.clerk_user_id = p_clerk_user_id;

        IF v_commitment_status IS DISTINCT FROM 'active' THEN
          RETURN QUERY SELECT 'conflict'::TEXT, v_commitment_id, NULL::UUID, false, false, 0;
          RETURN;
        END IF;
      ELSE
        v_commitment_was_activated := true;
        v_commitment_status := 'active';
      END IF;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint IS DISTINCT FROM 'uq_v2_commitment_one_active_per_user' THEN
          RAISE;
        END IF;
        RETURN QUERY SELECT 'conflict'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
        RETURN;
    END;
  ELSE
    RETURN QUERY SELECT 'no_commitment'::TEXT, NULL::UUID, NULL::UUID, false, false, 0;
    RETURN;
  END IF;

  IF v_commitment_id IS NULL OR v_commitment_status IS DISTINCT FROM 'active' THEN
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
    RAISE EXCEPTION 'onboarding_completion_season_missing'
      USING ERRCODE = 'P0001';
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

-- ---------------------------------------------------------------------------
-- Guided one-for-one replacement.
-- The member lock is taken before the successor replay read and before the
-- commitment row lock. Replay of a committed successor still returns
-- already_applied when the old row is no longer active.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.v2_apply_guided_commitment_replace_mutation(
  p_old_commitment_id UUID,
  p_clerk_user_id TEXT,
  p_new_behavior_statement TEXT,
  p_expected_old_updated_at TIMESTAMPTZ DEFAULT NULL,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS TABLE (
  result TEXT,
  old_commitment_id UUID,
  new_commitment_id UUID
)
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_old public.v2_commitment%ROWTYPE;
  v_new_id UUID;
  v_now TIMESTAMPTZ;
  v_new_behavior TEXT;
  v_created_key TEXT;
  v_activated_key TEXT;
  v_lock TEXT;
BEGIN
  v_now := coalesce(p_now, now());
  v_new_behavior := trim(coalesce(p_new_behavior_statement, ''));

  IF v_new_behavior = '' THEN
    RETURN QUERY SELECT 'error'::TEXT, p_old_commitment_id, NULL::UUID;
    RETURN;
  END IF;

  IF trim(coalesce(p_clerk_user_id, '')) <> '' THEN
    v_lock := public.v2_lock_member_goal_mutation(p_clerk_user_id);
    IF v_lock IS DISTINCT FROM 'ok' THEN
      RETURN QUERY SELECT 'error'::TEXT, p_old_commitment_id, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  -- Idempotent retry winner: replacement already exists and is currently active.
  SELECT c.id
  INTO v_new_id
  FROM public.v2_commitment c
  WHERE c.clerk_user_id = p_clerk_user_id
    AND c.status = 'active'
    AND c.supersedes_commitment_id = p_old_commitment_id
  ORDER BY c.started_at DESC
  LIMIT 1;

  IF v_new_id IS NOT NULL THEN
    RETURN QUERY SELECT 'already_applied'::TEXT, p_old_commitment_id, v_new_id;
    RETURN;
  END IF;

  SELECT *
  INTO v_old
  FROM public.v2_commitment
  WHERE id = p_old_commitment_id
    AND clerk_user_id = p_clerk_user_id
    AND status = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::TEXT, p_old_commitment_id, NULL::UUID;
    RETURN;
  END IF;

  IF p_expected_old_updated_at IS NOT NULL
     AND v_old.updated_at IS DISTINCT FROM p_expected_old_updated_at THEN
    RETURN QUERY SELECT 'state_conflict'::TEXT, p_old_commitment_id, NULL::UUID;
    RETURN;
  END IF;

  IF v_old.pending_resolution_kind IS DISTINCT FROM 'commitment_replace' THEN
    RETURN QUERY SELECT 'state_conflict'::TEXT, p_old_commitment_id, NULL::UUID;
    RETURN;
  END IF;

  -- 1) Supersede old active chapter and clear pending state atomically.
  UPDATE public.v2_commitment
  SET status = 'superseded',
      ended_at = v_now,
      pending_resolution_kind = NULL,
      pending_resolution_created_at = NULL,
      pending_resolution_expires_at = NULL,
      pending_resolution_payload = NULL,
      updated_at = v_now
  WHERE id = v_old.id;

  -- 2) Insert new active chapter with explicit lineage fields.
  INSERT INTO public.v2_commitment (
    clerk_user_id,
    status,
    title,
    commitment_type,
    behavior_statement,
    success_criteria,
    cadence_kind,
    tone_preference,
    reachability_window,
    source,
    started_at,
    updated_at,
    supersedes_commitment_id,
    evolution_kind,
    evolution_reason_code,
    pending_resolution_kind,
    pending_resolution_created_at,
    pending_resolution_expires_at,
    pending_resolution_payload
  )
  VALUES (
    v_old.clerk_user_id,
    'active',
    v_old.title,
    v_old.commitment_type,
    v_new_behavior,
    v_old.success_criteria,
    coalesce(v_old.cadence_kind, 'daily'),
    v_old.tone_preference,
    coalesce(v_old.reachability_window, '{}'::jsonb),
    'guided_resolution_v2',
    v_now,
    v_now,
    v_old.id,
    'replace',
    'guided_resolution_new',
    NULL,
    NULL,
    NULL,
    NULL
  )
  RETURNING id INTO v_new_id;

  -- 3) Canonical chapter transition events (new row).
  v_created_key := format('guided_resolution_replace_created:%s', v_new_id::TEXT);
  v_activated_key := format('guided_resolution_replace_activated:%s', v_new_id::TEXT);

  INSERT INTO public.v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    occurred_at,
    source,
    payload_json,
    idempotency_key
  )
  VALUES (
    v_new_id,
    v_old.clerk_user_id,
    'created',
    v_now,
    'guided_resolution_v2',
    jsonb_build_object(
      'supersedes_commitment_id', v_old.id,
      'evolution_kind', 'replace',
      'evolution_reason_code', 'guided_resolution_new'
    ),
    v_created_key
  );

  INSERT INTO public.v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    occurred_at,
    source,
    payload_json,
    idempotency_key
  )
  VALUES (
    v_new_id,
    v_old.clerk_user_id,
    'activated',
    v_now,
    'guided_resolution_v2',
    jsonb_build_object(
      'supersedes_commitment_id', v_old.id,
      'evolution_kind', 'replace',
      'evolution_reason_code', 'guided_resolution_new'
    ),
    v_activated_key
  );

  RETURN QUERY SELECT 'applied'::TEXT, v_old.id, v_new_id;
END;
$$;

COMMENT ON FUNCTION public.v2_apply_guided_commitment_replace_mutation(
  UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ
) IS 'Transactional wrapper for guided commitment replacement: validates active+pending replacement state, supersedes old chapter, inserts new active chapter with lineage, and writes created/activated events atomically.';

REVOKE ALL ON FUNCTION public.v2_apply_guided_commitment_replace_mutation(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_apply_guided_commitment_replace_mutation(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM anon;
REVOKE ALL ON FUNCTION public.v2_apply_guided_commitment_replace_mutation(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_guided_commitment_replace_mutation(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

-- ---------------------------------------------------------------------------
-- Saved-goal replacement with a new season chapter.
-- The member lock is taken before the idempotency replay and before either
-- row lock. Season meaning is unchanged: the effective mode remains
-- new_chapter, and an event whose commitment cannot be read still returns
-- replay_goal_unresolved.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.v2_apply_sms_goal_change_with_season_mutation(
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
  v_lock TEXT;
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

  v_lock := public.v2_lock_member_goal_mutation(p_clerk_user_id);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT
      'error'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, 'account_deletion_blocked'::TEXT;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT
      'error'::TEXT, false, p_old_commitment_id, NULL::UUID,
      false, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT,
      false, false, 'invalid_args'::TEXT;
    RETURN;
  END IF;

  -- Idempotent replay returns the goal stored on the original operation.
  -- Re-read under the member lock so the waiter observes the committed winner.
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

REVOKE ALL ON FUNCTION public.v2_apply_sms_goal_change_with_season_mutation(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_apply_sms_goal_change_with_season_mutation(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) FROM anon;
REVOKE ALL ON FUNCTION public.v2_apply_sms_goal_change_with_season_mutation(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_sms_goal_change_with_season_mutation(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) TO service_role;

-- ---------------------------------------------------------------------------
-- Refresh post-send bookkeeping.
-- The member lock is taken before the commitment row lock so this function
-- cannot hold v2_commitment and then wait on user_profiles while onboarding
-- holds user_profiles and waits on v2_commitment.
-- The scheduled bookkeeping wrapper holds only the shared deletion lock
-- before this call. That is the same first lock the member-goal helper takes.
-- Direct callers invoke this function as its own transaction.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation(
  p_commitment_id UUID,
  p_clerk_user_id TEXT,
  p_message_sid TEXT,
  p_prompt_step TEXT,
  p_prompt_kind TEXT,
  p_body_preview TEXT,
  p_next_refresh_session JSONB,
  p_expected_session_id TEXT DEFAULT NULL,
  p_expected_updated_at TIMESTAMPTZ DEFAULT NULL,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS TABLE (
  result TEXT,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_row public.v2_commitment%ROWTYPE;
  v_prompt_step TEXT;
  v_prompt_kind TEXT;
  v_message_sid TEXT;
  v_event_idempotency_key TEXT;
  v_current_session_id TEXT;
  v_next_session_id TEXT;
  v_lock TEXT;
BEGIN
  v_prompt_step := lower(trim(coalesce(p_prompt_step, '')));
  v_prompt_kind := lower(trim(coalesce(p_prompt_kind, '')));
  v_message_sid := trim(coalesce(p_message_sid, ''));
  v_next_session_id := trim(coalesce(p_next_refresh_session->>'session_id', ''));

  IF v_prompt_step NOT IN ('identity', 'commitment') THEN
    RETURN QUERY SELECT 'error'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;
  IF v_prompt_kind NOT IN ('identity_first', 'identity_reminder', 'commitment_daily') THEN
    RETURN QUERY SELECT 'error'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;
  IF v_message_sid = '' THEN
    RETURN QUERY SELECT 'error'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;
  IF p_next_refresh_session IS NULL OR jsonb_typeof(p_next_refresh_session) <> 'object' THEN
    RETURN QUERY SELECT 'error'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;
  IF v_next_session_id = '' THEN
    RETURN QUERY SELECT 'error'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF trim(coalesce(p_clerk_user_id, '')) <> '' THEN
    v_lock := public.v2_lock_member_goal_mutation(p_clerk_user_id);
    IF v_lock IS DISTINCT FROM 'ok' THEN
      RETURN QUERY SELECT 'error'::TEXT, NULL::TIMESTAMPTZ;
      RETURN;
    END IF;
  END IF;

  SELECT *
  INTO v_row
  FROM public.v2_commitment
  WHERE id = p_commitment_id
    AND clerk_user_id = p_clerk_user_id
    AND status = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF p_expected_updated_at IS NOT NULL
     AND v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'state_conflict'::TEXT, v_row.updated_at;
    RETURN;
  END IF;

  IF p_expected_session_id IS NOT NULL AND trim(p_expected_session_id) <> '' THEN
    IF v_row.refresh_session IS NULL OR jsonb_typeof(v_row.refresh_session) <> 'object' THEN
      RETURN QUERY SELECT 'state_conflict'::TEXT, v_row.updated_at;
      RETURN;
    END IF;
    v_current_session_id := trim(coalesce(v_row.refresh_session->>'session_id', ''));
    IF v_current_session_id = '' OR v_current_session_id <> trim(p_expected_session_id) THEN
      RETURN QUERY SELECT 'state_conflict'::TEXT, v_row.updated_at;
      RETURN;
    END IF;
  END IF;

  v_event_idempotency_key := format(
    'v2_coaching_refresh_prompted:%s:%s:%s:%s',
    p_commitment_id::TEXT,
    v_next_session_id,
    v_prompt_step,
    v_message_sid
  );

  IF EXISTS (
    SELECT 1
    FROM public.v2_commitment_event
    WHERE idempotency_key = v_event_idempotency_key
  ) THEN
    RETURN QUERY SELECT 'already_applied'::TEXT, v_row.updated_at;
    RETURN;
  END IF;

  INSERT INTO public.v2_refresh_outbound_intent_snapshot (
    commitment_id,
    clerk_user_id,
    message_sid,
    refresh_session_id,
    refresh_step,
    prompt_kind,
    body_preview,
    intended_next_refresh_session,
    expected_session_id,
    expected_updated_at,
    source_wrapped_at
  )
  VALUES (
    p_commitment_id,
    p_clerk_user_id,
    v_message_sid,
    v_next_session_id,
    v_prompt_step,
    v_prompt_kind,
    left(coalesce(p_body_preview, ''), 160),
    p_next_refresh_session,
    nullif(trim(coalesce(p_expected_session_id, '')), ''),
    p_expected_updated_at,
    p_now
  )
  ON CONFLICT (commitment_id, refresh_session_id, refresh_step, message_sid) DO NOTHING;

  UPDATE public.v2_commitment
  SET refresh_session = p_next_refresh_session,
      commitment_refresh_last_prompted_at = CASE
        WHEN v_prompt_kind = 'commitment_daily' THEN p_now
        ELSE commitment_refresh_last_prompted_at
      END,
      updated_at = p_now
  WHERE id = p_commitment_id
  RETURNING v2_commitment.updated_at INTO v_row.updated_at;

  IF v_prompt_kind = 'identity_first' OR v_prompt_kind = 'identity_reminder' THEN
    UPDATE public.user_profiles
    SET identity_refresh_last_prompted_at = p_now
    WHERE clerk_user_id = p_clerk_user_id;
  END IF;

  INSERT INTO public.v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    occurred_at,
    source,
    payload_json,
    idempotency_key
  )
  VALUES (
    p_commitment_id,
    p_clerk_user_id,
    'coaching_refresh_prompted',
    p_now,
    'sms_v2_accountability',
    jsonb_build_object(
      'session_id', v_next_session_id,
      'step', v_prompt_step,
      'message_sid', v_message_sid,
      'body_preview', left(coalesce(p_body_preview, ''), 160)
    ),
    v_event_idempotency_key
  );

  RETURN QUERY SELECT 'applied'::TEXT, v_row.updated_at;
END;
$$;

COMMENT ON FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, TIMESTAMPTZ
) IS 'Transactional wrapper for post-send refresh bookkeeping: validates state, stores deterministic outbound intent snapshot, writes refresh_session progression, updates prompted timestamps, and inserts coaching_refresh_prompted atomically.';

REVOKE ALL ON FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM anon;
REVOKE ALL ON FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_refresh_prompted_post_send_bookkeeping_mutation(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

-- ---------------------------------------------------------------------------
-- Initial cutover and operator backfill only.
-- Not a general goal operation. The caller cannot choose columns, status, or
-- source. Zero active goals can be established. One active goal follows the
-- existing no-op or empty-statement repair. More than one active goal is not
-- modified.
-- Lock order: member mutation lock, then the active commitment row.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.v2_write_initial_cutover_goal(
  p_operation TEXT,
  p_clerk_user_id TEXT,
  p_commitment_id UUID DEFAULT NULL,
  p_title TEXT DEFAULT NULL,
  p_behavior_statement TEXT DEFAULT NULL,
  p_success_criteria TEXT DEFAULT NULL,
  p_supersedes_commitment_id UUID DEFAULT NULL,
  p_evolution_kind TEXT DEFAULT NULL,
  p_evolution_reason_code TEXT DEFAULT NULL,
  p_evolution_notes TEXT DEFAULT NULL
)
RETURNS TABLE (
  outcome TEXT,
  commitment_id UUID
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_clerk TEXT := trim(coalesce(p_clerk_user_id, ''));
  v_operation TEXT := trim(coalesce(p_operation, ''));
  v_title TEXT := coalesce(p_title, '');
  v_behavior TEXT := coalesce(p_behavior_statement, '');
  v_lock TEXT;
  v_active_count INTEGER;
  v_row v2_commitment%ROWTYPE;
  v_id UUID;
  v_constraint TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF v_operation NOT IN (
    'cutover_establish',
    'backfill_activate_proposed',
    'backfill_insert',
    'backfill_repair_empty'
  ) OR v_clerk = '' THEN
    RETURN QUERY SELECT 'invalid_input'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_operation = 'cutover_establish'
     AND (length(trim(v_title)) = 0 OR length(trim(v_behavior)) = 0) THEN
    RETURN QUERY SELECT 'invalid_input'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_operation = 'backfill_activate_proposed' AND p_commitment_id IS NULL THEN
    RETURN QUERY SELECT 'invalid_input'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_operation = 'backfill_insert'
     AND (length(trim(v_title)) = 0 OR length(trim(v_behavior)) = 0) THEN
    RETURN QUERY SELECT 'invalid_input'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_operation = 'backfill_repair_empty'
     AND (p_commitment_id IS NULL OR length(trim(v_behavior)) = 0) THEN
    RETURN QUERY SELECT 'invalid_input'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::TEXT, NULL::UUID;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'invalid_input'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  SELECT count(*)::INTEGER
  INTO v_active_count
  FROM v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  IF v_active_count > 1 THEN
    RETURN QUERY SELECT 'ambiguous_active'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_operation = 'cutover_establish' THEN
    IF v_active_count = 1 THEN
      SELECT *
      INTO v_row
      FROM v2_commitment AS c
      WHERE c.clerk_user_id = v_clerk
        AND c.status = 'active'
        AND c.member_deleted_at IS NULL
      FOR UPDATE;

      IF NOT FOUND THEN
        RETURN QUERY SELECT 'not_found'::TEXT, NULL::UUID;
        RETURN;
      END IF;

      IF length(trim(coalesce(v_row.behavior_statement, ''))) > 0 THEN
        RETURN QUERY SELECT 'already_active'::TEXT, v_row.id;
        RETURN;
      END IF;

      UPDATE v2_commitment AS c
      SET title = v_title,
          behavior_statement = v_behavior,
          success_criteria = p_success_criteria,
          updated_at = v_now,
          source = 'cutover_v1'
      WHERE c.id = v_row.id
        AND c.clerk_user_id = v_clerk
        AND c.status = 'active'
        AND c.member_deleted_at IS NULL
        AND length(trim(coalesce(c.behavior_statement, ''))) = 0
      RETURNING c.id INTO v_id;

      IF v_id IS NULL THEN
        RETURN QUERY SELECT 'already_active'::TEXT, v_row.id;
        RETURN;
      END IF;

      INSERT INTO v2_commitment_event (
        commitment_id,
        clerk_user_id,
        event_type,
        source,
        payload_json,
        idempotency_key
      )
      VALUES (
        v_id,
        v_clerk,
        'activated',
        'cutover_v1',
        jsonb_build_object(
          'source', 'legacy_cutover',
          'action', 'commitment_created_or_repaired'
        ),
        'cutover_commitment_activated:' || v_id::TEXT
      )
      ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

      RETURN QUERY SELECT 'repaired'::TEXT, v_id;
      RETURN;
    END IF;

    BEGIN
      INSERT INTO v2_commitment (
        clerk_user_id,
        status,
        title,
        commitment_type,
        behavior_statement,
        success_criteria,
        cadence_kind,
        tone_preference,
        reachability_window,
        source,
        accountability_phase
      )
      VALUES (
        v_clerk,
        'active',
        v_title,
        'accountability',
        v_behavior,
        p_success_criteria,
        'daily',
        NULL,
        '{}'::jsonb,
        'cutover_v1',
        'active_accountability'
      )
      RETURNING id INTO v_id;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint IS DISTINCT FROM 'uq_v2_commitment_one_active_per_user' THEN
          RAISE;
        END IF;

        SELECT *
        INTO v_row
        FROM v2_commitment AS c
        WHERE c.clerk_user_id = v_clerk
          AND c.status = 'active'
          AND c.member_deleted_at IS NULL
        FOR UPDATE;

        IF NOT FOUND THEN
          RAISE;
        END IF;

        IF length(trim(coalesce(v_row.behavior_statement, ''))) > 0 THEN
          RETURN QUERY SELECT 'already_active'::TEXT, v_row.id;
          RETURN;
        END IF;

        UPDATE v2_commitment AS c
        SET title = v_title,
            behavior_statement = v_behavior,
            success_criteria = p_success_criteria,
            updated_at = v_now,
            source = 'cutover_v1'
        WHERE c.id = v_row.id
          AND c.clerk_user_id = v_clerk
          AND c.status = 'active'
          AND length(trim(coalesce(c.behavior_statement, ''))) = 0
        RETURNING c.id INTO v_id;

        IF v_id IS NULL THEN
          RETURN QUERY SELECT 'already_active'::TEXT, v_row.id;
          RETURN;
        END IF;

        INSERT INTO v2_commitment_event (
          commitment_id,
          clerk_user_id,
          event_type,
          source,
          payload_json,
          idempotency_key
        )
        VALUES (
          v_id,
          v_clerk,
          'activated',
          'cutover_v1',
          jsonb_build_object(
            'source', 'legacy_cutover',
            'action', 'commitment_created_or_repaired'
          ),
          'cutover_commitment_activated:' || v_id::TEXT
        )
        ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

        RETURN QUERY SELECT 'repaired'::TEXT, v_id;
        RETURN;
    END;

    INSERT INTO v2_commitment_event (
      commitment_id,
      clerk_user_id,
      event_type,
      source,
      payload_json,
      idempotency_key
    )
    VALUES (
      v_id,
      v_clerk,
      'activated',
      'cutover_v1',
      jsonb_build_object(
        'source', 'legacy_cutover',
        'action', 'commitment_created_or_repaired'
      ),
      'cutover_commitment_activated:' || v_id::TEXT
    )
    ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    RETURN QUERY SELECT 'inserted'::TEXT, v_id;
    RETURN;
  END IF;

  IF v_operation = 'backfill_activate_proposed' THEN
    IF v_active_count = 1 THEN
      SELECT c.id
      INTO v_id
      FROM v2_commitment AS c
      WHERE c.clerk_user_id = v_clerk
        AND c.status = 'active'
        AND c.member_deleted_at IS NULL;
      RETURN QUERY SELECT 'already_active'::TEXT, v_id;
      RETURN;
    END IF;

    BEGIN
      UPDATE v2_commitment AS c
      SET status = 'active',
          started_at = v_now,
          updated_at = v_now
      WHERE c.id = p_commitment_id
        AND c.clerk_user_id = v_clerk
        AND c.status = 'proposed'
        AND c.member_deleted_at IS NULL
      RETURNING c.id INTO v_id;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint IS DISTINCT FROM 'uq_v2_commitment_one_active_per_user' THEN
          RAISE;
        END IF;
        SELECT c.id
        INTO v_id
        FROM v2_commitment AS c
        WHERE c.clerk_user_id = v_clerk
          AND c.status = 'active'
          AND c.member_deleted_at IS NULL;
        IF v_id IS NULL THEN
          RAISE;
        END IF;
        RETURN QUERY SELECT 'already_active'::TEXT, v_id;
        RETURN;
    END;

    IF v_id IS NULL THEN
      RETURN QUERY SELECT 'not_found'::TEXT, NULL::UUID;
      RETURN;
    END IF;

    INSERT INTO v2_commitment_event (
      commitment_id,
      clerk_user_id,
      event_type,
      source,
      payload_json,
      idempotency_key
    )
    VALUES (
      v_id,
      v_clerk,
      'activated',
      'cutover_backfill_v1',
      '{}'::jsonb,
      'cutover_backfill_activated:' || v_id::TEXT
    )
    ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    RETURN QUERY SELECT 'activated'::TEXT, v_id;
    RETURN;
  END IF;

  IF v_operation = 'backfill_repair_empty' THEN
    SELECT *
    INTO v_row
    FROM v2_commitment AS c
    WHERE c.id = p_commitment_id
      AND c.clerk_user_id = v_clerk
      AND c.status = 'active'
      AND c.member_deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND OR v_active_count <> 1 THEN
      IF v_active_count > 1 THEN
        RETURN QUERY SELECT 'ambiguous_active'::TEXT, NULL::UUID;
        RETURN;
      END IF;
      RETURN QUERY SELECT 'not_found'::TEXT, NULL::UUID;
      RETURN;
    END IF;

    IF length(trim(coalesce(v_row.behavior_statement, ''))) > 0 THEN
      RETURN QUERY SELECT 'already_filled'::TEXT, v_row.id;
      RETURN;
    END IF;

    UPDATE v2_commitment AS c
    SET behavior_statement = left(trim(v_behavior), 4000),
        updated_at = v_now
    WHERE c.id = v_row.id
      AND c.clerk_user_id = v_clerk
      AND c.status = 'active'
      AND c.member_deleted_at IS NULL
      AND length(trim(coalesce(c.behavior_statement, ''))) = 0
    RETURNING c.id INTO v_id;

    IF v_id IS NULL THEN
      RETURN QUERY SELECT 'already_filled'::TEXT, v_row.id;
      RETURN;
    END IF;

    RETURN QUERY SELECT 'repaired'::TEXT, v_id;
    RETURN;
  END IF;

  -- backfill_insert
  IF v_active_count = 1 THEN
    SELECT c.id
    INTO v_id
    FROM v2_commitment AS c
    WHERE c.clerk_user_id = v_clerk
      AND c.status = 'active'
      AND c.member_deleted_at IS NULL;
    RETURN QUERY SELECT 'already_active'::TEXT, v_id;
    RETURN;
  END IF;

  IF p_supersedes_commitment_id IS NOT NULL THEN
    PERFORM 1
    FROM v2_commitment AS c
    WHERE c.id = p_supersedes_commitment_id
      AND c.clerk_user_id = v_clerk;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'not_found'::TEXT, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  BEGIN
    INSERT INTO v2_commitment (
      clerk_user_id,
      status,
      title,
      commitment_type,
      behavior_statement,
      success_criteria,
      cadence_kind,
      tone_preference,
      reachability_window,
      source,
      supersedes_commitment_id,
      evolution_kind,
      evolution_reason_code,
      evolution_notes,
      started_at,
      updated_at
    )
    VALUES (
      v_clerk,
      'active',
      left(trim(v_title), 200),
      'accountability',
      left(trim(v_behavior), 4000),
      p_success_criteria,
      'daily',
      NULL,
      '{}'::jsonb,
      'cutover_backfill_v1',
      p_supersedes_commitment_id,
      p_evolution_kind,
      p_evolution_reason_code,
      p_evolution_notes,
      v_now,
      v_now
    )
    RETURNING id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IS DISTINCT FROM 'uq_v2_commitment_one_active_per_user' THEN
        RAISE;
      END IF;
      SELECT c.id
      INTO v_id
      FROM v2_commitment AS c
      WHERE c.clerk_user_id = v_clerk
        AND c.status = 'active'
        AND c.member_deleted_at IS NULL;
      IF v_id IS NULL THEN
        RAISE;
      END IF;
      RETURN QUERY SELECT 'already_active'::TEXT, v_id;
      RETURN;
  END;

  INSERT INTO v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    source,
    payload_json,
    idempotency_key
  )
  VALUES
    (
      v_id,
      v_clerk,
      'created',
      'cutover_backfill_v1',
      '{}'::jsonb,
      'cutover_backfill:' || v_id::TEXT || ':created'
    ),
    (
      v_id,
      v_clerk,
      'activated',
      'cutover_backfill_v1',
      '{}'::jsonb,
      'cutover_backfill:' || v_id::TEXT || ':activated'
    )
  ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  RETURN QUERY SELECT 'inserted'::TEXT, v_id;
END;
$$;

COMMENT ON FUNCTION public.v2_write_initial_cutover_goal(
  TEXT, TEXT, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT
) IS 'Locked initial-goal writer for legacy cutover and operator backfill. Operations: cutover_establish, backfill_activate_proposed, backfill_insert, backfill_repair_empty. Does not complete onboarding, change identity, or create seasons.';

REVOKE ALL ON FUNCTION public.v2_write_initial_cutover_goal(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_write_initial_cutover_goal(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.v2_write_initial_cutover_goal(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_write_initial_cutover_goal(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT) TO service_role;

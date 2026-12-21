-- Atomic onboarding identity save and exact Review acknowledgment.
-- Depends on 20261218120000_sob_save_onboarding_commitment.sql for
-- v2_commitment_intake.review_binding and sob_onboarding_review_binding.
-- Does not add a table or column. Does not grant PUBLIC, anon, or authenticated execution.
-- Identity invalidation clears acknowledgment and binding together in the same transaction.
-- Review acknowledges only the displayed proposal facts under the member goal lock.

CREATE FUNCTION public.sob_save_onboarding_identity(
  p_clerk_user_id text,
  p_start_kind text,
  p_expected_version_id uuid,
  p_expected_preferred_name text,
  p_expected_identity_anchor text,
  p_expected_identity_updated_at timestamptz,
  p_expected_ingredient_ids jsonb,
  p_expected_other_text text,
  p_expected_intake_origin text,
  p_expected_use_mine_anyway boolean,
  p_expected_important_people jsonb,
  p_expected_responsibility text,
  p_preferred_name text,
  p_identity_anchor text,
  p_ingredient_ids jsonb,
  p_other_text text,
  p_intake_origin text,
  p_use_mine_anyway boolean,
  p_clarity_score smallint,
  p_important_people jsonb,
  p_responsibility text,
  p_replace_important_people boolean
)
RETURNS TABLE (
  result text,
  version_id uuid,
  identity_anchor_text text,
  replayed boolean,
  approval_invalidated boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $sob_save_onboarding_identity$
#variable_conflict use_column
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''), v_ws);
  v_lock text;
  v_profile public.user_profiles%ROWTYPE;
  v_identity public.user_identity_version%ROWTYPE;
  v_commitment public.v2_commitment%ROWTYPE;
  v_intake public.v2_commitment_intake%ROWTYPE;
  v_now timestamptz := now();
  v_rows integer;
  v_profile_found boolean := false;
  v_identity_found boolean := false;
  v_intake_found boolean := false;
  v_active_identity_count integer;
  v_proposed_count integer;
  v_active_count integer;
  v_preferred text := btrim(regexp_replace(coalesce(p_preferred_name, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_anchor text := btrim(regexp_replace(coalesce(p_identity_anchor, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_other text := nullif(btrim(coalesce(p_other_text, ''), v_ws), '');
  v_origin text := btrim(coalesce(p_intake_origin, ''), v_ws);
  v_expected_preferred text := btrim(regexp_replace(coalesce(p_expected_preferred_name, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_anchor text := btrim(regexp_replace(coalesce(p_expected_identity_anchor, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_other text := nullif(btrim(coalesce(p_expected_other_text, ''), v_ws), '');
  v_expected_origin text := btrim(coalesce(p_expected_intake_origin, ''), v_ws);
  v_responsibility text := nullif(btrim(regexp_replace(coalesce(p_responsibility, ''), '[' || v_ws || ']+', ' ', 'g')), '');
  v_expected_responsibility text := nullif(btrim(regexp_replace(coalesce(p_expected_responsibility, ''), '[' || v_ws || ']+', ' ', 'g')), '');
  v_ingredients jsonb := coalesce(p_ingredient_ids, '[]'::jsonb);
  v_expected_ingredients jsonb := coalesce(p_expected_ingredient_ids, '[]'::jsonb);
  v_people jsonb := coalesce(p_important_people, '[]'::jsonb);
  v_expected_people jsonb := coalesce(p_expected_important_people, '[]'::jsonb);
  v_locked_people jsonb := '[]'::jsonb;
  v_locked_editable_people jsonb := '[]'::jsonb;
  v_requested_editable_people jsonb := '[]'::jsonb;
  v_expected_editable_people jsonb := '[]'::jsonb;
  v_people_changed boolean := false;
  v_changed_types text[] := ARRAY[]::text[];
  v_people_type text;
  v_locked_group jsonb := '[]'::jsonb;
  v_requested_group jsonb := '[]'::jsonb;
  v_remove_count integer := 0;
  v_insert_count integer := 0;
  v_people_summary text;
  v_result_people jsonb := '[]'::jsonb;
  v_new_id uuid;
  v_content_changed boolean := false;
  v_start_matches boolean := false;
  v_invalidated boolean := false;
BEGIN
  IF v_clerk = '' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  IF p_start_kind IS DISTINCT FROM 'empty' AND p_start_kind IS DISTINCT FROM 'existing' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  IF v_preferred = ''
     OR v_anchor = ''
     OR v_origin NOT IN ('user_written', 'generated', 'template')
     OR p_use_mine_anyway IS NULL
     OR p_replace_important_people IS NULL
     OR (p_replace_important_people IS TRUE AND p_important_people IS NULL)
     OR jsonb_typeof(v_ingredients) IS DISTINCT FROM 'array'
     OR jsonb_typeof(v_people) IS DISTINCT FROM 'array'
     OR (p_clarity_score IS NOT NULL AND (p_clarity_score < 0 OR p_clarity_score > 100)) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  IF p_start_kind = 'empty' THEN
    IF p_expected_version_id IS NOT NULL
       OR jsonb_typeof(v_expected_people) IS DISTINCT FROM 'array' THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;
  ELSE
    IF p_expected_version_id IS NULL
       OR p_expected_identity_updated_at IS NULL
       OR v_expected_preferred = ''
       OR v_expected_anchor = ''
       OR v_expected_origin NOT IN ('user_written', 'generated', 'template')
       OR p_expected_use_mine_anyway IS NULL
       OR jsonb_typeof(v_expected_ingredients) IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_expected_people) IS DISTINCT FROM 'array' THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'error'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_profile
  FROM public.user_profiles AS up
  WHERE up.clerk_user_id = v_clerk
  FOR UPDATE;
  v_profile_found := FOUND;

  IF v_profile_found AND v_profile.identity_intake_completed_at IS NOT NULL THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  SELECT count(*)
  INTO v_active_identity_count
  FROM public.user_identity_version AS uiv
  WHERE uiv.clerk_user_id = v_clerk
    AND uiv.is_active = true;

  IF v_active_identity_count > 1 THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  IF v_active_identity_count = 1 THEN
    SELECT *
    INTO v_identity
    FROM public.user_identity_version AS uiv
    WHERE uiv.clerk_user_id = v_clerk
      AND uiv.is_active = true
    FOR UPDATE;
    v_identity_found := FOUND;
    IF NOT v_identity_found OR v_identity.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;
  END IF;

  IF v_profile_found
     AND v_profile.active_identity_version_id IS NOT NULL
     AND (NOT v_identity_found OR v_profile.active_identity_version_id IS DISTINCT FROM v_identity.id) THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.important_people AS ip
  WHERE ip.clerk_user_id = v_clerk
  ORDER BY ip.id
  FOR UPDATE;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'display_name', btrim(ip.display_name, v_ws),
        'relationship_type', ip.relationship_type
      )
      ORDER BY btrim(ip.display_name, v_ws), ip.relationship_type, ip.id
    ),
    '[]'::jsonb
  )
  INTO v_locked_people
  FROM public.important_people AS ip
  WHERE ip.clerk_user_id = v_clerk
    AND ip.source = 'onboarding'
    AND ip.is_active = true
    AND ip.removed_at IS NULL;

  PERFORM 1
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
  ORDER BY c.id
  FOR UPDATE;

  SELECT count(*)
  INTO v_active_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  IF v_active_count > 0 THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  SELECT count(*)
  INTO v_proposed_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'proposed'
    AND c.member_deleted_at IS NULL;

  IF v_proposed_count > 1 THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  IF v_proposed_count = 1 THEN
    SELECT *
    INTO v_commitment
    FROM public.v2_commitment AS c
    WHERE c.clerk_user_id = v_clerk
      AND c.status = 'proposed'
      AND c.member_deleted_at IS NULL;

    IF NOT FOUND OR v_commitment.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    IF v_commitment.source IS DISTINCT FROM 'onboarding_v2'
       OR v_commitment.commitment_type IS DISTINCT FROM 'accountability'
       OR v_commitment.cadence_kind IS DISTINCT FROM 'daily'
       OR v_commitment.ended_at IS NOT NULL
       OR v_commitment.accountability_phase IS DISTINCT FROM 'active_accountability' THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    SELECT *
    INTO v_intake
    FROM public.v2_commitment_intake AS i
    WHERE i.commitment_id = v_commitment.id
    FOR UPDATE;
    v_intake_found := FOUND;

    IF v_intake_found AND v_intake.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'display_name', btrim(ip.display_name, v_ws),
        'relationship_type', ip.relationship_type
      )
      ORDER BY btrim(ip.display_name, v_ws), ip.relationship_type, ip.id
    ),
    '[]'::jsonb
  )
  INTO v_locked_editable_people
  FROM public.important_people AS ip
  WHERE ip.clerk_user_id = v_clerk
    AND ip.source = 'onboarding'
    AND ip.is_active = true
    AND ip.removed_at IS NULL
    AND ip.relationship_type IN ('spouse_partner', 'child', 'grandchild', 'team_player_staff');

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'display_name', btrim(elem->>'display_name', v_ws),
        'relationship_type', elem->>'relationship_type'
      )
      ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
    ),
    '[]'::jsonb
  )
  INTO v_requested_editable_people
  FROM jsonb_array_elements(v_people) AS elem
  WHERE elem->>'relationship_type' IN ('spouse_partner', 'child', 'grandchild', 'team_player_staff');

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'display_name', btrim(elem->>'display_name', v_ws),
        'relationship_type', elem->>'relationship_type'
      )
      ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
    ),
    '[]'::jsonb
  )
  INTO v_expected_editable_people
  FROM jsonb_array_elements(v_expected_people) AS elem
  WHERE elem->>'relationship_type' IN ('spouse_partner', 'child', 'grandchild', 'team_player_staff');

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_people) AS elem
    WHERE jsonb_typeof(elem) IS DISTINCT FROM 'object'
       OR btrim(coalesce(elem->>'display_name', ''), v_ws) = ''
       OR coalesce(elem->>'relationship_type', '') NOT IN (
         'spouse_partner', 'child', 'grandchild', 'team_player_staff', 'family_member', 'other'
       )
  ) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  -- New or deliberately edited team values use the same 120-character contract as
  -- the application. An unchanged historical original may exceed that newer limit.
  -- Length is counted in Unicode characters after the same whitespace trim.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_people) AS elem
    WHERE elem->>'relationship_type' = 'team_player_staff'
      AND char_length(btrim(coalesce(elem->>'display_name', ''), v_ws)) > 120
      AND NOT EXISTS (
        SELECT 1
        FROM public.important_people AS ip
        WHERE ip.clerk_user_id = v_clerk
          AND ip.source = 'onboarding'
          AND ip.is_active = true
          AND ip.removed_at IS NULL
          AND ip.relationship_type = 'team_player_staff'
          AND btrim(ip.display_name, v_ws) = btrim(elem->>'display_name', v_ws)
      )
  ) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_expected_people) AS elem
    WHERE jsonb_typeof(elem) IS DISTINCT FROM 'object'
       OR btrim(coalesce(elem->>'display_name', ''), v_ws) = ''
       OR coalesce(elem->>'relationship_type', '') NOT IN (
         'spouse_partner', 'child', 'grandchild', 'team_player_staff', 'family_member', 'other'
       )
  ) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  FOREACH v_people_type IN ARRAY ARRAY['spouse_partner', 'child', 'grandchild', 'team_player_staff']
  LOOP
    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'display_name', btrim(ip.display_name, v_ws),
          'relationship_type', ip.relationship_type
        )
        ORDER BY btrim(ip.display_name, v_ws), ip.relationship_type
      ),
      '[]'::jsonb
    )
    INTO v_locked_group
    FROM public.important_people AS ip
    WHERE ip.clerk_user_id = v_clerk
      AND ip.source = 'onboarding'
      AND ip.is_active = true
      AND ip.removed_at IS NULL
      AND ip.relationship_type = v_people_type;

    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'display_name', btrim(elem->>'display_name', v_ws),
          'relationship_type', elem->>'relationship_type'
        )
        ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
      ),
      '[]'::jsonb
    )
    INTO v_requested_group
    FROM jsonb_array_elements(v_people) AS elem
    WHERE elem->>'relationship_type' = v_people_type;

    IF v_locked_group IS DISTINCT FROM v_requested_group THEN
      v_changed_types := array_append(v_changed_types, v_people_type);
    END IF;
  END LOOP;

  IF p_start_kind = 'empty' AND NOT v_identity_found THEN
    IF (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'display_name', btrim(elem->>'display_name', v_ws),
            'relationship_type', elem->>'relationship_type'
          )
          ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(v_locked_people) AS elem
    ) IS DISTINCT FROM (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'display_name', btrim(elem->>'display_name', v_ws),
            'relationship_type', elem->>'relationship_type'
          )
          ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(v_expected_people) AS elem
    ) THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    IF (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'display_name', btrim(elem->>'display_name', v_ws),
            'relationship_type', elem->>'relationship_type'
          )
          ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(v_locked_people) AS elem
      WHERE elem->>'relationship_type' IN ('family_member', 'other')
    ) IS DISTINCT FROM (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'display_name', btrim(elem->>'display_name', v_ws),
            'relationship_type', elem->>'relationship_type'
          )
          ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(v_people) AS elem
      WHERE elem->>'relationship_type' IN ('family_member', 'other')
    ) THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;
  END IF;

  IF p_start_kind = 'empty'
     AND v_identity_found
     AND p_replace_important_people IS FALSE
     AND p_expected_version_id IS NULL
     AND p_expected_identity_updated_at IS NULL
     AND p_important_people IS NOT NULL
     AND jsonb_typeof(p_important_people) = 'array'
     AND jsonb_array_length(p_important_people) = 0
     AND p_expected_important_people IS NOT NULL
     AND jsonb_typeof(p_expected_important_people) = 'array'
     AND jsonb_array_length(p_expected_important_people) = 0 THEN
    v_changed_types := ARRAY[]::text[];
  END IF;

  v_people_changed := coalesce(array_length(v_changed_types, 1), 0) > 0;
  IF v_people_changed AND p_replace_important_people IS NOT TRUE THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
    RETURN;
  END IF;

  IF v_people_changed THEN
    IF 'spouse_partner' = ANY (v_changed_types) THEN
      IF (
        SELECT count(*)
        FROM public.important_people AS ip
        WHERE ip.clerk_user_id = v_clerk
          AND ip.source = 'onboarding'
          AND ip.is_active = true
          AND ip.removed_at IS NULL
          AND ip.relationship_type = 'spouse_partner'
      ) > 1
      OR (
        SELECT count(*)
        FROM jsonb_array_elements(v_people) AS elem
        WHERE elem->>'relationship_type' = 'spouse_partner'
      ) > 1 THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
        RETURN;
      END IF;
    END IF;

    IF 'team_player_staff' = ANY (v_changed_types) THEN
      IF (
        SELECT count(*)
        FROM public.important_people AS ip
        WHERE ip.clerk_user_id = v_clerk
          AND ip.source = 'onboarding'
          AND ip.is_active = true
          AND ip.removed_at IS NULL
          AND ip.relationship_type = 'team_player_staff'
      ) > 1
      OR (
        SELECT count(*)
        FROM jsonb_array_elements(v_people) AS elem
        WHERE elem->>'relationship_type' = 'team_player_staff'
      ) > 1 THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
        RETURN;
      END IF;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM (
        SELECT btrim(ip.display_name, v_ws) AS display_name, ip.relationship_type, count(*) AS n
        FROM public.important_people AS ip
        WHERE ip.clerk_user_id = v_clerk
          AND ip.source = 'onboarding'
          AND ip.is_active = true
          AND ip.removed_at IS NULL
          AND ip.relationship_type = ANY (v_changed_types)
        GROUP BY 1, 2
      ) AS locked_counts
      FULL OUTER JOIN (
        SELECT btrim(elem->>'display_name', v_ws) AS display_name, elem->>'relationship_type' AS relationship_type, count(*) AS n
        FROM jsonb_array_elements(v_people) AS elem
        WHERE elem->>'relationship_type' = ANY (v_changed_types)
        GROUP BY 1, 2
      ) AS requested_counts
        ON locked_counts.display_name = requested_counts.display_name
       AND locked_counts.relationship_type = requested_counts.relationship_type
      WHERE coalesce(locked_counts.n, 0) IS DISTINCT FROM coalesce(requested_counts.n, 0)
        AND (coalesce(locked_counts.n, 0) > 1 OR coalesce(requested_counts.n, 0) > 1)
    ) THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;
  END IF;

  IF v_identity_found THEN
    IF NOT v_profile_found
       OR v_profile.active_identity_version_id IS DISTINCT FROM v_identity.id
       OR btrim(regexp_replace(coalesce(v_profile.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'))
            IS DISTINCT FROM btrim(regexp_replace(coalesce(v_identity.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g')) THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    IF p_start_kind = 'existing'
       AND p_expected_version_id IS DISTINCT FROM v_identity.id THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    v_content_changed :=
      btrim(regexp_replace(coalesce(v_profile.preferred_name, ''), '[' || v_ws || ']+', ' ', 'g')) IS DISTINCT FROM v_preferred
      OR btrim(regexp_replace(coalesce(v_identity.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g')) IS DISTINCT FROM v_anchor
      OR coalesce(v_identity.ingredient_ids, '[]'::jsonb) IS DISTINCT FROM v_ingredients
      OR nullif(btrim(coalesce(v_identity.other_text, ''), v_ws), '') IS DISTINCT FROM v_other
      OR v_identity.intake_origin IS DISTINCT FROM v_origin
      OR v_identity.use_mine_anyway IS DISTINCT FROM p_use_mine_anyway
      OR v_people_changed
      OR (
        v_responsibility IS NOT NULL
        AND nullif(btrim(regexp_replace(coalesce(v_profile.responsibility, ''), '[' || v_ws || ']+', ' ', 'g')), '')
          IS DISTINCT FROM v_responsibility
      );

    IF NOT v_content_changed THEN
      RETURN QUERY SELECT 'ok'::text, v_identity.id, v_anchor, true, false;
      RETURN;
    END IF;

    IF p_start_kind = 'empty' THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    v_start_matches :=
      v_identity.id IS NOT DISTINCT FROM p_expected_version_id
      AND v_identity.updated_at IS NOT DISTINCT FROM p_expected_identity_updated_at
      AND btrim(regexp_replace(coalesce(v_profile.preferred_name, ''), '[' || v_ws || ']+', ' ', 'g')) IS NOT DISTINCT FROM v_expected_preferred
      AND btrim(regexp_replace(coalesce(v_identity.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g')) IS NOT DISTINCT FROM v_expected_anchor
      AND coalesce(v_identity.ingredient_ids, '[]'::jsonb) IS NOT DISTINCT FROM v_expected_ingredients
      AND nullif(btrim(coalesce(v_identity.other_text, ''), v_ws), '') IS NOT DISTINCT FROM v_expected_other
      AND v_identity.intake_origin IS NOT DISTINCT FROM v_expected_origin
      AND v_identity.use_mine_anyway IS NOT DISTINCT FROM p_expected_use_mine_anyway
      AND v_locked_people IS NOT DISTINCT FROM (
        SELECT coalesce(
          jsonb_agg(
            jsonb_build_object(
              'display_name', btrim(elem->>'display_name', v_ws),
              'relationship_type', elem->>'relationship_type'
            )
            ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
          ),
          '[]'::jsonb
        )
        FROM jsonb_array_elements(v_expected_people) AS elem
      )
      AND nullif(btrim(regexp_replace(coalesce(v_profile.responsibility, ''), '[' || v_ws || ']+', ' ', 'g')), '')
        IS NOT DISTINCT FROM v_expected_responsibility;

    IF NOT v_start_matches THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.sob_onboarding_finish_acceptance AS a
      WHERE a.clerk_user_id = v_clerk AND a.verified_at IS NULL
    ) THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    UPDATE public.user_identity_version AS uiv
    SET
      identity_anchor_text = v_anchor,
      intake_origin = v_origin,
      ingredient_ids = v_ingredients,
      other_text = v_other,
      use_mine_anyway = p_use_mine_anyway,
      clarity_score = p_clarity_score,
      updated_at = v_now
    WHERE uiv.id = v_identity.id
      AND uiv.clerk_user_id = v_clerk
      AND uiv.is_active = true;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_update_version';
    END IF;
  ELSE
    IF p_start_kind = 'existing' THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.user_identity_version AS uiv
      WHERE uiv.clerk_user_id = v_clerk
    ) THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.sob_onboarding_finish_acceptance AS a
      WHERE a.clerk_user_id = v_clerk AND a.verified_at IS NULL
    ) THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, false, false;
      RETURN;
    END IF;

    INSERT INTO public.user_identity_version (
      clerk_user_id,
      version_number,
      identity_anchor_text,
      intake_origin,
      ingredient_ids,
      other_text,
      use_mine_anyway,
      clarity_score,
      is_active
    ) VALUES (
      v_clerk,
      1,
      v_anchor,
      v_origin,
      v_ingredients,
      v_other,
      p_use_mine_anyway,
      p_clarity_score,
      true
    )
    RETURNING id INTO v_new_id;

    IF v_new_id IS NULL THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_insert_version';
    END IF;

    SELECT *
    INTO v_identity
    FROM public.user_identity_version AS uiv
    WHERE uiv.id = v_new_id
      AND uiv.clerk_user_id = v_clerk
      AND uiv.is_active = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_insert_version_postcondition';
    END IF;
    v_content_changed := true;
  END IF;

  IF v_people_changed THEN
    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'display_name', btrim(ip.display_name, v_ws),
          'relationship_type', ip.relationship_type
        )
        ORDER BY btrim(ip.display_name, v_ws), ip.relationship_type, ip.id
      ),
      '[]'::jsonb
    )
    INTO v_result_people
    FROM public.important_people AS ip
    WHERE ip.clerk_user_id = v_clerk
      AND ip.source = 'onboarding'
      AND ip.is_active = true
      AND ip.removed_at IS NULL
      AND (
        ip.relationship_type IN ('family_member', 'other')
        OR (
          ip.relationship_type IN ('spouse_partner', 'child', 'grandchild', 'team_player_staff')
          AND NOT (ip.relationship_type = ANY (v_changed_types))
        )
      );

    v_result_people := v_result_people || coalesce(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'display_name', btrim(elem->>'display_name', v_ws),
            'relationship_type', elem->>'relationship_type'
          )
          ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
        )
        FROM jsonb_array_elements(v_requested_editable_people) AS elem
        WHERE elem->>'relationship_type' = ANY (v_changed_types)
      ),
      '[]'::jsonb
    );
    v_people_summary := NULL;
    IF jsonb_array_length(v_result_people) > 0 THEN
      v_people_summary := public.sob_onboarding_people_summary(v_result_people);
    END IF;
  ELSIF v_profile_found THEN
    v_people_summary := v_profile.people_summary;
  END IF;

  IF v_profile_found THEN
    UPDATE public.user_profiles AS up
    SET
      preferred_name = v_preferred,
      identity_anchor_text = v_anchor,
      active_identity_version_id = v_identity.id,
      identity_source = 'onboarding_identity_anchor_v1',
      identity_last_confirmed_at = v_now,
      identity_refresh_due_at = v_now + interval '75 days',
      people_summary = CASE
        WHEN v_people_changed THEN v_people_summary
        ELSE up.people_summary
      END,
      responsibility = CASE
        WHEN v_responsibility IS NOT NULL THEN v_responsibility
        ELSE up.responsibility
      END
    WHERE up.clerk_user_id = v_clerk;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_update_profile';
    END IF;
  ELSE
    INSERT INTO public.user_profiles (
      clerk_user_id,
      preferred_name,
      identity_anchor_text,
      active_identity_version_id,
      identity_source,
      identity_last_confirmed_at,
      identity_refresh_due_at,
      people_summary,
      responsibility
    ) VALUES (
      v_clerk,
      v_preferred,
      v_anchor,
      v_identity.id,
      'onboarding_identity_anchor_v1',
      v_now,
      v_now + interval '75 days',
      CASE WHEN v_people_changed THEN v_people_summary ELSE NULL END,
      v_responsibility
    );

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_insert_profile';
    END IF;
  END IF;

  IF v_people_changed THEN
    SELECT count(*)
    INTO v_remove_count
    FROM public.important_people AS ip
    WHERE ip.clerk_user_id = v_clerk
      AND ip.source = 'onboarding'
      AND ip.is_active IS TRUE
      AND ip.removed_at IS NULL
      AND ip.relationship_type = ANY (v_changed_types)
      AND (
        SELECT count(*)
        FROM jsonb_array_elements(v_people) AS elem
        WHERE elem->>'relationship_type' = ip.relationship_type
          AND btrim(elem->>'display_name', v_ws) = btrim(ip.display_name, v_ws)
      ) < (
        SELECT count(*)
        FROM public.important_people AS locked
        WHERE locked.clerk_user_id = v_clerk
          AND locked.source = 'onboarding'
          AND locked.is_active IS TRUE
          AND locked.removed_at IS NULL
          AND locked.relationship_type = ip.relationship_type
          AND btrim(locked.display_name, v_ws) = btrim(ip.display_name, v_ws)
      );

    UPDATE public.important_people AS ip
    SET
      is_active = false,
      removed_at = v_now,
      updated_at = v_now
    WHERE ip.clerk_user_id = v_clerk
      AND ip.source = 'onboarding'
      AND ip.is_active IS TRUE
      AND ip.removed_at IS NULL
      AND ip.relationship_type = ANY (v_changed_types)
      AND (
        SELECT count(*)
        FROM jsonb_array_elements(v_people) AS elem
        WHERE elem->>'relationship_type' = ip.relationship_type
          AND btrim(elem->>'display_name', v_ws) = btrim(ip.display_name, v_ws)
      ) < (
        SELECT count(*)
        FROM public.important_people AS locked
        WHERE locked.clerk_user_id = v_clerk
          AND locked.source = 'onboarding'
          AND locked.is_active IS TRUE
          AND locked.removed_at IS NULL
          AND locked.relationship_type = ip.relationship_type
          AND btrim(locked.display_name, v_ws) = btrim(ip.display_name, v_ws)
      );

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows IS DISTINCT FROM v_remove_count THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_replace_people';
    END IF;

    SELECT coalesce(sum(greatest(requested.n - coalesce(kept.n, 0), 0)), 0)
    INTO v_insert_count
    FROM (
      SELECT btrim(elem->>'display_name', v_ws) AS display_name, elem->>'relationship_type' AS relationship_type, count(*) AS n
      FROM jsonb_array_elements(v_people) AS elem
      WHERE elem->>'relationship_type' = ANY (v_changed_types)
        AND btrim(coalesce(elem->>'display_name', ''), v_ws) <> ''
      GROUP BY 1, 2
    ) AS requested
    LEFT JOIN (
      SELECT btrim(ip.display_name, v_ws) AS display_name, ip.relationship_type, count(*) AS n
      FROM public.important_people AS ip
      WHERE ip.clerk_user_id = v_clerk
        AND ip.source = 'onboarding'
        AND ip.is_active = true
        AND ip.removed_at IS NULL
        AND ip.relationship_type = ANY (v_changed_types)
      GROUP BY 1, 2
    ) AS kept
      ON kept.display_name = requested.display_name
     AND kept.relationship_type = requested.relationship_type;

    IF v_insert_count > 0 THEN
      INSERT INTO public.important_people (
        clerk_user_id,
        display_name,
        relationship_type,
        source,
        is_private,
        is_active
      )
      SELECT
        v_clerk,
        requested.display_name,
        requested.relationship_type,
        'onboarding',
        true,
        true
      FROM (
        SELECT btrim(elem->>'display_name', v_ws) AS display_name, elem->>'relationship_type' AS relationship_type, count(*) AS n
        FROM jsonb_array_elements(v_people) AS elem
        WHERE elem->>'relationship_type' = ANY (v_changed_types)
          AND btrim(coalesce(elem->>'display_name', ''), v_ws) <> ''
        GROUP BY 1, 2
      ) AS requested
      LEFT JOIN (
        SELECT btrim(ip.display_name, v_ws) AS display_name, ip.relationship_type, count(*) AS n
        FROM public.important_people AS ip
        WHERE ip.clerk_user_id = v_clerk
          AND ip.source = 'onboarding'
          AND ip.is_active = true
          AND ip.removed_at IS NULL
          AND ip.relationship_type = ANY (v_changed_types)
        GROUP BY 1, 2
      ) AS kept
        ON kept.display_name = requested.display_name
       AND kept.relationship_type = requested.relationship_type
      CROSS JOIN LATERAL generate_series(1, greatest(requested.n - coalesce(kept.n, 0), 0)) AS gs(n)
      WHERE requested.n > coalesce(kept.n, 0);

      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows IS DISTINCT FROM v_insert_count THEN
        RAISE EXCEPTION 'sob_save_onboarding_identity_insert_people';
      END IF;
    END IF;

    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'display_name', btrim(ip.display_name, v_ws),
          'relationship_type', ip.relationship_type
        )
        ORDER BY btrim(ip.display_name, v_ws), ip.relationship_type, ip.id
      ),
      '[]'::jsonb
    )
    INTO v_locked_people
    FROM public.important_people AS ip
    WHERE ip.clerk_user_id = v_clerk
      AND ip.source = 'onboarding'
      AND ip.is_active = true
      AND ip.removed_at IS NULL;

    IF (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'display_name', btrim(elem->>'display_name', v_ws),
            'relationship_type', elem->>'relationship_type'
          )
          ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(v_locked_people) AS elem
    ) IS DISTINCT FROM (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'display_name', btrim(elem->>'display_name', v_ws),
            'relationship_type', elem->>'relationship_type'
          )
          ORDER BY btrim(elem->>'display_name', v_ws), elem->>'relationship_type'
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(v_people) AS elem
    ) THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_people_postcondition';
    END IF;
  END IF;

  IF v_content_changed AND v_intake_found THEN
    UPDATE public.v2_commitment_intake AS i
    SET
      review_acknowledged_at = NULL,
      review_binding = NULL,
      updated_at = v_now
    WHERE i.commitment_id = v_commitment.id
      AND i.clerk_user_id = v_clerk;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_invalidate_review';
    END IF;
    v_invalidated := true;
  END IF;

  SELECT *
  INTO v_identity
  FROM public.user_identity_version AS uiv
  WHERE uiv.id = v_identity.id
    AND uiv.clerk_user_id = v_clerk
    AND uiv.is_active = true
    AND btrim(regexp_replace(coalesce(uiv.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g')) = v_anchor;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sob_save_onboarding_identity_version_postcondition';
  END IF;

  SELECT *
  INTO v_profile
  FROM public.user_profiles AS up
  WHERE up.clerk_user_id = v_clerk
    AND up.active_identity_version_id = v_identity.id
    AND btrim(regexp_replace(coalesce(up.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g')) = v_anchor
    AND btrim(regexp_replace(coalesce(up.preferred_name, ''), '[' || v_ws || ']+', ' ', 'g')) = v_preferred;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sob_save_onboarding_identity_profile_postcondition';
  END IF;

  IF v_invalidated THEN
    SELECT *
    INTO v_intake
    FROM public.v2_commitment_intake AS i
    WHERE i.commitment_id = v_commitment.id
      AND i.clerk_user_id = v_clerk
      AND i.review_acknowledged_at IS NULL
      AND i.review_binding IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sob_save_onboarding_identity_invalidation_postcondition';
    END IF;
  END IF;

  RETURN QUERY SELECT 'ok'::text, v_identity.id, v_anchor, false, v_invalidated;
END;
$sob_save_onboarding_identity$;

CREATE FUNCTION public.sob_onboarding_people_summary(p_people jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $sob_onboarding_people_summary$
DECLARE
  v_spouse integer := 0;
  v_child integer := 0;
  v_grandchild integer := 0;
  v_team integer := 0;
  v_family integer := 0;
  v_other integer := 0;
  v_parts text[] := ARRAY[]::text[];
  v_last text;
  v_elem jsonb;
BEGIN
  IF p_people IS NULL OR jsonb_typeof(p_people) IS DISTINCT FROM 'array' THEN
    RETURN NULL;
  END IF;
  IF jsonb_array_length(p_people) = 0 THEN
    RETURN NULL;
  END IF;

  FOR v_elem IN SELECT value FROM jsonb_array_elements(p_people)
  LOOP
    IF v_elem->>'relationship_type' = 'spouse_partner' THEN
      v_spouse := v_spouse + 1;
    ELSIF v_elem->>'relationship_type' = 'child' THEN
      v_child := v_child + 1;
    ELSIF v_elem->>'relationship_type' = 'grandchild' THEN
      v_grandchild := v_grandchild + 1;
    ELSIF v_elem->>'relationship_type' = 'team_player_staff' THEN
      v_team := v_team + 1;
    ELSIF v_elem->>'relationship_type' = 'family_member' THEN
      v_family := v_family + 1;
    ELSIF v_elem->>'relationship_type' = 'other' THEN
      v_other := v_other + 1;
    END IF;
  END LOOP;

  IF v_spouse > 0 THEN
    v_parts := array_append(
      v_parts,
      CASE WHEN v_spouse = 1 THEN 'a spouse/partner'::text ELSE 'spouse/partner'::text END
    );
  END IF;
  IF v_child > 0 THEN
    v_parts := array_append(
      v_parts,
      CASE WHEN v_child = 1 THEN '1 child'::text ELSE (v_child::text || ' children')::text END
    );
  END IF;
  IF v_grandchild > 0 THEN
    v_parts := array_append(
      v_parts,
      CASE WHEN v_grandchild = 1 THEN '1 grandchild'::text ELSE (v_grandchild::text || ' grandchildren')::text END
    );
  END IF;
  IF v_team > 0 THEN
    v_parts := array_append(v_parts, 'your team'::text);
  END IF;
  IF v_family > 0 AND v_spouse = 0 THEN
    v_parts := array_append(v_parts, 'family'::text);
  END IF;
  IF v_other > 0 AND coalesce(array_length(v_parts, 1), 0) = 0 THEN
    v_parts := array_append(v_parts, 'the people who matter to you'::text);
  END IF;

  IF coalesce(array_length(v_parts, 1), 0) = 0 THEN
    RETURN NULL;
  END IF;
  IF array_length(v_parts, 1) = 1 THEN
    RETURN 'Showing up for ' || v_parts[1];
  END IF;
  v_last := v_parts[array_length(v_parts, 1)];
  v_parts := v_parts[1:array_length(v_parts, 1) - 1];
  RETURN 'Showing up for ' || array_to_string(v_parts, ', ') || ' and ' || v_last;
END;
$sob_onboarding_people_summary$;

CREATE FUNCTION public.sob_acknowledge_onboarding_review(
  p_clerk_user_id text,
  p_expected_commitment_id uuid,
  p_expected_identity_version_id uuid,
  p_expected_identity_anchor text,
  p_expected_identity_updated_at timestamptz,
  p_expected_title text,
  p_expected_behavior_statement text,
  p_expected_selected_area_id text,
  p_expected_selected_template_id text,
  p_expected_intake_origin text,
  p_expected_use_mine_anyway boolean,
  p_expected_approval_state text,
  p_expected_review_acknowledged_at timestamptz,
  p_expected_review_binding text
)
RETURNS TABLE (
  result text,
  commitment_id uuid,
  replayed boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $sob_acknowledge_onboarding_review$
#variable_conflict use_column
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''), v_ws);
  v_lock text;
  v_profile public.user_profiles%ROWTYPE;
  v_identity public.user_identity_version%ROWTYPE;
  v_commitment public.v2_commitment%ROWTYPE;
  v_intake public.v2_commitment_intake%ROWTYPE;
  v_coherence public.goal_coherence_log%ROWTYPE;
  v_now timestamptz := now();
  v_rows integer;
  v_proposed_count integer;
  v_active_count integer;
  v_event_count integer;
  v_created_count integer;
  v_locked_anchor text;
  v_expected_anchor text := btrim(regexp_replace(coalesce(p_expected_identity_anchor, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_title text := btrim(regexp_replace(coalesce(p_expected_title, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_behavior text := btrim(regexp_replace(coalesce(p_expected_behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_area text := btrim(coalesce(p_expected_selected_area_id, ''), v_ws);
  v_expected_template text := nullif(btrim(coalesce(p_expected_selected_template_id, ''), v_ws), '');
  v_expected_origin text := btrim(coalesce(p_expected_intake_origin, ''), v_ws);
  v_expected_binding text := nullif(btrim(coalesce(p_expected_review_binding, ''), v_ws), '');
  v_binding text;
  v_facts_match boolean := false;
  v_approval_matches boolean := false;
BEGIN
  IF v_clerk = ''
     OR p_expected_commitment_id IS NULL
     OR p_expected_identity_version_id IS NULL
     OR p_expected_identity_updated_at IS NULL
     OR v_expected_anchor = ''
     OR v_expected_title = ''
     OR v_expected_behavior = ''
     OR v_expected_area = ''
     OR v_expected_origin NOT IN ('user_written', 'generated', 'template', 'recommended')
     OR p_expected_use_mine_anyway IS NULL
     OR p_expected_approval_state IS NULL
     OR p_expected_approval_state NOT IN ('null', 'present') THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF p_expected_approval_state = 'null' AND p_expected_review_acknowledged_at IS NOT NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;
  IF p_expected_approval_state = 'present' AND p_expected_review_acknowledged_at IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, false;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'error'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_profile
  FROM public.user_profiles AS up
  WHERE up.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_profile.identity_intake_completed_at IS NOT NULL THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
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
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, false;
    RETURN;
  END IF;

  v_locked_anchor := btrim(regexp_replace(coalesce(v_identity.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'));
  IF v_locked_anchor = '' THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF btrim(regexp_replace(coalesce(v_profile.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'))
       IS DISTINCT FROM v_locked_anchor THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
  ORDER BY c.id
  FOR UPDATE;

  SELECT count(*)
  INTO v_active_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  IF v_active_count > 0 THEN
    RETURN QUERY SELECT 'active_goal'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT count(*)
  INTO v_proposed_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'proposed'
    AND c.member_deleted_at IS NULL;

  IF v_proposed_count IS DISTINCT FROM 1 THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_commitment
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'proposed'
    AND c.member_deleted_at IS NULL;

  IF NOT FOUND
     OR v_commitment.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_commitment.id IS DISTINCT FROM p_expected_commitment_id THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT count(*)
  INTO v_event_count
  FROM public.v2_commitment_event AS e
  WHERE e.commitment_id = v_commitment.id;

  SELECT count(*)
  INTO v_created_count
  FROM public.v2_commitment_event AS e
  WHERE e.commitment_id = v_commitment.id
    AND e.clerk_user_id = v_clerk
    AND e.event_type = 'created'
    AND e.source = 'onboarding_v2'
    AND e.idempotency_key = 'onboarding_commitment_created:' || v_commitment.id::text;

  IF v_event_count IS DISTINCT FROM 1 OR v_created_count IS DISTINCT FROM 1 THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_intake
  FROM public.v2_commitment_intake AS i
  WHERE i.commitment_id = v_commitment.id
  FOR UPDATE;

  IF NOT FOUND OR v_intake.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_coherence
  FROM public.goal_coherence_log AS g
  WHERE g.commitment_id = v_commitment.id
  FOR UPDATE;

  IF NOT FOUND OR v_coherence.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  v_facts_match :=
    v_identity.id IS NOT DISTINCT FROM p_expected_identity_version_id
    AND v_identity.updated_at IS NOT DISTINCT FROM p_expected_identity_updated_at
    AND v_locked_anchor IS NOT DISTINCT FROM v_expected_anchor
    AND btrim(regexp_replace(coalesce(v_commitment.title, ''), '[' || v_ws || ']+', ' ', 'g')) = v_expected_title
    AND btrim(regexp_replace(coalesce(v_commitment.behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g')) = v_expected_behavior
    AND v_intake.selected_area_id IS NOT DISTINCT FROM v_expected_area
    AND nullif(btrim(coalesce(v_intake.selected_template_id, ''), v_ws), '') IS NOT DISTINCT FROM v_expected_template
    AND v_intake.intake_origin IS NOT DISTINCT FROM v_expected_origin
    AND v_intake.use_mine_anyway IS NOT DISTINCT FROM p_expected_use_mine_anyway
    AND v_intake.identity_version_id IS NOT DISTINCT FROM v_identity.id
    AND v_coherence.identity_version_id IS NOT DISTINCT FROM v_identity.id;

  IF NOT v_facts_match THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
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

  IF v_binding IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_intake.review_acknowledged_at IS NOT NULL
     AND v_intake.review_binding IS NOT NULL
     AND v_intake.review_binding IS NOT DISTINCT FROM v_binding THEN
    RETURN QUERY SELECT 'ok'::text, v_commitment.id, true;
    RETURN;
  END IF;

  IF p_expected_approval_state = 'null' THEN
    v_approval_matches :=
      v_intake.review_acknowledged_at IS NULL
      AND v_intake.review_binding IS NOT DISTINCT FROM v_expected_binding;
  ELSE
    v_approval_matches :=
      v_intake.review_acknowledged_at IS NOT DISTINCT FROM p_expected_review_acknowledged_at
      AND v_intake.review_binding IS NOT DISTINCT FROM v_expected_binding;
  END IF;

  IF NOT v_approval_matches THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.sob_onboarding_finish_acceptance AS a
    WHERE a.clerk_user_id = v_clerk AND a.verified_at IS NULL
  ) THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
    RETURN;
  END IF;

  UPDATE public.v2_commitment_intake AS i
  SET
    review_acknowledged_at = v_now,
    review_binding = v_binding,
    updated_at = v_now
  WHERE i.commitment_id = v_commitment.id
    AND i.clerk_user_id = v_clerk
    AND i.identity_version_id = v_identity.id;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'sob_acknowledge_onboarding_review_update';
  END IF;

  SELECT *
  INTO v_intake
  FROM public.v2_commitment_intake AS i
  WHERE i.commitment_id = v_commitment.id
    AND i.clerk_user_id = v_clerk
    AND i.review_acknowledged_at IS NOT NULL
    AND i.review_binding IS NOT DISTINCT FROM v_binding
    AND i.identity_version_id = v_identity.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sob_acknowledge_onboarding_review_postcondition';
  END IF;

  RETURN QUERY SELECT 'ok'::text, v_commitment.id, false;
END;
$sob_acknowledge_onboarding_review$;

COMMENT ON FUNCTION public.sob_save_onboarding_identity(
  text, text, uuid, text, text, timestamptz, jsonb, text, text, boolean, jsonb, text,
  text, text, jsonb, text, text, boolean, smallint, jsonb, text, boolean
) IS
  'Atomically save onboarding identity for the authenticated member. Takes v2_lock_member_goal_mutation first. An identical retry returns the same version without invalidating approval. A real reviewed-content change invalidates acknowledgment and binding together. Does not trust browser content as authorization.';

COMMENT ON FUNCTION public.sob_onboarding_people_summary(jsonb) IS
  'Safe people_summary mirror matching the onboarding identity save. Stores relationship counts, not display names.';

COMMENT ON FUNCTION public.sob_acknowledge_onboarding_review(
  text, uuid, uuid, text, timestamptz, text, text, text, text, text, boolean, text, timestamptz, text
) IS
  'Acknowledge Review only for the displayed member, identity, and proposal facts. A valid duplicate leaves the timestamp alone. A stale or conflicting request writes nothing.';

REVOKE ALL ON FUNCTION public.sob_onboarding_people_summary(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sob_onboarding_people_summary(jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.sob_onboarding_people_summary(jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sob_onboarding_people_summary(jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.sob_save_onboarding_identity(
  text, text, uuid, text, text, timestamptz, jsonb, text, text, boolean, jsonb, text,
  text, text, jsonb, text, text, boolean, smallint, jsonb, text, boolean
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sob_save_onboarding_identity(
  text, text, uuid, text, text, timestamptz, jsonb, text, text, boolean, jsonb, text,
  text, text, jsonb, text, text, boolean, smallint, jsonb, text, boolean
) FROM anon;
REVOKE ALL ON FUNCTION public.sob_save_onboarding_identity(
  text, text, uuid, text, text, timestamptz, jsonb, text, text, boolean, jsonb, text,
  text, text, jsonb, text, text, boolean, smallint, jsonb, text, boolean
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sob_save_onboarding_identity(
  text, text, uuid, text, text, timestamptz, jsonb, text, text, boolean, jsonb, text,
  text, text, jsonb, text, text, boolean, smallint, jsonb, text, boolean
) TO service_role;

REVOKE ALL ON FUNCTION public.sob_acknowledge_onboarding_review(
  text, uuid, uuid, text, timestamptz, text, text, text, text, text, boolean, text, timestamptz, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sob_acknowledge_onboarding_review(
  text, uuid, uuid, text, timestamptz, text, text, text, text, text, boolean, text, timestamptz, text
) FROM anon;
REVOKE ALL ON FUNCTION public.sob_acknowledge_onboarding_review(
  text, uuid, uuid, text, timestamptz, text, text, text, text, text, boolean, text, timestamptz, text
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sob_acknowledge_onboarding_review(
  text, uuid, uuid, text, timestamptz, text, text, text, text, text, boolean, text, timestamptz, text
) TO service_role;

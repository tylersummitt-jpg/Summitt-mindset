-- Universal reversible goal-day completion.
-- Replaces only the eligibility gates in three existing functions.
-- Signatures, owners, volatility, invoker security, search_path, and grants stay the same.
-- Active or paused, daily or non_daily, and not member-deleted may use the existing checkbox path.
-- Completed, abandoned, superseded, proposed, deleted, null, and any other value stay rejected.
-- No new function, table, column, index, policy, or status.
--
-- Apply this file as one transaction. In the Supabase SQL editor:
--   BEGIN;
--   -- this file
--   COMMIT;
-- A failure before COMMIT leaves the previous function bodies in place.
-- CREATE OR REPLACE does not change existing grants. The REVOKE and GRANT
-- statements below repeat the current service-role-only privilege.

CREATE OR REPLACE FUNCTION public.v2_goal_day_completion_snapshot(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_day_key date,
  p_day_start timestamptz,
  p_day_end timestamptz,
  p_daily_accomplishment_id text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_goal_day_snapshot$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_daily text := trim(coalesce(p_daily_accomplishment_id, ''));
  v_goal public.v2_commitment%ROWTYPE;
  v_daily_key text;
  v_goal_line text;
  v_qual text;
  v_occupant text;
  v_departed text;
  v_active jsonb;
  v_restore jsonb;
  v_active_count integer;
  v_circle_hidden_count integer;
  v_lifetime integer;
BEGIN
  IF v_clerk = '' OR p_commitment_id IS NULL OR p_day_key IS NULL OR v_daily = '' THEN
    RETURN NULL;
  END IF;

  SELECT *
  INTO v_goal
  FROM public.v2_commitment AS c
  WHERE c.id = p_commitment_id
    AND c.clerk_user_id = v_clerk;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_daily_key := 'win_v1:accomplishment:'
    || char_length(v_clerk)::text || ':' || v_clerk || ':'
    || char_length(v_daily)::text || ':' || v_daily;

  v_goal_line := concat_ws(
    E'\x1f',
    'goal',
    coalesce(v_goal.status, ''),
    coalesce(v_goal.cadence_kind, ''),
    coalesce(v_goal.behavior_statement, ''),
    coalesce(v_goal.title, ''),
    coalesce(v_goal.overarching_objective, ''),
    coalesce(v_goal.objective_posture, ''),
    public.v2_timestamptz_stamp(v_goal.member_deleted_at),
    public.v2_timestamptz_stamp(v_goal.updated_at)
  );

  SELECT coalesce(string_agg(
    concat_ws(
      E'\x1f',
      'qual',
      w.id::text,
      coalesce(w.status, ''),
      coalesce(w.hidden_reason, ''),
      public.v2_timestamptz_stamp(w.updated_at),
      coalesce(w.occurred_local_date::text, ''),
      coalesce(w.commitment_id::text, ''),
      coalesce(w.idempotency_key, '')
    ),
    E'\x1e' ORDER BY w.id
  ), '')
  INTO v_qual
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.commitment_id = p_commitment_id
    AND w.win_kind = 'goal_win'
    AND (
      public.v2_win_qualifies_for_goal_day(
        w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
      )
    );

  SELECT coalesce(string_agg(
    concat_ws(
      E'\x1f',
      'occupant',
      w.id::text,
      coalesce(w.status, ''),
      coalesce(w.hidden_reason, ''),
      public.v2_timestamptz_stamp(w.updated_at),
      coalesce(w.occurred_local_date::text, ''),
      coalesce(w.commitment_id::text, ''),
      coalesce(w.win_kind, '')
    ),
    E'\x1e' ORDER BY w.id
  ), '')
  INTO v_occupant
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.idempotency_key = v_daily_key;

  SELECT coalesce(string_agg(
    concat_ws(
      E'\x1f',
      'departed',
      w.id::text,
      coalesce(w.status, ''),
      coalesce(w.hidden_reason, ''),
      public.v2_timestamptz_stamp(w.updated_at),
      coalesce(w.occurred_local_date::text, ''),
      coalesce(w.commitment_id::text, '')
    ),
    E'\x1e' ORDER BY w.id
  ), '')
  INTO v_departed
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.id IN (
      SELECT r.win_id
      FROM public.v2_win_revision AS r
      WHERE r.clerk_user_id = v_clerk
        AND r.previous_commitment_id = p_commitment_id
        AND r.win_id IS NOT NULL
        -- Repeated beside the helper so the partial revision indexes can be used.
        -- The helper still decides qualification. A null helper result does not match.
        AND (
          r.previous_occurred_local_date = p_day_key
          OR (
            r.previous_occurred_local_date IS NULL
            AND r.previous_occurred_at >= p_day_start
            AND r.previous_occurred_at < p_day_end
          )
        )
        AND public.v2_win_qualifies_for_goal_day(
          r.previous_occurred_local_date,
          r.previous_occurred_at,
          p_day_key,
          p_day_start,
          p_day_end
        )
    )
    AND (
      w.commitment_id IS NOT DISTINCT FROM p_commitment_id
      AND w.win_kind IS NOT DISTINCT FROM 'goal_win'
      AND public.v2_win_qualifies_for_goal_day(
        w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
      )
    ) IS NOT TRUE;

  SELECT count(*)::integer
  INTO v_active_count
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.commitment_id = p_commitment_id
    AND w.win_kind = 'goal_win'
    AND w.status = 'active'
    AND (
      public.v2_win_qualifies_for_goal_day(
        w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
      )
    );

  SELECT count(*)::integer
  INTO v_circle_hidden_count
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.commitment_id = p_commitment_id
    AND w.win_kind = 'goal_win'
    AND w.status = 'hidden'
    AND w.hidden_reason = 'daily_completion_unchecked'
    AND (
      public.v2_win_qualifies_for_goal_day(
        w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
      )
    );

  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'id', picked.id,
      'updated_at', picked.updated_at,
      'display_title', picked.display_title
    )
    ORDER BY picked.occurred_at, picked.id
  ), '[]'::jsonb)
  INTO v_active
  FROM (
    SELECT w.id, public.v2_timestamptz_stamp(w.updated_at) AS updated_at, w.display_title, w.occurred_at
    FROM public.v2_win AS w
    WHERE w.clerk_user_id = v_clerk
      AND w.commitment_id = p_commitment_id
      AND w.win_kind = 'goal_win'
      AND w.status = 'active'
      AND (
        public.v2_win_qualifies_for_goal_day(
          w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
        )
      )
  ) AS picked;

  v_restore := NULL;
  IF v_active_count = 0 AND v_circle_hidden_count = 1 THEN
    SELECT jsonb_build_object(
      'id', w.id,
      'updated_at', public.v2_timestamptz_stamp(w.updated_at)
    )
    INTO v_restore
    FROM public.v2_win AS w
    WHERE w.clerk_user_id = v_clerk
      AND w.commitment_id = p_commitment_id
      AND w.win_kind = 'goal_win'
      AND w.status = 'hidden'
      AND w.hidden_reason = 'daily_completion_unchecked'
      AND (
        public.v2_win_qualifies_for_goal_day(
          w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
        )
      );
  END IF;

  SELECT count(*)::integer
  INTO v_lifetime
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.commitment_id = p_commitment_id
    AND w.win_kind = 'goal_win'
    AND w.status = 'active';

  RETURN jsonb_build_object(
    'fingerprint', md5(concat_ws(E'\x1e', v_goal_line, v_qual, v_occupant, v_departed)),
    'checked', v_active_count > 0,
    'qualifying_count', v_active_count,
    'active', v_active,
    'restore', v_restore,
    'active_goal_win_count', v_lifetime,
    'goal', jsonb_build_object(
      'id', v_goal.id,
      'behavior_statement', v_goal.behavior_statement,
      'title', v_goal.title,
      'overarching_objective', v_goal.overarching_objective,
      'objective_posture', v_goal.objective_posture,
      'cadence_kind', v_goal.cadence_kind,
      'status', v_goal.status,
      'updated_at', public.v2_timestamptz_stamp(v_goal.updated_at),
      'eligible', (
        v_goal.member_deleted_at IS NULL
        AND v_goal.status IN ('active', 'paused')
        AND v_goal.cadence_kind IN ('daily', 'non_daily')
      ) IS TRUE
    )
  );
END;
$v2_goal_day_snapshot$;

COMMENT ON FUNCTION public.v2_goal_day_completion_snapshot(text, uuid, date, timestamptz, timestamptz, text) IS
  'Authoritative goal-day picture for one member. The goal object is the same row hashed into the fingerprint. Fingerprint includes goal wording and purpose, qualifying wins of every status, the deterministic daily-id occupant, and wins revised off this day.';

REVOKE ALL ON FUNCTION public.v2_goal_day_completion_snapshot(text, uuid, date, timestamptz, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_goal_day_completion_snapshot(text, uuid, date, timestamptz, timestamptz, text) FROM anon;
REVOKE ALL ON FUNCTION public.v2_goal_day_completion_snapshot(text, uuid, date, timestamptz, timestamptz, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_goal_day_completion_snapshot(text, uuid, date, timestamptz, timestamptz, text) TO service_role;

CREATE OR REPLACE FUNCTION public.v2_set_goal_day_completion(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_day_key date,
  p_today date,
  p_mode text,
  p_desired text,
  p_day_start timestamptz,
  p_day_end timestamptz,
  p_occurred_at timestamptz,
  p_daily_accomplishment_id text,
  p_fingerprint text,
  p_win_id uuid,
  p_expected_win_updated_at timestamptz,
  p_action_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_set_goal_day$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_mode text := trim(coalesce(p_mode, ''));
  v_desired text := trim(coalesce(p_desired, ''));
  v_daily text := trim(coalesce(p_daily_accomplishment_id, ''));
  v_fingerprint text := trim(coalesce(p_fingerprint, ''));
  v_action text := trim(coalesce(p_action_id, ''));
  v_lock text;
  v_goal public.v2_commitment%ROWTYPE;
  v_daily_key text;
  v_snap jsonb;
  v_row public.v2_win%ROWTYPE;
  v_active_count integer;
  v_circle_count integer;
  v_acc text;
  v_action_fact text;
  v_title text;
  v_outcome text;
  v_result_win uuid;
  v_result_status text;
  v_result_event uuid;
  v_uuid_re text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
BEGIN
  IF v_clerk = ''
     OR p_commitment_id IS NULL
     OR p_day_key IS NULL
     OR p_today IS NULL
     OR v_mode NOT IN ('today', 'selected')
     OR v_desired NOT IN ('checked', 'unchecked')
     OR p_day_start IS NULL
     OR p_day_end IS NULL
     OR p_occurred_at IS NULL
     OR v_daily = ''
     OR char_length(v_daily) > 128
     OR v_fingerprint !~ '^[0-9a-f]{32}$'
     OR extract(year FROM p_day_key) < 1
     OR extract(year FROM p_today) < 1
  THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'invalid_input');
  END IF;

  IF p_day_end <= p_day_start
     OR p_day_end > p_day_start + interval '25 hours'
     OR p_day_end < p_day_start + interval '23 hours'
     OR p_occurred_at < p_day_start
     OR p_occurred_at >= p_day_end
  THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'invalid_day');
  END IF;

  IF p_day_key > p_today THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'future');
  END IF;

  IF v_mode = 'today' AND p_day_key IS DISTINCT FROM p_today THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'stale_today');
  END IF;

  IF p_win_id IS NOT NULL AND p_expected_win_updated_at IS NULL THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'invalid_input');
  END IF;

  IF v_desired = 'checked' AND p_win_id IS NULL AND v_action !~ v_uuid_re THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'invalid_input');
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'account_deletion_blocked');
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'invalid_input');
  END IF;

  SELECT *
  INTO v_goal
  FROM public.v2_commitment AS c
  WHERE c.id = p_commitment_id
    AND c.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'not_found');
  END IF;

  IF v_goal.member_deleted_at IS NOT NULL
     OR (v_goal.status IS DISTINCT FROM 'active' AND v_goal.status IS DISTINCT FROM 'paused')
     OR (v_goal.cadence_kind IS DISTINCT FROM 'daily' AND v_goal.cadence_kind IS DISTINCT FROM 'non_daily')
  THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'ineligible');
  END IF;

  v_daily_key := 'win_v1:accomplishment:'
    || char_length(v_clerk)::text || ':' || v_clerk || ':'
    || char_length(v_daily)::text || ':' || v_daily;

  PERFORM 1
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND (
      (
        w.commitment_id = p_commitment_id
        AND w.win_kind = 'goal_win'
        AND (
          public.v2_win_qualifies_for_goal_day(
            w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
          )
        )
      )
      OR w.idempotency_key = v_daily_key
      OR w.id IN (
        SELECT r.win_id
        FROM public.v2_win_revision AS r
        WHERE r.clerk_user_id = v_clerk
          AND r.previous_commitment_id = p_commitment_id
          AND r.win_id IS NOT NULL
          -- Same indexable form as the snapshot. The helper still decides qualification.
          AND (
            r.previous_occurred_local_date = p_day_key
            OR (
              r.previous_occurred_local_date IS NULL
              AND r.previous_occurred_at >= p_day_start
              AND r.previous_occurred_at < p_day_end
            )
          )
          AND public.v2_win_qualifies_for_goal_day(
            r.previous_occurred_local_date,
            r.previous_occurred_at,
            p_day_key,
            p_day_start,
            p_day_end
          )
      )
    )
  FOR UPDATE OF w;

  v_snap := public.v2_goal_day_completion_snapshot(
    v_clerk, p_commitment_id, p_day_key, p_day_start, p_day_end, v_daily
  );
  IF v_snap IS NULL OR v_snap->>'fingerprint' IS DISTINCT FROM v_fingerprint THEN
    RETURN jsonb_build_object('result', 'conflict', 'reason', 'stale');
  END IF;

  v_active_count := coalesce((v_snap->>'qualifying_count')::integer, 0);

  IF v_desired = 'unchecked' THEN
    IF p_win_id IS NULL THEN
      RETURN jsonb_build_object('result', 'rejected', 'reason', 'invalid_input');
    END IF;

    SELECT *
    INTO v_row
    FROM public.v2_win AS w
    WHERE w.id = p_win_id
      AND w.clerk_user_id = v_clerk
      AND w.commitment_id = p_commitment_id
      AND w.win_kind = 'goal_win'
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('result', 'rejected', 'reason', 'not_found');
    END IF;

    IF v_row.updated_at IS DISTINCT FROM p_expected_win_updated_at THEN
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'stale');
    END IF;

    IF NOT (
      public.v2_win_qualifies_for_goal_day(
        v_row.occurred_local_date, v_row.occurred_at, p_day_key, p_day_start, p_day_end
      )
    ) THEN
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'not_on_day');
    END IF;

    IF v_row.status = 'hidden' AND v_row.hidden_reason = 'daily_completion_unchecked' THEN
      v_snap := public.v2_goal_day_completion_snapshot(
        v_clerk, p_commitment_id, p_day_key, p_day_start, p_day_end, v_daily
      );
      RETURN v_snap || jsonb_build_object(
        'result', 'already_unchecked',
        'reason', 'already_unchecked',
        'win_id', v_row.id
      );
    END IF;

    IF v_row.status IS DISTINCT FROM 'active' THEN
      RETURN jsonb_build_object('result', 'rejected', 'reason', 'not_restorable');
    END IF;

    UPDATE public.v2_win
    SET
      status = 'hidden',
      hidden_at = now(),
      hidden_reason = 'daily_completion_unchecked'
    WHERE id = v_row.id
      AND clerk_user_id = v_clerk
      AND commitment_id = p_commitment_id
      AND status = 'active'
      AND updated_at = p_expected_win_updated_at
    RETURNING id INTO v_result_win;

    IF v_result_win IS NULL THEN
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'stale');
    END IF;

    v_snap := public.v2_goal_day_completion_snapshot(
      v_clerk, p_commitment_id, p_day_key, p_day_start, p_day_end, v_daily
    );
    RETURN v_snap || jsonb_build_object(
      'result', 'unchecked',
      'reason', 'unchecked',
      'win_id', v_row.id
    );
  END IF;

  IF p_win_id IS NOT NULL THEN
    IF v_active_count > 0 THEN
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'active_exists');
    END IF;

    SELECT count(*)::integer
    INTO v_circle_count
    FROM public.v2_win AS w
    WHERE w.clerk_user_id = v_clerk
      AND w.commitment_id = p_commitment_id
      AND w.win_kind = 'goal_win'
      AND w.status = 'hidden'
      AND w.hidden_reason = 'daily_completion_unchecked'
      AND (
        public.v2_win_qualifies_for_goal_day(
          w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
        )
      );

    IF v_circle_count IS DISTINCT FROM 1 THEN
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'ambiguous');
    END IF;

    SELECT *
    INTO v_row
    FROM public.v2_win AS w
    WHERE w.id = p_win_id
      AND w.clerk_user_id = v_clerk
      AND w.commitment_id = p_commitment_id
      AND w.win_kind = 'goal_win'
    FOR UPDATE;

    IF NOT FOUND
       OR v_row.status IS DISTINCT FROM 'hidden'
       OR v_row.hidden_reason IS DISTINCT FROM 'daily_completion_unchecked'
       OR v_row.updated_at IS DISTINCT FROM p_expected_win_updated_at
       OR NOT (
         public.v2_win_qualifies_for_goal_day(
           v_row.occurred_local_date, v_row.occurred_at, p_day_key, p_day_start, p_day_end
         )
       )
    THEN
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'stale');
    END IF;

    UPDATE public.v2_win
    SET
      status = 'active',
      hidden_at = NULL,
      hidden_reason = NULL
    WHERE id = v_row.id
      AND clerk_user_id = v_clerk
      AND status = 'hidden'
      AND hidden_reason = 'daily_completion_unchecked'
      AND updated_at = p_expected_win_updated_at
    RETURNING id INTO v_result_win;

    IF v_result_win IS NULL THEN
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'stale');
    END IF;

    v_snap := public.v2_goal_day_completion_snapshot(
      v_clerk, p_commitment_id, p_day_key, p_day_start, p_day_end, v_daily
    );
    RETURN v_snap || jsonb_build_object(
      'result', 'checked',
      'reason', 'restored',
      'win_id', v_row.id
    );
  END IF;

  IF v_active_count > 0 THEN
    RETURN v_snap || jsonb_build_object(
      'result', 'already_checked',
      'reason', 'already_checked',
      'win_id', NULL
    );
  END IF;

  SELECT count(*)::integer
  INTO v_circle_count
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.commitment_id = p_commitment_id
    AND w.win_kind = 'goal_win'
    AND w.status = 'hidden'
    AND w.hidden_reason = 'daily_completion_unchecked'
    AND (
      public.v2_win_qualifies_for_goal_day(
        w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
      )
    );

  IF v_circle_count = 1 THEN
    RETURN jsonb_build_object('result', 'conflict', 'reason', 'restore_identity_required');
  END IF;

  SELECT w.id
  INTO v_result_win
  FROM public.v2_win AS w
  WHERE w.clerk_user_id = v_clerk
    AND w.idempotency_key = v_daily_key;

  IF v_result_win IS NULL THEN
    v_acc := v_daily;
  ELSE
    v_acc := v_action;
    SELECT *
    INTO v_row
    FROM public.v2_win AS w
    WHERE w.clerk_user_id = v_clerk
      AND w.idempotency_key = (
        'win_v1:accomplishment:'
        || char_length(v_clerk)::text || ':' || v_clerk || ':'
        || char_length(v_acc)::text || ':' || v_acc
      );
    IF FOUND THEN
      IF v_row.status = 'active'
         AND v_row.commitment_id = p_commitment_id
         AND v_row.win_kind = 'goal_win'
         AND (
           public.v2_win_qualifies_for_goal_day(
             v_row.occurred_local_date, v_row.occurred_at, p_day_key, p_day_start, p_day_end
           )
         )
      THEN
        v_snap := public.v2_goal_day_completion_snapshot(
          v_clerk, p_commitment_id, p_day_key, p_day_start, p_day_end, v_daily
        );
        RETURN v_snap || jsonb_build_object(
          'result', 'already_checked',
          'reason', 'already_checked',
          'win_id', v_row.id
        );
      END IF;
      RETURN jsonb_build_object('result', 'conflict', 'reason', 'action_occupied');
    END IF;
  END IF;

  v_action_fact := left(trim(regexp_replace(coalesce(v_goal.behavior_statement, ''), '\s+', ' ', 'g')), 240);
  v_title := left(trim(regexp_replace(
    coalesce(nullif(trim(coalesce(v_goal.title, '')), ''), 'Goal Win'),
    '\s+', ' ', 'g'
  )), 80);
  IF v_action_fact = '' OR v_title = '' THEN
    RETURN jsonb_build_object('result', 'rejected', 'reason', 'invalid_goal');
  END IF;

  SELECT r.outcome, r.result_win_id, r.result_status, r.result_event_id
  INTO v_outcome, v_result_win, v_result_status, v_result_event
  FROM public.v2_record_accomplishments(
    v_clerk,
    jsonb_build_array(jsonb_build_object(
      'kind', 'goal_win',
      'accomplishment_id', v_acc,
      'attribution', 'independent',
      'commitment_id', p_commitment_id,
      'occurred_at', p_occurred_at,
      'action_fact', v_action_fact,
      'display_title', v_title,
      'display_body', v_action_fact,
      'occurrence_local_date', p_day_key,
      'occurred_time_known', false,
      'source_type', 'manual',
      'recognition_mode', 'user_identified',
      'goal_day_completion', true,
      'day_range_start', p_day_start,
      'day_range_end', p_day_end
    )),
    NULL,
    NULL
  ) AS r;

  IF v_outcome = 'recorded' AND v_result_status = 'active' AND v_result_win IS NOT NULL THEN
    v_snap := public.v2_goal_day_completion_snapshot(
      v_clerk, p_commitment_id, p_day_key, p_day_start, p_day_end, v_daily
    );
    RETURN v_snap || jsonb_build_object(
      'result', 'checked',
      'reason', 'recorded',
      'win_id', v_result_win
    );
  END IF;

  IF v_outcome IN ('recognized', 'replayed') AND v_result_status = 'active' AND v_result_win IS NOT NULL THEN
    SELECT *
    INTO v_row
    FROM public.v2_win AS w
    WHERE w.id = v_result_win
      AND w.clerk_user_id = v_clerk
      AND w.commitment_id = p_commitment_id
      AND w.win_kind = 'goal_win'
      AND w.status = 'active'
      AND (
        public.v2_win_qualifies_for_goal_day(
          w.occurred_local_date, w.occurred_at, p_day_key, p_day_start, p_day_end
        )
      );
    IF FOUND THEN
      v_snap := public.v2_goal_day_completion_snapshot(
        v_clerk, p_commitment_id, p_day_key, p_day_start, p_day_end, v_daily
      );
      RETURN v_snap || jsonb_build_object(
        'result', 'already_checked',
        'reason', 'already_checked',
        'win_id', v_row.id
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'result', 'conflict',
    'reason', coalesce(v_outcome, 'writer_rejected'),
    'win_id', v_result_win
  );
END;
$v2_set_goal_day$;

COMMENT ON FUNCTION public.v2_set_goal_day_completion(
  text, uuid, date, date, text, text, timestamptz, timestamptz, timestamptz, text, text, uuid, timestamptz, text
) IS
  'Check, uncheck, or restore one daily goal on one member-local day. Locks the member, then the goal and relevant wins. Fresh inserts call v2_record_accomplishments. Restore updates one daily_completion_unchecked row and does not write another event.';

REVOKE ALL ON FUNCTION public.v2_set_goal_day_completion(
  text, uuid, date, date, text, text, timestamptz, timestamptz, timestamptz, text, text, uuid, timestamptz, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_set_goal_day_completion(
  text, uuid, date, date, text, text, timestamptz, timestamptz, timestamptz, text, text, uuid, timestamptz, text
) FROM anon;
REVOKE ALL ON FUNCTION public.v2_set_goal_day_completion(
  text, uuid, date, date, text, text, timestamptz, timestamptz, timestamptz, text, text, uuid, timestamptz, text
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_set_goal_day_completion(
  text, uuid, date, date, text, text, timestamptz, timestamptz, timestamptz, text, text, uuid, timestamptz, text
) TO service_role;

CREATE OR REPLACE FUNCTION public.v2_record_accomplishments(
  p_clerk_user_id text,
  p_items jsonb,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL
)
RETURNS TABLE (
  item_index integer,
  outcome text,
  result_win_id uuid,
  result_event_id uuid,
  result_commitment_id uuid,
  result_win_kind text,
  result_idempotency_key text,
  result_occurred_at timestamptz,
  result_status text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_record_accomplishments$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_lock text;
  v_count integer;
  v_item jsonb;
  v_elem jsonb;
  v_i integer := 0;
  v_kind text;
  v_attribution text;
  v_recognition text;
  v_acc text;
  v_commitment uuid;
  v_occurred timestamptz;
  v_action text;
  v_title text;
  v_body text;
  v_archival boolean;
  v_local_date date;
  v_local_text text;
  v_local_invalid boolean := false;
  v_time_known boolean;
  v_why text;
  v_quote text;
  v_source text;
  v_sid text;
  v_source_message uuid;
  v_question_sid text;
  v_question_asked timestamptz;
  v_existing_win uuid;
  v_existing_bad boolean;
  v_goal public.v2_commitment%ROWTYPE;
  v_pending boolean;
  v_stored_sid text;
  v_stored_asked timestamptz;
  v_win_key text;
  v_event_key text;
  v_event_type text;
  v_win public.v2_win%ROWTYPE;
  v_event public.v2_commitment_event%ROWTYPE;
  v_event_id uuid;
  v_original_commitment uuid;
  v_original_occurred timestamptz;
  v_verified_sid text;
  v_verified_message uuid;
  v_out jsonb := '[]'::jsonb;
  v_deletion_blocked boolean := false;
  v_message text;
  v_close_goals uuid[] := ARRAY[]::uuid[];
  v_close_sids text[] := ARRAY[]::text[];
  v_close_asked timestamptz[] := ARRAY[]::timestamptz[];
  v_close_at integer;
  v_wants_event boolean;
  v_stored_attribution text;
  v_stored_question_sid text;
  v_stored_question_asked timestamptz;
  v_linked_win uuid;
  v_goal_day boolean := false;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_day_win public.v2_win%ROWTYPE;
  v_force text[];
  v_q_n integer := 0;
  v_q_at integer := 0;
  v_q_index integer[] := ARRAY[]::integer[];
  v_q_commit uuid[] := ARRAY[]::uuid[];
  v_q_sid text[] := ARRAY[]::text[];
  v_q_asked timestamptz[] := ARRAY[]::timestamptz[];
  v_q_kind text[] := ARRAY[]::text[];
  v_q_acc text[] := ARRAY[]::text[];
  v_group_i integer;
  v_group_j integer;
  v_keep integer;
  v_keep_acc text;
  v_first boolean;
  v_types text[];
  v_accs text[];
  v_answered boolean;
  v_hist record;
  v_hist_sid text;
  v_hist_asked timestamptz;
BEGIN
  IF v_clerk = '' OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    item_index := NULL;
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  v_count := jsonb_array_length(p_items);
  IF v_count < 1 OR v_count > 20 THEN
    item_index := NULL;
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(
       p_turn_message_sid, p_turn_token, 240, v_clerk
     ) THEN
    item_index := NULL;
    outcome := 'turn_lost';
    RETURN NEXT;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    item_index := NULL;
    outcome := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_lock <> 'ok' THEN
    item_index := NULL;
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Results are buffered so a deletion block can roll the batch back without
  -- leaving earlier items looking saved.
  BEGIN

    -- One successfully recorded new accountability outcome per question.
    -- Only an item that passes the same structural, ownership, source, and
    -- open-question checks as the write path can join the group. Exact replays
    -- stay out of the group so the write path can replay them. A contradiction
    -- or an answer already in history rejects every eligible new answer.
    -- Equivalent answers are not chosen here: the first one that actually
    -- records closes the question, and a later new answer conflicts.
    -- idx_v2_commitment_event_commitment_occurred covers the history scan.
    v_force := array_fill(''::text, ARRAY[v_count]);
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
    LOOP
      v_q_at := v_q_at + 1;
      v_kind := NULL;
      v_attribution := NULL;
      v_recognition := NULL;
      v_acc := NULL;
      v_commitment := NULL;
      v_question_sid := NULL;
      v_question_asked := NULL;
      v_occurred := NULL;
      v_action := '';
      v_title := '';
      v_body := '';
      v_why := NULL;
      v_quote := NULL;
      v_source := NULL;
      v_sid := NULL;
      v_source_message := NULL;
      v_existing_win := NULL;
      v_existing_bad := false;
      v_local_date := NULL;
      v_local_text := NULL;
      v_local_invalid := false;
      BEGIN
        v_kind := CASE WHEN jsonb_typeof(v_item->'kind') = 'string' THEN v_item->>'kind' ELSE NULL END;
        v_attribution := CASE WHEN jsonb_typeof(v_item->'attribution') = 'string' THEN v_item->>'attribution' ELSE NULL END;
        v_recognition := CASE WHEN jsonb_typeof(v_item->'recognition_mode') = 'string' THEN v_item->>'recognition_mode' ELSE NULL END;
        v_acc := CASE WHEN jsonb_typeof(v_item->'accomplishment_id') = 'string' THEN trim(v_item->>'accomplishment_id') ELSE NULL END;
        v_action := trim(regexp_replace(coalesce(v_item->>'action_fact', ''), '\s+', ' ', 'g'));
        v_title := trim(regexp_replace(coalesce(v_item->>'display_title', ''), '\s+', ' ', 'g'));
        v_body := trim(regexp_replace(coalesce(v_item->>'display_body', ''), '\s+', ' ', 'g'));
        v_why := nullif(trim(regexp_replace(coalesce(v_item->>'why_meaningful', ''), '\s+', ' ', 'g')), '');
        v_quote := nullif(trim(regexp_replace(coalesce(v_item->>'supporting_quote', ''), '\s+', ' ', 'g')), '');
        v_source := CASE WHEN jsonb_typeof(v_item->'source_type') = 'string' THEN v_item->>'source_type' ELSE NULL END;
        IF jsonb_typeof(v_item->'source_message_sid') = 'string' THEN
          v_sid := nullif(trim(v_item->>'source_message_sid'), '');
        END IF;
        IF jsonb_typeof(v_item->'question_source_message_sid') = 'string' THEN
          v_question_sid := nullif(trim(v_item->>'question_source_message_sid'), '');
        END IF;
        IF jsonb_typeof(v_item->'commitment_id') = 'string' THEN
          v_commitment := (v_item->>'commitment_id')::uuid;
        END IF;
        IF jsonb_typeof(v_item->'question_asked_at') = 'string'
           AND nullif(trim(v_item->>'question_asked_at'), '') IS NOT NULL THEN
          v_question_asked := (v_item->>'question_asked_at')::timestamptz;
        END IF;
        IF jsonb_typeof(v_item->'occurred_at') = 'string'
           AND nullif(trim(v_item->>'occurred_at'), '') IS NOT NULL THEN
          v_occurred := (v_item->>'occurred_at')::timestamptz;
        END IF;
        IF jsonb_typeof(v_item->'source_message_id') = 'string' THEN
          v_source_message := (v_item->>'source_message_id')::uuid;
        ELSIF v_item->'source_message_id' IS NOT NULL
          AND jsonb_typeof(v_item->'source_message_id') IS DISTINCT FROM 'null' THEN
          v_kind := NULL;
        END IF;
        IF jsonb_typeof(v_item->'existing_win_id') = 'string' THEN
          v_existing_win := (v_item->>'existing_win_id')::uuid;
        ELSIF v_item->'existing_win_id' IS NOT NULL
          AND jsonb_typeof(v_item->'existing_win_id') IS DISTINCT FROM 'null' THEN
          v_existing_bad := true;
        END IF;
        IF jsonb_typeof(v_item->'occurrence_local_date') IS NOT NULL
           AND jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'null' THEN
          IF jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'string' THEN
            v_local_invalid := true;
          ELSE
            v_local_text := nullif(trim(v_item->>'occurrence_local_date'), '');
            IF v_local_text IS NULL OR v_local_text !~ '^\d{4}-\d{2}-\d{2}$' THEN
              v_local_invalid := true;
            ELSE
              v_local_date := v_local_text::date;
            END IF;
          END IF;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          CONTINUE;
      END;
      IF v_local_invalid
         OR v_existing_bad
         OR v_attribution IS DISTINCT FROM 'accountability_reply'
         OR v_kind IS NULL
         OR v_kind NOT IN ('goal_win', 'missed', 'partial')
         OR v_commitment IS NULL
         OR v_question_sid IS NULL
         OR char_length(v_question_sid) > 128
         OR v_question_asked IS NULL
         OR v_acc IS NULL
         OR v_acc = ''
         OR char_length(v_acc) > 128
         OR v_occurred IS NULL
         OR v_source IS NULL
         OR v_source NOT IN ('sms_inbound', 'system_event', 'manual')
         OR (v_source = 'sms_inbound' AND v_sid IS NULL)
         OR (v_recognition IS NOT NULL AND v_recognition NOT IN ('user_identified', 'coach_recognized'))
         OR (v_kind IN ('missed', 'partial') AND v_existing_win IS NOT NULL)
         OR coalesce(v_item->>'goal_day_completion' = 'true', false)
         OR (
           v_kind = 'goal_win'
           AND v_existing_win IS NULL
           AND (
             v_recognition IS NULL
             OR v_recognition NOT IN ('user_identified', 'coach_recognized')
             OR v_action = ''
             OR char_length(v_action) > 240
             OR v_title = ''
             OR char_length(v_title) > 80
             OR v_body = ''
             OR char_length(v_body) > 240
             OR (v_why IS NOT NULL AND char_length(v_why) > 360)
             OR (v_quote IS NOT NULL AND char_length(v_quote) > 240)
           )
         ) THEN
        CONTINUE;
      END IF;
      v_event_type := CASE
        WHEN v_kind = 'goal_win' THEN 'user_yes'
        WHEN v_kind = 'missed' THEN 'user_no'
        ELSE 'user_partial'
      END;
      v_win_key := 'win_v1:accomplishment:'
        || char_length(v_clerk)::text || ':' || v_clerk || ':'
        || char_length(v_acc)::text || ':' || v_acc;
      v_event_key := 'goal_outcome:v1:'
        || char_length(v_clerk)::text || ':' || v_clerk || ':'
        || char_length(v_acc)::text || ':' || v_acc;
      PERFORM 1
      FROM public.v2_win AS w
      WHERE w.clerk_user_id = v_clerk
        AND w.idempotency_key = v_win_key;
      IF FOUND THEN
        CONTINUE;
      END IF;
      PERFORM 1
      FROM public.v2_commitment_event AS e
      WHERE e.clerk_user_id = v_clerk
        AND e.idempotency_key = v_event_key;
      IF FOUND THEN
        CONTINUE;
      END IF;
      PERFORM 1
      FROM public.v2_commitment AS c
      WHERE c.id = v_commitment
        AND c.clerk_user_id = v_clerk
        AND c.member_deleted_at IS NULL
        AND c.status = 'active';
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      IF v_kind = 'partial' THEN
        PERFORM 1
        FROM public.v2_commitment AS c
        WHERE c.id = v_commitment
          AND c.clerk_user_id = v_clerk
          AND c.cadence_kind = 'daily';
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
      END IF;
      IF v_existing_win IS NOT NULL THEN
        PERFORM 1
        FROM public.v2_win AS w
        WHERE w.id = v_existing_win
          AND w.clerk_user_id = v_clerk
          AND w.win_kind = 'goal_win'
          AND w.commitment_id IS NOT DISTINCT FROM v_commitment;
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
      END IF;
      IF v_sid IS NOT NULL OR v_source_message IS NOT NULL THEN
        PERFORM 1
        FROM public.sms_inbound_messages AS m
        WHERE m.clerk_user_id = v_clerk
          AND (v_source_message IS NULL OR m.id = v_source_message)
          AND (v_sid IS NULL OR m.message_sid = v_sid);
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
      END IF;
      PERFORM 1
      FROM public.v2_commitment_sms_thread_memory AS m
      WHERE m.commitment_id = v_commitment
        AND m.clerk_user_id = v_clerk
        AND m.open_question_pending IS TRUE
        AND nullif(trim(m.open_question_source_message_sid), '') IS NOT DISTINCT FROM v_question_sid
        AND m.open_question_asked_at IS NOT DISTINCT FROM v_question_asked;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      v_q_n := v_q_n + 1;
      v_q_index := v_q_index || v_q_at;
      v_q_commit := v_q_commit || v_commitment;
      v_q_sid := v_q_sid || v_question_sid;
      v_q_asked := v_q_asked || v_question_asked;
      v_q_kind := v_q_kind || v_event_type;
      v_q_acc := v_q_acc || v_acc;
    END LOOP;

    FOR v_group_i IN 1..coalesce(v_q_n, 0)
    LOOP
      v_keep := v_q_index[v_group_i];
      v_first := true;
      FOR v_group_j IN 1..v_q_n
      LOOP
        IF v_q_commit[v_group_j] = v_q_commit[v_group_i]
           AND v_q_sid[v_group_j] = v_q_sid[v_group_i]
           AND v_q_asked[v_group_j] IS NOT DISTINCT FROM v_q_asked[v_group_i]
           AND v_q_index[v_group_j] < v_keep THEN
          v_first := false;
        END IF;
      END LOOP;
      IF NOT v_first THEN
        CONTINUE;
      END IF;
      v_types := ARRAY[]::text[];
      v_accs := ARRAY[]::text[];
      v_keep_acc := v_q_acc[v_group_i];
      FOR v_group_j IN 1..v_q_n
      LOOP
        IF v_q_commit[v_group_j] = v_q_commit[v_group_i]
           AND v_q_sid[v_group_j] = v_q_sid[v_group_i]
           AND v_q_asked[v_group_j] IS NOT DISTINCT FROM v_q_asked[v_group_i] THEN
          IF NOT v_q_kind[v_group_j] = ANY (v_types) THEN
            v_types := v_types || v_q_kind[v_group_j];
          END IF;
          IF NOT v_q_acc[v_group_j] = ANY (v_accs) THEN
            v_accs := v_accs || v_q_acc[v_group_j];
          END IF;
          IF v_q_index[v_group_j] < v_keep THEN
            v_keep := v_q_index[v_group_j];
            v_keep_acc := v_q_acc[v_group_j];
          END IF;
        END IF;
      END LOOP;
      v_answered := false;
      FOR v_hist IN
        SELECT e.event_type, e.payload_json
        FROM public.v2_commitment_event AS e
        WHERE e.commitment_id = v_q_commit[v_group_i]
          AND e.clerk_user_id = v_clerk
          AND e.source = 'v2_accomplishment'
          AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
      LOOP
        BEGIN
          IF coalesce(v_hist.payload_json->>'attribution', '') IS DISTINCT FROM 'accountability_reply' THEN
            CONTINUE;
          END IF;
          v_hist_sid := nullif(trim(coalesce(v_hist.payload_json->>'question_source_message_sid', '')), '');
          v_hist_asked := NULL;
          IF nullif(v_hist.payload_json->>'question_asked_at', '') IS NOT NULL THEN
            v_hist_asked := (v_hist.payload_json->>'question_asked_at')::timestamptz;
          END IF;
          IF v_hist_sid IS NOT DISTINCT FROM v_q_sid[v_group_i]
             AND v_hist_asked IS NOT NULL
             AND v_hist_asked IS NOT DISTINCT FROM v_q_asked[v_group_i] THEN
            v_answered := true;
            EXIT;
          END IF;
        EXCEPTION
          WHEN invalid_text_representation
            OR datetime_field_overflow
            OR invalid_datetime_format
            OR invalid_time_zone_displacement_value THEN
            NULL;
        END;
      END LOOP;
      FOR v_group_j IN 1..v_q_n
      LOOP
        IF v_q_commit[v_group_j] = v_q_commit[v_group_i]
           AND v_q_sid[v_group_j] = v_q_sid[v_group_i]
           AND v_q_asked[v_group_j] IS NOT DISTINCT FROM v_q_asked[v_group_i]
           AND (
             v_answered
             OR coalesce(array_length(v_types, 1), 0) > 1
           ) THEN
          v_force[v_q_index[v_group_j]] := 'conflict_obsolete_question';
        END IF;
      END LOOP;
    END LOOP;

    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
    LOOP
      item_index := v_i;
      outcome := NULL;
      result_win_id := NULL;
      result_event_id := NULL;
      result_commitment_id := NULL;
      result_win_kind := NULL;
      result_idempotency_key := NULL;
      result_occurred_at := NULL;
      result_status := NULL;
      v_i := v_i + 1;
      IF coalesce(v_force[v_i], '') = 'conflict_obsolete_question' THEN
        outcome := 'conflict_obsolete_question';
      ELSE
      v_win := NULL;
      v_event := NULL;
      v_existing_win := NULL;
      v_existing_bad := false;
      v_question_asked := NULL;
      v_verified_sid := NULL;
      v_verified_message := NULL;
      v_linked_win := NULL;

      v_kind := CASE WHEN jsonb_typeof(v_item->'kind') = 'string' THEN v_item->>'kind' ELSE NULL END;
      v_attribution := CASE
        WHEN jsonb_typeof(v_item->'attribution') = 'string' THEN v_item->>'attribution'
        ELSE NULL
      END;
      v_recognition := CASE
        WHEN jsonb_typeof(v_item->'recognition_mode') = 'string' THEN v_item->>'recognition_mode'
        ELSE NULL
      END;
      v_acc := CASE
        WHEN jsonb_typeof(v_item->'accomplishment_id') = 'string'
        THEN trim(v_item->>'accomplishment_id')
        ELSE NULL
      END;
      v_action := trim(regexp_replace(coalesce(v_item->>'action_fact', ''), '\s+', ' ', 'g'));
      v_title := trim(regexp_replace(coalesce(v_item->>'display_title', ''), '\s+', ' ', 'g'));
      v_body := trim(regexp_replace(coalesce(v_item->>'display_body', ''), '\s+', ' ', 'g'));
      v_archival := coalesce(v_item->>'display_body_is_archival_detail' = 'true', false);
      v_local_date := NULL;
      v_local_text := NULL;
      v_local_invalid := false;
      IF jsonb_typeof(v_item->'occurrence_local_date') IS NOT NULL
         AND jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'null' THEN
        IF jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'string' THEN
          v_local_invalid := true;
        ELSE
          v_local_text := nullif(trim(v_item->>'occurrence_local_date'), '');
          IF v_local_text IS NULL OR v_local_text !~ '^\d{4}-\d{2}-\d{2}$' THEN
            v_local_invalid := true;
          ELSE
            BEGIN
              v_local_date := v_local_text::date;
            EXCEPTION
              WHEN invalid_text_representation
                OR datetime_field_overflow
                OR invalid_datetime_format
                OR invalid_time_zone_displacement_value THEN
                v_local_date := NULL;
                v_local_invalid := true;
            END;
          END IF;
        END IF;
      END IF;
      v_time_known := v_item->>'occurred_time_known' IS DISTINCT FROM 'false';
      v_why := nullif(trim(regexp_replace(coalesce(v_item->>'why_meaningful', ''), '\s+', ' ', 'g')), '');
      v_quote := nullif(trim(regexp_replace(coalesce(v_item->>'supporting_quote', ''), '\s+', ' ', 'g')), '');
      v_source := CASE
        WHEN jsonb_typeof(v_item->'source_type') = 'string' THEN v_item->>'source_type'
        ELSE NULL
      END;
      v_sid := CASE
        WHEN jsonb_typeof(v_item->'source_message_sid') = 'string'
        THEN nullif(trim(v_item->>'source_message_sid'), '')
        ELSE NULL
      END;
      v_question_sid := CASE
        WHEN jsonb_typeof(v_item->'question_source_message_sid') = 'string'
        THEN nullif(trim(v_item->>'question_source_message_sid'), '')
        ELSE NULL
      END;

      BEGIN
        v_occurred := NULL;
        IF jsonb_typeof(v_item->'occurred_at') = 'string' THEN
          v_occurred := (v_item->>'occurred_at')::timestamptz;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_occurred := NULL;
      END;

      BEGIN
        IF jsonb_typeof(v_item->'question_asked_at') = 'string' THEN
          v_question_asked := (v_item->>'question_asked_at')::timestamptz;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_question_asked := NULL;
          IF v_attribution = 'accountability_reply' THEN
            v_kind := NULL;
          END IF;
      END;

      BEGIN
        v_commitment := NULL;
        IF jsonb_typeof(v_item->'commitment_id') = 'string' THEN
          v_commitment := (v_item->>'commitment_id')::uuid;
        ELSIF v_item->'commitment_id' IS NOT NULL
          AND jsonb_typeof(v_item->'commitment_id') IS DISTINCT FROM 'null' THEN
          v_kind := NULL;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          v_commitment := NULL;
          v_kind := NULL;
      END;

      BEGIN
        v_source_message := NULL;
        IF jsonb_typeof(v_item->'source_message_id') = 'string' THEN
          v_source_message := (v_item->>'source_message_id')::uuid;
        ELSIF v_item->'source_message_id' IS NOT NULL
          AND jsonb_typeof(v_item->'source_message_id') IS DISTINCT FROM 'null' THEN
          v_kind := NULL;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          v_source_message := NULL;
          v_kind := NULL;
      END;

      BEGIN
        IF jsonb_typeof(v_item->'existing_win_id') = 'string' THEN
          v_existing_win := (v_item->>'existing_win_id')::uuid;
        ELSIF v_item->'existing_win_id' IS NOT NULL
          AND jsonb_typeof(v_item->'existing_win_id') IS DISTINCT FROM 'null' THEN
          v_existing_bad := true;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          v_existing_bad := true;
      END;


      v_day_start := NULL;
      v_day_end := NULL;
      BEGIN
        IF jsonb_typeof(v_item->'day_range_start') = 'string' THEN
          v_day_start := (v_item->>'day_range_start')::timestamptz;
        END IF;
        IF jsonb_typeof(v_item->'day_range_end') = 'string' THEN
          v_day_end := (v_item->>'day_range_end')::timestamptz;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_day_start := NULL;
          v_day_end := NULL;
      END;
      v_goal_day := v_count = 1
        AND coalesce(v_item->>'goal_day_completion' = 'true', false)
        AND v_kind = 'goal_win'
        AND v_attribution = 'independent'
        AND v_source = 'manual'
        AND v_commitment IS NOT NULL
        AND v_local_date IS NOT NULL
        AND v_time_known IS FALSE
        AND v_existing_win IS NULL
        AND v_existing_bad IS NOT TRUE
        AND v_occurred IS NOT NULL
        AND v_day_start IS NOT NULL
        AND v_day_end IS NOT NULL
        AND v_day_end > v_day_start
        AND v_day_end <= v_day_start + interval '25 hours'
        AND v_day_end >= v_day_start + interval '23 hours'
        AND v_occurred >= v_day_start
        AND v_occurred < v_day_end;

      IF v_existing_bad
         OR v_kind IS NULL
         OR v_kind NOT IN ('goal_win', 'proud_moment', 'missed', 'partial')
         OR v_attribution IS NULL
         OR v_attribution NOT IN ('accountability_reply', 'independent', 'explicit')
         OR (v_recognition IS NOT NULL AND v_recognition NOT IN ('user_identified', 'coach_recognized'))
         OR v_acc IS NULL
         OR v_acc = ''
         OR char_length(v_acc) > 128
         OR v_occurred IS NULL
         OR v_source IS NULL
         OR v_source NOT IN ('sms_inbound', 'system_event', 'manual')
         OR (v_source = 'sms_inbound' AND v_sid IS NULL)
         OR (v_question_sid IS NOT NULL AND char_length(v_question_sid) > 128)
         OR (v_kind = 'proud_moment' AND (
              v_commitment IS NOT NULL
              OR v_attribution NOT IN ('explicit', 'independent')
            ))
         OR (v_kind IN ('goal_win', 'missed', 'partial') AND v_commitment IS NULL)
         OR (v_kind IN ('missed', 'partial') AND v_attribution = 'explicit')
         OR (v_kind IN ('missed', 'partial') AND v_existing_win IS NOT NULL)
         OR (v_attribution = 'explicit' AND v_kind IS DISTINCT FROM 'goal_win' AND v_kind IS DISTINCT FROM 'proud_moment')
         OR v_local_invalid
         OR (coalesce(v_item->>'goal_day_completion' = 'true', false) AND NOT v_goal_day)
         OR (v_kind IN ('goal_win', 'proud_moment') AND v_existing_win IS NULL AND (
              v_recognition IS NULL
              OR v_action = '' OR char_length(v_action) > 240
              OR v_title = '' OR char_length(v_title) > 80
              OR v_body = '' OR char_length(v_body) > 240
              OR (v_why IS NOT NULL AND char_length(v_why) > 360)
              OR (v_quote IS NOT NULL AND char_length(v_quote) > 240)
            ))
      THEN
        outcome := 'invalid_input';
      ELSE
        IF public.sms_account_deletion_member_blocked(v_clerk) THEN
          RAISE EXCEPTION 'v2_accomplishments_account_deletion_blocked' USING ERRCODE = 'P0001';
        END IF;

        v_win_key := 'win_v1:accomplishment:'
          || char_length(v_clerk)::text || ':' || v_clerk || ':'
          || char_length(v_acc)::text || ':' || v_acc;
        v_event_key := 'goal_outcome:v1:'
          || char_length(v_clerk)::text || ':' || v_clerk || ':'
          || char_length(v_acc)::text || ':' || v_acc;
        v_event_type := CASE
          WHEN v_kind = 'goal_win' AND v_attribution IN ('accountability_reply', 'independent') THEN 'user_yes'
          WHEN v_kind = 'missed' THEN 'user_no'
          WHEN v_kind = 'partial' THEN 'user_partial'
          ELSE NULL
        END;
        v_wants_event := v_event_type IS NOT NULL;
        result_idempotency_key := CASE
          WHEN v_wants_event AND v_existing_win IS NOT NULL THEN v_event_key
          WHEN v_kind IN ('goal_win', 'proud_moment') THEN v_win_key
          ELSE v_event_key
        END;

        BEGIN
          SELECT w.*
          INTO v_win
          FROM public.v2_win AS w
          WHERE w.clerk_user_id = v_clerk
            AND w.idempotency_key = v_win_key;
          IF NOT FOUND THEN
            v_win := NULL;
          END IF;

          SELECT e.*
          INTO v_event
          FROM public.v2_commitment_event AS e
          WHERE e.clerk_user_id = v_clerk
            AND e.idempotency_key = v_event_key;
          IF NOT FOUND THEN
            v_event := NULL;
          END IF;

          IF v_win.id IS NOT NULL THEN
            SELECT r.previous_commitment_id, r.previous_occurred_at
            INTO v_original_commitment, v_original_occurred
            FROM public.v2_win_revision AS r
            WHERE r.win_id = v_win.id
              AND r.clerk_user_id = v_clerk
            ORDER BY r.edited_at ASC, r.id ASC
            LIMIT 1;
            IF NOT FOUND THEN
              v_original_commitment := v_win.commitment_id;
              v_original_occurred := v_win.occurred_at;
            END IF;

            v_stored_attribution := NULL;
            v_stored_question_sid := NULL;
            v_stored_question_asked := NULL;
            IF v_event IS NOT NULL THEN
              v_stored_attribution := v_event.payload_json->>'attribution';
              v_stored_question_sid := nullif(v_event.payload_json->>'question_source_message_sid', '');
              BEGIN
                IF nullif(v_event.payload_json->>'question_asked_at', '') IS NOT NULL THEN
                  v_stored_question_asked := (v_event.payload_json->>'question_asked_at')::timestamptz;
                END IF;
              EXCEPTION
                WHEN invalid_text_representation
                  OR datetime_field_overflow
                  OR invalid_datetime_format
                  OR invalid_time_zone_displacement_value THEN
                  v_stored_question_asked := NULL;
              END;
            END IF;

            IF v_win.win_kind IS DISTINCT FROM (CASE
                 WHEN v_kind = 'goal_win' THEN 'goal_win'
                 WHEN v_kind = 'proud_moment' THEN 'proud_moment'
                 ELSE v_win.win_kind
               END)
               OR v_kind NOT IN ('goal_win', 'proud_moment')
               OR v_original_commitment IS DISTINCT FROM v_commitment
               OR (v_original_occurred IS DISTINCT FROM v_occurred AND NOT v_goal_day)
               OR (v_existing_win IS NOT NULL AND v_existing_win IS DISTINCT FROM v_win.id)
               OR (v_wants_event AND (
                    v_event IS NULL
                    OR v_event.event_type IS DISTINCT FROM v_event_type
                    OR v_stored_attribution IS DISTINCT FROM v_attribution
                    OR (
                      v_attribution = 'accountability_reply' AND (
                        v_stored_question_sid IS DISTINCT FROM v_question_sid
                        OR v_stored_question_asked IS DISTINCT FROM v_question_asked
                      )
                    )
                  ))
               OR (NOT v_wants_event AND v_event IS NOT NULL)
            THEN
              outcome := 'idempotency_conflict';
            ELSE
              outcome := 'replayed';
            END IF;
            result_win_id := v_win.id;
            result_event_id := CASE WHEN v_event IS NULL THEN NULL ELSE v_event.id END;
            result_commitment_id := v_win.commitment_id;
            result_win_kind := v_win.win_kind;
            result_occurred_at := v_win.occurred_at;
            result_status := v_win.status;
            result_idempotency_key := v_win.idempotency_key;
          ELSIF v_event IS NOT NULL THEN
            v_stored_attribution := v_event.payload_json->>'attribution';
            v_stored_question_sid := nullif(v_event.payload_json->>'question_source_message_sid', '');
            v_linked_win := NULL;
            BEGIN
              v_stored_question_asked := NULL;
              IF nullif(v_event.payload_json->>'question_asked_at', '') IS NOT NULL THEN
                v_stored_question_asked := (v_event.payload_json->>'question_asked_at')::timestamptz;
              END IF;
              IF nullif(v_event.payload_json->>'existing_win_id', '') IS NOT NULL THEN
                v_linked_win := (v_event.payload_json->>'existing_win_id')::uuid;
              END IF;
            EXCEPTION
              WHEN invalid_text_representation
                OR datetime_field_overflow
                OR invalid_datetime_format
                OR invalid_time_zone_displacement_value THEN
                v_stored_question_asked := NULL;
                v_linked_win := NULL;
                outcome := 'idempotency_conflict';
            END;

            IF outcome IS NULL AND (
                 (v_kind = 'missed' AND v_event.event_type IS DISTINCT FROM 'user_no')
                 OR (v_kind = 'partial' AND v_event.event_type IS DISTINCT FROM 'user_partial')
                 OR (v_kind = 'goal_win' AND (
                      v_event.event_type IS DISTINCT FROM 'user_yes'
                      OR v_linked_win IS NULL
                      OR v_existing_win IS DISTINCT FROM v_linked_win
                    ))
                 OR v_kind NOT IN ('missed', 'partial', 'goal_win')
                 OR v_event.commitment_id IS DISTINCT FROM v_commitment
                 OR v_event.occurred_at IS DISTINCT FROM v_occurred
                 OR v_stored_attribution IS DISTINCT FROM v_attribution
                 OR (
                   v_attribution = 'accountability_reply' AND (
                     v_stored_question_sid IS DISTINCT FROM v_question_sid
                     OR v_stored_question_asked IS DISTINCT FROM v_question_asked
                   )
                 )
               )
            THEN
              outcome := 'idempotency_conflict';
            ELSIF outcome IS NULL THEN
              outcome := 'replayed';
            END IF;
            result_event_id := v_event.id;
            result_commitment_id := v_event.commitment_id;
            result_occurred_at := v_event.occurred_at;
            result_idempotency_key := v_event.idempotency_key;
            IF v_linked_win IS NOT NULL AND outcome = 'replayed' THEN
              SELECT w.*
              INTO v_win
              FROM public.v2_win AS w
              WHERE w.id = v_linked_win
                AND w.clerk_user_id = v_clerk;
              IF FOUND THEN
                result_win_id := v_win.id;
                result_commitment_id := v_win.commitment_id;
                result_win_kind := v_win.win_kind;
                result_occurred_at := v_win.occurred_at;
                result_status := v_win.status;
              END IF;
            END IF;
          ELSIF v_existing_win IS NOT NULL THEN
            SELECT w.*
            INTO v_win
            FROM public.v2_win AS w
            WHERE w.id = v_existing_win
              AND w.clerk_user_id = v_clerk;
            IF NOT FOUND THEN
              outcome := 'not_found';
            ELSIF v_win.win_kind IS DISTINCT FROM (CASE
              WHEN v_kind = 'goal_win' THEN 'goal_win'
              ELSE 'proud_moment'
            END) THEN
              outcome := 'idempotency_conflict';
              result_win_id := v_win.id;
              result_commitment_id := v_win.commitment_id;
              result_win_kind := v_win.win_kind;
              result_occurred_at := v_win.occurred_at;
              result_status := v_win.status;
              result_idempotency_key := v_win.idempotency_key;
            ELSIF v_kind = 'goal_win'
              AND v_win.commitment_id IS DISTINCT FROM v_commitment THEN
              outcome := 'idempotency_conflict';
              result_win_id := v_win.id;
              result_commitment_id := v_win.commitment_id;
              result_win_kind := v_win.win_kind;
              result_occurred_at := v_win.occurred_at;
              result_status := v_win.status;
              result_idempotency_key := v_win.idempotency_key;
            ELSIF NOT v_wants_event THEN
              outcome := 'recognized';
              result_win_id := v_win.id;
              result_commitment_id := v_win.commitment_id;
              result_win_kind := v_win.win_kind;
              result_occurred_at := v_win.occurred_at;
              result_status := v_win.status;
              result_idempotency_key := v_win.idempotency_key;
            ELSE
              SELECT c.*
              INTO v_goal
              FROM public.v2_commitment AS c
              WHERE c.id = v_commitment
                AND c.clerk_user_id = v_clerk
              FOR UPDATE;
              IF NOT FOUND THEN
                outcome := 'not_found';
              ELSIF v_goal.member_deleted_at IS NOT NULL THEN
                outcome := 'conflict_deleted';
              ELSIF v_goal.status = 'proposed'
                 OR v_goal.status NOT IN ('active', 'paused', 'completed', 'abandoned', 'superseded') THEN
                outcome := 'conflict_status';
              ELSIF v_kind = 'partial' AND v_goal.cadence_kind IS DISTINCT FROM 'daily' THEN
                outcome := 'conflict_cadence';
              ELSIF v_attribution = 'accountability_reply' THEN
                SELECT
                  m.open_question_pending,
                  m.open_question_asked_at,
                  nullif(trim(m.open_question_source_message_sid), '')
                INTO v_pending, v_stored_asked, v_stored_sid
                FROM public.v2_commitment_sms_thread_memory AS m
                WHERE m.commitment_id = v_goal.id
                  AND m.clerk_user_id = v_clerk
                FOR UPDATE;
                IF NOT FOUND
                   OR v_goal.status IS DISTINCT FROM 'active'
                   OR v_pending IS DISTINCT FROM true
                   OR v_stored_sid IS NULL
                   OR v_stored_asked IS NULL
                   OR v_question_sid IS NULL
                   OR v_question_asked IS NULL
                   OR v_stored_sid IS DISTINCT FROM v_question_sid
                   OR v_stored_asked IS DISTINCT FROM v_question_asked
                THEN
                  outcome := 'conflict_obsolete_question';
                END IF;
              END IF;

              IF outcome IS NULL
                 AND v_attribution = 'accountability_reply'
                 AND (v_sid IS NOT NULL OR v_source_message IS NOT NULL) THEN
                PERFORM 1
                FROM public.sms_inbound_messages AS m
                WHERE m.clerk_user_id = v_clerk
                  AND (v_source_message IS NULL OR m.id = v_source_message)
                  AND (v_sid IS NULL OR m.message_sid = v_sid);
                IF NOT FOUND THEN
                  outcome := 'not_found';
                END IF;
              END IF;

              IF outcome IS NULL
                 AND v_attribution = 'accountability_reply'
                 AND NOT coalesce(v_i = ANY (v_q_index), false) THEN
                outcome := 'conflict_obsolete_question';
              END IF;

              IF outcome IS NULL
                 AND v_attribution = 'accountability_reply'
                 AND coalesce(array_length(v_close_goals, 1), 0) > 0 THEN
                FOR v_close_at IN 1..array_length(v_close_goals, 1)
                LOOP
                  IF v_close_goals[v_close_at] IS NOT DISTINCT FROM v_commitment
                     AND v_close_sids[v_close_at] IS NOT DISTINCT FROM v_question_sid
                     AND v_close_asked[v_close_at] IS NOT DISTINCT FROM v_question_asked THEN
                    outcome := 'conflict_obsolete_question';
                    EXIT;
                  END IF;
                END LOOP;
              END IF;

              IF outcome IS NULL THEN
                INSERT INTO public.v2_commitment_event (
                  commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
                ) VALUES (
                  v_commitment,
                  v_clerk,
                  v_event_type,
                  v_occurred,
                  'v2_accomplishment',
                  jsonb_strip_nulls(jsonb_build_object(
                    'accomplishment_id', v_acc,
                    'attribution', v_attribution,
                    'accountability_outcome', true,
                    'existing_win_id', v_win.id,
                    'question_source_message_sid', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_sid ELSE NULL
                    END,
                    'question_asked_at', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_asked ELSE NULL
                    END
                  )),
                  v_event_key
                )
                RETURNING id INTO result_event_id;
                outcome := 'outcome_recorded';
                result_win_id := v_win.id;
                result_commitment_id := v_win.commitment_id;
                result_win_kind := v_win.win_kind;
                result_occurred_at := v_win.occurred_at;
                result_status := v_win.status;
                result_idempotency_key := v_event_key;
                IF v_attribution = 'accountability_reply' AND NOT v_commitment = ANY (v_close_goals) THEN
                  v_close_goals := v_close_goals || v_commitment;
                  v_close_sids := v_close_sids || v_question_sid;
                  v_close_asked := v_close_asked || v_question_asked;
                END IF;
              END IF;
            END IF;
          ELSE
            IF v_kind <> 'proud_moment' THEN
              SELECT c.*
              INTO v_goal
              FROM public.v2_commitment AS c
              WHERE c.id = v_commitment
                AND c.clerk_user_id = v_clerk
              FOR UPDATE;
              IF NOT FOUND THEN
                outcome := 'not_found';
              ELSIF v_goal.member_deleted_at IS NOT NULL THEN
                outcome := 'conflict_deleted';
              ELSIF v_goal.status = 'proposed'
                 OR v_goal.status NOT IN ('active', 'paused', 'completed', 'abandoned', 'superseded') THEN
                outcome := 'conflict_status';
              ELSIF v_kind = 'partial' AND v_goal.cadence_kind IS DISTINCT FROM 'daily' THEN
                outcome := 'conflict_cadence';
              ELSIF v_attribution = 'accountability_reply' THEN
                SELECT
                  m.open_question_pending,
                  m.open_question_asked_at,
                  nullif(trim(m.open_question_source_message_sid), '')
                INTO v_pending, v_stored_asked, v_stored_sid
                FROM public.v2_commitment_sms_thread_memory AS m
                WHERE m.commitment_id = v_goal.id
                  AND m.clerk_user_id = v_clerk
                FOR UPDATE;
                IF NOT FOUND
                   OR v_goal.status IS DISTINCT FROM 'active'
                   OR v_pending IS DISTINCT FROM true
                   OR v_stored_sid IS NULL
                   OR v_stored_asked IS NULL
                   OR v_question_sid IS NULL
                   OR v_question_asked IS NULL
                   OR v_stored_sid IS DISTINCT FROM v_question_sid
                   OR v_stored_asked IS DISTINCT FROM v_question_asked
                THEN
                  outcome := 'conflict_obsolete_question';
                END IF;
              END IF;
            END IF;

            IF outcome IS NULL AND v_goal_day AND (
                 v_goal.member_deleted_at IS NOT NULL
                 OR (v_goal.status IS DISTINCT FROM 'active' AND v_goal.status IS DISTINCT FROM 'paused')
                 OR (v_goal.cadence_kind IS DISTINCT FROM 'daily' AND v_goal.cadence_kind IS DISTINCT FROM 'non_daily')
               ) THEN
              outcome := 'conflict_status';
            END IF;

            IF outcome IS NULL
               AND (v_sid IS NOT NULL OR v_source_message IS NOT NULL)
               AND (
                 v_kind IN ('goal_win', 'proud_moment')
                 OR v_attribution = 'accountability_reply'
               ) THEN
              SELECT m.id, m.message_sid
              INTO v_verified_message, v_verified_sid
              FROM public.sms_inbound_messages AS m
              WHERE m.clerk_user_id = v_clerk
                AND (v_source_message IS NULL OR m.id = v_source_message)
                AND (v_sid IS NULL OR m.message_sid = v_sid);
              IF NOT FOUND THEN
                v_verified_message := NULL;
                v_verified_sid := NULL;
                outcome := 'not_found';
              END IF;
            END IF;


            IF outcome IS NULL AND v_goal_day THEN
              SELECT w.*
              INTO v_day_win
              FROM public.v2_win AS w
              WHERE w.clerk_user_id = v_clerk
                AND w.commitment_id = v_commitment
                AND w.status = 'active'
                AND w.win_kind = 'goal_win'
                AND (
                  w.occurred_local_date = v_local_date
                  OR (
                    w.occurred_local_date IS NULL
                    AND w.occurred_at >= v_day_start
                    AND w.occurred_at < v_day_end
                  )
                )
              ORDER BY w.occurred_at ASC, w.id ASC
              LIMIT 1;
              IF FOUND THEN
                outcome := 'recognized';
                result_win_id := v_day_win.id;
                result_event_id := NULL;
                result_commitment_id := v_day_win.commitment_id;
                result_win_kind := v_day_win.win_kind;
                result_occurred_at := v_day_win.occurred_at;
                result_status := v_day_win.status;
                result_idempotency_key := v_day_win.idempotency_key;
              END IF;
            END IF;

            IF outcome IS NULL
               AND v_attribution = 'accountability_reply'
               AND NOT coalesce(v_i = ANY (v_q_index), false) THEN
              outcome := 'conflict_obsolete_question';
            END IF;

            IF outcome IS NULL
               AND v_attribution = 'accountability_reply'
               AND coalesce(array_length(v_close_goals, 1), 0) > 0 THEN
              FOR v_close_at IN 1..array_length(v_close_goals, 1)
              LOOP
                IF v_close_goals[v_close_at] IS NOT DISTINCT FROM v_commitment
                   AND v_close_sids[v_close_at] IS NOT DISTINCT FROM v_question_sid
                   AND v_close_asked[v_close_at] IS NOT DISTINCT FROM v_question_asked THEN
                  outcome := 'conflict_obsolete_question';
                  EXIT;
                END IF;
              END LOOP;
            END IF;

            IF outcome IS NULL THEN
              v_event_id := NULL;
              IF v_wants_event THEN
                INSERT INTO public.v2_commitment_event (
                  commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
                ) VALUES (
                  v_commitment,
                  v_clerk,
                  v_event_type,
                  v_occurred,
                  'v2_accomplishment',
                  jsonb_strip_nulls(jsonb_build_object(
                    'accomplishment_id', v_acc,
                    'attribution', v_attribution,
                    'accountability_outcome', true,
                    'question_source_message_sid', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_sid ELSE NULL
                    END,
                    'question_asked_at', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_asked ELSE NULL
                    END
                  )),
                  v_event_key
                )
                RETURNING id INTO v_event_id;
              END IF;

              IF v_kind IN ('goal_win', 'proud_moment') THEN
                INSERT INTO public.v2_win (
                  clerk_user_id, source_type, source_message_sid, source_message_id, source_event_id,
                  commitment_id, occurred_at, action_fact, why_meaningful, display_title, display_body,
                  display_body_is_archival_detail, occurred_local_date, occurred_time_known,
                  supporting_quote, relationship_type, recognition_mode, candidate_ordinal,
                  idempotency_key, schema_version, win_kind
                ) VALUES (
                  v_clerk,
                  v_source,
                  v_verified_sid,
                  v_verified_message,
                  v_event_id,
                  CASE WHEN v_kind = 'goal_win' THEN v_commitment ELSE NULL END,
                  v_occurred,
                  v_action,
                  v_why,
                  v_title,
                  v_body,
                  v_archival,
                  v_local_date,
                  v_time_known,
                  v_quote,
                  CASE WHEN v_kind = 'goal_win' THEN 'goal' ELSE 'whole_life' END,
                  v_recognition,
                  0,
                  v_win_key,
                  'win_v1',
                  CASE WHEN v_kind = 'goal_win' THEN 'goal_win' ELSE 'proud_moment' END
                )
                RETURNING id INTO result_win_id;
                result_event_id := v_event_id;
                result_commitment_id := CASE WHEN v_kind = 'goal_win' THEN v_commitment ELSE NULL END;
                result_win_kind := CASE WHEN v_kind = 'goal_win' THEN 'goal_win' ELSE 'proud_moment' END;
                result_occurred_at := v_occurred;
                result_status := 'active';
                result_idempotency_key := v_win_key;
                outcome := 'recorded';
              ELSE
                result_event_id := v_event_id;
                result_commitment_id := v_commitment;
                result_occurred_at := v_occurred;
                result_idempotency_key := v_event_key;
                outcome := v_kind;
              END IF;

              IF v_attribution = 'accountability_reply'
                 AND v_commitment IS NOT NULL
                 AND NOT v_commitment = ANY (v_close_goals) THEN
                v_close_goals := v_close_goals || v_commitment;
                v_close_sids := v_close_sids || v_question_sid;
                v_close_asked := v_close_asked || v_question_asked;
              END IF;
            END IF;
          END IF;
        EXCEPTION
          WHEN unique_violation OR foreign_key_violation OR check_violation OR not_null_violation THEN
            outcome := 'persistence_failed';
            result_win_id := NULL;
            result_event_id := NULL;
            result_commitment_id := NULL;
            result_win_kind := NULL;
            result_occurred_at := NULL;
            result_status := NULL;
        END;
      END IF;
      END IF;

      IF outcome IS NULL THEN
        outcome := 'persistence_failed';
      END IF;
      v_out := v_out || jsonb_build_array(jsonb_build_object(
        'item_index', item_index,
        'outcome', outcome,
        'result_win_id', result_win_id,
        'result_event_id', result_event_id,
        'result_commitment_id', result_commitment_id,
        'result_win_kind', result_win_kind,
        'result_idempotency_key', result_idempotency_key,
        'result_occurred_at', result_occurred_at,
        'result_status', result_status
      ));
    END LOOP;

    IF public.sms_account_deletion_member_blocked(v_clerk) THEN
      RAISE EXCEPTION 'v2_accomplishments_account_deletion_blocked' USING ERRCODE = 'P0001';
    END IF;

    IF coalesce(array_length(v_close_goals, 1), 0) > 0 THEN
      FOR v_close_at IN 1..array_length(v_close_goals, 1)
      LOOP
        UPDATE public.v2_commitment_sms_thread_memory AS m
        SET open_question_pending = false,
            updated_at = clock_timestamp()
        WHERE m.commitment_id = v_close_goals[v_close_at]
          AND m.clerk_user_id = v_clerk
          AND m.open_question_pending IS TRUE
          AND nullif(trim(m.open_question_source_message_sid), '') = v_close_sids[v_close_at]
          AND m.open_question_asked_at = v_close_asked[v_close_at];
      END LOOP;
    END IF;
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
      IF v_message = 'v2_accomplishments_account_deletion_blocked' THEN
        v_deletion_blocked := true;
      ELSE
        RAISE;
      END IF;
  END;

  IF v_deletion_blocked THEN
    item_index := NULL;
    outcome := 'account_deletion_blocked';
    result_win_id := NULL;
    result_event_id := NULL;
    result_commitment_id := NULL;
    result_win_kind := NULL;
    result_idempotency_key := NULL;
    result_occurred_at := NULL;
    result_status := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  FOR v_elem IN SELECT value FROM jsonb_array_elements(v_out)
  LOOP
    item_index := (v_elem->>'item_index')::integer;
    outcome := v_elem->>'outcome';
    result_win_id := CASE WHEN v_elem->>'result_win_id' IS NULL THEN NULL ELSE (v_elem->>'result_win_id')::uuid END;
    result_event_id := CASE WHEN v_elem->>'result_event_id' IS NULL THEN NULL ELSE (v_elem->>'result_event_id')::uuid END;
    result_commitment_id := CASE WHEN v_elem->>'result_commitment_id' IS NULL THEN NULL ELSE (v_elem->>'result_commitment_id')::uuid END;
    result_win_kind := v_elem->>'result_win_kind';
    result_idempotency_key := v_elem->>'result_idempotency_key';
    result_occurred_at := CASE WHEN v_elem->>'result_occurred_at' IS NULL THEN NULL ELSE (v_elem->>'result_occurred_at')::timestamptz END;
    result_status := v_elem->>'result_status';
    RETURN NEXT;
  END LOOP;
  RETURN;
END;
$v2_record_accomplishments$;


REVOKE ALL ON FUNCTION public.v2_record_accomplishments(text, jsonb, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_record_accomplishments(text, jsonb, text, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.v2_record_accomplishments(text, jsonb, text, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_record_accomplishments(text, jsonb, text, uuid) TO service_role;

-- Reversible daily completion and the coaching outcome read.
-- Additive. Service-role only. No new tables.
--
-- v2_goal_day_completion_snapshot is the shared day picture. The page read and
-- v2_set_goal_day_completion both use it, so the fingerprint the member sends
-- is the same value the locked mutation recomputes.
--
-- The fingerprint covers the goal row this snapshot read, every win that still
-- qualifies for that day in any status, the deterministic daily-id occupant,
-- and wins whose revision history shows they used to qualify and no longer do.
-- The same return includes that goal row's presentation fields. The page renders
-- those fields with this fingerprint. It does not pair an earlier goal read
-- with this fingerprint.
-- A replacement that is created and then deleted, or created and then moved
-- off the day, does not collapse back into an earlier fingerprint.
--
-- v2_timestamptz_stamp is the only timestamp text this path compares. Callers
-- pass that text back. JavaScript must not round it through millisecond Date.

CREATE OR REPLACE FUNCTION public.v2_timestamptz_stamp(p_at timestamptz)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $v2_timestamptz_stamp$
  SELECT CASE
    WHEN p_at IS NULL THEN ''
    ELSE to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  END;
$v2_timestamptz_stamp$;

COMMENT ON FUNCTION public.v2_timestamptz_stamp(timestamptz) IS
  'UTC microsecond timestamp text for goal-day fingerprints and expected revisions. Not a general display format.';

REVOKE ALL ON FUNCTION public.v2_timestamptz_stamp(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_timestamptz_stamp(timestamptz) FROM anon;
REVOKE ALL ON FUNCTION public.v2_timestamptz_stamp(timestamptz) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_timestamptz_stamp(timestamptz) TO service_role;

-- True only when the win's own occurrence is this local day.
-- An explicit local date wins. A null local date uses the supplied timestamp window.
-- The result is boolean, never NULL, so a rejection test cannot skip a non-match.
CREATE OR REPLACE FUNCTION public.v2_win_qualifies_for_goal_day(
  p_occurred_local_date date,
  p_occurred_at timestamptz,
  p_day_key date,
  p_day_start timestamptz,
  p_day_end timestamptz
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $v2_win_qualifies_for_goal_day$
  SELECT (
    p_occurred_local_date = p_day_key
    OR (
      p_occurred_local_date IS NULL
      AND p_occurred_at >= p_day_start
      AND p_occurred_at < p_day_end
    )
  ) IS TRUE;
$v2_win_qualifies_for_goal_day$;

COMMENT ON FUNCTION public.v2_win_qualifies_for_goal_day(date, timestamptz, date, timestamptz, timestamptz) IS
  'Whether one occurrence belongs to one member-local day. Explicit local date first. Null local date uses the timestamp window. Never returns NULL.';

REVOKE ALL ON FUNCTION public.v2_win_qualifies_for_goal_day(date, timestamptz, date, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_win_qualifies_for_goal_day(date, timestamptz, date, timestamptz, timestamptz) FROM anon;
REVOKE ALL ON FUNCTION public.v2_win_qualifies_for_goal_day(date, timestamptz, date, timestamptz, timestamptz) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_win_qualifies_for_goal_day(date, timestamptz, date, timestamptz, timestamptz) TO service_role;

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
        AND v_goal.status IS NOT DISTINCT FROM 'active'
        AND v_goal.cadence_kind IS NOT DISTINCT FROM 'daily'
      )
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

CREATE OR REPLACE FUNCTION public.v2_goal_day_completion_snapshots(
  p_clerk_user_id text,
  p_items jsonb,
  p_day_key date,
  p_day_start timestamptz,
  p_day_end timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_goal_day_snapshots$
DECLARE
  v_item jsonb;
  v_out jsonb := '[]'::jsonb;
  v_id uuid;
  v_daily text;
  v_snap jsonb;
BEGIN
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RETURN '[]'::jsonb;
  END IF;
  IF jsonb_array_length(p_items) > 10 THEN
    RETURN NULL;
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    BEGIN
      v_id := (v_item->>'commitment_id')::uuid;
      v_daily := trim(coalesce(v_item->>'daily_accomplishment_id', ''));
    EXCEPTION
      WHEN invalid_text_representation THEN
        v_id := NULL;
        v_daily := '';
    END;
    IF v_id IS NULL OR v_daily = '' THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object('commitment_id', NULL, 'snapshot', NULL));
    ELSE
      v_snap := public.v2_goal_day_completion_snapshot(
        p_clerk_user_id, v_id, p_day_key, p_day_start, p_day_end, v_daily
      );
      v_out := v_out || jsonb_build_array(jsonb_build_object('commitment_id', v_id, 'snapshot', v_snap));
    END IF;
  END LOOP;
  RETURN v_out;
END;
$v2_goal_day_snapshots$;

COMMENT ON FUNCTION public.v2_goal_day_completion_snapshots(text, jsonb, date, timestamptz, timestamptz) IS
  'One read of the shared goal-day snapshot for the current goals on one selected day.';

REVOKE ALL ON FUNCTION public.v2_goal_day_completion_snapshots(text, jsonb, date, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_goal_day_completion_snapshots(text, jsonb, date, timestamptz, timestamptz) FROM anon;
REVOKE ALL ON FUNCTION public.v2_goal_day_completion_snapshots(text, jsonb, date, timestamptz, timestamptz) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_goal_day_completion_snapshots(text, jsonb, date, timestamptz, timestamptz) TO service_role;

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
     OR v_goal.status IS DISTINCT FROM 'active'
     OR v_goal.cadence_kind IS DISTINCT FROM 'daily'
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

-- One definition of which accountability events Coach Pat may treat as current evidence.
-- Unlinked legacy events stay. Negative and partial reports stay.
-- A linked positive report stays only when both dates are on or after the goal's
-- creation date: the accomplishment's current authoritative occurrence, and the
-- source event's own occurrence. Dates are member-local calendar dates, so a
-- date-only noon timestamp on the creation day still counts.
CREATE OR REPLACE FUNCTION public.v2_goal_outcome_event_kept(
  p_event_id uuid,
  p_event_type text,
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_time_zone text,
  p_created_local date,
  p_event_occurred_at timestamptz
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_goal_outcome_event_kept$
  SELECT
    NOT EXISTS (
      SELECT 1
      FROM public.v2_win AS w
      WHERE w.source_event_id = p_event_id
        AND w.clerk_user_id = p_clerk_user_id
    )
    OR p_event_type IN ('user_no', 'user_partial')
    OR (
      (
        p_created_local IS NULL
        OR (
          CASE
            WHEN p_event_occurred_at IS NULL THEN NULL
            ELSE (p_event_occurred_at AT TIME ZONE p_time_zone)::date
          END >= p_created_local
        ) IS TRUE
      )
      AND EXISTS (
        SELECT 1
        FROM public.v2_win AS w
        WHERE w.source_event_id = p_event_id
          AND w.clerk_user_id = p_clerk_user_id
          AND w.status = 'active'
          AND w.commitment_id = p_commitment_id
          AND w.win_kind = 'goal_win'
          AND (
            p_created_local IS NULL
            OR (
              COALESCE(
                w.occurred_local_date,
                CASE
                  WHEN w.occurred_at IS NULL THEN NULL
                  ELSE (w.occurred_at AT TIME ZONE p_time_zone)::date
                END
              ) >= p_created_local
            ) IS TRUE
          )
      )
    );
$v2_goal_outcome_event_kept$;

COMMENT ON FUNCTION public.v2_goal_outcome_event_kept(uuid, text, text, uuid, text, date, timestamptz) IS
  'Whether one accountability event is current coaching evidence for one owned goal. A linked positive stays only when the event date and the active accomplishment date are both on or after the goal existed. Hidden positives are not evidence. Negative, partial, and unlinked reports remain.';

REVOKE ALL ON FUNCTION public.v2_goal_outcome_event_kept(uuid, text, text, uuid, text, date, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_goal_outcome_event_kept(uuid, text, text, uuid, text, date, timestamptz) FROM anon;
REVOKE ALL ON FUNCTION public.v2_goal_outcome_event_kept(uuid, text, text, uuid, text, date, timestamptz) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_goal_outcome_event_kept(uuid, text, text, uuid, text, date, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.v2_recent_goal_outcome_events(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_time_zone text,
  p_limit integer
)
RETURNS TABLE (
  id uuid,
  event_type text,
  occurred_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_recent_outcomes$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_zone text := trim(coalesce(p_time_zone, ''));
  v_created timestamptz;
  v_created_local date;
  v_limit integer := 5;
BEGIN
  IF v_clerk = '' OR p_commitment_id IS NULL OR v_zone = '' THEN
    RETURN;
  END IF;
  IF p_limit BETWEEN 1 AND 5 THEN
    v_limit := p_limit;
  END IF;

  SELECT c.created_at
  INTO v_created
  FROM public.v2_commitment AS c
  WHERE c.id = p_commitment_id
    AND c.clerk_user_id = v_clerk;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  BEGIN
    v_created_local := (v_created AT TIME ZONE v_zone)::date;
  EXCEPTION
    WHEN invalid_parameter_value OR datetime_field_overflow OR invalid_datetime_format THEN
      RAISE EXCEPTION 'v2_recent_goal_outcomes_invalid_timezone' USING ERRCODE = '22023';
  END;

  RETURN QUERY
  SELECT e.id, e.event_type, e.occurred_at
  FROM public.v2_commitment_event AS e
  WHERE e.commitment_id = p_commitment_id
    AND e.clerk_user_id = v_clerk
    AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
    AND public.v2_goal_outcome_event_kept(
      e.id, e.event_type, v_clerk, p_commitment_id, v_zone, v_created_local, e.occurred_at
    )
  ORDER BY e.occurred_at DESC, e.id ASC
  LIMIT v_limit;
END;
$v2_recent_outcomes$;

COMMENT ON FUNCTION public.v2_recent_goal_outcome_events(text, uuid, text, integer) IS
  'At most five current accountability outcomes for one owned goal. The kept predicate runs before the limit. A linked positive stays only when both the event date and the accomplishment date are on or after the goal existed. Negative, partial, and unlinked reports stay.';

REVOKE ALL ON FUNCTION public.v2_recent_goal_outcome_events(text, uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_recent_goal_outcome_events(text, uuid, text, integer) FROM anon;
REVOKE ALL ON FUNCTION public.v2_recent_goal_outcome_events(text, uuid, text, integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_recent_goal_outcome_events(text, uuid, text, integer) TO service_role;

-- Sunday coaching reads one week, not the five most recent outcomes.
-- The kept predicate is the same one the recent reader uses.
CREATE OR REPLACE FUNCTION public.v2_goal_week_outcome_events(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_time_zone text,
  p_from timestamptz,
  p_through timestamptz,
  p_before timestamptz
)
RETURNS TABLE (
  id uuid,
  event_type text,
  occurred_at timestamptz,
  source text,
  payload_json jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_week_outcomes$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_zone text := trim(coalesce(p_time_zone, ''));
  v_created timestamptz;
  v_created_local date;
BEGIN
  IF v_clerk = ''
     OR p_commitment_id IS NULL
     OR v_zone = ''
     OR p_from IS NULL
     OR p_through IS NULL
     OR p_before IS NULL
     OR p_from > p_through
     OR p_through > p_before
  THEN
    RETURN;
  END IF;

  SELECT c.created_at
  INTO v_created
  FROM public.v2_commitment AS c
  WHERE c.id = p_commitment_id
    AND c.clerk_user_id = v_clerk;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  BEGIN
    v_created_local := (v_created AT TIME ZONE v_zone)::date;
  EXCEPTION
    WHEN invalid_parameter_value OR datetime_field_overflow OR invalid_datetime_format THEN
      RAISE EXCEPTION 'v2_goal_week_outcomes_invalid_timezone' USING ERRCODE = '22023';
  END;

  RETURN QUERY
  SELECT e.id, e.event_type, e.occurred_at, e.source, e.payload_json
  FROM public.v2_commitment_event AS e
  WHERE e.commitment_id = p_commitment_id
    AND e.clerk_user_id = v_clerk
    AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
    AND e.occurred_at >= p_from
    AND e.occurred_at <= p_through
    AND e.occurred_at < p_before
    AND public.v2_goal_outcome_event_kept(
      e.id, e.event_type, v_clerk, p_commitment_id, v_zone, v_created_local, e.occurred_at
    )
  ORDER BY e.occurred_at DESC, e.id DESC
  LIMIT 50;
END;
$v2_week_outcomes$;

COMMENT ON FUNCTION public.v2_goal_week_outcome_events(text, uuid, text, timestamptz, timestamptz, timestamptz) IS
  'At most fifty current accountability outcomes inside one Sunday coaching window. Uses the same kept predicate as the five-outcome reader and does not replace that reader.';

REVOKE ALL ON FUNCTION public.v2_goal_week_outcome_events(text, uuid, text, timestamptz, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_goal_week_outcome_events(text, uuid, text, timestamptz, timestamptz, timestamptz) FROM anon;
REVOKE ALL ON FUNCTION public.v2_goal_week_outcome_events(text, uuid, text, timestamptz, timestamptz, timestamptz) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_goal_week_outcome_events(text, uuid, text, timestamptz, timestamptz, timestamptz) TO service_role;

DROP FUNCTION IF EXISTS public.v2_goal_outcome_event_kept(uuid, text, text, uuid, text, date);

CREATE INDEX IF NOT EXISTS idx_v2_win_source_event_lookup
  ON public.v2_win (source_event_id, clerk_user_id, status, commitment_id, win_kind, occurred_local_date)
  WHERE source_event_id IS NOT NULL;

COMMENT ON INDEX public.idx_v2_win_source_event_lookup IS
  'Coaching outcome probes start at one source_event_id. The remaining columns cover the active, goal, and pre-goal checks without a heap read of every win.';

CREATE INDEX IF NOT EXISTS idx_v2_win_revision_previous_goal_day
  ON public.v2_win_revision (previous_commitment_id, previous_occurred_local_date, win_id)
  WHERE previous_occurred_local_date IS NOT NULL;

COMMENT ON INDEX public.idx_v2_win_revision_previous_goal_day IS
  'Goal-day fingerprints find wins that were revised off one goal and local date without scanning every revision.';

CREATE INDEX IF NOT EXISTS idx_v2_win_revision_previous_goal_instant
  ON public.v2_win_revision (previous_commitment_id, previous_occurred_at)
  WHERE previous_occurred_local_date IS NULL AND previous_occurred_at IS NOT NULL;

COMMENT ON INDEX public.idx_v2_win_revision_previous_goal_instant IS
  'Timestamp-fallback wins revised off a day are found by the previous instant, scoped to the goal.';

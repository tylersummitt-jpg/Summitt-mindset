-- Draft only. Do not apply from the app and do not run against production
-- until a human reviews it.
--
-- Additive read-only Main Goal day projection.
-- Creates two new functions. Does not replace any existing function.
-- Existing snapshot, writer, lock, deletion, stamp, and qualification
-- definitions stay unchanged.
--
-- Daily identity matches TypeScript dailyGoalCompletionId:
-- SHA-256 of summitt-victory-room-complete:v1:{goalId}:{YYYY-MM-DD},
-- then the same UUID shaping. Date text uses
-- to_char(p_day_key::timestamp, 'YYYY-MM-DD').
--
-- The main-day read is one STABLE statement. It uses the existing
-- snapshot function and deletion check. It does not write, lock, or
-- invent a new day-length rule. The route supplies the existing
-- local-day UTC window.
--
-- Apply this file as one transaction. In the Supabase SQL editor:
--   BEGIN;
--   -- this file
--   COMMIT;
-- A failure before COMMIT leaves the previous catalog unchanged.
-- After a successful apply, reload the API schema:
--   NOTIFY pgrst, 'reload schema';

BEGIN;

DO $v2_main_goal_day_precheck$
BEGIN
  IF to_regprocedure('public.v2_daily_goal_completion_id(uuid,date)') IS NOT NULL THEN
    RAISE EXCEPTION 'public.v2_daily_goal_completion_id(uuid,date) already exists';
  END IF;
  IF to_regprocedure('public.v2_main_goal_day_read(text,date,timestamptz,timestamptz)') IS NOT NULL THEN
    RAISE EXCEPTION 'public.v2_main_goal_day_read(text,date,timestamptz,timestamptz) already exists';
  END IF;
  IF to_regprocedure('public.v2_goal_day_completion_snapshot(text,uuid,date,timestamptz,timestamptz,text)') IS NULL THEN
    RAISE EXCEPTION 'required function public.v2_goal_day_completion_snapshot is missing';
  END IF;
  IF to_regprocedure('public.sms_account_deletion_member_blocked(text)') IS NULL THEN
    RAISE EXCEPTION 'required function public.sms_account_deletion_member_blocked is missing';
  END IF;
  IF to_regprocedure('public.v2_timestamptz_stamp(timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'required function public.v2_timestamptz_stamp is missing';
  END IF;
  IF to_regprocedure('public.v2_win_qualifies_for_goal_day(date,timestamptz,date,timestamptz,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'required function public.v2_win_qualifies_for_goal_day is missing';
  END IF;
  IF to_regprocedure('extensions.digest(bytea,text)') IS NULL THEN
    RAISE EXCEPTION 'required function extensions.digest(bytea,text) is missing';
  END IF;
END
$v2_main_goal_day_precheck$;

CREATE FUNCTION public.v2_daily_goal_completion_id(
  p_commitment_id uuid,
  p_day_key date
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $v2_daily_goal_completion_id$
  SELECT CASE
    WHEN p_commitment_id IS NULL OR p_day_key IS NULL THEN NULL
    ELSE
      substr(v.hex, 1, 8) || '-' ||
      substr(v.hex, 9, 4) || '-' ||
      '4' || substr(v.hex, 14, 3) || '-' ||
      'a' || substr(v.hex, 18, 3) || '-' ||
      substr(v.hex, 21, 12)
  END
  FROM (
    SELECT encode(
      extensions.digest(
        convert_to(
          'summitt-victory-room-complete:v1:'
            || p_commitment_id::text
            || ':'
            || to_char(p_day_key::timestamp, 'YYYY-MM-DD'),
          'UTF8'
        ),
        'sha256'
      ),
      'hex'
    ) AS hex
  ) AS v;
$v2_daily_goal_completion_id$;

COMMENT ON FUNCTION public.v2_daily_goal_completion_id(uuid, date) IS
  'Exact SQL equivalent of dailyGoalCompletionId. Same prefix, SHA-256, date text, and UUID shaping. Not a random UUID.';

REVOKE ALL ON FUNCTION public.v2_daily_goal_completion_id(uuid, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_daily_goal_completion_id(uuid, date) FROM anon;
REVOKE ALL ON FUNCTION public.v2_daily_goal_completion_id(uuid, date) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_daily_goal_completion_id(uuid, date) TO service_role;

CREATE FUNCTION public.v2_main_goal_day_read(
  p_clerk_user_id text,
  p_day_key date,
  p_day_start timestamptz,
  p_day_end timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_main_goal_day_read$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_count integer;
  v_goals jsonb := '[]'::jsonb;
  v_goal record;
  v_daily text;
  v_snap jsonb;
BEGIN
  IF v_clerk = ''
     OR p_day_key IS NULL
     OR p_day_start IS NULL
     OR p_day_end IS NULL
     OR p_day_end <= p_day_start
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  IF public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_deletion_blocked');
  END IF;

  SELECT count(*)::integer
  INTO v_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  IF v_count > 3 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'roster_exceeds_bound');
  END IF;

  FOR v_goal IN
    SELECT c.id
    FROM public.v2_commitment AS c
    WHERE c.clerk_user_id = v_clerk
      AND c.status = 'active'
      AND c.member_deleted_at IS NULL
    ORDER BY c.created_at DESC, c.id ASC
  LOOP
    v_daily := public.v2_daily_goal_completion_id(v_goal.id, p_day_key);
    IF v_daily IS NULL OR v_daily = '' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'snapshot_unavailable');
    END IF;

    v_snap := public.v2_goal_day_completion_snapshot(
      v_clerk,
      v_goal.id,
      p_day_key,
      p_day_start,
      p_day_end,
      v_daily
    );

    IF v_snap IS NULL
       OR jsonb_typeof(v_snap) IS DISTINCT FROM 'object'
       OR (v_snap->'goal'->>'id') IS DISTINCT FROM v_goal.id::text
       OR coalesce((v_snap->'goal'->>'eligible')::boolean, false) IS NOT TRUE
       OR coalesce(v_snap->'goal'->>'status', '') IS DISTINCT FROM 'active'
       OR coalesce(v_snap->>'fingerprint', '') !~ '^[0-9a-f]{32}$'
    THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'snapshot_unavailable');
    END IF;

    v_goals := v_goals || jsonb_build_array(
      jsonb_build_object(
        'commitment_id', v_goal.id,
        'snapshot', v_snap
      )
    );
  END LOOP;

  IF jsonb_array_length(v_goals) IS DISTINCT FROM v_count THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'roster_unavailable');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'day_key', p_day_key,
    'goals', v_goals
  );
END;
$v2_main_goal_day_read$;

COMMENT ON FUNCTION public.v2_main_goal_day_read(text, date, timestamptz, timestamptz) IS
  'One coherent Main Goal day read. Uses the existing snapshot function and daily accomplishment identity. Does not write.';

REVOKE ALL ON FUNCTION public.v2_main_goal_day_read(text, date, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_main_goal_day_read(text, date, timestamptz, timestamptz) FROM anon;
REVOKE ALL ON FUNCTION public.v2_main_goal_day_read(text, date, timestamptz, timestamptz) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_main_goal_day_read(text, date, timestamptz, timestamptz) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

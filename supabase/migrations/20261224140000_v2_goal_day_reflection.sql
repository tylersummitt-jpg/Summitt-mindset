-- Uninstalled draft. Do not apply from the app and do not run against production
-- until ChatGPT reviews this file against the live production schema.
--
-- Dedicated optional Main Goal day reflection. One current note per goal and
-- member-local calendar day. This is not a Goal Win, Proud Moment, miss,
-- partial, blocker, SMS, or accountability outcome.
--
-- Ownership is derived from the parent v2_commitment row. The reflection table
-- does not duplicate clerk_user_id. Writes take the existing
-- v2_lock_member_goal_mutation helper and do not modify that helper.
--
-- Account deletion: production purge physically deletes the member's
-- v2_commitment rows. ON DELETE CASCADE removes the matching reflections
-- and empty-state markers. This file does not replace
-- purge_app_data_for_account_deletion.
--
-- Apply this file as written. It already begins and ends one transaction.
-- Do not wrap it in a second BEGIN/COMMIT.
-- After a successful apply, reload the API schema:
--   NOTIFY pgrst, 'reload schema';
--
-- Production helper dependencies for pre-install verification:
--   public.v2_commitment
--   public.v2_lock_member_goal_mutation(text)
--   public.sms_account_deletion_member_blocked(text)
--   public.v2_timestamptz_stamp(timestamptz)

BEGIN;

DO $v2_goal_day_reflection_precheck$
BEGIN
  IF to_regclass('public.v2_goal_day_reflection') IS NOT NULL THEN
    RAISE EXCEPTION 'public.v2_goal_day_reflection already exists';
  END IF;
  IF to_regclass('public.v2_commitment') IS NULL THEN
    RAISE EXCEPTION 'required table public.v2_commitment is missing';
  END IF;
  IF to_regprocedure('public.v2_lock_member_goal_mutation(text)') IS NULL THEN
    RAISE EXCEPTION 'required function public.v2_lock_member_goal_mutation(text) is missing';
  END IF;
  IF to_regprocedure('public.sms_account_deletion_member_blocked(text)') IS NULL THEN
    RAISE EXCEPTION 'required function public.sms_account_deletion_member_blocked(text) is missing';
  END IF;
  IF to_regprocedure('public.v2_timestamptz_stamp(timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'required function public.v2_timestamptz_stamp(timestamptz) is missing';
  END IF;
  IF to_regprocedure('public.v2_goal_day_reflection_row(public.v2_goal_day_reflection)') IS NOT NULL THEN
    RAISE EXCEPTION 'public.v2_goal_day_reflection_row already exists';
  END IF;
  IF to_regprocedure('public.v2_read_goal_day_reflections(text,uuid[],date)') IS NOT NULL THEN
    RAISE EXCEPTION 'public.v2_read_goal_day_reflections already exists';
  END IF;
  IF to_regprocedure('public.v2_set_goal_day_reflection(text,uuid,date,date,text,text,uuid,integer,text,text,timestamptz,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'public.v2_set_goal_day_reflection already exists';
  END IF;
END
$v2_goal_day_reflection_precheck$;

CREATE TABLE public.v2_goal_day_reflection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commitment_id uuid NOT NULL REFERENCES public.v2_commitment (id) ON DELETE CASCADE,
  local_date date NOT NULL,
  body text NULL,
  revision integer NOT NULL DEFAULT 1,
  action_statement text NULL,
  cadence_kind text NULL,
  goal_updated_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT v2_goal_day_reflection_commitment_day_key UNIQUE (commitment_id, local_date),
  CONSTRAINT v2_goal_day_reflection_revision_chk CHECK (revision >= 1),
  CONSTRAINT v2_goal_day_reflection_live_or_empty_chk CHECK (
    (
      body IS NOT NULL
      AND char_length(body) <= 1000
      AND char_length(btrim(body, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')) >= 1
      AND action_statement IS NOT NULL
      AND char_length(btrim(action_statement)) >= 1
      AND char_length(action_statement) <= 4000
      AND cadence_kind IS NOT NULL
      AND cadence_kind IN ('daily', 'non_daily')
      AND goal_updated_at IS NOT NULL
    )
    OR (
      body IS NULL
      AND action_statement IS NULL
      AND cadence_kind IS NULL
      AND goal_updated_at IS NULL
    )
  )
);

COMMENT ON TABLE public.v2_goal_day_reflection IS
  'Optional member reflection for one owned goal and one described local day. Empty-state rows retain only the absence revision after removal. Not a Goal Win or accountability outcome. Service-role only.';

ALTER TABLE public.v2_goal_day_reflection ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM PUBLIC;
REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM anon;
REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.v2_goal_day_reflection TO service_role;

DO $v2_goal_day_reflection_readonly$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'readonly_user') THEN
    REVOKE ALL ON TABLE public.v2_goal_day_reflection FROM readonly_user;
  END IF;
END
$v2_goal_day_reflection_readonly$;

CREATE FUNCTION public.v2_goal_day_reflection_row(
  p_row public.v2_goal_day_reflection
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_goal_day_reflection_row$
  SELECT CASE
    WHEN p_row.body IS NULL THEN NULL
    ELSE jsonb_build_object(
      'id', p_row.id,
      'commitment_id', p_row.commitment_id,
      'local_date', to_char(p_row.local_date, 'YYYY-MM-DD'),
      'body', p_row.body,
      'revision', p_row.revision,
      'action_statement', p_row.action_statement,
      'cadence_kind', p_row.cadence_kind,
      'goal_updated_at', public.v2_timestamptz_stamp(p_row.goal_updated_at),
      'created_at', public.v2_timestamptz_stamp(p_row.created_at),
      'updated_at', public.v2_timestamptz_stamp(p_row.updated_at)
    )
  END;
$v2_goal_day_reflection_row$;

CREATE FUNCTION public.v2_read_goal_day_reflections(
  p_clerk_user_id text,
  p_commitment_ids uuid[],
  p_local_date date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $v2_read_goal_day_reflections$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_notes jsonb := '[]'::jsonb;
  v_previous jsonb := '[]'::jsonb;
  v_absences jsonb := '[]'::jsonb;
BEGIN
  IF v_clerk = '' OR p_local_date IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_deletion_blocked');
  END IF;
  IF coalesce(array_length(p_commitment_ids, 1), 0) > 10 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  IF p_commitment_ids IS NOT NULL AND coalesce(array_length(p_commitment_ids, 1), 0) > 0 THEN
    SELECT coalesce(jsonb_agg(public.v2_goal_day_reflection_row(r) ORDER BY r.commitment_id), '[]'::jsonb)
    INTO v_notes
    FROM public.v2_goal_day_reflection AS r
    JOIN public.v2_commitment AS c
      ON c.id = r.commitment_id
    WHERE r.commitment_id = ANY (p_commitment_ids)
      AND r.local_date = p_local_date
      AND r.body IS NOT NULL
      AND c.clerk_user_id = v_clerk;

    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'commitment_id', ids.commitment_id,
          'local_date', to_char(p_local_date, 'YYYY-MM-DD'),
          'revision', coalesce(r.revision, 0)
        )
        ORDER BY ids.commitment_id
      ),
      '[]'::jsonb
    )
    INTO v_absences
    FROM unnest(p_commitment_ids) AS ids(commitment_id)
    JOIN public.v2_commitment AS c
      ON c.id = ids.commitment_id
     AND c.clerk_user_id = v_clerk
    LEFT JOIN public.v2_goal_day_reflection AS r
      ON r.commitment_id = ids.commitment_id
     AND r.local_date = p_local_date
    WHERE r.id IS NULL OR r.body IS NULL;
  END IF;

  SELECT coalesce(jsonb_agg(public.v2_goal_day_reflection_row(r) ORDER BY r.commitment_id), '[]'::jsonb)
  INTO v_previous
  FROM public.v2_goal_day_reflection AS r
  JOIN public.v2_commitment AS c
    ON c.id = r.commitment_id
  WHERE r.local_date = p_local_date
    AND r.body IS NOT NULL
    AND c.clerk_user_id = v_clerk
    AND (
      c.member_deleted_at IS NOT NULL
      OR c.status IS DISTINCT FROM 'active'
    );

  RETURN jsonb_build_object(
    'ok', true,
    'notes', v_notes,
    'previous_notes', v_previous,
    'absences', v_absences
  );
END;
$v2_read_goal_day_reflections$;

CREATE FUNCTION public.v2_set_goal_day_reflection(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_local_date date,
  p_today date,
  p_intent text,
  p_body text,
  p_reflection_id uuid,
  p_expected_revision integer,
  p_expected_action_statement text,
  p_expected_cadence_kind text,
  p_expected_goal_updated_at timestamptz,
  p_expected_absence_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_set_goal_day_reflection$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_intent text := trim(coalesce(p_intent, ''));
  v_lock text;
  v_goal public.v2_commitment%ROWTYPE;
  v_row public.v2_goal_day_reflection%ROWTYPE;
  v_body text := coalesce(p_body, '');
  v_action text;
  v_cadence text;
  v_expected_action text := trim(regexp_replace(coalesce(p_expected_action_statement, ''), '\s+', ' ', 'g'));
  v_expected_cadence text := trim(coalesce(p_expected_cadence_kind, ''));
  v_action_matches boolean;
  v_live boolean;
  v_mutated_at timestamptz;
  v_ws constant text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
BEGIN
  IF v_clerk = ''
     OR p_commitment_id IS NULL
     OR p_local_date IS NULL
     OR p_today IS NULL
     OR v_intent NOT IN ('create', 'edit', 'remove')
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', CASE
        WHEN v_lock = 'account_deletion_blocked' THEN 'account_deletion_blocked'
        ELSE 'invalid_input'
      END
    );
  END IF;

  IF v_intent IS DISTINCT FROM 'remove' AND p_local_date > p_today THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'future');
  END IF;

  SELECT *
  INTO v_goal
  FROM public.v2_commitment AS c
  WHERE c.id = p_commitment_id
    AND c.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  SELECT *
  INTO v_row
  FROM public.v2_goal_day_reflection AS r
  WHERE r.commitment_id = p_commitment_id
    AND r.local_date = p_local_date
  FOR UPDATE;

  v_live := FOUND AND v_row.body IS NOT NULL;

  IF v_intent = 'remove' THEN
    IF NOT v_live THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
    END IF;
    IF p_reflection_id IS NULL OR p_expected_revision IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF v_row.id IS DISTINCT FROM p_reflection_id OR v_row.revision IS DISTINCT FROM p_expected_revision THEN
      RETURN jsonb_build_object(
        'ok', false,
        'reason', 'stale',
        'note', public.v2_goal_day_reflection_row(v_row)
      );
    END IF;

    v_mutated_at := clock_timestamp();
    UPDATE public.v2_goal_day_reflection AS r
    SET
      body = NULL,
      action_statement = NULL,
      cadence_kind = NULL,
      goal_updated_at = NULL,
      revision = r.revision + 1,
      updated_at = v_mutated_at
    WHERE r.id = v_row.id
      AND r.revision = v_row.revision
      AND r.body IS NOT NULL
    RETURNING * INTO v_row;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'stale');
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'result', 'removed',
      'note', NULL,
      'absence_revision', v_row.revision
    );
  END IF;

  IF v_goal.member_deleted_at IS NOT NULL OR v_goal.status IS DISTINCT FROM 'active' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ineligible');
  END IF;
  IF v_goal.cadence_kind IS NULL OR v_goal.cadence_kind NOT IN ('daily', 'non_daily') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ineligible');
  END IF;
  IF p_expected_goal_updated_at IS NULL
     OR v_goal.updated_at IS DISTINCT FROM p_expected_goal_updated_at THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale');
  END IF;

  v_action := trim(regexp_replace(coalesce(v_goal.behavior_statement, ''), '\s+', ' ', 'g'));
  v_cadence := v_goal.cadence_kind;
  IF v_action = '' OR char_length(v_action) > 4000 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ineligible');
  END IF;

  IF v_intent = 'create' THEN
    IF p_reflection_id IS NOT NULL OR p_expected_revision IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF p_expected_absence_revision IS NULL OR p_expected_absence_revision < 0 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF char_length(v_body) > 1000 OR char_length(btrim(v_body, v_ws)) < 1 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF v_expected_action = '' OR v_expected_cadence NOT IN ('daily', 'non_daily') THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF v_expected_action IS DISTINCT FROM v_action OR v_expected_cadence IS DISTINCT FROM v_cadence THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'stale_action');
    END IF;
    IF v_live THEN
      RETURN jsonb_build_object(
        'ok', false,
        'reason', 'stale',
        'note', public.v2_goal_day_reflection_row(v_row)
      );
    END IF;
    IF v_row.id IS NULL THEN
      IF p_expected_absence_revision IS DISTINCT FROM 0 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'stale');
      END IF;
      v_mutated_at := clock_timestamp();
      INSERT INTO public.v2_goal_day_reflection (
        commitment_id,
        local_date,
        body,
        revision,
        action_statement,
        cadence_kind,
        goal_updated_at,
        created_at,
        updated_at
      ) VALUES (
        p_commitment_id,
        p_local_date,
        v_body,
        1,
        v_action,
        v_cadence,
        v_goal.updated_at,
        v_mutated_at,
        v_mutated_at
      )
      RETURNING * INTO v_row;
    ELSE
      IF v_row.revision IS DISTINCT FROM p_expected_absence_revision THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'stale');
      END IF;
      v_mutated_at := clock_timestamp();
      UPDATE public.v2_goal_day_reflection AS r
      SET
        id = gen_random_uuid(),
        body = v_body,
        revision = r.revision + 1,
        action_statement = v_action,
        cadence_kind = v_cadence,
        goal_updated_at = v_goal.updated_at,
        created_at = v_mutated_at,
        updated_at = v_mutated_at
      WHERE r.commitment_id = p_commitment_id
        AND r.local_date = p_local_date
        AND r.body IS NULL
        AND r.revision = p_expected_absence_revision
      RETURNING * INTO v_row;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'stale');
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'result', 'created',
      'note', public.v2_goal_day_reflection_row(v_row)
    );
  END IF;

  IF NOT v_live THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF p_reflection_id IS NULL OR p_expected_revision IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;
  IF v_row.id IS DISTINCT FROM p_reflection_id OR v_row.revision IS DISTINCT FROM p_expected_revision THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'stale',
      'note', public.v2_goal_day_reflection_row(v_row)
    );
  END IF;

  IF char_length(v_body) > 1000 OR char_length(btrim(v_body, v_ws)) < 1 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  v_action_matches :=
    trim(regexp_replace(coalesce(v_row.action_statement, ''), '\s+', ' ', 'g')) = v_action
    AND v_row.cadence_kind = v_cadence;
  IF NOT v_action_matches THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'action_changed',
      'note', public.v2_goal_day_reflection_row(v_row)
    );
  END IF;
  IF v_expected_action IS DISTINCT FROM v_action OR v_expected_cadence IS DISTINCT FROM v_cadence THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_action');
  END IF;

  v_mutated_at := clock_timestamp();
  UPDATE public.v2_goal_day_reflection AS r
  SET
    body = v_body,
    revision = r.revision + 1,
    updated_at = v_mutated_at
  WHERE r.id = v_row.id
    AND r.revision = v_row.revision
    AND r.body IS NOT NULL
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'result', 'updated',
    'note', public.v2_goal_day_reflection_row(v_row)
  );
END;
$v2_set_goal_day_reflection$;

COMMENT ON FUNCTION public.v2_read_goal_day_reflections(text, uuid[], date) IS
  'Batch read of current Main Goal reflections, previous-goal notes, and empty-state absence revisions for one owned member and one local day.';
COMMENT ON FUNCTION public.v2_set_goal_day_reflection(text, uuid, date, date, text, text, uuid, integer, text, text, timestamptz, integer) IS
  'Create, edit, or remove one Main Goal day reflection under the existing member goal-mutation lock. Removal leaves an empty-state revision marker and does not require active Main Goal status.';

REVOKE ALL ON FUNCTION public.v2_goal_day_reflection_row(public.v2_goal_day_reflection) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_goal_day_reflection_row(public.v2_goal_day_reflection) FROM anon;
REVOKE ALL ON FUNCTION public.v2_goal_day_reflection_row(public.v2_goal_day_reflection) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_goal_day_reflection_row(public.v2_goal_day_reflection) TO service_role;

REVOKE ALL ON FUNCTION public.v2_read_goal_day_reflections(text, uuid[], date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_read_goal_day_reflections(text, uuid[], date) FROM anon;
REVOKE ALL ON FUNCTION public.v2_read_goal_day_reflections(text, uuid[], date) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_read_goal_day_reflections(text, uuid[], date) TO service_role;

REVOKE ALL ON FUNCTION public.v2_set_goal_day_reflection(text, uuid, date, date, text, text, uuid, integer, text, text, timestamptz, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_set_goal_day_reflection(text, uuid, date, date, text, text, uuid, integer, text, text, timestamptz, integer) FROM anon;
REVOKE ALL ON FUNCTION public.v2_set_goal_day_reflection(text, uuid, date, date, text, text, uuid, integer, text, text, timestamptz, integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_set_goal_day_reflection(text, uuid, date, date, text, text, uuid, integer, text, text, timestamptz, integer) TO service_role;

DO $v2_goal_day_reflection_readonly_fn$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'readonly_user') THEN
    REVOKE ALL ON FUNCTION public.v2_goal_day_reflection_row(public.v2_goal_day_reflection) FROM readonly_user;
    REVOKE ALL ON FUNCTION public.v2_read_goal_day_reflections(text, uuid[], date) FROM readonly_user;
    REVOKE ALL ON FUNCTION public.v2_set_goal_day_reflection(text, uuid, date, date, text, text, uuid, integer, text, text, timestamptz, integer) FROM readonly_user;
  END IF;
END
$v2_goal_day_reflection_readonly_fn$;

COMMIT;

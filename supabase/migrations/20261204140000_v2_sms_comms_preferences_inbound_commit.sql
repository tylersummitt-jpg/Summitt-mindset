-- Prepared for review. Not applied to production.
-- Extends v2_upsert_sms_comms_preferences(text, jsonb) with an inbound receipt
-- transaction. Ordinary callers omit inbound_commit and keep the production body.
-- Also keeps a database-generated text_schedule_result on later accepted-decision saves.
-- The owner guard is not modified.

CREATE OR REPLACE FUNCTION public.v2_upsert_sms_comms_preferences(
  p_clerk_user_id text,
  p_patch jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_row jsonb;
  v_commit jsonb;
  v_seen jsonb;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_prefs public.v2_user_sms_comms_preferences%ROWTYPE;
  v_sid text;
  v_token uuid;
  v_expected integer;
  v_current_revision integer;
  v_next_revision integer;
  v_mode text;
  v_pause_action text;
  v_zone_action text;
  v_cadence_action text;
  v_depends_on_zone boolean;
  v_preserve_legacy boolean;
  v_convert_null boolean;
  v_anchor timestamptz;
  v_requested_pause timestamptz;
  v_requested_zone text;
  v_requested_cadence text;
  v_day_patch jsonb;
  v_replacement jsonb;
  v_seen_schedule jsonb;
  v_seen_zone text;
  v_seen_pause timestamptz;
  v_seen_indefinite boolean;
  v_seen_cadence text;
  v_seen_weekend text;
  v_cur_schedule jsonb;
  v_cur_zone text;
  v_cur_pause timestamptz;
  v_cur_indefinite boolean;
  v_cur_cadence text;
  v_cur_weekend text;
  v_new_schedule jsonb;
  v_schedule_status text := 'none';
  v_pause_status text := 'none';
  v_zone_status text := 'none';
  v_cadence_status text := 'none';
  v_write_schedule boolean := false;
  v_write_pause boolean := false;
  v_write_zone boolean := false;
  v_write_cadence boolean := false;
  v_new_pause timestamptz;
  v_new_indefinite boolean;
  v_zone_mismatch boolean := false;
  v_pause_uses_requested_zone boolean := false;
  v_zone_known boolean := false;
  v_may_write boolean := false;
  v_have_prefs boolean := false;
  v_decision jsonb;
  v_receipt jsonb;
  v_count integer := 0;
  v_key text;
  v_value jsonb;
  v_keys_ok boolean;
  v_owned boolean;
BEGIN
  IF v_clerk = '' THEN
    RAISE EXCEPTION 'missing_clerk_user_id';
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RAISE EXCEPTION 'account_deletion' USING ERRCODE = 'P0001';
  END IF;

  IF NOT (p_patch ? 'inbound_commit') THEN
    INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id)
    VALUES (v_clerk)
    ON CONFLICT (clerk_user_id) DO NOTHING;

    UPDATE public.v2_user_sms_comms_preferences
    SET
      pause_until = CASE
        WHEN p_patch ? 'pause_until' THEN NULLIF(p_patch->>'pause_until', '')::timestamptz
        ELSE pause_until
      END,
      pause_reason_category = CASE
        WHEN p_patch ? 'pause_reason_category' THEN NULLIF(p_patch->>'pause_reason_category', '')
        ELSE pause_reason_category
      END,
      cadence_override = CASE
        WHEN p_patch ? 'cadence_override' THEN NULLIF(p_patch->>'cadence_override', '')
        ELSE cadence_override
      END,
      weekend_send_policy = CASE
        WHEN p_patch ? 'weekend_send_policy' THEN NULLIF(p_patch->>'weekend_send_policy', '')
        ELSE weekend_send_policy
      END,
      preferred_send_window = CASE
        WHEN p_patch ? 'preferred_send_window' THEN NULLIF(p_patch->>'preferred_send_window', '')
        ELSE preferred_send_window
      END,
      preferred_local_hour = CASE
        WHEN p_patch ? 'preferred_local_hour' THEN NULLIF(p_patch->>'preferred_local_hour', '')::smallint
        ELSE preferred_local_hour
      END,
      source_message_sid = CASE
        WHEN p_patch ? 'source_message_sid' THEN NULLIF(p_patch->>'source_message_sid', '')
        ELSE source_message_sid
      END,
      resume_prompt_sent_at = CASE
        WHEN p_patch ? 'resume_prompt_sent_at' THEN NULLIF(p_patch->>'resume_prompt_sent_at', '')::timestamptz
        ELSE resume_prompt_sent_at
      END,
      weekly_schedule = CASE
        WHEN NOT (p_patch ? 'weekly_schedule') THEN weekly_schedule
        WHEN jsonb_typeof(p_patch->'weekly_schedule') = 'null' THEN NULL
        ELSE p_patch->'weekly_schedule'
      END,
      schedule_timezone = CASE
        WHEN p_patch ? 'schedule_timezone' THEN NULLIF(p_patch->>'schedule_timezone', '')
        ELSE schedule_timezone
      END,
      pause_indefinite = CASE
        WHEN NOT (p_patch ? 'pause_indefinite') THEN pause_indefinite
        ELSE coalesce((p_patch->>'pause_indefinite')::boolean, false)
      END
    WHERE clerk_user_id = v_clerk;

    SELECT to_jsonb(prefs) INTO v_row
    FROM public.v2_user_sms_comms_preferences AS prefs
    WHERE prefs.clerk_user_id = v_clerk;
    RETURN v_row;
  END IF;

  v_commit := p_patch->'inbound_commit';
  IF jsonb_typeof(v_commit) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_commit->'seen') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_commit->'depends_on_timezone') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(v_commit->'preserve_legacy_frequency') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(v_commit->'converts_null_schedule') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(v_commit->'pause_uses_requested_zone') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(v_commit->'effective_timezone_known') IS DISTINCT FROM 'boolean'
     OR coalesce(v_commit->>'schedule_mode', '') NOT IN ('none', 'merge_days', 'replace_week', 'clarify')
     OR coalesce(v_commit->>'pause_action', '') NOT IN ('none', 'until', 'indefinite', 'resume', 'clarify')
     OR coalesce(v_commit->>'timezone_action', '') NOT IN ('none', 'set', 'clarify')
     OR coalesce(v_commit->>'cadence_action', '') NOT IN ('none', 'set', 'clear', 'clarify')
     OR coalesce(v_commit->>'anchored_at', '') !~ '^\d{4}-\d{2}-\d{2}T'
     OR coalesce(v_commit->>'expected_revision', '') !~ '^\d+$'
     OR btrim(coalesce(v_commit->>'message_sid', '')) = ''
     OR coalesce(v_commit->>'turn_token', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;

  v_mode := v_commit->>'schedule_mode';
  v_pause_action := v_commit->>'pause_action';
  v_zone_action := v_commit->>'timezone_action';
  v_cadence_action := v_commit->>'cadence_action';
  v_depends_on_zone := (v_commit->>'depends_on_timezone')::boolean;
  v_preserve_legacy := (v_commit->>'preserve_legacy_frequency')::boolean;
  v_convert_null := (v_commit->>'converts_null_schedule')::boolean;
  v_pause_uses_requested_zone := (v_commit->>'pause_uses_requested_zone')::boolean;
  v_zone_known := (v_commit->>'effective_timezone_known')::boolean;
  v_sid := btrim(v_commit->>'message_sid');
  v_token := (v_commit->>'turn_token')::uuid;
  v_expected := (v_commit->>'expected_revision')::integer;
  BEGIN
    v_anchor := (v_commit->>'anchored_at')::timestamptz;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END;
  v_seen := v_commit->'seen';

  IF v_mode = 'merge_days' THEN
    v_day_patch := v_commit->'day_patch';
    IF jsonb_typeof(v_day_patch) IS DISTINCT FROM 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(v_day_patch)) = 0 THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  ELSIF v_mode = 'replace_week' THEN
    v_replacement := v_commit->'replacement_schedule';
    IF jsonb_typeof(v_replacement) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;

  IF v_pause_action = 'until' THEN
    BEGIN
      v_requested_pause := nullif(v_commit->>'pause_until', '')::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END;
    IF v_requested_pause IS NULL THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;

  IF v_zone_action = 'set' THEN
    v_requested_zone := v_commit->>'schedule_timezone';
    IF v_requested_zone IS NULL OR v_requested_zone NOT IN (
      'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
      'America/Anchorage', 'Pacific/Honolulu', 'America/Phoenix'
    ) THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;

  IF v_cadence_action = 'set' THEN
    v_requested_cadence := v_commit->>'cadence_override';
    IF v_requested_cadence IS NULL OR v_requested_cadence NOT IN ('every_other_day', 'every_3_days') THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;

  IF v_mode <> 'none' AND NOT (v_seen ? 'weekly_schedule') THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;
  IF v_pause_action IN ('until', 'indefinite', 'resume')
     AND (NOT (v_seen ? 'pause_until') OR NOT (v_seen ? 'pause_indefinite')
          OR jsonb_typeof(v_seen->'pause_indefinite') IS DISTINCT FROM 'boolean') THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;
  IF (v_depends_on_zone OR v_zone_action = 'set') AND NOT (v_seen ? 'schedule_timezone') THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;
  IF (v_convert_null OR v_cadence_action IN ('set', 'clear') OR v_preserve_legacy)
     AND (NOT (v_seen ? 'cadence_override') OR NOT (v_seen ? 'weekend_send_policy') OR NOT (v_seen ? 'weekly_schedule')) THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;

  IF v_seen ? 'weekly_schedule' THEN
    IF jsonb_typeof(v_seen->'weekly_schedule') = 'null' THEN
      v_seen_schedule := NULL;
    ELSIF jsonb_typeof(v_seen->'weekly_schedule') = 'object' THEN
      v_seen_schedule := v_seen->'weekly_schedule';
    ELSE
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;
  IF v_seen ? 'schedule_timezone' THEN
    IF jsonb_typeof(v_seen->'schedule_timezone') = 'null' THEN
      v_seen_zone := NULL;
    ELSIF jsonb_typeof(v_seen->'schedule_timezone') = 'string' THEN
      v_seen_zone := v_seen->>'schedule_timezone';
    ELSE
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;
  IF v_seen ? 'pause_until' THEN
    BEGIN
      IF jsonb_typeof(v_seen->'pause_until') = 'null' THEN
        v_seen_pause := NULL;
      ELSIF jsonb_typeof(v_seen->'pause_until') = 'string' THEN
        v_seen_pause := (v_seen->>'pause_until')::timestamptz;
      ELSE
        RAISE EXCEPTION 'inbound_commit_invalid';
      END IF;
    EXCEPTION
      WHEN invalid_datetime_format OR datetime_field_overflow THEN
        RAISE EXCEPTION 'inbound_commit_invalid';
    END;
  END IF;
  IF v_seen ? 'pause_indefinite' THEN
    IF jsonb_typeof(v_seen->'pause_indefinite') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
    v_seen_indefinite := (v_seen->>'pause_indefinite')::boolean;
  END IF;
  IF v_seen ? 'cadence_override' THEN
    IF jsonb_typeof(v_seen->'cadence_override') = 'null' THEN
      v_seen_cadence := NULL;
    ELSIF jsonb_typeof(v_seen->'cadence_override') = 'string'
          AND v_seen->>'cadence_override' IN ('daily', 'every_other_day', 'every_3_days') THEN
      v_seen_cadence := v_seen->>'cadence_override';
    ELSE
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;

  IF v_seen ? 'weekend_send_policy' THEN
    IF jsonb_typeof(v_seen->'weekend_send_policy') = 'null' THEN
      v_seen_weekend := NULL;
    ELSIF jsonb_typeof(v_seen->'weekend_send_policy') = 'string'
          AND v_seen->>'weekend_send_policy' IN ('all', 'weekdays_only') THEN
      v_seen_weekend := v_seen->>'weekend_send_policy';
    ELSE
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
  END IF;

  IF v_mode = 'merge_days' AND v_seen_schedule IS NULL THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;
  IF v_mode = 'replace_week' AND v_seen_schedule IS NULL AND NOT v_convert_null THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;
  IF v_mode = 'replace_week' AND v_seen_schedule IS NOT NULL AND v_convert_null THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;

  -- A null stored token makes `token = uuid` SQL NULL. NULL is not ownership.
  v_owned := FOUND
    AND v_job.clerk_user_id IS NOT DISTINCT FROM v_clerk
    AND v_job.member_turn_token IS NOT NULL
    AND v_token IS NOT NULL
    AND v_job.member_turn_token IS NOT DISTINCT FROM v_token
    AND v_job.status IS NOT DISTINCT FROM 'processing'
    AND v_job.sent_at IS NULL
    AND v_job.outbound_message_sid IS NULL
    AND v_job.member_turn_lease_until IS NOT NULL
    AND v_job.member_turn_lease_until > clock_timestamp();
  IF v_owned IS NOT TRUE THEN
    RAISE EXCEPTION 'inbound_turn_not_owned';
  END IF;

  IF v_job.accepted_coaching_decision ? 'text_schedule_result'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'text_schedule_result') = 'object' THEN
    RETURN jsonb_build_object(
      'inbound_receipt', true,
      'recovered', true,
      'revision', nullif(v_job.accepted_coaching_decision->>'revision', '')::integer,
      'text_schedule_result', v_job.accepted_coaching_decision->'text_schedule_result',
      'preference', v_job.accepted_coaching_decision->'text_schedule_result'->'saved'
    );
  END IF;

  v_current_revision := coalesce(nullif(v_job.accepted_coaching_decision->>'revision', '')::integer, 0);
  IF v_job.accepted_coaching_decision IS NULL OR v_current_revision IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'inbound_revision_conflict';
  END IF;

  v_may_write := v_mode IN ('merge_days', 'replace_week')
    OR v_pause_action IN ('until', 'indefinite', 'resume')
    OR v_zone_action = 'set'
    OR v_cadence_action IN ('set', 'clear');

  IF v_may_write THEN
    INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id)
    VALUES (v_clerk)
    ON CONFLICT (clerk_user_id) DO NOTHING;

    SELECT * INTO v_prefs
    FROM public.v2_user_sms_comms_preferences
    WHERE clerk_user_id = v_clerk
    FOR UPDATE;
  ELSE
    SELECT * INTO v_prefs
    FROM public.v2_user_sms_comms_preferences
    WHERE clerk_user_id = v_clerk;
  END IF;
  v_have_prefs := FOUND;
  IF v_may_write AND NOT v_have_prefs THEN
    RAISE EXCEPTION 'inbound_commit_invalid';
  END IF;

  IF v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS NULL
     OR v_token IS NULL
     OR v_job.member_turn_token IS DISTINCT FROM v_token
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    RAISE EXCEPTION 'inbound_turn_not_owned';
  END IF;

  IF v_have_prefs THEN
    v_cur_schedule := v_prefs.weekly_schedule;
    v_cur_zone := v_prefs.schedule_timezone;
    v_cur_pause := v_prefs.pause_until;
    v_cur_indefinite := v_prefs.pause_indefinite;
    v_cur_cadence := v_prefs.cadence_override;
    v_cur_weekend := v_prefs.weekend_send_policy;
  ELSE
    v_cur_schedule := NULL;
    v_cur_zone := NULL;
    v_cur_pause := NULL;
    v_cur_indefinite := false;
    v_cur_cadence := NULL;
    v_cur_weekend := NULL;
  END IF;
  v_zone_mismatch := v_depends_on_zone AND v_cur_zone IS DISTINCT FROM v_seen_zone;

  IF v_mode = 'merge_days' THEN
    v_keys_ok := true;
    FOR v_key, v_value IN SELECT key, value FROM jsonb_each(v_day_patch)
    LOOP
      IF v_key NOT IN ('monday','tuesday','wednesday','thursday','friday','saturday','sunday') THEN
        v_keys_ok := false;
      ELSIF jsonb_typeof(v_value) = 'null' THEN
        NULL;
      ELSIF jsonb_typeof(v_value) = 'number'
            AND (v_value #>> '{}') ~ '^(0|[1-9][0-9]{0,3})$'
            AND (v_value #>> '{}')::integer BETWEEN 0 AND 1439 THEN
        NULL;
      ELSE
        v_keys_ok := false;
      END IF;
    END LOOP;
    IF NOT v_keys_ok THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
    IF v_cur_schedule IS NULL OR v_seen_schedule IS NULL THEN
      v_schedule_status := 'stale';
    ELSE
      v_schedule_status := 'saved';
      FOR v_key, v_value IN SELECT key, value FROM jsonb_each(v_day_patch)
      LOOP
        IF v_cur_schedule->v_key IS DISTINCT FROM v_seen_schedule->v_key THEN
          v_schedule_status := 'stale';
        END IF;
      END LOOP;
      IF v_schedule_status = 'saved' THEN
        v_new_schedule := v_cur_schedule || v_day_patch;
        IF v_new_schedule IS NOT DISTINCT FROM v_cur_schedule THEN
          v_schedule_status := 'already_set';
        ELSIF v_zone_mismatch OR (v_preserve_legacy AND v_cur_schedule IS NULL AND v_cur_cadence IN ('every_other_day', 'every_3_days')) THEN
          v_schedule_status := CASE WHEN v_zone_mismatch THEN 'stale' ELSE 'clarify' END;
        ELSE
          v_write_schedule := true;
        END IF;
      END IF;
    END IF;
  ELSIF v_mode = 'replace_week' THEN
    v_keys_ok := (SELECT count(*) FROM jsonb_object_keys(v_replacement)) = 7
      AND v_replacement ?& ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
    IF v_keys_ok THEN
      FOR v_key, v_value IN SELECT key, value FROM jsonb_each(v_replacement)
      LOOP
        IF jsonb_typeof(v_value) = 'null' THEN
          NULL;
        ELSIF jsonb_typeof(v_value) = 'number'
              AND (v_value #>> '{}') ~ '^(0|[1-9][0-9]{0,3})$'
              AND (v_value #>> '{}')::integer BETWEEN 0 AND 1439 THEN
          NULL;
        ELSE
          v_keys_ok := false;
        END IF;
      END LOOP;
    END IF;
    IF NOT v_keys_ok THEN
      RAISE EXCEPTION 'inbound_commit_invalid';
    END IF;
    IF v_seen_schedule IS NULL THEN
      IF v_cur_schedule IS NOT NULL
         OR v_cur_cadence IS DISTINCT FROM v_seen_cadence
         OR v_cur_weekend IS DISTINCT FROM v_seen_weekend THEN
        v_schedule_status := 'stale';
      ELSIF v_preserve_legacy AND v_cur_cadence IN ('every_other_day', 'every_3_days') THEN
        v_schedule_status := 'clarify';
      ELSIF v_zone_mismatch THEN
        v_schedule_status := 'stale';
      ELSE
        v_new_schedule := v_replacement;
        v_write_schedule := v_new_schedule IS DISTINCT FROM v_cur_schedule;
        v_schedule_status := CASE WHEN v_write_schedule THEN 'saved' ELSE 'already_set' END;
      END IF;
    ELSIF v_cur_schedule IS DISTINCT FROM v_seen_schedule OR v_zone_mismatch THEN
      v_schedule_status := 'stale';
    ELSE
      v_new_schedule := v_replacement;
      v_write_schedule := v_new_schedule IS DISTINCT FROM v_cur_schedule;
      v_schedule_status := CASE WHEN v_write_schedule THEN 'saved' ELSE 'already_set' END;
    END IF;
  ELSIF v_mode = 'clarify' THEN
    v_schedule_status := 'clarify';
  ELSIF v_mode = 'none' THEN
    v_schedule_status := 'none';
  END IF;

  IF v_pause_action = 'clarify' THEN
    v_pause_status := 'clarify';
  ELSIF v_pause_action = 'none' THEN
    v_pause_status := 'none';
  ELSIF v_cur_pause IS DISTINCT FROM v_seen_pause OR v_cur_indefinite IS DISTINCT FROM v_seen_indefinite THEN
    v_pause_status := 'stale';
  ELSIF v_pause_action = 'until' AND v_zone_mismatch THEN
    v_pause_status := 'stale';
  ELSIF v_pause_action = 'until'
        AND (v_requested_pause <= v_anchor
             OR v_requested_pause <= clock_timestamp()) THEN
    v_pause_status := 'failed';
  ELSIF v_pause_action = 'until' THEN
    v_new_pause := v_requested_pause;
    v_new_indefinite := false;
    v_write_pause := v_cur_pause IS DISTINCT FROM v_new_pause OR v_cur_indefinite IS DISTINCT FROM false;
    v_pause_status := CASE WHEN v_write_pause THEN 'saved' ELSE 'already_set' END;
  ELSIF v_pause_action = 'indefinite' THEN
    v_new_pause := NULL;
    v_new_indefinite := true;
    v_write_pause := v_cur_pause IS NOT NULL OR v_cur_indefinite IS DISTINCT FROM true;
    v_pause_status := CASE WHEN v_write_pause THEN 'saved' ELSE 'already_set' END;
  ELSIF v_pause_action = 'resume' THEN
    v_new_pause := NULL;
    v_new_indefinite := false;
    v_write_pause := v_cur_pause IS NOT NULL OR v_cur_indefinite IS DISTINCT FROM false;
    v_pause_status := CASE WHEN v_write_pause THEN 'saved' ELSE 'already_set' END;
  END IF;

  IF v_zone_action = 'clarify' THEN
    v_zone_status := 'clarify';
  ELSIF v_zone_action = 'none' THEN
    v_zone_status := 'none';
  ELSIF v_cur_zone IS DISTINCT FROM v_seen_zone THEN
    v_zone_status := 'stale';
  ELSIF v_cur_zone IS DISTINCT FROM v_requested_zone THEN
    v_write_zone := true;
    v_zone_status := 'saved';
  ELSE
    v_zone_status := 'already_set';
  END IF;

  -- A timed pause calculated in a newly requested zone is applied only when
  -- that zone is the zone this statement saves. An unknown effective zone is
  -- not a confirmed place to calculate a resume instant.
  IF v_pause_action = 'until' AND v_pause_status IN ('saved', 'already_set') THEN
    IF v_pause_uses_requested_zone THEN
      IF v_zone_status = 'saved'
         OR (v_zone_status = 'already_set' AND v_cur_zone IS NOT DISTINCT FROM v_requested_zone) THEN
        NULL;
      ELSIF v_zone_status = 'stale' THEN
        v_pause_status := 'stale';
        v_write_pause := false;
      ELSE
        v_pause_status := 'failed';
        v_write_pause := false;
      END IF;
    ELSIF v_zone_known IS NOT TRUE THEN
      v_pause_status := 'failed';
      v_write_pause := false;
    END IF;
  END IF;

  IF v_cadence_action = 'clarify' THEN
    v_cadence_status := 'clarify';
  ELSIF v_cadence_action = 'none' THEN
    v_cadence_status := 'none';
  ELSIF v_cur_cadence IS DISTINCT FROM v_seen_cadence OR v_cur_schedule IS DISTINCT FROM v_seen_schedule THEN
    v_cadence_status := 'stale';
  ELSIF v_cur_schedule IS NOT NULL THEN
    v_cadence_status := 'clarify';
  ELSIF v_cadence_action = 'set' AND v_cur_cadence IS DISTINCT FROM v_requested_cadence THEN
    v_write_cadence := true;
    v_cadence_status := 'saved';
  ELSIF v_cadence_action = 'clear' AND v_cur_cadence IS NOT NULL THEN
    v_requested_cadence := NULL;
    v_write_cadence := true;
    v_cadence_status := 'saved';
  ELSE
    v_cadence_status := 'already_set';
  END IF;

  IF v_write_schedule OR v_write_pause OR v_write_zone OR v_write_cadence THEN
    UPDATE public.v2_user_sms_comms_preferences
    SET
      weekly_schedule = CASE WHEN v_write_schedule THEN v_new_schedule ELSE weekly_schedule END,
      pause_until = CASE WHEN v_write_pause THEN v_new_pause ELSE pause_until END,
      pause_indefinite = CASE WHEN v_write_pause THEN v_new_indefinite ELSE pause_indefinite END,
      pause_reason_category = CASE
        WHEN v_write_pause AND v_pause_action IN ('until', 'indefinite') THEN 'pause_request'
        WHEN v_write_pause AND v_pause_action = 'resume' THEN NULL
        ELSE pause_reason_category
      END,
      schedule_timezone = CASE WHEN v_write_zone THEN v_requested_zone ELSE schedule_timezone END,
      cadence_override = CASE WHEN v_write_cadence THEN v_requested_cadence ELSE cadence_override END,
      source_message_sid = v_sid
    WHERE clerk_user_id = v_clerk;
  END IF;

  SELECT * INTO v_prefs
  FROM public.v2_user_sms_comms_preferences
  WHERE clerk_user_id = v_clerk;
  v_have_prefs := FOUND;

  v_receipt := jsonb_build_object(
    'version', 'text_schedule_result_v1',
    'message_sid', v_sid,
    'anchored_at', v_commit->>'anchored_at',
    'outcomes', jsonb_build_object(
      'schedule', v_schedule_status,
      'pause', v_pause_status,
      'timezone', v_zone_status,
      'cadence', v_cadence_status
    ),
    'saved', CASE WHEN v_have_prefs THEN jsonb_build_object(
      'weekly_schedule', v_prefs.weekly_schedule,
      'schedule_timezone', v_prefs.schedule_timezone,
      'pause_until', v_prefs.pause_until,
      'pause_indefinite', v_prefs.pause_indefinite,
      'cadence_override', v_prefs.cadence_override,
      'weekend_send_policy', v_prefs.weekend_send_policy
    ) ELSE jsonb_build_object(
      'weekly_schedule', NULL,
      'schedule_timezone', NULL,
      'pause_until', NULL,
      'pause_indefinite', false,
      'cadence_override', NULL,
      'weekend_send_policy', NULL
    ) END
  );

  v_next_revision := v_expected + 1;
  v_decision := jsonb_set(v_job.accepted_coaching_decision, '{text_schedule_result}', v_receipt, true);
  v_decision := jsonb_set(v_decision, '{revision}', to_jsonb(v_next_revision), true);

  UPDATE public.sms_inbound_coach_jobs
  SET accepted_coaching_decision = v_decision,
      member_turn_lease_until = clock_timestamp() + interval '240 seconds',
      updated_at = clock_timestamp()
  WHERE message_sid = v_sid
    AND clerk_user_id IS NOT DISTINCT FROM v_clerk
    AND member_turn_token IS NOT NULL
    AND member_turn_token IS NOT DISTINCT FROM v_token
    AND status = 'processing'
    AND sent_at IS NULL
    AND outbound_message_sid IS NULL
    AND member_turn_lease_until > clock_timestamp();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'inbound_receipt_not_persisted';
  END IF;

  RETURN jsonb_build_object(
    'inbound_receipt', true,
    'recovered', false,
    'revision', v_next_revision,
    'text_schedule_result', v_receipt,
    'preference', v_receipt->'saved'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.v2_upsert_sms_comms_preferences(text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_upsert_sms_comms_preferences(text, jsonb)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_save_inbound_accepted_decision(
  p_message_sid text,
  p_turn_token uuid,
  p_decision jsonb,
  p_expected_revision integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_clerk text;
  v_revision integer;
BEGIN
  IF p_turn_token IS NULL OR coalesce(trim(p_message_sid), '') = '' OR p_decision IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid);

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid)
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= now()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF p_expected_revision IS NULL THEN
    IF v_job.accepted_coaching_decision IS NOT NULL THEN
      RETURN NULL;
    END IF;
  ELSIF p_expected_revision = 0 THEN
    IF v_job.accepted_coaching_decision IS NOT NULL
       AND coalesce(v_job.accepted_coaching_decision->>'revision', '0') <> '0' THEN
      RETURN NULL;
    END IF;
  ELSIF coalesce(v_job.accepted_coaching_decision->>'revision', '') <> p_expected_revision::text THEN
    RETURN NULL;
  END IF;

  IF v_job.accepted_coaching_decision ? 'text_schedule_result'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'text_schedule_result') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{text_schedule_result}',
      v_job.accepted_coaching_decision->'text_schedule_result',
      true
    );
  ELSIF p_decision ? 'text_schedule_result' THEN
    p_decision := p_decision - 'text_schedule_result';
  END IF;

  IF v_job.accepted_coaching_decision ? 'text_schedule_plan'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'text_schedule_plan') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{text_schedule_plan}',
      v_job.accepted_coaching_decision->'text_schedule_plan',
      true
    );
  END IF;

  v_revision := coalesce(p_expected_revision, 0) + 1;
  UPDATE public.sms_inbound_coach_jobs
  SET accepted_coaching_decision = jsonb_set(p_decision, '{revision}', to_jsonb(v_revision), true),
      member_turn_lease_until = now() + interval '240 seconds',
      updated_at = now()
  WHERE message_sid = v_job.message_sid
    AND member_turn_token = p_turn_token
    AND member_turn_lease_until > now();

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN v_revision;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_save_inbound_accepted_decision(text, uuid, jsonb, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_save_inbound_accepted_decision(text, uuid, jsonb, integer)
  TO service_role;

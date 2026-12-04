-- Isolated checks for the corrected inbound preference transaction.

CREATE TABLE public.stage1_local_results (
  name text PRIMARY KEY,
  ok boolean NOT NULL,
  detail text
);

CREATE FUNCTION public.stage1_record(p_name text, p_ok boolean, p_detail text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.stage1_local_results(name, ok, detail)
  VALUES (p_name, p_ok, p_detail)
  ON CONFLICT (name) DO UPDATE SET ok = EXCLUDED.ok, detail = EXCLUDED.detail;
  IF NOT p_ok THEN
    RAISE WARNING 'FAIL % — %', p_name, p_detail;
  END IF;
END;
$$;

CREATE FUNCTION public.stage1_week(p_minute integer)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'monday', p_minute, 'tuesday', p_minute, 'wednesday', p_minute, 'thursday', p_minute,
    'friday', p_minute, 'saturday', p_minute, 'sunday', p_minute
  );
$$;

CREATE FUNCTION public.stage1_decision()
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'version', 'inbound_sol_decision_v1',
    'goal_change', jsonb_build_object('intent', 'none'),
    'goal_request_id', 'req-1',
    'brief', jsonb_build_object('marker', 'brief'),
    'accomplishment_ids', jsonb_build_array('acc-1'),
    'consequences_applied', jsonb_build_array('acc-1'),
    'outbound_reply', jsonb_build_object(
      'body', 'Good.',
      'question_goal_id', NULL,
      'photo_requested', false,
      'candidate_photo_win_id', NULL
    ),
    'revision', 1
  );
$$;

CREATE FUNCTION public.stage1_seed(
  p_user text,
  p_sid text,
  p_token uuid,
  p_status text DEFAULT 'processing'
)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.sms_inbound_coach_jobs (
    message_sid, clerk_user_id, from_phone, raw_body, status,
    member_turn_token, member_turn_lease_until, accepted_coaching_decision
  ) VALUES (
    p_sid, p_user, '+15555550100', 'synthetic', p_status,
    p_token, clock_timestamp() + interval '10 minutes', public.stage1_decision()
  );
  INSERT INTO public.sms_identities (clerk_user_id, sms_opted_out)
  VALUES (p_user, true)
  ON CONFLICT (clerk_user_id) DO NOTHING;
END;
$$;

CREATE FUNCTION public.stage1_commit(
  p_sid text,
  p_token uuid,
  p_rev integer,
  p_seen jsonb,
  p_mode text,
  p_day_patch jsonb,
  p_replacement jsonb,
  p_pause text,
  p_pause_until text,
  p_zone_action text,
  p_zone text,
  p_cadence_action text,
  p_cadence text,
  p_depends boolean,
  p_preserve boolean,
  p_convert boolean,
  p_anchor text DEFAULT '2026-12-04T15:05:00Z',
  p_pause_uses_requested boolean DEFAULT false,
  p_zone_known boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'message_sid', p_sid,
    'turn_token', p_token,
    'expected_revision', p_rev,
    'anchored_at', p_anchor,
    'seen', p_seen,
    'schedule_mode', p_mode,
    'day_patch', p_day_patch,
    'replacement_schedule', p_replacement,
    'pause_action', p_pause,
    'pause_until', p_pause_until,
    'timezone_action', p_zone_action,
    'schedule_timezone', p_zone,
    'cadence_action', p_cadence_action,
    'cadence_override', p_cadence,
    'depends_on_timezone', p_depends,
    'preserve_legacy_frequency', p_preserve,
    'converts_null_schedule', p_convert,
    'pause_uses_requested_zone', p_pause_uses_requested,
    'effective_timezone_known', p_zone_known
  );
$$;

CREATE FUNCTION public.stage1_run(p_user text, p_commit jsonb)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT public.v2_upsert_sms_comms_preferences(
    p_user,
    jsonb_build_object('inbound_commit', p_commit)
  );
$$;

CREATE FUNCTION public.stage1_raises(p_user text, p_commit jsonb, p_fragment text)
RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM public.stage1_run(p_user, p_commit);
  RETURN false;
EXCEPTION WHEN OTHERS THEN
  RETURN position(p_fragment in SQLERRM) > 0;
END;
$$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- 1. Ordinary Account write changes only the supplied fields.
SELECT public.v2_upsert_sms_comms_preferences(
  'user_ordinary',
  jsonb_build_object(
    'weekly_schedule', public.stage1_week(420),
    'schedule_timezone', 'America/Chicago',
    'cadence_override', 'every_other_day',
    'weekend_send_policy', 'weekdays_only',
    'preferred_local_hour', 15,
    'preferred_send_window', 'morning',
    'source_message_sid', 'SMaccount',
    'resume_prompt_sent_at', '2026-12-01T12:00:00Z',
    'pause_indefinite', false,
    'pause_reason_category', 'travel'
  )
);

SELECT public.v2_upsert_sms_comms_preferences(
  'user_ordinary',
  jsonb_build_object('pause_until', '2026-12-20T13:00:00Z')
);

SELECT public.stage1_record(
  '01_ordinary_account_write',
  (
    SELECT pause_until = '2026-12-20T13:00:00Z'::timestamptz
      AND weekly_schedule = public.stage1_week(420)
      AND schedule_timezone = 'America/Chicago'
      AND cadence_override = 'every_other_day'
      AND weekend_send_policy = 'weekdays_only'
      AND preferred_local_hour = 15
      AND preferred_send_window = 'morning'
      AND source_message_sid = 'SMaccount'
      AND resume_prompt_sent_at = '2026-12-01T12:00:00Z'::timestamptz
      AND pause_indefinite = false
      AND pause_reason_category = 'travel'
      AND pending_photo_request_win_id IS NULL
    FROM public.v2_user_sms_comms_preferences
    WHERE clerk_user_id = 'user_ordinary'
  ),
  'ordinary pause_until patch left the schedule and metadata in place'
);

-- 2. Ordinary pause clear and indefinite resume leave the weekly schedule.
SELECT public.v2_upsert_sms_comms_preferences(
  'user_ordinary',
  jsonb_build_object(
    'pause_until', NULL,
    'pause_reason_category', NULL,
    'pause_indefinite', false
  )
);

SELECT public.stage1_record(
  '02_ordinary_pause_resume',
  (
    SELECT pause_until IS NULL
      AND pause_reason_category IS NULL
      AND pause_indefinite = false
      AND weekly_schedule = public.stage1_week(420)
      AND cadence_override = 'every_other_day'
    FROM public.v2_user_sms_comms_preferences
    WHERE clerk_user_id = 'user_ordinary'
  ),
  'ordinary resume cleared pause fields and kept the week'
);

-- 3. Valid owned operation saves the preference and the receipt together.
SELECT public.stage1_seed('user_owned', 'SMowned', '11111111-1111-4111-8111-111111111111');
INSERT INTO public.v2_user_sms_comms_preferences (
  clerk_user_id, weekly_schedule, schedule_timezone, preferred_local_hour, resume_prompt_sent_at
) VALUES (
  'user_owned', public.stage1_week(420), 'America/Chicago', 15, '2026-11-01T00:00:00Z'
);

SELECT public.stage1_run(
  'user_owned',
  public.stage1_commit(
    'SMowned', '11111111-1111-4111-8111-111111111111', 1,
    jsonb_build_object(
      'weekly_schedule', public.stage1_week(420),
      'schedule_timezone', 'America/Chicago',
      'pause_until', NULL,
      'pause_indefinite', false,
      'cadence_override', NULL,
      'weekend_send_policy', NULL
    ),
    'merge_days', jsonb_build_object('thursday', 540), NULL,
    'none', NULL, 'none', NULL, 'none', NULL,
    false, false, false
  )
);

SELECT public.stage1_record(
  '03_owned_save_is_atomic',
  (
    SELECT p.weekly_schedule->>'thursday' = '540'
      AND p.weekly_schedule->>'monday' = '420'
      AND p.preferred_local_hour = 15
      AND p.resume_prompt_sent_at = '2026-11-01T00:00:00Z'::timestamptz
      AND p.source_message_sid = 'SMowned'
      AND j.accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'schedule' = 'saved'
      AND j.accepted_coaching_decision->'text_schedule_result'->'saved'->'weekly_schedule'->>'thursday' = '540'
      AND j.accepted_coaching_decision->'text_schedule_result'->>'anchored_at' = '2026-12-04T15:05:00Z'
      AND j.accepted_coaching_decision->'goal_change'->>'intent' = 'none'
      AND j.accepted_coaching_decision->'accomplishment_ids'->>0 = 'acc-1'
      AND (j.accepted_coaching_decision->>'revision')::int = 2
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j ON j.clerk_user_id = p.clerk_user_id
    WHERE p.clerk_user_id = 'user_owned'
  ),
  'thursday minute and receipt were stored on the existing decision'
);

-- 4 and 5. Retry and lost-response recovery do not write again.
CREATE TEMP TABLE stage1_owned_stamp AS
SELECT updated_at FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_owned';

SELECT public.stage1_run(
  'user_owned',
  public.stage1_commit(
    'SMowned', '11111111-1111-4111-8111-111111111111', 1,
    jsonb_build_object('weekly_schedule', public.stage1_week(420)),
    'merge_days', jsonb_build_object('thursday', 100), NULL,
    'none', NULL, 'none', NULL, 'none', NULL,
    false, false, false
  )
);

SELECT public.stage1_record(
  '04_retry_does_not_mutate',
  (
    SELECT weekly_schedule->>'thursday' = '540'
      AND updated_at = (SELECT updated_at FROM stage1_owned_stamp)
    FROM public.v2_user_sms_comms_preferences
    WHERE clerk_user_id = 'user_owned'
  ),
  'retry left thursday at 540 and did not update the preference row'
);

SELECT public.stage1_record(
  '05_lost_response_recovers_receipt',
  (
    SELECT public.stage1_run(
      'user_owned',
      public.stage1_commit(
        'SMowned', '11111111-1111-4111-8111-111111111111', 99,
        '{}'::jsonb, 'none', NULL, NULL,
        'none', NULL, 'none', NULL, 'none', NULL,
        false, false, false
      )
    )->'text_schedule_result' = j.accepted_coaching_decision->'text_schedule_result'
    AND public.stage1_run(
      'user_owned',
      public.stage1_commit(
        'SMowned', '11111111-1111-4111-8111-111111111111', 99,
        '{}'::jsonb, 'none', NULL, NULL,
        'none', NULL, 'none', NULL, 'none', NULL,
        false, false, false
      )
    )->>'recovered' = 'true'
    AND public.stage1_run(
      'user_owned',
      public.stage1_commit(
        'SMowned', '11111111-1111-4111-8111-111111111111', 99,
        '{}'::jsonb, 'none', NULL, NULL,
        'none', NULL, 'none', NULL, 'none', NULL,
        false, false, false
      )
    )->'preference'->>'pause_indefinite' = 'false'
    FROM public.sms_inbound_coach_jobs j
    WHERE j.message_sid = 'SMowned'
  ),
  'recovery returned the stored receipt and its saved snapshot'
);

-- 6. Wrong or expired token cannot mutate or recover.
SELECT public.stage1_record(
  '06_wrong_token_rejected',
  public.stage1_raises(
    'user_owned',
    public.stage1_commit(
      'SMowned', '22222222-2222-4222-8222-222222222222', 2,
      jsonb_build_object('weekly_schedule', public.stage1_week(540)),
      'merge_days', jsonb_build_object('monday', 100), NULL,
      'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_turn_not_owned'
  )
  AND (
    SELECT weekly_schedule->>'monday' = '420'
      AND accepted_coaching_decision->'text_schedule_result'->>'message_sid' = 'SMowned'
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
    WHERE p.clerk_user_id = 'user_owned'
  ),
  'wrong token did not change monday or the receipt'
);

UPDATE public.sms_inbound_coach_jobs
SET member_turn_lease_until = clock_timestamp() - interval '1 minute'
WHERE message_sid = 'SMowned';

SELECT public.stage1_record(
  '06b_expired_token_cannot_recover',
  public.stage1_raises(
    'user_owned',
    public.stage1_commit(
      'SMowned', '11111111-1111-4111-8111-111111111111', 2,
      '{}'::jsonb, 'none', NULL, NULL, 'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_turn_not_owned'
  )
  AND (SELECT weekly_schedule->>'thursday' = '540' FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_owned'),
  'expired lease did not recover or rewrite'
);

UPDATE public.sms_inbound_coach_jobs
SET member_turn_lease_until = clock_timestamp() + interval '10 minutes'
WHERE message_sid = 'SMowned';

-- 7. Non-processing job cannot execute.
SELECT public.stage1_seed('user_ready', 'SMready', '33333333-3333-4333-8333-333333333333', 'reply_ready');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule)
VALUES ('user_ready', public.stage1_week(420));

SELECT public.stage1_record(
  '07_non_processing_rejected',
  public.stage1_raises(
    'user_ready',
    public.stage1_commit(
      'SMready', '33333333-3333-4333-8333-333333333333', 1,
      jsonb_build_object(
        'weekly_schedule', public.stage1_week(420),
        'pause_until', NULL,
        'pause_indefinite', false
      ),
      'none', NULL, NULL, 'indefinite', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_turn_not_owned'
  )
  AND (SELECT pause_indefinite = false FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_ready'),
  'reply_ready did not pause'
);

-- 8. Revision conflict does not mutate.
SELECT public.stage1_seed('user_rev', 'SMrev', '44444444-4444-4444-8444-444444444444');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule)
VALUES ('user_rev', public.stage1_week(420));

SELECT public.stage1_record(
  '08_revision_conflict',
  public.stage1_raises(
    'user_rev',
    public.stage1_commit(
      'SMrev', '44444444-4444-4444-8444-444444444444', 0,
      jsonb_build_object('weekly_schedule', public.stage1_week(420)),
      'merge_days', jsonb_build_object('monday', 100), NULL,
      'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_revision_conflict'
  )
  AND (SELECT weekly_schedule->>'monday' = '420' FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_rev')
  AND (SELECT NOT (accepted_coaching_decision ? 'text_schedule_result') FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SMrev'),
  'old revision did not write'
);

-- 9. Unrelated newer weekday survives a merge.
SELECT public.stage1_seed('user_merge', 'SMmerge', '55555555-5555-4555-8555-555555555555');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule, schedule_timezone)
VALUES (
  'user_merge',
  public.stage1_week(420) || jsonb_build_object('thursday', 600),
  'America/Chicago'
);

SELECT public.stage1_run(
  'user_merge',
  public.stage1_commit(
    'SMmerge', '55555555-5555-4555-8555-555555555555', 1,
    jsonb_build_object('weekly_schedule', public.stage1_week(420)),
    'merge_days', jsonb_build_object('monday', 480), NULL,
    'none', NULL, 'none', NULL, 'none', NULL,
    false, false, false
  )
);

SELECT public.stage1_record(
  '09_unrelated_weekday_survives',
  (
    SELECT weekly_schedule->>'monday' = '480'
      AND weekly_schedule->>'thursday' = '600'
      AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'schedule' = 'saved'
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
    WHERE p.clerk_user_id = 'user_merge'
  ),
  'monday changed and the newer thursday minute stayed'
);

-- 10. Conflicting weekday is stale.
SELECT public.stage1_seed('user_stale', 'SMstale', '66666666-6666-4666-8666-666666666666');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule)
VALUES ('user_stale', public.stage1_week(420) || jsonb_build_object('monday', 600));

SELECT public.stage1_run(
  'user_stale',
  public.stage1_commit(
    'SMstale', '66666666-6666-4666-8666-666666666666', 1,
    jsonb_build_object('weekly_schedule', public.stage1_week(420)),
    'merge_days', jsonb_build_object('monday', 480), NULL,
    'none', NULL, 'none', NULL, 'none', NULL,
    false, false, false
  )
);

SELECT public.stage1_record(
  '10_conflicting_weekday_stale',
  (
    SELECT weekly_schedule->>'monday' = '600'
      AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'schedule' = 'stale'
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
    WHERE p.clerk_user_id = 'user_stale'
  ),
  'newer monday minute was not overwritten'
);

-- 11. Changed cadence or weekend policy blocks null-schedule conversion.
SELECT public.stage1_seed('user_cadence', 'SMcadence', '77777777-7777-4777-8777-777777777777');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, cadence_override, weekend_send_policy)
VALUES ('user_cadence', 'every_3_days', NULL);

SELECT public.stage1_run(
  'user_cadence',
  public.stage1_commit(
    'SMcadence', '77777777-7777-4777-8777-777777777777', 1,
    jsonb_build_object(
      'weekly_schedule', NULL,
      'cadence_override', 'every_other_day',
      'weekend_send_policy', NULL
    ),
    'replace_week', NULL, public.stage1_week(480),
    'none', NULL, 'none', NULL, 'none', NULL,
    false, false, true
  )
);

SELECT public.stage1_seed('user_weekend', 'SMweekend', '88888888-8888-4888-8888-888888888888');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekend_send_policy)
VALUES ('user_weekend', 'weekdays_only');

SELECT public.stage1_run(
  'user_weekend',
  public.stage1_commit(
    'SMweekend', '88888888-8888-4888-8888-888888888888', 1,
    jsonb_build_object(
      'weekly_schedule', NULL,
      'cadence_override', NULL,
      'weekend_send_policy', NULL
    ),
    'replace_week', NULL, public.stage1_week(480),
    'none', NULL, 'none', NULL, 'none', NULL,
    false, false, true
  )
);

SELECT public.stage1_record(
  '11_legacy_conversion_stale',
  (
    SELECT
      (SELECT weekly_schedule IS NULL AND cadence_override = 'every_3_days'
         AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'schedule' = 'stale'
       FROM public.v2_user_sms_comms_preferences p
       JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
       WHERE p.clerk_user_id = 'user_cadence')
      AND
      (SELECT weekly_schedule IS NULL AND weekend_send_policy = 'weekdays_only'
         AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'schedule' = 'stale'
       FROM public.v2_user_sms_comms_preferences p
       JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
       WHERE p.clerk_user_id = 'user_weekend')
  ),
  'changed cadence and weekend policy did not become a weekly schedule'
);

-- Legacy time-only request must not turn every-other-day into a daily week.
SELECT public.stage1_seed('user_alt', 'SMalt', '99999999-9999-4999-8999-999999999999');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, cadence_override)
VALUES ('user_alt', 'every_other_day');

SELECT public.stage1_run(
  'user_alt',
  public.stage1_commit(
    'SMalt', '99999999-9999-4999-8999-999999999999', 1,
    jsonb_build_object(
      'weekly_schedule', NULL,
      'cadence_override', 'every_other_day',
      'weekend_send_policy', NULL
    ),
    'replace_week', NULL, public.stage1_week(540),
    'none', NULL, 'none', NULL, 'none', NULL,
    false, true, true
  )
);

SELECT public.stage1_record(
  '11b_legacy_time_only_clarifies',
  (
    SELECT weekly_schedule IS NULL
      AND cadence_override = 'every_other_day'
      AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'schedule' = 'clarify'
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
    WHERE p.clerk_user_id = 'user_alt'
  ),
  'time-only conversion of every-other-day was not saved as a daily week'
);

-- 12. A changed time zone does not save a pause calculated for the old zone.
SELECT public.stage1_seed('user_zone', 'SMzone', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, schedule_timezone)
VALUES ('user_zone', 'America/New_York');

SELECT public.stage1_run(
  'user_zone',
  public.stage1_commit(
    'SMzone', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1,
    jsonb_build_object(
      'schedule_timezone', 'America/Chicago',
      'pause_until', NULL,
      'pause_indefinite', false
    ),
    'none', NULL, NULL,
    'until', '2026-12-11T13:00:00Z', 'none', NULL, 'none', NULL,
    true, false, false
  )
);

SELECT public.stage1_record(
  '12_timezone_dependency_blocks_pause',
  (
    SELECT pause_until IS NULL
      AND schedule_timezone = 'America/New_York'
      AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'pause' = 'stale'
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
    WHERE p.clerk_user_id = 'user_zone'
  ),
  'pause for the old zone was not stored'
);

-- 13. A clear pause still saves when the schedule part is stale.
SELECT public.stage1_seed('user_both', 'SMboth', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule, schedule_timezone)
VALUES ('user_both', public.stage1_week(420) || jsonb_build_object('monday', 600), 'America/Chicago');

SELECT public.stage1_run(
  'user_both',
  public.stage1_commit(
    'SMboth', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1,
    jsonb_build_object(
      'weekly_schedule', public.stage1_week(420),
      'pause_until', NULL,
      'pause_indefinite', false,
      'schedule_timezone', 'America/Chicago'
    ),
    'merge_days', jsonb_build_object('monday', 480), NULL,
    'indefinite', NULL, 'none', NULL, 'none', NULL,
    false, false, false
  )
);

SELECT public.stage1_record(
  '13_independent_pause_with_stale_schedule',
  (
    SELECT weekly_schedule->>'monday' = '600'
      AND pause_indefinite = true
      AND pause_until IS NULL
      AND pause_reason_category = 'pause_request'
      AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'schedule' = 'stale'
      AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'pause' = 'saved'
      AND (accepted_coaching_decision->'text_schedule_result'->'saved'->>'pause_indefinite')::boolean = true
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
    WHERE p.clerk_user_id = 'user_both'
  ),
  'indefinite pause saved while the stale monday change did not'
);

-- Expired and over-long pauses are not shortened into an active pause.
SELECT public.stage1_seed('user_expired', 'SMexpired', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id)
VALUES ('user_expired');

SELECT public.stage1_run(
  'user_expired',
  public.stage1_commit(
    'SMexpired', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 1,
    jsonb_build_object('pause_until', NULL, 'pause_indefinite', false, 'schedule_timezone', NULL),
    'none', NULL, NULL,
    'until', '2026-12-03T13:00:00Z', 'none', NULL, 'none', NULL,
    true, false, false,
    '2026-12-01T15:00:00Z'
  )
);

SELECT public.stage1_seed('user_long', 'SMlong', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, schedule_timezone)
VALUES ('user_long', 'America/Chicago');

SELECT public.stage1_run(
  'user_long',
  public.stage1_commit(
    'SMlong', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 1,
    jsonb_build_object(
      'pause_until', NULL,
      'pause_indefinite', false,
      'schedule_timezone', 'America/Chicago'
    ),
    'none', NULL, NULL,
    'until', '2027-06-01T13:00:00Z', 'none', NULL, 'none', NULL,
    true, false, false
  )
);

SELECT public.stage1_record(
  '13b_pause_not_shortened',
  (
    SELECT
      (SELECT pause_until IS NULL
         AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'pause' = 'failed'
       FROM public.v2_user_sms_comms_preferences p
       JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
       WHERE p.clerk_user_id = 'user_expired')
      AND
      (SELECT pause_until = '2027-06-01T13:00:00Z'::timestamptz
         AND accepted_coaching_decision->'text_schedule_result'->'outcomes'->>'pause' = 'saved'
       FROM public.v2_user_sms_comms_preferences p
       JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
       WHERE p.clerk_user_id = 'user_long')
  ),
  'expired pauses were not stored and a long pause kept its exact instant'
);

-- A within-cap pause keeps the supplied instant and the weekly schedule.
SELECT public.stage1_seed('user_pause', 'SMpause', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
INSERT INTO public.v2_user_sms_comms_preferences (
  clerk_user_id, weekly_schedule, schedule_timezone, resume_prompt_sent_at
) VALUES (
  'user_pause', public.stage1_week(420), 'America/Chicago', '2026-10-01T00:00:00Z'
);

SELECT public.stage1_run(
  'user_pause',
  public.stage1_commit(
    'SMpause', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 1,
    jsonb_build_object(
      'pause_until', NULL,
      'pause_indefinite', false,
      'schedule_timezone', 'America/Chicago'
    ),
    'none', NULL, NULL,
    'until', '2026-12-11T13:00:00Z', 'none', NULL, 'none', NULL,
    true, false, false
  )
);

SELECT public.stage1_record(
  '13c_timed_pause_keeps_schedule',
  (
    SELECT pause_until = '2026-12-11T13:00:00Z'::timestamptz
      AND pause_indefinite = false
      AND pause_reason_category = 'pause_request'
      AND weekly_schedule = public.stage1_week(420)
      AND resume_prompt_sent_at = '2026-10-01T00:00:00Z'::timestamptz
      AND (SELECT sms_opted_out FROM public.sms_identities WHERE clerk_user_id = 'user_pause')
    FROM public.v2_user_sms_comms_preferences
    WHERE clerk_user_id = 'user_pause'
  ),
  'timed pause stored the requested instant, kept the week, and left consent withdrawn'
);

-- Resume keeps the week and clears both pause fields.
SELECT public.stage1_seed('user_resume', 'SMresume', 'ffffffff-ffff-4fff-8fff-ffffffffffff');
INSERT INTO public.v2_user_sms_comms_preferences (
  clerk_user_id, weekly_schedule, pause_until, pause_indefinite, pause_reason_category
) VALUES (
  'user_resume', public.stage1_week(420), '2026-12-20T13:00:00Z', true, 'travel'
);

SELECT public.stage1_run(
  'user_resume',
  public.stage1_commit(
    'SMresume', 'ffffffff-ffff-4fff-8fff-ffffffffffff', 1,
    jsonb_build_object(
      'pause_until', '2026-12-20T13:00:00Z',
      'pause_indefinite', true
    ),
    'none', NULL, NULL,
    'resume', NULL, 'none', NULL, 'none', NULL,
    false, false, false
  )
);

SELECT public.stage1_record(
  '13d_resume_keeps_week',
  (
    SELECT pause_until IS NULL
      AND pause_indefinite = false
      AND pause_reason_category IS NULL
      AND weekly_schedule = public.stage1_week(420)
    FROM public.v2_user_sms_comms_preferences
    WHERE clerk_user_id = 'user_resume'
  ),
  'resume cleared both pause fields and kept the week'
);

-- Missing snapshot key is invalid, not a silent null.
SELECT public.stage1_seed('user_bad', 'SMbad', '12121212-1212-4212-8212-121212121212');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule)
VALUES ('user_bad', public.stage1_week(420));

SELECT public.stage1_record(
  '11c_missing_snapshot_key_invalid',
  public.stage1_raises(
    'user_bad',
    public.stage1_commit(
      'SMbad', '12121212-1212-4212-8212-121212121212', 1,
      jsonb_build_object('pause_indefinite', false),
      'none', NULL, NULL,
      'indefinite', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_commit_invalid'
  )
  AND (SELECT pause_indefinite = false AND NOT (accepted_coaching_decision ? 'text_schedule_result')
       FROM public.v2_user_sms_comms_preferences p
       JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
       WHERE p.clerk_user_id = 'user_bad'),
  'missing pause_until was not treated as an observed null'
);

SELECT public.stage1_record(
  '11d_empty_day_patch_invalid',
  public.stage1_raises(
    'user_bad',
    public.stage1_commit(
      'SMbad', '12121212-1212-4212-8212-121212121212', 1,
      jsonb_build_object('weekly_schedule', public.stage1_week(420)),
      'merge_days', '{}'::jsonb, NULL,
      'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_commit_invalid'
  ),
  'empty day patch was rejected'
);

-- 15 and 16. Later saves cannot replace a receipt or invent one.
ALTER TABLE public.sms_inbound_coach_jobs DISABLE TRIGGER sms_inbound_coach_jobs_owner_guard;
UPDATE public.sms_inbound_coach_jobs
SET member_turn_lease_until = clock_timestamp() + interval '10 minutes'
WHERE message_sid IN ('SMowned', 'SMrev');
ALTER TABLE public.sms_inbound_coach_jobs ENABLE TRIGGER sms_inbound_coach_jobs_owner_guard;

SELECT public.v2_save_inbound_accepted_decision(
  'SMowned',
  '11111111-1111-4111-8111-111111111111',
  jsonb_build_object(
    'version', 'inbound_sol_decision_v1',
    'goal_change', jsonb_build_object('intent', 'saved_replace'),
    'goal_request_id', 'req-1',
    'brief', jsonb_build_object('marker', 'brief-2'),
    'accomplishment_ids', jsonb_build_array('acc-1', 'acc-2'),
    'consequences_applied', jsonb_build_array('acc-1'),
    'outbound_reply', jsonb_build_object(
      'body', 'Updated reply.',
      'question_goal_id', NULL,
      'photo_requested', false,
      'candidate_photo_win_id', NULL
    ),
    'text_schedule_result', jsonb_build_object('message_sid', 'SMfabricated', 'version', 'fake')
  ),
  2
);

SELECT public.stage1_record(
  '15_later_save_keeps_receipt',
  (
    SELECT accepted_coaching_decision->'text_schedule_result'->>'message_sid' = 'SMowned'
      AND accepted_coaching_decision->'text_schedule_result'->'saved'->'weekly_schedule'->>'thursday' = '540'
      AND accepted_coaching_decision->'goal_change'->>'intent' = 'saved_replace'
      AND accepted_coaching_decision->'brief'->>'marker' = 'brief-2'
      AND accepted_coaching_decision->'accomplishment_ids'->>1 = 'acc-2'
      AND accepted_coaching_decision->'consequences_applied'->>0 = 'acc-1'
      AND accepted_coaching_decision->'outbound_reply'->>'body' = 'Updated reply.'
      AND (accepted_coaching_decision->>'revision')::int = 3
    FROM public.sms_inbound_coach_jobs
    WHERE message_sid = 'SMowned'
  ),
  'ordinary save kept the original receipt and the new coaching fields'
);

SELECT public.v2_save_inbound_accepted_decision(
  'SMrev',
  '44444444-4444-4444-8444-444444444444',
  (public.stage1_decision() - 'goal_request_id') || jsonb_build_object(
    'goal_request_id', 'req-stripped',
    'text_schedule_result', jsonb_build_object('message_sid', 'SMfabricated')
  ),
  1
);

SELECT public.stage1_record(
  '16_ordinary_save_cannot_fabricate',
  (
    SELECT NOT (accepted_coaching_decision ? 'text_schedule_result')
      AND accepted_coaching_decision->>'goal_request_id' = 'req-stripped'
      AND (accepted_coaching_decision->>'revision')::int = 2
    FROM public.sms_inbound_coach_jobs
    WHERE message_sid = 'SMrev'
  ),
  'a save without a database receipt did not create one'
);

-- 17. Account deletion blocks the mutation.
INSERT INTO public.account_deletion_requests (clerk_user_id) VALUES ('user_deleted');
SELECT public.stage1_seed('user_deleted', 'SMdeleted', '13131313-1313-4313-8313-131313131313');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule)
VALUES ('user_deleted', public.stage1_week(420));

SELECT public.stage1_record(
  '17_account_deletion_blocked',
  public.stage1_raises(
    'user_deleted',
    public.stage1_commit(
      'SMdeleted', '13131313-1313-4313-8313-131313131313', 1,
      jsonb_build_object(
        'weekly_schedule', public.stage1_week(420),
        'pause_until', NULL,
        'pause_indefinite', false
      ),
      'none', NULL, NULL, 'indefinite', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'account_deletion'
  )
  AND (SELECT pause_indefinite = false FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_deleted'),
  'deletion block wrote nothing'
);

-- 18. Historical decision remains saveable and does not gain a receipt.
SELECT public.stage1_seed('user_hist', 'SMhist', '14141414-1414-4414-8414-141414141414');

SELECT public.v2_save_inbound_accepted_decision(
  'SMhist',
  '14141414-1414-4414-8414-141414141414',
  jsonb_build_object(
    'version', 'inbound_sol_decision_v1',
    'goal_change', jsonb_build_object('intent', 'none'),
    'goal_request_id', 'req-hist',
    'brief', NULL,
    'accomplishment_ids', jsonb_build_array('old-win'),
    'consequences_applied', jsonb_build_array('old-win'),
    'outbound_reply', jsonb_build_object(
      'body', 'Historical.',
      'question_goal_id', NULL,
      'photo_requested', false,
      'candidate_photo_win_id', NULL
    )
  ),
  1
);

SELECT public.stage1_record(
  '18_historical_decision_compatible',
  (
    SELECT NOT (accepted_coaching_decision ? 'text_schedule')
      AND NOT (accepted_coaching_decision ? 'text_schedule_result')
      AND accepted_coaching_decision->>'goal_request_id' = 'req-hist'
      AND accepted_coaching_decision->'accomplishment_ids'->>0 = 'old-win'
      AND (accepted_coaching_decision->>'revision')::int = 2
    FROM public.sms_inbound_coach_jobs
    WHERE message_sid = 'SMhist'
  ),
  'historical decision saved without the new fields'
);

-- Lease that is still in the future for transaction-start now(), but expired on the wall clock.
BEGIN;
UPDATE public.sms_inbound_coach_jobs
SET member_turn_lease_until = clock_timestamp() + interval '1 second'
WHERE message_sid = 'SMrev';
SELECT pg_sleep(2);
SELECT public.stage1_record(
  '06c_wall_clock_lease_after_wait',
  public.stage1_raises(
    'user_rev',
    public.stage1_commit(
      'SMrev', '44444444-4444-4444-8444-444444444444', 2,
      jsonb_build_object('weekly_schedule', public.stage1_week(420)),
      'merge_days', jsonb_build_object('friday', 700), NULL,
      'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_turn_not_owned'
  )
  AND (SELECT weekly_schedule->>'friday' = '420' FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_rev'),
  'wall-clock expiry after the transaction started did not write'
);
COMMIT;

-- 14. Owner-guard suppression rolls the preference mutation back.
-- A live processing lease is allowed by the real guard, so this test forces
-- the documented NULL return and then restores that same guard.
CREATE OR REPLACE FUNCTION public.v2_inbound_job_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RETURN NULL;
END;
$$;

SELECT public.stage1_seed('user_guard', 'SMguard', '15151515-1515-4515-8515-151515151515');
INSERT INTO public.v2_user_sms_comms_preferences (clerk_user_id, weekly_schedule)
VALUES ('user_guard', public.stage1_week(420));

SELECT public.stage1_record(
  '14_owner_guard_rolls_back',
  public.stage1_raises(
    'user_guard',
    public.stage1_commit(
      'SMguard', '15151515-1515-4515-8515-151515151515', 1,
      jsonb_build_object(
        'weekly_schedule', public.stage1_week(420),
        'pause_until', NULL,
        'pause_indefinite', false
      ),
      'merge_days', jsonb_build_object('tuesday', 111), NULL,
      'indefinite', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_receipt_not_persisted'
  )
  AND (
    SELECT weekly_schedule->>'tuesday' = '420'
      AND pause_indefinite = false
      AND NOT (accepted_coaching_decision ? 'text_schedule_result')
    FROM public.v2_user_sms_comms_preferences p
    JOIN public.sms_inbound_coach_jobs j USING (clerk_user_id)
    WHERE p.clerk_user_id = 'user_guard'
  ),
  'suppressed receipt update rolled back the tuesday change and the pause'
);

-- Restore the production guard body.
CREATE OR REPLACE FUNCTION public.v2_inbound_job_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.member_turn_token IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.member_turn_token IS DISTINCT FROM OLD.member_turn_token THEN
    IF OLD.status IN ('sending', 'provider_uncertain', 'sent')
       OR OLD.sent_at IS NOT NULL
       OR OLD.outbound_message_sid IS NOT NULL
       OR (OLD.member_turn_lease_until IS NOT NULL AND OLD.member_turn_lease_until > now()) THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.member_turn_lease_until IS NOT NULL AND OLD.member_turn_lease_until > now() THEN
    RETURN NEW;
  END IF;
  IF OLD.outbound_message_sid IS NOT NULL
     AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
     AND NEW.status = 'sent'
     AND NEW.sent_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'sending'
     AND NEW.status = 'provider_uncertain'
     AND NEW.outbound_message_sid IS NOT DISTINCT FROM OLD.outbound_message_sid
     AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'generating_reply'
     AND NEW.status = 'needs_manual_review'
     AND OLD.reply_body IS NULL THEN
    RETURN NEW;
  END IF;
  RETURN NULL;
END;
$$;

-- Service role can still execute the ordinary contract. Authenticated cannot.
SET ROLE service_role;
SELECT public.v2_upsert_sms_comms_preferences(
  'user_role',
  jsonb_build_object('pause_indefinite', true)
);
RESET ROLE;

SELECT public.stage1_record(
  '01b_service_role_ordinary',
  (SELECT pause_indefinite FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_role'),
  'service_role ordinary upsert succeeded'
);

DO $$
DECLARE
  v_denied boolean := false;
BEGIN
  EXECUTE 'SET ROLE authenticated';
  BEGIN
    PERFORM public.v2_upsert_sms_comms_preferences('user_role', jsonb_build_object('pause_indefinite', false));
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  EXECUTE 'RESET ROLE';
  PERFORM public.stage1_record(
    '01c_authenticated_denied',
    v_denied,
    'authenticated cannot execute the preference function'
  );
END;
$$;

-- 19. A null stored token is not ownership, even with a live lease and a receipt.
DO $$
DECLARE
  v_before timestamptz;
  v_raised boolean;
BEGIN
  PERFORM public.stage1_seed(
    'user_nulltok', 'SMnull', '19191919-1919-4919-8919-191919191919'
  );
  PERFORM public.v2_upsert_sms_comms_preferences(
    'user_nulltok',
    jsonb_build_object('weekly_schedule', public.stage1_week(420), 'pause_indefinite', false)
  );
  v_before := (SELECT updated_at FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_nulltok');
  ALTER TABLE public.sms_inbound_coach_jobs DISABLE TRIGGER sms_inbound_coach_jobs_owner_guard;
  UPDATE public.sms_inbound_coach_jobs
  SET member_turn_token = NULL,
      member_turn_lease_until = clock_timestamp() + interval '10 minutes',
      status = 'processing'
  WHERE message_sid = 'SMnull';
  ALTER TABLE public.sms_inbound_coach_jobs ENABLE TRIGGER sms_inbound_coach_jobs_owner_guard;
  v_raised := public.stage1_raises(
    'user_nulltok',
    public.stage1_commit(
      'SMnull', '19191919-1919-4919-8919-191919191919', 1,
      jsonb_build_object('weekly_schedule', public.stage1_week(420)),
      'merge_days', jsonb_build_object('monday', 480), NULL,
      'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_turn_not_owned'
  );
  PERFORM public.stage1_record(
    '19_null_token_live_lease_rejected',
    v_raised
      AND (SELECT member_turn_token FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SMnull') IS NULL
      AND (SELECT updated_at FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_nulltok') = v_before
      AND (SELECT weekly_schedule->>'monday' FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_nulltok') = '420'
      AND NOT (SELECT accepted_coaching_decision ? 'text_schedule_result' FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SMnull'),
    'null token with a live lease did not execute or store a receipt'
  );
END;
$$;

DO $$
DECLARE
  v_raised boolean;
  v_receipt jsonb;
BEGIN
  PERFORM public.stage1_seed(
    'user_nullrec', 'SMnullrec', '20202020-2020-4020-8020-202020202020'
  );
  PERFORM public.stage1_run(
    'user_nullrec',
    public.stage1_commit(
      'SMnullrec', '20202020-2020-4020-8020-202020202020', 1,
      jsonb_build_object('pause_until', NULL, 'pause_indefinite', false),
      'none', NULL, NULL,
      'indefinite', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    )
  );
  v_receipt := (SELECT accepted_coaching_decision->'text_schedule_result' FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SMnullrec');
  ALTER TABLE public.sms_inbound_coach_jobs DISABLE TRIGGER sms_inbound_coach_jobs_owner_guard;
  UPDATE public.sms_inbound_coach_jobs
  SET member_turn_token = NULL,
      member_turn_lease_until = clock_timestamp() + interval '10 minutes',
      status = 'processing'
  WHERE message_sid = 'SMnullrec';
  ALTER TABLE public.sms_inbound_coach_jobs ENABLE TRIGGER sms_inbound_coach_jobs_owner_guard;
  v_raised := public.stage1_raises(
    'user_nullrec',
    public.stage1_commit(
      'SMnullrec', '20202020-2020-4020-8020-202020202020', 1,
      '{}'::jsonb, 'none', NULL, NULL,
      'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    ),
    'inbound_turn_not_owned'
  );
  PERFORM public.stage1_record(
    '19b_null_token_does_not_recover_receipt',
    v_raised
      AND (SELECT pause_indefinite FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_nullrec')
      AND (SELECT accepted_coaching_decision->'text_schedule_result' FROM public.sms_inbound_coach_jobs WHERE message_sid = 'SMnullrec') = v_receipt,
    'null token with an existing receipt did not recover or replace it'
  );
END;
$$;

-- 20. An already-satisfied request is already_set and does not rewrite the row.
DO $$
DECLARE
  v_before timestamptz;
  v_result jsonb;
BEGIN
  PERFORM public.stage1_seed(
    'user_already', 'SMalready', '21212121-2121-4121-8121-212121212121'
  );
  PERFORM public.v2_upsert_sms_comms_preferences(
    'user_already',
    jsonb_build_object('weekly_schedule', public.stage1_week(480), 'schedule_timezone', 'America/Chicago')
  );
  v_before := (SELECT updated_at FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_already');
  v_result := public.stage1_run(
    'user_already',
    public.stage1_commit(
      'SMalready', '21212121-2121-4121-8121-212121212121', 1,
      jsonb_build_object(
        'weekly_schedule', public.stage1_week(480),
        'schedule_timezone', 'America/Chicago'
      ),
      'merge_days', jsonb_build_object('monday', 480), NULL,
      'none', NULL, 'none', NULL, 'none', NULL,
      false, false, false
    )
  );
  PERFORM public.stage1_record(
    '20_already_set_does_not_rewrite',
    v_result->'text_schedule_result'->'outcomes'->>'schedule' = 'already_set'
      AND v_result->'text_schedule_result'->'outcomes'->>'pause' = 'none'
      AND (SELECT updated_at FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_already') = v_before
      AND (SELECT weekly_schedule->>'monday' FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_already') = '480'
      AND v_result->'text_schedule_result'->'saved'->>'schedule_timezone' = 'America/Chicago',
    'requested Monday 8:00 was already saved, so the preference row was not rewritten'
  );
END;
$$;

-- 21. A timed pause calculated in a requested zone follows that zone change.
DO $$
DECLARE
  v_ok jsonb;
  v_stale jsonb;
  v_unknown jsonb;
  v_independent jsonb;
BEGIN
  PERFORM public.stage1_seed(
    'user_dep', 'SMdep', '22222222-2222-4222-8222-222222222221'
  );
  PERFORM public.v2_upsert_sms_comms_preferences(
    'user_dep',
    jsonb_build_object(
      'weekly_schedule', public.stage1_week(420),
      'schedule_timezone', 'America/Chicago',
      'pause_indefinite', false
    )
  );
  v_ok := public.stage1_run(
    'user_dep',
    public.stage1_commit(
      'SMdep', '22222222-2222-4222-8222-222222222221', 1,
      jsonb_build_object(
        'weekly_schedule', public.stage1_week(420),
        'schedule_timezone', 'America/Chicago',
        'pause_until', NULL,
        'pause_indefinite', false
      ),
      'none', NULL, NULL,
      'until', '2026-12-11T13:00:00Z', 'set', 'America/New_York', 'none', NULL,
      false, false, false,
      '2026-12-04T15:05:00Z', true, true
    )
  );

  PERFORM public.stage1_seed(
    'user_depstale', 'SMdepstale', '23232323-2323-4232-8232-232323232323'
  );
  PERFORM public.v2_upsert_sms_comms_preferences(
    'user_depstale',
    jsonb_build_object(
      'schedule_timezone', 'America/Denver',
      'pause_indefinite', false
    )
  );
  v_stale := public.stage1_run(
    'user_depstale',
    public.stage1_commit(
      'SMdepstale', '23232323-2323-4232-8232-232323232323', 1,
      jsonb_build_object(
        'schedule_timezone', 'America/Chicago',
        'pause_until', NULL,
        'pause_indefinite', false
      ),
      'none', NULL, NULL,
      'until', '2026-12-11T12:00:00Z', 'set', 'America/New_York', 'none', NULL,
      true, false, false,
      '2026-12-04T15:05:00Z', true, true
    )
  );

  PERFORM public.stage1_seed(
    'user_unknownzone', 'SMunknownzone', '24242424-2424-4242-8242-242424242424'
  );
  PERFORM public.v2_upsert_sms_comms_preferences(
    'user_unknownzone',
    jsonb_build_object('pause_indefinite', false)
  );
  v_unknown := public.stage1_run(
    'user_unknownzone',
    public.stage1_commit(
      'SMunknownzone', '24242424-2424-4242-8242-242424242424', 1,
      jsonb_build_object(
        'schedule_timezone', NULL,
        'pause_until', NULL,
        'pause_indefinite', false
      ),
      'none', NULL, NULL,
      'until', '2026-12-11T12:00:00Z', 'none', NULL, 'none', NULL,
      true, false, false,
      '2026-12-04T15:05:00Z', false, false
    )
  );

  PERFORM public.stage1_seed(
    'user_indep', 'SMindep', '25252525-2525-4252-8252-252525252525'
  );
  PERFORM public.v2_upsert_sms_comms_preferences(
    'user_indep',
    jsonb_build_object('weekly_schedule', public.stage1_week(420), 'pause_indefinite', false)
  );
  v_independent := public.stage1_run(
    'user_indep',
    public.stage1_commit(
      'SMindep', '25252525-2525-4252-8252-252525252525', 1,
      jsonb_build_object(
        'weekly_schedule', public.stage1_week(420),
        'pause_until', NULL,
        'pause_indefinite', false
      ),
      'merge_days', jsonb_build_object('tuesday', 540), NULL,
      'indefinite', NULL, 'none', NULL, 'none', NULL,
      false, false, false,
      '2026-12-04T15:05:00Z', false, false
    )
  );

  PERFORM public.stage1_record(
    '21_dependent_zone_pause',
    v_ok->'text_schedule_result'->'outcomes'->>'timezone' = 'saved'
      AND v_ok->'text_schedule_result'->'outcomes'->>'pause' = 'saved'
      AND (SELECT schedule_timezone FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_dep') = 'America/New_York'
      AND (SELECT pause_until FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_dep') = '2026-12-11T13:00:00Z'::timestamptz
      AND v_stale->'text_schedule_result'->'outcomes'->>'timezone' = 'stale'
      AND v_stale->'text_schedule_result'->'outcomes'->>'pause' = 'stale'
      AND (SELECT schedule_timezone FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_depstale') = 'America/Denver'
      AND (SELECT pause_until FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_depstale') IS NULL
      AND v_unknown->'text_schedule_result'->'outcomes'->>'pause' = 'failed'
      AND (SELECT pause_until FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_unknownzone') IS NULL
      AND v_independent->'text_schedule_result'->'outcomes'->>'schedule' = 'saved'
      AND v_independent->'text_schedule_result'->'outcomes'->>'pause' = 'saved'
      AND (SELECT pause_indefinite FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_indep')
      AND (SELECT weekly_schedule->>'tuesday' FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = 'user_indep') = '540',
    'dependent pause follows a saved zone, a stale zone blocks both, an unknown zone blocks a timed pause, and an independent pause still saves'
  );
END;
$$;

SELECT public.stage1_record(
  'summary_no_failures',
  NOT EXISTS (SELECT 1 FROM public.stage1_local_results WHERE ok IS NOT TRUE),
  (SELECT string_agg(name || ': ' || detail, ' | ') FROM public.stage1_local_results WHERE ok IS NOT TRUE)
);

SELECT name, ok, detail FROM public.stage1_local_results ORDER BY name;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.stage1_local_results WHERE ok IS NOT TRUE) THEN
    RAISE EXCEPTION 'stage1 verification failed';
  END IF;
END;
$$;

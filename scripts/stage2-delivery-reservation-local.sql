-- Repository-schema execution of the existing scheduled-delivery functions.
-- This is not a production Supabase connection and it does not change those functions.
-- The function bodies are loaded from the repository migrations before this file runs.

CREATE TABLE account_deletion_requests (
  clerk_user_id text
);

CREATE TABLE sms_send_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  day_key text,
  send_slot text NOT NULL DEFAULT 'morning',
  status text,
  message_sid text,
  sms_body text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX sms_send_events_user_day_slot_unique
  ON sms_send_events (clerk_user_id, day_key, send_slot);

CREATE TABLE sms_daily_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  draft_for_day_key text NOT NULL,
  send_slot text NOT NULL,
  status text NOT NULL,
  current_generation_id uuid,
  current_body_hash text,
  current_body_to_send text,
  current_body_source text,
  edited_by_tyler boolean,
  edited_at timestamptz
);

CREATE TABLE sms_tto_generation_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_date text NOT NULL,
  send_slot text NOT NULL,
  occurrences jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE FUNCTION public.v2_note_accepted_objective_question(p_clerk text, p_goal uuid)
RETURNS void
LANGUAGE sql
AS $$ SELECT NULL::void $$;

DO $$
DECLARE
  v_day text := to_char(clock_timestamp() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD');
  v_instant timestamptz := clock_timestamp() - interval '1 minute';
  v_generation uuid := gen_random_uuid();
  v_owner uuid := gen_random_uuid();
  v_event uuid;
  v_outcome text;
  v_reason text;
  v_status text;
  v_sid text;
  v_attempted text;
BEGIN
  INSERT INTO sms_daily_drafts (
    clerk_user_id, draft_for_day_key, send_slot, status,
    current_generation_id, current_body_hash, current_body_to_send,
    current_body_source, edited_by_tyler, edited_at
  ) VALUES (
    'user_stage2_delivery', v_day, 'morning', 'current',
    v_generation, 'hash-morning', 'Morning draft body.',
    'machine', false, NULL
  );
  INSERT INTO sms_tto_generation_batches (batch_date, send_slot, occurrences)
  VALUES (
    v_day,
    'morning',
    jsonb_build_array(jsonb_build_object(
      'clerk_user_id', 'user_stage2_delivery',
      'member_local_date', v_day,
      'state', 'generated'
    ))
  );

  SELECT outcome, event_id, reason
    INTO v_outcome, v_event, v_reason
  FROM tto_reserve_scheduled_daily_delivery(
    'user_stage2_delivery', v_day, 'morning', 'America/New_York',
    v_owner, v_generation, 'hash-morning', NULL, '+15555550111',
    jsonb_build_object('note', 'scheduled_daily_reserved')
  );
  IF v_outcome IS DISTINCT FROM 'reserved' OR v_event IS NULL THEN
    RAISE EXCEPTION 'reserve failed: % %', v_outcome, v_reason;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_begin_scheduled_daily_provider_attempt(
    v_event, v_owner, v_generation, 'hash-morning', NULL, '+15555550111',
    'user_stage2_delivery', v_day, 'morning', 'Morning draft body.',
    v_instant, v_day, 'America/New_York', NULL
  );
  IF v_outcome IS DISTINCT FROM 'attempt' THEN
    RAISE EXCEPTION 'begin failed: % %', v_outcome, v_reason;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_finalize_scheduled_daily_acceptance(
    v_event, v_owner, 'SMstage2fake', 'Morning draft body.',
    'user_stage2_delivery', NULL
  );
  IF v_outcome IS DISTINCT FROM 'sent' OR v_reason IS DISTINCT FROM 'accepted' THEN
    RAISE EXCEPTION 'finalize failed: % %', v_outcome, v_reason;
  END IF;

  SELECT status, message_sid, metadata->>'twilio_send_attempted'
    INTO v_status, v_sid, v_attempted
  FROM sms_send_events WHERE id = v_event;
  IF v_status IS DISTINCT FROM 'sent' OR v_sid IS DISTINCT FROM 'SMstage2fake' OR v_attempted IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'accepted row mismatch: % % %', v_status, v_sid, v_attempted;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_reserve_scheduled_daily_delivery(
    'user_stage2_delivery', v_day, 'evening_checkin', 'America/New_York',
    gen_random_uuid(), v_generation, 'hash-evening', NULL, '+15555550111',
    jsonb_build_object('note', 'competing')
  );
  IF v_outcome IS DISTINCT FROM 'blocked' OR v_reason IS DISTINCT FROM 'daily_delivery_closed' THEN
    RAISE EXCEPTION 'competing reservation was not closed: % %', v_outcome, v_reason;
  END IF;
END $$;

DO $$
DECLARE
  v_day text := to_char(clock_timestamp() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD');
  v_generation uuid := gen_random_uuid();
  v_owner uuid := gen_random_uuid();
  v_event uuid;
  v_outcome text;
  v_reason text;
  v_attempted text;
BEGIN
  INSERT INTO sms_daily_drafts (
    clerk_user_id, draft_for_day_key, send_slot, status,
    current_generation_id, current_body_hash, current_body_to_send,
    current_body_source, edited_by_tyler, edited_at
  ) VALUES (
    'user_stage2_preprovider', v_day, 'morning', 'current',
    v_generation, 'hash-pre', 'Pre-provider draft.',
    'machine', false, NULL
  );

  SELECT outcome, event_id, reason INTO v_outcome, v_event, v_reason
  FROM tto_reserve_scheduled_daily_delivery(
    'user_stage2_preprovider', v_day, 'morning', 'America/New_York',
    v_owner, v_generation, 'hash-pre', NULL, '+15555550112',
    jsonb_build_object('note', 'scheduled_daily_reserved')
  );
  IF v_outcome IS DISTINCT FROM 'reserved' THEN
    RAISE EXCEPTION 'pre-provider reserve failed: % %', v_outcome, v_reason;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_release_proven_pre_provider(v_event, v_owner, 'user_stage2_preprovider', 'twilio_not_configured');
  IF v_outcome IS DISTINCT FROM 'aborted' OR v_reason IS DISTINCT FROM 'pre_provider' THEN
    RAISE EXCEPTION 'proven release failed: % %', v_outcome, v_reason;
  END IF;

  SELECT metadata->>'twilio_send_attempted' INTO v_attempted
  FROM sms_send_events WHERE id = v_event;
  IF v_attempted IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'proven failure still looks attempted: %', v_attempted;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_reserve_scheduled_daily_delivery(
    'user_stage2_preprovider', v_day, 'morning', 'America/New_York',
    gen_random_uuid(), v_generation, 'hash-pre', NULL, '+15555550112',
    jsonb_build_object('note', 'safe_retry')
  );
  IF v_outcome IS DISTINCT FROM 'reserved' OR v_reason IS DISTINCT FROM 'retried' THEN
    RAISE EXCEPTION 'proven failure was not retryable: % %', v_outcome, v_reason;
  END IF;
END $$;

DO $$
DECLARE
  v_day text := to_char(clock_timestamp() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD');
  v_instant timestamptz := clock_timestamp() - interval '1 minute';
  v_generation uuid := gen_random_uuid();
  v_owner uuid := gen_random_uuid();
  v_event uuid;
  v_outcome text;
  v_reason text;
  v_status text;
  v_sid text;
BEGIN
  INSERT INTO sms_daily_drafts (
    clerk_user_id, draft_for_day_key, send_slot, status,
    current_generation_id, current_body_hash, current_body_to_send,
    current_body_source, edited_by_tyler, edited_at
  ) VALUES (
    'user_stage2_uncertain', v_day, 'evening_checkin', 'current',
    v_generation, 'hash-uncertain', 'Uncertain draft.',
    'machine', false, NULL
  );

  SELECT outcome, event_id, reason INTO v_outcome, v_event, v_reason
  FROM tto_reserve_scheduled_daily_delivery(
    'user_stage2_uncertain', v_day, 'evening_checkin', 'America/New_York',
    v_owner, v_generation, 'hash-uncertain', NULL, '+15555550113',
    jsonb_build_object('note', 'scheduled_daily_reserved')
  );
  IF v_outcome IS DISTINCT FROM 'reserved' THEN
    RAISE EXCEPTION 'uncertain reserve failed: % %', v_outcome, v_reason;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_begin_scheduled_daily_provider_attempt(
    v_event, v_owner, v_generation, 'hash-uncertain', NULL, '+15555550113',
    'user_stage2_uncertain', v_day, 'evening_checkin', 'Uncertain draft.',
    v_instant, v_day, 'America/New_York', NULL
  );
  IF v_outcome IS DISTINCT FROM 'attempt' THEN
    RAISE EXCEPTION 'uncertain begin failed: % %', v_outcome, v_reason;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_abort_scheduled_daily_reservation(v_event, v_owner, 'unknown_outcome', 'user_stage2_uncertain');
  IF v_outcome IS DISTINCT FROM 'uncertain' OR v_reason IS DISTINCT FROM 'provider_boundary_held' THEN
    RAISE EXCEPTION 'uncertain abort contract changed: % %', v_outcome, v_reason;
  END IF;

  SELECT outcome, reason INTO v_outcome, v_reason
  FROM tto_reserve_scheduled_daily_delivery(
    'user_stage2_uncertain', v_day, 'morning', 'America/New_York',
    gen_random_uuid(), v_generation, 'hash-other', NULL, '+15555550113',
    jsonb_build_object('note', 'later_date_same_day')
  );
  IF v_outcome IS DISTINCT FROM 'blocked' OR v_reason IS DISTINCT FROM 'daily_delivery_closed' THEN
    RAISE EXCEPTION 'uncertain attempt did not close the day: % %', v_outcome, v_reason;
  END IF;

  SELECT status, message_sid INTO v_status, v_sid FROM sms_send_events WHERE id = v_event;
  IF v_status = 'sent' OR v_sid IS NOT NULL THEN
    RAISE EXCEPTION 'uncertain attempt was recorded as accepted: % %', v_status, v_sid;
  END IF;
END $$;

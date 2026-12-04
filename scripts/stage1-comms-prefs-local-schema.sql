-- Isolated local schema for the Stage 1 preference transaction.
-- Relevant production definitions only. Not a production migration.

DO $$
BEGIN
  CREATE ROLE anon NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$$;
DO $$
BEGIN
  CREATE ROLE authenticated NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$$;
DO $$
BEGIN
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$$;

CREATE TABLE public.account_deletion_requests (
  clerk_user_id text PRIMARY KEY
);

CREATE FUNCTION public.sms_account_deletion_member_blocked(p_clerk_user_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.account_deletion_requests
    WHERE clerk_user_id = p_clerk_user_id
  );
$$;

CREATE TABLE public.v2_user_sms_comms_preferences (
  clerk_user_id text PRIMARY KEY,
  pause_until timestamptz NULL,
  pause_reason_category text NULL,
  cadence_override text NULL,
  weekend_send_policy text NULL,
  preferred_send_window text NULL,
  preferred_local_hour smallint NULL,
  source_message_sid text NULL,
  resume_prompt_sent_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  weekly_schedule jsonb NULL,
  schedule_timezone text NULL,
  pause_indefinite boolean NOT NULL DEFAULT false,
  pending_photo_request_win_id uuid NULL,
  pending_photo_request_expires_at timestamptz NULL,
  last_photo_request_sent_at timestamptz NULL,
  CONSTRAINT v2_user_sms_comms_prefs_pause_reason_chk CHECK (
    pause_reason_category IS NULL OR pause_reason_category IN (
      'vacation', 'travel', 'illness', 'family_emergency', 'grief',
      'hospital_or_surgery', 'competition_or_camp', 'work_or_schedule_overload',
      'pause_request', 'weekend_or_short_break', 'other'
    )
  ),
  CONSTRAINT v2_user_sms_comms_prefs_cadence_chk CHECK (
    cadence_override IS NULL OR cadence_override IN ('daily', 'every_other_day', 'every_3_days')
  ),
  CONSTRAINT v2_user_sms_comms_prefs_weekend_chk CHECK (
    weekend_send_policy IS NULL OR weekend_send_policy IN ('all', 'weekdays_only')
  ),
  CONSTRAINT v2_user_sms_comms_preferences_weekly_schedule_shape CHECK (
    weekly_schedule IS NULL
    OR (
      jsonb_typeof(weekly_schedule) = 'object'
      AND weekly_schedule = jsonb_build_object(
        'monday', weekly_schedule->'monday',
        'tuesday', weekly_schedule->'tuesday',
        'wednesday', weekly_schedule->'wednesday',
        'thursday', weekly_schedule->'thursday',
        'friday', weekly_schedule->'friday',
        'saturday', weekly_schedule->'saturday',
        'sunday', weekly_schedule->'sunday'
      )
      AND CASE jsonb_typeof(weekly_schedule->'monday')
        WHEN 'null' THEN true
        WHEN 'number' THEN (weekly_schedule->>'monday') ~ '^(0|[1-9][0-9]{0,3})$'
          AND (weekly_schedule->>'monday')::integer BETWEEN 0 AND 1439
        ELSE false
      END
      AND CASE jsonb_typeof(weekly_schedule->'tuesday')
        WHEN 'null' THEN true
        WHEN 'number' THEN (weekly_schedule->>'tuesday') ~ '^(0|[1-9][0-9]{0,3})$'
          AND (weekly_schedule->>'tuesday')::integer BETWEEN 0 AND 1439
        ELSE false
      END
      AND CASE jsonb_typeof(weekly_schedule->'wednesday')
        WHEN 'null' THEN true
        WHEN 'number' THEN (weekly_schedule->>'wednesday') ~ '^(0|[1-9][0-9]{0,3})$'
          AND (weekly_schedule->>'wednesday')::integer BETWEEN 0 AND 1439
        ELSE false
      END
      AND CASE jsonb_typeof(weekly_schedule->'thursday')
        WHEN 'null' THEN true
        WHEN 'number' THEN (weekly_schedule->>'thursday') ~ '^(0|[1-9][0-9]{0,3})$'
          AND (weekly_schedule->>'thursday')::integer BETWEEN 0 AND 1439
        ELSE false
      END
      AND CASE jsonb_typeof(weekly_schedule->'friday')
        WHEN 'null' THEN true
        WHEN 'number' THEN (weekly_schedule->>'friday') ~ '^(0|[1-9][0-9]{0,3})$'
          AND (weekly_schedule->>'friday')::integer BETWEEN 0 AND 1439
        ELSE false
      END
      AND CASE jsonb_typeof(weekly_schedule->'saturday')
        WHEN 'null' THEN true
        WHEN 'number' THEN (weekly_schedule->>'saturday') ~ '^(0|[1-9][0-9]{0,3})$'
          AND (weekly_schedule->>'saturday')::integer BETWEEN 0 AND 1439
        ELSE false
      END
      AND CASE jsonb_typeof(weekly_schedule->'sunday')
        WHEN 'null' THEN true
        WHEN 'number' THEN (weekly_schedule->>'sunday') ~ '^(0|[1-9][0-9]{0,3})$'
          AND (weekly_schedule->>'sunday')::integer BETWEEN 0 AND 1439
        ELSE false
      END
    )
  )
);

CREATE FUNCTION public.set_v2_user_sms_comms_prefs_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_v2_user_sms_comms_prefs_updated_at
  BEFORE UPDATE ON public.v2_user_sms_comms_preferences
  FOR EACH ROW
  EXECUTE FUNCTION public.set_v2_user_sms_comms_prefs_updated_at();

CREATE TABLE public.sms_inbound_coach_jobs (
  message_sid text PRIMARY KEY,
  clerk_user_id text NOT NULL,
  from_phone text NOT NULL,
  raw_body text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempt_count integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  reply_body text NULL,
  sent_at timestamptz NULL,
  last_error text NULL,
  outbound_message_sid text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  member_turn_token uuid NULL,
  member_turn_lease_until timestamptz NULL,
  accepted_coaching_decision jsonb NULL
);

CREATE FUNCTION public.v2_inbound_job_owner_guard()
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

CREATE TRIGGER sms_inbound_coach_jobs_owner_guard
  BEFORE UPDATE ON public.sms_inbound_coach_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.v2_inbound_job_owner_guard();

CREATE TABLE public.sms_identities (
  clerk_user_id text PRIMARY KEY,
  sms_opted_out boolean NOT NULL
);

ALTER TABLE public.v2_user_sms_comms_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_inbound_coach_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_identities ENABLE ROW LEVEL SECURITY;

GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

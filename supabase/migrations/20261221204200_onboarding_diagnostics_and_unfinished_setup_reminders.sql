-- Draft only. Do not apply from the app and do not run against production
-- until a human reviews it.
--
-- Query 847 confirmed the three diagnostic constraint names below.
-- Existing allowed values are preserved. New vocabulary is additive.
-- Coarse checkout and diagnostic context columns are nullable. Historical
-- rows stay unknown. Raw user-agent, IP, and advertising identifiers are
-- not stored in these columns. Match-data cleanup is unchanged.
-- The reminder ledger has no foreign key, so checkout cleanup and account
-- deletion are not blocked by this table.

BEGIN;

ALTER TABLE public.onboarding_journey_diagnostics
  DROP CONSTRAINT onboarding_journey_diagnostics_step_chk,
  DROP CONSTRAINT onboarding_journey_diagnostics_outcome_chk,
  DROP CONSTRAINT onboarding_journey_diagnostics_error_chk;

ALTER TABLE public.onboarding_journey_diagnostics
  ADD CONSTRAINT onboarding_journey_diagnostics_step_chk CHECK (
    step IN ('identity', 'goal', 'review', 'texts', 'complete', 'film_room')
  ),
  ADD CONSTRAINT onboarding_journey_diagnostics_outcome_chk CHECK (
    outcome IN (
      'step_reached',
      'client_initialized',
      'interaction_started',
      'generation_attempted',
      'generation_succeeded',
      'generation_failed',
      'generation_timed_out',
      'generation_fallback_used',
      'load_failed',
      'submission_attempted',
      'validation_blocked',
      'request_received',
      'save_succeeded',
      'save_failed',
      'acknowledgment_attempted',
      'acknowledgment_succeeded',
      'acknowledgment_failed',
      'client_error',
      'step_advanced',
      'completion_attempted',
      'completion_failed'
    )
  ),
  ADD CONSTRAINT onboarding_journey_diagnostics_error_chk CHECK (
    error_code IN (
      'none',
      'missing_name',
      'missing_anchor',
      'weak_anchor',
      'invalid_input',
      'missing_focus',
      'invalid_title',
      'invalid_behavior',
      'missing_identity',
      'missing_goal',
      'missing_review',
      'invalid_phone',
      'missing_consent',
      'phone_in_use',
      'unauthorized',
      'forbidden',
      'conflict',
      'persistence',
      'server',
      'request_failed',
      'render_failed',
      'account_deletion',
      'timed_out',
      'generation_failed'
    )
  );

ALTER TABLE public.onboarding_journey_diagnostics
  ADD COLUMN IF NOT EXISTS platform_family text NULL,
  ADD COLUMN IF NOT EXISTS in_app_host text NULL;

ALTER TABLE public.onboarding_journey_diagnostics
  DROP CONSTRAINT IF EXISTS onboarding_journey_diagnostics_platform_chk,
  DROP CONSTRAINT IF EXISTS onboarding_journey_diagnostics_in_app_host_chk;

ALTER TABLE public.onboarding_journey_diagnostics
  ADD CONSTRAINT onboarding_journey_diagnostics_platform_chk CHECK (
    platform_family IS NULL
    OR platform_family IN ('iphone', 'ipad', 'android', 'mac', 'windows', 'other', 'unknown')
  ),
  ADD CONSTRAINT onboarding_journey_diagnostics_in_app_host_chk CHECK (
    in_app_host IS NULL
    OR in_app_host IN ('facebook', 'instagram', 'other', 'none', 'unknown')
  );

ALTER TABLE public.checkout_browser_intents
  ADD COLUMN IF NOT EXISTS start_client_shell text NULL,
  ADD COLUMN IF NOT EXISTS start_device_class text NULL,
  ADD COLUMN IF NOT EXISTS start_browser_family text NULL,
  ADD COLUMN IF NOT EXISTS start_platform_family text NULL,
  ADD COLUMN IF NOT EXISTS start_in_app_host text NULL,
  ADD COLUMN IF NOT EXISTS return_client_shell text NULL,
  ADD COLUMN IF NOT EXISTS return_device_class text NULL,
  ADD COLUMN IF NOT EXISTS return_browser_family text NULL,
  ADD COLUMN IF NOT EXISTS return_platform_family text NULL,
  ADD COLUMN IF NOT EXISTS return_in_app_host text NULL,
  ADD COLUMN IF NOT EXISTS return_context_bound boolean NULL;

ALTER TABLE public.checkout_browser_intents
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_start_shell_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_start_device_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_start_browser_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_start_platform_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_start_in_app_host_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_return_shell_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_return_device_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_return_browser_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_return_platform_chk,
  DROP CONSTRAINT IF EXISTS checkout_browser_intents_return_in_app_host_chk;

ALTER TABLE public.checkout_browser_intents
  ADD CONSTRAINT checkout_browser_intents_start_shell_chk CHECK (
    start_client_shell IS NULL
    OR start_client_shell IN ('browser', 'in_app_browser', 'ios_app', 'android_app', 'unknown')
  ),
  ADD CONSTRAINT checkout_browser_intents_start_device_chk CHECK (
    start_device_class IS NULL
    OR start_device_class IN ('desktop', 'phone', 'tablet', 'unknown')
  ),
  ADD CONSTRAINT checkout_browser_intents_start_browser_chk CHECK (
    start_browser_family IS NULL
    OR start_browser_family IN ('chrome', 'safari', 'firefox', 'edge', 'other', 'none')
  ),
  ADD CONSTRAINT checkout_browser_intents_start_platform_chk CHECK (
    start_platform_family IS NULL
    OR start_platform_family IN ('iphone', 'ipad', 'android', 'mac', 'windows', 'other', 'unknown')
  ),
  ADD CONSTRAINT checkout_browser_intents_start_in_app_host_chk CHECK (
    start_in_app_host IS NULL
    OR start_in_app_host IN ('facebook', 'instagram', 'other', 'none', 'unknown')
  ),
  ADD CONSTRAINT checkout_browser_intents_return_shell_chk CHECK (
    return_client_shell IS NULL
    OR return_client_shell IN ('browser', 'in_app_browser', 'ios_app', 'android_app', 'unknown')
  ),
  ADD CONSTRAINT checkout_browser_intents_return_device_chk CHECK (
    return_device_class IS NULL
    OR return_device_class IN ('desktop', 'phone', 'tablet', 'unknown')
  ),
  ADD CONSTRAINT checkout_browser_intents_return_browser_chk CHECK (
    return_browser_family IS NULL
    OR return_browser_family IN ('chrome', 'safari', 'firefox', 'edge', 'other', 'none')
  ),
  ADD CONSTRAINT checkout_browser_intents_return_platform_chk CHECK (
    return_platform_family IS NULL
    OR return_platform_family IN ('iphone', 'ipad', 'android', 'mac', 'windows', 'other', 'unknown')
  ),
  ADD CONSTRAINT checkout_browser_intents_return_in_app_host_chk CHECK (
    return_in_app_host IS NULL
    OR return_in_app_host IN ('facebook', 'instagram', 'other', 'none', 'unknown')
  );

CREATE INDEX IF NOT EXISTS checkout_browser_intents_livemode_trial_confirmed_idx
  ON public.checkout_browser_intents (livemode, stripe_trial_confirmed_at);

CREATE TABLE public.onboarding_unfinished_setup_reminders (
  stripe_subscription_id text PRIMARY KEY,
  clerk_user_id text NOT NULL,
  checkout_intent_id uuid NOT NULL,
  status text NOT NULL,
  idempotency_key text NOT NULL,
  attempt_count integer NOT NULL,
  claimed_at timestamptz NULL,
  claim_expires_at timestamptz NULL,
  next_attempt_at timestamptz NULL,
  accepted_at timestamptz NULL,
  provider_message_id text NULL,
  last_error_code text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT onboarding_unfinished_setup_reminders_status_chk CHECK (
    status IN ('claimed', 'accepted', 'failed', 'skipped', 'uncertain')
  ),
  CONSTRAINT onboarding_unfinished_setup_reminders_clerk_chk CHECK (
    clerk_user_id = btrim(clerk_user_id) AND length(clerk_user_id) BETWEEN 1 AND 128
  ),
  CONSTRAINT onboarding_unfinished_setup_reminders_subscription_chk CHECK (
    stripe_subscription_id = btrim(stripe_subscription_id)
    AND length(stripe_subscription_id) BETWEEN 1 AND 128
  ),
  CONSTRAINT onboarding_unfinished_setup_reminders_attempt_chk CHECK (
    attempt_count BETWEEN 0 AND 3
  ),
  CONSTRAINT onboarding_unfinished_setup_reminders_idempotency_uq UNIQUE (idempotency_key)
);

CREATE INDEX onboarding_unfinished_setup_reminders_clerk_idx
  ON public.onboarding_unfinished_setup_reminders (clerk_user_id);

COMMENT ON TABLE public.onboarding_unfinished_setup_reminders IS
  'One unfinished-setup reminder per Stripe subscription. Provider acceptance is not delivery. This table does not grant membership or release a hold.';

ALTER TABLE public.onboarding_unfinished_setup_reminders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.onboarding_unfinished_setup_reminders FROM anon;
REVOKE ALL ON TABLE public.onboarding_unfinished_setup_reminders FROM authenticated;
REVOKE ALL ON TABLE public.onboarding_unfinished_setup_reminders FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.onboarding_unfinished_setup_reminders TO service_role;

CREATE FUNCTION public.claim_unfinished_setup_reminder(
  p_stripe_subscription_id text,
  p_clerk_user_id text,
  p_checkout_intent_id uuid,
  p_idempotency_key text,
  p_now timestamptz,
  p_claim_expires_at timestamptz,
  p_max_attempts integer
)
RETURNS TABLE (
  result text,
  attempt_count integer,
  idempotency_key text,
  status text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $claim_unfinished_setup_reminder$
DECLARE
  v_row public.onboarding_unfinished_setup_reminders%ROWTYPE;
  v_subscription text := btrim(coalesce(p_stripe_subscription_id, ''));
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_key text := btrim(coalesce(p_idempotency_key, ''));
BEGIN
  IF v_subscription = '' OR length(v_subscription) > 128
     OR v_clerk = '' OR length(v_clerk) > 128
     OR p_checkout_intent_id IS NULL
     OR v_key = '' OR length(v_key) > 200
     OR p_now IS NULL
     OR p_claim_expires_at IS NULL
     OR p_claim_expires_at <= p_now
     OR p_max_attempts IS NULL
     OR p_max_attempts < 1
     OR p_max_attempts > 3 THEN
    RETURN QUERY SELECT 'rejected'::text, 0, ''::text, 'rejected'::text;
    RETURN;
  END IF;

  INSERT INTO public.onboarding_unfinished_setup_reminders AS reminders (
    stripe_subscription_id,
    clerk_user_id,
    checkout_intent_id,
    status,
    idempotency_key,
    attempt_count,
    claimed_at,
    claim_expires_at
  ) VALUES (
    v_subscription,
    v_clerk,
    p_checkout_intent_id,
    'claimed',
    v_key,
    1,
    p_now,
    p_claim_expires_at
  )
  ON CONFLICT DO NOTHING
  RETURNING * INTO v_row;

  IF FOUND THEN
    RETURN QUERY SELECT 'claimed'::text, v_row.attempt_count, v_row.idempotency_key, v_row.status;
    RETURN;
  END IF;

  SELECT reminders.* INTO v_row
  FROM public.onboarding_unfinished_setup_reminders AS reminders
  WHERE reminders.stripe_subscription_id = v_subscription
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'retry'::text, 0, ''::text, 'missing'::text;
    RETURN;
  END IF;

  IF v_row.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_row.checkout_intent_id IS DISTINCT FROM p_checkout_intent_id
     OR v_row.idempotency_key IS DISTINCT FROM v_key THEN
    RETURN QUERY SELECT 'binding_conflict'::text, v_row.attempt_count, v_row.idempotency_key, v_row.status;
    RETURN;
  END IF;

  IF v_row.status IN ('accepted', 'uncertain', 'skipped') THEN
    RETURN QUERY SELECT 'terminal'::text, v_row.attempt_count, v_row.idempotency_key, v_row.status;
    RETURN;
  END IF;

  IF v_row.status = 'claimed' AND v_row.claim_expires_at IS NOT NULL AND v_row.claim_expires_at > p_now THEN
    RETURN QUERY SELECT 'busy'::text, v_row.attempt_count, v_row.idempotency_key, v_row.status;
    RETURN;
  END IF;

  IF v_row.status = 'claimed' THEN
    UPDATE public.onboarding_unfinished_setup_reminders AS reminders
    SET status = 'uncertain',
        last_error_code = 'stale_claim',
        updated_at = p_now
    WHERE reminders.stripe_subscription_id = v_subscription
      AND reminders.status = 'claimed';
    RETURN QUERY SELECT 'stale_uncertain'::text, v_row.attempt_count, v_row.idempotency_key, 'uncertain'::text;
    RETURN;
  END IF;

  IF v_row.status = 'failed'
     AND v_row.attempt_count < p_max_attempts
     AND (v_row.next_attempt_at IS NULL OR v_row.next_attempt_at <= p_now) THEN
    UPDATE public.onboarding_unfinished_setup_reminders AS reminders
    SET status = 'claimed',
        attempt_count = reminders.attempt_count + 1,
        claimed_at = p_now,
        claim_expires_at = p_claim_expires_at,
        updated_at = p_now
    WHERE reminders.stripe_subscription_id = v_subscription
      AND reminders.status = 'failed'
      AND reminders.attempt_count = v_row.attempt_count
      AND reminders.attempt_count < p_max_attempts;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'busy'::text, v_row.attempt_count, v_row.idempotency_key, v_row.status;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'claimed'::text, v_row.attempt_count + 1, v_row.idempotency_key, 'claimed'::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'terminal'::text, v_row.attempt_count, v_row.idempotency_key, v_row.status;
END;
$claim_unfinished_setup_reminder$;

REVOKE ALL ON FUNCTION public.claim_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, integer
) FROM anon;
REVOKE ALL ON FUNCTION public.claim_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, integer
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.claim_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, integer
) TO service_role;

CREATE FUNCTION public.select_unfinished_setup_reminder_candidates(
  p_now timestamptz,
  p_oldest timestamptz,
  p_newest timestamptz,
  p_limit integer
)
RETURNS TABLE (
  id uuid,
  clerk_user_id text,
  email text,
  stripe_customer_id text,
  stripe_subscription_id text,
  stripe_trial_confirmed_at timestamptz,
  stripe_trial_end_at timestamptz,
  stripe_hold_cancel_at timestamptz,
  hold_confirmed_at timestamptz,
  hold_released_at timestamptz,
  session_started_at timestamptz
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $select_unfinished_setup_reminder_candidates$
BEGIN
  IF p_now IS NULL OR p_oldest IS NULL OR p_newest IS NULL
     OR p_limit IS NULL OR p_limit < 1 OR p_limit > 40 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    intents.id,
    intents.clerk_user_id,
    intents.email,
    intents.stripe_customer_id,
    intents.stripe_subscription_id,
    intents.stripe_trial_confirmed_at,
    intents.stripe_trial_end_at,
    intents.stripe_hold_cancel_at,
    intents.hold_confirmed_at,
    intents.hold_released_at,
    intents.session_started_at
  FROM public.checkout_browser_intents AS intents
  LEFT JOIN public.onboarding_unfinished_setup_reminders AS reminders
    ON reminders.stripe_subscription_id = intents.stripe_subscription_id
  WHERE intents.livemode IS TRUE
    AND intents.clerk_user_id IS NOT NULL
    AND intents.stripe_subscription_id IS NOT NULL
    AND intents.stripe_trial_confirmed_at >= p_oldest
    AND intents.stripe_trial_confirmed_at <= p_newest
    AND (
      reminders.stripe_subscription_id IS NULL
      OR (
        reminders.status = 'failed'
        AND reminders.attempt_count < 3
        AND (reminders.next_attempt_at IS NULL OR reminders.next_attempt_at <= p_now)
      )
      OR (
        reminders.status = 'claimed'
        AND (reminders.claim_expires_at IS NULL OR reminders.claim_expires_at <= p_now)
      )
    )
  ORDER BY intents.stripe_trial_confirmed_at ASC, intents.id ASC
  LIMIT p_limit;
END;
$select_unfinished_setup_reminder_candidates$;

REVOKE ALL ON FUNCTION public.select_unfinished_setup_reminder_candidates(
  timestamptz, timestamptz, timestamptz, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.select_unfinished_setup_reminder_candidates(
  timestamptz, timestamptz, timestamptz, integer
) FROM anon;
REVOKE ALL ON FUNCTION public.select_unfinished_setup_reminder_candidates(
  timestamptz, timestamptz, timestamptz, integer
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.select_unfinished_setup_reminder_candidates(
  timestamptz, timestamptz, timestamptz, integer
) TO service_role;

CREATE FUNCTION public.defer_unfinished_setup_reminder(
  p_stripe_subscription_id text,
  p_clerk_user_id text,
  p_checkout_intent_id uuid,
  p_idempotency_key text,
  p_now timestamptz,
  p_next_attempt_at timestamptz,
  p_error_code text
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $defer_unfinished_setup_reminder$
DECLARE
  v_subscription text := btrim(coalesce(p_stripe_subscription_id, ''));
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_error text := btrim(coalesce(p_error_code, ''));
  v_row public.onboarding_unfinished_setup_reminders%ROWTYPE;
BEGIN
  IF v_subscription = '' OR length(v_subscription) > 128
     OR v_clerk = '' OR length(v_clerk) > 128
     OR p_checkout_intent_id IS NULL
     OR v_key = '' OR length(v_key) > 200
     OR p_now IS NULL
     OR p_next_attempt_at IS NULL
     OR p_next_attempt_at <= p_now
     OR v_error = '' OR length(v_error) > 80 THEN
    RETURN 'rejected';
  END IF;

  INSERT INTO public.onboarding_unfinished_setup_reminders AS reminders (
    stripe_subscription_id,
    clerk_user_id,
    checkout_intent_id,
    status,
    idempotency_key,
    attempt_count,
    next_attempt_at,
    last_error_code,
    updated_at
  ) VALUES (
    v_subscription,
    v_clerk,
    p_checkout_intent_id,
    'failed',
    v_key,
    0,
    p_next_attempt_at,
    v_error,
    p_now
  )
  ON CONFLICT DO NOTHING
  RETURNING * INTO v_row;

  IF FOUND THEN
    RETURN 'deferred';
  END IF;

  SELECT reminders.* INTO v_row
  FROM public.onboarding_unfinished_setup_reminders AS reminders
  WHERE reminders.stripe_subscription_id = v_subscription
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'retry';
  END IF;

  IF v_row.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_row.checkout_intent_id IS DISTINCT FROM p_checkout_intent_id
     OR v_row.idempotency_key IS DISTINCT FROM v_key THEN
    RETURN 'binding_conflict';
  END IF;

  IF v_row.status IN ('accepted', 'uncertain', 'skipped', 'claimed') THEN
    RETURN 'unchanged';
  END IF;

  IF v_row.status = 'failed' AND v_row.attempt_count < 3 THEN
    UPDATE public.onboarding_unfinished_setup_reminders AS reminders
    SET next_attempt_at = p_next_attempt_at,
        last_error_code = v_error,
        updated_at = p_now
    WHERE reminders.stripe_subscription_id = v_subscription
      AND reminders.status = 'failed'
      AND reminders.attempt_count = v_row.attempt_count;
    RETURN 'deferred';
  END IF;

  RETURN 'unchanged';
END;
$defer_unfinished_setup_reminder$;

REVOKE ALL ON FUNCTION public.defer_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.defer_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, text
) FROM anon;
REVOKE ALL ON FUNCTION public.defer_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, text
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.defer_unfinished_setup_reminder(
  text, text, uuid, text, timestamptz, timestamptz, text
) TO service_role;

COMMIT;

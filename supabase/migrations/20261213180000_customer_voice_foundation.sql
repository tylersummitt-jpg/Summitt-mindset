-- Customer Voice foundation.
-- Additive columns and new tables.
-- Permission columns default closed. A row written by the currently deployed
-- application, which does not set them, cannot become publicly eligible.
-- The purge function is replaced only after its installed definition matches
-- Query 780. The replacement preserves that body and appends the Customer
-- Voice deletes after the testimonials delete.

BEGIN;

DO $preflight$
DECLARE
  index_def text;
BEGIN
  SELECT indexdef INTO index_def
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname = 'feedback_events_unique_moment_day';
  IF index_def IS NULL THEN
    RAISE EXCEPTION 'feedback_events_unique_moment_day is missing';
  END IF;
  IF position('(clerk_user_id, moment, day_number)' in index_def) = 0 THEN
    RAISE EXCEPTION 'feedback_events_unique_moment_day definition % is not the reviewed index', index_def;
  END IF;

  LOCK TABLE public.testimonials IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.testimonials) THEN
    RAISE EXCEPTION 'testimonials is not empty; stop and review created_at and consent defaults before migrating';
  END IF;
END
$preflight$;

ALTER TABLE public.feedback_events
  ADD COLUMN IF NOT EXISTS idempotency_key text NULL,
  ADD COLUMN IF NOT EXISTS payload_hash text NULL;

-- Unkeyed historical rows keep one row per member, moment, and known day.
-- Keyed rows are governed by the idempotency key instead. Null day_number
-- stays unconstrained, which is what lets repeated Ask Pat rows coexist.
DROP INDEX public.feedback_events_unique_moment_day;

CREATE UNIQUE INDEX feedback_events_unique_moment_day
  ON public.feedback_events (clerk_user_id, moment, day_number)
  WHERE idempotency_key IS NULL AND day_number IS NOT NULL;

CREATE UNIQUE INDEX feedback_events_idempotency_key
  ON public.feedback_events (clerk_user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.testimonials
  ALTER COLUMN day_number DROP NOT NULL;

ALTER TABLE public.testimonials
  ADD COLUMN IF NOT EXISTS created_at timestamptz NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS website_permission boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marketing_permission boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS consent_version text NULL,
  ADD COLUMN IF NOT EXISTS consented_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS idempotency_key text NULL,
  ADD COLUMN IF NOT EXISTS payload_hash text NULL,
  ADD COLUMN IF NOT EXISTS anonymous_attribution boolean NOT NULL DEFAULT false;

ALTER TABLE public.testimonials
  DROP CONSTRAINT IF EXISTS testimonials_approval_requires_consent;

ALTER TABLE public.testimonials
  ADD CONSTRAINT testimonials_approval_requires_consent CHECK (
    approved IS NOT TRUE
    OR (
      withdrawn_at IS NULL
      AND consented_at IS NOT NULL
      AND consent_version IS NOT NULL
      AND char_length(consent_version) > 0
      AND (website_permission IS TRUE OR marketing_permission IS TRUE)
      AND char_length(quote) BETWEEN 1 AND 1000
      AND (
        anonymous_attribution IS TRUE
        OR (display_name IS NOT NULL AND char_length(btrim(display_name)) > 0)
      )
    )
  );

ALTER TABLE public.testimonials
  DROP CONSTRAINT IF EXISTS testimonials_anonymous_attribution_chk;

ALTER TABLE public.testimonials
  ADD CONSTRAINT testimonials_anonymous_attribution_chk CHECK (
    anonymous_attribution IS NOT TRUE OR display_name IS NULL
  );

CREATE UNIQUE INDEX testimonials_idempotency_key
  ON public.testimonials (clerk_user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE public.customer_voice_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  milestone_key text NOT NULL,
  kind text NOT NULL,
  channel text NOT NULL,
  status text NOT NULL,
  experience_day integer NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  presented_at timestamptz NULL,
  closed_at timestamptz NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT customer_voice_invitations_kind_chk CHECK (kind IN ('private_feedback', 'member_story')),
  CONSTRAINT customer_voice_invitations_channel_chk CHECK (channel = 'web'),
  CONSTRAINT customer_voice_invitations_status_chk CHECK (
    status IN ('reserved', 'presented', 'responded', 'dismissed', 'declined', 'expired')
  ),
  CONSTRAINT customer_voice_invitations_presented_chk CHECK (
    status <> 'presented' OR presented_at IS NOT NULL
  ),
  CONSTRAINT customer_voice_invitations_milestone_key UNIQUE (clerk_user_id, milestone_key)
);

CREATE INDEX customer_voice_invitations_member_time
  ON public.customer_voice_invitations (clerk_user_id, created_at DESC);

CREATE TABLE public.customer_voice_preferences (
  clerk_user_id text PRIMARY KEY,
  proactive_opt_out_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.customer_voice_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_voice_preferences ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.customer_voice_invitations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.customer_voice_preferences FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_voice_invitations TO service_role;
GRANT ALL ON TABLE public.customer_voice_preferences TO service_role;

CREATE FUNCTION public.customer_voice_assert_member_writable(p_clerk_user_id text)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
BEGIN
  IF v_clerk = '' THEN
    RAISE EXCEPTION 'customer_voice_unauthorized';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RAISE EXCEPTION 'customer_voice_account_deletion';
  END IF;
END;
$cv$;

CREATE FUNCTION public.customer_voice_window(p_day integer)
RETURNS TABLE (milestone_key text, kind text)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_block integer;
BEGIN
  IF p_day IS NULL OR p_day < 5 THEN
    RETURN;
  END IF;
  IF p_day <= 29 THEN
    milestone_key := 'early_private_feedback';
    kind := 'private_feedback';
  ELSIF p_day <= 89 THEN
    milestone_key := 'progress_story';
    kind := 'member_story';
  ELSIF p_day <= 179 THEN
    milestone_key := 'long_term_private';
    kind := 'private_feedback';
  ELSIF p_day <= 269 THEN
    milestone_key := 'success_story';
    kind := 'member_story';
  ELSIF p_day <= 364 THEN
    milestone_key := 'improvement_private';
    kind := 'private_feedback';
  ELSE
    v_block := (p_day - 365) / 90;
    IF v_block % 2 = 0 THEN
      milestone_key := 'alternate_story_' || v_block::text;
      kind := 'member_story';
    ELSE
      milestone_key := 'alternate_private_' || v_block::text;
      kind := 'private_feedback';
    END IF;
  END IF;
  RETURN NEXT;
END;
$cv$;

CREATE FUNCTION public.customer_voice_complete_invitation(
  p_clerk_user_id text,
  p_invitation_id uuid,
  p_expected_kind text
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_row public.customer_voice_invitations%ROWTYPE;
BEGIN
  IF p_invitation_id IS NULL THEN
    RETURN;
  END IF;
  SELECT * INTO v_row
  FROM public.customer_voice_invitations
  WHERE id = p_invitation_id
  FOR UPDATE;
  IF NOT FOUND OR v_row.clerk_user_id IS DISTINCT FROM p_clerk_user_id THEN
    RAISE EXCEPTION 'customer_voice_invitation_forbidden';
  END IF;
  IF v_row.kind IS DISTINCT FROM p_expected_kind THEN
    RAISE EXCEPTION 'customer_voice_invitation_kind';
  END IF;
  IF v_row.status = 'responded' THEN
    RETURN;
  END IF;
  IF v_row.status NOT IN ('reserved', 'presented', 'expired') THEN
    RAISE EXCEPTION 'customer_voice_invitation_closed';
  END IF;
  UPDATE public.customer_voice_invitations
  SET status = 'responded',
      closed_at = now()
  WHERE id = p_invitation_id;
END;
$cv$;

CREATE FUNCTION public.customer_voice_lock_invitation(
  p_clerk_user_id text,
  p_invitation_id uuid,
  p_expected_kind text
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_row public.customer_voice_invitations%ROWTYPE;
BEGIN
  SELECT * INTO v_row
  FROM public.customer_voice_invitations
  WHERE id = p_invitation_id
  FOR UPDATE;
  IF NOT FOUND OR v_row.clerk_user_id IS DISTINCT FROM p_clerk_user_id THEN
    RAISE EXCEPTION 'customer_voice_invitation_forbidden';
  END IF;
  IF v_row.kind IS DISTINCT FROM p_expected_kind THEN
    RAISE EXCEPTION 'customer_voice_invitation_kind';
  END IF;
  IF v_row.status = 'responded' THEN
    RETURN 'responded';
  END IF;
  IF v_row.status NOT IN ('reserved', 'presented', 'expired') THEN
    RAISE EXCEPTION 'customer_voice_invitation_closed';
  END IF;
  RETURN 'ready';
END;
$cv$;

CREATE FUNCTION public.submit_customer_voice_feedback(
  p_clerk_user_id text,
  p_source text,
  p_moment text,
  p_rating integer,
  p_reason_code text,
  p_message text,
  p_day_number integer,
  p_idempotency_key text,
  p_invitation_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_moment text := trim(coalesce(p_moment, ''));
  v_source text := trim(coalesce(p_source, ''));
  v_key text := nullif(trim(coalesce(p_idempotency_key, '')), '');
  v_message text := nullif(trim(coalesce(p_message, '')), '');
  v_reason text := nullif(trim(coalesce(p_reason_code, '')), '');
  v_day integer := p_day_number;
  v_hash text;
  v_kind text;
  v_id uuid;
  v_existing_id uuid;
  v_existing_hash text;
  v_invitation_state text := NULL;
BEGIN
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));
  IF v_moment IN ('ask_pat_helpfulness', 'ask_pat_missing') THEN
    IF p_invitation_id IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'invitation_invalid');
    END IF;
    IF v_source NOT IN ('app', 'sms', 'email') THEN
      RETURN jsonb_build_object('outcome', 'invalid');
    END IF;
    v_kind := NULL;
  ELSIF v_moment IN (
    'early_private_feedback',
    'progress_private_feedback',
    'long_term_private_feedback',
    'improvement_private_feedback',
    'voluntary_private_feedback',
    'alternate_private_feedback'
  ) THEN
    IF v_key IS NULL OR v_source <> 'app' THEN
      RETURN jsonb_build_object('outcome', 'invalid');
    END IF;
    v_day := NULL;
    v_kind := 'private_feedback';
    -- Early feedback can be a 1–5 scale without a written answer.
    -- Every other private moment still requires text and rejects a rating.
    IF v_moment = 'early_private_feedback' THEN
      IF p_rating IS NULL OR p_rating NOT IN (1, 2, 3, 4, 5) THEN
        RETURN jsonb_build_object('outcome', 'invalid');
      END IF;
    ELSIF v_message IS NULL OR p_rating IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'invalid');
    END IF;
  ELSE
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;

  IF v_message IS NOT NULL AND char_length(v_message) > 2000 THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  IF v_moment = 'ask_pat_helpfulness' AND p_rating NOT IN (0, 1) THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  IF v_moment = 'ask_pat_missing' AND p_rating IS DISTINCT FROM 0 THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;

  v_hash := md5(
    'feedback' || chr(31) || v_moment || chr(31) || v_source || chr(31) ||
    coalesce(p_rating::text, '') || chr(31) || coalesce(v_reason, '') || chr(31) ||
    coalesce(v_message, '') || chr(31) || coalesce(v_day::text, '') || chr(31) ||
    coalesce(p_invitation_id::text, '')
  );

  IF v_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.testimonials
    WHERE clerk_user_id = v_clerk AND idempotency_key = v_key
  ) THEN
    RETURN jsonb_build_object('outcome', 'conflict');
  END IF;

  IF p_invitation_id IS NOT NULL THEN
    v_invitation_state := public.customer_voice_lock_invitation(v_clerk, p_invitation_id, v_kind);
    IF v_invitation_state = 'responded' THEN
      SELECT id, payload_hash INTO v_existing_id, v_existing_hash
      FROM public.feedback_events
      WHERE clerk_user_id = v_clerk AND idempotency_key = v_key;
      IF FOUND AND v_existing_hash IS NOT DISTINCT FROM v_hash THEN
        RETURN jsonb_build_object('outcome', 'replayed', 'id', v_existing_id, 'disposition', 'private', 'accepted_quote', v_message, 'accepted_rating', p_rating);
      END IF;
      RETURN jsonb_build_object('outcome', 'conflict');
    END IF;
  END IF;

  BEGIN
    INSERT INTO public.feedback_events (
      clerk_user_id, source, moment, type, day_number, rating, sentiment,
      reason_code, message, share_permission, metadata, idempotency_key, payload_hash
    ) VALUES (
      v_clerk, v_source, v_moment,
      CASE WHEN v_moment IN ('ask_pat_helpfulness', 'ask_pat_missing') THEN 'friction' ELSE 'private_voice' END,
      v_day, p_rating, NULL,
      v_reason, v_message, false,
      CASE
        WHEN v_moment IN ('ask_pat_helpfulness', 'ask_pat_missing') THEN '{"v1":true}'::jsonb
        ELSE '{"customer_voice":"private"}'::jsonb
      END,
      v_key, v_hash
    )
    RETURNING id INTO v_id;
    PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, v_kind);
    RETURN jsonb_build_object('outcome', 'inserted', 'id', v_id, 'disposition', 'private', 'accepted_quote', v_message, 'accepted_rating', p_rating);
  EXCEPTION WHEN unique_violation THEN
    IF v_key IS NULL THEN
      RETURN jsonb_build_object('outcome', 'conflict');
    END IF;
    SELECT id, payload_hash INTO v_existing_id, v_existing_hash
    FROM public.feedback_events
    WHERE clerk_user_id = v_clerk AND idempotency_key = v_key;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'database_error');
    END IF;
    IF v_existing_hash IS DISTINCT FROM v_hash THEN
      RETURN jsonb_build_object('outcome', 'conflict');
    END IF;
    PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, v_kind);
    RETURN jsonb_build_object('outcome', 'replayed', 'id', v_existing_id, 'disposition', 'private', 'accepted_quote', v_message, 'accepted_rating', p_rating);
  END;
END;
$cv$;

CREATE FUNCTION public.submit_customer_voice_story(
  p_clerk_user_id text,
  p_quote text,
  p_display_name text,
  p_website_permission boolean,
  p_marketing_permission boolean,
  p_anonymous_attribution boolean,
  p_idempotency_key text,
  p_invitation_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_quote text := nullif(trim(coalesce(p_quote, '')), '');
  v_name text := nullif(trim(coalesce(p_display_name, '')), '');
  v_key text := nullif(trim(coalesce(p_idempotency_key, '')), '');
  v_website boolean := p_website_permission IS TRUE;
  v_marketing boolean := p_marketing_permission IS TRUE;
  v_anonymous boolean := p_anonymous_attribution IS TRUE;
  v_invitation_state text := NULL;
  v_hash text;
  v_id uuid;
  v_feedback_id uuid;
  v_feedback_hash text;
  v_existing_hash text;
BEGIN
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));
  IF v_quote IS NULL OR char_length(v_quote) > 1000 OR v_key IS NULL THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  IF v_anonymous AND v_name IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  IF (v_website OR v_marketing) AND NOT v_anonymous AND (v_name IS NULL OR char_length(v_name) > 80) THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  IF v_name IS NOT NULL AND char_length(v_name) > 80 THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  IF v_anonymous THEN
    v_name := NULL;
  END IF;

  v_hash := md5(
    'story' || chr(31) || v_quote || chr(31) || coalesce(v_name, '') || chr(31) ||
    v_website::text || chr(31) || v_marketing::text || chr(31) ||
    v_anonymous::text || chr(31) ||
    coalesce(p_invitation_id::text, '')
  );

  IF p_invitation_id IS NOT NULL THEN
    v_invitation_state := public.customer_voice_lock_invitation(v_clerk, p_invitation_id, 'member_story');
  END IF;

  SELECT id, payload_hash INTO v_feedback_id, v_feedback_hash
  FROM public.feedback_events
  WHERE clerk_user_id = v_clerk AND idempotency_key = v_key;

  SELECT id, payload_hash INTO v_id, v_existing_hash
  FROM public.testimonials
  WHERE clerk_user_id = v_clerk AND idempotency_key = v_key;

  IF v_feedback_id IS NOT NULL OR v_id IS NOT NULL THEN
    IF NOT v_website AND NOT v_marketing AND v_feedback_id IS NOT NULL AND v_id IS NULL
       AND v_feedback_hash IS NOT DISTINCT FROM v_hash THEN
      PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, 'member_story');
      RETURN jsonb_build_object(
        'outcome', 'replayed', 'id', v_feedback_id, 'disposition', 'private',
        'accepted_quote', v_quote, 'accepted_display_name', NULL, 'anonymous_attribution', false,
        'website_permission', false, 'marketing_permission', false
      );
    END IF;
    IF (v_website OR v_marketing) AND v_id IS NOT NULL AND v_feedback_id IS NULL
       AND v_existing_hash IS NOT DISTINCT FROM v_hash THEN
      PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, 'member_story');
      RETURN jsonb_build_object(
        'outcome', 'replayed', 'id', v_id, 'disposition', 'permissioned',
        'accepted_quote', v_quote, 'accepted_display_name', v_name,
        'anonymous_attribution', v_anonymous,
        'website_permission', v_website, 'marketing_permission', v_marketing
      );
    END IF;
    RETURN jsonb_build_object('outcome', 'conflict');
  END IF;

  IF v_invitation_state = 'responded' THEN
    RETURN jsonb_build_object('outcome', 'conflict');
  END IF;

  IF NOT v_website AND NOT v_marketing THEN
    BEGIN
      INSERT INTO public.feedback_events (
        clerk_user_id, source, moment, type, day_number, rating, sentiment,
        reason_code, message, share_permission, metadata, idempotency_key, payload_hash
      ) VALUES (
        v_clerk, 'app',
        CASE WHEN p_invitation_id IS NULL THEN 'voluntary_private_feedback' ELSE 'story_window_private' END,
        'private_voice', NULL, NULL, NULL,
        NULL, v_quote, false, '{"customer_voice":"private"}'::jsonb,
        v_key, v_hash
      )
      RETURNING id INTO v_feedback_id;
      IF p_invitation_id IS NOT NULL THEN
        PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, 'member_story');
      END IF;
      RETURN jsonb_build_object(
        'outcome', 'inserted', 'id', v_feedback_id, 'disposition', 'private',
        'accepted_quote', v_quote, 'accepted_display_name', NULL, 'anonymous_attribution', false,
        'website_permission', false, 'marketing_permission', false
      );
    EXCEPTION WHEN unique_violation THEN
      SELECT id, payload_hash INTO v_feedback_id, v_feedback_hash
      FROM public.feedback_events
      WHERE clerk_user_id = v_clerk AND idempotency_key = v_key;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('outcome', 'database_error');
      END IF;
      IF v_feedback_hash IS DISTINCT FROM v_hash THEN
        RETURN jsonb_build_object('outcome', 'conflict');
      END IF;
      IF p_invitation_id IS NOT NULL THEN
        PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, 'member_story');
      END IF;
      RETURN jsonb_build_object(
        'outcome', 'replayed', 'id', v_feedback_id, 'disposition', 'private',
        'accepted_quote', v_quote, 'accepted_display_name', NULL, 'anonymous_attribution', false,
        'website_permission', false, 'marketing_permission', false
      );
    END;
  END IF;

  BEGIN
    INSERT INTO public.testimonials (
      clerk_user_id, day_number, quote, display_name, approved, approved_at, tags,
      created_at, website_permission, marketing_permission, consent_version,
      consented_at, withdrawn_at, idempotency_key, payload_hash, anonymous_attribution
    ) VALUES (
      v_clerk, NULL, v_quote, v_name, false, NULL, '{}',
      now(), v_website, v_marketing, 'customer_voice_story_v1',
      now(), NULL, v_key, v_hash, v_anonymous
    )
    RETURNING id INTO v_id;
    PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, 'member_story');
    RETURN jsonb_build_object(
      'outcome', 'inserted', 'id', v_id, 'disposition', 'permissioned',
      'accepted_quote', v_quote, 'accepted_display_name', v_name,
      'anonymous_attribution', v_anonymous,
      'website_permission', v_website, 'marketing_permission', v_marketing
    );
  EXCEPTION WHEN unique_violation THEN
    SELECT id, payload_hash INTO v_id, v_existing_hash
    FROM public.testimonials
    WHERE clerk_user_id = v_clerk AND idempotency_key = v_key;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'database_error');
    END IF;
    IF v_existing_hash IS DISTINCT FROM v_hash THEN
      RETURN jsonb_build_object('outcome', 'conflict');
    END IF;
    PERFORM public.customer_voice_complete_invitation(v_clerk, p_invitation_id, 'member_story');
    RETURN jsonb_build_object(
      'outcome', 'replayed', 'id', v_id, 'disposition', 'permissioned',
      'accepted_quote', v_quote, 'accepted_display_name', v_name,
      'anonymous_attribution', v_anonymous,
      'website_permission', v_website, 'marketing_permission', v_marketing
    );
  END;
END;
$cv$;

CREATE FUNCTION public.claim_customer_voice_invitation(
  p_clerk_user_id text,
  p_experience_day integer,
  p_channel text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_window record;
  v_id uuid;
BEGIN
  IF p_channel IS DISTINCT FROM 'web' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'show', false);
  END IF;
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));

  UPDATE public.customer_voice_invitations
  SET status = 'expired',
      closed_at = coalesce(closed_at, now())
  WHERE clerk_user_id = v_clerk
    AND status IN ('reserved', 'presented')
    AND expires_at <= now();

  IF EXISTS (
    SELECT 1 FROM public.customer_voice_preferences
    WHERE clerk_user_id = v_clerk AND proactive_opt_out_at IS NOT NULL
  ) THEN
    RETURN jsonb_build_object('outcome', 'opted_out', 'show', false);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.customer_voice_invitations
    WHERE clerk_user_id = v_clerk
      AND status IN ('reserved', 'presented')
      AND expires_at > now()
  ) THEN
    RETURN jsonb_build_object('outcome', 'already_open', 'show', false);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.customer_voice_invitations
    WHERE clerk_user_id = v_clerk
      AND created_at > now() - interval '14 days'
  ) THEN
    RETURN jsonb_build_object('outcome', 'cooldown', 'show', false);
  END IF;

  SELECT * INTO v_window FROM public.customer_voice_window(p_experience_day);
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'ineligible', 'show', false);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.customer_voice_invitations
    WHERE clerk_user_id = v_clerk AND milestone_key = v_window.milestone_key
  ) THEN
    RETURN jsonb_build_object('outcome', 'window_closed', 'show', false);
  END IF;

  INSERT INTO public.customer_voice_invitations (
    clerk_user_id, milestone_key, kind, channel, status, experience_day, expires_at
  ) VALUES (
    v_clerk, v_window.milestone_key, v_window.kind, 'web', 'reserved',
    p_experience_day, now() + interval '14 days'
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'outcome', 'reserved',
    'show', true,
    'id', v_id,
    'milestone_key', v_window.milestone_key,
    'kind', v_window.kind,
    'status', 'reserved'
  );
END;
$cv$;

CREATE FUNCTION public.acknowledge_customer_voice_presentation(
  p_clerk_user_id text,
  p_invitation_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_row public.customer_voice_invitations%ROWTYPE;
BEGIN
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));
  SELECT * INTO v_row
  FROM public.customer_voice_invitations
  WHERE id = p_invitation_id
  FOR UPDATE;
  IF NOT FOUND OR v_row.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_row.status = 'presented' THEN
    RETURN jsonb_build_object('outcome', 'replayed', 'id', v_row.id);
  END IF;
  IF v_row.status IS DISTINCT FROM 'reserved' THEN
    RETURN jsonb_build_object('outcome', 'closed');
  END IF;
  IF v_row.expires_at <= now() THEN
    UPDATE public.customer_voice_invitations
    SET status = 'expired', closed_at = coalesce(closed_at, now())
    WHERE id = v_row.id;
    RETURN jsonb_build_object('outcome', 'closed');
  END IF;
  UPDATE public.customer_voice_invitations
  SET status = 'presented',
      presented_at = now()
  WHERE id = v_row.id;
  RETURN jsonb_build_object('outcome', 'presented', 'id', v_row.id);
END;
$cv$;

CREATE FUNCTION public.close_customer_voice_invitation(
  p_clerk_user_id text,
  p_invitation_id uuid,
  p_closure text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_row public.customer_voice_invitations%ROWTYPE;
BEGIN
  IF p_closure NOT IN ('dismissed', 'declined') THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));
  SELECT * INTO v_row
  FROM public.customer_voice_invitations
  WHERE id = p_invitation_id
  FOR UPDATE;
  IF NOT FOUND OR v_row.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_row.status = p_closure THEN
    RETURN jsonb_build_object('outcome', 'replayed', 'id', v_row.id);
  END IF;
  IF v_row.status NOT IN ('reserved', 'presented') THEN
    RETURN jsonb_build_object('outcome', 'closed');
  END IF;
  IF v_row.expires_at <= now() THEN
    UPDATE public.customer_voice_invitations
    SET status = 'expired', closed_at = coalesce(closed_at, now())
    WHERE id = v_row.id;
    RETURN jsonb_build_object('outcome', 'closed');
  END IF;
  UPDATE public.customer_voice_invitations
  SET status = p_closure,
      closed_at = now()
  WHERE id = v_row.id;
  RETURN jsonb_build_object('outcome', 'ok', 'id', v_row.id);
END;
$cv$;

CREATE FUNCTION public.set_customer_voice_proactive_preference(
  p_clerk_user_id text,
  p_opt_out boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
BEGIN
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));
  INSERT INTO public.customer_voice_preferences (clerk_user_id, proactive_opt_out_at, updated_at)
  VALUES (
    v_clerk,
    CASE WHEN p_opt_out IS TRUE THEN now() ELSE NULL END,
    now()
  )
  ON CONFLICT (clerk_user_id) DO UPDATE
  SET proactive_opt_out_at = CASE
        WHEN p_opt_out IS TRUE THEN coalesce(public.customer_voice_preferences.proactive_opt_out_at, now())
        ELSE NULL
      END,
      updated_at = now();
  RETURN jsonb_build_object('outcome', 'saved');
END;
$cv$;

CREATE FUNCTION public.withdraw_customer_voice_permission(
  p_clerk_user_id text,
  p_testimonial_id uuid,
  p_scope text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_row public.testimonials%ROWTYPE;
  v_website boolean;
  v_marketing boolean;
  v_complete boolean;
BEGIN
  IF p_scope NOT IN ('all', 'website', 'marketing') THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END IF;
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  SELECT * INTO v_row
  FROM public.testimonials
  WHERE id = p_testimonial_id
  FOR UPDATE;
  IF NOT FOUND OR v_row.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  v_website := v_row.website_permission IS TRUE AND p_scope NOT IN ('all', 'website');
  v_marketing := v_row.marketing_permission IS TRUE AND p_scope NOT IN ('all', 'marketing');
  v_complete := NOT v_website AND NOT v_marketing;
  UPDATE public.testimonials
  SET website_permission = v_website,
      marketing_permission = v_marketing,
      withdrawn_at = CASE
        WHEN v_complete THEN coalesce(withdrawn_at, now())
        ELSE withdrawn_at
      END,
      approved = CASE WHEN v_complete THEN false ELSE approved END,
      approved_at = CASE WHEN v_complete THEN NULL ELSE approved_at END
  WHERE id = v_row.id;
  RETURN jsonb_build_object('outcome', 'withdrawn', 'id', v_row.id);
END;
$cv$;

CREATE FUNCTION public.customer_voice_guard_testimonial_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
BEGIN
  IF NEW.quote IS DISTINCT FROM OLD.quote
     OR NEW.display_name IS DISTINCT FROM OLD.display_name
     OR NEW.anonymous_attribution IS DISTINCT FROM OLD.anonymous_attribution THEN
    RAISE EXCEPTION 'customer_voice_authorized_content_immutable';
  END IF;
  IF NEW.website_permission IS TRUE AND OLD.website_permission IS NOT TRUE THEN
    RAISE EXCEPTION 'customer_voice_permission_increase';
  END IF;
  IF NEW.marketing_permission IS TRUE AND OLD.marketing_permission IS NOT TRUE THEN
    RAISE EXCEPTION 'customer_voice_permission_increase';
  END IF;
  IF NEW.withdrawn_at IS NULL AND OLD.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'customer_voice_withdrawal_reversal';
  END IF;
  IF OLD.consented_at IS NOT NULL AND NEW.consented_at IS DISTINCT FROM OLD.consented_at THEN
    RAISE EXCEPTION 'customer_voice_consent_immutable';
  END IF;
  IF OLD.consent_version IS NOT NULL AND NEW.consent_version IS DISTINCT FROM OLD.consent_version THEN
    RAISE EXCEPTION 'customer_voice_consent_immutable';
  END IF;
  RETURN NEW;
END;
$cv$;

CREATE TRIGGER customer_voice_guard_testimonial_update
  BEFORE UPDATE ON public.testimonials
  FOR EACH ROW
  EXECUTE FUNCTION public.customer_voice_guard_testimonial_update();

-- One transaction: shared deletion lock, deletion-state check, then the insert.
-- The lock is not held across Stripe or Apple calls. Those stay in the application.
CREATE FUNCTION public.record_private_exit_feedback(
  p_clerk_user_id text,
  p_moment text,
  p_reason_code text,
  p_message text,
  p_metadata jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_moment text := trim(coalesce(p_moment, ''));
  v_reason text := nullif(trim(coalesce(p_reason_code, '')), '');
  v_message text := nullif(trim(coalesce(p_message, '')), '');
  v_metadata jsonb := coalesce(p_metadata, '{}'::jsonb);
  v_id uuid;
BEGIN
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));

  IF v_moment NOT IN (
    'apple_exit_unconfirmed',
    'pause_offer_accepted',
    'cancel_attempt',
    'cancel_feedback_recovered'
  ) OR jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF v_moment = 'pause_offer_accepted' AND v_reason IS DISTINCT FROM 'pause_instead' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF v_moment = 'cancel_attempt' AND v_metadata->>'confirmed_stripe_cancel' IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF v_moment IN ('apple_exit_unconfirmed', 'cancel_feedback_recovered')
     AND v_metadata->>'confirmed_stripe_cancel' IS DISTINCT FROM 'false' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF v_moment = 'pause_offer_accepted' AND v_metadata->>'confirmed_stripe_cancel' = 'true' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF v_message IS NOT NULL AND char_length(v_message) > 2000 THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF v_reason IS NOT NULL AND char_length(v_reason) > 80 THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;

  IF v_moment = 'cancel_feedback_recovered'
     AND coalesce(v_metadata->>'subscription_id', '') <> ''
     AND EXISTS (
       SELECT 1
       FROM public.feedback_events
       WHERE clerk_user_id = v_clerk
         AND moment IN ('cancel_attempt', 'cancel_feedback_recovered')
         AND metadata->>'subscription_id' = v_metadata->>'subscription_id'
     ) THEN
    RETURN jsonb_build_object('outcome', 'already_recorded', 'saved', false);
  END IF;

  INSERT INTO public.feedback_events (
    clerk_user_id, source, moment, type, day_number, rating, sentiment,
    reason_code, message, share_permission, metadata
  ) VALUES (
    v_clerk, 'cancel_flow', v_moment, 'churn', NULL, NULL, NULL,
    v_reason, v_message, false, v_metadata
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('outcome', 'inserted', 'saved', true, 'id', v_id);
EXCEPTION
  WHEN raise_exception THEN
    IF SQLERRM = 'customer_voice_account_deletion' THEN
      RETURN jsonb_build_object('outcome', 'account_deletion', 'saved', false);
    END IF;
    RAISE;
END;
$cv$;

-- Operational no-send markers only. Member-written pulse, rescue, and winback text is not accepted.
CREATE FUNCTION public.record_legacy_no_send_marker(
  p_clerk_user_id text,
  p_moment text,
  p_reason_code text,
  p_message text,
  p_metadata jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $cv$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_moment text := trim(coalesce(p_moment, ''));
  v_reason text := nullif(trim(coalesce(p_reason_code, '')), '');
  v_message text := coalesce(p_message, '');
  v_metadata jsonb := coalesce(p_metadata, '{}'::jsonb);
  v_type text;
  v_id uuid;
BEGIN
  PERFORM public.customer_voice_assert_member_writable(v_clerk);
  PERFORM pg_advisory_xact_lock(hashtext('customer_voice_member'), hashtext(v_clerk));

  IF v_moment = 'inactivity_rescue_deprecated'
     AND v_message = 'inactivity rescue deprecated; no SMS sent' THEN
    v_type := 'friction';
  ELSIF v_moment = 'post_churn_winback_deprecated'
     AND v_message = 'post-churn winback deprecated; no SMS sent' THEN
    v_type := 'churn';
  ELSE
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;
  IF v_reason IS NOT NULL AND char_length(v_reason) > 80 THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'saved', false);
  END IF;

  INSERT INTO public.feedback_events (
    clerk_user_id, source, moment, type, day_number, rating, sentiment,
    reason_code, message, share_permission, metadata
  ) VALUES (
    v_clerk, 'sms', v_moment, v_type, NULL, NULL, NULL,
    v_reason, v_message, false, v_metadata
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('outcome', 'inserted', 'saved', true, 'id', v_id);
EXCEPTION
  WHEN raise_exception THEN
    IF SQLERRM = 'customer_voice_account_deletion' THEN
      RETURN jsonb_build_object('outcome', 'account_deletion', 'saved', false);
    END IF;
    RAISE;
END;
$cv$;

REVOKE ALL ON FUNCTION public.customer_voice_assert_member_writable(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.customer_voice_window(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.customer_voice_complete_invitation(text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.customer_voice_lock_invitation(text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_customer_voice_feedback(text, text, text, integer, text, text, integer, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_customer_voice_story(text, text, text, boolean, boolean, boolean, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_customer_voice_invitation(text, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.acknowledge_customer_voice_presentation(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.close_customer_voice_invitation(text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_customer_voice_proactive_preference(text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.withdraw_customer_voice_permission(text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.customer_voice_guard_testimonial_update() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_private_exit_feedback(text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_legacy_no_send_marker(text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.customer_voice_assert_member_writable(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.customer_voice_window(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.customer_voice_complete_invitation(text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.customer_voice_lock_invitation(text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.submit_customer_voice_feedback(text, text, text, integer, text, text, integer, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.submit_customer_voice_story(text, text, text, boolean, boolean, boolean, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_customer_voice_invitation(text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.acknowledge_customer_voice_presentation(text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.close_customer_voice_invitation(text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.set_customer_voice_proactive_preference(text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.withdraw_customer_voice_permission(text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.customer_voice_guard_testimonial_update() TO service_role;
GRANT EXECUTE ON FUNCTION public.record_private_exit_feedback(text, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_legacy_no_send_marker(text, text, text, text, jsonb) TO service_role;


DO $purge_preflight$
DECLARE
  installed text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO installed
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'purge_app_data_for_account_deletion'
    AND pg_get_function_identity_arguments(p.oid)
      = 'p_request_id uuid, p_clerk_user_id text, p_expected_orchestration_version integer, p_lock_owner text, p_lease_ms integer';
  IF installed IS NULL THEN
    RAISE EXCEPTION 'purge_app_data_for_account_deletion is not installed';
  END IF;
  IF md5(installed) IS DISTINCT FROM 'b4b125c41a05fb922164c7467e32d136' THEN
    RAISE EXCEPTION 'installed purge pg_get_functiondef md5 % does not match Query 780', md5(installed);
  END IF;
END
$purge_preflight$;

CREATE OR REPLACE FUNCTION public.purge_app_data_for_account_deletion(p_request_id uuid, p_clerk_user_id text, p_expected_orchestration_version integer, p_lock_owner text, p_lease_ms integer DEFAULT 120000)
 RETURNS TABLE(outcome text, counts jsonb, limitations jsonb)
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path = public
AS $purge_app_data$
DECLARE
  v_clerk TEXT := trim(coalesce(p_clerk_user_id, ''));
  v_owner TEXT := trim(coalesce(p_lock_owner, ''));
  v_lease_ms INTEGER := coalesce(p_lease_ms, 120000);
  v_req public.account_deletion_requests%ROWTYPE;
  v_counts JSONB := '{}'::jsonb;
  v_limitations JSONB := '[]'::jsonb;
  v_n BIGINT := 0;
  v_total BIGINT := 0;
  v_batch public.sms_tto_generation_batches%ROWTYPE;
  v_kept jsonb;
  v_occ_removed bigint := 0;
  v_non_removed bigint := 0;
BEGIN
  -- Single-user purge bound; fail whole function on error (implicit txn).
  PERFORM set_config('statement_timeout', '120000', true);

  IF p_request_id IS NULL
     OR length(v_clerk) = 0
     OR length(v_owner) = 0
     OR p_expected_orchestration_version IS NULL THEN
    outcome := 'conflict';
    counts := '{}'::jsonb;
    limitations := '[]'::jsonb;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Structurally plausible Clerk user id (user_…).
  IF v_clerk !~ '^user_[A-Za-z0-9_-]+$' OR length(v_clerk) < 8 OR length(v_clerk) > 128 THEN
    outcome := 'conflict';
    counts := '{}'::jsonb;
    limitations := '[]'::jsonb;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_lease_ms < 1000 OR v_lease_ms > 3600000 THEN
    outcome := 'conflict';
    counts := '{}'::jsonb;
    limitations := '[]'::jsonb;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Exclusive member fence before any row lock, including the deletion request.
  PERFORM pg_advisory_xact_lock(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_req
  FROM public.account_deletion_requests AS r
  WHERE r.id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    outcome := 'conflict';
    counts := '{}'::jsonb;
    limitations := '[]'::jsonb;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_req.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_req.status IS DISTINCT FROM 'purging_app_data'
     OR v_req.current_step IS DISTINCT FROM 'purging_app_data'
     OR v_req.orchestration_version IS DISTINCT FROM p_expected_orchestration_version
     OR v_req.lock_owner IS DISTINCT FROM v_owner
     OR v_req.locked_at IS NULL
     OR v_req.locked_at < (now() - (v_lease_ms::double precision * INTERVAL '1 millisecond'))
     OR v_req.status IN ('completed', 'failed_terminal') THEN
    outcome := 'conflict';
    counts := '{}'::jsonb;
    limitations := '[]'::jsonb;
    RETURN NEXT;
    RETURN;
  END IF;

  -- =========================================================================
  -- 2–5. SMS binding / jobs / context / ledgers
  -- =========================================================================
  DELETE FROM public.sms_identities WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_identities', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.sms_audience WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_audience', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.sms_inbound_coach_jobs WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_inbound_coach_jobs', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.sms_last_outbound_context WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_last_outbound_context', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.sms_delivery_state WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_delivery_state', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.sms_send_events WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_send_events', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.sms_weekly_send_events WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_weekly_send_events', v_n);
  v_total := v_total + v_n;

  IF to_regclass('public.sms_audience_pref_backup') IS NOT NULL THEN
    DELETE FROM public.sms_audience_pref_backup WHERE clerk_user_id = v_clerk;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('sms_audience_pref_backup', v_n);
    v_total := v_total + v_n;
  END IF;

  DELETE FROM public.sms_daily_drafts WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_daily_drafts', v_n);
  v_total := v_total + v_n;

  UPDATE public.sms_daily_draft_generations
  SET superseded_by_generation_id = NULL
  WHERE clerk_user_id = v_clerk
    AND superseded_by_generation_id IS NOT NULL;

  DELETE FROM public.sms_daily_draft_generations WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_daily_draft_generations', v_n);
  v_total := v_total + v_n;

  INSERT INTO public.sms_opt_out_tombstones (
    message_sid,
    received_at,
    opt_out_command_token
  )
  SELECT
    m.message_sid,
    coalesce(m.received_at, now()),
    lower(trim(regexp_replace(coalesce(m.raw_body, ''), '\s+', ' ', 'g')))
  FROM public.sms_inbound_messages AS m
  WHERE m.clerk_user_id = v_clerk
    AND m.message_sid IS NOT NULL
    AND length(trim(m.message_sid)) > 0
    AND lower(trim(regexp_replace(coalesce(m.raw_body, ''), '\s+', ' ', 'g')))
        IN ('stop', 'unsubscribe', 'cancel', 'end')
  ON CONFLICT (message_sid) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_opt_out_tombstones_inserted', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.sms_inbound_messages WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sms_inbound_messages', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.journal_entries WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('journal_entries', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.daily_summaries WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('daily_summaries', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.weekly_summaries WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('weekly_summaries', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.recent_summary WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('recent_summary', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.pattern_insights WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('pattern_insights', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.ask_pat_questions WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('ask_pat_questions', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.ask_pat_usage WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('ask_pat_usage', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.coach_conversations WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('coach_conversations', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.coach_pat_daily_notes WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('coach_pat_daily_notes', v_n);
  v_total := v_total + v_n;

  IF to_regclass('public.coach_pat_daily_usage') IS NOT NULL THEN
    DELETE FROM public.coach_pat_daily_usage WHERE clerk_user_id = v_clerk;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('coach_pat_daily_usage', v_n);
    v_total := v_total + v_n;
  END IF;

  DELETE FROM public.coach_reply_usage WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('coach_reply_usage', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.daily_prompt_versions WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('daily_prompt_versions', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.daily_prompts WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('daily_prompts', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.weekly_sms_reflections WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('weekly_sms_reflections', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.daily_completion_events WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('daily_completion_events', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.feedback_events WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('feedback_events', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.winback_queue WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('winback_queue', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.retention_signals WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('retention_signals', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.achievements_unlocked WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('achievements_unlocked', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_sms_meaning_interpretation_shadow WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_sms_meaning_interpretation_shadow', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_sms_pattern_correction
  WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_sms_pattern_correction', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_inbound_media_job WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_inbound_media_job', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_win_media WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_win_media', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_durable_user_evidence
  WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('durable_user_evidence', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.meta_capi_web_identifiers WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('meta_capi_web_identifiers', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_coach_relationship_memory
  WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('coach_relationship_memory', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_future_context
  WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_future_context', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_index_queue WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_index_queue', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_review WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_review', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_query_cache WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_query_cache', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_boundary_source WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_boundary_source', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_boundary WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_boundary', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_embedding WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_embedding', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.learning_reflection_answers
  WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('learning_reflection_answers', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.learning_mini_program_progress
  WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('learning_mini_program_progress', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_win WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_win', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_user_sms_comms_preferences WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_user_sms_comms_preferences', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_user_send_time_profile WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_user_send_time_profile', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_user_rollout WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_user_rollout', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_event WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_event', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.goal_coherence_log WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('goal_coherence_log', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_victory_season_summary_snapshot WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_victory_season_summary_snapshot', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_victory_pat_read_snapshot WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_victory_pat_read_snapshot', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_victory_pat_principles_snapshot WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_victory_pat_principles_snapshot', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.user_accountability_season WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('user_accountability_season', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_check_sent_outbound_intent_snapshot WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_check_sent_outbound_intent_snapshot', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_refresh_outbound_intent_snapshot WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_refresh_outbound_intent_snapshot', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_commitment_sms_thread_memory WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_commitment_sms_thread_memory', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_commitment_coaching_memory WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_commitment_coaching_memory', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_commitment_event WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_commitment_event', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_commitment_evolution_recommendation WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_commitment_evolution_recommendation', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_commitment_intake WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_commitment_intake', v_n);
  v_total := v_total + v_n;

  UPDATE public.v2_commitment
  SET supersedes_commitment_id = NULL
  WHERE clerk_user_id = v_clerk
    AND supersedes_commitment_id IS NOT NULL;

  DELETE FROM public.v2_commitment WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_commitment', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.important_people WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('important_people', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.user_profiles WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('user_profiles', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.user_identity_version WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('user_identity_version', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.testimonials WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('testimonials', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.customer_voice_invitations WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('customer_voice_invitations', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.customer_voice_preferences WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('customer_voice_preferences', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.admin_customer_relationship_notes WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('admin_customer_relationship_notes', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.coach_shipping_addresses WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('coach_shipping_addresses', v_n);
  v_total := v_total + v_n;

  IF to_regclass('public.quotes_book_fulfillment_reminders') IS NOT NULL THEN
    DELETE FROM public.quotes_book_fulfillment_reminders WHERE clerk_user_id = v_clerk;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('quotes_book_fulfillment_reminders', v_n);
    v_total := v_total + v_n;
  END IF;

  DELETE FROM public.challenge_participants
  WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('challenge_rows_deleted', v_n);
  v_total := v_total + v_n;

  -- Remove this member from batch JSON. Do not delete the batch or rewrite its clock.
  v_occ_removed := 0;
  v_non_removed := 0;
  FOR v_batch IN
    SELECT b.*
    FROM public.sms_tto_generation_batches b
    WHERE EXISTS (
      SELECT 1
      FROM jsonb_array_elements(coalesce(b.occurrences, '[]'::jsonb)) AS element
      WHERE element->>'clerk_user_id' = v_clerk
    )
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(coalesce(b.non_scheduled, '[]'::jsonb)) AS element
      WHERE element->>'clerk_user_id' = v_clerk
    )
    ORDER BY b.id
    FOR UPDATE
  LOOP
    SELECT coalesce(jsonb_agg(element.value ORDER BY element.ordinality), '[]'::jsonb)
      INTO v_kept
    FROM jsonb_array_elements(coalesce(v_batch.occurrences, '[]'::jsonb))
      WITH ORDINALITY AS element(value, ordinality)
    WHERE element.value->>'clerk_user_id' IS DISTINCT FROM v_clerk;
    v_occ_removed := v_occ_removed
      + jsonb_array_length(coalesce(v_batch.occurrences, '[]'::jsonb))
      - jsonb_array_length(v_kept);

    UPDATE public.sms_tto_generation_batches
    SET occurrences = v_kept
    WHERE id = v_batch.id;

    SELECT coalesce(jsonb_agg(element.value ORDER BY element.ordinality), '[]'::jsonb)
      INTO v_kept
    FROM jsonb_array_elements(coalesce(v_batch.non_scheduled, '[]'::jsonb))
      WITH ORDINALITY AS element(value, ordinality)
    WHERE element.value->>'clerk_user_id' IS DISTINCT FROM v_clerk;
    v_non_removed := v_non_removed
      + jsonb_array_length(coalesce(v_batch.non_scheduled, '[]'::jsonb))
      - jsonb_array_length(v_kept);

    UPDATE public.sms_tto_generation_batches
    SET non_scheduled = v_kept,
        updated_at = clock_timestamp()
    WHERE id = v_batch.id;
  END LOOP;

  v_counts := v_counts || jsonb_build_object(
    'sms_tto_generation_batch_occurrences_removed', v_occ_removed,
    'sms_tto_generation_batch_non_scheduled_removed', v_non_removed
  );
  v_total := v_total + v_occ_removed + v_non_removed;

  IF jsonb_array_length(v_limitations) > 0 THEN
    outcome := 'incomplete';
  ELSIF v_total = 0 THEN
    outcome := 'already_absent';
  ELSE
    outcome := 'purged';
  END IF;

  counts := v_counts;
  limitations := v_limitations;
  RETURN NEXT;
END;
$purge_app_data$;

REVOKE ALL ON FUNCTION public.purge_app_data_for_account_deletion(uuid, text, integer, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_app_data_for_account_deletion(uuid, text, integer, text, integer) TO service_role;

-- Admin counts only. No member identifiers. presented_at stays set after later closure,
-- so a response, dismissal, or decline is still an acknowledged presentation.
-- Open rows past expires_at are counted here. There is no statistics cron.
CREATE FUNCTION public.customer_voice_admin_invitation_counts()
RETURNS TABLE (
  unique_members bigint,
  reserved_count bigint,
  presented_status_count bigint,
  presented_acknowledged_count bigint,
  responded_count bigint,
  responded_after_presentation_count bigint,
  dismissed_count bigint,
  declined_count bigint,
  expired_status_count bigint,
  open_past_expiry_count bigint
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $cv$
  SELECT
    count(DISTINCT clerk_user_id)::bigint,
    count(*) FILTER (WHERE status = 'reserved')::bigint,
    count(*) FILTER (WHERE status = 'presented')::bigint,
    count(*) FILTER (WHERE presented_at IS NOT NULL)::bigint,
    count(*) FILTER (WHERE status = 'responded')::bigint,
    count(*) FILTER (WHERE status = 'responded' AND presented_at IS NOT NULL)::bigint,
    count(*) FILTER (WHERE status = 'dismissed')::bigint,
    count(*) FILTER (WHERE status = 'declined')::bigint,
    count(*) FILTER (WHERE status = 'expired')::bigint,
    count(*) FILTER (
      WHERE status IN ('reserved', 'presented') AND expires_at <= now()
    )::bigint
  FROM public.customer_voice_invitations;
$cv$;

REVOKE ALL ON FUNCTION public.customer_voice_admin_invitation_counts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.customer_voice_admin_invitation_counts() TO service_role;

COMMIT;

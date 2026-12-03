-- Stage 10: exclusive ownership of one member's inbound coaching turn.
-- The lease lives on the existing job row. The function returns before any
-- OpenAI or Twilio call. A later write must still hold the same token.
-- Does not remove uq_v2_commitment_one_active_per_user or the Season index.

ALTER TABLE public.sms_inbound_coach_jobs
  ADD COLUMN IF NOT EXISTS member_turn_token uuid,
  ADD COLUMN IF NOT EXISTS member_turn_lease_until timestamptz;

COMMENT ON COLUMN public.sms_inbound_coach_jobs.member_turn_token IS
  'Token for the worker that owns this member turn. A stale worker whose lease expired cannot submit.';

COMMENT ON COLUMN public.sms_inbound_coach_jobs.member_turn_lease_until IS
  'Ownership expires at this instant. Expiry does not send. Another worker may claim only after it.';

CREATE OR REPLACE FUNCTION public.v2_claim_inbound_member_turn(
  p_message_sid text,
  p_lease_seconds integer
)
RETURNS TABLE(outcome text, turn_token uuid, lease_until timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_clerk text;
  v_token uuid;
  v_until timestamptz;
  v_lease integer := coalesce(p_lease_seconds, 240);
BEGIN
  IF v_lease < 30 OR v_lease > 600 OR coalesce(trim(p_message_sid), '') = '' THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Deletion lock before any job row lock. Purge takes the exclusive lock first.
  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid);

  IF NOT FOUND THEN
    outcome := 'missing';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    outcome := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;

  -- One same-member lock before any job row lock. Two claims must not lock
  -- different jobs and then wait for each other. Purge still takes the
  -- deletion lock above before either side touches a row.
  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid)
  FOR UPDATE;

  IF NOT FOUND THEN
    outcome := 'missing';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM public.sms_inbound_coach_jobs AS other
    WHERE other.clerk_user_id = v_job.clerk_user_id
      AND other.message_sid <> v_job.message_sid
      AND other.sent_at IS NULL
      AND other.outbound_message_sid IS NULL
      AND other.status IN ('processing', 'generating_reply', 'reply_ready', 'sending')
      AND (
        (other.member_turn_lease_until IS NOT NULL AND other.member_turn_lease_until > now())
        OR (
          other.member_turn_lease_until IS NULL
          AND other.updated_at > now() - interval '15 minutes'
        )
      )
  ) THEN
    outcome := 'member_busy';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL
     OR v_job.status IN ('sending', 'provider_uncertain', 'sent') THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.status IN ('processing', 'generating_reply')
     AND v_job.member_turn_lease_until IS NOT NULL
     AND v_job.member_turn_lease_until > now() THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.status NOT IN ('pending', 'failed', 'reply_ready', 'processing', 'generating_reply') THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  v_token := pg_catalog.gen_random_uuid();
  v_until := now() + make_interval(secs => v_lease);

  UPDATE public.sms_inbound_coach_jobs
  SET status = 'processing',
      member_turn_token = v_token,
      member_turn_lease_until = v_until,
      updated_at = now()
  WHERE message_sid = v_job.message_sid
    AND status = v_job.status
    AND sent_at IS NULL
    AND outbound_message_sid IS NULL
    AND status NOT IN ('sending', 'provider_uncertain', 'sent');

  IF NOT FOUND THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  outcome := 'claimed';
  turn_token := v_token;
  lease_until := v_until;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_claim_inbound_member_turn(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_claim_inbound_member_turn(text, integer)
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

-- Renews the lease only while this token still owns an unexpired turn.
-- An expired worker gets false and the token is not restored.
CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn(
  p_message_sid text,
  p_turn_token uuid,
  p_renew_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text;
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_renew integer := coalesce(p_renew_seconds, 240);
BEGIN
  IF p_turn_token IS NULL OR coalesce(trim(p_message_sid), '') = '' THEN
    RETURN false;
  END IF;
  IF v_renew < 30 OR v_renew > 600 THEN
    v_renew := 240;
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid);
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN false;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid)
  FOR UPDATE;
  IF NOT FOUND
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= now()
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL
     OR v_job.status IN ('sending', 'provider_uncertain', 'sent') THEN
    RETURN false;
  END IF;

  UPDATE public.sms_inbound_coach_jobs
  SET member_turn_lease_until = now() + make_interval(secs => v_renew),
      updated_at = now()
  WHERE message_sid = v_job.message_sid
    AND member_turn_token = p_turn_token
    AND member_turn_lease_until > now();
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_hold_inbound_member_turn(text, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_hold_inbound_member_turn(text, uuid, integer)
  TO service_role;

-- A stale token cannot update the job after the lease expires.
-- Takeover writes a new token only after expiry, and never during a provider attempt.
-- Recording provider acceptance, or an uncertain outcome, stays allowed.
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

REVOKE ALL ON FUNCTION public.v2_inbound_job_owner_guard()
  FROM PUBLIC, anon, authenticated, readonly_user;
GRANT EXECUTE ON FUNCTION public.v2_inbound_job_owner_guard()
  TO service_role;

DROP TRIGGER IF EXISTS sms_inbound_coach_jobs_owner_guard ON public.sms_inbound_coach_jobs;
CREATE TRIGGER sms_inbound_coach_jobs_owner_guard
  BEFORE UPDATE ON public.sms_inbound_coach_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.v2_inbound_job_owner_guard();

CREATE OR REPLACE FUNCTION public.v2_apply_coach_relationship_memory_for_turn(
  p_clerk_user_id text,
  p_adds jsonb,
  p_updates jsonb,
  p_deletes jsonb,
  p_turn_message_sid text,
  p_turn_token uuid
)
RETURNS TABLE (
  result text,
  item_count integer,
  total_chars integer,
  add_count integer,
  update_count integer,
  delete_count integer
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF p_turn_token IS NULL
     OR NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240) THEN
    result := 'turn_lost';
    item_count := 0;
    total_chars := 0;
    add_count := 0;
    update_count := 0;
    delete_count := 0;
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT *
  FROM public.v2_apply_coach_relationship_memory_mutations(
    p_clerk_user_id,
    p_adds,
    p_updates,
    p_deletes
  );
END;
$$;

REVOKE ALL ON FUNCTION public.v2_apply_coach_relationship_memory_for_turn(text, jsonb, jsonb, jsonb, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_coach_relationship_memory_for_turn(text, jsonb, jsonb, jsonb, text, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_insert_durable_user_evidence_for_turn(
  p_clerk_user_id text,
  p_occurred_at timestamptz,
  p_source_message_sid text,
  p_exact_user_evidence text,
  p_turn_message_sid text,
  p_turn_token uuid
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF p_turn_token IS NULL
     OR NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240) THEN
    RETURN 'turn_lost';
  END IF;
  INSERT INTO public.v2_durable_user_evidence (
    clerk_user_id,
    occurred_at,
    source_message_sid,
    exact_user_evidence,
    status
  ) VALUES (
    trim(p_clerk_user_id),
    p_occurred_at,
    trim(p_source_message_sid),
    p_exact_user_evidence,
    'active'
  );
  RETURN 'inserted';
EXCEPTION
  WHEN unique_violation THEN
    RETURN 'existing';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_insert_durable_user_evidence_for_turn(text, timestamptz, text, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_insert_durable_user_evidence_for_turn(text, timestamptz, text, text, text, uuid)
  TO service_role;

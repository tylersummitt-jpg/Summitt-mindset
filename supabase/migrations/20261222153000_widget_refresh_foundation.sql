-- Draft only. Do not apply from the app and do not run against production
-- until a human reviews it.
--
-- Shared widget refresh foundation:
--   widget_installations
--   widget_change_observations
--   widget_detector_state
--   widget_provider_cooldowns
-- plus service-role RPCs for registration, detection, claims, outcomes,
-- unused-claim release, provider-wide cooldowns, and deletion cleanup.
--
-- widget_provider_cooldowns is required because provider-wide cooldown
-- cannot live on per-installation rows, detector cursor state, or
-- observation deduplication without changing those contracts.
--
-- Does not replace existing functions, triggers, writers, or deletion
-- orchestration. Does not create the two Goal Win updated_at indexes.
-- Those indexes are a separate nontransactional concurrent build.
--
-- Apply this file as one transaction. In the Supabase SQL editor:
--   BEGIN;
--   -- this file
--   COMMIT;
-- A failure before COMMIT leaves the previous catalog unchanged.
-- After a successful apply, reload the API schema:
--   NOTIFY pgrst, 'reload schema';

BEGIN;

DO $widget_refresh_foundation_precheck$
BEGIN
  IF to_regclass('public.widget_installations') IS NOT NULL THEN
    RAISE EXCEPTION 'public.widget_installations already exists';
  END IF;
  IF to_regclass('public.widget_change_observations') IS NOT NULL THEN
    RAISE EXCEPTION 'public.widget_change_observations already exists';
  END IF;
  IF to_regclass('public.widget_detector_state') IS NOT NULL THEN
    RAISE EXCEPTION 'public.widget_detector_state already exists';
  END IF;
  IF to_regclass('public.widget_provider_cooldowns') IS NOT NULL THEN
    RAISE EXCEPTION 'public.widget_provider_cooldowns already exists';
  END IF;
  IF to_regclass('public.v2_win') IS NULL THEN
    RAISE EXCEPTION 'required table public.v2_win is missing';
  END IF;
  IF to_regclass('public.v2_commitment') IS NULL THEN
    RAISE EXCEPTION 'required table public.v2_commitment is missing';
  END IF;
  IF to_regclass('public.account_deletion_requests') IS NULL THEN
    RAISE EXCEPTION 'required table public.account_deletion_requests is missing';
  END IF;
  IF to_regprocedure('public.sms_account_deletion_member_blocked(text)') IS NULL THEN
    RAISE EXCEPTION 'required function public.sms_account_deletion_member_blocked is missing';
  END IF;
  IF to_regprocedure('public.widget_register_installation(text,text,text,text,text,text,text,bigint,text,text,boolean)') IS NOT NULL THEN
    RAISE EXCEPTION 'public.widget_register_installation already exists';
  END IF;
END
$widget_refresh_foundation_precheck$;

CREATE TABLE public.widget_installations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NULL,
  clerk_session_id text NULL,
  platform text NOT NULL,
  provider_namespace text NOT NULL,
  installation_id text NOT NULL,
  ownership_proof_hash text NOT NULL,
  auth_generation text NULL,
  registration_revision bigint NOT NULL,
  provider_token text NULL,
  token_generation bigint NOT NULL DEFAULT 0,
  widget_kind text NULL,
  required_version bigint NOT NULL DEFAULT 0,
  claimed_version bigint NOT NULL DEFAULT 0,
  accepted_version bigint NOT NULL DEFAULT 0,
  exhausted_version bigint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  claim_owner text NULL,
  claim_epoch bigint NOT NULL DEFAULT 0,
  claim_until timestamptz NULL,
  last_provider_outcome text NULL,
  attempt_started_at timestamptz NULL,
  last_registered_at timestamptz NULL,
  revoked_at timestamptz NULL,
  revoke_reason text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT widget_installations_platform_chk
    CHECK (platform IN ('ios', 'android')),
  CONSTRAINT widget_installations_namespace_chk
    CHECK (
      (platform = 'ios' AND provider_namespace IN ('production', 'sandbox'))
      OR (platform = 'android' AND provider_namespace = 'production')
    ),
  CONSTRAINT widget_installations_revision_chk
    CHECK (registration_revision >= 1),
  CONSTRAINT widget_installations_proof_hash_chk
    CHECK (ownership_proof_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT widget_installations_versions_chk
    CHECK (
      required_version >= 0
      AND claimed_version >= 0
      AND accepted_version >= 0
      AND exhausted_version >= 0
      AND token_generation >= 0
      AND attempt_count >= 0
      AND claim_epoch >= 0
    ),
  CONSTRAINT widget_installations_bound_chk
    CHECK (
      (
        revoked_at IS NULL
        AND clerk_user_id IS NOT NULL
        AND clerk_user_id <> ''
        AND clerk_session_id IS NOT NULL
        AND clerk_session_id <> ''
        AND auth_generation IS NOT NULL
        AND auth_generation <> ''
      )
      OR revoked_at IS NOT NULL
    ),
  CONSTRAINT widget_installations_unbound_chk
    CHECK (
      clerk_user_id IS NOT NULL
      OR (
        clerk_session_id IS NULL
        AND auth_generation IS NULL
        AND provider_token IS NULL
        AND widget_kind IS NULL
        AND claim_owner IS NULL
        AND claim_until IS NULL
        AND next_attempt_at IS NULL
        AND revoked_at IS NOT NULL
      )
    )
);

CREATE UNIQUE INDEX widget_installations_platform_installation
  ON public.widget_installations (platform, installation_id);

CREATE UNIQUE INDEX widget_installations_active_provider_token
  ON public.widget_installations (platform, provider_namespace, provider_token)
  WHERE revoked_at IS NULL
    AND provider_token IS NOT NULL;

CREATE INDEX widget_installations_member_binding
  ON public.widget_installations (clerk_user_id, id)
  WHERE clerk_user_id IS NOT NULL;

CREATE INDEX widget_installations_due_refresh
  ON public.widget_installations (next_attempt_at, id)
  WHERE revoked_at IS NULL
    AND clerk_user_id IS NOT NULL
    AND provider_token IS NOT NULL
    AND required_version > accepted_version
    AND required_version > exhausted_version;

CREATE TABLE public.widget_change_observations (
  source text NOT NULL,
  row_id uuid NOT NULL,
  version_ts timestamptz NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, row_id, version_ts),
  CONSTRAINT widget_change_observations_source_chk
    CHECK (source IN ('v2_win', 'v2_commitment'))
);

CREATE TABLE public.widget_detector_state (
  source text PRIMARY KEY,
  checkpoint_ts timestamptz NOT NULL,
  scan_open boolean NOT NULL DEFAULT false,
  scan_lower_ts timestamptz NULL,
  scan_upper_ts timestamptz NULL,
  cursor_ts timestamptz NULL,
  cursor_id uuid NULL,
  lease_owner text NULL,
  lease_epoch bigint NOT NULL DEFAULT 0,
  lease_until timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT widget_detector_state_source_chk
    CHECK (source IN ('v2_win', 'v2_commitment')),
  CONSTRAINT widget_detector_state_lease_epoch_chk
    CHECK (lease_epoch >= 0)
);

COMMENT ON TABLE public.widget_installations IS
  'Per-installation widget registration and coalesced refresh requirement. Service-role only.';
COMMENT ON TABLE public.widget_change_observations IS
  'Bounded overlap deduplication for detector source-row versions. Not a permanent event ledger.';
COMMENT ON TABLE public.widget_detector_state IS
  'Fenced detector continuation for the two ordinary change sources.';

CREATE TABLE public.widget_provider_cooldowns (
  namespace text PRIMARY KEY,
  cooldown_until timestamptz NULL,
  reason text NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT widget_provider_cooldowns_namespace_chk
    CHECK (namespace IN ('apns_production', 'apns_sandbox', 'fcm')),
  CONSTRAINT widget_provider_cooldowns_reason_chk
    CHECK (
      reason IS NULL
      OR reason IN (
        'temporary_failure',
        'rate_limited',
        'configuration_failure',
        'quota'
      )
    )
);

COMMENT ON TABLE public.widget_provider_cooldowns IS
  'Durable provider-wide cooldown isolated by APNs production, APNs sandbox, and FCM.';

ALTER TABLE public.widget_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_change_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_detector_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_provider_cooldowns ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.widget_installations FROM PUBLIC;
REVOKE ALL ON TABLE public.widget_installations FROM anon;
REVOKE ALL ON TABLE public.widget_installations FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.widget_installations TO service_role;

REVOKE ALL ON TABLE public.widget_change_observations FROM PUBLIC;
REVOKE ALL ON TABLE public.widget_change_observations FROM anon;
REVOKE ALL ON TABLE public.widget_change_observations FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.widget_change_observations TO service_role;

REVOKE ALL ON TABLE public.widget_detector_state FROM PUBLIC;
REVOKE ALL ON TABLE public.widget_detector_state FROM anon;
REVOKE ALL ON TABLE public.widget_detector_state FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.widget_detector_state TO service_role;

REVOKE ALL ON TABLE public.widget_provider_cooldowns FROM PUBLIC;
REVOKE ALL ON TABLE public.widget_provider_cooldowns FROM anon;
REVOKE ALL ON TABLE public.widget_provider_cooldowns FROM authenticated;
GRANT SELECT, UPDATE ON TABLE public.widget_provider_cooldowns TO service_role;

DO $widget_refresh_foundation_readonly$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'readonly_user') THEN
    REVOKE ALL ON TABLE public.widget_installations FROM readonly_user;
    REVOKE ALL ON TABLE public.widget_change_observations FROM readonly_user;
    REVOKE ALL ON TABLE public.widget_detector_state FROM readonly_user;
    REVOKE ALL ON TABLE public.widget_provider_cooldowns FROM readonly_user;
  END IF;
END
$widget_refresh_foundation_readonly$;

INSERT INTO public.widget_detector_state (source, checkpoint_ts)
VALUES
  ('v2_win', clock_timestamp()),
  ('v2_commitment', clock_timestamp());

INSERT INTO public.widget_provider_cooldowns (namespace)
VALUES
  ('apns_production'),
  ('apns_sandbox'),
  ('fcm');

CREATE FUNCTION public.widget_refresh_backoff(p_attempt_count integer)
RETURNS interval
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $widget_refresh_backoff$
  SELECT LEAST(
    interval '30 minutes',
    interval '1 minute' * power(2, GREATEST(coalesce(p_attempt_count, 1) - 1, 0))
  );
$widget_refresh_backoff$;

CREATE FUNCTION public.widget_register_installation(
  p_clerk_user_id text,
  p_clerk_session_id text,
  p_platform text,
  p_installation_id text,
  p_ownership_proof_hash text,
  p_auth_generation text,
  p_provider_token text,
  p_expected_revision bigint,
  p_widget_kind text,
  p_provider_namespace text,
  p_reassert boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_register_installation$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_session text := trim(coalesce(p_clerk_session_id, ''));
  v_platform text := trim(coalesce(p_platform, ''));
  v_installation text := trim(coalesce(p_installation_id, ''));
  v_hash text := lower(trim(coalesce(p_ownership_proof_hash, '')));
  v_generation text := lower(trim(coalesce(p_auth_generation, '')));
  v_token text := nullif(trim(coalesce(p_provider_token, '')), '');
  v_kind text := nullif(trim(coalesce(p_widget_kind, '')), '');
  v_namespace text := trim(coalesce(p_provider_namespace, ''));
  v_reassert boolean := coalesce(p_reassert, false);
  v_row public.widget_installations%ROWTYPE;
  v_constraint text;
  v_inserted boolean := false;
  v_rebind boolean := false;
  v_token_changed boolean := false;
BEGIN
  IF v_clerk = ''
     OR v_session = ''
     OR v_platform NOT IN ('ios', 'android')
     OR v_installation = ''
     OR v_hash !~ '^[0-9a-f]{64}$'
     OR v_generation !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_expected_revision IS NULL
     OR p_expected_revision < 0
     OR NOT (
       (v_platform = 'ios' AND v_namespace IN ('production', 'sandbox'))
       OR (v_platform = 'android' AND v_namespace = 'production')
     )
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  IF public.sms_account_deletion_member_blocked(v_clerk) IS DISTINCT FROM false THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_deletion_blocked');
  END IF;

  SELECT *
  INTO v_row
  FROM public.widget_installations
  WHERE platform = v_platform
    AND installation_id = v_installation
  FOR UPDATE;

  IF NOT FOUND THEN
    IF p_expected_revision IS DISTINCT FROM 0 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'stale_revision');
    END IF;

    BEGIN
      INSERT INTO public.widget_installations (
        clerk_user_id,
        clerk_session_id,
        platform,
        provider_namespace,
        installation_id,
        ownership_proof_hash,
        auth_generation,
        registration_revision,
        provider_token,
        token_generation,
        widget_kind,
        required_version,
        next_attempt_at,
        last_registered_at
      ) VALUES (
        v_clerk,
        v_session,
        v_platform,
        v_namespace,
        v_installation,
        v_hash,
        v_generation,
        1,
        v_token,
        CASE WHEN v_token IS NULL THEN 0 ELSE 1 END,
        v_kind,
        CASE WHEN v_token IS NULL THEN 0 ELSE 1 END,
        CASE WHEN v_token IS NULL THEN NULL ELSE clock_timestamp() END,
        clock_timestamp()
      )
      RETURNING * INTO v_row;
      v_inserted := true;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        SELECT *
        INTO v_row
        FROM public.widget_installations
        WHERE platform = v_platform
          AND installation_id = v_installation
        FOR UPDATE;
        IF NOT FOUND THEN
          IF v_constraint = 'widget_installations_active_provider_token' THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'token_conflict');
          END IF;
          RETURN jsonb_build_object('ok', false, 'reason', 'unavailable');
        END IF;
    END;

    IF v_inserted THEN
      RETURN jsonb_build_object(
        'ok', true,
        'registrationRevision', v_row.registration_revision,
        'tokenGeneration', v_row.token_generation,
        'idempotent', false
      );
    END IF;
  END IF;

  IF v_row.ownership_proof_hash IS DISTINCT FROM v_hash THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_proof');
  END IF;

  IF v_reassert AND (
       v_platform IS DISTINCT FROM 'android'
       OR v_namespace IS DISTINCT FROM 'production'
       OR v_kind IS DISTINCT FROM 'SummittMindsetWidget'
       OR p_expected_revision < 1
       OR v_token IS NULL
     )
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  IF v_row.registration_revision = p_expected_revision + 1
     AND v_row.revoked_at IS NULL
     AND v_row.clerk_user_id = v_clerk
     AND v_row.clerk_session_id = v_session
     AND v_row.auth_generation = v_generation
     AND v_row.provider_token IS NOT DISTINCT FROM v_token
     AND v_row.widget_kind IS NOT DISTINCT FROM v_kind
     AND v_row.provider_namespace = v_namespace
  THEN
    RETURN jsonb_build_object(
      'ok', true,
      'registrationRevision', v_row.registration_revision,
      'tokenGeneration', v_row.token_generation,
      'idempotent', true
    );
  END IF;

  IF p_expected_revision = 0 AND v_row.registration_revision = 1 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'stale_revision',
      'registrationRevision', v_row.registration_revision
    );
  END IF;

  IF v_row.registration_revision IS DISTINCT FROM p_expected_revision THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'stale_revision',
      'registrationRevision', v_row.registration_revision
    );
  END IF;

  IF v_reassert THEN
    IF v_row.revoked_at IS NOT NULL
       OR v_row.clerk_user_id IS DISTINCT FROM v_clerk
       OR v_row.clerk_session_id IS DISTINCT FROM v_session
       OR v_row.auth_generation IS DISTINCT FROM v_generation
       OR v_row.provider_token IS DISTINCT FROM v_token
       OR v_row.widget_kind IS DISTINCT FROM v_kind
       OR v_row.provider_namespace IS DISTINCT FROM v_namespace
    THEN
      RETURN jsonb_build_object(
        'ok', false,
        'reason', 'stale_revision',
        'registrationRevision', v_row.registration_revision
      );
    END IF;

    UPDATE public.widget_installations
    SET registration_revision = v_row.registration_revision + 1,
        claim_owner = NULL,
        claim_until = NULL,
        claim_epoch = v_row.claim_epoch + 1,
        attempt_started_at = NULL,
        last_registered_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE id = v_row.id
      AND registration_revision = p_expected_revision
      AND revoked_at IS NULL
    RETURNING * INTO v_row;

    IF v_row.id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'stale_revision');
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'registrationRevision', v_row.registration_revision,
      'tokenGeneration', v_row.token_generation,
      'idempotent', false
    );
  END IF;

  IF v_row.revoked_at IS NULL
     AND v_row.clerk_user_id = v_clerk
     AND v_row.clerk_session_id = v_session
     AND v_row.auth_generation = v_generation
     AND v_row.provider_token IS NOT DISTINCT FROM v_token
     AND v_row.widget_kind IS NOT DISTINCT FROM v_kind
     AND v_row.provider_namespace = v_namespace
  THEN
    RETURN jsonb_build_object(
      'ok', true,
      'registrationRevision', v_row.registration_revision,
      'tokenGeneration', v_row.token_generation,
      'idempotent', true
    );
  END IF;

  v_rebind := v_row.clerk_user_id IS DISTINCT FROM v_clerk;
  v_token_changed := v_row.provider_token IS DISTINCT FROM v_token
    OR v_row.revoked_at IS NOT NULL;

  BEGIN
    UPDATE public.widget_installations
    SET clerk_user_id = v_clerk,
        clerk_session_id = v_session,
        ownership_proof_hash = v_hash,
        auth_generation = v_generation,
        provider_namespace = v_namespace,
        provider_token = v_token,
        widget_kind = v_kind,
        registration_revision = v_row.registration_revision + 1,
        token_generation = CASE
          WHEN v_token_changed OR v_rebind THEN v_row.token_generation + 1
          ELSE v_row.token_generation
        END,
        required_version = CASE
          WHEN v_rebind THEN 1
          WHEN v_token_changed AND v_token IS NOT NULL THEN v_row.required_version + 1
          ELSE v_row.required_version
        END,
        claimed_version = CASE WHEN v_rebind THEN 0 ELSE v_row.claimed_version END,
        accepted_version = CASE WHEN v_rebind THEN 0 ELSE v_row.accepted_version END,
        exhausted_version = CASE WHEN v_rebind THEN 0 ELSE v_row.exhausted_version END,
        attempt_count = CASE
          WHEN v_rebind OR v_token_changed THEN 0
          ELSE v_row.attempt_count
        END,
        next_attempt_at = CASE
          WHEN v_token IS NULL THEN NULL
          WHEN v_rebind OR v_token_changed THEN clock_timestamp()
          WHEN v_row.next_attempt_at IS NULL THEN clock_timestamp()
          ELSE v_row.next_attempt_at
        END,
        claim_owner = NULL,
        claim_until = NULL,
        claim_epoch = v_row.claim_epoch + 1,
        attempt_started_at = NULL,
        last_registered_at = clock_timestamp(),
        revoked_at = NULL,
        revoke_reason = NULL,
        updated_at = clock_timestamp()
    WHERE id = v_row.id
      AND registration_revision = p_expected_revision
    RETURNING * INTO v_row;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'token_conflict');
  END;

  IF v_row.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_revision');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'registrationRevision', v_row.registration_revision,
    'tokenGeneration', v_row.token_generation,
    'idempotent', false
  );
END;
$widget_register_installation$;

CREATE FUNCTION public.widget_discover_installation_revision(
  p_platform text,
  p_installation_id text,
  p_ownership_proof_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $widget_discover_installation_revision$
DECLARE
  v_platform text := trim(coalesce(p_platform, ''));
  v_installation text := trim(coalesce(p_installation_id, ''));
  v_hash text := lower(trim(coalesce(p_ownership_proof_hash, '')));
  v_row public.widget_installations%ROWTYPE;
BEGIN
  IF v_platform NOT IN ('ios', 'android')
     OR v_installation = ''
     OR v_hash !~ '^[0-9a-f]{64}$'
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  SELECT *
  INTO v_row
  FROM public.widget_installations
  WHERE platform = v_platform
    AND installation_id = v_installation;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'registered', false,
      'providerBound', false,
      'registrationRevision', 0
    );
  END IF;

  IF v_row.ownership_proof_hash IS DISTINCT FROM v_hash THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_proof');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'registered', v_row.revoked_at IS NULL,
    'providerBound', v_row.revoked_at IS NULL AND v_row.provider_token IS NOT NULL,
    'registrationRevision', v_row.registration_revision
  );
END;
$widget_discover_installation_revision$;

CREATE FUNCTION public.widget_unregister_installation(
  p_clerk_user_id text,
  p_clerk_session_id text,
  p_platform text,
  p_installation_id text,
  p_ownership_proof_hash text,
  p_auth_generation text,
  p_expected_revision bigint
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_unregister_installation$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_session text := trim(coalesce(p_clerk_session_id, ''));
  v_platform text := trim(coalesce(p_platform, ''));
  v_installation text := trim(coalesce(p_installation_id, ''));
  v_hash text := lower(trim(coalesce(p_ownership_proof_hash, '')));
  v_generation text := lower(trim(coalesce(p_auth_generation, '')));
  v_row public.widget_installations%ROWTYPE;
BEGIN
  IF v_clerk = ''
     OR v_session = ''
     OR v_platform NOT IN ('ios', 'android')
     OR v_installation = ''
     OR v_hash !~ '^[0-9a-f]{64}$'
     OR v_generation !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR p_expected_revision IS NULL
     OR p_expected_revision < 1
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  SELECT *
  INTO v_row
  FROM public.widget_installations
  WHERE platform = v_platform
    AND installation_id = v_installation
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF v_row.ownership_proof_hash IS DISTINCT FROM v_hash THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_proof');
  END IF;

  IF v_row.revoked_at IS NOT NULL
     AND v_row.revoke_reason = 'unregister'
     AND v_row.registration_revision = p_expected_revision + 1
     AND v_row.clerk_user_id = v_clerk
     AND v_row.clerk_session_id = v_session
     AND v_row.auth_generation = v_generation
     AND v_row.provider_token IS NULL
  THEN
    RETURN jsonb_build_object(
      'ok', true,
      'registrationRevision', v_row.registration_revision,
      'idempotent', true
    );
  END IF;

  IF v_row.registration_revision IS DISTINCT FROM p_expected_revision
     OR v_row.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_row.clerk_session_id IS DISTINCT FROM v_session
     OR v_row.auth_generation IS DISTINCT FROM v_generation
     OR v_row.revoked_at IS NOT NULL
  THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'stale_revision',
      'registrationRevision', v_row.registration_revision
    );
  END IF;

  UPDATE public.widget_installations
  SET provider_token = NULL,
      token_generation = v_row.token_generation + 1,
      registration_revision = v_row.registration_revision + 1,
      required_version = v_row.accepted_version,
      claimed_version = v_row.accepted_version,
      exhausted_version = v_row.accepted_version,
      next_attempt_at = NULL,
      attempt_count = 0,
      claim_owner = NULL,
      claim_until = NULL,
      claim_epoch = v_row.claim_epoch + 1,
      attempt_started_at = NULL,
      revoked_at = clock_timestamp(),
      revoke_reason = 'unregister',
      updated_at = clock_timestamp()
  WHERE id = v_row.id
    AND registration_revision = p_expected_revision
  RETURNING * INTO v_row;

  IF v_row.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_revision');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'registrationRevision', v_row.registration_revision,
    'idempotent', false
  );
END;
$widget_unregister_installation$;

CREATE FUNCTION public.widget_detector_acquire(
  p_source text,
  p_lease_owner text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_detector_acquire$
DECLARE
  v_source text := trim(coalesce(p_source, ''));
  v_owner text := trim(coalesce(p_lease_owner, ''));
  v_row public.widget_detector_state%ROWTYPE;
BEGIN
  IF v_source NOT IN ('v2_win', 'v2_commitment')
     OR v_owner = ''
     OR char_length(v_owner) > 128
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  UPDATE public.widget_detector_state
  SET lease_owner = v_owner,
      lease_epoch = lease_epoch + 1,
      lease_until = clock_timestamp() + interval '90 seconds',
      updated_at = clock_timestamp()
  WHERE source = v_source
    AND (lease_until IS NULL OR lease_until <= clock_timestamp())
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'lease_held');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'source', v_row.source,
    'leaseEpoch', v_row.lease_epoch,
    'scanOpen', v_row.scan_open
  );
END;
$widget_detector_acquire$;

CREATE FUNCTION public.widget_detector_release(
  p_source text,
  p_lease_owner text,
  p_lease_epoch bigint
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_detector_release$
DECLARE
  v_source text := trim(coalesce(p_source, ''));
  v_owner text := trim(coalesce(p_lease_owner, ''));
  v_updated integer;
BEGIN
  IF v_source NOT IN ('v2_win', 'v2_commitment')
     OR v_owner = ''
     OR p_lease_epoch IS NULL
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  UPDATE public.widget_detector_state
  SET lease_owner = NULL,
      lease_until = NULL,
      updated_at = clock_timestamp()
  WHERE source = v_source
    AND lease_owner = v_owner
    AND lease_epoch = p_lease_epoch;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'fenced');
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$widget_detector_release$;

CREATE FUNCTION public.widget_detector_process_page(
  p_source text,
  p_lease_owner text,
  p_lease_epoch bigint
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_detector_process_page$
DECLARE
  v_source text := trim(coalesce(p_source, ''));
  v_owner text := trim(coalesce(p_lease_owner, ''));
  v_state public.widget_detector_state%ROWTYPE;
  v_now timestamptz;
  v_page_count integer := 0;
  v_new_count integer := 0;
  v_last_ts timestamptz;
  v_last_id uuid;
  v_members text[];
  v_page_ids uuid[];
  v_page_members text[];
  v_page_versions timestamptz[];
  v_pruned integer := 0;
BEGIN
  IF v_source NOT IN ('v2_win', 'v2_commitment')
     OR v_owner = ''
     OR p_lease_epoch IS NULL
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  SELECT *
  INTO v_state
  FROM public.widget_detector_state
  WHERE source = v_source
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'widget_detector_missing_source';
  END IF;

  v_now := clock_timestamp();
  IF v_state.lease_owner IS DISTINCT FROM v_owner
     OR v_state.lease_epoch IS DISTINCT FROM p_lease_epoch
     OR v_state.lease_until IS NULL
     OR v_state.lease_until <= v_now
  THEN
    RAISE EXCEPTION 'widget_detector_fenced';
  END IF;

  IF NOT v_state.scan_open THEN
    UPDATE public.widget_detector_state
    SET scan_open = true,
        scan_lower_ts = checkpoint_ts - interval '15 minutes',
        scan_upper_ts = v_now,
        cursor_ts = NULL,
        cursor_id = NULL,
        updated_at = v_now
    WHERE source = v_source
      AND lease_owner = v_owner
      AND lease_epoch = p_lease_epoch
    RETURNING * INTO v_state;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'widget_detector_fenced';
    END IF;
  END IF;

  IF v_source = 'v2_win' THEN
    IF v_state.cursor_ts IS NULL OR v_state.cursor_id IS NULL THEN
      SELECT coalesce(array_agg(page.row_id ORDER BY page.version_ts, page.row_id), ARRAY[]::uuid[]),
             coalesce(array_agg(page.clerk_user_id ORDER BY page.version_ts, page.row_id), ARRAY[]::text[]),
             coalesce(array_agg(page.version_ts ORDER BY page.version_ts, page.row_id), ARRAY[]::timestamptz[])
      INTO v_page_ids, v_page_members, v_page_versions
      FROM (
        SELECT w.id AS row_id, w.clerk_user_id, w.updated_at AS version_ts
        FROM public.v2_win AS w
        WHERE w.updated_at >= v_state.scan_lower_ts
          AND w.updated_at <= v_state.scan_upper_ts
        ORDER BY w.updated_at, w.id
        LIMIT 200
      ) AS page;
    ELSE
      SELECT coalesce(array_agg(page.row_id ORDER BY page.version_ts, page.row_id), ARRAY[]::uuid[]),
             coalesce(array_agg(page.clerk_user_id ORDER BY page.version_ts, page.row_id), ARRAY[]::text[]),
             coalesce(array_agg(page.version_ts ORDER BY page.version_ts, page.row_id), ARRAY[]::timestamptz[])
      INTO v_page_ids, v_page_members, v_page_versions
      FROM (
        SELECT w.id AS row_id, w.clerk_user_id, w.updated_at AS version_ts
        FROM public.v2_win AS w
        WHERE (w.updated_at, w.id) > (v_state.cursor_ts, v_state.cursor_id)
          AND w.updated_at <= v_state.scan_upper_ts
        ORDER BY w.updated_at, w.id
        LIMIT 200
      ) AS page;
    END IF;
  ELSE
    IF v_state.cursor_ts IS NULL OR v_state.cursor_id IS NULL THEN
      SELECT coalesce(array_agg(page.row_id ORDER BY page.version_ts, page.row_id), ARRAY[]::uuid[]),
             coalesce(array_agg(page.clerk_user_id ORDER BY page.version_ts, page.row_id), ARRAY[]::text[]),
             coalesce(array_agg(page.version_ts ORDER BY page.version_ts, page.row_id), ARRAY[]::timestamptz[])
      INTO v_page_ids, v_page_members, v_page_versions
      FROM (
        SELECT c.id AS row_id, c.clerk_user_id, c.updated_at AS version_ts
        FROM public.v2_commitment AS c
        WHERE c.updated_at >= v_state.scan_lower_ts
          AND c.updated_at <= v_state.scan_upper_ts
        ORDER BY c.updated_at, c.id
        LIMIT 200
      ) AS page;
    ELSE
      SELECT coalesce(array_agg(page.row_id ORDER BY page.version_ts, page.row_id), ARRAY[]::uuid[]),
             coalesce(array_agg(page.clerk_user_id ORDER BY page.version_ts, page.row_id), ARRAY[]::text[]),
             coalesce(array_agg(page.version_ts ORDER BY page.version_ts, page.row_id), ARRAY[]::timestamptz[])
      INTO v_page_ids, v_page_members, v_page_versions
      FROM (
        SELECT c.id AS row_id, c.clerk_user_id, c.updated_at AS version_ts
        FROM public.v2_commitment AS c
        WHERE (c.updated_at, c.id) > (v_state.cursor_ts, v_state.cursor_id)
          AND c.updated_at <= v_state.scan_upper_ts
        ORDER BY c.updated_at, c.id
        LIMIT 200
      ) AS page;
    END IF;
  END IF;

  v_page_count := coalesce(array_length(v_page_ids, 1), 0);
  IF v_page_count > 0 THEN
    v_last_id := v_page_ids[v_page_count];
    v_last_ts := v_page_versions[v_page_count];
  END IF;

  IF v_page_count = 0 THEN
    UPDATE public.widget_detector_state
    SET checkpoint_ts = v_state.scan_upper_ts,
        scan_open = false,
        scan_lower_ts = NULL,
        scan_upper_ts = NULL,
        cursor_ts = NULL,
        cursor_id = NULL,
        updated_at = clock_timestamp()
    WHERE source = v_source
      AND lease_owner = v_owner
      AND lease_epoch = p_lease_epoch
      AND scan_open
      AND scan_upper_ts = v_state.scan_upper_ts;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'widget_detector_fenced';
    END IF;

    DELETE FROM public.widget_change_observations AS o
    WHERE o.ctid IN (
      SELECT i.ctid
      FROM public.widget_change_observations AS i
      WHERE i.source = v_source
        AND i.version_ts < v_state.scan_upper_ts - interval '15 minutes'
      ORDER BY i.version_ts, i.row_id
      LIMIT 500
    );
    GET DIAGNOSTICS v_pruned = ROW_COUNT;

    RETURN jsonb_build_object(
      'ok', true,
      'scanComplete', true,
      'pageCount', 0,
      'newObservations', 0,
      'pruned', v_pruned
    );
  END IF;

  WITH page AS (
    SELECT v_page_ids[idx] AS row_id,
           v_page_members[idx] AS clerk_user_id,
           v_page_versions[idx] AS version_ts
    FROM generate_subscripts(v_page_ids, 1) AS idx
  ),
  inserted AS (
    INSERT INTO public.widget_change_observations (source, row_id, version_ts)
    SELECT v_source, page.row_id, page.version_ts
    FROM page
    ON CONFLICT (source, row_id, version_ts) DO NOTHING
    RETURNING row_id, version_ts
  )
  SELECT count(*)::integer,
         coalesce(array_agg(DISTINCT page.clerk_user_id), ARRAY[]::text[])
  INTO v_new_count, v_members
  FROM inserted
  JOIN page
    ON page.row_id = inserted.row_id
   AND page.version_ts = inserted.version_ts;

  IF v_new_count > 0 THEN
    PERFORM 1
    FROM public.widget_installations AS inst
    WHERE inst.revoked_at IS NULL
      AND inst.clerk_user_id = ANY (v_members)
    ORDER BY inst.id
    FOR UPDATE;

    UPDATE public.widget_installations AS inst
    SET required_version = inst.required_version + 1,
        next_attempt_at = CASE
          WHEN inst.provider_token IS NULL THEN inst.next_attempt_at
          WHEN inst.next_attempt_at IS NULL THEN clock_timestamp()
          WHEN inst.required_version <= inst.accepted_version THEN clock_timestamp()
          ELSE inst.next_attempt_at
        END,
        updated_at = clock_timestamp()
    WHERE inst.revoked_at IS NULL
      AND inst.clerk_user_id = ANY (v_members);
  END IF;

  UPDATE public.widget_detector_state
  SET cursor_ts = v_last_ts,
      cursor_id = v_last_id,
      updated_at = clock_timestamp()
  WHERE source = v_source
    AND lease_owner = v_owner
    AND lease_epoch = p_lease_epoch
    AND scan_open;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'widget_detector_fenced';
  END IF;

  IF v_page_count < 200 THEN
    UPDATE public.widget_detector_state
    SET checkpoint_ts = scan_upper_ts,
        scan_open = false,
        scan_lower_ts = NULL,
        scan_upper_ts = NULL,
        cursor_ts = NULL,
        cursor_id = NULL,
        updated_at = clock_timestamp()
    WHERE source = v_source
      AND lease_owner = v_owner
      AND lease_epoch = p_lease_epoch
      AND scan_open
      AND scan_upper_ts = v_state.scan_upper_ts;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'widget_detector_fenced';
    END IF;

    DELETE FROM public.widget_change_observations AS o
    WHERE o.ctid IN (
      SELECT i.ctid
      FROM public.widget_change_observations AS i
      WHERE i.source = v_source
        AND i.version_ts < v_state.scan_upper_ts - interval '15 minutes'
      ORDER BY i.version_ts, i.row_id
      LIMIT 500
    );
    GET DIAGNOSTICS v_pruned = ROW_COUNT;

    RETURN jsonb_build_object(
      'ok', true,
      'scanComplete', true,
      'pageCount', v_page_count,
      'newObservations', v_new_count,
      'pruned', v_pruned
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'scanComplete', false,
    'pageCount', v_page_count,
    'newObservations', v_new_count,
    'pruned', 0
  );
END;
$widget_detector_process_page$;

CREATE FUNCTION public.widget_provider_cooldown_namespace(
  p_platform text,
  p_provider_namespace text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $widget_provider_cooldown_namespace$
  SELECT CASE
    WHEN p_platform = 'ios' AND p_provider_namespace = 'production' THEN 'apns_production'
    WHEN p_platform = 'ios' AND p_provider_namespace = 'sandbox' THEN 'apns_sandbox'
    WHEN p_platform = 'android' AND p_provider_namespace = 'production' THEN 'fcm'
    ELSE NULL
  END;
$widget_provider_cooldown_namespace$;

CREATE FUNCTION public.widget_provider_cooldown_active(p_namespace text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $widget_provider_cooldown_active$
  SELECT EXISTS (
    SELECT 1
    FROM public.widget_provider_cooldowns
    WHERE namespace = p_namespace
      AND cooldown_until IS NOT NULL
      AND cooldown_until > clock_timestamp()
  );
$widget_provider_cooldown_active$;

CREATE FUNCTION public.widget_set_provider_cooldown(
  p_namespace text,
  p_cooldown_until timestamptz,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_set_provider_cooldown$
DECLARE
  v_namespace text := trim(coalesce(p_namespace, ''));
  v_reason text := trim(coalesce(p_reason, ''));
  v_row public.widget_provider_cooldowns%ROWTYPE;
BEGIN
  IF v_namespace NOT IN ('apns_production', 'apns_sandbox', 'fcm')
     OR p_cooldown_until IS NULL
     OR v_reason NOT IN ('temporary_failure', 'rate_limited', 'configuration_failure', 'quota')
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  UPDATE public.widget_provider_cooldowns
  SET cooldown_until = CASE
        WHEN cooldown_until IS NULL OR cooldown_until < p_cooldown_until THEN p_cooldown_until
        ELSE cooldown_until
      END,
      reason = CASE
        WHEN cooldown_until IS NULL OR cooldown_until < p_cooldown_until THEN v_reason
        ELSE reason
      END,
      updated_at = clock_timestamp()
  WHERE namespace = v_namespace
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'unavailable');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'namespace', v_row.namespace,
    'cooldownUntil', v_row.cooldown_until,
    'reason', v_row.reason
  );
END;
$widget_set_provider_cooldown$;

CREATE FUNCTION public.widget_get_provider_cooldowns()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $widget_get_provider_cooldowns$
  SELECT jsonb_build_object(
    'ok', true,
    'cooldowns', coalesce(
      jsonb_agg(
        jsonb_build_object(
          'namespace', namespace,
          'cooldownUntil', cooldown_until,
          'reason', reason,
          'active', cooldown_until IS NOT NULL AND cooldown_until > clock_timestamp()
        )
        ORDER BY namespace
      ),
      '[]'::jsonb
    )
  )
  FROM public.widget_provider_cooldowns;
$widget_get_provider_cooldowns$;

CREATE FUNCTION public.widget_claim_refresh_batch(
  p_claim_owner text,
  p_limit integer DEFAULT 50,
  p_platform text DEFAULT NULL,
  p_provider_namespace text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_claim_refresh_batch$
DECLARE
  v_owner text := trim(coalesce(p_claim_owner, ''));
  v_limit integer := LEAST(GREATEST(coalesce(p_limit, 50), 1), 50);
  v_platform text := nullif(trim(coalesce(p_platform, '')), '');
  v_namespace text := nullif(trim(coalesce(p_provider_namespace, '')), '');
  v_now timestamptz;
  v_row public.widget_installations%ROWTYPE;
  v_claimed jsonb := '[]'::jsonb;
  v_handled integer := 0;
BEGIN
  IF v_owner = '' OR char_length(v_owner) > 128 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  IF v_platform IS NOT NULL AND v_platform NOT IN ('ios', 'android') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  IF v_namespace IS NOT NULL AND v_namespace NOT IN ('production', 'sandbox') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  v_now := clock_timestamp();

  FOR v_row IN
    SELECT inst.*
    FROM public.widget_installations AS inst
    WHERE inst.revoked_at IS NULL
      AND inst.clerk_user_id IS NOT NULL
      AND inst.provider_token IS NOT NULL
      AND inst.required_version > inst.accepted_version
      AND inst.required_version > inst.exhausted_version
      AND public.sms_account_deletion_member_blocked(inst.clerk_user_id) IS FALSE
      AND (v_platform IS NULL OR inst.platform = v_platform)
      AND (v_namespace IS NULL OR inst.provider_namespace = v_namespace)
      AND NOT public.widget_provider_cooldown_active(
        public.widget_provider_cooldown_namespace(inst.platform, inst.provider_namespace)
      )
      AND (
        (
          inst.claim_until IS NOT NULL
          AND inst.claim_until <= v_now
        )
        OR (
          (inst.claim_until IS NULL OR inst.claim_until <= v_now)
          AND inst.next_attempt_at IS NOT NULL
          AND inst.next_attempt_at <= v_now
        )
      )
    ORDER BY inst.next_attempt_at NULLS FIRST, inst.id
    LIMIT v_limit
    FOR UPDATE OF inst SKIP LOCKED
  LOOP
    v_handled := v_handled + 1;

    IF v_row.claim_until IS NOT NULL AND v_row.claim_until <= v_now THEN
      IF v_row.attempt_started_at IS NULL THEN
        UPDATE public.widget_installations
        SET claim_owner = NULL,
            claim_until = NULL,
            claim_epoch = claim_epoch + 1,
            attempt_started_at = NULL,
            last_provider_outcome = 'unused_expired',
            updated_at = clock_timestamp()
        WHERE id = v_row.id;
      ELSIF v_row.attempt_count >= 6 THEN
        UPDATE public.widget_installations
        SET exhausted_version = v_row.claimed_version,
            claim_owner = NULL,
            claim_until = NULL,
            claim_epoch = claim_epoch + 1,
            attempt_started_at = NULL,
            next_attempt_at = clock_timestamp() + public.widget_refresh_backoff(v_row.attempt_count),
            last_provider_outcome = 'expired_exhausted',
            updated_at = clock_timestamp()
        WHERE id = v_row.id;
      ELSE
        UPDATE public.widget_installations
        SET claim_owner = NULL,
            claim_until = NULL,
            claim_epoch = claim_epoch + 1,
            attempt_started_at = NULL,
            next_attempt_at = clock_timestamp() + public.widget_refresh_backoff(v_row.attempt_count),
            last_provider_outcome = 'expired_unknown',
            updated_at = clock_timestamp()
        WHERE id = v_row.id;
      END IF;
      CONTINUE;
    END IF;

    IF v_row.claimed_version = v_row.required_version
       AND v_row.attempt_count >= 6
    THEN
      UPDATE public.widget_installations
      SET exhausted_version = v_row.required_version,
          next_attempt_at = clock_timestamp() + public.widget_refresh_backoff(v_row.attempt_count),
          last_provider_outcome = 'exhausted',
          updated_at = clock_timestamp()
      WHERE id = v_row.id;
      CONTINUE;
    END IF;

    UPDATE public.widget_installations
    SET claimed_version = required_version,
        claim_owner = v_owner,
        claim_epoch = claim_epoch + 1,
        claim_until = clock_timestamp() + interval '90 seconds',
        attempt_count = CASE
          WHEN claimed_version IS DISTINCT FROM required_version THEN 0
          ELSE attempt_count
        END,
        attempt_started_at = NULL,
        last_provider_outcome = last_provider_outcome,
        updated_at = clock_timestamp()
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    v_claimed := v_claimed || jsonb_build_array(
      jsonb_build_object(
        'id', v_row.id,
        'platform', v_row.platform,
        'providerNamespace', v_row.provider_namespace,
        'providerToken', v_row.provider_token,
        'registrationRevision', v_row.registration_revision,
        'tokenGeneration', v_row.token_generation,
        'claimedVersion', v_row.claimed_version,
        'claimEpoch', v_row.claim_epoch,
        'attemptCount', v_row.attempt_count,
        'lastRegisteredAt', v_row.last_registered_at
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'claims', v_claimed,
    'handled', v_handled
  );
END;
$widget_claim_refresh_batch$;

CREATE FUNCTION public.widget_begin_provider_attempt(
  p_installation_row_id uuid,
  p_claim_owner text,
  p_claim_epoch bigint,
  p_registration_revision bigint,
  p_token_generation bigint,
  p_claimed_version bigint
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_begin_provider_attempt$
DECLARE
  v_owner text := trim(coalesce(p_claim_owner, ''));
  v_row public.widget_installations%ROWTYPE;
BEGIN
  IF p_installation_row_id IS NULL
     OR v_owner = ''
     OR p_claim_epoch IS NULL
     OR p_registration_revision IS NULL
     OR p_token_generation IS NULL
     OR p_claimed_version IS NULL
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  SELECT *
  INTO v_row
  FROM public.widget_installations
  WHERE id = p_installation_row_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF v_row.claim_owner IS DISTINCT FROM v_owner
     OR v_row.claim_epoch IS DISTINCT FROM p_claim_epoch
     OR v_row.registration_revision IS DISTINCT FROM p_registration_revision
     OR v_row.token_generation IS DISTINCT FROM p_token_generation
     OR v_row.claimed_version IS DISTINCT FROM p_claimed_version
     OR v_row.revoked_at IS NOT NULL
     OR v_row.clerk_user_id IS NULL
     OR v_row.provider_token IS NULL
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_claim');
  END IF;

  IF v_row.claim_until IS NULL OR v_row.claim_until <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'expired_claim');
  END IF;

  IF public.sms_account_deletion_member_blocked(v_row.clerk_user_id) IS DISTINCT FROM false THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_deletion_blocked');
  END IF;

  IF public.widget_provider_cooldown_active(
       public.widget_provider_cooldown_namespace(v_row.platform, v_row.provider_namespace)
     )
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'cooling');
  END IF;

  IF v_row.attempt_started_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_started');
  END IF;

  UPDATE public.widget_installations
  SET attempt_count = CASE
        WHEN attempt_count <= 0 THEN 1
        ELSE attempt_count + 1
      END,
      attempt_started_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'ok', true,
    'attemptCount', v_row.attempt_count,
    'alreadyStarted', false
  );
END;
$widget_begin_provider_attempt$;

CREATE FUNCTION public.widget_release_unused_claim(
  p_installation_row_id uuid,
  p_claim_owner text,
  p_claim_epoch bigint,
  p_registration_revision bigint,
  p_token_generation bigint,
  p_claimed_version bigint,
  p_known_unsubmitted boolean DEFAULT false,
  p_defer_retry boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_release_unused_claim$
DECLARE
  v_owner text := trim(coalesce(p_claim_owner, ''));
  v_row public.widget_installations%ROWTYPE;
BEGIN
  IF p_installation_row_id IS NULL
     OR v_owner = ''
     OR p_claim_epoch IS NULL
     OR p_registration_revision IS NULL
     OR p_token_generation IS NULL
     OR p_claimed_version IS NULL
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  SELECT *
  INTO v_row
  FROM public.widget_installations
  WHERE id = p_installation_row_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF v_row.claim_owner IS DISTINCT FROM v_owner
     OR v_row.claim_epoch IS DISTINCT FROM p_claim_epoch
     OR v_row.registration_revision IS DISTINCT FROM p_registration_revision
     OR v_row.token_generation IS DISTINCT FROM p_token_generation
     OR v_row.claimed_version IS DISTINCT FROM p_claimed_version
     OR v_row.revoked_at IS NOT NULL
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_claim');
  END IF;

  IF v_row.claim_until IS NULL OR v_row.claim_until <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'expired_claim');
  END IF;

  IF v_row.attempt_started_at IS NOT NULL AND coalesce(p_known_unsubmitted, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'attempt_started');
  END IF;

  UPDATE public.widget_installations
  SET claim_owner = NULL,
      claim_until = NULL,
      claim_epoch = claim_epoch + 1,
      attempt_count = CASE
        WHEN v_row.attempt_started_at IS NOT NULL THEN GREATEST(attempt_count - 1, 0)
        ELSE attempt_count
      END,
      attempt_started_at = NULL,
      next_attempt_at = CASE
        WHEN coalesce(p_defer_retry, false) THEN
          clock_timestamp() + public.widget_refresh_backoff(GREATEST(v_row.attempt_count, 1))
        ELSE next_attempt_at
      END,
      last_provider_outcome = coalesce(last_provider_outcome, 'unused_claim'),
      updated_at = clock_timestamp()
  WHERE id = v_row.id;

  RETURN jsonb_build_object('ok', true, 'applied', 'unused_claim');
END;
$widget_release_unused_claim$;

CREATE FUNCTION public.widget_apply_provider_outcome(
  p_installation_row_id uuid,
  p_claim_owner text,
  p_claim_epoch bigint,
  p_registration_revision bigint,
  p_token_generation bigint,
  p_claimed_version bigint,
  p_outcome text,
  p_classification text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_apply_provider_outcome$
DECLARE
  v_owner text := trim(coalesce(p_claim_owner, ''));
  v_outcome text := trim(coalesce(p_outcome, ''));
  v_classification text := nullif(trim(coalesce(p_classification, '')), '');
  v_row public.widget_installations%ROWTYPE;
BEGIN
  IF p_installation_row_id IS NULL
     OR v_owner = ''
     OR p_claim_epoch IS NULL
     OR p_registration_revision IS NULL
     OR p_token_generation IS NULL
     OR p_claimed_version IS NULL
     OR v_outcome NOT IN ('accepted', 'retryable_failure', 'invalid_token', 'unknown')
     OR (
       v_classification IS NOT NULL
       AND v_classification NOT IN (
         'accepted',
         'invalid_token',
         'retryable_failure',
         'rate_limited',
         'configuration_failure',
         'payload_failure',
         'unknown',
         'no_attempt'
       )
     )
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
  END IF;

  SELECT *
  INTO v_row
  FROM public.widget_installations
  WHERE id = p_installation_row_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF v_row.claim_owner IS DISTINCT FROM v_owner
     OR v_row.claim_epoch IS DISTINCT FROM p_claim_epoch
     OR v_row.registration_revision IS DISTINCT FROM p_registration_revision
     OR v_row.token_generation IS DISTINCT FROM p_token_generation
     OR v_row.claimed_version IS DISTINCT FROM p_claimed_version
     OR v_row.revoked_at IS NOT NULL
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale_claim');
  END IF;

  IF v_row.attempt_started_at IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_started');
  END IF;

  IF v_row.claim_until IS NULL OR v_row.claim_until <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'expired_claim');
  END IF;

  IF v_outcome = 'accepted' THEN
    UPDATE public.widget_installations
    SET accepted_version = GREATEST(accepted_version, p_claimed_version),
        claim_owner = NULL,
        claim_until = NULL,
        next_attempt_at = CASE
          WHEN required_version > p_claimed_version THEN clock_timestamp()
          ELSE next_attempt_at
        END,
        last_provider_outcome = coalesce(v_classification, 'accepted'),
        attempt_started_at = NULL,
        updated_at = clock_timestamp()
    WHERE id = v_row.id;
    RETURN jsonb_build_object('ok', true, 'applied', 'accepted');
  END IF;

  IF v_outcome = 'invalid_token' THEN
    UPDATE public.widget_installations
    SET provider_token = NULL,
        token_generation = token_generation + 1,
        registration_revision = registration_revision + 1,
        claim_owner = NULL,
        claim_until = NULL,
        claim_epoch = claim_epoch + 1,
        next_attempt_at = NULL,
        last_provider_outcome = coalesce(v_classification, 'invalid_token'),
        attempt_started_at = NULL,
        updated_at = clock_timestamp()
    WHERE id = v_row.id
      AND token_generation = p_token_generation
      AND registration_revision = p_registration_revision;
    RETURN jsonb_build_object('ok', true, 'applied', 'invalid_token');
  END IF;

  IF v_row.attempt_count >= 6 THEN
    UPDATE public.widget_installations
    SET exhausted_version = p_claimed_version,
        claim_owner = NULL,
        claim_until = NULL,
        next_attempt_at = clock_timestamp() + public.widget_refresh_backoff(v_row.attempt_count),
        last_provider_outcome = coalesce(v_classification, v_outcome),
        attempt_started_at = NULL,
        updated_at = clock_timestamp()
    WHERE id = v_row.id;
    RETURN jsonb_build_object('ok', true, 'applied', 'exhausted');
  END IF;

  UPDATE public.widget_installations
  SET claim_owner = NULL,
      claim_until = NULL,
      next_attempt_at = clock_timestamp() + public.widget_refresh_backoff(v_row.attempt_count),
      last_provider_outcome = coalesce(v_classification, v_outcome),
      attempt_started_at = NULL,
      updated_at = clock_timestamp()
  WHERE id = v_row.id;

  RETURN jsonb_build_object('ok', true, 'applied', v_outcome);
END;
$widget_apply_provider_outcome$;

CREATE FUNCTION public.widget_reconcile_deleted_installations(
  p_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $widget_reconcile_deleted_installations$
DECLARE
  v_limit integer := LEAST(GREATEST(coalesce(p_limit, 50), 1), 50);
  v_row public.widget_installations%ROWTYPE;
  v_removed integer := 0;
BEGIN
  FOR v_row IN
    SELECT inst.*
    FROM public.widget_installations AS inst
    WHERE inst.clerk_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public.account_deletion_requests AS d
        WHERE d.clerk_user_id = inst.clerk_user_id
      )
    ORDER BY inst.id
    LIMIT v_limit
    FOR UPDATE OF inst SKIP LOCKED
  LOOP
    IF v_row.clerk_user_id IS NULL
       OR NOT EXISTS (
         SELECT 1
         FROM public.account_deletion_requests AS d
         WHERE d.clerk_user_id = v_row.clerk_user_id
       )
    THEN
      CONTINUE;
    END IF;

    UPDATE public.widget_installations
    SET clerk_user_id = NULL,
        clerk_session_id = NULL,
        auth_generation = NULL,
        provider_token = NULL,
        widget_kind = NULL,
        token_generation = token_generation + 1,
        registration_revision = registration_revision + 1,
        required_version = 0,
        claimed_version = 0,
        accepted_version = 0,
        exhausted_version = 0,
        next_attempt_at = NULL,
        attempt_count = 0,
        claim_owner = NULL,
        claim_until = NULL,
        claim_epoch = claim_epoch + 1,
        attempt_started_at = NULL,
        last_registered_at = NULL,
        last_provider_outcome = NULL,
        revoked_at = coalesce(revoked_at, clock_timestamp()),
        revoke_reason = 'account_deletion',
        updated_at = clock_timestamp()
    WHERE id = v_row.id
      AND clerk_user_id = v_row.clerk_user_id
      AND EXISTS (
        SELECT 1
        FROM public.account_deletion_requests AS d
        WHERE d.clerk_user_id = widget_installations.clerk_user_id
      );

    IF FOUND THEN
      v_removed := v_removed + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'removed', v_removed
  );
END;
$widget_reconcile_deleted_installations$;

REVOKE ALL ON FUNCTION public.widget_refresh_backoff(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_refresh_backoff(integer) FROM anon;
REVOKE ALL ON FUNCTION public.widget_refresh_backoff(integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_refresh_backoff(integer) TO service_role;

REVOKE ALL ON FUNCTION public.widget_register_installation(text,text,text,text,text,text,text,bigint,text,text,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_register_installation(text,text,text,text,text,text,text,bigint,text,text,boolean) FROM anon;
REVOKE ALL ON FUNCTION public.widget_register_installation(text,text,text,text,text,text,text,bigint,text,text,boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_register_installation(text,text,text,text,text,text,text,bigint,text,text,boolean) TO service_role;

REVOKE ALL ON FUNCTION public.widget_discover_installation_revision(text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_discover_installation_revision(text,text,text) FROM anon;
REVOKE ALL ON FUNCTION public.widget_discover_installation_revision(text,text,text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_discover_installation_revision(text,text,text) TO service_role;

REVOKE ALL ON FUNCTION public.widget_unregister_installation(text,text,text,text,text,text,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_unregister_installation(text,text,text,text,text,text,bigint) FROM anon;
REVOKE ALL ON FUNCTION public.widget_unregister_installation(text,text,text,text,text,text,bigint) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_unregister_installation(text,text,text,text,text,text,bigint) TO service_role;

REVOKE ALL ON FUNCTION public.widget_detector_acquire(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_detector_acquire(text,text) FROM anon;
REVOKE ALL ON FUNCTION public.widget_detector_acquire(text,text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_detector_acquire(text,text) TO service_role;

REVOKE ALL ON FUNCTION public.widget_detector_release(text,text,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_detector_release(text,text,bigint) FROM anon;
REVOKE ALL ON FUNCTION public.widget_detector_release(text,text,bigint) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_detector_release(text,text,bigint) TO service_role;

REVOKE ALL ON FUNCTION public.widget_detector_process_page(text,text,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_detector_process_page(text,text,bigint) FROM anon;
REVOKE ALL ON FUNCTION public.widget_detector_process_page(text,text,bigint) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_detector_process_page(text,text,bigint) TO service_role;

REVOKE ALL ON FUNCTION public.widget_provider_cooldown_namespace(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_provider_cooldown_namespace(text,text) FROM anon;
REVOKE ALL ON FUNCTION public.widget_provider_cooldown_namespace(text,text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_provider_cooldown_namespace(text,text) TO service_role;

REVOKE ALL ON FUNCTION public.widget_provider_cooldown_active(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_provider_cooldown_active(text) FROM anon;
REVOKE ALL ON FUNCTION public.widget_provider_cooldown_active(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_provider_cooldown_active(text) TO service_role;

REVOKE ALL ON FUNCTION public.widget_set_provider_cooldown(text,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_set_provider_cooldown(text,timestamptz,text) FROM anon;
REVOKE ALL ON FUNCTION public.widget_set_provider_cooldown(text,timestamptz,text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_set_provider_cooldown(text,timestamptz,text) TO service_role;

REVOKE ALL ON FUNCTION public.widget_get_provider_cooldowns() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_get_provider_cooldowns() FROM anon;
REVOKE ALL ON FUNCTION public.widget_get_provider_cooldowns() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_get_provider_cooldowns() TO service_role;

REVOKE ALL ON FUNCTION public.widget_claim_refresh_batch(text,integer,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_claim_refresh_batch(text,integer,text,text) FROM anon;
REVOKE ALL ON FUNCTION public.widget_claim_refresh_batch(text,integer,text,text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_claim_refresh_batch(text,integer,text,text) TO service_role;

REVOKE ALL ON FUNCTION public.widget_begin_provider_attempt(uuid,text,bigint,bigint,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_begin_provider_attempt(uuid,text,bigint,bigint,bigint,bigint) FROM anon;
REVOKE ALL ON FUNCTION public.widget_begin_provider_attempt(uuid,text,bigint,bigint,bigint,bigint) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_begin_provider_attempt(uuid,text,bigint,bigint,bigint,bigint) TO service_role;

REVOKE ALL ON FUNCTION public.widget_release_unused_claim(uuid,text,bigint,bigint,bigint,bigint,boolean,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_release_unused_claim(uuid,text,bigint,bigint,bigint,bigint,boolean,boolean) FROM anon;
REVOKE ALL ON FUNCTION public.widget_release_unused_claim(uuid,text,bigint,bigint,bigint,bigint,boolean,boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_release_unused_claim(uuid,text,bigint,bigint,bigint,bigint,boolean,boolean) TO service_role;

REVOKE ALL ON FUNCTION public.widget_apply_provider_outcome(uuid,text,bigint,bigint,bigint,bigint,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_apply_provider_outcome(uuid,text,bigint,bigint,bigint,bigint,text,text) FROM anon;
REVOKE ALL ON FUNCTION public.widget_apply_provider_outcome(uuid,text,bigint,bigint,bigint,bigint,text,text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_apply_provider_outcome(uuid,text,bigint,bigint,bigint,bigint,text,text) TO service_role;

REVOKE ALL ON FUNCTION public.widget_reconcile_deleted_installations(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.widget_reconcile_deleted_installations(integer) FROM anon;
REVOKE ALL ON FUNCTION public.widget_reconcile_deleted_installations(integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.widget_reconcile_deleted_installations(integer) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

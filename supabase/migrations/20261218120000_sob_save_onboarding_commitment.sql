-- Atomic onboarding goal save for My Current Goal.
-- Creates or updates one never-activated onboarding proposal in place.
-- Does not delete a proposal, event, intake, coherence row, or any other record.
-- Adds one nullable review_binding column on v2_commitment_intake. Default NULL.
-- No backfill. Does not grant PUBLIC, anon, or authenticated execution.
-- Coherence scores are computed by the server before this call.
-- Approval is a timestamp plus sob-review-v1 binding of the locked reviewed facts.
-- Declare the private Finish Setup receipt before any writer reads it.
-- Its write grants and acceptance functions remain in 20261218140000.

CREATE TABLE public.sob_onboarding_finish_acceptance (
  clerk_user_id text PRIMARY KEY,
  operation_id uuid NOT NULL,
  operation_version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz NULL,
  identity_version_id uuid NOT NULL,
  identity_updated_at timestamptz NOT NULL,
  commitment_id uuid NOT NULL,
  review_acknowledged_at timestamptz NOT NULL,
  review_binding text NOT NULL,
  phone_e164 text NULL,
  accepted_sms_eligible_after timestamptz NOT NULL,
  timezone text NOT NULL,
  sms_time_preference text NOT NULL,
  sms_disclosure_accepted boolean NOT NULL,
  disclosure_shown_at timestamptz NOT NULL,
  last_recovery_outcome text NULL,
  last_recovery_at timestamptz NULL,
  CONSTRAINT sob_finish_acceptance_profile_fk
    FOREIGN KEY (clerk_user_id) REFERENCES public.user_profiles (clerk_user_id)
    ON DELETE CASCADE,
  CONSTRAINT sob_onboarding_finish_acceptance_operation_id_key UNIQUE (operation_id),
  CONSTRAINT sob_onboarding_finish_acceptance_clerk_nonblank_chk CHECK (
    clerk_user_id = btrim(clerk_user_id) AND length(clerk_user_id) > 0
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_operation_version_chk CHECK (
    operation_version = btrim(operation_version) AND length(operation_version) > 0
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_review_binding_chk CHECK (
    review_binding ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_timezone_chk CHECK (
    timezone = btrim(timezone) AND length(timezone) > 0
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_preference_chk CHECK (
    sms_time_preference = btrim(sms_time_preference) AND length(sms_time_preference) > 0
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_consent_chk CHECK (
    sms_disclosure_accepted IS TRUE
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_verified_after_chk CHECK (
    verified_at IS NULL OR verified_at >= accepted_at
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_phone_chk CHECK (
    (
      verified_at IS NULL
      AND phone_e164 IS NOT NULL
      AND phone_e164 ~ '^\+[0-9]{11,15}$'
    )
    OR (
      verified_at IS NOT NULL
      AND (
        phone_e164 IS NULL
        OR phone_e164 ~ '^\+[0-9]{11,15}$'
      )
    )
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_recovery_pair_chk CHECK (
    (last_recovery_outcome IS NULL AND last_recovery_at IS NULL)
    OR (
      last_recovery_outcome IS NOT NULL
      AND last_recovery_at IS NOT NULL
      AND last_recovery_outcome = btrim(last_recovery_outcome)
      AND length(last_recovery_outcome) BETWEEN 1 AND 64
    )
  ),
  CONSTRAINT sob_onboarding_finish_acceptance_recovery_after_chk CHECK (
    last_recovery_at IS NULL OR last_recovery_at >= accepted_at
  )
);

COMMENT ON TABLE public.sob_onboarding_finish_acceptance IS
  'Private first-setup acceptance. One row per member. verified_at stays NULL until a later finalization. A missing row is unconfirmed and does not reopen completed members. No SMS authority.';

COMMENT ON COLUMN public.sob_onboarding_finish_acceptance.operation_id IS
  'Unique trusted operation identifier. operation_version is the contract version and is not unique.';

COMMENT ON COLUMN public.sob_onboarding_finish_acceptance.phone_e164 IS
  'Required while pending so an authorized repair can recover the accepted phone. A later finalization may clear this extra copy.';

COMMENT ON COLUMN public.sob_onboarding_finish_acceptance.last_recovery_outcome IS
  'Operational recovery information only. Never membership, consent, enrollment, goal, or delivery authority.';

COMMENT ON COLUMN public.sob_onboarding_finish_acceptance.last_recovery_at IS
  'Operational recovery timestamp only. Never membership, consent, enrollment, goal, or delivery authority.';

ALTER TABLE public.sob_onboarding_finish_acceptance ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.sob_onboarding_finish_acceptance FROM PUBLIC;
REVOKE ALL ON TABLE public.sob_onboarding_finish_acceptance FROM anon;
REVOKE ALL ON TABLE public.sob_onboarding_finish_acceptance FROM authenticated;
REVOKE ALL ON TABLE public.sob_onboarding_finish_acceptance FROM readonly_user;
REVOKE ALL ON TABLE public.sob_onboarding_finish_acceptance FROM service_role;
GRANT SELECT ON TABLE public.sob_onboarding_finish_acceptance TO service_role;

ALTER TABLE public.v2_commitment_intake
  ADD COLUMN IF NOT EXISTS review_binding text NULL;

COMMENT ON COLUMN public.v2_commitment_intake.review_binding IS
  'Nullable sob-review-v1 digest of the member-bound facts approved with review_acknowledged_at. NULL means approval is unproven. No backfill.';

CREATE OR REPLACE FUNCTION public.sob_onboarding_review_binding(
  p_clerk_user_id text,
  p_identity_version_id uuid,
  p_identity_anchor text,
  p_commitment_id uuid,
  p_title text,
  p_behavior_statement text,
  p_selected_area_id text,
  p_selected_template_id text,
  p_intake_origin text,
  p_use_mine_anyway boolean
)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $sob_onboarding_review_binding$
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''), v_ws);
  v_anchor text := btrim(regexp_replace(coalesce(p_identity_anchor, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_title text := btrim(regexp_replace(coalesce(p_title, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_behavior text := btrim(regexp_replace(coalesce(p_behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_area text := btrim(coalesce(p_selected_area_id, ''), v_ws);
  v_template text := coalesce(nullif(btrim(coalesce(p_selected_template_id, ''), v_ws), ''), '');
  v_origin text := btrim(coalesce(p_intake_origin, ''), v_ws);
  v_canonical text;
BEGIN
  IF v_clerk = ''
     OR p_identity_version_id IS NULL
     OR p_commitment_id IS NULL
     OR v_anchor = ''
     OR v_title = ''
     OR v_behavior = ''
     OR v_area = ''
     OR v_origin = ''
     OR p_use_mine_anyway IS NULL THEN
    RETURN NULL;
  END IF;

  v_canonical :=
    'sob-review-v1' || E'\n' ||
    'clerk_user_id=' || v_clerk || E'\n' ||
    'identity_version_id=' || lower(p_identity_version_id::text) || E'\n' ||
    'identity_anchor=' || v_anchor || E'\n' ||
    'commitment_id=' || lower(p_commitment_id::text) || E'\n' ||
    'title=' || v_title || E'\n' ||
    'behavior=' || v_behavior || E'\n' ||
    'area=' || v_area || E'\n' ||
    'template=' || v_template || E'\n' ||
    'origin=' || v_origin || E'\n' ||
    'use_mine_anyway=' || CASE WHEN p_use_mine_anyway THEN 'true' ELSE 'false' END;

  RETURN encode(extensions.digest(convert_to(v_canonical, 'UTF8'), 'sha256'), 'hex');
END;
$sob_onboarding_review_binding$;

COMMENT ON FUNCTION public.sob_onboarding_review_binding(
  text, uuid, text, uuid, text, text, text, text, text, boolean
) IS
  'Deterministic sob-review-v1 SHA-256 digest of normalized member-bound reviewed facts. Returns NULL when a required fact is missing. Does not store narratives.';

REVOKE ALL ON FUNCTION public.sob_onboarding_review_binding(
  text, uuid, text, uuid, text, text, text, text, text, boolean
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sob_onboarding_review_binding(
  text, uuid, text, uuid, text, text, text, text, text, boolean
) FROM anon;
REVOKE ALL ON FUNCTION public.sob_onboarding_review_binding(
  text, uuid, text, uuid, text, text, text, text, text, boolean
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sob_onboarding_review_binding(
  text, uuid, text, uuid, text, text, text, text, text, boolean
) TO service_role;

CREATE FUNCTION public.sob_save_onboarding_commitment(
  p_clerk_user_id text,
  p_start_kind text,
  p_expected_commitment_id uuid,
  p_expected_title text,
  p_expected_behavior_statement text,
  p_expected_selected_area_id text,
  p_expected_selected_template_id text,
  p_expected_intake_origin text,
  p_expected_use_mine_anyway boolean,
  p_expected_identity_version_id uuid,
  p_expected_identity_anchor text,
  p_expected_identity_updated_at timestamptz,
  p_expected_approval_state text,
  p_expected_review_acknowledged_at timestamptz,
  p_expected_review_binding text,
  p_expected_intake_missing boolean,
  p_expected_coherence_missing boolean,
  p_title text,
  p_behavior_statement text,
  p_selected_area_id text,
  p_selected_template_id text,
  p_intake_origin text,
  p_use_mine_anyway boolean,
  p_identity_version_id uuid,
  p_identity_anchor text,
  p_checkability_score smallint,
  p_coherence_status text,
  p_sms_suitability text,
  p_direct_connection_likely boolean,
  p_supporting_connection_likely boolean,
  p_confidence smallint,
  p_bridge_question_asked text,
  p_user_response text,
  p_bridge_question_omitted boolean,
  p_user_response_omitted boolean,
  p_coach_pat_note_generated boolean,
  p_coach_pat_note_text text
)
RETURNS TABLE (
  result text,
  commitment_id uuid,
  replayed boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $sob_save_onboarding_commitment$
#variable_conflict use_column
DECLARE
  v_ws CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''), v_ws);
  v_lock text;
  v_profile public.user_profiles%ROWTYPE;
  v_identity public.user_identity_version%ROWTYPE;
  v_commitment public.v2_commitment%ROWTYPE;
  v_intake public.v2_commitment_intake%ROWTYPE;
  v_coherence public.goal_coherence_log%ROWTYPE;
  v_now timestamptz := now();
  v_rows integer;
  v_proposed_count integer;
  v_active_count integer;
  v_event_count integer;
  v_created_count integer;
  v_new_id uuid;
  v_title text := btrim(regexp_replace(coalesce(p_title, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_behavior text := btrim(regexp_replace(coalesce(p_behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_area text := btrim(coalesce(p_selected_area_id, ''), v_ws);
  v_template text := nullif(btrim(coalesce(p_selected_template_id, ''), v_ws), '');
  v_origin text := btrim(coalesce(p_intake_origin, ''), v_ws);
  v_expected_title text := btrim(regexp_replace(coalesce(p_expected_title, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_behavior text := btrim(regexp_replace(coalesce(p_expected_behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_area text := btrim(coalesce(p_expected_selected_area_id, ''), v_ws);
  v_expected_template text := nullif(btrim(coalesce(p_expected_selected_template_id, ''), v_ws), '');
  v_expected_origin text := btrim(coalesce(p_expected_intake_origin, ''), v_ws);
  v_expected_anchor text := btrim(regexp_replace(coalesce(p_expected_identity_anchor, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_expected_binding text := nullif(btrim(coalesce(p_expected_review_binding, ''), v_ws), '');
  v_identity_anchor text := btrim(regexp_replace(coalesce(p_identity_anchor, ''), '[' || v_ws || ']+', ' ', 'g'));
  v_locked_anchor text;
  v_intake_found boolean := false;
  v_coherence_found boolean := false;
  v_current_matches_requested boolean := false;
  v_current_matches_expected boolean := false;
  v_approval_matches_expected boolean := false;
  v_approval_valid boolean := false;
  v_binding text;
  v_goal_changed boolean := false;
  v_bridge text;
  v_response text;
  v_old_identity_ok boolean := false;
BEGIN
  IF v_clerk = '' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF p_start_kind IS DISTINCT FROM 'empty'
     AND p_start_kind IS DISTINCT FROM 'existing'
     AND p_start_kind IS DISTINCT FROM 'repair' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF p_expected_identity_version_id IS NULL
     OR v_expected_anchor = ''
     OR p_expected_identity_updated_at IS NULL
     OR p_identity_version_id IS NULL
     OR v_identity_anchor = ''
     OR p_bridge_question_omitted IS NULL
     OR p_user_response_omitted IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF p_start_kind = 'empty' THEN
    IF p_expected_commitment_id IS NOT NULL
       OR p_expected_approval_state IS DISTINCT FROM 'absent'
       OR p_expected_review_acknowledged_at IS NOT NULL
       OR v_expected_binding IS NOT NULL THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
      RETURN;
    END IF;
  ELSIF p_start_kind = 'existing' THEN
    IF p_expected_commitment_id IS NULL
       OR v_expected_title = ''
       OR v_expected_behavior = ''
       OR v_expected_area = ''
       OR v_expected_origin NOT IN ('user_written', 'generated', 'template', 'recommended')
       OR p_expected_use_mine_anyway IS NULL
       OR p_expected_approval_state IS NULL
       OR p_expected_approval_state NOT IN ('null', 'present') THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
      RETURN;
    END IF;
    IF p_expected_approval_state = 'null'
       AND p_expected_review_acknowledged_at IS NOT NULL THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
      RETURN;
    END IF;
    IF p_expected_approval_state = 'present'
       AND p_expected_review_acknowledged_at IS NULL THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
      RETURN;
    END IF;
  ELSE
    IF p_expected_commitment_id IS NULL
       OR v_expected_title = ''
       OR v_expected_behavior = ''
       OR p_expected_intake_missing IS NULL
       OR p_expected_coherence_missing IS NULL
       OR (p_expected_intake_missing IS NOT TRUE AND p_expected_coherence_missing IS NOT TRUE)
       OR p_expected_approval_state IS NULL
       OR p_expected_approval_state NOT IN ('absent', 'null', 'present') THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
      RETURN;
    END IF;
    IF p_expected_intake_missing IS TRUE
       AND p_expected_approval_state IS DISTINCT FROM 'absent' THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
      RETURN;
    END IF;
    IF p_expected_intake_missing IS NOT TRUE THEN
      IF v_expected_area = ''
         OR v_expected_origin NOT IN ('user_written', 'generated', 'template', 'recommended')
         OR p_expected_use_mine_anyway IS NULL
         OR p_expected_approval_state IS NULL
         OR p_expected_approval_state NOT IN ('null', 'present') THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
        RETURN;
      END IF;
    END IF;
  END IF;

  IF v_title = ''
     OR v_behavior = ''
     OR v_area = ''
     OR v_origin NOT IN ('user_written', 'generated', 'template', 'recommended')
     OR p_use_mine_anyway IS NULL
     OR p_checkability_score IS NULL
     OR p_checkability_score < 0
     OR p_checkability_score > 100
     OR p_coherence_status IS NULL
     OR p_coherence_status NOT IN ('high', 'medium', 'low', 'unknown')
     OR p_sms_suitability IS NULL
     OR p_sms_suitability NOT IN ('strong', 'acceptable', 'weak')
     OR p_direct_connection_likely IS NULL
     OR p_supporting_connection_likely IS NULL
     OR p_confidence IS NULL
     OR p_confidence < 0
     OR p_confidence > 100
     OR p_coach_pat_note_generated IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    RETURN QUERY SELECT 'account_deletion_blocked'::text, NULL::uuid, false;
    RETURN;
  END IF;
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'error'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_profile
  FROM public.user_profiles AS up
  WHERE up.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_profile.identity_intake_completed_at IS NOT NULL THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_profile.active_identity_version_id IS NULL THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT *
  INTO v_identity
  FROM public.user_identity_version AS uiv
  WHERE uiv.id = v_profile.active_identity_version_id
    AND uiv.clerk_user_id = v_clerk
    AND uiv.is_active = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, false;
    RETURN;
  END IF;

  v_locked_anchor := btrim(regexp_replace(coalesce(v_identity.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'));
  IF v_locked_anchor = '' THEN
    RETURN QUERY SELECT 'no_identity'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF btrim(regexp_replace(coalesce(v_profile.identity_anchor_text, ''), '[' || v_ws || ']+', ' ', 'g'))
       IS DISTINCT FROM v_locked_anchor THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_identity.id IS DISTINCT FROM p_identity_version_id
     OR v_locked_anchor IS DISTINCT FROM v_identity_anchor
     OR v_identity.id IS DISTINCT FROM p_expected_identity_version_id
     OR v_locked_anchor IS DISTINCT FROM v_expected_anchor
     OR v_identity.updated_at IS DISTINCT FROM p_expected_identity_updated_at THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
  ORDER BY c.id
  FOR UPDATE;

  SELECT count(*)
  INTO v_active_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  IF v_active_count > 0 THEN
    RETURN QUERY SELECT 'active_goal'::text, NULL::uuid, false;
    RETURN;
  END IF;

  SELECT count(*)
  INTO v_proposed_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'proposed'
    AND c.member_deleted_at IS NULL;

  IF v_proposed_count > 1 THEN
    RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_proposed_count = 1 THEN
    SELECT *
    INTO v_commitment
    FROM public.v2_commitment AS c
    WHERE c.clerk_user_id = v_clerk
      AND c.status = 'proposed'
      AND c.member_deleted_at IS NULL;

    IF NOT FOUND OR v_commitment.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    IF (p_start_kind = 'existing' OR p_start_kind = 'repair')
       AND v_commitment.id IS DISTINCT FROM p_expected_commitment_id THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    IF v_commitment.source IS DISTINCT FROM 'onboarding_v2'
       OR v_commitment.commitment_type IS DISTINCT FROM 'accountability'
       OR v_commitment.cadence_kind IS DISTINCT FROM 'daily'
       OR v_commitment.ended_at IS NOT NULL
       OR v_commitment.supersedes_commitment_id IS NOT NULL
       OR v_commitment.evolution_kind IS NOT NULL
       OR v_commitment.evolution_reason_code IS NOT NULL
       OR v_commitment.evolution_notes IS NOT NULL
       OR v_commitment.pending_resolution_kind IS NOT NULL
       OR v_commitment.refresh_session IS NOT NULL
       OR v_commitment.adaptive_ask_text IS NOT NULL
       OR v_commitment.adaptive_proposal_text IS NOT NULL
       OR v_commitment.blocker_capture_expires_at IS NOT NULL
       OR v_commitment.overarching_objective IS NOT NULL
       OR v_commitment.objective_posture IS NOT NULL
       OR v_commitment.accountability_phase IS DISTINCT FROM 'active_accountability' THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    SELECT count(*)
    INTO v_event_count
    FROM public.v2_commitment_event AS e
    WHERE e.commitment_id = v_commitment.id;

    SELECT count(*)
    INTO v_created_count
    FROM public.v2_commitment_event AS e
    WHERE e.commitment_id = v_commitment.id
      AND e.clerk_user_id = v_clerk
      AND e.event_type = 'created'
      AND e.source = 'onboarding_v2'
      AND e.idempotency_key = 'onboarding_commitment_created:' || v_commitment.id::text;

    IF v_event_count IS DISTINCT FROM 1 OR v_created_count IS DISTINCT FROM 1 THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.v2_commitment_event AS e
      WHERE e.commitment_id = v_commitment.id
        AND e.event_type = 'activated'
    ) THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.user_accountability_season AS s
      WHERE s.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_win AS w
      WHERE w.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_commitment_coaching_memory AS m
      WHERE m.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_commitment_sms_thread_memory AS t
      WHERE t.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_victory_pat_read_snapshot AS r
      WHERE r.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_victory_pat_principles_snapshot AS p
      WHERE p.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_victory_season_summary_snapshot AS vs
      WHERE vs.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_refresh_outbound_intent_snapshot AS ro
      WHERE ro.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_check_sent_outbound_intent_snapshot AS cs
      WHERE cs.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_commitment_evolution_recommendation AS er
      WHERE er.commitment_id = v_commitment.id
    ) OR EXISTS (
      SELECT 1 FROM public.v2_commitment AS other
      WHERE other.supersedes_commitment_id = v_commitment.id
    ) THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    SELECT *
    INTO v_intake
    FROM public.v2_commitment_intake AS i
    WHERE i.commitment_id = v_commitment.id
    FOR UPDATE;
    v_intake_found := FOUND;

    IF v_intake_found AND v_intake.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    SELECT *
    INTO v_coherence
    FROM public.goal_coherence_log AS g
    WHERE g.commitment_id = v_commitment.id
    FOR UPDATE;
    v_coherence_found := FOUND;

    IF v_coherence_found AND v_coherence.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
      RETURN;
    END IF;

    IF v_intake_found AND v_intake.identity_version_id IS NOT NULL
       AND v_intake.identity_version_id IS DISTINCT FROM v_identity.id THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.user_identity_version AS old_id
        WHERE old_id.id = v_intake.identity_version_id
          AND old_id.clerk_user_id = v_clerk
      )
      INTO v_old_identity_ok;
      IF v_old_identity_ok IS NOT TRUE THEN
        RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
        RETURN;
      END IF;
    END IF;

    IF v_coherence_found AND v_coherence.identity_version_id IS DISTINCT FROM v_identity.id THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.user_identity_version AS old_id
        WHERE old_id.id = v_coherence.identity_version_id
          AND old_id.clerk_user_id = v_clerk
      )
      INTO v_old_identity_ok;
      IF v_old_identity_ok IS NOT TRUE THEN
        RETURN QUERY SELECT 'unsafe'::text, NULL::uuid, false;
        RETURN;
      END IF;
    END IF;

    IF p_start_kind = 'existing' THEN
      IF NOT v_intake_found OR NOT v_coherence_found THEN
        RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
        RETURN;
      END IF;
    ELSIF p_start_kind = 'repair' THEN
      IF (p_expected_intake_missing IS TRUE) IS DISTINCT FROM (NOT v_intake_found)
         OR (p_expected_coherence_missing IS TRUE) IS DISTINCT FROM (NOT v_coherence_found) THEN
        IF v_intake_found AND v_coherence_found THEN
          v_binding := public.sob_onboarding_review_binding(
            v_clerk,
            v_identity.id,
            v_locked_anchor,
            v_commitment.id,
            v_commitment.title,
            v_commitment.behavior_statement,
            v_intake.selected_area_id,
            v_intake.selected_template_id,
            v_intake.intake_origin,
            v_intake.use_mine_anyway
          );
          IF v_commitment.id IS NOT DISTINCT FROM p_expected_commitment_id
             AND btrim(regexp_replace(coalesce(v_commitment.title, ''), '[' || v_ws || ']+', ' ', 'g')) = v_title
             AND btrim(regexp_replace(coalesce(v_commitment.behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g')) = v_behavior
             AND v_intake.selected_area_id IS NOT DISTINCT FROM v_area
             AND nullif(btrim(coalesce(v_intake.selected_template_id, ''), v_ws), '') IS NOT DISTINCT FROM v_template
             AND v_intake.intake_origin IS NOT DISTINCT FROM v_origin
             AND v_intake.use_mine_anyway IS NOT DISTINCT FROM p_use_mine_anyway
             AND v_intake.identity_version_id IS NOT DISTINCT FROM v_identity.id
             AND v_coherence.identity_version_id IS NOT DISTINCT FROM v_identity.id
             AND v_intake.review_acknowledged_at IS NOT NULL
             AND v_intake.review_binding IS NOT NULL
             AND v_binding IS NOT NULL
             AND v_intake.review_binding IS NOT DISTINCT FROM v_binding THEN
            RETURN QUERY SELECT 'ok'::text, v_commitment.id, true;
            RETURN;
          END IF;
        END IF;
        RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
        RETURN;
      END IF;
    ELSIF p_start_kind = 'empty' THEN
      IF NOT v_intake_found OR NOT v_coherence_found THEN
        RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
        RETURN;
      END IF;
    END IF;

    IF v_intake_found THEN
      v_binding := public.sob_onboarding_review_binding(
        v_clerk,
        v_identity.id,
        v_locked_anchor,
        v_commitment.id,
        v_commitment.title,
        v_commitment.behavior_statement,
        v_intake.selected_area_id,
        v_intake.selected_template_id,
        v_intake.intake_origin,
        v_intake.use_mine_anyway
      );
      v_approval_valid :=
        v_intake.review_acknowledged_at IS NOT NULL
        AND v_intake.review_binding IS NOT NULL
        AND v_binding IS NOT NULL
        AND v_intake.review_binding IS NOT DISTINCT FROM v_binding
        AND v_intake.identity_version_id IS NOT DISTINCT FROM v_identity.id;
    END IF;

    IF v_intake_found AND v_coherence_found THEN
      v_current_matches_requested :=
        btrim(regexp_replace(coalesce(v_commitment.title, ''), '[' || v_ws || ']+', ' ', 'g')) = v_title
        AND btrim(regexp_replace(coalesce(v_commitment.behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g')) = v_behavior
        AND v_intake.selected_area_id IS NOT DISTINCT FROM v_area
        AND nullif(btrim(coalesce(v_intake.selected_template_id, ''), v_ws), '') IS NOT DISTINCT FROM v_template
        AND v_intake.intake_origin IS NOT DISTINCT FROM v_origin
        AND v_intake.use_mine_anyway IS NOT DISTINCT FROM p_use_mine_anyway
        AND v_intake.identity_version_id IS NOT DISTINCT FROM v_identity.id
        AND v_coherence.identity_version_id IS NOT DISTINCT FROM v_identity.id;
    END IF;

    IF p_start_kind = 'existing' THEN
      v_current_matches_expected :=
        v_commitment.id IS NOT DISTINCT FROM p_expected_commitment_id
        AND btrim(regexp_replace(coalesce(v_commitment.title, ''), '[' || v_ws || ']+', ' ', 'g')) = v_expected_title
        AND btrim(regexp_replace(coalesce(v_commitment.behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g')) = v_expected_behavior
        AND v_intake.selected_area_id IS NOT DISTINCT FROM v_expected_area
        AND nullif(btrim(coalesce(v_intake.selected_template_id, ''), v_ws), '') IS NOT DISTINCT FROM v_expected_template
        AND v_intake.intake_origin IS NOT DISTINCT FROM v_expected_origin
        AND v_intake.use_mine_anyway IS NOT DISTINCT FROM p_expected_use_mine_anyway;
      IF p_expected_approval_state = 'null' THEN
        v_approval_matches_expected :=
          v_intake.review_acknowledged_at IS NULL
          AND v_intake.review_binding IS NOT DISTINCT FROM v_expected_binding;
      ELSE
        v_approval_matches_expected :=
          v_intake.review_acknowledged_at IS NOT DISTINCT FROM p_expected_review_acknowledged_at
          AND v_intake.review_binding IS NOT DISTINCT FROM v_expected_binding;
      END IF;
    ELSIF p_start_kind = 'repair' THEN
      v_current_matches_expected :=
        v_commitment.id IS NOT DISTINCT FROM p_expected_commitment_id
        AND btrim(regexp_replace(coalesce(v_commitment.title, ''), '[' || v_ws || ']+', ' ', 'g')) = v_expected_title
        AND btrim(regexp_replace(coalesce(v_commitment.behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g')) = v_expected_behavior;
      IF v_intake_found THEN
        v_current_matches_expected :=
          v_current_matches_expected
          AND v_intake.selected_area_id IS NOT DISTINCT FROM v_expected_area
          AND nullif(btrim(coalesce(v_intake.selected_template_id, ''), v_ws), '') IS NOT DISTINCT FROM v_expected_template
          AND v_intake.intake_origin IS NOT DISTINCT FROM v_expected_origin
          AND v_intake.use_mine_anyway IS NOT DISTINCT FROM p_expected_use_mine_anyway;
        IF p_expected_approval_state = 'null' THEN
          v_approval_matches_expected :=
            v_intake.review_acknowledged_at IS NULL
            AND v_intake.review_binding IS NOT DISTINCT FROM v_expected_binding;
        ELSE
          v_approval_matches_expected :=
            v_intake.review_acknowledged_at IS NOT DISTINCT FROM p_expected_review_acknowledged_at
            AND v_intake.review_binding IS NOT DISTINCT FROM v_expected_binding;
        END IF;
      ELSE
        v_approval_matches_expected :=
          p_expected_approval_state = 'absent'
          AND p_expected_review_acknowledged_at IS NULL
          AND v_expected_binding IS NULL;
      END IF;
    END IF;

    IF v_current_matches_requested AND v_approval_valid THEN
      RETURN QUERY SELECT 'ok'::text, v_commitment.id, true;
      RETURN;
    END IF;

    IF p_start_kind = 'empty' THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
      RETURN;
    END IF;

    IF NOT v_current_matches_expected OR NOT v_approval_matches_expected THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
      RETURN;
    END IF;

    v_goal_changed :=
      btrim(regexp_replace(coalesce(v_commitment.title, ''), '[' || v_ws || ']+', ' ', 'g')) IS DISTINCT FROM v_title
      OR btrim(regexp_replace(coalesce(v_commitment.behavior_statement, ''), '[' || v_ws || ']+', ' ', 'g')) IS DISTINCT FROM v_behavior
      OR (v_intake_found AND (
        v_intake.selected_area_id IS DISTINCT FROM v_area
        OR nullif(btrim(coalesce(v_intake.selected_template_id, ''), v_ws), '') IS DISTINCT FROM v_template
        OR v_intake.intake_origin IS DISTINCT FROM v_origin
        OR v_intake.use_mine_anyway IS DISTINCT FROM p_use_mine_anyway
      ));

    IF v_coherence_found THEN
      IF p_bridge_question_omitted THEN
        v_bridge := v_coherence.bridge_question_asked;
      ELSE
        v_bridge := p_bridge_question_asked;
      END IF;
      IF p_user_response_omitted THEN
        v_response := v_coherence.user_response;
      ELSE
        v_response := p_user_response;
      END IF;
      IF v_goal_changed
         AND (p_bridge_question_omitted OR p_user_response_omitted)
         AND (
           nullif(btrim(coalesce(v_coherence.bridge_question_asked, ''), v_ws), '') IS NOT NULL
           OR nullif(btrim(coalesce(v_coherence.user_response, ''), v_ws), '') IS NOT NULL
         ) THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
        RETURN;
      END IF;
    ELSE
      IF p_bridge_question_omitted THEN
        v_bridge := NULL;
      ELSE
        v_bridge := p_bridge_question_asked;
      END IF;
      IF p_user_response_omitted THEN
        v_response := NULL;
      ELSE
        v_response := p_user_response;
      END IF;
    END IF;

    v_binding := public.sob_onboarding_review_binding(
      v_clerk,
      v_identity.id,
      v_locked_anchor,
      v_commitment.id,
      v_title,
      v_behavior,
      v_area,
      v_template,
      v_origin,
      p_use_mine_anyway
    );
    IF v_binding IS NULL THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, false;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.sob_onboarding_finish_acceptance AS a
      WHERE a.clerk_user_id = v_clerk AND a.verified_at IS NULL
    ) THEN
      RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
      RETURN;
    END IF;

    UPDATE public.v2_commitment AS c
    SET
      title = v_title,
      behavior_statement = v_behavior,
      updated_at = v_now
    WHERE c.id = v_commitment.id
      AND c.clerk_user_id = v_clerk
      AND c.status = 'proposed'
      AND c.member_deleted_at IS NULL
      AND c.source = 'onboarding_v2';

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'sob_save_onboarding_commitment_update_commitment';
    END IF;

    IF v_intake_found THEN
      UPDATE public.v2_commitment_intake AS i
      SET
        selected_area_id = v_area,
        selected_template_id = v_template,
        intake_origin = v_origin,
        use_mine_anyway = p_use_mine_anyway,
        checkability_score = p_checkability_score,
        coherence_status = p_coherence_status,
        sms_suitability = p_sms_suitability,
        identity_version_id = v_identity.id,
        review_acknowledged_at = v_now,
        review_binding = v_binding,
        updated_at = v_now
      WHERE i.commitment_id = v_commitment.id
        AND i.clerk_user_id = v_clerk;

      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'sob_save_onboarding_commitment_update_intake';
      END IF;
    ELSE
      INSERT INTO public.v2_commitment_intake (
        commitment_id,
        clerk_user_id,
        selected_area_id,
        selected_template_id,
        intake_origin,
        use_mine_anyway,
        checkability_score,
        coherence_status,
        sms_suitability,
        identity_version_id,
        review_acknowledged_at,
        review_binding,
        updated_at
      ) VALUES (
        v_commitment.id,
        v_clerk,
        v_area,
        v_template,
        v_origin,
        p_use_mine_anyway,
        p_checkability_score,
        p_coherence_status,
        p_sms_suitability,
        v_identity.id,
        v_now,
        v_binding,
        v_now
      );

      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_intake';
      END IF;
    END IF;

    IF v_coherence_found THEN
      UPDATE public.goal_coherence_log AS g
      SET
        identity_version_id = v_identity.id,
        direct_connection_likely = p_direct_connection_likely,
        supporting_connection_likely = p_supporting_connection_likely,
        confidence = p_confidence,
        bridge_question_asked = v_bridge,
        user_response = v_response,
        coach_pat_note_generated = p_coach_pat_note_generated,
        coach_pat_note_text = p_coach_pat_note_text
      WHERE g.commitment_id = v_commitment.id
        AND g.clerk_user_id = v_clerk;

      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'sob_save_onboarding_commitment_update_coherence';
      END IF;
    ELSE
      INSERT INTO public.goal_coherence_log (
        clerk_user_id,
        identity_version_id,
        commitment_id,
        direct_connection_likely,
        supporting_connection_likely,
        confidence,
        bridge_question_asked,
        user_response,
        coach_pat_note_generated,
        coach_pat_note_text
      ) VALUES (
        v_clerk,
        v_identity.id,
        v_commitment.id,
        p_direct_connection_likely,
        p_supporting_connection_likely,
        p_confidence,
        v_bridge,
        v_response,
        p_coach_pat_note_generated,
        p_coach_pat_note_text
      );

      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_coherence';
      END IF;
    END IF;

    SELECT *
    INTO v_commitment
    FROM public.v2_commitment AS c
    WHERE c.id = v_commitment.id
      AND c.clerk_user_id = v_clerk
      AND c.status = 'proposed'
      AND c.title = v_title
      AND c.behavior_statement = v_behavior;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'sob_save_onboarding_commitment_commitment_postcondition';
    END IF;

    SELECT *
    INTO v_intake
    FROM public.v2_commitment_intake AS i
    WHERE i.commitment_id = v_commitment.id
      AND i.clerk_user_id = v_clerk
      AND i.selected_area_id = v_area
      AND i.intake_origin = v_origin
      AND i.use_mine_anyway = p_use_mine_anyway
      AND i.identity_version_id = v_identity.id
      AND i.review_acknowledged_at IS NOT NULL
      AND i.review_binding IS NOT DISTINCT FROM v_binding;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'sob_save_onboarding_commitment_intake_postcondition';
    END IF;

    SELECT *
    INTO v_coherence
    FROM public.goal_coherence_log AS g
    WHERE g.commitment_id = v_commitment.id
      AND g.clerk_user_id = v_clerk
      AND g.identity_version_id = v_identity.id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'sob_save_onboarding_commitment_coherence_postcondition';
    END IF;

    SELECT count(*)
    INTO v_created_count
    FROM public.v2_commitment_event AS e
    WHERE e.commitment_id = v_commitment.id
      AND e.clerk_user_id = v_clerk
      AND e.event_type = 'created'
      AND e.idempotency_key = 'onboarding_commitment_created:' || v_commitment.id::text;

    IF v_created_count IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'sob_save_onboarding_commitment_event_postcondition';
    END IF;

    RETURN QUERY SELECT 'ok'::text, v_commitment.id, false;
    RETURN;
  END IF;

  IF p_start_kind = 'existing' OR p_start_kind = 'repair' THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
    RETURN;
  END IF;

  v_bridge := CASE WHEN p_bridge_question_omitted THEN NULL ELSE p_bridge_question_asked END;
  v_response := CASE WHEN p_user_response_omitted THEN NULL ELSE p_user_response END;

  IF EXISTS (
    SELECT 1 FROM public.sob_onboarding_finish_acceptance AS a
    WHERE a.clerk_user_id = v_clerk AND a.verified_at IS NULL
  ) THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid, false;
    RETURN;
  END IF;

  INSERT INTO public.v2_commitment (
    clerk_user_id,
    status,
    title,
    commitment_type,
    behavior_statement,
    success_criteria,
    cadence_kind,
    tone_preference,
    reachability_window,
    source
  ) VALUES (
    v_clerk,
    'proposed',
    v_title,
    'accountability',
    v_behavior,
    NULL,
    'daily',
    NULL,
    '{}'::jsonb,
    'onboarding_v2'
  )
  RETURNING id INTO v_new_id;

  IF v_new_id IS NULL THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_commitment';
  END IF;

  v_binding := public.sob_onboarding_review_binding(
    v_clerk,
    v_identity.id,
    v_locked_anchor,
    v_new_id,
    v_title,
    v_behavior,
    v_area,
    v_template,
    v_origin,
    p_use_mine_anyway
  );
  IF v_binding IS NULL THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_binding';
  END IF;

  INSERT INTO public.v2_commitment_event (
    commitment_id,
    clerk_user_id,
    event_type,
    source,
    payload_json,
    idempotency_key
  ) VALUES (
    v_new_id,
    v_clerk,
    'created',
    'onboarding_v2',
    '{}'::jsonb,
    'onboarding_commitment_created:' || v_new_id::text
  );

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_event';
  END IF;

  INSERT INTO public.v2_commitment_intake (
    commitment_id,
    clerk_user_id,
    selected_area_id,
    selected_template_id,
    intake_origin,
    use_mine_anyway,
    checkability_score,
    coherence_status,
    sms_suitability,
    identity_version_id,
    review_acknowledged_at,
    review_binding,
    updated_at
  ) VALUES (
    v_new_id,
    v_clerk,
    v_area,
    v_template,
    v_origin,
    p_use_mine_anyway,
    p_checkability_score,
    p_coherence_status,
    p_sms_suitability,
    v_identity.id,
    v_now,
    v_binding,
    v_now
  );

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_intake';
  END IF;

  INSERT INTO public.goal_coherence_log (
    clerk_user_id,
    identity_version_id,
    commitment_id,
    direct_connection_likely,
    supporting_connection_likely,
    confidence,
    bridge_question_asked,
    user_response,
    coach_pat_note_generated,
    coach_pat_note_text
  ) VALUES (
    v_clerk,
    v_identity.id,
    v_new_id,
    p_direct_connection_likely,
    p_supporting_connection_likely,
    p_confidence,
    v_bridge,
    v_response,
    p_coach_pat_note_generated,
    p_coach_pat_note_text
  );

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_coherence';
  END IF;

  SELECT *
  INTO v_commitment
  FROM public.v2_commitment AS c
  WHERE c.id = v_new_id
    AND c.clerk_user_id = v_clerk
    AND c.status = 'proposed'
    AND c.source = 'onboarding_v2'
    AND c.title = v_title
    AND c.behavior_statement = v_behavior;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_commitment_postcondition';
  END IF;

  SELECT count(*)
  INTO v_created_count
  FROM public.v2_commitment_event AS e
  WHERE e.commitment_id = v_new_id
    AND e.clerk_user_id = v_clerk
    AND e.event_type = 'created'
    AND e.idempotency_key = 'onboarding_commitment_created:' || v_new_id::text;

  IF v_created_count IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_event_postcondition';
  END IF;

  SELECT *
  INTO v_intake
  FROM public.v2_commitment_intake AS i
  WHERE i.commitment_id = v_new_id
    AND i.clerk_user_id = v_clerk
    AND i.review_acknowledged_at IS NOT NULL
    AND i.review_binding IS NOT DISTINCT FROM v_binding
    AND i.identity_version_id = v_identity.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_intake_postcondition';
  END IF;

  SELECT *
  INTO v_coherence
  FROM public.goal_coherence_log AS g
  WHERE g.commitment_id = v_new_id
    AND g.clerk_user_id = v_clerk
    AND g.identity_version_id = v_identity.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sob_save_onboarding_commitment_insert_coherence_postcondition';
  END IF;

  RETURN QUERY SELECT 'ok'::text, v_new_id, false;
END;
$sob_save_onboarding_commitment$;

COMMENT ON FUNCTION public.sob_save_onboarding_commitment(
  text, text, uuid, text, text, text, text, text, boolean, uuid, text, timestamptz,
  text, timestamptz, text, boolean, boolean,
  text, text, text, text, text, boolean, uuid, text,
  smallint, text, text, boolean, boolean, smallint, text, text, boolean, boolean, boolean, text
) IS
  'Atomically create or in-place update one never-activated onboarding proposal. Takes v2_lock_member_goal_mutation first. A matching retry returns the same id only when current approval and related records are valid. A fresh existing or repair Continue can establish a new acknowledgment when the prior acknowledgment is absent. An empty start cannot approve a proposal whose approval was cleared. Does not delete customer records.';

REVOKE ALL ON FUNCTION public.sob_save_onboarding_commitment(
  text, text, uuid, text, text, text, text, text, boolean, uuid, text, timestamptz,
  text, timestamptz, text, boolean, boolean,
  text, text, text, text, text, boolean, uuid, text,
  smallint, text, text, boolean, boolean, smallint, text, text, boolean, boolean, boolean, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sob_save_onboarding_commitment(
  text, text, uuid, text, text, text, text, text, boolean, uuid, text, timestamptz,
  text, timestamptz, text, boolean, boolean,
  text, text, text, text, text, boolean, uuid, text,
  smallint, text, text, boolean, boolean, smallint, text, text, boolean, boolean, boolean, text
) FROM anon;
REVOKE ALL ON FUNCTION public.sob_save_onboarding_commitment(
  text, text, uuid, text, text, text, text, text, boolean, uuid, text, timestamptz,
  text, timestamptz, text, boolean, boolean,
  text, text, text, text, text, boolean, uuid, text,
  smallint, text, text, boolean, boolean, smallint, text, text, boolean, boolean, boolean, text
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sob_save_onboarding_commitment(
  text, text, uuid, text, text, text, text, text, boolean, uuid, text, timestamptz,
  text, timestamptz, text, boolean, boolean,
  text, text, text, text, text, boolean, uuid, text,
  smallint, text, text, boolean, boolean, smallint, text, text, boolean, boolean, boolean, text
) TO service_role;

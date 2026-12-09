-- Package 1: truthful refinement question authority.
-- Replaces the bodies of v2_refine_goal and v2_record_outbound_accountability_question.
-- Signatures, return columns, security invoker, search_path, and grants stay the same.
-- Does not drop either function and does not create an overload.
-- A genuine action or cadence refinement clears that goal's outstanding question
-- in the same transaction as the refinement event.
-- A later question bind is rejected when a genuine action or cadence refinement
-- occurred at or after recorded acceptance. Title-only and whitespace-only
-- refinements do not. Missing or malformed action or cadence evidence does.
-- goal_refinement_unchanged is not a blocking event.
-- This file has no COMMIT between the two functions. In the Supabase SQL Editor,
-- run the whole file inside one explicit transaction: BEGIN; ... COMMIT;
-- A failure then rolls back both function bodies and their grants together.

CREATE OR REPLACE FUNCTION public.v2_refine_goal(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_behavior_statement text,
  p_expected_updated_at timestamptz,
  p_request_id text,
  p_confirmation_message_sid text DEFAULT NULL,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL,
  p_title text DEFAULT NULL,
  p_cadence_kind text DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  commitment_id uuid,
  behavior_statement text,
  current_behavior_statement text,
  previous_behavior_statement text,
  updated_at timestamptz,
  applied_at timestamptz,
  current_updated_at timestamptz,
  current_deleted boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_refine_goal$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_request text := trim(coalesce(p_request_id, ''));
  -- Collapse every whitespace run first, then trim. Trim-first would turn a
  -- tab-only or newline-only statement into one space.
  v_next text := trim(regexp_replace(coalesce(p_behavior_statement, ''), '\s+', ' ', 'g'));
  v_title_requested text := CASE
    WHEN p_title IS NULL THEN NULL
    ELSE trim(regexp_replace(p_title, '\s+', ' ', 'g'))
  END;
  v_cadence_requested text := lower(trim(coalesce(p_cadence_kind, '')));
  v_applied_title text;
  v_applied_cadence text;
  v_lock text;
  v_key text;
  v_row public.v2_commitment%ROWTYPE;
  v_event public.v2_commitment_event%ROWTYPE;
  v_applied_at timestamptz;
  v_pending_open boolean;
  v_resolution_open boolean;
  v_refine_pending boolean;
  v_overlay_open boolean;
  v_refresh_open boolean;
  v_current text;
  v_previous text;
  v_have_receipt boolean := false;
  v_same boolean;
  v_event_type text;
  v_payload jsonb;
  v_row_count integer := 0;
  v_constraint text;
  v_receipt_previous text;
  v_receipt_behavior text;
  v_receipt_expected timestamptz;
  v_receipt_outcome text;
  v_receipt_ok boolean;
  v_receipt_updated_at timestamptz;
BEGIN
  IF v_clerk = ''
     OR p_commitment_id IS NULL
     OR v_request = ''
     OR char_length(v_request) > 128
     OR p_expected_updated_at IS NULL
     OR v_next = ''
     OR char_length(v_next) > 4000
     OR (p_title IS NOT NULL AND (v_title_requested = '' OR char_length(v_title_requested) > 200))
     OR (v_cadence_requested <> '' AND v_cadence_requested NOT IN ('daily', 'non_daily')) THEN
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(
       p_turn_message_sid, p_turn_token, 240, v_clerk
     ) THEN
    outcome := 'turn_lost';
    RETURN NEXT;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    outcome := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_lock <> 'ok' THEN
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Shared with v2_apply_goal_operation. One request id is one operation.
  -- Length prefixes keep clerk and request boundaries unambiguous.
  -- A replacement's secondary event appends :incoming after this body.
  -- That suffix is not a second primary key: its request-length field differs.
  v_key := 'goal_op:v1:'
    || char_length(v_clerk)::text || ':' || v_clerk || ':'
    || char_length(v_request)::text || ':' || v_request;

  SELECT e.*
  INTO v_event
  FROM public.v2_commitment_event AS e
  WHERE e.idempotency_key = v_key
  FOR UPDATE;

  v_have_receipt := FOUND;

  IF NOT v_have_receipt THEN
    SELECT c.*
    INTO v_row
    FROM public.v2_commitment AS c
    WHERE c.id = p_commitment_id
      AND c.clerk_user_id = v_clerk
    FOR UPDATE;

    IF NOT FOUND THEN
      outcome := 'not_found';
      RETURN NEXT;
      RETURN;
    END IF;

    IF v_row.member_deleted_at IS NOT NULL THEN
      outcome := 'conflict_deleted';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    -- Proposed stays with onboarding. Completed, abandoned, and superseded
    -- are historical until an explicit reactivation.
    IF v_row.status NOT IN ('active', 'paused') THEN
      outcome := 'conflict_status';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
      outcome := 'conflict_stale';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    v_resolution_open :=
        nullif(trim(coalesce(v_row.pending_resolution_kind, '')), '') IS NOT NULL
        AND v_row.pending_resolution_created_at IS NOT NULL
        AND v_row.pending_resolution_expires_at IS NOT NULL
        AND v_row.pending_resolution_expires_at > clock_timestamp();
    -- Clear pending only when the caller presents this row's SMS confirmation sid.
    -- An app refine leaves p_confirmation_message_sid null and does not consume it.
    v_refine_pending :=
        v_resolution_open
        AND nullif(trim(coalesce(p_confirmation_message_sid, '')), '') IS NOT NULL
        AND coalesce(v_row.pending_resolution_payload->>'source', '') = 'sms_inbound'
        AND coalesce(v_row.pending_resolution_payload->>'inbound_message_sid', '') = trim(p_confirmation_message_sid)
        AND coalesce(v_row.pending_resolution_payload->>'sol_goal_intent', '') = 'refine'
        AND coalesce(v_row.pending_resolution_payload->>'sol_goal_id', '') = v_row.id::text
        AND lower(trim(regexp_replace(
              coalesce(v_row.pending_resolution_payload->>'candidate_behavior_statement', ''),
              '\s+', ' ', 'g'))) = lower(v_next);
    v_pending_open := (
        nullif(trim(coalesce(v_row.adaptive_proposal_text, '')), '') IS NOT NULL
        AND v_row.adaptive_proposal_expires_at IS NOT NULL
        AND v_row.adaptive_proposal_expires_at > clock_timestamp()
      )
      OR (
        v_row.blocker_capture_expires_at IS NOT NULL
        AND v_row.blocker_capture_expires_at > clock_timestamp()
      );
    v_overlay_open := nullif(trim(coalesce(v_row.adaptive_ask_text, '')), '') IS NOT NULL
      AND v_row.adaptive_ask_expires_at IS NOT NULL
      AND v_row.adaptive_ask_expires_at > clock_timestamp();
    v_refresh_open := v_row.refresh_session IS NOT NULL
      AND v_row.refresh_session <> 'null'::jsonb;

    IF v_pending_open THEN
      outcome := 'conflict_pending';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    IF v_overlay_open THEN
      outcome := 'conflict_temporary_overlay';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    IF v_refresh_open THEN
      outcome := 'conflict_refresh_session';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    v_current := trim(regexp_replace(coalesce(v_row.behavior_statement, ''), '\s+', ' ', 'g'));
    v_applied_title := coalesce(v_title_requested, v_row.title);
    v_applied_cadence := CASE WHEN v_cadence_requested = '' THEN v_row.cadence_kind ELSE v_cadence_requested END;
    v_same := v_next IS NOT DISTINCT FROM v_current
      AND v_applied_title IS NOT DISTINCT FROM v_row.title
      AND v_applied_cadence IS NOT DISTINCT FROM v_row.cadence_kind;
    v_previous := v_row.behavior_statement;

    BEGIN
      IF public.sms_account_deletion_member_blocked(v_clerk) THEN
        outcome := 'account_deletion_blocked';
        RETURN NEXT;
        RETURN;
      END IF;

      v_applied_at := clock_timestamp();

      IF v_same THEN
        v_event_type := 'goal_refinement_unchanged';
        IF v_refine_pending THEN
          UPDATE public.v2_commitment AS c
          SET pending_resolution_kind = NULL,
              pending_resolution_created_at = NULL,
              pending_resolution_expires_at = NULL,
              pending_resolution_payload = NULL
          WHERE c.id = v_row.id
            AND c.clerk_user_id = v_clerk
            AND c.updated_at IS NOT DISTINCT FROM p_expected_updated_at;
        END IF;
      ELSE
        v_event_type := 'goal_refined';
        -- WHERE columns are qualified. RETURNS TABLE outputs share
        -- behavior_statement, commitment_id, and updated_at. SET targets
        -- cannot be table-qualified; they are not column references.
        UPDATE public.v2_commitment AS c
        SET behavior_statement = v_next,
            title = v_applied_title,
            cadence_kind = v_applied_cadence,
            updated_at = v_applied_at,
            pending_resolution_kind = CASE WHEN v_refine_pending THEN NULL ELSE c.pending_resolution_kind END,
            pending_resolution_created_at = CASE WHEN v_refine_pending THEN NULL ELSE c.pending_resolution_created_at END,
            pending_resolution_expires_at = CASE WHEN v_refine_pending THEN NULL ELSE c.pending_resolution_expires_at END,
            pending_resolution_payload = CASE WHEN v_refine_pending THEN NULL ELSE c.pending_resolution_payload END
        WHERE c.id = v_row.id
          AND c.clerk_user_id = v_clerk
          AND c.updated_at IS NOT DISTINCT FROM p_expected_updated_at;

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        IF v_row_count = 0 THEN
          outcome := 'conflict_stale';
          commitment_id := v_row.id;
          current_behavior_statement := v_row.behavior_statement;
          current_updated_at := v_row.updated_at;
          current_deleted := v_row.member_deleted_at IS NOT NULL;
          RETURN NEXT;
          RETURN;
        END IF;

        -- A real action or cadence change retires the outstanding question.
        -- A title-only change does not. This row update is in the same
        -- subtransaction as the refinement event, so both roll back together.
        -- A missing thread-memory row is left missing.
        IF v_next IS DISTINCT FROM v_current
           OR v_applied_cadence IS DISTINCT FROM v_row.cadence_kind THEN
          UPDATE public.v2_commitment_sms_thread_memory AS m
          SET open_question_pending = false,
              updated_at = v_applied_at
          WHERE m.commitment_id = v_row.id
            AND m.clerk_user_id = v_clerk
            AND m.open_question_pending = true;
        END IF;
      END IF;

      v_payload := jsonb_build_object(
        'operation', 'goal_refine',
        'request_id', v_request,
        'clerk_user_id', v_clerk,
        'commitment_id', p_commitment_id,
        'previous_behavior_statement', v_previous,
        'behavior_statement', v_next,
        'title', to_jsonb(v_title_requested),
        'applied_title', v_applied_title,
        'previous_title', v_row.title,
        'cadence_kind', to_jsonb(CASE WHEN v_cadence_requested = '' THEN NULL ELSE v_cadence_requested END),
        'applied_cadence_kind', v_applied_cadence,
        'previous_cadence_kind', v_row.cadence_kind,
        'expected_updated_at', p_expected_updated_at,
        'result_updated_at', CASE WHEN v_same THEN v_row.updated_at ELSE v_applied_at END,
        'exclude_from_proof_curation', true,
        'accountability_outcome', false
      );

      INSERT INTO public.v2_commitment_event (
        clerk_user_id,
        commitment_id,
        event_type,
        source,
        idempotency_key,
        payload_json,
        occurred_at
      ) VALUES (
        v_clerk,
        v_row.id,
        v_event_type,
        'server',
        v_key,
        v_payload,
        v_applied_at
      );

      outcome := CASE WHEN v_same THEN 'unchanged' ELSE 'refined' END;
      commitment_id := v_row.id;
      behavior_statement := v_next;
      current_behavior_statement := CASE WHEN v_same THEN v_row.behavior_statement ELSE v_next END;
      previous_behavior_statement := v_previous;
      updated_at := CASE WHEN v_same THEN v_row.updated_at ELSE v_applied_at END;
      applied_at := v_applied_at;
      current_updated_at := CASE WHEN v_same THEN v_row.updated_at ELSE v_applied_at END;
      current_deleted := false;
      RETURN NEXT;
      RETURN;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint IS DISTINCT FROM 'uq_v2_commitment_event_idempotency_key' THEN
          RAISE;
        END IF;

        SELECT e.*
        INTO v_event
        FROM public.v2_commitment_event AS e
        WHERE e.idempotency_key = v_key;

        IF NOT FOUND THEN
          RAISE;
        END IF;
    END;
  END IF;

  v_receipt_ok := false;
  v_receipt_outcome := NULL;
  v_receipt_behavior := NULL;
  v_receipt_previous := NULL;
  v_receipt_expected := NULL;

  -- Identity fields must be JSON strings. jsonb_build_object writes text,
  -- uuid, and timestamptz that way. ->> would also stringify numbers,
  -- booleans, objects, and arrays. Previous text may be empty: the column
  -- is NOT NULL but has no nonempty check, and this function stores it raw.
  IF v_event.clerk_user_id IS NOT DISTINCT FROM v_clerk
     AND v_event.commitment_id IS NOT DISTINCT FROM p_commitment_id
     AND v_event.event_type IN ('goal_refined', 'goal_refinement_unchanged')
     AND v_event.source = 'server'
     AND v_event.payload_json IS NOT NULL
     AND jsonb_typeof(v_event.payload_json) = 'object'
     AND jsonb_typeof(v_event.payload_json->'operation') = 'string'
     AND v_event.payload_json->>'operation' = 'goal_refine'
     AND jsonb_typeof(v_event.payload_json->'request_id') = 'string'
     AND v_event.payload_json->>'request_id' = v_request
     AND jsonb_typeof(v_event.payload_json->'clerk_user_id') = 'string'
     AND v_event.payload_json->>'clerk_user_id' = v_clerk
     AND jsonb_typeof(v_event.payload_json->'commitment_id') = 'string'
     AND v_event.payload_json->>'commitment_id' = p_commitment_id::text
     AND jsonb_typeof(v_event.payload_json->'behavior_statement') = 'string'
     AND v_event.payload_json->>'behavior_statement' = v_next
     AND (
       (
         NOT (v_event.payload_json ? 'title')
         AND p_title IS NULL
       )
       OR (
         v_event.payload_json ? 'title'
         AND (
           (p_title IS NULL AND jsonb_typeof(v_event.payload_json->'title') = 'null')
           OR (
             p_title IS NOT NULL
             AND jsonb_typeof(v_event.payload_json->'title') = 'string'
             AND v_event.payload_json->>'title' = v_title_requested
           )
         )
       )
     )
     AND (
       (
         NOT (v_event.payload_json ? 'cadence_kind')
         AND v_cadence_requested = ''
       )
       OR (
         v_event.payload_json ? 'cadence_kind'
         AND (
           (v_cadence_requested = '' AND jsonb_typeof(v_event.payload_json->'cadence_kind') = 'null')
           OR (
             v_cadence_requested <> ''
             AND jsonb_typeof(v_event.payload_json->'cadence_kind') = 'string'
             AND v_event.payload_json->>'cadence_kind' = v_cadence_requested
           )
         )
       )
     )
     AND jsonb_typeof(v_event.payload_json->'previous_behavior_statement') = 'string'
     AND jsonb_typeof(v_event.payload_json->'expected_updated_at') = 'string'
     AND jsonb_typeof(v_event.payload_json->'result_updated_at') = 'string'
  THEN
    BEGIN
      v_receipt_expected := (v_event.payload_json->>'expected_updated_at')::timestamptz;
    EXCEPTION
      WHEN invalid_text_representation
        OR datetime_field_overflow
        OR invalid_datetime_format
        OR invalid_time_zone_displacement_value THEN
        v_receipt_expected := NULL;
    END;

    BEGIN
      v_receipt_updated_at := (v_event.payload_json->>'result_updated_at')::timestamptz;
    EXCEPTION
      WHEN invalid_text_representation
        OR datetime_field_overflow
        OR invalid_datetime_format
        OR invalid_time_zone_displacement_value THEN
        v_receipt_updated_at := NULL;
    END;

    v_receipt_previous := v_event.payload_json->>'previous_behavior_statement';
    v_receipt_behavior := v_event.payload_json->>'behavior_statement';

    IF v_receipt_expected IS NOT NULL
       AND v_receipt_updated_at IS NOT NULL
       AND v_receipt_expected IS NOT DISTINCT FROM p_expected_updated_at
       AND (
         (
           v_event.event_type = 'goal_refined'
           AND (
             trim(regexp_replace(coalesce(v_receipt_previous, ''), '\s+', ' ', 'g'))
               IS DISTINCT FROM v_receipt_behavior
             OR (
               v_event.payload_json ? 'applied_title'
               AND v_event.payload_json->>'applied_title' IS DISTINCT FROM v_event.payload_json->>'previous_title'
             )
             OR (
               v_event.payload_json ? 'applied_cadence_kind'
               AND v_event.payload_json->>'applied_cadence_kind' IS DISTINCT FROM v_event.payload_json->>'previous_cadence_kind'
             )
           )
         )
         OR (
           v_event.event_type = 'goal_refinement_unchanged'
           AND trim(regexp_replace(coalesce(v_receipt_previous, ''), '\s+', ' ', 'g'))
             IS NOT DISTINCT FROM v_receipt_behavior
           AND (
             NOT (v_event.payload_json ? 'applied_title')
             OR v_event.payload_json->>'applied_title' IS NOT DISTINCT FROM v_event.payload_json->>'previous_title'
           )
           AND (
             NOT (v_event.payload_json ? 'applied_cadence_kind')
             OR v_event.payload_json->>'applied_cadence_kind' IS NOT DISTINCT FROM v_event.payload_json->>'previous_cadence_kind'
           )
         )
       )
    THEN
      v_receipt_ok := true;
      v_receipt_outcome := CASE
        WHEN v_event.event_type = 'goal_refined' THEN 'replayed'
        ELSE 'unchanged'
      END;
    END IF;
  END IF;

  IF NOT v_receipt_ok THEN
    outcome := 'idempotency_conflict';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT c.*
  INTO v_row
  FROM public.v2_commitment AS c
  WHERE c.id = p_commitment_id
    AND c.clerk_user_id = v_clerk;

  outcome := v_receipt_outcome;
  commitment_id := p_commitment_id;
  behavior_statement := v_receipt_behavior;
  previous_behavior_statement := v_receipt_previous;
  current_behavior_statement := CASE WHEN v_row.id IS NULL THEN NULL ELSE v_row.behavior_statement END;
  updated_at := v_receipt_updated_at;
  applied_at := v_event.occurred_at;
  current_updated_at := CASE WHEN v_row.id IS NULL THEN NULL ELSE v_row.updated_at END;
  current_deleted := CASE WHEN v_row.id IS NULL THEN NULL ELSE v_row.member_deleted_at IS NOT NULL END;
  RETURN NEXT;
  RETURN;
END;
$v2_refine_goal$;

REVOKE ALL ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text
) FROM anon;
REVOKE ALL ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text
) TO service_role;

CREATE OR REPLACE FUNCTION public.v2_record_outbound_accountability_question(
  p_clerk_user_id text,
  p_source text,
  p_source_id text
)
RETURNS TABLE (outcome text, reason text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_record_question$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_source text := btrim(coalesce(p_source, ''));
  v_source_id text := btrim(coalesce(p_source_id, ''));
  v_lock text;
  v_event_id uuid;
  v_goal uuid;
  v_sid text;
  v_body text;
  v_accepted timestamptz;
  v_status text;
  v_deleted timestamptz;
  v_goal_text text;
  v_raw_time text;
  v_stored_digest text;
  v_final_body text;
  v_decision_body text;
  v_mem public.v2_commitment_sms_thread_memory%ROWTYPE;
  v_inserted boolean := false;
BEGIN
  IF v_clerk = '' OR v_source = '' OR v_source_id = '' THEN
    RETURN QUERY SELECT 'invalid'::text, 'invalid_input'::text;
    RETURN;
  END IF;

  IF v_source NOT IN ('scheduled_send_event', 'inbound_coach_job') THEN
    RETURN QUERY SELECT 'invalid'::text, 'invalid_source'::text;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT
      CASE
        WHEN v_lock = 'account_deletion_blocked' THEN 'account_deletion_blocked'
        ELSE 'invalid'
      END::text,
      v_lock;
    RETURN;
  END IF;

  IF v_source = 'scheduled_send_event' THEN
    BEGIN
      v_event_id := v_source_id::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RETURN QUERY SELECT 'invalid'::text, 'invalid_source_id'::text;
        RETURN;
    END;

    SELECT
      btrim(coalesce(e.message_sid, '')),
      e.sms_body,
      e.metadata->>'final_body_sent',
      e.metadata->>'acceptance_recorded_at',
      e.metadata->>'question_goal_id',
      e.metadata->>'question_body_sha256',
      e.status
    INTO v_sid, v_body, v_final_body, v_raw_time, v_goal_text, v_stored_digest, v_status
    FROM public.sms_send_events e
    WHERE e.id = v_event_id
      AND e.clerk_user_id = v_clerk;

    IF NOT FOUND OR v_status IS DISTINCT FROM 'sent' OR v_sid = '' THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_acceptance'::text;
      RETURN;
    END IF;

    IF v_body IS NULL OR v_final_body IS NULL OR v_body IS DISTINCT FROM v_final_body OR length(v_body) = 0 THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'body_mismatch'::text;
      RETURN;
    END IF;

    IF v_stored_digest IS NULL OR btrim(v_stored_digest) = '' THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_body_digest'::text;
      RETURN;
    END IF;

    IF btrim(v_stored_digest) IS DISTINCT FROM encode(extensions.digest(convert_to(v_body, 'UTF8'), 'sha256'), 'hex') THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'body_digest_mismatch'::text;
      RETURN;
    END IF;
  ELSE
    SELECT
      btrim(coalesce(j.outbound_message_sid, '')),
      j.reply_body,
      j.sent_at,
      j.status,
      btrim(coalesce(j.accepted_coaching_decision #>> '{outbound_reply,body}', '')),
      btrim(coalesce(j.accepted_coaching_decision #>> '{outbound_reply,question_goal_id}', ''))
    INTO v_sid, v_body, v_accepted, v_status, v_decision_body, v_goal_text
    FROM public.sms_inbound_coach_jobs j
    WHERE j.message_sid = v_source_id
      AND j.clerk_user_id = v_clerk;

    IF NOT FOUND
       OR v_status IS DISTINCT FROM 'sent'
       OR v_sid = ''
       OR v_accepted IS NULL
       OR v_body IS NULL
       OR length(btrim(v_body)) = 0
       OR v_decision_body = ''
       OR btrim(v_body) IS DISTINCT FROM v_decision_body THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_acceptance'::text;
      RETURN;
    END IF;
  END IF;

  IF v_goal_text IS NULL OR btrim(v_goal_text) = '' THEN
    RETURN QUERY SELECT 'not_attributable'::text, 'missing_goal'::text;
    RETURN;
  END IF;

  BEGIN
    v_goal := btrim(v_goal_text)::uuid;
  EXCEPTION
    WHEN invalid_text_representation THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'malformed_goal'::text;
      RETURN;
  END;

  IF v_source = 'scheduled_send_event' THEN
    BEGIN
      v_accepted := v_raw_time::timestamptz;
    EXCEPTION
      WHEN invalid_datetime_format
        OR datetime_field_overflow
        OR invalid_text_representation
        OR invalid_time_zone_displacement_value THEN
        RETURN QUERY SELECT 'not_attributable'::text, 'malformed_acceptance_time'::text;
        RETURN;
    END;
    IF v_accepted IS NULL THEN
      RETURN QUERY SELECT 'not_attributable'::text, 'missing_acceptance_time'::text;
      RETURN;
    END IF;
  END IF;

  IF v_accepted IS NOT NULL AND NOT isfinite(v_accepted) THEN
    RETURN QUERY SELECT 'not_attributable'::text, 'malformed_acceptance_time'::text;
    RETURN;
  END IF;

  SELECT c.status, c.member_deleted_at
  INTO v_status, v_deleted
  FROM public.v2_commitment c
  WHERE c.id = v_goal
    AND c.clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR v_deleted IS NOT NULL THEN
    RETURN QUERY SELECT 'goal_not_active'::text, 'goal_not_active'::text;
    RETURN;
  END IF;

  SELECT m.*
  INTO v_mem
  FROM public.v2_commitment_sms_thread_memory m
  WHERE m.commitment_id = v_goal
  FOR UPDATE;

  IF FOUND
     AND v_mem.clerk_user_id IS NOT DISTINCT FROM v_clerk
     AND btrim(coalesce(v_mem.open_question_source_message_sid, '')) = v_sid THEN
    RETURN QUERY SELECT 'already_recorded'::text, 'same_sid'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.v2_commitment_event e
    WHERE e.commitment_id = v_goal
      AND e.clerk_user_id = v_clerk
      AND e.source = 'v2_accomplishment'
      AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
      AND e.payload_json->>'attribution' = 'accountability_reply'
      AND btrim(coalesce(e.payload_json->>'question_source_message_sid', '')) = v_sid
  ) THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'accomplishment_closed'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.v2_commitment_event e
    WHERE e.commitment_id = v_goal
      AND e.clerk_user_id = v_clerk
      AND e.occurred_at >= v_accepted
      AND (
        e.event_type IN (
          'goal_paused',
          'goal_completed_by_member',
          'goal_soft_deleted',
          'goal_reactivated',
          'goal_replaced',
          'activated'
        )
        OR (
          e.event_type = 'goal_operation_unchanged'
          AND e.payload_json->>'operation' IN ('pause', 'complete', 'soft_delete')
        )
        OR (
          -- IS NOT TRUE, not NOT. A NULL evidence expression must still block.
          -- Both cadence values must be the strings daily or non_daily.
          e.event_type = 'goal_refined'
          AND (
            jsonb_typeof(e.payload_json) = 'object'
            AND jsonb_typeof(e.payload_json->'behavior_statement') = 'string'
            AND jsonb_typeof(e.payload_json->'previous_behavior_statement') = 'string'
            AND trim(regexp_replace(coalesce(e.payload_json->>'behavior_statement', ''), '\s+', ' ', 'g')) <> ''
            AND trim(regexp_replace(coalesce(e.payload_json->>'previous_behavior_statement', ''), '\s+', ' ', 'g')) <> ''
            AND trim(regexp_replace(coalesce(e.payload_json->>'behavior_statement', ''), '\s+', ' ', 'g'))
                IS NOT DISTINCT FROM trim(regexp_replace(coalesce(e.payload_json->>'previous_behavior_statement', ''), '\s+', ' ', 'g'))
            AND jsonb_typeof(e.payload_json->'applied_cadence_kind') = 'string'
            AND jsonb_typeof(e.payload_json->'previous_cadence_kind') = 'string'
            AND e.payload_json->>'applied_cadence_kind' IN ('daily', 'non_daily')
            AND e.payload_json->>'previous_cadence_kind' IN ('daily', 'non_daily')
            AND e.payload_json->>'applied_cadence_kind'
                IS NOT DISTINCT FROM e.payload_json->>'previous_cadence_kind'
          ) IS NOT TRUE
        )
      )
  ) THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'goal_lifecycle'::text;
    RETURN;
  END IF;

  SELECT m.*
  INTO v_mem
  FROM public.v2_commitment_sms_thread_memory m
  WHERE m.commitment_id = v_goal
  FOR UPDATE;

  IF NOT FOUND THEN
    BEGIN
      INSERT INTO public.v2_commitment_sms_thread_memory (
        commitment_id,
        clerk_user_id,
        open_question_text,
        open_question_pending,
        open_question_asked_at,
        open_question_source_message_sid,
        open_question_expected_answer_type,
        open_question_answer_text,
        open_question_answered_at
      )
      VALUES (
        v_goal,
        v_clerk,
        v_body,
        true,
        v_accepted,
        v_sid,
        NULL,
        NULL,
        NULL
      );
      v_inserted := true;
    EXCEPTION
      WHEN unique_violation THEN
        SELECT m.*
        INTO v_mem
        FROM public.v2_commitment_sms_thread_memory m
        WHERE m.commitment_id = v_goal
        FOR UPDATE;
    END;
  END IF;

  IF v_inserted THEN
    RETURN QUERY SELECT 'recorded'::text, 'created'::text;
    RETURN;
  END IF;

  IF v_mem.commitment_id IS NULL THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'thread_unavailable'::text;
    RETURN;
  END IF;

  IF v_mem.clerk_user_id IS DISTINCT FROM v_clerk THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'thread_owner_mismatch'::text;
    RETURN;
  END IF;

  IF btrim(coalesce(v_mem.open_question_source_message_sid, '')) = v_sid THEN
    RETURN QUERY SELECT 'already_recorded'::text, 'same_sid'::text;
    RETURN;
  END IF;

  IF v_mem.open_question_pending IS TRUE AND v_mem.open_question_asked_at IS NULL THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'unknown_asked_at'::text;
    RETURN;
  END IF;

  IF v_mem.open_question_asked_at IS NOT NULL AND v_accepted <= v_mem.open_question_asked_at THEN
    RETURN QUERY SELECT 'left_in_place'::text, 'not_newer'::text;
    RETURN;
  END IF;

  UPDATE public.v2_commitment_sms_thread_memory
  SET open_question_text = v_body,
      open_question_pending = true,
      open_question_asked_at = v_accepted,
      open_question_source_message_sid = v_sid,
      open_question_expected_answer_type = NULL,
      open_question_answer_text = NULL,
      open_question_answered_at = NULL,
      updated_at = clock_timestamp()
  WHERE commitment_id = v_goal
    AND clerk_user_id = v_clerk;

  RETURN QUERY SELECT 'recorded'::text, 'replaced'::text;
END;
$v2_record_question$;

COMMENT ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) IS
  'Records one open accountability question from persisted scheduled or reactive acceptance evidence. Same outbound SID keeps the original asked-at, pending flag, and answer. A newer SID replaces the question only when the goal is active and no accomplishment or lifecycle event blocks it. A goal_refined event at or after acceptance blocks late binding unless its payload proves the action and cadence were unchanged. Does not lock the source send or job row.';

REVOKE ALL ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) FROM anon;
REVOKE ALL ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_record_outbound_accountability_question(text, text, text) TO service_role;

DO $v2_record_question_owner$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    ALTER FUNCTION public.v2_record_outbound_accountability_question(text, text, text) OWNER TO postgres;
  END IF;
END;
$v2_record_question_owner$;

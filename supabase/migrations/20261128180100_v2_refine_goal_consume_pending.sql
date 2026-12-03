-- Stage 6: a confirmed SMS refinement must consume its own pending authority
-- in the same update that changes the goal. A separate clear-then-refine write
-- would leave a window where the pending is gone and the goal is not yet refined.
-- Adaptive proposals, blocker capture, temporary overlays, and refresh sessions
-- still reject. An app refine does not clear an SMS confirmation. The caller
-- must present that pending's inbound message sid. Matching wording is not enough.

DROP FUNCTION IF EXISTS public.v2_refine_goal(text, uuid, text, timestamptz, text);

CREATE FUNCTION public.v2_refine_goal(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_behavior_statement text,
  p_expected_updated_at timestamptz,
  p_request_id text,
  p_confirmation_message_sid text DEFAULT NULL,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL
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
     OR char_length(v_next) > 4000 THEN
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240) THEN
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
    v_same := v_next IS NOT DISTINCT FROM v_current;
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
      END IF;

      v_payload := jsonb_build_object(
        'operation', 'goal_refine',
        'request_id', v_request,
        'clerk_user_id', v_clerk,
        'commitment_id', p_commitment_id,
        'previous_behavior_statement', v_previous,
        'behavior_statement', v_next,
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
           AND trim(regexp_replace(coalesce(v_receipt_previous, ''), '\s+', ' ', 'g'))
             IS DISTINCT FROM v_receipt_behavior
         )
         OR (
           v_event.event_type = 'goal_refinement_unchanged'
           AND trim(regexp_replace(coalesce(v_receipt_previous, ''), '\s+', ' ', 'g'))
             IS NOT DISTINCT FROM v_receipt_behavior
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

COMMENT ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text, text, text, uuid) IS
  'Refines one owned goal in place. Clears an SMS refine confirmation only when p_confirmation_message_sid is that pending inbound_message_sid. App refine passes null and leaves the confirmation. Overlay, proposal, blocker, and refresh protections stay.';

REVOKE ALL ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text, text, text, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text, text, text, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text, text, text, uuid) TO service_role;


-- Migration B: optional purpose on the existing refine and goal-operation functions,
-- plus an optional reviewed active roster for replacement confirmation.
-- Trailing defaults keep every current positional and named caller working.
-- Both new purpose arguments null means omitted. Omission preserves the stored
-- purpose on refine and the existing null creation state on insert.
-- overarching_objective and objective_posture have no column default and no
-- insert trigger. Omitted creation leaves both columns out of the INSERT,
-- which stores NULL. An explicit purpose writes the normalized pair.
-- An explicit none, declined, or deferred posture rejects nonempty purpose text.
-- v2_apply_goal_objective is unchanged and still discards that text for SMS.
-- A purpose-only edit is an explicit purpose that actually differs while the
-- action, applied title, and applied cadence stay the same. Only that case
-- skips the pending, overlay, and refresh rejections. It does not clear those
-- fields, does not clear an open question, and does not consume an SMS
-- confirmation. Omitted-purpose callers keep the existing guards.
-- An omitted roster preserves every existing operation. A supplied roster is
-- compared with the locked active set before any lifecycle write. Replay
-- compares the submitted roster with the receipt, not with the roster after
-- the successful replacement.
-- Drop the exact previous signatures in this same transaction. Do not CASCADE.
-- Apply this file as one transaction. In the Supabase SQL editor:
--   BEGIN;
--   -- this file
--   COMMIT;
-- NOTIFY is delivered at commit and reloads the PostgREST schema cache.
-- Until that reload, calls cached against the previous argument lists fail.
-- They do not partially apply.

DROP FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text
);

DROP FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid, text
);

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
  p_cadence_kind text DEFAULT NULL,
  p_objective_posture text DEFAULT NULL,
  p_objective_text text DEFAULT NULL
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
  v_purpose_omitted boolean := p_objective_posture IS NULL AND p_objective_text IS NULL;
  v_posture text := CASE
    WHEN v_purpose_omitted THEN NULL
    ELSE nullif(lower(trim(p_objective_posture)), '')
  END;
  -- Collapse every whitespace run first, then trim. Trimming first can leave a
  -- space that a leading tab or line break became. Whitespace-only text is null.
  v_purpose_text text := CASE
    WHEN v_purpose_omitted THEN NULL
    ELSE nullif(trim(regexp_replace(coalesce(p_objective_text, ''), '\s+', ' ', 'g')), '')
  END;
  v_applied_posture text;
  v_applied_purpose text;
  v_purpose_only boolean := false;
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
  v_purpose_historical boolean;
  v_purpose_complete boolean;
  v_purpose_evidence_ok boolean;
  v_action_changed boolean;
  v_title_changed boolean;
  v_cadence_changed boolean;
  v_purpose_changed boolean;
BEGIN
  IF v_clerk = ''
     OR p_commitment_id IS NULL
     OR v_request = ''
     OR char_length(v_request) > 128
     OR p_expected_updated_at IS NULL
     OR v_next = ''
     OR char_length(v_next) > 4000
     OR (p_title IS NOT NULL AND (v_title_requested = '' OR char_length(v_title_requested) > 200))
     OR (v_cadence_requested <> '' AND v_cadence_requested NOT IN ('daily', 'non_daily'))
     OR (NOT v_purpose_omitted AND v_posture IS NULL)
     OR (NOT v_purpose_omitted AND v_posture NOT IN ('established', 'achieved', 'none', 'declined', 'deferred'))
     OR (
       NOT v_purpose_omitted
       AND v_posture IN ('established', 'achieved')
       AND (v_purpose_text IS NULL OR char_length(v_purpose_text) < 2 OR char_length(v_purpose_text) > 500)
     )
     OR (
       NOT v_purpose_omitted
       AND v_posture IN ('none', 'declined', 'deferred')
       AND v_purpose_text IS NOT NULL
     ) THEN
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

    v_current := trim(regexp_replace(coalesce(v_row.behavior_statement, ''), '\s+', ' ', 'g'));
    v_applied_title := coalesce(v_title_requested, v_row.title);
    v_applied_cadence := CASE WHEN v_cadence_requested = '' THEN v_row.cadence_kind ELSE v_cadence_requested END;
    v_applied_posture := CASE WHEN v_purpose_omitted THEN v_row.objective_posture ELSE v_posture END;
    v_applied_purpose := CASE WHEN v_purpose_omitted THEN v_row.overarching_objective ELSE v_purpose_text END;
    -- Purpose-only is an explicit purpose that actually changes, with the
    -- action, applied title, and applied cadence all unchanged. Omitted
    -- purpose never takes this path, so legacy callers keep the guards.
    v_purpose_only :=
      NOT v_purpose_omitted
      AND (
        v_applied_posture IS DISTINCT FROM v_row.objective_posture
        OR v_applied_purpose IS DISTINCT FROM v_row.overarching_objective
      )
      AND v_next IS NOT DISTINCT FROM v_current
      AND v_applied_title IS NOT DISTINCT FROM v_row.title
      AND v_applied_cadence IS NOT DISTINCT FROM v_row.cadence_kind;

    IF NOT v_purpose_only AND v_pending_open THEN
      outcome := 'conflict_pending';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    IF NOT v_purpose_only AND v_overlay_open THEN
      outcome := 'conflict_temporary_overlay';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    IF NOT v_purpose_only AND v_refresh_open THEN
      outcome := 'conflict_refresh_session';
      commitment_id := v_row.id;
      current_behavior_statement := v_row.behavior_statement;
      current_updated_at := v_row.updated_at;
      current_deleted := v_row.member_deleted_at IS NOT NULL;
      RETURN NEXT;
      RETURN;
    END IF;

    v_same := v_next IS NOT DISTINCT FROM v_current
      AND v_applied_title IS NOT DISTINCT FROM v_row.title
      AND v_applied_cadence IS NOT DISTINCT FROM v_row.cadence_kind
      AND v_applied_posture IS NOT DISTINCT FROM v_row.objective_posture
      AND v_applied_purpose IS NOT DISTINCT FROM v_row.overarching_objective;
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
        SET behavior_statement = CASE WHEN v_purpose_only THEN c.behavior_statement ELSE v_next END,
            title = v_applied_title,
            cadence_kind = v_applied_cadence,
            overarching_objective = v_applied_purpose,
            objective_posture = v_applied_posture,
            updated_at = v_applied_at,
            pending_resolution_kind = CASE WHEN v_refine_pending AND NOT v_purpose_only THEN NULL ELSE c.pending_resolution_kind END,
            pending_resolution_created_at = CASE WHEN v_refine_pending AND NOT v_purpose_only THEN NULL ELSE c.pending_resolution_created_at END,
            pending_resolution_expires_at = CASE WHEN v_refine_pending AND NOT v_purpose_only THEN NULL ELSE c.pending_resolution_expires_at END,
            pending_resolution_payload = CASE WHEN v_refine_pending AND NOT v_purpose_only THEN NULL ELSE c.pending_resolution_payload END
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
        'behavior_statement', CASE WHEN v_purpose_only THEN v_row.behavior_statement ELSE v_next END,
        'title', to_jsonb(v_title_requested),
        'applied_title', v_applied_title,
        'previous_title', v_row.title,
        'cadence_kind', to_jsonb(CASE WHEN v_cadence_requested = '' THEN NULL ELSE v_cadence_requested END),
        'applied_cadence_kind', v_applied_cadence,
        'previous_cadence_kind', v_row.cadence_kind,
        'objective_posture', CASE WHEN v_purpose_omitted THEN 'null'::jsonb ELSE to_jsonb(v_posture) END,
        'objective_text', CASE WHEN v_purpose_omitted THEN 'null'::jsonb ELSE to_jsonb(v_purpose_text) END,
        'applied_objective_posture', to_jsonb(v_applied_posture),
        'previous_objective_posture', to_jsonb(v_row.objective_posture),
        'applied_objective_text', to_jsonb(v_applied_purpose),
        'previous_objective_text', to_jsonb(v_row.overarching_objective),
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
      behavior_statement := CASE WHEN v_purpose_only THEN v_row.behavior_statement ELSE v_next END;
      current_behavior_statement := CASE
        WHEN v_same OR v_purpose_only THEN v_row.behavior_statement
        ELSE v_next
      END;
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
     AND trim(regexp_replace(coalesce(v_event.payload_json->>'behavior_statement', ''), '\s+', ' ', 'g')) = v_next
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
     AND (
       (
         v_purpose_omitted
         AND NOT (v_event.payload_json ? 'objective_posture')
         AND NOT (v_event.payload_json ? 'objective_text')
         AND NOT (v_event.payload_json ? 'applied_objective_posture')
         AND NOT (v_event.payload_json ? 'previous_objective_posture')
         AND NOT (v_event.payload_json ? 'applied_objective_text')
         AND NOT (v_event.payload_json ? 'previous_objective_text')
       )
       OR (
         v_event.payload_json ? 'objective_posture'
         AND v_event.payload_json ? 'objective_text'
         AND (
           (
             v_purpose_omitted
             AND jsonb_typeof(v_event.payload_json->'objective_posture') = 'null'
             AND jsonb_typeof(v_event.payload_json->'objective_text') = 'null'
           )
           OR (
             NOT v_purpose_omitted
             AND jsonb_typeof(v_event.payload_json->'objective_posture') = 'string'
             AND v_event.payload_json->>'objective_posture' = v_posture
             AND (
               (v_purpose_text IS NULL AND jsonb_typeof(v_event.payload_json->'objective_text') = 'null')
               OR (
                 v_purpose_text IS NOT NULL
                 AND jsonb_typeof(v_event.payload_json->'objective_text') = 'string'
                 AND v_event.payload_json->>'objective_text' = v_purpose_text
               )
             )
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

    -- Purpose evidence is decided before any action, title, cadence, or
    -- purpose difference can count. A historical receipt has none of the
    -- six purpose keys. A new receipt must have all six, with string or
    -- JSON null values. An omitted request must show the same previous and
    -- applied purpose. An explicit request must match both the caller and
    -- the applied purpose.
    v_purpose_historical :=
      NOT (v_event.payload_json ? 'objective_posture')
      AND NOT (v_event.payload_json ? 'objective_text')
      AND NOT (v_event.payload_json ? 'applied_objective_posture')
      AND NOT (v_event.payload_json ? 'previous_objective_posture')
      AND NOT (v_event.payload_json ? 'applied_objective_text')
      AND NOT (v_event.payload_json ? 'previous_objective_text');
    v_purpose_complete :=
      v_event.payload_json ? 'objective_posture'
      AND v_event.payload_json ? 'objective_text'
      AND v_event.payload_json ? 'applied_objective_posture'
      AND v_event.payload_json ? 'previous_objective_posture'
      AND v_event.payload_json ? 'applied_objective_text'
      AND v_event.payload_json ? 'previous_objective_text'
      AND jsonb_typeof(v_event.payload_json->'objective_posture') IN ('string', 'null')
      AND jsonb_typeof(v_event.payload_json->'objective_text') IN ('string', 'null')
      AND jsonb_typeof(v_event.payload_json->'applied_objective_posture') IN ('string', 'null')
      AND jsonb_typeof(v_event.payload_json->'previous_objective_posture') IN ('string', 'null')
      AND jsonb_typeof(v_event.payload_json->'applied_objective_text') IN ('string', 'null')
      AND jsonb_typeof(v_event.payload_json->'previous_objective_text') IN ('string', 'null');
    v_purpose_evidence_ok := v_purpose_historical OR (
      v_purpose_complete
      AND (
        (
          v_purpose_omitted
          AND jsonb_typeof(v_event.payload_json->'objective_posture') = 'null'
          AND jsonb_typeof(v_event.payload_json->'objective_text') = 'null'
          AND v_event.payload_json->>'applied_objective_posture'
            IS NOT DISTINCT FROM v_event.payload_json->>'previous_objective_posture'
          AND v_event.payload_json->>'applied_objective_text'
            IS NOT DISTINCT FROM v_event.payload_json->>'previous_objective_text'
        )
        OR (
          NOT v_purpose_omitted
          AND jsonb_typeof(v_event.payload_json->'objective_posture') = 'string'
          AND v_event.payload_json->>'objective_posture' = v_posture
          AND (
            (
              v_purpose_text IS NULL
              AND jsonb_typeof(v_event.payload_json->'objective_text') = 'null'
            )
            OR (
              v_purpose_text IS NOT NULL
              AND jsonb_typeof(v_event.payload_json->'objective_text') = 'string'
              AND v_event.payload_json->>'objective_text' = v_purpose_text
            )
          )
          AND jsonb_typeof(v_event.payload_json->'objective_posture')
            IS NOT DISTINCT FROM jsonb_typeof(v_event.payload_json->'applied_objective_posture')
          AND (
            jsonb_typeof(v_event.payload_json->'objective_posture') = 'null'
            OR v_event.payload_json->>'objective_posture'
              IS NOT DISTINCT FROM v_event.payload_json->>'applied_objective_posture'
          )
          AND jsonb_typeof(v_event.payload_json->'objective_text')
            IS NOT DISTINCT FROM jsonb_typeof(v_event.payload_json->'applied_objective_text')
          AND (
            jsonb_typeof(v_event.payload_json->'objective_text') = 'null'
            OR v_event.payload_json->>'objective_text'
              IS NOT DISTINCT FROM v_event.payload_json->>'applied_objective_text'
          )
        )
      )
    );
    v_action_changed :=
      trim(regexp_replace(coalesce(v_receipt_previous, ''), '\s+', ' ', 'g'))
        IS DISTINCT FROM trim(regexp_replace(coalesce(v_receipt_behavior, ''), '\s+', ' ', 'g'));
    v_title_changed :=
      v_event.payload_json ? 'applied_title'
      AND v_event.payload_json->>'applied_title' IS DISTINCT FROM v_event.payload_json->>'previous_title';
    v_cadence_changed :=
      v_event.payload_json ? 'applied_cadence_kind'
      AND v_event.payload_json->>'applied_cadence_kind' IS DISTINCT FROM v_event.payload_json->>'previous_cadence_kind';
    v_purpose_changed :=
      NOT v_purpose_omitted
      AND v_purpose_complete
      AND (
        v_event.payload_json->>'applied_objective_posture'
          IS DISTINCT FROM v_event.payload_json->>'previous_objective_posture'
        OR v_event.payload_json->>'applied_objective_text'
          IS DISTINCT FROM v_event.payload_json->>'previous_objective_text'
      );

    IF v_receipt_expected IS NOT NULL
       AND v_receipt_updated_at IS NOT NULL
       AND v_receipt_expected IS NOT DISTINCT FROM p_expected_updated_at
       AND v_purpose_evidence_ok
       AND (
         (
           v_event.event_type = 'goal_refined'
           AND (v_action_changed OR v_title_changed OR v_cadence_changed OR v_purpose_changed)
         )
         OR (
           v_event.event_type = 'goal_refinement_unchanged'
           AND NOT v_action_changed
           AND NOT v_title_changed
           AND NOT v_cadence_changed
           AND NOT v_purpose_changed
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

CREATE OR REPLACE FUNCTION public.v2_apply_goal_operation(
  p_clerk_user_id text,
  p_operation text,
  p_request_id text,
  p_commitment_id uuid DEFAULT NULL,
  p_behavior_statement text DEFAULT NULL,
  p_title text DEFAULT NULL,
  p_expected_updated_at timestamptz DEFAULT NULL,
  p_incoming_commitment_id uuid DEFAULT NULL,
  p_incoming_expected_updated_at timestamptz DEFAULT NULL,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL,
  p_cadence_kind text DEFAULT NULL,
  p_objective_posture text DEFAULT NULL,
  p_objective_text text DEFAULT NULL,
  p_expected_active_roster jsonb DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  operation text,
  result_commitment_id uuid,
  result_incoming_commitment_id uuid,
  result_behavior_statement text,
  result_incoming_behavior_statement text,
  current_behavior_statement text,
  current_incoming_behavior_statement text,
  previous_behavior_statement text,
  goal_status text,
  current_goal_status text,
  incoming_goal_status text,
  current_incoming_goal_status text,
  current_deleted boolean,
  current_incoming_deleted boolean,
  current_active_count integer,
  result_updated_at timestamptz,
  current_updated_at timestamptz,
  result_incoming_updated_at timestamptz,
  current_incoming_updated_at timestamptz,
  applied_at timestamptz
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_apply_goal_operation$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_request text := trim(coalesce(p_request_id, ''));
  v_operation text := trim(coalesce(p_operation, ''));
  v_behavior_norm text := trim(regexp_replace(coalesce(p_behavior_statement, ''), '\s+', ' ', 'g'));
  v_title_norm text := trim(regexp_replace(coalesce(p_title, ''), '\s+', ' ', 'g'));
  v_cadence_requested text := lower(trim(coalesce(p_cadence_kind, '')));
  v_purpose_omitted boolean := p_objective_posture IS NULL AND p_objective_text IS NULL;
  v_posture text := CASE
    WHEN v_purpose_omitted THEN NULL
    ELSE nullif(lower(trim(p_objective_posture)), '')
  END;
  -- Collapse every whitespace run first, then trim. Trimming first can leave a
  -- space that a leading tab or line break became. Whitespace-only text is null.
  v_purpose_text text := CASE
    WHEN v_purpose_omitted THEN NULL
    ELSE nullif(trim(regexp_replace(coalesce(p_objective_text, ''), '\s+', ' ', 'g')), '')
  END;
  v_purpose_allowed boolean := v_operation IN ('create_active', 'create_saved')
    OR (v_operation = 'replace' AND p_incoming_commitment_id IS NULL);
  v_roster_norm jsonb := NULL;
  v_roster_item jsonb;
  v_roster_id text;
  v_roster_at timestamptz;
  v_roster_ids text[] := ARRAY[]::text[];
  v_applied_cadence text := NULL;
  v_text text;
  v_title text;
  v_lock text;
  v_key text;
  v_cap integer;
  v_active_count integer := NULL;
  v_row public.v2_commitment%ROWTYPE;
  v_incoming public.v2_commitment%ROWTYPE;
  v_event public.v2_commitment_event%ROWTYPE;
  v_primary public.v2_commitment%ROWTYPE;
  v_current_incoming public.v2_commitment%ROWTYPE;
  v_applied_at timestamptz;
  v_have_receipt boolean := false;
  v_primary_found boolean := false;
  v_incoming_found boolean := false;
  v_needs_close boolean := false;
  v_row_count integer := 0;
  v_constraint text;
  v_message text;
  v_payload jsonb;
  v_event_type text;
  v_result_outcome text;
  v_new_status text;
  v_ended_at timestamptz;
  v_deleted_at timestamptz;
  v_new_id uuid;
  v_result_id uuid;
  v_result_incoming_id uuid;
  v_result_behavior text;
  v_result_previous text;
  v_result_status text;
  v_result_incoming_status text;
  v_write_mode text;
  v_receipt_ok boolean := false;
  v_expected_ok boolean := false;
  v_incoming_expected_ok boolean := false;
  v_receipt_expected timestamptz;
  v_receipt_incoming_expected timestamptz;
  v_receipt_result_updated timestamptz;
  v_receipt_result_incoming_updated timestamptz;
  v_result_updated_at timestamptz;
  v_result_incoming_updated_at timestamptz;
  v_receipt_id uuid;
  v_receipt_incoming_id uuid;
  v_type_ok boolean := false;
BEGIN
  v_text := NULL;
  v_title := NULL;

  IF v_operation NOT IN (
       'create_active',
       'create_saved',
       'pause',
       'complete',
       'reactivate',
       'soft_delete',
       'replace'
     )
     OR v_clerk = ''
     OR v_request = ''
     OR char_length(v_request) > 128
     OR char_length(v_behavior_norm) > 4000
     OR char_length(v_title_norm) > 200 THEN
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_cadence_requested <> '' AND v_cadence_requested NOT IN ('daily', 'non_daily') THEN
    outcome := 'invalid_input';
    operation := v_operation;
    RETURN NEXT;
    RETURN;
  END IF;

  IF NOT v_purpose_omitted AND (
       NOT v_purpose_allowed
       OR v_posture IS NULL
       OR v_posture NOT IN ('established', 'achieved', 'none', 'declined', 'deferred')
       OR (
         v_posture IN ('established', 'achieved')
         AND (v_purpose_text IS NULL OR char_length(v_purpose_text) < 2 OR char_length(v_purpose_text) > 500)
       )
       OR (v_posture IN ('none', 'declined', 'deferred') AND v_purpose_text IS NOT NULL)
     ) THEN
    outcome := 'invalid_input';
    operation := v_operation;
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_expected_active_roster IS NOT NULL THEN
    IF jsonb_typeof(p_expected_active_roster) IS DISTINCT FROM 'array' THEN
      outcome := 'invalid_input';
      operation := v_operation;
      RETURN NEXT;
      RETURN;
    END IF;
    BEGIN
      FOR v_roster_item IN
        SELECT value FROM jsonb_array_elements(p_expected_active_roster)
      LOOP
        IF jsonb_typeof(v_roster_item) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'goal_roster_invalid' USING ERRCODE = 'invalid_text_representation';
        END IF;
        IF (SELECT count(*) FROM jsonb_object_keys(v_roster_item)) IS DISTINCT FROM 2
           OR NOT (v_roster_item ? 'id')
           OR NOT (v_roster_item ? 'updated_at')
           OR jsonb_typeof(v_roster_item->'id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_roster_item->'updated_at') IS DISTINCT FROM 'string'
           OR (v_roster_item->>'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN
          RAISE EXCEPTION 'goal_roster_invalid' USING ERRCODE = 'invalid_text_representation';
        END IF;
        v_roster_id := lower(v_roster_item->>'id');
        v_roster_at := (v_roster_item->>'updated_at')::timestamptz;
        IF v_roster_id = ANY (v_roster_ids) OR v_roster_at IS NULL THEN
          RAISE EXCEPTION 'goal_roster_invalid' USING ERRCODE = 'invalid_text_representation';
        END IF;
        v_roster_ids := array_append(v_roster_ids, v_roster_id);
        v_roster_norm := coalesce(v_roster_norm, '[]'::jsonb) || jsonb_build_array(
          jsonb_build_object(
            'id', v_roster_id,
            'updated_at', to_jsonb(to_char(v_roster_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
          )
        );
      END LOOP;
      SELECT coalesce(jsonb_agg(item ORDER BY item->>'id'), '[]'::jsonb)
      INTO v_roster_norm
      FROM jsonb_array_elements(coalesce(v_roster_norm, '[]'::jsonb)) AS item;
    EXCEPTION
      WHEN invalid_text_representation
        OR invalid_parameter_value
        OR datetime_field_overflow
        OR invalid_datetime_format
        OR invalid_time_zone_displacement_value THEN
        outcome := 'invalid_input';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
    END;
  END IF;

  IF v_operation IN ('create_active', 'create_saved') THEN
    IF p_commitment_id IS NOT NULL
       OR p_incoming_commitment_id IS NOT NULL
       OR p_expected_updated_at IS NOT NULL
       OR p_incoming_expected_updated_at IS NOT NULL
       OR v_behavior_norm = ''
       OR v_title_norm = '' THEN
      outcome := 'invalid_input';
      operation := v_operation;
      RETURN NEXT;
      RETURN;
    END IF;
    v_text := v_behavior_norm;
    v_title := v_title_norm;
  ELSIF v_operation IN ('pause', 'complete', 'reactivate', 'soft_delete') THEN
    IF p_commitment_id IS NULL
       OR p_expected_updated_at IS NULL
       OR p_incoming_commitment_id IS NOT NULL
       OR p_incoming_expected_updated_at IS NOT NULL
       OR v_behavior_norm <> ''
       OR v_title_norm <> '' THEN
      outcome := 'invalid_input';
      operation := v_operation;
      RETURN NEXT;
      RETURN;
    END IF;
  ELSIF v_operation = 'replace' THEN
    IF p_commitment_id IS NULL
       OR p_expected_updated_at IS NULL
       OR p_commitment_id IS NOT DISTINCT FROM p_incoming_commitment_id THEN
      outcome := 'invalid_input';
      operation := v_operation;
      RETURN NEXT;
      RETURN;
    END IF;
    IF p_incoming_commitment_id IS NULL THEN
      IF p_incoming_expected_updated_at IS NOT NULL
         OR v_behavior_norm = ''
         OR v_title_norm = '' THEN
        outcome := 'invalid_input';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
      END IF;
      v_text := v_behavior_norm;
      v_title := v_title_norm;
    ELSE
      IF p_incoming_expected_updated_at IS NULL
         OR v_behavior_norm <> ''
         OR v_title_norm <> '' THEN
        outcome := 'invalid_input';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(
       p_turn_message_sid, p_turn_token, 240, v_clerk
     ) THEN
    outcome := 'turn_lost';
    operation := v_operation;
    RETURN NEXT;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    outcome := 'account_deletion_blocked';
    operation := v_operation;
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_lock <> 'ok' THEN
    outcome := 'invalid_input';
    operation := v_operation;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Operation is not part of the key. Reusing the request id for another
  -- operation, goal, text, title, or expected version conflicts.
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
    PERFORM 1
    FROM public.v2_commitment AS c
    WHERE c.clerk_user_id = v_clerk
      AND c.status = 'active'
      AND c.member_deleted_at IS NULL
    ORDER BY c.id
    FOR UPDATE;

    SELECT count(*)::integer
    INTO v_active_count
    FROM public.v2_commitment AS c
    WHERE c.clerk_user_id = v_clerk
      AND c.status = 'active'
      AND c.member_deleted_at IS NULL;

    IF v_operation IN ('create_active', 'reactivate', 'replace') THEN
      v_cap := public.v2_coached_goal_cap();
      IF v_cap IS NULL OR v_cap < 1 THEN
        RAISE EXCEPTION 'v2_coached_goal_cap_invalid';
      END IF;
    END IF;

    IF p_commitment_id IS NOT NULL THEN
      SELECT c.*
      INTO v_row
      FROM public.v2_commitment AS c
      WHERE c.id = p_commitment_id
        AND c.clerk_user_id = v_clerk
      FOR UPDATE;

      IF NOT FOUND THEN
        outcome := 'not_found';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;

    IF p_incoming_commitment_id IS NOT NULL THEN
      SELECT c.*
      INTO v_incoming
      FROM public.v2_commitment AS c
      WHERE c.id = p_incoming_commitment_id
        AND c.clerk_user_id = v_clerk
      FOR UPDATE;

      IF NOT FOUND THEN
        outcome := 'not_found';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;

    v_write_mode := NULL;
    v_new_status := NULL;
    v_ended_at := NULL;
    v_deleted_at := NULL;
    v_event_type := NULL;
    v_result_outcome := NULL;
    v_result_id := NULL;
    v_result_incoming_id := NULL;
    v_result_behavior := NULL;
    v_result_previous := NULL;
    v_result_status := NULL;
    v_result_incoming_status := NULL;

    IF p_expected_active_roster IS NOT NULL THEN
      IF EXISTS (
        WITH live AS (
          SELECT c.id::text AS id, c.updated_at
          FROM public.v2_commitment AS c
          WHERE c.clerk_user_id = v_clerk
            AND c.status = 'active'
            AND c.member_deleted_at IS NULL
        ),
        expected AS (
          SELECT item->>'id' AS id, (item->>'updated_at')::timestamptz AS updated_at
          FROM jsonb_array_elements(v_roster_norm) AS item
        )
        SELECT 1
        FROM live AS l
        FULL OUTER JOIN expected AS e ON e.id = l.id
        WHERE l.id IS NULL
           OR e.id IS NULL
           OR l.updated_at IS DISTINCT FROM e.updated_at
      ) THEN
        outcome := 'conflict_stale';
        operation := v_operation;
        current_active_count := v_active_count;
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;

    IF v_operation IN ('pause', 'complete', 'reactivate', 'soft_delete', 'replace') THEN
      IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        outcome := 'conflict_stale';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;

    IF v_operation = 'replace' AND p_incoming_commitment_id IS NOT NULL THEN
      IF v_incoming.updated_at IS DISTINCT FROM p_incoming_expected_updated_at THEN
        outcome := 'conflict_stale';
        operation := v_operation;
        result_commitment_id := v_incoming.id;
        current_behavior_statement := v_incoming.behavior_statement;
        current_goal_status := v_incoming.status;
        current_active_count := v_active_count;
        current_updated_at := v_incoming.updated_at;
        current_deleted := v_incoming.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;

    IF v_operation IN ('create_active', 'create_saved')
       OR (v_operation = 'replace' AND p_incoming_commitment_id IS NULL) THEN
      v_applied_cadence := CASE WHEN v_cadence_requested = '' THEN 'daily' ELSE v_cadence_requested END;
    ELSIF v_operation = 'replace' AND p_incoming_commitment_id IS NOT NULL THEN
      IF v_cadence_requested <> '' AND v_incoming.cadence_kind IS DISTINCT FROM v_cadence_requested THEN
        outcome := 'invalid_input';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
      END IF;
      v_applied_cadence := v_incoming.cadence_kind;
    ELSIF p_commitment_id IS NOT NULL THEN
      IF v_cadence_requested <> '' AND v_row.cadence_kind IS DISTINCT FROM v_cadence_requested THEN
        outcome := 'invalid_input';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
      END IF;
      v_applied_cadence := v_row.cadence_kind;
    END IF;

    IF p_commitment_id IS NOT NULL THEN
      v_needs_close :=
        nullif(trim(coalesce(v_row.pending_resolution_kind, '')), '') IS NOT NULL
        OR (
          nullif(trim(coalesce(v_row.adaptive_proposal_text, '')), '') IS NOT NULL
          AND v_row.adaptive_proposal_expires_at IS NOT NULL
          AND v_row.adaptive_proposal_expires_at > clock_timestamp()
        )
        OR (
          v_row.blocker_capture_expires_at IS NOT NULL
          AND v_row.blocker_capture_expires_at > clock_timestamp()
        )
        OR (
          nullif(trim(coalesce(v_row.adaptive_ask_text, '')), '') IS NOT NULL
          AND v_row.adaptive_ask_expires_at IS NOT NULL
          AND v_row.adaptive_ask_expires_at > clock_timestamp()
        )
        OR (
          v_row.refresh_session IS NOT NULL
          AND v_row.refresh_session <> 'null'::jsonb
        );
    END IF;

    IF v_operation = 'create_active' THEN
      IF v_active_count >= v_cap THEN
        outcome := 'capacity_reached';
        operation := v_operation;
        current_active_count := v_active_count;
        RETURN NEXT;
        RETURN;
      END IF;
      v_write_mode := 'insert_active';
      v_result_outcome := 'created';
      v_event_type := 'goal_created_active';
      v_result_status := 'active';
      v_result_behavior := v_text;
      v_result_previous := NULL;
    ELSIF v_operation = 'create_saved' THEN
      v_write_mode := 'insert_saved';
      v_result_outcome := 'created';
      v_event_type := 'goal_created_saved';
      v_result_status := 'paused';
      v_result_behavior := v_text;
      v_result_previous := NULL;
    ELSIF v_operation = 'pause' THEN
      IF v_row.member_deleted_at IS NOT NULL THEN
        outcome := 'conflict_deleted';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
      IF v_row.status = 'paused' AND NOT v_needs_close THEN
        v_write_mode := 'unchanged';
        v_result_outcome := 'unchanged';
        v_event_type := 'goal_operation_unchanged';
        v_result_id := v_row.id;
        v_result_status := 'paused';
        v_result_behavior := v_row.behavior_statement;
      ELSIF v_row.status IN ('active', 'paused') THEN
        v_write_mode := 'transition';
        v_new_status := 'paused';
        v_ended_at := CASE
          WHEN v_row.status = 'active' THEN NULL
          ELSE v_row.ended_at
        END;
        v_deleted_at := NULL;
        v_result_outcome := 'paused';
        v_event_type := 'goal_paused';
        v_result_id := v_row.id;
        v_result_status := 'paused';
        v_result_behavior := v_row.behavior_statement;
      ELSE
        outcome := 'conflict_status';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
    ELSIF v_operation = 'complete' THEN
      IF v_row.member_deleted_at IS NOT NULL THEN
        outcome := 'conflict_deleted';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
      IF v_row.status = 'completed' AND NOT v_needs_close THEN
        v_write_mode := 'unchanged';
        v_result_outcome := 'unchanged';
        v_event_type := 'goal_operation_unchanged';
        v_result_id := v_row.id;
        v_result_status := 'completed';
        v_result_behavior := v_row.behavior_statement;
      ELSIF v_row.status IN ('active', 'paused', 'completed') THEN
        v_write_mode := 'transition';
        v_new_status := 'completed';
        v_ended_at := v_row.ended_at;
        v_deleted_at := NULL;
        v_result_outcome := 'completed';
        v_event_type := 'goal_completed_by_member';
        v_result_id := v_row.id;
        v_result_status := 'completed';
        v_result_behavior := v_row.behavior_statement;
      ELSE
        outcome := 'conflict_status';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
    ELSIF v_operation = 'reactivate' THEN
      IF v_row.member_deleted_at IS NOT NULL THEN
        outcome := 'conflict_deleted';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
      IF v_row.status = 'active' THEN
        v_write_mode := 'unchanged';
        v_result_outcome := 'unchanged';
        v_event_type := 'goal_operation_unchanged';
        v_result_id := v_row.id;
        v_result_status := 'active';
        v_result_behavior := v_row.behavior_statement;
      ELSIF v_row.status IN ('paused', 'completed', 'abandoned', 'superseded') THEN
        IF v_active_count >= v_cap THEN
          outcome := 'capacity_reached';
          operation := v_operation;
          result_commitment_id := v_row.id;
          current_behavior_statement := v_row.behavior_statement;
          current_goal_status := v_row.status;
          current_active_count := v_active_count;
          current_updated_at := v_row.updated_at;
          current_deleted := v_row.member_deleted_at IS NOT NULL;
          RETURN NEXT;
          RETURN;
        END IF;
        v_write_mode := 'transition';
        v_new_status := 'active';
        v_ended_at := NULL;
        v_deleted_at := NULL;
        v_result_outcome := 'reactivated';
        v_event_type := 'goal_reactivated';
        v_result_id := v_row.id;
        v_result_status := 'active';
        v_result_behavior := v_row.behavior_statement;
      ELSE
        outcome := 'conflict_status';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
    ELSIF v_operation = 'soft_delete' THEN
      IF v_row.status = 'proposed' THEN
        outcome := 'conflict_status';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
      IF v_row.member_deleted_at IS NOT NULL AND NOT v_needs_close THEN
        v_write_mode := 'unchanged';
        v_result_outcome := 'unchanged';
        v_event_type := 'goal_operation_unchanged';
        v_result_id := v_row.id;
        v_result_status := v_row.status;
        v_result_behavior := v_row.behavior_statement;
      ELSIF v_row.status IN ('active', 'paused', 'completed', 'abandoned', 'superseded')
            OR v_row.member_deleted_at IS NOT NULL THEN
        v_write_mode := 'transition';
        v_new_status := CASE WHEN v_row.status = 'active' THEN 'paused' ELSE v_row.status END;
        v_ended_at := CASE
          WHEN v_row.status = 'active' THEN NULL
          ELSE v_row.ended_at
        END;
        v_deleted_at := coalesce(v_row.member_deleted_at, NULL);
        v_result_outcome := 'deleted';
        v_event_type := 'goal_soft_deleted';
        v_result_id := v_row.id;
        v_result_status := v_new_status;
        v_result_behavior := v_row.behavior_statement;
      ELSE
        outcome := 'conflict_status';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
    ELSIF v_operation = 'replace' THEN
      IF v_row.member_deleted_at IS NOT NULL OR v_row.status IS DISTINCT FROM 'active' THEN
        outcome := CASE
          WHEN v_row.member_deleted_at IS NOT NULL THEN 'conflict_deleted'
          ELSE 'conflict_status'
        END;
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
      IF p_incoming_commitment_id IS NOT NULL THEN
        IF v_incoming.member_deleted_at IS NOT NULL THEN
          outcome := 'conflict_deleted';
          operation := v_operation;
          result_commitment_id := v_incoming.id;
          current_goal_status := v_incoming.status;
          current_active_count := v_active_count;
          current_updated_at := v_incoming.updated_at;
          current_deleted := v_incoming.member_deleted_at IS NOT NULL;
          RETURN NEXT;
          RETURN;
        END IF;
        IF v_incoming.status NOT IN ('paused', 'completed', 'abandoned', 'superseded') THEN
          outcome := 'conflict_status';
          operation := v_operation;
          result_commitment_id := v_incoming.id;
          current_behavior_statement := v_incoming.behavior_statement;
          current_goal_status := v_incoming.status;
          current_active_count := v_active_count;
          current_updated_at := v_incoming.updated_at;
          current_deleted := v_incoming.member_deleted_at IS NOT NULL;
          RETURN NEXT;
          RETURN;
        END IF;
        v_write_mode := 'replace_existing';
        v_result_behavior := v_incoming.behavior_statement;
        v_result_incoming_id := v_incoming.id;
      ELSE
        v_write_mode := 'replace_new';
        v_result_behavior := v_text;
      END IF;
      IF v_active_count > v_cap THEN
        outcome := 'capacity_reached';
        operation := v_operation;
        result_commitment_id := v_row.id;
        current_behavior_statement := v_row.behavior_statement;
        current_goal_status := v_row.status;
        current_active_count := v_active_count;
        current_updated_at := v_row.updated_at;
        current_deleted := v_row.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
      END IF;
      v_result_outcome := 'replaced';
      v_event_type := 'goal_replaced';
      v_result_id := v_row.id;
      v_result_previous := v_row.behavior_statement;
      v_result_status := 'paused';
      v_result_incoming_status := 'active';
    END IF;

    BEGIN
      IF public.sms_account_deletion_member_blocked(v_clerk) THEN
        outcome := 'account_deletion_blocked';
        operation := v_operation;
        RETURN NEXT;
        RETURN;
      END IF;

      v_applied_at := clock_timestamp();

      IF v_write_mode = 'insert_active' OR v_write_mode = 'insert_saved' THEN
        -- Omitted purpose keeps the original column list. These columns have no
        -- default and no insert trigger, so leaving them out stores NULL today.
        IF v_purpose_omitted THEN
          INSERT INTO public.v2_commitment (
            clerk_user_id,
            status,
            title,
            commitment_type,
            behavior_statement,
            cadence_kind,
            reachability_window,
            source,
            started_at,
            ended_at,
            created_at,
            updated_at,
            member_deleted_at
          ) VALUES (
            v_clerk,
            v_result_status,
            v_title,
            'accountability',
            v_text,
            v_applied_cadence,
            '{}'::jsonb,
            'member_goal',
            v_applied_at,
            NULL,
            v_applied_at,
            v_applied_at,
            NULL
          )
          RETURNING id INTO v_new_id;
        ELSE
          INSERT INTO public.v2_commitment (
            clerk_user_id,
            status,
            title,
            commitment_type,
            behavior_statement,
            cadence_kind,
            overarching_objective,
            objective_posture,
            reachability_window,
            source,
            started_at,
            ended_at,
            created_at,
            updated_at,
            member_deleted_at
          ) VALUES (
            v_clerk,
            v_result_status,
            v_title,
            'accountability',
            v_text,
            v_applied_cadence,
            v_purpose_text,
            v_posture,
            '{}'::jsonb,
            'member_goal',
            v_applied_at,
            NULL,
            v_applied_at,
            v_applied_at,
            NULL
          )
          RETURNING id INTO v_new_id;
        END IF;

        v_result_id := v_new_id;
      ELSIF v_write_mode = 'transition' THEN
        IF v_operation = 'pause' AND v_row.status = 'active' THEN
          v_ended_at := v_applied_at;
        ELSIF v_operation = 'complete' AND v_row.ended_at IS NULL THEN
          v_ended_at := v_applied_at;
        ELSIF v_operation = 'soft_delete' AND v_row.status = 'active' THEN
          v_ended_at := v_applied_at;
          v_deleted_at := v_applied_at;
        ELSIF v_operation = 'soft_delete' THEN
          v_deleted_at := coalesce(v_row.member_deleted_at, v_applied_at);
        END IF;

        UPDATE public.v2_commitment AS c
        SET status = v_new_status,
            ended_at = v_ended_at,
            updated_at = v_applied_at,
            member_deleted_at = v_deleted_at,
            accountability_phase = 'active_accountability',
            reactivation_entered_at = NULL,
            reactivation_last_sent_at = NULL,
            reactivation_entry_reason_code = NULL,
            pending_resolution_kind = NULL,
            pending_resolution_expires_at = CASE
              WHEN c.pending_resolution_expires_at > v_applied_at THEN v_applied_at
              ELSE c.pending_resolution_expires_at
            END,
            adaptive_proposal_expires_at = CASE
              WHEN c.adaptive_proposal_expires_at > v_applied_at THEN v_applied_at
              ELSE c.adaptive_proposal_expires_at
            END,
            adaptive_ask_expires_at = CASE
              WHEN c.adaptive_ask_expires_at > v_applied_at
               AND nullif(trim(coalesce(c.adaptive_ask_text, '')), '') IS NOT NULL
              THEN v_applied_at
              ELSE c.adaptive_ask_expires_at
            END,
            blocker_capture_expires_at = CASE
              WHEN c.blocker_capture_expires_at > v_applied_at THEN v_applied_at
              ELSE c.blocker_capture_expires_at
            END,
            refresh_session = CASE
              WHEN c.refresh_session IS NOT NULL AND c.refresh_session <> 'null'::jsonb THEN NULL
              ELSE c.refresh_session
            END
        WHERE c.id = v_row.id
          AND c.clerk_user_id = v_clerk
          AND c.updated_at IS NOT DISTINCT FROM p_expected_updated_at;

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        IF v_row_count = 0 THEN
          outcome := 'conflict_stale';
          operation := v_operation;
          result_commitment_id := v_row.id;
          current_behavior_statement := v_row.behavior_statement;
          current_goal_status := v_row.status;
          current_active_count := v_active_count;
          current_updated_at := v_row.updated_at;
          current_deleted := v_row.member_deleted_at IS NOT NULL;
          RETURN NEXT;
          RETURN;
        END IF;
      ELSIF v_write_mode = 'replace_existing' OR v_write_mode = 'replace_new' THEN
        UPDATE public.v2_commitment AS c
        SET status = 'paused',
            ended_at = v_applied_at,
            updated_at = v_applied_at,
            accountability_phase = 'active_accountability',
            reactivation_entered_at = NULL,
            reactivation_last_sent_at = NULL,
            reactivation_entry_reason_code = NULL,
            pending_resolution_kind = NULL,
            pending_resolution_expires_at = CASE
              WHEN c.pending_resolution_expires_at > v_applied_at THEN v_applied_at
              ELSE c.pending_resolution_expires_at
            END,
            adaptive_proposal_expires_at = CASE
              WHEN c.adaptive_proposal_expires_at > v_applied_at THEN v_applied_at
              ELSE c.adaptive_proposal_expires_at
            END,
            adaptive_ask_expires_at = CASE
              WHEN c.adaptive_ask_expires_at > v_applied_at
               AND nullif(trim(coalesce(c.adaptive_ask_text, '')), '') IS NOT NULL
              THEN v_applied_at
              ELSE c.adaptive_ask_expires_at
            END,
            blocker_capture_expires_at = CASE
              WHEN c.blocker_capture_expires_at > v_applied_at THEN v_applied_at
              ELSE c.blocker_capture_expires_at
            END,
            refresh_session = CASE
              WHEN c.refresh_session IS NOT NULL AND c.refresh_session <> 'null'::jsonb THEN NULL
              ELSE c.refresh_session
            END
        WHERE c.id = v_row.id
          AND c.clerk_user_id = v_clerk
          AND c.status = 'active'
          AND c.member_deleted_at IS NULL
          AND c.updated_at IS NOT DISTINCT FROM p_expected_updated_at;

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        IF v_row_count = 0 THEN
          outcome := 'conflict_stale';
          operation := v_operation;
          result_commitment_id := v_row.id;
          current_behavior_statement := v_row.behavior_statement;
          current_goal_status := v_row.status;
          current_active_count := v_active_count;
          current_updated_at := v_row.updated_at;
          current_deleted := v_row.member_deleted_at IS NOT NULL;
          RETURN NEXT;
          RETURN;
        END IF;

        IF v_write_mode = 'replace_new' THEN
          IF v_purpose_omitted THEN
            INSERT INTO public.v2_commitment (
              clerk_user_id,
              status,
              title,
              commitment_type,
              behavior_statement,
              cadence_kind,
              reachability_window,
              source,
              started_at,
              ended_at,
              created_at,
              updated_at,
              member_deleted_at
            ) VALUES (
              v_clerk,
              'active',
              v_title,
              'accountability',
              v_text,
              v_applied_cadence,
              '{}'::jsonb,
              'member_goal',
              v_applied_at,
              NULL,
              v_applied_at,
              v_applied_at,
              NULL
            )
            RETURNING id INTO v_new_id;
          ELSE
            INSERT INTO public.v2_commitment (
              clerk_user_id,
              status,
              title,
              commitment_type,
              behavior_statement,
              cadence_kind,
              overarching_objective,
              objective_posture,
              reachability_window,
              source,
              started_at,
              ended_at,
              created_at,
              updated_at,
              member_deleted_at
            ) VALUES (
              v_clerk,
              'active',
              v_title,
              'accountability',
              v_text,
              v_applied_cadence,
              v_purpose_text,
              v_posture,
              '{}'::jsonb,
              'member_goal',
              v_applied_at,
              NULL,
              v_applied_at,
              v_applied_at,
              NULL
            )
            RETURNING id INTO v_new_id;
          END IF;
          v_result_incoming_id := v_new_id;
        ELSE
          UPDATE public.v2_commitment AS c
          SET status = 'active',
              ended_at = NULL,
              updated_at = v_applied_at,
              accountability_phase = 'active_accountability',
              reactivation_entered_at = NULL,
              reactivation_last_sent_at = NULL,
              reactivation_entry_reason_code = NULL,
              pending_resolution_kind = NULL,
              pending_resolution_expires_at = CASE
                WHEN c.pending_resolution_expires_at > v_applied_at THEN v_applied_at
                ELSE c.pending_resolution_expires_at
              END,
              adaptive_proposal_expires_at = CASE
                WHEN c.adaptive_proposal_expires_at > v_applied_at THEN v_applied_at
                ELSE c.adaptive_proposal_expires_at
              END,
              adaptive_ask_expires_at = CASE
                WHEN c.adaptive_ask_expires_at > v_applied_at
                 AND nullif(trim(coalesce(c.adaptive_ask_text, '')), '') IS NOT NULL
                THEN v_applied_at
                ELSE c.adaptive_ask_expires_at
              END,
              blocker_capture_expires_at = CASE
                WHEN c.blocker_capture_expires_at > v_applied_at THEN v_applied_at
                ELSE c.blocker_capture_expires_at
              END,
              refresh_session = CASE
                WHEN c.refresh_session IS NOT NULL AND c.refresh_session <> 'null'::jsonb THEN NULL
                ELSE c.refresh_session
              END
          WHERE c.id = v_incoming.id
            AND c.clerk_user_id = v_clerk
            AND c.status IN ('paused', 'completed', 'abandoned', 'superseded')
            AND c.member_deleted_at IS NULL
            AND c.updated_at IS NOT DISTINCT FROM p_incoming_expected_updated_at;

          GET DIAGNOSTICS v_row_count = ROW_COUNT;
          IF v_row_count = 0 THEN
            RAISE EXCEPTION 'goal_operation_rolled_back_stale';
          END IF;
        END IF;
      END IF;

      -- Clear an outstanding question for a real transition, and for an unchanged
      -- pause, completion, or delete that can still be holding a leftover question.
      -- No insert. Question text and conversation history stay. Another goal is untouched.
      -- An already-active unchanged reactivate does not enter this branch.
      IF v_write_mode IN ('transition', 'replace_existing', 'replace_new')
         OR (
           v_write_mode = 'unchanged'
           AND v_operation IN ('pause', 'complete', 'soft_delete')
         ) THEN
        UPDATE public.v2_commitment_sms_thread_memory AS m
        SET open_question_pending = false,
            updated_at = v_applied_at
        WHERE m.commitment_id = v_result_id
          AND m.clerk_user_id = v_clerk
          AND m.open_question_pending = true;

        IF v_write_mode IN ('replace_existing', 'replace_new') THEN
          UPDATE public.v2_commitment_sms_thread_memory AS m
          SET open_question_pending = false,
              updated_at = v_applied_at
          WHERE m.commitment_id = v_result_incoming_id
            AND m.clerk_user_id = v_clerk
            AND m.open_question_pending = true;
        END IF;
      END IF;

      v_result_updated_at := CASE
        WHEN v_write_mode = 'unchanged' THEN v_row.updated_at
        ELSE v_applied_at
      END;
      v_result_incoming_updated_at := CASE
        WHEN v_result_incoming_id IS NULL THEN NULL
        ELSE v_applied_at
      END;

      -- to_jsonb keeps SQL nulls as JSON null. jsonb_build_object must not drop them,
      -- or a successful write would fail its own replay check.
      v_payload := jsonb_build_object(
        'operation', v_operation,
        'request_id', v_request,
        'clerk_user_id', v_clerk,
        'commitment_id', to_jsonb(p_commitment_id),
        'incoming_commitment_id', to_jsonb(p_incoming_commitment_id),
        'behavior_statement', to_jsonb(v_text),
        'title', to_jsonb(v_title),
        'expected_updated_at', to_jsonb(p_expected_updated_at),
        'incoming_expected_updated_at', to_jsonb(p_incoming_expected_updated_at),
        'result_outcome', v_result_outcome,
        'result_commitment_id', v_result_id,
        'result_incoming_commitment_id', to_jsonb(v_result_incoming_id),
        'result_behavior_statement', CASE
          WHEN v_write_mode IN ('replace_existing', 'replace_new') THEN v_row.behavior_statement
          ELSE v_result_behavior
        END,
        'result_incoming_behavior_statement', to_jsonb(CASE
          WHEN v_write_mode IN ('replace_existing', 'replace_new') THEN v_result_behavior
          ELSE NULL
        END),
        'result_previous_behavior_statement', to_jsonb(v_result_previous),
        'result_goal_status', v_result_status,
        'result_incoming_goal_status', to_jsonb(v_result_incoming_status),
        'result_updated_at', to_jsonb(v_result_updated_at),
        'result_incoming_updated_at', to_jsonb(v_result_incoming_updated_at),
        'cadence_kind', to_jsonb(CASE WHEN v_cadence_requested = '' THEN NULL ELSE v_cadence_requested END),
        'applied_cadence_kind', to_jsonb(v_applied_cadence),
        'objective_posture', CASE WHEN v_purpose_omitted THEN 'null'::jsonb ELSE to_jsonb(v_posture) END,
        'objective_text', CASE WHEN v_purpose_omitted THEN 'null'::jsonb ELSE to_jsonb(v_purpose_text) END,
        'expected_active_roster', CASE
          WHEN p_expected_active_roster IS NULL THEN 'null'::jsonb
          ELSE v_roster_norm
        END,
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
        v_result_id,
        v_event_type,
        'server',
        v_key,
        v_payload,
        v_applied_at
      );

      IF v_write_mode IN ('replace_existing', 'replace_new') THEN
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
          v_result_incoming_id,
          'goal_replaced',
          'server',
          v_key || ':incoming',
          v_payload || jsonb_build_object('role', 'incoming'),
          v_applied_at
        );
      END IF;

      SELECT count(*)::integer
      INTO v_active_count
      FROM public.v2_commitment AS c
      WHERE c.clerk_user_id = v_clerk
        AND c.status = 'active'
        AND c.member_deleted_at IS NULL;

      outcome := v_result_outcome;
      operation := v_operation;
      result_commitment_id := v_result_id;
      result_incoming_commitment_id := v_result_incoming_id;
      result_behavior_statement := CASE
        WHEN v_write_mode IN ('replace_existing', 'replace_new') THEN v_row.behavior_statement
        ELSE v_result_behavior
      END;
      result_incoming_behavior_statement := CASE
        WHEN v_write_mode IN ('replace_existing', 'replace_new') THEN v_result_behavior
        ELSE NULL
      END;
      current_behavior_statement := CASE
        WHEN v_write_mode IN ('replace_existing', 'replace_new') THEN v_row.behavior_statement
        ELSE v_result_behavior
      END;
      current_incoming_behavior_statement := CASE
        WHEN v_write_mode IN ('replace_existing', 'replace_new') THEN v_result_behavior
        ELSE NULL
      END;
      previous_behavior_statement := v_result_previous;
      goal_status := v_result_status;
      current_goal_status := v_result_status;
      incoming_goal_status := v_result_incoming_status;
      current_incoming_goal_status := v_result_incoming_status;
      current_deleted := CASE
        WHEN v_write_mode IN ('insert_active', 'insert_saved') THEN false
        WHEN v_operation = 'soft_delete' THEN true
        ELSE v_row.member_deleted_at IS NOT NULL
      END;
      current_incoming_deleted := CASE
        WHEN v_result_incoming_id IS NULL THEN NULL
        ELSE false
      END;
      current_active_count := v_active_count;
      result_updated_at := v_result_updated_at;
      current_updated_at := v_result_updated_at;
      result_incoming_updated_at := v_result_incoming_updated_at;
      current_incoming_updated_at := v_result_incoming_updated_at;
      applied_at := v_applied_at;
      RETURN NEXT;
      RETURN;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint = 'uq_v2_commitment_one_active_per_user' THEN
          outcome := 'conflict_single_active';
          operation := v_operation;
          current_active_count := v_active_count;
          RETURN NEXT;
          RETURN;
        END IF;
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
      WHEN raise_exception THEN
        GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
        IF v_message IS DISTINCT FROM 'goal_operation_rolled_back_stale' THEN
          RAISE;
        END IF;
        outcome := 'conflict_stale';
        operation := v_operation;
        result_commitment_id := v_incoming.id;
        current_behavior_statement := v_incoming.behavior_statement;
        current_goal_status := v_incoming.status;
        current_active_count := v_active_count;
        current_updated_at := v_incoming.updated_at;
        current_deleted := v_incoming.member_deleted_at IS NOT NULL;
        RETURN NEXT;
        RETURN;
    END;
  END IF;

  v_receipt_ok := false;
  IF v_event.clerk_user_id IS NOT DISTINCT FROM v_clerk
     AND v_event.source = 'server'
     AND v_event.payload_json IS NOT NULL
     AND jsonb_typeof(v_event.payload_json) = 'object'
     AND jsonb_typeof(v_event.payload_json->'operation') = 'string'
     AND v_event.payload_json->>'operation' = v_operation
     AND jsonb_typeof(v_event.payload_json->'request_id') = 'string'
     AND v_event.payload_json->>'request_id' = v_request
     AND jsonb_typeof(v_event.payload_json->'clerk_user_id') = 'string'
     AND v_event.payload_json->>'clerk_user_id' = v_clerk
     AND jsonb_typeof(v_event.payload_json->'result_outcome') = 'string'
     AND jsonb_typeof(v_event.payload_json->'result_commitment_id') = 'string'
     AND jsonb_typeof(v_event.payload_json->'result_behavior_statement') = 'string'
     AND jsonb_typeof(v_event.payload_json->'result_goal_status') = 'string'
     AND (
       (v_event.payload_json->'result_previous_behavior_statement') IS NULL
       OR jsonb_typeof(v_event.payload_json->'result_previous_behavior_statement') IN ('string', 'null')
     )
     AND jsonb_typeof(v_event.payload_json->'exclude_from_proof_curation') = 'boolean'
     AND (v_event.payload_json->>'exclude_from_proof_curation') = 'true'
     AND jsonb_typeof(v_event.payload_json->'accountability_outcome') = 'boolean'
     AND (v_event.payload_json->>'accountability_outcome') = 'false'
     AND (
       (p_commitment_id IS NULL AND jsonb_typeof(v_event.payload_json->'commitment_id') = 'null')
       OR (
         p_commitment_id IS NOT NULL
         AND jsonb_typeof(v_event.payload_json->'commitment_id') = 'string'
         AND v_event.payload_json->>'commitment_id' = p_commitment_id::text
       )
     )
     AND (
       (p_incoming_commitment_id IS NULL AND jsonb_typeof(v_event.payload_json->'incoming_commitment_id') = 'null')
       OR (
         p_incoming_commitment_id IS NOT NULL
         AND jsonb_typeof(v_event.payload_json->'incoming_commitment_id') = 'string'
         AND v_event.payload_json->>'incoming_commitment_id' = p_incoming_commitment_id::text
       )
     )
     AND (
       (v_text IS NULL AND jsonb_typeof(v_event.payload_json->'behavior_statement') = 'null')
       OR (
         v_text IS NOT NULL
         AND jsonb_typeof(v_event.payload_json->'behavior_statement') = 'string'
         AND v_event.payload_json->>'behavior_statement' = v_text
       )
     )
     AND (
       (v_title IS NULL AND jsonb_typeof(v_event.payload_json->'title') = 'null')
       OR (
         v_title IS NOT NULL
         AND jsonb_typeof(v_event.payload_json->'title') = 'string'
         AND v_event.payload_json->>'title' = v_title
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
     AND (
       (
         v_purpose_omitted
         AND NOT (v_event.payload_json ? 'objective_posture')
         AND NOT (v_event.payload_json ? 'objective_text')
       )
       OR (
         v_event.payload_json ? 'objective_posture'
         AND v_event.payload_json ? 'objective_text'
         AND (
           (
             v_purpose_omitted
             AND jsonb_typeof(v_event.payload_json->'objective_posture') = 'null'
             AND jsonb_typeof(v_event.payload_json->'objective_text') = 'null'
           )
           OR (
             NOT v_purpose_omitted
             AND jsonb_typeof(v_event.payload_json->'objective_posture') = 'string'
             AND v_event.payload_json->>'objective_posture' = v_posture
             AND (
               (v_purpose_text IS NULL AND jsonb_typeof(v_event.payload_json->'objective_text') = 'null')
               OR (
                 v_purpose_text IS NOT NULL
                 AND jsonb_typeof(v_event.payload_json->'objective_text') = 'string'
                 AND v_event.payload_json->>'objective_text' = v_purpose_text
               )
             )
           )
         )
       )
     )
     AND (
       (
         NOT (v_event.payload_json ? 'expected_active_roster')
         AND p_expected_active_roster IS NULL
       )
       OR (
         v_event.payload_json ? 'expected_active_roster'
         AND (
           (
             p_expected_active_roster IS NULL
             AND jsonb_typeof(v_event.payload_json->'expected_active_roster') = 'null'
           )
           OR (
             p_expected_active_roster IS NOT NULL
             AND v_event.payload_json->'expected_active_roster' IS NOT DISTINCT FROM v_roster_norm
           )
         )
       )
     )
  THEN
    v_expected_ok := false;
    v_receipt_expected := NULL;
    IF jsonb_typeof(v_event.payload_json->'expected_updated_at') = 'null' THEN
      v_expected_ok := true;
    ELSIF jsonb_typeof(v_event.payload_json->'expected_updated_at') = 'string' THEN
      BEGIN
        v_receipt_expected := (v_event.payload_json->>'expected_updated_at')::timestamptz;
        v_expected_ok := v_receipt_expected IS NOT NULL;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_expected_ok := false;
      END;
    END IF;

    v_incoming_expected_ok := false;
    v_receipt_incoming_expected := NULL;
    IF jsonb_typeof(v_event.payload_json->'incoming_expected_updated_at') = 'null' THEN
      v_incoming_expected_ok := true;
    ELSIF jsonb_typeof(v_event.payload_json->'incoming_expected_updated_at') = 'string' THEN
      BEGIN
        v_receipt_incoming_expected := (v_event.payload_json->>'incoming_expected_updated_at')::timestamptz;
        v_incoming_expected_ok := v_receipt_incoming_expected IS NOT NULL;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_incoming_expected_ok := false;
      END;
    END IF;

    v_receipt_result_updated := NULL;
    IF jsonb_typeof(v_event.payload_json->'result_updated_at') = 'string' THEN
      BEGIN
        v_receipt_result_updated := (v_event.payload_json->>'result_updated_at')::timestamptz;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_receipt_result_updated := NULL;
      END;
    END IF;

    v_type_ok := (
      v_event.payload_json->>'result_outcome' = 'unchanged'
      AND v_event.event_type = 'goal_operation_unchanged'
    ) OR (
      v_operation = 'create_active'
      AND v_event.event_type = 'goal_created_active'
      AND v_event.payload_json->>'result_outcome' = 'created'
    ) OR (
      v_operation = 'create_saved'
      AND v_event.event_type = 'goal_created_saved'
      AND v_event.payload_json->>'result_outcome' = 'created'
    ) OR (
      v_operation = 'pause'
      AND v_event.event_type = 'goal_paused'
      AND v_event.payload_json->>'result_outcome' = 'paused'
    ) OR (
      v_operation = 'complete'
      AND v_event.event_type = 'goal_completed_by_member'
      AND v_event.payload_json->>'result_outcome' = 'completed'
    ) OR (
      v_operation = 'reactivate'
      AND v_event.event_type = 'goal_reactivated'
      AND v_event.payload_json->>'result_outcome' = 'reactivated'
    ) OR (
      v_operation = 'soft_delete'
      AND v_event.event_type = 'goal_soft_deleted'
      AND v_event.payload_json->>'result_outcome' = 'deleted'
    ) OR (
      v_operation = 'replace'
      AND v_event.event_type = 'goal_replaced'
      AND v_event.payload_json->>'result_outcome' = 'replaced'
    );

    BEGIN
      v_receipt_id := (v_event.payload_json->>'result_commitment_id')::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        v_receipt_id := NULL;
    END;

    v_receipt_incoming_id := NULL;
    IF jsonb_typeof(v_event.payload_json->'result_incoming_commitment_id') = 'null' THEN
      v_receipt_incoming_id := NULL;
    ELSIF jsonb_typeof(v_event.payload_json->'result_incoming_commitment_id') = 'string' THEN
      BEGIN
        v_receipt_incoming_id := (v_event.payload_json->>'result_incoming_commitment_id')::uuid;
      EXCEPTION
        WHEN invalid_text_representation THEN
          v_receipt_incoming_id := NULL;
          v_type_ok := false;
      END;
    ELSE
      v_type_ok := false;
    END IF;

    IF v_operation = 'replace'
       AND v_event.payload_json->>'result_outcome' = 'replaced'
       AND (
         jsonb_typeof(v_event.payload_json->'result_incoming_commitment_id') IS DISTINCT FROM 'string'
         OR v_receipt_incoming_id IS NULL
         OR jsonb_typeof(v_event.payload_json->'result_incoming_goal_status') IS DISTINCT FROM 'string'
         OR v_event.payload_json->>'result_incoming_goal_status' IS DISTINCT FROM 'active'
         OR v_event.payload_json->>'result_goal_status' IS DISTINCT FROM 'paused'
         OR jsonb_typeof(v_event.payload_json->'result_previous_behavior_statement') IS DISTINCT FROM 'string'
         OR jsonb_typeof(v_event.payload_json->'result_incoming_behavior_statement') IS DISTINCT FROM 'string'
       ) THEN
      v_type_ok := false;
    END IF;

    IF v_operation IS DISTINCT FROM 'replace'
       AND (
         jsonb_typeof(v_event.payload_json->'result_incoming_commitment_id') IS DISTINCT FROM 'null'
         OR jsonb_typeof(v_event.payload_json->'result_incoming_behavior_statement') IS DISTINCT FROM 'null'
       ) THEN
      v_type_ok := false;
    END IF;

    v_receipt_result_incoming_updated := NULL;
    IF v_receipt_incoming_id IS NULL THEN
      IF jsonb_typeof(v_event.payload_json->'result_incoming_updated_at') IS DISTINCT FROM 'null' THEN
        v_type_ok := false;
      END IF;
    ELSIF jsonb_typeof(v_event.payload_json->'result_incoming_updated_at') = 'string' THEN
      BEGIN
        v_receipt_result_incoming_updated := (v_event.payload_json->>'result_incoming_updated_at')::timestamptz;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_receipt_result_incoming_updated := NULL;
      END;
      IF v_receipt_result_incoming_updated IS NULL THEN
        v_type_ok := false;
      END IF;
    ELSE
      v_type_ok := false;
    END IF;

    IF v_receipt_result_updated IS NULL THEN
      v_type_ok := false;
    END IF;

    IF v_expected_ok
       AND v_incoming_expected_ok
       AND v_receipt_expected IS NOT DISTINCT FROM p_expected_updated_at
       AND v_receipt_incoming_expected IS NOT DISTINCT FROM p_incoming_expected_updated_at
       AND v_type_ok
       AND v_receipt_id IS NOT NULL
       AND v_event.commitment_id IS NOT DISTINCT FROM v_receipt_id
       AND v_event.payload_json->>'result_commitment_id' = v_receipt_id::text
    THEN
      v_receipt_ok := true;
    END IF;
  END IF;

  IF NOT v_receipt_ok THEN
    outcome := 'idempotency_conflict';
    operation := v_operation;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT c.*
  INTO v_primary
  FROM public.v2_commitment AS c
  WHERE c.id = v_receipt_id
    AND c.clerk_user_id = v_clerk;
  v_primary_found := FOUND;

  v_incoming_found := false;
  IF v_receipt_incoming_id IS NOT NULL THEN
    SELECT c.*
    INTO v_current_incoming
    FROM public.v2_commitment AS c
    WHERE c.id = v_receipt_incoming_id
      AND c.clerk_user_id = v_clerk;
    v_incoming_found := FOUND;
  END IF;

  SELECT count(*)::integer
  INTO v_active_count
  FROM public.v2_commitment AS c
  WHERE c.clerk_user_id = v_clerk
    AND c.status = 'active'
    AND c.member_deleted_at IS NULL;

  outcome := CASE
    WHEN v_event.payload_json->>'result_outcome' = 'unchanged' THEN 'unchanged'
    ELSE 'replayed'
  END;
  operation := v_operation;
  result_commitment_id := v_receipt_id;
  result_incoming_commitment_id := v_receipt_incoming_id;
  result_behavior_statement := v_event.payload_json->>'result_behavior_statement';
  result_incoming_behavior_statement := CASE
    WHEN jsonb_typeof(v_event.payload_json->'result_incoming_behavior_statement') = 'string'
    THEN v_event.payload_json->>'result_incoming_behavior_statement'
    ELSE NULL
  END;
  current_behavior_statement := CASE
    WHEN v_primary_found THEN v_primary.behavior_statement
    ELSE NULL
  END;
  current_incoming_behavior_statement := CASE
    WHEN v_incoming_found THEN v_current_incoming.behavior_statement
    ELSE NULL
  END;
  previous_behavior_statement := CASE
    WHEN jsonb_typeof(v_event.payload_json->'result_previous_behavior_statement') = 'string'
    THEN v_event.payload_json->>'result_previous_behavior_statement'
    ELSE NULL
  END;
  goal_status := v_event.payload_json->>'result_goal_status';
  current_goal_status := CASE WHEN v_primary_found THEN v_primary.status ELSE NULL END;
  incoming_goal_status := CASE
    WHEN jsonb_typeof(v_event.payload_json->'result_incoming_goal_status') = 'string'
    THEN v_event.payload_json->>'result_incoming_goal_status'
    ELSE NULL
  END;
  current_incoming_goal_status := CASE
    WHEN v_incoming_found THEN v_current_incoming.status
    ELSE NULL
  END;
  current_deleted := CASE
    WHEN v_primary_found THEN v_primary.member_deleted_at IS NOT NULL
    ELSE NULL
  END;
  current_incoming_deleted := CASE
    WHEN v_incoming_found THEN v_current_incoming.member_deleted_at IS NOT NULL
    ELSE NULL
  END;
  current_active_count := v_active_count;
  result_updated_at := v_receipt_result_updated;
  current_updated_at := CASE WHEN v_primary_found THEN v_primary.updated_at ELSE NULL END;
  result_incoming_updated_at := v_receipt_result_incoming_updated;
  current_incoming_updated_at := CASE
    WHEN v_incoming_found THEN v_current_incoming.updated_at
    ELSE NULL
  END;
  applied_at := v_event.occurred_at;
  RETURN NEXT;
  RETURN;
END;
$v2_apply_goal_operation$;

REVOKE ALL ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text, text, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text, text, text
) FROM anon;
REVOKE ALL ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text, text, text
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_refine_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text, text, text
) TO service_role;

REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid, text, text, text, jsonb
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid, text, text, text, jsonb
) FROM anon;
REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid, text, text, text, jsonb
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid, text, text, text, jsonb
) TO service_role;

NOTIFY pgrst, 'reload schema';

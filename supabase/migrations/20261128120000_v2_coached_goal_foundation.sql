-- Stage 1: coached-goal cap, member goal lock, and in-place goal refinement.
-- Does not drop or replace uq_v2_commitment_one_active_per_user.
-- Does not drop or replace uq_user_accountability_season_one_active_per_user.
-- Does not create a second goal table, a second activation path, or any app caller.
-- v2_coached_goal_cap() returns 3 as preparation only. No writer in this migration uses it.
-- member_deleted_at is created here. Stage 2 lifecycle writers depend on it.
-- Refinement and lifecycle operations share goal_op:v1 request keys.
--
-- Event-type check: append exact missing literals to the event_type predicate only.
-- This is the only extension. Stage 2 does not repeat it.
-- Every literal already allowed in production is kept, including sms_memory_signal.
-- goal_refinement_unchanged and goal_operation_unchanged are idempotency receipts,
-- not accountability outcomes, Goal Wins, or proof.

DO $v2_goal_refine_event_type$
DECLARE
  v_def text;
  v_old text;
  v_next text;
  v_upper text;
  v_marker text;
  v_marker_at integer;
  v_insert_at integer;
  v_event_count integer := 0;
  v_cursor integer;
  v_token text;
  v_needed text[] := ARRAY[
    'sms_memory_signal',
    'goal_refined',
    'goal_refinement_unchanged',
    'goal_created_active',
    'goal_created_saved',
    'goal_paused',
    'goal_completed_by_member',
    'goal_reactivated',
    'goal_soft_deleted',
    'goal_replaced',
    'goal_operation_unchanged'
  ];
  v_scan text;
  v_lit text;
  v_lit_end integer;
  v_array_form boolean;
BEGIN
  SELECT pg_get_constraintdef(c.oid)
  INTO v_def
  FROM pg_constraint c
  WHERE c.conname = 'v2_commitment_event_type_chk'
    AND c.conrelid = 'public.v2_commitment_event'::regclass
    AND c.contype = 'c';

  IF v_def IS NULL THEN
    RAISE EXCEPTION 'v2_commitment_event_type_chk_missing';
  END IF;

  v_upper := upper(v_def);
  IF length(v_def) <> length(v_upper) THEN
    RAISE EXCEPTION 'v2_commitment_event_type_chk_unrecognized_definition';
  END IF;

  v_cursor := 1;
  LOOP
    v_marker_at := position('EVENT_TYPE' IN substr(v_upper, v_cursor));
    EXIT WHEN v_marker_at = 0;
    v_event_count := v_event_count + 1;
    v_cursor := v_cursor + v_marker_at + 9;
  END LOOP;
  IF v_event_count <> 1 THEN
    RAISE EXCEPTION 'v2_commitment_event_type_chk_event_type_count';
  END IF;

  v_marker := 'EVENT_TYPE = ANY (ARRAY[';
  v_marker_at := position(v_marker IN v_upper);
  v_array_form := v_marker_at > 0;
  IF NOT v_array_form THEN
    v_marker := 'EVENT_TYPE IN (';
    v_marker_at := position(v_marker IN v_upper);
  END IF;
  IF v_marker_at = 0 OR v_marker_at <> position('EVENT_TYPE' IN v_upper) THEN
    RAISE EXCEPTION 'v2_commitment_event_type_chk_unrecognized_definition';
  END IF;

  v_old := v_def;
  v_next := v_def;
  v_insert_at := v_marker_at + length(v_marker);

  FOREACH v_token IN ARRAY v_needed
  LOOP
    IF position('''' || v_token || '''' IN v_next) = 0 THEN
      IF v_array_form THEN
        v_next := overlay(v_next placing '''' || v_token || '''::text, ' FROM v_insert_at FOR 0);
      ELSE
        v_next := overlay(v_next placing '''' || v_token || ''', ' FROM v_insert_at FOR 0);
      END IF;
    END IF;
  END LOOP;

  v_scan := v_old;
  LOOP
    v_lit_end := position('''' IN v_scan);
    EXIT WHEN v_lit_end = 0;
    v_scan := substr(v_scan, v_lit_end + 1);
    v_lit_end := position('''' IN v_scan);
    IF v_lit_end = 0 THEN
      RAISE EXCEPTION 'v2_commitment_event_type_chk_unbalanced_quote';
    END IF;
    v_lit := substr(v_scan, 1, v_lit_end - 1);
    IF position('''' IN v_lit) > 0 THEN
      RAISE EXCEPTION 'v2_commitment_event_type_chk_escaped_quote';
    END IF;
    IF position('''' || v_lit || '''' IN v_next) = 0 THEN
      RAISE EXCEPTION 'v2_commitment_event_type_chk_dropped_value';
    END IF;
    v_scan := substr(v_scan, v_lit_end + 1);
  END LOOP;

  FOREACH v_token IN ARRAY v_needed
  LOOP
    IF position('''' || v_token || '''' IN v_next) = 0 THEN
      RAISE EXCEPTION 'v2_commitment_event_type_chk_append_failed';
    END IF;
  END LOOP;

  IF v_next IS DISTINCT FROM v_old THEN
    ALTER TABLE public.v2_commitment_event
      DROP CONSTRAINT v2_commitment_event_type_chk;

    EXECUTE
      'ALTER TABLE public.v2_commitment_event ADD CONSTRAINT v2_commitment_event_type_chk '
      || v_next;
  END IF;

  SELECT pg_get_constraintdef(c.oid)
  INTO v_def
  FROM pg_constraint c
  WHERE c.conname = 'v2_commitment_event_type_chk'
    AND c.conrelid = 'public.v2_commitment_event'::regclass
    AND c.contype = 'c';

  IF v_def IS NULL THEN
    RAISE EXCEPTION 'v2_commitment_event_type_chk_missing_after';
  END IF;

  v_scan := v_old;
  LOOP
    v_lit_end := position('''' IN v_scan);
    EXIT WHEN v_lit_end = 0;
    v_scan := substr(v_scan, v_lit_end + 1);
    v_lit_end := position('''' IN v_scan);
    IF v_lit_end = 0 THEN
      RAISE EXCEPTION 'v2_commitment_event_type_chk_unbalanced_quote';
    END IF;
    v_lit := substr(v_scan, 1, v_lit_end - 1);
    IF position('''' || v_lit || '''' IN v_def) = 0 THEN
      RAISE EXCEPTION 'v2_commitment_event_type_chk_dropped_value';
    END IF;
    v_scan := substr(v_scan, v_lit_end + 1);
  END LOOP;

  FOREACH v_token IN ARRAY v_needed
  LOOP
    IF position('''' || v_token || '''' IN v_def) = 0 THEN
      RAISE EXCEPTION 'v2_commitment_event_type_chk_append_failed';
    END IF;
  END LOOP;
END
$v2_goal_refine_event_type$;

CREATE OR REPLACE FUNCTION public.v2_coached_goal_cap()
RETURNS integer
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT 3;
$$;

COMMENT ON FUNCTION public.v2_coached_goal_cap() IS
  'Future maximum number of actively coached goals for every member. Returns 3. Change this body to 5 when that limit is adopted. Not a feature flag, not per member, and not enforced by any writer yet. uq_v2_commitment_one_active_per_user remains the live backstop.';

REVOKE ALL ON FUNCTION public.v2_coached_goal_cap() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_coached_goal_cap() FROM anon;
REVOKE ALL ON FUNCTION public.v2_coached_goal_cap() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_coached_goal_cap() TO service_role;

-- Transaction-scoped lock for future canonical goal mutations.
-- Order: shared account-deletion lock, deletion-block check, goal lock, deletion recheck.
-- Namespace text is v2_member_goal_mutation. It is not the standing-memory key 6091213.
-- The recheck is a new statement under READ COMMITTED, so it sees a deletion request
-- that committed while this transaction waited. It does not see an uncommitted insert,
-- and request creation does not take the exclusive deletion lock.
CREATE OR REPLACE FUNCTION public.v2_lock_member_goal_mutation(p_clerk_user_id text)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_lock_goal$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
BEGIN
  IF v_clerk = '' THEN
    RETURN 'invalid_clerk';
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('v2_member_goal_mutation'),
    hashtext(v_clerk)
  );

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
  END IF;

  RETURN 'ok';
END;
$v2_lock_goal$;

COMMENT ON FUNCTION public.v2_lock_member_goal_mutation(text) IS
  'Serialize goal mutations for one member inside the current transaction. Takes the shared sms_account_deletion_member lock, refuses a member with any account_deletion_requests row, takes pg_advisory_xact_lock(hashtext(''v2_member_goal_mutation''), hashtext(clerk)), then checks the deletion helper again. Works with zero goal rows. Legacy goal writers do not take this lock. Do not hold the surrounding transaction open across OpenAI or Twilio.';

REVOKE ALL ON FUNCTION public.v2_lock_member_goal_mutation(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_lock_member_goal_mutation(text) FROM anon;
REVOKE ALL ON FUNCTION public.v2_lock_member_goal_mutation(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_lock_member_goal_mutation(text) TO service_role;

-- Ordinary goal deletion is a soft delete. Stage 2 owns the lifecycle writers.
-- The column is created here so refinement can reject a deleted goal without a
-- second copy of this function. Stage 2 depends on this migration.
-- A deleted goal must not be active. The single-active unique index stays.
ALTER TABLE public.v2_commitment
  ADD COLUMN IF NOT EXISTS member_deleted_at timestamptz NULL;

COMMENT ON COLUMN public.v2_commitment.member_deleted_at IS
  'Set when the member soft-deletes this goal. Null for ordinary active, saved, and historical goals. Ordinary goal lists must exclude non-null values. Goal Wins stay attached to this id. Account purge is a separate hard delete.';

DO $v2_member_deleted_not_active$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'v2_commitment_member_deleted_not_active_chk'
      AND conrelid = 'public.v2_commitment'::regclass
  ) THEN
    ALTER TABLE public.v2_commitment
      ADD CONSTRAINT v2_commitment_member_deleted_not_active_chk
      CHECK (member_deleted_at IS NULL OR status IS DISTINCT FROM 'active');
  END IF;
END
$v2_member_deleted_not_active$;

-- In-place refinement of one owned non-deleted active or paused goal.
-- Proposed onboarding drafts are not ordinary refinements.
-- Same id, owner, wins, and seasons.
-- 4000 is the onboarding intake storage ceiling. The goal-change HTTP route still uses 2000.
-- This function does not change either caller. Later interface work must reconcile those contracts.
-- Callers must pass updated_at as returned by the database. Do not round it through JavaScript Date.
CREATE OR REPLACE FUNCTION public.v2_refine_goal(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_behavior_statement text,
  p_expected_updated_at timestamptz,
  p_request_id text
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

    v_pending_open := (
        nullif(trim(coalesce(v_row.pending_resolution_kind, '')), '') IS NOT NULL
        AND v_row.pending_resolution_created_at IS NOT NULL
        AND v_row.pending_resolution_expires_at IS NOT NULL
        AND v_row.pending_resolution_expires_at > clock_timestamp()
      )
      OR (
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
      ELSE
        v_event_type := 'goal_refined';
        -- WHERE columns are qualified. RETURNS TABLE outputs share
        -- behavior_statement, commitment_id, and updated_at. SET targets
        -- cannot be table-qualified; they are not column references.
        UPDATE public.v2_commitment AS c
        SET behavior_statement = v_next,
            updated_at = v_applied_at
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

COMMENT ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text) IS
  'Refine one owned active or paused goal that is not soft-deleted. Proposed onboarding drafts return conflict_status. member_deleted_at returns conflict_deleted with no write and no receipt. A meaningful change updates behavior_statement and updated_at and writes goal_refined. An unchanged request writes goal_refinement_unchanged and does not change the goal, its updated_at, wins, or seasons. Idempotency key is goal_op:v1:{clerk length}:{clerk}:{request length}:{request}, shared with v2_apply_goal_operation so one request id cannot both refine and change lifecycle. Replay requires the same member, commitment, normalized text, and expected updated_at. updated_at in the result is the original applied version stored as result_updated_at. current_updated_at is the row now and may differ after a later edit or delete. Replay does not restore text. goal_refinement_unchanged is not an accountability outcome. Service-role only. Depends on member_deleted_at from this migration. Legacy goal writers do not take v2_member_goal_mutation. Pass the database timestamp through without JavaScript Date truncation. The 4000-character ceiling is the intake storage cap; the goal-change route still uses 2000.';

REVOKE ALL ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text) FROM anon;
REVOKE ALL ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_refine_goal(text, uuid, text, timestamptz, text) TO service_role;

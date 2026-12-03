-- Stage 2: universal goal operations.
-- Does not drop or replace uq_v2_commitment_one_active_per_user.
-- Does not drop or replace uq_user_accountability_season_one_active_per_user.
-- Does not enable a second active goal. The unique index remains the live backstop.
-- Does not create a season, rotate a season, or call the legacy goal-replacement RPC.
-- Does not replace Stage 1 functions.
-- Depends on 20261128120000_v2_coached_goal_foundation.sql, which creates
-- member_deleted_at, v2_commitment_member_deleted_not_active_chk, and
-- v2_refine_goal. This migration does not create that column again.
-- Both functions share the idempotency key
-- goal_op:v1:{clerk length}:{clerk}:{request length}:{request}.
--
-- Saved inactive goals use status paused. Proposed stays reserved for onboarding drafts.
-- member_deleted_at marks an explicit member delete. Ordinary reads must ignore those rows.
-- Deleting an active goal also leaves status paused so the single-active index releases the slot.
-- A check forbids status active while member_deleted_at is set.
-- Soft delete does not delete v2_win rows. Lifetime win totals stay.
--
-- New event types are idempotency and lifecycle history. They are not accountability
-- outcomes, Goal Wins, or proof. goal_operation_unchanged is the non-progress receipt.
-- Stage 1 already appends those literals to v2_commitment_event_type_chk.
-- This migration does not extend the check again.
--
-- The three goal updates below repeat the same transient-state reset on purpose.
-- Their WHERE clauses are different ownership and version guards. One shared update
-- would make a missed predicate apply the wrong transition.

-- Canonical create, pause, complete, reactivate, soft-delete, and replacement.
-- Refinement stays on v2_refine_goal. Callers must pass database timestamps through
-- without JavaScript Date rounding. The 4000-character ceiling is storage, not the
-- goal-change HTTP route's 2000-character contract.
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
  p_turn_token uuid DEFAULT NULL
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
     AND NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240) THEN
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
          'daily',
          '{}'::jsonb,
          'member_goal',
          v_applied_at,
          NULL,
          v_applied_at,
          v_applied_at,
          NULL
        )
        RETURNING id INTO v_new_id;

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
            'daily',
            '{}'::jsonb,
            'member_goal',
            v_applied_at,
            NULL,
            v_applied_at,
            v_applied_at,
            NULL
          )
          RETURNING id INTO v_new_id;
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

COMMENT ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) IS
  'Canonical goal create, pause, complete, reactivate, soft-delete, and explicit replacement. Saved goals use paused. A new goal requires a nonempty title of at most 200 characters and does not copy the behavior statement into the title. Soft-delete sets member_deleted_at and moves an active goal to paused so the single-active index can release. It does not delete wins. Replacement pauses the selected outgoing goal and activates a new goal or an existing paused, completed, abandoned, or superseded goal in one transaction. Meaningful pause, complete, delete, reactivate, and replace clear open_question_pending on that commitment only, inside the same transaction. Idempotency key is goal_op:v1:{clerk length}:{clerk}:{request length}:{request}, shared with v2_refine_goal. result_updated_at and result_incoming_updated_at are the original applied versions stored on the receipt. current_updated_at, current_incoming_updated_at, and current_active_count are the rows and count now. Replay does not restore text. Does not create seasons. Does not drop uq_v2_commitment_one_active_per_user. A second active goal hits that index and returns conflict_single_active with the partial work rolled back. Service-role only. Depends on member_deleted_at from the Stage 1 migration. Legacy writers do not take v2_member_goal_mutation. Account-deletion request creation still does not take the exclusive fence.';

REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) FROM anon;
REVOKE ALL ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid
) TO service_role;

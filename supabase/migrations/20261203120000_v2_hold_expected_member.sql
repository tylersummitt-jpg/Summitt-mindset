-- Bind each inbound turn lease to the member the caller is about to change.
-- The three-argument hold is removed so a valid token cannot renew a lease
-- for a different Clerk ID.

CREATE OR REPLACE FUNCTION public.v2_hold_inbound_member_turn(
  p_message_sid text,
  p_turn_token uuid,
  p_renew_seconds integer,
  p_expected_clerk_user_id text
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

  -- The row lock is held. Reject a different member before the lease changes.
  IF coalesce(btrim(p_expected_clerk_user_id), '') = ''
     OR btrim(v_job.clerk_user_id) IS DISTINCT FROM btrim(p_expected_clerk_user_id) THEN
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

REVOKE ALL ON FUNCTION public.v2_hold_inbound_member_turn(text, uuid, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_hold_inbound_member_turn(text, uuid, integer, text)
  TO service_role;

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



CREATE OR REPLACE FUNCTION public.v2_refine_goal(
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



CREATE OR REPLACE FUNCTION public.v2_record_accomplishments(
  p_clerk_user_id text,
  p_items jsonb,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL
)
RETURNS TABLE (
  item_index integer,
  outcome text,
  result_win_id uuid,
  result_event_id uuid,
  result_commitment_id uuid,
  result_win_kind text,
  result_idempotency_key text,
  result_occurred_at timestamptz,
  result_status text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_record_accomplishments$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_lock text;
  v_count integer;
  v_item jsonb;
  v_elem jsonb;
  v_i integer := 0;
  v_kind text;
  v_attribution text;
  v_recognition text;
  v_acc text;
  v_commitment uuid;
  v_occurred timestamptz;
  v_action text;
  v_title text;
  v_body text;
  v_archival boolean;
  v_local_date date;
  v_time_known boolean;
  v_why text;
  v_quote text;
  v_source text;
  v_sid text;
  v_source_message uuid;
  v_question_sid text;
  v_question_asked timestamptz;
  v_existing_win uuid;
  v_existing_bad boolean;
  v_goal public.v2_commitment%ROWTYPE;
  v_pending boolean;
  v_stored_sid text;
  v_stored_asked timestamptz;
  v_win_key text;
  v_event_key text;
  v_event_type text;
  v_win public.v2_win%ROWTYPE;
  v_event public.v2_commitment_event%ROWTYPE;
  v_event_id uuid;
  v_original_commitment uuid;
  v_original_occurred timestamptz;
  v_verified_sid text;
  v_verified_message uuid;
  v_out jsonb := '[]'::jsonb;
  v_deletion_blocked boolean := false;
  v_message text;
  v_close_goals uuid[] := ARRAY[]::uuid[];
  v_close_sids text[] := ARRAY[]::text[];
  v_close_asked timestamptz[] := ARRAY[]::timestamptz[];
  v_close_at integer;
  v_wants_event boolean;
  v_stored_attribution text;
  v_stored_question_sid text;
  v_stored_question_asked timestamptz;
  v_linked_win uuid;
BEGIN
  IF v_clerk = '' OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    item_index := NULL;
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  v_count := jsonb_array_length(p_items);
  IF v_count < 1 OR v_count > 20 THEN
    item_index := NULL;
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(
       p_turn_message_sid, p_turn_token, 240, v_clerk
     ) THEN
    item_index := NULL;
    outcome := 'turn_lost';
    RETURN NEXT;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    item_index := NULL;
    outcome := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_lock <> 'ok' THEN
    item_index := NULL;
    outcome := 'invalid_input';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Results are buffered so a deletion block can roll the batch back without
  -- leaving earlier items looking saved.
  BEGIN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
    LOOP
      item_index := v_i;
      outcome := NULL;
      result_win_id := NULL;
      result_event_id := NULL;
      result_commitment_id := NULL;
      result_win_kind := NULL;
      result_idempotency_key := NULL;
      result_occurred_at := NULL;
      result_status := NULL;
      v_i := v_i + 1;
      v_win := NULL;
      v_event := NULL;
      v_existing_win := NULL;
      v_existing_bad := false;
      v_question_asked := NULL;
      v_verified_sid := NULL;
      v_verified_message := NULL;
      v_linked_win := NULL;

      v_kind := CASE WHEN jsonb_typeof(v_item->'kind') = 'string' THEN v_item->>'kind' ELSE NULL END;
      v_attribution := CASE
        WHEN jsonb_typeof(v_item->'attribution') = 'string' THEN v_item->>'attribution'
        ELSE NULL
      END;
      v_recognition := CASE
        WHEN jsonb_typeof(v_item->'recognition_mode') = 'string' THEN v_item->>'recognition_mode'
        ELSE NULL
      END;
      v_acc := CASE
        WHEN jsonb_typeof(v_item->'accomplishment_id') = 'string'
        THEN trim(v_item->>'accomplishment_id')
        ELSE NULL
      END;
      v_action := trim(regexp_replace(coalesce(v_item->>'action_fact', ''), '\s+', ' ', 'g'));
      v_title := trim(regexp_replace(coalesce(v_item->>'display_title', ''), '\s+', ' ', 'g'));
      v_body := trim(regexp_replace(coalesce(v_item->>'display_body', ''), '\s+', ' ', 'g'));
      v_archival := v_item->>'display_body_is_archival_detail' = 'true';
      v_local_date := CASE
        WHEN coalesce(v_item->>'occurrence_local_date', '') ~ '^\d{4}-\d{2}-\d{2}$'
        THEN (v_item->>'occurrence_local_date')::date
        ELSE NULL
      END;
      v_time_known := v_item->>'occurred_time_known' IS DISTINCT FROM 'false';
      v_why := nullif(trim(regexp_replace(coalesce(v_item->>'why_meaningful', ''), '\s+', ' ', 'g')), '');
      v_quote := nullif(trim(regexp_replace(coalesce(v_item->>'supporting_quote', ''), '\s+', ' ', 'g')), '');
      v_source := CASE
        WHEN jsonb_typeof(v_item->'source_type') = 'string' THEN v_item->>'source_type'
        ELSE NULL
      END;
      v_sid := CASE
        WHEN jsonb_typeof(v_item->'source_message_sid') = 'string'
        THEN nullif(trim(v_item->>'source_message_sid'), '')
        ELSE NULL
      END;
      v_question_sid := CASE
        WHEN jsonb_typeof(v_item->'question_source_message_sid') = 'string'
        THEN nullif(trim(v_item->>'question_source_message_sid'), '')
        ELSE NULL
      END;

      BEGIN
        v_occurred := NULL;
        IF jsonb_typeof(v_item->'occurred_at') = 'string' THEN
          v_occurred := (v_item->>'occurred_at')::timestamptz;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_occurred := NULL;
      END;

      BEGIN
        IF jsonb_typeof(v_item->'question_asked_at') = 'string' THEN
          v_question_asked := (v_item->>'question_asked_at')::timestamptz;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_question_asked := NULL;
          IF v_attribution = 'accountability_reply' THEN
            v_kind := NULL;
          END IF;
      END;

      BEGIN
        v_commitment := NULL;
        IF jsonb_typeof(v_item->'commitment_id') = 'string' THEN
          v_commitment := (v_item->>'commitment_id')::uuid;
        ELSIF v_item->'commitment_id' IS NOT NULL
          AND jsonb_typeof(v_item->'commitment_id') IS DISTINCT FROM 'null' THEN
          v_kind := NULL;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          v_commitment := NULL;
          v_kind := NULL;
      END;

      BEGIN
        v_source_message := NULL;
        IF jsonb_typeof(v_item->'source_message_id') = 'string' THEN
          v_source_message := (v_item->>'source_message_id')::uuid;
        ELSIF v_item->'source_message_id' IS NOT NULL
          AND jsonb_typeof(v_item->'source_message_id') IS DISTINCT FROM 'null' THEN
          v_kind := NULL;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          v_source_message := NULL;
          v_kind := NULL;
      END;

      BEGIN
        IF jsonb_typeof(v_item->'existing_win_id') = 'string' THEN
          v_existing_win := (v_item->>'existing_win_id')::uuid;
        ELSIF v_item->'existing_win_id' IS NOT NULL
          AND jsonb_typeof(v_item->'existing_win_id') IS DISTINCT FROM 'null' THEN
          v_existing_bad := true;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          v_existing_bad := true;
      END;

      IF v_existing_bad
         OR v_kind IS NULL
         OR v_kind NOT IN ('goal_win', 'proud_moment', 'missed', 'partial')
         OR v_attribution IS NULL
         OR v_attribution NOT IN ('accountability_reply', 'independent', 'explicit')
         OR (v_recognition IS NOT NULL AND v_recognition NOT IN ('user_identified', 'coach_recognized'))
         OR v_acc IS NULL
         OR v_acc = ''
         OR char_length(v_acc) > 128
         OR v_occurred IS NULL
         OR v_source IS NULL
         OR v_source NOT IN ('sms_inbound', 'system_event', 'manual')
         OR (v_source = 'sms_inbound' AND v_sid IS NULL)
         OR (v_question_sid IS NOT NULL AND char_length(v_question_sid) > 128)
         OR (v_kind = 'proud_moment' AND (
              v_commitment IS NOT NULL
              OR v_attribution NOT IN ('explicit', 'independent')
            ))
         OR (v_kind IN ('goal_win', 'missed', 'partial') AND v_commitment IS NULL)
         OR (v_kind IN ('missed', 'partial') AND v_attribution = 'explicit')
         OR (v_kind IN ('missed', 'partial') AND v_existing_win IS NOT NULL)
         OR (v_attribution = 'explicit' AND v_kind IS DISTINCT FROM 'goal_win' AND v_kind IS DISTINCT FROM 'proud_moment')
         OR (v_kind IN ('goal_win', 'proud_moment') AND v_existing_win IS NULL AND (
              v_recognition IS NULL
              OR v_action = '' OR char_length(v_action) > 240
              OR v_title = '' OR char_length(v_title) > 80
              OR v_body = '' OR char_length(v_body) > 240
              OR (v_why IS NOT NULL AND char_length(v_why) > 360)
              OR (v_quote IS NOT NULL AND char_length(v_quote) > 240)
            ))
      THEN
        outcome := 'invalid_input';
      ELSE
        IF public.sms_account_deletion_member_blocked(v_clerk) THEN
          RAISE EXCEPTION 'v2_accomplishments_account_deletion_blocked' USING ERRCODE = 'P0001';
        END IF;

        v_win_key := 'win_v1:accomplishment:'
          || char_length(v_clerk)::text || ':' || v_clerk || ':'
          || char_length(v_acc)::text || ':' || v_acc;
        v_event_key := 'goal_outcome:v1:'
          || char_length(v_clerk)::text || ':' || v_clerk || ':'
          || char_length(v_acc)::text || ':' || v_acc;
        v_event_type := CASE
          WHEN v_kind = 'goal_win' AND v_attribution IN ('accountability_reply', 'independent') THEN 'user_yes'
          WHEN v_kind = 'missed' THEN 'user_no'
          WHEN v_kind = 'partial' THEN 'user_partial'
          ELSE NULL
        END;
        v_wants_event := v_event_type IS NOT NULL;
        result_idempotency_key := CASE
          WHEN v_wants_event AND v_existing_win IS NOT NULL THEN v_event_key
          WHEN v_kind IN ('goal_win', 'proud_moment') THEN v_win_key
          ELSE v_event_key
        END;

        BEGIN
          SELECT w.*
          INTO v_win
          FROM public.v2_win AS w
          WHERE w.clerk_user_id = v_clerk
            AND w.idempotency_key = v_win_key;
          IF NOT FOUND THEN
            v_win := NULL;
          END IF;

          SELECT e.*
          INTO v_event
          FROM public.v2_commitment_event AS e
          WHERE e.clerk_user_id = v_clerk
            AND e.idempotency_key = v_event_key;
          IF NOT FOUND THEN
            v_event := NULL;
          END IF;

          IF v_win.id IS NOT NULL THEN
            SELECT r.previous_commitment_id, r.previous_occurred_at
            INTO v_original_commitment, v_original_occurred
            FROM public.v2_win_revision AS r
            WHERE r.win_id = v_win.id
              AND r.clerk_user_id = v_clerk
            ORDER BY r.edited_at ASC, r.id ASC
            LIMIT 1;
            IF NOT FOUND THEN
              v_original_commitment := v_win.commitment_id;
              v_original_occurred := v_win.occurred_at;
            END IF;

            v_stored_attribution := NULL;
            v_stored_question_sid := NULL;
            v_stored_question_asked := NULL;
            IF v_event IS NOT NULL THEN
              v_stored_attribution := v_event.payload_json->>'attribution';
              v_stored_question_sid := nullif(v_event.payload_json->>'question_source_message_sid', '');
              BEGIN
                IF nullif(v_event.payload_json->>'question_asked_at', '') IS NOT NULL THEN
                  v_stored_question_asked := (v_event.payload_json->>'question_asked_at')::timestamptz;
                END IF;
              EXCEPTION
                WHEN invalid_text_representation
                  OR datetime_field_overflow
                  OR invalid_datetime_format
                  OR invalid_time_zone_displacement_value THEN
                  v_stored_question_asked := NULL;
              END;
            END IF;

            IF v_win.win_kind IS DISTINCT FROM (CASE
                 WHEN v_kind = 'goal_win' THEN 'goal_win'
                 WHEN v_kind = 'proud_moment' THEN 'proud_moment'
                 ELSE v_win.win_kind
               END)
               OR v_kind NOT IN ('goal_win', 'proud_moment')
               OR v_original_commitment IS DISTINCT FROM v_commitment
               OR v_original_occurred IS DISTINCT FROM v_occurred
               OR (v_existing_win IS NOT NULL AND v_existing_win IS DISTINCT FROM v_win.id)
               OR (v_wants_event AND (
                    v_event IS NULL
                    OR v_event.event_type IS DISTINCT FROM v_event_type
                    OR v_stored_attribution IS DISTINCT FROM v_attribution
                    OR (
                      v_attribution = 'accountability_reply' AND (
                        v_stored_question_sid IS DISTINCT FROM v_question_sid
                        OR v_stored_question_asked IS DISTINCT FROM v_question_asked
                      )
                    )
                  ))
               OR (NOT v_wants_event AND v_event IS NOT NULL)
            THEN
              outcome := 'idempotency_conflict';
            ELSE
              outcome := 'replayed';
            END IF;
            result_win_id := v_win.id;
            result_event_id := CASE WHEN v_event IS NULL THEN NULL ELSE v_event.id END;
            result_commitment_id := v_win.commitment_id;
            result_win_kind := v_win.win_kind;
            result_occurred_at := v_win.occurred_at;
            result_status := v_win.status;
            result_idempotency_key := v_win.idempotency_key;
          ELSIF v_event IS NOT NULL THEN
            v_stored_attribution := v_event.payload_json->>'attribution';
            v_stored_question_sid := nullif(v_event.payload_json->>'question_source_message_sid', '');
            v_linked_win := NULL;
            BEGIN
              v_stored_question_asked := NULL;
              IF nullif(v_event.payload_json->>'question_asked_at', '') IS NOT NULL THEN
                v_stored_question_asked := (v_event.payload_json->>'question_asked_at')::timestamptz;
              END IF;
              IF nullif(v_event.payload_json->>'existing_win_id', '') IS NOT NULL THEN
                v_linked_win := (v_event.payload_json->>'existing_win_id')::uuid;
              END IF;
            EXCEPTION
              WHEN invalid_text_representation
                OR datetime_field_overflow
                OR invalid_datetime_format
                OR invalid_time_zone_displacement_value THEN
                v_stored_question_asked := NULL;
                v_linked_win := NULL;
                outcome := 'idempotency_conflict';
            END;

            IF outcome IS NULL AND (
                 (v_kind = 'missed' AND v_event.event_type IS DISTINCT FROM 'user_no')
                 OR (v_kind = 'partial' AND v_event.event_type IS DISTINCT FROM 'user_partial')
                 OR (v_kind = 'goal_win' AND (
                      v_event.event_type IS DISTINCT FROM 'user_yes'
                      OR v_linked_win IS NULL
                      OR v_existing_win IS DISTINCT FROM v_linked_win
                    ))
                 OR v_kind NOT IN ('missed', 'partial', 'goal_win')
                 OR v_event.commitment_id IS DISTINCT FROM v_commitment
                 OR v_event.occurred_at IS DISTINCT FROM v_occurred
                 OR v_stored_attribution IS DISTINCT FROM v_attribution
                 OR (
                   v_attribution = 'accountability_reply' AND (
                     v_stored_question_sid IS DISTINCT FROM v_question_sid
                     OR v_stored_question_asked IS DISTINCT FROM v_question_asked
                   )
                 )
               )
            THEN
              outcome := 'idempotency_conflict';
            ELSIF outcome IS NULL THEN
              outcome := 'replayed';
            END IF;
            result_event_id := v_event.id;
            result_commitment_id := v_event.commitment_id;
            result_occurred_at := v_event.occurred_at;
            result_idempotency_key := v_event.idempotency_key;
            IF v_linked_win IS NOT NULL AND outcome = 'replayed' THEN
              SELECT w.*
              INTO v_win
              FROM public.v2_win AS w
              WHERE w.id = v_linked_win
                AND w.clerk_user_id = v_clerk;
              IF FOUND THEN
                result_win_id := v_win.id;
                result_commitment_id := v_win.commitment_id;
                result_win_kind := v_win.win_kind;
                result_occurred_at := v_win.occurred_at;
                result_status := v_win.status;
              END IF;
            END IF;
          ELSIF v_existing_win IS NOT NULL THEN
            SELECT w.*
            INTO v_win
            FROM public.v2_win AS w
            WHERE w.id = v_existing_win
              AND w.clerk_user_id = v_clerk;
            IF NOT FOUND THEN
              outcome := 'not_found';
            ELSIF v_win.win_kind IS DISTINCT FROM (CASE
              WHEN v_kind = 'goal_win' THEN 'goal_win'
              ELSE 'proud_moment'
            END) THEN
              outcome := 'idempotency_conflict';
              result_win_id := v_win.id;
              result_commitment_id := v_win.commitment_id;
              result_win_kind := v_win.win_kind;
              result_occurred_at := v_win.occurred_at;
              result_status := v_win.status;
              result_idempotency_key := v_win.idempotency_key;
            ELSIF NOT v_wants_event THEN
              outcome := 'recognized';
              result_win_id := v_win.id;
              result_commitment_id := v_win.commitment_id;
              result_win_kind := v_win.win_kind;
              result_occurred_at := v_win.occurred_at;
              result_status := v_win.status;
              result_idempotency_key := v_win.idempotency_key;
            ELSE
              SELECT c.*
              INTO v_goal
              FROM public.v2_commitment AS c
              WHERE c.id = v_commitment
                AND c.clerk_user_id = v_clerk
              FOR UPDATE;
              IF NOT FOUND THEN
                outcome := 'not_found';
              ELSIF v_goal.member_deleted_at IS NOT NULL THEN
                outcome := 'conflict_deleted';
              ELSIF v_goal.status = 'proposed'
                 OR v_goal.status NOT IN ('active', 'paused', 'completed', 'abandoned', 'superseded') THEN
                outcome := 'conflict_status';
              ELSIF v_attribution = 'accountability_reply' THEN
                SELECT
                  m.open_question_pending,
                  m.open_question_asked_at,
                  nullif(trim(m.open_question_source_message_sid), '')
                INTO v_pending, v_stored_asked, v_stored_sid
                FROM public.v2_commitment_sms_thread_memory AS m
                WHERE m.commitment_id = v_goal.id
                  AND m.clerk_user_id = v_clerk
                FOR UPDATE;
                IF NOT FOUND
                   OR v_goal.status IS DISTINCT FROM 'active'
                   OR v_pending IS DISTINCT FROM true
                   OR v_stored_sid IS NULL
                   OR v_stored_asked IS NULL
                   OR v_question_sid IS NULL
                   OR v_question_asked IS NULL
                   OR v_stored_sid IS DISTINCT FROM v_question_sid
                   OR v_stored_asked IS DISTINCT FROM v_question_asked
                THEN
                  outcome := 'conflict_obsolete_question';
                END IF;
              END IF;

              IF outcome IS NULL THEN
                INSERT INTO public.v2_commitment_event (
                  commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
                ) VALUES (
                  v_commitment,
                  v_clerk,
                  v_event_type,
                  v_occurred,
                  'v2_accomplishment',
                  jsonb_strip_nulls(jsonb_build_object(
                    'accomplishment_id', v_acc,
                    'attribution', v_attribution,
                    'accountability_outcome', true,
                    'existing_win_id', v_win.id,
                    'question_source_message_sid', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_sid ELSE NULL
                    END,
                    'question_asked_at', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_asked ELSE NULL
                    END
                  )),
                  v_event_key
                )
                RETURNING id INTO result_event_id;
                outcome := 'outcome_recorded';
                result_win_id := v_win.id;
                result_commitment_id := v_win.commitment_id;
                result_win_kind := v_win.win_kind;
                result_occurred_at := v_win.occurred_at;
                result_status := v_win.status;
                result_idempotency_key := v_event_key;
                IF v_attribution = 'accountability_reply' AND NOT v_commitment = ANY (v_close_goals) THEN
                  v_close_goals := v_close_goals || v_commitment;
                  v_close_sids := v_close_sids || v_question_sid;
                  v_close_asked := v_close_asked || v_question_asked;
                END IF;
              END IF;
            END IF;
          ELSE
            IF v_kind <> 'proud_moment' THEN
              SELECT c.*
              INTO v_goal
              FROM public.v2_commitment AS c
              WHERE c.id = v_commitment
                AND c.clerk_user_id = v_clerk
              FOR UPDATE;
              IF NOT FOUND THEN
                outcome := 'not_found';
              ELSIF v_goal.member_deleted_at IS NOT NULL THEN
                outcome := 'conflict_deleted';
              ELSIF v_goal.status = 'proposed'
                 OR v_goal.status NOT IN ('active', 'paused', 'completed', 'abandoned', 'superseded') THEN
                outcome := 'conflict_status';
              ELSIF v_attribution = 'accountability_reply' THEN
                SELECT
                  m.open_question_pending,
                  m.open_question_asked_at,
                  nullif(trim(m.open_question_source_message_sid), '')
                INTO v_pending, v_stored_asked, v_stored_sid
                FROM public.v2_commitment_sms_thread_memory AS m
                WHERE m.commitment_id = v_goal.id
                  AND m.clerk_user_id = v_clerk
                FOR UPDATE;
                IF NOT FOUND
                   OR v_goal.status IS DISTINCT FROM 'active'
                   OR v_pending IS DISTINCT FROM true
                   OR v_stored_sid IS NULL
                   OR v_stored_asked IS NULL
                   OR v_question_sid IS NULL
                   OR v_question_asked IS NULL
                   OR v_stored_sid IS DISTINCT FROM v_question_sid
                   OR v_stored_asked IS DISTINCT FROM v_question_asked
                THEN
                  outcome := 'conflict_obsolete_question';
                END IF;
              END IF;
            END IF;

            IF outcome IS NULL AND v_kind IN ('goal_win', 'proud_moment')
               AND (v_sid IS NOT NULL OR v_source_message IS NOT NULL) THEN
              SELECT m.id, m.message_sid
              INTO v_verified_message, v_verified_sid
              FROM public.sms_inbound_messages AS m
              WHERE m.clerk_user_id = v_clerk
                AND (v_source_message IS NULL OR m.id = v_source_message)
                AND (v_sid IS NULL OR m.message_sid = v_sid);
              IF NOT FOUND THEN
                v_verified_message := NULL;
                v_verified_sid := NULL;
                outcome := 'not_found';
              END IF;
            END IF;

            IF outcome IS NULL THEN
              v_event_id := NULL;
              IF v_wants_event THEN
                INSERT INTO public.v2_commitment_event (
                  commitment_id, clerk_user_id, event_type, occurred_at, source, payload_json, idempotency_key
                ) VALUES (
                  v_commitment,
                  v_clerk,
                  v_event_type,
                  v_occurred,
                  'v2_accomplishment',
                  jsonb_strip_nulls(jsonb_build_object(
                    'accomplishment_id', v_acc,
                    'attribution', v_attribution,
                    'accountability_outcome', true,
                    'question_source_message_sid', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_sid ELSE NULL
                    END,
                    'question_asked_at', CASE
                      WHEN v_attribution = 'accountability_reply' THEN v_question_asked ELSE NULL
                    END
                  )),
                  v_event_key
                )
                RETURNING id INTO v_event_id;
              END IF;

              IF v_kind IN ('goal_win', 'proud_moment') THEN
                INSERT INTO public.v2_win (
                  clerk_user_id, source_type, source_message_sid, source_message_id, source_event_id,
                  commitment_id, occurred_at, action_fact, why_meaningful, display_title, display_body,
                  display_body_is_archival_detail, occurred_local_date, occurred_time_known,
                  supporting_quote, relationship_type, recognition_mode, candidate_ordinal,
                  idempotency_key, schema_version, win_kind
                ) VALUES (
                  v_clerk,
                  v_source,
                  v_verified_sid,
                  v_verified_message,
                  v_event_id,
                  CASE WHEN v_kind = 'goal_win' THEN v_commitment ELSE NULL END,
                  v_occurred,
                  v_action,
                  v_why,
                  v_title,
                  v_body,
                  v_archival,
                  v_local_date,
                  v_time_known,
                  v_quote,
                  CASE WHEN v_kind = 'goal_win' THEN 'goal' ELSE 'whole_life' END,
                  v_recognition,
                  0,
                  v_win_key,
                  'win_v1',
                  CASE WHEN v_kind = 'goal_win' THEN 'goal_win' ELSE 'proud_moment' END
                )
                RETURNING id INTO result_win_id;
                result_event_id := v_event_id;
                result_commitment_id := CASE WHEN v_kind = 'goal_win' THEN v_commitment ELSE NULL END;
                result_win_kind := CASE WHEN v_kind = 'goal_win' THEN 'goal_win' ELSE 'proud_moment' END;
                result_occurred_at := v_occurred;
                result_status := 'active';
                result_idempotency_key := v_win_key;
                outcome := 'recorded';
              ELSE
                result_event_id := v_event_id;
                result_commitment_id := v_commitment;
                result_occurred_at := v_occurred;
                result_idempotency_key := v_event_key;
                outcome := v_kind;
              END IF;

              IF v_attribution = 'accountability_reply'
                 AND v_commitment IS NOT NULL
                 AND NOT v_commitment = ANY (v_close_goals) THEN
                v_close_goals := v_close_goals || v_commitment;
                v_close_sids := v_close_sids || v_question_sid;
                v_close_asked := v_close_asked || v_question_asked;
              END IF;
            END IF;
          END IF;
        EXCEPTION
          WHEN unique_violation OR foreign_key_violation OR check_violation OR not_null_violation THEN
            outcome := 'persistence_failed';
            result_win_id := NULL;
            result_event_id := NULL;
            result_commitment_id := NULL;
            result_win_kind := NULL;
            result_occurred_at := NULL;
            result_status := NULL;
        END;
      END IF;

      IF outcome IS NULL THEN
        outcome := 'persistence_failed';
      END IF;
      v_out := v_out || jsonb_build_array(jsonb_build_object(
        'item_index', item_index,
        'outcome', outcome,
        'result_win_id', result_win_id,
        'result_event_id', result_event_id,
        'result_commitment_id', result_commitment_id,
        'result_win_kind', result_win_kind,
        'result_idempotency_key', result_idempotency_key,
        'result_occurred_at', result_occurred_at,
        'result_status', result_status
      ));
    END LOOP;

    IF public.sms_account_deletion_member_blocked(v_clerk) THEN
      RAISE EXCEPTION 'v2_accomplishments_account_deletion_blocked' USING ERRCODE = 'P0001';
    END IF;

    IF coalesce(array_length(v_close_goals, 1), 0) > 0 THEN
      FOR v_close_at IN 1..array_length(v_close_goals, 1)
      LOOP
        UPDATE public.v2_commitment_sms_thread_memory AS m
        SET open_question_pending = false,
            updated_at = clock_timestamp()
        WHERE m.commitment_id = v_close_goals[v_close_at]
          AND m.clerk_user_id = v_clerk
          AND m.open_question_pending IS TRUE
          AND nullif(trim(m.open_question_source_message_sid), '') = v_close_sids[v_close_at]
          AND m.open_question_asked_at = v_close_asked[v_close_at];
      END LOOP;
    END IF;
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
      IF v_message = 'v2_accomplishments_account_deletion_blocked' THEN
        v_deletion_blocked := true;
      ELSE
        RAISE;
      END IF;
  END;

  IF v_deletion_blocked THEN
    item_index := NULL;
    outcome := 'account_deletion_blocked';
    result_win_id := NULL;
    result_event_id := NULL;
    result_commitment_id := NULL;
    result_win_kind := NULL;
    result_idempotency_key := NULL;
    result_occurred_at := NULL;
    result_status := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  FOR v_elem IN SELECT value FROM jsonb_array_elements(v_out)
  LOOP
    item_index := (v_elem->>'item_index')::integer;
    outcome := v_elem->>'outcome';
    result_win_id := CASE WHEN v_elem->>'result_win_id' IS NULL THEN NULL ELSE (v_elem->>'result_win_id')::uuid END;
    result_event_id := CASE WHEN v_elem->>'result_event_id' IS NULL THEN NULL ELSE (v_elem->>'result_event_id')::uuid END;
    result_commitment_id := CASE WHEN v_elem->>'result_commitment_id' IS NULL THEN NULL ELSE (v_elem->>'result_commitment_id')::uuid END;
    result_win_kind := v_elem->>'result_win_kind';
    result_idempotency_key := v_elem->>'result_idempotency_key';
    result_occurred_at := CASE WHEN v_elem->>'result_occurred_at' IS NULL THEN NULL ELSE (v_elem->>'result_occurred_at')::timestamptz END;
    result_status := v_elem->>'result_status';
    RETURN NEXT;
  END LOOP;
  RETURN;
END;
$v2_record_accomplishments$;



CREATE OR REPLACE FUNCTION public.v2_apply_future_context(
  p_clerk_user_id text,
  p_message_sid text,
  p_learned_at timestamptz,
  p_operations jsonb,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL
) RETURNS TABLE(result text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_apply_future_context$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_sid text := trim(coalesce(p_message_sid, ''));
  v_op jsonb;
  v_row public.v2_future_context%ROWTYPE;
  v_context uuid;
  v_request uuid;
  v_expected integer;
  v_meaning text;
  v_note text;
  v_precision text;
  v_reason text;
  v_start date;
  v_end date;
  v_goal uuid;
  v_not_applied integer := 0;
BEGIN
  IF length(v_clerk) = 0
     OR length(v_sid) = 0
     OR p_learned_at IS NULL
     OR jsonb_typeof(p_operations) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'v2_apply_future_context_invalid';
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(
       p_turn_message_sid, p_turn_token, 240, v_clerk
     ) THEN
    result := 'turn_lost';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  PERFORM pg_advisory_xact_lock(hashtext(v_clerk), hashtext('v2_future_context'));
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    result := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.v2_future_context
  WHERE clerk_user_id = v_clerk
  FOR UPDATE;

  FOR v_op IN
    SELECT value
    FROM jsonb_array_elements(coalesce(p_operations->'remember', '[]'::jsonb))
  LOOP
    v_context := (v_op->>'context_id')::uuid;
    v_request := (v_op->>'request_id')::uuid;
    v_meaning := left(btrim(coalesce(v_op->>'meaning', '')), 240);
    v_note := NULLIF(left(btrim(coalesce(v_op->>'timing_note', '')), 80), '');
    v_precision := v_op->>'timing_precision';
    v_start := NULLIF(v_op->>'local_date', '')::date;
    v_end := NULLIF(v_op->>'local_date_end', '')::date;
    v_goal := NULLIF(v_op->>'goal_id', '')::uuid;
    IF v_context IS NULL OR v_request IS NULL OR length(v_meaning) = 0 THEN
      RAISE EXCEPTION 'v2_apply_future_context_invalid_remember';
    END IF;
    IF v_precision NOT IN ('date', 'range', 'unknown') THEN
      RAISE EXCEPTION 'v2_apply_future_context_invalid_timing';
    END IF;
    IF v_goal IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM public.v2_commitment c
      WHERE c.id = v_goal
        AND c.clerk_user_id = v_clerk
        AND c.member_deleted_at IS NULL
    ) THEN
      v_goal := NULL;
    END IF;

    SELECT * INTO v_row
    FROM public.v2_future_context
    WHERE context_id = v_context
    FOR UPDATE;
    IF NOT FOUND THEN
      -- A later accepted member message wins. Do not insert a plan that message
      -- may already have corrected or cancelled, even when no closed row exists.
      IF EXISTS (
        SELECT 1
        FROM public.sms_inbound_coach_jobs j
        WHERE j.clerk_user_id = v_clerk
          AND j.message_sid IS DISTINCT FROM v_sid
          AND j.accepted_coaching_decision IS NOT NULL
          AND j.created_at >= p_learned_at
      ) THEN
        v_not_applied := v_not_applied + 1;
      ELSE
        INSERT INTO public.v2_future_context (
          context_id, clerk_user_id, meaning, timing_note, timing_precision,
          local_date, local_date_end, goal_id, source_message_sid, learned_at,
          version, status, last_request_id
        ) VALUES (
          v_context, v_clerk, v_meaning, v_note, v_precision,
          v_start, v_end, v_goal, v_sid, p_learned_at,
          1, 'active', v_request
        );
      END IF;
    ELSIF v_row.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RAISE EXCEPTION 'v2_apply_future_context_owner';
    ELSIF v_row.status = 'closed' THEN
      v_not_applied := v_not_applied + 1;
    END IF;
  END LOOP;

  FOR v_op IN
    SELECT value
    FROM jsonb_array_elements(coalesce(p_operations->'update', '[]'::jsonb))
  LOOP
    v_context := (v_op->>'context_id')::uuid;
    v_request := (v_op->>'request_id')::uuid;
    v_expected := (v_op->>'expected_version')::integer;
    v_meaning := left(btrim(coalesce(v_op->>'meaning', '')), 240);
    v_note := NULLIF(left(btrim(coalesce(v_op->>'timing_note', '')), 80), '');
    v_precision := v_op->>'timing_precision';
    v_start := NULLIF(v_op->>'local_date', '')::date;
    v_end := NULLIF(v_op->>'local_date_end', '')::date;
    v_goal := NULLIF(v_op->>'goal_id', '')::uuid;
    IF v_context IS NULL OR v_request IS NULL OR v_expected IS NULL OR length(v_meaning) = 0 THEN
      RAISE EXCEPTION 'v2_apply_future_context_invalid_update';
    END IF;
    IF v_goal IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM public.v2_commitment c
      WHERE c.id = v_goal
        AND c.clerk_user_id = v_clerk
        AND c.member_deleted_at IS NULL
    ) THEN
      v_goal := NULL;
    END IF;
    SELECT * INTO v_row
    FROM public.v2_future_context
    WHERE context_id = v_context
    FOR UPDATE;
    IF NOT FOUND THEN
      v_not_applied := v_not_applied + 1;
    ELSIF v_row.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RAISE EXCEPTION 'v2_apply_future_context_owner';
    ELSIF v_row.last_request_id = v_request THEN
      NULL;
    ELSIF v_row.status = 'active' AND v_row.version = v_expected THEN
      UPDATE public.v2_future_context
      SET meaning = v_meaning,
          timing_note = v_note,
          timing_precision = v_precision,
          local_date = v_start,
          local_date_end = v_end,
          goal_id = v_goal,
          source_message_sid = v_sid,
          updated_at = now(),
          version = v_row.version + 1,
          last_request_id = v_request
      WHERE context_id = v_context
        AND version = v_expected
        AND status = 'active';
    ELSE
      v_not_applied := v_not_applied + 1;
    END IF;
  END LOOP;

  FOR v_op IN
    SELECT value
    FROM jsonb_array_elements(coalesce(p_operations->'close', '[]'::jsonb))
  LOOP
    v_context := (v_op->>'context_id')::uuid;
    v_request := (v_op->>'request_id')::uuid;
    v_expected := (v_op->>'expected_version')::integer;
    v_reason := v_op->>'reason';
    IF v_context IS NULL OR v_request IS NULL OR v_expected IS NULL
       OR v_reason NOT IN ('cancelled', 'resolved', 'do_not_remember') THEN
      RAISE EXCEPTION 'v2_apply_future_context_invalid_close';
    END IF;
    SELECT * INTO v_row
    FROM public.v2_future_context
    WHERE context_id = v_context
    FOR UPDATE;
    IF NOT FOUND THEN
      v_not_applied := v_not_applied + 1;
    ELSIF v_row.clerk_user_id IS DISTINCT FROM v_clerk THEN
      RAISE EXCEPTION 'v2_apply_future_context_owner';
    ELSIF v_row.last_request_id = v_request THEN
      NULL;
    ELSIF v_row.status = 'active' AND v_row.version = v_expected THEN
      UPDATE public.v2_future_context
      SET meaning = '',
          timing_note = NULL,
          timing_precision = 'unknown',
          local_date = NULL,
          local_date_end = NULL,
          goal_id = NULL,
          source_message_sid = v_sid,
          updated_at = now(),
          version = v_row.version + 1,
          status = 'closed',
          close_reason = v_reason,
          last_request_id = v_request
      WHERE context_id = v_context
        AND version = v_expected
        AND status = 'active';
    ELSE
      v_not_applied := v_not_applied + 1;
    END IF;
  END LOOP;

  result := CASE WHEN v_not_applied = 0 THEN 'applied' ELSE 'superseded' END;
  RETURN NEXT;
END;
$v2_apply_future_context$;



CREATE OR REPLACE FUNCTION public.v2_persist_member_memory_boundary(
  p_clerk_user_id text,
  p_request_id text,
  p_sources jsonb,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_request text := nullif(trim(coalesce(p_request_id, '')), '');
  v_existing public.v2_member_memory_boundary%ROWTYPE;
  v_epoch integer;
  v_source jsonb;
BEGIN
  IF v_clerk = '' THEN
    RETURN 'failed';
  END IF;
  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(
       p_turn_message_sid, p_turn_token, 240, v_clerk
     ) THEN
    RETURN 'turn_lost';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
  END IF;
  SELECT * INTO v_existing
  FROM public.v2_member_memory_boundary
  WHERE clerk_user_id = v_clerk
  FOR UPDATE;
  IF v_request IS NOT NULL
     AND v_existing.last_request_id = v_request
     AND v_existing.withhold_retrieval THEN
    RETURN 'applied';
  END IF;
  v_epoch := coalesce(v_existing.epoch, 0) + 1;
  INSERT INTO public.v2_member_memory_boundary (
    clerk_user_id, withhold_retrieval, epoch, last_request_id, updated_at
  ) VALUES (
    v_clerk, true, v_epoch, v_request, now()
  )
  ON CONFLICT (clerk_user_id) DO UPDATE
  SET withhold_retrieval = true,
      epoch = EXCLUDED.epoch,
      last_request_id = EXCLUDED.last_request_id,
      updated_at = now();
  IF jsonb_typeof(p_sources) = 'array' THEN
    FOR v_source IN SELECT value FROM jsonb_array_elements(p_sources)
    LOOP
      IF v_source->>'source_kind' NOT IN ('inbound', 'outbound') THEN
        CONTINUE;
      END IF;
      IF coalesce(v_source->>'source_id', '') = '' THEN
        CONTINUE;
      END IF;
      IF v_source->>'reason' NOT IN ('do_not_remember', 'do_not_discuss') THEN
        CONTINUE;
      END IF;
      INSERT INTO public.v2_member_memory_boundary_source (
        clerk_user_id, source_kind, source_id, reason
      ) VALUES (
        v_clerk,
        v_source->>'source_kind',
        v_source->>'source_id',
        v_source->>'reason'
      )
      ON CONFLICT (clerk_user_id, source_kind, source_id) DO UPDATE
      SET reason = EXCLUDED.reason;
      IF v_source->>'source_kind' = 'inbound' THEN
        UPDATE public.v2_member_memory_embedding
        SET status = 'excluded', updated_at = now()
        WHERE clerk_user_id = v_clerk
          AND source_kind = 'inbound'
          AND source_id = v_source->>'source_id';
      END IF;
    END LOOP;
  END IF;
  RETURN 'applied';
END;
$$;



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
     OR (
       length(trim(coalesce(p_clerk_user_id, ''))) > 0
       AND NOT public.v2_hold_inbound_member_turn(
         p_turn_message_sid,
         p_turn_token,
         240,
         trim(p_clerk_user_id)
       )
     ) THEN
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
     OR (
       length(trim(coalesce(p_clerk_user_id, ''))) > 0
       AND NOT public.v2_hold_inbound_member_turn(
         p_turn_message_sid,
         p_turn_token,
         240,
         trim(p_clerk_user_id)
       )
     ) THEN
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



CREATE OR REPLACE FUNCTION public.v2_apply_goal_objective(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_posture text,
  p_objective_text text,
  p_expected_updated_at timestamptz,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL
)
RETURNS TABLE (outcome text, current_updated_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_apply_goal_objective$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_posture text := nullif(lower(trim(coalesce(p_posture, ''))), '');
  v_text text := nullif(regexp_replace(trim(coalesce(p_objective_text, '')), '\s+', ' ', 'g'), '');
  v_lock text;
  v_row public.v2_commitment%ROWTYPE;
  v_new timestamptz;
BEGIN
  IF v_clerk = '' OR p_commitment_id IS NULL OR p_expected_updated_at IS NULL THEN
    outcome := 'invalid_input';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_posture IS NULL OR v_posture NOT IN ('established', 'none', 'declined', 'deferred', 'achieved') THEN
    outcome := 'invalid_input';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_posture IN ('established', 'achieved') THEN
    IF v_text IS NULL OR char_length(v_text) < 2 OR char_length(v_text) > 500 THEN
      outcome := 'invalid_input';
      current_updated_at := NULL;
      RETURN NEXT;
      RETURN;
    END IF;
  ELSE
    v_text := NULL;
  END IF;

  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(
       p_turn_message_sid, p_turn_token, 240, v_clerk
     ) THEN
    outcome := 'turn_lost';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock = 'account_deletion_blocked' THEN
    outcome := 'account_deletion_blocked';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_lock <> 'ok' THEN
    outcome := 'invalid_input';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO v_row
  FROM public.v2_commitment
  WHERE id = p_commitment_id
    AND clerk_user_id = v_clerk
  FOR UPDATE;

  IF NOT FOUND THEN
    outcome := 'not_found';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.member_deleted_at IS NOT NULL THEN
    outcome := 'conflict_deleted';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.status NOT IN ('active', 'paused', 'completed') THEN
    outcome := 'conflict_status';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.objective_posture IS NOT DISTINCT FROM v_posture
     AND v_row.overarching_objective IS NOT DISTINCT FROM v_text THEN
    outcome := 'replayed';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    outcome := 'stale';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE public.v2_commitment
  SET overarching_objective = v_text,
      objective_posture = v_posture,
      updated_at = clock_timestamp()
  WHERE id = p_commitment_id
    AND clerk_user_id = v_clerk
    AND updated_at IS NOT DISTINCT FROM p_expected_updated_at
  RETURNING updated_at INTO v_new;

  IF v_new IS NULL THEN
    outcome := 'stale';
    current_updated_at := v_row.updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  outcome := 'applied';
  current_updated_at := v_new;
  RETURN NEXT;
END;
$v2_apply_goal_objective$;



DROP FUNCTION public.v2_hold_inbound_member_turn(text, uuid, integer);

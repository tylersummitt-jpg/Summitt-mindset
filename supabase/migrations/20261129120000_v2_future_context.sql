-- Member-owned future context: plans, commitments, and ongoing circumstances.
-- Not standing relationship memory, not durable evidence, and not a win.
-- Closed rows keep an id, version, and close reason. They do not keep the member's words.
-- Do not execute this file from the application.

CREATE TABLE public.v2_future_context (
  context_id uuid PRIMARY KEY,
  clerk_user_id text NOT NULL,
  meaning text NOT NULL,
  timing_note text NULL,
  timing_precision text NOT NULL,
  local_date date NULL,
  local_date_end date NULL,
  goal_id uuid NULL,
  source_message_sid text NOT NULL,
  learned_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'active',
  close_reason text NULL,
  last_request_id uuid NOT NULL,
  CONSTRAINT v2_future_context_clerk_chk CHECK (length(trim(clerk_user_id)) > 0),
  CONSTRAINT v2_future_context_sid_chk CHECK (length(trim(source_message_sid)) > 0),
  CONSTRAINT v2_future_context_meaning_len_chk CHECK (char_length(meaning) <= 240),
  CONSTRAINT v2_future_context_timing_note_len_chk CHECK (
    timing_note IS NULL OR char_length(timing_note) <= 80
  ),
  CONSTRAINT v2_future_context_version_chk CHECK (version >= 1),
  CONSTRAINT v2_future_context_status_chk CHECK (status IN ('active', 'closed')),
  CONSTRAINT v2_future_context_precision_chk CHECK (
    timing_precision IN ('date', 'range', 'unknown')
  ),
  CONSTRAINT v2_future_context_active_meaning_chk CHECK (
    status <> 'active' OR char_length(btrim(meaning)) > 0
  ),
  CONSTRAINT v2_future_context_dates_chk CHECK (
    (
      timing_precision = 'unknown'
      AND local_date IS NULL
      AND local_date_end IS NULL
    )
    OR (
      timing_precision = 'date'
      AND local_date IS NOT NULL
      AND local_date_end IS NULL
    )
    OR (
      timing_precision = 'range'
      AND local_date IS NOT NULL
      AND local_date_end IS NOT NULL
      AND local_date <= local_date_end
    )
  ),
  CONSTRAINT v2_future_context_closed_stripped_chk CHECK (
    status <> 'closed'
    OR (
      meaning = ''
      AND timing_note IS NULL
      AND goal_id IS NULL
      AND local_date IS NULL
      AND local_date_end IS NULL
      AND timing_precision = 'unknown'
    )
  ),
  CONSTRAINT v2_future_context_close_reason_chk CHECK (
    (status = 'active' AND close_reason IS NULL)
    OR (
      status = 'closed'
      AND close_reason IN ('cancelled', 'resolved', 'do_not_remember')
    )
  )
);

CREATE INDEX idx_v2_future_context_clerk_active
  ON public.v2_future_context (clerk_user_id, status, context_id);

COMMENT ON TABLE public.v2_future_context IS
  'Active coaching plans and circumstances. Closed rows are tombstones without the member''s words.';

ALTER TABLE public.v2_future_context ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.v2_future_context FROM PUBLIC;
REVOKE ALL ON TABLE public.v2_future_context FROM anon;
REVOKE ALL ON TABLE public.v2_future_context FROM authenticated;

GRANT ALL PRIVILEGES ON TABLE public.v2_future_context TO service_role;
GRANT SELECT ON TABLE public.v2_future_context TO readonly_user;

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
     AND NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240) THEN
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

REVOKE ALL ON FUNCTION public.v2_apply_future_context(text, text, timestamptz, jsonb, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_future_context(text, text, timestamptz, jsonb, text, uuid)
  TO service_role;

-- Account deletion removes future context with the member's other content.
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

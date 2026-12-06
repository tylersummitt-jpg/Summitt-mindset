-- Accomplishment integrity: one accountability outcome per question, current-goal
-- victory links, home-day completion, and consistent victory dates.
--
-- Replaces the verified production bodies:
--   v2_record_accomplishments a900e47ff68ab0429affcf0c1ca4d232
--   v2_apply_user_win_edit_mutation 0a8d3a2d5d915f5a7b9c91ade4efe5c6
-- Both keep SECURITY INVOKER, search_path=public, and public qualification.
-- The accomplishment writer keeps its four arguments. CREATE OR REPLACE
-- preserves its owner and grants.
--
-- The edit function gains one trailing optional date. The previous ten-argument
-- function is dropped in this same transaction, without CASCADE, so PostgREST
-- does not see two overloads. A caller that omits p_occurred_local_date still
-- resolves this function. p_now keeps its default.
--
-- When that older caller leaves occurred_at unchanged, the stored calendar day
-- and time-known flag stay, and the wording or association edit is allowed.
-- When that older caller changes occurred_at and does not supply the calendar
-- day, the edit returns error. No revision is written and the victory is not
-- changed. Ambiguous legacy edits can fail during the database-first deployment
-- until the application that sends p_occurred_local_date is deployed.
--
-- After apply, reload the API schema cache manually:
--   NOTIFY pgrst, 'reload schema';
--
-- No historical win, event, or revision rows are rewritten. The two new
-- revision columns stay null on existing revision rows.

ALTER TABLE public.v2_win_revision
  ADD COLUMN IF NOT EXISTS previous_occurred_local_date date,
  ADD COLUMN IF NOT EXISTS previous_occurred_time_known boolean;

COMMENT ON COLUMN public.v2_win_revision.previous_occurred_local_date IS
  'Explicit calendar day before this user edit. Null when the victory had no stored local date. Not backfilled.';

COMMENT ON COLUMN public.v2_win_revision.previous_occurred_time_known IS
  'occurred_time_known before this user edit. Null on revisions written before this column existed.';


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
  v_local_text text;
  v_local_invalid boolean := false;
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
  v_goal_day boolean := false;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_day_win public.v2_win%ROWTYPE;
  v_force text[];
  v_q_n integer := 0;
  v_q_at integer := 0;
  v_q_index integer[] := ARRAY[]::integer[];
  v_q_commit uuid[] := ARRAY[]::uuid[];
  v_q_sid text[] := ARRAY[]::text[];
  v_q_asked timestamptz[] := ARRAY[]::timestamptz[];
  v_q_kind text[] := ARRAY[]::text[];
  v_q_acc text[] := ARRAY[]::text[];
  v_group_i integer;
  v_group_j integer;
  v_keep integer;
  v_keep_acc text;
  v_first boolean;
  v_types text[];
  v_accs text[];
  v_answered boolean;
  v_hist record;
  v_hist_sid text;
  v_hist_asked timestamptz;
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

    -- One successfully recorded new accountability outcome per question.
    -- Only an item that passes the same structural, ownership, source, and
    -- open-question checks as the write path can join the group. Exact replays
    -- stay out of the group so the write path can replay them. A contradiction
    -- or an answer already in history rejects every eligible new answer.
    -- Equivalent answers are not chosen here: the first one that actually
    -- records closes the question, and a later new answer conflicts.
    -- idx_v2_commitment_event_commitment_occurred covers the history scan.
    v_force := array_fill(''::text, ARRAY[v_count]);
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
    LOOP
      v_q_at := v_q_at + 1;
      v_kind := NULL;
      v_attribution := NULL;
      v_recognition := NULL;
      v_acc := NULL;
      v_commitment := NULL;
      v_question_sid := NULL;
      v_question_asked := NULL;
      v_occurred := NULL;
      v_action := '';
      v_title := '';
      v_body := '';
      v_why := NULL;
      v_quote := NULL;
      v_source := NULL;
      v_sid := NULL;
      v_source_message := NULL;
      v_existing_win := NULL;
      v_existing_bad := false;
      v_local_date := NULL;
      v_local_text := NULL;
      v_local_invalid := false;
      BEGIN
        v_kind := CASE WHEN jsonb_typeof(v_item->'kind') = 'string' THEN v_item->>'kind' ELSE NULL END;
        v_attribution := CASE WHEN jsonb_typeof(v_item->'attribution') = 'string' THEN v_item->>'attribution' ELSE NULL END;
        v_recognition := CASE WHEN jsonb_typeof(v_item->'recognition_mode') = 'string' THEN v_item->>'recognition_mode' ELSE NULL END;
        v_acc := CASE WHEN jsonb_typeof(v_item->'accomplishment_id') = 'string' THEN trim(v_item->>'accomplishment_id') ELSE NULL END;
        v_action := trim(regexp_replace(coalesce(v_item->>'action_fact', ''), '\s+', ' ', 'g'));
        v_title := trim(regexp_replace(coalesce(v_item->>'display_title', ''), '\s+', ' ', 'g'));
        v_body := trim(regexp_replace(coalesce(v_item->>'display_body', ''), '\s+', ' ', 'g'));
        v_why := nullif(trim(regexp_replace(coalesce(v_item->>'why_meaningful', ''), '\s+', ' ', 'g')), '');
        v_quote := nullif(trim(regexp_replace(coalesce(v_item->>'supporting_quote', ''), '\s+', ' ', 'g')), '');
        v_source := CASE WHEN jsonb_typeof(v_item->'source_type') = 'string' THEN v_item->>'source_type' ELSE NULL END;
        IF jsonb_typeof(v_item->'source_message_sid') = 'string' THEN
          v_sid := nullif(trim(v_item->>'source_message_sid'), '');
        END IF;
        IF jsonb_typeof(v_item->'question_source_message_sid') = 'string' THEN
          v_question_sid := nullif(trim(v_item->>'question_source_message_sid'), '');
        END IF;
        IF jsonb_typeof(v_item->'commitment_id') = 'string' THEN
          v_commitment := (v_item->>'commitment_id')::uuid;
        END IF;
        IF jsonb_typeof(v_item->'question_asked_at') = 'string'
           AND nullif(trim(v_item->>'question_asked_at'), '') IS NOT NULL THEN
          v_question_asked := (v_item->>'question_asked_at')::timestamptz;
        END IF;
        IF jsonb_typeof(v_item->'occurred_at') = 'string'
           AND nullif(trim(v_item->>'occurred_at'), '') IS NOT NULL THEN
          v_occurred := (v_item->>'occurred_at')::timestamptz;
        END IF;
        IF jsonb_typeof(v_item->'source_message_id') = 'string' THEN
          v_source_message := (v_item->>'source_message_id')::uuid;
        ELSIF v_item->'source_message_id' IS NOT NULL
          AND jsonb_typeof(v_item->'source_message_id') IS DISTINCT FROM 'null' THEN
          v_kind := NULL;
        END IF;
        IF jsonb_typeof(v_item->'existing_win_id') = 'string' THEN
          v_existing_win := (v_item->>'existing_win_id')::uuid;
        ELSIF v_item->'existing_win_id' IS NOT NULL
          AND jsonb_typeof(v_item->'existing_win_id') IS DISTINCT FROM 'null' THEN
          v_existing_bad := true;
        END IF;
        IF jsonb_typeof(v_item->'occurrence_local_date') IS NOT NULL
           AND jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'null' THEN
          IF jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'string' THEN
            v_local_invalid := true;
          ELSE
            v_local_text := nullif(trim(v_item->>'occurrence_local_date'), '');
            IF v_local_text IS NULL OR v_local_text !~ '^\d{4}-\d{2}-\d{2}$' THEN
              v_local_invalid := true;
            ELSE
              v_local_date := v_local_text::date;
            END IF;
          END IF;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          CONTINUE;
      END;
      IF v_local_invalid
         OR v_existing_bad
         OR v_attribution IS DISTINCT FROM 'accountability_reply'
         OR v_kind IS NULL
         OR v_kind NOT IN ('goal_win', 'missed', 'partial')
         OR v_commitment IS NULL
         OR v_question_sid IS NULL
         OR char_length(v_question_sid) > 128
         OR v_question_asked IS NULL
         OR v_acc IS NULL
         OR v_acc = ''
         OR char_length(v_acc) > 128
         OR v_occurred IS NULL
         OR v_source IS NULL
         OR v_source NOT IN ('sms_inbound', 'system_event', 'manual')
         OR (v_source = 'sms_inbound' AND v_sid IS NULL)
         OR (v_recognition IS NOT NULL AND v_recognition NOT IN ('user_identified', 'coach_recognized'))
         OR (v_kind IN ('missed', 'partial') AND v_existing_win IS NOT NULL)
         OR coalesce(v_item->>'goal_day_completion' = 'true', false)
         OR (
           v_kind = 'goal_win'
           AND v_existing_win IS NULL
           AND (
             v_recognition IS NULL
             OR v_recognition NOT IN ('user_identified', 'coach_recognized')
             OR v_action = ''
             OR char_length(v_action) > 240
             OR v_title = ''
             OR char_length(v_title) > 80
             OR v_body = ''
             OR char_length(v_body) > 240
             OR (v_why IS NOT NULL AND char_length(v_why) > 360)
             OR (v_quote IS NOT NULL AND char_length(v_quote) > 240)
           )
         ) THEN
        CONTINUE;
      END IF;
      v_event_type := CASE
        WHEN v_kind = 'goal_win' THEN 'user_yes'
        WHEN v_kind = 'missed' THEN 'user_no'
        ELSE 'user_partial'
      END;
      v_win_key := 'win_v1:accomplishment:'
        || char_length(v_clerk)::text || ':' || v_clerk || ':'
        || char_length(v_acc)::text || ':' || v_acc;
      v_event_key := 'goal_outcome:v1:'
        || char_length(v_clerk)::text || ':' || v_clerk || ':'
        || char_length(v_acc)::text || ':' || v_acc;
      PERFORM 1
      FROM public.v2_win AS w
      WHERE w.clerk_user_id = v_clerk
        AND w.idempotency_key = v_win_key;
      IF FOUND THEN
        CONTINUE;
      END IF;
      PERFORM 1
      FROM public.v2_commitment_event AS e
      WHERE e.clerk_user_id = v_clerk
        AND e.idempotency_key = v_event_key;
      IF FOUND THEN
        CONTINUE;
      END IF;
      PERFORM 1
      FROM public.v2_commitment AS c
      WHERE c.id = v_commitment
        AND c.clerk_user_id = v_clerk
        AND c.member_deleted_at IS NULL
        AND c.status = 'active';
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      IF v_existing_win IS NOT NULL THEN
        PERFORM 1
        FROM public.v2_win AS w
        WHERE w.id = v_existing_win
          AND w.clerk_user_id = v_clerk
          AND w.win_kind = 'goal_win'
          AND w.commitment_id IS NOT DISTINCT FROM v_commitment;
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
      END IF;
      IF v_sid IS NOT NULL OR v_source_message IS NOT NULL THEN
        PERFORM 1
        FROM public.sms_inbound_messages AS m
        WHERE m.clerk_user_id = v_clerk
          AND (v_source_message IS NULL OR m.id = v_source_message)
          AND (v_sid IS NULL OR m.message_sid = v_sid);
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
      END IF;
      PERFORM 1
      FROM public.v2_commitment_sms_thread_memory AS m
      WHERE m.commitment_id = v_commitment
        AND m.clerk_user_id = v_clerk
        AND m.open_question_pending IS TRUE
        AND nullif(trim(m.open_question_source_message_sid), '') IS NOT DISTINCT FROM v_question_sid
        AND m.open_question_asked_at IS NOT DISTINCT FROM v_question_asked;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      v_q_n := v_q_n + 1;
      v_q_index := v_q_index || v_q_at;
      v_q_commit := v_q_commit || v_commitment;
      v_q_sid := v_q_sid || v_question_sid;
      v_q_asked := v_q_asked || v_question_asked;
      v_q_kind := v_q_kind || v_event_type;
      v_q_acc := v_q_acc || v_acc;
    END LOOP;

    FOR v_group_i IN 1..coalesce(v_q_n, 0)
    LOOP
      v_keep := v_q_index[v_group_i];
      v_first := true;
      FOR v_group_j IN 1..v_q_n
      LOOP
        IF v_q_commit[v_group_j] = v_q_commit[v_group_i]
           AND v_q_sid[v_group_j] = v_q_sid[v_group_i]
           AND v_q_asked[v_group_j] IS NOT DISTINCT FROM v_q_asked[v_group_i]
           AND v_q_index[v_group_j] < v_keep THEN
          v_first := false;
        END IF;
      END LOOP;
      IF NOT v_first THEN
        CONTINUE;
      END IF;
      v_types := ARRAY[]::text[];
      v_accs := ARRAY[]::text[];
      v_keep_acc := v_q_acc[v_group_i];
      FOR v_group_j IN 1..v_q_n
      LOOP
        IF v_q_commit[v_group_j] = v_q_commit[v_group_i]
           AND v_q_sid[v_group_j] = v_q_sid[v_group_i]
           AND v_q_asked[v_group_j] IS NOT DISTINCT FROM v_q_asked[v_group_i] THEN
          IF NOT v_q_kind[v_group_j] = ANY (v_types) THEN
            v_types := v_types || v_q_kind[v_group_j];
          END IF;
          IF NOT v_q_acc[v_group_j] = ANY (v_accs) THEN
            v_accs := v_accs || v_q_acc[v_group_j];
          END IF;
          IF v_q_index[v_group_j] < v_keep THEN
            v_keep := v_q_index[v_group_j];
            v_keep_acc := v_q_acc[v_group_j];
          END IF;
        END IF;
      END LOOP;
      v_answered := false;
      FOR v_hist IN
        SELECT e.event_type, e.payload_json
        FROM public.v2_commitment_event AS e
        WHERE e.commitment_id = v_q_commit[v_group_i]
          AND e.clerk_user_id = v_clerk
          AND e.source = 'v2_accomplishment'
          AND e.event_type IN ('user_yes', 'user_no', 'user_partial')
      LOOP
        BEGIN
          IF coalesce(v_hist.payload_json->>'attribution', '') IS DISTINCT FROM 'accountability_reply' THEN
            CONTINUE;
          END IF;
          v_hist_sid := nullif(trim(coalesce(v_hist.payload_json->>'question_source_message_sid', '')), '');
          v_hist_asked := NULL;
          IF nullif(v_hist.payload_json->>'question_asked_at', '') IS NOT NULL THEN
            v_hist_asked := (v_hist.payload_json->>'question_asked_at')::timestamptz;
          END IF;
          IF v_hist_sid IS NOT DISTINCT FROM v_q_sid[v_group_i]
             AND v_hist_asked IS NOT NULL
             AND v_hist_asked IS NOT DISTINCT FROM v_q_asked[v_group_i] THEN
            v_answered := true;
            EXIT;
          END IF;
        EXCEPTION
          WHEN invalid_text_representation
            OR datetime_field_overflow
            OR invalid_datetime_format
            OR invalid_time_zone_displacement_value THEN
            NULL;
        END;
      END LOOP;
      FOR v_group_j IN 1..v_q_n
      LOOP
        IF v_q_commit[v_group_j] = v_q_commit[v_group_i]
           AND v_q_sid[v_group_j] = v_q_sid[v_group_i]
           AND v_q_asked[v_group_j] IS NOT DISTINCT FROM v_q_asked[v_group_i]
           AND (
             v_answered
             OR coalesce(array_length(v_types, 1), 0) > 1
           ) THEN
          v_force[v_q_index[v_group_j]] := 'conflict_obsolete_question';
        END IF;
      END LOOP;
    END LOOP;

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
      IF coalesce(v_force[v_i], '') = 'conflict_obsolete_question' THEN
        outcome := 'conflict_obsolete_question';
      ELSE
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
      v_archival := coalesce(v_item->>'display_body_is_archival_detail' = 'true', false);
      v_local_date := NULL;
      v_local_text := NULL;
      v_local_invalid := false;
      IF jsonb_typeof(v_item->'occurrence_local_date') IS NOT NULL
         AND jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'null' THEN
        IF jsonb_typeof(v_item->'occurrence_local_date') IS DISTINCT FROM 'string' THEN
          v_local_invalid := true;
        ELSE
          v_local_text := nullif(trim(v_item->>'occurrence_local_date'), '');
          IF v_local_text IS NULL OR v_local_text !~ '^\d{4}-\d{2}-\d{2}$' THEN
            v_local_invalid := true;
          ELSE
            BEGIN
              v_local_date := v_local_text::date;
            EXCEPTION
              WHEN invalid_text_representation
                OR datetime_field_overflow
                OR invalid_datetime_format
                OR invalid_time_zone_displacement_value THEN
                v_local_date := NULL;
                v_local_invalid := true;
            END;
          END IF;
        END IF;
      END IF;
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


      v_day_start := NULL;
      v_day_end := NULL;
      BEGIN
        IF jsonb_typeof(v_item->'day_range_start') = 'string' THEN
          v_day_start := (v_item->>'day_range_start')::timestamptz;
        END IF;
        IF jsonb_typeof(v_item->'day_range_end') = 'string' THEN
          v_day_end := (v_item->>'day_range_end')::timestamptz;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation
          OR datetime_field_overflow
          OR invalid_datetime_format
          OR invalid_time_zone_displacement_value THEN
          v_day_start := NULL;
          v_day_end := NULL;
      END;
      v_goal_day := v_count = 1
        AND coalesce(v_item->>'goal_day_completion' = 'true', false)
        AND v_kind = 'goal_win'
        AND v_attribution = 'independent'
        AND v_source = 'manual'
        AND v_commitment IS NOT NULL
        AND v_local_date IS NOT NULL
        AND v_time_known IS FALSE
        AND v_existing_win IS NULL
        AND v_existing_bad IS NOT TRUE
        AND v_occurred IS NOT NULL
        AND v_day_start IS NOT NULL
        AND v_day_end IS NOT NULL
        AND v_day_end > v_day_start
        AND v_day_end <= v_day_start + interval '25 hours'
        AND v_day_end >= v_day_start + interval '23 hours'
        AND v_occurred >= v_day_start
        AND v_occurred < v_day_end;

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
         OR v_local_invalid
         OR (coalesce(v_item->>'goal_day_completion' = 'true', false) AND NOT v_goal_day)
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
               OR (v_original_occurred IS DISTINCT FROM v_occurred AND NOT v_goal_day)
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
            ELSIF v_kind = 'goal_win'
              AND v_win.commitment_id IS DISTINCT FROM v_commitment THEN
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

              IF outcome IS NULL
                 AND v_attribution = 'accountability_reply'
                 AND (v_sid IS NOT NULL OR v_source_message IS NOT NULL) THEN
                PERFORM 1
                FROM public.sms_inbound_messages AS m
                WHERE m.clerk_user_id = v_clerk
                  AND (v_source_message IS NULL OR m.id = v_source_message)
                  AND (v_sid IS NULL OR m.message_sid = v_sid);
                IF NOT FOUND THEN
                  outcome := 'not_found';
                END IF;
              END IF;

              IF outcome IS NULL
                 AND v_attribution = 'accountability_reply'
                 AND NOT coalesce(v_i = ANY (v_q_index), false) THEN
                outcome := 'conflict_obsolete_question';
              END IF;

              IF outcome IS NULL
                 AND v_attribution = 'accountability_reply'
                 AND coalesce(array_length(v_close_goals, 1), 0) > 0 THEN
                FOR v_close_at IN 1..array_length(v_close_goals, 1)
                LOOP
                  IF v_close_goals[v_close_at] IS NOT DISTINCT FROM v_commitment
                     AND v_close_sids[v_close_at] IS NOT DISTINCT FROM v_question_sid
                     AND v_close_asked[v_close_at] IS NOT DISTINCT FROM v_question_asked THEN
                    outcome := 'conflict_obsolete_question';
                    EXIT;
                  END IF;
                END LOOP;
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

            IF outcome IS NULL AND v_goal_day AND v_goal.status IS DISTINCT FROM 'active' THEN
              outcome := 'conflict_status';
            END IF;

            IF outcome IS NULL
               AND (v_sid IS NOT NULL OR v_source_message IS NOT NULL)
               AND (
                 v_kind IN ('goal_win', 'proud_moment')
                 OR v_attribution = 'accountability_reply'
               ) THEN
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


            IF outcome IS NULL AND v_goal_day THEN
              SELECT w.*
              INTO v_day_win
              FROM public.v2_win AS w
              WHERE w.clerk_user_id = v_clerk
                AND w.commitment_id = v_commitment
                AND w.status = 'active'
                AND w.win_kind = 'goal_win'
                AND (
                  w.occurred_local_date = v_local_date
                  OR (
                    w.occurred_local_date IS NULL
                    AND w.occurred_at >= v_day_start
                    AND w.occurred_at < v_day_end
                  )
                )
              ORDER BY w.occurred_at ASC, w.id ASC
              LIMIT 1;
              IF FOUND THEN
                outcome := 'recognized';
                result_win_id := v_day_win.id;
                result_event_id := NULL;
                result_commitment_id := v_day_win.commitment_id;
                result_win_kind := v_day_win.win_kind;
                result_occurred_at := v_day_win.occurred_at;
                result_status := v_day_win.status;
                result_idempotency_key := v_day_win.idempotency_key;
              END IF;
            END IF;

            IF outcome IS NULL
               AND v_attribution = 'accountability_reply'
               AND NOT coalesce(v_i = ANY (v_q_index), false) THEN
              outcome := 'conflict_obsolete_question';
            END IF;

            IF outcome IS NULL
               AND v_attribution = 'accountability_reply'
               AND coalesce(array_length(v_close_goals, 1), 0) > 0 THEN
              FOR v_close_at IN 1..array_length(v_close_goals, 1)
              LOOP
                IF v_close_goals[v_close_at] IS NOT DISTINCT FROM v_commitment
                   AND v_close_sids[v_close_at] IS NOT DISTINCT FROM v_question_sid
                   AND v_close_asked[v_close_at] IS NOT DISTINCT FROM v_question_asked THEN
                  outcome := 'conflict_obsolete_question';
                  EXIT;
                END IF;
              END LOOP;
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

DROP FUNCTION public.v2_apply_user_win_edit_mutation(
  uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz
);

CREATE FUNCTION public.v2_apply_user_win_edit_mutation(
  p_win_id uuid,
  p_clerk_user_id text,
  p_expected_updated_at timestamptz,
  p_display_title text,
  p_display_body text,
  p_occurred_at timestamptz,
  p_commitment_id uuid,
  p_supporting_quote text,
  p_action_fact text,
  p_now timestamptz DEFAULT now(),
  p_occurred_local_date date DEFAULT NULL
)
RETURNS TABLE (
  result text,
  updated_at timestamptz,
  revision_id uuid
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $v2_apply_user_win_edit_mutation$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_title text := trim(coalesce(p_display_title, ''));
  v_body text := trim(coalesce(p_display_body, ''));
  v_action text := trim(coalesce(p_action_fact, ''));
  v_lock text;
  v_row public.v2_win%ROWTYPE;
  v_revision_id uuid;
  v_new_updated_at timestamptz;
  v_next_local date;
  v_next_known boolean;
BEGIN
  IF p_win_id IS NULL OR length(v_clerk) = 0 OR p_expected_updated_at IS NULL THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  IF length(v_title) = 0 OR length(v_title) > 80 THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  IF length(v_body) = 0 OR length(v_body) > 240 THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  IF length(v_action) = 0 OR length(v_action) > 240 THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  IF p_occurred_at IS NULL THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  IF p_supporting_quote IS NOT NULL AND char_length(p_supporting_quote) > 240 THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  v_lock := public.v2_lock_member_goal_mutation(v_clerk);
  IF v_lock IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  SELECT *
  INTO v_row
  FROM public.v2_win
  WHERE id = p_win_id
    AND clerk_user_id = v_clerk
    AND status = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN QUERY SELECT 'conflict'::text, v_row.updated_at, NULL::uuid;
    RETURN;
  END IF;

  IF p_commitment_id IS NOT NULL THEN
    PERFORM 1
    FROM public.v2_commitment AS c
    WHERE c.id = p_commitment_id
      AND c.clerk_user_id = v_clerk;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
      RETURN;
    END IF;
  END IF;

  IF p_occurred_local_date IS NOT NULL THEN
    v_next_local := p_occurred_local_date;
    v_next_known := false;
  ELSIF p_occurred_at IS NOT DISTINCT FROM v_row.occurred_at THEN
    v_next_local := v_row.occurred_local_date;
    v_next_known := v_row.occurred_time_known;
  ELSE
    -- An older caller changed the instant and did not authorize a calendar day.
    -- Reject the edit. Stored occurrence metadata stays, and no revision is written.
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz, NULL::uuid;
    RETURN;
  END IF;

  INSERT INTO public.v2_win_revision (
    win_id,
    clerk_user_id,
    edited_at,
    previous_display_title,
    previous_display_body,
    previous_occurred_at,
    previous_commitment_id,
    previous_supporting_quote,
    previous_action_fact,
    previous_why_meaningful,
    previous_relationship_type,
    previous_occurred_local_date,
    previous_occurred_time_known,
    editor_source
  )
  VALUES (
    v_row.id,
    v_row.clerk_user_id,
    p_now,
    v_row.display_title,
    v_row.display_body,
    v_row.occurred_at,
    v_row.commitment_id,
    v_row.supporting_quote,
    v_row.action_fact,
    v_row.why_meaningful,
    v_row.relationship_type,
    v_row.occurred_local_date,
    v_row.occurred_time_known,
    'user'
  )
  RETURNING id INTO v_revision_id;

  UPDATE public.v2_win
  SET
    display_title = v_title,
    display_body = v_body,
    occurred_at = p_occurred_at,
    occurred_local_date = v_next_local,
    occurred_time_known = v_next_known,
    commitment_id = p_commitment_id,
    supporting_quote = p_supporting_quote,
    action_fact = v_action,
    user_edited_at = p_now
  WHERE id = v_row.id
    AND clerk_user_id = v_clerk
    AND status = 'active'
    AND public.v2_win.updated_at = p_expected_updated_at
  RETURNING public.v2_win.updated_at INTO v_new_updated_at;

  IF v_new_updated_at IS NULL THEN
    RAISE EXCEPTION 'v2_win_edit_conflict_after_revision'
      USING ERRCODE = '40001';
  END IF;

  RETURN QUERY SELECT 'applied'::text, v_new_updated_at, v_revision_id;
END;
$v2_apply_user_win_edit_mutation$;

COMMENT ON FUNCTION public.v2_apply_user_win_edit_mutation(
  uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz, date
) IS
  'Atomic user victory edit. Locks the member, rejects another member''s goal, and updates presentation and occurrence together. An older caller that changes occurred_at without p_occurred_local_date is rejected so stored occurrence metadata is not cleared.';

REVOKE ALL ON FUNCTION public.v2_apply_user_win_edit_mutation(
  uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz, date
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_apply_user_win_edit_mutation(
  uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz, date
) FROM anon;
REVOKE ALL ON FUNCTION public.v2_apply_user_win_edit_mutation(
  uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz, date
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_user_win_edit_mutation(
  uuid, text, timestamptz, text, text, timestamptz, uuid, text, text, timestamptz, date
) TO service_role;

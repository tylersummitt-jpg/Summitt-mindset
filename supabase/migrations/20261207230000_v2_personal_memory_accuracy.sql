-- Accurate standing coaching facts and subject restrictions.
-- Replaces two existing functions. Adds one jsonb column to the existing
-- boundary row. Does not add a table, queue, cron job, or feature flag.
--
-- Lock order when both memory systems are touched:
--   1. shared sms_account_deletion_member
--   2. exclusive v2_member_memory_boundary
--   3. relationship-memory lock 6091213
-- Indexing and boundary persist stop at the boundary lock. They do not take
-- 6091213. A relationship-memory mutation takes the boundary lock before
-- 6091213 so the two cannot deadlock.
--
-- A 5-argument boundary call, which is what the currently deployed app sends,
-- still sets member-wide withhold. The new app passes p_withhold_retrieval
-- explicitly. Omitted subject changes leave the stored list alone.

ALTER TABLE public.v2_member_memory_boundary
  ADD COLUMN IF NOT EXISTS subjects jsonb NOT NULL DEFAULT '[]'::jsonb;

DO $d2subjects$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'v2_member_memory_boundary_subjects_array'
  ) THEN
    ALTER TABLE public.v2_member_memory_boundary
      ADD CONSTRAINT v2_member_memory_boundary_subjects_array
      CHECK (jsonb_typeof(subjects) = 'array');
  END IF;
END
$d2subjects$;

CREATE OR REPLACE FUNCTION public.v2_apply_coach_relationship_memory_mutations(
  p_clerk_user_id TEXT,
  p_adds JSONB DEFAULT '[]'::jsonb,
  p_updates JSONB DEFAULT '[]'::jsonb,
  p_deletes JSONB DEFAULT '[]'::jsonb
)
RETURNS TABLE (
  result TEXT,
  item_count INTEGER,
  total_chars INTEGER,
  add_count INTEGER,
  update_count INTEGER,
  delete_count INTEGER
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d2crm$
DECLARE
  v_clerk TEXT := trim(coalesce(p_clerk_user_id, ''));
  v_adds JSONB;
  v_updates JSONB;
  v_deletes JSONB;
  v_add_n INTEGER;
  v_update_n INTEGER;
  v_delete_n INTEGER;
  v_elem JSONB;
  v_text TEXT;
  v_current TEXT;
  v_id UUID;
  v_update_ids UUID[] := ARRAY[]::uuid[];
  v_update_texts TEXT[] := ARRAY[]::text[];
  v_delete_ids UUID[] := ARRAY[]::uuid[];
  v_add_texts TEXT[] := ARRAY[]::text[];
  v_i INTEGER;
  v_item_count INTEGER;
  v_total_chars INTEGER;
  v_material_updates INTEGER := 0;
  v_changed BOOLEAN := false;
BEGIN
  IF length(v_clerk) = 0 THEN
    RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_clerk'
      USING ERRCODE = '22023';
  END IF;

  -- Shared deletion lock first. Purge takes this lock exclusively and does
  -- not take the boundary or relationship-memory locks.
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    result := 'account_deletion_blocked';
    item_count := 0;
    total_chars := 0;
    add_count := 0;
    update_count := 0;
    delete_count := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('v2_member_memory_boundary'),
    hashtext(v_clerk)
  );
  PERFORM pg_advisory_xact_lock(6091213, hashtext(v_clerk));

  v_adds := coalesce(p_adds, '[]'::jsonb);
  IF jsonb_typeof(v_adds) = 'null' THEN
    v_adds := '[]'::jsonb;
  END IF;
  v_updates := coalesce(p_updates, '[]'::jsonb);
  IF jsonb_typeof(v_updates) = 'null' THEN
    v_updates := '[]'::jsonb;
  END IF;
  v_deletes := coalesce(p_deletes, '[]'::jsonb);
  IF jsonb_typeof(v_deletes) = 'null' THEN
    v_deletes := '[]'::jsonb;
  END IF;

  IF jsonb_typeof(v_adds) <> 'array'
     OR jsonb_typeof(v_updates) <> 'array'
     OR jsonb_typeof(v_deletes) <> 'array' THEN
    RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_payload'
      USING ERRCODE = '22023';
  END IF;

  v_add_n := jsonb_array_length(v_adds);
  v_update_n := jsonb_array_length(v_updates);
  v_delete_n := jsonb_array_length(v_deletes);

  IF v_add_n + v_update_n + v_delete_n > 6 THEN
    RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_op_cap'
      USING ERRCODE = '22023';
  END IF;

  IF v_add_n = 0 AND v_update_n = 0 AND v_delete_n = 0 THEN
    SELECT
      COUNT(*)::integer,
      coalesce(SUM(char_length(memory_text)), 0)::integer
    INTO v_item_count, v_total_chars
    FROM public.v2_coach_relationship_memory
    WHERE clerk_user_id = v_clerk;
    result := 'applied';
    item_count := v_item_count;
    total_chars := v_total_chars;
    add_count := 0;
    update_count := 0;
    delete_count := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(v_adds) AS t(value)
  LOOP
    IF jsonb_typeof(v_elem) <> 'string' THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_add'
        USING ERRCODE = '22023';
    END IF;
    v_text := trim(v_elem #>> '{}');
    IF length(v_text) = 0 OR char_length(v_text) > 400 THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_add'
        USING ERRCODE = '22023';
    END IF;
    v_add_texts := array_append(v_add_texts, v_text);
  END LOOP;

  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(v_updates) AS t(value)
  LOOP
    IF jsonb_typeof(v_elem) <> 'object' THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_update'
        USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_elem -> 'memory_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_elem -> 'text') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_update'
        USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_id := (v_elem ->> 'memory_id')::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_id'
          USING ERRCODE = '22023';
    END;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_id'
        USING ERRCODE = '22023';
    END IF;

    v_text := trim(v_elem ->> 'text');
    IF length(v_text) = 0 OR char_length(v_text) > 400 THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_update'
        USING ERRCODE = '22023';
    END IF;

    IF v_id = ANY (v_update_ids) THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_duplicate_id'
        USING ERRCODE = '22023';
    END IF;

    v_update_ids := array_append(v_update_ids, v_id);
    v_update_texts := array_append(v_update_texts, v_text);
  END LOOP;

  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(v_deletes) AS t(value)
  LOOP
    IF jsonb_typeof(v_elem) <> 'string' THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_delete'
        USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_id := (v_elem #>> '{}')::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_id'
          USING ERRCODE = '22023';
    END;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_invalid_id'
        USING ERRCODE = '22023';
    END IF;

    IF v_id = ANY (v_delete_ids) THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_duplicate_id'
        USING ERRCODE = '22023';
    END IF;
    IF v_id = ANY (v_update_ids) THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_id_conflict'
        USING ERRCODE = '22023';
    END IF;

    v_delete_ids := array_append(v_delete_ids, v_id);
  END LOOP;

  FOREACH v_id IN ARRAY v_update_ids
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM public.v2_coach_relationship_memory
      WHERE memory_id = v_id
        AND clerk_user_id = v_clerk
    ) THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_id_not_owned'
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  FOREACH v_id IN ARRAY v_delete_ids
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM public.v2_coach_relationship_memory
      WHERE memory_id = v_id
        AND clerk_user_id = v_clerk
    ) THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_id_not_owned'
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  FOREACH v_id IN ARRAY v_delete_ids
  LOOP
    DELETE FROM public.v2_coach_relationship_memory
    WHERE memory_id = v_id
      AND clerk_user_id = v_clerk;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_id_not_owned'
        USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF v_delete_n > 0 THEN
    v_changed := true;
  END IF;

  FOR v_i IN 1..coalesce(array_length(v_update_ids, 1), 0)
  LOOP
    SELECT memory_text
      INTO v_current
    FROM public.v2_coach_relationship_memory
    WHERE memory_id = v_update_ids[v_i]
      AND clerk_user_id = v_clerk;
    IF v_current IS DISTINCT FROM v_update_texts[v_i] THEN
      UPDATE public.v2_coach_relationship_memory
      SET memory_text = v_update_texts[v_i],
          updated_at = now()
      WHERE memory_id = v_update_ids[v_i]
        AND clerk_user_id = v_clerk;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_id_not_owned'
          USING ERRCODE = '22023';
      END IF;
      v_material_updates := v_material_updates + 1;
      v_changed := true;
    END IF;
  END LOOP;

  FOR v_i IN 1..coalesce(array_length(v_add_texts, 1), 0)
  LOOP
    INSERT INTO public.v2_coach_relationship_memory (clerk_user_id, memory_text)
    VALUES (v_clerk, v_add_texts[v_i]);
  END LOOP;
  IF v_add_n > 0 THEN
    v_changed := true;
  END IF;

  SELECT
    COUNT(*)::integer,
    coalesce(SUM(char_length(memory_text)), 0)::integer
  INTO v_item_count, v_total_chars
  FROM public.v2_coach_relationship_memory
  WHERE clerk_user_id = v_clerk;

  IF v_item_count > 40 THEN
    RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_item_cap'
      USING ERRCODE = '22023';
  END IF;

  IF v_total_chars > 4000 THEN
    RAISE EXCEPTION 'v2_apply_coach_relationship_memory_mutations_char_cap'
      USING ERRCODE = '22023';
  END IF;

  -- A real change advances the existing boundary epoch in this same
  -- transaction. Withhold and subjects stay as they are. A no-op does not.
  IF v_changed THEN
    INSERT INTO public.v2_member_memory_boundary (
      clerk_user_id, withhold_retrieval, epoch, subjects, updated_at
    ) VALUES (
      v_clerk, false, 1, '[]'::jsonb, now()
    )
    ON CONFLICT (clerk_user_id) DO UPDATE
    SET epoch = public.v2_member_memory_boundary.epoch + 1,
        updated_at = now();
  END IF;

  result := 'applied';
  item_count := v_item_count;
  total_chars := v_total_chars;
  add_count := v_add_n;
  update_count := v_material_updates;
  delete_count := v_delete_n;
  RETURN NEXT;
END;
$d2crm$;

COMMENT ON FUNCTION public.v2_apply_coach_relationship_memory_mutations(TEXT, JSONB, JSONB, JSONB) IS
  'Atomic standing-memory mutations for one member. Checks account deletion, rejects another member''s ids, and advances the memory-boundary epoch only when a fact actually changes.';

REVOKE ALL ON FUNCTION public.v2_apply_coach_relationship_memory_mutations(TEXT, JSONB, JSONB, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_coach_relationship_memory_mutations(TEXT, JSONB, JSONB, JSONB)
  TO service_role;

DROP FUNCTION IF EXISTS public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid);

CREATE FUNCTION public.v2_persist_member_memory_boundary(
  p_clerk_user_id text,
  p_request_id text,
  p_sources jsonb,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL,
  p_withhold_retrieval boolean DEFAULT NULL,
  p_subject_changes jsonb DEFAULT NULL,
  p_lift_withhold boolean DEFAULT false
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d2boundary$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_request text := nullif(trim(coalesce(p_request_id, '')), '');
  v_existing public.v2_member_memory_boundary%ROWTYPE;
  v_epoch integer;
  v_source jsonb;
  v_zero vector(1536) := array_fill(0::real, ARRAY[1536])::vector(1536);
  v_subjects jsonb := '[]'::jsonb;
  v_next_subjects jsonb;
  v_changes jsonb := coalesce(p_subject_changes, 'null'::jsonb);
  v_ops jsonb;
  v_elem jsonb;
  v_text text;
  v_restriction text;
  v_subject_id text;
  v_found jsonb;
  v_add_n integer := 0;
  v_lift_n integer := 0;
  v_set_n integer := 0;
  v_subjects_changed boolean := false;
  v_sources_changed boolean := false;
  v_withhold boolean;
  v_old_reason text;
  v_reason text;
  v_owned boolean;
  v_legacy boolean := p_withhold_retrieval IS NULL;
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
  IF p_lift_withhold IS TRUE AND p_withhold_retrieval IS TRUE THEN
    RETURN 'failed';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtext('v2_member_memory_boundary'),
    hashtext(v_clerk)
  );
  SELECT * INTO v_existing
  FROM public.v2_member_memory_boundary
  WHERE clerk_user_id = v_clerk
  FOR UPDATE;

  IF v_request IS NOT NULL
     AND v_existing.clerk_user_id IS NOT NULL
     AND v_existing.last_request_id = v_request THEN
    PERFORM public.v2_member_memory_exclude_derived(v_clerk);
    RETURN 'applied';
  END IF;

  IF v_existing.clerk_user_id IS NOT NULL THEN
    v_subjects := coalesce(v_existing.subjects, '[]'::jsonb);
  END IF;
  IF jsonb_typeof(v_subjects) <> 'array' THEN
    RETURN 'failed';
  END IF;

  IF jsonb_typeof(v_changes) = 'null' THEN
    v_changes := '{}'::jsonb;
  ELSIF jsonb_typeof(v_changes) <> 'object' THEN
    RETURN 'failed';
  ELSIF EXISTS (
    SELECT 1
    FROM jsonb_object_keys(v_changes) AS key
    WHERE key NOT IN ('add', 'lift', 'set_restriction')
  ) THEN
    RETURN 'failed';
  END IF;

  v_ops := coalesce(v_changes -> 'add', '[]'::jsonb);
  IF jsonb_typeof(v_ops) <> 'array' THEN
    RETURN 'failed';
  END IF;
  v_add_n := jsonb_array_length(v_ops);
  v_ops := coalesce(v_changes -> 'lift', '[]'::jsonb);
  IF jsonb_typeof(v_ops) <> 'array' THEN
    RETURN 'failed';
  END IF;
  v_lift_n := jsonb_array_length(v_ops);
  v_ops := coalesce(v_changes -> 'set_restriction', '[]'::jsonb);
  IF jsonb_typeof(v_ops) <> 'array' THEN
    RETURN 'failed';
  END IF;
  v_set_n := jsonb_array_length(v_ops);
  IF v_add_n + v_lift_n + v_set_n > 6 THEN
    RETURN 'failed';
  END IF;

  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(coalesce(v_changes -> 'add', '[]'::jsonb)) AS t(value)
  LOOP
    IF jsonb_typeof(v_elem) <> 'object'
       OR jsonb_typeof(v_elem -> 'text') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_elem -> 'restriction') IS DISTINCT FROM 'string' THEN
      RETURN 'failed';
    END IF;
    v_text := trim(v_elem ->> 'text');
    v_restriction := v_elem ->> 'restriction';
    IF char_length(v_text) = 0
       OR char_length(v_text) > 160
       OR v_restriction NOT IN ('do_not_discuss', 'do_not_remember') THEN
      RETURN 'failed';
    END IF;
    v_found := NULL;
    SELECT item
      INTO v_found
    FROM jsonb_array_elements(v_subjects) AS item
    WHERE lower(trim(item ->> 'text')) = lower(v_text)
    LIMIT 1;
    IF v_found IS NULL THEN
      IF jsonb_array_length(v_subjects) >= 20 THEN
        RETURN 'failed';
      END IF;
      v_subjects := v_subjects || jsonb_build_array(jsonb_build_object(
        'subject_id', gen_random_uuid(),
        'text', v_text,
        'restriction', v_restriction
      ));
      v_subjects_changed := true;
    ELSIF v_found ->> 'restriction' = 'do_not_discuss'
          AND v_restriction = 'do_not_remember' THEN
      SELECT coalesce(jsonb_agg(
        CASE
          WHEN item ->> 'subject_id' = v_found ->> 'subject_id'
          THEN jsonb_set(item, '{restriction}', '"do_not_remember"'::jsonb)
          ELSE item
        END
      ), '[]'::jsonb)
        INTO v_subjects
      FROM jsonb_array_elements(v_subjects) AS item;
      v_subjects_changed := true;
    END IF;
  END LOOP;

  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(coalesce(v_changes -> 'lift', '[]'::jsonb)) AS t(value)
  LOOP
    IF jsonb_typeof(v_elem) <> 'string' THEN
      RETURN 'failed';
    END IF;
    v_subject_id := trim(v_elem #>> '{}');
    BEGIN
      PERFORM v_subject_id::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RETURN 'failed';
    END;
    IF NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_subjects) AS item
      WHERE item ->> 'subject_id' = v_subject_id
    ) THEN
      RETURN 'failed';
    END IF;
  END LOOP;
  IF v_lift_n > 0 THEN
    SELECT coalesce(jsonb_agg(item), '[]'::jsonb)
      INTO v_next_subjects
    FROM jsonb_array_elements(v_subjects) AS item
    WHERE NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(coalesce(v_changes -> 'lift', '[]'::jsonb)) AS lifted
      WHERE trim(lifted #>> '{}') = item ->> 'subject_id'
    );
    v_subjects := v_next_subjects;
    v_subjects_changed := true;
  END IF;

  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(coalesce(v_changes -> 'set_restriction', '[]'::jsonb)) AS t(value)
  LOOP
    IF jsonb_typeof(v_elem) <> 'object'
       OR jsonb_typeof(v_elem -> 'subject_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_elem -> 'restriction') IS DISTINCT FROM 'string' THEN
      RETURN 'failed';
    END IF;
    v_subject_id := trim(v_elem ->> 'subject_id');
    v_restriction := v_elem ->> 'restriction';
    IF v_restriction NOT IN ('do_not_discuss', 'do_not_remember') THEN
      RETURN 'failed';
    END IF;
    BEGIN
      PERFORM v_subject_id::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RETURN 'failed';
    END;
    SELECT item
      INTO v_found
    FROM jsonb_array_elements(v_subjects) AS item
    WHERE item ->> 'subject_id' = v_subject_id
    LIMIT 1;
    IF v_found IS NULL THEN
      RETURN 'failed';
    END IF;
    IF v_found ->> 'restriction' = 'do_not_remember'
       AND v_restriction = 'do_not_discuss' THEN
      RETURN 'failed';
    END IF;
    IF v_found ->> 'restriction' = 'do_not_discuss'
       AND v_restriction = 'do_not_remember' THEN
      SELECT coalesce(jsonb_agg(
        CASE
          WHEN item ->> 'subject_id' = v_subject_id
          THEN jsonb_set(item, '{restriction}', '"do_not_remember"'::jsonb)
          ELSE item
        END
      ), '[]'::jsonb)
        INTO v_subjects
      FROM jsonb_array_elements(v_subjects) AS item;
      v_subjects_changed := true;
    END IF;
  END LOOP;

  IF v_legacy THEN
    v_withhold := true;
  ELSIF p_lift_withhold IS TRUE THEN
    v_withhold := false;
  ELSIF p_withhold_retrieval IS TRUE THEN
    v_withhold := true;
  ELSE
    v_withhold := coalesce(v_existing.withhold_retrieval, false);
  END IF;

  -- Every exact source must already belong to this member. A missing or
  -- foreign reference fails the whole call before any restriction write.
  IF jsonb_typeof(p_sources) = 'array' THEN
    FOR v_source IN SELECT value FROM jsonb_array_elements(p_sources)
    LOOP
      IF v_source ->> 'source_kind' NOT IN ('inbound', 'outbound') THEN
        CONTINUE;
      END IF;
      IF coalesce(v_source ->> 'source_id', '') = '' THEN
        CONTINUE;
      END IF;
      IF v_source ->> 'reason' NOT IN ('do_not_remember', 'do_not_discuss') THEN
        CONTINUE;
      END IF;
      v_owned := false;
      IF v_source ->> 'source_kind' = 'inbound' THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.sms_inbound_messages m
          WHERE m.clerk_user_id = v_clerk
            AND m.message_sid = v_source ->> 'source_id'
            AND m.received_at IS NOT NULL
            AND length(btrim(coalesce(m.raw_body, ''))) > 0
        ) INTO v_owned;
      ELSE
        SELECT EXISTS (
          SELECT 1
          FROM public.sms_send_events s
          WHERE s.clerk_user_id = v_clerk
            AND s.status = 'sent'
            AND s.message_sid = v_source ->> 'source_id'
            AND s.created_at IS NOT NULL
            AND length(btrim(coalesce(s.sms_body, ''))) > 0
          UNION ALL
          SELECT 1
          FROM public.sms_inbound_coach_jobs j
          WHERE j.clerk_user_id = v_clerk
            AND j.status = 'sent'
            AND j.outbound_message_sid = v_source ->> 'source_id'
            AND j.sent_at IS NOT NULL
            AND length(btrim(coalesce(j.reply_body, ''))) > 0
          UNION ALL
          SELECT 1
          FROM public.sms_weekly_send_events w
          WHERE w.clerk_user_id = v_clerk
            AND w.status = 'sent'
            AND w.id::text = v_source ->> 'source_id'
            AND w.created_at IS NOT NULL
            AND length(btrim(coalesce(
              w.metadata->>'sms_body',
              w.metadata->>'body',
              w.metadata->>'final_body',
              ''
            ))) > 0
        ) INTO v_owned;
      END IF;
      IF NOT v_owned THEN
        RETURN 'failed';
      END IF;
    END LOOP;
  END IF;

  IF jsonb_typeof(p_sources) = 'array' THEN
    FOR v_source IN SELECT value FROM jsonb_array_elements(p_sources)
    LOOP
      IF v_source ->> 'source_kind' NOT IN ('inbound', 'outbound') THEN
        CONTINUE;
      END IF;
      IF coalesce(v_source ->> 'source_id', '') = '' THEN
        CONTINUE;
      END IF;
      IF v_source ->> 'reason' NOT IN ('do_not_remember', 'do_not_discuss') THEN
        CONTINUE;
      END IF;
      v_reason := v_source ->> 'reason';
      v_old_reason := NULL;
      SELECT reason
        INTO v_old_reason
      FROM public.v2_member_memory_boundary_source
      WHERE clerk_user_id = v_clerk
        AND source_kind = v_source ->> 'source_kind'
        AND source_id = v_source ->> 'source_id';
      IF NOT FOUND THEN
        INSERT INTO public.v2_member_memory_boundary_source (
          clerk_user_id, source_kind, source_id, reason
        ) VALUES (
          v_clerk,
          v_source ->> 'source_kind',
          v_source ->> 'source_id',
          v_reason
        );
        v_sources_changed := true;
      ELSIF v_old_reason = 'do_not_remember' THEN
        NULL;
      ELSIF v_old_reason IS DISTINCT FROM v_reason THEN
        UPDATE public.v2_member_memory_boundary_source
        SET reason = v_reason
        WHERE clerk_user_id = v_clerk
          AND source_kind = v_source ->> 'source_kind'
          AND source_id = v_source ->> 'source_id';
        v_sources_changed := true;
      END IF;
      IF v_source ->> 'source_kind' = 'inbound' THEN
        UPDATE public.v2_member_memory_embedding
        SET status = 'excluded',
            embedding = v_zero,
            updated_at = now()
        WHERE clerk_user_id = v_clerk
          AND source_kind = 'inbound'
          AND source_id = v_source ->> 'source_id';
      END IF;
    END LOOP;
  END IF;

  IF NOT v_legacy
     AND NOT v_subjects_changed
     AND NOT v_sources_changed
     AND v_withhold IS NOT DISTINCT FROM coalesce(v_existing.withhold_retrieval, false)
     AND v_existing.clerk_user_id IS NOT NULL THEN
    RETURN 'none';
  END IF;
  IF NOT v_legacy
     AND NOT v_subjects_changed
     AND NOT v_sources_changed
     AND v_withhold IS NOT DISTINCT FROM false
     AND v_existing.clerk_user_id IS NULL THEN
    RETURN 'none';
  END IF;

  v_epoch := coalesce(v_existing.epoch, 0) + 1;
  INSERT INTO public.v2_member_memory_boundary (
    clerk_user_id, withhold_retrieval, epoch, last_request_id, updated_at, subjects
  ) VALUES (
    v_clerk, v_withhold, v_epoch, v_request, now(), v_subjects
  )
  ON CONFLICT (clerk_user_id) DO UPDATE
  SET withhold_retrieval = EXCLUDED.withhold_retrieval,
      epoch = EXCLUDED.epoch,
      last_request_id = EXCLUDED.last_request_id,
      updated_at = now(),
      subjects = EXCLUDED.subjects;
  PERFORM public.v2_member_memory_exclude_derived(v_clerk);
  RETURN 'applied';
END;
$d2boundary$;

COMMENT ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean) IS
  'Stores exact-source exclusions, subject restrictions, and member-wide withhold on the existing boundary row. A 5-argument call still sets withhold. An explicit false does not, and does not clear an existing withhold unless p_lift_withhold is true.';

REVOKE ALL ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean)
  TO service_role;

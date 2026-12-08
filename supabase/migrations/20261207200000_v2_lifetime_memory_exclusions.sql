-- Lifetime retrieval honors the existing boundary tables.
-- Does not add a table, queue, cron job, or an indexing floor.
-- Lifetime indexing stays disabled in the application.

CREATE OR REPLACE FUNCTION public.v2_member_memory_preceding_outbound(
  p_clerk_user_id text,
  p_before timestamptz
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_send_at timestamptz;
  v_send_sid text;
  v_send_body text;
  v_job_at timestamptz;
  v_job_sid text;
  v_job_body text;
BEGIN
  IF v_clerk = '' OR p_before IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT s.created_at, s.message_sid, s.sms_body
    INTO v_send_at, v_send_sid, v_send_body
  FROM public.sms_send_events s
  WHERE s.clerk_user_id = v_clerk
    AND s.status = 'sent'
    AND s.message_sid IS NOT NULL
    AND s.created_at IS NOT NULL
    AND s.created_at < p_before
  ORDER BY s.created_at DESC
  LIMIT 1;
  SELECT j.sent_at, j.outbound_message_sid, j.reply_body
    INTO v_job_at, v_job_sid, v_job_body
  FROM public.sms_inbound_coach_jobs j
  WHERE j.clerk_user_id = v_clerk
    AND j.status = 'sent'
    AND j.outbound_message_sid IS NOT NULL
    AND j.sent_at IS NOT NULL
    AND j.sent_at < p_before
  ORDER BY j.sent_at DESC
  LIMIT 1;
  -- Equal timestamps keep the scheduled send. Weekly sends are not preceding coach text.
  IF v_job_at IS NOT NULL AND (v_send_at IS NULL OR v_job_at > v_send_at) THEN
    IF length(btrim(coalesce(v_job_body, ''))) > 0 THEN
      RETURN v_job_sid;
    END IF;
    RETURN NULL;
  END IF;
  IF v_send_at IS NOT NULL AND length(btrim(coalesce(v_send_body, ''))) > 0 THEN
    RETURN v_send_sid;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.v2_member_memory_exclude_derived(p_clerk_user_id text)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_zero vector(1536) := array_fill(0::real, ARRAY[1536])::vector(1536);
BEGIN
  IF v_clerk = '' THEN
    RETURN;
  END IF;
  UPDATE public.v2_member_memory_embedding AS stored
  SET status = 'excluded',
      embedding = v_zero,
      updated_at = now()
  FROM (
    SELECT e.clerk_user_id,
           e.source_kind,
           e.source_id,
           public.v2_member_memory_preceding_outbound(e.clerk_user_id, e.occurred_at) AS preceding_id
    FROM public.v2_member_memory_embedding e
    WHERE e.clerk_user_id = v_clerk
      AND e.source_kind = 'inbound'
      AND e.status = 'active'
  ) AS derived
  WHERE stored.clerk_user_id = derived.clerk_user_id
    AND stored.source_kind = derived.source_kind
    AND stored.source_id = derived.source_id
    AND derived.preceding_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.v2_member_memory_boundary_source s
      WHERE s.clerk_user_id = stored.clerk_user_id
        AND s.source_kind = 'outbound'
        AND s.source_id = derived.preceding_id
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.v2_search_member_memory_embedding(
  p_clerk_user_id text,
  p_query vector(1536),
  p_limit integer,
  p_after timestamptz,
  p_before timestamptz
)
RETURNS TABLE (source_id text, occurred_at timestamptz, distance double precision, embedding vector(1536))
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT e.source_id,
         e.occurred_at,
         (e.embedding <=> p_query) AS distance,
         e.embedding
  FROM public.v2_member_memory_embedding e
  WHERE e.clerk_user_id = trim(p_clerk_user_id)
    AND e.status = 'active'
    AND (p_after IS NULL OR e.occurred_at > p_after)
    AND (p_before IS NULL OR e.occurred_at < p_before)
    AND NOT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_boundary b
      WHERE b.clerk_user_id = e.clerk_user_id
        AND b.withhold_retrieval
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_boundary_source s
      WHERE s.clerk_user_id = e.clerk_user_id
        AND s.source_kind = 'inbound'
        AND s.source_id = e.source_id
    )
  ORDER BY e.embedding <=> p_query
  LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 12);
$$;

CREATE OR REPLACE FUNCTION public.v2_member_memory_text_hits(
  p_clerk_user_id text,
  p_query text,
  p_limit integer,
  p_after timestamptz DEFAULT NULL
)
RETURNS TABLE (source_id text, occurred_at timestamptz)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH lex AS (
    SELECT lexeme
    FROM unnest(to_tsvector('simple', left(coalesce(p_query, ''), 200))) AS token(lexeme, positions)
    WHERE length(lexeme) >= 4
  ),
  q AS (
    SELECT to_tsquery('simple', string_agg(lexeme || ':*', ' | ')) AS query
    FROM lex
  )
  SELECT m.message_sid, m.received_at
  FROM public.sms_inbound_messages m
  CROSS JOIN q
  WHERE q.query IS NOT NULL
    AND m.clerk_user_id = trim(p_clerk_user_id)
    AND m.received_at IS NOT NULL
    AND (p_after IS NULL OR m.received_at > p_after)
    AND to_tsvector('simple', coalesce(m.raw_body, '')) @@ q.query
    AND NOT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_boundary b
      WHERE b.clerk_user_id = m.clerk_user_id
        AND b.withhold_retrieval
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_boundary_source s
      WHERE s.clerk_user_id = m.clerk_user_id
        AND s.source_kind = 'inbound'
        AND s.source_id = m.message_sid
    )
  ORDER BY m.received_at DESC
  LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 8);
$$;

CREATE OR REPLACE FUNCTION public.v2_member_memory_window(
  p_clerk_user_id text,
  p_anchor_source_id text,
  p_at timestamptz,
  p_radius integer
)
RETURNS TABLE (
  source_kind text,
  source_id text,
  speaker text,
  occurred_at timestamptz,
  body text,
  relation text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH gate AS (
    SELECT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_boundary b
      WHERE b.clerk_user_id = trim(p_clerk_user_id)
        AND b.withhold_retrieval
    ) AS withheld
  ),
  msgs AS (
    SELECT 'inbound'::text AS source_kind,
           m.message_sid AS source_id,
           'member'::text AS speaker,
           m.received_at AS occurred_at,
           m.raw_body AS body
    FROM public.sms_inbound_messages m
    WHERE m.clerk_user_id = trim(p_clerk_user_id)
      AND m.received_at IS NOT NULL
      AND length(btrim(coalesce(m.raw_body, ''))) > 0
      AND NOT (SELECT withheld FROM gate)
      AND NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_boundary_source s
        WHERE s.clerk_user_id = m.clerk_user_id
          AND s.source_kind = 'inbound'
          AND s.source_id = m.message_sid
      )
    UNION ALL
    SELECT 'outbound'::text,
           s.message_sid,
           'coach'::text,
           s.created_at,
           s.sms_body
    FROM public.sms_send_events s
    WHERE s.clerk_user_id = trim(p_clerk_user_id)
      AND s.status = 'sent'
      AND s.message_sid IS NOT NULL
      AND s.created_at IS NOT NULL
      AND length(btrim(coalesce(s.sms_body, ''))) > 0
      AND NOT (SELECT withheld FROM gate)
      AND NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_boundary_source src
        WHERE src.clerk_user_id = s.clerk_user_id
          AND src.source_kind = 'outbound'
          AND src.source_id = s.message_sid
      )
    UNION ALL
    SELECT 'outbound'::text,
           j.outbound_message_sid,
           'coach'::text,
           j.sent_at,
           j.reply_body
    FROM public.sms_inbound_coach_jobs j
    WHERE j.clerk_user_id = trim(p_clerk_user_id)
      AND j.status = 'sent'
      AND j.outbound_message_sid IS NOT NULL
      AND j.sent_at IS NOT NULL
      AND length(btrim(coalesce(j.reply_body, ''))) > 0
      AND NOT (SELECT withheld FROM gate)
      AND NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_boundary_source src
        WHERE src.clerk_user_id = j.clerk_user_id
          AND src.source_kind = 'outbound'
          AND src.source_id = j.outbound_message_sid
      )
    UNION ALL
    SELECT 'outbound'::text,
           w.id::text,
           'coach'::text,
           w.created_at,
           coalesce(
             nullif(btrim(w.metadata->>'sms_body'), ''),
             nullif(btrim(w.metadata->>'body'), ''),
             nullif(btrim(w.metadata->>'final_body'), ''),
             nullif(btrim(w.metadata #>> '{final_voice_gate,final_body}'), '')
           )
    FROM public.sms_weekly_send_events w
    WHERE w.clerk_user_id = trim(p_clerk_user_id)
      AND w.status = 'sent'
      AND w.created_at IS NOT NULL
      AND length(btrim(coalesce(w.metadata->>'sms_body', w.metadata->>'body', w.metadata->>'final_body', ''))) > 0
      AND NOT (SELECT withheld FROM gate)
      AND NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_boundary_source src
        WHERE src.clerk_user_id = w.clerk_user_id
          AND src.source_kind = 'outbound'
          AND src.source_id = w.id::text
      )
  ),
  anchor_row AS (
    SELECT source_kind, source_id, speaker, occurred_at, body
    FROM msgs
    WHERE source_kind = 'inbound'
      AND source_id = p_anchor_source_id
  ),
  before_rows AS (
    SELECT source_kind, source_id, speaker, occurred_at, body, 'before'::text AS relation
    FROM msgs
    WHERE occurred_at < p_at
       OR (occurred_at = p_at AND source_id < p_anchor_source_id)
    ORDER BY occurred_at DESC
    LIMIT LEAST(GREATEST(coalesce(p_radius, 0), 0), 3)
  ),
  after_rows AS (
    SELECT source_kind, source_id, speaker, occurred_at, body, 'after'::text AS relation
    FROM msgs
    WHERE occurred_at > p_at
       OR (occurred_at = p_at AND source_id > p_anchor_source_id)
    ORDER BY occurred_at ASC
    LIMIT LEAST(GREATEST(coalesce(p_radius, 0), 0), 3)
  )
  SELECT source_kind, source_id, speaker, occurred_at, body, relation
  FROM before_rows
  WHERE EXISTS (SELECT 1 FROM anchor_row)
  UNION ALL
  SELECT source_kind, source_id, speaker, occurred_at, body, 'anchor'::text
  FROM anchor_row
  UNION ALL
  SELECT source_kind, source_id, speaker, occurred_at, body, relation
  FROM after_rows
  WHERE EXISTS (SELECT 1 FROM anchor_row);
$$;

CREATE OR REPLACE FUNCTION public.v2_upsert_member_memory_embedding(
  p_clerk_user_id text,
  p_source_id text,
  p_occurred_at timestamptz,
  p_content_hash text,
  p_embedding_model text,
  p_embedding vector(1536),
  p_status text,
  p_eligibility text DEFAULT 'incremental',
  p_not_before timestamptz DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_source text := trim(coalesce(p_source_id, ''));
  v_received timestamptz;
  v_preceding text;
  v_force_excluded boolean := false;
  v_zero vector(1536) := array_fill(0::real, ARRAY[1536])::vector(1536);
BEGIN
  IF v_clerk = '' OR p_status NOT IN ('active', 'excluded') THEN
    RETURN 'failed';
  END IF;
  -- Shared deletion lock first, then the memory lock. Purge takes the deletion
  -- lock exclusively and does not take this memory lock.
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'blocked';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtext('v2_member_memory_boundary'),
    hashtext(v_clerk)
  );
  SELECT m.received_at
    INTO v_received
  FROM public.sms_inbound_messages m
  WHERE m.clerk_user_id = v_clerk
    AND m.message_sid = v_source
    AND m.received_at IS NOT NULL;
  IF NOT FOUND OR v_source = '' THEN
    RETURN 'missing';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.v2_member_memory_boundary_source s
    WHERE s.clerk_user_id = v_clerk
      AND s.source_kind = 'inbound'
      AND s.source_id = v_source
  ) OR p_status = 'excluded' THEN
    v_force_excluded := true;
  END IF;
  v_preceding := public.v2_member_memory_preceding_outbound(v_clerk, v_received);
  IF v_preceding IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.v2_member_memory_boundary_source s
    WHERE s.clerk_user_id = v_clerk
      AND s.source_kind = 'outbound'
      AND s.source_id = v_preceding
  ) THEN
    v_force_excluded := true;
  END IF;
  IF v_force_excluded THEN
    INSERT INTO public.v2_member_memory_embedding (
      clerk_user_id, source_kind, source_id, occurred_at, content_hash,
      embedding_model, embedding, status, updated_at
    ) VALUES (
      v_clerk, 'inbound', v_source, v_received, p_content_hash,
      p_embedding_model, v_zero, 'excluded', now()
    )
    ON CONFLICT (clerk_user_id, source_kind, source_id) DO UPDATE
    SET occurred_at = EXCLUDED.occurred_at,
        content_hash = EXCLUDED.content_hash,
        embedding_model = EXCLUDED.embedding_model,
        embedding = EXCLUDED.embedding,
        status = 'excluded',
        updated_at = now();
    RETURN 'excluded';
  END IF;
  IF p_eligibility = 'reviewed_historical' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_review AS review
      WHERE review.clerk_user_id = v_clerk
        AND review.status = 'confirmed'
        AND review.confirmed_at IS NOT NULL
    ) THEN
      RETURN 'not_eligible';
    END IF;
  ELSIF p_eligibility IS DISTINCT FROM 'incremental'
     OR p_not_before IS NULL
     OR v_received < p_not_before THEN
    RETURN 'not_eligible';
  END IF;
  INSERT INTO public.v2_member_memory_embedding (
    clerk_user_id, source_kind, source_id, occurred_at, content_hash,
    embedding_model, embedding, status, updated_at
  ) VALUES (
    v_clerk, 'inbound', v_source, v_received, p_content_hash,
    p_embedding_model, p_embedding, 'active', now()
  )
  ON CONFLICT (clerk_user_id, source_kind, source_id) DO UPDATE
  SET occurred_at = EXCLUDED.occurred_at,
      content_hash = EXCLUDED.content_hash,
      embedding_model = EXCLUDED.embedding_model,
      embedding = EXCLUDED.embedding,
      status = 'active',
      updated_at = now()
  WHERE public.v2_member_memory_embedding.status <> 'excluded';
  IF EXISTS (
    SELECT 1
    FROM public.v2_member_memory_embedding AS stored
    WHERE stored.clerk_user_id = v_clerk
      AND stored.source_kind = 'inbound'
      AND stored.source_id = v_source
      AND stored.status = 'excluded'
  ) THEN
    RETURN 'excluded';
  END IF;
  RETURN 'indexed';
END;
$$;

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
  v_zero vector(1536) := array_fill(0::real, ARRAY[1536])::vector(1536);
BEGIN
  IF v_clerk = '' THEN
    RETURN 'failed';
  END IF;
  IF p_turn_token IS NOT NULL
     AND NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240, v_clerk) THEN
    RETURN 'turn_lost';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'account_deletion_blocked';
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
     AND v_existing.last_request_id = v_request
     AND v_existing.withhold_retrieval THEN
    PERFORM public.v2_member_memory_exclude_derived(v_clerk);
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
        SET status = 'excluded',
            embedding = v_zero,
            updated_at = now()
        WHERE clerk_user_id = v_clerk
          AND source_kind = 'inbound'
          AND source_id = v_source->>'source_id';
      END IF;
    END LOOP;
  END IF;
  PERFORM public.v2_member_memory_exclude_derived(v_clerk);
  RETURN 'applied';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_member_memory_preceding_outbound(text, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_exclude_derived(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_search_member_memory_embedding(text, vector(1536), integer, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector(1536), text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.v2_member_memory_preceding_outbound(text, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_exclude_derived(text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_search_member_memory_embedding(text, vector(1536), integer, timestamptz, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector(1536), text, text, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid)
  TO service_role;

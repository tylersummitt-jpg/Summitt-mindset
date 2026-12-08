-- Both sides of lifetime memory.
-- One embedding table and one queue. Inbound and accepted outbound messages
-- are separate rows. Search defaults stay inbound so the deployed application
-- does not receive outbound hits before it asks for both speakers.
-- Lifetime indexing stays disabled in the application.
-- Does not add a table, queue, cron, or feature flag.
--
-- Run this file in one transaction. The locks below are held until commit,
-- so a concurrent insert cannot arrive between the emptiness check and the
-- removal of the composed-embedding helpers. Existing rows are never deleted.
-- A nonempty table aborts this migration before any later change.

LOCK TABLE public.v2_member_memory_embedding IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.v2_member_memory_index_queue IN SHARE ROW EXCLUSIVE MODE;

DO $d3guard$
DECLARE
  v_embeddings bigint;
  v_queue bigint;
BEGIN
  SELECT count(*) INTO v_embeddings FROM public.v2_member_memory_embedding;
  SELECT count(*) INTO v_queue FROM public.v2_member_memory_index_queue;
  IF v_embeddings <> 0 OR v_queue <> 0 THEN
    RAISE EXCEPTION
      'v2_lifetime_both_speakers aborted before changes: embedding rows=%, queue rows=%. Existing customer rows were not deleted.',
      v_embeddings, v_queue;
  END IF;
END
$d3guard$;

DROP FUNCTION IF EXISTS public.v2_member_memory_exclude_derived(text);
DROP FUNCTION IF EXISTS public.v2_member_memory_preceding_outbound(text, timestamptz);

ALTER TABLE public.v2_member_memory_embedding
  DROP CONSTRAINT v2_member_memory_embedding_source_kind_check;

ALTER TABLE public.v2_member_memory_embedding
  ADD CONSTRAINT v2_member_memory_embedding_source_kind_check
  CHECK (source_kind IN ('inbound', 'outbound'));

ALTER TABLE public.v2_member_memory_index_queue
  DROP CONSTRAINT v2_member_memory_index_queue_source_kind_check;

ALTER TABLE public.v2_member_memory_index_queue
  ADD CONSTRAINT v2_member_memory_index_queue_source_kind_check
  CHECK (source_kind IN ('inbound', 'outbound'));

COMMENT ON TABLE public.v2_member_memory_embedding IS
  'Speaker-specific embedding of one accepted inbound or outbound SMS. The vector is not a copy of the other speaker. Search is exact within one member.';

-- A bad historical timestamp must not abort retrieval for the rest of the member.
CREATE FUNCTION public.v2_member_memory_timestamptz(p_value text)
RETURNS timestamptz
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $d3time$
BEGIN
  IF p_value IS NULL OR btrim(p_value) = '' THEN
    RETURN NULL;
  END IF;
  RETURN btrim(p_value)::timestamptz;
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$d3time$;

REVOKE ALL ON FUNCTION public.v2_member_memory_timestamptz(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_timestamptz(text)
  TO service_role;

-- Accepted messages only. Provider acceptance is not handset delivery.
-- Historical daily, evening, and weekly writers stored Twilio's returned status
-- with the submitted body and message SID only after sendSMS returned.
-- That status is accepted. Current writers store the same acceptance as sent.
-- queued, sending, reserved, and failed stay out. A missing body is not rebuilt.
-- The same source identity with two different bodies is a conflict and is not chosen.
-- A null clerk lists every member for the existing backfill page. A blank clerk returns nothing.
-- Search, text hits, and the window require a member id and do not use that null path.
CREATE FUNCTION public.v2_member_memory_accepted_messages(
  p_clerk_user_id text DEFAULT NULL,
  p_source_kind text DEFAULT NULL,
  p_source_id text DEFAULT NULL
)
RETURNS TABLE (
  clerk_user_id text,
  source_kind text,
  source_id text,
  speaker text,
  occurred_at timestamptz,
  body text,
  resolution text
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $d3accepted$
DECLARE
  v_clerk text := NULL;
  v_kind text := nullif(btrim(coalesce(p_source_kind, '')), '');
  v_id text := nullif(btrim(coalesce(p_source_id, '')), '');
BEGIN
  IF p_clerk_user_id IS NOT NULL THEN
    v_clerk := nullif(btrim(p_clerk_user_id), '');
    IF v_clerk IS NULL THEN
      RETURN;
    END IF;
  END IF;
  IF v_kind IS NOT NULL AND v_kind NOT IN ('inbound', 'outbound') THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT m.clerk_user_id,
           'inbound'::text AS source_kind,
           m.message_sid AS source_id,
           'member'::text AS speaker,
           m.received_at AS occurred_at,
           btrim(m.raw_body) AS body
    FROM public.sms_inbound_messages m
    WHERE m.received_at IS NOT NULL
      AND length(btrim(coalesce(m.raw_body, ''))) > 0
      AND (v_clerk IS NULL OR m.clerk_user_id = v_clerk)
      AND (v_kind IS NULL OR v_kind = 'inbound')
      AND (v_id IS NULL OR m.message_sid = v_id)
    UNION ALL
    SELECT s.clerk_user_id,
           'outbound'::text,
           s.message_sid,
           'coach'::text,
           COALESCE(public.v2_member_memory_timestamptz(s.metadata->>'sent_at'), s.created_at),
           btrim(s.sms_body)
    FROM public.sms_send_events s
    WHERE s.status IN ('sent', 'accepted')
      AND s.message_sid IS NOT NULL
      AND length(btrim(coalesce(s.sms_body, ''))) > 0
      AND COALESCE(public.v2_member_memory_timestamptz(s.metadata->>'sent_at'), s.created_at) IS NOT NULL
      AND (v_clerk IS NULL OR s.clerk_user_id = v_clerk)
      AND (v_kind IS NULL OR v_kind = 'outbound')
      AND (v_id IS NULL OR s.message_sid = v_id)
    UNION ALL
    SELECT j.clerk_user_id,
           'outbound'::text,
           j.outbound_message_sid,
           'coach'::text,
           j.sent_at,
           btrim(j.reply_body)
    FROM public.sms_inbound_coach_jobs j
    WHERE j.status = 'sent'
      AND j.outbound_message_sid IS NOT NULL
      AND j.sent_at IS NOT NULL
      AND length(btrim(coalesce(j.reply_body, ''))) > 0
      AND (v_clerk IS NULL OR j.clerk_user_id = v_clerk)
      AND (v_kind IS NULL OR v_kind = 'outbound')
      AND (v_id IS NULL OR j.outbound_message_sid = v_id)
    UNION ALL
    SELECT w.clerk_user_id,
           'outbound'::text,
           w.id::text,
           'coach'::text,
           COALESCE(public.v2_member_memory_timestamptz(w.metadata->>'sent_at'), w.created_at),
           COALESCE(
             nullif(btrim(w.metadata->>'sms_body'), ''),
             nullif(btrim(w.metadata->>'body'), ''),
             nullif(btrim(w.metadata->>'final_body'), '')
           )
    FROM public.sms_weekly_send_events w
    WHERE (
        w.status = 'sent'
        OR (
          w.status = 'accepted'
          AND nullif(btrim(coalesce(w.message_sid, '')), '') IS NOT NULL
        )
      )
      AND COALESCE(public.v2_member_memory_timestamptz(w.metadata->>'sent_at'), w.created_at) IS NOT NULL
      AND length(btrim(coalesce(
        w.metadata->>'sms_body',
        w.metadata->>'body',
        w.metadata->>'final_body',
        ''
      ))) > 0
      AND (v_clerk IS NULL OR w.clerk_user_id = v_clerk)
      AND (v_kind IS NULL OR v_kind = 'outbound')
      AND (v_id IS NULL OR w.id::text = v_id)
  ),
  grouped AS (
    SELECT c.clerk_user_id,
           c.source_kind,
           c.source_id,
           min(c.speaker) AS speaker,
           min(c.occurred_at) AS occurred_at,
           min(c.body) AS body,
           count(DISTINCT c.body) AS distinct_bodies
    FROM candidates c
    WHERE c.occurred_at IS NOT NULL
      AND length(coalesce(c.body, '')) > 0
    GROUP BY c.clerk_user_id, c.source_kind, c.source_id
  )
  SELECT g.clerk_user_id,
         g.source_kind,
         g.source_id,
         g.speaker,
         g.occurred_at,
         CASE WHEN g.distinct_bodies = 1 THEN g.body ELSE NULL END,
         CASE WHEN g.distinct_bodies = 1 THEN 'ready' ELSE 'conflict' END
  FROM grouped g;
END;
$d3accepted$;

REVOKE ALL ON FUNCTION public.v2_member_memory_accepted_messages(text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_accepted_messages(text, text, text)
  TO service_role;

DROP FUNCTION IF EXISTS public.v2_search_member_memory_embedding(text, vector, integer, timestamptz, timestamptz);

CREATE FUNCTION public.v2_search_member_memory_embedding(
  p_clerk_user_id text,
  p_query vector(1536),
  p_limit integer,
  p_after timestamptz,
  p_before timestamptz,
  p_source_kinds text DEFAULT 'inbound'
)
RETURNS TABLE (
  source_id text,
  occurred_at timestamptz,
  distance double precision,
  embedding vector(1536),
  source_kind text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $d3search$
  WITH member AS (
    SELECT nullif(btrim(p_clerk_user_id), '') AS clerk_user_id
    WHERE nullif(btrim(p_clerk_user_id), '') IS NOT NULL
  ),
  requested AS (
    SELECT CASE
      WHEN coalesce(p_source_kinds, 'inbound') = 'both' THEN 'both'
      WHEN coalesce(p_source_kinds, 'inbound') = 'outbound' THEN 'outbound'
      ELSE 'inbound'
    END AS kinds
  ),
  accepted AS (
    SELECT a.source_kind, a.source_id, member.clerk_user_id
    FROM member
    CROSS JOIN LATERAL public.v2_member_memory_accepted_messages(member.clerk_user_id) a
    CROSS JOIN requested
    WHERE a.clerk_user_id = member.clerk_user_id
      AND a.resolution = 'ready'
      AND (
        requested.kinds = 'both'
        OR a.source_kind = requested.kinds
      )
  )
  SELECT e.source_id,
         e.occurred_at,
         (e.embedding <=> p_query) AS distance,
         e.embedding,
         e.source_kind
  FROM public.v2_member_memory_embedding e
  JOIN accepted a
    ON a.source_kind = e.source_kind
   AND a.source_id = e.source_id
  WHERE e.clerk_user_id = a.clerk_user_id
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
        AND s.source_kind = e.source_kind
        AND s.source_id = e.source_id
    )
  ORDER BY e.embedding <=> p_query
  LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 12);
$d3search$;

DROP FUNCTION IF EXISTS public.v2_member_memory_text_hits(text, text, integer, timestamptz);

CREATE FUNCTION public.v2_member_memory_text_hits(
  p_clerk_user_id text,
  p_query text,
  p_limit integer,
  p_after timestamptz DEFAULT NULL,
  p_source_kinds text DEFAULT 'inbound'
)
RETURNS TABLE (
  source_id text,
  occurred_at timestamptz,
  source_kind text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $d3text$
  WITH member AS (
    SELECT nullif(btrim(p_clerk_user_id), '') AS clerk_user_id
    WHERE nullif(btrim(p_clerk_user_id), '') IS NOT NULL
  ),
  requested AS (
    SELECT CASE
      WHEN coalesce(p_source_kinds, 'inbound') = 'both' THEN 'both'
      WHEN coalesce(p_source_kinds, 'inbound') = 'outbound' THEN 'outbound'
      ELSE 'inbound'
    END AS kinds
  ),
  lex AS (
    SELECT lexeme
    FROM unnest(to_tsvector('simple', left(coalesce(p_query, ''), 200))) AS token(lexeme, positions)
    WHERE length(lexeme) >= 4
  ),
  q AS (
    SELECT to_tsquery('simple', string_agg(lexeme || ':*', ' | ')) AS query
    FROM lex
  ),
  inbound_hits AS (
    SELECT m.message_sid AS source_id,
           m.received_at AS occurred_at,
           'inbound'::text AS source_kind
    FROM public.sms_inbound_messages m
    CROSS JOIN member
    CROSS JOIN q
    CROSS JOIN requested
    WHERE requested.kinds IN ('inbound', 'both')
      AND q.query IS NOT NULL
      AND m.clerk_user_id = member.clerk_user_id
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
  ),
  outbound_hits AS (
    SELECT a.source_id,
           a.occurred_at,
           a.source_kind
    FROM member
    CROSS JOIN LATERAL public.v2_member_memory_accepted_messages(member.clerk_user_id) a
    CROSS JOIN q
    CROSS JOIN requested
    WHERE a.clerk_user_id = member.clerk_user_id
      AND requested.kinds IN ('outbound', 'both')
      AND q.query IS NOT NULL
      AND a.resolution = 'ready'
      AND a.source_kind = 'outbound'
      AND (p_after IS NULL OR a.occurred_at > p_after)
      AND to_tsvector('simple', coalesce(a.body, '')) @@ q.query
      AND NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_boundary b
        WHERE b.clerk_user_id = member.clerk_user_id
          AND b.withhold_retrieval
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_boundary_source s
        WHERE s.clerk_user_id = member.clerk_user_id
          AND s.source_kind = a.source_kind
          AND s.source_id = a.source_id
      )
  )
  SELECT hits.source_id, hits.occurred_at, hits.source_kind
  FROM (
    SELECT * FROM inbound_hits
    UNION ALL
    SELECT * FROM outbound_hits
  ) AS hits
  ORDER BY hits.occurred_at DESC, hits.source_kind ASC, hits.source_id ASC
  LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 8);
$d3text$;

DROP FUNCTION IF EXISTS public.v2_member_memory_window(text, text, timestamptz, integer);

CREATE FUNCTION public.v2_member_memory_window(
  p_clerk_user_id text,
  p_anchor_source_id text,
  p_at timestamptz,
  p_radius integer,
  p_anchor_source_kind text DEFAULT 'inbound'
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
AS $d3window$
  WITH member AS (
    SELECT nullif(btrim(p_clerk_user_id), '') AS clerk_user_id
    WHERE nullif(btrim(p_clerk_user_id), '') IS NOT NULL
  ),
  gate AS (
    SELECT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_boundary b
      JOIN member ON b.clerk_user_id = member.clerk_user_id
      WHERE b.withhold_retrieval
    ) AS withheld
  ),
  kind AS (
    SELECT CASE
      WHEN lower(btrim(coalesce(p_anchor_source_kind, 'inbound'))) IN ('inbound', 'outbound')
      THEN lower(btrim(coalesce(p_anchor_source_kind, 'inbound')))
    END AS source_kind
  ),
  msgs AS (
    SELECT a.source_kind,
           a.source_id,
           a.speaker,
           a.occurred_at,
           a.body
    FROM member
    CROSS JOIN LATERAL public.v2_member_memory_accepted_messages(member.clerk_user_id) a
    WHERE a.clerk_user_id = member.clerk_user_id
      AND a.resolution = 'ready'
      AND NOT (SELECT withheld FROM gate)
      AND NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_boundary_source s
        WHERE s.clerk_user_id = member.clerk_user_id
          AND s.source_kind = a.source_kind
          AND s.source_id = a.source_id
      )
  ),
  anchor_row AS (
    SELECT m.source_kind, m.source_id, m.speaker, m.occurred_at, m.body
    FROM msgs m
    CROSS JOIN kind k
    WHERE k.source_kind IS NOT NULL
      AND m.source_kind = k.source_kind
      AND m.source_id = p_anchor_source_id
  ),
  before_rows AS (
    SELECT m.source_kind, m.source_id, m.speaker, m.occurred_at, m.body, 'before'::text AS relation
    FROM msgs m
    JOIN anchor_row a ON true
    WHERE m.occurred_at < a.occurred_at
       OR (m.occurred_at = a.occurred_at AND m.source_kind < a.source_kind)
       OR (
         m.occurred_at = a.occurred_at
         AND m.source_kind = a.source_kind
         AND m.source_id < a.source_id
       )
    ORDER BY m.occurred_at DESC, m.source_kind DESC, m.source_id DESC
    LIMIT LEAST(GREATEST(coalesce(p_radius, 0), 0), 3)
  ),
  after_rows AS (
    SELECT m.source_kind, m.source_id, m.speaker, m.occurred_at, m.body, 'after'::text AS relation
    FROM msgs m
    JOIN anchor_row a ON true
    WHERE m.occurred_at > a.occurred_at
       OR (m.occurred_at = a.occurred_at AND m.source_kind > a.source_kind)
       OR (
         m.occurred_at = a.occurred_at
         AND m.source_kind = a.source_kind
         AND m.source_id > a.source_id
       )
    ORDER BY m.occurred_at ASC, m.source_kind ASC, m.source_id ASC
    LIMIT LEAST(GREATEST(coalesce(p_radius, 0), 0), 3)
  )
  SELECT source_kind, source_id, speaker, occurred_at, body, relation
  FROM before_rows
  UNION ALL
  SELECT source_kind, source_id, speaker, occurred_at, body, 'anchor'::text
  FROM anchor_row
  UNION ALL
  SELECT source_kind, source_id, speaker, occurred_at, body, relation
  FROM after_rows;
$d3window$;

DROP FUNCTION IF EXISTS public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector, text, text, timestamptz);

CREATE FUNCTION public.v2_upsert_member_memory_embedding(
  p_clerk_user_id text,
  p_source_id text,
  p_occurred_at timestamptz,
  p_content_hash text,
  p_embedding_model text,
  p_embedding vector(1536),
  p_status text,
  p_eligibility text DEFAULT 'incremental',
  p_not_before timestamptz DEFAULT NULL,
  p_source_kind text DEFAULT 'inbound'
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d3upsert$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_source text := trim(coalesce(p_source_id, ''));
  v_kind text := lower(btrim(coalesce(p_source_kind, 'inbound')));
  v_resolution text;
  v_occurred timestamptz;
  v_force_excluded boolean := false;
  v_zero vector(1536) := array_fill(0::real, ARRAY[1536])::vector(1536);
BEGIN
  IF v_clerk = '' OR p_status NOT IN ('active', 'excluded') THEN
    RETURN 'failed';
  END IF;
  IF v_kind NOT IN ('inbound', 'outbound') OR v_source = '' THEN
    RETURN 'missing';
  END IF;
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
  SELECT accepted.resolution, accepted.occurred_at
    INTO v_resolution, v_occurred
  FROM public.v2_member_memory_accepted_messages(v_clerk, v_kind, v_source) AS accepted;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  IF v_resolution = 'conflict' THEN
    RETURN 'conflict';
  END IF;
  IF v_resolution IS DISTINCT FROM 'ready' OR v_occurred IS NULL THEN
    RETURN 'missing';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.v2_member_memory_boundary_source s
    WHERE s.clerk_user_id = v_clerk
      AND s.source_kind = v_kind
      AND s.source_id = v_source
  ) OR p_status = 'excluded' THEN
    v_force_excluded := true;
  END IF;
  IF v_force_excluded THEN
    INSERT INTO public.v2_member_memory_embedding (
      clerk_user_id, source_kind, source_id, occurred_at, content_hash,
      embedding_model, embedding, status, updated_at
    ) VALUES (
      v_clerk, v_kind, v_source, v_occurred, p_content_hash,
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
     OR v_occurred < p_not_before THEN
    RETURN 'not_eligible';
  END IF;
  INSERT INTO public.v2_member_memory_embedding (
    clerk_user_id, source_kind, source_id, occurred_at, content_hash,
    embedding_model, embedding, status, updated_at
  ) VALUES (
    v_clerk, v_kind, v_source, v_occurred, p_content_hash,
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
      AND stored.source_kind = v_kind
      AND stored.source_id = v_source
      AND stored.status = 'excluded'
  ) THEN
    RETURN 'excluded';
  END IF;
  RETURN 'indexed';
END;
$d3upsert$;

DROP FUNCTION IF EXISTS public.v2_enqueue_member_memory_index(text, text, timestamptz);

CREATE FUNCTION public.v2_enqueue_member_memory_index(
  p_clerk_user_id text,
  p_source_id text,
  p_not_before timestamptz,
  p_source_kind text DEFAULT 'inbound'
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d3enqueue$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_source text := trim(coalesce(p_source_id, ''));
  v_kind text := lower(btrim(coalesce(p_source_kind, 'inbound')));
  v_resolution text;
  v_occurred timestamptz;
  v_inserted integer;
BEGIN
  IF v_clerk = '' OR v_source = '' OR p_not_before IS NULL THEN
    RETURN 'skipped';
  END IF;
  IF v_kind NOT IN ('inbound', 'outbound') THEN
    RETURN 'missing';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'blocked';
  END IF;
  SELECT accepted.resolution, accepted.occurred_at
    INTO v_resolution, v_occurred
  FROM public.v2_member_memory_accepted_messages(v_clerk, v_kind, v_source) AS accepted;
  IF NOT FOUND OR v_resolution IS DISTINCT FROM 'ready' OR v_occurred IS NULL THEN
    IF v_resolution = 'conflict' THEN
      RETURN 'conflict';
    END IF;
    RETURN 'missing';
  END IF;
  IF v_occurred < p_not_before THEN
    RETURN 'historical';
  END IF;
  INSERT INTO public.v2_member_memory_index_queue (
    clerk_user_id, source_kind, source_id, enqueued_at, eligibility, occurred_at
  ) VALUES (
    v_clerk, v_kind, v_source, now(), 'incremental', v_occurred
  )
  ON CONFLICT (clerk_user_id, source_kind, source_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    RETURN 'already_present';
  END IF;
  RETURN 'enqueued';
END;
$d3enqueue$;

DROP FUNCTION IF EXISTS public.v2_enqueue_reviewed_member_memory_index(text, text);

CREATE FUNCTION public.v2_enqueue_reviewed_member_memory_index(
  p_clerk_user_id text,
  p_source_id text,
  p_source_kind text DEFAULT 'inbound'
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d3reviewed$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_source text := trim(coalesce(p_source_id, ''));
  v_kind text := lower(btrim(coalesce(p_source_kind, 'inbound')));
  v_resolution text;
  v_occurred timestamptz;
  v_inserted integer;
BEGIN
  IF v_clerk = '' OR v_source = '' THEN
    RETURN 'skipped';
  END IF;
  IF v_kind NOT IN ('inbound', 'outbound') THEN
    RETURN 'missing';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'blocked';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.v2_member_memory_review AS review
    WHERE review.clerk_user_id = v_clerk
      AND review.status = 'confirmed'
      AND review.confirmed_at IS NOT NULL
  ) THEN
    RETURN 'not_reviewed';
  END IF;
  SELECT accepted.resolution, accepted.occurred_at
    INTO v_resolution, v_occurred
  FROM public.v2_member_memory_accepted_messages(v_clerk, v_kind, v_source) AS accepted;
  IF v_resolution = 'conflict' THEN
    RETURN 'conflict';
  END IF;
  IF NOT FOUND OR v_resolution IS DISTINCT FROM 'ready' OR v_occurred IS NULL THEN
    RETURN 'missing_message';
  END IF;
  INSERT INTO public.v2_member_memory_index_queue (
    clerk_user_id, source_kind, source_id, enqueued_at, eligibility, occurred_at
  ) VALUES (
    v_clerk, v_kind, v_source, now(), 'reviewed_historical', v_occurred
  )
  ON CONFLICT (clerk_user_id, source_kind, source_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    RETURN 'already_present';
  END IF;
  RETURN 'enqueued';
END;
$d3reviewed$;

DROP FUNCTION IF EXISTS public.v2_claim_member_memory_index(integer, integer);

-- Claim still caps a batch at 4, whatever the application asks for. That cap is a D4 capacity issue.
CREATE FUNCTION public.v2_claim_member_memory_index(
  p_limit integer,
  p_lease_seconds integer
)
RETURNS TABLE (
  clerk_user_id text,
  source_id text,
  attempts integer,
  eligibility text,
  occurred_at timestamptz,
  source_kind text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d3claim$
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT q.clerk_user_id, q.source_kind, q.source_id
    FROM public.v2_member_memory_index_queue q
    WHERE (q.claimed_until IS NULL OR q.claimed_until < now())
      AND (
        q.attempts < 5
        OR q.claimed_until < now() - interval '12 hours'
      )
    ORDER BY q.attempts ASC, q.enqueued_at ASC
    LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 4)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.v2_member_memory_index_queue q
  SET claimed_until = now() + make_interval(secs => GREATEST(coalesce(p_lease_seconds, 120), 30)),
      attempts = CASE WHEN q.attempts >= 5 THEN 0 ELSE q.attempts END
  FROM picked
  WHERE q.clerk_user_id = picked.clerk_user_id
    AND q.source_kind = picked.source_kind
    AND q.source_id = picked.source_id
  RETURNING q.clerk_user_id, q.source_id, q.attempts, q.eligibility, q.occurred_at, q.source_kind;
END;
$d3claim$;

DROP FUNCTION IF EXISTS public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz);

CREATE FUNCTION public.v2_member_memory_backfill_page(
  p_clerk_user_id text,
  p_after timestamptz,
  p_after_sid text,
  p_limit integer,
  p_not_before timestamptz DEFAULT NULL,
  p_source_kinds text DEFAULT 'inbound',
  p_after_kind text DEFAULT 'inbound'
)
RETURNS TABLE (
  clerk_user_id text,
  message_sid text,
  received_at timestamptz,
  source_kind text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $d3page$
  WITH requested AS (
    SELECT CASE
      WHEN coalesce(p_source_kinds, 'inbound') = 'both' THEN 'both'
      WHEN coalesce(p_source_kinds, 'inbound') = 'outbound' THEN 'outbound'
      ELSE 'inbound'
    END AS kinds
  )
  SELECT a.clerk_user_id,
         a.source_id,
         a.occurred_at,
         a.source_kind
  FROM public.v2_member_memory_accepted_messages(p_clerk_user_id) a
  CROSS JOIN requested
  WHERE a.resolution = 'ready'
    AND (
      requested.kinds = 'both'
      OR a.source_kind = requested.kinds
    )
    AND (p_not_before IS NULL OR a.occurred_at >= p_not_before)
    AND (
      p_after IS NULL
      OR (
        requested.kinds = 'both'
        AND (a.occurred_at, a.source_kind, a.source_id)
            > (
              p_after,
              CASE
                WHEN lower(btrim(coalesce(p_after_kind, 'inbound'))) IN ('inbound', 'outbound')
                THEN lower(btrim(coalesce(p_after_kind, 'inbound')))
                ELSE 'inbound'
              END,
              coalesce(p_after_sid, '')
            )
      )
      OR (
        requested.kinds <> 'both'
        AND (
          a.occurred_at > p_after
          OR (a.occurred_at = p_after AND a.source_id > coalesce(p_after_sid, ''))
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_embedding e
      WHERE e.clerk_user_id = a.clerk_user_id
        AND e.source_kind = a.source_kind
        AND e.source_id = a.source_id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.v2_member_memory_index_queue q
      WHERE q.clerk_user_id = a.clerk_user_id
        AND q.source_kind = a.source_kind
        AND q.source_id = a.source_id
    )
  ORDER BY a.occurred_at ASC,
           CASE WHEN requested.kinds = 'both' THEN a.source_kind ELSE '' END ASC,
           a.source_id ASC
  LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 50);
$d3page$;

-- Exact-source tombstones follow the source kind. A restricted coach message
-- does not exclude the member's own later message.
CREATE OR REPLACE FUNCTION public.v2_persist_member_memory_boundary(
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
AS $d3boundary$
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
  v_resolution text;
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
    UPDATE public.v2_member_memory_embedding AS stored
    SET status = 'excluded',
        embedding = v_zero,
        updated_at = now()
    FROM public.v2_member_memory_boundary_source AS src
    WHERE stored.clerk_user_id = v_clerk
      AND src.clerk_user_id = stored.clerk_user_id
      AND src.source_kind = stored.source_kind
      AND src.source_id = stored.source_id
      AND stored.status IS DISTINCT FROM 'excluded';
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
      v_resolution := NULL;
      SELECT accepted.resolution
        INTO v_resolution
      FROM public.v2_member_memory_accepted_messages(
        v_clerk,
        v_source ->> 'source_kind',
        v_source ->> 'source_id'
      ) AS accepted;
      IF v_resolution IS DISTINCT FROM 'ready' THEN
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
      UPDATE public.v2_member_memory_embedding
      SET status = 'excluded',
          embedding = v_zero,
          updated_at = now()
      WHERE clerk_user_id = v_clerk
        AND source_kind = v_source ->> 'source_kind'
        AND source_id = v_source ->> 'source_id';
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
  RETURN 'applied';
END;
$d3boundary$;

COMMENT ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean) IS
  'Stores exact-source exclusions, subject restrictions, and member-wide withhold. A restricted source tombstones only that member, kind, and id.';

REVOKE ALL ON FUNCTION public.v2_search_member_memory_embedding(text, vector, integer, timestamptz, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector, text, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_enqueue_member_memory_index(text, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_enqueue_reviewed_member_memory_index(text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_claim_member_memory_index(integer, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.v2_search_member_memory_embedding(text, vector, integer, timestamptz, timestamptz, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector, text, text, timestamptz, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_enqueue_member_memory_index(text, text, timestamptz, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_enqueue_reviewed_member_memory_index(text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_claim_member_memory_index(integer, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid, boolean, jsonb, boolean)
  TO service_role;

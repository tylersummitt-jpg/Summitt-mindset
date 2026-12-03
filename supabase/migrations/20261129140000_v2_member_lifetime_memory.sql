-- Lifetime member memory. One semantic index. Original SMS tables stay authoritative.
-- Exact member-scoped search. No approximate global vector index.
-- Do not run the application backfill from this migration.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.v2_member_memory_embedding (
  clerk_user_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind = 'inbound'),
  source_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  content_hash text NOT NULL,
  embedding_model text NOT NULL,
  embedding vector(1536) NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'excluded')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clerk_user_id, source_kind, source_id)
);

CREATE INDEX v2_member_memory_embedding_member
  ON public.v2_member_memory_embedding (clerk_user_id, status, occurred_at);

COMMENT ON TABLE public.v2_member_memory_embedding IS
  'Embedding of an original inbound SMS plus a short preceding delivered Coach text used only to build the vector. The vector is not a copy of the conversation. Search is exact within one member.';

CREATE TABLE public.v2_member_memory_boundary (
  clerk_user_id text PRIMARY KEY,
  withhold_retrieval boolean NOT NULL DEFAULT false,
  epoch integer NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  last_request_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.v2_member_memory_boundary IS
  'Member-owned retrieval boundary. No message text. withhold_retrieval stops optional historical retrieval for this member.';

CREATE TABLE public.v2_member_memory_boundary_source (
  clerk_user_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('inbound', 'outbound')),
  source_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('do_not_remember', 'do_not_discuss')),
  PRIMARY KEY (clerk_user_id, source_kind, source_id)
);

COMMENT ON TABLE public.v2_member_memory_boundary_source IS
  'Source identities the member asked not to remember or discuss. The words stay only in the original SMS tables.';

CREATE TABLE public.v2_member_memory_concept_embedding (
  concept_id text PRIMARY KEY,
  embedding_model text NOT NULL,
  content_hash text NOT NULL,
  embedding vector(1536) NOT NULL
);

CREATE TABLE public.v2_member_memory_query_cache (
  clerk_user_id text NOT NULL,
  query_hash text NOT NULL,
  embedding_model text NOT NULL,
  embedding vector(1536) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clerk_user_id, query_hash, embedding_model)
);

CREATE TABLE public.v2_member_memory_index_queue (
  clerk_user_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind = 'inbound'),
  source_id text NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  eligibility text NOT NULL DEFAULT 'incremental'
    CHECK (eligibility IN ('incremental', 'reviewed_historical')),
  occurred_at timestamptz,
  PRIMARY KEY (clerk_user_id, source_kind, source_id)
);

CREATE TABLE public.v2_member_memory_review (
  clerk_user_id text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('confirmed', 'incomplete', 'ambiguous')),
  confirmed_at timestamptz,
  manifest jsonb,
  CHECK (status <> 'confirmed' OR confirmed_at IS NOT NULL)
);

ALTER TABLE public.sms_inbound_coach_jobs
  ADD COLUMN IF NOT EXISTS delivered_lifetime_evidence jsonb;

COMMENT ON COLUMN public.sms_inbound_coach_jobs.delivered_lifetime_evidence IS
  'Evidence ids actually delivered with this reply. Null until provider acceptance. Not proof from an accepted decision alone.';

CREATE INDEX IF NOT EXISTS sms_inbound_messages_raw_body_fts
  ON public.sms_inbound_messages
  USING gin (to_tsvector('simple', coalesce(raw_body, '')));

ALTER TABLE public.v2_member_memory_embedding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.v2_member_memory_boundary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.v2_member_memory_boundary_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.v2_member_memory_concept_embedding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.v2_member_memory_query_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.v2_member_memory_index_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.v2_member_memory_review ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.v2_member_memory_embedding FROM PUBLIC, anon, authenticated, readonly_user;
REVOKE ALL ON public.v2_member_memory_boundary FROM PUBLIC, anon, authenticated, readonly_user;
REVOKE ALL ON public.v2_member_memory_boundary_source FROM PUBLIC, anon, authenticated, readonly_user;
REVOKE ALL ON public.v2_member_memory_concept_embedding FROM PUBLIC, anon, authenticated, readonly_user;
REVOKE ALL ON public.v2_member_memory_query_cache FROM PUBLIC, anon, authenticated, readonly_user;
REVOKE ALL ON public.v2_member_memory_index_queue FROM PUBLIC, anon, authenticated, readonly_user;
REVOKE ALL ON public.v2_member_memory_review FROM PUBLIC, anon, authenticated, readonly_user;

GRANT ALL ON public.v2_member_memory_embedding TO service_role;
GRANT ALL ON public.v2_member_memory_boundary TO service_role;
GRANT ALL ON public.v2_member_memory_boundary_source TO service_role;
GRANT ALL ON public.v2_member_memory_concept_embedding TO service_role;
GRANT ALL ON public.v2_member_memory_query_cache TO service_role;
GRANT ALL ON public.v2_member_memory_index_queue TO service_role;
GRANT ALL ON public.v2_member_memory_review TO service_role;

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
  WITH msgs AS (
    SELECT 'inbound'::text AS source_kind,
           m.message_sid AS source_id,
           'member'::text AS speaker,
           m.received_at AS occurred_at,
           m.raw_body AS body
    FROM public.sms_inbound_messages m
    WHERE m.clerk_user_id = trim(p_clerk_user_id)
      AND m.received_at IS NOT NULL
      AND length(btrim(coalesce(m.raw_body, ''))) > 0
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
  SELECT * FROM before_rows
  UNION ALL
  SELECT source_kind, source_id, speaker, occurred_at, body, 'anchor'::text
  FROM msgs
  WHERE source_kind = 'inbound' AND source_id = p_anchor_source_id
  UNION ALL
  SELECT * FROM after_rows;
$$;

REVOKE ALL ON FUNCTION public.v2_search_member_memory_embedding(text, vector(1536), integer, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.v2_search_member_memory_embedding(text, vector(1536), integer, timestamptz, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer)
  TO service_role;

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
BEGIN
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(trim(p_clerk_user_id))
  );
  IF public.sms_account_deletion_member_blocked(trim(p_clerk_user_id)) THEN
    RETURN 'blocked';
  END IF;
  IF p_status NOT IN ('active', 'excluded') THEN
    RETURN 'failed';
  END IF;
  IF p_status = 'active' THEN
    IF p_eligibility = 'reviewed_historical' THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.v2_member_memory_review AS review
        WHERE review.clerk_user_id = trim(p_clerk_user_id)
          AND review.status = 'confirmed'
          AND review.confirmed_at IS NOT NULL
      ) THEN
        RETURN 'not_eligible';
      END IF;
    ELSIF p_eligibility IS DISTINCT FROM 'incremental'
       OR p_not_before IS NULL
       OR p_occurred_at IS NULL
       OR p_occurred_at < p_not_before THEN
      RETURN 'not_eligible';
    END IF;
  END IF;
  INSERT INTO public.v2_member_memory_embedding (
    clerk_user_id, source_kind, source_id, occurred_at, content_hash,
    embedding_model, embedding, status, updated_at
  ) VALUES (
    trim(p_clerk_user_id), 'inbound', p_source_id, p_occurred_at, p_content_hash,
    p_embedding_model, p_embedding, p_status, now()
  )
  ON CONFLICT (clerk_user_id, source_kind, source_id) DO UPDATE
  SET occurred_at = EXCLUDED.occurred_at,
      content_hash = EXCLUDED.content_hash,
      embedding_model = EXCLUDED.embedding_model,
      embedding = EXCLUDED.embedding,
      status = EXCLUDED.status,
      updated_at = now()
  WHERE public.v2_member_memory_embedding.status <> 'excluded';
  IF EXISTS (
    SELECT 1
    FROM public.v2_member_memory_embedding AS stored
    WHERE stored.clerk_user_id = trim(p_clerk_user_id)
      AND stored.source_kind = 'inbound'
      AND stored.source_id = p_source_id
      AND stored.status = 'excluded'
  ) THEN
    RETURN 'excluded';
  END IF;
  RETURN 'indexed';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector(1536), text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector(1536), text, text, timestamptz)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_claim_member_memory_index(
  p_limit integer,
  p_lease_seconds integer
)
RETURNS TABLE (
  clerk_user_id text,
  source_id text,
  attempts integer,
  eligibility text,
  occurred_at timestamptz
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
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
  RETURNING q.clerk_user_id, q.source_id, q.attempts, q.eligibility, q.occurred_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.v2_member_memory_backfill_page(
  p_clerk_user_id text,
  p_after timestamptz,
  p_after_sid text,
  p_limit integer,
  p_not_before timestamptz DEFAULT NULL
)
RETURNS TABLE (clerk_user_id text, message_sid text, received_at timestamptz)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT m.clerk_user_id, m.message_sid, m.received_at
  FROM public.sms_inbound_messages m
  WHERE m.received_at IS NOT NULL
    AND length(btrim(coalesce(m.raw_body, ''))) > 0
    AND (p_clerk_user_id IS NULL OR m.clerk_user_id = trim(p_clerk_user_id))
    AND (p_not_before IS NULL OR m.received_at >= p_not_before)
    AND (
      p_after IS NULL
      OR m.received_at > p_after
      OR (m.received_at = p_after AND m.message_sid > coalesce(p_after_sid, ''))
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.v2_member_memory_embedding e
      WHERE e.clerk_user_id = m.clerk_user_id
        AND e.source_kind = 'inbound'
        AND e.source_id = m.message_sid
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.v2_member_memory_index_queue q
      WHERE q.clerk_user_id = m.clerk_user_id
        AND q.source_kind = 'inbound'
        AND q.source_id = m.message_sid
    )
  ORDER BY m.received_at ASC, m.message_sid ASC
  LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 50);
$$;

REVOKE ALL ON FUNCTION public.v2_claim_member_memory_index(integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_claim_member_memory_index(integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz) TO service_role;

-- Account deletion removes the semantic index, query cache, and boundary metadata.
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

  DELETE FROM public.v2_member_memory_index_queue WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_index_queue', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_review WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_review', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_query_cache WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_query_cache', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_boundary_source WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_boundary_source', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_boundary WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_boundary', v_n);
  v_total := v_total + v_n;

  DELETE FROM public.v2_member_memory_embedding WHERE clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('v2_member_memory_embedding', v_n);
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

-- Queue insert shares the account-deletion lock with purge. A check in a
-- previous statement cannot stop a row from being restored after purge.
CREATE OR REPLACE FUNCTION public.v2_enqueue_member_memory_index(
  p_clerk_user_id text,
  p_source_id text,
  p_not_before timestamptz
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
  v_inserted integer;
BEGIN
  IF v_clerk = '' OR v_source = '' OR p_not_before IS NULL THEN
    RETURN 'skipped';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'blocked';
  END IF;
  SELECT m.received_at INTO v_received
  FROM public.sms_inbound_messages AS m
  WHERE m.clerk_user_id = v_clerk
    AND m.message_sid = v_source;
  IF v_received IS NULL OR v_received < p_not_before THEN
    RETURN 'historical';
  END IF;
  INSERT INTO public.v2_member_memory_index_queue (
    clerk_user_id, source_kind, source_id, enqueued_at, eligibility, occurred_at
  ) VALUES (
    v_clerk, 'inbound', v_source, now(), 'incremental', v_received
  )
  ON CONFLICT (clerk_user_id, source_kind, source_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    RETURN 'already_present';
  END IF;
  RETURN 'enqueued';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_enqueue_member_memory_index(text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_enqueue_member_memory_index(text, text, timestamptz)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_upsert_member_memory_query_cache(
  p_clerk_user_id text,
  p_query_hash text,
  p_embedding_model text,
  p_embedding vector(1536)
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
BEGIN
  IF v_clerk = '' OR coalesce(p_query_hash, '') = '' OR p_embedding IS NULL THEN
    RETURN 'skipped';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN 'blocked';
  END IF;
  INSERT INTO public.v2_member_memory_query_cache (
    clerk_user_id, query_hash, embedding_model, embedding
  ) VALUES (
    v_clerk, p_query_hash, p_embedding_model, p_embedding
  )
  ON CONFLICT (clerk_user_id, query_hash, embedding_model) DO UPDATE
  SET embedding = EXCLUDED.embedding;
  RETURN 'cached';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_upsert_member_memory_query_cache(text, text, text, vector(1536))
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_upsert_member_memory_query_cache(text, text, text, vector(1536))
  TO service_role;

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
     AND NOT public.v2_hold_inbound_member_turn(p_turn_message_sid, p_turn_token, 240) THEN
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

REVOKE ALL ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_persist_member_memory_boundary(text, text, jsonb, text, uuid)
  TO service_role;

-- Historical enqueue. The incremental floor does not apply.
-- A caller flag is not enough: the member review row must be confirmed.
CREATE OR REPLACE FUNCTION public.v2_enqueue_reviewed_member_memory_index(
  p_clerk_user_id text,
  p_source_id text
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
  v_inserted integer;
BEGIN
  IF v_clerk = '' OR v_source = '' THEN
    RETURN 'skipped';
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
  SELECT m.received_at INTO v_received
  FROM public.sms_inbound_messages AS m
  WHERE m.clerk_user_id = v_clerk
    AND m.message_sid = v_source;
  IF v_received IS NULL THEN
    RETURN 'missing_message';
  END IF;
  INSERT INTO public.v2_member_memory_index_queue (
    clerk_user_id, source_kind, source_id, enqueued_at, eligibility, occurred_at
  ) VALUES (
    v_clerk, 'inbound', v_source, now(), 'reviewed_historical', v_received
  )
  ON CONFLICT (clerk_user_id, source_kind, source_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    RETURN 'already_present';
  END IF;
  RETURN 'enqueued';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_enqueue_reviewed_member_memory_index(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_enqueue_reviewed_member_memory_index(text, text)
  TO service_role;

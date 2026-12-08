-- D4 memory correctness and indexing capacity.
-- Weekly eligibility uses the same first-nonempty authoritative body as the returned body.
-- A blank sms_body no longer hides body or final_body. Previews and candidates stay out.
-- Global backfill ordering includes clerk_user_id. Per-member pages keep the previous cursor.
-- The new argument defaults to null so existing seven-argument callers still resolve.
-- Global continuation without p_after_clerk compares against an empty clerk and can repeat a tie.
-- It does not skip the other member. Pass p_after_clerk to advance.
-- Deleted accounts are left out of backfill pages so they cannot pin the oldest cursor.
-- The claim function keeps its two arguments. Its cap is 20. Incremental work keeps every
-- slot except one when reviewed history is also waiting. The returned claimed_until is the
-- compare-and-set fence for a later completion.
-- The embedding upsert keeps its first ten arguments, so an existing caller still resolves.
-- Two optional arguments carry that caller's exact claimed_until and prepared speaker text.
-- The queue row is locked and both are checked in the same transaction as the write,
-- after the shared deletion lock and the exclusive boundary lock.

CREATE OR REPLACE FUNCTION public.v2_member_memory_accepted_messages(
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
AS $d4accepted$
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
        nullif(btrim(w.metadata->>'sms_body'), ''),
        nullif(btrim(w.metadata->>'body'), ''),
        nullif(btrim(w.metadata->>'final_body'), ''),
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
$d4accepted$;

DROP FUNCTION IF EXISTS public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz, text, text);

CREATE FUNCTION public.v2_member_memory_backfill_page(
  p_clerk_user_id text,
  p_after timestamptz,
  p_after_sid text,
  p_limit integer,
  p_not_before timestamptz DEFAULT NULL,
  p_source_kinds text DEFAULT 'inbound',
  p_after_kind text DEFAULT 'inbound',
  p_after_clerk text DEFAULT NULL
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
AS $d4page$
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
    AND NOT public.sms_account_deletion_member_blocked(a.clerk_user_id)
    AND (
      p_after IS NULL
      OR (
        nullif(btrim(coalesce(p_clerk_user_id, '')), '') IS NULL
        AND requested.kinds = 'both'
        AND (a.occurred_at, a.source_kind, a.source_id, a.clerk_user_id)
            > (
              p_after,
              CASE
                WHEN lower(btrim(coalesce(p_after_kind, 'inbound'))) IN ('inbound', 'outbound')
                THEN lower(btrim(coalesce(p_after_kind, 'inbound')))
                ELSE 'inbound'
              END,
              coalesce(p_after_sid, ''),
              coalesce(p_after_clerk, '')
            )
      )
      OR (
        nullif(btrim(coalesce(p_clerk_user_id, '')), '') IS NULL
        AND requested.kinds <> 'both'
        AND (a.occurred_at, a.source_id, a.clerk_user_id)
            > (p_after, coalesce(p_after_sid, ''), coalesce(p_after_clerk, ''))
      )
      OR (
        nullif(btrim(coalesce(p_clerk_user_id, '')), '') IS NOT NULL
        AND requested.kinds = 'both'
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
        nullif(btrim(coalesce(p_clerk_user_id, '')), '') IS NOT NULL
        AND requested.kinds <> 'both'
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
           a.source_id ASC,
           CASE
             WHEN nullif(btrim(coalesce(p_clerk_user_id, '')), '') IS NULL THEN a.clerk_user_id
             ELSE ''
           END ASC
  LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 50);
$d4page$;

REVOKE ALL ON FUNCTION public.v2_member_memory_accepted_messages(text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_accepted_messages(text, text, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_backfill_page(text, timestamptz, text, integer, timestamptz, text, text, text)
  TO service_role;

DROP FUNCTION IF EXISTS public.v2_claim_member_memory_index(integer, integer);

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
  source_kind text,
  claimed_until timestamptz
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d4claim$
DECLARE
  v_cap integer := LEAST(GREATEST(coalesce(p_limit, 1), 1), 20);
  v_historical integer;
BEGIN
  SELECT count(*)::integer
    INTO v_historical
  FROM public.v2_member_memory_index_queue q
  WHERE (q.claimed_until IS NULL OR q.claimed_until < now())
    AND (
      q.attempts < 5
      OR q.claimed_until < now() - interval '12 hours'
    )
    AND q.eligibility = 'reviewed_historical';

  RETURN QUERY
  WITH incremental AS (
    SELECT q.clerk_user_id, q.source_kind, q.source_id
    FROM public.v2_member_memory_index_queue q
    WHERE (q.claimed_until IS NULL OR q.claimed_until < now())
      AND (
        q.attempts < 5
        OR q.claimed_until < now() - interval '12 hours'
      )
      AND q.eligibility IS DISTINCT FROM 'reviewed_historical'
    ORDER BY q.attempts ASC, q.enqueued_at ASC
    LIMIT CASE WHEN v_cap > 1 AND v_historical > 0 THEN v_cap - 1 ELSE v_cap END
    FOR UPDATE SKIP LOCKED
  ),
  historical AS (
    SELECT q.clerk_user_id, q.source_kind, q.source_id
    FROM public.v2_member_memory_index_queue q
    WHERE (q.claimed_until IS NULL OR q.claimed_until < now())
      AND (
        q.attempts < 5
        OR q.claimed_until < now() - interval '12 hours'
      )
      AND q.eligibility = 'reviewed_historical'
    ORDER BY q.enqueued_at ASC, q.attempts ASC
    LIMIT GREATEST(v_cap - (SELECT count(*)::integer FROM incremental), 0)
    FOR UPDATE SKIP LOCKED
  ),
  picked AS (
    SELECT incremental.clerk_user_id, incremental.source_kind, incremental.source_id
    FROM incremental
    UNION ALL
    SELECT historical.clerk_user_id, historical.source_kind, historical.source_id
    FROM historical
  )
  UPDATE public.v2_member_memory_index_queue q
  SET claimed_until = now() + make_interval(secs => GREATEST(coalesce(p_lease_seconds, 120), 30)),
      attempts = CASE WHEN q.attempts >= 5 THEN 0 ELSE q.attempts END
  FROM picked
  WHERE q.clerk_user_id = picked.clerk_user_id
    AND q.source_kind = picked.source_kind
    AND q.source_id = picked.source_id
  RETURNING q.clerk_user_id, q.source_id, q.attempts, q.eligibility, q.occurred_at, q.source_kind, q.claimed_until;
END;
$d4claim$;

REVOKE ALL ON FUNCTION public.v2_claim_member_memory_index(integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_claim_member_memory_index(integer, integer)
  TO service_role;

DROP FUNCTION IF EXISTS public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector, text, text, timestamptz, text);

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
  p_source_kind text DEFAULT 'inbound',
  p_claimed_until timestamptz DEFAULT NULL,
  p_prepared_text text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $d4upsert$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_source text := trim(coalesce(p_source_id, ''));
  v_kind text := lower(btrim(coalesce(p_source_kind, 'inbound')));
  v_resolution text;
  v_occurred timestamptz;
  v_body text;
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
  SELECT accepted.resolution, accepted.occurred_at, accepted.body
    INTO v_resolution, v_occurred, v_body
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
  -- Lock the queue row after the deletion and boundary locks. The lease
  -- comparison and the embedding write then commit or roll back together.
  IF p_claimed_until IS NOT NULL THEN
    PERFORM 1
    FROM public.v2_member_memory_index_queue q
    WHERE q.clerk_user_id = v_clerk
      AND q.source_kind = v_kind
      AND q.source_id = v_source
      AND q.claimed_until = p_claimed_until
      AND q.claimed_until > clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN 'lease_lost';
    END IF;
  END IF;
  IF p_claimed_until IS NOT NULL OR p_prepared_text IS NOT NULL THEN
    IF p_prepared_text IS DISTINCT FROM (
         CASE WHEN v_kind = 'outbound' THEN 'coach: ' ELSE 'member: ' END
         || btrim(coalesce(v_body, ''))
       )
       OR btrim(coalesce(p_content_hash, '')) = '' THEN
      RETURN 'stale';
    END IF;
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
$d4upsert$;

REVOKE ALL ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector, text, text, timestamptz, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_upsert_member_memory_embedding(text, text, timestamptz, text, text, vector, text, text, timestamptz, text, timestamptz, text)
  TO service_role;

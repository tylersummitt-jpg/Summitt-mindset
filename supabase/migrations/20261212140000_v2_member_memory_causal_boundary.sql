-- Causal upper bound for lifetime lexical search and historical windows.
-- The five-argument functions stay installed for the application that is
-- already running. The six-argument functions require every argument,
-- including p_before, so a call that omits p_before cannot resolve to them.
-- p_before null returns no rows. It does not mean an unbounded search.
-- p_at on the window overload keeps its existing unused contract.
-- The cutoff is occurred_at < p_before, applied before anchor selection,
-- neighbor selection, union ordering, and result limits.

BEGIN;

DO $preflight$
DECLARE
  accepted_md5 text;
  text_hits_md5 text;
  window_md5 text;
  vector_md5 text;
BEGIN
  SELECT md5(pg_get_functiondef(p.oid)) INTO accepted_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_member_memory_accepted_messages'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_source_kind text, p_source_id text';
  IF accepted_md5 IS DISTINCT FROM 'dcbad7d3ac6b7c72a3c99df7781d54f3' THEN
    RAISE EXCEPTION 'v2_member_memory_accepted_messages fingerprint % does not match the reviewed production definition', accepted_md5;
  END IF;

  SELECT md5(pg_get_functiondef(p.oid)) INTO text_hits_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_member_memory_text_hits'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_query text, p_limit integer, p_after timestamp with time zone, p_source_kinds text';
  IF text_hits_md5 IS DISTINCT FROM 'f1f080ed35cfe180f435e0b2085bc7ac' THEN
    RAISE EXCEPTION 'v2_member_memory_text_hits five-argument fingerprint % does not match the reviewed production definition', text_hits_md5;
  END IF;

  SELECT md5(pg_get_functiondef(p.oid)) INTO window_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_member_memory_window'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_anchor_source_id text, p_at timestamp with time zone, p_radius integer, p_anchor_source_kind text';
  IF window_md5 IS DISTINCT FROM '1bf22db42c48d9cda6281de4a45f48c1' THEN
    RAISE EXCEPTION 'v2_member_memory_window five-argument fingerprint % does not match the reviewed production definition', window_md5;
  END IF;

  SELECT md5(pg_get_functiondef(p.oid)) INTO vector_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_search_member_memory_embedding'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_query vector, p_limit integer, p_after timestamp with time zone, p_before timestamp with time zone, p_source_kinds text';
  IF vector_md5 IS DISTINCT FROM '0484505243bee473cd28241c2362b290' THEN
    RAISE EXCEPTION 'v2_search_member_memory_embedding fingerprint % does not match the reviewed production definition', vector_md5;
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public.v2_member_memory_text_hits(
  p_clerk_user_id text,
  p_query text,
  p_limit integer,
  p_after timestamp with time zone,
  p_before timestamp with time zone,
  p_source_kinds text
)
RETURNS TABLE(source_id text, occurred_at timestamp with time zone, source_kind text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $causal_text$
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
      AND p_before IS NOT NULL
      AND m.received_at < p_before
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
      AND p_before IS NOT NULL
      AND a.occurred_at < p_before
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
$causal_text$;

CREATE OR REPLACE FUNCTION public.v2_member_memory_window(
  p_clerk_user_id text,
  p_anchor_source_id text,
  p_at timestamp with time zone,
  p_radius integer,
  p_anchor_source_kind text,
  p_before timestamp with time zone
)
RETURNS TABLE(source_kind text, source_id text, speaker text, occurred_at timestamp with time zone, body text, relation text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $causal_window$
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
      AND p_before IS NOT NULL
      AND a.occurred_at < p_before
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
$causal_window$;

REVOKE ALL ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz, timestamptz, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer, text, timestamptz)
  TO service_role;

DO $owner$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    ALTER FUNCTION public.v2_member_memory_text_hits(text, text, integer, timestamptz, timestamptz, text)
      OWNER TO postgres;
    ALTER FUNCTION public.v2_member_memory_window(text, text, timestamptz, integer, text, timestamptz)
      OWNER TO postgres;
  END IF;
END
$owner$;

DO $postflight$
DECLARE
  accepted_md5 text;
  text_hits_md5 text;
  window_md5 text;
  vector_md5 text;
  new_text regprocedure := 'public.v2_member_memory_text_hits(text,text,integer,timestamptz,timestamptz,text)'::regprocedure;
  new_window regprocedure := 'public.v2_member_memory_window(text,text,timestamptz,integer,text,timestamptz)'::regprocedure;
  text_proc pg_proc;
  window_proc pg_proc;
BEGIN
  SELECT md5(pg_get_functiondef(p.oid)) INTO accepted_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_member_memory_accepted_messages'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_source_kind text, p_source_id text';
  IF accepted_md5 IS DISTINCT FROM 'dcbad7d3ac6b7c72a3c99df7781d54f3' THEN
    RAISE EXCEPTION 'accepted-message reader changed during causal-boundary installation';
  END IF;

  SELECT md5(pg_get_functiondef(p.oid)) INTO text_hits_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_member_memory_text_hits'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_query text, p_limit integer, p_after timestamp with time zone, p_source_kinds text';
  IF text_hits_md5 IS DISTINCT FROM 'f1f080ed35cfe180f435e0b2085bc7ac' THEN
    RAISE EXCEPTION 'five-argument lexical function changed during causal-boundary installation';
  END IF;

  SELECT md5(pg_get_functiondef(p.oid)) INTO window_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_member_memory_window'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_anchor_source_id text, p_at timestamp with time zone, p_radius integer, p_anchor_source_kind text';
  IF window_md5 IS DISTINCT FROM '1bf22db42c48d9cda6281de4a45f48c1' THEN
    RAISE EXCEPTION 'five-argument window function changed during causal-boundary installation';
  END IF;

  SELECT md5(pg_get_functiondef(p.oid)) INTO vector_md5
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'v2_search_member_memory_embedding'
    AND pg_get_function_identity_arguments(p.oid) = 'p_clerk_user_id text, p_query vector, p_limit integer, p_after timestamp with time zone, p_before timestamp with time zone, p_source_kinds text';
  IF vector_md5 IS DISTINCT FROM '0484505243bee473cd28241c2362b290' THEN
    RAISE EXCEPTION 'vector search function changed during causal-boundary installation';
  END IF;

  SELECT p.* INTO text_proc FROM pg_proc p WHERE p.oid = new_text;
  SELECT p.* INTO window_proc FROM pg_proc p WHERE p.oid = new_window;
  IF text_proc.provolatile IS DISTINCT FROM 's' OR window_proc.provolatile IS DISTINCT FROM 's' THEN
    RAISE EXCEPTION 'causal-boundary functions must be STABLE';
  END IF;
  IF text_proc.prosecdef OR window_proc.prosecdef THEN
    RAISE EXCEPTION 'causal-boundary functions must be SECURITY INVOKER';
  END IF;
  IF text_proc.proconfig IS NULL
     OR NOT ('search_path=public' = ANY(text_proc.proconfig))
     OR window_proc.proconfig IS NULL
     OR NOT ('search_path=public' = ANY(window_proc.proconfig)) THEN
    RAISE EXCEPTION 'causal-boundary functions must set search_path=public';
  END IF;
  IF text_proc.pronargdefaults <> 0 OR window_proc.pronargdefaults <> 0 THEN
    RAISE EXCEPTION 'causal-boundary functions must not declare default arguments';
  END IF;
  IF has_function_privilege('service_role', new_text, 'EXECUTE') IS NOT TRUE
     OR has_function_privilege('service_role', new_window, 'EXECUTE') IS NOT TRUE THEN
    RAISE EXCEPTION 'service_role must be able to execute the causal-boundary functions';
  END IF;
  IF has_function_privilege('anon', new_text, 'EXECUTE')
     OR has_function_privilege('authenticated', new_text, 'EXECUTE')
     OR has_function_privilege('anon', new_window, 'EXECUTE')
     OR has_function_privilege('authenticated', new_window, 'EXECUTE') THEN
    RAISE EXCEPTION 'anon and authenticated must not execute the causal-boundary functions';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM aclexplode(text_proc.proacl) AS acl
    WHERE acl.grantee = 0
    UNION ALL
    SELECT 1
    FROM aclexplode(window_proc.proacl) AS acl
    WHERE acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'PUBLIC must not execute the causal-boundary functions';
  END IF;
END
$postflight$;

COMMIT;

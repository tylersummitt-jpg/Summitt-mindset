-- CANDIDATE ONLY. Do not apply until the production preflight below has been
-- reviewed against the live schema. This file is not a migration.
--
-- Why a new column is required:
-- sms_send_events.status is the send lifecycle. Memory indexing, accountability
-- attribution, and delivery recovery read it. A callback must not change
-- status from sent to delivered. metadata is shared with lifetime-memory
-- evidence, so a callback must not read-modify-write that JSON either.
--
-- This statement adds delivery evidence only. It does not change status,
-- send a text, add a trigger, change a function, or change RLS.

-- Read-only production preflight. Run these before the ALTER. Do not apply
-- this file from those results alone.
--
-- Columns
-- SELECT column_name, data_type, is_nullable, column_default
-- FROM information_schema.columns
-- WHERE table_schema = 'public' AND table_name = 'sms_send_events'
-- ORDER BY ordinal_position;
--
-- Constraints
-- SELECT con.conname, pg_get_constraintdef(con.oid)
-- FROM pg_constraint con
-- JOIN pg_class cls ON cls.oid = con.conrelid
-- JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
-- WHERE nsp.nspname = 'public' AND cls.relname = 'sms_send_events'
-- ORDER BY con.conname;
--
-- Indexes, including message_sid lookup and uniqueness
-- SELECT indexname, indexdef
-- FROM pg_indexes
-- WHERE schemaname = 'public' AND tablename = 'sms_send_events'
-- ORDER BY indexname;
--
-- Triggers
-- SELECT tg.tgname, pg_get_triggerdef(tg.oid)
-- FROM pg_trigger tg
-- JOIN pg_class cls ON cls.oid = tg.tgrelid
-- JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
-- WHERE nsp.nspname = 'public' AND cls.relname = 'sms_send_events'
--   AND NOT tg.tgisinternal
-- ORDER BY tg.tgname;
--
-- RLS and policies
-- SELECT cls.relrowsecurity, cls.relforcerowsecurity
-- FROM pg_class cls
-- JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
-- WHERE nsp.nspname = 'public' AND cls.relname = 'sms_send_events';
--
-- SELECT pol.polname, pol.polcmd, pg_get_expr(pol.polqual, pol.polrelid) AS using_expr,
--        pg_get_expr(pol.polwithcheck, pol.polrelid) AS check_expr
-- FROM pg_policy pol
-- JOIN pg_class cls ON cls.oid = pol.polrelid
-- JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
-- WHERE nsp.nspname = 'public' AND cls.relname = 'sms_send_events';
--
-- Grants
-- SELECT grantee, privilege_type
-- FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND table_name = 'sms_send_events'
-- ORDER BY grantee, privilege_type;
--
-- Functions whose body mentions sms_send_events
-- SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE pg_get_functiondef(p.oid) ILIKE '%sms_send_events%'
-- ORDER BY n.nspname, p.proname;
--
-- Account deletion. Confirm the live function still deletes the row by clerk_user_id.
-- The new columns leave with that row. Do not add a second delete.
-- SELECT pg_get_functiondef(p.oid)
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public' AND p.proname = 'purge_app_data_for_account_deletion';
--
-- Expected before apply: status and message_sid exist; the three delivery
-- columns do not. If a message_sid index already exists, do not add another.
-- v2_event compatibility for preference, Film Room, lesson, payment, and
-- operation_failed rows. These inserts add no column. Confirm production has
-- no event_type check that would reject the new types, and that idempotency_key
-- is unique.
--
-- SELECT column_name, data_type, is_nullable, column_default
-- FROM information_schema.columns
-- WHERE table_schema = 'public' AND table_name = 'v2_event'
-- ORDER BY ordinal_position;
--
-- SELECT con.conname, pg_get_constraintdef(con.oid)
-- FROM pg_constraint con
-- JOIN pg_class cls ON cls.oid = con.conrelid
-- JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
-- WHERE nsp.nspname = 'public' AND cls.relname = 'v2_event'
-- ORDER BY con.conname;
--
-- SELECT indexname, indexdef
-- FROM pg_indexes
-- WHERE schemaname = 'public' AND tablename = 'v2_event'
-- ORDER BY indexname;
--
-- SELECT tg.tgname, pg_get_triggerdef(tg.oid)
-- FROM pg_trigger tg
-- JOIN pg_class cls ON cls.oid = tg.tgrelid
-- JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
-- WHERE nsp.nspname = 'public' AND cls.relname = 'v2_event' AND NOT tg.tgisinternal;
--
-- SELECT grantee, privilege_type
-- FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND table_name = 'v2_event'
-- ORDER BY grantee, privilege_type;
--
-- SELECT pg_get_functiondef(p.oid)
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public' AND p.proname = 'purge_app_data_for_account_deletion';
-- Confirm that function deletes public.v2_event by clerk_user_id.

-- One transaction. A failed statement aborts it, and COMMIT does not apply
-- any earlier change in this script. The 3 second lock timeout and 30 second
-- statement timeout apply to each following statement in this session. They
-- are not database defaults. RESET after COMMIT clears them for a reused
-- SQL editor session. Disconnect afterward as well.
-- Do not use CREATE INDEX CONCURRENTLY. It cannot run inside this transaction.
BEGIN;
SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE public.sms_send_events
  ADD COLUMN IF NOT EXISTS delivery_state text,
  ADD COLUMN IF NOT EXISTS delivery_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivery_error_code text;

ALTER TABLE public.sms_send_events
  DROP CONSTRAINT IF EXISTS sms_send_events_delivery_state_check;

ALTER TABLE public.sms_send_events
  ADD CONSTRAINT sms_send_events_delivery_state_check
  CHECK (
    delivery_state IS NULL
    OR delivery_state IN ('accepted', 'delivered', 'undelivered', 'failed')
  );

COMMENT ON COLUMN public.sms_send_events.delivery_state IS
  'Provider delivery evidence. Independent of status. accepted is not handset delivery.';

-- Production preflight found no message_sid index and no duplicate non-null SID groups.
-- This index is NOT unique. A unique index is not justified: existing writers may
-- store the same SID twice, and a new uniqueness rule could reject those writes.
-- The callback refuses to update when more than one row matches.
--
-- Nullable ADD COLUMN without a default is metadata-only. It takes a brief
-- AccessExclusiveLock and does not rewrite the table.
-- The CHECK scans existing rows. They are all null until callbacks start, so the
-- scan is the null check.
-- CREATE INDEX takes ShareLock and blocks writes for the build. At the reviewed
-- row count, about six thousand SID rows, that build should be short.
-- Do not use CREATE INDEX CONCURRENTLY in this script. CONCURRENTLY cannot run
-- inside a transaction, and the SQL editor may wrap the script in one.
--
-- The listed RPCs return named outcome columns, not SETOF sms_send_events.
-- Inserts name their columns. Reads name their columns, except
-- SELECT * INTO a sms_send_events%ROWTYPE variable inside the scheduled-daily
-- functions. That variable expands with the table. Postgres replans it. Do not
-- recreate those functions in this change. Adding nullable columns does not
-- change their arguments or their RETURNS TABLE contract.
--
-- Run this read-only check before apply and confirm none returns SETOF sms_send_events
-- and none uses INSERT INTO sms_send_events without a column list:
-- SELECT p.proname, pg_get_function_identity_arguments(p.oid)
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public'
--   AND p.proname IN (
--     'tto_abort_scheduled_daily_reservation',
--     'tto_begin_scheduled_daily_provider_attempt',
--     'tto_finalize_scheduled_daily_acceptance',
--     'tto_release_proven_pre_provider',
--     'tto_reserve_scheduled_daily_delivery',
--     'tto_reconsideration_conversation_discovery',
--     'v2_member_memory_accepted_messages',
--     'v2_record_outbound_accountability_question',
--     'purge_app_data_for_account_deletion'
--   )
-- ORDER BY p.proname;

CREATE INDEX IF NOT EXISTS sms_send_events_message_sid_lookup_idx
  ON public.sms_send_events (message_sid)
  WHERE message_sid IS NOT NULL;

-- Post-apply verification, still read-only:
-- SELECT count(*) AS rows,
--        count(delivery_state) AS with_evidence
-- FROM public.sms_send_events;
-- with_evidence must be 0 immediately after apply. Historical rows are not backfilled.
--
-- SELECT status, count(*)
-- FROM public.sms_send_events
-- GROUP BY status
-- ORDER BY status;
-- status counts must be unchanged by this statement.
--
-- Account deletion already deletes sms_send_events by clerk_user_id.
-- The new columns leave with that row. No new grant, policy, function, or trigger.
--
-- Rollback, only after the Messaging Service callback URL is removed and the
-- app no longer writes these columns. Event rows in v2_event are not part of
-- this rollback. Do not delete them to undo delivery columns.
-- DROP INDEX IF EXISTS public.sms_send_events_message_sid_lookup_idx;
-- ALTER TABLE public.sms_send_events
--   DROP CONSTRAINT IF EXISTS sms_send_events_delivery_state_check;
-- ALTER TABLE public.sms_send_events
--   DROP COLUMN IF EXISTS delivery_error_code,
--   DROP COLUMN IF EXISTS delivery_updated_at,
--   DROP COLUMN IF EXISTS delivery_state;

-- Analytics insert. This does not change account deletion.
-- Purge already takes the exclusive sms_account_deletion_member lock and
-- deletes v2_event rows for the member. This function takes the matching
-- shared lock, then uses the existing blocked-member check, then inserts.
-- The blocked check is true for every account_deletion_requests row, including
-- status completed. Completed rows are not deleted by purge, so a finished
-- deletion still refuses the insert. There is no second deletion mechanism.
--
-- lock_timeout 75ms means this function does not wait indefinitely behind
-- purge. statement_timeout 250ms bounds the lock and the insert. Both are
-- function settings, applied when the function is entered and restored when
-- it exits, so they bound the call through PostgREST. set_config inside the
-- body applies only to later statements. It does not shorten a statement that
-- is already running, and it does not change the database default.
-- Aborting the HTTP request does not by itself cancel PostgreSQL.
-- A timeout or lock failure returns failed and inserts nothing.
-- A duplicate idempotency_key inserts nothing and returns duplicate.
--
-- Run this read-only check before creating the function:
-- SELECT public.sms_account_deletion_member_blocked(clerk_user_id)
-- FROM public.account_deletion_requests
-- WHERE status = 'completed'
-- LIMIT 5;
-- Every returned value must be true. Also confirm the helper still exists
-- and is granted only to service_role, and that no policy grants anon or
-- authenticated an insert on v2_event beyond what already exists.
--
-- SELECT grantee, privilege_type
-- FROM information_schema.role_routine_grants
-- WHERE routine_schema = 'public'
--   AND routine_name IN (
--     'sms_account_deletion_member_blocked',
--     'sms_scheduled_member_deletion_lock_shared'
--   )
-- ORDER BY routine_name, grantee;

CREATE OR REPLACE FUNCTION public.retention_record_member_event(
  p_clerk_user_id text,
  p_event_type text,
  p_source text,
  p_idempotency_key text,
  p_occurred_at timestamptz,
  p_payload jsonb
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
SET lock_timeout = '75ms'
SET statement_timeout = '250ms'
AS $retention_record_member_event$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_type text := btrim(coalesce(p_event_type, ''));
  v_source text := btrim(coalesce(p_source, ''));
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_inserted integer := 0;
BEGIN
  IF v_clerk = '' OR length(v_clerk) > 128 OR v_clerk ~ '\s' THEN
    RETURN 'rejected';
  END IF;
  IF v_type = '' OR length(v_type) > 64 OR v_source = '' OR length(v_source) > 64 THEN
    RETURN 'rejected';
  END IF;
  IF v_source NOT IN ('retention_instrument', 'sms_preference', 'member_experience') THEN
    RETURN 'rejected';
  END IF;
  IF v_key = '' OR length(v_key) > 512 OR p_occurred_at IS NULL THEN
    RETURN 'rejected';
  END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN
    RETURN 'rejected';
  END IF;
  IF octet_length(p_payload::text) > 4096 THEN
    RETURN 'rejected';
  END IF;
  IF p_payload ?| ARRAY[
    'message', 'raw_body', 'answer_text', 'comment', 'body', 'sms_body',
    'source_message_sid', 'phone', 'phone_number'
  ] THEN
    RETURN 'rejected';
  END IF;

  BEGIN
    PERFORM set_config('lock_timeout', '75ms', true);
    PERFORM set_config('statement_timeout', '250ms', true);
    PERFORM public.sms_scheduled_member_deletion_lock_shared(ARRAY[v_clerk]);
    IF coalesce(public.sms_account_deletion_member_blocked(v_clerk), true) THEN
      RETURN 'blocked';
    END IF;
  EXCEPTION
    WHEN OTHERS THEN
      RETURN 'failed';
  END;

  BEGIN
    INSERT INTO public.v2_event (
      idempotency_key,
      clerk_user_id,
      event_type,
      source,
      occurred_at,
      payload_json
    )
    VALUES (v_key, v_clerk, v_type, v_source, p_occurred_at, p_payload)
    ON CONFLICT (idempotency_key) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  EXCEPTION
    WHEN OTHERS THEN
      RETURN 'failed';
  END;
  IF v_inserted = 0 THEN
    RETURN 'duplicate';
  END IF;
  RETURN 'recorded';
END;
$retention_record_member_event$;

REVOKE ALL ON FUNCTION public.retention_record_member_event(text, text, text, text, timestamptz, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_record_member_event(text, text, text, text, timestamptz, jsonb)
  TO service_role;

COMMENT ON FUNCTION public.retention_record_member_event(text, text, text, text, timestamptz, jsonb) IS
  'Insert one member analytics event after the shared deletion fence and the existing blocked-member check. A completed deletion request still blocks. Does not delete, send, or change membership.';

-- Bounded read of existing idempotency keys. It does not insert.
-- statement_timeout is local to the call. NULL means the read failed.
-- An empty array means none of the keys were present.
CREATE OR REPLACE FUNCTION public.retention_member_event_keys(p_keys text[])
RETURNS text[]
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
SET statement_timeout = '150ms'
AS $retention_member_event_keys$
DECLARE
  v_keys text[];
BEGIN
  IF p_keys IS NULL OR cardinality(p_keys) < 1 OR cardinality(p_keys) > 8 THEN
    RETURN ARRAY[]::text[];
  END IF;
  BEGIN
    PERFORM set_config('statement_timeout', '150ms', true);
  EXCEPTION
    WHEN OTHERS THEN
      RETURN NULL;
  END;
  SELECT coalesce(array_agg(idempotency_key), ARRAY[]::text[])
    INTO v_keys
  FROM public.v2_event
  WHERE idempotency_key = ANY (p_keys);
  RETURN v_keys;
EXCEPTION
  WHEN query_canceled THEN
    RETURN NULL;
END;
$retention_member_event_keys$;

REVOKE ALL ON FUNCTION public.retention_member_event_keys(text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_member_event_keys(text[])
  TO service_role;

COMMENT ON FUNCTION public.retention_member_event_keys(text[]) IS
  'Return which of at most eight idempotency keys already exist. NULL means the bounded read failed. Does not insert.';

-- Reload the API schema cache so the new functions are visible to PostgREST.
-- Supabase often does this after DDL. This is the explicit instruction when
-- it does not. It does not change rows.
NOTIFY pgrst, 'reload schema';
COMMIT;
RESET lock_timeout;
RESET statement_timeout;

-- Post-migration verification. Run these after the script, read-only.
-- Do not treat them as part of the migration.
--
-- SELECT column_name, data_type
-- FROM information_schema.columns
-- WHERE table_schema = 'public'
--   AND table_name = 'sms_send_events'
--   AND column_name IN ('delivery_state', 'delivery_updated_at', 'delivery_error_code')
-- ORDER BY column_name;
-- Expect three rows.
--
-- SELECT pg_get_constraintdef(oid)
-- FROM pg_constraint
-- WHERE conname = 'sms_send_events_delivery_state_check';
-- Expect the four delivery_state values and NULL allowed.
--
-- SELECT indexdef
-- FROM pg_indexes
-- WHERE schemaname = 'public'
--   AND indexname = 'sms_send_events_message_sid_lookup_idx';
-- Expect a non-unique partial index on message_sid. Do not require one row per SID.
--
-- SELECT count(*) AS rows, count(delivery_state) AS with_evidence
-- FROM public.sms_send_events;
-- with_evidence must be 0 immediately after apply.
--
-- SELECT status, count(*)
-- FROM public.sms_send_events
-- GROUP BY status
-- ORDER BY status;
-- Compare with the preflight status counts. This script does not change status.
--
-- SELECT public.sms_account_deletion_member_blocked(clerk_user_id) AS blocked
-- FROM public.account_deletion_requests
-- WHERE status = 'completed';
-- Every row must be true.
--
-- SELECT prosecdef, proconfig
-- FROM pg_proc
-- WHERE proname IN ('retention_record_member_event', 'retention_member_event_keys');
-- prosecdef must be false (invoker). proconfig must show the function timeouts.
--
-- SELECT grantee, privilege_type
-- FROM information_schema.routine_privileges
-- WHERE routine_schema = 'public'
--   AND routine_name IN ('retention_record_member_event', 'retention_member_event_keys')
-- ORDER BY routine_name, grantee;
-- Expect execute for service_role only.
--
-- SELECT current_setting('statement_timeout') AS statement_timeout,
--        current_setting('lock_timeout') AS lock_timeout;
-- After disconnecting the migration session, these must be the previous
-- database defaults, not 250ms and not 3s.

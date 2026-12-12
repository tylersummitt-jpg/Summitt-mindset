-- Package 2: transactional goal-plan coordinator.
-- Calls the existing goal primitives. It does not reimplement them.
-- Run this file inside one explicit transaction in the SQL Editor:
-- BEGIN; ... COMMIT;
-- This file has no COMMIT. It does not change claim, hold, cron, or the owner trigger.
-- PostgreSQL 17 compatible. Production is 17.6.

-- summitt.decision_authority is transaction-local (set_config third argument true).
-- It is not an authentication boundary. The owned saver and the executor are.
-- 'authorize' lets the token saver install a first compound authorization.
-- That same owned write may also install a first temporary instruction.
-- 'temporary_authority' lets the token saver install a first temporary
-- instruction when the write is not also installing compound authorization.
-- 'receipt' lets the executor write a receipt and a resolution.
-- 'overlay_receipt' lets the temporary-overlay withdrawal write its receipt once.
-- None of those values grants a different write. Each is cleared before the
-- function returns, including on the exception path. A later statement in the
-- same transaction does not inherit it.
-- Any other value, including 'on', is an ordinary write: it cannot install or
-- change authorization, and it cannot install or change a receipt or resolution.
-- INSERT never installs those keys. The legitimate job insert does not carry them.
-- The trigger does not touch text_schedule_result or text_schedule_plan.
-- Event-producing request identity, assigned in execution order:
--   gp2:{plan_uuid}:{ordinal}/{group_size}:{pair}:{op_id}
-- ordinal is 1-based among operations that write lifecycle events.
-- group_size is that count. pair is 1 when the operation also writes :incoming.
-- Purpose operations are outside the group. Unchanged lifecycle and refinement
-- events still consume an ordinal. A retrieved subset is incomplete unless every
-- ordinal 1..group_size is present and every pair has both keys.

CREATE OR REPLACE FUNCTION public.v2_preserve_goal_plan_authority()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $preserve$
DECLARE
  v_decision jsonb := NEW.accepted_coaching_decision;
  v_old_auth jsonb;
  v_mode text := current_setting('summitt.decision_authority', true);
  v_guarded boolean;
  v_key text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF jsonb_typeof(v_decision) = 'object' THEN
      NEW.accepted_coaching_decision := v_decision
        - 'goal_plan_authorization'
        - 'goal_plan_receipt'
        - 'goal_plan_resolution'
        - 'goal_plan_predecessors'
        - 'goal_plan_pending'
        - 'goal_plan_question'
        - 'goal_plan_held'
        - 'goal_plan_confirmed_origin'
        - 'overlay_execution'
        - 'temporary_authority';
    END IF;
    RETURN NEW;
  END IF;

  v_old_auth := OLD.accepted_coaching_decision->'goal_plan_authorization';
  v_guarded :=
    jsonb_typeof(OLD.accepted_coaching_decision->'goal_plan_receipt') = 'object'
    OR jsonb_typeof(OLD.accepted_coaching_decision->'goal_plan_resolution') = 'object'
    OR jsonb_typeof(v_old_auth) = 'object';

  -- A status-only update keeps the existing decision. Reject only a newly
  -- introduced singular goal change on a job that already holds plan authority.
  IF v_guarded
     AND jsonb_typeof(v_decision->'goal_change') = 'object'
     AND v_decision->'goal_change' IS DISTINCT FROM OLD.accepted_coaching_decision->'goal_change' THEN
    RAISE EXCEPTION 'compound_plan_singular_blocked'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_decision IS NULL OR jsonb_typeof(v_decision) IS DISTINCT FROM 'object' THEN
    v_decision := '{}'::jsonb;
  END IF;

  -- Receipt mode is the executor's receipt write. It does not open authorization.
  IF v_mode IS DISTINCT FROM 'receipt' THEN
    IF OLD.accepted_coaching_decision IS NOT NULL
       AND jsonb_typeof(OLD.accepted_coaching_decision->'goal_plan_receipt') = 'object' THEN
      v_decision := jsonb_set(
        v_decision,
        '{goal_plan_receipt}',
        OLD.accepted_coaching_decision->'goal_plan_receipt',
        true
      );
    ELSE
      v_decision := v_decision - 'goal_plan_receipt';
    END IF;

    IF OLD.accepted_coaching_decision IS NOT NULL
       AND jsonb_typeof(OLD.accepted_coaching_decision->'goal_plan_resolution') = 'object' THEN
      v_decision := jsonb_set(
        v_decision,
        '{goal_plan_resolution}',
        OLD.accepted_coaching_decision->'goal_plan_resolution',
        true
      );
    ELSE
      v_decision := v_decision - 'goal_plan_resolution';
    END IF;
  END IF;

  -- Authorize mode is the token saver's first install. It does not open receipts.
  -- An authorization that is already stored is kept whole, including its state.
  IF v_mode IS DISTINCT FROM 'authorize' OR jsonb_typeof(v_old_auth) = 'object' THEN
    IF jsonb_typeof(v_old_auth) = 'object' THEN
      v_decision := jsonb_set(v_decision, '{goal_plan_authorization}', v_old_auth, true);
    ELSE
      v_decision := v_decision - 'goal_plan_authorization';
    END IF;
  END IF;

  -- Predecessor invalidation and pending lifetime are installed with the first
  -- authorization and then frozen. A receipt write cannot rewrite them.
  FOREACH v_key IN ARRAY ARRAY['goal_plan_predecessors', 'goal_plan_pending', 'goal_plan_held', 'goal_plan_confirmed_origin'] LOOP
    IF v_mode = 'authorize'
       AND (
         OLD.accepted_coaching_decision IS NULL
         OR jsonb_typeof(OLD.accepted_coaching_decision -> v_key) IS DISTINCT FROM 'object'
       ) THEN
      NULL;
    ELSIF OLD.accepted_coaching_decision IS NOT NULL
       AND jsonb_typeof(OLD.accepted_coaching_decision -> v_key) = 'object' THEN
      v_decision := jsonb_set(v_decision, ARRAY[v_key], OLD.accepted_coaching_decision -> v_key, true);
    ELSE
      v_decision := v_decision - v_key;
    END IF;
  END LOOP;

  -- The owned saver binds a question to the exact final body in the same write.
  -- A hash, or the confirmation sentence appearing inside some other body, does not.
  -- A later body change keeps the old binding, so confirmation sees a mismatch.
  IF OLD.accepted_coaching_decision IS NOT NULL
     AND jsonb_typeof(OLD.accepted_coaching_decision->'goal_plan_question') = 'object' THEN
    v_decision := jsonb_set(
      v_decision,
      '{goal_plan_question}',
      OLD.accepted_coaching_decision->'goal_plan_question',
      true
    );
  ELSIF v_mode IN ('question', 'authorize', 'temporary_authority')
     AND jsonb_typeof(v_decision->'goal_plan_question') = 'object'
     AND v_decision->'goal_plan_question'->>'plan_id' =
         coalesce(v_decision->'goal_plan_held'->>'plan_id', OLD.accepted_coaching_decision->'goal_plan_held'->>'plan_id')
     AND v_decision->'goal_plan_question'->>'confirmation_text' =
         coalesce(v_decision->'goal_plan_held'->>'confirmation_text', OLD.accepted_coaching_decision->'goal_plan_held'->>'confirmation_text')
     AND length(coalesce(v_decision->'goal_plan_question'->>'confirmation_text', '')) > 0
     AND v_decision->'goal_plan_question'->>'body' = v_decision->'outbound_reply'->>'body'
     AND length(coalesce(v_decision->'goal_plan_question'->>'body', '')) > 0 THEN
    IF v_decision->'goal_plan_question'->>'body_sha256' =
       encode(extensions.digest(convert_to(v_decision->'goal_plan_question'->>'body', 'UTF8'), 'sha256'::text), 'hex') THEN
      NULL;
    ELSE
      v_decision := v_decision - 'goal_plan_question';
    END IF;
  ELSE
    v_decision := v_decision - 'goal_plan_question';
  END IF;

  -- A withdrawal receipt is database-authored. An ordinary update cannot invent
  -- one, and a later update cannot replace the one already stored.
  IF OLD.accepted_coaching_decision IS NOT NULL
     AND jsonb_typeof(OLD.accepted_coaching_decision->'overlay_execution') = 'object' THEN
    v_decision := jsonb_set(
      v_decision,
      '{overlay_execution}',
      OLD.accepted_coaching_decision->'overlay_execution',
      true
    );
  ELSIF v_mode IS DISTINCT FROM 'overlay_receipt' THEN
    v_decision := v_decision - 'overlay_execution';
  END IF;

  -- A stored temporary instruction stays. The first one is installed only by
  -- the owned saver, including in the same write as a first compound authorization.
  -- An ordinary update and a tokenless save cannot plant one.
  IF OLD.accepted_coaching_decision IS NOT NULL
     AND jsonb_typeof(OLD.accepted_coaching_decision->'temporary_authority') = 'object' THEN
    v_decision := jsonb_set(
      v_decision,
      '{temporary_authority}',
      OLD.accepted_coaching_decision->'temporary_authority',
      true
    );
  ELSIF v_mode IN ('authorize', 'temporary_authority')
     AND jsonb_typeof(v_decision->'temporary_authority') = 'object' THEN
    NULL;
  ELSE
    v_decision := v_decision - 'temporary_authority';
  END IF;

  IF v_decision IS NOT DISTINCT FROM NEW.accepted_coaching_decision THEN
    RETURN NEW;
  END IF;
  IF v_decision = '{}'::jsonb AND NEW.accepted_coaching_decision IS NULL THEN
    RETURN NEW;
  END IF;
  NEW.accepted_coaching_decision := v_decision;
  RETURN NEW;
END;
$preserve$;

REVOKE ALL ON FUNCTION public.v2_preserve_goal_plan_authority()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_preserve_goal_plan_authority()
  TO service_role;

DROP TRIGGER IF EXISTS sms_inbound_coach_jobs_authority_preserve ON public.sms_inbound_coach_jobs;
CREATE TRIGGER sms_inbound_coach_jobs_authority_preserve
  BEFORE INSERT OR UPDATE ON public.sms_inbound_coach_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.v2_preserve_goal_plan_authority();

-- now() is fixed at transaction start. A lock wait can outlive the lease
-- while now() still reports it as valid. The ownership check and the update
-- predicate use clock_timestamp() so an expired lease is not renewed.
-- Renewing with now() + 240 seconds can land in the past after a long wait.
-- The renewal therefore uses clock_timestamp(), matching the schedule function.

CREATE OR REPLACE FUNCTION public.v2_save_inbound_accepted_decision(
  p_message_sid text,
  p_turn_token uuid,
  p_decision jsonb,
  p_expected_revision integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $saver$
DECLARE
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_clerk text;
  v_revision integer;
  v_count integer := 0;
  v_installing boolean := false;
  v_install_temporary boolean := false;
  v_auth jsonb;
  v_temporary jsonb;
  v_saved jsonb;
BEGIN
  IF p_turn_token IS NULL OR coalesce(trim(p_message_sid), '') = '' OR p_decision IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid);

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid)
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF p_expected_revision IS NULL THEN
    IF v_job.accepted_coaching_decision IS NOT NULL THEN
      RETURN NULL;
    END IF;
  ELSIF p_expected_revision = 0 THEN
    IF v_job.accepted_coaching_decision IS NOT NULL
       AND coalesce(v_job.accepted_coaching_decision->>'revision', '0') <> '0' THEN
      RETURN NULL;
    END IF;
  ELSIF coalesce(v_job.accepted_coaching_decision->>'revision', '') <> p_expected_revision::text THEN
    RETURN NULL;
  END IF;

  -- A compound authorization and a singular goal change on the same decision
  -- would let the previous application execute one operation of a larger plan.
  -- The same refusal applies when the locked row already holds plan authority
  -- and the caller, including the previous application, adds a goal change.
  IF jsonb_typeof(p_decision->'goal_change') = 'object'
     AND (
       jsonb_typeof(p_decision->'goal_plan_authorization') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_authorization') = 'object'
       OR jsonb_typeof(p_decision->'goal_plan_held') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_held') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_receipt') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_resolution') = 'object'
     ) THEN
    RETURN NULL;
  END IF;

  -- A stored plan is kept whole. A later save cannot change its state or canonical.
  -- The first token-owned save may install authorization, a held set, or predecessors.
  v_installing := (
      jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_authorization') IS DISTINCT FROM 'object'
      AND jsonb_typeof(p_decision->'goal_plan_authorization') = 'object'
    ) OR (
      jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_held') IS DISTINCT FROM 'object'
      AND jsonb_typeof(p_decision->'goal_plan_held') = 'object'
    ) OR (
      jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_predecessors') IS DISTINCT FROM 'object'
      AND jsonb_typeof(p_decision->'goal_plan_predecessors') = 'object'
    ) OR (
      jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_confirmed_origin') IS DISTINCT FROM 'object'
      AND jsonb_typeof(p_decision->'goal_plan_confirmed_origin') = 'object'
    );
  IF jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_authorization') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{goal_plan_authorization}',
      v_job.accepted_coaching_decision->'goal_plan_authorization',
      true
    );
  END IF;
  v_auth := p_decision->'goal_plan_authorization';

  IF v_job.accepted_coaching_decision ? 'temporary_authority'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'temporary_authority') = 'object'
     AND jsonb_typeof(p_decision->'temporary_authority') = 'object'
     AND p_decision->'temporary_authority' IS DISTINCT FROM v_job.accepted_coaching_decision->'temporary_authority' THEN
    RETURN NULL;
  END IF;
  v_install_temporary :=
    jsonb_typeof(v_job.accepted_coaching_decision->'temporary_authority') IS DISTINCT FROM 'object'
    AND jsonb_typeof(p_decision->'temporary_authority') = 'object';
  v_temporary := p_decision->'temporary_authority';

  IF v_job.accepted_coaching_decision ? 'text_schedule_result'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'text_schedule_result') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{text_schedule_result}',
      v_job.accepted_coaching_decision->'text_schedule_result',
      true
    );
  ELSIF p_decision ? 'text_schedule_result' THEN
    p_decision := p_decision - 'text_schedule_result';
  END IF;

  IF v_job.accepted_coaching_decision ? 'overlay_execution'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'overlay_execution') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{overlay_execution}',
      v_job.accepted_coaching_decision->'overlay_execution',
      true
    );
  ELSIF p_decision ? 'overlay_execution' THEN
    p_decision := p_decision - 'overlay_execution';
  END IF;

  IF v_job.accepted_coaching_decision ? 'temporary_authority'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'temporary_authority') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{temporary_authority}',
      v_job.accepted_coaching_decision->'temporary_authority',
      true
    );
  END IF;

  IF v_job.accepted_coaching_decision ? 'text_schedule_plan'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'text_schedule_plan') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{text_schedule_plan}',
      v_job.accepted_coaching_decision->'text_schedule_plan',
      true
    );
  END IF;

  IF v_job.accepted_coaching_decision ? 'goal_plan_receipt'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_receipt') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{goal_plan_receipt}',
      v_job.accepted_coaching_decision->'goal_plan_receipt',
      true
    );
  ELSIF p_decision ? 'goal_plan_receipt' THEN
    p_decision := p_decision - 'goal_plan_receipt';
  END IF;

  IF v_job.accepted_coaching_decision ? 'goal_plan_resolution'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_resolution') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{goal_plan_resolution}',
      v_job.accepted_coaching_decision->'goal_plan_resolution',
      true
    );
  ELSIF p_decision ? 'goal_plan_resolution' THEN
    p_decision := p_decision - 'goal_plan_resolution';
  END IF;

  v_revision := coalesce(p_expected_revision, 0) + 1;
  IF jsonb_typeof(p_decision->'goal_plan_predecessors') = 'object'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_predecessors') IS DISTINCT FROM 'object' THEN
    PERFORM public.v2_lock_member_goal_mutation(v_clerk);
  END IF;
  BEGIN
    IF v_installing THEN
      PERFORM set_config('summitt.decision_authority', 'authorize', true);
    ELSIF v_install_temporary THEN
      PERFORM set_config('summitt.decision_authority', 'temporary_authority', true);
    ELSIF jsonb_typeof(p_decision->'goal_plan_question') = 'object'
       AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_question') IS DISTINCT FROM 'object' THEN
      PERFORM set_config('summitt.decision_authority', 'question', true);
    END IF;
    UPDATE public.sms_inbound_coach_jobs
    SET accepted_coaching_decision = jsonb_set(p_decision, '{revision}', to_jsonb(v_revision), true),
        member_turn_lease_until = clock_timestamp() + interval '240 seconds',
        updated_at = now()
    WHERE message_sid = v_job.message_sid
      AND member_turn_token = p_turn_token
      AND member_turn_lease_until > clock_timestamp();
    GET DIAGNOSTICS v_count = ROW_COUNT;
    PERFORM set_config('summitt.decision_authority', 'off', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('summitt.decision_authority', 'off', true);
    RAISE;
  END;

  IF v_count <> 1 THEN
    RETURN NULL;
  END IF;

  SELECT accepted_coaching_decision INTO v_saved
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_job.message_sid;
  IF coalesce(v_saved->>'revision', '') IS DISTINCT FROM v_revision::text THEN
    RAISE EXCEPTION 'goal_plan_authority_not_persisted';
  END IF;
  IF v_installing AND jsonb_typeof(p_decision->'goal_plan_authorization') = 'object'
     AND v_saved->'goal_plan_authorization' IS DISTINCT FROM v_auth THEN
    RAISE EXCEPTION 'goal_plan_authority_not_persisted';
  END IF;
  IF v_installing AND jsonb_typeof(p_decision->'goal_plan_held') = 'object'
     AND v_saved->'goal_plan_held' IS DISTINCT FROM p_decision->'goal_plan_held' THEN
    RAISE EXCEPTION 'goal_plan_authority_not_persisted';
  END IF;
  IF v_installing AND jsonb_typeof(p_decision->'goal_plan_predecessors') = 'object'
     AND v_saved->'goal_plan_predecessors' IS DISTINCT FROM p_decision->'goal_plan_predecessors' THEN
    RAISE EXCEPTION 'goal_plan_authority_not_persisted';
  END IF;
  IF NOT v_installing
     AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_authorization') = 'object'
     AND v_saved->'goal_plan_authorization' IS DISTINCT FROM v_job.accepted_coaching_decision->'goal_plan_authorization' THEN
    RAISE EXCEPTION 'goal_plan_authority_not_persisted';
  END IF;
  IF v_install_temporary
     AND v_saved->'temporary_authority' IS DISTINCT FROM v_temporary THEN
    RAISE EXCEPTION 'temporary_authority_not_persisted';
  END IF;
  RETURN v_revision;
END;
$saver$;

REVOKE ALL ON FUNCTION public.v2_save_inbound_accepted_decision(text, uuid, jsonb, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_save_inbound_accepted_decision(text, uuid, jsonb, integer)
  TO service_role;

-- Tokenless callers outside the cron have no turn token. The read-then-update
-- in the application can lose a schedule result or receipt written after the read.
-- This function locks the job and copies authoritative keys from that locked row.
-- It does not renew a lease and it does not accept a turn token.

CREATE OR REPLACE FUNCTION public.v2_save_tokenless_accepted_decision(
  p_message_sid text,
  p_decision jsonb,
  p_expected_revision integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $tokenless$
DECLARE
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_clerk text;
  v_revision integer;
BEGIN
  IF coalesce(trim(p_message_sid), '') = '' OR p_decision IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid)
  FOR UPDATE;
  IF NOT FOUND OR v_job.status IS DISTINCT FROM 'processing' THEN
    RETURN NULL;
  END IF;

  IF p_expected_revision IS NULL THEN
    IF v_job.accepted_coaching_decision IS NOT NULL THEN
      RETURN NULL;
    END IF;
  ELSIF p_expected_revision = 0 THEN
    IF v_job.accepted_coaching_decision IS NOT NULL
       AND coalesce(v_job.accepted_coaching_decision->>'revision', '0') <> '0' THEN
      RETURN NULL;
    END IF;
  ELSIF coalesce(v_job.accepted_coaching_decision->>'revision', '') <> p_expected_revision::text THEN
    RETURN NULL;
  END IF;

  IF jsonb_typeof(p_decision->'goal_change') = 'object'
     AND (
       jsonb_typeof(p_decision->'goal_plan_authorization') = 'object'
       OR jsonb_typeof(p_decision->'goal_plan_held') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_authorization') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_held') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_receipt') = 'object'
       OR jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_resolution') = 'object'
     ) THEN
    RETURN NULL;
  END IF;

  IF v_job.accepted_coaching_decision ? 'text_schedule_result'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'text_schedule_result') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{text_schedule_result}',
      v_job.accepted_coaching_decision->'text_schedule_result',
      true
    );
  ELSIF p_decision ? 'text_schedule_result' THEN
    p_decision := p_decision - 'text_schedule_result';
  END IF;

  IF v_job.accepted_coaching_decision ? 'overlay_execution'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'overlay_execution') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{overlay_execution}',
      v_job.accepted_coaching_decision->'overlay_execution',
      true
    );
  ELSIF p_decision ? 'overlay_execution' THEN
    p_decision := p_decision - 'overlay_execution';
  END IF;

  IF v_job.accepted_coaching_decision ? 'text_schedule_plan'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'text_schedule_plan') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{text_schedule_plan}',
      v_job.accepted_coaching_decision->'text_schedule_plan',
      true
    );
  END IF;

  IF v_job.accepted_coaching_decision ? 'goal_plan_receipt'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_receipt') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{goal_plan_receipt}',
      v_job.accepted_coaching_decision->'goal_plan_receipt',
      true
    );
  ELSIF p_decision ? 'goal_plan_receipt' THEN
    p_decision := p_decision - 'goal_plan_receipt';
  END IF;

  IF v_job.accepted_coaching_decision ? 'goal_plan_resolution'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_resolution') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{goal_plan_resolution}',
      v_job.accepted_coaching_decision->'goal_plan_resolution',
      true
    );
  ELSIF p_decision ? 'goal_plan_resolution' THEN
    p_decision := p_decision - 'goal_plan_resolution';
  END IF;

  -- A tokenless save cannot install a first temporary instruction or replace one.
  IF jsonb_typeof(p_decision->'temporary_authority') = 'object'
     AND (
       jsonb_typeof(v_job.accepted_coaching_decision->'temporary_authority') IS DISTINCT FROM 'object'
       OR p_decision->'temporary_authority' IS DISTINCT FROM v_job.accepted_coaching_decision->'temporary_authority'
     ) THEN
    RETURN NULL;
  END IF;
  IF v_job.accepted_coaching_decision ? 'temporary_authority'
     AND jsonb_typeof(v_job.accepted_coaching_decision->'temporary_authority') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{temporary_authority}',
      v_job.accepted_coaching_decision->'temporary_authority',
      true
    );
  ELSE
    p_decision := p_decision - 'temporary_authority';
  END IF;

  -- A tokenless save cannot install, authorize, withdraw, supersede, or rewrite a plan.
  IF jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_authorization') = 'object' THEN
    p_decision := jsonb_set(
      p_decision,
      '{goal_plan_authorization}',
      v_job.accepted_coaching_decision->'goal_plan_authorization',
      true
    );
  ELSE
    p_decision := p_decision - 'goal_plan_authorization';
  END IF;

  v_revision := coalesce(p_expected_revision, 0) + 1;
  UPDATE public.sms_inbound_coach_jobs
  SET accepted_coaching_decision = jsonb_set(p_decision, '{revision}', to_jsonb(v_revision), true),
      updated_at = clock_timestamp()
  WHERE message_sid = v_job.message_sid
    AND status = 'processing';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN v_revision;
END;
$tokenless$;

REVOKE ALL ON FUNCTION public.v2_save_tokenless_accepted_decision(text, jsonb, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_save_tokenless_accepted_decision(text, jsonb, integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_execute_goal_plan(
  p_clerk_user_id text,
  p_message_sid text,
  p_turn_token uuid,
  p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $goal_plan$
DECLARE
  v_clerk text := trim(coalesce(p_clerk_user_id, ''));
  v_sid text := trim(coalesce(p_message_sid, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_lock text;
  v_auth jsonb;
  v_canonical jsonb;
  v_state text;
  v_plan_id uuid;
  v_origin text;
  v_ops jsonb;
  v_n integer;
  v_op jsonb;
  v_type text;
  v_op_id text;
  v_alias text;
  v_dep text;
  v_i integer;
  v_pos integer;
  v_best integer;
  v_best_pri integer;
  v_pri integer;
  v_ready boolean;
  v_order integer[] := '{}'::integer[];
  v_done text[] := '{}'::text[];
  v_guard integer := 0;
  v_ids text[] := '{}'::text[];
  v_reach text[] := '{}'::text[];
  v_added boolean := false;
  v_hop text;
  v_aliases_declared text[] := '{}'::text[];
  v_cap integer;
  v_sim text[] := '{}'::text[];
  v_sim_target text;
  v_sim_incoming text;
  v_live_roster text[];
  v_pre_roster text[];
  v_expected_active text[] := '{}'::text[];
  v_goal uuid;
  v_incoming uuid;
  v_expected timestamptz;
  v_incoming_expected timestamptz;
  v_live timestamptz;
  v_live_clerk text;
  v_request text;
  v_key text;
  v_primitive text;
  v_action text;
  v_title text;
  v_cadence text;
  v_apply record;
  v_refine record;
  v_objective record;
  v_op_outcome text;
  v_goal_out uuid;
  v_incoming_out uuid;
  v_version_out timestamptz;
  v_incoming_version timestamptz;
  v_occurred timestamptz;
  v_versions jsonb := '{}'::jsonb;
  v_alias_map jsonb := '{}'::jsonb;
  v_results jsonb := '[]'::jsonb;
  v_execution_order jsonb := '[]'::jsonb;
  v_event_ops jsonb := '[]'::jsonb;
  v_started boolean := false;
  v_reason text;
  v_top text;
  v_receipt jsonb;
  v_resolution jsonb;
  v_existing_receipt jsonb;
  v_existing_resolution jsonb;
  v_hit record;
  v_event record;
  v_expected_events integer := 0;
  v_found_events integer := 0;
  v_replay_ops jsonb := '[]'::jsonb;
  v_origin_missing boolean := false;
  v_origin_decision jsonb;
  v_confirm_sid text;
  v_confirm_plan text;
  v_confirm_received timestamptz;
  v_origin_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_delete_origin_sid text;
  v_delete_origin_plan text;
  v_event_total integer := 0;
  v_event_ord integer := 0;
  v_requests jsonb := '{}'::jsonb;
  v_decision jsonb;
  v_revision integer;
  v_count integer;
  v_saved jsonb;
  v_sorted_expected text[];
  v_sorted_live text[];
  v_uuid_re text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF v_clerk = '' OR v_sid = '' OR p_turn_token IS NULL OR p_expected_revision IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'invalid_input', 'receipt', NULL);
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'account_deletion_blocked', 'receipt', NULL);
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.clerk_user_id IS DISTINCT FROM v_clerk
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'turn_lost', 'receipt', NULL);
  END IF;

  IF coalesce(v_job.accepted_coaching_decision->>'revision', '') <> p_expected_revision::text THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'revision_conflict', 'receipt', NULL);
  END IF;

  v_auth := v_job.accepted_coaching_decision->'goal_plan_authorization';
  IF jsonb_typeof(v_auth) IS DISTINCT FROM 'object'
     OR v_auth->>'version' IS DISTINCT FROM 'goal_plan_authorization_v1'
     OR v_auth->>'state' NOT IN ('pending', 'authorized', 'withdraw', 'supersede')
     OR coalesce(v_auth->>'plan_id', '') !~* v_uuid_re
     OR coalesce(trim(v_auth->>'originating_message_sid'), '') = '' THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'not_authorized', 'receipt', NULL);
  END IF;

  v_state := v_auth->>'state';
  v_plan_id := (v_auth->>'plan_id')::uuid;
  v_origin := trim(v_auth->>'originating_message_sid');
  v_canonical := v_auth->'canonical';
  IF jsonb_typeof(v_canonical) IS DISTINCT FROM 'object'
     OR v_canonical->>'version' IS DISTINCT FROM 'goal_plan_v1'
     OR v_canonical->>'plan_id' IS DISTINCT FROM v_plan_id::text
     OR v_canonical->>'originating_message_sid' IS DISTINCT FROM v_origin
     OR jsonb_typeof(v_canonical->'operations') IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
  END IF;

  v_ops := v_canonical->'operations';
  v_n := jsonb_array_length(v_ops);
  IF v_n < 1 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
  END IF;
  IF v_n > 32 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'resource_ceiling', 'receipt', NULL);
  END IF;

  IF v_canonical ? 'roster_precondition'
     AND jsonb_typeof(v_canonical->'roster_precondition') IS DISTINCT FROM 'array'
     AND jsonb_typeof(v_canonical->'roster_precondition') IS DISTINCT FROM 'null' THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
  END IF;

  FOR v_i IN 0..v_n - 1 LOOP
    v_op := v_ops -> v_i;
    IF jsonb_typeof(v_op) IS DISTINCT FROM 'object' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    v_op_id := v_op->>'op_id';
    v_type := v_op->>'type';
    IF v_op_id IS NULL OR v_op_id !~ '^[a-z][a-z0-9_]{0,15}$' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_op_id = ANY (v_ids) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'duplicate_op', 'receipt', NULL);
    END IF;
    v_ids := v_ids || v_op_id;
    IF v_type IS NULL OR v_type NOT IN (
      'create_active', 'create_saved', 'refine', 'pause', 'reactivate', 'complete',
      'replace_new', 'replace_saved', 'delete', 'purpose'
    ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'unsupported', 'receipt', NULL);
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_object_keys(v_op) AS key
      WHERE key NOT IN (
        'op_id', 'type', 'depends_on', 'alias', 'action', 'title', 'cadence',
        'target_goal_id', 'target_alias', 'incoming_goal_id', 'incoming_alias',
        'expected_updated_at', 'incoming_expected_updated_at', 'purpose_posture', 'purpose_text'
      )
    ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'unsupported', 'receipt', NULL);
    END IF;
    IF NOT v_op ?& ARRAY[
      'op_id', 'type', 'depends_on', 'alias', 'action', 'title', 'cadence',
      'target_goal_id', 'target_alias', 'incoming_goal_id', 'incoming_alias',
      'expected_updated_at', 'incoming_expected_updated_at', 'purpose_posture', 'purpose_text'
    ] THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF (jsonb_typeof(v_op->'action') = 'string' AND btrim(v_op->>'action') = '')
       OR (jsonb_typeof(v_op->'title') = 'string' AND btrim(v_op->>'title') = '')
       OR (jsonb_typeof(v_op->'purpose_text') = 'string' AND btrim(v_op->>'purpose_text') = '') THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF jsonb_typeof(v_op->'depends_on') IS DISTINCT FROM 'array' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    v_alias := v_op->>'alias';
    IF v_alias IS NOT NULL AND (v_alias !~ '^new:[1-9][0-9]{0,2}$' OR v_alias = ANY (v_aliases_declared)) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'ambiguous_alias', 'receipt', NULL);
    END IF;
    IF v_alias IS NOT NULL THEN
      v_aliases_declared := v_aliases_declared || v_alias;
    END IF;
    IF (v_op->>'target_goal_id') IS NOT NULL AND (v_op->>'target_alias') IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'ambiguous_alias', 'receipt', NULL);
    END IF;
    IF (v_op->>'incoming_goal_id') IS NOT NULL AND (v_op->>'incoming_alias') IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'ambiguous_alias', 'receipt', NULL);
    END IF;
    IF char_length(coalesce(v_op->>'action', '')) > 4000
       OR char_length(coalesce(v_op->>'title', '')) > 200
       OR char_length(coalesce(v_op->>'purpose_text', '')) > 500 THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'resource_ceiling', 'receipt', NULL);
    END IF;
  END LOOP;

  -- Dependencies, alias producers, and required fields. No goal reads yet.
  FOR v_i IN 0..v_n - 1 LOOP
    v_op := v_ops -> v_i;
    v_type := v_op->>'type';
    FOR v_dep IN SELECT jsonb_array_elements_text(v_op->'depends_on') LOOP
      IF v_dep IS NULL OR NOT v_dep = ANY (v_ids) OR v_dep = v_op->>'op_id' THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'invalid_dependency', 'receipt', NULL);
      END IF;
    END LOOP;
    IF v_type IN ('create_active', 'create_saved', 'replace_new') AND coalesce(v_op->>'alias', '') = '' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type IN ('create_active', 'create_saved', 'replace_new')
       AND coalesce(v_op->>'cadence', '') NOT IN ('daily', 'non_daily') THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type IN ('create_active', 'create_saved')
       AND (coalesce(v_op->>'action', '') = '' OR coalesce(v_op->>'title', '') = '') THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type IN ('create_active', 'create_saved')
       AND (
         (v_op->>'target_goal_id') IS NOT NULL OR (v_op->>'target_alias') IS NOT NULL
         OR (v_op->>'incoming_goal_id') IS NOT NULL OR (v_op->>'incoming_alias') IS NOT NULL
         OR (v_op->>'expected_updated_at') IS NOT NULL OR (v_op->>'incoming_expected_updated_at') IS NOT NULL
         OR (v_op->>'purpose_posture') IS NOT NULL OR (v_op->>'purpose_text') IS NOT NULL
       ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'unsupported', 'receipt', NULL);
    END IF;
    IF v_type IN ('pause', 'reactivate', 'complete', 'delete', 'refine', 'purpose', 'replace_new', 'replace_saved')
       AND (v_op->>'target_goal_id') IS NULL AND (v_op->>'target_alias') IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF (v_op->>'target_alias') IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_ops) AS producer(value)
      WHERE producer.value->>'alias' = v_op->>'target_alias'
        AND producer.value->>'type' IN ('create_active', 'create_saved', 'replace_new')
        AND producer.value->>'op_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(v_op->'depends_on')))
    ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'invalid_dependency', 'receipt', NULL);
    END IF;
    IF (v_op->>'incoming_alias') IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_ops) AS producer(value)
      WHERE producer.value->>'alias' = v_op->>'incoming_alias'
        AND producer.value->>'type' IN ('create_active', 'create_saved', 'replace_new')
        AND producer.value->>'op_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(v_op->'depends_on')))
    ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'invalid_dependency', 'receipt', NULL);
    END IF;
    IF v_type = 'replace_saved'
       AND (v_op->>'incoming_goal_id') IS NULL AND (v_op->>'incoming_alias') IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type = 'replace_new' AND (coalesce(v_op->>'action', '') = '' OR coalesce(v_op->>'title', '') = '') THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type = 'refine'
       AND btrim(coalesce(v_op->>'action', '')) = ''
       AND v_op->>'cadence' IS NULL
       AND btrim(coalesce(v_op->>'title', '')) = '' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type = 'purpose'
       AND coalesce(v_op->>'purpose_posture', '') NOT IN ('established', 'none', 'declined', 'deferred', 'achieved') THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type = 'purpose' AND v_op->>'purpose_posture' IN ('established', 'achieved')
       AND char_length(regexp_replace(btrim(coalesce(v_op->>'purpose_text', '')), '\s+', ' ', 'g')) < 2 THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_type = 'purpose' AND v_op->>'purpose_posture' IN ('none', 'declined', 'deferred')
       AND jsonb_typeof(v_op->'purpose_text') = 'string' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'unsupported', 'receipt', NULL);
    END IF;
    IF v_type IN ('pause', 'complete', 'reactivate', 'delete')
       AND (
         jsonb_typeof(v_op->'alias') = 'string'
         OR jsonb_typeof(v_op->'action') = 'string'
         OR jsonb_typeof(v_op->'title') = 'string'
         OR jsonb_typeof(v_op->'cadence') = 'string'
         OR jsonb_typeof(v_op->'incoming_goal_id') = 'string'
         OR jsonb_typeof(v_op->'incoming_alias') = 'string'
         OR jsonb_typeof(v_op->'purpose_posture') = 'string'
         OR jsonb_typeof(v_op->'purpose_text') = 'string'
       ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'unsupported', 'receipt', NULL);
    END IF;
    IF (v_op->>'target_goal_id') IS NOT NULL AND (v_op->>'expected_updated_at') IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF (v_op->>'target_alias') IS NOT NULL AND (v_op->>'expected_updated_at') IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'unsupported', 'receipt', NULL);
    END IF;
    IF (v_op->>'incoming_goal_id') IS NOT NULL AND (v_op->>'incoming_expected_updated_at') IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF (v_op->>'incoming_alias') IS NOT NULL AND (v_op->>'incoming_expected_updated_at') IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'unsupported', 'receipt', NULL);
    END IF;
    IF (
         ((v_op->>'expected_updated_at') IS NOT NULL AND (v_op->>'expected_updated_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$')
         OR ((v_op->>'incoming_expected_updated_at') IS NOT NULL AND (v_op->>'incoming_expected_updated_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$')
       ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF (v_op->>'target_goal_id') IS NOT NULL AND (v_op->>'target_goal_id') !~* v_uuid_re THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF (v_op->>'incoming_goal_id') IS NOT NULL AND (v_op->>'incoming_goal_id') !~* v_uuid_re THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
    IF v_op->>'cadence' IS NOT NULL AND v_op->>'cadence' NOT IN ('daily', 'non_daily') THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
  END LOOP;

  IF jsonb_typeof(v_canonical->'roster_precondition') = 'array' THEN
    SELECT coalesce(array_agg(value ORDER BY value), '{}'::text[])
    INTO v_pre_roster
    FROM jsonb_array_elements_text(v_canonical->'roster_precondition') AS value;
    IF v_pre_roster IS NULL OR EXISTS (
      SELECT 1 FROM unnest(v_pre_roster) AS value
      WHERE value !~* v_uuid_re
    ) OR (SELECT count(*) FROM unnest(v_pre_roster)) IS DISTINCT FROM (
      SELECT count(DISTINCT value) FROM unnest(v_pre_roster) AS value
    ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'incomplete', 'receipt', NULL);
    END IF;
  END IF;

  -- Shared targets keep authorized order. A later producer that an earlier
  -- operation already depends on is not given a reverse edge.
  v_reach := '{}'::text[];
  FOR v_i IN 0..v_n - 1 LOOP
    FOR v_dep IN SELECT jsonb_array_elements_text((v_ops -> v_i)->'depends_on') LOOP
      v_reach := v_reach || (((v_ops -> v_i)->>'op_id') || '>' || v_dep);
    END LOOP;
  END LOOP;
  LOOP
    v_added := false;
    FOR v_i IN 1..coalesce(array_length(v_reach, 1), 0) LOOP
      FOR v_pos IN 1..coalesce(array_length(v_reach, 1), 0) LOOP
        IF split_part(v_reach[v_i], '>', 2) = split_part(v_reach[v_pos], '>', 1) THEN
          v_hop := split_part(v_reach[v_i], '>', 1) || '>' || split_part(v_reach[v_pos], '>', 2);
          IF NOT v_hop = ANY (v_reach) THEN
            v_reach := v_reach || v_hop;
            v_added := true;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
    EXIT WHEN NOT v_added;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM unnest(v_reach) AS hop
    WHERE split_part(hop, '>', 1) = split_part(hop, '>', 2)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'cyclic', 'receipt', NULL);
  END IF;
  FOR v_i IN 0..v_n - 1 LOOP
    FOR v_pos IN v_i + 1..v_n - 1 LOOP
      IF EXISTS (
        SELECT 1
        FROM (
          VALUES
            ((v_ops -> v_i)->>'alias'),
            ((v_ops -> v_i)->>'target_goal_id'),
            ((v_ops -> v_i)->>'target_alias'),
            ((v_ops -> v_i)->>'incoming_goal_id'),
            ((v_ops -> v_i)->>'incoming_alias')
        ) AS earlier(key)
        JOIN (
          VALUES
            ((v_ops -> v_pos)->>'alias'),
            ((v_ops -> v_pos)->>'target_goal_id'),
            ((v_ops -> v_pos)->>'target_alias'),
            ((v_ops -> v_pos)->>'incoming_goal_id'),
            ((v_ops -> v_pos)->>'incoming_alias')
        ) AS later(key)
          ON earlier.key IS NOT NULL
         AND earlier.key = later.key
      ) AND NOT (
        (((v_ops -> v_pos)->>'op_id') || '>' || ((v_ops -> v_i)->>'op_id')) = ANY (v_reach)
        OR (((v_ops -> v_i)->>'op_id') || '>' || ((v_ops -> v_pos)->>'op_id')) = ANY (v_reach)
      ) THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'order_conflict', 'receipt', NULL);
      END IF;
    END LOOP;
  END LOOP;

  v_guard := 0;
  WHILE coalesce(array_length(v_order, 1), 0) < v_n LOOP
    v_guard := v_guard + 1;
    IF v_guard > v_n + 1 THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'cyclic', 'receipt', NULL);
    END IF;
    v_best := NULL;
    v_best_pri := 100;
    FOR v_i IN 0..v_n - 1 LOOP
      IF v_i = ANY (v_order) THEN
        CONTINUE;
      END IF;
      v_op := v_ops -> v_i;
      v_ready := true;
      FOR v_dep IN SELECT jsonb_array_elements_text(v_op->'depends_on') LOOP
        IF NOT v_dep = ANY (v_done) THEN
          v_ready := false;
        END IF;
      END LOOP;
      IF NOT v_ready THEN
        CONTINUE;
      END IF;
      -- An earlier operation on the same goal keeps its place even when it is
      -- still waiting. A later-listed producer is allowed through when this
      -- earlier operation already depends on it. Priority reorders the rest.
      FOR v_pos IN 0 .. v_i - 1 LOOP
        IF v_pos = ANY (v_order) THEN
          CONTINUE;
        END IF;
        IF EXISTS (
          SELECT 1
          FROM (
            VALUES
              (v_op->>'alias'),
              (v_op->>'target_goal_id'),
              (v_op->>'target_alias'),
              (v_op->>'incoming_goal_id'),
              (v_op->>'incoming_alias')
          ) AS mine(key)
          JOIN (
            VALUES
              ((v_ops -> v_pos)->>'alias'),
              ((v_ops -> v_pos)->>'target_goal_id'),
              ((v_ops -> v_pos)->>'target_alias'),
              ((v_ops -> v_pos)->>'incoming_goal_id'),
              ((v_ops -> v_pos)->>'incoming_alias')
          ) AS earlier(key)
            ON mine.key IS NOT NULL
           AND mine.key = earlier.key
        ) AND NOT (
          (((v_ops -> v_pos)->>'op_id') || '>' || (v_op->>'op_id')) = ANY (v_reach)
        ) THEN
          v_ready := false;
        END IF;
      END LOOP;
      IF NOT v_ready THEN
        CONTINUE;
      END IF;
      v_pri := CASE v_op->>'type'
        WHEN 'pause' THEN 0
        WHEN 'complete' THEN 0
        WHEN 'delete' THEN 0
        WHEN 'replace_new' THEN 1
        WHEN 'replace_saved' THEN 1
        WHEN 'create_active' THEN 3
        WHEN 'reactivate' THEN 3
        ELSE 2
      END;
      IF v_best IS NULL OR v_pri < v_best_pri OR (v_pri = v_best_pri AND v_i < v_best) THEN
        v_best := v_i;
        v_best_pri := v_pri;
      END IF;
    END LOOP;
    IF v_best IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'order_conflict', 'receipt', NULL);
    END IF;
    v_order := v_order || v_best;
    v_done := v_done || (v_ops -> v_best ->> 'op_id');
  END LOOP;

  -- Ordinals follow execution order, not the original operation-list order.
  -- Purpose operations do not receive one. Unchanged operations do.
  FOREACH v_i IN ARRAY v_order LOOP
    IF (v_ops -> v_i ->> 'type') IS DISTINCT FROM 'purpose' THEN
      v_event_total := v_event_total + 1;
    END IF;
  END LOOP;
  FOREACH v_i IN ARRAY v_order LOOP
    v_op := v_ops -> v_i;
    IF (v_op->>'type') = 'purpose' THEN
      CONTINUE;
    END IF;
    v_event_ord := v_event_ord + 1;
    v_request := 'gp2:' || v_plan_id::text || ':' || v_event_ord::text || '/' || v_event_total::text
      || ':' || CASE WHEN v_op->>'type' IN ('replace_new', 'replace_saved') THEN '1' ELSE '0' END
      || ':' || (v_op->>'op_id');
    IF char_length(v_request) > 128 THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'resource_ceiling', 'receipt', NULL);
    END IF;
    v_requests := v_requests || jsonb_build_object(v_op->>'op_id', v_request);
  END LOOP;

  -- The member goal lock is taken only for a fresh mutation, and only after
  -- the authoritative SMS identity row. Historical receipt recovery does not
  -- take either lock. Re-check the lease before the read-only scan.

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp()
     OR v_job.status IS DISTINCT FROM 'processing'
     OR v_job.sent_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'turn_lost', 'receipt', NULL);
  END IF;

  IF v_origin IS DISTINCT FROM v_sid THEN
    SELECT accepted_coaching_decision INTO v_origin_decision
    FROM public.sms_inbound_coach_jobs
    WHERE message_sid = v_origin
      AND clerk_user_id = v_clerk;
    IF NOT FOUND THEN
      v_origin_missing := true;
    ELSIF (v_origin_decision->'goal_plan_authorization'->>'plan_id') = v_plan_id::text THEN
      IF (v_origin_decision->'goal_plan_authorization'->'canonical') IS DISTINCT FROM v_canonical THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'origin_mismatch', 'receipt', NULL);
      END IF;
    ELSIF (v_origin_decision->'goal_plan_held'->>'plan_id') IS DISTINCT FROM v_plan_id::text THEN
      v_origin_missing := true;
    END IF;
  END IF;

  v_existing_receipt := NULL;
  v_existing_resolution := NULL;
  FOR v_hit IN
    SELECT message_sid,
           accepted_coaching_decision->'goal_plan_receipt' AS receipt,
           accepted_coaching_decision->'goal_plan_resolution' AS resolution
    FROM public.sms_inbound_coach_jobs
    WHERE clerk_user_id = v_clerk
      AND (
        accepted_coaching_decision->'goal_plan_receipt'->>'plan_id' = v_plan_id::text
        OR accepted_coaching_decision->'goal_plan_resolution'->>'plan_id' = v_plan_id::text
      )
  LOOP
    IF jsonb_typeof(v_hit.receipt) = 'object' AND v_hit.receipt->>'plan_id' = v_plan_id::text THEN
      IF v_existing_receipt IS NOT NULL AND v_existing_receipt->'canonical' IS DISTINCT FROM v_hit.receipt->'canonical' THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'conflict_plan', 'receipt', NULL);
      END IF;
      v_existing_receipt := v_hit.receipt;
    END IF;
    IF jsonb_typeof(v_hit.resolution) = 'object' AND v_hit.resolution->>'plan_id' = v_plan_id::text THEN
      v_existing_resolution := v_hit.resolution;
    END IF;
  END LOOP;

  IF v_existing_receipt IS NOT NULL
     AND v_existing_receipt->'canonical' IS DISTINCT FROM v_canonical THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'conflict_plan', 'receipt', v_existing_receipt);
  END IF;

  IF v_existing_resolution IS NOT NULL
     AND v_existing_resolution->'canonical' IS NOT NULL
     AND jsonb_typeof(v_existing_resolution->'canonical') = 'object'
     AND v_existing_resolution->'canonical' IS DISTINCT FROM v_canonical THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'conflict_plan', 'receipt', v_existing_receipt);
  END IF;

  -- Historical evidence from lifecycle events. Purpose operations have none.
  -- Request ids were assigned in execution order above.
  FOREACH v_i IN ARRAY v_order LOOP
    v_op := v_ops -> v_i;
    v_type := v_op->>'type';
    IF v_type = 'purpose' THEN
      CONTINUE;
    END IF;
    v_expected_events := v_expected_events + 1;
    v_event_ops := v_event_ops || jsonb_build_array(v_op->>'op_id');
    v_request := v_requests ->> (v_op->>'op_id');
    v_key := 'goal_op:v1:'
      || char_length(v_clerk)::text || ':' || v_clerk || ':'
      || char_length(v_request)::text || ':' || v_request;
    SELECT e.payload_json, e.occurred_at, e.idempotency_key, e.clerk_user_id
    INTO v_event
    FROM public.v2_commitment_event AS e
    WHERE e.idempotency_key = v_key
      AND e.clerk_user_id = v_clerk;
    IF NOT FOUND THEN
      IF v_type IN ('replace_new', 'replace_saved') AND EXISTS (
        SELECT 1
        FROM public.v2_commitment_event AS incoming_event
        WHERE incoming_event.idempotency_key = v_key || ':incoming'
          AND incoming_event.clerk_user_id = v_clerk
      ) THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'partial_evidence', 'receipt', NULL);
      END IF;
      CONTINUE;
    END IF;
    v_found_events := v_found_events + 1;
    v_primitive := CASE v_type
      WHEN 'delete' THEN 'soft_delete'
      WHEN 'replace_new' THEN 'replace'
      WHEN 'replace_saved' THEN 'replace'
      WHEN 'refine' THEN 'goal_refine'
      ELSE v_type
    END;
    IF v_event.payload_json->>'request_id' IS DISTINCT FROM v_request
       OR v_event.payload_json->>'clerk_user_id' IS DISTINCT FROM v_clerk
       OR v_event.payload_json->>'operation' IS DISTINCT FROM v_primitive THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'conflict_plan', 'receipt', v_existing_receipt);
    END IF;
    IF v_type IN ('replace_new', 'replace_saved') AND NOT EXISTS (
      SELECT 1 FROM public.v2_commitment_event AS incoming_event
      WHERE incoming_event.idempotency_key = v_key || ':incoming'
        AND incoming_event.clerk_user_id = v_clerk
    ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'partial_evidence', 'receipt', NULL);
    END IF;
    v_replay_ops := v_replay_ops || jsonb_build_array(jsonb_build_object(
      'op_id', v_op->>'op_id',
      'type', v_type,
      'outcome', v_event.payload_json->>'result_outcome',
      'goal_id', v_event.payload_json->'result_commitment_id',
      'goal_version', v_event.payload_json->'result_updated_at',
      'incoming_goal_id', v_event.payload_json->'result_incoming_commitment_id',
      'incoming_goal_version', v_event.payload_json->'result_incoming_updated_at',
      'request_id', v_request,
      'event_key', v_key,
      'incoming_event_key', CASE
        WHEN v_type IN ('replace_new', 'replace_saved') THEN to_jsonb(v_key || ':incoming')
        ELSE 'null'::jsonb
      END,
      'occurred_at', to_jsonb(v_event.occurred_at)
    ));
  END LOOP;

  IF v_expected_events > 0 AND v_found_events > 0 AND v_found_events < v_expected_events THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'conflict', 'reason', 'partial_evidence', 'receipt', NULL);
  END IF;

  -- A complete event group proves those operations ran. It does not reconstruct
  -- purpose outcomes, the decision revision, or the original receipt.
  IF v_expected_events > 0 AND v_found_events = v_expected_events AND v_existing_receipt IS NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'outcome', 'replayed',
      'reason', CASE WHEN v_state IN ('withdraw', 'supersede') THEN 'already_committed' ELSE 'receipt_unavailable' END,
      'receipt', NULL,
      'evidence', 'lifecycle_events',
      'event_group', jsonb_build_object(
        'plan_id', v_plan_id,
        'group_size', v_expected_events,
        'complete', true,
        'operations', v_replay_ops
      ),
      'resolution', v_existing_resolution
    );
  END IF;

  IF v_existing_receipt IS NOT NULL THEN
    IF v_state IN ('withdraw', 'supersede') THEN
      v_top := 'replayed';
      v_reason := 'already_committed';
    ELSE
      v_top := 'replayed';
      v_reason := NULL;
    END IF;
    v_receipt := v_existing_receipt;
    v_resolution := coalesce(v_existing_resolution, jsonb_build_object(
      'version', 'goal_plan_resolution_v1',
      'plan_id', v_plan_id,
      'status', 'consumed',
      'canonical', v_canonical,
      'originating_message_sid', v_origin,
      'executing_message_sid', v_receipt->>'executing_message_sid'
    ));
    -- Fall through to persist only when this job does not already store the receipt.
    IF v_job.accepted_coaching_decision->'goal_plan_receipt' = v_receipt
       AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_resolution') = 'object' THEN
      RETURN jsonb_build_object('ok', true, 'outcome', v_top, 'reason', v_reason, 'receipt', v_receipt, 'resolution', v_job.accepted_coaching_decision->'goal_plan_resolution');
    END IF;
  ELSIF v_existing_resolution->>'status' IN ('withdrawn', 'superseded') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'outcome', 'rejected',
      'reason', v_existing_resolution->>'status',
      'receipt', NULL,
      'resolution', v_existing_resolution
    );
  ELSIF v_existing_resolution->>'status' = 'consumed' THEN
    -- The resolution proves the plan was consumed. Without the receipt, purpose
    -- outcomes and revisions are unavailable. Do not run the plan again.
    RETURN jsonb_build_object(
      'ok', true,
      'outcome', 'replayed',
      'reason', 'receipt_unavailable',
      'receipt', NULL,
      'evidence', 'resolution',
      'resolution', v_existing_resolution
    );
  ELSIF v_state = 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'not_authorized', 'receipt', NULL);
  ELSIF v_state IN ('withdraw', 'supersede') THEN
    IF v_origin_missing AND v_existing_receipt IS NULL AND v_found_events = 0 THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'origin_unavailable', 'receipt', NULL);
    END IF;
    v_top := CASE WHEN v_state = 'withdraw' THEN 'withdrawn' ELSE 'superseded' END;
    v_reason := NULL;
    v_receipt := NULL;
    v_resolution := jsonb_build_object(
      'version', 'goal_plan_resolution_v1',
      'plan_id', v_plan_id,
      'status', CASE WHEN v_state = 'withdraw' THEN 'withdrawn' ELSE 'superseded' END,
      'canonical', v_canonical,
      'originating_message_sid', v_origin,
      'executing_message_sid', v_sid
    );
  ELSE
    IF v_origin_missing THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'origin_unavailable', 'receipt', NULL);
    END IF;
    IF v_state IS DISTINCT FROM 'authorized' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'not_authorized', 'receipt', NULL);
    END IF;

    -- Job row is already locked. Identity is next, then the member goal lock.
    -- A historical receipt returned above never reaches this branch.
    -- Website goal management does not call this function.
    v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
    IF v_reason IS DISTINCT FROM 'ok' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', v_reason, 'receipt', NULL);
    END IF;
    SELECT * INTO v_job
    FROM public.sms_inbound_coach_jobs
    WHERE message_sid = v_sid
    FOR UPDATE;
    IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
       OR v_job.member_turn_lease_until IS NULL
       OR v_job.member_turn_lease_until <= clock_timestamp()
       OR v_job.status IS DISTINCT FROM 'processing'
       OR v_job.sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'turn_lost', 'receipt', NULL);
    END IF;

    v_lock := public.v2_lock_member_goal_mutation(v_clerk);
    IF v_lock = 'account_deletion_blocked' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'account_deletion_blocked', 'receipt', NULL);
    END IF;
    IF v_lock IS DISTINCT FROM 'ok' THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'invalid_input', 'receipt', NULL);
    END IF;
    SELECT * INTO v_job
    FROM public.sms_inbound_coach_jobs
    WHERE message_sid = v_sid
    FOR UPDATE;
    IF v_job.member_turn_token IS DISTINCT FROM p_turn_token
       OR v_job.member_turn_lease_until IS NULL
       OR v_job.member_turn_lease_until <= clock_timestamp()
       OR v_job.status IS DISTINCT FROM 'processing'
       OR v_job.sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'turn_lost', 'receipt', NULL);
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.sms_inbound_coach_jobs
      WHERE clerk_user_id = v_clerk
        AND accepted_coaching_decision->'goal_plan_predecessors' ? v_plan_id::text
        AND (accepted_coaching_decision->'goal_plan_predecessors'->v_plan_id::text->>'status')
            IN ('superseded', 'withdrawn')
    ) THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'superseded', 'receipt', NULL);
    END IF;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_ops) AS op
      WHERE op->>'type' = 'delete'
    ) THEN
      PERFORM public.v2_lock_member_goal_mutation(v_clerk);
      IF v_origin = v_sid AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_confirmed_origin') IS DISTINCT FROM 'object' THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'delete_unconfirmed', 'receipt', NULL);
      END IF;
      v_confirm_sid := coalesce(
        v_job.accepted_coaching_decision->'goal_plan_confirmed_origin'->>'originating_message_sid',
        CASE WHEN v_origin IS DISTINCT FROM v_sid THEN v_origin ELSE NULL END
      );
      v_confirm_plan := coalesce(
        v_job.accepted_coaching_decision->'goal_plan_confirmed_origin'->>'plan_id',
        v_plan_id::text
      );
      -- Read the origin. Do not lock it and do not write it.
      SELECT * INTO v_origin_job
      FROM public.sms_inbound_coach_jobs
      WHERE message_sid = v_confirm_sid
        AND clerk_user_id = v_clerk;
      IF NOT FOUND
         OR v_origin_job.accepted_coaching_decision->'goal_plan_held'->>'plan_id' IS DISTINCT FROM v_confirm_plan
         OR v_origin_job.accepted_coaching_decision->'goal_plan_held'->>'originating_message_sid' IS DISTINCT FROM v_confirm_sid
         OR coalesce(v_origin_job.accepted_coaching_decision->'goal_plan_held'->>'expires_at', '') = ''
         OR (v_origin_job.accepted_coaching_decision->'goal_plan_held'->>'expires_at')::timestamptz <= clock_timestamp()
         OR v_origin_job.reply_body IS NULL
         OR v_origin_job.outbound_message_sid IS NULL
         OR v_origin_job.sent_at IS NULL
         OR v_origin_job.status IS DISTINCT FROM 'sent'
         OR v_origin_job.accepted_coaching_decision->'goal_plan_question'->>'plan_id' IS DISTINCT FROM v_confirm_plan
         OR v_origin_job.accepted_coaching_decision->'goal_plan_question'->>'body' IS DISTINCT FROM v_origin_job.reply_body
         OR v_origin_job.accepted_coaching_decision->'goal_plan_question'->>'confirmation_text'
            IS DISTINCT FROM v_origin_job.accepted_coaching_decision->'goal_plan_held'->>'confirmation_text'
         OR coalesce(v_origin_job.accepted_coaching_decision->'goal_plan_question'->>'confirmation_text', '') = '' THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'delete_unconfirmed', 'receipt', NULL);
      END IF;
      IF v_origin_job.accepted_coaching_decision->'goal_plan_question'->>'body_sha256' IS DISTINCT FROM
         encode(extensions.digest(convert_to(v_origin_job.reply_body, 'UTF8'), 'sha256'::text), 'hex') THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'delete_unconfirmed', 'receipt', NULL);
      END IF;
      IF EXISTS (
        SELECT 1
        FROM public.sms_inbound_coach_jobs
        WHERE clerk_user_id = v_clerk
          AND message_sid IS DISTINCT FROM v_sid
          AND accepted_coaching_decision->'goal_plan_resolution'->>'status' = 'consumed'
          AND (
            accepted_coaching_decision->'goal_plan_resolution'->>'plan_id' = v_confirm_plan
            OR accepted_coaching_decision->'goal_plan_resolution'->>'consumed_origin_plan_id' = v_confirm_plan
          )
      ) THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'delete_unconfirmed', 'receipt', NULL);
      END IF;
      SELECT received_at INTO v_confirm_received
      FROM public.sms_inbound_messages
      WHERE message_sid = v_sid
        AND clerk_user_id = v_clerk;
      IF v_confirm_received IS NULL OR v_origin_job.sent_at >= v_confirm_received THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'delete_unconfirmed', 'receipt', NULL);
      END IF;
      -- The held proposal's own receipt must also be strictly after the
      -- current boundary. Read it. Do not lock or update the origin job.
      -- STOP then START does not make that old proposal executable.
      v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_confirm_sid);
      IF v_reason IS DISTINCT FROM 'ok' THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'sms_consent', 'receipt', NULL);
      END IF;
      IF EXISTS (
        SELECT 1
        FROM public.sms_inbound_coach_jobs
        WHERE clerk_user_id = v_clerk
          AND accepted_coaching_decision->'goal_plan_predecessors' ? v_confirm_plan
          AND (accepted_coaching_decision->'goal_plan_predecessors'->v_confirm_plan->>'status')
              IN ('superseded', 'withdrawn')
      ) THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'superseded', 'receipt', NULL);
      END IF;
      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_origin_job.accepted_coaching_decision->'goal_plan_held'->'operations') AS held
        WHERE NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(v_ops) AS op
          WHERE op->>'op_id' = held->>'op_id'
            AND op->>'type' = held->>'type'
            AND op->>'target_goal_id' IS NOT DISTINCT FROM held->>'target_goal_id'
            AND op->>'expected_updated_at' IS NOT DISTINCT FROM held->>'expected_updated_at'
        )
      ) OR EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_ops) AS op
        WHERE op->>'type' = 'delete'
          AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(v_origin_job.accepted_coaching_decision->'goal_plan_held'->'operations') AS held
            WHERE held->>'op_id' = op->>'op_id'
              AND held->>'type' = 'delete'
              AND held->>'target_goal_id' IS NOT DISTINCT FROM op->>'target_goal_id'
              AND held->>'expected_updated_at' IS NOT DISTINCT FROM op->>'expected_updated_at'
          )
      ) THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'delete_unconfirmed', 'receipt', NULL);
      END IF;
      v_delete_origin_sid := v_confirm_sid;
      v_delete_origin_plan := v_confirm_plan;
    END IF;

    -- A different job may execute a still-pending origin only when that origin
    -- actually sent the question and the pending lifetime has not ended.
    -- An origin that is already authorized stays recoverable without that question.
    IF v_origin IS DISTINCT FROM v_sid
       AND v_origin_decision->'goal_plan_authorization'->>'state' = 'pending' THEN
      IF coalesce(v_origin_decision->'goal_plan_question'->>'plan_id', '') IS DISTINCT FROM v_plan_id::text
         OR length(coalesce(v_origin_decision->'outbound_reply'->>'body', '')) = 0
         OR coalesce(v_origin_decision->'goal_plan_question'->>'body_sha256', '') IS DISTINCT FROM
            encode(extensions.digest(convert_to(v_origin_decision->'outbound_reply'->>'body', 'UTF8'), 'sha256'::text), 'hex')
         OR coalesce(v_origin_decision->'goal_plan_pending'->>'expires_at', '') = ''
         OR (v_origin_decision->'goal_plan_pending'->>'expires_at')::timestamptz <= clock_timestamp() THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'not_authorized', 'receipt', NULL);
      END IF;
    END IF;

    IF jsonb_typeof(v_canonical->'roster_precondition') = 'array' THEN
      SELECT coalesce(array_agg(id::text ORDER BY id::text), '{}'::text[])
      INTO v_live_roster
      FROM public.v2_commitment
      WHERE clerk_user_id = v_clerk
        AND status = 'active'
        AND member_deleted_at IS NULL;
      IF v_live_roster IS DISTINCT FROM v_pre_roster THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'stale_roster', 'receipt', NULL);
      END IF;
    END IF;

    SELECT coalesce(array_agg(id::text), '{}'::text[])
    INTO v_sim
    FROM public.v2_commitment
    WHERE clerk_user_id = v_clerk
      AND status = 'active'
      AND member_deleted_at IS NULL;
    v_expected_active := v_sim;
    v_cap := public.v2_coached_goal_cap();
    IF v_cap IS NULL OR v_cap < 1 THEN
      RAISE EXCEPTION 'v2_coached_goal_cap_invalid';
    END IF;

    FOREACH v_i IN ARRAY v_order LOOP
      v_op := v_ops -> v_i;
      v_type := v_op->>'type';
      v_sim_target := coalesce(v_op->>'target_alias', v_op->>'target_goal_id', v_op->>'alias');
      v_sim_incoming := coalesce(v_op->>'incoming_alias', v_op->>'incoming_goal_id');
      IF v_type = 'create_active' THEN
        v_sim := v_sim || (v_op->>'alias');
      ELSIF v_type IN ('pause', 'complete', 'delete') THEN
        v_sim := array_remove(v_sim, v_sim_target);
      ELSIF v_type = 'reactivate' THEN
        IF NOT v_sim_target = ANY (v_sim) THEN
          v_sim := v_sim || v_sim_target;
        END IF;
      ELSIF v_type = 'replace_new' THEN
        v_sim := array_remove(v_sim, v_sim_target) || (v_op->>'alias');
      ELSIF v_type = 'replace_saved' THEN
        v_sim := array_remove(v_sim, v_sim_target);
        IF NOT v_sim_incoming = ANY (v_sim) THEN
          v_sim := v_sim || v_sim_incoming;
        END IF;
      END IF;
      IF cardinality(v_sim) > v_cap THEN
        RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'capacity', 'receipt', NULL);
      END IF;
    END LOOP;

    -- First-touch versions are the authorized ones. A newer live row is stale.
    FOR v_i IN 0..v_n - 1 LOOP
      v_op := v_ops -> v_i;
      IF (v_op->>'target_goal_id') IS NOT NULL THEN
        SELECT clerk_user_id, updated_at INTO v_live_clerk, v_live
        FROM public.v2_commitment
        WHERE id = (v_op->>'target_goal_id')::uuid;
        IF NOT FOUND THEN
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'not_found', 'receipt', NULL);
        END IF;
        IF v_live_clerk IS DISTINCT FROM v_clerk THEN
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'cross_member', 'receipt', NULL);
        END IF;
        IF v_op->>'expected_updated_at' IS NULL
           OR v_live IS DISTINCT FROM (v_op->>'expected_updated_at')::timestamptz THEN
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'stale_version', 'receipt', NULL);
        END IF;
      END IF;
      IF (v_op->>'incoming_goal_id') IS NOT NULL THEN
        SELECT clerk_user_id, updated_at INTO v_live_clerk, v_live
        FROM public.v2_commitment
        WHERE id = (v_op->>'incoming_goal_id')::uuid;
        IF NOT FOUND THEN
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'not_found', 'receipt', NULL);
        END IF;
        IF v_live_clerk IS DISTINCT FROM v_clerk THEN
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'cross_member', 'receipt', NULL);
        END IF;
        IF v_op->>'incoming_expected_updated_at' IS NULL
           OR v_live IS DISTINCT FROM (v_op->>'incoming_expected_updated_at')::timestamptz THEN
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'stale_version', 'receipt', NULL);
        END IF;
      END IF;
    END LOOP;

    FOREACH v_i IN ARRAY v_order LOOP
      v_op := v_ops -> v_i;
      v_type := v_op->>'type';
      v_op_id := v_op->>'op_id';
      v_request := v_requests ->> v_op_id;
      v_key := NULL;
      IF v_type IS DISTINCT FROM 'purpose' THEN
        v_key := 'goal_op:v1:'
          || char_length(v_clerk)::text || ':' || v_clerk || ':'
          || char_length(v_request)::text || ':' || v_request;
        -- An event already stored for this plan operation is historical evidence.
        -- unchanged is how an original unchanged lifecycle or refinement replays.
        -- Do not treat that replay as a new mutation inside this plan.
        IF EXISTS (
          SELECT 1
          FROM public.v2_commitment_event AS prior_event
          WHERE prior_event.idempotency_key = v_key
            AND prior_event.clerk_user_id = v_clerk
        ) THEN
          RAISE EXCEPTION 'goal_plan_aborted' USING DETAIL = 'unexpected_replay';
        END IF;
      END IF;
      v_goal := NULL;
      v_incoming := NULL;
      v_expected := NULL;
      v_incoming_expected := NULL;
      IF (v_op->>'target_alias') IS NOT NULL THEN
        v_goal := (v_alias_map->> (v_op->>'target_alias'))::uuid;
      ELSIF (v_op->>'target_goal_id') IS NOT NULL THEN
        v_goal := (v_op->>'target_goal_id')::uuid;
      END IF;
      IF (v_op->>'incoming_alias') IS NOT NULL THEN
        v_incoming := (v_alias_map->> (v_op->>'incoming_alias'))::uuid;
      ELSIF (v_op->>'incoming_goal_id') IS NOT NULL THEN
        v_incoming := (v_op->>'incoming_goal_id')::uuid;
      END IF;
      IF v_goal IS NOT NULL AND v_versions ? v_goal::text THEN
        v_expected := (v_versions->>v_goal::text)::timestamptz;
      ELSIF (v_op->>'expected_updated_at') IS NOT NULL THEN
        v_expected := (v_op->>'expected_updated_at')::timestamptz;
      END IF;
      IF v_incoming IS NOT NULL AND v_versions ? v_incoming::text THEN
        v_incoming_expected := (v_versions->>v_incoming::text)::timestamptz;
      ELSIF (v_op->>'incoming_expected_updated_at') IS NOT NULL THEN
        v_incoming_expected := (v_op->>'incoming_expected_updated_at')::timestamptz;
      END IF;

      IF v_goal IS NOT NULL THEN
        SELECT updated_at INTO v_live
        FROM public.v2_commitment
        WHERE id = v_goal
          AND clerk_user_id = v_clerk;
        IF NOT FOUND OR v_live IS DISTINCT FROM v_expected THEN
          v_reason := 'stale_version';
          IF v_started THEN
            RAISE EXCEPTION 'goal_plan_aborted' USING DETAIL = v_reason;
          END IF;
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', v_reason, 'receipt', NULL);
        END IF;
      END IF;

      v_action := v_op->>'action';
      v_title := v_op->>'title';
      v_cadence := v_op->>'cadence';
      -- A cadence-only or title-only refinement keeps the stored action.
      -- The canonical payload is not rewritten with that text.
      IF v_type = 'refine' AND btrim(coalesce(v_action, '')) = '' THEN
        SELECT behavior_statement INTO v_action
        FROM public.v2_commitment
        WHERE id = v_goal
          AND clerk_user_id = v_clerk;
        IF NOT FOUND OR btrim(coalesce(v_action, '')) = '' THEN
          IF v_started THEN
            RAISE EXCEPTION 'goal_plan_aborted' USING DETAIL = 'invalid_input';
          END IF;
          RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'invalid_input', 'receipt', NULL);
        END IF;
      END IF;
      v_op_outcome := NULL;
      v_goal_out := v_goal;
      v_incoming_out := v_incoming;
      v_version_out := NULL;
      v_incoming_version := NULL;
      v_occurred := NULL;

      IF v_type = 'purpose' THEN
        SELECT * INTO v_objective
        FROM public.v2_apply_goal_objective(
          v_clerk, v_goal, v_op->>'purpose_posture', v_op->>'purpose_text',
          v_expected, v_sid, p_turn_token
        );
        IF NOT FOUND OR v_objective.outcome IS NULL OR v_objective.outcome NOT IN ('applied', 'replayed') THEN
          RAISE EXCEPTION 'goal_plan_aborted'
            USING DETAIL = coalesce(v_objective.outcome, 'primitive_rejected');
        END IF;
        v_op_outcome := v_objective.outcome;
        v_version_out := v_objective.current_updated_at;
      ELSIF v_type = 'refine' THEN
        SELECT * INTO v_refine
        FROM public.v2_refine_goal(
          v_clerk, v_goal, v_action, v_expected, v_request,
          NULL, v_sid, p_turn_token, v_title, v_cadence
        );
        IF NOT FOUND OR v_refine.outcome IS NULL OR v_refine.outcome NOT IN ('refined', 'unchanged') THEN
          RAISE EXCEPTION 'goal_plan_aborted'
            USING DETAIL = coalesce(v_refine.outcome, 'primitive_rejected');
        END IF;
        v_op_outcome := v_refine.outcome;
        v_goal_out := v_refine.commitment_id;
        v_version_out := v_refine.updated_at;
        v_occurred := v_refine.applied_at;
      ELSE
        v_primitive := CASE v_type
          WHEN 'delete' THEN 'soft_delete'
          WHEN 'replace_new' THEN 'replace'
          WHEN 'replace_saved' THEN 'replace'
          ELSE v_type
        END;
        SELECT * INTO v_apply
        FROM public.v2_apply_goal_operation(
          v_clerk,
          v_primitive,
          v_request,
          CASE WHEN v_type IN ('create_active', 'create_saved') THEN NULL ELSE v_goal END,
          CASE WHEN v_type IN ('pause', 'complete', 'reactivate', 'delete', 'replace_saved') THEN NULL ELSE v_action END,
          CASE WHEN v_type IN ('pause', 'complete', 'reactivate', 'delete', 'replace_saved') THEN NULL ELSE v_title END,
          CASE WHEN v_type IN ('create_active', 'create_saved') THEN NULL ELSE v_expected END,
          CASE WHEN v_type = 'replace_saved' THEN v_incoming ELSE NULL END,
          CASE WHEN v_type = 'replace_saved' THEN v_incoming_expected ELSE NULL END,
          v_sid,
          p_turn_token,
          v_cadence
        );
        IF NOT FOUND OR v_apply.outcome IS NULL OR v_apply.outcome NOT IN (
          'created', 'paused', 'completed', 'reactivated', 'deleted', 'replaced', 'unchanged'
        ) THEN
          RAISE EXCEPTION 'goal_plan_aborted'
            USING DETAIL = coalesce(v_apply.outcome, 'primitive_rejected');
        END IF;
        v_op_outcome := v_apply.outcome;
        v_goal_out := v_apply.result_commitment_id;
        v_incoming_out := v_apply.result_incoming_commitment_id;
        v_version_out := v_apply.result_updated_at;
        v_incoming_version := v_apply.result_incoming_updated_at;
        v_occurred := v_apply.applied_at;
      END IF;

      -- NULL does not fail a NOT IN test. A success word from another operation
      -- is not a rejection and is not proof that nothing was written.
      IF v_op_outcome IS NULL
         OR (v_type IN ('create_active', 'create_saved') AND v_op_outcome IS DISTINCT FROM 'created')
         OR (v_type = 'pause' AND v_op_outcome NOT IN ('paused', 'unchanged'))
         OR (v_type = 'complete' AND v_op_outcome NOT IN ('completed', 'unchanged'))
         OR (v_type = 'reactivate' AND v_op_outcome NOT IN ('reactivated', 'unchanged'))
         OR (v_type = 'delete' AND v_op_outcome NOT IN ('deleted', 'unchanged'))
         OR (v_type IN ('replace_new', 'replace_saved') AND v_op_outcome IS DISTINCT FROM 'replaced')
         OR (v_type = 'refine' AND v_op_outcome NOT IN ('refined', 'unchanged'))
         OR (v_type = 'purpose' AND v_op_outcome NOT IN ('applied', 'replayed'))
         OR (v_type IN ('create_active', 'create_saved', 'pause', 'complete', 'reactivate', 'delete', 'refine')
             AND (v_goal_out IS NULL OR v_version_out IS NULL))
         OR (v_type IN ('replace_new', 'replace_saved')
             AND (v_goal_out IS NULL OR v_incoming_out IS NULL OR v_version_out IS NULL OR v_incoming_version IS NULL))
         OR (v_type = 'purpose' AND v_version_out IS NULL) THEN
        RAISE EXCEPTION 'goal_plan_aborted'
          USING DETAIL = coalesce(v_op_outcome, 'null_outcome');
      END IF;

      v_started := true;
      IF v_type IN ('create_active', 'create_saved') AND (v_op->>'alias') IS NOT NULL THEN
        v_alias_map := v_alias_map || jsonb_build_object(v_op->>'alias', v_goal_out);
      END IF;
      IF v_type = 'replace_new' AND (v_op->>'alias') IS NOT NULL THEN
        v_alias_map := v_alias_map || jsonb_build_object(v_op->>'alias', v_incoming_out);
      END IF;
      IF v_goal_out IS NOT NULL AND v_version_out IS NOT NULL THEN
        v_versions := jsonb_set(v_versions, ARRAY[v_goal_out::text], to_jsonb(v_version_out), true);
      END IF;
      IF v_incoming_out IS NOT NULL AND v_incoming_version IS NOT NULL THEN
        v_versions := jsonb_set(v_versions, ARRAY[v_incoming_out::text], to_jsonb(v_incoming_version), true);
      END IF;

      IF v_type = 'create_active' THEN
        v_expected_active := v_expected_active || v_goal_out::text;
      ELSIF v_type IN ('pause', 'complete', 'delete') THEN
        v_expected_active := array_remove(v_expected_active, v_goal_out::text);
      ELSIF v_type = 'reactivate' AND NOT v_goal_out::text = ANY (v_expected_active) THEN
        v_expected_active := v_expected_active || v_goal_out::text;
      ELSIF v_type IN ('replace_new', 'replace_saved') THEN
        v_expected_active := array_remove(v_expected_active, v_goal_out::text);
        IF v_incoming_out IS NOT NULL AND NOT v_incoming_out::text = ANY (v_expected_active) THEN
          v_expected_active := v_expected_active || v_incoming_out::text;
        END IF;
      END IF;

      v_execution_order := v_execution_order || jsonb_build_array(v_op_id);
      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'op_id', v_op_id,
        'type', v_type,
        'outcome', v_op_outcome,
        'goal_id', to_jsonb(v_goal_out),
        'goal_version', to_jsonb(v_version_out),
        'incoming_goal_id', to_jsonb(v_incoming_out),
        'incoming_goal_version', to_jsonb(v_incoming_version),
        'request_id', v_request,
        'event_key', CASE WHEN v_type = 'purpose' THEN NULL ELSE v_key END,
        'incoming_event_key', CASE
          WHEN v_type IN ('replace_new', 'replace_saved') THEN v_key || ':incoming'
          ELSE NULL
        END,
        'occurred_at', to_jsonb(v_occurred)
      ));
    END LOOP;

    SELECT coalesce(array_agg(x ORDER BY x), '{}'::text[])
    INTO v_sorted_expected
    FROM unnest(v_expected_active) AS x;
    SELECT coalesce(array_agg(id::text ORDER BY id::text), '{}'::text[])
    INTO v_sorted_live
    FROM public.v2_commitment
    WHERE clerk_user_id = v_clerk
      AND status = 'active'
      AND member_deleted_at IS NULL;
    IF v_sorted_live IS DISTINCT FROM v_sorted_expected OR cardinality(v_sorted_live) > v_cap THEN
      RAISE EXCEPTION 'goal_plan_aborted' USING DETAIL = 'roster_mismatch';
    END IF;

    v_top := 'committed';
    v_reason := NULL;
    v_receipt := jsonb_build_object(
      'version', 'goal_plan_receipt_v1',
      'plan_id', v_plan_id,
      'canonical', v_canonical,
      'originating_message_sid', v_origin,
      'executing_message_sid', v_sid,
      'operations', v_results,
      'execution_order', v_execution_order,
      'event_producing_op_ids', v_event_ops,
      'event_group_size', v_event_total,
      'roster_after', to_jsonb(v_sorted_live),
      'evidence', 'transaction',
      'transaction_id', txid_current()::text
    );
    v_resolution := jsonb_build_object(
      'version', 'goal_plan_resolution_v1',
      'plan_id', v_plan_id,
      'status', 'consumed',
      'canonical', v_canonical,
      'originating_message_sid', v_origin,
      'executing_message_sid', v_sid
    );
    IF v_delete_origin_plan IS NOT NULL THEN
      v_resolution := v_resolution || jsonb_build_object('consumed_origin_plan_id', v_delete_origin_plan);
    END IF;
  END IF;

  -- Receipt and resolution persist on this owned job, in the same transaction
  -- as any goal writes. The origin job is not updated.
  v_revision := p_expected_revision + 1;
  v_decision := v_job.accepted_coaching_decision;
  IF v_receipt IS NOT NULL THEN
    -- A copied historical receipt keeps its original revision. A receipt created
    -- in this transaction records the revision written on this job.
    IF v_receipt->>'decision_revision' IS NULL THEN
      v_receipt := jsonb_set(v_receipt, '{decision_revision}', to_jsonb(v_revision), true);
    END IF;
    v_decision := jsonb_set(v_decision, '{goal_plan_receipt}', v_receipt, true);
  END IF;
  v_resolution := jsonb_set(v_resolution, '{decision_revision}', to_jsonb(v_revision), true);
  v_decision := jsonb_set(v_decision, '{goal_plan_resolution}', v_resolution, true);
  v_decision := jsonb_set(v_decision, '{revision}', to_jsonb(v_revision), true);

  BEGIN
    PERFORM set_config('summitt.decision_authority', 'receipt', true);
    UPDATE public.sms_inbound_coach_jobs
    SET accepted_coaching_decision = v_decision,
        updated_at = clock_timestamp()
    WHERE message_sid = v_sid
      AND member_turn_token = p_turn_token
      AND member_turn_lease_until > clock_timestamp()
      AND status = 'processing'
      AND sent_at IS NULL
      AND outbound_message_sid IS NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    PERFORM set_config('summitt.decision_authority', 'off', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('summitt.decision_authority', 'off', true);
    RAISE;
  END;

  IF v_count <> 1 THEN
    IF v_started OR v_receipt IS NOT NULL OR v_resolution IS NOT NULL THEN
      RAISE EXCEPTION 'goal_plan_aborted' USING DETAIL = 'receipt_not_persisted';
    END IF;
    RETURN jsonb_build_object('ok', false, 'outcome', 'rejected', 'reason', 'receipt_not_persisted', 'receipt', NULL);
  END IF;

  SELECT accepted_coaching_decision INTO v_saved
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid;
  IF coalesce(v_saved->>'revision', '') IS DISTINCT FROM v_revision::text
     OR v_saved->'goal_plan_resolution' IS DISTINCT FROM v_resolution
     OR (v_receipt IS NOT NULL AND v_saved->'goal_plan_receipt' IS DISTINCT FROM v_receipt)
     OR (
       v_receipt IS NULL
       AND jsonb_typeof(v_job.accepted_coaching_decision->'goal_plan_receipt') IS DISTINCT FROM 'object'
       AND jsonb_typeof(v_saved->'goal_plan_receipt') = 'object'
     ) THEN
    RAISE EXCEPTION 'goal_plan_aborted' USING DETAIL = 'receipt_not_persisted';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'outcome', v_top,
    'reason', v_reason,
    'receipt', CASE WHEN v_receipt IS NULL THEN NULL ELSE v_saved->'goal_plan_receipt' END,
    'resolution', v_saved->'goal_plan_resolution'
  );
END;
$goal_plan$;

REVOKE ALL ON FUNCTION public.v2_execute_goal_plan(text, text, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_execute_goal_plan(text, text, uuid, integer)
  TO service_role;

-- Question authority is installed by the owned saver with the final body.
-- This function does not update an origin job.
CREATE OR REPLACE FUNCTION public.v2_bind_goal_plan_question(
  p_message_sid text,
  p_body text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $bind_question$
BEGIN
  RETURN false;
END;
$bind_question$;

REVOKE ALL ON FUNCTION public.v2_bind_goal_plan_question(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_bind_goal_plan_question(text, text)
  TO service_role;

-- One durable SMS consent boundary. eligible_after is the fresh-instruction
-- fence. last_event is the ordering and idempotency of the last applied
-- consent command. Those are different facts and stay in different fields.
-- A deployment is not a consent transition. A currently stopped identity keeps
-- the applied stop time already stored on the row. A currently enabled identity
-- has no stored opt-in epoch: its baseline is not a command, and an older
-- receipt is not obsolete merely because the software was installed.
-- The exact compliance tokens below are the webhook's existing command list.
-- They are not an interpretation of coaching language.

CREATE OR REPLACE FUNCTION public.v2_sms_consent_boundary_ok(p_boundary jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_after timestamptz;
  v_ordered timestamptz;
  v_applied timestamptz;
BEGIN
  IF jsonb_typeof(p_boundary) IS DISTINCT FROM 'object'
     OR p_boundary->>'version' IS DISTINCT FROM 'sms_consent_boundary_v1'
     OR jsonb_typeof(p_boundary->'last_event') IS DISTINCT FROM 'object'
     OR p_boundary->'last_event'->>'kind' NOT IN (
       'stop', 'start', 'revoke', 'enable', 'migration_baseline', 'identity_created', 'same_state'
     ) THEN
    RETURN false;
  END IF;
  v_after := (p_boundary->>'eligible_after')::timestamptz;
  v_ordered := (p_boundary->'last_event'->>'ordered_at')::timestamptz;
  v_applied := (p_boundary->'last_event'->>'applied_at')::timestamptz;
  RETURN v_after IS NOT NULL AND v_ordered IS NOT NULL AND v_applied IS NOT NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

ALTER TABLE public.sms_identities
  ADD COLUMN IF NOT EXISTS sms_consent_boundary jsonb;

COMMENT ON COLUMN public.sms_identities.sms_consent_boundary IS
  'Server-owned sms_consent_boundary_v1. eligible_after fences fresh SMS instructions. last_event orders applied consent commands. Ordinary writes cannot move eligible_after backward.';

-- Exact whole-message compliance tokens already used by the inbound webhook.
CREATE OR REPLACE FUNCTION public.v2_sms_compliance_command(p_body text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE lower(btrim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g')))
    WHEN 'stop' THEN 'stop'
    WHEN 'unsubscribe' THEN 'stop'
    WHEN 'cancel' THEN 'stop'
    WHEN 'end' THEN 'stop'
    WHEN 'start' THEN 'start'
    WHEN 'unstop' THEN 'start'
    ELSE NULL
  END;
$$;

REVOKE ALL ON FUNCTION public.v2_sms_compliance_command(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_sms_compliance_command(text)
  TO service_role;

DROP TRIGGER IF EXISTS sms_identities_consent_boundary ON public.sms_identities;

UPDATE public.sms_identities
SET sms_consent_boundary = jsonb_build_object(
  'version', 'sms_consent_boundary_v1',
  'eligible_after', to_jsonb(
    CASE
      WHEN stopped_at IS NOT NULL THEN stopped_at
      ELSE clock_timestamp()
    END
  ),
  'last_event', jsonb_build_object(
    'ordered_at', to_jsonb(
      CASE
        WHEN stopped_at IS NOT NULL THEN stopped_at
        ELSE clock_timestamp()
      END
    ),
    'applied_at', to_jsonb(clock_timestamp()),
    'kind', CASE
      WHEN stopped_at IS NOT NULL OR sms_enabled IS NOT TRUE THEN 'revoke'
      ELSE 'migration_baseline'
    END,
    'message_sid', NULL,
    'command', 'migration'
  ),
  'migration_grandfathering', (stopped_at IS NULL AND sms_enabled IS TRUE)
)
WHERE sms_consent_boundary IS NULL
   OR NOT public.v2_sms_consent_boundary_ok(sms_consent_boundary);

CREATE OR REPLACE FUNCTION public.v2_protect_sms_consent_boundary()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_mode text := current_setting('summitt.consent_authority', true);
  v_now timestamptz := clock_timestamp();
  v_old_after timestamptz;
  v_new_after timestamptz;
  v_was_enabled boolean;
  v_now_enabled boolean;
  v_boundary jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_mode = 'transition' AND public.v2_sms_consent_boundary_ok(NEW.sms_consent_boundary) THEN
      RETURN NEW;
    END IF;
    NEW.sms_consent_boundary := jsonb_build_object(
      'version', 'sms_consent_boundary_v1',
      'eligible_after', to_jsonb(v_now),
      'last_event', jsonb_build_object(
        'ordered_at', to_jsonb(v_now),
        'applied_at', to_jsonb(v_now),
        'kind', 'identity_created',
        'message_sid', NULL,
        'command', 'identity_created'
      )
    );
    RETURN NEW;
  END IF;

  IF v_mode = 'transition' THEN
    IF NOT public.v2_sms_consent_boundary_ok(NEW.sms_consent_boundary) THEN
      RAISE EXCEPTION 'sms_consent_boundary_invalid';
    END IF;
    IF public.v2_sms_consent_boundary_ok(OLD.sms_consent_boundary) THEN
      v_old_after := (OLD.sms_consent_boundary->>'eligible_after')::timestamptz;
      v_new_after := (NEW.sms_consent_boundary->>'eligible_after')::timestamptz;
      IF v_new_after < v_old_after THEN
        RAISE EXCEPTION 'sms_consent_boundary_moved_backward';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Deployed writers that only set sms_enabled or stopped_at cannot erase,
  -- forge, or move the fence backward. A real enabled-state change still
  -- establishes a new forward boundary at the database clock.
  v_was_enabled := OLD.sms_enabled IS TRUE AND OLD.stopped_at IS NULL;
  v_now_enabled := NEW.sms_enabled IS TRUE AND NEW.stopped_at IS NULL;
  v_boundary := CASE
    WHEN public.v2_sms_consent_boundary_ok(OLD.sms_consent_boundary) THEN OLD.sms_consent_boundary
    ELSE jsonb_build_object(
      'version', 'sms_consent_boundary_v1',
      'eligible_after', to_jsonb(v_now),
      'last_event', jsonb_build_object(
        'ordered_at', to_jsonb(v_now),
        'applied_at', to_jsonb(v_now),
        'kind', 'migration_baseline',
        'message_sid', NULL,
        'command', 'migration'
      )
    )
  END;
  IF v_was_enabled IS DISTINCT FROM v_now_enabled THEN
    v_boundary := jsonb_build_object(
      'version', 'sms_consent_boundary_v1',
      'eligible_after', to_jsonb(v_now),
      'last_event', jsonb_build_object(
        'ordered_at', to_jsonb(v_now),
        'applied_at', to_jsonb(v_now),
        'kind', CASE WHEN v_now_enabled THEN 'enable' ELSE 'revoke' END,
        'message_sid', NULL,
        'command', 'identity_write'
      )
    );
  END IF;
  NEW.sms_consent_boundary := v_boundary;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sms_identities_consent_boundary ON public.sms_identities;
CREATE TRIGGER sms_identities_consent_boundary
  BEFORE INSERT OR UPDATE ON public.sms_identities
  FOR EACH ROW
  EXECUTE FUNCTION public.v2_protect_sms_consent_boundary();

ALTER TABLE public.sms_identities
  ALTER COLUMN sms_consent_boundary SET NOT NULL;

CREATE OR REPLACE FUNCTION public.v2_apply_sms_consent_transition(
  p_clerk_user_id text,
  p_phone_number text,
  p_kind text,
  p_message_sid text DEFAULT NULL,
  p_command text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_phone text := btrim(coalesce(p_phone_number, ''));
  v_kind text := lower(btrim(coalesce(p_kind, '')));
  v_sid text := nullif(btrim(coalesce(p_message_sid, '')), '');
  v_command text := nullif(btrim(coalesce(p_command, '')), '');
  v_id public.sms_identities%ROWTYPE;
  v_ordered timestamptz;
  v_applied timestamptz;
  v_last jsonb;
  v_last_at timestamptz;
  v_last_sid text;
  v_last_kind text;
  v_enabled boolean;
  v_same boolean;
  v_count integer := 0;
  v_boundary jsonb;
  v_grandfather boolean;
BEGIN
  IF v_clerk = '' OR v_phone = '' OR v_kind NOT IN ('stop', 'start') THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'invalid_input', 'applied', false);
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF v_kind = 'start' AND public.sms_account_deletion_member_blocked(v_clerk) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'account_deletion_blocked', 'applied', false);
  END IF;

  SELECT * INTO v_id
  FROM public.sms_identities
  WHERE phone_number = v_phone
    AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_found', 'applied', false);
  END IF;

  IF v_sid IS NOT NULL THEN
    SELECT received_at INTO v_ordered
    FROM public.sms_inbound_messages
    WHERE message_sid = v_sid
      AND clerk_user_id = v_clerk
      AND phone_number = v_phone;
    IF v_ordered IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'outcome', 'receipt_missing', 'applied', false);
    END IF;
    v_command := coalesce(v_command, CASE WHEN v_kind = 'stop' THEN 'STOP' ELSE 'START' END);
  ELSE
    v_ordered := clock_timestamp();
    v_command := coalesce(v_command, CASE WHEN v_kind = 'stop' THEN 'admin' ELSE 'onboarding' END);
  END IF;

  v_enabled := v_id.sms_enabled IS TRUE AND v_id.stopped_at IS NULL;
  v_same := (v_kind = 'stop' AND NOT v_enabled) OR (v_kind = 'start' AND v_enabled);
  v_last := v_id.sms_consent_boundary->'last_event';
  IF jsonb_typeof(v_last) = 'object' THEN
    v_last_at := (v_last->>'ordered_at')::timestamptz;
    v_last_sid := nullif(v_last->>'message_sid', '');
    v_last_kind := v_last->>'kind';
    IF v_sid IS NOT NULL
       AND v_last_sid IS NOT DISTINCT FROM v_sid
       AND (
         (v_kind = 'stop' AND v_last_kind IN ('stop', 'revoke', 'same_state'))
         OR (v_kind = 'start' AND v_last_kind IN ('start', 'enable', 'same_state'))
       ) THEN
      RETURN jsonb_build_object('ok', true, 'outcome', 'already_applied', 'applied', false);
    END IF;
  END IF;

  -- An older same-state command does not become a new transition and does
  -- not move the fence. The migration baseline timestamp is not a command:
  -- a command received before it is still recorded below.
  IF v_same
     AND coalesce(v_last_kind, '') IS DISTINCT FROM 'migration_baseline'
     AND v_last_at IS NOT NULL AND (
       v_ordered < v_last_at
       OR (v_ordered = v_last_at AND coalesce(v_sid, '') < coalesce(v_last_sid, ''))
     ) THEN
    RETURN jsonb_build_object('ok', true, 'outcome', 'same_state', 'applied', false);
  END IF;

  IF coalesce(v_last_kind, '') IS DISTINCT FROM 'migration_baseline'
     AND v_last_at IS NOT NULL AND (
       v_ordered < v_last_at
       OR (v_ordered = v_last_at AND coalesce(v_sid, '') < coalesce(v_last_sid, ''))
     ) THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'obsolete', 'applied', false);
  END IF;

  -- A later receipt is not a committed transition. Ordering uses last_event
  -- only. An uncommitted START does not make an older STOP obsolete. A
  -- same-state command records its order and does not move the fence.
  -- migration_grandfathering closes on the first genuine transition and a
  -- later same-state command cannot open it again.
  v_applied := clock_timestamp();
  v_grandfather := coalesce(v_last_kind, '') = 'migration_baseline'
    OR v_id.sms_consent_boundary->>'migration_grandfathering' = 'true';
  IF v_same THEN
    v_boundary := jsonb_build_object(
      'version', 'sms_consent_boundary_v1',
      'eligible_after', v_id.sms_consent_boundary->'eligible_after',
      'migration_grandfathering', v_grandfather,
      'last_event', jsonb_build_object(
        'ordered_at', to_jsonb(v_ordered),
        'applied_at', to_jsonb(v_applied),
        'kind', 'same_state',
        'message_sid', v_sid,
        'command', v_command
      )
    );
  ELSE
    v_boundary := jsonb_build_object(
      'version', 'sms_consent_boundary_v1',
      'eligible_after', to_jsonb(v_applied),
      'migration_grandfathering', false,
      'last_event', jsonb_build_object(
        'ordered_at', to_jsonb(v_ordered),
        'applied_at', to_jsonb(v_applied),
        'kind', v_kind,
        'message_sid', v_sid,
        'command', v_command
      )
    );
  END IF;

  PERFORM set_config('summitt.consent_authority', 'transition', true);
  UPDATE public.sms_identities
  SET sms_enabled = CASE WHEN v_same THEN sms_enabled ELSE v_kind = 'start' END,
      stopped_at = CASE
        WHEN v_same THEN stopped_at
        WHEN v_kind = 'stop' THEN v_applied
        ELSE NULL
      END,
      sms_consent_boundary = v_boundary
  WHERE phone_number = v_phone
    AND clerk_user_id = v_clerk;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'sms_consent_not_persisted';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'outcome', CASE WHEN v_same THEN 'same_state' ELSE 'applied' END,
    'applied', NOT v_same
  );
END;
$$;

REVOKE ALL ON FUNCTION public.v2_apply_sms_consent_transition(text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_sms_consent_transition(text, text, text, text, text)
  TO service_role;

-- Fresh SMS instruction authority. Equality with eligible_after is not enough.
-- Locks the identity row and does not lock any coaching job.
CREATE OR REPLACE FUNCTION public.v2_sms_instruction_eligible(
  p_clerk_user_id text,
  p_phone_number text,
  p_message_sid text
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_phone text := btrim(coalesce(p_phone_number, ''));
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_id public.sms_identities%ROWTYPE;
  v_received timestamptz;
  v_after timestamptz;
BEGIN
  IF v_clerk = '' OR v_phone = '' OR v_sid = '' THEN
    RETURN 'receipt_missing';
  END IF;

  SELECT * INTO v_id
  FROM public.sms_identities
  WHERE phone_number = v_phone
    AND clerk_user_id = v_clerk
  FOR UPDATE;
  IF NOT FOUND
     OR v_id.sms_enabled IS NOT TRUE
     OR v_id.stopped_at IS NOT NULL
     OR NOT public.v2_sms_consent_boundary_ok(v_id.sms_consent_boundary) THEN
    RETURN 'sms_consent';
  END IF;

  SELECT received_at INTO v_received
  FROM public.sms_inbound_messages
  WHERE message_sid = v_sid
    AND clerk_user_id = v_clerk
    AND phone_number = v_phone;
  IF v_received IS NULL THEN
    RETURN 'receipt_missing';
  END IF;

  v_after := (v_id.sms_consent_boundary->>'eligible_after')::timestamptz;
  IF v_after IS NOT NULL AND v_received > v_after THEN
    RETURN 'ok';
  END IF;

  -- Migration grandfathering is separate from command order. It stays open
  -- for the baseline and for a same-state command that has not followed a
  -- genuine transition. A real stop or start closes it, and a later
  -- same-state command cannot open it. While it is open, a baseline still
  -- withholds any later compliance receipt, and a same-state command
  -- withholds only a later STOP receipt.
  IF (
       v_id.sms_consent_boundary->'last_event'->>'kind' = 'migration_baseline'
       OR (
         v_id.sms_consent_boundary->'last_event'->>'kind' = 'same_state'
         AND v_id.sms_consent_boundary->>'migration_grandfathering' = 'true'
       )
     )
     AND EXISTS (
       SELECT 1
       FROM public.sms_inbound_coach_jobs AS j
       WHERE j.message_sid = v_sid
         AND j.clerk_user_id = v_clerk
         AND j.status IN (
           'pending', 'failed', 'reply_ready', 'processing',
           'generating_reply', 'sending', 'provider_uncertain'
         )
     )
     AND NOT EXISTS (
       SELECT 1
       FROM public.sms_inbound_messages AS m
       WHERE m.clerk_user_id = v_clerk
         AND m.phone_number = v_phone
         AND public.v2_sms_compliance_command(m.raw_body) IS NOT NULL
         AND (
           v_id.sms_consent_boundary->'last_event'->>'kind' = 'migration_baseline'
           OR public.v2_sms_compliance_command(m.raw_body) = 'stop'
         )
         AND (
           m.received_at > v_received
           OR (m.received_at = v_received AND m.message_sid > v_sid)
         )
     ) THEN
    RETURN 'ok';
  END IF;
  RETURN 'sms_consent';
END;
$$;

REVOKE ALL ON FUNCTION public.v2_sms_instruction_eligible(text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_sms_instruction_eligible(text, text, text)
  TO service_role;

-- Final ordinary send claim. One transaction locks this job, then the identity.
-- A provider request that already left PostgreSQL is not recalled.
CREATE OR REPLACE FUNCTION public.v2_begin_ordinary_inbound_send(
  p_message_sid text,
  p_turn_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_sid text := btrim(coalesce(p_message_sid, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_reason text;
  v_count integer := 0;
BEGIN
  IF v_sid = '' OR p_turn_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_sending');
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.status IS DISTINCT FROM 'reply_ready'
     OR v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_sending');
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_job.clerk_user_id, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    UPDATE public.sms_inbound_coach_jobs
    SET status = 'cancelled',
        last_error = v_reason,
        next_retry_at = clock_timestamp() + interval '100 years',
        updated_at = clock_timestamp()
    WHERE message_sid = v_sid
      AND member_turn_token = p_turn_token
      AND status = 'reply_ready';
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'sms_consent_not_persisted';
    END IF;
    RETURN jsonb_build_object('ok', false, 'outcome', v_reason);
  END IF;

  UPDATE public.sms_inbound_coach_jobs
  SET status = 'sending',
      updated_at = clock_timestamp()
  WHERE message_sid = v_sid
    AND member_turn_token = p_turn_token
    AND status = 'reply_ready'
    AND member_turn_lease_until > clock_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'outcome', 'not_sending');
  END IF;
  RETURN jsonb_build_object('ok', true, 'outcome', 'sending');
END;
$$;

REVOKE ALL ON FUNCTION public.v2_begin_ordinary_inbound_send(text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_begin_ordinary_inbound_send(text, uuid)
  TO service_role;

-- Same transaction as the canonical accomplishment write.
-- Job lock, then identity, then the existing primitive takes the goal lock.
CREATE OR REPLACE FUNCTION public.v2_record_accomplishments_sms(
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
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_turn_message_sid, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_reason text;
BEGIN
  IF v_clerk = '' OR v_sid = '' THEN
    item_index := NULL;
    outcome := 'receipt_missing';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );
  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    item_index := NULL;
    outcome := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND OR btrim(coalesce(v_job.clerk_user_id, '')) IS DISTINCT FROM v_clerk THEN
    item_index := NULL;
    outcome := 'sms_consent';
    RETURN NEXT;
    RETURN;
  END IF;

  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    item_index := NULL;
    outcome := v_reason;
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_turn_token IS NULL
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    item_index := NULL;
    outcome := 'turn_lost';
    RETURN NEXT;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT *
  FROM public.v2_record_accomplishments(v_clerk, p_items, v_sid, p_turn_token);
END;
$$;

REVOKE ALL ON FUNCTION public.v2_record_accomplishments_sms(text, jsonb, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_record_accomplishments_sms(text, jsonb, text, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.v2_apply_sms_goal_operation(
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
  p_turn_token uuid DEFAULT NULL,
  p_cadence_kind text DEFAULT NULL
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
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_turn_message_sid, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_reason text;
BEGIN
  IF v_sid = '' THEN
    outcome := 'receipt_missing';
    operation := p_operation;
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('sms_account_deletion_member'), hashtext(v_clerk));
  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND OR btrim(coalesce(v_job.clerk_user_id, '')) IS DISTINCT FROM v_clerk THEN
    outcome := 'sms_consent';
    operation := p_operation;
    RETURN NEXT;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    outcome := v_reason;
    operation := p_operation;
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_turn_token IS NULL
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    outcome := 'turn_lost';
    operation := p_operation;
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT *
  FROM public.v2_apply_goal_operation(
    v_clerk, p_operation, p_request_id, p_commitment_id, p_behavior_statement, p_title,
    p_expected_updated_at, p_incoming_commitment_id, p_incoming_expected_updated_at,
    v_sid, p_turn_token, p_cadence_kind
  );
END;
$$;

REVOKE ALL ON FUNCTION public.v2_apply_sms_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_sms_goal_operation(
  text, text, text, uuid, text, text, timestamptz, uuid, timestamptz, text, uuid, text
) TO service_role;

CREATE OR REPLACE FUNCTION public.v2_refine_sms_goal(
  p_clerk_user_id text,
  p_commitment_id uuid,
  p_behavior_statement text,
  p_expected_updated_at timestamptz,
  p_request_id text,
  p_confirmation_message_sid text DEFAULT NULL,
  p_turn_message_sid text DEFAULT NULL,
  p_turn_token uuid DEFAULT NULL,
  p_title text DEFAULT NULL,
  p_cadence_kind text DEFAULT NULL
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
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_turn_message_sid, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_reason text;
BEGIN
  IF v_sid = '' THEN
    outcome := 'receipt_missing';
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('sms_account_deletion_member'), hashtext(v_clerk));
  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND OR btrim(coalesce(v_job.clerk_user_id, '')) IS DISTINCT FROM v_clerk THEN
    outcome := 'sms_consent';
    RETURN NEXT;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    outcome := v_reason;
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_turn_token IS NULL
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    outcome := 'turn_lost';
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT *
  FROM public.v2_refine_goal(
    v_clerk, p_commitment_id, p_behavior_statement, p_expected_updated_at, p_request_id,
    p_confirmation_message_sid, v_sid, p_turn_token, p_title, p_cadence_kind
  );
END;
$$;

REVOKE ALL ON FUNCTION public.v2_refine_sms_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_refine_sms_goal(
  text, uuid, text, timestamptz, text, text, text, uuid, text, text
) TO service_role;

CREATE OR REPLACE FUNCTION public.v2_apply_sms_goal_objective(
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
AS $$
DECLARE
  v_clerk text := btrim(coalesce(p_clerk_user_id, ''));
  v_sid text := btrim(coalesce(p_turn_message_sid, ''));
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_reason text;
BEGIN
  IF v_sid = '' THEN
    outcome := 'receipt_missing';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('sms_account_deletion_member'), hashtext(v_clerk));
  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  IF NOT FOUND OR btrim(coalesce(v_job.clerk_user_id, '')) IS DISTINCT FROM v_clerk THEN
    outcome := 'sms_consent';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  v_reason := public.v2_sms_instruction_eligible(v_clerk, v_job.from_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    outcome := v_reason;
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_turn_token IS NULL
     OR v_job.member_turn_token IS DISTINCT FROM p_turn_token
     OR v_job.member_turn_lease_until IS NULL
     OR v_job.member_turn_lease_until <= clock_timestamp() THEN
    outcome := 'turn_lost';
    current_updated_at := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT *
  FROM public.v2_apply_goal_objective(
    v_clerk, p_commitment_id, p_posture, p_objective_text, p_expected_updated_at, v_sid, p_turn_token
  );
END;
$$;

REVOKE ALL ON FUNCTION public.v2_apply_sms_goal_objective(text, uuid, text, text, timestamptz, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_apply_sms_goal_objective(text, uuid, text, text, timestamptz, text, uuid)
  TO service_role;

-- Schedule commits already lock the owned job before they write preferences.
-- This fence runs in that same statement, after the job lock, before the row
-- changes. A recovered schedule receipt returns before the preference write,
-- so it does not take this fence. Website writes that do not point at a
-- coach job are unchanged.
CREATE OR REPLACE FUNCTION public.v2_sms_schedule_consent_fence()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_phone text;
  v_reason text;
  v_sid text := nullif(btrim(coalesce(NEW.source_message_sid, '')), '');
BEGIN
  IF v_sid IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND v_sid IS NOT DISTINCT FROM nullif(btrim(coalesce(OLD.source_message_sid, '')), '') THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.sms_inbound_coach_jobs WHERE message_sid = v_sid
  ) THEN
    RETURN NEW;
  END IF;

  SELECT from_phone INTO v_phone
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = v_sid
  FOR UPDATE;
  v_reason := public.v2_sms_instruction_eligible(NEW.clerk_user_id, v_phone, v_sid);
  IF v_reason IS DISTINCT FROM 'ok' THEN
    RAISE EXCEPTION '%', v_reason USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS v2_user_sms_comms_preferences_consent_fence
  ON public.v2_user_sms_comms_preferences;
CREATE TRIGGER v2_user_sms_comms_preferences_consent_fence
  BEFORE INSERT OR UPDATE ON public.v2_user_sms_comms_preferences
  FOR EACH ROW
  EXECUTE FUNCTION public.v2_sms_schedule_consent_fence();

-- Receipt order inside the existing same-member claim. The advisory lock
-- stays before any job lock. An earlier ordinary job blocks this claim only
-- when that earlier job is claimable under the same status, retry, attempt,
-- and lease rules. Future retries, exhausted jobs, manual review, and
-- provider-uncertain rows do not block. MAX_ATTEMPTS is 25, matching the worker.
CREATE OR REPLACE FUNCTION public.v2_claim_inbound_member_turn(
  p_message_sid text,
  p_lease_seconds integer
)
RETURNS TABLE(outcome text, turn_token uuid, lease_until timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_job public.sms_inbound_coach_jobs%ROWTYPE;
  v_clerk text;
  v_token uuid;
  v_until timestamptz;
  v_lease integer := coalesce(p_lease_seconds, 240);
BEGIN
  IF v_lease < 30 OR v_lease > 600 OR coalesce(trim(p_message_sid), '') = '' THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT clerk_user_id INTO v_clerk
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid);

  IF NOT FOUND THEN
    outcome := 'missing';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtext('sms_account_deletion_member'),
    hashtext(v_clerk)
  );

  IF public.sms_account_deletion_member_blocked(v_clerk) THEN
    outcome := 'account_deletion_blocked';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('v2_inbound_member_turn'),
    hashtext(v_clerk)
  );

  SELECT * INTO v_job
  FROM public.sms_inbound_coach_jobs
  WHERE message_sid = trim(p_message_sid)
  FOR UPDATE;

  IF NOT FOUND THEN
    outcome := 'missing';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.sms_inbound_coach_jobs
  WHERE clerk_user_id = v_job.clerk_user_id
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM public.sms_inbound_coach_jobs AS other
    WHERE other.clerk_user_id = v_job.clerk_user_id
      AND other.message_sid <> v_job.message_sid
      AND other.sent_at IS NULL
      AND other.outbound_message_sid IS NULL
      AND other.status IN ('processing', 'generating_reply', 'reply_ready', 'sending')
      AND (
        (other.member_turn_lease_until IS NOT NULL AND other.member_turn_lease_until > now())
        OR (
          other.member_turn_lease_until IS NULL
          AND other.updated_at > now() - interval '15 minutes'
        )
      )
  ) THEN
    outcome := 'member_busy';
    RETURN NEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sms_inbound_coach_jobs AS earlier
    JOIN public.sms_inbound_messages AS mine
      ON mine.message_sid = v_job.message_sid
    JOIN public.sms_inbound_messages AS theirs
      ON theirs.message_sid = earlier.message_sid
    WHERE earlier.clerk_user_id = v_job.clerk_user_id
      AND earlier.message_sid <> v_job.message_sid
      AND earlier.sent_at IS NULL
      AND earlier.outbound_message_sid IS NULL
      AND coalesce(earlier.attempt_count, 0) < 25
      AND earlier.status NOT IN (
        'sending', 'provider_uncertain', 'sent', 'cancelled', 'needs_manual_review'
      )
      AND (
        (
          earlier.status IN ('pending', 'failed', 'reply_ready')
          AND coalesce(earlier.next_retry_at, '-infinity'::timestamptz) <= clock_timestamp()
        )
        OR (
          earlier.status IN ('processing', 'generating_reply')
          AND (
            earlier.member_turn_lease_until IS NULL
            OR earlier.member_turn_lease_until <= clock_timestamp()
          )
        )
      )
      AND (theirs.received_at, theirs.message_sid) < (mine.received_at, mine.message_sid)
  ) THEN
    outcome := 'earlier_eligible';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.sent_at IS NOT NULL
     OR v_job.outbound_message_sid IS NOT NULL
     OR v_job.status IN ('sending', 'provider_uncertain', 'sent') THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.status IN ('processing', 'generating_reply')
     AND v_job.member_turn_lease_until IS NOT NULL
     AND v_job.member_turn_lease_until > now() THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.status NOT IN ('pending', 'failed', 'reply_ready', 'processing', 'generating_reply') THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  v_token := pg_catalog.gen_random_uuid();
  v_until := now() + make_interval(secs => v_lease);

  UPDATE public.sms_inbound_coach_jobs
  SET status = 'processing',
      member_turn_token = v_token,
      member_turn_lease_until = v_until,
      updated_at = now()
  WHERE message_sid = v_job.message_sid
    AND status = v_job.status
    AND sent_at IS NULL
    AND outbound_message_sid IS NULL
    AND status NOT IN ('sending', 'provider_uncertain', 'sent');

  IF NOT FOUND THEN
    outcome := 'not_claimable';
    RETURN NEXT;
    RETURN;
  END IF;

  outcome := 'claimed';
  turn_token := v_token;
  lease_until := v_until;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.v2_claim_inbound_member_turn(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_claim_inbound_member_turn(text, integer)
  TO service_role;

-- Order by the authoritative receipt before the worker limit. This is not a
-- global FIFO across members. Jobs with no receipt sort after receipt-backed
-- jobs and do not jump ahead of an earlier receipt.
CREATE OR REPLACE FUNCTION public.v2_list_ordinary_inbound_claim_candidates(
  p_limit integer,
  p_max_attempts integer
)
RETURNS SETOF public.sms_inbound_coach_jobs
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT jobs.*
  FROM public.sms_inbound_coach_jobs AS jobs
  LEFT JOIN public.sms_inbound_messages AS receipts
    ON receipts.message_sid = jobs.message_sid
  WHERE jobs.sent_at IS NULL
    AND jobs.outbound_message_sid IS NULL
    AND coalesce(jobs.attempt_count, 0) < GREATEST(coalesce(p_max_attempts, 25), 1)
    AND jobs.status NOT IN (
      'sending', 'provider_uncertain', 'sent', 'cancelled', 'needs_manual_review'
    )
    AND (
      (
        jobs.status IN ('pending', 'failed', 'reply_ready')
        AND coalesce(jobs.next_retry_at, '-infinity'::timestamptz) <= clock_timestamp()
      )
      OR (
        jobs.status IN ('processing', 'generating_reply')
        AND (
          jobs.member_turn_lease_until IS NULL
          OR jobs.member_turn_lease_until <= clock_timestamp()
        )
      )
    )
  ORDER BY receipts.received_at ASC NULLS LAST, jobs.message_sid ASC
  LIMIT GREATEST(coalesce(p_limit, 1), 1);
$$;

REVOKE ALL ON FUNCTION public.v2_list_ordinary_inbound_claim_candidates(integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.v2_list_ordinary_inbound_claim_candidates(integer, integer)
  TO service_role;

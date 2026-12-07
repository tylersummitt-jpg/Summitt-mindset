CREATE OR REPLACE FUNCTION public.v2_apply_guided_commitment_replace_mutation(
  p_old_commitment_id uuid,
  p_clerk_user_id text,
  p_new_behavior_statement text,
  p_expected_old_updated_at timestamptz DEFAULT NULL,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE(
  result text,
  old_commitment_id uuid,
  new_commitment_id uuid
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public'
AS $function$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '0A000',
    MESSAGE = 'legacy_goal_activation_retired';
END;
$function$;

CREATE OR REPLACE FUNCTION public.v2_apply_sms_goal_change_with_season_mutation(
  p_old_commitment_id uuid,
  p_clerk_user_id text,
  p_new_behavior_statement text,
  p_season_mode text,
  p_expected_old_updated_at timestamptz DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE(
  result text,
  commitment_replace_applied boolean,
  old_commitment_id uuid,
  new_commitment_id uuid,
  season_transition_applied boolean,
  season_transition_action text,
  old_season_id uuid,
  new_season_id uuid,
  old_season_name text,
  new_season_name text,
  same_season_goal_snapshot_synced boolean,
  idempotent_replay boolean,
  warning_code text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public'
AS $function$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '0A000',
    MESSAGE = 'legacy_goal_activation_retired';
END;
$function$;

DROP INDEX public.uq_v2_commitment_one_active_per_user;

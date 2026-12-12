-- Package 2: an already-finalized scheduled occurrence keeps its historical body,
-- acceptance time, lifetime evidence, and objective-question binding.
-- This replaces only the function body. It does not edit an applied migration.
-- The signature, defaults, return shape, security, and existing grants stay as they are.

CREATE OR REPLACE FUNCTION public.tto_finalize_scheduled_daily_acceptance(
  p_event_id uuid,
  p_reservation_owner_id uuid,
  p_message_sid text,
  p_body text,
  p_clerk_user_id text DEFAULT NULL::text,
  p_lifetime_evidence jsonb DEFAULT NULL::jsonb
)
RETURNS TABLE(outcome text, reason text)
LANGUAGE plpgsql
SET search_path TO 'public'
AS $tto_finalize_sent_history$
DECLARE
  v_row public.sms_send_events%ROWTYPE;
  v_clerk text;
  v_evidence jsonb := '{}'::jsonb;
  v_goal text;
  v_stored_body text;
  v_machine_body text;
  v_generation_meta jsonb;
  v_generation_id uuid;
  v_generation_clerk text;
  v_generation_day text;
  v_generation_slot text;
  v_objective text;
BEGIN
  IF p_message_sid IS NULL OR btrim(p_message_sid) = '' THEN
    RETURN QUERY SELECT 'refused'::text, 'missing_sid'::text;
    RETURN;
  END IF;
  v_clerk := nullif(btrim(coalesce(p_clerk_user_id, '')), '');
  IF v_clerk IS NULL THEN
    SELECT clerk_user_id INTO v_clerk
    FROM public.sms_send_events
    WHERE id = p_event_id;
  END IF;
  IF v_clerk IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(
      hashtext('sms_account_deletion_member'),
      hashtext(v_clerk)
    );
    IF public.sms_account_deletion_member_blocked(v_clerk) THEN
      RETURN QUERY SELECT 'lost'::text, 'account_deletion'::text;
      RETURN;
    END IF;
  END IF;
  IF p_clerk_user_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext(p_clerk_user_id), hashtext('scheduled-daily-member'));
  END IF;
  SELECT * INTO v_row FROM public.sms_send_events WHERE id = p_event_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RETURN QUERY SELECT 'lost'::text, 'missing'::text;
    RETURN;
  END IF;
  IF v_row.metadata->>'reservation_owner_id' IS DISTINCT FROM p_reservation_owner_id::text THEN
    RETURN QUERY SELECT 'lost'::text, 'other_owner'::text;
    RETURN;
  END IF;
  IF coalesce(v_row.metadata->>'twilio_send_attempted', '') IS DISTINCT FROM 'true' THEN
    RETURN QUERY SELECT 'lost'::text, 'attempt_not_marked'::text;
    RETURN;
  END IF;
  IF v_row.message_sid IS NOT NULL AND v_row.message_sid IS DISTINCT FROM p_message_sid THEN
    RETURN QUERY SELECT 'blocked'::text, 'different_sid'::text;
    RETURN;
  END IF;

  -- The row lock is held and ownership and the provider SID already match.
  -- A completed occurrence is history. The same body may be retried.
  -- A different body is not recorded as a send.
  IF v_row.status = 'sent' THEN
    v_stored_body := btrim(coalesce(
      v_row.sms_body,
      CASE
        WHEN jsonb_typeof(v_row.metadata->'final_body_sent') = 'string' THEN v_row.metadata->>'final_body_sent'
        ELSE ''
      END,
      ''
    ));
    IF v_stored_body IS DISTINCT FROM btrim(coalesce(p_body, '')) THEN
      RETURN QUERY SELECT 'blocked'::text, 'body_conflict'::text;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'sent'::text, 'accepted'::text;
    RETURN;
  END IF;

  -- The reserved generation is the draft that produced this body.
  -- It counts only when it belongs to this member and this occurrence.
  -- A newer current draft is not evidence for an older accepted message.
  -- A matching body does not make a caller-supplied question binding authoritative.
  -- Missing generation evidence stays unknown. It is not recorded as no memory.
  IF p_lifetime_evidence IS NOT NULL AND jsonb_typeof(p_lifetime_evidence) = 'object' THEN
    p_lifetime_evidence := p_lifetime_evidence
      - 'lifetime_evidence_ids'
      - 'lifetime_evidence_association'
      - 'objective_inquiry_goal_id';
  END IF;
  BEGIN
    v_generation_id := nullif(btrim(coalesce(v_row.metadata->>'generation_id', '')), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_generation_id := NULL;
  END;
  IF v_generation_id IS NOT NULL AND v_clerk IS NOT NULL THEN
    SELECT g.machine_draft_body, g.generation_metadata, g.clerk_user_id, g.draft_for_day_key, g.send_slot
      INTO v_machine_body, v_generation_meta, v_generation_clerk, v_generation_day, v_generation_slot
    FROM public.sms_daily_draft_generations AS g
    WHERE g.id = v_generation_id;
    IF v_generation_clerk IS NOT DISTINCT FROM v_clerk
       AND v_generation_day IS NOT DISTINCT FROM v_row.day_key
       AND v_generation_slot IS NOT DISTINCT FROM v_row.send_slot
       AND v_machine_body IS NOT NULL
       AND btrim(v_machine_body) = btrim(coalesce(p_body, ''))
       AND v_generation_meta IS NOT NULL THEN
      IF jsonb_typeof(v_generation_meta->'lifetime_evidence_ids_used') = 'array' THEN
        p_lifetime_evidence := coalesce(p_lifetime_evidence, '{}'::jsonb) || jsonb_build_object(
          'lifetime_evidence_association',
          CASE
            WHEN jsonb_array_length(v_generation_meta->'lifetime_evidence_ids_used') = 0 THEN 'recorded_none'
            ELSE 'recorded_reference'
          END,
          'lifetime_evidence_ids',
          v_generation_meta->'lifetime_evidence_ids_used'
        );
      END IF;
      v_objective := nullif(btrim(coalesce(v_generation_meta->>'objective_inquiry_goal_id', '')), '');
      IF v_objective IS NOT NULL
         AND nullif(btrim(coalesce(v_generation_meta->>'objective_inquiry_body_sha256', '')), '') IS NOT NULL THEN
        p_lifetime_evidence := coalesce(p_lifetime_evidence, '{}'::jsonb) || jsonb_build_object(
          'objective_inquiry_goal_id',
          v_objective
        );
      END IF;
    END IF;
  END IF;

  IF p_lifetime_evidence IS NOT NULL AND jsonb_typeof(p_lifetime_evidence) = 'object' THEN
    IF p_lifetime_evidence ? 'lifetime_evidence_association' THEN
      v_evidence := v_evidence || jsonb_build_object(
        'lifetime_evidence_association',
        p_lifetime_evidence->'lifetime_evidence_association'
      );
    END IF;
    IF p_lifetime_evidence ? 'lifetime_evidence_ids'
       AND jsonb_typeof(p_lifetime_evidence->'lifetime_evidence_ids') = 'array' THEN
      v_evidence := v_evidence || jsonb_build_object(
        'lifetime_evidence_ids',
        p_lifetime_evidence->'lifetime_evidence_ids'
      );
    END IF;
  END IF;
  UPDATE public.sms_send_events
  SET status = 'sent',
      message_sid = p_message_sid,
      sms_body = p_body,
      metadata = v_row.metadata || v_evidence || jsonb_build_object(
        'twilio_send_attempted', true,
        'note', 'scheduled_daily_sent',
        'sent_at', to_jsonb(clock_timestamp()),
        'final_body_sent', p_body
      )
  WHERE id = p_event_id
    AND metadata->>'reservation_owner_id' = p_reservation_owner_id::text;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'lost'::text, 'not_finalized'::text;
    RETURN;
  END IF;
  IF v_clerk IS NOT NULL
     AND p_lifetime_evidence IS NOT NULL
     AND jsonb_typeof(p_lifetime_evidence) = 'object'
     AND p_lifetime_evidence ? 'objective_inquiry_goal_id' THEN
    v_goal := nullif(btrim(coalesce(p_lifetime_evidence->>'objective_inquiry_goal_id', '')), '');
    IF v_goal IS NOT NULL THEN
      BEGIN
        PERFORM public.v2_note_accepted_objective_question(v_clerk, v_goal::uuid);
      EXCEPTION WHEN invalid_text_representation OR check_violation THEN
        NULL;
      END;
    END IF;
  END IF;
  RETURN QUERY SELECT 'sent'::text, 'accepted'::text;
END;
$tto_finalize_sent_history$;

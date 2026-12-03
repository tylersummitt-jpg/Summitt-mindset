-- Stage 6: keep the accepted reactive coaching decision on the existing inbound job.
-- A retry must replay this decision. It must not ask OpenAI again and then
-- invent a different accomplishment id or a different goal operation.
-- This column is not a second job table and not a semantic duplicate engine.

ALTER TABLE public.sms_inbound_coach_jobs
  ADD COLUMN IF NOT EXISTS accepted_coaching_decision JSONB NULL;

COMMENT ON COLUMN public.sms_inbound_coach_jobs.accepted_coaching_decision IS
  'Accepted Sol goal-change result, relationship brief, and stable request ids for this MessageSid. Written before mutations. A technical retry reads it and does not replace it with a later interpretation.';

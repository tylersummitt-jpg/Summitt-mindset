-- Draft only. Do not apply from the app and do not run against production
-- until a human reviews it.
--
-- Concurrent index builds for the two approved detector sources.
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction.
-- Do not wrap this file in BEGIN/COMMIT.
-- Do not run this file through a migrator that opens a transaction.
-- The owner executes these statements separately when explicitly authorized.
--
-- These statements intentionally omit IF NOT EXISTS so a name collision fails.

CREATE INDEX CONCURRENTLY idx_v2_win_updated_at_id
  ON public.v2_win (updated_at, id);

CREATE INDEX CONCURRENTLY idx_v2_commitment_updated_at_id
  ON public.v2_commitment (updated_at, id);

/**
 * Review invalidation now happens inside public.sob_save_onboarding_identity
 * in the same transaction as a real identity-content change.
 * This module no longer clears acknowledgment on its own.
 */
export {};

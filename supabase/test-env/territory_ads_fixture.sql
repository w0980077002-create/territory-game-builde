-- TERRITORY ads test environment only. Never apply to production
-- (wmyrdpbwlkzsktnhookx) or to VIKING VS ROME (cemifozgxyhnbknsexzt).
-- Minimal synthetic schema for a clean isolated Supabase project. On a
-- project that already has these objects every statement is a no-op.
CREATE SCHEMA IF NOT EXISTS territory_private;
CREATE TABLE IF NOT EXISTS public.players(
  id uuid PRIMARY KEY, telegram_id bigint, banned boolean NOT NULL DEFAULT false);
ALTER TABLE public.players ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.players FROM anon, authenticated;

-- supabase/migrations/strategy_per_week.sql
-- Thématiques du jour demandées par semaine. Le thème d'une semaine déclenche l'agent pour cette semaine seulement.
-- Aucune donnée existante n'est modifiée : les lignes en place n'ont pas de demande en attente.
begin;

alter table public.weeks_themes
  add column if not exists strategy_requested_at timestamptz,
  add column if not exists strategy_done_at timestamptz;

commit;

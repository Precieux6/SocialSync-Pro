-- supabase/migrations/is_short_and_brief_manual.sql
-- 1. is_short : marque les shorts extraits d'une « Vidéo long format » (exclus de la rédaction et de la remise à neuf).
-- 2. brief_manual_at : horodatage d'un brief saisi à la main (jamais réécrit par l'IA).
-- SAUVEGARDER LA BASE AVANT EXÉCUTION.
begin;

alter table public.editorial_posts
  add column if not exists is_short boolean not null default false,
  add column if not exists brief_manual_at timestamptz;

-- Rétro-remplissage : une « Vidéo courte » dont la source est une « Vidéo long format » est un short
update public.editorial_posts s
   set is_short = true
  from public.editorial_posts src
 where s.source_post_id = src.id
   and src.format = 'Vidéo long format'
   and s.format = 'Vidéo courte';

-- Les shorts n'occupent pas les créneaux du modèle hebdomadaire
drop index if exists public.editorial_posts_slot_uniq;
create unique index editorial_posts_slot_uniq
  on public.editorial_posts (owner_id, post_date, platform, format, slot_index)
  where is_adhoc = false and is_short = false;

commit;

-- supabase/migrations/colonnes_redaction_gen.sql
-- Colonnes utilisées par la rédaction, les shorts et le suivi. Idempotent : relançable sans risque.
-- Prérequis : aucun. Sauvegarder la base avant exécution.
begin;

-- Journal de rédaction d'une légende (captionFromScript.js, route /ai/posts/:id/journal)
alter table public.editorial_posts
  add column if not exists gen_journal jsonb,
  add column if not exists gen_error text,
  add column if not exists gen_error_at timestamptz,
  add column if not exists gen_duration_ms integer,
  add column if not exists script_parts jsonb not null default '[]'::jsonb;

-- Sujet utilisé au moment de la rédaction : permet de détecter un contenu périmé
alter table public.editorial_posts
  add column if not exists ai_subject text,
  add column if not exists ai_generated_at timestamptz,
  add column if not exists reviewed_at timestamptz,
  add column if not exists manual_edited_at timestamptz,
  add column if not exists brief_manual_at timestamptz,
  add column if not exists source_post_id uuid,
  add column if not exists is_short boolean not null default false,
  add column if not exists is_adhoc boolean not null default false,
  add column if not exists slot_index smallint not null default 0,
  add column if not exists shorts_done_at timestamptz,
  add column if not exists publish_requested_at timestamptz,
  add column if not exists publish_attempts integer not null default 0,
  add column if not exists last_error text,
  add column if not exists external_id text,
  add column if not exists last_reminder_on date,
  add column if not exists reminders_sent integer not null default 0;

-- Prompt miniature (contentPlanner, make-shorts)
alter table public.editorial_posts
  add column if not exists thumbnail_prompt text not null default '',
  add column if not exists image_prompt text not null default '';

-- Thématiques du jour : source et plage de dates
alter table public.daily_themes
  add column if not exists source text not null default 'humaine',
  add column if not exists user_id uuid;

-- Semaines : stratégie et rédaction
alter table public.weeks_themes
  add column if not exists strategy_requested_at timestamptz,
  add column if not exists strategy_done_at timestamptz,
  add column if not exists gen_requested_at timestamptz,
  add column if not exists gen_done_at timestamptz,
  add column if not exists gen_cancel_requested_at timestamptz,
  add column if not exists gen_progress jsonb;

-- Réglages : plan de shorts, rédaction automatique, calendrier de référence
alter table public.owner_settings
  add column if not exists shorts_plan jsonb,
  add column if not exists auto_generate boolean not null default false,
  add column if not exists reference_calendar jsonb;

-- Call-to-action : position et état
alter table public.call_to_actions
  add column if not exists position integer not null default 0,
  add column if not exists enabled boolean not null default true,
  add column if not exists created_by uuid;

-- Contrainte d'unicité des créneaux (exclut hors plan et shorts)
drop index if exists public.editorial_posts_slot_uniq;
create unique index if not exists editorial_posts_slot_uniq
  on public.editorial_posts (owner_id, post_date, platform, format, slot_index)
  where is_adhoc = false and is_short = false;

commit;

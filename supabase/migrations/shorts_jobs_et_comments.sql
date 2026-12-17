-- supabase/migrations/shorts_jobs_et_comments.sql
-- Tables utilisées par la découpe en shorts, les commentaires et le suivi de progression.
-- Idempotent. Sauvegarder la base avant exécution.
begin;

create table if not exists public.shorts_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  post_id uuid not null,
  requested_by uuid,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'done', 'failed')),
  config jsonb,
  progress smallint not null default 0,
  step text,
  failed_step text,
  events jsonb not null default '[]'::jsonb,
  error text,
  result jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index if not exists shorts_jobs_owner_post_idx on public.shorts_jobs (owner_id, post_id);
create index if not exists shorts_jobs_status_idx on public.shorts_jobs (status);

create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  platform text not null check (platform in ('facebook', 'instagram', 'youtube', 'tiktok')),
  external_id text not null,
  post_external_id text,
  post_title text,
  author text,
  avatar text,
  text text,
  comment_at timestamptz,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  replied_at timestamptz,
  reply_text text,
  reply_external_id text,
  reply_error text,
  unique (owner_id, platform, external_id)
);

create table if not exists public.incident_reports (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  reporter_id uuid,
  reporter_name text,
  category text not null,
  message text not null,
  page text,
  status text not null default 'ouvert',
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

commit;

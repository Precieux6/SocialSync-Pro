-- supabase/migrations/progress_excludes_shorts.sql
-- La progression de rédaction ne compte pas les shorts (ils ne sont jamais rédigés par l'IA).
-- Prérequis : is_short_and_brief_manual.sql déjà appliqué.
begin;

create or replace function public.ai_week_progress(p_owner uuid, p_week date)
returns table(post_date date, total integer, ready integer, failed integer)
language sql
stable
as $$
  select
    ep.post_date,
    count(*)::int,
    count(*) filter (
      where ep.ai_generated_at is not null or length(trim(coalesce(ep.caption, ''))) > 0
    )::int,
    count(*) filter (
      where ep.gen_error is not null
        and ep.ai_generated_at is null
        and length(trim(coalesce(ep.caption, ''))) = 0
    )::int
  from editorial_posts ep
  where ep.owner_id = p_owner
    and ep.is_adhoc = false
    and ep.is_short = false
    and ep.platform = 'instagram'
    and ep.status <> 'publie'
    and ep.post_date between p_week and p_week + 6
  group by ep.post_date
  order by ep.post_date
$$;

commit;

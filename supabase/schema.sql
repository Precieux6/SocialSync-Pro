-- supabase/schema.sql
-- Référence de la sécurité de la base SocialSync Pro : fonctions, RLS, politiques, buckets.
-- Ce fichier couvre les éléments de sécurité. Les définitions complètes des tables
-- sont générées par : npx supabase db dump --schema public -f supabase/schema_full.sql
-- État de référence : après application des scripts A, B, C, D1 à D4 et E1/E2 (voir migrations/).

-- =========================================================================
-- FONCTIONS
-- =========================================================================

create or replace function public.my_role_in(p_owner uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when p_owner = auth.uid() then 'Propriétaire'
    else (select m.role from public.memberships m
           where m.user_id = auth.uid() and m.owner_id = p_owner and m.status = 'active')
  end
$$;

create or replace function public.has_space_access(p_owner uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.my_role_in(p_owner) is not null
$$;

create or replace function public.shares_space_with(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
      select 1 from public.memberships m
      where m.user_id = p_user and m.status = 'active'
        and public.has_space_access(m.owner_id))
  or exists (
      select 1 from public.memberships m
      where m.user_id = p_user and m.owner_id = auth.uid())
$$;

create or replace function public.get_space_ai_key(p_owner uuid)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare k text;
begin
  if coalesce(public.my_role_in(p_owner), '') not in ('Propriétaire', 'Éditeur', 'Community Manager') then
    raise exception 'Accès refusé à cet espace';
  end if;
  select claude_key_encrypted into k from public.owner_settings where owner_id = p_owner;
  return k;
end
$$;

create or replace function public.get_space_reference_calendar(p_owner uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.my_role_in(p_owner), '') not in ('Propriétaire', 'Éditeur', 'Community Manager') then
    raise exception 'Accès refusé à cet espace';
  end if;
  return (select reference_calendar from public.owner_settings where owner_id = p_owner);
end
$$;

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
    and ep.platform = 'instagram'
    and ep.status <> 'publie'
    and ep.post_date between p_week and p_week + 6
  group by ep.post_date
  order by ep.post_date
$$;

create or replace function public.accept_my_invitation()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  inv record;
  n int := 0;
  me_email text := lower(auth.jwt()->>'email');
begin
  if auth.uid() is null then raise exception 'Non connecté'; end if;

  for inv in
    select * from public.invitations
     where lower(email) = me_email and accepted_at is null and owner_id <> auth.uid()
     order by created_at
  loop
    insert into public.memberships (user_id, owner_id, role, status)
    values (auth.uid(), inv.owner_id, inv.role, 'active')
    on conflict (user_id, owner_id)
      do update set role = excluded.role, status = 'active';

    update public.invitations set accepted_at = now() where id = inv.id;
    n := n + 1;
  end loop;

  return n;
end
$$;

create or replace function public.owner_set_member_role(p_user uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_role not in ('Community Manager', 'Éditeur', 'Relecteur / Client') then
    raise exception 'Rôle invalide';
  end if;
  update public.memberships set role = p_role
   where user_id = p_user and owner_id = auth.uid();
  if not found then raise exception 'Membre introuvable dans votre espace'; end if;
end
$$;

create or replace function public.owner_remove_member(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.memberships set status = 'removed'
   where user_id = p_user and owner_id = auth.uid();
  if not found then raise exception 'Membre introuvable dans votre espace'; end if;
end
$$;

-- Version cible : n'écrit plus role, team_id, status (colonnes supprimées par E2)
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.team_member (id, email, name)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)))
  on conflict (id) do nothing;
  return new;
end
$$;

create or replace function public.replace_template_day(p_owner uuid, p_day smallint, p_slots jsonb)
returns setof weekly_template_slots
language plpgsql
set search_path = public
as $$
declare
  s jsonb;
  i int := 0;
begin
  if p_day < 0 or p_day > 6 then
    raise exception 'Jour invalide';
  end if;
  if jsonb_typeof(p_slots) <> 'array' or jsonb_array_length(p_slots) > 10 then
    raise exception 'Liste de créneaux invalide (10 maximum)';
  end if;

  delete from public.weekly_template_slots
   where owner_id = p_owner and day_index = p_day;

  for s in select * from jsonb_array_elements(p_slots) loop
    insert into public.weekly_template_slots (
      owner_id, day_index, position, format, publish_time, brief, image_prompt,
      thumbnail_prompt, caption_example, script_example, slides, note,
      created_by, updated_by
    ) values (
      p_owner,
      p_day,
      i::smallint,
      s->>'format',
      coalesce((s->>'publish_time')::time, time '18:00'),
      coalesce(s->>'brief', ''),
      coalesce(s->>'image_prompt', ''),
      coalesce(s->>'thumbnail_prompt', ''),
      coalesce(s->>'caption_example', ''),
      coalesce(s->>'script_example', ''),
      coalesce(s->'slides', '[]'::jsonb),
      coalesce(s->>'note', ''),
      auth.uid(),
      auth.uid()
    );
    i := i + 1;
  end loop;

  insert into public.weekly_template_state (owner_id, updated_by)
  values (p_owner, auth.uid())
  on conflict (owner_id) do update
    set updated_by = excluded.updated_by, updated_at = now();

  return query
    select * from public.weekly_template_slots
     where owner_id = p_owner and day_index = p_day
     order by position;
end
$$;

-- =========================================================================
-- ACTIVATION DE LA RLS
-- =========================================================================

alter table public.comments enable row level security;
alter table public.editorial_posts enable row level security;
alter table public.media_library enable row level security;
alter table public.team_media_cache enable row level security;
alter table public.weeks_themes enable row level security;
alter table public.daily_themes enable row level security;
alter table public.call_to_actions enable row level security;
alter table public.content_examples enable row level security;
alter table public.incident_reports enable row level security;
alter table public.invitations enable row level security;
alter table public.memberships enable row level security;
alter table public.owner_settings enable row level security;
alter table public.shorts_jobs enable row level security;
alter table public.social_stats enable row level security;
alter table public.team_member enable row level security;
alter table public.weekly_template_slots enable row level security;
alter table public.weekly_template_state enable row level security;

-- =========================================================================
-- POLITIQUES : TABLES
-- =========================================================================

-- call_to_actions
create policy cta_select on public.call_to_actions for select to public
  using (public.my_role_in(owner_id) is not null);
create policy cta_write on public.call_to_actions for all to public
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- comments (script B)
create policy comments_read on public.comments for select to authenticated
  using (public.has_space_access(owner_id));
create policy comments_write on public.comments for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- content_examples
create policy "ecriture exemples par role" on public.content_examples for insert to public
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));
create policy "lecture exemples par role" on public.content_examples for select to public
  using (public.my_role_in(owner_id) is not null);
create policy "suppression exemples par role" on public.content_examples for delete to public
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));
create policy "proprietaire ecrit ses exemples" on public.content_examples for all to public
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "proprietaire lit ses exemples" on public.content_examples for select to public
  using (owner_id = auth.uid());

-- daily_themes
create policy daily_themes_editors_write on public.daily_themes for all to public
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));
create policy daily_themes_space_read on public.daily_themes for select to public
  using (public.has_space_access(owner_id));

-- editorial_posts (script B)
create policy editorial_posts_read on public.editorial_posts for select to authenticated
  using (public.has_space_access(owner_id));
create policy editorial_posts_write on public.editorial_posts for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- incident_reports
create policy incident_reports_insert on public.incident_reports for insert to public
  with check (public.has_space_access(owner_id) and reporter_id = auth.uid());
create policy incident_reports_select on public.incident_reports for select to public
  using (public.my_role_in(owner_id) = 'Propriétaire');
create policy incident_reports_update on public.incident_reports for update to public
  using (public.my_role_in(owner_id) = 'Propriétaire')
  with check (public.my_role_in(owner_id) = 'Propriétaire');

-- invitations
create policy inv_owner_all on public.invitations for all to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- media_library (script B)
create policy media_library_read on public.media_library for select to authenticated
  using (public.has_space_access(owner_id));
create policy media_library_write on public.media_library for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- memberships
create policy ms_select on public.memberships for select to authenticated
  using (user_id = auth.uid() or owner_id = auth.uid());

-- owner_settings
create policy os_owner_all on public.owner_settings for all to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- shorts_jobs
create policy shorts_jobs_insert on public.shorts_jobs for insert to public
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager')
              and requested_by = auth.uid());
create policy shorts_jobs_select on public.shorts_jobs for select to public
  using (public.my_role_in(owner_id) is not null);

-- social_stats
create policy stats_read on public.social_stats for select to authenticated
  using (public.has_space_access(owner_id));

-- team_media_cache (script B)
create policy team_media_cache_read on public.team_media_cache for select to authenticated
  using (public.has_space_access(owner_id));
create policy team_media_cache_write on public.team_media_cache for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- team_member
create policy team_member_self_insert on public.team_member for insert to authenticated
  with check (id = auth.uid());
create policy team_member_self_update on public.team_member for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
create policy tm_update_own on public.team_member for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
create policy tm_select on public.team_member for select to authenticated
  using (
    id = auth.uid()
    or public.shares_space_with(id)
    or id in (select m.owner_id from public.memberships m
              where m.user_id = auth.uid() and m.status = 'active')
  );

-- weekly_template_slots
create policy template_read_members on public.weekly_template_slots for select to authenticated
  using (public.has_space_access(owner_id));
create policy template_write_editors on public.weekly_template_slots for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- weekly_template_state
create policy template_state_read on public.weekly_template_state for select to authenticated
  using (public.has_space_access(owner_id));
create policy template_state_write on public.weekly_template_state for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- weeks_themes (script B)
create policy weeks_themes_read on public.weeks_themes for select to authenticated
  using (public.has_space_access(owner_id));
create policy weeks_themes_write on public.weeks_themes for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- =========================================================================
-- POLITIQUES : STOCKAGE
-- =========================================================================

-- avatars : chaque utilisateur n'agit que dans son dossier
create policy avatar_select_own_folder on storage.objects for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatar_upload_own_folder on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatar_update_own_folder on storage.objects for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatar_delete_own_folder on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);

-- media : dossier = identifiant de l'espace (script D4). Bucket public (affichage et publication).
create policy "media: lecture par espace" on storage.objects for select to authenticated
  using (bucket_id = 'media' and public.has_space_access(((storage.foldername(name))[1])::uuid));
create policy "media: envoi par espace et rôle" on storage.objects for insert to authenticated
  with check (bucket_id = 'media'
    and public.my_role_in(((storage.foldername(name))[1])::uuid)
        in ('Propriétaire', 'Éditeur', 'Community Manager'));
create policy "media: mise à jour par rôle" on storage.objects for update to authenticated
  using (bucket_id = 'media'
    and public.my_role_in(((storage.foldername(name))[1])::uuid)
        in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (bucket_id = 'media'
    and public.my_role_in(((storage.foldername(name))[1])::uuid)
        in ('Propriétaire', 'Éditeur', 'Community Manager'));
create policy "media: suppression par rôle" on storage.objects for delete to authenticated
  using (bucket_id = 'media'
    and public.my_role_in(((storage.foldername(name))[1])::uuid)
        in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- videos : aucune politique directe. Les envois passent par /api/media/presign-upload (R2)
-- et le repli Supabase passe par le backend (service role).

-- =========================================================================
-- BUCKETS (état attendu)
-- =========================================================================
-- avatars            public = true,  5 Mo, png/jpeg/jpg/webp
-- media              public = true   (créé par D4)
-- videos             public = false  (D2)
-- editorial-calendars public = false (D3) ; vide, à supprimer après vérification

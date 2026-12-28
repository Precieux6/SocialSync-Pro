-- supabase/schema.sql
-- Référence de la sécurité de la base SocialSync Pro : fonctions, RLS, politiques, buckets.
-- Ce fichier ne couvre que la sécurité. La structure des tables est dans supabase/schema_full.sql,
-- à générer depuis la base réelle (voir ce fichier). Ce fichier suit l'état après les migrations :
-- ownership_transfer.sql, slot_index_and_team_fns.sql, transfer_merge_spaces.sql,
-- is_short_and_brief_manual.sql, colonnes_redaction_gen.sql.
-- À vérifier contre la base réelle avant toute réexécution (voir la requête de contrôle en fin de fichier).

-- =========================================================================
-- FONCTIONS
-- =========================================================================

-- Rôle effectif de l'utilisateur connecté dans un espace.
-- La ligne de memberships prime. Le rôle implicite du propriétaire ne s'applique que s'il n'existe
-- aucune ligne pour son propre espace (cas d'un ancien propriétaire après transfert).
create or replace function public.my_role_in(p_owner uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select m.role
       from public.memberships m
      where m.user_id = auth.uid()
        and m.owner_id = p_owner
        and m.status = 'active'
      limit 1),
    case
      when p_owner = auth.uid()
       and not exists (
         select 1 from public.memberships m
          where m.user_id = auth.uid() and m.owner_id = p_owner
       )
      then 'Propriétaire'
    end
  )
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

-- Progression de la rédaction par jour. Les shorts sont exclus (is_short = false) depuis
-- progress_excludes_shorts.sql. Le filtre sur platform reste 'instagram'.
create or replace function public.ai_week_progress(p_owner uuid, p_week date)
returns table(post_date date, total integer, ready integer, failed integer)
language sql
stable
security definer
set search_path = public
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
  from public.editorial_posts ep
  where ep.owner_id = p_owner
    and ep.is_adhoc = false
    and ep.is_short = false
    and ep.platform = 'instagram'
    and ep.status <> 'publie'
    and ep.post_date between p_week and p_week + 6
  group by ep.post_date
  order by ep.post_date
$$;

-- Acceptation des invitations de l'utilisateur connecté (appelée par l'application).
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

-- Changement de rôle d'un membre. Signature finale : (p_owner, p_user, p_role),
-- issue de slot_index_and_team_fns.sql. L'ancienne signature (p_user, p_role) est supprimée.
drop function if exists public.owner_set_member_role(uuid, text);
create or replace function public.owner_set_member_role(p_owner uuid, p_user uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.my_role_in(p_owner) is distinct from 'Propriétaire' then
    raise exception 'Accès refusé à cet espace';
  end if;
  if p_role not in ('Community Manager', 'Éditeur', 'Relecteur / Client') then
    raise exception 'Rôle invalide';
  end if;
  if p_user = p_owner then
    raise exception 'Le propriétaire ne peut pas être modifié ici';
  end if;
  update public.memberships set role = p_role
   where user_id = p_user and owner_id = p_owner;
  if not found then raise exception 'Membre introuvable dans votre espace'; end if;
end
$$;

-- Retrait d'un membre. Signature finale : (p_owner, p_user).
drop function if exists public.owner_remove_member(uuid);
create or replace function public.owner_remove_member(p_owner uuid, p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.my_role_in(p_owner) is distinct from 'Propriétaire' then
    raise exception 'Accès refusé à cet espace';
  end if;
  if p_user = p_owner then
    raise exception 'Le propriétaire ne peut pas être retiré de son espace';
  end if;
  update public.memberships set status = 'removed'
   where user_id = p_user and owner_id = p_owner;
  if not found then raise exception 'Membre introuvable dans votre espace'; end if;
end
$$;

-- Création du profil à l'inscription. Ne touche plus aux colonnes supprimées (role, team_id, status).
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

-- Remplacement des créneaux d'un jour du modèle hebdomadaire.
create or replace function public.replace_template_day(p_owner uuid, p_day smallint, p_slots jsonb)
returns setof public.weekly_template_slots
language plpgsql
security definer
set search_path = public
as $$
declare
  s jsonb;
  i int := 0;
begin
  if public.my_role_in(p_owner) is distinct from 'Propriétaire'
     and public.my_role_in(p_owner) not in ('Éditeur', 'Community Manager') then
    raise exception 'Accès refusé à cet espace';
  end if;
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

-- Transfert de propriété avec fusion (transfer_merge_spaces.sql). Signature finale : 3 arguments.
-- Les fonctions _reassign_space et la version à 4 arguments ont été supprimées.
drop function if exists public.transfer_space_ownership(uuid, uuid, text, boolean);
drop function if exists public._reassign_space(uuid, uuid, boolean);

-- Fusion interne : non exposée à l'API, appelée par transfer_space_ownership uniquement.
-- Le contenu est défini dans transfer_merge_spaces.sql ; il n'est pas recopié ici
-- pour éviter une divergence. Voir ce fichier pour le corps complet.
-- (La fonction est conservée en base ; seul le transfert est exposé.)
revoke all on function public._merge_space(uuid, uuid) from public, anon, authenticated;

create or replace function public.transfer_space_ownership(
  p_space uuid,
  p_new_owner uuid,
  p_old_role text default 'Éditeur'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  report jsonb;
begin
  if me is null then
    raise exception 'Non connecté';
  end if;
  if public.my_role_in(p_space) is distinct from 'Propriétaire' then
    raise exception 'Seul le propriétaire de l''espace peut le transférer';
  end if;
  if p_new_owner = me then
    raise exception 'Vous êtes déjà propriétaire de cet espace';
  end if;
  if p_old_role not in ('Éditeur', 'Community Manager', 'Relecteur / Client') then
    raise exception 'Rôle invalide pour l''ancien propriétaire';
  end if;
  if not exists (
    select 1 from public.memberships m
     where m.owner_id = p_space and m.user_id = p_new_owner and m.status = 'active'
  ) then
    raise exception 'Le nouveau propriétaire doit être membre actif de l''espace';
  end if;

  report := public._merge_space(p_space, p_new_owner);

  insert into public.memberships (user_id, owner_id, role, status)
  values (p_new_owner, p_new_owner, 'Propriétaire', 'active')
  on conflict (user_id, owner_id)
    do update set role = 'Propriétaire', status = 'active';

  insert into public.memberships (user_id, owner_id, role, status)
  values (me, p_new_owner, p_old_role, 'active')
  on conflict (user_id, owner_id)
    do update set role = excluded.role, status = 'active';

  return report || jsonb_build_object(
    'nouveau_proprietaire', p_new_owner,
    'ancien_proprietaire', me
  );
end
$$;

revoke all on function public.transfer_space_ownership(uuid, uuid, text) from public;
grant execute on function public.transfer_space_ownership(uuid, uuid, text) to authenticated;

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

-- Règle générale : lecture pour tout membre de l'espace, écriture pour les rôles d'édition.
-- Les rôles d'édition sont : Propriétaire, Éditeur, Community Manager.

-- call_to_actions
drop policy if exists cta_select on public.call_to_actions;
drop policy if exists cta_write on public.call_to_actions;
create policy cta_select on public.call_to_actions for select to authenticated
  using (public.has_space_access(owner_id));
create policy cta_write on public.call_to_actions for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- comments
drop policy if exists comments_read on public.comments;
drop policy if exists comments_write on public.comments;
create policy comments_read on public.comments for select to authenticated
  using (public.has_space_access(owner_id));
create policy comments_write on public.comments for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- content_examples
-- Les politiques « proprietaire … » basées sur owner_id = auth.uid() ont été supprimées par
-- ownership_transfer.sql : elles donnaient à l'ancien propriétaire un accès direct après transfert.
drop policy if exists "proprietaire ecrit ses exemples" on public.content_examples;
drop policy if exists "proprietaire lit ses exemples" on public.content_examples;
drop policy if exists "ecriture exemples par role" on public.content_examples;
drop policy if exists "lecture exemples par role" on public.content_examples;
drop policy if exists "suppression exemples par role" on public.content_examples;
create policy "lecture exemples par role" on public.content_examples for select to authenticated
  using (public.has_space_access(owner_id));
create policy "ecriture exemples par role" on public.content_examples for insert to authenticated
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));
create policy "suppression exemples par role" on public.content_examples for delete to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- daily_themes
drop policy if exists daily_themes_editors_write on public.daily_themes;
drop policy if exists daily_themes_space_read on public.daily_themes;
create policy daily_themes_space_read on public.daily_themes for select to authenticated
  using (public.has_space_access(owner_id));
create policy daily_themes_editors_write on public.daily_themes for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- editorial_posts
drop policy if exists editorial_posts_read on public.editorial_posts;
drop policy if exists editorial_posts_write on public.editorial_posts;
create policy editorial_posts_read on public.editorial_posts for select to authenticated
  using (public.has_space_access(owner_id));
create policy editorial_posts_write on public.editorial_posts for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- incident_reports
-- Lecture et traitement réservés au propriétaire de l'espace.
drop policy if exists incident_reports_insert on public.incident_reports;
drop policy if exists incident_reports_select on public.incident_reports;
drop policy if exists incident_reports_update on public.incident_reports;
create policy incident_reports_insert on public.incident_reports for insert to authenticated
  with check (public.has_space_access(owner_id) and reporter_id = auth.uid());
create policy incident_reports_select on public.incident_reports for select to authenticated
  using (public.my_role_in(owner_id) = 'Propriétaire');
create policy incident_reports_update on public.incident_reports for update to authenticated
  using (public.my_role_in(owner_id) = 'Propriétaire')
  with check (public.my_role_in(owner_id) = 'Propriétaire');

-- invitations
-- Remplace « owner_id = auth.uid() » (ancienne version) : après transfert, seul le propriétaire
-- actuel de l'espace peut gérer les invitations.
drop policy if exists inv_owner_all on public.invitations;
create policy inv_owner_all on public.invitations for all to authenticated
  using (public.my_role_in(owner_id) = 'Propriétaire')
  with check (public.my_role_in(owner_id) = 'Propriétaire');

-- media_library
drop policy if exists media_library_read on public.media_library;
drop policy if exists media_library_write on public.media_library;
create policy media_library_read on public.media_library for select to authenticated
  using (public.has_space_access(owner_id));
create policy media_library_write on public.media_library for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- memberships
-- Un utilisateur voit ses propres lignes, et le propriétaire voit celles de son espace.
drop policy if exists ms_select on public.memberships;
create policy ms_select on public.memberships for select to authenticated
  using (
    user_id = auth.uid()
    or owner_id = auth.uid()
    or public.my_role_in(owner_id) = 'Propriétaire'
  );

-- owner_settings
-- Remplace « owner_id = auth.uid() » : seul le propriétaire de l'espace actuel peut écrire.
-- Les rôles d'édition ne lisent pas owner_settings directement : ils passent par
-- get_space_ai_key et get_space_reference_calendar.
drop policy if exists os_owner_all on public.owner_settings;
create policy os_owner_all on public.owner_settings for all to authenticated
  using (public.my_role_in(owner_id) = 'Propriétaire')
  with check (public.my_role_in(owner_id) = 'Propriétaire');

-- shorts_jobs
drop policy if exists shorts_jobs_insert on public.shorts_jobs;
drop policy if exists shorts_jobs_select on public.shorts_jobs;
create policy shorts_jobs_select on public.shorts_jobs for select to authenticated
  using (public.my_role_in(owner_id) is not null);
create policy shorts_jobs_insert on public.shorts_jobs for insert to authenticated
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager')
              and requested_by = auth.uid());

-- social_stats
drop policy if exists stats_read on public.social_stats;
create policy stats_read on public.social_stats for select to authenticated
  using (public.has_space_access(owner_id));

-- team_media_cache
drop policy if exists team_media_cache_read on public.team_media_cache;
drop policy if exists team_media_cache_write on public.team_media_cache;
create policy team_media_cache_read on public.team_media_cache for select to authenticated
  using (public.has_space_access(owner_id));
create policy team_media_cache_write on public.team_media_cache for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- team_member
drop policy if exists team_member_self_insert on public.team_member;
drop policy if exists team_member_self_update on public.team_member;
drop policy if exists tm_update_own on public.team_member;
drop policy if exists tm_select on public.team_member;
create policy team_member_self_insert on public.team_member for insert to authenticated
  with check (id = auth.uid());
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
drop policy if exists template_read_members on public.weekly_template_slots;
drop policy if exists template_write_editors on public.weekly_template_slots;
create policy template_read_members on public.weekly_template_slots for select to authenticated
  using (public.has_space_access(owner_id));
create policy template_write_editors on public.weekly_template_slots for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- weekly_template_state
drop policy if exists template_state_read on public.weekly_template_state;
drop policy if exists template_state_write on public.weekly_template_state;
create policy template_state_read on public.weekly_template_state for select to authenticated
  using (public.has_space_access(owner_id));
create policy template_state_write on public.weekly_template_state for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- weeks_themes
drop policy if exists weeks_themes_read on public.weeks_themes;
drop policy if exists weeks_themes_write on public.weeks_themes;
create policy weeks_themes_read on public.weeks_themes for select to authenticated
  using (public.has_space_access(owner_id));
create policy weeks_themes_write on public.weeks_themes for all to authenticated
  using (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'))
  with check (public.my_role_in(owner_id) in ('Propriétaire', 'Éditeur', 'Community Manager'));

-- =========================================================================
-- POLITIQUES : STOCKAGE
-- =========================================================================

-- avatars : chaque utilisateur n'agit que dans son dossier
drop policy if exists avatar_select_own_folder on storage.objects;
drop policy if exists avatar_upload_own_folder on storage.objects;
drop policy if exists avatar_update_own_folder on storage.objects;
drop policy if exists avatar_delete_own_folder on storage.objects;
create policy avatar_select_own_folder on storage.objects for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatar_upload_own_folder on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatar_update_own_folder on storage.objects for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatar_delete_own_folder on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);

-- media : dossier = identifiant de l'espace. Bucket public (affichage et publication).
drop policy if exists "media: lecture par espace" on storage.objects;
drop policy if exists "media: envoi par espace et rôle" on storage.objects;
drop policy if exists "media: mise à jour par rôle" on storage.objects;
drop policy if exists "media: suppression par rôle" on storage.objects;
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

-- =========================================================================
-- CONTRÔLE APRÈS APPLICATION (à exécuter dans l'éditeur SQL, sans modifier de données)
-- =========================================================================
-- select tablename, policyname, cmd from pg_policies
--  where schemaname in ('public', 'storage') order by tablename, policyname;
-- select proname, pg_get_function_identity_arguments(oid) from pg_proc
--  where pronamespace = 'public'::regnamespace and proname like any (array[
--    'owner_set_member_role', 'owner_remove_member', 'transfer_space_ownership', '_merge_space', '_reassign_space']);

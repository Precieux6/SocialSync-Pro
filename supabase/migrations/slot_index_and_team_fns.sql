-- supabase/migrations/slot_index_and_team_fns.sql
-- 1. Plusieurs publications de même format, même réseau, même jour (slot_index).
-- 2. Suppression des index en double.
-- 3. Fonctions de gestion d'équipe qui acceptent l'espace explicite (nécessaire après transfert).
begin;

alter table public.editorial_posts
  add column if not exists slot_index smallint not null default 0;

-- Contrainte et index en double, dont la clé ne tient pas compte de slot_index
alter table public.editorial_posts
  drop constraint if exists editorial_posts_owner_id_post_date_format_platform_key;
drop index if exists public.editorial_posts_owner_id_post_date_format_platform_key;
drop index if exists public.editorial_posts_slot_uniq;

-- Index redondant avec editorial_posts_source_post_idx
drop index if exists public.editorial_posts_source_idx;

-- Unicité par créneau. Les publications hors plan (is_adhoc) ne sont pas concernées.
create unique index editorial_posts_slot_uniq
  on public.editorial_posts (owner_id, post_date, platform, format, slot_index)
  where is_adhoc = false;

-- Fonctions de gestion d'équipe : l'espace est passé explicitement et vérifié par my_role_in
drop function if exists public.owner_set_member_role(uuid, text);
drop function if exists public.owner_remove_member(uuid);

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

revoke all on function public.owner_set_member_role(uuid, uuid, text) from public;
grant execute on function public.owner_set_member_role(uuid, uuid, text) to authenticated;
revoke all on function public.owner_remove_member(uuid, uuid) from public;
grant execute on function public.owner_remove_member(uuid, uuid) to authenticated;

commit;

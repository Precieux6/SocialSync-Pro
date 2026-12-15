-- supabase/migrations/ownership_transfer.sql
-- Transfert de la propriété d'un espace à un membre actif.
-- Principe : l'identifiant de l'espace (owner_id) ne change pas. Le rôle « Propriétaire » est porté
-- par une ligne de memberships. Le propriétaire d'origine reçoit une ligne de membre.
-- À exécuter une seule fois. Vérifiez au préalable la contrainte CHECK éventuelle sur memberships.role
-- (elle doit accepter « Propriétaire ») et l'unicité (user_id, owner_id).

-- 1. Rôle effectif : la ligne de membership prime. Le rôle implicite du propriétaire
--    ne s'applique que s'il n'existe aucune ligne pour son propre espace.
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

-- 2. Transfert. Appelé par le propriétaire actuel de l'espace p_space.
create or replace function public.transfer_space_ownership(
  p_space uuid,
  p_new_owner uuid,
  p_old_role text default 'Éditeur'
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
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

  update public.memberships
     set role = 'Propriétaire'
   where owner_id = p_space and user_id = p_new_owner;

  insert into public.memberships (user_id, owner_id, role, status)
  values (me, p_space, p_old_role, 'active')
  on conflict (user_id, owner_id)
    do update set role = excluded.role, status = 'active';
end
$$;

revoke all on function public.transfer_space_ownership(uuid, uuid, text) from public;
grant execute on function public.transfer_space_ownership(uuid, uuid, text) to authenticated;

-- 3. Politiques qui reconnaissaient le propriétaire par « owner_id = auth.uid() ».
--    Après transfert, l'ancien propriétaire garderait sinon un accès direct à l'espace.
drop policy if exists inv_owner_all on public.invitations;
create policy inv_owner_all on public.invitations for all to authenticated
  using (public.my_role_in(owner_id) = 'Propriétaire')
  with check (public.my_role_in(owner_id) = 'Propriétaire');

drop policy if exists os_owner_all on public.owner_settings;
create policy os_owner_all on public.owner_settings for all to authenticated
  using (public.my_role_in(owner_id) = 'Propriétaire')
  with check (public.my_role_in(owner_id) = 'Propriétaire');

drop policy if exists "proprietaire ecrit ses exemples" on public.content_examples;
drop policy if exists "proprietaire lit ses exemples" on public.content_examples;

drop policy if exists ms_select on public.memberships;
create policy ms_select on public.memberships for select to authenticated
  using (
    user_id = auth.uid()
    or owner_id = auth.uid()
    or public.my_role_in(owner_id) = 'Propriétaire'
  );

-- supabase/migrations/fix_memberships_and_transfer.sql
-- 1. Rôle « Propriétaire » et statut « suspended » acceptés par memberships.
-- 2. Lignes « soi-même dans son propre espace » autorisées (propriétaire actuel, ancien propriétaire bloqué).
-- 3. transfer_space_ownership corrigé en conséquence.
-- Les contraintes sont élargies : aucune ligne existante ne peut devenir invalide.
-- SAUVEGARDER LA BASE AVANT EXÉCUTION.
begin;

alter table public.memberships drop constraint if exists memberships_role_check;
alter table public.memberships add constraint memberships_role_check
  check (role in ('Propriétaire', 'Community Manager', 'Éditeur', 'Relecteur / Client'));

alter table public.memberships drop constraint if exists memberships_status_check;
alter table public.memberships add constraint memberships_status_check
  check (status in ('active', 'suspended', 'removed'));

alter table public.memberships drop constraint if exists memberships_check;
alter table public.memberships add constraint memberships_check
  check (user_id <> owner_id or role = 'Propriétaire' or status = 'removed');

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

  -- Fusion : supprime aussi les lignes « soi-même » de A et B, recréées ci-dessous
  report := public._merge_space(p_space, p_new_owner);

  -- Nouveau propriétaire : propriétaire de son propre espace
  insert into public.memberships (user_id, owner_id, role, status)
  values (p_new_owner, p_new_owner, 'Propriétaire', 'active')
  on conflict (user_id, owner_id)
    do update set role = 'Propriétaire', status = 'active';

  -- Ancien propriétaire : membre de l'espace du nouveau propriétaire
  insert into public.memberships (user_id, owner_id, role, status)
  values (me, p_new_owner, p_old_role, 'active')
  on conflict (user_id, owner_id)
    do update set role = excluded.role, status = 'active';

  -- Ancien propriétaire : ligne « removed » sur son propre identifiant, pour ne plus obtenir
  -- le rôle implicite de propriétaire sur cet espace (désormais fusionné)
  insert into public.memberships (user_id, owner_id, role, status)
  values (me, me, 'Propriétaire', 'removed')
  on conflict (user_id, owner_id)
    do update set role = 'Propriétaire', status = 'removed';

  return report || jsonb_build_object(
    'nouveau_proprietaire', p_new_owner,
    'ancien_proprietaire', me
  );
end
$$;

revoke all on function public.transfer_space_ownership(uuid, uuid, text) from public;
grant execute on function public.transfer_space_ownership(uuid, uuid, text) to authenticated;

commit;

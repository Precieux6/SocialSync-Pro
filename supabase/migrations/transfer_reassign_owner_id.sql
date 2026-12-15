-- supabase/migrations/transfer_reassign_owner_id.sql
-- Transfert de propriété avec réattribution de owner_id.
-- Après transfert, l'espace porte l'identifiant du nouveau propriétaire (B).
-- Prérequis : ownership_transfer.sql et slot_index_and_team_fns.sql déjà appliqués.
-- SAUVEGARDER LA BASE AVANT EXÉCUTION : cette migration réattribue des lignes sans retour arrière.
begin;

-- 0. L'ancienne signature (3 arguments) est supprimée : deux surcharges feraient échouer l'appel RPC.
drop function if exists public.transfer_space_ownership(uuid, uuid, text);

-- 1. Réattribution interne. Non exposée à l'API : appelée uniquement par les fonctions SECURITY DEFINER.
create or replace function public._reassign_space(p_from uuid, p_to uuid, p_clear_credentials boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  t text;
  n bigint;
  tables constant text[] := array[
    'editorial_posts',
    'owner_settings',
    'weeks_themes',
    'daily_themes',
    'call_to_actions',
    'content_examples',
    'media_library',
    'team_media_cache',
    'shorts_jobs',
    'social_stats',
    'comments',
    'weekly_template_slots',
    'weekly_template_state',
    'invitations',
    'incident_reports',
    'memberships'
  ];
begin
  if p_from is null or p_to is null or p_from = p_to then
    raise exception 'Espaces source et destination invalides';
  end if;

  -- Verrous consultatifs : évitent deux transferts ou écritures concurrents sur ces espaces
  perform pg_advisory_xact_lock(hashtext('space:' || p_from::text));
  perform pg_advisory_xact_lock(hashtext('space:' || p_to::text));

  -- 1. L'espace de destination doit être vide
  foreach t in array tables loop
    if t = 'memberships' then
      execute format('select count(*) from public.memberships where owner_id = $1 and user_id <> $1')
        into n using p_to;
    else
      execute format('select count(*) from public.%I where owner_id = $1', t)
        into n using p_to;
    end if;
    if n > 0 then
      raise exception 'Espace de destination non vide (% : % ligne(s)) : transfert impossible', t, n;
    end if;
  end loop;

  -- 2. Aucun travail en cours ou programmé sur l'espace source
  select count(*) into n
    from public.shorts_jobs
   where owner_id = p_from and status in ('queued', 'running');
  if n > 0 then
    raise exception 'Une découpe de shorts est en cours (% job(s)) : attendez sa fin avant le transfert', n;
  end if;

  select count(*) into n
    from public.editorial_posts
   where owner_id = p_from and status in ('programme', 'en_cours');
  if n > 0 then
    raise exception 'Des publications sont programmées ou en cours (% ligne(s)) : annulez la programmation avant le transfert', n;
  end if;

  -- 3. La ligne d'appartenance du nouveau propriétaire à son propre espace est recréée après réattribution
  delete from public.memberships where owner_id = p_to and user_id = p_to;

  -- 4. Réattribution de toutes les tables de l'espace
  foreach t in array tables loop
    execute format('update public.%I set owner_id = $1 where owner_id = $2', t)
      using p_to, p_from;
  end loop;

  -- 5. Credentials personnels de l'ancien propriétaire (si demandé)
  if p_clear_credentials then
    update public.owner_settings
       set social_accounts_encrypted = null,
           claude_key_encrypted = null,
           auto_generate = false,
           updated_at = now()
     where owner_id = p_to;
  end if;
end
$$;

revoke all on function public._reassign_space(uuid, uuid, boolean) from public, anon, authenticated;

-- 2. Transfert exposé à l'API (appelé par team.js : p_space, p_new_owner, p_old_role)
create or replace function public.transfer_space_ownership(
  p_space uuid,
  p_new_owner uuid,
  p_old_role text default 'Éditeur',
  p_clear_credentials boolean default true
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

  -- Réattribution : l'espace devient celui de p_new_owner
  perform public._reassign_space(p_space, p_new_owner, p_clear_credentials);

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
end
$$;

revoke all on function public.transfer_space_ownership(uuid, uuid, text, boolean) from public;
grant execute on function public.transfer_space_ownership(uuid, uuid, text, boolean) to authenticated;

-- 3. Réparation des transferts déjà effectués avec l'ancienne version (espace gardé sous l'identifiant de A).
--    Les credentials sont conservés. Un espace qui ne peut pas être réattribué est signalé, pas forcé.
do $$
declare
  r record;
begin
  for r in
    select m.owner_id as old_space, m.user_id as new_owner
      from public.memberships m
     where m.role = 'Propriétaire'
       and m.status = 'active'
       and m.user_id <> m.owner_id
  loop
    begin
      perform public._reassign_space(r.old_space, r.new_owner, false);

      insert into public.memberships (user_id, owner_id, role, status)
      values (r.new_owner, r.new_owner, 'Propriétaire', 'active')
      on conflict (user_id, owner_id)
        do update set role = 'Propriétaire', status = 'active';

      insert into public.memberships (user_id, owner_id, role, status)
      values (r.old_space, r.new_owner, 'Éditeur', 'active')
      on conflict (user_id, owner_id) do nothing;

      raise notice 'Espace % réattribué à %', r.old_space, r.new_owner;
    exception when others then
      raise notice 'Espace % non réattribué : %', r.old_space, sqlerrm;
    end;
  end loop;
end
$$;

commit;

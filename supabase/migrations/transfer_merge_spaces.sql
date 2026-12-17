-- supabase/migrations/transfer_merge_spaces.sql
-- Transfert de propriété avec FUSION : les données de l'ancien propriétaire (A) sont rattachées
-- à l'espace du nouveau propriétaire (B), qui conserve ses propres données.
-- Prérequis : transfer_reassign_owner_id.sql et progress_excludes_shorts.sql déjà appliqués.
-- Ne pas réexécuter transfer_reassign_owner_id.sql après cette migration (il recréerait _reassign_space).
-- SAUVEGARDER LA BASE ET TESTER SUR UN ENVIRONNEMENT DE TEST AVANT EXÉCUTION.
begin;

drop function if exists public.transfer_space_ownership(uuid, uuid, text, boolean);
drop function if exists public._reassign_space(uuid, uuid, boolean);

-- Fusion interne. Non exposée à l'API : appelée uniquement par transfer_space_ownership.
create or replace function public._merge_space(p_from uuid, p_to uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n bigint;
  shifted int := 0;
  protected_count int := 0;
  new_slot int;
  r record;
  report jsonb := '{}'::jsonb;
begin
  if p_from is null or p_to is null or p_from = p_to then
    raise exception 'Espaces source et destination invalides';
  end if;

  -- Verrous dans un ordre fixe : deux transferts concurrents ne peuvent pas se bloquer mutuellement
  perform pg_advisory_xact_lock(hashtext('space:' || least(p_from, p_to)::text));
  perform pg_advisory_xact_lock(hashtext('space:' || greatest(p_from, p_to)::text));

  select count(*) into n from public.shorts_jobs
   where owner_id in (p_from, p_to) and status in ('queued', 'running');
  if n > 0 then
    raise exception 'Une découpe de shorts est en cours (% job(s)) : attendez sa fin avant le transfert', n;
  end if;

  select count(*) into n from public.editorial_posts
   where owner_id in (p_from, p_to) and status in ('programme', 'en_cours');
  if n > 0 then
    raise exception 'Des publications sont programmées ou en cours (% ligne(s)) : annulez la programmation avant le transfert', n;
  end if;

  -- 1. Appartenances. Les lignes à soi-même et entre les deux espaces sont recréées par transfer_space_ownership.
  delete from public.memberships
   where user_id in (p_from, p_to) and owner_id in (p_from, p_to);

  -- Un membre présent dans les deux équipes garde la ligne de l'espace destinataire
  delete from public.memberships a
   using public.memberships b
   where a.owner_id = p_from and b.owner_id = p_to and a.user_id = b.user_id;
  get diagnostics n = row_count;
  report := report || jsonb_build_object('membres_doublons_ignores', n);

  update public.memberships set owner_id = p_to where owner_id = p_from;
  get diagnostics n = row_count;
  report := report || jsonb_build_object('membres_rattaches', n);

  -- 2. Réglages. Les identifiants réseau et les clés IA de A ne sont jamais repris.
  if exists (select 1 from public.owner_settings where owner_id = p_to) then
    update public.owner_settings b
       set reference_calendar = coalesce(b.reference_calendar, a.reference_calendar),
           shorts_plan = coalesce(b.shorts_plan, a.shorts_plan),
           updated_at = now()
      from public.owner_settings a
     where a.owner_id = p_from and b.owner_id = p_to;
    delete from public.owner_settings where owner_id = p_from;
    report := report || jsonb_build_object('reglages', 'fusionnés : le destinataire garde ses valeurs');
  else
    update public.owner_settings
       set owner_id = p_to,
           social_accounts_encrypted = null,
           claude_key_encrypted = null,
           auto_generate = false,
           updated_at = now()
     where owner_id = p_from;
    report := report || jsonb_build_object('reglages', 'rattachés, identifiants réseau et clé IA retirés');
  end if;

  -- 3. Semaines et thématiques : la ligne du destinataire gagne en cas de doublon
  delete from public.weeks_themes a
   using public.weeks_themes b
   where a.owner_id = p_from and b.owner_id = p_to and a.week_start = b.week_start;
  get diagnostics n = row_count;
  report := report || jsonb_build_object('semaines_doublons_ignorees', n);
  update public.weeks_themes set owner_id = p_to where owner_id = p_from;

  delete from public.daily_themes a
   using public.daily_themes b
   where a.owner_id = p_from and b.owner_id = p_to and a.post_date = b.post_date;
  get diagnostics n = row_count;
  report := report || jsonb_build_object('thematiques_doublons_ignorees', n);
  update public.daily_themes set owner_id = p_to where owner_id = p_from;

  -- 4. Modèle hebdomadaire : garde celui du destinataire s'il en a un, sinon reprend celui de A
  if exists (select 1 from public.weekly_template_state where owner_id = p_to)
     or exists (select 1 from public.weekly_template_slots where owner_id = p_to) then
    delete from public.weekly_template_slots where owner_id = p_from;
    delete from public.weekly_template_state where owner_id = p_from;
    report := report || jsonb_build_object('modele_hebdomadaire', 'garde celui du destinataire');
  else
    update public.weekly_template_slots set owner_id = p_to where owner_id = p_from;
    update public.weekly_template_state set owner_id = p_to where owner_id = p_from;
    report := report || jsonb_build_object('modele_hebdomadaire', 'repris de l''espace source');
  end if;

  -- 5. Statistiques, commentaires, invitations : doublons ignorés côté source
  delete from public.social_stats a
   using public.social_stats b
   where a.owner_id = p_from and b.owner_id = p_to
     and a.platform = b.platform and a.period_start = b.period_start;
  get diagnostics n = row_count;
  report := report || jsonb_build_object('statistiques_doublons_ignorees', n);
  update public.social_stats set owner_id = p_to where owner_id = p_from;

  delete from public.comments a
   using public.comments b
   where a.owner_id = p_from and b.owner_id = p_to
     and a.platform = b.platform and a.external_id = b.external_id;
  get diagnostics n = row_count;
  report := report || jsonb_build_object('commentaires_doublons_ignorees', n);
  update public.comments set owner_id = p_to where owner_id = p_from;

  delete from public.invitations a
   using public.invitations b
   where a.owner_id = p_from and b.owner_id = p_to and lower(a.email) = lower(b.email);
  get diagnostics n = row_count;
  report := report || jsonb_build_object('invitations_doublons_ignorees', n);
  update public.invitations set owner_id = p_to where owner_id = p_from;

  -- 6. Publications. Un créneau déjà pris reçoit le prochain créneau libre du destinataire.
  -- Un contenu rédigé de A est protégé contre la réconciliation automatique du modèle.
  for r in
    select id, post_date, platform, format, slot_index, caption, script, brief, is_adhoc, is_short
      from public.editorial_posts
     where owner_id = p_from
     order by post_date, platform, format, slot_index
  loop
    if r.is_adhoc or r.is_short then
      update public.editorial_posts set owner_id = p_to where id = r.id;
    elsif exists (
      select 1 from public.editorial_posts b
       where b.owner_id = p_to and b.is_adhoc = false and b.is_short = false
         and b.post_date = r.post_date and b.platform = r.platform
         and b.format = r.format and b.slot_index = r.slot_index
    ) then
      select coalesce(max(b.slot_index), -1) + 1 into new_slot
        from public.editorial_posts b
       where b.owner_id = p_to and b.post_date = r.post_date
         and b.platform = r.platform and b.format = r.format;
      update public.editorial_posts set owner_id = p_to, slot_index = new_slot where id = r.id;
      shifted := shifted + 1;
    else
      update public.editorial_posts set owner_id = p_to where id = r.id;
    end if;

    if not (r.is_adhoc or r.is_short) then
      update public.editorial_posts
         set manual_edited_at = coalesce(manual_edited_at, now())
       where id = r.id
         and manual_edited_at is null
         and (
           length(btrim(coalesce(caption, ''))) > 0
           or length(btrim(coalesce(script, ''))) > 0
           or length(btrim(coalesce(brief, ''))) > 0
         );
      get diagnostics n = row_count;
      protected_count := protected_count + n;
    end if;
  end loop;
  report := report || jsonb_build_object(
    'publications_decalees', shifted,
    'publications_protegees', protected_count
  );

  -- 7. Autres données de l'espace. Les call-to-action de A sont placés après ceux de B.
  update public.call_to_actions
     set position = position + (
           select coalesce(max(c.position), -1) + 1
             from public.call_to_actions c
            where c.owner_id = p_to
         ),
         owner_id = p_to
   where owner_id = p_from;

  update public.content_examples set owner_id = p_to where owner_id = p_from;
  update public.media_library set owner_id = p_to where owner_id = p_from;
  update public.team_media_cache set owner_id = p_to where owner_id = p_from;
  update public.shorts_jobs set owner_id = p_to where owner_id = p_from;
  update public.incident_reports set owner_id = p_to where owner_id = p_from;

  report := report || jsonb_build_object('espace_source', p_from);
  return report;
end
$$;

revoke all on function public._merge_space(uuid, uuid) from public, anon, authenticated;

-- Transfert exposé à l'API (appelé par routes/team.js : p_space, p_new_owner, p_old_role).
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

  -- Nouveau propriétaire : propriétaire de son propre espace (désormais fusionné)
  insert into public.memberships (user_id, owner_id, role, status)
  values (p_new_owner, p_new_owner, 'Propriétaire', 'active')
  on conflict (user_id, owner_id)
    do update set role = 'Propriétaire', status = 'active';

  -- Ancien propriétaire : membre de l'espace du nouveau propriétaire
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

commit;

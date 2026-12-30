


SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;


CREATE SCHEMA IF NOT EXISTS "public";


ALTER SCHEMA "public" OWNER TO "pg_database_owner";


COMMENT ON SCHEMA "public" IS 'standard public schema';



CREATE OR REPLACE FUNCTION "public"."_merge_space"("p_from" "uuid", "p_to" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."_merge_space"("p_from" "uuid", "p_to" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."accept_my_invitation"() RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."accept_my_invitation"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."ai_week_progress"("p_owner" "uuid", "p_week" "date") RETURNS TABLE("post_date" "date", "total" integer, "ready" integer, "failed" integer)
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."ai_week_progress"("p_owner" "uuid", "p_week" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."get_space_ai_key"("p_owner" "uuid") RETURNS "text"
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare k text;
begin
  if coalesce(public.my_role_in(p_owner), '') not in ('Propriétaire', 'Éditeur', 'Community Manager') then
    raise exception 'Accès refusé à cet espace';
  end if;
  select claude_key_encrypted into k from public.owner_settings where owner_id = p_owner;
  return k;
end
$$;


ALTER FUNCTION "public"."get_space_ai_key"("p_owner" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."get_space_reference_calendar"("p_owner" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  if coalesce(public.my_role_in(p_owner), '') not in ('Propriétaire', 'Éditeur', 'Community Manager') then
    raise exception 'Accès refusé à cet espace';
  end if;
  return (select reference_calendar from public.owner_settings where owner_id = p_owner);
end
$$;


ALTER FUNCTION "public"."get_space_reference_calendar"("p_owner" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."handle_new_user"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  insert into public.team_member (id, email, name)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)))
  on conflict (id) do nothing;
  return new;
end
$$;


ALTER FUNCTION "public"."handle_new_user"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."has_space_access"("p_owner" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  select public.my_role_in(p_owner) is not null
$$;


ALTER FUNCTION "public"."has_space_access"("p_owner" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."my_role_in"("p_owner" "uuid") RETURNS "text"
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."my_role_in"("p_owner" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."owner_remove_member"("p_owner" "uuid", "p_user" "uuid") RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."owner_remove_member"("p_owner" "uuid", "p_user" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."owner_set_member_role"("p_owner" "uuid", "p_user" "uuid", "p_role" "text") RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."owner_set_member_role"("p_owner" "uuid", "p_user" "uuid", "p_role" "text") OWNER TO "postgres";

SET default_tablespace = '';

SET default_table_access_method = "heap";


CREATE TABLE IF NOT EXISTS "public"."weekly_template_slots" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "day_index" smallint NOT NULL,
    "position" smallint DEFAULT 0 NOT NULL,
    "format" "text" NOT NULL,
    "publish_time" time without time zone DEFAULT '18:00:00'::time without time zone NOT NULL,
    "brief" "text" DEFAULT ''::"text" NOT NULL,
    "image_prompt" "text" DEFAULT ''::"text" NOT NULL,
    "thumbnail_prompt" "text" DEFAULT ''::"text" NOT NULL,
    "caption_example" "text" DEFAULT ''::"text" NOT NULL,
    "script_example" "text" DEFAULT ''::"text" NOT NULL,
    "slides" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "note" "text" DEFAULT ''::"text" NOT NULL,
    "created_by" "uuid",
    "updated_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "weekly_template_slots_day_index_check" CHECK ((("day_index" >= 0) AND ("day_index" <= 6))),
    CONSTRAINT "weekly_template_slots_format_check" CHECK (("format" = ANY (ARRAY['Photo'::"text", 'Carrousel'::"text", 'Vidéo courte'::"text", 'Vidéo long format'::"text", 'Séance YouTube'::"text", 'Story'::"text", 'Question'::"text", 'Live'::"text"]))),
    CONSTRAINT "weekly_template_slots_position_check" CHECK ((("position" >= 0) AND ("position" <= 9)))
);


ALTER TABLE "public"."weekly_template_slots" OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."replace_template_day"("p_owner" "uuid", "p_day" smallint, "p_slots" "jsonb") RETURNS SETOF "public"."weekly_template_slots"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."replace_template_day"("p_owner" "uuid", "p_day" smallint, "p_slots" "jsonb") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."shares_space_with"("p_user" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  select exists (
      select 1 from public.memberships m
      where m.user_id = p_user and m.status = 'active'
        and public.has_space_access(m.owner_id))
  or exists (
      select 1 from public.memberships m
      where m.user_id = p_user and m.owner_id = auth.uid())
$$;


ALTER FUNCTION "public"."shares_space_with"("p_user" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."transfer_space_ownership"("p_space" "uuid", "p_new_owner" "uuid", "p_old_role" "text" DEFAULT 'Éditeur'::"text") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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


ALTER FUNCTION "public"."transfer_space_ownership"("p_space" "uuid", "p_new_owner" "uuid", "p_old_role" "text") OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."_bak_calendar_themes" (
    "id" "uuid",
    "owner_id" "uuid",
    "week_num" integer,
    "title" "text",
    "updated_at" timestamp with time zone
);


ALTER TABLE "public"."_bak_calendar_themes" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."_bak_posts" (
    "id" "uuid",
    "owner_id" "uuid",
    "post_date" "date",
    "week_num" integer,
    "format" "text",
    "status" "text",
    "title" "text",
    "caption" "text",
    "media_url" "text",
    "brief" "text",
    "is_adhoc" boolean,
    "scheduled_at" timestamp with time zone,
    "published_at" timestamp with time zone,
    "created_at" timestamp with time zone,
    "updated_at" timestamp with time zone
);


ALTER TABLE "public"."_bak_posts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."_bak_team_member_cols" (
    "id" "uuid",
    "role" "text",
    "team_id" "uuid",
    "status" "text"
);


ALTER TABLE "public"."_bak_team_member_cols" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."calendar_themes" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "week_num" integer NOT NULL,
    "title" "text" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL
);


ALTER TABLE "public"."calendar_themes" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."call_to_actions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "text" "text" NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_by" "uuid",
    CONSTRAINT "call_to_actions_text_check" CHECK ((("char_length"("text") >= 1) AND ("char_length"("text") <= 1000)))
);


ALTER TABLE "public"."call_to_actions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."comments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "content" "text" NOT NULL,
    "target_id" "text",
    "created_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL,
    "owner_id" "uuid",
    "reply_text" "text",
    "reply_external_id" "text",
    "reply_error" "text",
    "replied_at" timestamp with time zone,
    "platform" "text",
    "external_id" "text",
    "post_external_id" "text",
    "post_title" "text",
    "author" "text",
    "avatar" "text",
    "text" "text",
    "comment_at" timestamp with time zone,
    "synced_at" timestamp with time zone
);


ALTER TABLE "public"."comments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."content_examples" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "format" "text" NOT NULL,
    "title" "text",
    "caption" "text",
    "image_prompt" "text",
    "script" "text",
    "note" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "slides" "jsonb" DEFAULT '[]'::"jsonb",
    "kind" "text" DEFAULT 'exemple'::"text" NOT NULL,
    "day_index" smallint,
    "created_by" "uuid"
);


ALTER TABLE "public"."content_examples" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."daily_themes" (
    "owner_id" "uuid" NOT NULL,
    "post_date" "date" NOT NULL,
    "user_id" "uuid",
    "title" "text" NOT NULL,
    "source" "text" DEFAULT 'humaine'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "daily_themes_source_check" CHECK (("source" = ANY (ARRAY['humaine'::"text", 'agent'::"text"]))),
    CONSTRAINT "daily_themes_title_check" CHECK ((("char_length"("title") >= 1) AND ("char_length"("title") <= 200)))
);


ALTER TABLE "public"."daily_themes" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."editorial_posts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "post_date" "date" NOT NULL,
    "week_num" integer NOT NULL,
    "day_index" integer NOT NULL,
    "format" "text" NOT NULL,
    "platform" "text" DEFAULT 'instagram'::"text" NOT NULL,
    "brief" "text" DEFAULT ''::"text" NOT NULL,
    "caption" "text" DEFAULT ''::"text" NOT NULL,
    "image_prompt" "text" DEFAULT ''::"text" NOT NULL,
    "tags" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "first_comment" "text" DEFAULT ''::"text" NOT NULL,
    "status" "text" DEFAULT 'brouillon'::"text" NOT NULL,
    "scheduled_at" timestamp with time zone,
    "published_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "is_adhoc" boolean DEFAULT false NOT NULL,
    "publish_attempts" integer DEFAULT 0 NOT NULL,
    "last_error" "text",
    "ai_generated_at" timestamp with time zone,
    "reviewed_at" timestamp with time zone,
    "script" "text",
    "slides" "jsonb" DEFAULT '[]'::"jsonb",
    "thumbnail_prompt" "text",
    "external_id" "text",
    "reminders_sent" integer DEFAULT 0 NOT NULL,
    "last_reminder_on" "date",
    "video_url" "text",
    "media_urls" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "publish_time" time without time zone DEFAULT '18:00:00'::time without time zone NOT NULL,
    "script_parts" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "manual_edited_at" timestamp with time zone,
    "source_post_id" "uuid",
    "shorts_done_at" timestamp with time zone,
    "gen_error" "text",
    "gen_error_at" timestamp with time zone,
    "gen_duration_ms" integer,
    "publish_requested_at" timestamp with time zone,
    "created_by" "uuid",
    "updated_by" "uuid",
    "slot_index" smallint DEFAULT 0 NOT NULL,
    "ai_subject" "text",
    "is_short" boolean DEFAULT false NOT NULL,
    "brief_manual_at" timestamp with time zone,
    "gen_journal" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "brief_edited_at" timestamp with time zone,
    "manual_fields" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    CONSTRAINT "editorial_posts_day_index_check" CHECK ((("day_index" >= 0) AND ("day_index" <= 6))),
    CONSTRAINT "editorial_posts_format_check" CHECK (("format" = ANY (ARRAY['Photo'::"text", 'Carrousel'::"text", 'Story'::"text", 'Question'::"text", 'Vidéo courte'::"text", 'Vidéo long format'::"text", 'Séance YouTube'::"text", 'Live'::"text"]))),
    CONSTRAINT "editorial_posts_platform_check" CHECK (("platform" = ANY (ARRAY['instagram'::"text", 'facebook'::"text", 'youtube'::"text", 'tiktok'::"text"]))),
    CONSTRAINT "editorial_posts_status_check" CHECK (("status" = ANY (ARRAY['brouillon'::"text", 'programme'::"text", 'en_cours'::"text", 'publie'::"text", 'echec'::"text"]))),
    CONSTRAINT "editorial_posts_week_num_check" CHECK ((("week_num" >= 1) AND ("week_num" <= 53)))
);


ALTER TABLE "public"."editorial_posts" OWNER TO "postgres";


COMMENT ON COLUMN "public"."editorial_posts"."manual_fields" IS 'Champs corrigés à la main (ex. caption, script). Un champ listé n''est jamais réécrit par l''IA.';



CREATE TABLE IF NOT EXISTS "public"."editorial_posts_backup_20261205" (
    "id" "uuid",
    "owner_id" "uuid",
    "post_date" "date",
    "week_num" integer,
    "day_index" integer,
    "format" "text",
    "platform" "text",
    "brief" "text",
    "caption" "text",
    "image_prompt" "text",
    "tags" "text"[],
    "first_comment" "text",
    "status" "text",
    "scheduled_at" timestamp with time zone,
    "published_at" timestamp with time zone,
    "created_at" timestamp with time zone,
    "updated_at" timestamp with time zone,
    "is_adhoc" boolean,
    "publish_attempts" integer,
    "last_error" "text",
    "ai_generated_at" timestamp with time zone,
    "reviewed_at" timestamp with time zone,
    "script" "text",
    "slides" "jsonb",
    "thumbnail_prompt" "text",
    "external_id" "text",
    "reminders_sent" integer,
    "last_reminder_on" "date",
    "video_url" "text",
    "media_urls" "text"[],
    "publish_time" time without time zone,
    "script_parts" "jsonb",
    "manual_edited_at" timestamp with time zone
);


ALTER TABLE "public"."editorial_posts_backup_20261205" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."editorial_posts_backup_20261228" (
    "id" "uuid",
    "owner_id" "uuid",
    "post_date" "date",
    "week_num" integer,
    "day_index" integer,
    "format" "text",
    "platform" "text",
    "brief" "text",
    "caption" "text",
    "image_prompt" "text",
    "tags" "text"[],
    "first_comment" "text",
    "status" "text",
    "scheduled_at" timestamp with time zone,
    "published_at" timestamp with time zone,
    "created_at" timestamp with time zone,
    "updated_at" timestamp with time zone,
    "is_adhoc" boolean,
    "publish_attempts" integer,
    "last_error" "text",
    "ai_generated_at" timestamp with time zone,
    "reviewed_at" timestamp with time zone,
    "script" "text",
    "slides" "jsonb",
    "thumbnail_prompt" "text",
    "external_id" "text",
    "reminders_sent" integer,
    "last_reminder_on" "date",
    "video_url" "text",
    "media_urls" "text"[],
    "publish_time" time without time zone,
    "script_parts" "jsonb",
    "manual_edited_at" timestamp with time zone,
    "source_post_id" "uuid",
    "shorts_done_at" timestamp with time zone,
    "gen_error" "text",
    "gen_error_at" timestamp with time zone,
    "gen_duration_ms" integer,
    "publish_requested_at" timestamp with time zone,
    "created_by" "uuid",
    "updated_by" "uuid",
    "slot_index" smallint,
    "ai_subject" "text",
    "is_short" boolean,
    "brief_manual_at" timestamp with time zone,
    "gen_journal" "jsonb",
    "brief_edited_at" timestamp with time zone
);


ALTER TABLE "public"."editorial_posts_backup_20261228" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."incident_reports" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "reporter_id" "uuid",
    "reporter_name" "text" DEFAULT ''::"text" NOT NULL,
    "category" "text" DEFAULT 'autre'::"text" NOT NULL,
    "message" "text" NOT NULL,
    "page" "text" DEFAULT ''::"text" NOT NULL,
    "status" "text" DEFAULT 'ouvert'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "resolved_at" timestamp with time zone,
    CONSTRAINT "incident_reports_category_check" CHECK (("category" = ANY (ARRAY['bug'::"text", 'indisponibilite'::"text", 'contenu'::"text", 'autre'::"text"]))),
    CONSTRAINT "incident_reports_message_check" CHECK ((("char_length"("message") >= 10) AND ("char_length"("message") <= 2000))),
    CONSTRAINT "incident_reports_page_check" CHECK (("char_length"("page") <= 200)),
    CONSTRAINT "incident_reports_status_check" CHECK (("status" = ANY (ARRAY['ouvert'::"text", 'traite'::"text"])))
);


ALTER TABLE "public"."incident_reports" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."invitations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "email" "text" NOT NULL,
    "role" "text" NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "accepted_at" timestamp with time zone,
    CONSTRAINT "invitations_role_check" CHECK (("role" = ANY (ARRAY['Community Manager'::"text", 'Éditeur'::"text", 'Relecteur / Client'::"text"])))
);


ALTER TABLE "public"."invitations" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."media_library" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "name" "text" NOT NULL,
    "url" "text" NOT NULL,
    "type" "text",
    "created_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL,
    "owner_id" "uuid",
    "size" "text"
);


ALTER TABLE "public"."media_library" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."memberships" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "role" "text" NOT NULL,
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "memberships_check" CHECK ((("user_id" <> "owner_id") OR ("role" = 'Propriétaire'::"text") OR ("status" = 'removed'::"text"))),
    CONSTRAINT "memberships_role_check" CHECK (("role" = ANY (ARRAY['Propriétaire'::"text", 'Community Manager'::"text", 'Éditeur'::"text", 'Relecteur / Client'::"text"]))),
    CONSTRAINT "memberships_status_check" CHECK (("status" = ANY (ARRAY['active'::"text", 'suspended'::"text", 'removed'::"text"])))
);


ALTER TABLE "public"."memberships" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."owner_settings" (
    "owner_id" "uuid" NOT NULL,
    "claude_key_encrypted" "text",
    "reference_calendar" "jsonb",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "social_accounts_encrypted" "text",
    "auto_generate" boolean DEFAULT false NOT NULL,
    "shorts_plan" "jsonb",
    CONSTRAINT "owner_settings_shorts_plan_check" CHECK ((("shorts_plan" IS NULL) OR (("jsonb_typeof"("shorts_plan") = 'object'::"text") AND ("jsonb_typeof"(("shorts_plan" -> 'slots'::"text")) = 'array'::"text") AND ("jsonb_array_length"(("shorts_plan" -> 'slots'::"text")) <= 10))))
);


ALTER TABLE "public"."owner_settings" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."posts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "post_date" "date" NOT NULL,
    "week_num" integer NOT NULL,
    "format" "text" NOT NULL,
    "status" "text" DEFAULT 'brouillon'::"text" NOT NULL,
    "title" "text",
    "caption" "text",
    "media_url" "text",
    "brief" "text",
    "is_adhoc" boolean DEFAULT false,
    "scheduled_at" timestamp with time zone,
    "published_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL
);


ALTER TABLE "public"."posts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."privacy_requests" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "received_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "deadline_at" timestamp with time zone DEFAULT ("now"() + '30 days'::interval) NOT NULL,
    "requester_email" "text" NOT NULL,
    "request_type" "text" NOT NULL,
    "status" "text" DEFAULT 'recue'::"text" NOT NULL,
    "completed_at" timestamp with time zone,
    "notes" "text",
    CONSTRAINT "privacy_requests_request_type_check" CHECK (("request_type" = ANY (ARRAY['suppression'::"text", 'acces'::"text", 'rectification'::"text", 'revocation'::"text", 'autre'::"text"]))),
    CONSTRAINT "privacy_requests_status_check" CHECK (("status" = ANY (ARRAY['recue'::"text", 'en_cours'::"text", 'traitee'::"text", 'rejetee'::"text"])))
);


ALTER TABLE "public"."privacy_requests" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."profiles" (
    "id" "uuid" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL,
    "editorial_calendar_path" "text"
);


ALTER TABLE "public"."profiles" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."shorts_jobs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "post_id" "uuid" NOT NULL,
    "requested_by" "uuid",
    "status" "text" DEFAULT 'queued'::"text" NOT NULL,
    "error" "text",
    "result" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "started_at" timestamp with time zone,
    "finished_at" timestamp with time zone,
    "progress" smallint DEFAULT 0 NOT NULL,
    "step" "text",
    "failed_step" "text",
    "events" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "config" "jsonb",
    CONSTRAINT "shorts_jobs_progress_check" CHECK ((("progress" >= 0) AND ("progress" <= 100))),
    CONSTRAINT "shorts_jobs_status_check" CHECK (("status" = ANY (ARRAY['queued'::"text", 'running'::"text", 'done'::"text", 'failed'::"text"])))
);


ALTER TABLE "public"."shorts_jobs" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."social_stats" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "platform" "text" NOT NULL,
    "period_start" "date" NOT NULL,
    "metrics" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "social_stats_platform_check" CHECK (("platform" = ANY (ARRAY['instagram'::"text", 'facebook'::"text", 'youtube'::"text", 'tiktok'::"text"])))
);


ALTER TABLE "public"."social_stats" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."team_media_cache" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "post_id" "uuid",
    "bucket_name" "text" NOT NULL,
    "storage_path" "text" NOT NULL,
    "file_name" "text" NOT NULL,
    "media_kind" "text" NOT NULL,
    "mime_type" "text",
    "size_bytes" bigint NOT NULL,
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "expires_at" timestamp with time zone DEFAULT ("now"() + '7 days'::interval) NOT NULL,
    "deleted_at" timestamp with time zone,
    CONSTRAINT "team_media_cache_media_kind_check" CHECK (("media_kind" = ANY (ARRAY['short'::"text", 'long'::"text", 'image'::"text", 'video'::"text"]))),
    CONSTRAINT "team_media_cache_size_bytes_check" CHECK (("size_bytes" > 0)),
    CONSTRAINT "team_media_cache_status_check" CHECK (("status" = ANY (ARRAY['active'::"text", 'expired'::"text", 'deleted'::"text"])))
);


ALTER TABLE "public"."team_media_cache" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."team_member" (
    "id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "email" "text" NOT NULL,
    "avatar" "text",
    "created_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL,
    "bio" "text",
    "timezone" "text" DEFAULT 'Europe/Paris'::"text" NOT NULL,
    "deactivated_at" timestamp with time zone,
    "deletion_scheduled_for" timestamp with time zone,
    "terms_accepted_at" timestamp with time zone,
    "terms_version" "text"
);


ALTER TABLE "public"."team_member" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."teams" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "shared_api_key_encrypted" "text",
    "editorial_summary" "text",
    "created_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL
);


ALTER TABLE "public"."teams" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."videos_to_film" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "title" "text" NOT NULL,
    "theme" "text",
    "platform" "text",
    "status" "text" DEFAULT 'À faire'::"text",
    "created_at" timestamp with time zone DEFAULT "timezone"('utc'::"text", "now"()) NOT NULL,
    "owner_id" "uuid"
);


ALTER TABLE "public"."videos_to_film" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."weekly_template_state" (
    "owner_id" "uuid" NOT NULL,
    "updated_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."weekly_template_state" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."weeks_themes" (
    "id" integer NOT NULL,
    "week_num" integer,
    "code" character varying(10),
    "title" "text" NOT NULL,
    "range" "text",
    "updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    "user_id" "uuid" NOT NULL,
    "owner_id" "uuid",
    "week" integer,
    "ai_generated" boolean DEFAULT false NOT NULL,
    "week_start" "date",
    "gen_requested_at" timestamp with time zone,
    "gen_done_at" timestamp with time zone,
    "gen_progress" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "gen_cancel_requested_at" timestamp with time zone,
    "strategy_requested_at" timestamp with time zone,
    "strategy_done_at" timestamp with time zone
);


ALTER TABLE "public"."weeks_themes" OWNER TO "postgres";


CREATE SEQUENCE IF NOT EXISTS "public"."weeks_themes_id_seq"
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE "public"."weeks_themes_id_seq" OWNER TO "postgres";


ALTER SEQUENCE "public"."weeks_themes_id_seq" OWNED BY "public"."weeks_themes"."id";



ALTER TABLE ONLY "public"."weeks_themes" ALTER COLUMN "id" SET DEFAULT "nextval"('"public"."weeks_themes_id_seq"'::"regclass");



ALTER TABLE ONLY "public"."calendar_themes"
    ADD CONSTRAINT "calendar_themes_owner_id_week_num_key" UNIQUE ("owner_id", "week_num");



ALTER TABLE ONLY "public"."calendar_themes"
    ADD CONSTRAINT "calendar_themes_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."call_to_actions"
    ADD CONSTRAINT "call_to_actions_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."comments"
    ADD CONSTRAINT "comments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."content_examples"
    ADD CONSTRAINT "content_examples_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."daily_themes"
    ADD CONSTRAINT "daily_themes_pkey" PRIMARY KEY ("owner_id", "post_date");



ALTER TABLE ONLY "public"."editorial_posts"
    ADD CONSTRAINT "editorial_posts_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."incident_reports"
    ADD CONSTRAINT "incident_reports_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."invitations"
    ADD CONSTRAINT "invitations_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."media_library"
    ADD CONSTRAINT "media_library_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."memberships"
    ADD CONSTRAINT "memberships_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."memberships"
    ADD CONSTRAINT "memberships_user_id_owner_id_key" UNIQUE ("user_id", "owner_id");



ALTER TABLE ONLY "public"."owner_settings"
    ADD CONSTRAINT "owner_settings_pkey" PRIMARY KEY ("owner_id");



ALTER TABLE ONLY "public"."posts"
    ADD CONSTRAINT "posts_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."privacy_requests"
    ADD CONSTRAINT "privacy_requests_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."shorts_jobs"
    ADD CONSTRAINT "shorts_jobs_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."social_stats"
    ADD CONSTRAINT "social_stats_owner_id_platform_period_start_key" UNIQUE ("owner_id", "platform", "period_start");



ALTER TABLE ONLY "public"."social_stats"
    ADD CONSTRAINT "social_stats_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."team_media_cache"
    ADD CONSTRAINT "team_media_cache_bucket_path_unique" UNIQUE ("bucket_name", "storage_path");



ALTER TABLE ONLY "public"."team_media_cache"
    ADD CONSTRAINT "team_media_cache_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."team_member"
    ADD CONSTRAINT "team_member_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."teams"
    ADD CONSTRAINT "teams_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."videos_to_film"
    ADD CONSTRAINT "videos_to_film_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."weekly_template_slots"
    ADD CONSTRAINT "weekly_template_slots_owner_id_day_index_position_key" UNIQUE ("owner_id", "day_index", "position");



ALTER TABLE ONLY "public"."weekly_template_slots"
    ADD CONSTRAINT "weekly_template_slots_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."weekly_template_state"
    ADD CONSTRAINT "weekly_template_state_pkey" PRIMARY KEY ("owner_id");



ALTER TABLE ONLY "public"."weeks_themes"
    ADD CONSTRAINT "weeks_themes_pkey" PRIMARY KEY ("id");



CREATE INDEX "call_to_actions_owner_idx" ON "public"."call_to_actions" USING "btree" ("owner_id");



CREATE INDEX "comments_owner_date_idx" ON "public"."comments" USING "btree" ("owner_id", "comment_at" DESC);



CREATE UNIQUE INDEX "comments_owner_platform_external_uidx" ON "public"."comments" USING "btree" ("owner_id", "platform", "external_id");



CREATE INDEX "content_examples_owner_format_idx" ON "public"."content_examples" USING "btree" ("owner_id", "format", "created_at" DESC);



CREATE INDEX "editorial_posts_gen_error_idx" ON "public"."editorial_posts" USING "btree" ("owner_id", "gen_error_at" DESC) WHERE ("gen_error" IS NOT NULL);



CREATE INDEX "editorial_posts_owner_date_idx" ON "public"."editorial_posts" USING "btree" ("owner_id", "post_date");



CREATE UNIQUE INDEX "editorial_posts_slot_uniq" ON "public"."editorial_posts" USING "btree" ("owner_id", "post_date", "platform", "format", "slot_index") WHERE (("is_adhoc" = false) AND ("is_short" = false));



CREATE INDEX "editorial_posts_source_post_idx" ON "public"."editorial_posts" USING "btree" ("source_post_id");



CREATE INDEX "editorial_posts_status_scheduled_idx" ON "public"."editorial_posts" USING "btree" ("status", "scheduled_at");



CREATE INDEX "idx_team_media_cache_expires_active" ON "public"."team_media_cache" USING "btree" ("expires_at") WHERE ("status" = 'active'::"text");



CREATE INDEX "idx_team_media_cache_owner_created" ON "public"."team_media_cache" USING "btree" ("owner_id", "created_at" DESC);



CREATE INDEX "idx_team_media_cache_owner_status_expires" ON "public"."team_media_cache" USING "btree" ("owner_id", "status", "expires_at");



CREATE INDEX "incident_reports_owner_idx" ON "public"."incident_reports" USING "btree" ("owner_id", "created_at" DESC);



CREATE INDEX "shorts_jobs_owner_post_idx" ON "public"."shorts_jobs" USING "btree" ("owner_id", "post_id", "created_at" DESC);



CREATE INDEX "shorts_jobs_owner_status_idx" ON "public"."shorts_jobs" USING "btree" ("owner_id", "status");



CREATE INDEX "shorts_jobs_status_idx" ON "public"."shorts_jobs" USING "btree" ("status");



CREATE UNIQUE INDEX "weeks_themes_owner_week_start_uq" ON "public"."weeks_themes" USING "btree" ("owner_id", "week_start");



ALTER TABLE ONLY "public"."calendar_themes"
    ADD CONSTRAINT "calendar_themes_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."call_to_actions"
    ADD CONSTRAINT "call_to_actions_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."team_member"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."call_to_actions"
    ADD CONSTRAINT "call_to_actions_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "public"."team_member"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."comments"
    ADD CONSTRAINT "comments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."content_examples"
    ADD CONSTRAINT "content_examples_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "public"."team_member"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."editorial_posts"
    ADD CONSTRAINT "editorial_posts_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."editorial_posts"
    ADD CONSTRAINT "editorial_posts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."editorial_posts"
    ADD CONSTRAINT "editorial_posts_source_fk" FOREIGN KEY ("source_post_id") REFERENCES "public"."editorial_posts"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."editorial_posts"
    ADD CONSTRAINT "editorial_posts_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."invitations"
    ADD CONSTRAINT "invitations_team_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."media_library"
    ADD CONSTRAINT "media_library_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."memberships"
    ADD CONSTRAINT "memberships_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."memberships"
    ADD CONSTRAINT "memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."owner_settings"
    ADD CONSTRAINT "owner_settings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."posts"
    ADD CONSTRAINT "posts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_id_fkey" FOREIGN KEY ("id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."shorts_jobs"
    ADD CONSTRAINT "shorts_jobs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "public"."team_member"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."shorts_jobs"
    ADD CONSTRAINT "shorts_jobs_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "public"."editorial_posts"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."shorts_jobs"
    ADD CONSTRAINT "shorts_jobs_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "public"."team_member"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."social_stats"
    ADD CONSTRAINT "social_stats_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."team_member"
    ADD CONSTRAINT "team_member_id_fkey" FOREIGN KEY ("id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."videos_to_film"
    ADD CONSTRAINT "videos_to_film_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



CREATE POLICY "Utilisateurs peuvent insérer leur profil" ON "public"."profiles" FOR INSERT WITH CHECK (("auth"."uid"() = "id"));



CREATE POLICY "Utilisateurs peuvent modifier leur propre profil" ON "public"."profiles" FOR UPDATE USING (("auth"."uid"() = "id"));



CREATE POLICY "Utilisateurs peuvent voir leur propre profil" ON "public"."profiles" FOR SELECT USING (("auth"."uid"() = "id"));



ALTER TABLE "public"."_bak_calendar_themes" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."_bak_posts" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."_bak_team_member_cols" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."calendar_themes" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."call_to_actions" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."comments" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "comments_read" ON "public"."comments" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "comments_write" ON "public"."comments" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



ALTER TABLE "public"."content_examples" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "cta_select" ON "public"."call_to_actions" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "cta_write" ON "public"."call_to_actions" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



ALTER TABLE "public"."daily_themes" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "daily_themes_editors_write" ON "public"."daily_themes" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



CREATE POLICY "daily_themes_space_read" ON "public"."daily_themes" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "ecriture exemples par role" ON "public"."content_examples" FOR INSERT TO "authenticated" WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



ALTER TABLE "public"."editorial_posts" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."editorial_posts_backup_20261205" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."editorial_posts_backup_20261228" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "editorial_posts_read" ON "public"."editorial_posts" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "editorial_posts_write" ON "public"."editorial_posts" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



ALTER TABLE "public"."incident_reports" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "incident_reports_insert" ON "public"."incident_reports" FOR INSERT TO "authenticated" WITH CHECK (("public"."has_space_access"("owner_id") AND ("reporter_id" = "auth"."uid"())));



CREATE POLICY "incident_reports_select" ON "public"."incident_reports" FOR SELECT TO "authenticated" USING (("public"."my_role_in"("owner_id") = 'Propriétaire'::"text"));



CREATE POLICY "incident_reports_update" ON "public"."incident_reports" FOR UPDATE TO "authenticated" USING (("public"."my_role_in"("owner_id") = 'Propriétaire'::"text")) WITH CHECK (("public"."my_role_in"("owner_id") = 'Propriétaire'::"text"));



CREATE POLICY "inv_owner_all" ON "public"."invitations" TO "authenticated" USING (("public"."my_role_in"("owner_id") = 'Propriétaire'::"text")) WITH CHECK (("public"."my_role_in"("owner_id") = 'Propriétaire'::"text"));



ALTER TABLE "public"."invitations" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "lecture exemples par role" ON "public"."content_examples" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



ALTER TABLE "public"."media_library" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "media_library_read" ON "public"."media_library" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "media_library_write" ON "public"."media_library" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



ALTER TABLE "public"."memberships" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "ms_select" ON "public"."memberships" FOR SELECT TO "authenticated" USING ((("user_id" = "auth"."uid"()) OR ("owner_id" = "auth"."uid"()) OR ("public"."my_role_in"("owner_id") = 'Propriétaire'::"text")));



CREATE POLICY "os_owner_all" ON "public"."owner_settings" TO "authenticated" USING (("public"."my_role_in"("owner_id") = 'Propriétaire'::"text")) WITH CHECK (("public"."my_role_in"("owner_id") = 'Propriétaire'::"text"));



ALTER TABLE "public"."owner_settings" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."posts" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."privacy_requests" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."profiles" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."shorts_jobs" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "shorts_jobs_insert" ON "public"."shorts_jobs" FOR INSERT TO "authenticated" WITH CHECK ((("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])) AND ("requested_by" = "auth"."uid"())));



CREATE POLICY "shorts_jobs_select" ON "public"."shorts_jobs" FOR SELECT TO "authenticated" USING (("public"."my_role_in"("owner_id") IS NOT NULL));



ALTER TABLE "public"."social_stats" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "space_all" ON "public"."videos_to_film" TO "authenticated" USING ("public"."has_space_access"("owner_id")) WITH CHECK ("public"."has_space_access"("owner_id"));



CREATE POLICY "stats_read" ON "public"."social_stats" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "suppression exemples par role" ON "public"."content_examples" FOR DELETE TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



ALTER TABLE "public"."team_media_cache" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "team_media_cache_read" ON "public"."team_media_cache" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "team_media_cache_write" ON "public"."team_media_cache" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



ALTER TABLE "public"."team_member" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "team_member_self_insert" ON "public"."team_member" FOR INSERT TO "authenticated" WITH CHECK (("id" = "auth"."uid"()));



ALTER TABLE "public"."teams" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "template_read_members" ON "public"."weekly_template_slots" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "template_state_read" ON "public"."weekly_template_state" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "template_state_write" ON "public"."weekly_template_state" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



CREATE POLICY "template_write_editors" ON "public"."weekly_template_slots" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



CREATE POLICY "tm_select" ON "public"."team_member" FOR SELECT TO "authenticated" USING ((("id" = "auth"."uid"()) OR "public"."shares_space_with"("id") OR ("id" IN ( SELECT "m"."owner_id"
   FROM "public"."memberships" "m"
  WHERE (("m"."user_id" = "auth"."uid"()) AND ("m"."status" = 'active'::"text"))))));



CREATE POLICY "tm_update_own" ON "public"."team_member" FOR UPDATE TO "authenticated" USING (("id" = "auth"."uid"())) WITH CHECK (("id" = "auth"."uid"()));



ALTER TABLE "public"."videos_to_film" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."weekly_template_slots" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."weekly_template_state" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."weeks_themes" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "weeks_themes_read" ON "public"."weeks_themes" FOR SELECT TO "authenticated" USING ("public"."has_space_access"("owner_id"));



CREATE POLICY "weeks_themes_write" ON "public"."weeks_themes" TO "authenticated" USING (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"]))) WITH CHECK (("public"."my_role_in"("owner_id") = ANY (ARRAY['Propriétaire'::"text", 'Éditeur'::"text", 'Community Manager'::"text"])));



GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";



REVOKE ALL ON FUNCTION "public"."_merge_space"("p_from" "uuid", "p_to" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."_merge_space"("p_from" "uuid", "p_to" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."accept_my_invitation"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."accept_my_invitation"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."accept_my_invitation"() TO "service_role";



GRANT ALL ON FUNCTION "public"."ai_week_progress"("p_owner" "uuid", "p_week" "date") TO "anon";
GRANT ALL ON FUNCTION "public"."ai_week_progress"("p_owner" "uuid", "p_week" "date") TO "authenticated";
GRANT ALL ON FUNCTION "public"."ai_week_progress"("p_owner" "uuid", "p_week" "date") TO "service_role";



REVOKE ALL ON FUNCTION "public"."get_space_ai_key"("p_owner" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_space_ai_key"("p_owner" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."get_space_ai_key"("p_owner" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."get_space_reference_calendar"("p_owner" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_space_reference_calendar"("p_owner" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."get_space_reference_calendar"("p_owner" "uuid") TO "service_role";



GRANT ALL ON FUNCTION "public"."handle_new_user"() TO "anon";
GRANT ALL ON FUNCTION "public"."handle_new_user"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."handle_new_user"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."has_space_access"("p_owner" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."has_space_access"("p_owner" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."has_space_access"("p_owner" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."my_role_in"("p_owner" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."my_role_in"("p_owner" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."my_role_in"("p_owner" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."owner_remove_member"("p_owner" "uuid", "p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."owner_remove_member"("p_owner" "uuid", "p_user" "uuid") TO "anon";
GRANT ALL ON FUNCTION "public"."owner_remove_member"("p_owner" "uuid", "p_user" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."owner_remove_member"("p_owner" "uuid", "p_user" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."owner_set_member_role"("p_owner" "uuid", "p_user" "uuid", "p_role" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."owner_set_member_role"("p_owner" "uuid", "p_user" "uuid", "p_role" "text") TO "anon";
GRANT ALL ON FUNCTION "public"."owner_set_member_role"("p_owner" "uuid", "p_user" "uuid", "p_role" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."owner_set_member_role"("p_owner" "uuid", "p_user" "uuid", "p_role" "text") TO "service_role";



GRANT ALL ON TABLE "public"."weekly_template_slots" TO "anon";
GRANT ALL ON TABLE "public"."weekly_template_slots" TO "authenticated";
GRANT ALL ON TABLE "public"."weekly_template_slots" TO "service_role";



GRANT ALL ON FUNCTION "public"."replace_template_day"("p_owner" "uuid", "p_day" smallint, "p_slots" "jsonb") TO "anon";
GRANT ALL ON FUNCTION "public"."replace_template_day"("p_owner" "uuid", "p_day" smallint, "p_slots" "jsonb") TO "authenticated";
GRANT ALL ON FUNCTION "public"."replace_template_day"("p_owner" "uuid", "p_day" smallint, "p_slots" "jsonb") TO "service_role";



REVOKE ALL ON FUNCTION "public"."shares_space_with"("p_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."shares_space_with"("p_user" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."shares_space_with"("p_user" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."transfer_space_ownership"("p_space" "uuid", "p_new_owner" "uuid", "p_old_role" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."transfer_space_ownership"("p_space" "uuid", "p_new_owner" "uuid", "p_old_role" "text") TO "anon";
GRANT ALL ON FUNCTION "public"."transfer_space_ownership"("p_space" "uuid", "p_new_owner" "uuid", "p_old_role" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."transfer_space_ownership"("p_space" "uuid", "p_new_owner" "uuid", "p_old_role" "text") TO "service_role";



GRANT ALL ON TABLE "public"."_bak_calendar_themes" TO "anon";
GRANT ALL ON TABLE "public"."_bak_calendar_themes" TO "authenticated";
GRANT ALL ON TABLE "public"."_bak_calendar_themes" TO "service_role";



GRANT ALL ON TABLE "public"."_bak_posts" TO "anon";
GRANT ALL ON TABLE "public"."_bak_posts" TO "authenticated";
GRANT ALL ON TABLE "public"."_bak_posts" TO "service_role";



GRANT ALL ON TABLE "public"."_bak_team_member_cols" TO "anon";
GRANT ALL ON TABLE "public"."_bak_team_member_cols" TO "authenticated";
GRANT ALL ON TABLE "public"."_bak_team_member_cols" TO "service_role";



GRANT ALL ON TABLE "public"."calendar_themes" TO "anon";
GRANT ALL ON TABLE "public"."calendar_themes" TO "authenticated";
GRANT ALL ON TABLE "public"."calendar_themes" TO "service_role";



GRANT ALL ON TABLE "public"."call_to_actions" TO "anon";
GRANT ALL ON TABLE "public"."call_to_actions" TO "authenticated";
GRANT ALL ON TABLE "public"."call_to_actions" TO "service_role";



GRANT ALL ON TABLE "public"."comments" TO "anon";
GRANT ALL ON TABLE "public"."comments" TO "authenticated";
GRANT ALL ON TABLE "public"."comments" TO "service_role";



GRANT ALL ON TABLE "public"."content_examples" TO "anon";
GRANT ALL ON TABLE "public"."content_examples" TO "authenticated";
GRANT ALL ON TABLE "public"."content_examples" TO "service_role";



GRANT ALL ON TABLE "public"."daily_themes" TO "anon";
GRANT ALL ON TABLE "public"."daily_themes" TO "authenticated";
GRANT ALL ON TABLE "public"."daily_themes" TO "service_role";



GRANT ALL ON TABLE "public"."editorial_posts" TO "anon";
GRANT ALL ON TABLE "public"."editorial_posts" TO "authenticated";
GRANT ALL ON TABLE "public"."editorial_posts" TO "service_role";



GRANT ALL ON TABLE "public"."editorial_posts_backup_20261205" TO "anon";
GRANT ALL ON TABLE "public"."editorial_posts_backup_20261205" TO "authenticated";
GRANT ALL ON TABLE "public"."editorial_posts_backup_20261205" TO "service_role";



GRANT ALL ON TABLE "public"."editorial_posts_backup_20261228" TO "anon";
GRANT ALL ON TABLE "public"."editorial_posts_backup_20261228" TO "authenticated";
GRANT ALL ON TABLE "public"."editorial_posts_backup_20261228" TO "service_role";



GRANT ALL ON TABLE "public"."incident_reports" TO "anon";
GRANT ALL ON TABLE "public"."incident_reports" TO "authenticated";
GRANT ALL ON TABLE "public"."incident_reports" TO "service_role";



GRANT ALL ON TABLE "public"."invitations" TO "anon";
GRANT ALL ON TABLE "public"."invitations" TO "authenticated";
GRANT ALL ON TABLE "public"."invitations" TO "service_role";



GRANT ALL ON TABLE "public"."media_library" TO "anon";
GRANT ALL ON TABLE "public"."media_library" TO "authenticated";
GRANT ALL ON TABLE "public"."media_library" TO "service_role";



GRANT ALL ON TABLE "public"."memberships" TO "anon";
GRANT SELECT,REFERENCES,TRIGGER,TRUNCATE,MAINTAIN ON TABLE "public"."memberships" TO "authenticated";
GRANT ALL ON TABLE "public"."memberships" TO "service_role";



GRANT ALL ON TABLE "public"."owner_settings" TO "anon";
GRANT ALL ON TABLE "public"."owner_settings" TO "authenticated";
GRANT ALL ON TABLE "public"."owner_settings" TO "service_role";



GRANT ALL ON TABLE "public"."posts" TO "anon";
GRANT ALL ON TABLE "public"."posts" TO "authenticated";
GRANT ALL ON TABLE "public"."posts" TO "service_role";



GRANT ALL ON TABLE "public"."privacy_requests" TO "anon";
GRANT ALL ON TABLE "public"."privacy_requests" TO "authenticated";
GRANT ALL ON TABLE "public"."privacy_requests" TO "service_role";



GRANT ALL ON TABLE "public"."profiles" TO "anon";
GRANT ALL ON TABLE "public"."profiles" TO "authenticated";
GRANT ALL ON TABLE "public"."profiles" TO "service_role";



GRANT ALL ON TABLE "public"."shorts_jobs" TO "anon";
GRANT ALL ON TABLE "public"."shorts_jobs" TO "authenticated";
GRANT ALL ON TABLE "public"."shorts_jobs" TO "service_role";



GRANT ALL ON TABLE "public"."social_stats" TO "anon";
GRANT SELECT,REFERENCES,TRIGGER,TRUNCATE,MAINTAIN ON TABLE "public"."social_stats" TO "authenticated";
GRANT ALL ON TABLE "public"."social_stats" TO "service_role";



GRANT ALL ON TABLE "public"."team_media_cache" TO "anon";
GRANT ALL ON TABLE "public"."team_media_cache" TO "authenticated";
GRANT ALL ON TABLE "public"."team_media_cache" TO "service_role";



GRANT ALL ON TABLE "public"."team_member" TO "anon";
GRANT SELECT,INSERT,REFERENCES,TRIGGER,TRUNCATE,MAINTAIN,UPDATE ON TABLE "public"."team_member" TO "authenticated";
GRANT ALL ON TABLE "public"."team_member" TO "service_role";



GRANT UPDATE("name") ON TABLE "public"."team_member" TO "authenticated";



GRANT UPDATE("avatar") ON TABLE "public"."team_member" TO "authenticated";



GRANT UPDATE("bio") ON TABLE "public"."team_member" TO "authenticated";



GRANT ALL ON TABLE "public"."teams" TO "anon";
GRANT ALL ON TABLE "public"."teams" TO "authenticated";
GRANT ALL ON TABLE "public"."teams" TO "service_role";



GRANT ALL ON TABLE "public"."videos_to_film" TO "anon";
GRANT ALL ON TABLE "public"."videos_to_film" TO "authenticated";
GRANT ALL ON TABLE "public"."videos_to_film" TO "service_role";



GRANT ALL ON TABLE "public"."weekly_template_state" TO "anon";
GRANT ALL ON TABLE "public"."weekly_template_state" TO "authenticated";
GRANT ALL ON TABLE "public"."weekly_template_state" TO "service_role";



GRANT ALL ON TABLE "public"."weeks_themes" TO "anon";
GRANT ALL ON TABLE "public"."weeks_themes" TO "authenticated";
GRANT ALL ON TABLE "public"."weeks_themes" TO "service_role";



GRANT ALL ON SEQUENCE "public"."weeks_themes_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."weeks_themes_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."weeks_themes_id_seq" TO "service_role";



ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";








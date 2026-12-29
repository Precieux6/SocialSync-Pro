begin;

-- 1. Propagation : supprimer une source supprime ses déclinaisons
alter table public.editorial_posts
  drop constraint if exists editorial_posts_source_fk;
alter table public.editorial_posts
  add constraint editorial_posts_source_fk
  foreign key (source_post_id) references public.editorial_posts(id)
  on delete cascade;

-- 2. Verrou par champ : liste des champs saisis à la main (remplace le verrou global
--    pour la décision de réécriture ; manual_edited_at reste en place pendant la transition)
alter table public.editorial_posts
  add column if not exists manual_fields text[] not null default '{}'::text[];

commit;

-- Marque un brief saisi à la main, pour qu'il ne soit plus réécrit par la rédaction automatique
alter table editorial_posts add column if not exists brief_edited_at timestamptz;

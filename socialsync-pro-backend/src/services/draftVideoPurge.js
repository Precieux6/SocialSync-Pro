// socialsync-pro-backend/src/services/draftVideoPurge.js
// Purge des vidéos oubliées en brouillon.
// Règle : une publication encore en brouillon dont la date est échue depuis 3 jours
// perd son lien vidéo, et son fichier est supprimé s'il n'est plus utilisé.
// Les shorts (is_short) ne sont jamais concernés : leur clip est géré par la vidéo longue source.
// Les publications programmées, en cours ou publiées ne sont jamais touchées.
// Un fichier encore utilisé par une publication vivante ou récente n'est jamais supprimé.
import { deleteR2Object, resolveR2Target } from './r2Storage.js';
import { addDays, parisToday } from './calendarBlocks.js';

const GRACE_DAYS = 3;
const VIDEO_BUCKET = process.env.SUPABASE_VIDEO_BUCKET || 'videos';
const MAX_ROWS = 500;
const LIVE_STATUSES = ['programme', 'en_cours', 'publie'];

const isHttp = (url) => /^https?:\/\//i.test(String(url || ''));

// Cible de stockage d'une référence. Retourne { bucket, key } ou null.
function targetOf(url) {
  try {
    return resolveR2Target(url);
  } catch {
    return null;
  }
}

function legacyPath(url) {
  return String(url).replace(/^\/+/, '').replace(new RegExp(`^${VIDEO_BUCKET}/`), '');
}

async function deleteStoredVideo(admin, url) {
  const target = targetOf(url);
  if (target) {
    await deleteR2Object(target);
    return;
  }
  // Ancien chemin Supabase : accepté seulement s'il ne s'agit pas d'une URL externe
  if (isHttp(url)) throw new Error('référence inconnue, fichier non supprimé');
  const { error } = await admin.storage.from(VIDEO_BUCKET).remove([legacyPath(url)]);
  if (error) throw new Error(`suppression Supabase : ${error.message}`);
}

async function expireCache(admin, url) {
  const target = targetOf(url);
  const bucket = target?.bucket ?? VIDEO_BUCKET;
  const key = target?.key ?? legacyPath(url);
  const { data, error } = await admin
    .from('team_media_cache')
    .update({ status: 'expired', deleted_at: new Date().toISOString() })
    .eq('bucket_name', bucket)
    .eq('storage_path', key)
    .eq('status', 'active')
    .select('id');
  if (error) throw new Error(`cache : ${error.message}`);
  return data?.length ?? 0;
}

async function purgeOne(admin, url, stale, cutoff, report) {
  // Une publication vivante, ou une publication plus récente que le délai, garde le fichier
  const { count, error: cErr } = await admin
    .from('editorial_posts')
    .select('id', { count: 'exact', head: true })
    .eq('video_url', url)
    .or(`status.in.(${LIVE_STATUSES.join(',')}),post_date.gt.${cutoff}`);
  if (cErr) throw new Error(`vérification : ${cErr.message}`);
  const stillUsed = (count ?? 0) > 0;

  if (!stillUsed) {
    await deleteStoredVideo(admin, url);
    report.purgedFiles += 1;
  }

  const staleIds = stale.map((r) => r.id);
  const { error: uErr } = await admin
    .from('editorial_posts')
    .update({ video_url: null, updated_at: new Date().toISOString() })
    .in('id', staleIds)
    .eq('status', 'brouillon');
  if (uErr) throw new Error(`détachement : ${uErr.message}`);
  report.unlinkedPosts += staleIds.length;

  if (!stillUsed) {
    const { error: mErr } = await admin.from('media_library').delete().eq('url', url);
    if (mErr) throw new Error(`médiathèque : ${mErr.message}`);
    report.cacheExpired += await expireCache(admin, url);
  }
}

/**
 * Purge les vidéos de brouillons échus depuis plus de GRACE_DAYS jours.
 * Retourne un bilan : fichiers supprimés, publications détachées, entrées expirées, erreurs.
 */
export async function purgeStaleDraftVideos({ admin, today = parisToday() }) {
  if (!admin) throw new Error('purgeStaleDraftVideos : client administrateur requis.');

  const cutoff = addDays(today, -GRACE_DAYS);
  const report = {
    cutoff,
    candidates: 0,
    purgedFiles: 0,
    unlinkedPosts: 0,
    cacheExpired: 0,
    errors: 0,
  };

  const { data: rows, error } = await admin
    .from('editorial_posts')
    .select('id, owner_id, post_date, status, video_url')
    .eq('status', 'brouillon')
    .eq('is_short', false)
    .not('video_url', 'is', null)
    .lte('post_date', cutoff)
    .limit(MAX_ROWS);
  if (error) throw new Error(`lecture des brouillons : ${error.message}`);

  report.candidates = rows?.length ?? 0;

  const byUrl = new Map();
  for (const r of rows || []) {
    if (!byUrl.has(r.video_url)) byUrl.set(r.video_url, []);
    byUrl.get(r.video_url).push(r);
  }

  for (const [url, stale] of byUrl) {
    try {
      await purgeOne(admin, url, stale, cutoff, report);
    } catch (err) {
      report.errors += 1;
      console.error('draftVideoPurge : fichier non traité', url, err.message);
    }
  }

  return report;
}

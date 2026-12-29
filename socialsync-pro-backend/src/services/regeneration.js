// socialsync-pro-backend/src/services/regeneration.js
// Purge du contenu généré par l'IA lorsqu'un thème ou une thématique change.
// Règle validée : un changement de thème ou de thématique supprime franchement les lignes concernées
// (brief, prompt image, prompt miniature, légende, script), ainsi que leurs déclinaisons (source_post_id)
// et les shorts issus d'une vidéo longue. Les fichiers vidéo R2 associés sont supprimés une fois plus aucune
// ligne ne les référence. La rédaction recrée ensuite le contenu à partir du nouveau thème.
// Ne touche jamais : publications publiées, hors plan (is_adhoc), saisies à la main (manual_edited_at),
// ni les lignes programmées ou en cours (status <> 'brouillon'), qui doivent être annulées avant.
// Le brief saisi à la main (brief_manual_at) n'est jamais effacé : il reste la référence de la nouvelle rédaction.
import { endOfWeek } from './calendarBlocks.js';
import { loadSubjectResolver } from './subjects.js';
import { deleteR2Object, resolveR2Target, assertOwnedKey } from './r2Storage.js';

const CHUNK = 200;
const SELECT =
  'id, owner_id, post_date, platform, status, format, is_adhoc, is_short, manual_edited_at, brief_manual_at, source_post_id, video_url, ai_subject';

// Lignes candidates à la purge : brouillons du modèle, hors saisie humaine, hors hors-plan.
function candidatesQuery(db, ownerId, { from, to, postId }) {
  let q = db
    .from('editorial_posts')
    .select(SELECT)
    .eq('owner_id', ownerId)
    .eq('status', 'brouillon')
    .eq('is_adhoc', false)
    .is('manual_edited_at', null);
  q = postId ? q.eq('id', postId) : q.gte('post_date', from).lte('post_date', to);
  return q;
}

// Shorts (is_short) rattachés à une vidéo longue candidate : même espace, source identique.
async function shortsOf(db, ownerId, sourceIds) {
  if (!sourceIds.length) return [];
  const out = [];
  for (let i = 0; i < sourceIds.length; i += CHUNK) {
    const { data, error } = await db
      .from('editorial_posts')
      .select('id, status, video_url')
      .eq('owner_id', ownerId)
      .eq('is_short', true)
      .in('source_post_id', sourceIds.slice(i, i + CHUNK));
    if (error) throw new Error(`lecture des shorts : ${error.message}`);
    out.push(...(data || []));
  }
  return out;
}

// Déclinaisons (même owner, source_post_id dans la liste), hors shorts et hors saisies à la main.
async function mirrorsOf(db, ownerId, sourceIds) {
  if (!sourceIds.length) return [];
  const out = [];
  for (let i = 0; i < sourceIds.length; i += CHUNK) {
    const { data, error } = await db
      .from('editorial_posts')
      .select('id, status, video_url, manual_edited_at, is_short')
      .eq('owner_id', ownerId)
      .eq('is_short', false)
      .in('source_post_id', sourceIds.slice(i, i + CHUNK));
    if (error) throw new Error(`lecture des déclinaisons : ${error.message}`);
    out.push(...(data || []));
  }
  return out;
}

// Vrai si une ligne ne peut pas être supprimée par la purge (publiée, programmée, en cours, hors plan).
const isLocked = (r) => r.status !== 'brouillon' || r.is_adhoc;

// Supprime les lignes par tranches. Retourne le nombre de lignes supprimées.
async function deleteRows(db, ownerId, ids) {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const { data, error } = await db
      .from('editorial_posts')
      .delete()
      .eq('owner_id', ownerId)
      .in('id', chunk)
      .neq('status', 'publie')
      .select('id');
    if (error) throw new Error(`suppression : ${error.message}`);
    deleted += data?.length ?? 0;
  }
  return deleted;
}

// Fichiers R2 à supprimer : vidéos des lignes purgées, uniquement si plus aucune ligne restante ne les référence.
async function purgeVideos(db, ownerId, videoUrls) {
  const urls = [...new Set(videoUrls.filter(Boolean))];
  let removed = 0;
  const errors = [];

  for (const url of urls) {
    const { count, error } = await db
      .from('editorial_posts')
      .select('id', { count: 'exact', head: true })
      .eq('owner_id', ownerId)
      .eq('video_url', url);
    if (error) {
      errors.push(`vérification ${url} : ${error.message}`);
      continue;
    }
    if ((count ?? 0) > 0) continue;

    const target = resolveR2Target(url);
    if (!target) {
      errors.push(`référence non reconnue, fichier conservé : ${url}`);
      continue;
    }
    try {
      assertOwnedKey(target, ownerId);
      await deleteR2Object(target);
      removed += 1;
    } catch (err) {
      errors.push(`suppression ${url} : ${err.message}`);
    }
  }
  return { removed, errors };
}

/**
 * Purge franche des contenus IA de la plage (ou d'une publication).
 * Ordre : déclinaisons et shorts d'abord, puis les lignes sources, puis les vidéos R2.
 * Retourne { deleted, mirrors, shorts, videos, errors }.
 */
export async function purgeGeneratedContent(db, ownerId, { from, to, postId = null } = {}) {
  if (!postId && (!from || !to)) {
    throw new Error('Plage de dates requise pour la purge.');
  }

  const { data, error } = await candidatesQuery(db, ownerId, { from, to, postId });
  if (error) throw new Error(`purge (lecture) : ${error.message}`);

  const sources = (data || []).filter((r) => !isLocked(r));
  const sourceIds = sources.map((r) => r.id);

  const mirrors = await mirrorsOf(db, ownerId, sourceIds);
  const shorts = await shortsOf(db, ownerId, sourceIds);

  // Une déclinaison ou un short publié, programmé ou en cours bloque la purge de sa source
  const blockedSourceIds = new Set([
    ...mirrors.filter((m) => m.status !== 'brouillon').map((m) => m.source_post_id),
    ...shorts.filter((s) => s.status !== 'brouillon').map((s) => s.source_post_id),
  ].filter(Boolean));

  const purgeable = sources.filter((r) => !blockedSourceIds.has(r.id));
  const purgeableIds = purgeable.map((r) => r.id);

  // Lignes à supprimer : déclinaisons et shorts brouillons des sources purgeables, puis les sources
  const dependentIds = [
    ...mirrors.filter((m) => m.status === 'brouillon' && !m.manual_edited_at).map((m) => m.id),
    ...shorts.filter((s) => s.status === 'brouillon').map((s) => s.id),
  ];
  const dependentDeleted = await deleteRows(db, ownerId, dependentIds);
  const sourceDeleted = await deleteRows(db, ownerId, purgeableIds);

  // Vidéos : celles des sources et des déclinaisons et shorts supprimés
  const videoUrls = [
    ...purgeable.map((r) => r.video_url),
    ...mirrors.map((m) => m.video_url),
    ...shorts.map((s) => s.video_url),
  ];
  const videos = await purgeVideos(db, ownerId, videoUrls);

  return {
    deleted: sourceDeleted + dependentDeleted,
    mirrors: mirrors.filter((m) => m.status === 'brouillon').length,
    shorts: shorts.filter((s) => s.status === 'brouillon').length,
    videos: videos.removed,
    errors: videos.errors,
    skippedBlocked: sources.length - purgeable.length,
  };
}

/**
 * Remise à neuf d'une plage au changement de thème. Purge franche, sans conservation des contenus validés.
 * Les contenus publiés, programmés, hors plan ou saisis à la main restent intacts.
 * Retourne { reset, skippedValidated } pour compatibilité avec calendar.js.
 */
export async function resetGeneratedPostsDetailed(
  db,
  ownerId,
  { from, to, postId = null, includeValidated = true } = {}
) {
  // includeValidated est accepté pour compatibilité, mais la purge est désormais franche : les contenus
  // validés sont supprimés comme les autres, puisque le thème a changé.
  void includeValidated;
  const r = await purgeGeneratedContent(db, ownerId, { from, to, postId });
  return { reset: r.deleted, skippedValidated: 0, details: r };
}

export async function resetGeneratedPosts(db, ownerId, options) {
  const r = await resetGeneratedPostsDetailed(db, ownerId, options);
  return r.reset;
}

export function resetGeneratedWeek(db, ownerId, weekStart) {
  return resetGeneratedPosts(db, ownerId, {
    from: weekStart,
    to: endOfWeek(weekStart),
  });
}

// Une seule publication : purge franche de cette ligne et de ses dépendances (changement de brief « fond »).
export function resetGeneratedPost(db, ownerId, postId) {
  return resetGeneratedPosts(db, ownerId, { postId });
}

// Thématiques du jour générées par l'agent sur la plage. Celles saisies à la main sont conservées.
export async function clearAgentDailyThemes(db, ownerId, from, to) {
  const { data, error } = await db
    .from('daily_themes')
    .delete()
    .eq('owner_id', ownerId)
    .eq('source', 'agent')
    .gte('post_date', from)
    .lte('post_date', to)
    .select('post_date');
  if (error) throw new Error(`thématiques du jour : ${error.message}`);
  return data?.length ?? 0;
}

// Aperçu avant confirmation : ce qui serait supprimé, et ce qui est protégé.
export async function previewReset(db, ownerId, { from, to }) {
  const { data, error } = await db
    .from('editorial_posts')
    .select('id, status, is_adhoc, is_short, manual_edited_at, video_url')
    .eq('owner_id', ownerId)
    .gte('post_date', from)
    .lte('post_date', to);
  if (error) throw new Error(`aperçu : ${error.message}`);

  const rows = data || [];
  const purgeable = rows.filter((r) => r.status === 'brouillon' && !r.is_adhoc && !r.is_short && !r.manual_edited_at);
  return {
    total: purgeable.length,
    withVideo: purgeable.filter((r) => r.video_url).length,
    scheduled: rows.filter((r) => r.status === 'programme').length,
    published: rows.filter((r) => r.status === 'publie').length,
    manualEdited: rows.filter((r) => r.manual_edited_at).length,
    shortsProtected: rows.filter((r) => r.is_short).length,
  };
}

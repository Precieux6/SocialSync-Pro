// socialsync-pro-backend/src/services/regeneration.js
// Remise à zéro du contenu généré par l'IA, avant une nouvelle rédaction.
// Ne touche jamais : publications publiées ou programmées, hors plan,
// saisies humaines (manual_edited_at), lignes qui n'ont jamais été rédigées par l'IA
// et, sauf demande explicite, contenus validés.
import { endOfWeek } from './calendarBlocks.js';

// Réseau principal : seul il porte le contenu rédigé par l'IA
const MODEL_PLATFORM = 'instagram';

// Champs rédigés par l'IA, remis à zéro. Le brief et le média restent intacts.
const AI_FIELDS_RESET = {
  caption: '',
  first_comment: '',
  tags: [],
  image_prompt: '',
  thumbnail_prompt: '',
  slides: [],
  script: '',
  script_parts: [],
  ai_generated_at: null,
  reviewed_at: null,
};

/**
 * Remet à zéro le contenu IA de publications.
 * @param {object} db               client Supabase (req.db ou admin)
 * @param {string} ownerId          espace concerné
 * @param {object} options
 * @param {string} [options.from]   premier jour de la plage (AAAA-MM-JJ), requis sans postId
 * @param {string} [options.to]     dernier jour de la plage (AAAA-MM-JJ), requis sans postId
 * @param {string} [options.postId] restreint la remise à zéro à une seule publication
 * @param {boolean} [options.includeValidated=false] inclut les contenus déjà validés
 * @returns {Promise<number>} nombre de publications remises à zéro
 */
export async function resetGeneratedPosts(
  db,
  ownerId,
  { from, to, postId = null, includeValidated = false } = {}
) {
  if (!postId && (!from || !to)) {
    throw new Error('Plage de dates requise pour la remise à zéro.');
  }

  let q = db
    .from('editorial_posts')
    .update({ ...AI_FIELDS_RESET, updated_at: new Date().toISOString() })
    .eq('owner_id', ownerId)
    .eq('is_adhoc', false)
    .eq('platform', MODEL_PLATFORM)
    .eq('status', 'brouillon')
    // Une ligne jamais rédigée par l'IA n'a rien à remettre à zéro : on protège les saisies
    .not('ai_generated_at', 'is', null)
    .is('manual_edited_at', null);

  if (!includeValidated) q = q.is('reviewed_at', null);

  q = postId
    ? q.eq('id', postId)
    : q.gte('post_date', from).lte('post_date', to);

  const { data, error } = await q.select('id');
  if (error) throw new Error(`remise à zéro : ${error.message}`);
  return data?.length ?? 0;
}

/**
 * Remet à zéro toute une semaine (lundi au dimanche).
 * Les contenus validés sont protégés par défaut.
 */
export function resetGeneratedWeek(db, ownerId, weekStart, { includeValidated = false } = {}) {
  return resetGeneratedPosts(db, ownerId, {
    from: weekStart,
    to: endOfWeek(weekStart),
    includeValidated,
  });
}

/**
 * Remet à zéro une seule publication. Le brief modifié par l'utilisateur est conservé.
 * Les contenus validés sont inclus : le changement de brief a été confirmé côté interface.
 */
export function resetGeneratedPost(db, ownerId, postId) {
  return resetGeneratedPosts(db, ownerId, { postId, includeValidated: true });
}

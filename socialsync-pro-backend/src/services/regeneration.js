// socialsync-pro-backend/src/services/regeneration.js
// Remise à neuf du contenu généré par l'IA, sur une plage de jours.
// Ne touche jamais : publications publiées ou programmées, hors plan, saisies humaines (manual_edited_at).
// Un contenu validé n'est remis à neuf que si includeValidated est demandé explicitement,
// et ses déclinaisons avec lui.
import { endOfWeek } from './calendarBlocks.js';
import { isResettable } from './subjects.js';

const CHUNK = 200;
const SELECT = 'id, post_date, platform, status, reviewed_at, source_post_id, is_adhoc, manual_edited_at, ai_generated_at, ai_subject, caption';

const RESET_FIELDS = {
  caption: '',
  first_comment: '',
  tags: [],
  image_prompt: '',
  thumbnail_prompt: '',
  slides: [],
  script: '',
  script_parts: [],
  ai_generated_at: null,
  ai_subject: null,
  reviewed_at: null,
  gen_error: null,
  gen_error_at: null,
};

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

/**
 * Remet à neuf le contenu IA sur la plage (toutes plateformes).
 * Un contenu validé est conservé, sauf includeValidated. Ses déclinaisons le sont aussi.
 * Retourne { reset, skippedValidated }.
 */
export async function resetGeneratedPostsDetailed(
  db,
  ownerId,
  { from, to, postId = null, includeValidated = false } = {}
) {
  if (!postId && (!from || !to)) {
    throw new Error('Plage de dates requise pour la remise à zéro.');
  }

  const { data, error } = await candidatesQuery(db, ownerId, { from, to, postId });
  if (error) throw new Error(`remise à zéro (lecture) : ${error.message}`);

  const rows = (data || []).filter(isResettable);
  const validated = rows.filter((r) => r.reviewed_at);
  const kept = new Set();

  if (!includeValidated) {
    for (const r of validated) kept.add(r.id);
    // Une déclinaison d'un contenu conservé est conservée aussi
    for (const r of rows) {
      if (r.source_post_id && kept.has(r.source_post_id)) kept.add(r.id);
    }
  }

  const targets = rows.filter((r) => !kept.has(r.id)).map((r) => r.id);
  let reset = 0;

  for (let i = 0; i < targets.length; i += CHUNK) {
    const { data: done, error: uErr } = await db
      .from('editorial_posts')
      .update({ ...RESET_FIELDS, updated_at: new Date().toISOString() })
      .eq('owner_id', ownerId)
      .in('id', targets.slice(i, i + CHUNK))
      .select('id');
    if (uErr) throw new Error(`remise à zéro : ${uErr.message}`);
    reset += done?.length ?? 0;
  }

  return {
    reset,
    skippedValidated: includeValidated ? 0 : validated.length,
  };
}

export async function resetGeneratedPosts(db, ownerId, options) {
  const r = await resetGeneratedPostsDetailed(db, ownerId, options);
  return r.reset;
}

export function resetGeneratedWeek(db, ownerId, weekStart, { includeValidated = false } = {}) {
  return resetGeneratedPosts(db, ownerId, {
    from: weekStart,
    to: endOfWeek(weekStart),
    includeValidated,
  });
}

// Une seule publication : le brief modifié est conservé, le contenu validé est remplacé
// (le changement a été confirmé dans l'interface).
export function resetGeneratedPost(db, ownerId, postId) {
  return resetGeneratedPosts(db, ownerId, { postId, includeValidated: true });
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

// Aperçu avant confirmation : combien de contenus seraient remis à neuf, et ce qui est protégé.
export async function previewReset(db, ownerId, { from, to }) {
  const { data, error } = await db
    .from('editorial_posts')
    .select('status, is_adhoc, reviewed_at, manual_edited_at, ai_generated_at, ai_subject, caption')
    .eq('owner_id', ownerId)
    .gte('post_date', from)
    .lte('post_date', to);
  if (error) throw new Error(`aperçu : ${error.message}`);

  const rows = data || [];
  const resettable = rows.filter(isResettable);
  return {
    total: resettable.length,
    validated: resettable.filter((r) => r.reviewed_at).length,
    scheduled: rows.filter((r) => r.status === 'programme').length,
    published: rows.filter((r) => r.status === 'publie').length,
    manualEdited: rows.filter((r) => r.manual_edited_at).length,
  };
}

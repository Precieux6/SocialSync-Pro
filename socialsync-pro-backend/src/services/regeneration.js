// socialsync-pro-backend/src/services/regeneration.js
// Remise à neuf du contenu généré par l'IA.
// Règle : un contenu est remis à neuf quand son sujet change (ai_subject différent du sujet actuel),
// ou lorsque le brief est modifié en « changement de fond » (resetGeneratedPost, appelé par calendar.js).
// Ne touche jamais : publications publiées ou programmées, hors plan, shorts (is_short),
// saisies humaines (manual_edited_at). Le brief saisi à la main (brief_manual_at) n'est jamais effacé.
import { endOfWeek } from './calendarBlocks.js';
import { isResettable, isStale, loadSubjectResolver } from './subjects.js';

const CHUNK = 200;
const SELECT =
  'id, post_date, platform, status, reviewed_at, source_post_id, is_adhoc, is_short, manual_edited_at, ai_generated_at, ai_subject, caption, brief_manual_at';

// Contenu effacé. Le sujet (ai_subject) est volontairement CONSERVÉ : il permet de détecter
// qu'un contenu a été écrit pour un autre sujet. L'effacer rendait le contenu invisible au contrôle.
// La validation (reviewed_at) est retirée : un contenu réécrit doit être relu.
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
    .eq('is_short', false)
    .is('manual_edited_at', null);
  q = postId ? q.eq('id', postId) : q.gte('post_date', from).lte('post_date', to);
  return q;
}

/**
 * Remet à neuf le contenu IA dont le sujet a changé sur la plage.
 * Un contenu validé est réécrit seulement si son sujet a changé (ou si includeValidated est demandé).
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
  const subjectOf = from && to
    ? await loadSubjectResolver(db, ownerId, from, to)
    : () => null;

  const targets = rows.filter(
    (r) => includeValidated || !r.reviewed_at || isStale(r, subjectOf(r.post_date))
  );
  const targetIds = new Set(targets.map((r) => r.id));
  const skippedValidated = rows.filter((r) => r.reviewed_at && !targetIds.has(r.id)).length;

  let reset = 0;
  const ids = [...targetIds];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const now = new Date().toISOString();

    const { data: done, error: uErr } = await db
      .from('editorial_posts')
      .update({ ...RESET_FIELDS, updated_at: now })
      .eq('owner_id', ownerId)
      .in('id', chunk)
      .select('id');
    if (uErr) throw new Error(`remise à zéro : ${uErr.message}`);
    reset += done?.length ?? 0;

    // Le brief écrit par l'IA est effacé, sauf s'il a été saisi à la main.
    // Sans cela, la légende était réécrite à partir de l'ancien brief.
    const { error: bErr } = await db
      .from('editorial_posts')
      .update({ brief: '', updated_at: now })
      .eq('owner_id', ownerId)
      .in('id', chunk)
      .is('brief_manual_at', null);
    if (bErr) throw new Error(`remise à zéro du brief : ${bErr.message}`);
  }

  return { reset, skippedValidated };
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

// Une seule publication : remise à neuf dans tous les cas (action confirmée côté interface).
// Appelée par calendar.js lors d'un changement de fond du brief.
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
    .select('status, is_adhoc, is_short, reviewed_at, manual_edited_at, ai_generated_at, ai_subject, caption')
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
    shortsProtected: rows.filter((r) => r.is_short).length,
  };
}

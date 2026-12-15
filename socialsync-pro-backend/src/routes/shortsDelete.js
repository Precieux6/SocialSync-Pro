// socialsync-pro-backend/src/routes/shortsDelete.js
// Suppression des shorts depuis l'interface. Montée sous /api/shorts (requireAuth déjà appliqué).
//  - DELETE /api/shorts/post/:postId        : supprime le short entier (toutes les lignes réseau
//                                             qui partagent le même clip), puis le fichier.
//  - DELETE /api/shorts/post/:postId/video  : retire seulement le fichier ; les textes restent en brouillon.
// Lectures et écritures passent par req.db (RLS) et par l'espace actif (req.ownerId).
// Ordre : fichier d'abord (suppression idempotente), lignes ensuite. Un échec au milieu
// est repris par un nouvel appel, sans perte.
import express from 'express';
import { requireRole } from '../middleware/auth.js';
import { assertOwnedKey, deleteR2Object, resolveR2Target } from '../services/r2Storage.js';

const router = express.Router();

const WRITE = requireRole('Propriétaire', 'Éditeur', 'Community Manager');
const SHORT_FORMAT = 'Vidéo courte';
const LOCKED_STATUSES = ['programme', 'en_cours', 'publie'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fail = (status, message) => Object.assign(new Error(message), { status });

function sendError(res, where, err) {
  const status = err?.status || 500;
  if (status >= 500) console.error(`${where} :`, err);
  return res.status(status).json({ success: false, error: err?.message || 'Erreur serveur.' });
}

// Lignes du même short : même espace et même clip. Sans clip, seule la ligne demandée.
async function loadShortGroup(req, postId) {
  const { data: post, error } = await req.db
    .from('editorial_posts')
    .select('id, owner_id, format, video_url')
    .eq('id', postId)
    .eq('owner_id', req.ownerId)
    .maybeSingle();
  if (error) throw fail(500, error.message);
  if (!post) throw fail(404, 'Publication introuvable dans cet espace.');
  if (post.format !== SHORT_FORMAT) throw fail(400, "Cette publication n'est pas un short.");

  let query = req.db
    .from('editorial_posts')
    .select('id, status, video_url')
    .eq('owner_id', req.ownerId)
    .eq('format', SHORT_FORMAT);
  query = post.video_url ? query.eq('video_url', post.video_url) : query.eq('id', post.id);

  const { data: rows, error: gErr } = await query;
  if (gErr) throw fail(500, gErr.message);

  const ids = [...new Set([post.id, ...(rows || []).map((r) => r.id)])];
  return { post, rows: rows || [], ids };
}

function assertUnlocked(rows) {
  const locked = rows.filter((r) => LOCKED_STATUSES.includes(r.status));
  if (locked.length) {
    throw fail(
      409,
      `Ce short est programmé, en cours de publication ou publié sur ${locked.length} réseau(x). Annulez la programmation avant de le supprimer.`
    );
  }
}

// Vrai si une autre publication de l'espace, hors du groupe, utilise encore ce clip.
async function clipReferencedElsewhere(req, videoUrl, groupIds) {
  const { count, error } = await req.db
    .from('editorial_posts')
    .select('id', { count: 'exact', head: true })
    .eq('owner_id', req.ownerId)
    .eq('video_url', videoUrl)
    .not('id', 'in', `(${groupIds.join(',')})`);
  if (error) throw fail(500, error.message);
  return (count ?? 0) > 0;
}

async function removeClipFile(ownerId, videoUrl) {
  const target = resolveR2Target(videoUrl);
  if (!target) throw fail(422, 'Référence vidéo non reconnue : fichier non supprimé.');
  assertOwnedKey(target, ownerId);
  await deleteR2Object(target);
}

// DELETE /api/shorts/post/:postId : supprime le short entier
router.delete('/post/:postId', WRITE, async (req, res) => {
  if (!UUID_RE.test(req.params.postId)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const { post, rows, ids } = await loadShortGroup(req, req.params.postId);
    assertUnlocked(rows);

    let clipDeleted = false;
    let clipKept = false;
    if (post.video_url) {
      if (await clipReferencedElsewhere(req, post.video_url, ids)) {
        clipKept = true;
      } else {
        await removeClipFile(req.ownerId, post.video_url);
        clipDeleted = true;
      }
    }

    const { data: deletedRows, error: dErr } = await req.db
      .from('editorial_posts')
      .delete()
      .eq('owner_id', req.ownerId)
      .in('id', ids)
      .select('id');
    if (dErr) throw fail(500, dErr.message);
    if ((deletedRows || []).length !== ids.length) {
      throw fail(409, 'Suppression partielle : certaines lignes n\'ont pas pu être supprimées. Relancez l\'opération.');
    }

    return res.json({ success: true, deleted: ids.length, clipDeleted, clipKept });
  } catch (err) {
    return sendError(res, 'shorts/delete', err);
  }
});

// DELETE /api/shorts/post/:postId/video : retire le fichier, garde les textes
router.delete('/post/:postId/video', WRITE, async (req, res) => {
  if (!UUID_RE.test(req.params.postId)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const { post, rows, ids } = await loadShortGroup(req, req.params.postId);
    assertUnlocked(rows);

    if (!post.video_url) {
      return res.json({ success: true, detached: 0, clipDeleted: false });
    }

    const shared = await clipReferencedElsewhere(req, post.video_url, ids);
    if (!shared) await removeClipFile(req.ownerId, post.video_url);

    const { data: detachedRows, error: uErr } = await req.db
      .from('editorial_posts')
      .update({ video_url: null, updated_at: new Date().toISOString() })
      .eq('owner_id', req.ownerId)
      .in('id', ids)
      .select('id');
    if (uErr) throw fail(500, uErr.message);

    return res.json({
      success: true,
      detached: (detachedRows || []).length,
      clipDeleted: !shared,
    });
  } catch (err) {
    return sendError(res, 'shorts/delete-video', err);
  }
});

export default router;

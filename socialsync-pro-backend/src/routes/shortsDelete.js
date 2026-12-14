// socialsync-pro-backend/src/routes/shortsDelete.js
// Permet au bouton « Supprimer » de l'interface de retirer un short ou sa vidéo associée
// (suppression sur Cloudflare R2 + nettoyage Supabase, même si le fichier R2 n'existe plus).
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { deleteR2VideoSafe } from '../services/r2Storage.js';

const router = express.Router();

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

/**
 * DELETE /api/shorts/:postId/video
 * Détache la vidéo d'un short (ou d'un groupe de shorts partageant la même URL) et la supprime de R2.
 */
router.delete('/:postId/video', async (req, res) => {
  try {
    const { postId } = req.params;
    const ownerId = req.user?.id || req.body?.owner_id || req.query?.owner_id;

    let query = db
      .from('editorial_posts')
      .select('id, owner_id, video_url, format')
      .eq('id', postId);
    if (ownerId) query = query.eq('owner_id', ownerId);

    const { data: post, error: fErr } = await query.maybeSingle();
    if (fErr) return res.status(500).json({ error: fErr.message });
    if (!post) return res.status(404).json({ error: 'Publication introuvable.' });

    const videoUrl = post.video_url;
    if (videoUrl) {
      await deleteR2VideoSafe(videoUrl);

      // Si d'autres réseaux partagent exactement la même vidéo courte, on la détache partout
      await db
        .from('editorial_posts')
        .update({ video_url: null })
        .eq('owner_id', post.owner_id)
        .eq('video_url', videoUrl);
    }

    return res.json({ ok: true, removedVideoUrl: videoUrl || null });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Erreur lors de la suppression de la vidéo.' });
  }
});

/**
 * DELETE /api/shorts/:postId
 * Supprime complètement la ligne du short dans Supabase et supprime le fichier sur R2
 * s'il n'est plus utilisé par aucun autre réseau.
 */
router.delete('/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    const ownerId = req.user?.id || req.body?.owner_id || req.query?.owner_id;

    let query = db
      .from('editorial_posts')
      .select('id, owner_id, video_url, format')
      .eq('id', postId);
    if (ownerId) query = query.eq('owner_id', ownerId);

    const { data: post, error: fErr } = await query.maybeSingle();
    if (fErr) return res.status(500).json({ error: fErr.message });
    if (!post) return res.status(404).json({ error: 'Publication introuvable.' });

    const { error: dErr } = await db
      .from('editorial_posts')
      .delete()
      .eq('id', post.id);
    if (dErr) return res.status(500).json({ error: dErr.message });

    if (post.video_url) {
      const { count } = await db
        .from('editorial_posts')
        .select('id', { count: 'exact', head: true })
        .eq('owner_id', post.owner_id)
        .eq('video_url', post.video_url);

      if (!count || count === 0) {
        await deleteR2VideoSafe(post.video_url);
      }
    }

    return res.json({ ok: true, deletedPostId: post.id });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Erreur lors de la suppression du short.' });
  }
});

export default router;

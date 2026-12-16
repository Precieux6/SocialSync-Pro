// socialsync-pro-backend/src/routes/videos.js
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { VIDEO_FORMATS } from '../config/formats.js';

const router = express.Router();
const DEFAULT_VIDEO_BUCKET = process.env.SUPABASE_VIDEO_BUCKET || 'videos';

function getServiceStorageClient() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function extractStoragePath(videoUrl, bucket = DEFAULT_VIDEO_BUCKET) {
  if (!videoUrl) return null;
  try {
    const parsed = new URL(videoUrl);
    const match = parsed.pathname.match(
      /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/
    );
    if (match && decodeURIComponent(match[1]) === bucket) {
      return decodeURIComponent(match[2]);
    }
  } catch {
    // Si videoUrl est déjà un chemin relatif
  }
  const clean = String(videoUrl).replace(/^\/+/, '');
  return clean.startsWith(`${bucket}/`) ? clean.slice(bucket.length + 1) : clean;
}

// État de rédaction lisible par l'interface
const stateOf = (p) => {
  if (!p.ai_generated_at) return 'attente';
  if (!p.reviewed_at) return 'a_valider';
  return 'valide';
};

// Titre : le brief, sinon la première ligne de la légende, sinon le format
const titleOf = (p) => {
  const brief = String(p.brief || '').trim();
  if (brief) return brief;
  const firstLine = String(p.caption || '').split('\n')[0].trim();
  return firstLine || p.format;
};

// GET /api/videos/to-film : vidéos à tourner de l'espace actif, lues dans editorial_posts.
// Les shorts sont exclus : ils sont déjà produits à partir de la vidéo longue, sans tournage.
router.get('/to-film', async (req, res) => {
  try {
    const { data, error } = await req.db
      .from('editorial_posts')
      .select('id, post_date, format, platform, brief, caption, script, status, video_url, ai_generated_at, reviewed_at')
      .eq('owner_id', req.ownerId)
      .eq('is_adhoc', false)
      .eq('is_short', false)
      .in('format', VIDEO_FORMATS)
      .neq('status', 'publie')
      .order('post_date', { ascending: true });
    if (error) return res.status(500).json({ success: false, error: error.message });

    const client = getServiceStorageClient() || req.db;

    const videos = await Promise.all(
      (data || []).map(async (p) => {
        let signedVideoUrl = p.video_url || null;
        const storagePath = extractStoragePath(p.video_url, DEFAULT_VIDEO_BUCKET);
        if (storagePath) {
          const { data: signed } = await client.storage
            .from(DEFAULT_VIDEO_BUCKET)
            .createSignedUrl(storagePath, 900);
          if (signed?.signedUrl) signedVideoUrl = signed.signedUrl;
        }

        return {
          id: p.id,
          format: p.format,
          status: p.status,
          title: titleOf(p),
          release_date: p.post_date,
          script: p.script || '',
          video_url: p.video_url || null,
          signed_video_url: signedVideoUrl,
          content_state: stateOf(p),
        };
      })
    );

    res.json({ success: true, count: videos.length, videos });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;

// socialsync-pro-backend/src/routes/shorts.js
// Découpe à la demande : bouton manuel. La création du job et le déclenchement sont dans services/shortsJobs.js.
import express from 'express';
import { createLimiter } from '../config/rateLimit.js';
import { requireRole } from '../middleware/auth.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';
import { startShortsJob } from '../services/shortsJobs.js';

const router = express.Router();

const LONG_FORMAT = 'Vidéo long format';
const WRITE = requireRole('Propriétaire', 'Éditeur', 'Community Manager');
const READ = requireRole('Propriétaire', 'Éditeur', 'Community Manager', 'Relecteur / Client');
const ACTIVE = ['queued', 'running'];
// Au-delà de ces délais, un job resté bloqué est marqué en échec
const STALE_QUEUED_MS = 15 * 60_000;
const STALE_RUNNING_MS = 45 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 20 demandes de découpe par heure et par utilisateur. Partagé entre instances via Upstash.
const startLimiter = createLimiter({
  name: 'shorts-start',
  limit: 20,
  windowMs: 60 * 60_000,
  keyGenerator: (req) => req.user?.id ?? req.ip,
  message: 'Trop de demandes de découpe. Réessayez plus tard.',
});

const SHORT_STATUS = { ACTIVE: 409, LIMIT: 429, NO_KEY: 400, DB: 500, DISPATCH: 502 };

const serverError = (res, where, err) => {
  console.error(`${where} :`, err);
  return res.status(500).json({ success: false, error: 'Erreur serveur. Réessayez plus tard.' });
};

// Retrouve la publication à découper. Une même vidéo existe sur plusieurs lignes (une par réseau) :
// on travaille sur la ligne Instagram, qui sert de référence pour le modèle.
async function resolveLongPost(req, postId) {
  const { data: post, error } = await req.db
    .from('editorial_posts')
    .select('id, owner_id, post_date, format, video_url, platform')
    .eq('id', postId)
    .eq('owner_id', req.ownerId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!post) return { status: 404, error: 'Publication introuvable.' };
  if (post.format !== LONG_FORMAT) {
    return { status: 400, error: 'Seule une « Vidéo long format » peut être découpée en shorts.' };
  }
  if (!post.video_url || !String(post.video_url).startsWith('r2://')) {
    return { status: 400, error: 'Vidéo absente ou non stockée sur R2 : redéposez-la avant de créer les shorts.' };
  }

  const { data: siblings, error: sErr } = await req.db
    .from('editorial_posts')
    .select('id, platform')
    .eq('owner_id', req.ownerId)
    .eq('format', LONG_FORMAT)
    .eq('post_date', post.post_date)
    .eq('video_url', post.video_url);
  if (sErr) throw new Error(sErr.message);

  const main = (siblings || []).find((s) => s.platform === 'instagram') || post;
  return { post: main };
}

// Marque en échec les jobs restés bloqués (workflow jamais démarré, ou interrompu brutalement)
async function expireStaleJobs(ownerId) {
  const admin = getSupabaseAdmin();
  const { data: jobs, error } = await admin
    .from('shorts_jobs')
    .select('id, status, created_at, started_at')
    .eq('owner_id', ownerId)
    .in('status', ACTIVE);
  if (error) throw new Error(error.message);

  const now = Date.now();
  for (const job of jobs || []) {
    const isRunning = job.status === 'running';
    const since = Date.parse(isRunning ? job.started_at || job.created_at : job.created_at);
    const limit = isRunning ? STALE_RUNNING_MS : STALE_QUEUED_MS;
    if (now - since > limit) {
      await admin
        .from('shorts_jobs')
        .update({
          status: 'failed',
          finished_at: new Date(now).toISOString(),
          error: isRunning
            ? 'Délai dépassé : le traitement ne s\'est pas terminé. Relancez la découpe.'
            : 'Le workflow n\'a pas démarré dans le délai prévu. Vérifiez GitHub Actions puis relancez.',
        })
        .eq('id', job.id)
        .eq('owner_id', ownerId)
        .in('status', ACTIVE);
    }
  }
}

// GET /api/shorts/post/:postId : derniers jobs de découpe de la vidéo
router.get('/post/:postId', READ, async (req, res) => {
  if (!UUID_RE.test(req.params.postId)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const resolved = await resolveLongPost(req, req.params.postId);
    if (resolved.error) return res.status(resolved.status).json({ success: false, error: resolved.error });

    await expireStaleJobs(req.ownerId);

    const { data, error } = await req.db
      .from('shorts_jobs')
      .select('id, status, error, result, created_at, started_at, finished_at')
      .eq('owner_id', req.ownerId)
      .eq('post_id', resolved.post.id)
      .order('created_at', { ascending: false })
      .limit(5);
    if (error) return serverError(res, 'shorts/list', error);

    const jobs = data || [];
    res.json({
      success: true,
      postId: resolved.post.id,
      jobs,
      active: jobs.some((j) => ACTIVE.includes(j.status)),
    });
  } catch (err) {
    serverError(res, 'shorts/list (global)', err);
  }
});

// POST /api/shorts/post/:postId : lance une découpe manuelle
router.post('/post/:postId', WRITE, startLimiter, async (req, res) => {
  if (!UUID_RE.test(req.params.postId)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const resolved = await resolveLongPost(req, req.params.postId);
    if (resolved.error) return res.status(resolved.status).json({ success: false, error: resolved.error });

    await expireStaleJobs(req.ownerId);

    const result = await startShortsJob({
      db: req.db,
      ownerId: req.ownerId,
      postId: resolved.post.id,
      requestedBy: req.user.id,
    });

    if (!result.started) {
      return res.status(SHORT_STATUS[result.code] || 500).json({ success: false, error: result.error });
    }

    res.status(202).json({
      success: true,
      jobId: result.jobId,
      message: 'Découpe lancée. Les shorts apparaîtront en brouillon à valider dans le calendrier.',
    });
  } catch (err) {
    serverError(res, 'shorts/start (global)', err);
  }
});

export default router;

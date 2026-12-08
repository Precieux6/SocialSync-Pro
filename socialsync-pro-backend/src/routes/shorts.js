// socialsync-pro-backend/src/routes/shorts.js
// Découpe à la demande : tout membre autorisé de l'espace peut lancer la création de shorts
// depuis une « Vidéo long format ». Le backend valide la demande, crée un job puis déclenche
// le workflow GitHub shorts.yml. Le traitement lourd (Gemini, ffmpeg, Claude) n'est pas exécuté ici.
import express from 'express';
import { createLimiter } from '../config/rateLimit.js';
import { requireRole } from '../middleware/auth.js';
import { decryptSecret } from '../utils/crypto.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';

const router = express.Router();

const LONG_FORMAT = 'Vidéo long format';
const WRITE = requireRole('Propriétaire', 'Éditeur', 'Community Manager');
const READ = requireRole('Propriétaire', 'Éditeur', 'Community Manager', 'Relecteur / Client');
const ACTIVE = ['queued', 'running'];
// Nombre maximal de découpes simultanées pour un espace (chaque découpe consomme Gemini et Claude)
const MAX_ACTIVE_PER_SPACE = 3;
// Au-delà de ces délais, un job resté bloqué est marqué en échec
const STALE_QUEUED_MS = 15 * 60_000;
const STALE_RUNNING_MS = 45 * 60_000;
const GH_API = 'https://api.github.com';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 20 demandes de découpe par heure et par utilisateur. Partagé entre instances via Upstash.
const startLimiter = createLimiter({
  name: 'shorts-start',
  limit: 20,
  windowMs: 60 * 60_000,
  keyGenerator: (req) => req.user?.id ?? req.ip,
  message: 'Trop de demandes de découpe. Réessayez plus tard.',
});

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

// Déclenche le workflow GitHub pour un job précis
async function dispatchWorkflow(jobId) {
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  const workflow = process.env.GITHUB_SHORTS_WORKFLOW || 'shorts.yml';
  const ref = process.env.GITHUB_SHORTS_REF || 'main';
  if (!repo || !token) {
    throw new Error('déclenchement GitHub non configuré (GITHUB_REPO ou GITHUB_DISPATCH_TOKEN absent)');
  }

  const res = await fetch(`${GH_API}/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'socialsync-pro',
    },
    body: JSON.stringify({ ref, inputs: { job_id: jobId } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`GitHub a refusé le déclenchement (HTTP ${res.status}) ${detail.slice(0, 200)}`);
  }
}

// GET /api/shorts/post/:postId : derniers jobs de découpe de la vidéo (lecture pour tous les membres)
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

// POST /api/shorts/post/:postId : crée un job de découpe et déclenche le traitement
router.post('/post/:postId', WRITE, startLimiter, async (req, res) => {
  if (!UUID_RE.test(req.params.postId)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const resolved = await resolveLongPost(req, req.params.postId);
    if (resolved.error) return res.status(resolved.status).json({ success: false, error: resolved.error });
    const postId = resolved.post.id;
    const ownerId = req.ownerId;

    await expireStaleJobs(ownerId);

    // Une seule découpe active par vidéo
    const { data: same, error: sErr } = await req.db
      .from('shorts_jobs')
      .select('id')
      .eq('owner_id', ownerId)
      .eq('post_id', postId)
      .in('status', ACTIVE)
      .limit(1);
    if (sErr) return serverError(res, 'shorts/same', sErr);
    if (same?.length) {
      return res.status(409).json({ success: false, error: 'Une découpe est déjà en cours pour cette vidéo.' });
    }

    // Limite d'espace : protège le budget Gemini et Claude
    const { count, error: cErr } = await req.db
      .from('shorts_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('owner_id', ownerId)
      .in('status', ACTIVE);
    if (cErr) return serverError(res, 'shorts/count', cErr);
    if ((count ?? 0) >= MAX_ACTIVE_PER_SPACE) {
      return res.status(429).json({
        success: false,
        error: `${MAX_ACTIVE_PER_SPACE} découpes sont déjà en cours dans cet espace. Patientez avant d'en lancer une autre.`,
      });
    }

    // La clé Claude de l'espace doit être lisible avant de lancer un traitement coûteux
    const { data: encrypted, error: kErr } = await req.db.rpc('get_space_ai_key', { p_owner: ownerId });
    if (kErr) return serverError(res, 'shorts/key', kErr);
    if (!decryptSecret(encrypted)) {
      return res.status(400).json({
        success: false,
        error: 'Aucune clé Claude valide pour cet espace. Le propriétaire doit la renseigner dans Mon profil.',
      });
    }

    const { data: job, error: iErr } = await req.db
      .from('shorts_jobs')
      .insert([{ owner_id: ownerId, post_id: postId, requested_by: req.user.id, status: 'queued' }])
      .select('id, status, created_at')
      .single();
    if (iErr) return serverError(res, 'shorts/insert', iErr);

    try {
      await dispatchWorkflow(job.id);
    } catch (err) {
      await getSupabaseAdmin()
        .from('shorts_jobs')
        .update({
          status: 'failed',
          finished_at: new Date().toISOString(),
          error: `Déclenchement impossible : ${err.message}`,
        })
        .eq('id', job.id);
      return res.status(502).json({ success: false, error: `Déclenchement impossible : ${err.message}` });
    }

    res.status(202).json({
      success: true,
      job,
      message: 'Découpe lancée. Les shorts apparaîtront en brouillon à valider dans le calendrier.',
    });
  } catch (err) {
    serverError(res, 'shorts/start (global)', err);
  }
});

export default router;

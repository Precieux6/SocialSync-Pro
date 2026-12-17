// socialsync-pro-backend/src/routes/shorts.js
// Découpe à la demande : lecture de la progression et des shorts planifiés (GET),
// création d'un job avec les jours choisis pour cette vidéo (POST).
// La progression est écrite par scripts/make-shorts.mjs.
import express from 'express';
import { createLimiter } from '../config/rateLimit.js';
import { requireRole } from '../middleware/auth.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';
import { startShortsJob } from '../services/shortsJobs.js';
import { normalizeShortsPlan, SHORTS_MAX_PER_WEEK } from '../config/shortsPlan.js';

const router = express.Router();

const LONG_FORMAT = 'Vidéo long format';
const WRITE = requireRole('Propriétaire', 'Éditeur', 'Community Manager');
const READ = requireRole('Propriétaire', 'Éditeur', 'Community Manager', 'Relecteur / Client');
const ACTIVE = ['queued', 'running'];
const STALE_QUEUED_MS = 15 * 60_000;
const STALE_RUNNING_MS = 45 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const startLimiter = createLimiter({
  name: 'shorts-start',
  limit: 20,
  windowMs: 60 * 60_000,
  keyGenerator: (req) => req.user?.id ?? req.ip,
  message: 'Trop de demandes de découpe. Réessayez plus tard.',
});

const SHORT_STATUS = {
  ACTIVE: 409,
  LIMIT: 429,
  NO_KEY: 400,
  NOT_CONFIGURED: 409,
  PLAN: 400,
  DB: 500,
  DISPATCH: 502,
};

const serverError = (res, where, err) => {
  console.error(`${where} :`, err);
  return res.status(500).json({ success: false, error: 'Erreur serveur. Réessayez plus tard.' });
};

// Jours choisis : liste de 1 à SHORTS_MAX_PER_WEEK entiers, de 0 (lundi) à 6 (dimanche).
// Retourne null si le champ est absent (le plan de l'équipe s'applique alors).
function parseDays(raw) {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > SHORTS_MAX_PER_WEEK) {
    throw Object.assign(new Error(`Choisissez entre 1 et ${SHORTS_MAX_PER_WEEK} jours de diffusion.`), { code: 'DAYS' });
  }
  const days = [...new Set(raw.map(Number))];
  if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw Object.assign(new Error('Jour invalide : utilisez 0 (lundi) à 6 (dimanche).'), { code: 'DAYS' });
  }
  return days.sort((a, b) => a - b);
}

// Vidéo longue source. Les publications « frères » (même vidéo, même jour, hors shorts) sont
// recherchées pour retrouver la ligne de référence ; les shorts déjà produits n'entrent pas dans ce calcul.
async function resolveLongPost(req, postId) {
  const { data: post, error } = await req.db
    .from('editorial_posts')
    .select('id, owner_id, post_date, format, video_url, platform, is_short')
    .eq('id', postId)
    .eq('owner_id', req.ownerId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!post) return { status: 404, error: 'Publication introuvable.' };
  if (post.is_short || post.format !== LONG_FORMAT) {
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
    .eq('is_short', false)
    .eq('post_date', post.post_date)
    .eq('video_url', post.video_url);
  if (sErr) throw new Error(sErr.message);

  const main = (siblings || []).find((s) => s.platform === 'instagram') || post;
  return { post: main };
}

// Jours de diffusion suggérés : ceux du plan de l'équipe (lecture par le client administrateur,
// car un membre ne lit pas owner_settings)
async function suggestedDaysOf(ownerId) {
  const { data, error } = await getSupabaseAdmin()
    .from('owner_settings')
    .select('shorts_plan')
    .eq('owner_id', ownerId)
    .maybeSingle();
  if (error || !data?.shorts_plan) return { configured: false, days: [] };
  try {
    const plan = normalizeShortsPlan(data.shorts_plan);
    const days = [...new Set(plan.slots.map((s) => s.weekday))].sort((a, b) => a - b);
    return { configured: true, days };
  } catch {
    return { configured: false, days: [] };
  }
}

// Marque en échec les jobs restés bloqués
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
          step: isRunning ? 'Délai dépassé' : 'Démarrage jamais effectué',
          failed_step: isRunning ? 'traitement' : 'démarrage',
          error: isRunning
            ? "Délai dépassé : le traitement ne s'est pas terminé. Relancez la découpe."
            : "Le workflow n'a pas démarré dans le délai prévu. Vérifiez GitHub Actions puis relancez.",
        })
        .eq('id', job.id)
        .eq('owner_id', ownerId)
        .in('status', ACTIVE);
    }
  }
}

// GET /api/shorts/post/:postId : progression, shorts déjà planifiés pour cette vidéo, jours suggérés
router.get('/post/:postId', READ, async (req, res) => {
  if (!UUID_RE.test(req.params.postId)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const resolved = await resolveLongPost(req, req.params.postId);
    if (resolved.error) return res.status(resolved.status).json({ success: false, error: resolved.error });

    await expireStaleJobs(req.ownerId);

    const [jobsRes, plannedRes, suggested] = await Promise.all([
      req.db
        .from('shorts_jobs')
        .select('id, status, progress, step, failed_step, events, error, result, created_at, started_at, finished_at')
        .eq('owner_id', req.ownerId)
        .eq('post_id', resolved.post.id)
        .order('created_at', { ascending: false })
        .limit(5),
      req.db
        .from('editorial_posts')
        .select('id, post_date, platform, status, video_url')
        .eq('owner_id', req.ownerId)
        .eq('source_post_id', resolved.post.id)
        .eq('is_short', true)
        .order('post_date', { ascending: true }),
      suggestedDaysOf(req.ownerId),
    ]);
    if (jobsRes.error) return serverError(res, 'shorts/list', jobsRes.error);
    if (plannedRes.error) return serverError(res, 'shorts/planned', plannedRes.error);

    const jobs = jobsRes.data || [];
    const current = jobs[0] || null;
    res.json({
      success: true,
      postId: resolved.post.id,
      jobs,
      active: jobs.some((j) => ACTIVE.includes(j.status)),
      current: current
        ? {
            id: current.id,
            status: current.status,
            progress: current.progress ?? 0,
            step: current.step,
            failedStep: current.failed_step,
            error: current.error,
            events: (current.events || []).slice(-60),
          }
        : null,
      plannedShorts: plannedRes.data || [],
      suggestedDays: suggested.days,
      teamPlanConfigured: suggested.configured,
    });
  } catch (err) {
    serverError(res, 'shorts/list (global)', err);
  }
});

// POST /api/shorts/post/:postId : lance une découpe avec les jours choisis pour cette vidéo.
// Corps optionnel : { days: [0, 3, 6] }. Sans days, le plan de l'équipe s'applique.
router.post('/post/:postId', WRITE, startLimiter, async (req, res) => {
  if (!UUID_RE.test(req.params.postId)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }

  let days;
  try {
    days = parseDays(req.body?.days);
  } catch (err) {
    return res.status(400).json({ success: false, code: err.code, error: err.message });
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
      days,
    });

    if (!result.started) {
      return res.status(SHORT_STATUS[result.code] || 500).json({ success: false, code: result.code, error: result.error });
    }

    res.status(202).json({
      success: true,
      jobId: result.jobId,
      days: days ?? null,
      message: 'Découpe lancée. Les shorts seront placés sur les jours choisis dès la fin du traitement.',
    });
  } catch (err) {
    serverError(res, 'shorts/start (global)', err);
  }
});

export default router;

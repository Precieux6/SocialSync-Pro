// socialsync-pro-backend/src/routes/ai.js
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { createLimiter } from '../config/rateLimit.js';
import { decryptSecret } from '../utils/crypto.js';
import { requireRole } from '../middleware/auth.js';
import { endOfWeek, isWeekStart } from '../services/calendarBlocks.js';
import { runContentAutomation, runWeekStep } from '../services/contentPlanner.js';
import { currentSubjectFor } from '../services/subjects.js';
import { proposeWeekThemes } from '../services/themeProposals.js';
import { genOpensOn, genClosesOn, isGenerationOpen, isBriefOpen, opensOnLabel, closesOnLabel } from '../services/generationWindow.js';
import {
  generateCaptionFromScript,
  isRunning,
  loadCtas,
  loadJournal,
} from '../services/captionFromScript.js';

const router = express.Router();
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const WRITE_ROLES = ['Propriétaire', 'Éditeur', 'Community Manager'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Plan Hobby : 60 s maximum par fonction
const MANUAL_BUDGET_MS = 45_000;
const WEEK_STEP_BUDGET_MS = 40_000;
const CAPTION_BUDGET_MS = 45_000;
const PROPOSE_BUDGET_MS = 50_000;

// Limite par utilisateur. Le suivi (/status, /journal) n'est pas compté.
const aiLimiter = createLimiter({
  name: 'ai',
  limit: 300,
  windowMs: 60 * 60 * 1000,
  keyGenerator: (req) => req.user?.id ?? req.ip,
  message: "Trop de requêtes vers l'IA, veuillez réessayer plus tard.",
});
router.use((req, res, next) => {
  const polling = req.method === 'GET'
    && (req.path === '/status' || /^\/posts\/[^/]+\/journal$/.test(req.path));
  if (polling) return next();
  return aiLimiter(req, res, next);
});

// Nettoie une saisie utilisateur avant de l'insérer dans un prompt
const clean = (value, max) => String(value ?? '').replace(/[\r\n"]+/g, ' ').trim().slice(0, max);

// Clé et calendrier de référence de l'espace actif, via les fonctions SQL (un membre ne lit pas owner_settings).
// Le calendrier est facultatif : son absence ne bloque aucune rédaction, il est simplement omis.
async function loadSpaceAiConfig(req) {
  const { data: encrypted, error: kErr } = await req.db.rpc('get_space_ai_key', { p_owner: req.ownerId });
  if (kErr) throw new Error('Accès à la configuration IA refusé.');

  const apiKey = decryptSecret(encrypted);
  if (!apiKey) {
    return { error: 'Aucune clé Claude valide pour cet espace. Le propriétaire doit la renseigner dans Mon profil.' };
  }

  const { data: ref, error: rErr } = await req.db.rpc('get_space_reference_calendar', { p_owner: req.ownerId });
  if (rErr) throw new Error('Lecture du calendrier de référence refusée.');

  const reference = ref?.content ? String(ref.content).slice(0, 100000) : null;
  return { apiKey, reference };
}

// Moyenne des durées de rédaction par publication
function averageDuration(rows) {
  const durations = rows
    .map((r) => r.gen_duration_ms)
    .filter((d) => Number.isFinite(d) && d > 0);
  if (!durations.length) return null;
  return Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
}

// POST /api/ai/posts/:id/caption
// Légende écrite à partir du script (ou du brief), contrôlée (sujet, anti-doublon, longueur).
// Le suivi est enregistré dans gen_journal et lu par GET /posts/:id/journal.
// Un échec métier renvoie 200 avec ok = false : le journal explique la cause.
// Une légende déjà remplie au sujet inchangé est conservée : la réponse porte alors reason = 'KEPT'.
router.post('/posts/:id/caption', requireRole(...WRITE_ROLES), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }

  try {
    const { data: post, error } = await req.db
      .from('editorial_posts')
      .select('id, post_date, format, brief, script, status, gen_journal')
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!post) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    if (post.status === 'publie') {
      return res.status(409).json({ success: false, error: 'Publication déjà publiée : la légende ne peut plus être modifiée.' });
    }
    if (post.status === 'programme') {
      return res.status(409).json({ success: false, error: 'Publication programmée : annulez la programmation avant de régénérer la légende.' });
    }
    if (isRunning(post.gen_journal)) {
      return res.status(409).json({ success: false, error: 'Une rédaction de légende est déjà en cours pour cette publication.' });
    }

    const cfg = await loadSpaceAiConfig(req);
    if (cfg.error) return res.status(400).json({ success: false, error: cfg.error });

    const [subject, ctas] = await Promise.all([
      currentSubjectFor(req.db, req.ownerId, post.post_date),
      loadCtas(req.db, req.ownerId),
    ]);

    const result = await generateCaptionFromScript({
      db: req.db,
      ownerId: req.ownerId,
      apiKey: cfg.apiKey,
      post,
      subject,
      ctas,
      budgetMs: CAPTION_BUDGET_MS,
    });

    res.json({
      success: true,
      ok: result.ok,
      caption: result.caption ?? null,
      reason: result.reason ?? null,
      journal: result.journal,
    });
  } catch (err) {
    if (err?.status === 401) {
      return res.status(400).json({ success: false, error: 'La clé Claude de cet espace est refusée par Anthropic.' });
    }
    console.error('ai/caption :', err);
    res.status(500).json({ success: false, error: 'Erreur lors de la génération de la légende.' });
  }
});

// GET /api/ai/posts/:id/journal : journal de la dernière rédaction de légende
router.get('/posts/:id/journal', requireRole(...WRITE_ROLES), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const journal = await loadJournal(req.db, req.ownerId, req.params.id);
    res.json({ success: true, journal });
  } catch (err) {
    console.error('ai/journal :', err);
    res.status(500).json({ success: false, error: 'Lecture du journal impossible.' });
  }
});

// POST /api/ai/generate-prompt : suggestion de visuel (sans appel à Claude)
router.post('/generate-prompt', (req, res) => {
  const theme = clean(req.body?.theme, 300) || 'Sérénité';
  const format = req.body?.platform === 'youtube' ? '16:9' : '1:1';
  res.json({
    success: true,
    prompt: `Crée un visuel symbolique haut de gamme pour le thème : "${theme}". Format ${format}.`,
  });
});

// POST /api/ai/propose-themes : trois propositions de thème pour une semaine, sans rien enregistrer.
// Utilisé uniquement à la demande, depuis le bouton « Proposer des thèmes » du calendrier.
// Le calendrier de référence est exigé ici : les propositions doivent respecter le ton de l'espace.
router.post('/propose-themes', requireRole(...WRITE_ROLES), async (req, res) => {
  const weekStart = String(req.body?.weekStart || '');
  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Semaine invalide (un lundi au format AAAA-MM-JJ).' });
  }

  try {
    const cfg = await loadSpaceAiConfig(req);
    if (cfg.error) return res.status(400).json({ success: false, error: cfg.error });
    if (!cfg.reference) {
      return res.status(400).json({ success: false, error: 'Importez le calendrier de référence avant de proposer des thèmes.' });
    }

    const result = await proposeWeekThemes({
      db: req.db,
      ownerId: req.ownerId,
      apiKey: cfg.apiKey,
      reference: cfg.reference,
      weekStart,
      budgetMs: PROPOSE_BUDGET_MS,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err?.status === 401) {
      return res.status(400).json({ success: false, error: 'La clé Claude de cet espace est refusée par Anthropic.' });
    }
    console.error('ai/propose-themes :', err.message);
    res.status(500).json({ success: false, error: err.message || 'Proposition de thèmes impossible.' });
  }
});

// GET /api/ai/status?weekStart=AAAA-MM-JJ : progression de la rédaction d'une semaine
router.get('/status', requireRole(...WRITE_ROLES), async (req, res) => {
  const weekStart = String(req.query?.weekStart || '');
  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Semaine invalide (un lundi au format AAAA-MM-JJ).' });
  }

  try {
    const [keyRes, refRes] = await Promise.all([
      req.db.rpc('get_space_ai_key', { p_owner: req.ownerId }),
      req.db.rpc('get_space_reference_calendar', { p_owner: req.ownerId }),
    ]);
    if (keyRes.error) throw new Error('lecture de la clé impossible');
    if (refRes.error) throw new Error('lecture du calendrier impossible');

    const keyReadable = Boolean(decryptSecret(keyRes.data));
    const hasReference = Boolean(refRes.data?.content);

    const { data: theme, error: tErr } = await req.db
      .from('weeks_themes')
      .select('title, gen_requested_at, gen_done_at, strategy_requested_at, strategy_done_at')
      .eq('owner_id', req.ownerId)
      .eq('week_start', weekStart)
      .maybeSingle();
    if (tErr) throw new Error(tErr.message);

    const { data: progress, error: pErr } = await req.db
      .rpc('ai_week_progress', { p_owner: req.ownerId, p_week: weekStart });
    if (pErr) throw new Error(pErr.message);

    const { data: weekRows, error: wErr } = await req.db
      .from('editorial_posts')
      .select('id, post_date, format, status, brief, caption, ai_generated_at, gen_error, gen_error_at, gen_duration_ms, updated_at')
      .eq('owner_id', req.ownerId)
      .eq('is_adhoc', false)
      .eq('platform', 'instagram')
      .neq('status', 'publie')
      .gte('post_date', weekStart)
      .lte('post_date', endOfWeek(weekStart));
    if (wErr) throw new Error(wErr.message);

    const rows = weekRows || [];
    const isReady = (r) => Boolean(r.ai_generated_at) || Boolean(String(r.caption || '').trim());
    const isFailed = (r) => Boolean(r.gen_error) && !isReady(r);

    const failed = rows
      .filter(isFailed)
      .sort((a, b) => String(b.gen_error_at).localeCompare(String(a.gen_error_at)))
      .slice(0, 20);

    const days = (progress || []).map((d) => ({
      date: d.post_date,
      total: d.total,
      ready: d.ready,
      failed: d.failed,
    }));
    const total = days.reduce((acc, d) => acc + d.total, 0);
    const ready = days.reduce((acc, d) => acc + d.ready, 0);
    const failedCount = days.reduce((acc, d) => acc + d.failed, 0);
    const remaining = Math.max(0, total - ready - failedCount);

    const inProgress = Boolean(theme?.gen_requested_at)
      && (!theme.gen_done_at || new Date(theme.gen_done_at) < new Date(theme.gen_requested_at));

    const avgMs = averageDuration(rows.filter(isReady));
    const etaMs = avgMs !== null && remaining > 0 ? avgMs * remaining : null;

    const lastDone = rows
      .filter(isReady)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];

    // Brief : écrit dès la saisie du thème. Compté à part, il ne dépend pas de la fenêtre.
    const briefsWritten = rows.filter((r) => Boolean(String(r.brief || '').trim())).length;

    res.json({
      success: true,
      weekStart,
      key: { configured: Boolean(keyRes.data), readable: keyReadable },
      reference: hasReference,
      model: CLAUDE_MODEL,
      theme: theme?.title ?? null,
      inProgress,
      requestedAt: theme?.gen_requested_at ?? null,
      doneAt: theme?.gen_done_at ?? null,
      strategyPending: Boolean(theme?.strategy_requested_at) && !theme?.strategy_done_at,
      window: {
        briefOpen: isBriefOpen(weekStart),
        open: isGenerationOpen(weekStart),
        opensOn: genOpensOn(weekStart),
        opensOnLabel: opensOnLabel(weekStart),
        closesOn: genClosesOn(weekStart),
        closesOnLabel: closesOnLabel(weekStart),
      },
      summary: {
        total,
        ready,
        remaining,
        failed: failedCount,
        percent: total > 0 ? Math.round((ready / total) * 1000) / 10 : 0,
        briefs: briefsWritten,
      },
      timing: {
        averageMs: avgMs,
        etaMs,
        estimateReady: avgMs !== null,
      },
      lastDone: lastDone
        ? { date: lastDone.post_date, format: lastDone.format, at: lastDone.updated_at }
        : null,
      days,
      failedPosts: failed.map((f) => ({
        id: f.id,
        date: f.post_date,
        format: f.format,
        error: f.gen_error,
        at: f.gen_error_at,
      })),
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('ai/status :', err.message);
    res.status(500).json({ success: false, error: 'Lecture du statut impossible.' });
  }
});

// POST /api/ai/check-key : appel minimal à Anthropic, sans rédaction. Déclenché à la demande uniquement.
router.post('/check-key', requireRole(...WRITE_ROLES), async (req, res) => {
  try {
    const cfg = await loadSpaceAiConfig(req);
    if (cfg.error) return res.status(400).json({ success: false, error: cfg.error });

    const started = Date.now();
    const anthropic = new Anthropic({ apiKey: cfg.apiKey, maxRetries: 0, timeout: 15_000 });
    await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 5,
      messages: [{ role: 'user', content: 'ok' }],
    });
    res.json({ success: true, latencyMs: Date.now() - started });
  } catch (err) {
    if (err?.status === 401) {
      return res.status(400).json({ success: false, error: 'Clé refusée par Anthropic.' });
    }
    if (err?.status === 429) {
      return res.status(429).json({ success: false, error: 'Limite atteinte chez Anthropic (quota ou débit).' });
    }
    console.error('check-key :', err?.message);
    res.status(500).json({ success: false, error: 'Test impossible pour le moment.' });
  }
});

// POST /api/ai/generate-week : une étape de rédaction pour la semaine commençant le lundi weekStart.
// Le calendrier de référence n'est pas requis : le modèle hebdomadaire et les call-to-action suffisent.
router.post('/generate-week', requireRole(...WRITE_ROLES), async (req, res) => {
  const weekStart = String(req.body?.weekStart || '');
  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Semaine invalide (un lundi au format AAAA-MM-JJ).' });
  }

  try {
    const cfg = await loadSpaceAiConfig(req);
    if (cfg.error) return res.status(400).json({ success: false, error: cfg.error });

    const result = await runWeekStep({
      db: req.db,
      ownerId: req.ownerId,
      apiKey: cfg.apiKey,
      reference: cfg.reference,
      weekStart,
      budgetMs: WEEK_STEP_BUDGET_MS,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err?.status === 401) {
      return res.status(400).json({ success: false, error: 'La clé Claude de cet espace est refusée par Anthropic.' });
    }
    console.error('generate-week :', err.message);
    res.status(500).json({ success: false, error: err.message || 'Erreur lors de la rédaction.' });
  }
});

// POST /api/ai/generate-now : cycle automatique manuel (budget réduit pour Vercel).
// Le calendrier de référence est facultatif ici aussi.
router.post('/generate-now', requireRole(...WRITE_ROLES), async (req, res) => {
  try {
    const cfg = await loadSpaceAiConfig(req);
    if (cfg.error) return res.status(400).json({ success: false, error: cfg.error });

    const result = await runContentAutomation({
      db: req.db,
      ownerId: req.ownerId,
      apiKey: cfg.apiKey,
      reference: cfg.reference,
      budgetMs: MANUAL_BUDGET_MS,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err?.status === 401) {
      return res.status(400).json({ success: false, error: 'La clé Claude de cet espace est refusée par Anthropic.' });
    }
    console.error('generate-now :', err);
    res.status(500).json({ success: false, error: 'Erreur lors de la génération.' });
  }
});

export default router;

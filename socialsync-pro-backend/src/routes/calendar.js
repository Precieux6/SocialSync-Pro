// socialsync-pro-backend/src/routes/calendar.js
import express from 'express';
import { requireRole } from '../middleware/auth.js';
import {
  activeFrom,
  dayIndexOf,
  endOfWeek,
  ensureRange,
  isValidIsoDate,
  isWeekEnd,
  isWeekStart,
  isoWeekNumber,
  parisToday,
  startOfWeek,
} from '../services/calendarBlocks.js';
import {
  clearAgentDailyThemes,
  previewReset,
  resetGeneratedPost,
  resetGeneratedPostsDetailed,
} from '../services/regeneration.js';
import {
  STALE_MESSAGE,
  currentSubjectFor,
  isStale,
  loadSubjectResolver,
} from '../services/subjects.js';
import {
  closeRequest,
  createUsage,
  emptyProgress,
  loadWeekRow,
  pushEvent,
} from '../services/weekProgress.js';
import { countPlanned } from '../services/contentPlanner.js';
import { startShortsJob } from '../services/shortsJobs.js';
import {
  genOpensOn,
  genClosesOn,
  isBriefOpen,
  isGenerationOpen,
  opensOnLabel,
  closesOnLabel,
} from '../services/generationWindow.js';
import { looksComplete } from '../services/textGuards.js';
import { FORMATS } from '../config/formats.js';

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAG_RE = /^[@#]?[\p{L}\p{N}_.\-]{1,50}$/u;
const LOCAL_DT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const DEFAULT_TZ = 'Europe/Paris';
const HTTPS_RE = /^https:\/\//;
const STORAGE_REF_RE = /^(?:https:\/\/\S+|r2:\/\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/@ -]+|[a-zA-Z0-9._/-]+)$/;
const MIN_RANGE_DAYS = 7;
const MAX_RANGE_DAYS = 42;
const PLATFORMS = ['instagram', 'facebook', 'youtube', 'tiktok'];
const GH_API = 'https://api.github.com';
const PUBLISH_WORKFLOW = process.env.GITHUB_PUBLISH_WORKFLOW || 'publish-now.yml';
const JOBS_WORKFLOW = process.env.GITHUB_JOBS_WORKFLOW || 'socialsync-jobs.yml';
const PUBLISH_REF = process.env.GITHUB_SHORTS_REF || 'main';
const LONG_FORMAT = 'Vidéo long format';
const TAIL_HASHTAGS_RE = /(?:\s*#[\p{L}\p{N}_]+)+\s*$/u;
const CAPTION_INCOMPLETE_MSG =
  "La légende semble coupée en fin de texte. Terminez-la (ou retirez le fragment) avant d'enregistrer.";
// Modes de modification du brief : retouche (contenu conservé) ou changement de fond (contenu purgé et réécrit)
const BRIEF_MODES = ['retouche', 'fond'];

const THEME_EDITORS = requireRole('Propriétaire', 'Éditeur', 'Community Manager');
// Rôles qui peuvent modifier le contenu (ensureRange écrit en base)
const CONTENT_EDITORS = ['Propriétaire', 'Éditeur', 'Community Manager'];

// Champs rédigés par l'IA : leur modification à la main fait passer le contenu en « saisie humaine »
const AI_KEYS = ['caption', 'image_prompt', 'thumbnail_prompt', 'first_comment', 'tags', 'script', 'slides'];
const HUMAN_KEYS = [...AI_KEYS, 'media_urls', 'video_url'];

// Clés d'éditorial suivies par le verrou par champ (manual_fields). Les noms correspondent aux colonnes.
const LOCKABLE_KEYS = ['caption', 'script', 'image_prompt', 'thumbnail_prompt', 'first_comment', 'tags', 'slides', 'media_urls', 'video_url'];

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Légende saisie à la main : vrai si elle est coupée en fin de texte.
const captionIncomplete = (caption) => {
  const text = String(caption ?? '').trim();
  if (!text) return false;
  const body = text.replace(TAIL_HASHTAGS_RE, '').trim();
  return Boolean(body) && !looksComplete(body);
};

function parseRange(req) {
  const from = String(req.query.from || '');
  const to = String(req.query.to || '');
  if (!isValidIsoDate(from) || !isValidIsoDate(to)) return { error: 'Dates invalides (AAAA-MM-JJ).' };
  if (!isWeekStart(from)) return { error: 'La période doit commencer un lundi.' };
  if (!isWeekEnd(to)) return { error: 'La période doit se terminer un dimanche.' };

  const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5) + 1;
  if (span < MIN_RANGE_DAYS || span > MAX_RANGE_DAYS) {
    return { error: `Période hors limite (${MIN_RANGE_DAYS} à ${MAX_RANGE_DAYS} jours).` };
  }
  return { from, to };
}

export function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function tzOffsetMs(utcMs, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const v = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute'), v('second'));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function zonedToUtc(localStr, tz) {
  const m = LOCAL_DT_RE.exec(String(localStr || ''));
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);

  const check = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== mo || check.getUTCDate() !== d) {
    return null;
  }

  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let utc = guess - tzOffsetMs(guess, tz);
  utc = guess - tzOffsetMs(utc, tz);
  return new Date(utc);
}

async function spaceTimezone(req) {
  try {
    const { data } = await req.db
      .from('team_member')
      .select('timezone')
      .eq('id', req.ownerId)
      .maybeSingle();
    return data?.timezone && isValidTimezone(data.timezone) ? data.timezone : DEFAULT_TZ;
  } catch {
    return DEFAULT_TZ;
  }
}

async function loadThemes(req, from, to) {
  const { data, error } = await req.db
    .from('weeks_themes')
    .select('week_start, title')
    .eq('owner_id', req.ownerId)
    .gte('week_start', from)
    .lte('week_start', to);
  if (error) throw new Error(error.message);
  return Object.fromEntries((data || []).map((t) => [t.week_start, t.title]));
}

async function loadPost(req, id) {
  const { data, error } = await req.db
    .from('editorial_posts')
    .select('*')
    .eq('id', id)
    .eq('owner_id', req.ownerId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

// Déclenche le workflow de publication immédiate pour un post précis.
async function dispatchPublishNow(postId) {
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!repo || !token) {
    throw new Error('déclenchement GitHub non configuré (GITHUB_REPO ou GITHUB_DISPATCH_TOKEN absent)');
  }

  const res = await fetch(`${GH_API}/repos/${repo}/actions/workflows/${PUBLISH_WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'socialsync-pro',
    },
    body: JSON.stringify({ ref: PUBLISH_REF, inputs: { post_id: postId } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`GitHub a refusé le déclenchement (HTTP ${res.status}) ${detail.slice(0, 200)}`);
  }
}

// Lance tout de suite un job planifié (week-jobs, strategy-job) sans attendre le cron.
// Ne lève jamais : un échec n'annule pas la demande, le cron reprendra.
async function dispatchJob(job) {
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!repo || !token) return { dispatched: false, reason: 'GitHub non configuré' };

  try {
    const res = await fetch(`${GH_API}/repos/${repo}/actions/workflows/${JOBS_WORKFLOW}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'socialsync-pro',
      },
      body: JSON.stringify({ ref: PUBLISH_REF, inputs: { job } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { dispatched: false, reason: `GitHub a répondu HTTP ${res.status}` };
    return { dispatched: true };
  } catch (err) {
    return { dispatched: false, reason: err.message };
  }
}

const dispatchWeekJobs = () => dispatchJob('week-jobs');

// Vrai si les thématiques du jour de cette semaine sont en cours de proposition.
// Tant que c'est vrai, le brief et le contenu ne démarrent pas : ils utiliseraient des sujets incomplets.
async function strategyPending(db, ownerId, weekStart) {
  const { data, error } = await db
    .from('weeks_themes')
    .select('strategy_requested_at, strategy_done_at')
    .eq('owner_id', ownerId)
    .eq('week_start', weekStart)
    .maybeSingle();
  if (error) throw new Error(`lecture des thématiques : ${error.message}`);
  return Boolean(data?.strategy_requested_at) && !data?.strategy_done_at;
}

// Ouvre la demande de rédaction d'une semaine. Crée la ligne de semaine si elle n'existe pas.
async function openWeekRequest(db, ownerId, weekStart, userId = ownerId) {
  const now = new Date().toISOString();
  const { data: existing, error: eErr } = await db
    .from('weeks_themes')
    .select('week_start')
    .eq('owner_id', ownerId)
    .eq('week_start', weekStart)
    .maybeSingle();
  if (eErr) throw new Error(`lecture de la semaine : ${eErr.message}`);

  if (existing) {
    const { error } = await db
      .from('weeks_themes')
      .update({ gen_requested_at: now, gen_done_at: null, gen_cancel_requested_at: null })
      .eq('owner_id', ownerId)
      .eq('week_start', weekStart);
    if (error) throw new Error(`demande de rédaction : ${error.message}`);
  } else {
    const { error } = await db
      .from('weeks_themes')
      .insert([{
        owner_id: ownerId,
        user_id: userId,
        week_start: weekStart,
        week: isoWeekNumber(weekStart),
        title: '',
        ai_generated: false,
        gen_requested_at: now,
        gen_done_at: null,
        gen_cancel_requested_at: null,
      }]);
    if (error) throw new Error(`création de la semaine : ${error.message}`);
  }
  return now;
}

// Demande la rédaction d'une semaine, uniquement quand c'est permis.
// Le brief (étape « brief ») est traité dès que le thème est saisi, dans la fenêtre de brief.
// Le contenu complet (légende, script, visuels) n'est demandé que dans la fenêtre vendredi-dimanche.
// Refusée tant que les thématiques du jour sont en cours de proposition.
async function requestWeekRegeneration(db, ownerId, weekStart, userId = ownerId) {
  if (!isBriefOpen(weekStart)) return { dispatched: false, reason: 'semaine écoulée' };
  if (await strategyPending(db, ownerId, weekStart)) {
    return { dispatched: false, reason: 'thématiques en cours de proposition' };
  }
  await openWeekRequest(db, ownerId, weekStart, userId);
  return dispatchWeekJobs();
}

// Contenu périmé : le sujet a changé depuis sa rédaction. Renvoie le message à afficher, ou null.
async function staleReason(req, post) {
  const subject = await currentSubjectFor(req.db, req.ownerId, post.post_date);
  return isStale(post, subject) ? STALE_MESSAGE : null;
}

const emptyish = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
const sameContent = (a, b) =>
  JSON.stringify(emptyish(a) ? null : a) === JSON.stringify(emptyish(b) ? null : b);

// Champs réellement modifiés à la main : présents dans la requête, avec une valeur différente de l'existante.
// Ne retient que les clés verrouillables. Sert à alimenter manual_fields.
const changedManualFields = (patch, current) =>
  LOCKABLE_KEYS.filter((k) => k in patch && !sameContent(patch[k], current[k]));

// Fusion sans doublon des champs verrouillés existants et des nouveaux.
const mergeManualFields = (existing, added) => {
  const base = Array.isArray(existing) ? existing : [];
  return [...new Set([...base, ...added])];
};

const weekStarted = (weekStart) => weekStart <= parisToday();

const idleProgress = () => ({
  status: 'inactif',
  percent: 0,
  planned: 0,
  written: 0,
  current: null,
  usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
  events: [],
});

// Bloc de fenêtre d'une semaine : brief et contenu complet, avec leurs dates.
const windowInfo = (weekStart) => ({
  briefOpen: isBriefOpen(weekStart),
  open: isGenerationOpen(weekStart),
  opensOn: genOpensOn(weekStart),
  opensOnLabel: opensOnLabel(weekStart),
  closesOn: genClosesOn(weekStart),
  closesOnLabel: closesOnLabel(weekStart),
});

// Fenêtres de toutes les semaines de la plage, indexées par lundi (utilisé par GET /posts).
const windowsForRange = (from, to) => {
  const out = {};
  for (let ws = startOfWeek(from); ws <= to; ws = addDays(ws, 7)) {
    out[ws] = windowInfo(ws);
  }
  return out;
};

router.get('/themes', async (req, res) => {
  try {
    const { data, error } = await req.db
      .from('weeks_themes')
      .select('*')
      .eq('owner_id', req.ownerId)
      .not('week_start', 'is', null)
      .order('week_start', { ascending: true });
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true, themes: data || [], isDefault: !data || data.length === 0 });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/calendar/themes/:weekStart
// Le thème de la semaine :
//  1. est enregistré ;
//  2. purge franche du contenu IA de la semaine (lignes, déclinaisons, shorts, vidéos R2) ;
//  3. demande les thématiques du jour de cette semaine (strategy-job) ;
//  4. le brief est écrit ensuite par week-jobs. Le contenu complet attend la fenêtre vendredi-dimanche.
router.put('/themes/:weekStart', THEME_EDITORS, async (req, res) => {
  const weekStart = String(req.params.weekStart || '');
  const title = String(req.body?.title || '').trim().slice(0, 200);

  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Date de semaine invalide (un lundi au format AAAA-MM-JJ).' });
  }
  if (!title) return res.status(400).json({ success: false, error: 'Titre vide.' });

  try {
    const { data: prev, error: pErr } = await req.db
      .from('weeks_themes')
      .select('title')
      .eq('owner_id', req.ownerId)
      .eq('week_start', weekStart)
      .maybeSingle();
    if (pErr) return res.status(500).json({ success: false, error: pErr.message });

    const titleChanged = String(prev?.title ?? '').trim() !== title;
    if (prev && !titleChanged) {
      return res.json({ success: true, generation: { queued: false, changed: false, weekStart } });
    }

    const from = activeFrom(weekStart);
    const to = endOfWeek(weekStart);
    const weekOpen = from <= to;
    const now = new Date().toISOString();

    const { data, error } = await req.db
      .from('weeks_themes')
      .upsert([{
        owner_id: req.ownerId,
        user_id: req.user.id,
        week_start: weekStart,
        week: isoWeekNumber(weekStart),
        title,
        ai_generated: false,
        // Demande de thématiques pour cette semaine seulement, si elle n'est pas écoulée
        strategy_requested_at: weekOpen ? now : null,
        strategy_done_at: null,
        // Toute rédaction en cours ou prévue est annulée : elle reprendra après les thématiques
        gen_requested_at: null,
        gen_done_at: null,
        gen_cancel_requested_at: now,
      }], { onConflict: 'owner_id,week_start' })
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });

    let purge = { reset: 0, skippedValidated: 0 };
    let clearedDailyThemes = 0;
    if (weekOpen) {
      clearedDailyThemes = await clearAgentDailyThemes(req.db, req.ownerId, from, to);
      purge = await resetGeneratedPostsDetailed(req.db, req.ownerId, { from, to });
    }

    let dispatch = { dispatched: false, reason: 'semaine écoulée' };
    if (weekOpen) dispatch = await dispatchJob('strategy-job');

    const message = weekOpen
      ? 'Thème enregistré. Le contenu existant de la semaine a été supprimé. Les thématiques du jour sont en cours de proposition : le brief sera écrit ensuite, et le contenu complet du vendredi au dimanche.'
      : 'Thème enregistré. Cette semaine est écoulée : aucune thématique n’a été proposée.';

    res.json({
      success: true,
      updatedWeek: data,
      generation: {
        queued: false,
        strategy: {
          requested: weekOpen,
          dispatched: dispatch.dispatched,
          reason: dispatch.reason ?? null,
        },
        purged: purge.reset,
        clearedDailyThemes,
        from: weekOpen ? from : null,
        to: weekOpen ? to : null,
        window: windowInfo(weekStart),
        started: weekStarted(weekStart),
        weekStart,
        message,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/calendar/themes/:weekStart/request : ouvre la demande de rédaction (bouton « Rédiger »).
// Le brief est accepté dans la fenêtre de brief. Le contenu complet n'est accepté que vendredi-dimanche.
router.post('/themes/:weekStart/request', THEME_EDITORS, async (req, res) => {
  const weekStart = String(req.params.weekStart || '');
  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Date de semaine invalide.' });
  }
  if (!isBriefOpen(weekStart)) {
    return res.status(409).json({ success: false, error: 'Cette semaine est écoulée : rien à rédiger.' });
  }
  if (!isGenerationOpen(weekStart)) {
    return res.status(409).json({
      success: false,
      code: 'GENERATION_NOT_OPEN',
      error: `Le contenu complet de cette semaine se rédige du ${opensOnLabel(weekStart)} au ${closesOnLabel(weekStart)}. Le brief, lui, est déjà écrit dès la saisie du thème.`,
    });
  }

  try {
    if (await strategyPending(req.db, req.ownerId, weekStart)) {
      return res.status(409).json({
        success: false,
        code: 'STRATEGY_PENDING',
        error: 'Les thématiques du jour de cette semaine sont en cours de proposition. La rédaction démarrera ensuite.',
      });
    }

    const row = await loadWeekRow(req.db, req.ownerId, weekStart);
    const stored = row?.gen_progress || {};
    const running = Boolean(row?.gen_requested_at)
      && (!row.gen_done_at || Date.parse(row.gen_done_at) < Date.parse(row.gen_requested_at))
      && ['en_cours', 'en_attente'].includes(stored.status);

    if (running) {
      const dispatch = await dispatchWeekJobs();
      return res.json({ success: true, weekStart, alreadyRunning: true, dispatched: dispatch.dispatched });
    }

    const requestedAt = await openWeekRequest(req.db, req.ownerId, weekStart, req.user.id);
    const dispatch = await dispatchWeekJobs();
    res.json({ success: true, weekStart, requestedAt, dispatched: dispatch.dispatched });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Progression de la rédaction d'une semaine
router.get('/themes/:weekStart/progress', async (req, res) => {
  const weekStart = String(req.params.weekStart || '');
  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Date de semaine invalide.' });
  }

  try {
    const row = await loadWeekRow(req.db, req.ownerId, weekStart);
    const generation = windowInfo(weekStart);

    if (!row?.gen_requested_at) {
      return res.json({
        success: true,
        weekStart,
        requestedAt: null,
        doneAt: null,
        canStop: false,
        canResume: false,
        generation,
        progress: idleProgress(),
      });
    }

    const stored = row.gen_progress || {};
    const current = stored.requestId === row.gen_requested_at
      ? stored
      : { ...idleProgress(), status: 'en_attente' };

    const running = current.status === 'en_cours' || current.status === 'en_attente';
    const resumable = current.status === 'arrete' || current.status === 'arret_auto';

    res.json({
      success: true,
      weekStart,
      requestedAt: row.gen_requested_at,
      doneAt: row.gen_done_at,
      canStop: running,
      canResume: resumable && generation.briefOpen,
      generation,
      progress: {
        ...current,
        waiting: Boolean(current.waitUntil) && Date.parse(current.waitUntil) > Date.now(),
        waitUntil: current.waitUntil ?? null,
        events: (current.events || []).slice(-30),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Suspension demandée par l'utilisateur : plus aucun appel n'est lancé pour cette demande.
router.post('/themes/:weekStart/stop', THEME_EDITORS, async (req, res) => {
  const weekStart = String(req.params.weekStart || '');
  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Date de semaine invalide.' });
  }

  try {
    const row = await loadWeekRow(req.db, req.ownerId, weekStart);
    if (!row?.gen_requested_at) {
      return res.status(409).json({ success: false, error: 'Aucune rédaction en cours pour cette semaine.' });
    }

    const stored = row.gen_progress || {};
    const progress = stored.requestId === row.gen_requested_at
      ? { ...stored }
      : emptyProgress(row.gen_requested_at, 0);

    if (progress.status === 'termine') {
      return res.status(409).json({ success: false, error: 'La rédaction est déjà terminée.' });
    }
    if (progress.status === 'arrete' || progress.status === 'arret_auto') {
      return res.status(409).json({ success: false, error: 'La rédaction est déjà arrêtée.' });
    }

    await closeRequest(req.db, req.ownerId, weekStart, progress, 'arrete', 'Suspendue par l’utilisateur');
    const { error } = await req.db
      .from('weeks_themes')
      .update({ gen_cancel_requested_at: new Date().toISOString() })
      .eq('owner_id', req.ownerId)
      .eq('week_start', weekStart);
    if (error) return res.status(500).json({ success: false, error: error.message });

    res.json({ success: true, weekStart, status: 'arrete' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reprise d'une rédaction suspendue : même journal, nouvelle demande, uniquement le travail restant.
router.post('/themes/:weekStart/resume', THEME_EDITORS, async (req, res) => {
  const weekStart = String(req.params.weekStart || '');
  if (!isWeekStart(weekStart)) {
    return res.status(400).json({ success: false, error: 'Date de semaine invalide.' });
  }
  if (!isBriefOpen(weekStart)) {
    return res.status(409).json({ success: false, error: 'Cette semaine est écoulée : rien à reprendre.' });
  }

  try {
    if (await strategyPending(req.db, req.ownerId, weekStart)) {
      return res.status(409).json({
        success: false,
        code: 'STRATEGY_PENDING',
        error: 'Les thématiques du jour de cette semaine sont en cours de proposition. La reprise se fera ensuite.',
      });
    }

    const row = await loadWeekRow(req.db, req.ownerId, weekStart);
    if (!row) return res.status(404).json({ success: false, error: 'Semaine introuvable.' });

    const stored = row.gen_progress || {};
    if (stored.status !== 'arrete' && stored.status !== 'arret_auto') {
      return res.status(409).json({ success: false, error: "Rien à reprendre : la rédaction n'est pas suspendue." });
    }

    const now = new Date().toISOString();
    const progress = {
      ...stored,
      requestId: now,
      status: 'en_cours',
      reason: null,
      planned: await countPlanned(req.db, req.ownerId, weekStart),
      written: 0,
      percent: 0,
      current: null,
      consecutiveFailures: 0,
      aiErrorStreak: 0,
      waitUntil: null,
      relaunches: 0,
      attempts: {},
      skipped: {},
      usage: createUsage(),
      updatedAt: now,
    };
    pushEvent(progress, 'info', 'Reprise demandée : seul le travail restant sera traité.');

    const { error } = await req.db
      .from('weeks_themes')
      .update({
        gen_requested_at: now,
        gen_done_at: null,
        gen_cancel_requested_at: null,
        gen_progress: progress,
      })
      .eq('owner_id', req.ownerId)
      .eq('week_start', weekStart);
    if (error) return res.status(500).json({ success: false, error: error.message });

    const dispatch = await dispatchWeekJobs();
    res.json({ success: true, weekStart, requestedAt: now, planned: progress.planned, dispatched: dispatch.dispatched });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/daily-themes/:date', async (req, res) => {
  const date = String(req.params.date || '');
  if (!isValidIsoDate(date)) return res.status(400).json({ success: false, error: 'Date invalide.' });

  try {
    const [dayRes, weekRes] = await Promise.all([
      req.db
        .from('daily_themes')
        .select('title, source, updated_at')
        .eq('owner_id', req.ownerId)
        .eq('post_date', date)
        .maybeSingle(),
      req.db
        .from('weeks_themes')
        .select('title')
        .eq('owner_id', req.ownerId)
        .eq('week_start', startOfWeek(date))
        .maybeSingle(),
    ]);
    if (dayRes.error) return res.status(500).json({ success: false, error: dayRes.error.message });
    if (weekRes.error) return res.status(500).json({ success: false, error: weekRes.error.message });

    res.json({
      success: true,
      date,
      title: dayRes.data?.title ?? null,
      source: dayRes.data?.source ?? null,
      weekTheme: weekRes.data?.title ?? null,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/calendar/daily-themes/:date
// Thématique saisie à la main : enregistrée, purge franche du seul jour concerné, puis brief relancé si possible.
// La réponse renvoie la fenêtre de la semaine, et opensOnLabel à la racine pour l'affichage côté interface.
router.put('/daily-themes/:date', THEME_EDITORS, async (req, res) => {
  const date = String(req.params.date || '');
  if (!isValidIsoDate(date)) return res.status(400).json({ success: false, error: 'Date invalide.' });
  if (date < parisToday()) {
    return res.status(409).json({
      success: false,
      error: 'Ce jour est écoulé : son contenu ne peut plus être modifié.',
    });
  }

  const title = String(req.body?.title || '').trim().slice(0, 200);

  try {
    if (title) {
      const { error } = await req.db
        .from('daily_themes')
        .upsert([{
          owner_id: req.ownerId,
          user_id: req.user.id,
          post_date: date,
          title,
          source: 'humaine',
          updated_at: new Date().toISOString(),
        }], { onConflict: 'owner_id,post_date' });
      if (error) return res.status(500).json({ success: false, error: error.message });
    } else {
      const { error } = await req.db
        .from('daily_themes')
        .delete()
        .eq('owner_id', req.ownerId)
        .eq('post_date', date);
      if (error) return res.status(500).json({ success: false, error: error.message });
    }

    const weekStart = startOfWeek(date);
    const purge = await resetGeneratedPostsDetailed(req.db, req.ownerId, { from: date, to: date });
    const dispatch = await requestWeekRegeneration(req.db, req.ownerId, weekStart, req.user.id);
    const win = windowInfo(weekStart);

    res.json({
      success: true,
      date,
      dailyTheme: title || null,
      reset: purge.reset,
      skippedValidated: purge.skippedValidated,
      weekStart,
      window: win,
      opensOnLabel: win.opensOnLabel,
      closesOnLabel: win.closesOnLabel,
      dispatched: dispatch.dispatched,
      reason: dispatch.reason ?? null,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Aperçu avant confirmation. Un seul des deux paramètres : weekStart (semaine) ou date (un jour).
router.get('/regeneration-preview', async (req, res) => {
  const weekStart = String(req.query.weekStart || '');
  const date = String(req.query.date || '');
  const today = parisToday();

  let from;
  let to;
  if (weekStart) {
    if (!isWeekStart(weekStart)) {
      return res.status(400).json({ success: false, error: 'Semaine invalide.' });
    }
    from = activeFrom(weekStart);
    to = endOfWeek(weekStart);
  } else if (date) {
    if (!isValidIsoDate(date)) return res.status(400).json({ success: false, error: 'Date invalide.' });
    from = date;
    to = date;
  } else {
    return res.status(400).json({ success: false, error: 'weekStart ou date requis.' });
  }

  const empty = { total: 0, withVideo: 0, scheduled: 0, published: 0, manualEdited: 0, shortsProtected: 0 };
  if (from > to || from < today) {
    return res.json({ success: true, from: null, to: null, counts: empty });
  }

  try {
    const counts = await previewReset(req.db, req.ownerId, { from, to });
    res.json({ success: true, from, to, counts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/calendar/posts : publications, thèmes, fuseau, fenêtres par semaine (windows) et sujets périmés.
router.get('/posts', async (req, res) => {
  const range = parseRange(req);
  if (range.error) return res.status(400).json({ success: false, error: range.error });

  try {
    if (CONTENT_EDITORS.includes(req.userRole)) {
      await ensureRange(req.db, req.ownerId, activeFrom(range.from), range.to);
    }

    const { data, error } = await req.db
      .from('editorial_posts')
      .select('*')
      .eq('owner_id', req.ownerId)
      .gte('post_date', range.from)
      .lte('post_date', range.to)
      .order('post_date', { ascending: true })
      .order('publish_time', { ascending: true });
    if (error) return res.status(500).json({ success: false, error: error.message });

    const [themes, timezone, subjectOf] = await Promise.all([
      loadThemes(req, range.from, range.to),
      spaceTimezone(req),
      loadSubjectResolver(req.db, req.ownerId, range.from, range.to),
    ]);

    const posts = (data || []).map((p) => ({
      ...p,
      subject_stale: isStale(p, subjectOf(p.post_date)),
    }));

    res.json({
      success: true,
      from: range.from,
      to: range.to,
      themes,
      timezone,
      windows: windowsForRange(range.from, range.to),
      posts,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/posts', async (req, res) => {
  const postDate = String(req.body?.post_date || '');
  const format = String(req.body?.format || '');
  const rawPlatform = String(req.body?.platform || 'instagram').toLowerCase();
  const platform = PLATFORMS.includes(rawPlatform) ? rawPlatform : 'instagram';

  if (!isValidIsoDate(postDate)) return res.status(400).json({ success: false, error: 'Date invalide.' });
  if (!FORMATS.includes(format)) return res.status(400).json({ success: false, error: 'Format invalide.' });

  try {
    const insertRow = {
      owner_id: req.ownerId,
      post_date: postDate,
      week_num: isoWeekNumber(postDate),
      day_index: dayIndexOf(postDate),
      format,
      platform,
      status: 'brouillon',
      is_adhoc: true,
      is_short: false,
      created_by: req.user.id,
      updated_by: req.user.id,
    };

    if (req.body?.brief !== undefined) {
      insertRow.brief = String(req.body.brief || '').trim().slice(0, 5000);
      if (insertRow.brief) insertRow.brief_manual_at = new Date().toISOString();
    }
    if (req.body?.caption !== undefined) {
      insertRow.caption = String(req.body.caption || '').slice(0, 2200);
      if (captionIncomplete(insertRow.caption)) {
        return res.status(400).json({ success: false, error: CAPTION_INCOMPLETE_MSG });
      }
    }
    if (req.body?.script !== undefined) {
      insertRow.script = String(req.body.script || '').slice(0, 40000);
    }
    if (Array.isArray(req.body?.slides)) {
      insertRow.slides = req.body.slides.map((s) => String(s).trim().slice(0, 300)).filter(Boolean).slice(0, 8);
    }
    if (Array.isArray(req.body?.tags)) {
      insertRow.tags = [...new Set(
        req.body.tags.map((t) => String(t).trim()).filter((t) => t && TAG_RE.test(t))
      )].slice(0, 30);
    }
    if (req.body?.image_prompt !== undefined) {
      insertRow.image_prompt = String(req.body.image_prompt || '').slice(0, 2000);
    }
    if (req.body?.thumbnail_prompt !== undefined) {
      insertRow.thumbnail_prompt = String(req.body.thumbnail_prompt || '').slice(0, 2000);
    }

    const { data, error } = await req.db
      .from('editorial_posts')
      .insert([insertRow])
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.status(201).json({ success: true, post: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/calendar/posts/:id
// Changement de brief : « retouche » ne purge rien ; « fond » purge la ligne et réécrit le brief.
// Toute saisie directe d'un champ éditorial l'ajoute à manual_fields (verrou par champ).
// La réponse renvoie generation.reset (true quand la purge a eu lieu) pour que l'interface
// recharge légende et prompts uniquement dans ce cas.
router.put('/posts/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  const b = req.body || {};
  const patch = {};

  // Mode du brief : « retouche » garde le contenu, « fond » le purge et le réécrit. Par défaut : retouche.
  const briefMode = BRIEF_MODES.includes(b.brief_mode) ? b.brief_mode : 'retouche';

  if (b.brief !== undefined) patch.brief = String(b.brief).trim().slice(0, 5000);
  if (b.caption !== undefined) {
    patch.caption = String(b.caption).slice(0, 2200);
    if (captionIncomplete(patch.caption)) {
      return res.status(400).json({ success: false, error: CAPTION_INCOMPLETE_MSG });
    }
  }
  if (b.image_prompt !== undefined) patch.image_prompt = String(b.image_prompt).slice(0, 2000);
  if (b.thumbnail_prompt !== undefined) patch.thumbnail_prompt = String(b.thumbnail_prompt).slice(0, 2000);
  if (b.first_comment !== undefined) patch.first_comment = String(b.first_comment).slice(0, 2200);
  if (b.script !== undefined) patch.script = String(b.script).slice(0, 40000);

  if (b.slides !== undefined) {
    if (!Array.isArray(b.slides)) {
      return res.status(400).json({ success: false, error: 'Slides : liste attendue.' });
    }
    patch.slides = b.slides.map((s) => String(s).trim().slice(0, 300)).filter(Boolean).slice(0, 8);
  }

  if (b.media_urls !== undefined) {
    if (!Array.isArray(b.media_urls) || b.media_urls.length > 10
      || b.media_urls.some((u) => !HTTPS_RE.test(String(u)))) {
      return res.status(400).json({ success: false, error: 'Médias : 10 images https maximum.' });
    }
    patch.media_urls = b.media_urls.map((u) => String(u).slice(0, 500));
  }

  if (b.video_url !== undefined) {
    const v = String(b.video_url || '').trim();
    if (v && !STORAGE_REF_RE.test(v)) {
      return res.status(400).json({ success: false, error: 'Vidéo : URL ou référence de stockage invalide.' });
    }
    patch.video_url = v.slice(0, 500) || null;
  }

  if (b.tags !== undefined) {
    if (!Array.isArray(b.tags) || b.tags.length > 30) {
      return res.status(400).json({ success: false, error: 'Tags : 30 maximum.' });
    }
    const tags = b.tags.map((t) => String(t).trim()).filter(Boolean);
    if (tags.some((t) => !TAG_RE.test(t))) {
      return res.status(400).json({ success: false, error: 'Tag invalide (lettres, chiffres, _ . - uniquement).' });
    }
    patch.tags = [...new Set(tags)];
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ success: false, error: 'Aucune donnée à enregistrer.' });
  }

  try {
    const current = await loadPost(req, req.params.id);
    if (!current || current.status === 'publie') {
      return res.status(404).json({ success: false, error: 'Publication introuvable ou déjà publiée.' });
    }

    const contentTouched = HUMAN_KEYS.some((k) => k in patch && !sameContent(patch[k], current[k]));
    if (current.status === 'programme' && contentTouched) {
      return res.status(409).json({
        success: false,
        error: 'Publication programmée : annulez la programmation avant de modifier son contenu.',
      });
    }

    const now = new Date().toISOString();
    const briefChanged = 'brief' in patch && patch.brief !== String(current.brief || '').trim();

    if (briefChanged && patch.brief) patch.brief_manual_at = now;

    // Réécriture du contenu : uniquement pour un « changement de fond ». Une retouche ne purge jamais rien.
    let generation = null;
    if (briefChanged) {
      if (current.status === 'programme') {
        generation = { reset: false, skipped: 'Brief enregistré. Publication programmée : annulez la programmation pour réécrire le contenu.' };
      } else if (current.is_adhoc || current.is_short) {
        generation = { reset: false, skipped: 'Brief enregistré. Publication hors plan ou short : rédigée à la main.' };
      } else if (briefMode === 'retouche') {
        generation = { reset: false, skipped: 'Brief retouché. Légende, script et prompts conservés.' };
      } else {
        generation = { reset: true, weekStart: startOfWeek(current.post_date), mode: 'fond' };
      }
    }

    if (generation?.reset) {
      // Changement de fond : la ligne est purgée (contenu IA, déclinaisons, vidéo), puis réécrite.
      // La validation et le verrou par champ disparaissent avec le contenu.
      for (const k of AI_KEYS) delete patch[k];
      patch.reviewed_at = null;
      patch.manual_fields = [];
    } else if (contentTouched) {
      // Saisie directe : marquage de la publication et verrou par champ, sans doublon.
      const touched = changedManualFields(patch, current);
      patch.manual_edited_at = now;
      patch.manual_fields = mergeManualFields(current.manual_fields, touched);
      if (current.ai_generated_at) patch.reviewed_at = null;
    }
    patch.updated_at = now;
    patch.updated_by = req.user.id;

    const { data, error } = await req.db
      .from('editorial_posts')
      .update(patch)
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .neq('status', 'publie')
      .select()
      .maybeSingle();
    if (error) return res.status(500).json({ success: false, error: error.message });
    if (!data) return res.status(404).json({ success: false, error: 'Publication introuvable ou déjà publiée.' });

    let post = data;
    if (generation?.reset) {
      await resetGeneratedPost(req.db, req.ownerId, req.params.id);
      post = (await loadPost(req, req.params.id)) || data;
      if (isBriefOpen(generation.weekStart)) {
        const dispatch = await requestWeekRegeneration(req.db, req.ownerId, generation.weekStart, req.user.id);
        generation = { ...generation, queued: dispatch.dispatched !== false, dispatched: dispatch.dispatched };
        if (dispatch.reason === 'thématiques en cours de proposition') {
          generation.message = 'Brief enregistré. La réécriture reprendra quand les thématiques du jour seront proposées.';
        } else if (isGenerationOpen(generation.weekStart)) {
          generation.message = 'Brief enregistré. Le contenu sera réécrit à partir du nouveau brief.';
        } else {
          generation.message = `Brief enregistré. Le brief est écrit maintenant ; le contenu complet se rédige du ${opensOnLabel(generation.weekStart)} au ${closesOnLabel(generation.weekStart)}.`;
        }
      } else {
        generation = {
          ...generation,
          queued: false,
          message: 'Contenu purgé. Cette semaine est écoulée : rien n’est réécrit.',
        };
      }
    }

    let shorts = null;
    const videoLinked = 'video_url' in patch
      && Boolean(patch.video_url)
      && patch.video_url !== current.video_url
      && String(patch.video_url).startsWith('r2://');
    if (videoLinked && post.format === LONG_FORMAT) {
      try {
        shorts = await startShortsJob({
          db: req.db,
          ownerId: req.ownerId,
          postId: post.id,
          requestedBy: req.user.id,
        });
      } catch (err) {
        console.error('shorts auto :', err.message);
        shorts = { started: false, code: 'ERROR', error: err.message };
      }
    }

    res.json({ success: true, post, generation, shorts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/posts/:id/validate', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  try {
    const post = await loadPost(req, req.params.id);
    if (!post || post.status === 'publie') {
      return res.status(404).json({ success: false, error: 'Publication introuvable ou déjà publiée.' });
    }

    if (captionIncomplete(post.caption)) {
      return res.status(409).json({ success: false, error: CAPTION_INCOMPLETE_MSG });
    }

    const stale = await staleReason(req, post);
    if (stale) return res.status(409).json({ success: false, error: stale });

    const now = new Date().toISOString();
    const { data, error } = await req.db
      .from('editorial_posts')
      .update({ reviewed_at: now, updated_at: now, updated_by: req.user.id })
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .neq('status', 'publie')
      .select()
      .maybeSingle();
    if (error) return res.status(500).json({ success: false, error: error.message });
    if (!data) return res.status(404).json({ success: false, error: 'Publication introuvable ou déjà publiée.' });
    res.json({ success: true, post: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/posts/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  try {
    const post = await loadPost(req, req.params.id);
    if (!post) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    if (!post.is_adhoc) {
      return res.status(409).json({ success: false, error: 'Seules les publications hors plan peuvent être supprimées.' });
    }
    if (post.status === 'publie') {
      return res.status(409).json({ success: false, error: 'Une publication déjà publiée ne peut pas être supprimée.' });
    }
    if (post.status === 'programme') {
      return res.status(409).json({ success: false, error: 'Annulez la programmation avant de supprimer cette publication.' });
    }

    const { error } = await req.db
      .from('editorial_posts')
      .delete()
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId);
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/posts/:id/schedule', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  try {
    let when = null;
    if (typeof req.body?.local_datetime === 'string') {
      when = zonedToUtc(req.body.local_datetime, await spaceTimezone(req));
    } else if (typeof req.body?.scheduled_at === 'string') {
      when = new Date(req.body.scheduled_at);
    }

    if (!when || Number.isNaN(when.getTime())) {
      return res.status(400).json({ success: false, error: 'Date de programmation invalide.' });
    }
    if (when.getTime() < Date.now() + 60_000) {
      return res.status(400).json({ success: false, error: 'La date doit être dans le futur (au moins 1 minute).' });
    }

    const post = await loadPost(req, req.params.id);
    if (!post) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    if (post.status === 'publie') return res.status(409).json({ success: false, error: 'Déjà publiée.' });
    if (!post.caption?.trim()) {
      return res.status(400).json({ success: false, error: 'Rédigez la légende avant de programmer.' });
    }
    if (captionIncomplete(post.caption)) {
      return res.status(409).json({ success: false, error: CAPTION_INCOMPLETE_MSG });
    }
    if (post.ai_generated_at && !post.reviewed_at) {
      return res.status(409).json({ success: false, error: 'Validez le contenu généré avant de programmer ou publier.' });
    }
    const stale = await staleReason(req, post);
    if (stale) return res.status(409).json({ success: false, error: stale });

    const { data, error } = await req.db
      .from('editorial_posts')
      .update({
        status: 'programme',
        scheduled_at: when.toISOString(),
        publish_attempts: 0,
        last_error: null,
        updated_at: new Date().toISOString(),
        updated_by: req.user.id,
      })
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true, post: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Publication immédiate : le post est passé en file puis le workflow publish-now.yml est déclenché pour ce seul post.
router.post('/posts/:id/publish-now', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  try {
    const post = await loadPost(req, req.params.id);
    if (!post) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    if (post.status === 'publie') return res.status(409).json({ success: false, error: 'Déjà publiée.' });
    if (post.status === 'programme') {
      return res.status(409).json({ success: false, error: 'Déjà programmée : annulez la programmation pour la modifier.' });
    }
    if (!post.caption?.trim()) {
      return res.status(400).json({ success: false, error: 'Rédigez la légende avant de publier.' });
    }
    if (captionIncomplete(post.caption)) {
      return res.status(409).json({ success: false, error: CAPTION_INCOMPLETE_MSG });
    }
    if (post.ai_generated_at && !post.reviewed_at) {
      return res.status(409).json({ success: false, error: 'Validez le contenu généré avant de programmer ou publier.' });
    }
    const stale = await staleReason(req, post);
    if (stale) return res.status(409).json({ success: false, error: stale });

    const now = new Date().toISOString();
    const { data, error } = await req.db
      .from('editorial_posts')
      .update({
        status: 'programme',
        scheduled_at: now,
        publish_requested_at: now,
        publish_attempts: 0,
        last_error: null,
        updated_at: now,
        updated_by: req.user.id,
      })
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });

    let dispatched = true;
    let dispatchError = null;
    try {
      await dispatchPublishNow(data.id);
    } catch (err) {
      dispatched = false;
      dispatchError = err.message;
      console.error('publish-now : déclenchement impossible', data.id, err.message);
    }

    res.status(202).json({
      success: true,
      post: data,
      dispatched,
      message: dispatched
        ? 'Publication lancée. Le résultat s’affichera dans quelques instants.'
        : `Publication mise en file, mais le déclenchement immédiat a échoué (${dispatchError}). Elle partira au prochain passage du planificateur, dans un délai maximal de 10 minutes.`,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Statut d'une publication, pour suivre le résultat réel après « Publier maintenant »
router.get('/posts/:id/status', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  try {
    const { data, error } = await req.db
      .from('editorial_posts')
      .select('id, status, scheduled_at, publish_requested_at, external_id, last_error, updated_at')
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .maybeSingle();
    if (error) return res.status(500).json({ success: false, error: error.message });
    if (!data) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    res.json({ success: true, post: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/posts/:id/cancel', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  try {
    const post = await loadPost(req, req.params.id);
    if (!post) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    if (post.status !== 'programme') {
      return res.status(409).json({ success: false, error: "Cette publication n'est pas programmée." });
    }

    const { data, error } = await req.db
      .from('editorial_posts')
      .update({
        status: 'brouillon',
        scheduled_at: null,
        publish_requested_at: null,
        updated_at: new Date().toISOString(),
        updated_by: req.user.id,
      })
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true, post: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;

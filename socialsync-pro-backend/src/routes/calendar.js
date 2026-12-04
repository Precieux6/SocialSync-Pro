// socialsync-pro-backend/src/routes/calendar.js
import express from 'express';
import { requireRole } from '../middleware/auth.js';
import {
  dayIndexOf,
  ensureRange,
  isValidIsoDate,
  isWeekEnd,
  isWeekStart,
  isoWeekNumber,
  parisToday,
  startOfWeek,
} from '../services/calendarBlocks.js';
import {
  resetGeneratedPost,
  resetGeneratedPosts,
  resetGeneratedWeek,
} from '../services/regeneration.js';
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

const THEME_EDITORS = requireRole('Propriétaire', 'Éditeur', 'Community Manager');

const AI_KEYS = ['caption', 'image_prompt', 'thumbnail_prompt', 'first_comment', 'tags', 'script', 'slides'];
const HUMAN_KEYS = [...AI_KEYS, 'media_urls', 'video_url'];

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

async function countValidatedOnDay(req, date) {
  const { data, error } = await req.db
    .from('editorial_posts')
    .select('id')
    .eq('owner_id', req.ownerId)
    .eq('post_date', date)
    .eq('is_adhoc', false)
    .eq('status', 'brouillon')
    .not('reviewed_at', 'is', null)
    .is('manual_edited_at', null);
  if (error) throw new Error(error.message);
  return data?.length ?? 0;
}

const emptyish = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
const sameContent = (a, b) =>
  JSON.stringify(emptyish(a) ? null : a) === JSON.stringify(emptyish(b) ? null : b);

const weekStarted = (weekStart) => weekStart <= parisToday();

// Garantit que chaque publication planifiée sur une date dispose de ses fiches
// sur tous les réseaux (instagram, facebook, youtube, tiktok) en recopiant
// le contenu déjà rédigé s'il existe.
async function ensureMultiPlatformPosts(db, ownerId, posts) {
  if (!Array.isArray(posts) || !posts.length) return posts;

  const groups = new Map();
  for (const p of posts) {
    if (p.is_adhoc || p.source_post_id) continue;
    const key = `${p.post_date}|${p.format}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }

  const toInsert = [];
  for (const group of groups.values()) {
    const existingPlatforms = new Set(group.map((p) => String(p.platform || '').toLowerCase()));
    const templatePost =
      group.find((p) => p.caption?.trim() || p.ai_generated_at) || group[0];

    for (const net of PLATFORMS) {
      if (existingPlatforms.has(net)) continue;
      toInsert.push({
        owner_id: ownerId,
        post_date: templatePost.post_date,
        week_num: templatePost.week_num ?? isoWeekNumber(templatePost.post_date),
        day_index: templatePost.day_index ?? dayIndexOf(templatePost.post_date),
        publish_time: templatePost.publish_time ?? null,
        format: templatePost.format,
        platform: net,
        status: 'brouillon',
        is_adhoc: false,
        brief: templatePost.brief || '',
        caption: templatePost.caption || '',
        first_comment: templatePost.first_comment || '',
        tags: Array.isArray(templatePost.tags) ? templatePost.tags : [],
        image_prompt: templatePost.image_prompt || '',
        thumbnail_prompt: templatePost.thumbnail_prompt || '',
        script: templatePost.script || '',
        slides: Array.isArray(templatePost.slides) ? templatePost.slides : [],
        media_urls: Array.isArray(templatePost.media_urls) ? templatePost.media_urls : [],
        video_url: templatePost.video_url || null,
        ai_generated_at: templatePost.ai_generated_at || null,
      });
    }
  }

  if (!toInsert.length) return posts;

  const { data: inserted, error } = await db
    .from('editorial_posts')
    .insert(toInsert)
    .select('*');

  if (error) {
    console.warn('ensureMultiPlatformPosts :', error.message);
    return posts;
  }

  return [...posts, ...(inserted || [])];
}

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
      return res.json({
        success: true,
        generation: { queued: false, reset: false, started: weekStarted(weekStart), weekStart },
      });
    }

    const resetCount = await resetGeneratedWeek(req.db, req.ownerId, weekStart);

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
        gen_requested_at: now,
        gen_done_at: null,
      }], { onConflict: 'owner_id,week_start' })
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });

    res.json({
      success: true,
      updatedWeek: data,
      generation: {
        queued: true,
        reset: true,
        resetCount,
        started: weekStarted(weekStart),
        weekStart,
      },
    });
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

router.put('/daily-themes/:date', THEME_EDITORS, async (req, res) => {
  const date = String(req.params.date || '');
  if (!isValidIsoDate(date)) return res.status(400).json({ success: false, error: 'Date invalide.' });

  const title = String(req.body?.title || '').trim().slice(0, 200);
  const includeValidated = req.body?.includeValidated === true;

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

    const skippedValidated = includeValidated ? 0 : await countValidatedOnDay(req, date);
    const reset = await resetGeneratedPosts(req.db, req.ownerId, {
      from: date,
      to: date,
      includeValidated,
    });

    res.json({
      success: true,
      date,
      dailyTheme: title || null,
      reset,
      skippedValidated,
      weekStart: startOfWeek(date),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/posts', async (req, res) => {
  const range = parseRange(req);
  if (range.error) return res.status(400).json({ success: false, error: range.error });

  try {
    await ensureRange(req.db, req.ownerId, range.from, range.to);

    const { data, error } = await req.db
      .from('editorial_posts')
      .select('*')
      .eq('owner_id', req.ownerId)
      .gte('post_date', range.from)
      .lte('post_date', range.to)
      .order('post_date', { ascending: true })
      .order('publish_time', { ascending: true });
    if (error) return res.status(500).json({ success: false, error: error.message });

    const syncedPosts = await ensureMultiPlatformPosts(req.db, req.ownerId, data || []);

    const [themes, timezone] = await Promise.all([
      loadThemes(req, range.from, range.to),
      spaceTimezone(req),
    ]);
    res.json({ success: true, from: range.from, to: range.to, themes, timezone, posts: syncedPosts });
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
    };

    if (req.body?.brief !== undefined) {
      insertRow.brief = String(req.body.brief || '').trim().slice(0, 5000);
    }
    if (req.body?.caption !== undefined) {
      insertRow.caption = String(req.body.caption || '').slice(0, 2200);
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

router.put('/posts/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  const b = req.body || {};
  const patch = {};

  if (b.brief !== undefined) patch.brief = String(b.brief).trim().slice(0, 5000);
  if (b.caption !== undefined) patch.caption = String(b.caption).slice(0, 2200);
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

    const now = new Date().toISOString();
    const briefChanged = 'brief' in patch && patch.brief !== String(current.brief || '').trim();
    const contentChanged = HUMAN_KEYS.some((k) => k in patch && !sameContent(patch[k], current[k]));

    let generation = null;
    if (briefChanged) {
      if (current.status === 'programme') {
        generation = { skipped: 'Brief enregistré. Publication programmée : annulez la programmation pour régénérer le contenu.' };
      } else if (current.is_adhoc) {
        generation = { skipped: 'Brief enregistré. Publication hors plan : rédigée à la main.' };
      } else if (current.manual_edited_at || contentChanged) {
        generation = { skipped: "Brief enregistré. Contenu modifié à la main : il n'a pas été régénéré." };
      } else {
        generation = { reset: true, weekStart: startOfWeek(current.post_date) };
      }
    }

    if (generation?.reset) {
      for (const k of AI_KEYS) delete patch[k];
    } else if (contentChanged) {
      patch.manual_edited_at = now;
      if (current.ai_generated_at) patch.reviewed_at = null;
    }
    patch.updated_at = now;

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
    }

    res.json({ success: true, post, generation });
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

    const now = new Date().toISOString();
    const { data, error } = await req.db
      .from('editorial_posts')
      .update({ reviewed_at: now, updated_at: now })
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
    if (post.ai_generated_at && !post.reviewed_at) {
      return res.status(409).json({ success: false, error: 'Validez le contenu généré avant de programmer ou publier.' });
    }

    const { data, error } = await req.db
      .from('editorial_posts')
      .update({ status: 'programme', scheduled_at: when.toISOString(), updated_at: new Date().toISOString() })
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

router.post('/posts/:id/publish-now', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  try {
    const post = await loadPost(req, req.params.id);
    if (!post) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    if (post.status === 'publie') return res.status(409).json({ success: false, error: 'Déjà publiée.' });
    if (!post.caption?.trim()) {
      return res.status(400).json({ success: false, error: 'Rédigez la légende avant de publier.' });
    }
    if (post.ai_generated_at && !post.reviewed_at) {
      return res.status(409).json({ success: false, error: 'Validez le contenu généré avant de programmer ou publier.' });
    }

    const now = new Date().toISOString();
    const { data, error } = await req.db
      .from('editorial_posts')
      .update({ status: 'programme', scheduled_at: now, updated_at: now })
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .select()
      .single();
    if (error) return res.status(500).json({ success: false, error: error.message });

    res.status(202).json({ success: true, post: data, message: 'Publication enregistrée pour envoi immédiat.' });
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
      .update({ status: 'brouillon', scheduled_at: null, updated_at: new Date().toISOString() })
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

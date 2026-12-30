// socialsync-pro-backend/src/routes/internal.js
import express from 'express';
import crypto from 'crypto';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';
import { decryptSecret } from '../utils/crypto.js';
import { publishInstagram } from '../services/publishers/instagram.js';
import { publishFacebook } from '../services/publishers/facebook.js';
import { addDays, parisToday, startOfWeek } from '../services/calendarBlocks.js';
import { isBriefOpen } from '../services/generationWindow.js';
import {
  runContentAutomation,
  runWeekStep,
} from '../services/contentPlanner.js';
import { runStrategyStep } from '../services/strategyAgent.js';
import { syncInstagramStats } from '../services/instagramInsights.js';
import { syncYouTubeStats } from '../services/youtubeInsights.js';
import { syncTikTokStats } from '../services/tiktokInsights.js';
import { sendVideoReminders } from '../services/reminders.js';
import { purgeExpiredClips } from '../services/clipPurge.js';
import { purgeStaleDraftVideos } from '../services/draftVideoPurge.js';
import { syncComments } from '../services/commentsSync.js';
import { deleteR2Object, getR2Client, objectExists } from '../services/r2Storage.js';
import {
  STALE_MESSAGE,
  currentSubjectFor,
  isStale,
} from '../services/subjects.js';
import { captionBlocker } from '../services/publishGate.js';

const router = express.Router();

const BATCH_SIZE = 5;
const MAX_ATTEMPTS = 3;
const CONTENT_BUDGET_MS = 50_000;
const SCRIPTS_BUDGET_MS = 50_000;

// Budget de week-jobs. La fonction Vercel est limitée à 60 s (vercel.json) : on garde une marge
// de 5 s pour la réponse HTTP. Le client GitHub attend 150 s (socialsync-jobs.yml) ; la boucle
// de week-jobs ne lance jamais une étape qui dépasserait ce budget.
const WEEK_FUNCTION_LIMIT_MS = 60_000;
const WEEK_RESPONSE_MARGIN_MS = 5_000;
const WEEK_BUDGET_MS = WEEK_FUNCTION_LIMIT_MS - WEEK_RESPONSE_MARGIN_MS; // 55 s
// Une étape ne démarre que si elle dispose d'au moins ce temps (doit rester ≥ MIN_STEP_START_MS de contentPlanner).
const WEEK_MIN_STEP_MS = 25_000;
const WEEK_SAFETY_MARGIN_MS = 3_000;

const STRATEGY_BUDGET_MS = 45_000;
const STATS_BUDGET_MS = 45_000;
const COMMENTS_BUDGET_MS = 45_000;
const STUCK_AFTER_MS = 15 * 60_000;
const MAX_DETAILS = 5;
const VIDEO_BUCKET = process.env.SUPABASE_VIDEO_BUCKET || 'videos';
const SIGNED_PUBLISH_URL_TTL_SEC = 1800; // 30 minutes pour le téléchargement par le réseau social
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Formats filmés : publiés par le workflow publish-video.yml (hors de Vercel, sans limite de 60 s)
const VIDEO_FORMATS = ['Vidéo courte', 'Vidéo long format', 'Séance YouTube', 'Live'];
const GH_API = 'https://api.github.com';

// Purge du cache des sources : lots bornés pour rester dans le temps d'une fonction
const MEDIA_PURGE_BATCH = 100;
// Réconciliation : objets sources de plus de 12 jours (rétention 10 jours + marge) sans référence
const JANITOR_GRACE_DAYS = 12;
const JANITOR_PAGE_SIZE = 1000;
const JANITOR_MAX_PAGES = 20;
const JANITOR_BUDGET_MS = 45_000;

// Seuls les formats image sont publiés dans Vercel. Les vidéos passent par publish-video.yml.
const PUBLISHERS = {
  instagram: publishInstagram,
  facebook: publishFacebook,
};

// Comparaison en temps constant pour éviter les attaques par timing
function secretMatches(received) {
  const expected = process.env.CRON_SECRET || '';
  if (!expected || expected.length < 32 || !received) return false;
  const a = Buffer.from(String(received));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Vercel Cron envoie « Authorization: Bearer <CRON_SECRET> ».
// Les appels manuels et GitHub Actions utilisent l'en-tête X-Cron-Secret.
function isAuthorized(req) {
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return secretMatches(req.headers['x-cron-secret']) || secretMatches(bearer);
}

// Libellé lisible d'une erreur : statut HTTP et type d'erreur, si présents
function describeError(err) {
  const parts = [];
  if (err?.status) parts.push(`HTTP ${err.status}`);
  const type = err?.error?.error?.type || err?.error?.type || err?.code;
  if (type) parts.push(String(type));
  parts.push(err?.message || String(err));
  return parts.join(' · ');
}

// Référence « r2://bucket/cle » -> { bucket, key }, ou null
function parseR2Uri(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str.startsWith('r2://')) return null;
  const withoutScheme = str.slice(5);
  const slashIdx = withoutScheme.indexOf('/');
  if (slashIdx <= 0) return null;
  return {
    bucket: withoutScheme.slice(0, slashIdx),
    key: withoutScheme.slice(slashIdx + 1),
  };
}

// Lit toutes les lignes d'une requête paginée par tranches de 1000
async function collectAll(buildQuery) {
  const out = [];
  let from = 0;
  for (;;) {
    const { data, error } = await buildQuery().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
    from += 1000;
  }
  return out;
}

// Identifiants réseau d'un espace, déchiffrés uniquement côté serveur
async function loadCredentials(admin, ownerId) {
  const { data, error } = await admin
    .from('owner_settings')
    .select('social_accounts_encrypted')
    .eq('owner_id', ownerId)
    .maybeSingle();
  if (error) throw new Error(error.message);

  const raw = decryptSecret(data?.social_accounts_encrypted);
  if (!raw) throw new Error('Comptes réseaux absents ou illisibles pour cet espace.');
  return JSON.parse(raw);
}

// Erreur dédiée : la vidéo référencée n'existe plus dans le stockage. Traitée sans échec réseau.
class VideoMissingError extends Error {
  constructor() {
    super('Vidéo introuvable dans le stockage : redéposez-la');
    this.name = 'VideoMissingError';
  }
}

// Convertit une référence r2:// ou un chemin de bucket privé Supabase en URL signée https
async function resolvePublishablePost(admin, post) {
  if (!post?.video_url || /^https?:\/\//i.test(post.video_url)) {
    return post;
  }

  const r2Target = parseR2Uri(post.video_url);
  if (r2Target) {
    const exists = await objectExists(r2Target);
    if (!exists) throw new VideoMissingError();
    const signedUrl = await getSignedUrl(
      getR2Client(),
      new GetObjectCommand({ Bucket: r2Target.bucket, Key: r2Target.key }),
      { expiresIn: SIGNED_PUBLISH_URL_TTL_SEC }
    );
    return { ...post, video_url: signedUrl };
  }

  const cleanPath = String(post.video_url)
    .replace(/^\/+/, '')
    .replace(new RegExp(`^${VIDEO_BUCKET}/`), '');
  if (!cleanPath) return post;

  const { data, error } = await admin.storage
    .from(VIDEO_BUCKET)
    .createSignedUrl(cleanPath, SIGNED_PUBLISH_URL_TTL_SEC);
  if (error || !data?.signedUrl) {
    if (error && /not found|does not exist|object not found/i.test(error.message || '')) {
      throw new VideoMissingError();
    }
    throw new Error(`Impossible de signer l'URL vidéo (${error?.message || 'chemin invalide'}).`);
  }
  return { ...post, video_url: data.signedUrl };
}

async function publishToNetwork(post, creds) {
  const publisher = PUBLISHERS[post.platform];
  if (!publisher) throw new Error(`Publication vers ${post.platform} non encore branchée.`);
  const platformCreds = creds[post.platform];
  if (!platformCreds) throw new Error(`Compte ${post.platform} non configuré pour cet espace.`);
  return publisher(post, platformCreds);
}

// Déclenche le workflow publish-video.yml pour une publication vidéo.
// Lève une erreur si GitHub refuse : l'appelant remet alors la publication en « programme ».
async function dispatchVideoPublish(postId) {
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!repo || !token) {
    throw new Error('GitHub non configuré (GITHUB_REPO ou GITHUB_DISPATCH_TOKEN absent)');
  }

  const res = await fetch(`${GH_API}/repos/${repo}/actions/workflows/publish-video.yml/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'socialsync-pro',
    },
    body: JSON.stringify({
      ref: process.env.GITHUB_SHORTS_REF || 'main',
      inputs: { post_id: postId },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`GitHub a refusé le déclenchement (HTTP ${res.status}) ${detail.slice(0, 200)}`);
  }
}

// Enregistre le succès ; réessaie car le post est déjà sur le réseau
async function markPublished(admin, id, externalId, warning) {
  for (let i = 0; i < 3; i += 1) {
    const { error } = await admin
      .from('editorial_posts')
      .update({
        status: 'publie',
        external_id: externalId ?? null,
        last_error: warning ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id);
    if (!error) return true;
    console.error(`publish-due : statut « publié » non enregistré (essai ${i + 1}) :`, id, error.message);
  }
  return false;
}

// Posts restés « en_cours » après un arrêt brutal. On ne les republie jamais
// automatiquement : ils passent en échec pour vérification manuelle.
async function recoverStuckPosts(admin, nowIso) {
  const cutoff = new Date(Date.now() - STUCK_AFTER_MS).toISOString();
  const { error } = await admin
    .from('editorial_posts')
    .update({
      status: 'echec',
      last_error: 'Publication interrompue : vérifiez sur le réseau avant de reprogrammer.',
      updated_at: nowIso,
    })
    .eq('status', 'en_cours')
    .lt('updated_at', cutoff);
  if (error) console.error('publish-due : récupération des posts bloqués :', error.message);
}

// Supprime un objet de la source (R2 ou Supabase). Une suppression R2 d'un objet absent réussit.
async function removeStoredObject(admin, bucket, path) {
  if (bucket === process.env.R2_BUCKET) {
    await deleteR2Object({ bucket, key: path });
    return;
  }
  const { error } = await admin.storage.from(bucket).remove([path]);
  if (error) throw new Error(`suppression ${bucket} : ${error.message}`);
}

// Retire le lien vers une source expirée des publications qui ne sont pas encore parties.
async function detachPosts(admin, row) {
  const refs = [`r2://${row.bucket_name}/${row.storage_path}`, row.storage_path];
  const { data, error } = await admin
    .from('editorial_posts')
    .update({ video_url: null, updated_at: new Date().toISOString() })
    .eq('owner_id', row.owner_id)
    .in('video_url', refs)
    .not('status', 'in', '(programme,en_cours)')
    .select('id');
  if (error) throw new Error(`détachement des publications : ${error.message}`);
  return (data || []).length;
}

// Purge les sources expirées (> 10 j). Chaque ligne est traitée seule.
async function purgeExpiredMediaCache(admin, nowIso) {
  const report = { purged: 0, detached: 0, errors: 0 };

  const { data: rows, error } = await admin
    .from('team_media_cache')
    .select('id, owner_id, bucket_name, storage_path')
    .eq('status', 'active')
    .lte('expires_at', nowIso)
    .limit(MEDIA_PURGE_BATCH);
  if (error) throw new Error(`lecture du cache expiré : ${error.message}`);

  for (const row of rows || []) {
    if (!row.bucket_name || !row.storage_path) continue;
    try {
      await removeStoredObject(admin, row.bucket_name, row.storage_path);
      report.detached += await detachPosts(admin, row);

      const { error: uErr } = await admin
        .from('team_media_cache')
        .update({ status: 'expired', deleted_at: nowIso })
        .eq('id', row.id);
      if (uErr) throw new Error(`mise à jour du cache : ${uErr.message}`);
      report.purged += 1;
    } catch (err) {
      report.errors += 1;
      console.error('purge-media-cache :', row.storage_path, describeError(err));
    }
  }
  return report;
}

// Clés R2 encore référencées : cache actif et publications vers des sources privées.
async function referencedR2Keys(admin) {
  const bucket = process.env.R2_BUCKET;
  const keys = new Set();

  const cache = await collectAll(() => admin
    .from('team_media_cache')
    .select('id, storage_path')
    .eq('bucket_name', bucket)
    .eq('status', 'active')
    .order('id', { ascending: true }));
  for (const row of cache) keys.add(row.storage_path);

  const posts = await collectAll(() => admin
    .from('editorial_posts')
    .select('id, video_url')
    .like('video_url', `r2://${bucket}/%`)
    .order('id', { ascending: true }));
  for (const row of posts) {
    const target = parseR2Uri(row.video_url);
    if (target) keys.add(target.key);
  }
  return keys;
}

// GET|POST /api/internal/storage-janitor : supprime les objets sources orphelins.
async function storageJanitorJob(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  const dryRun = req.query?.dry === '1' || req.body?.dryRun === true;
  const t0 = Date.now();

  try {
    const admin = getSupabaseAdmin();
    const r2 = getR2Client();
    const bucket = process.env.R2_BUCKET;
    const referenced = await referencedR2Keys(admin);
    const cutoff = Date.now() - JANITOR_GRACE_DAYS * 86_400_000;

    const report = {
      dryRun,
      referenced: referenced.size,
      listed: 0,
      young: 0,
      orphans: 0,
      deleted: 0,
      errors: 0,
      budgetReached: false,
      details: [],
    };

    let token;
    let pages = 0;
    do {
      if (Date.now() - t0 > JANITOR_BUDGET_MS) {
        report.budgetReached = true;
        break;
      }

      const page = await r2.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: 'spaces/',
        MaxKeys: JANITOR_PAGE_SIZE,
        ContinuationToken: token,
      }));
      pages += 1;

      for (const obj of page.Contents || []) {
        report.listed += 1;
        if (!obj.Key || referenced.has(obj.Key)) continue;
        if (!obj.LastModified || obj.LastModified.getTime() > cutoff) {
          report.young += 1;
          continue;
        }

        report.orphans += 1;
        if (dryRun) continue;

        try {
          await deleteR2Object({ bucket, key: obj.Key });
          report.deleted += 1;
        } catch (err) {
          report.errors += 1;
          if (report.details.length < MAX_DETAILS) {
            report.details.push(`${obj.Key} : ${describeError(err)}`);
          }
        }
      }

      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token && pages < JANITOR_MAX_PAGES);

    res.json({ success: true, ...report });
  } catch (err) {
    console.error('storage-janitor :', describeError(err));
    res.status(500).json({ success: false, error: 'Erreur interne du job.', detail: describeError(err) });
  }
}

// Vérifie qu'une publication est toujours prête à partir : validée, complète et non modifiée depuis.
function blockingReason(post) {
  if (post.ai_generated_at && !post.reviewed_at) {
    return 'contenu généré non validé : publication bloquée';
  }
  return captionBlocker(post.caption);
}

// GET|POST /api/internal/publish-due
// Paramètre optionnel post_id : ne traite que cette publication.
// Une publication dont le sujet a changé depuis sa rédaction n'est jamais publiée : elle repasse en brouillon.
// Les vidéos ne sont pas publiées ici : elles passent en « en_cours » et sont confiées au workflow publish-video.yml,
// qui n'a pas la limite de 60 s de Vercel.
async function publishDue(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  const rawPostId = req.body?.post_id ?? req.query?.post_id ?? null;
  const onlyPostId = rawPostId ? String(rawPostId).trim() : null;
  if (onlyPostId && !UUID_RE.test(onlyPostId)) {
    return res.status(400).json({ success: false, error: 'post_id invalide.' });
  }

  try {
    const admin = getSupabaseAdmin();
    const nowIso = new Date().toISOString();

    await recoverStuckPosts(admin, nowIso);

    let query = admin
      .from('editorial_posts')
      .select('id, owner_id, platform, format, post_date, caption, tags, first_comment, media_urls, video_url, publish_attempts, ai_generated_at, ai_subject, reviewed_at')
      .eq('status', 'programme')
      .lte('scheduled_at', nowIso);
    if (onlyPostId) {
      query = query.eq('id', onlyPostId);
    }
    const { data: due, error: dErr } = await query
      .order('scheduled_at', { ascending: true })
      .limit(onlyPostId ? 1 : BATCH_SIZE);
    if (dErr) throw new Error(dErr.message);

    const credsByOwner = new Map();
    const results = {
      claimed: 0,
      published: 0,
      dispatched: 0,
      failed: 0,
      skipped: 0,
      unconfirmed: 0,
      blocked: 0,
    };

    for (const post of due || []) {
      // Contrôle avant tout verrou : sujet périmé, contenu non validé, légende vide ou coupée ne partent jamais
      const subject = await currentSubjectFor(admin, post.owner_id, post.post_date);
      const blocked = isStale(post, subject) ? STALE_MESSAGE : blockingReason(post);
      if (blocked) {
        const { error: bErr } = await admin
          .from('editorial_posts')
          .update({ status: 'brouillon', scheduled_at: null, last_error: blocked, updated_at: nowIso })
          .eq('id', post.id)
          .eq('status', 'programme');
        if (bErr) console.error('publish-due : blocage non enregistré', post.id, bErr.message);
        results.blocked += 1;
        continue;
      }

      // Verrou atomique : une seule exécution peut passer le post à « en_cours »
      const { data: claimed, error: cErr } = await admin
        .from('editorial_posts')
        .update({
          status: 'en_cours',
          publish_attempts: (post.publish_attempts || 0) + 1,
          updated_at: nowIso,
        })
        .eq('id', post.id)
        .eq('status', 'programme')
        .select('id')
        .maybeSingle();
      if (cErr) {
        console.error('publish-due : verrou impossible', post.id, cErr.message);
        results.failed += 1;
        continue;
      }
      if (!claimed) {
        results.skipped += 1;
        continue;
      }
      results.claimed += 1;

      // Vidéo : confiée au workflow. Si GitHub refuse, la publication repasse en « programme » pour le passage suivant.
      if (VIDEO_FORMATS.includes(post.format)) {
        try {
          if (!post.video_url) throw new Error('aucune vidéo associée');
          await dispatchVideoPublish(post.id);
          results.dispatched += 1;
        } catch (err) {
          const { error: rErr } = await admin
            .from('editorial_posts')
            .update({
              status: 'programme',
              last_error: `Déclenchement de la publication vidéo impossible : ${String(err.message).slice(0, 400)}`,
              updated_at: new Date().toISOString(),
            })
            .eq('id', post.id);
          if (rErr) console.error('publish-due : remise en programme impossible', post.id, rErr.message);
          results.failed += 1;
        }
        continue;
      }

      try {
        if (!credsByOwner.has(post.owner_id)) {
          credsByOwner.set(post.owner_id, await loadCredentials(admin, post.owner_id));
        }
        const publishablePost = await resolvePublishablePost(admin, post);
        const { externalId, warning } = await publishToNetwork(publishablePost, credsByOwner.get(post.owner_id));

        const saved = await markPublished(admin, post.id, externalId, warning);
        if (!saved) results.unconfirmed += 1;
        results.published += 1;
      } catch (err) {
        // Vidéo absente : rien n'est parti sur le réseau, la publication repasse en brouillon à redéposer
        if (err instanceof VideoMissingError) {
          const { error: mErr } = await admin
            .from('editorial_posts')
            .update({
              status: 'brouillon',
              scheduled_at: null,
              last_error: err.message,
              updated_at: new Date().toISOString(),
            })
            .eq('id', post.id);
          if (mErr) console.error('publish-due : vidéo manquante non enregistrée', post.id, mErr.message);
          results.blocked += 1;
          continue;
        }

        // Erreur réseau ou de droits : la publication reste programmée pour le passage suivant
        const attempts = (post.publish_attempts || 0) + 1;
        // Si la publication a peut-être abouti côté réseau, on ne relance jamais automatiquement
        const nextStatus = err.ambiguous || attempts >= MAX_ATTEMPTS ? 'echec' : 'programme';
        const detail = err.creationId
          ? `${String(err.message).slice(0, 400)} [conteneur ${err.creationId}]`
          : String(err.message).slice(0, 500);
        const { error: fErr } = await admin
          .from('editorial_posts')
          .update({ status: nextStatus, last_error: detail, updated_at: new Date().toISOString() })
          .eq('id', post.id);
        if (fErr) console.error('publish-due : échec non enregistré', post.id, fErr.message);
        results.failed += 1;
      }
    }

    res.json({ success: true, at: nowIso, postId: onlyPostId, ...results });
  } catch (err) {
    console.error('publish-due :', err);
    res.status(500).json({ success: false, error: 'Erreur interne du job.' });
  }
}

// Calendrier de référence d'un espace, s'il existe. Facultatif : null si absent.
function referenceOf(settings) {
  return settings?.reference_calendar?.content
    ? String(settings.reference_calendar.content).slice(0, 100000)
    : null;
}

// GET|POST /api/internal/content-job : rédaction automatique quotidienne (texte complet hors scripts).
// Le calendrier de référence est facultatif : le modèle hebdomadaire et les call-to-action suffisent.
async function contentJob(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  try {
    const admin = getSupabaseAdmin();
    const t0 = Date.now();
    const today = parisToday();

    const { data: spaces, error } = await admin
      .from('owner_settings')
      .select('owner_id, claude_key_encrypted, reference_calendar')
      .not('claude_key_encrypted', 'is', null)
      .eq('auto_generate', true)
      .range(0, 4999);
    if (error) throw new Error(error.message);

    const summary = { spaces: 0, generated: 0, errors: 0, budgetReached: false };

    for (const s of spaces || []) {
      if (Date.now() - t0 > CONTENT_BUDGET_MS) {
        summary.budgetReached = true;
        break;
      }
      summary.spaces += 1;

      try {
        const apiKey = decryptSecret(s.claude_key_encrypted);
        if (!apiKey) throw new Error('clé illisible');
        await runContentAutomation({
          db: admin,
          ownerId: s.owner_id,
          apiKey,
          reference: referenceOf(s),
          today,
          budgetMs: CONTENT_BUDGET_MS - (Date.now() - t0),
          skipScripts: true,
        });
        summary.generated += 1;
      } catch (err) {
        console.error('content-job : espace', s.owner_id, ':', err.message);
        summary.errors += 1;
      }
    }

    res.json({ success: true, today, ...summary });
  } catch (err) {
    console.error('content-job :', err);
    res.status(500).json({ success: false, error: 'Erreur interne du job.' });
  }
}

// GET|POST /api/internal/scripts-job : scripts longs, partie par partie.
// Le calendrier de référence est facultatif.
async function scriptsJob(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  try {
    const admin = getSupabaseAdmin();
    const t0 = Date.now();
    const today = parisToday();

    const { data: spaces, error } = await admin
      .from('owner_settings')
      .select('owner_id, claude_key_encrypted, reference_calendar')
      .not('claude_key_encrypted', 'is', null)
      .eq('auto_generate', true)
      .range(0, 4999);
    if (error) throw new Error(error.message);

    const summary = { spaces: 0, generated: 0, errors: 0, budgetReached: false };

    for (const s of spaces || []) {
      if (Date.now() - t0 > SCRIPTS_BUDGET_MS) {
        summary.budgetReached = true;
        break;
      }
      summary.spaces += 1;

      try {
        const apiKey = decryptSecret(s.claude_key_encrypted);
        if (!apiKey) throw new Error('clé illisible');
        await runContentAutomation({
          db: admin,
          ownerId: s.owner_id,
          apiKey,
          reference: referenceOf(s),
          today,
          budgetMs: SCRIPTS_BUDGET_MS - (Date.now() - t0),
          scriptsOnly: true,
        });
        summary.generated += 1;
      } catch (err) {
        console.error('scripts-job : espace', s.owner_id, ':', err.message);
        summary.errors += 1;
      }
    }

    res.json({ success: true, today, ...summary });
  } catch (err) {
    console.error('scripts-job :', err);
    res.status(500).json({ success: false, error: 'Erreur interne du job.' });
  }
}

// Ouvre automatiquement le brief des semaines qui n'ont pas encore été demandées et dont le thème est saisi.
// Le brief est possible dès la saisie du thème, jusqu'à la fin de la semaine (isBriefOpen).
// Une semaine dont les thématiques du jour sont en cours de proposition n'est pas ouverte.
async function openDueWeeks(admin) {
  const today = parisToday();
  const { data, error } = await admin
    .from('weeks_themes')
    .select('owner_id, week_start, strategy_requested_at, strategy_done_at')
    .is('gen_requested_at', null)
    .not('title', 'is', null)
    .neq('title', '')
    .gte('week_start', startOfWeek(today))
    .lte('week_start', addDays(today, 6))
    .limit(200);
  if (error) throw new Error(`ouverture des semaines : ${error.message}`);

  const ready = (data || []).filter(
    (r) => isBriefOpen(r.week_start, today) && !(r.strategy_requested_at && !r.strategy_done_at)
  );

  const now = new Date().toISOString();
  for (const r of ready) {
    const { error: uErr } = await admin
      .from('weeks_themes')
      .update({ gen_requested_at: now, gen_done_at: null })
      .eq('owner_id', r.owner_id)
      .eq('week_start', r.week_start)
      .is('gen_requested_at', null);
    if (uErr) console.error('ouverture de la semaine', r.week_start, uErr.message);
  }
  return ready.length;
}

// GET|POST /api/internal/week-jobs : poursuit la rédaction des demandes ouvertes (gen_requested_at).
// Budget strict : aucune étape ne démarre si le temps restant ne la couvre pas.
// Hors fenêtre vendredi-dimanche, contentPlanner ne traite que le brief : la semaine n'est pas bloquée.
// Le calendrier de référence est facultatif.
async function weekJobs(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  const t0 = Date.now();
  const remaining = () => WEEK_BUDGET_MS - (Date.now() - t0);

  try {
    const admin = getSupabaseAdmin();

    const opened = await openDueWeeks(admin);

    const { data: rows, error } = await admin
      .from('weeks_themes')
      .select('owner_id, week_start, gen_requested_at, gen_done_at')
      .not('gen_requested_at', 'is', null)
      .order('gen_requested_at', { ascending: true })
      .limit(100);
    if (error) throw new Error(error.message);

    const pending = (rows || []).filter(
      (r) => !r.gen_done_at || new Date(r.gen_done_at) < new Date(r.gen_requested_at)
    );
    const summary = { opened, pending: pending.length, steps: 0, weeksDone: 0, halted: 0, errors: 0, details: [] };
    const configs = new Map();

    for (const job of pending) {
      if (remaining() < WEEK_MIN_STEP_MS) break;

      try {
        if (!configs.has(job.owner_id)) {
          const { data: s, error: sErr } = await admin
            .from('owner_settings')
            .select('claude_key_encrypted, reference_calendar')
            .eq('owner_id', job.owner_id)
            .maybeSingle();
          if (sErr) throw new Error(sErr.message);
          configs.set(job.owner_id, {
            apiKey: decryptSecret(s?.claude_key_encrypted),
            reference: referenceOf(s),
          });
        }
        const cfg = configs.get(job.owner_id);
        if (!cfg.apiKey) throw new Error('clé Claude absente ou illisible (ENCRYPTION_KEY ?)');

        let done = false;
        while (!done && remaining() >= WEEK_MIN_STEP_MS) {
          const r = await runWeekStep({
            db: admin,
            ownerId: job.owner_id,
            apiKey: cfg.apiKey,
            reference: cfg.reference,
            weekStart: job.week_start,
            budgetMs: remaining() - WEEK_SAFETY_MARGIN_MS,
          });
          summary.steps += 1;
          if (r.done) {
            done = true;
            if (r.halted) summary.halted += 1;
          } else if (r.skipped) {
            // Budget ou hors fenêtre : cette semaine reprendra au passage suivant
            break;
          } else if (!r.generated && !r.failed && !r.requested) {
            // Aucune progression ni erreur signalée : on laisse la main à la semaine suivante
            break;
          }
        }

        if (done) {
          const { error: dErr } = await admin
            .from('weeks_themes')
            .update({ gen_done_at: new Date().toISOString() })
            .eq('owner_id', job.owner_id)
            .eq('week_start', job.week_start);
          if (dErr) throw new Error(dErr.message);
          summary.weeksDone += 1;
        }
      } catch (err) {
        summary.errors += 1;
        const detail = `${job.week_start} : ${describeError(err)}`;
        if (summary.details.length < MAX_DETAILS) summary.details.push(detail);
        console.error('week-jobs : semaine', job.week_start, ':', describeError(err));
      }
    }

    res.json({ success: true, ...summary, durationMs: Date.now() - t0 });
  } catch (err) {
    console.error('week-jobs :', describeError(err));
    res.status(500).json({ success: false, error: 'Erreur interne du job.', detail: describeError(err), durationMs: Date.now() - t0 });
  }
}

// GET|POST /api/internal/strategy-job : propose les thématiques du jour de la semaine dont le thème vient d'être saisi.
// Ne dépend pas de la rédaction : le thème suffit à déclencher l'agent. Le calendrier de référence est facultatif.
async function strategyJob(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  try {
    const admin = getSupabaseAdmin();
    const t0 = Date.now();
    const today = parisToday();

    const { data: spaces, error } = await admin
      .from('owner_settings')
      .select('owner_id, claude_key_encrypted, reference_calendar')
      .not('claude_key_encrypted', 'is', null)
      .range(0, 4999);
    if (error) throw new Error(error.message);

    const summary = { spaces: 0, proposed: 0, skipped: 0, errors: 0, details: [] };

    for (const s of spaces || []) {
      const remaining = STRATEGY_BUDGET_MS - (Date.now() - t0);
      if (remaining <= 0) break;
      summary.spaces += 1;

      try {
        const apiKey = decryptSecret(s.claude_key_encrypted);
        if (!apiKey) throw new Error('clé illisible');

        const r = await runStrategyStep({
          db: admin,
          ownerId: s.owner_id,
          apiKey,
          reference: referenceOf(s),
          today,
          budgetMs: remaining,
        });

        if (r.proposed) {
          summary.proposed += 1;
          if (summary.details.length < MAX_DETAILS) {
            summary.details.push(`${r.weekStart} : « ${r.theme} »`);
          }
        } else {
          summary.skipped += 1;
        }
      } catch (err) {
        console.error('strategy-job : espace', s.owner_id, ':', describeError(err));
        summary.errors += 1;
        if (summary.details.length < MAX_DETAILS) {
          summary.details.push(`espace ${s.owner_id.slice(0, 8)} : ${describeError(err)}`);
        }
      }
    }

    res.json({ success: true, today, ...summary });
  } catch (err) {
    console.error('strategy-job :', describeError(err));
    res.status(500).json({ success: false, error: 'Erreur interne du job.', detail: describeError(err) });
  }
}

// GET|POST /api/internal/stats-job : statistiques des 30 derniers jours, par espace et par plateforme.
async function statsJob(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  try {
    const admin = getSupabaseAdmin();
    const t0 = Date.now();

    const { data: spaces, error } = await admin
      .from('owner_settings')
      .select('owner_id, social_accounts_encrypted')
      .not('social_accounts_encrypted', 'is', null)
      .range(0, 4999);
    if (error) throw new Error(error.message);

    const summary = {
      spaces: 0,
      synced: 0,
      skipped: 0,
      errors: 0,
      byPlatform: { instagram: 0, youtube: 0, tiktok: 0 },
      details: [],
    };

    const note = (msg) => {
      if (summary.details.length < MAX_DETAILS) summary.details.push(msg);
    };

    for (const s of spaces || []) {
      if (Date.now() - t0 > STATS_BUDGET_MS) {
        summary.budgetReached = true;
        break;
      }
      summary.spaces += 1;

      let creds = null;
      try {
        const raw = decryptSecret(s.social_accounts_encrypted);
        creds = raw ? JSON.parse(raw) : null;
      } catch {
        creds = null;
      }
      if (!creds) {
        summary.skipped += 1;
        continue;
      }

      // Instagram
      if (creds.instagram?.accountId && creds.instagram?.accessToken) {
        try {
          const r = await syncInstagramStats({
            admin,
            ownerId: s.owner_id,
            accountId: creds.instagram.accountId,
            token: creds.instagram.accessToken,
          });
          summary.synced += 1;
          summary.byPlatform.instagram += 1;
          note(`${s.owner_id.slice(0, 8)} Instagram : ${r.media} publication(s), ${r.days} jour(s)`);
        } catch (err) {
          summary.errors += 1;
          console.error('stats-job instagram : espace', s.owner_id, ':', describeError(err));
          note(`${s.owner_id.slice(0, 8)} Instagram : ${describeError(err)}`);
        }
      }

      // YouTube
      if (creds.youtube?.channelId && creds.youtube?.refreshToken) {
        try {
          const r = await syncYouTubeStats({
            admin,
            ownerId: s.owner_id,
            channelId: creds.youtube.channelId,
            refreshToken: creds.youtube.refreshToken,
          });
          summary.synced += 1;
          summary.byPlatform.youtube += 1;
          note(`${s.owner_id.slice(0, 8)} YouTube : ${r.days} jour(s)`);
        } catch (err) {
          summary.errors += 1;
          console.error('stats-job youtube : espace', s.owner_id, ':', describeError(err));
          note(`${s.owner_id.slice(0, 8)} YouTube : ${describeError(err)}`);
        }
      }

      // TikTok : nécessite l'access token renouvelé (géré par oauth-refresh)
      if (creds.tiktok?.userToken) {
        try {
          const r = await syncTikTokStats({ admin, ownerId: s.owner_id, userToken: creds.tiktok.userToken });
          summary.synced += 1;
          summary.byPlatform.tiktok += 1;
          note(`${s.owner_id.slice(0, 8)} TikTok : ${r.videos} vidéo(s), ${r.days} jour(s)`);
        } catch (err) {
          summary.errors += 1;
          console.error('stats-job tiktok : espace', s.owner_id, ':', describeError(err));
          note(`${s.owner_id.slice(0, 8)} TikTok : ${describeError(err)}`);
        }
      }
    }

    res.json({ success: true, ...summary });
  } catch (err) {
    console.error('stats-job :', describeError(err));
    res.status(500).json({ success: false, error: 'Erreur interne du job.', detail: describeError(err) });
  }
}

// GET|POST /api/internal/comments-sync : import des commentaires récents.
async function commentsSyncJob(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  try {
    const admin = getSupabaseAdmin();
    const t0 = Date.now();

    const { data: spaces, error } = await admin
      .from('owner_settings')
      .select('owner_id, social_accounts_encrypted')
      .not('social_accounts_encrypted', 'is', null)
      .range(0, 4999);
    if (error) throw new Error(error.message);

    const summary = { spaces: 0, synced: 0, skipped: 0, errors: 0, budgetReached: false, details: [] };

    for (const s of spaces || []) {
      if (Date.now() - t0 > COMMENTS_BUDGET_MS) {
        summary.budgetReached = true;
        break;
      }
      summary.spaces += 1;

      let creds = null;
      try {
        const raw = decryptSecret(s.social_accounts_encrypted);
        creds = raw ? JSON.parse(raw) : null;
      } catch {
        creds = null;
      }
      if (!creds) {
        summary.skipped += 1;
        continue;
      }

      const report = await syncComments({ admin, ownerId: s.owner_id, creds });
      summary.synced += 1;

      for (const e of report.errors) {
        summary.errors += 1;
        const detail = `${s.owner_id.slice(0, 8)} ${e}`;
        console.error('comments-sync :', detail);
        if (summary.details.length < MAX_DETAILS) summary.details.push(detail);
      }
    }

    res.json({ success: true, ...summary });
  } catch (err) {
    console.error('comments-sync :', describeError(err));
    res.status(500).json({ success: false, error: 'Erreur interne du job.', detail: describeError(err) });
  }
}

// GET|POST /api/internal/reminders : rappels de tournage et purges du stockage.
async function remindersJob(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  try {
    const admin = getSupabaseAdmin();
    const today = parisToday();
    const nowIso = new Date().toISOString();
    const remindersEnabled = String(process.env.REMINDERS_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

    let media = { purged: 0, detached: 0, errors: 0 };
    let mediaError = null;
    try {
      media = await purgeExpiredMediaCache(admin, nowIso);
    } catch (err) {
      mediaError = describeError(err);
      console.error('reminders : purge des sources :', mediaError);
    }

    let clips = null;
    let clipsError = null;
    try {
      clips = await purgeExpiredClips({ admin });
    } catch (err) {
      clipsError = describeError(err);
      console.error('reminders : purge des clips :', clipsError);
    }

    let drafts = null;
    let draftsError = null;
    try {
      drafts = await purgeStaleDraftVideos({ admin });
    } catch (err) {
      draftsError = describeError(err);
      console.error('reminders : purge des brouillons :', draftsError);
    }

    const summary = {
      remindersEnabled,
      spaces: 0,
      sent: 0,
      errors: 0,
      purgedMedia: media.purged,
      detachedPosts: media.detached,
      mediaErrors: media.errors,
      mediaError,
      purgedClips: clips?.deleted ?? 0,
      clipsKept: clips?.kept ?? 0,
      clipsUnlinked: clips?.unlinked ?? 0,
      clipsErrors: clips?.errors ?? 0,
      clipsError,
      purgedDraftFiles: drafts?.purgedFiles ?? 0,
      unlinkedDrafts: drafts?.unlinkedPosts ?? 0,
      draftsError,
    };

    if (!remindersEnabled) {
      console.warn('reminders : envoi désactivé (REMINDERS_ENABLED=false)');
      return res.json({ success: true, today, ...summary });
    }

    const { data: owners, error } = await admin
      .from('owner_settings')
      .select('owner_id')
      .range(0, 4999);
    if (error) throw new Error(error.message);

    for (const o of owners || []) {
      summary.spaces += 1;
      try {
        const r = await sendVideoReminders({ admin, ownerId: o.owner_id });
        summary.sent += r.sent || 0;
      } catch (err) {
        console.error('reminders : espace', o.owner_id, ':', err.message);
        summary.errors += 1;
      }
    }

    res.json({ success: true, today, ...summary });
  } catch (err) {
    console.error('reminders :', err);
    res.status(500).json({ success: false, error: 'Erreur interne du job.' });
  }
}

router.get('/publish-due', publishDue);
router.post('/publish-due', publishDue);
router.get('/content-job', contentJob);
router.post('/content-job', contentJob);
router.get('/scripts-job', scriptsJob);
router.post('/scripts-job', scriptsJob);
router.get('/week-jobs', weekJobs);
router.post('/week-jobs', weekJobs);
router.get('/strategy-job', strategyJob);
router.post('/strategy-job', strategyJob);
router.get('/stats-job', statsJob);
router.post('/stats-job', statsJob);
router.get('/comments-sync', commentsSyncJob);
router.post('/comments-sync', commentsSyncJob);
router.get('/reminders', remindersJob);
router.post('/reminders', remindersJob);
router.get('/storage-janitor', storageJanitorJob);
router.post('/storage-janitor', storageJanitorJob);

export default router;

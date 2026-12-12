// socialsync-pro-backend/src/routes/media.js
import express from 'express';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { requireRole } from '../middleware/auth.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';

const router = express.Router();

// Écriture réservée aux rôles d'édition. La lecture reste ouverte à tous les membres de l'espace.
const WRITE = requireRole('Propriétaire', 'Éditeur', 'Community Manager');

const ALLOWED_TYPES = ['image', 'video'];
const ALLOWED_KINDS = ['short', 'long', 'image', 'video'];
const WEEKLY_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;       // 5 Go par fenêtre glissante de 7 jours
const QUOTA_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_RETENTION_MS = 10 * 24 * 60 * 60 * 1000;     // rétention des vidéos d'équipe : 10 jours
const DEFAULT_MEDIA_BUCKET = process.env.SUPABASE_MEDIA_BUCKET || 'media';
const DEFAULT_VIDEO_BUCKET = process.env.SUPABASE_VIDEO_BUCKET || 'videos';
// Seuls ces buckets Supabase sont accessibles par cette route
const ALLOWED_SUPABASE_BUCKETS = [DEFAULT_MEDIA_BUCKET, DEFAULT_VIDEO_BUCKET];
// Statuts pour lesquels un fichier ne doit plus être supprimé
const LOCKED_STATUSES = ['programme', 'en_cours', 'publie'];
// Statuts pour lesquels le lien vers une vidéo purgée ne doit pas être retiré
const PURGE_PROTECTED_STATUSES = ['programme', 'en_cours'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIDEO_MIME_RE = /^video\/[a-z0-9.+-]+$/i;
const SUPABASE_PUBLIC_RE = /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/;

const R2_ENDPOINT = process.env.R2_ENDPOINT;
const R2_BUCKET = process.env.R2_BUCKET;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
// Bucket public des clips de shorts et son URL publique (sans slash final)
const R2_CLIPS_BUCKET = process.env.R2_CLIPS_BUCKET || '';
const R2_PUBLIC_BASE = String(process.env.R2_PUBLIC_BASE || '').trim().replace(/\/+$/, '');

let cachedR2Client = null;

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

function isR2Configured() {
  return Boolean(R2_ENDPOINT && R2_BUCKET && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY);
}

function getR2Client() {
  if (!isR2Configured()) return null;
  if (!cachedR2Client) {
    cachedR2Client = new S3Client({
      region: 'auto',
      endpoint: R2_ENDPOINT,
      credentials: {
        accessKeyId: R2_ACCESS_KEY_ID,
        secretAccessKey: R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return cachedR2Client;
}

// Nom de fichier nettoyé, sans caractères spéciaux
const safeFileName = (name) => String(name || 'fichier').replace(/[^\w.\-]+/g, '_').slice(0, 120);

function parseR2Uri(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str.startsWith('r2://')) return null;
  const withoutScheme = str.slice(5);
  const slashIdx = withoutScheme.indexOf('/');
  if (slashIdx <= 0) return null;
  return {
    bucket: withoutScheme.slice(0, slashIdx),
    path: withoutScheme.slice(slashIdx + 1),
  };
}

// Interprète une référence de stockage. Retourne { provider, bucket, path }.
// provider : 'r2' (privé), 'r2-public' (clips de shorts), 'supabase', ou 'external' (URL inconnue, refusée).
function parseStorageTarget(rawUrl, fallbackBucket) {
  const str = String(rawUrl || '').trim();

  const r2Target = parseR2Uri(str);
  if (r2Target) return { provider: 'r2', bucket: r2Target.bucket, path: r2Target.path };

  if (R2_PUBLIC_BASE && R2_CLIPS_BUCKET && str.startsWith(`${R2_PUBLIC_BASE}/`)) {
    const key = str.slice(R2_PUBLIC_BASE.length + 1).split('?')[0];
    return { provider: 'r2-public', bucket: R2_CLIPS_BUCKET, path: key || null };
  }

  if (/^https?:\/\//i.test(str)) {
    try {
      const match = new URL(str).pathname.match(SUPABASE_PUBLIC_RE);
      if (match) {
        return {
          provider: 'supabase',
          bucket: decodeURIComponent(match[1]),
          path: decodeURIComponent(match[2]),
        };
      }
    } catch {
      // URL mal formée : traitée comme externe ci-dessous
    }
    return { provider: 'external', bucket: null, path: null };
  }

  if (!str) return { provider: 'supabase', bucket: fallbackBucket, path: null };

  // Chemin relatif « bucket/chemin » ou « chemin »
  const clean = str.replace(/^\/+/, '');
  const slashIdx = clean.indexOf('/');
  if (slashIdx > 0 && clean.slice(0, slashIdx) === fallbackBucket) {
    return { provider: 'supabase', bucket: fallbackBucket, path: clean.slice(slashIdx + 1) || null };
  }
  return { provider: 'supabase', bucket: fallbackBucket, path: clean || null };
}

// Un fichier n'est accessible que s'il est :
// - dans le dossier de l'espace, dans un bucket autorisé, ou
// - référencé par une ligne de cet espace (anciens fichiers, ou clips de shorts).
async function ownsTarget(req, rawUrl, target) {
  if (!target || !target.path || !target.bucket) return false;

  if (target.provider === 'supabase' && !ALLOWED_SUPABASE_BUCKETS.includes(target.bucket)) return false;
  if (target.provider === 'r2' && target.bucket !== R2_BUCKET) return false;
  if (target.provider === 'r2-public' && target.bucket !== R2_CLIPS_BUCKET) return false;
  if (target.provider === 'external') return false;

  const prefix = target.provider === 'r2'
    ? `spaces/${req.ownerId}/`
    : target.provider === 'r2-public'
      ? `shorts/${req.ownerId}/`
      : `${req.ownerId}/`;
  if (target.path.startsWith(prefix)) return true;

  const [posts, media, cache] = await Promise.all([
    req.db.from('editorial_posts').select('id').eq('owner_id', req.ownerId).eq('video_url', rawUrl).limit(1),
    req.db.from('media_library').select('id').eq('owner_id', req.ownerId).eq('url', rawUrl).limit(1),
    req.db.from('team_media_cache').select('id')
      .eq('owner_id', req.ownerId)
      .eq('bucket_name', target.bucket)
      .eq('storage_path', target.path)
      .limit(1),
  ]);
  return Boolean(posts.data?.length || media.data?.length || cache.data?.length);
}

// Vérifie qu'un objet existe réellement dans R2 (et non seulement dans la base).
// Retourne true si présent, false si absent. Toute autre erreur (réseau, droits) est relancée.
async function r2ObjectExists(bucket, key) {
  const r2 = getR2Client();
  if (!r2) throw new Error('Cloudflare R2 non configuré sur le serveur.');
  try {
    await r2.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (err?.name === 'NotFound' || err?.name === 'NoSuchKey' || status === 404) return false;
    throw err;
  }
}

// Supprime les objets. Chaque ligne indique son bucket ; le bucket détermine le stockage utilisé.
async function deleteStoredObjects(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;

  const supabaseByBucket = new Map();
  const r2Objects = [];

  for (const row of rows) {
    if (!row?.bucket_name || !row?.storage_path) continue;

    const rawPath = String(row.storage_path);
    const parsed = rawPath.startsWith('r2://') ? parseR2Uri(rawPath) : null;
    const isR2Row = Boolean(parsed)
      || row.bucket_name === R2_BUCKET
      || (R2_CLIPS_BUCKET && row.bucket_name === R2_CLIPS_BUCKET);

    if (isR2Row) {
      r2Objects.push({
        bucket: parsed?.bucket || row.bucket_name,
        key: parsed?.path || rawPath,
      });
    } else {
      if (!supabaseByBucket.has(row.bucket_name)) supabaseByBucket.set(row.bucket_name, []);
      supabaseByBucket.get(row.bucket_name).push(rawPath);
    }
  }

  if (supabaseByBucket.size) {
    const adminClient = getSupabaseAdmin();
    for (const [bucket, paths] of supabaseByBucket.entries()) {
      const { error } = await adminClient.storage.from(bucket).remove(paths);
      if (error) throw new Error(error.message);
    }
  }

  if (r2Objects.length > 0) {
    const r2 = getR2Client();
    if (!r2) throw new Error('Cloudflare R2 non configuré sur le serveur pour supprimer la vidéo.');
    for (const obj of r2Objects) {
      await r2.send(new DeleteObjectCommand({ Bucket: obj.bucket, Key: obj.key }));
    }
  }
}

// Purge des vidéos d'équipe expirées. Utilise le client service role : la purge n'est pas
// une action de l'utilisateur, et la RLS ne doit pas l'empêcher de marquer les lignes.
// Après suppression du fichier, le lien vers la vidéo est retiré des publications concernées,
// sauf pour les publications programmées ou en cours (elles seront signalées à l'échec de publication).
async function purgeExpiredCache(ownerId) {
  const db = getSupabaseAdmin();
  const nowIso = new Date().toISOString();

  const { data: expiredRows, error } = await db
    .from('team_media_cache')
    .select('id, bucket_name, storage_path')
    .eq('owner_id', ownerId)
    .eq('status', 'active')
    .lte('expires_at', nowIso);
  if (error) throw new Error(`lecture du cache : ${error.message}`);
  if (!expiredRows || expiredRows.length === 0) return;

  await deleteStoredObjects(expiredRows);

  // Chemins purgés, sous les deux formes possibles dans editorial_posts.video_url
  const purgedRefs = new Set();
  for (const row of expiredRows) {
    const path = String(row.storage_path || '');
    if (!path) continue;
    purgedRefs.add(path);
    if (row.bucket_name) purgedRefs.add(`r2://${row.bucket_name}/${path}`);
  }

  if (purgedRefs.size) {
    const { error: lErr } = await db
      .from('editorial_posts')
      .update({ video_url: null, updated_at: nowIso })
      .eq('owner_id', ownerId)
      .in('video_url', [...purgedRefs])
      .not('status', 'in', `(${PURGE_PROTECTED_STATUSES.join(',')})`);
    if (lErr) throw new Error(`détachement des publications : ${lErr.message}`);
  }

  const ids = expiredRows.map((r) => r.id);
  const { error: uErr } = await db
    .from('team_media_cache')
    .update({ status: 'expired', deleted_at: nowIso })
    .in('id', ids);
  if (uErr) throw new Error(`mise à jour du cache : ${uErr.message}`);
}

// Une purge qui échoue ne doit jamais bloquer la médiathèque : l'erreur est journalisée
async function safePurge(ownerId) {
  try {
    await purgeExpiredCache(ownerId);
  } catch (err) {
    console.error('media : purge du cache impossible :', err.message);
  }
}

async function getWeeklyUsage(db, ownerId) {
  const sinceIso = new Date(Date.now() - QUOTA_WINDOW_MS).toISOString();
  const { data, error } = await db
    .from('team_media_cache')
    .select('size_bytes, expires_at, status')
    .eq('owner_id', ownerId)
    .neq('status', 'deleted')
    .gte('created_at', sinceIso);

  if (error) throw new Error(error.message);

  const usedBytes = (data || []).reduce((acc, row) => {
    const n = Number(row.size_bytes || 0);
    return acc + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);

  return {
    usedBytes,
    limitBytes: WEEKLY_QUOTA_BYTES,
    remainingBytes: Math.max(0, WEEKLY_QUOTA_BYTES - usedBytes),
    windowDays: 7,
  };
}

// GET /api/media : médiathèque de l'espace actif + quota vidéo 5 Go / 7 jours
router.get('/', async (req, res) => {
  try {
    await safePurge(req.ownerId);

    const [{ data: media, error: mediaErr }, { data: cacheItems, error: cacheErr }, quota] =
      await Promise.all([
        req.db
          .from('media_library')
          .select('*')
          .eq('owner_id', req.ownerId)
          .order('created_at', { ascending: false }),
        req.db
          .from('team_media_cache')
          .select('*')
          .eq('owner_id', req.ownerId)
          .eq('status', 'active')
          .order('expires_at', { ascending: true }),
        getWeeklyUsage(req.db, req.ownerId),
      ]);

    if (mediaErr) return res.status(500).json({ success: false, error: mediaErr.message });
    if (cacheErr) return res.status(500).json({ success: false, error: cacheErr.message });

    res.json({ success: true, media: media || [], cache: cacheItems || [], quota });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/media/quota : vérification du quota hebdomadaire
router.get('/quota', async (req, res) => {
  try {
    await safePurge(req.ownerId);
    const incomingBytes = Math.max(0, Number(req.query?.sizeBytes || 0) || 0);
    const quota = await getWeeklyUsage(req.db, req.ownerId);
    const allowed = quota.usedBytes + incomingBytes <= quota.limitBytes;
    res.json({ success: true, allowed, incomingBytes, quota });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/media/presign-upload : envoi vidéo vers R2.
// Le chemin est toujours imposé par le serveur (spaces/<espace>/videos/...) :
// le champ « path » envoyé par le client est ignoré.
router.post('/presign-upload', WRITE, async (req, res) => {
  try {
    if (!isR2Configured()) {
      return res.status(503).json({
        success: false,
        error: 'Stockage vidéo Cloudflare R2 non configuré sur le serveur.',
      });
    }

    const fileName = safeFileName(req.body?.fileName || 'video.mp4');
    const mimeType = String(req.body?.mimeType || 'video/mp4').trim().slice(0, 120);
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes || 0) || 0);

    if (!VIDEO_MIME_RE.test(mimeType)) {
      return res.status(400).json({ success: false, error: 'Format vidéo non accepté.' });
    }
    if (sizeBytes <= 0) {
      return res.status(400).json({ success: false, error: 'Taille du fichier inconnue.' });
    }

    await safePurge(req.ownerId);

    const quota = await getWeeklyUsage(req.db, req.ownerId);
    if (quota.usedBytes + sizeBytes > quota.limitBytes) {
      return res.status(409).json({
        success: false,
        code: 'WEEKLY_QUOTA_EXCEEDED',
        error: 'Quota hebdomadaire dépassé (5 Go maximum par semaine et par équipe). Attendez l’expiration de fichiers anciens ou réduisez la taille du fichier.',
        quota,
      });
    }

    const objectKey = `spaces/${req.ownerId}/videos/${Date.now()}_${fileName}`;

    const command = new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: objectKey,
      ContentType: mimeType,
    });
    const uploadUrl = await getSignedUrl(getR2Client(), command, { expiresIn: 900 });

    res.json({
      success: true,
      provider: 'r2',
      bucket: R2_BUCKET,
      key: objectKey,
      uploadUrl,
      storedRef: `r2://${R2_BUCKET}/${objectKey}`,
      quota,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/media/signed-url : URL signée temporaire, uniquement pour les fichiers de cet espace
router.post('/signed-url', async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || req.body?.storagePath || '').trim();
    const fallbackBucket = req.body?.type === 'video' ? DEFAULT_VIDEO_BUCKET : DEFAULT_MEDIA_BUCKET;
    const expiresIn = Math.min(3600, Math.max(60, Number(req.body?.expiresIn || 600) || 600));

    if (!rawUrl) {
      return res.status(400).json({ success: false, error: 'URL ou chemin de fichier requis.' });
    }

    const target = parseStorageTarget(rawUrl, fallbackBucket);
    if (!target.path) {
      return res.status(400).json({ success: false, error: 'Chemin de stockage introuvable.' });
    }
    if (!(await ownsTarget(req, rawUrl, target))) {
      return res.status(403).json({ success: false, error: 'Fichier introuvable dans cet espace.' });
    }

    // Clip de short : bucket public, l'URL d'origine est déjà utilisable
    if (target.provider === 'r2-public') {
      return res.json({ success: true, provider: 'r2-public', signedUrl: rawUrl, expiresIn, bucket: target.bucket, path: target.path });
    }

    if (target.provider === 'r2') {
      const r2 = getR2Client();
      if (!r2) {
        return res.status(500).json({ success: false, error: 'Cloudflare R2 non configuré sur le serveur.' });
      }
      const signedUrl = await getSignedUrl(
        r2,
        new GetObjectCommand({ Bucket: target.bucket, Key: target.path }),
        { expiresIn }
      );
      return res.json({ success: true, provider: 'r2', signedUrl, expiresIn, bucket: target.bucket, path: target.path });
    }

    const { data, error } = await getSupabaseAdmin()
      .storage.from(target.bucket)
      .createSignedUrl(target.path, expiresIn);
    if (error) return res.status(400).json({ success: false, error: error.message });

    res.json({
      success: true,
      provider: 'supabase',
      signedUrl: data?.signedUrl || null,
      expiresIn,
      bucket: target.bucket,
      path: target.path,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/media/video : supprime le fichier, libère le quota et détache la vidéo
// de toutes les publications de l'espace qui l'utilisent (un short est décliné sur plusieurs réseaux).
router.delete('/video', WRITE, async (req, res) => {
  try {
    const postId = isUuid(req.body?.postId) ? req.body.postId : null;
    const rawVideo = String(req.body?.url || req.body?.videoUrl || '').trim();

    if (!postId && !rawVideo) {
      return res.status(400).json({ success: false, error: 'Référence vidéo ou identifiant de publication requis.' });
    }

    // Publication désignée
    let designated = null;
    if (postId) {
      const { data, error } = await req.db
        .from('editorial_posts')
        .select('id, video_url, status')
        .eq('id', postId)
        .eq('owner_id', req.ownerId)
        .maybeSingle();
      if (error) return res.status(500).json({ success: false, error: error.message });
      if (!data) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
      designated = data;
    }

    const videoUrl = rawVideo || designated?.video_url || '';
    if (!videoUrl) {
      return res.status(400).json({ success: false, error: 'Aucune vidéo associée à cette publication.' });
    }

    const target = parseStorageTarget(videoUrl, DEFAULT_VIDEO_BUCKET);
    if (!(await ownsTarget(req, videoUrl, target))) {
      return res.status(403).json({ success: false, error: 'Fichier introuvable dans cet espace.' });
    }

    // Toutes les publications de l'espace qui pointent sur ce fichier
    const { data: sameVideo, error: svErr } = await req.db
      .from('editorial_posts')
      .select('id, video_url, status')
      .eq('owner_id', req.ownerId)
      .eq('video_url', videoUrl);
    if (svErr) return res.status(500).json({ success: false, error: svErr.message });

    const affected = [...new Map([designated, ...(sameVideo || [])]
      .filter(Boolean)
      .map((p) => [p.id, p])).values()];

    if (affected.some((p) => LOCKED_STATUSES.includes(p.status))) {
      return res.status(409).json({
        success: false,
        error: 'Cette vidéo est programmée, en cours de publication ou publiée : annulez la programmation avant de la supprimer.',
      });
    }

    // Fichiers de cache liés à ce fichier ou à cette publication
    const cacheQueries = [
      req.db.from('team_media_cache').select('id, bucket_name, storage_path')
        .eq('owner_id', req.ownerId).neq('status', 'deleted').eq('storage_path', target.path),
    ];
    if (postId) {
      cacheQueries.push(
        req.db.from('team_media_cache').select('id, bucket_name, storage_path')
          .eq('owner_id', req.ownerId).neq('status', 'deleted').eq('post_id', postId)
      );
    }
    const cacheResults = await Promise.all(cacheQueries);
    const cacheErr = cacheResults.find((r) => r.error)?.error;
    if (cacheErr) return res.status(500).json({ success: false, error: cacheErr.message });

    const cacheRows = [...new Map(cacheResults.flatMap((r) => r.data || []).map((r) => [r.id, r])).values()];

    // 1. Fichiers d'abord : en cas d'échec, les lignes restent et l'opération peut être reprise
    const objects = [
      { bucket_name: target.bucket, storage_path: target.path },
      ...cacheRows.map((r) => ({ bucket_name: r.bucket_name, storage_path: r.storage_path })),
    ];
    await deleteStoredObjects(objects);

    // 2. Lignes ensuite
    const nowIso = new Date().toISOString();
    if (cacheRows.length) {
      const { error } = await req.db
        .from('team_media_cache')
        .update({ status: 'deleted', deleted_at: nowIso })
        .in('id', cacheRows.map((r) => r.id));
      if (error) return res.status(500).json({ success: false, error: error.message });
    }

    const { error: mErr } = await req.db
      .from('media_library')
      .delete()
      .eq('owner_id', req.ownerId)
      .eq('url', videoUrl);
    if (mErr) return res.status(500).json({ success: false, error: mErr.message });

    let updatedPost = null;
    if (affected.length) {
      const { data: updated, error: uErr } = await req.db
        .from('editorial_posts')
        .update({ video_url: null, updated_at: nowIso })
        .eq('owner_id', req.ownerId)
        .in('id', affected.map((p) => p.id))
        .select();
      if (uErr) return res.status(500).json({ success: false, error: uErr.message });
      updatedPost = (updated || []).find((p) => p.id === postId) || null;
    }

    const quota = await getWeeklyUsage(req.db, req.ownerId);
    res.json({ success: true, post: updatedPost, quota });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/media/upload : enregistrement d'un média, après vérification de propriété.
// Pour une vidéo stockée sur R2, l'objet doit exister réellement : sinon rien n'est enregistré.
// Seules les VIDÉOS sont suivies dans team_media_cache (quota et expiration à 10 jours).
// Les images restent dans la médiathèque jusqu'à leur suppression par l'utilisateur :
// elles servent à la publication, une purge les rendrait introuvables.
router.post('/upload', WRITE, async (req, res) => {
  try {
    await safePurge(req.ownerId);

    const name = String(req.body?.name || '').trim().slice(0, 255);
    const type = String(req.body?.type || '');
    const url = String(req.body?.url || '').trim();
    const size = String(req.body?.size ?? '').slice(0, 30);
    const sizeBytes = Number(req.body?.sizeBytes ?? req.body?.size_bytes ?? 0) || 0;
    const postId = isUuid(req.body?.postId) ? req.body.postId : (isUuid(req.body?.post_id) ? req.body.post_id : null);
    const mimeType = String(req.body?.mimeType || req.body?.mime_type || '').slice(0, 120) || null;
    const requestedKind = String(req.body?.mediaKind || req.body?.media_kind || '');
    const mediaKind = ALLOWED_KINDS.includes(requestedKind)
      ? requestedKind
      : (type === 'video' ? 'video' : 'image');

    if (!name) return res.status(400).json({ success: false, error: 'Nom de fichier requis.' });
    if (!ALLOWED_TYPES.includes(type)) {
      return res.status(400).json({ success: false, error: 'Type de média invalide.' });
    }
    if (
      !/^https?:\/\//.test(url) &&
      !/^r2:\/\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+$/.test(url) &&
      !/^[a-zA-Z0-9._/-]+$/.test(url)
    ) {
      return res.status(400).json({ success: false, error: 'URL ou chemin de fichier invalide.' });
    }

    const isVideo = type === 'video';
    const fallbackBucket = isVideo ? DEFAULT_VIDEO_BUCKET : DEFAULT_MEDIA_BUCKET;
    const target = parseStorageTarget(url, fallbackBucket);
    if (!(await ownsTarget(req, url, target))) {
      return res.status(403).json({ success: false, error: 'Fichier introuvable dans cet espace.' });
    }

    // Vérification réelle : l'envoi doit avoir abouti sur R2 avant tout enregistrement
    if (target.provider === 'r2') {
      const present = await r2ObjectExists(target.bucket, target.path);
      if (!present) {
        return res.status(409).json({
          success: false,
          code: 'OBJECT_MISSING',
          error: "Le fichier n'a pas été reçu par le stockage. Relancez l'envoi de la vidéo.",
        });
      }
    }

    if (postId) {
      const { data: post, error: pErr } = await req.db
        .from('editorial_posts')
        .select('id')
        .eq('id', postId)
        .eq('owner_id', req.ownerId)
        .maybeSingle();
      if (pErr) return res.status(500).json({ success: false, error: pErr.message });
      if (!post) return res.status(404).json({ success: false, error: 'Publication introuvable.' });
    }

    if (isVideo && sizeBytes > 0) {
      const quota = await getWeeklyUsage(req.db, req.ownerId);
      if (quota.usedBytes + sizeBytes > quota.limitBytes) {
        return res.status(409).json({
          success: false,
          code: 'WEEKLY_QUOTA_EXCEEDED',
          error: 'Quota hebdomadaire dépassé (5 Go maximum par semaine et par équipe). Attendez l’expiration de fichiers anciens ou réduisez la taille du fichier.',
          quota,
        });
      }
    }

    const { data: mediaRow, error: mediaError } = await req.db
      .from('media_library')
      .insert([{
        owner_id: req.ownerId,
        user_id: req.user.id,
        name,
        type,
        url,
        size,
      }])
      .select()
      .single();
    if (mediaError) return res.status(500).json({ success: false, error: mediaError.message });

    let cacheRow = null;
    if (isVideo && sizeBytes > 0) {
      const expiresAt = new Date(Date.now() + CACHE_RETENTION_MS).toISOString();

      const { data: insertedCache, error: cacheError } = await req.db
        .from('team_media_cache')
        .upsert([{
          owner_id: req.ownerId,
          user_id: req.user.id,
          post_id: postId,
          bucket_name: target.bucket,
          storage_path: target.path,
          file_name: name,
          media_kind: mediaKind,
          mime_type: mimeType,
          size_bytes: Math.round(sizeBytes),
          status: 'active',
          expires_at: expiresAt,
          deleted_at: null,
        }], { onConflict: 'bucket_name,storage_path' })
        .select()
        .single();
      if (cacheError) return res.status(500).json({ success: false, error: cacheError.message });
      cacheRow = insertedCache;
    }

    const updatedQuota = await getWeeklyUsage(req.db, req.ownerId);
    res.status(201).json({ success: true, file: mediaRow, cache: cacheRow, quota: updatedQuota });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;

// socialsync-pro-backend/src/routes/media.js
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const router = express.Router();
const ALLOWED_TYPES = ['image', 'video'];
const ALLOWED_KINDS = ['short', 'long', 'image', 'video'];
const WEEKLY_QUOTA_BYTES = 3 * 1024 * 1024 * 1024; // 3 Go (3 221 225 472 octets)
const SUPABASE_FREE_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 Mo
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MEDIA_BUCKET = process.env.SUPABASE_MEDIA_BUCKET || 'media';
const DEFAULT_VIDEO_BUCKET = process.env.SUPABASE_VIDEO_BUCKET || 'videos';

const R2_ENDPOINT = process.env.R2_ENDPOINT;
const R2_BUCKET = process.env.R2_BUCKET;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;

let cachedR2Client = null;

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

function getServiceStorageClient() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function parseR2Uri(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str.startsWith('r2://')) return null;
  const withoutScheme = str.slice(5);
  const slashIdx = withoutScheme.indexOf('/');
  if (slashIdx <= 0) return null;
  return {
    provider: 'r2',
    bucket: withoutScheme.slice(0, slashIdx),
    path: withoutScheme.slice(slashIdx + 1),
  };
}

function parseStorageTarget(rawUrl, fallbackBucket) {
  const r2Target = parseR2Uri(rawUrl);
  if (r2Target) return r2Target;

  if (!rawUrl) return { provider: 'supabase', bucket: fallbackBucket, path: null };
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(
      /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/
    );
    if (match) {
      return {
        provider: 'supabase',
        bucket: decodeURIComponent(match[1]),
        path: decodeURIComponent(match[2]),
      };
    }
  } catch {
    // Si rawUrl est déjà un chemin relatif "bucket/path" ou "path"
  }
  const clean = String(rawUrl).replace(/^\/+/, '');
  const slashIdx = clean.indexOf('/');
  if (slashIdx > 0 && clean.slice(0, slashIdx) === fallbackBucket) {
    return { provider: 'supabase', bucket: fallbackBucket, path: clean.slice(slashIdx + 1) };
  }
  return { provider: 'supabase', bucket: fallbackBucket, path: clean || null };
}

async function deleteStoredObjects(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const adminStorage = getServiceStorageClient();
  const r2 = getR2Client();

  const supabaseByBucket = new Map();
  const r2Objects = [];

  for (const row of rows) {
    if (!row?.bucket_name || !row?.storage_path) continue;
    const cleanPath = String(row.storage_path).startsWith('r2://')
      ? (parseR2Uri(row.storage_path)?.path || row.storage_path)
      : row.storage_path;
    const isR2Row =
      row.provider === 'r2' ||
      String(row.storage_path).startsWith('r2://') ||
      (R2_BUCKET && row.bucket_name === R2_BUCKET);

    if (isR2Row) {
      r2Objects.push({ bucket: row.bucket_name, key: cleanPath });
    } else {
      if (!supabaseByBucket.has(row.bucket_name)) supabaseByBucket.set(row.bucket_name, []);
      supabaseByBucket.get(row.bucket_name).push(cleanPath);
    }
  }

  if (adminStorage) {
    for (const [bucket, paths] of supabaseByBucket.entries()) {
      if (paths.length > 0) {
        const { error } = await adminStorage.storage.from(bucket).remove(paths);
        if (error) throw new Error(error.message);
      }
    }
  }

  if (r2Objects.length > 0) {
    if (!r2) {
      throw new Error('Cloudflare R2 non configuré sur le serveur pour supprimer la vidéo.');
    }
    for (const obj of r2Objects) {
      await r2.send(new DeleteObjectCommand({ Bucket: obj.bucket, Key: obj.key }));
    }
  }
}

async function purgeExpiredCache(db, ownerId) {
  const nowIso = new Date().toISOString();
  const { data: expiredRows } = await db
    .from('team_media_cache')
    .select('id, bucket_name, storage_path')
    .eq('owner_id', ownerId)
    .eq('status', 'active')
    .lte('expires_at', nowIso);

  if (!expiredRows || expiredRows.length === 0) return;

  await deleteStoredObjects(expiredRows);

  const ids = expiredRows.map((r) => r.id);
  await db
    .from('team_media_cache')
    .update({ status: 'expired', deleted_at: nowIso })
    .in('id', ids);
}

async function getWeeklyUsage(db, ownerId) {
  const sinceIso = new Date(Date.now() - SEVEN_DAYS_MS).toISOString();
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

// GET /api/media : médiathèque de l'espace actif + quota 3 Go / 7 jours
router.get('/', async (req, res) => {
  try {
    await purgeExpiredCache(req.db, req.ownerId);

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

    res.json({
      success: true,
      media: media || [],
      cache: cacheItems || [],
      quota,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/media/quota : vérification du quota hebdomadaire (3 Go / 7 jours)
router.get('/quota', async (req, res) => {
  try {
    await purgeExpiredCache(req.db, req.ownerId);
    const incomingBytes = Math.max(0, Number(req.query?.sizeBytes || 0) || 0);
    const quota = await getWeeklyUsage(req.db, req.ownerId);
    const allowed = quota.usedBytes + incomingBytes <= quota.limitBytes;

    res.json({
      success: true,
      allowed,
      incomingBytes,
      quota,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/media/presign-upload : choisit Supabase (> 50 Mo -> Cloudflare R2 si configuré) et génère l'URL PUT
router.post('/presign-upload', async (req, res) => {
  try {
    await purgeExpiredCache(req.db, req.ownerId);

    const fileName = String(req.body?.fileName || 'video.mp4').trim().slice(0, 255);
    const mimeType = String(req.body?.mimeType || 'video/mp4').trim().slice(0, 120);
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes || 0) || 0);
    const customPath = String(req.body?.path || '').trim().replace(/^\/+/, '');

    const quota = await getWeeklyUsage(req.db, req.ownerId);
    if (sizeBytes > 0 && quota.usedBytes + sizeBytes > quota.limitBytes) {
      return res.status(409).json({
        success: false,
        code: 'WEEKLY_QUOTA_EXCEEDED',
        error:
          'Quota hebdomadaire dépassé (3 Go maximum par semaine et par équipe). Attendez l’expiration de fichiers anciens ou réduisez la taille du fichier.',
        quota,
      });
    }

    const useR2 =
      isR2Configured() &&
      (sizeBytes > SUPABASE_FREE_MAX_FILE_BYTES || req.body?.provider === 'r2');

    if (!useR2) {
      return res.json({
        success: true,
        provider: 'supabase',
        bucket: DEFAULT_VIDEO_BUCKET,
        uploadUrl: null,
        storedRef: null,
        quota,
      });
    }

    const r2 = getR2Client();
    const safe = fileName.replace(/[^\w.\-]+/g, '_');
    const objectKey =
      customPath || `spaces/${req.ownerId}/videos/${Date.now()}_${safe}`;

    const command = new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: objectKey,
      ContentType: mimeType || 'video/mp4',
    });

    const uploadUrl = await getSignedUrl(r2, command, { expiresIn: 900 });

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

// POST /api/media/signed-url : génère une URL signée temporaire (Supabase ou Cloudflare R2)
router.post('/signed-url', async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || req.body?.storagePath || '').trim();
    const fallbackBucket =
      req.body?.type === 'video' ? DEFAULT_VIDEO_BUCKET : DEFAULT_MEDIA_BUCKET;
    const expiresIn = Math.min(3600, Math.max(60, Number(req.body?.expiresIn || 600) || 600));

    if (!rawUrl) {
      return res.status(400).json({ success: false, error: 'URL ou chemin de fichier requis.' });
    }

    const target = parseStorageTarget(rawUrl, fallbackBucket);
    if (!target.path) {
      return res.status(400).json({ success: false, error: 'Chemin de stockage introuvable.' });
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
      return res.json({
        success: true,
        provider: 'r2',
        signedUrl,
        expiresIn,
        bucket: target.bucket,
        path: target.path,
      });
    }

    const client = getServiceStorageClient() || req.db;
    const { data, error } = await client.storage.from(target.bucket).createSignedUrl(target.path, expiresIn);
    if (error) {
      return res.status(400).json({ success: false, error: error.message });
    }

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

// DELETE /api/media/video : supprime la vidéo de Cloudflare R2 / Supabase, libère le quota et détache le post
router.delete('/video', async (req, res) => {
  try {
    const postId = req.body?.postId || req.body?.post_id || null;
    let videoUrl = String(req.body?.url || req.body?.videoUrl || '').trim();

    let postRow = null;
    if (postId) {
      const { data, error: postErr } = await req.db
        .from('editorial_posts')
        .select('id, video_url, status')
        .eq('id', postId)
        .eq('owner_id', req.ownerId)
        .maybeSingle();
      if (postErr) return res.status(500).json({ success: false, error: postErr.message });
      postRow = data;
      if (!videoUrl && postRow?.video_url) {
        videoUrl = String(postRow.video_url).trim();
      }
    }

    if (!videoUrl && !postId) {
      return res.status(400).json({ success: false, error: 'Référence vidéo ou identifiant de publication requis.' });
    }

    const target = parseStorageTarget(videoUrl, DEFAULT_VIDEO_BUCKET);
    const cacheQuery = req.db
      .from('team_media_cache')
      .select('id, bucket_name, storage_path, post_id')
      .eq('owner_id', req.ownerId)
      .neq('status', 'deleted');

    const { data: cacheMatches, error: cacheErr } = postId
      ? await cacheQuery.or(
          target.path
            ? `post_id.eq.${postId},storage_path.eq.${target.path}`
            : `post_id.eq.${postId}`
        )
      : await cacheQuery.eq('storage_path', target.path);

    if (cacheErr) return res.status(500).json({ success: false, error: cacheErr.message });

    const objectsToDelete = [];
    if (cacheMatches && cacheMatches.length > 0) {
      for (const row of cacheMatches) {
        objectsToDelete.push({
          bucket_name: row.bucket_name,
          storage_path: row.storage_path,
          provider: row.bucket_name === R2_BUCKET ? 'r2' : target.provider,
        });
      }
    } else if (target.path) {
      objectsToDelete.push({
        bucket_name: target.bucket,
        storage_path: target.path,
        provider: target.provider,
      });
    }

    await deleteStoredObjects(objectsToDelete);

    const nowIso = new Date().toISOString();
    if (cacheMatches && cacheMatches.length > 0) {
      await req.db
        .from('team_media_cache')
        .update({ status: 'deleted', deleted_at: nowIso })
        .in('id', cacheMatches.map((r) => r.id));
    }

    if (videoUrl) {
      await req.db
        .from('media_library')
        .delete()
        .eq('owner_id', req.ownerId)
        .eq('url', videoUrl);
    }

    let updatedPost = null;
    if (postRow && postRow.status !== 'publie') {
      const { data, error: updErr } = await req.db
        .from('editorial_posts')
        .update({ video_url: null, updated_at: nowIso })
        .eq('id', postRow.id)
        .eq('owner_id', req.ownerId)
        .select()
        .maybeSingle();
      if (updErr) return res.status(500).json({ success: false, error: updErr.message });
      updatedPost = data;
    }

    const quota = await getWeeklyUsage(req.db, req.ownerId);
    res.json({
      success: true,
      post: updatedPost,
      quota,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/media/upload : enregistrement d'un média + contrôle du quota 3 Go / 7 jours
router.post('/upload', async (req, res) => {
  try {
    await purgeExpiredCache(req.db, req.ownerId);

    const name = String(req.body?.name || '').trim().slice(0, 255);
    const type = String(req.body?.type || '');
    const url = String(req.body?.url || '').trim();
    const rawSize = req.body?.size;
    const size = String(rawSize ?? '').slice(0, 30);
    const sizeBytes = Number(req.body?.sizeBytes ?? req.body?.size_bytes ?? 0) || 0;
    const postId = req.body?.postId || req.body?.post_id || null;
    const mimeType = String(req.body?.mimeType || req.body?.mime_type || '').slice(0, 120) || null;
    const requestedKind = String(req.body?.mediaKind || req.body?.media_kind || '');
    const mediaKind = ALLOWED_KINDS.includes(requestedKind)
      ? requestedKind
      : type === 'video'
        ? 'video'
        : 'image';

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

    const quota = await getWeeklyUsage(req.db, req.ownerId);
    if (sizeBytes > 0 && quota.usedBytes + sizeBytes > quota.limitBytes) {
      return res.status(409).json({
        success: false,
        code: 'WEEKLY_QUOTA_EXCEEDED',
        error:
          'Quota hebdomadaire dépassé (3 Go maximum par semaine et par équipe). Attendez l’expiration de fichiers anciens ou réduisez la taille du fichier.',
        quota,
      });
    }

    const { data: mediaRow, error: mediaError } = await req.db
      .from('media_library')
      .insert([
        {
          owner_id: req.ownerId,
          user_id: req.user.id,
          name,
          type,
          url,
          size,
        },
      ])
      .select()
      .single();

    if (mediaError) {
      return res.status(500).json({ success: false, error: mediaError.message });
    }

    let cacheRow = null;
    if (sizeBytes > 0) {
      const fallbackBucket = type === 'video' ? DEFAULT_VIDEO_BUCKET : DEFAULT_MEDIA_BUCKET;
      const target = parseStorageTarget(url, fallbackBucket);
      const storagePath = target.path || `${req.ownerId}/${Date.now()}_${name}`;
      const expiresAt = new Date(Date.now() + SEVEN_DAYS_MS).toISOString();

      const { data: insertedCache, error: cacheError } = await req.db
        .from('team_media_cache')
        .upsert(
          [
            {
              owner_id: req.ownerId,
              user_id: req.user.id,
              post_id: postId,
              bucket_name: target.bucket,
              storage_path: storagePath,
              file_name: name,
              media_kind: mediaKind,
              mime_type: mimeType,
              size_bytes: Math.round(sizeBytes),
              status: 'active',
              expires_at: expiresAt,
              deleted_at: null,
            },
          ],
          { onConflict: 'bucket_name,storage_path' }
        )
        .select()
        .single();

      if (cacheError) {
        return res.status(500).json({ success: false, error: cacheError.message });
      }
      cacheRow = insertedCache;
    }

    const updatedQuota = await getWeeklyUsage(req.db, req.ownerId);
    res.status(201).json({
      success: true,
      file: mediaRow,
      cache: cacheRow,
      quota: updatedQuota,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;

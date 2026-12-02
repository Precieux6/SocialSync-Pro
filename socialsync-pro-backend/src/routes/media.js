// socialsync-pro-backend/src/routes/media.js
import express from 'express';
import { createClient } from '@supabase/supabase-js';

const router = express.Router();
const ALLOWED_TYPES = ['image', 'video'];
const ALLOWED_KINDS = ['short', 'long', 'image', 'video'];
const WEEKLY_QUOTA_BYTES = 3 * 1024 * 1024 * 1024; // 3 Go (3 221 225 472 octets)
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MEDIA_BUCKET = process.env.SUPABASE_MEDIA_BUCKET || 'media';
const DEFAULT_VIDEO_BUCKET = process.env.SUPABASE_VIDEO_BUCKET || 'videos';

function getServiceStorageClient() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function parseStorageTarget(rawUrl, fallbackBucket) {
  if (!rawUrl) return { bucket: fallbackBucket, path: null };
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(
      /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/
    );
    if (match) {
      return {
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
    return { bucket: fallbackBucket, path: clean.slice(slashIdx + 1) };
  }
  return { bucket: fallbackBucket, path: clean || null };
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

  const adminStorage = getServiceStorageClient();
  if (adminStorage) {
    const byBucket = new Map();
    for (const row of expiredRows) {
      if (!row.bucket_name || !row.storage_path) continue;
      if (!byBucket.has(row.bucket_name)) byBucket.set(row.bucket_name, []);
      byBucket.get(row.bucket_name).push(row.storage_path);
    }
    for (const [bucket, paths] of byBucket.entries()) {
      if (paths.length > 0) {
        await adminStorage.storage.from(bucket).remove(paths).catch(() => {});
      }
    }
  }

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

// POST /api/media/signed-url : génère une URL signée temporaire pour un fichier privé
router.post('/signed-url', async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || req.body?.storagePath || '').trim();
    const fallbackBucket =
      req.body?.type === 'video' ? DEFAULT_VIDEO_BUCKET : DEFAULT_MEDIA_BUCKET;
    const expiresIn = Math.min(3600, Math.max(60, Number(req.body?.expiresIn || 600) || 600));

    if (!rawUrl) {
      return res.status(400).json({ success: false, error: 'URL ou chemin de fichier requis.' });
    }

    const { bucket, path } = parseStorageTarget(rawUrl, fallbackBucket);
    if (!path) {
      return res.status(400).json({ success: false, error: 'Chemin de stockage introuvable.' });
    }

    const client = getServiceStorageClient() || req.db;
    const { data, error } = await client.storage.from(bucket).createSignedUrl(path, expiresIn);
    if (error) {
      return res.status(400).json({ success: false, error: error.message });
    }

    res.json({
      success: true,
      signedUrl: data?.signedUrl || null,
      expiresIn,
      bucket,
      path,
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
    if (!/^https?:\/\//.test(url) && !/^[a-zA-Z0-9._/-]+$/.test(url)) {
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

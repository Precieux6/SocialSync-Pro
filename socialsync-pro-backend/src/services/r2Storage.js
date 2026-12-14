// socialsync-pro-backend/src/services/r2Storage.js
// Gestion unifiée des objets Cloudflare R2 (bucket privé R2_BUCKET et bucket public R2_CLIPS_BUCKET).
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

const r2Client = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

/**
 * Résout le bucket et la clé R2 à partir d'une référence `r2://bucket/key`,
 * d'une URL publique `https://.../shorts/...`, ou d'une clé relative `shorts/...`.
 */
export function resolveR2Target(videoUrl) {
  const raw = String(videoUrl || '').trim();
  if (!raw) return null;

  // Format interne privé : r2://bucket/key
  const r2Proto = /^r2:\/\/([^/]+)\/(.+)$/.exec(raw);
  if (r2Proto) {
    return { bucket: r2Proto[1], key: r2Proto[2] };
  }

  // Format URL publique : https://pub-xxx.r2.dev/shorts/<owner>/<id>.mp4
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const key = parsed.pathname.replace(/^\/+/, '');
      if (!key) return null;
      const bucket = key.startsWith('shorts/')
        ? process.env.R2_CLIPS_BUCKET
        : process.env.R2_BUCKET;
      return { bucket, key };
    } catch {
      return null;
    }
  }

  // Format clé relative : shorts/<owner>/<id>.mp4
  const cleanKey = raw.replace(/^\/+/, '');
  const bucket = cleanKey.startsWith('shorts/')
    ? process.env.R2_CLIPS_BUCKET
    : process.env.R2_BUCKET;
  return { bucket, key: cleanKey };
}

/**
 * Supprime un fichier sur Cloudflare R2 sans échouer s'il est déjà absent (NoSuchKey / 404).
 */
export async function deleteR2VideoSafe(videoUrl) {
  const target = resolveR2Target(videoUrl);
  if (!target || !target.bucket || !target.key) {
    return { deleted: false, reason: 'invalid_url' };
  }

  try {
    await r2Client.send(new DeleteObjectCommand({
      Bucket: target.bucket,
      Key: target.key,
    }));
    return { deleted: true, bucket: target.bucket, key: target.key };
  } catch (err) {
    const code = err?.name || err?.Code || '';
    const status = err?.$metadata?.httpStatusCode;
    if (code === 'NoSuchKey' || code === 'NotFound' || status === 404) {
      return { deleted: true, alreadyMissing: true, bucket: target.bucket, key: target.key };
    }
    throw err;
  }
}

export async function existsOnR2(videoUrl) {
  const target = resolveR2Target(videoUrl);
  if (!target || !target.bucket || !target.key) return false;
  try {
    await r2Client.send(new HeadObjectCommand({
      Bucket: target.bucket,
      Key: target.key,
    }));
    return true;
  } catch {
    return false;
  }
}

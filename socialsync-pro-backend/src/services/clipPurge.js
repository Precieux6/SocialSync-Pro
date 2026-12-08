// socialsync-pro-backend/src/services/clipPurge.js
// Suppression des clips de shorts (bucket public R2_CLIPS_BUCKET) au-delà de 14 jours.
// Règles :
// - un clip encore lié à une publication « programmé » ou « en_cours » n'est jamais supprimé ;
// - pour les autres publications, le lien vers le clip est retiré AVANT la suppression du fichier.
//   Si la suppression échoue, le fichier reste listé et sera repris au passage suivant.
import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';

const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const PREFIX = 'shorts/';
const MAX_DELETES_PER_RUN = 200;   // borne le temps d'exécution de chaque passage
const LIST_PAGE_SIZE = 500;
const CHUNK = 100;
const PROTECTED_STATUSES = ['programme', 'en_cours'];

export async function purgeExpiredClips({ admin, r2, now = Date.now() }) {
  const bucket = process.env.R2_CLIPS_BUCKET;
  const base = String(process.env.R2_PUBLIC_BASE || '').trim().replace(/\/+$/, '');
  if (!bucket || !base) return { skipped: 'R2_CLIPS_BUCKET ou R2_PUBLIC_BASE absent' };
  if (!r2) return { skipped: 'Cloudflare R2 non configuré' };

  // 1. Clips plus anciens que la durée de conservation
  const cutoff = now - RETENTION_MS;
  const expired = [];
  let token;
  do {
    const page = await r2.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: PREFIX,
      MaxKeys: LIST_PAGE_SIZE,
      ContinuationToken: token,
    }));
    for (const obj of page.Contents || []) {
      if (obj.Key && obj.LastModified && obj.LastModified.getTime() < cutoff) {
        expired.push(obj.Key);
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
    if (expired.length >= MAX_DELETES_PER_RUN) break;
  } while (token);

  const keys = expired.slice(0, MAX_DELETES_PER_RUN);
  const report = { found: keys.length, deleted: 0, kept: 0, unlinked: 0, errors: 0 };

  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK);
    const urls = chunk.map((k) => `${base}/${k}`);

    // 2. Clips encore nécessaires à une publication programmée ou en cours
    const { data: active, error: aErr } = await admin
      .from('editorial_posts')
      .select('video_url')
      .in('video_url', urls)
      .in('status', PROTECTED_STATUSES);
    if (aErr) throw new Error(`lecture des publications : ${aErr.message}`);
    const protectedUrls = new Set((active || []).map((r) => r.video_url));

    for (const key of chunk) {
      const url = `${base}/${key}`;

      if (protectedUrls.has(url)) {
        report.kept += 1;
        continue;
      }

      try {
        // 3. Retrait du lien (garde-fou : jamais sur une publication programmée ou en cours)
        const { data: unlinked, error: uErr } = await admin
          .from('editorial_posts')
          .update({ video_url: null, updated_at: new Date().toISOString() })
          .eq('video_url', url)
          .not('status', 'in', `(${PROTECTED_STATUSES.join(',')})`)
          .select('id');
        if (uErr) throw new Error(`retrait du lien : ${uErr.message}`);
        report.unlinked += (unlinked || []).length;

        // 4. Suppression du fichier
        await r2.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        report.deleted += 1;
      } catch (err) {
        report.errors += 1;
        console.error('clipPurge : clip non traité', key, err.message);
      }
    }
  }

  return report;
}

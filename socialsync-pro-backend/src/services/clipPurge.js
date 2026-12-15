// socialsync-pro-backend/src/services/clipPurge.js
// Purge des clips de shorts (bucket public R2_CLIPS_BUCKET, préfixe shorts/), 14 jours après leur dépôt.
// Règles :
// - un clip référencé par une publication qui n'est PAS publiée (brouillon, programmée, en cours,
//   en échec) n'est jamais supprimé, quel que soit son âge ;
// - une publication déjà publiée perd son lien vers le clip AVANT la suppression du fichier ;
// - un clip non référencé et plus vieux que 14 jours est supprimé ;
// - une configuration absente lève une erreur explicite : elle n'est jamais masquée par un 0.
import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getR2Client, R2ConfigError } from './r2Storage.js';

const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const PREFIX = 'shorts/';
const LIST_PAGE_SIZE = 500;
const MAX_LIST_PAGES = 10;
const MAX_DELETES_PER_RUN = 150;   // suppressions ou échecs par passage (borne le temps d'exécution)
const DB_CHUNK = 100;

// Lève une erreur explicite si la configuration est incomplète, puis renvoie le bucket et l'URL publique.
export function clipStorageConfig() {
  const missing = ['R2_CLIPS_BUCKET', 'R2_PUBLIC_BASE']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    throw new R2ConfigError(`Purge des clips impossible : ${missing.join(', ')} absent(s) sur le serveur.`);
  }
  return {
    bucket: process.env.R2_CLIPS_BUCKET.trim(),
    base: process.env.R2_PUBLIC_BASE.trim().replace(/\/+$/, ''),
  };
}

// Clés des clips plus anciens que la rétention. Les clips protégés sont filtrés ensuite, par publication.
async function listExpiredKeys(r2, bucket, cutoff, report) {
  const expired = [];
  let token;
  let pages = 0;
  do {
    const page = await r2.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: PREFIX,
      MaxKeys: LIST_PAGE_SIZE,
      ContinuationToken: token,
    }));
    pages += 1;
    for (const obj of page.Contents || []) {
      report.scanned += 1;
      if (obj.Key && obj.LastModified && obj.LastModified.getTime() < cutoff) {
        expired.push(obj.Key);
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token && pages < MAX_LIST_PAGES);
  return expired;
}

// URLs encore utilisées par une publication qui n'est pas publiée : elles ne doivent pas être supprimées.
async function blockedUrls(admin, urls) {
  const { data, error } = await admin
    .from('editorial_posts')
    .select('video_url')
    .in('video_url', urls)
    .neq('status', 'publie');
  if (error) throw new Error(`lecture des références : ${error.message}`);
  return new Set((data || []).map((row) => row.video_url));
}

// Traite un clip : dissociation des publications publiées, revérification, puis suppression du fichier.
async function processClip({ admin, r2, bucket, url, key, report }) {
  try {
    const { data: unlinked, error: uErr } = await admin
      .from('editorial_posts')
      .update({ video_url: null, updated_at: new Date().toISOString() })
      .eq('video_url', url)
      .eq('status', 'publie')
      .select('id');
    if (uErr) throw new Error(`dissociation : ${uErr.message}`);
    report.unlinked += (unlinked || []).length;

    // Revérification après dissociation : un brouillon a pu référencer ce clip entre-temps
    const { count, error: cErr } = await admin
      .from('editorial_posts')
      .select('id', { count: 'exact', head: true })
      .eq('video_url', url)
      .neq('status', 'publie');
    if (cErr) throw new Error(`revérification : ${cErr.message}`);
    if ((count ?? 0) > 0) {
      report.kept += 1;
      return;
    }

    await r2.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    report.deleted += 1;
  } catch (err) {
    report.errors += 1;
    console.error('clipPurge : clip non traité', key, err.message);
  }
}

export async function purgeExpiredClips({ admin, now = Date.now() } = {}) {
  if (!admin) throw new Error('purgeExpiredClips : client administrateur requis.');

  const { bucket, base } = clipStorageConfig();
  const r2 = getR2Client();
  const cutoff = now - RETENTION_MS;
  const report = { bucket, scanned: 0, found: 0, deleted: 0, kept: 0, unlinked: 0, errors: 0 };

  const expired = await listExpiredKeys(r2, bucket, cutoff, report);
  report.found = expired.length;

  for (let i = 0; i < expired.length; i += DB_CHUNK) {
    if (report.deleted + report.errors >= MAX_DELETES_PER_RUN) break;

    const chunk = expired.slice(i, i + DB_CHUNK);
    const urls = chunk.map((key) => `${base}/${key}`);
    const blocked = await blockedUrls(admin, urls);

    for (let j = 0; j < chunk.length; j += 1) {
      if (report.deleted + report.errors >= MAX_DELETES_PER_RUN) break;

      const url = urls[j];
      if (blocked.has(url)) {
        report.kept += 1;
        continue;
      }
      await processClip({ admin, r2, bucket, url, key: chunk[j], report });
    }
  }

  return report;
}

// socialsync-pro-backend/src/services/r2Storage.js
// Accès unifié aux objets Cloudflare R2 : bucket privé (R2_BUCKET, vidéos sources)
// et bucket public (R2_CLIPS_BUCKET, clips de shorts).
// Règle : une erreur de configuration ou de suppression n'est jamais avalée.
// Seule l'absence de l'objet (déjà supprimé) compte comme un succès.
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

export class R2ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'R2ConfigError';
  }
}

let cachedClient = null;

function requireEnv(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) {
    throw new R2ConfigError(`Cloudflare R2 mal configuré : ${name} absent sur le serveur.`);
  }
  return value;
}

export function getR2Client() {
  if (!cachedClient) {
    cachedClient = new S3Client({
      region: 'auto',
      endpoint: requireEnv('R2_ENDPOINT'),
      credentials: {
        accessKeyId: requireEnv('R2_ACCESS_KEY_ID'),
        secretAccessKey: requireEnv('R2_SECRET_ACCESS_KEY'),
      },
    });
  }
  return cachedClient;
}

function publicBase() {
  return String(process.env.R2_PUBLIC_BASE || '').trim().replace(/\/+$/, '');
}

// Référence stockée -> { bucket, key }, ou null si la forme n'est pas reconnue.
// Formes acceptées : r2://bucket/cle (sources privées), URL publique R2_PUBLIC_BASE/cle (clips),
// ou clé relative commençant par shorts/ ou spaces/.
export function resolveR2Target(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return null;

  const proto = /^r2:\/\/([^/]+)\/(.+)$/.exec(str);
  if (proto) return { bucket: proto[1], key: proto[2] };

  const base = publicBase();
  if (base && str.startsWith(`${base}/`)) {
    const key = str.slice(base.length + 1).split('?')[0];
    return key ? { bucket: requireEnv('R2_CLIPS_BUCKET'), key } : null;
  }

  const relative = str.replace(/^\/+/, '');
  if (relative.startsWith('shorts/')) return { bucket: requireEnv('R2_CLIPS_BUCKET'), key: relative };
  if (relative.startsWith('spaces/')) return { bucket: requireEnv('R2_BUCKET'), key: relative };
  return null;
}

// Refuse toute suppression hors des dossiers de l'espace demandé.
export function assertOwnedKey(target, ownerId) {
  const allowed = [`shorts/${ownerId}/`, `spaces/${ownerId}/`];
  if (!allowed.some((prefix) => target.key.startsWith(prefix))) {
    throw Object.assign(
      new Error("Suppression refusée : ce fichier n'appartient pas à cet espace."),
      { status: 403 }
    );
  }
}

function isNotFound(err) {
  return err?.name === 'NoSuchKey'
    || err?.name === 'NotFound'
    || err?.$metadata?.httpStatusCode === 404;
}

// Supprime un objet. Un objet absent est considéré comme déjà supprimé : l'opération est idempotente.
export async function deleteR2Object(target) {
  try {
    await getR2Client().send(new DeleteObjectCommand({ Bucket: target.bucket, Key: target.key }));
    return { deleted: true };
  } catch (err) {
    if (isNotFound(err)) return { deleted: true, alreadyMissing: true };
    throw err;
  }
}

export async function objectExists(target) {
  try {
    await getR2Client().send(new HeadObjectCommand({ Bucket: target.bucket, Key: target.key }));
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

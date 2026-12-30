// socialsync-pro-backend/scripts/publish-video.mjs
// Publie UNE vidéo (Vidéo courte, Vidéo long format, Séance YouTube, Live) hors de Vercel.
// Lancé par GitHub Actions (publish-video.yml) avec POST_ID. Aucune limite de 60 s : le téléchargement
// et l'envoi vers les réseaux peuvent prendre plusieurs minutes.
// Reprend le verrou atomique, les contrôles et les statuts de publish-due (routes/internal.js).
import 'dotenv/config';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createClient } from '@supabase/supabase-js';
import { decryptSecret } from '../src/utils/crypto.js';
import { publishInstagram } from '../src/services/publishers/instagram.js';
import { publishFacebook } from '../src/services/publishers/facebook.js';
import { publishYouTube } from '../src/services/publishers/youtube.js';
import { publishTikTok } from '../src/services/publishers/tiktok.js';
import { currentSubjectFor, isStale, STALE_MESSAGE } from '../src/services/subjects.js';
import { captionBlocker } from '../src/services/publishGate.js';

const POST_ID = String(process.env.POST_ID || '').trim();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ATTEMPTS = 3;
const SIGNED_URL_TTL_SEC = 3600;
const VIDEO_BUCKET = process.env.SUPABASE_VIDEO_BUCKET || 'videos';

const PUBLISHERS = {
  instagram: publishInstagram,
  facebook: publishFacebook,
  youtube: publishYouTube,
  tiktok: publishTikTok,
};

for (const key of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'ENCRYPTION_KEY']) {
  if (!process.env[key]) {
    console.error(`Variable manquante : ${key}`);
    process.exit(1);
  }
}
if (!UUID_RE.test(POST_ID)) {
  console.error('POST_ID absent ou invalide.');
  process.exit(1);
}

const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

const r2 = process.env.R2_ENDPOINT
  ? new S3Client({
      region: 'auto',
      endpoint: process.env.R2_ENDPOINT,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    })
  : null;

// Erreur : la vidéo n'existe plus dans le stockage. Rien n'est parti sur le réseau.
class VideoMissingError extends Error {
  constructor() {
    super('Vidéo introuvable dans le stockage : redéposez-la');
    this.name = 'VideoMissingError';
  }
}

function parseR2Uri(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str.startsWith('r2://')) return null;
  const rest = str.slice(5);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  return { bucket: rest.slice(0, slash), key: rest.slice(slash + 1) };
}

async function r2Exists(target) {
  try {
    await r2.send(new HeadObjectCommand({ Bucket: target.bucket, Key: target.key }));
    return true;
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (err?.name === 'NotFound' || err?.name === 'NoSuchKey' || status === 404) return false;
    throw err;
  }
}

// Même logique que resolvePublishablePost de internal.js : URL signée https pour le réseau.
async function resolveVideoUrl(videoUrl) {
  if (!videoUrl || /^https?:\/\//i.test(videoUrl)) return videoUrl;

  const target = parseR2Uri(videoUrl);
  if (target) {
    if (!r2) throw new Error('Cloudflare R2 non configuré pour ce job.');
    if (!(await r2Exists(target))) throw new VideoMissingError();
    return getSignedUrl(r2, new GetObjectCommand({ Bucket: target.bucket, Key: target.key }), {
      expiresIn: SIGNED_URL_TTL_SEC,
    });
  }

  const cleanPath = String(videoUrl).replace(/^\/+/, '').replace(new RegExp(`^${VIDEO_BUCKET}/`), '');
  const { data, error } = await admin.storage.from(VIDEO_BUCKET).createSignedUrl(cleanPath, SIGNED_URL_TTL_SEC);
  if (error || !data?.signedUrl) {
    if (error && /not found|does not exist|object not found/i.test(error.message || '')) {
      throw new VideoMissingError();
    }
    throw new Error(`Impossible de signer l'URL vidéo (${error?.message || 'chemin invalide'}).`);
  }
  return data.signedUrl;
}

async function loadCredentials(ownerId) {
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

async function markPublished(id, externalId, warning) {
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
    console.error(`publish-video : statut « publié » non enregistré (essai ${i + 1}) :`, error.message);
  }
  return false;
}

// Vérifie que la publication est toujours prête. Même règles que publish-due.
function blockingReason(post) {
  if (post.ai_generated_at && !post.reviewed_at) {
    return 'contenu généré non validé : publication bloquée';
  }
  return captionBlocker(post.caption);
}

async function run() {
  const { data: post, error } = await admin
    .from('editorial_posts')
    .select('id, owner_id, platform, format, post_date, caption, tags, first_comment, media_urls, video_url, status, publish_attempts, ai_generated_at, ai_subject, reviewed_at')
    .eq('id', POST_ID)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!post) throw new Error('publication introuvable');

  // Seul le statut « programme » peut être pris en charge (même contrôle que le verrou de publish-due)
  if (post.status !== 'programme') {
    console.log(`Publication ${POST_ID} non programmée (statut : ${post.status}) : rien à faire.`);
    return { skipped: true };
  }

  const subject = await currentSubjectFor(admin, post.owner_id, post.post_date);
  const blocked = isStale(post, subject) ? STALE_MESSAGE : blockingReason(post);
  if (blocked) {
    await admin
      .from('editorial_posts')
      .update({ status: 'brouillon', scheduled_at: null, last_error: blocked, updated_at: new Date().toISOString() })
      .eq('id', post.id)
      .eq('status', 'programme');
    console.log(`Publication bloquée : ${blocked}`);
    return { blocked: true };
  }

  // Verrou atomique : une seule exécution peut passer la publication à « en_cours »
  const nowIso = new Date().toISOString();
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
  if (cErr) throw new Error(`verrou impossible : ${cErr.message}`);
  if (!claimed) {
    console.log('Publication déjà prise en charge par une autre exécution.');
    return { skipped: true };
  }

  try {
    const creds = await loadCredentials(post.owner_id);
    const publisher = PUBLISHERS[post.platform];
    if (!publisher) throw new Error(`Publication vers ${post.platform} non encore branchée.`);
    const platformCreds = creds[post.platform];
    if (!platformCreds) throw new Error(`Compte ${post.platform} non configuré pour cet espace.`);

    const publishable = { ...post, video_url: await resolveVideoUrl(post.video_url) };
    const { externalId, warning } = await publisher(publishable, platformCreds);

    const saved = await markPublished(post.id, externalId, warning);
    console.log(JSON.stringify({ postId: post.id, published: true, externalId, saved, warning }));
    return { published: true };
  } catch (err) {
    if (err instanceof VideoMissingError) {
      await admin
        .from('editorial_posts')
        .update({
          status: 'brouillon',
          scheduled_at: null,
          last_error: err.message,
          updated_at: new Date().toISOString(),
        })
        .eq('id', post.id);
      console.log(`Publication repassée en brouillon : ${err.message}`);
      return { blocked: true };
    }

    // Même règle que publish-due : un résultat ambigu n'est jamais relancé automatiquement
    const attempts = (post.publish_attempts || 0) + 1;
    const nextStatus = err.ambiguous || attempts >= MAX_ATTEMPTS ? 'echec' : 'programme';
    const detail = err.creationId
      ? `${String(err.message).slice(0, 400)} [conteneur ${err.creationId}]`
      : String(err.message).slice(0, 500);
    await admin
      .from('editorial_posts')
      .update({ status: nextStatus, last_error: detail, updated_at: new Date().toISOString() })
      .eq('id', post.id);
    console.error(`Échec de la publication (${nextStatus}) : ${detail}`);
    throw err;
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });

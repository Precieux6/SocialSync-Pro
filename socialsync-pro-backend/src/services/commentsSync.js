// socialsync-pro-backend/src/services/commentsSync.js
// Import des commentaires récents (30 jours) dans la table comments, pour les réseaux qui les exposent :
// Facebook (Page), Instagram (compte professionnel) et YouTube (chaîne).
// TikTok n'expose pas les commentaires via l'API utilisée ici : non importé.
// Une erreur ou un dépassement de temps sur un réseau n'interrompt ni les autres réseaux, ni les autres espaces.
// Les colonnes de réponse (reply_text, replied_at, reply_external_id, reply_error) ne sont jamais modifiées ici.
import { accessTokenFrom as youtubeAccessToken } from './publishers/youtube.js';

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const YT_THREADS = 'https://www.googleapis.com/youtube/v3/commentThreads';
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const POST_LIMIT = 10;            // publications examinées par réseau
const COMMENTS_PER_POST = 30;     // commentaires lus par publication
const MAX_PER_PLATFORM = 300;     // plafond de lignes importées par espace et par réseau
const NETWORK_BUDGET_MS = 40_000; // temps maximal consacré à un réseau pour un espace
const REQUEST_TIMEOUT_MS = 15_000;
const UPSERT_CHUNK = 200;

const cutoff = () => Date.now() - WINDOW_MS;
const inWindow = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= cutoff();
};

const firstLine = (text) => {
  const line = String(text || '').split('\n')[0].trim().slice(0, 200);
  return line || null;
};

// Texte HTML de YouTube -> texte brut
const stripTags = (html) =>
  String(html || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();

async function graph(path, token, params = {}) {
  const url = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(json.error?.message || `erreur ${res.status}`);
  }
  return json;
}

// Facebook : publications de la Page, puis commentaires de chaque publication
async function fetchFacebook(fb, deadline) {
  if (!fb?.pageId || !fb?.pageToken) return [];

  const posts = await graph(`${fb.pageId}/posts`, fb.pageToken, {
    fields: 'id,message,created_time',
    limit: POST_LIMIT,
  });

  const rows = [];
  for (const post of posts.data || []) {
    if (Date.now() > deadline) break;
    if (!inWindow(post.created_time)) continue;
    const title = firstLine(post.message);

    const comments = await graph(`${post.id}/comments`, fb.pageToken, {
      fields: 'id,message,created_time,from{name,picture}',
      limit: COMMENTS_PER_POST,
      filter: 'stream',
    });

    for (const item of comments.data || []) {
      if (!inWindow(item.created_time)) continue;
      rows.push({
        platform: 'facebook',
        external_id: item.id,
        post_external_id: post.id,
        post_title: title,
        author: item.from?.name || 'Utilisateur Facebook',
        avatar: item.from?.picture?.data?.url || null,
        text: item.message || '',
        comment_at: item.created_time,
      });
      if (rows.length >= MAX_PER_PLATFORM) return rows;
    }
  }
  return rows;
}

// Instagram : publications du compte, puis commentaires de chaque publication
async function fetchInstagram(ig, deadline) {
  if (!ig?.accountId || !ig?.accessToken) return [];

  const media = await graph(`${ig.accountId}/media`, ig.accessToken, {
    fields: 'id,caption,timestamp',
    limit: POST_LIMIT,
  });

  const rows = [];
  for (const m of media.data || []) {
    if (Date.now() > deadline) break;
    if (!inWindow(m.timestamp)) continue;
    const title = firstLine(m.caption);

    const comments = await graph(`${m.id}/comments`, ig.accessToken, {
      fields: 'id,text,username,timestamp',
      limit: COMMENTS_PER_POST,
    });

    for (const item of comments.data || []) {
      if (!inWindow(item.timestamp)) continue;
      rows.push({
        platform: 'instagram',
        external_id: item.id,
        post_external_id: m.id,
        post_title: title,
        author: item.username || 'Utilisateur Instagram',
        avatar: null,
        text: item.text || '',
        comment_at: item.timestamp,
      });
      if (rows.length >= MAX_PER_PLATFORM) return rows;
    }
  }
  return rows;
}

// YouTube : fils de commentaires de toute la chaîne, du plus récent au plus ancien
async function fetchYouTube(yt) {
  if (!yt?.channelId || !yt?.refreshToken) return [];

  const accessToken = await youtubeAccessToken(yt.refreshToken);
  const url = new URL(YT_THREADS);
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('allThreadsRelatedToChannelId', yt.channelId);
  url.searchParams.set('order', 'time');
  url.searchParams.set('maxResults', '100');

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(json.error?.message || `erreur ${res.status}`);
  }

  const rows = [];
  for (const item of json.items || []) {
    const top = item.snippet?.topLevelComment;
    if (!top?.id || !top.snippet) continue;
    const s = top.snippet;
    if (!inWindow(s.publishedAt)) continue;
    rows.push({
      platform: 'youtube',
      // Identifiant du commentaire de premier niveau : c'est lui qui sert de parentId à la réponse
      external_id: top.id,
      post_external_id: s.videoId || null,
      post_title: null,
      author: s.authorDisplayName || 'Utilisateur YouTube',
      avatar: s.authorProfileImageUrl || null,
      text: stripTags(s.textDisplay),
      comment_at: s.publishedAt,
    });
    if (rows.length >= MAX_PER_PLATFORM) break;
  }
  return rows;
}

// Une même clé ne peut pas apparaître deux fois dans un même upsert
function dedupe(rows) {
  const seen = new Map();
  for (const r of rows) {
    if (r.external_id) seen.set(r.external_id, r);
  }
  return [...seen.values()];
}

async function upsertRows(admin, ownerId, rows) {
  const now = new Date().toISOString();
  const payload = rows.map((r) => ({ ...r, owner_id: ownerId, synced_at: now }));
  for (let i = 0; i < payload.length; i += UPSERT_CHUNK) {
    const { error } = await admin
      .from('comments')
      .upsert(payload.slice(i, i + UPSERT_CHUNK), { onConflict: 'owner_id,platform,external_id' });
    if (error) throw new Error(`enregistrement des commentaires : ${error.message}`);
  }
}

// Point d'entrée : importe les commentaires d'un espace. Retourne le nombre par réseau et les erreurs.
export async function syncComments({ admin, ownerId, creds }) {
  const report = { facebook: 0, instagram: 0, youtube: 0, errors: [] };
  const sources = [
    ['facebook', (deadline) => fetchFacebook(creds.facebook, deadline)],
    ['instagram', (deadline) => fetchInstagram(creds.instagram, deadline)],
    ['youtube', () => fetchYouTube(creds.youtube)],
  ];

  for (const [name, load] of sources) {
    try {
      const deadline = Date.now() + NETWORK_BUDGET_MS;
      const rows = dedupe(await load(deadline));
      if (rows.length) await upsertRows(admin, ownerId, rows);
      report[name] = rows.length;
    } catch (err) {
      report.errors.push(`${name} : ${err.message}`);
    }
  }
  return report;
}

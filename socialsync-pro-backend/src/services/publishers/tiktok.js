// socialsync-pro-backend/src/services/publishers/tiktok.js
// Publication de vidéos courtes sur TikTok (Content Posting API, source PULL_FROM_URL).
// Seul le format « Vidéo courte » est pris en charge. L'application doit être validée par TikTok
// (audit Content Posting API), sinon les publications restent en mode privé.
const API = 'https://open.tiktokapis.com/v2';
const SUPPORTED_FORMATS = ['Vidéo courte'];
const CAPTION_MAX = 2200;
const POLL_MS = 5_000;
const POLL_MAX = 8;              // environ 40 s de suivi, puis on rend la main
const REQUEST_TIMEOUT_MS = 30_000;
const HTTPS_RE = /^https:\/\//;

export class TikTokError extends Error {
  constructor(message, { ambiguous = false } = {}) {
    super(`TikTok : ${message}`);
    this.name = 'TikTokError';
    this.ambiguous = ambiguous;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, token, body) {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error?.code !== 'ok') {
    throw new TikTokError(json.error?.message || `erreur ${res.status}`);
  }
  return json.data;
}

// Retourne { externalId, warning }. externalId = identifiant de publication TikTok (publish_id).
// Si le statut final n'est pas confirmé dans le délai, la publication est considérée comme lancée :
// elle n'est jamais relancée automatiquement, pour éviter un doublon.
export async function publishTikTok(post, { userToken } = {}) {
  if (!SUPPORTED_FORMATS.includes(post.format)) {
    throw new TikTokError(`le format « ${post.format} » n'est pas pris en charge par cette voie.`);
  }
  if (!userToken) throw new TikTokError('jeton utilisateur absent.');
  if (!post.video_url || !HTTPS_RE.test(post.video_url)) {
    throw new TikTokError('aucune vidéo associée (URL https requise).');
  }
  const title = Array.from(String(post.caption ?? '').trim()).slice(0, CAPTION_MAX).join('');
  if (!title) throw new TikTokError('légende vide.');

  const init = await api('/post/publish/video/init/', userToken, {
    post_info: { title, privacy_level: 'PUBLIC_TO_EVERYONE', disable_comment: false },
    source_info: { source: 'PULL_FROM_URL', video_url: post.video_url },
  });
  const publishId = init.publish_id;

  // Suivi du statut, sans relance automatique : une publication déjà lancée ne doit pas être répétée
  for (let i = 0; i < POLL_MAX; i++) {
    await sleep(POLL_MS);
    const status = await api('/post/publish/status/fetch/', userToken, { publish_id: publishId });
    if (status.status === 'PUBLISH_COMPLETE') {
      return { externalId: publishId, warning: null };
    }
    if (status.status === 'FAILED') {
      throw new TikTokError(`publication refusée (${status.fail_reason || 'raison inconnue'}).`);
    }
  }
  // Toujours en cours : la publication est lancée, le statut reste à vérifier côté TikTok
  return {
    externalId: publishId,
    warning: `Publication lancée (identifiant ${publishId}), statut final non confirmé.`,
  };
}

// Statistiques d'une vidéo publiée (vues, likes, commentaires, partages).
// Nécessite la permission video.list, à ajouter à la configuration TikTok avant d'appeler cette fonction.
// Retourne un objet { views, likes, comments, shares } ou null si la vidéo n'est pas trouvée.
export async function fetchVideoStats(videoId, userToken) {
  const res = await fetch(`${API}/video/query/?fields=id,view_count,like_count,comment_count,share_count`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ filters: { video_ids: [videoId] } }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error?.code !== 'ok') {
    throw new TikTokError(json.error?.message || `erreur ${res.status}`);
  }
  const video = json.data?.videos?.[0];
  if (!video) return null;
  return {
    views: video.view_count ?? 0,
    likes: video.like_count ?? 0,
    comments: video.comment_count ?? 0,
    shares: video.share_count ?? 0,
  };
}

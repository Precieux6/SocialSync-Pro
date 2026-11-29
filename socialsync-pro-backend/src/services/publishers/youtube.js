// socialsync-pro-backend/src/services/publishers/youtube.js
// Publication de vidéos sur YouTube (Data API v3, upload en un seul envoi).
// Formats : Séance YouTube, Vidéo long format, Live (enregistré). Les vidéos courtes sont publiées comme Shorts.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const MAX_TITLE = 100;
const MAX_DESC = 5000;
const REQUEST_TIMEOUT_MS = 120_000;
const CLIENT_ID = process.env.YOUTUBE_CLIENT_ID;
const CLIENT_SECRET = process.env.YOUTUBE_CLIENT_SECRET;
const YOUTUBE_FORMATS = ['Séance YouTube', 'Vidéo long format', 'Live', 'Vidéo courte'];

export class YouTubeError extends Error {
  constructor(message, { ambiguous = false } = {}) {
    super(`YouTube : ${message}`);
    this.name = 'YouTubeError';
    this.ambiguous = ambiguous;
  }
}

async function accessTokenFrom(refreshToken) {
  if (!CLIENT_ID || !CLIENT_SECRET) throw new YouTubeError('YOUTUBE_CLIENT_ID ou YOUTUBE_CLIENT_SECRET absent sur le serveur.');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new YouTubeError(`refus du jeton d'accès (${json.error_description || json.error || res.status}).`);
  }
  return json.access_token;
}

// Retourne { externalId, warning }. La vidéo est téléchargée depuis son URL https puis envoyée à YouTube.
export async function publishYouTube(post, { channelId, refreshToken } = {}) {
  if (!channelId || !refreshToken) throw new YouTubeError('identifiants incomplets.');
  if (!post.video_url || !/^https:\/\//.test(post.video_url)) {
    throw new YouTubeError('aucune vidéo associée (URL https requise).');
  }

  const accessToken = await accessTokenFrom(refreshToken);
  const title = Array.from(String(post.caption ?? '').split('\n')[0].trim()).slice(0, MAX_TITLE).join('') || 'Vidéo';
  const description = Array.from(String(post.caption ?? '').trim()).slice(0, MAX_DESC).join('');

  const videoRes = await fetch(post.video_url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!videoRes.ok) throw new YouTubeError(`téléchargement de la vidéo impossible (${videoRes.status}).`);
  const bytes = Buffer.from(await videoRes.arrayBuffer());

  // Ouverture de la session d'envoi
  const init = await fetch(UPLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(bytes.length),
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: JSON.stringify({
      snippet: { title, description, categoryId: '22' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const location = init.headers.get('location');
  if (!init.ok || !location) throw new YouTubeError(`ouverture de l'envoi refusée (${init.status}).`);

  // Envoi du fichier. Un échec à ce stade peut avoir créé la vidéo : on marque l'erreur comme ambiguë.
  let up;
  try {
    up = await fetch(location, {
      method: 'PUT',
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) },
      body: bytes,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new YouTubeError(`envoi interrompu (${err.message}).`, { ambiguous: true });
  }
  const json = await up.json().catch(() => ({}));
  if (!up.ok || !json.id) {
    throw new YouTubeError(`envoi refusé (${up.status}).`, { ambiguous: up.status >= 500 });
  }
  return { externalId: json.id, warning: null };
}

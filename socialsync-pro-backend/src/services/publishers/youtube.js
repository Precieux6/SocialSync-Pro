// socialsync-pro-backend/src/services/publishers/youtube.js
// Publication de vidéos sur YouTube (Data API v3, upload en un seul envoi, streamé).
// Formats : Séance YouTube, Vidéo long format, Live (enregistré), Vidéo courte (Shorts).
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const SUPPORTED_FORMATS = ['Séance YouTube', 'Vidéo long format', 'Live', 'Vidéo courte'];
const MAX_TITLE = 100;
const MAX_DESC = 5000;
const REQUEST_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;   // une vidéo longue peut peser plusieurs Go
const CLIENT_ID = process.env.YOUTUBE_CLIENT_ID;
const CLIENT_SECRET = process.env.YOUTUBE_CLIENT_SECRET;

export class YouTubeError extends Error {
  constructor(message, { ambiguous = false } = {}) {
    super(`YouTube : ${message}`);
    this.name = 'YouTubeError';
    this.ambiguous = ambiguous;
  }
}

async function accessTokenFrom(refreshToken) {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new YouTubeError('YOUTUBE_CLIENT_ID ou YOUTUBE_CLIENT_SECRET absent sur le serveur.');
  }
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

// Retourne { externalId, warning }.
// La vidéo est téléchargée depuis son URL https puis diffusée vers YouTube sans passer entièrement en mémoire.
export async function publishYouTube(post, { channelId, refreshToken } = {}) {
  if (!SUPPORTED_FORMATS.includes(post.format)) {
    throw new YouTubeError(`le format « ${post.format} » n'est pas pris en charge par cette voie.`);
  }
  if (!channelId || !refreshToken) throw new YouTubeError('identifiants incomplets.');
  if (!post.video_url || !/^https:\/\//.test(post.video_url)) {
    throw new YouTubeError('aucune vidéo associée (URL https requise).');
  }

  const accessToken = await accessTokenFrom(refreshToken);
  const caption = String(post.caption ?? '').trim();
  const title = Array.from(caption.split('\n')[0].trim()).slice(0, MAX_TITLE).join('') || 'Vidéo';
  const description = Array.from(caption).slice(0, MAX_DESC).join('');

  // Téléchargement en flux
  const videoRes = await fetch(post.video_url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!videoRes.ok || !videoRes.body) {
    throw new YouTubeError(`téléchargement de la vidéo impossible (${videoRes.status}).`);
  }
  const contentLength = Number(videoRes.headers.get('content-length')) || 0;

  // Ouverture de la session d'envoi (resumable upload)
  const initHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': 'video/mp4',
  };
  if (contentLength > 0) initHeaders['X-Upload-Content-Length'] = String(contentLength);

  const init = await fetch(UPLOAD_URL, {
    method: 'POST',
    headers: initHeaders,
    body: JSON.stringify({
      snippet: { title, description, categoryId: '22' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const location = init.headers.get('location');
  if (!init.ok || !location) {
    await videoRes.body.cancel().catch(() => {});
    throw new YouTubeError(`ouverture de l'envoi refusée (${init.status}).`);
  }

  // Envoi du flux. Un échec à ce stade peut avoir créé la vidéo : erreur marquée comme ambiguë.
  let up;
  try {
    const uploadHeaders = { 'Content-Type': 'video/mp4' };
    if (contentLength > 0) uploadHeaders['Content-Length'] = String(contentLength);
    up = await fetch(location, {
      method: 'PUT',
      headers: uploadHeaders,
      body: videoRes.body,
      duplex: 'half',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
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

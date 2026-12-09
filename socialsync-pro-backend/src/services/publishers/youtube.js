// socialsync-pro-backend/src/services/publishers/youtube.js
// Publication de vidéos sur YouTube (Data API v3, upload en un seul envoi, streamé),
// premier commentaire et réponses aux commentaires.
// Formats : Séance YouTube, Vidéo long format, Live (enregistré), Vidéo courte (Shorts).
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const COMMENTS_URL = 'https://www.googleapis.com/youtube/v3/commentThreads';
const COMMENTS_REPLY_URL = 'https://www.googleapis.com/youtube/v3/comments';
const SUPPORTED_FORMATS = ['Séance YouTube', 'Vidéo long format', 'Live', 'Vidéo courte'];
const MAX_TITLE = 100;
const MAX_DESC = 5000;
const MAX_COMMENT = 10000;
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

// Refresh token -> access token frais. Utilisé avant chaque publication, lecture ou réponse.
export async function accessTokenFrom(refreshToken) {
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

// Premier commentaire sous la vidéo, ajouté par l'espace. Une erreur ici n'annule jamais la publication.
async function addFirstComment(videoId, text, accessToken) {
  const body = {
    snippet: {
      videoId,
      topLevelComment: { snippet: { textOriginal: text } },
    },
  };
  const res = await fetch(`${COMMENTS_URL}?part=snippet`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id) {
    throw new YouTubeError(`premier commentaire non ajouté (${json.error?.message || res.status}).`);
  }
  return json.id;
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

  // Premier commentaire : s'il est demandé, il est ajouté après la publication.
  // Un échec est signalé comme avertissement, jamais comme erreur de publication.
  let warning = null;
  const firstComment = String(post.first_comment ?? '').trim();
  if (firstComment) {
    try {
      await addFirstComment(json.id, firstComment.slice(0, MAX_COMMENT), accessToken);
    } catch (err) {
      warning = `Vidéo publiée, premier commentaire non ajouté : ${err.message}`;
    }
  }

  return { externalId: json.id, warning };
}

// Réponse à un commentaire YouTube. comment.external_id = identifiant du commentaire de niveau supérieur
// (ou de la réponse), comment.post_external_id = identifiant de la vidéo (utile pour un fil de réponses).
// Retourne { externalId } : identifiant de la réponse créée.
export async function replyToComment(comment, text, creds) {
  if (!creds?.refreshToken) throw new YouTubeError('identifiants incomplets.');
  if (!comment.external_id) throw new YouTubeError('identifiant du commentaire absent.');

  const accessToken = await accessTokenFrom(creds.refreshToken);
  const res = await fetch(`${COMMENTS_REPLY_URL}?part=snippet`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      snippet: {
        parentId: comment.external_id,
        textOriginal: text.slice(0, MAX_COMMENT),
      },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id) {
    throw new YouTubeError(`réponse refusée (${json.error?.message || res.status}).`);
  }
  return { externalId: json.id };
}

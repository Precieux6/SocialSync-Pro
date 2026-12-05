// socialsync-pro-backend/src/services/publishers/facebook.js
// Publication sur une Page Facebook (Graph API).
// Formats : Photo, Carrousel (images), Vidéo courte et Vidéo long format (vidéos).
// Les autres formats ne sont pas publiés par cette voie et renvoient une erreur explicite.
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

const IMAGE_FORMATS = ['Photo'];
const CAROUSEL_FORMATS = ['Carrousel'];
const VIDEO_FORMATS = ['Vidéo courte', 'Vidéo long format'];
const CAPTION_MAX = 63_206;      // limite Facebook
const REQUEST_TIMEOUT_MS = 30_000;
const HTTPS_RE = /^https:\/\//;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

export class FacebookError extends Error {
  constructor(message, { retryable = false, ambiguous = false, creationId = null } = {}) {
    super(`Facebook : ${message}`);
    this.name = 'FacebookError';
    this.retryable = retryable;
    this.ambiguous = ambiguous;
    this.creationId = creationId;
  }
}

async function graph(method, path, { token, params = {} } = {}) {
  const url = new URL(`${GRAPH}/${path}`);
  const init = {
    method,
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  } else {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  }

  let res;
  let json;
  try {
    res = await fetch(url, init);
    json = await res.json().catch(() => ({}));
  } catch (err) {
    const reason = err.name === 'TimeoutError' || err.name === 'AbortError' ? 'délai dépassé' : err.message;
    throw new FacebookError(`réseau injoignable (${reason}).`, { retryable: true });
  }
  if (!res.ok || json.error) {
    const retryable = RETRY_STATUS.has(res.status) || json.error?.is_transient === true;
    throw new FacebookError(json.error?.message || `erreur ${res.status}`, { retryable });
  }
  return json;
}

function buildMessage(post) {
  const tags = (Array.isArray(post.tags) ? post.tags : [])
    .map((t) => String(t ?? '').trim().replace(/^[@#]+/, '').replace(/\s+/g, ''))
    .filter(Boolean)
    .map((t) => `#${t}`);
  const body = Array.from(String(post.caption ?? '').trim()).slice(0, CAPTION_MAX).join('');
  return [body, [...new Set(tags)].join(' ')].filter(Boolean).join('\n\n');
}

// Retourne { externalId, warning }, comme publishInstagram.
export async function publishFacebook(post, { pageId, pageToken } = {}) {
  if (!pageId || !pageToken) throw new FacebookError('identifiants incomplets.');
  const token = pageToken;
  const message = buildMessage(post);
  const media = (Array.isArray(post.media_urls) ? post.media_urls : [])
    .map((u) => String(u))
    .filter((u) => HTTPS_RE.test(u));
  if (!message) throw new FacebookError('légende vide.');

  let published;

  if (VIDEO_FORMATS.includes(post.format)) {
    if (!post.video_url || !HTTPS_RE.test(post.video_url)) {
      throw new FacebookError('aucune vidéo associée (URL https requise).');
    }
    // Facebook récupère le fichier à partir de file_url : la publication peut rester
    // « en traitement » quelques minutes après la réponse.
    published = await graph('POST', `${pageId}/videos`, {
      token,
      params: { file_url: post.video_url, description: message },
    });
  } else if (IMAGE_FORMATS.includes(post.format) || CAROUSEL_FORMATS.includes(post.format)) {
    if (!media.length) throw new FacebookError('aucune image associée (URL https requise).');
    // Chaque image est téléversée sans publication, puis rattachée à un seul post
    const photoIds = [];
    for (const url of media.slice(0, 10)) {
      const p = await graph('POST', `${pageId}/photos`, {
        token,
        params: { url, published: 'false' },
      });
      photoIds.push(p.id);
    }
    const params = { message };
    photoIds.forEach((id, i) => {
      params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id });
    });
    try {
      published = await graph('POST', `${pageId}/feed`, { token, params });
    } catch (err) {
      err.ambiguous = err.retryable === true;
      throw err;
    }
  } else {
    throw new FacebookError(`le format « ${post.format} » n'est pas pris en charge par cette voie.`);
  }

  if (!published?.id && !published?.post_id) {
    throw new FacebookError('publication sans identifiant de retour.', { ambiguous: true });
  }
  const externalId = published.post_id || published.id;

  let warning = null;
  const firstComment = Array.from(String(post.first_comment ?? '').trim()).slice(0, 8000).join('');
  if (firstComment) {
    try {
      await graph('POST', `${externalId}/comments`, { token, params: { message: firstComment } });
    } catch (err) {
      warning = `Post publié, premier commentaire non ajouté : ${err.message}`;
    }
  }
  return { externalId, warning };
}

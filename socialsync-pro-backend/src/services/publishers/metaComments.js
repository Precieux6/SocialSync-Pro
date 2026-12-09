// socialsync-pro-backend/src/services/publishers/metaComments.js
// Réponse aux commentaires Facebook (Page) et Instagram (compte professionnel) via la Graph API.
// Permissions utilisées : pages_manage_engagement (Facebook), instagram_manage_comments (Instagram).
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const TIMEOUT_MS = 20_000;

export class MetaCommentError extends Error {
  constructor(message) {
    super(`Meta : ${message}`);
    this.name = 'MetaCommentError';
  }
}

async function post(path, token, params) {
  let res;
  let json;
  try {
    res = await fetch(`${GRAPH}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, access_token: token }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new MetaCommentError('réseau injoignable, réessayez dans quelques instants.');
  }
  if (!res.ok || json.error) {
    throw new MetaCommentError(json.error?.message || `erreur ${res.status}`);
  }
  return json;
}

// comment : { platform, external_id } ; text : réponse ; creds : identifiants de la plateforme
// Facebook : creds.pageToken, commentaire = external_id, réponse = POST /{comment-id}/comments
// Instagram : creds.accessToken, commentaire = external_id, réponse = POST /{comment-id}/replies
export async function replyToComment(comment, text, creds) {
  if (!comment.external_id) throw new MetaCommentError('identifiant du commentaire absent.');

  if (comment.platform === 'facebook') {
    if (!creds.pageToken) throw new MetaCommentError('jeton de Page absent.');
    const json = await post(`${comment.external_id}/comments`, creds.pageToken, { message: text });
    return { externalId: json.id || null };
  }

  if (comment.platform === 'instagram') {
    if (!creds.accessToken) throw new MetaCommentError('jeton Instagram absent.');
    const json = await post(`${comment.external_id}/replies`, creds.accessToken, { message: text });
    return { externalId: json.id || null };
  }

  throw new MetaCommentError(`plateforme non prise en charge : ${comment.platform}.`);
}

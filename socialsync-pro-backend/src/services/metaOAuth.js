// socialsync-pro-backend/src/services/metaOAuth.js
// Connexion Facebook / Instagram par OAuth (Meta Graph API).
// L'application ne voit jamais le mot de passe de l'utilisateur : Meta renvoie un jeton.
import crypto from 'crypto';

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const DIALOG = `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`;
const APP_ID = process.env.META_APP_ID || '';
const APP_SECRET = process.env.META_APP_SECRET || '';
const API_PUBLIC_URL = String(process.env.API_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const STATE_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;

// Permissions demandées. Elles doivent correspondre exactement à celles soumises dans la revue Meta
// (App Review) : toute permission ajoutée ici doit aussi être demandée là-bas.
// Modifier cette liste oblige les comptes déjà connectés à se reconnecter pour accorder les nouvelles.
export const META_SCOPES = [
  'pages_show_list',            // lister les Pages administrées
  'pages_read_engagement',      // lire la Page et le compte Instagram lié
  'pages_manage_posts',         // publier sur la Page Facebook (photos, vidéos)
  'pages_manage_engagement',    // premier commentaire sous un post Facebook
  'instagram_basic',            // lire le profil et les médias Instagram
  'instagram_content_publish',  // publier sur Instagram (photo, carrousel, Reel)
  'instagram_manage_comments',  // premier commentaire sous un post Instagram
  'instagram_manage_insights',  // statistiques (portée, enregistrements, partages)
];

export const isMetaConfigured = () => Boolean(APP_ID && APP_SECRET && API_PUBLIC_URL);

const redirectUri = () => `${API_PUBLIC_URL}/api/oauth/meta/callback`;

// Clé dédiée à la signature du paramètre « state », dérivée de ENCRYPTION_KEY
function stateKey() {
  return crypto.createHash('sha256').update(`oauth-state:${process.env.ENCRYPTION_KEY || ''}`).digest();
}

export function signState(payload) {
  const body = Buffer.from(JSON.stringify({
    ...payload,
    exp: Date.now() + STATE_TTL_MS,
    n: crypto.randomBytes(8).toString('hex'),
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', stateKey()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyState(state) {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', stateKey()).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function metaDialogUrl(state) {
  const url = new URL(DIALOG);
  url.searchParams.set('client_id', APP_ID);
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('state', state);
  url.searchParams.set('scope', META_SCOPES.join(','));
  url.searchParams.set('response_type', 'code');
  return url.toString();
}

async function graph(path, params = {}) {
  const url = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

  let res;
  let json;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new Error('Meta est injoignable. Réessayez dans quelques instants.');
  }
  if (!res.ok || json.error) {
    throw new Error(`Meta : ${json.error?.message || `erreur ${res.status}`}`);
  }
  return json;
}

// Code d'autorisation -> jeton utilisateur de courte durée
export async function exchangeCode(code) {
  const json = await graph('oauth/access_token', {
    client_id: APP_ID,
    client_secret: APP_SECRET,
    redirect_uri: redirectUri(),
    code,
  });
  return json.access_token;
}

// Jeton de courte durée (ou longue durée, pour un renouvellement) -> jeton longue durée
export async function toLongLived(token) {
  const json = await graph('oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: APP_ID,
    client_secret: APP_SECRET,
    fb_exchange_token: token,
  });
  return { access_token: json.access_token, expires_in: json.expires_in ?? null };
}

async function fetchPages(userToken) {
  const json = await graph('me/accounts', {
    access_token: userToken,
    fields: 'id,name,access_token',
    limit: 100,
  });
  return json.data || [];
}

async function pageInstagram(pageId, pageToken) {
  const json = await graph(pageId, {
    access_token: pageToken,
    fields: 'instagram_business_account',
  });
  return json.instagram_business_account?.id || null;
}

// Choisit la Page : celle demandée, sinon la première liée à un compte Instagram, sinon la première.
// Le résultat contient « instagram: null » si aucun compte Instagram professionnel n'est lié à la Page choisie.
async function credentialsFrom(longToken, expiresIn, preferredPageId = null) {
  const pages = await fetchPages(longToken);
  if (!pages.length) {
    throw new Error(
      "Aucune Page Facebook n'est administrée par ce compte. Créez une Page ou ajoutez ce compte comme administrateur, puis réessayez."
    );
  }

  const withIg = [];
  for (const p of pages) {
    withIg.push({ ...p, igId: await pageInstagram(p.id, p.access_token) });
  }

  const chosen = (preferredPageId && withIg.find((p) => p.id === preferredPageId))
    || withIg.find((p) => p.igId)
    || withIg[0];

  return {
    facebook: {
      pageId: chosen.id,
      pageName: chosen.name || '',
      pageToken: chosen.access_token,
      userToken: longToken,
      userTokenExpiresAt: expiresIn ? Date.now() + Number(expiresIn) * 1000 : null,
    },
    instagram: chosen.igId
      ? { accountId: chosen.igId, accessToken: chosen.access_token }
      : null,
  };
}

export const buildMetaCredentials = (longToken, expiresIn) => credentialsFrom(longToken, expiresIn);

// Renouvellement : un jeton longue durée encore valide est échangé contre un nouveau
export async function refreshMetaCredentials(current) {
  const longToken = await toLongLived(current.userToken);
  return credentialsFrom(longToken.access_token, longToken.expires_in, current.pageId);
}

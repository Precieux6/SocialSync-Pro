// socialsync-pro-backend/src/services/tiktokOAuth.js
// Connexion TikTok par OAuth (Login Kit v2). L'application ne voit jamais le mot de passe :
// TikTok renvoie un code, échangé contre un access token (courte durée) et un refresh token.
import crypto from 'crypto';

const CLIENT_KEY = process.env.TIKTOK_CLIENT_KEY || '';
const CLIENT_SECRET = process.env.TIKTOK_CLIENT_SECRET || '';
const API_PUBLIC_URL = String(process.env.API_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const USERINFO_URL = 'https://open.tiktokapis.com/v2/user/info/';
const STATE_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;

// Permissions demandées. user.info.basic : identité du compte.
// video.publish : publication directe. video.upload : envoi en brouillon (repli si la publication directe est refusée).
// Ces permissions ne sont accordées qu'après l'audit de « Content Posting API ».
export const TIKTOK_SCOPES = ['user.info.basic', 'video.publish', 'video.upload'];

export const isTikTokConfigured = () => Boolean(CLIENT_KEY && CLIENT_SECRET && API_PUBLIC_URL);

const redirectUri = () => `${API_PUBLIC_URL}/api/oauth/tiktok/callback`;

// Clé dédiée à la signature du paramètre « state », dérivée de ENCRYPTION_KEY
function stateKey() {
  return crypto.createHash('sha256').update(`oauth-state-tiktok:${process.env.ENCRYPTION_KEY || ''}`).digest();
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

// URL d'autorisation TikTok (Login Kit). Le paramètre client_key remplace client_id.
export function tiktokDialogUrl(state) {
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_key', CLIENT_KEY);
  url.searchParams.set('scope', TIKTOK_SCOPES.join(','));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('state', state);
  return url.toString();
}

async function postForm(url, params, headers = {}) {
  let res;
  let json;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new Error('TikTok est injoignable. Réessayez dans quelques instants.');
  }
  if (!res.ok || json.error) {
    const detail = json.error_description || json.error?.message || json.error || `erreur ${res.status}`;
    throw new Error(`TikTok : ${detail}`);
  }
  return json;
}

// Code d'autorisation -> access token + refresh token
export async function exchangeCode(code) {
  const json = await postForm(TOKEN_URL, {
    client_key: CLIENT_KEY,
    client_secret: CLIENT_SECRET,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri(),
  });
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresIn: json.expires_in ?? 86400,
    refreshExpiresIn: json.refresh_expires_in ?? 31536000,
    openId: json.open_id,
  };
}

// Refresh token -> nouvel access token ET nouveau refresh token. TikTok peut renvoyer un
// refresh token différent : l'appelant doit toujours enregistrer la valeur reçue.
export async function refreshAccessToken(refreshToken) {
  const json = await postForm(TOKEN_URL, {
    client_key: CLIENT_KEY,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresIn: json.expires_in ?? 86400,
    refreshExpiresIn: json.refresh_expires_in ?? 31536000,
    openId: json.open_id,
  };
}

// Profil du compte connecté (nom affiché et identifiant)
export async function fetchUser(accessToken) {
  const url = new URL(USERINFO_URL);
  url.searchParams.set('fields', 'open_id,display_name,avatar_url');

  let res;
  let json;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new Error('TikTok est injoignable. Réessayez dans quelques instants.');
  }
  if (!res.ok || json.error?.code !== 'ok') {
    throw new Error(`TikTok : ${json.error?.message || `erreur ${res.status}`}`);
  }
  const user = json.data?.user || {};
  return { openId: user.open_id, displayName: user.display_name || '' };
}

// Construit les identifiants à enregistrer (format attendu par tiktok.js : clientKey + userToken)
export async function buildTikTokCredentials(code) {
  const tokens = await exchangeCode(code);
  const user = await fetchUser(tokens.accessToken);
  const now = Date.now();
  return {
    clientKey: CLIENT_KEY,
    openId: user.openId || tokens.openId || '',
    displayName: user.displayName,
    userToken: tokens.accessToken,
    userTokenExpiresAt: now + tokens.expiresIn * 1000,
    refreshToken: tokens.refreshToken,
    refreshTokenExpiresAt: now + tokens.refreshExpiresIn * 1000,
  };
}

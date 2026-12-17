// socialsync-pro-backend/src/services/youtubeOAuth.js
// Connexion YouTube par OAuth (Google Identity). L'application ne voit jamais le mot de passe :
// Google renvoie un code, échangé contre un refresh token longue durée.
import crypto from 'crypto';

const CLIENT_ID = process.env.YOUTUBE_CLIENT_ID || '';
const CLIENT_SECRET = process.env.YOUTUBE_CLIENT_SECRET || '';
const API_PUBLIC_URL = String(process.env.API_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CHANNELS_URL = 'https://www.googleapis.com/youtube/v3/channels';
const STATE_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;

// Permissions demandées à l'autorisation Google.
// youtube.upload : publier des vidéos. youtube.force-ssl : lire et répondre aux commentaires,
// épingler et ajouter des commentaires. youtube.readonly : lire la chaîne et ses statistiques.
// Ces scopes sont « sensibles » : la vérification Google est nécessaire pour une utilisation publique.
export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.force-ssl',
  'https://www.googleapis.com/auth/youtube.readonly',
];

export const isYouTubeConfigured = () => Boolean(CLIENT_ID && CLIENT_SECRET && API_PUBLIC_URL);

const redirectUri = () => `${API_PUBLIC_URL}/api/oauth/youtube/callback`;

// Clé dédiée à la signature du paramètre « state », dérivée de ENCRYPTION_KEY
function stateKey() {
  return crypto.createHash('sha256').update(`oauth-state-youtube:${process.env.ENCRYPTION_KEY || ''}`).digest();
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

// URL d'autorisation Google. access_type=offline et prompt=consent garantissent la délivrance
// d'un refresh token, même si l'utilisateur a déjà autorisé l'application.
export function youtubeDialogUrl(state) {
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_id', CLIENT_ID);
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', YOUTUBE_SCOPES.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('state', state);
  return url.toString();
}

async function postToken(params) {
  let res;
  let json;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new Error('Google est injoignable. Réessayez dans quelques instants.');
  }
  if (!res.ok || json.error) {
    throw new Error(`Google : ${json.error_description || json.error || `erreur ${res.status}`}`);
  }
  return json;
}

// Code d'autorisation -> access token + refresh token (ce dernier est stocké chiffré)
export async function exchangeCode(code) {
  const json = await postToken({
    code,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri: redirectUri(),
    grant_type: 'authorization_code',
  });
  if (!json.refresh_token) {
    throw new Error(
      "Google n'a pas renvoyé de jeton de renouvellement. Retirez l'application de vos autorisations Google, puis reconnectez-vous."
    );
  }
  return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresIn: json.expires_in ?? 3600 };
}

// Refresh token -> access token frais (format objet). Pour un usage interne au module OAuth.
// Les publications et lectures utilisent accessTokenFrom de publishers/youtube.js, qui renvoie une chaîne.
export async function exchangeRefreshToken(refreshToken) {
  const json = await postToken({
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
  });
  return { accessToken: json.access_token, expiresIn: json.expires_in ?? 3600 };
}

// Chaîne de l'utilisateur connecté : identifiant et nom de la chaîne YouTube
export async function fetchChannel(accessToken) {
  const url = new URL(CHANNELS_URL);
  url.searchParams.set('part', 'id,snippet');
  url.searchParams.set('mine', 'true');

  let res;
  let json;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new Error('YouTube est injoignable. Réessayez dans quelques instants.');
  }
  if (!res.ok || json.error) {
    throw new Error(`YouTube : ${json.error?.message || `erreur ${res.status}`}`);
  }
  const channel = json.items?.[0];
  if (!channel) {
    throw new Error("Aucune chaîne YouTube n'est associée à ce compte Google. Créez une chaîne, puis réessayez.");
  }
  return { channelId: channel.id, channelName: channel.snippet?.title || '' };
}

// Construit les identifiants à enregistrer (format attendu par youtube.js : channelId + refreshToken)
export async function buildYouTubeCredentials(code) {
  const tokens = await exchangeCode(code);
  const channel = await fetchChannel(tokens.accessToken);
  return {
    channelId: channel.channelId,
    channelName: channel.channelName,
    refreshToken: tokens.refreshToken,
  };
}

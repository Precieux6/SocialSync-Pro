// socialsync-pro-backend/src/services/revoke.js
// Révocation des accès côté plateforme, en mode « au mieux ».
// La suppression locale des jetons est faite dans tous les cas, même si la révocation échoue.
const TIMEOUT_MS = 10_000;
const META_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';

const result = (confirmed, message) => ({ confirmed, message });

// Google : révoquer le jeton de rafraîchissement supprime l'autorisation entière.
async function revokeGoogle(refreshToken) {
  const res = await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: refreshToken }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // 200 : révoqué. 400 : jeton déjà invalide, l'accès est déjà retiré.
  if (res.ok) return result(true, 'Accès révoqué côté Google.');
  if (res.status === 400) return result(true, 'Accès déjà retiré côté Google.');
  return result(false, `Révocation Google non confirmée (HTTP ${res.status}). Retirez l'accès sur myaccount.google.com/permissions.`);
}

// TikTok : révocation du jeton d'accès utilisateur.
async function revokeTikTok(userToken) {
  const clientKey = process.env.TIKTOK_CLIENT_KEY;
  const clientSecret = process.env.TIKTOK_CLIENT_SECRET;
  if (!clientKey || !clientSecret) {
    return result(false, "Identifiants TikTok absents du serveur. Retirez l'accès dans Paramètres et confidentialité, Sécurité, Applications autorisées.");
  }
  const res = await fetch('https://open.tiktokapis.com/v2/oauth/revoke/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: clientKey, client_secret: clientSecret, token: userToken }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (res.ok && !json.error) return result(true, 'Accès révoqué côté TikTok.');
  return result(false, "Révocation TikTok non confirmée. Retirez l'accès dans Paramètres et confidentialité, Sécurité, Applications autorisées.");
}

// Meta (Facebook et Instagram) : le jeton est envoyé dans l'en-tête, jamais dans l'URL.
// La révocation n'aboutit que si le jeton est un jeton utilisateur. Sinon, la personne doit retirer l'application elle-même.
async function revokeMeta(token) {
  const res = await fetch(`https://graph.facebook.com/${META_VERSION}/me/permissions`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (res.ok && json.success === true) return result(true, 'Accès révoqué côté Meta.');
  return result(false, 'Révocation Meta non confirmée. Retirez SocialSync Pro dans Paramètres du compte, Applications et sites web.');
}

// Point d'entrée. creds = identifiants déchiffrés de la plateforme.
export async function revokePlatform(platform, creds = {}) {
  const none = result(false, 'Aucun jeton à révoquer.');
  try {
    if (platform === 'youtube') return creds.refreshToken ? await revokeGoogle(creds.refreshToken) : none;
    if (platform === 'tiktok') return creds.userToken ? await revokeTikTok(creds.userToken) : none;
    if (platform === 'facebook') return creds.pageToken ? await revokeMeta(creds.pageToken) : none;
    if (platform === 'instagram') return creds.accessToken ? await revokeMeta(creds.accessToken) : none;
    return none;
  } catch (err) {
    return result(false, `Révocation impossible (${err.message}).`);
  }
}

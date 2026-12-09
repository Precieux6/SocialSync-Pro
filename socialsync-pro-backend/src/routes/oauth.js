// socialsync-pro-backend/src/routes/oauth.js
// Routes OAuth : démarrage (authentifié), retour des plateformes (public, protégé par le « state » signé),
// et renouvellement des jetons (tâche planifiée, protégée par CRON_SECRET).
import express from 'express';
import crypto from 'crypto';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createLimiter } from '../config/rateLimit.js';
import { decryptSecret, encryptSecret } from '../utils/crypto.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';
import {
  buildMetaCredentials,
  exchangeCode,
  isMetaConfigured,
  metaDialogUrl,
  refreshMetaCredentials,
  signState as signMetaState,
  toLongLived,
  verifyState as verifyMetaState,
} from '../services/metaOAuth.js';
import {
  buildYouTubeCredentials,
  isYouTubeConfigured,
  signState as signYouTubeState,
  verifyState as verifyYouTubeState,
  youtubeDialogUrl,
} from '../services/youtubeOAuth.js';
import {
  buildTikTokCredentials,
  isTikTokConfigured,
  refreshAccessToken as refreshTikTokToken,
  signState as signTikTokState,
  tiktokDialogUrl,
  verifyState as verifyTikTokState,
} from '../services/tiktokOAuth.js';

const router = express.Router();
export const internalRouter = express.Router();

const APP_URL = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
const EDIT_ROLES = ['Propriétaire', 'Éditeur', 'Community Manager'];
const WRITE = requireRole(...EDIT_ROLES);
// Renouvellement dès qu'il reste moins de 10 jours avant l'expiration (Meta et TikTok)
const REFRESH_BEFORE_MS = 10 * 24 * 60 * 60 * 1000;
const REFRESH_LIMIT_PER_RUN = 200;

const startLimiter = createLimiter({
  name: 'oauth-start',
  limit: 20,
  windowMs: 60 * 60 * 1000,
  keyGenerator: (req) => req.user?.id ?? req.ip,
  message: 'Trop de tentatives de connexion. Réessayez plus tard.',
});

const backTo = (params) => `${APP_URL}/#${new URLSearchParams(params).toString()}`;

// Rôle de l'utilisateur dans l'espace, relu au retour (il peut avoir changé entre-temps)
async function roleOf(admin, userId, ownerId) {
  if (userId === ownerId) return 'Propriétaire';
  const { data, error } = await admin
    .from('memberships')
    .select('role')
    .eq('user_id', userId)
    .eq('owner_id', ownerId)
    .eq('status', 'active')
    .maybeSingle();
  if (error) throw new Error('Vérification des droits impossible.');
  return data?.role || null;
}

async function readPlatforms(admin, ownerId) {
  const { data, error } = await admin
    .from('owner_settings')
    .select('social_accounts_encrypted')
    .eq('owner_id', ownerId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const raw = decryptSecret(data?.social_accounts_encrypted);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writePlatforms(admin, ownerId, platforms) {
  const { error } = await admin
    .from('owner_settings')
    .upsert(
      {
        owner_id: ownerId,
        social_accounts_encrypted: encryptSecret(JSON.stringify(platforms)),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'owner_id' }
    );
  if (error) throw new Error(error.message);
}

// Construit les connexions Meta à enregistrer, marquées comme établies par OAuth.
// Si la nouvelle recherche ne trouve pas de compte Instagram, l'ancienne connexion est conservée.
function metaPlatforms(current, creds) {
  return {
    ...current,
    facebook: { ...creds.facebook, connectedVia: 'oauth' },
    instagram: creds.instagram
      ? { ...creds.instagram, connectedVia: 'oauth' }
      : (current.instagram ?? null),
  };
}

// Vérifie qu'un retour de plateforme correspond bien à l'utilisateur qui a démarré la connexion
async function checkRetour(admin, st) {
  const role = await roleOf(admin, st.uid, st.owner);
  if (!EDIT_ROLES.includes(role)) throw new Error('Accès refusé à cet espace.');
}

// ---------- Meta (Facebook et Instagram) ----------

// POST /api/oauth/meta/start : renvoie l'URL vers laquelle l'interface envoie l'utilisateur
router.post('/meta/start', requireAuth, WRITE, startLimiter, (req, res) => {
  if (!isMetaConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Connexion Meta non configurée sur le serveur (META_APP_ID, META_APP_SECRET, API_PUBLIC_URL).',
    });
  }
  const state = signMetaState({ uid: req.user.id, owner: req.ownerId, platform: 'meta' });
  res.json({ success: true, url: metaDialogUrl(state) });
});

// GET /api/oauth/meta/callback : Meta renvoie ici l'utilisateur, avec le « state » signé émis par /start
router.get('/meta/callback', async (req, res) => {
  const fail = (message) => res.redirect(backTo({ oauth: 'error', platform: 'meta', message }));

  if (req.query.error) {
    return fail(String(req.query.error_description || 'Connexion annulée.'));
  }

  const st = verifyMetaState(req.query.state);
  if (!st || st.platform !== 'meta') {
    return fail('Lien de connexion invalide ou expiré. Recommencez.');
  }

  const code = String(req.query.code || '');
  if (!code) return fail('Code d’autorisation manquant.');

  try {
    const admin = getSupabaseAdmin();
    await checkRetour(admin, st);

    const shortToken = await exchangeCode(code);
    const longToken = await toLongLived(shortToken);
    const creds = await buildMetaCredentials(longToken.access_token, longToken.expires_in);

    const current = await readPlatforms(admin, st.owner);
    await writePlatforms(admin, st.owner, metaPlatforms(current, creds));

    return res.redirect(backTo({ oauth: 'ok', platform: 'meta' }));
  } catch (err) {
    console.error('oauth/meta/callback :', err.message);
    return fail(err.message || 'Connexion impossible pour le moment.');
  }
});

// ---------- YouTube (Google) ----------

// POST /api/oauth/youtube/start
router.post('/youtube/start', requireAuth, WRITE, startLimiter, (req, res) => {
  if (!isYouTubeConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Connexion YouTube non configurée sur le serveur (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, API_PUBLIC_URL).',
    });
  }
  const state = signYouTubeState({ uid: req.user.id, owner: req.ownerId, platform: 'youtube' });
  res.json({ success: true, url: youtubeDialogUrl(state) });
});

// GET /api/oauth/youtube/callback
router.get('/youtube/callback', async (req, res) => {
  const fail = (message) => res.redirect(backTo({ oauth: 'error', platform: 'youtube', message }));

  if (req.query.error) {
    return fail(String(req.query.error_description || req.query.error || 'Connexion annulée.'));
  }

  const st = verifyYouTubeState(req.query.state);
  if (!st || st.platform !== 'youtube') {
    return fail('Lien de connexion invalide ou expiré. Recommencez.');
  }

  const code = String(req.query.code || '');
  if (!code) return fail('Code d’autorisation manquant.');

  try {
    const admin = getSupabaseAdmin();
    await checkRetour(admin, st);

    const creds = await buildYouTubeCredentials(code);
    const current = await readPlatforms(admin, st.owner);
    await writePlatforms(admin, st.owner, {
      ...current,
      youtube: { ...creds, connectedVia: 'oauth' },
    });

    return res.redirect(backTo({ oauth: 'ok', platform: 'youtube' }));
  } catch (err) {
    console.error('oauth/youtube/callback :', err.message);
    return fail(err.message || 'Connexion impossible pour le moment.');
  }
});

// ---------- TikTok ----------

// POST /api/oauth/tiktok/start
router.post('/tiktok/start', requireAuth, WRITE, startLimiter, (req, res) => {
  if (!isTikTokConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Connexion TikTok non configurée sur le serveur (TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, API_PUBLIC_URL).',
    });
  }
  const state = signTikTokState({ uid: req.user.id, owner: req.ownerId, platform: 'tiktok' });
  res.json({ success: true, url: tiktokDialogUrl(state) });
});

// GET /api/oauth/tiktok/callback
router.get('/tiktok/callback', async (req, res) => {
  const fail = (message) => res.redirect(backTo({ oauth: 'error', platform: 'tiktok', message }));

  if (req.query.error) {
    return fail(String(req.query.error_description || req.query.error || 'Connexion annulée.'));
  }

  const st = verifyTikTokState(req.query.state);
  if (!st || st.platform !== 'tiktok') {
    return fail('Lien de connexion invalide ou expiré. Recommencez.');
  }

  const code = String(req.query.code || '');
  if (!code) return fail('Code d’autorisation manquant.');

  try {
    const admin = getSupabaseAdmin();
    await checkRetour(admin, st);

    const creds = await buildTikTokCredentials(code);
    const current = await readPlatforms(admin, st.owner);
    await writePlatforms(admin, st.owner, {
      ...current,
      tiktok: { ...creds, connectedVia: 'oauth' },
    });

    return res.redirect(backTo({ oauth: 'ok', platform: 'tiktok' }));
  } catch (err) {
    console.error('oauth/tiktok/callback :', err.message);
    return fail(err.message || 'Connexion impossible pour le moment.');
  }
});

// ---------- Renouvellement (tâche planifiée) ----------

// Vérification de CRON_SECRET (en-tête X-Cron-Secret ou Bearer), comparaison à temps constant
function isAuthorized(req) {
  const expected = process.env.CRON_SECRET || '';
  if (expected.length < 32) return false;
  const received = String(
    req.headers['x-cron-secret'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  );
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Renouvelle la connexion Meta si elle expire bientôt. Retourne true si un renouvellement a eu lieu.
async function refreshMetaIfNeeded(admin, ownerId, platforms, summary) {
  const fb = platforms?.facebook;
  if (!isMetaConfigured()) return false;
  if (!fb?.userToken || !fb?.userTokenExpiresAt || fb.connectedVia !== 'oauth') return false;
  if (fb.userTokenExpiresAt - Date.now() > REFRESH_BEFORE_MS) return false;

  try {
    const creds = await refreshMetaCredentials(fb);
    await writePlatforms(admin, ownerId, metaPlatforms(platforms, creds));
    summary.refreshed += 1;
    return true;
  } catch (err) {
    summary.errors += 1;
    console.error('oauth-refresh meta : espace', ownerId, ':', err.message);
    if (summary.details.length < 5) summary.details.push(`meta ${ownerId.slice(0, 8)} : ${err.message}`);
    return false;
  }
}

// Renouvelle la connexion TikTok. TikTok peut renvoyer un nouveau refresh token : il est toujours enregistré.
async function refreshTikTokIfNeeded(admin, ownerId, platforms, summary) {
  const tt = platforms?.tiktok;
  if (!isTikTokConfigured()) return false;
  if (!tt?.refreshToken || tt.connectedVia !== 'oauth') return false;
  if (tt.userTokenExpiresAt && tt.userTokenExpiresAt - Date.now() > REFRESH_BEFORE_MS) return false;

  try {
    const fresh = await refreshTikTokToken(tt.refreshToken);
    const now = Date.now();
    const next = {
      ...platforms,
      tiktok: {
        ...tt,
        userToken: fresh.accessToken,
        userTokenExpiresAt: now + fresh.expiresIn * 1000,
        refreshToken: fresh.refreshToken,
        refreshTokenExpiresAt: now + fresh.refreshExpiresIn * 1000,
        connectedVia: 'oauth',
      },
    };
    await writePlatforms(admin, ownerId, next);
    summary.refreshed += 1;
    return true;
  } catch (err) {
    summary.errors += 1;
    console.error('oauth-refresh tiktok : espace', ownerId, ':', err.message);
    if (summary.details.length < 5) summary.details.push(`tiktok ${ownerId.slice(0, 8)} : ${err.message}`);
    return false;
  }
}

// POST|GET /api/internal/oauth-refresh : renouvelle les connexions Meta et TikTok proches de l'expiration.
// YouTube n'a pas de jeton à renouveler : son refresh token reste valable, l'access token est obtenu à chaque publication.
async function refreshHandler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });

  const admin = getSupabaseAdmin();
  const summary = { checked: 0, refreshed: 0, errors: 0, details: [] };

  try {
    const { data: rows, error } = await admin
      .from('owner_settings')
      .select('owner_id, social_accounts_encrypted')
      .not('social_accounts_encrypted', 'is', null)
      .range(0, 4999);
    if (error) throw new Error(error.message);

    for (const row of rows || []) {
      if (summary.checked >= REFRESH_LIMIT_PER_RUN) break;

      let platforms = null;
      try {
        platforms = JSON.parse(decryptSecret(row.social_accounts_encrypted) || 'null');
      } catch {
        platforms = null;
      }
      if (!platforms) continue;

      const hasMeta = Boolean(platforms.facebook?.connectedVia === 'oauth');
      const hasTikTok = Boolean(platforms.tiktok?.connectedVia === 'oauth');
      if (!hasMeta && !hasTikTok) continue;

      summary.checked += 1;

      // Chaque plateforme est traitée à part : une erreur sur l'une n'empêche pas l'autre
      await refreshMetaIfNeeded(admin, row.owner_id, platforms, summary);
      if (hasTikTok) {
        // Relecture : le renouvellement Meta a pu réécrire l'ensemble des connexions
        const fresh = await readPlatforms(admin, row.owner_id);
        await refreshTikTokIfNeeded(admin, row.owner_id, fresh, summary);
      }
    }

    res.json({ success: true, ...summary });
  } catch (err) {
    console.error('oauth-refresh :', err.message);
    res.status(500).json({ success: false, error: 'Erreur interne du job.' });
  }
}

internalRouter.get('/oauth-refresh', refreshHandler);
internalRouter.post('/oauth-refresh', refreshHandler);

export default router;

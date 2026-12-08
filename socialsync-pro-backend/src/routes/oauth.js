// socialsync-pro-backend/src/routes/oauth.js
// Routes OAuth : démarrage (authentifié), retour de Meta (public, protégé par le « state » signé),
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
  signState,
  toLongLived,
  verifyState,
} from '../services/metaOAuth.js';

const router = express.Router();
export const internalRouter = express.Router();

const APP_URL = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
const EDIT_ROLES = ['Propriétaire', 'Éditeur', 'Community Manager'];
const WRITE = requireRole(...EDIT_ROLES);
// Renouvellement dès qu'il reste moins de 10 jours avant l'expiration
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

// Rôle de l'utilisateur dans l'espace, relu au retour de Meta (il peut avoir changé entre-temps)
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

// POST /api/oauth/meta/start : renvoie l'URL vers laquelle l'interface envoie l'utilisateur
router.post('/meta/start', requireAuth, WRITE, startLimiter, (req, res) => {
  if (!isMetaConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Connexion Meta non configurée sur le serveur (META_APP_ID, META_APP_SECRET, API_PUBLIC_URL).',
    });
  }
  const state = signState({ uid: req.user.id, owner: req.ownerId, platform: 'meta' });
  res.json({ success: true, url: metaDialogUrl(state) });
});

// GET /api/oauth/meta/callback : Meta renvoie ici l'utilisateur. Pas de jeton d'accès à ce stade :
// l'identité vient du paramètre « state » signé, émis par /meta/start il y a moins de 10 minutes.
router.get('/meta/callback', async (req, res) => {
  const fail = (message) => res.redirect(backTo({ oauth: 'error', platform: 'meta', message }));

  if (req.query.error) {
    return fail(String(req.query.error_description || 'Connexion annulée.'));
  }

  const st = verifyState(req.query.state);
  if (!st || st.platform !== 'meta') {
    return fail('Lien de connexion invalide ou expiré. Recommencez.');
  }

  const code = String(req.query.code || '');
  if (!code) return fail('Code d’autorisation manquant.');

  try {
    const admin = getSupabaseAdmin();

    const role = await roleOf(admin, st.uid, st.owner);
    if (!EDIT_ROLES.includes(role)) return fail('Accès refusé à cet espace.');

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

// POST|GET /api/internal/oauth-refresh : renouvelle les jetons Meta proches de l'expiration
async function refreshHandler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Non autorisé.' });
  if (!isMetaConfigured()) return res.json({ success: true, skipped: 'Meta non configuré' });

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

      const fb = platforms?.facebook;
      // Seules les connexions établies par OAuth sont renouvelées automatiquement
      if (!fb?.userToken || !fb?.userTokenExpiresAt || fb.connectedVia !== 'oauth') continue;
      summary.checked += 1;

      if (fb.userTokenExpiresAt - Date.now() > REFRESH_BEFORE_MS) continue;

      try {
        const creds = await refreshMetaCredentials(fb);
        await writePlatforms(admin, row.owner_id, metaPlatforms(platforms, creds));
        summary.refreshed += 1;
      } catch (err) {
        summary.errors += 1;
        console.error('oauth-refresh : espace', row.owner_id, ':', err.message);
        if (summary.details.length < 5) {
          summary.details.push(`espace ${row.owner_id.slice(0, 8)} : ${err.message}`);
        }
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

// socialsync-pro-backend/src/server.js
// Chaque route est chargée à sa première requête (voir lazyRoute) : un module défaillant
// ne fait plus tomber toute l'API. Seule sa route répond 503, avec les en-têtes CORS.
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { requireAuth } from './middleware/auth.js';
import { createLimiter } from './config/rateLimit.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;
const IS_PROD = process.env.NODE_ENV === 'production';
const ON_VERCEL = Boolean(process.env.VERCEL);

// Vercel place l'application derrière un proxy : sans ce réglage, toutes les
// requêtes partagent la même IP et les limiteurs bloquent tout le monde à la fois.
app.set('trust proxy', 1);

const cleanOrigin = (s) => String(s || '').trim().replace(/\/+$/, '');

const DEFAULT_ORIGINS = [
  'https://app.social-sync-pro.com',
  'https://social-sync-pro.vercel.app',
];

const allowedOrigins = Array.from(new Set([
  ...DEFAULT_ORIGINS.map(cleanOrigin),
  ...(process.env.CLIENT_URL || '').split(',').map(cleanOrigin).filter(Boolean),
  ...(process.env.APP_URL ? [cleanOrigin(process.env.APP_URL)] : []),
  ...(!IS_PROD ? ['http://localhost:3000', 'http://localhost:5173'] : []),
]));

// Journalisé à chaque démarrage : permet de vérifier la liste réellement utilisée
console.log('Origines autorisées (CORS) :', allowedOrigins.join(', '));

// Charge une route à la première requête qui la concerne. En cas d'échec, seule cette route répond 503.
// match permet de ne charger le module que pour certaines requêtes (ex. méthode DELETE).
function lazyRoute(name, load, match = () => true) {
  let router = null;
  let failure = null;

  return async (req, res, next) => {
    if (!match(req)) return next();

    if (!router && !failure) {
      try {
        router = await load();
        if (typeof router !== 'function') throw new Error('export par défaut absent');
      } catch (err) {
        failure = err;
        console.error(`Route « ${name} » non chargée :`, err?.message || err);
      }
    }

    if (failure) {
      return res.status(503).json({
        success: false,
        error: `Service temporairement indisponible (${name}). Consultez les journaux du serveur.`,
      });
    }
    return router(req, res, next);
  };
}

app.use(helmet());

const corsOptions = {
  origin: (origin, callback) => {
    const normalized = cleanOrigin(origin);
    if (!origin || allowedOrigins.includes(normalized)) return callback(null, true);
    console.warn('CORS : origine refusée :', origin);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Owner-Id', 'X-Cron-Secret'],
  credentials: true,
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: true }));

// Limite globale par adresse IP. Dimensionnée pour le polling des panneaux de progression
// (environ 30 requêtes par minute pendant une rédaction) avec une marge pour l'usage normal.
// Les routes internes (CRON_SECRET) et les lectures de suivi (GET, authentifiées, sans appel IA)
// ne sont pas comptées : elles ne peuvent pas être utilisées pour consommer du budget IA.
const globalLimiter = createLimiter({
  name: 'global',
  limit: 1200,
  windowMs: 15 * 60 * 1000,
  message: 'Trop de requêtes. Réessayez dans quelques minutes.',
});
const SKIP_GLOBAL_PREFIXES = ['/api/internal'];
const SKIP_GLOBAL_READS = [
  /^\/api\/ai\/status(\?|$)/,
  /^\/api\/ai\/posts\/[^/]+\/journal(\?|$)/,
  /^\/api\/calendar\/themes\/[^/]+\/progress(\?|$)/,
  /^\/api\/calendar\/posts\/[^/]+\/status(\?|$)/,
];
app.use('/api/', (req, res, next) => {
  if (SKIP_GLOBAL_PREFIXES.some((p) => req.originalUrl.startsWith(p))) return next();
  if (req.method === 'GET' && SKIP_GLOBAL_READS.some((re) => re.test(req.originalUrl))) return next();
  return globalLimiter(req, res, next);
});

// Changement de mot de passe : protection contre le devinage du mot de passe actuel
app.use('/api/profile/password', createLimiter({
  name: 'password',
  limit: 5,
  windowMs: 15 * 60 * 1000,
  message: 'Trop de tentatives. Réessayez dans quelques minutes.',
}));

// Invitations : évite l'envoi massif d'e-mails
app.use(['/api/team/invite', '/api/team/invitations'], createLimiter({
  name: 'invitations',
  limit: 30,
  windowMs: 60 * 60 * 1000,
  message: "Trop d'invitations envoyées. Réessayez plus tard.",
}));

// Ne dépend d'aucun module métier : sert au diagnostic.
// commit : identifiant du commit déployé (fourni par Vercel). Permet de vérifier que la
// dernière version du code tourne réellement. Absent hors Vercel.
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    commit: process.env.VERCEL_GIT_COMMIT_SHA || null,
    timestamp: new Date().toISOString(),
  });
});

// Routes publiques, sans authentification utilisateur
app.use('/api/auth', lazyRoute('auth', () => import('./routes/auth.js').then((m) => m.default)));

// OAuth : le démarrage applique requireAuth lui-même, le retour de Meta est protégé par le « state » signé
app.use('/api/oauth', lazyRoute('oauth', () => import('./routes/oauth.js').then((m) => m.default)));

// Routes internes : protégées par CRON_SECRET, sans authentification utilisateur
app.use('/api/internal', lazyRoute(
  'oauth-refresh',
  () => import('./routes/oauth.js').then((m) => m.internalRouter),
  (req) => req.path === '/oauth-refresh'
));
app.use('/api/internal', lazyRoute('jobs', () => import('./routes/internal.js').then((m) => m.default)));

// Routes authentifiées. requireAuth s'applique une seule fois par requête.
app.use('/api/calendar', requireAuth, lazyRoute('calendrier', () => import('./routes/calendar.js').then((m) => m.default)));
app.use('/api/videos', requireAuth, lazyRoute('vidéos', () => import('./routes/videos.js').then((m) => m.default)));
app.use('/api/comments', requireAuth, lazyRoute('commentaires', () => import('./routes/comments.js').then((m) => m.default)));
app.use('/api/media', requireAuth, lazyRoute('médiathèque', () => import('./routes/media.js').then((m) => m.default)));
app.use('/api/analytics', requireAuth, lazyRoute('statistiques', () => import('./routes/analytics.js').then((m) => m.default)));
app.use('/api/team', requireAuth, lazyRoute('équipe', () => import('./routes/team.js').then((m) => m.default)));
app.use('/api/ai', requireAuth, lazyRoute('ia', () => import('./routes/ai.js').then((m) => m.default)));
app.use('/api/profile', requireAuth, lazyRoute('profil', () => import('./routes/profile.js').then((m) => m.default)));
app.use('/api/setup', requireAuth, lazyRoute('configuration', () => import('./routes/setup.js').then((m) => m.default)));
app.use('/api/account', requireAuth, lazyRoute('compte', () => import('./routes/account.js').then((m) => m.default)));
app.use('/api/examples', requireAuth, lazyRoute('exemples', () => import('./routes/examples.js').then((m) => m.default)));
app.use('/api/template', requireAuth, lazyRoute('modèle', () => import('./routes/template.js').then((m) => m.default)));
app.use('/api/incidents', requireAuth, lazyRoute('signalements', () => import('./routes/incidents.js').then((m) => m.default)));
app.use('/api/ctas', requireAuth, lazyRoute('call-to-action', () => import('./routes/ctas.js').then((m) => m.default)));

// Shorts : la découpe (POST, GET) et la suppression (DELETE) sont deux modules distincts,
// pour qu'une panne de l'un n'empêche pas l'autre.
app.use(
  '/api/shorts',
  requireAuth,
  lazyRoute('découpe des shorts', () => import('./routes/shorts.js').then((m) => m.default), (req) => req.method !== 'DELETE'),
  lazyRoute('suppression des shorts', () => import('./routes/shortsDelete.js').then((m) => m.default), (req) => req.method === 'DELETE')
);

app.use((req, res) => {
  res.status(404).json({ success: false, error: 'Route introuvable.' });
});

app.use((err, req, res, next) => {
  console.error('Erreur serveur :', err);
  res.status(500).json({ success: false, error: 'Erreur interne.' });
});

// Sur Vercel, la plateforme gère l'écoute du port : on n'appelle listen qu'en local.
if (!ON_VERCEL) {
  app.listen(PORT, () => {
    console.log(`Serveur SocialSync Pro en écoute sur le port ${PORT}`);
  });
}

export default app;

// socialsync-pro-backend/src/server.js
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';

import calendarRoutes from './routes/calendar.js';
import videosRoutes from './routes/videos.js';
import commentsRoutes from './routes/comments.js';
import teamRoutes from './routes/team.js';
import aiRoutes from './routes/ai.js';
import mediaRoutes from './routes/media.js';
import analyticsRoutes from './routes/analytics.js';
import profileRoutes from './routes/profile.js';
import setupRoutes from './routes/setup.js';
import accountRoutes from './routes/account.js';
import internalRoutes from './routes/internal.js';
import examplesRoutes from './routes/examples.js';
import remindersRoutes from './routes/reminders.js';
import shortsRoutes from './routes/shorts.js';
import shortsDeleteRoutes from './routes/shortsDelete.js';
import authRoutes from './routes/auth.js';
import incidentsRoutes from './routes/incidents.js';
import templateRoutes from './routes/template.js';
import ctasRoutes from './routes/ctas.js';
import oauthRoutes, { internalRouter as oauthInternalRoutes } from './routes/oauth.js';

import { requireAuth } from './middleware/auth.js';
import { createLimiter } from './config/rateLimit.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;
const IS_PROD = process.env.NODE_ENV === 'production';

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

if (!IS_PROD) console.log('allowedOrigins :', allowedOrigins);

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

// Limite globale par adresse IP (une page charge une vingtaine de requêtes).
// Les routes internes ne sont pas comptées : elles sont protégées par CRON_SECRET.
const globalLimiter = createLimiter({
  name: 'global',
  limit: 300,
  windowMs: 15 * 60 * 1000,
  message: 'Trop de requêtes. Réessayez dans quelques minutes.',
});
const SKIP_GLOBAL_PREFIXES = ['/api/internal', '/api/reminders'];
app.use('/api/', (req, res, next) => {
  if (SKIP_GLOBAL_PREFIXES.some((p) => req.originalUrl.startsWith(p))) return next();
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

app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// Routes publiques, sans authentification utilisateur, donc avant requireAuth
app.use('/api/auth', authRoutes);
app.use('/api/reminders', remindersRoutes);

// OAuth : le démarrage applique requireAuth lui-même, le retour de Meta est protégé par le « state » signé
app.use('/api/oauth', oauthRoutes);

// Routes internes : protégées par CRON_SECRET, sans authentification utilisateur
app.use('/api/internal', oauthInternalRoutes);
app.use('/api/internal', internalRoutes);

// Les limites IA sont appliquées par utilisateur, à l'intérieur de aiRoutes
app.use('/api/calendar', requireAuth, calendarRoutes);
app.use('/api/videos', requireAuth, videosRoutes);
app.use('/api/comments', requireAuth, commentsRoutes);
app.use('/api/media', requireAuth, mediaRoutes);
app.use('/api/analytics', requireAuth, analyticsRoutes);
app.use('/api/team', requireAuth, teamRoutes);
app.use('/api/ai', requireAuth, aiRoutes);
app.use('/api/profile', requireAuth, profileRoutes);
app.use('/api/setup', requireAuth, setupRoutes);
app.use('/api/account', requireAuth, accountRoutes);
app.use('/api/examples', requireAuth, examplesRoutes);
app.use('/api/template', requireAuth, templateRoutes);
app.use('/api/incidents', requireAuth, incidentsRoutes);
app.use('/api/ctas', requireAuth, ctasRoutes);
app.use('/api/shorts', requireAuth, shortsRoutes);
app.use('/api/shorts', requireAuth, shortsDeleteRoutes);

app.use((req, res) => {
  res.status(404).json({ success: false, error: 'Route introuvable.' });
});

app.use((err, req, res, next) => {
  console.error('Erreur serveur :', err);
  res.status(500).json({ success: false, error: 'Erreur interne.' });
});

app.listen(PORT, () => {
  console.log(`Serveur SocialSync Pro en écoute sur le port ${PORT}`);
});

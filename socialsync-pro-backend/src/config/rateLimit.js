// socialsync-pro-backend/src/config/rateLimit.js
// Limiteurs de requêtes partagés entre toutes les instances, via Upstash Redis.
// Sans UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, retombe sur un limiteur en mémoire
// (non partagé) et le signale dans les journaux.
// En cas d'indisponibilité d'Upstash, la requête est laissée passer : un service de limitation
// ne doit jamais bloquer toute l'application.
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import rateLimit from 'express-rate-limit';

const hasUpstash = Boolean(
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
);
const redis = hasUpstash ? Redis.fromEnv() : null;
let warnedFallback = false;

/**
 * Crée un middleware Express limitant le nombre de requêtes par clé.
 * @param {object} options
 * @param {string} options.name            identifiant unique du limiteur (préfixe Redis)
 * @param {number} options.limit           nombre de requêtes autorisées par fenêtre
 * @param {number} options.windowMs        durée de la fenêtre, en millisecondes
 * @param {(req) => string} [options.keyGenerator]  clé de comptage (IP par défaut)
 * @param {string} options.message         message renvoyé en cas de dépassement
 */
export function createLimiter({ name, limit, windowMs, keyGenerator, message }) {
  const keyOf = keyGenerator || ((req) => req.ip);

  if (!redis) {
    if (!warnedFallback) {
      console.warn('rateLimit : Upstash non configuré, limiteurs en mémoire (non partagés entre instances).');
      warnedFallback = true;
    }
    return rateLimit({
      windowMs,
      limit,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: keyOf,
      message: { success: false, error: message },
    });
  }

  const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
  const ratelimit = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(limit, `${windowSec} s`),
    prefix: `rl:${name}`,
    analytics: false,
  });

  return async (req, res, next) => {
    try {
      const key = String(keyOf(req));
      const { success, remaining, reset } = await ratelimit.limit(key);

      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, remaining)));

      if (!success) {
        const retryAfter = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        return res.status(429).json({ success: false, error: message });
      }
      return next();
    } catch (err) {
      console.error(`rateLimit ${name} : Upstash indisponible, requête laissée passer :`, err.message);
      return next();
    }
  };
}

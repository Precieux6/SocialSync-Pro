// socialsync-pro-backend/src/config/shortsPlan.js
// Règles de découpe en shorts, par espace. Source unique de validation (route, lancement, script).
// Un short = un créneau (slot) : un jour de la semaine et une heure par réseau.
export const SHORTS_NETWORKS = ['instagram', 'facebook', 'tiktok', 'youtube'];
export const SHORTS_MAX_PER_DAY = 2;
export const SHORTS_MAX_PER_WEEK = 10;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const DEFAULT_SHORTS_PLAN = {
  max_per_day: 2,
  max_per_week: 10,
  slots: [2, 5].map((weekday) => ({
    weekday,
    publish_times: Object.fromEntries(SHORTS_NETWORKS.map((n) => [n, '18:00'])),
  })),
};

// Valide et normalise une configuration. Lève une Error au message lisible.
// Ne modifie jamais l'entrée.
export function normalizeShortsPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('la configuration doit être un objet.');
  }
  if (!Array.isArray(raw.slots)) {
    throw new Error('la liste des créneaux (slots) est manquante.');
  }
  if (raw.slots.length === 0) {
    throw new Error('au moins un créneau est requis.');
  }
  if (raw.slots.length > SHORTS_MAX_PER_WEEK) {
    throw new Error(`${SHORTS_MAX_PER_WEEK} shorts maximum par semaine.`);
  }

  const maxPerDay = raw.max_per_day ?? SHORTS_MAX_PER_DAY;
  if (!Number.isInteger(maxPerDay) || maxPerDay < 1 || maxPerDay > SHORTS_MAX_PER_DAY) {
    throw new Error(`${SHORTS_MAX_PER_DAY} shorts maximum par jour.`);
  }

  const slots = raw.slots.map((s, i) => {
    const weekday = Number(s?.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      throw new Error(`créneau ${i + 1} : jour invalide.`);
    }
    if (!s.publish_times || typeof s.publish_times !== 'object') {
      throw new Error(`créneau ${i + 1} : heures par réseau manquantes.`);
    }
    const publish_times = {};
    for (const net of SHORTS_NETWORKS) {
      const value = String(s.publish_times[net] ?? '').slice(0, 5);
      if (!TIME_RE.test(value)) {
        throw new Error(`créneau ${i + 1} : heure invalide pour ${net} (« ${value} »).`);
      }
      publish_times[net] = value;
    }
    return { weekday, publish_times };
  });

  const perDay = new Map();
  for (const s of slots) perDay.set(s.weekday, (perDay.get(s.weekday) || 0) + 1);
  for (const [weekday, count] of perDay) {
    if (count > maxPerDay) {
      throw new Error(`${count} shorts sur un même jour (maximum ${maxPerDay}).`);
    }
  }

  return { max_per_day: maxPerDay, max_per_week: SHORTS_MAX_PER_WEEK, slots };
}

// socialsync-pro-backend/src/config/platforms.js
// Règles de déclinaison entre réseaux. Source unique : calendrier, rédaction, déclinaisons, interface.
// Chaque format cible doit être publiable par le publisher du réseau (services/publishers/*.js).

export const PRIMARY_NETWORK = 'instagram';
export const NETWORKS = ['instagram', 'facebook', 'tiktok', 'youtube'];

export const NETWORK_CAPTION_MAX = {
  instagram: 2200,
  facebook: 2200,
  tiktok: 2200,
  youtube: 5000,
};

// Décalage de l'heure de publication par rapport à Instagram (minutes)
export const NETWORK_TIME_SHIFT_MIN = {
  instagram: 0,
  facebook: 0,
  tiktok: 60,
  youtube: 0,
};

// Format de la déclinaison selon le format source, par réseau.
// Absence de clé = pas de déclinaison sur ce réseau.
// Les vidéos longues ne sont pas déclinées sur TikTok : ce sont les shorts (shortsJobs) qui y vont.
export const FORMAT_MAP = {
  Photo: { facebook: 'Photo', tiktok: 'Vidéo courte' },
  Carrousel: { facebook: 'Carrousel', tiktok: 'Vidéo courte', youtube: 'Vidéo courte' },
  Story: { facebook: 'Photo', tiktok: 'Vidéo courte', youtube: 'Vidéo courte' },
  Question: { facebook: 'Photo', tiktok: 'Vidéo courte', youtube: 'Vidéo courte' },
  'Vidéo courte': { facebook: 'Vidéo courte', tiktok: 'Vidéo courte', youtube: 'Vidéo courte' },
  'Vidéo long format': { facebook: 'Vidéo long format', youtube: 'Vidéo long format' },
  'Séance YouTube': { facebook: 'Vidéo long format', tiktok: 'Vidéo courte', youtube: 'Séance YouTube' },
  Live: { facebook: 'Vidéo long format', tiktok: 'Vidéo courte', youtube: 'Live' },
};

// Format d'une déclinaison pour un format source donné. Retourne null si pas de déclinaison.
export function targetFormatFor(sourceFormat, network) {
  if (network === PRIMARY_NETWORK) return sourceFormat;
  return FORMAT_MAP[sourceFormat]?.[network] ?? null;
}

// Liste des [réseau, format] à créer pour une publication source
export function declinationTargets(sourceFormat) {
  return NETWORKS
    .filter((n) => n !== PRIMARY_NETWORK)
    .map((n) => [n, targetFormatFor(sourceFormat, n)])
    .filter(([, fmt]) => fmt);
}

// « 18:00:00 » + 60 min -> « 19:00 ». Plafond 23:59.
export function shiftTime(hhmm, minutes = 0) {
  const [h, m] = String(hhmm || '18:00').slice(0, 5).split(':').map(Number);
  const base = (Number.isFinite(h) ? h : 18) * 60 + (Number.isFinite(m) ? m : 0);
  const total = Math.min(23 * 60 + 59, Math.max(0, base + (minutes || 0)));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

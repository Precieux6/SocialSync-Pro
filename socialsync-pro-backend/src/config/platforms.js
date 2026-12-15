// socialsync-pro-backend/src/config/platforms.js
// Règles de déclinaison entre réseaux. Source unique : calendrier, rédaction, déclinaisons.
// NETWORK_FORMATS reflète ce que les publishers (services/publishers/*.js) savent publier.

export const PRIMARY_NETWORK = 'instagram';
export const NETWORKS = ['instagram', 'facebook', 'tiktok', 'youtube'];

// Formats publiables par réseau
export const NETWORK_FORMATS = {
  instagram: ['Photo', 'Carrousel', 'Vidéo courte'],
  facebook: ['Photo', 'Carrousel', 'Vidéo courte', 'Vidéo long format'],
  tiktok: ['Vidéo courte'],
  youtube: ['Vidéo courte', 'Vidéo long format', 'Séance YouTube', 'Live'],
};

// Limites de légende par réseau (caractères, call-to-action et tags compris)
export const NETWORK_CAPTION_MAX = {
  instagram: 2200,
  facebook: 2200,
  tiktok: 2200,
  youtube: 5000,
};

// Décalage par défaut de l'heure de publication, par rapport à la publication Instagram (minutes)
export const NETWORK_TIME_SHIFT_MIN = {
  instagram: 0,
  facebook: 0,
  tiktok: 60,
  youtube: 0,
};

// Réseaux (hors Instagram) qui doivent recevoir une déclinaison pour ce format
export function targetNetworksFor(format) {
  return NETWORKS.filter(
    (n) => n !== PRIMARY_NETWORK && NETWORK_FORMATS[n].includes(format)
  );
}

// « 18:00:00 » + 60 min -> « 19:00 ». L'heure reste dans la même journée (plafond 23:59).
export function shiftTime(hhmm, minutes = 0) {
  const [h, m] = String(hhmm || '18:00').slice(0, 5).split(':').map(Number);
  const base = (Number.isFinite(h) ? h : 18) * 60 + (Number.isFinite(m) ? m : 0);
  const total = Math.min(23 * 60 + 59, Math.max(0, base + (minutes || 0)));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

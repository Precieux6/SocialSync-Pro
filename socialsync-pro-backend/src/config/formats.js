// socialsync-pro-backend/src/config/formats.js
// Source unique des formats : planificateur, calendrier, rappels, routes.
// Aucun modèle par défaut : chaque équipe définit son propre modèle hebdomadaire.

export const FORMATS = [
  'Photo',
  'Carrousel',
  'Vidéo courte',
  'Vidéo long format',
  'Séance YouTube',
  'Story',
  'Question',
  'Live',
];

// Formats filmés : rappels de tournage, script, miniature
export const VIDEO_FORMATS = ['Vidéo courte', 'Vidéo long format', 'Séance YouTube', 'Live'];

// Rédaction lourde (un par lot) et légère (jusqu'à 10 par lot)
export const HEAVY_FORMATS = VIDEO_FORMATS;
export const LIGHT_FORMATS = ['Photo', 'Carrousel', 'Story', 'Question'];

// Scripts rédigés en plusieurs appels successifs.
// Chaque partie reste courte pour tenir dans le budget d'un appel (fonction Vercel de 60 s).
export const LONG_SCRIPT_PARTS = { 'Vidéo long format': 8, 'Séance YouTube': 6, Live: 8 };
export const PART_WORDS = { 'Vidéo long format': 600, 'Séance YouTube': 500, Live: 550 };

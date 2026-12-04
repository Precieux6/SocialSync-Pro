// socialsync-pro-backend/src/services/calendarBlocks.js
// Dates et plages du calendrier. Format AAAA-MM-JJ, lundi = jour 0.
import { loadTemplate } from './weeklyTemplate.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PARIS_TZ = 'Europe/Paris';
// Plateforme principale : le modèle hebdomadaire ne crée que des lignes de ce réseau
const MODEL_PLATFORM = 'instagram';
// Code Postgres d'une violation de contrainte unique (course entre deux créations)
const UNIQUE_VIOLATION = '23505';

export const isValidIsoDate = (s) =>
  DATE_RE.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

export const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export const dayIndexOf = (iso) => (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;
export const startOfWeek = (iso) => addDays(iso, -dayIndexOf(iso));
export const endOfWeek = (weekStart) => addDays(weekStart, 6);
export const isWeekStart = (iso) => isValidIsoDate(iso) && dayIndexOf(iso) === 0;
export const isWeekEnd = (iso) => isValidIsoDate(iso) && dayIndexOf(iso) === 6;

// Numéro de semaine ISO (1 à 53)
export function isoWeekNumber(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 864e5 + 1) / 7);
}
export const weekNumOf = isoWeekNumber;

export const parisToday = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: PARIS_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());

// Premier et dernier jour d'un mois (monthIndex indexé à partir de 0)
export function monthRange(year, monthIndex) {
  const from = new Date(Date.UTC(year, monthIndex, 1)).toISOString().slice(0, 10);
  const to = new Date(Date.UTC(year, monthIndex + 1, 0)).toISOString().slice(0, 10);
  return { from, to };
}

// Crée les publications manquantes d'une plage de dates, d'après le modèle de l'espace.
// Le modèle ne fournit que le format et l'heure : le sujet vient du thème de la semaine
// ou de la thématique du jour, jamais du modèle. Le brief reste vide à la création.
// Seules les lignes du réseau principal comptent pour savoir si un créneau est couvert.
export async function ensureRange(db, ownerId, from, to) {
  const { data: existing, error: eErr } = await db
    .from('editorial_posts')
    .select('post_date, format')
    .eq('owner_id', ownerId)
    .eq('is_adhoc', false)
    .eq('platform', MODEL_PLATFORM)
    .gte('post_date', from)
    .lte('post_date', to);
  if (eErr) throw new Error(eErr.message);

  // Nombre de lignes existantes par (date, format) sur le réseau principal
  const haveByDateFormat = new Map();
  for (const p of existing || []) {
    const key = `${p.post_date}|${p.format}`;
    haveByDateFormat.set(key, (haveByDateFormat.get(key) || 0) + 1);
  }

  const template = await loadTemplate(db, ownerId);
  const rowsToInsert = [];

  for (let date = from; date <= to; date = addDays(date, 1)) {
    const d = dayIndexOf(date);
    // Nombre de créneaux du modèle déjà traités pour ce (date, format) ce jour-là
    const seenInDay = new Map();

    for (const slot of template.days[d] || []) {
      const key = `${date}|${slot.format}`;
      const occurrence = (seenInDay.get(key) || 0) + 1;
      seenInDay.set(key, occurrence);

      // Le créneau n'est couvert que si une ligne existe déjà pour ce rang
      if (occurrence <= (haveByDateFormat.get(key) || 0)) continue;

      rowsToInsert.push({
        owner_id: ownerId,
        post_date: date,
        week_num: isoWeekNumber(date),
        day_index: d,
        format: slot.format,
        platform: MODEL_PLATFORM,
        publish_time: slot.publish_time,
        brief: '',
        status: 'brouillon',
        is_adhoc: false,
      });
    }
  }

  if (rowsToInsert.length === 0) return 0;

  const { error } = await db.from('editorial_posts').insert(rowsToInsert);
  if (error) {
    // Une autre exécution (cron ou interface) vient de créer une partie de ces lignes :
    // ce n'est pas une erreur, on ne réessaie pas ici.
    if (error.code === UNIQUE_VIOLATION) return 0;
    throw new Error(error.message);
  }
  return rowsToInsert.length;
}

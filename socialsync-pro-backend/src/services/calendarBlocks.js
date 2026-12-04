// socialsync-pro-backend/src/services/calendarBlocks.js
// Dates et plages du calendrier. Format AAAA-MM-JJ, lundi = jour 0.
import { loadTemplate } from './weeklyTemplate.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PARIS_TZ = 'Europe/Paris';
const PLATFORMS = ['instagram', 'facebook', 'youtube', 'tiktok'];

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

const normalizePlatform = (p) => {
  const clean = String(p || 'instagram').toLowerCase().trim();
  return PLATFORMS.includes(clean) ? clean : 'instagram';
};

// Crée les publications manquantes d'une plage de dates, d'après le modèle de l'espace.
// Respecte strictement la contrainte unique (owner_id, post_date, format, platform).
export async function ensureRange(db, ownerId, from, to) {
  const { data: existing, error: eErr } = await db
    .from('editorial_posts')
    .select('post_date, format, platform')
    .eq('owner_id', ownerId)
    .gte('post_date', from)
    .lte('post_date', to);
  if (eErr) throw new Error(eErr.message);

  const existingKeys = new Set(
    (existing || []).map((p) => `${p.post_date}|${p.format}|${normalizePlatform(p.platform)}`)
  );

  const template = await loadTemplate(db, ownerId);
  const rowsToInsert = [];
  const queuedKeys = new Set();

  for (let date = from; date <= to; date = addDays(date, 1)) {
    const d = dayIndexOf(date);
    const daySlots = template.days[d] || [];

    for (const slot of daySlots) {
      for (const platform of PLATFORMS) {
        const key = `${date}|${slot.format}|${platform}`;
        if (existingKeys.has(key) || queuedKeys.has(key)) continue;

        queuedKeys.add(key);
        rowsToInsert.push({
          owner_id: ownerId,
          post_date: date,
          week_num: isoWeekNumber(date),
          day_index: d,
          format: slot.format,
          platform,
          publish_time: slot.publish_time,
          brief: slot.brief || '',
          status: 'brouillon',
          is_adhoc: false,
        });
      }
    }
  }

  if (rowsToInsert.length === 0) return 0;

  const { error } = await db
    .from('editorial_posts')
    .upsert(rowsToInsert, {
      onConflict: 'owner_id,post_date,format,platform',
      ignoreDuplicates: true,
    });

  if (error) throw new Error(error.message);
  return rowsToInsert.length;
}

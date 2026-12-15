// socialsync-pro-backend/src/services/calendarBlocks.js
// Dates et plages du calendrier. Format AAAA-MM-JJ, lundi = jour 0.
import { loadTemplate } from './weeklyTemplate.js';
import {
  PRIMARY_NETWORK,
  NETWORK_TIME_SHIFT_MIN,
  shiftTime,
  targetNetworksFor,
} from '../config/platforms.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PARIS_TZ = 'Europe/Paris';
const UNIQUE_VIOLATION = '23505';
const INSERT_CHUNK = 200;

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

async function insertRows(db, rows) {
  if (!rows.length) return 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const { error } = await db.from('editorial_posts').insert(rows.slice(i, i + INSERT_CHUNK));
    if (error) {
      // Une autre exécution vient de créer ces lignes : ce n'est pas une erreur
      if (error.code === UNIQUE_VIOLATION) continue;
      throw new Error(error.message);
    }
  }
  return rows.length;
}

// Crée les publications Instagram manquantes d'après le modèle hebdomadaire.
async function ensurePrimaries(db, ownerId, from, to) {
  const { data: existing, error: eErr } = await db
    .from('editorial_posts')
    .select('post_date, format')
    .eq('owner_id', ownerId)
    .eq('is_adhoc', false)
    .eq('platform', PRIMARY_NETWORK)
    .gte('post_date', from)
    .lte('post_date', to);
  if (eErr) throw new Error(eErr.message);

  const haveByDateFormat = new Map();
  for (const p of existing || []) {
    const key = `${p.post_date}|${p.format}`;
    haveByDateFormat.set(key, (haveByDateFormat.get(key) || 0) + 1);
  }

  const template = await loadTemplate(db, ownerId);
  const rowsToInsert = [];

  for (let date = from; date <= to; date = addDays(date, 1)) {
    const d = dayIndexOf(date);
    const seenInDay = new Map();

    for (const slot of template.days[d] || []) {
      const key = `${date}|${slot.format}`;
      const occurrence = (seenInDay.get(key) || 0) + 1;
      seenInDay.set(key, occurrence);

      if (occurrence <= (haveByDateFormat.get(key) || 0)) continue;

      rowsToInsert.push({
        owner_id: ownerId,
        post_date: date,
        week_num: isoWeekNumber(date),
        day_index: d,
        format: slot.format,
        platform: PRIMARY_NETWORK,
        publish_time: slot.publish_time,
        brief: '',
        status: 'brouillon',
        is_adhoc: false,
      });
    }
  }

  return insertRows(db, rowsToInsert);
}

// Crée, pour chaque publication Instagram, sa déclinaison sur chaque autre réseau compatible.
// Comptage par (date, réseau, format) : une déclinaison déjà présente (automatique ou manuelle)
// n'est jamais doublée.
async function ensureDeclinations(db, ownerId, from, to) {
  const { data: sources, error: sErr } = await db
    .from('editorial_posts')
    .select('id, post_date, format, publish_time')
    .eq('owner_id', ownerId)
    .eq('is_adhoc', false)
    .eq('platform', PRIMARY_NETWORK)
    .gte('post_date', from)
    .lte('post_date', to)
    .order('publish_time', { ascending: true });
  if (sErr) throw new Error(`lecture des publications source : ${sErr.message}`);
  if (!sources?.length) return 0;

  const { data: existing, error: eErr } = await db
    .from('editorial_posts')
    .select('post_date, format, platform')
    .eq('owner_id', ownerId)
    .eq('is_adhoc', false)
    .neq('platform', PRIMARY_NETWORK)
    .gte('post_date', from)
    .lte('post_date', to);
  if (eErr) throw new Error(`lecture des déclinaisons : ${eErr.message}`);

  const have = new Map();
  for (const r of existing || []) {
    const key = `${r.post_date}|${r.platform}|${r.format}`;
    have.set(key, (have.get(key) || 0) + 1);
  }

  // Publications source groupées par (date, format), dans l'ordre horaire
  const groups = new Map();
  for (const s of sources) {
    const key = `${s.post_date}|${s.format}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }

  const rows = [];
  for (const list of groups.values()) {
    const { post_date: date, format } = list[0];
    for (const net of targetNetworksFor(format)) {
      const already = have.get(`${date}|${net}|${format}`) || 0;
      for (let k = already; k < list.length; k++) {
        const src = list[k];
        rows.push({
          owner_id: ownerId,
          post_date: date,
          week_num: isoWeekNumber(date),
          day_index: dayIndexOf(date),
          format,
          platform: net,
          publish_time: shiftTime(src.publish_time, NETWORK_TIME_SHIFT_MIN[net]),
          brief: '',
          status: 'brouillon',
          is_adhoc: false,
          source_post_id: src.id,
        });
      }
    }
  }

  return insertRows(db, rows);
}

// Crée les publications manquantes de la plage (Instagram d'abord, puis les déclinaisons).
// Retourne le nombre de lignes créées.
export async function ensureRange(db, ownerId, from, to) {
  const primaries = await ensurePrimaries(db, ownerId, from, to);
  const declined = await ensureDeclinations(db, ownerId, from, to);
  return primaries + declined;
}

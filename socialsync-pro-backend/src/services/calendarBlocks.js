// socialsync-pro-backend/src/services/calendarBlocks.js
// Dates du calendrier et réconciliation avec le modèle hebdomadaire.
// Le modèle fait foi pour le réseau principal ; chaque publication principale reçoit
// ses déclinaisons sur les autres réseaux. Une ligne déjà travaillée n'est jamais supprimée.
import { loadTemplate } from './weeklyTemplate.js';
import {
  NETWORK_TIME_SHIFT_MIN,
  PRIMARY_NETWORK,
  declinationTargets,
  shiftTime,
  targetFormatFor,
} from '../config/platforms.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PARIS_TZ = 'Europe/Paris';
const UNIQUE_VIOLATION = '23505';
const CHUNK = 200;
const FUTURE_DAYS = 90;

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

// Une ligne peut être retirée par le modèle seulement si personne n'a encore travaillé dessus
export const isRemovable = (r) =>
  r.status === 'brouillon'
  && !r.is_adhoc
  && !r.reviewed_at
  && !r.manual_edited_at
  && !r.video_url
  && !(Array.isArray(r.media_urls) && r.media_urls.length > 0);

const SELECT_COLUMNS =
  'id, post_date, format, platform, publish_time, source_post_id, status, is_adhoc, reviewed_at, manual_edited_at, video_url, media_urls, caption, ai_generated_at';

async function selectRange(db, ownerId, from, to, onlyPrimary) {
  let q = db
    .from('editorial_posts')
    .select(SELECT_COLUMNS)
    .eq('owner_id', ownerId)
    .eq('is_adhoc', false)
    .gte('post_date', from)
    .lte('post_date', to);
  q = onlyPrimary ? q.eq('platform', PRIMARY_NETWORK) : q.neq('platform', PRIMARY_NETWORK);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data || [];
}

async function insertRows(db, rows) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { error } = await db.from('editorial_posts').insert(rows.slice(i, i + CHUNK));
    if (error && error.code !== UNIQUE_VIOLATION) throw new Error(`création : ${error.message}`);
  }
  return rows.length;
}

async function deleteRows(db, ownerId, ids) {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { error } = await db
      .from('editorial_posts')
      .delete()
      .eq('owner_id', ownerId)
      .in('id', ids.slice(i, i + CHUNK));
    if (error) throw new Error(`suppression : ${error.message}`);
  }
  return ids.length;
}

// Détache les déclinaisons conservées (travaillées) des publications supprimées : elles deviennent autonomes
async function detachFrom(db, ownerId, ids) {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { error } = await db
      .from('editorial_posts')
      .update({ source_post_id: null })
      .eq('owner_id', ownerId)
      .in('source_post_id', ids.slice(i, i + CHUNK));
    if (error) throw new Error(`détachement : ${error.message}`);
  }
}

// Créneaux du modèle pour une date : format -> liste des heures, dans l'ordre
function templateSlots(template, date) {
  const map = new Map();
  for (const slot of template.days[dayIndexOf(date)] || []) {
    if (!map.has(slot.format)) map.set(slot.format, []);
    map.get(slot.format).push(slot.publish_time);
  }
  return map;
}

// Décide quelles publications principales libres retirer, et quelles heures réaligner
function planPrimaries(template, primaries) {
  const groups = new Map();
  for (const p of primaries) {
    const key = `${p.post_date}|${p.format}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }

  const deleteIds = [];
  const timeFixes = [];
  for (const [key, rows] of groups) {
    const [date, format] = key.split('|');
    const times = templateSlots(template, date).get(format) || [];
    const locked = rows.filter((r) => !isRemovable(r));
    const free = rows
      .filter(isRemovable)
      .sort((a, b) => String(a.publish_time).localeCompare(String(b.publish_time)));

    const keep = Math.max(0, times.length - locked.length);
    free.slice(keep).forEach((r) => deleteIds.push(r.id));
    free.slice(0, keep).forEach((r, i) => {
      const wanted = times[locked.length + i];
      if (wanted && String(r.publish_time || '').slice(0, 5) !== wanted) {
        timeFixes.push({ id: r.id, publish_time: wanted });
      }
    });
  }
  return { deleteIds, timeFixes };
}

// Crée les publications principales manquantes
async function insertPrimaries(db, ownerId, template, survivors, from, to) {
  const have = new Map();
  for (const p of survivors) {
    const k = `${p.post_date}|${p.format}`;
    have.set(k, (have.get(k) || 0) + 1);
  }

  const rows = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const d = dayIndexOf(date);
    const seen = new Map();
    for (const slot of template.days[d] || []) {
      const k = `${date}|${slot.format}`;
      const occ = (seen.get(k) || 0) + 1;
      seen.set(k, occ);
      if (occ <= (have.get(k) || 0)) continue;
      rows.push({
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
  return insertRows(db, rows);
}

// Crée la déclinaison de chaque publication principale sur chaque autre réseau compatible.
// Une publication déjà déclinée (par source) ou une déclinaison manuelle du même format ne sont jamais doublées.
async function ensureDeclinations(db, ownerId, from, to) {
  const primaries = await selectRange(db, ownerId, from, to, true);
  const mirrors = await selectRange(db, ownerId, from, to, false);

  const bySource = new Set();
  const manual = new Map();
  for (const m of mirrors) {
    if (m.source_post_id) {
      bySource.add(`${m.source_post_id}|${m.platform}`);
    } else {
      const k = `${m.post_date}|${m.platform}|${m.format}`;
      manual.set(k, (manual.get(k) || 0) + 1);
    }
  }

  const rows = [];
  for (const s of primaries) {
    for (const [net, fmt] of declinationTargets(s.format)) {
      if (bySource.has(`${s.id}|${net}`)) continue;

      const mk = `${s.post_date}|${net}|${fmt}`;
      if ((manual.get(mk) || 0) > 0) {
        manual.set(mk, manual.get(mk) - 1);
        continue;
      }

      rows.push({
        owner_id: ownerId,
        post_date: s.post_date,
        week_num: isoWeekNumber(s.post_date),
        day_index: dayIndexOf(s.post_date),
        format: fmt,
        platform: net,
        publish_time: shiftTime(s.publish_time, NETWORK_TIME_SHIFT_MIN[net]),
        brief: '',
        status: 'brouillon',
        is_adhoc: false,
        source_post_id: s.id,
      });
      bySource.add(`${s.id}|${net}`);
    }
  }
  return insertRows(db, rows);
}

/**
 * Réconcilie la plage avec le modèle hebdomadaire :
 * 1. retire les publications principales libres qui ne sont plus dans le modèle ;
 * 2. retire les déclinaises libres dont la source a disparu ou dont le format ne correspond plus ;
 * 3. réaligne les heures des publications libres ;
 * 4. crée les publications principales manquantes puis leurs déclinaisons.
 * Retourne { added, removed }.
 */
export async function ensureRange(db, ownerId, from, to) {
  const template = await loadTemplate(db, ownerId);
  const primaries = await selectRange(db, ownerId, from, to, true);
  const mirrors = await selectRange(db, ownerId, from, to, false);

  const { deleteIds: primaryDeletes, timeFixes } = planPrimaries(template, primaries);
  const dropped = new Set(primaryDeletes);
  const survivors = primaries.filter((p) => !dropped.has(p.id));
  const survivorById = new Map(survivors.map((p) => [p.id, p]));

  // Seules les déclinaisons issues d'une source sont concernées : les déclinaisons manuelles sont conservées
  const mirrorDeletes = mirrors
    .filter((m) => {
      if (!m.source_post_id || !isRemovable(m)) return false;
      const src = survivorById.get(m.source_post_id);
      return !src || targetFormatFor(src.format, m.platform) !== m.format;
    })
    .map((m) => m.id);

  await deleteRows(db, ownerId, mirrorDeletes);
  if (primaryDeletes.length) {
    await detachFrom(db, ownerId, primaryDeletes);
    await deleteRows(db, ownerId, primaryDeletes);
  }

  for (const t of timeFixes) {
    const { error } = await db
      .from('editorial_posts')
      .update({ publish_time: t.publish_time })
      .eq('id', t.id)
      .eq('owner_id', ownerId);
    if (error) throw new Error(`heure : ${error.message}`);
  }

  const added = await insertPrimaries(db, ownerId, template, survivors, from, to);
  const declined = await ensureDeclinations(db, ownerId, from, to);

  return {
    added: added + declined,
    removed: mirrorDeletes.length + primaryDeletes.length,
  };
}

// Réconciliation de l'horizon à venir, à partir d'aujourd'hui (le passé n'est pas touché)
export function reconcileFuture(db, ownerId, today = parisToday()) {
  return ensureRange(db, ownerId, today, addDays(today, FUTURE_DAYS));
}

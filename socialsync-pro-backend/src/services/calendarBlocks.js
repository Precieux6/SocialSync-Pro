// socialsync-pro-backend/src/services/calendarBlocks.js
// Calendrier : dates, et réconciliation avec le modèle hebdomadaire propre à chaque équipe.
// Une publication est identifiée par (propriétaire, date, réseau, format, slot_index).
// slot_index numérote les publications d'un même format, sur un même réseau, un même jour.
// Les shorts (is_short) ne font jamais partie du modèle : ils sont exclus de toutes les réconciliations.
// Une équipe sans modèle enregistré n'a aucune réconciliation : rien n'est créé ni supprimé.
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
const SELECT_COLUMNS =
  'id, owner_id, post_date, format, platform, publish_time, slot_index, source_post_id, status, is_adhoc, is_short, reviewed_at, manual_edited_at, video_url, media_urls, caption, ai_generated_at';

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

// Premier jour modifiable d'une plage : aujourd'hui si la plage a commencé, sinon son premier jour.
// Les jours écoulés ne sont jamais réécrits. Le jour même reste modifiable tant que sa publication n'est pas partie.
export const activeFrom = (weekStart) => (weekStart > parisToday() ? weekStart : parisToday());

// Premier et dernier jour d'un mois (monthIndex indexé à partir de 0)
export function monthRange(year, monthIndex) {
  const from = new Date(Date.UTC(year, monthIndex, 1)).toISOString().slice(0, 10);
  const to = new Date(Date.UTC(year, monthIndex + 1, 0)).toISOString().slice(0, 10);
  return { from, to };
}

const hhmm = (t) => String(t || '').slice(0, 5);

// Une ligne peut être modifiée ou retirée par le modèle seulement si personne n'y a travaillé
export const isRemovable = (r) =>
  r.status === 'brouillon'
  && !r.is_adhoc
  && !r.is_short
  && !r.reviewed_at
  && !r.manual_edited_at
  && !r.video_url
  && !(Array.isArray(r.media_urls) && r.media_urls.length > 0);

async function selectRange(db, ownerId, from, to, onlyPrimary) {
  let q = db
    .from('editorial_posts')
    .select(SELECT_COLUMNS)
    .eq('owner_id', ownerId)
    .eq('is_adhoc', false)
    .eq('is_short', false)
    .gte('post_date', from)
    .lte('post_date', to);
  q = onlyPrimary ? q.eq('platform', PRIMARY_NETWORK) : q.neq('platform', PRIMARY_NETWORK);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data || [];
}

// Insère par tranches. En cas de collision sur une tranche, on insère ligne par ligne :
// une seule collision ne fait plus disparaître les autres lignes.
async function insertRows(db, rows) {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const { data, error } = await db.from('editorial_posts').insert(chunk).select('id');
    if (!error) {
      inserted += data?.length ?? chunk.length;
      continue;
    }
    if (error.code !== UNIQUE_VIOLATION) throw new Error(`création : ${error.message}`);

    for (const row of chunk) {
      const { data: one, error: e1 } = await db.from('editorial_posts').insert(row).select('id');
      if (e1) {
        if (e1.code === UNIQUE_VIOLATION) {
          console.warn('calendrier : créneau déjà occupé, ligne ignorée', row.platform, row.post_date, row.format);
          continue;
        }
        throw new Error(`création : ${e1.message}`);
      }
      inserted += one?.length ?? 1;
    }
  }
  return inserted;
}

async function deleteRows(db, ownerId, ids) {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { error } = await db
      .from('editorial_posts')
      .delete()
      .eq('owner_id', ownerId)
      .eq('is_short', false)
      .in('id', ids.slice(i, i + CHUNK));
    if (error) throw new Error(`suppression : ${error.message}`);
  }
  return ids.length;
}

async function clearSources(db, ownerId, ids) {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { error } = await db
      .from('editorial_posts')
      .update({ source_post_id: null })
      .eq('owner_id', ownerId)
      .eq('is_short', false)
      .in('id', ids.slice(i, i + CHUNK));
    if (error) throw new Error(`détachement : ${error.message}`);
  }
}

// Avant de supprimer des publications principales : les déclinaisons libres sont retirées,
// les déclinaisons travaillées deviennent autonomes (elles ne sont jamais perdues).
// Les shorts ne sont jamais concernés, même s'ils pointent vers la vidéo longue supprimée.
async function releaseMirrors(db, ownerId, sourceIds) {
  for (let i = 0; i < sourceIds.length; i += CHUNK) {
    const { data, error } = await db
      .from('editorial_posts')
      .select(SELECT_COLUMNS)
      .eq('owner_id', ownerId)
      .eq('is_short', false)
      .in('source_post_id', sourceIds.slice(i, i + CHUNK));
    if (error) throw new Error(`lecture des déclinaisons : ${error.message}`);

    const rows = data || [];
    await deleteRows(db, ownerId, rows.filter(isRemovable).map((r) => r.id));
    await clearSources(db, ownerId, rows.filter((r) => !isRemovable(r)).map((r) => r.id));
  }
}

// Créneaux attendus pour une date et un format : { slot, time }
function desiredSlots(template, date, format) {
  const day = template.days[dayIndexOf(date)] || [];
  return day
    .filter((s) => s.format === format)
    .map((s, i) => ({ slot: i, time: hhmm(s.publish_time) }));
}

// Compare les lignes existantes (un format, un jour) au modèle.
// Une ligne libre n'est gardée que si son créneau et son heure correspondent ; les autres sont retirées.
// Les lignes travaillées restent en place et occupent leur créneau.
function planDay(template, date, format, rows) {
  const desired = desiredSlots(template, date, format);
  const locked = rows.filter((r) => !isRemovable(r));
  const free = rows.filter(isRemovable);
  const lockedSlots = new Set(locked.map((r) => r.slot_index));
  const matched = new Set();
  const deleteIds = [];

  for (const row of free) {
    const hit = desired.find((d) =>
      d.slot === row.slot_index
      && d.time === hhmm(row.publish_time)
      && !lockedSlots.has(d.slot)
      && !matched.has(d.slot));
    if (hit) matched.add(hit.slot);
    else deleteIds.push(row.id);
  }

  const inserts = desired.filter((d) => !lockedSlots.has(d.slot) && !matched.has(d.slot));
  return { deleteIds, inserts };
}

function primaryRow(ownerId, date, format, slot, time) {
  return {
    owner_id: ownerId,
    post_date: date,
    week_num: isoWeekNumber(date),
    day_index: dayIndexOf(date),
    format,
    platform: PRIMARY_NETWORK,
    slot_index: slot,
    publish_time: time,
    brief: '',
    status: 'brouillon',
    is_adhoc: false,
    is_short: false,
  };
}

// Aligne les publications principales de la plage sur le modèle
async function reconcilePrimaries(db, ownerId, template, from, to) {
  const rows = await selectRange(db, ownerId, from, to, true);
  const groups = new Map();
  const keyOf = (date, format) => `${date}|${format}`;

  for (const r of rows) {
    const k = keyOf(r.post_date, r.format);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  // Formats attendus par le modèle, même sans ligne existante
  for (let date = from; date <= to; date = addDays(date, 1)) {
    for (const s of template.days[dayIndexOf(date)] || []) {
      const k = keyOf(date, s.format);
      if (!groups.has(k)) groups.set(k, []);
    }
  }

  const deleteIds = [];
  const inserts = [];
  for (const [k, list] of groups) {
    const [date, format] = k.split('|');
    const plan = planDay(template, date, format, list);
    deleteIds.push(...plan.deleteIds);
    for (const ins of plan.inserts) {
      inserts.push(primaryRow(ownerId, date, format, ins.slot, ins.time));
    }
  }

  await releaseMirrors(db, ownerId, deleteIds);
  const removed = await deleteRows(db, ownerId, deleteIds);
  const added = await insertRows(db, inserts);
  return { added, removed };
}

// Retire les déclinaisons libres dont la source a disparu ou dont le format ne correspond plus,
// et aligne l'heure des déclinaisons libres sur celle de la source.
async function reconcileMirrors(db, ownerId, from, to) {
  const primaries = await selectRange(db, ownerId, from, to, true);
  const byId = new Map(primaries.map((p) => [p.id, p]));
  const mirrors = await selectRange(db, ownerId, from, to, false);

  const deleteIds = [];
  const timeFixes = [];
  for (const m of mirrors) {
    if (!m.source_post_id) continue;
    const src = byId.get(m.source_post_id);
    const stale = !src || targetFormatFor(src.format, m.platform) !== m.format;
    if (stale) {
      if (isRemovable(m)) deleteIds.push(m.id);
      continue;
    }
    if (isRemovable(m)) {
      const wanted = shiftTime(src.publish_time, NETWORK_TIME_SHIFT_MIN[m.platform]);
      if (hhmm(m.publish_time) !== wanted) timeFixes.push({ id: m.id, publish_time: wanted });
    }
  }

  await deleteRows(db, ownerId, deleteIds);
  for (const t of timeFixes) {
    const { error } = await db
      .from('editorial_posts')
      .update({ publish_time: t.publish_time })
      .eq('id', t.id)
      .eq('owner_id', ownerId)
      .eq('is_short', false);
    if (error) throw new Error(`heure : ${error.message}`);
  }
  return deleteIds.length;
}

// Crée la déclinaison de chaque publication principale sur chaque réseau compatible.
// Le créneau de la déclinaison est le premier libre pour ce réseau, ce jour et ce format :
// deux sources de même format ne se disputent donc jamais la même case.
async function ensureDeclinations(db, ownerId, from, to) {
  const primaries = (await selectRange(db, ownerId, from, to, true)).sort((a, b) => {
    if (a.post_date !== b.post_date) return a.post_date < b.post_date ? -1 : 1;
    return hhmm(a.publish_time).localeCompare(hhmm(b.publish_time));
  });
  const mirrors = await selectRange(db, ownerId, from, to, false);

  const bySource = new Set();
  const used = new Map();
  const slotKey = (date, net, fmt) => `${date}|${net}|${fmt}`;

  for (const m of mirrors) {
    if (m.source_post_id) bySource.add(`${m.source_post_id}|${m.platform}`);
    const k = slotKey(m.post_date, m.platform, m.format);
    if (!used.has(k)) used.set(k, new Set());
    used.get(k).add(m.slot_index);
  }

  const takeSlot = (date, net, fmt) => {
    const k = slotKey(date, net, fmt);
    if (!used.has(k)) used.set(k, new Set());
    const taken = used.get(k);
    let slot = 0;
    while (taken.has(slot)) slot += 1;
    taken.add(slot);
    return slot;
  };

  const rows = [];
  for (const s of primaries) {
    for (const [net, fmt] of declinationTargets(s.format)) {
      if (bySource.has(`${s.id}|${net}`)) continue;
      const slot = takeSlot(s.post_date, net, fmt);
      bySource.add(`${s.id}|${net}`);
      rows.push({
        owner_id: ownerId,
        post_date: s.post_date,
        week_num: isoWeekNumber(s.post_date),
        day_index: dayIndexOf(s.post_date),
        format: fmt,
        platform: net,
        slot_index: slot,
        publish_time: shiftTime(s.publish_time, NETWORK_TIME_SHIFT_MIN[net]),
        brief: '',
        status: 'brouillon',
        is_adhoc: false,
        is_short: false,
        source_post_id: s.id,
      });
    }
  }
  return insertRows(db, rows);
}

/**
 * Réconcilie la plage avec le modèle hebdomadaire de l'équipe.
 * Sans modèle enregistré : aucune opération. Sinon :
 * 1. aligne les publications principales (ajout, retrait des libres, heures) ;
 * 2. retire les déclinaisons devenues obsolètes ;
 * 3. crée les déclinaisons manquantes.
 * Retourne { added, removed }.
 */
export async function ensureRange(db, ownerId, from, to) {
  const template = await loadTemplate(db, ownerId);
  if (template.isDefault) return { added: 0, removed: 0 };

  const primary = await reconcilePrimaries(db, ownerId, template, from, to);
  const mirrorsRemoved = await reconcileMirrors(db, ownerId, from, to);
  const declined = await ensureDeclinations(db, ownerId, from, to);
  return {
    added: primary.added + declined,
    removed: primary.removed + mirrorsRemoved,
  };
}

// Réconciliation de l'horizon à venir, à partir d'aujourd'hui (le passé n'est pas touché)
export function reconcileFuture(db, ownerId, today = parisToday()) {
  return ensureRange(db, ownerId, today, addDays(today, FUTURE_DAYS));
}

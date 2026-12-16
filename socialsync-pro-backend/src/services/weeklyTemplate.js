// socialsync-pro-backend/src/services/weeklyTemplate.js
import { DEFAULT_TEMPLATE, FORMATS } from '../config/formats.js';
import { isoWeekNumber, startOfWeek } from './calendarBlocks.js';

export const DAY_LABELS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
const MAX_SLOTS_PER_DAY = 10;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// Le brief n'est pas une référence de contenu : le sujet vient du thème ou de la thématique du jour
const REFERENCE_KEYS = ['image_prompt', 'thumbnail_prompt', 'caption_example', 'script_example', 'note'];
// Plateforme principale : seules ces lignes sont gérées par le modèle hebdomadaire
const MODEL_PLATFORM = 'instagram';

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

const blankSlot = (format) => ({
  format,
  publish_time: '18:00',
  brief: '',
  image_prompt: '',
  thumbnail_prompt: '',
  caption_example: '',
  script_example: '',
  slides: [],
  note: '',
});

const fromRow = (row) => ({
  format: row.format,
  publish_time: String(row.publish_time || '18:00').slice(0, 5),
  brief: row.brief || '',
  image_prompt: row.image_prompt || '',
  thumbnail_prompt: row.thumbnail_prompt || '',
  caption_example: row.caption_example || '',
  script_example: row.script_example || '',
  slides: Array.isArray(row.slides) ? row.slides : [],
  note: row.note || '',
});

export function normalizeSlots(input) {
  if (!Array.isArray(input)) throw new Error('Créneaux : liste attendue.');
  if (input.length > MAX_SLOTS_PER_DAY) {
    throw new Error(`${MAX_SLOTS_PER_DAY} créneaux maximum par jour.`);
  }

  return input.map((raw) => {
    const format = String(raw?.format || '');
    if (!FORMATS.includes(format)) throw new Error(`Format invalide : ${format || '(vide)'}.`);

    const time = String(raw?.publish_time || '18:00').slice(0, 5);
    if (!TIME_RE.test(time)) throw new Error(`Heure invalide : ${time}.`);

    const slides = Array.isArray(raw?.slides)
      ? raw.slides.map((s) => str(s, 300)).filter(Boolean).slice(0, 8)
      : [];

    return {
      format,
      publish_time: time,
      brief: str(raw?.brief, 2000),
      image_prompt: str(raw?.image_prompt, 4000),
      thumbnail_prompt: str(raw?.thumbnail_prompt, 4000),
      caption_example: str(raw?.caption_example, 2200),
      script_example: str(raw?.script_example, 40000),
      slides,
      note: str(raw?.note, 500),
    };
  });
}

export async function loadTemplate(db, ownerId) {
  const [stateRes, slotsRes] = await Promise.all([
    db.from('weekly_template_state').select('owner_id').eq('owner_id', ownerId).maybeSingle(),
    db.from('weekly_template_slots').select('*').eq('owner_id', ownerId)
      .order('day_index', { ascending: true })
      .order('position', { ascending: true }),
  ]);
  if (stateRes.error) throw new Error(stateRes.error.message);
  if (slotsRes.error) throw new Error(slotsRes.error.message);

  if (!stateRes.data) {
    return {
      isDefault: true,
      days: DEFAULT_TEMPLATE.map((formats) => formats.map(blankSlot)),
    };
  }

  const days = Array.from({ length: 7 }, () => []);
  for (const row of slotsRes.data || []) days[row.day_index].push(fromRow(row));
  return { isDefault: false, days };
}

async function replaceDay(db, ownerId, day, slots) {
  const { error } = await db.rpc('replace_template_day', {
    p_owner: ownerId,
    p_day: day,
    p_slots: slots,
  });
  if (error) throw new Error(`enregistrement du jour ${day} : ${error.message}`);
}

async function ensureTemplateState(db, ownerId) {
  const { error } = await db
    .from('weekly_template_state')
    .upsert({ owner_id: ownerId }, { onConflict: 'owner_id' });
  if (error) throw new Error(`initialisation du modèle : ${error.message}`);
}

export async function saveTemplateDays(db, ownerId, days, slots) {
  const current = await loadTemplate(db, ownerId);
  if (current.isDefault) {
    for (let d = 0; d < 7; d++) await replaceDay(db, ownerId, d, current.days[d]);
  }
  for (const d of days) await replaceDay(db, ownerId, d, slots);
  await ensureTemplateState(db, ownerId);
}

export function referencesOf(slot) {
  if (!slot) return null;
  const out = {};
  for (const key of REFERENCE_KEYS) if (slot[key]) out[key] = slot[key];
  if (slot.slides?.length) out.slides = slot.slides;
  return Object.keys(out).length ? out : null;
}

export function referencesFor(template, dayIndex, format, occurrence = 0) {
  const matches = (template.days[dayIndex] || []).filter((s) => s.format === format);
  return referencesOf(matches[occurrence] || matches[0] || null);
}

// Ligne protégée : elle occupe son créneau et n'est jamais supprimée par le modèle.
// Est protégée toute ligne publiée, programmée, en cours, modifiée à la main,
// validée, ou qui contient déjà une légende rédigée.
const isProtected = (row) =>
  row.status === 'publie'
  || row.status === 'programme'
  || row.status === 'en_cours'
  || Boolean(row.manual_edited_at)
  || Boolean(row.reviewed_at)
  || Boolean(String(row.caption || '').trim());

// Le modèle ne décide que de l'heure et du nombre de créneaux, jamais du contenu ni du sujet.
function planDay(ownerId, list, wanted, date, day) {
  const removeIds = [];
  const syncUpdates = [];
  const inserts = [];

  const wantedByFormat = new Map();
  for (const slot of wanted) {
    if (!wantedByFormat.has(slot.format)) wantedByFormat.set(slot.format, []);
    wantedByFormat.get(slot.format).push(slot);
  }

  const allFormats = new Set([...list.map((r) => r.format), ...wantedByFormat.keys()]);

  for (const format of allFormats) {
    if (!FORMATS.includes(format)) continue;

    const want = wantedByFormat.get(format) || [];
    const existing = list.filter((r) => r.format === format);

    if (want.length === 0) {
      for (const row of existing) {
        if (!isProtected(row)) removeIds.push(row.id);
      }
      continue;
    }

    const locked = existing.filter(isProtected);
    const editable = existing.filter((r) => !isProtected(r));
    const slotsLeft = Math.max(0, want.length - locked.length);

    editable.forEach((row, i) => {
      if (i < slotsLeft) {
        const slot = want[locked.length + i];
        const curTime = String(row.publish_time || '').slice(0, 5);
        if (curTime !== slot.publish_time) {
          syncUpdates.push({ id: row.id, patch: { publish_time: slot.publish_time } });
        }
      } else {
        removeIds.push(row.id);
      }
    });

    const covered = locked.length + Math.min(editable.length, slotsLeft);
    for (let i = covered; i < want.length; i++) {
      inserts.push({
        owner_id: ownerId,
        post_date: date,
        week_num: list[0]?.week_num ?? isoWeekNumber(date),
        day_index: day,
        format,
        platform: MODEL_PLATFORM,
        publish_time: want[i].publish_time,
        brief: '',
        status: 'brouillon',
        is_adhoc: false,
        is_short: false,
      });
    }
  }

  return { removeIds, syncUpdates, inserts };
}

// Réconciliation de l'horizon à partir de la semaine courante. Les shorts sont exclus de la requête :
// un short ne peut ni occuper un créneau du modèle, ni être supprimé par la réconciliation.
export async function syncFutureFromTemplate(db, ownerId, days, todayIso) {
  const template = await loadTemplate(db, ownerId);
  const report = { added: 0, removed: 0, updated: 0 };
  const fromDate = startOfWeek(todayIso);

  for (const day of days) {
    const { data: rows, error } = await db
      .from('editorial_posts')
      .select('id, post_date, format, platform, week_num, publish_time, status, caption, reviewed_at, manual_edited_at, created_at')
      .eq('owner_id', ownerId)
      .eq('day_index', day)
      .eq('is_adhoc', false)
      .eq('is_short', false)
      .eq('platform', MODEL_PLATFORM)
      .gte('post_date', fromDate)
      .order('post_date', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw new Error(error.message);

    const byDate = new Map();
    for (const row of rows || []) {
      if (!byDate.has(row.post_date)) byDate.set(row.post_date, []);
      byDate.get(row.post_date).push(row);
    }

    for (const [date, list] of byDate) {
      const { removeIds, syncUpdates, inserts } = planDay(ownerId, list, template.days[day], date, day);

      if (removeIds.length) {
        const { error: dErr } = await db
          .from('editorial_posts')
          .delete()
          .in('id', removeIds)
          .eq('owner_id', ownerId)
          .eq('is_short', false);
        if (dErr) throw new Error(dErr.message);
        report.removed += removeIds.length;
      }

      for (const u of syncUpdates) {
        const { error: uErr } = await db
          .from('editorial_posts')
          .update(u.patch)
          .eq('id', u.id)
          .eq('owner_id', ownerId)
          .eq('is_short', false);
        if (uErr) throw new Error(uErr.message);
        report.updated += 1;
      }

      if (inserts.length) {
        const { error: iErr } = await db.from('editorial_posts').insert(inserts);
        if (iErr) throw new Error(iErr.message);
        report.added += inserts.length;
      }
    }
  }
  return report;
}

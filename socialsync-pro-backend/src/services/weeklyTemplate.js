// socialsync-pro-backend/src/services/weeklyTemplate.js
import { DEFAULT_TEMPLATE, FORMATS } from '../config/formats.js';
import { isoWeekNumber, startOfWeek } from './calendarBlocks.js';

export const DAY_LABELS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
const MAX_SLOTS_PER_DAY = 10;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const REFERENCE_KEYS = ['brief', 'image_prompt', 'thumbnail_prompt', 'caption_example', 'script_example', 'note'];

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

const isLockedStatus = (status) =>
  status === 'publie' || status === 'programme' || status === 'en_cours';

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
    if (Array.isArray(FORMATS) && FORMATS.length && !FORMATS.includes(format)) continue;

    const want = wantedByFormat.get(format) || [];
    const existing = list.filter((r) => r.format === format);

    if (want.length === 0) {
      for (const row of existing) {
        if (!isLockedStatus(row.status)) {
          removeIds.push(row.id);
        }
      }
      continue;
    }

    const locked = existing.filter((r) => isLockedStatus(r.status));
    const editable = existing.filter((r) => !isLockedStatus(r.status));
    const slotsLeft = Math.max(0, want.length - locked.length);

    editable.forEach((row, i) => {
      if (i < slotsLeft) {
        const slot = want[locked.length + i];
        const nextTime = slot.publish_time;
        const nextBrief = slot.brief || '';
        const curTime = String(row.publish_time || '').slice(0, 5);
        const curBrief = row.brief || '';

        if (curTime !== nextTime || (!row.manual_edited_at && curBrief !== nextBrief)) {
          const patch = { publish_time: nextTime };
          if (!row.manual_edited_at) patch.brief = nextBrief;
          syncUpdates.push({ id: row.id, patch });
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
        platform: 'instagram',
        publish_time: want[i].publish_time,
        brief: want[i].brief || '',
        status: 'brouillon',
        is_adhoc: false,
      });
    }
  }

  return { removeIds, syncUpdates, inserts };
}

export async function syncFutureFromTemplate(db, ownerId, days, todayIso) {
  const template = await loadTemplate(db, ownerId);
  const report = { added: 0, removed: 0, updated: 0 };
  const fromDate = startOfWeek(todayIso);

  for (const day of days) {
    const { data: rows, error } = await db
      .from('editorial_posts')
      .select('id, post_date, format, platform, week_num, publish_time, brief, status, manual_edited_at, created_at')
      .eq('owner_id', ownerId)
      .eq('day_index', day)
      .eq('is_adhoc', false)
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
          .eq('owner_id', ownerId);
        if (dErr) throw new Error(dErr.message);
        report.removed += removeIds.length;
      }

      for (const u of syncUpdates) {
        const { error: uErr } = await db
          .from('editorial_posts')
          .update(u.patch)
          .eq('id', u.id)
          .eq('owner_id', ownerId);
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
```[cite: 5, 7, 12, 14, 15]

---

### 2. Suppression de la création de doublons multi-réseaux dans `contentPlanner.js`

Dans `socialsync-pro-backend/src/services/contentPlanner.js`, retire l'appel `await syncSiblingPlatforms(...)` dans `planJob` (et la fonction `syncSiblingPlatforms`) afin que la génération IA remplisse uniquement le créneau planifié dans le calendrier éditorial sans créer de lignes parallèles pour d'autres plateformes[cite: 3, 13, 14].

---

### 3. Nettoyage immédiat des doublons existants dans Supabase (SQL Editor)

Exécute cette requête dans l'éditeur SQL de Supabase pour supprimer les doublons non publiés / non programmés / non en cours, de sorte que le calendrier n'affiche plus qu'une ligne par créneau du modèle :

```sql
with ranked as (
  select
    id,
    row_number() over (
      partition by owner_id, post_date, format
      order by
        case when status in ('publie', 'programme', 'en_cours') then 0 else 1 end,
        case when platform = 'instagram' then 0 else 1 end,
        created_at asc nulls last,
        id asc
    ) as rn,
    status
  from editorial_posts
  where coalesce(is_adhoc, false) = false
)
delete from editorial_posts
where id in (
  select id from ranked
  where rn > 1
    and status not in ('publie', 'programme', 'en_cours')
);

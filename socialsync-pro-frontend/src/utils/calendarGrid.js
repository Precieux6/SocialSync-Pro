// socialsync-pro-frontend/src/utils/calendarGrid.js
// Dates et grilles du calendrier. Format AAAA-MM-JJ, lundi = jour 0.

export const MONTH_NAMES = [
  'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
  'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre',
];

export const DAY_LABELS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];

const toIso = (ms) => new Date(ms).toISOString().slice(0, 10);

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return toIso(d.getTime());
}

export function dayIndexOf(iso) {
  return (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export function startOfWeek(iso) {
  return addDays(iso, -dayIndexOf(iso));
}

// Numéro de semaine ISO (1 à 53)
export function isoWeekNumber(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 864e5 + 1) / 7);
}

// Date du jour à Paris
export function todayIso() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

export function shortDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

export function dayMonth(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

function makeWeek(weekStart, monthIndex) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(weekStart, i);
    const dt = new Date(`${date}T00:00:00Z`);
    return {
      date,
      label: DAY_LABELS[i],
      day: dt.getUTCDate(),
      inMonth: monthIndex === null || dt.getUTCMonth() === monthIndex,
    };
  });
  return { weekStart, weekNum: isoWeekNumber(weekStart), days };
}

// Une seule semaine (vue semaine)
export function buildWeek(anchor) {
  const weekStart = startOfWeek(anchor);
  return {
    from: weekStart,
    to: addDays(weekStart, 6),
    weeks: [makeWeek(weekStart, null)],
  };
}

// Toutes les semaines couvrant le mois (vue mois)
export function buildMonthWeeks(year, monthIndex) {
  const first = toIso(Date.UTC(year, monthIndex, 1));
  const last = toIso(Date.UTC(year, monthIndex + 1, 0));
  const from = startOfWeek(first);
  const lastWeekStart = startOfWeek(last);

  const weeks = [];
  for (let ws = from; ws <= lastWeekStart; ws = addDays(ws, 7)) {
    weeks.push(makeWeek(ws, monthIndex));
  }
  return { from, to: addDays(lastWeekStart, 6), weeks };
}

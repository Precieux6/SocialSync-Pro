// socialsync-pro-frontend/src/utils/calendarGrid.js
// Semaines du lundi au dimanche. Dates au format AAAA-MM-JJ, calculées en UTC.

export const MONTH_NAMES = [
  'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
  'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre',
];

const MONTH_SHORT = [
  'janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin',
  'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.',
];

export const DAY_LABELS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];

const DAY_MS = 864e5;

const utc = (s) => new Date(`${s}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);

export function addDays(s, n) {
  const d = utc(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
}

// Index du jour : 0 = lundi ... 6 = dimanche
export function dayIndexOf(s) {
  return (utc(s).getUTCDay() + 6) % 7;
}

// Lundi de la semaine qui contient la date donnée
export function startOfWeek(s) {
  return addDays(s, -dayIndexOf(s));
}

// Aujourd'hui à Paris, au format AAAA-MM-JJ
export function todayIso() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

// « 26 oct. »
export function dayMonth(s) {
  const d = utc(s);
  return `${d.getUTCDate()} ${MONTH_SHORT[d.getUTCMonth()]}`;
}

// « dim. 1 nov. »
export function shortDate(s) {
  return utc(s).toLocaleDateString('fr-FR', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  });
}

// Numéro de semaine ISO (1 à 53), calculé sur le jeudi de la semaine
export function isoWeekNumber(s) {
  const thursday = utc(addDays(s, 3 - dayIndexOf(s)));
  const jan4 = utc(startOfWeek(iso(new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4)))));
  return Math.floor((thursday - jan4) / (7 * DAY_MS)) + 1;
}

// Une ligne de grille : 7 jours à partir du lundi donné.
// monthIndex null = pas de notion de mois (vue semaine), tous les jours sont affichés normalement.
function buildRow(monday, year, monthIndex) {
  const days = DAY_LABELS.map((label, i) => {
    const date = addDays(monday, i);
    const d = utc(date);
    const inMonth = monthIndex === null
      || (d.getUTCFullYear() === year && d.getUTCMonth() === monthIndex);
    return { date, label, day: d.getUTCDate(), inMonth };
  });
  return { weekStart: monday, weekNum: isoWeekNumber(monday), days };
}

// Vue mois : toutes les semaines lundi–dimanche qui recouvrent le mois.
// Le 30 novembre 2026 (lundi) ouvre la semaine qui va jusqu'au 6 décembre.
export function buildMonthWeeks(year, monthIndex) {
  const first = iso(new Date(Date.UTC(year, monthIndex, 1)));
  const last = iso(new Date(Date.UTC(year, monthIndex + 1, 0)));

  const from = startOfWeek(first);
  const lastMonday = startOfWeek(last);
  const to = addDays(lastMonday, 6);

  const weeks = [];
  for (let monday = from; monday <= lastMonday; monday = addDays(monday, 7)) {
    weeks.push(buildRow(monday, year, monthIndex));
  }
  return { from, to, weeks };
}

// Vue semaine : la semaine lundi–dimanche qui contient la date donnée
export function buildWeek(anchor) {
  const from = startOfWeek(anchor);
  const to = addDays(from, 6);
  return { from, to, weeks: [buildRow(from, null, null)] };
}

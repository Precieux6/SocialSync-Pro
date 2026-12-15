// socialsync-pro-backend/scripts/progress.js
// Suivi de progression d'une découpe de shorts.
// Préparation et Gemini sont communes (15 %). Chaque short se partage les 85 % restants,
// quel que soit leur nombre : la progression ne dépasse jamais 100 % avant la fin.
// Les écritures sont espacées d'au moins 1,5 s, sauf pour les événements importants.
const SHARED_WEIGHTS = { preparation: 5, gemini: 10 };
const PER_SHORT_WEIGHTS = { cut: 10, transcription: 20, analysis: 25, burn: 20, delivery: 10 };

const MAX_EVENTS = 200;
const MIN_WRITE_INTERVAL_MS = 1500;

export function createProgress({ db, jobId }) {
  let completed = 0;     // poids cumulé des étapes terminées
  let current = null;    // { name, fraction } : étape en cours
  let label = "En file d'attente";
  let events = [];
  let lastWrite = 0;
  let pendingTimer = null;
  let segments = 1;      // nombre de shorts du job

  const isKnown = (name) => name in SHARED_WEIGHTS || name in PER_SHORT_WEIGHTS;
  const weightOf = (name) => (
    name in SHARED_WEIGHTS ? SHARED_WEIGHTS[name] : PER_SHORT_WEIGHTS[name] / segments
  );

  const percent = () => {
    const partial = current ? weightOf(current.name) * (current.fraction || 0) : 0;
    return Math.min(100, Math.round(completed + partial));
  };

  const persist = async ({ force = false, failedStep = null } = {}) => {
    const now = Date.now();

    // Écriture différée : une seule écriture en attente à la fois
    if (!force && now - lastWrite < MIN_WRITE_INTERVAL_MS) {
      if (!pendingTimer) {
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          persist({ force: true });
        }, MIN_WRITE_INTERVAL_MS);
      }
      return;
    }

    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    lastWrite = now;

    const patch = {
      progress: percent(),
      step: label,
      events: events.slice(-MAX_EVENTS),
    };
    if (failedStep) patch.failed_step = failedStep;

    const { error } = await db.from('shorts_jobs').update(patch).eq('id', jobId);
    if (error) console.error('progression non enregistrée :', error.message);
  };

  const api = {
    // Nombre de shorts du job : répartit les 85 % entre eux
    setSegments(n) {
      segments = Math.max(1, Number(n) || 1);
    },

    // Démarre une étape. Son poids est ajouté à la progression à sa fin.
    start(name, text) {
      if (!isKnown(name)) throw new Error(`étape de progression inconnue : ${name}`);
      current = { name, fraction: 0 };
      label = text;
      api.event('info', text);
      return persist({ force: true });
    },

    // Avance dans l'étape en cours (fraction entre 0 et 1).
    advance(fraction, text) {
      if (!current) return Promise.resolve();
      current.fraction = Math.max(0, Math.min(1, fraction));
      if (text) label = text;
      return persist();
    },

    // Termine l'étape en cours et ajoute son poids à la progression.
    finish(text) {
      if (current) {
        completed += weightOf(current.name);
        current = null;
      }
      if (text) label = text;
      return persist({ force: true });
    },

    // Enregistre un événement lisible, sans changer l'étape.
    event(level, message) {
      events.push({ at: new Date().toISOString(), level, message: String(message).slice(0, 500) });
      if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    },

    // Marque le job en échec, avec l'étape exacte où il s'est arrêté.
    fail(message) {
      const failedStep = current?.name || 'inconnue';
      api.event('error', `Échec à l'étape « ${failedStep} » : ${message}`);
      label = `Échec : ${message}`;
      return persist({ force: true, failedStep });
    },

    // Écrit immédiatement l'état courant.
    flush() {
      return persist({ force: true });
    },

    percent,

    // Journal lisible par main() au moment de l'enregistrement final.
    get events() {
      return events.slice(-MAX_EVENTS);
    },

    // Nom de l'étape en cours, ou null.
    get step() {
      return current?.name || null;
    },
  };

  return api;
}

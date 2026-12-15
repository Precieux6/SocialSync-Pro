// socialsync-pro-backend/scripts/progress.js
// Suivi de progression d'une découpe de shorts.
// Chaque étape a un poids : la progression globale est la somme des étapes terminées
// et de la fraction de l'étape en cours. Les écritures sont regroupées : au plus une
// écriture toutes les 1,5 s, sauf pour les événements importants (début, fin, erreur).
const STEP_WEIGHTS = {
  preparation: 5,
  gemini: 10,
  cut: 10,
  transcription: 20,
  analysis: 25,
  burn: 20,
  delivery: 10,
};

const ORDER = Object.keys(STEP_WEIGHTS);
const MAX_EVENTS = 200;
const MIN_WRITE_INTERVAL_MS = 1500;

export function createProgress({ db, jobId }) {
  let completed = 0;          // poids cumulé des étapes terminées
  let current = null;         // { name, fraction }
  let label = 'En file d\'attente';
  let events = [];
  let lastWrite = 0;
  let pending = null;

  const percent = () => {
    const partial = current ? (STEP_WEIGHTS[current.name] || 0) * (current.fraction || 0) : 0;
    return Math.min(100, Math.round(completed + partial));
  };

  const persist = async ({ force = false, failedStep = null } = {}) => {
    const now = Date.now();
    if (!force && now - lastWrite < MIN_WRITE_INTERVAL_MS) {
      pending = pending || setTimeout(() => {
        pending = null;
        persist({ force: true });
      }, MIN_WRITE_INTERVAL_MS);
      return;
    }
    if (pending) {
      clearTimeout(pending);
      pending = null;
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

  return {
    // Démarre une étape. fraction est fixé à 0 ; utiliser advance() pour avancer dans l'étape.
    start(name, text) {
      if (!STEP_WEIGHTS[name]) throw new Error(`étape de progression inconnue : ${name}`);
      current = { name, fraction: 0 };
      label = text;
      this.event('info', text);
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
        completed += STEP_WEIGHTS[current.name];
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
      this.event('error', `Échec à l'étape « ${failedStep} » : ${message}`);
      label = `Échec : ${message}`;
      return persist({ force: true, failedStep });
    },

    // Écrit immédiatement l'état courant (utilisé en fin de traitement).
    flush() {
      return persist({ force: true });
    },

    percent,
    get step() {
      return current?.name || null;
    },
  };
}

export const PROGRESS_ORDER = ORDER;

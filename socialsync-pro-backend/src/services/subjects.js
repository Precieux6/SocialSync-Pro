// socialsync-pro-backend/src/services/subjects.js
// Sujet d'un jour : la thématique du jour si elle existe, sinon le thème de la semaine.
// Source unique pour la rédaction, les déclinaisons, la remise à zéro et le contrôle avant publication.
// Chaque contenu enregistre le sujet utilisé (ai_subject) : s'il ne correspond plus, il est périmé.
// Les shorts (is_short) ne sont jamais concernés : leur légitimité vient de la vidéo longue source.
import { startOfWeek } from './calendarBlocks.js';

export const STALE_MESSAGE =
  'Le sujet a été modifié depuis la rédaction de ce contenu : il doit être réécrit avant d’être programmé ou publié.';

const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// Charge les sujets de la plage [from, to]. Retourne subjectOf(date) -> texte ou null.
export async function loadSubjectResolver(db, ownerId, from, to) {
  const [weeksRes, daysRes] = await Promise.all([
    db.from('weeks_themes').select('week_start, title').eq('owner_id', ownerId)
      .gte('week_start', startOfWeek(from)).lte('week_start', startOfWeek(to)),
    db.from('daily_themes').select('post_date, title').eq('owner_id', ownerId)
      .gte('post_date', from).lte('post_date', to),
  ]);
  if (weeksRes.error) throw new Error(`lecture des thèmes : ${weeksRes.error.message}`);
  if (daysRes.error) throw new Error(`lecture des thématiques : ${daysRes.error.message}`);

  const weeks = new Map((weeksRes.data || []).map((w) => [w.week_start, text(w.title)]));
  const days = new Map((daysRes.data || []).map((d) => [d.post_date, text(d.title)]));
  return (date) => days.get(date) || weeks.get(startOfWeek(date)) || null;
}

// Sujet courant d'une seule date
export async function currentSubjectFor(db, ownerId, date) {
  const subjectOf = await loadSubjectResolver(db, ownerId, date, date);
  return subjectOf(date);
}

// Vrai si le contenu a été rédigé pour un autre sujet que le sujet actuel.
// Un contenu sans sujet enregistré (rédigé avant cette version) n'est pas jugé périmé.
export function isStale(row, subject) {
  const stored = text(row?.ai_subject);
  return stored !== null && stored !== (subject ?? null);
}

// Peut être (ré)écrit automatiquement.
// Jamais : un hors-plan, un short, une saisie humaine, une publication qui n'est plus en brouillon.
// Un contenu validé n'est réécrit que si son sujet a changé.
export function isWritable(row, subject) {
  return row.status === 'brouillon'
    && !row.is_adhoc
    && !row.is_short
    && !row.manual_edited_at
    && (!row.reviewed_at || isStale(row, subject))
    && (!row.ai_generated_at || !text(row.caption) || isStale(row, subject));
}

// Peut être remis à neuf par une demande de régénération.
export function isResettable(row) {
  return row.status === 'brouillon'
    && !row.is_adhoc
    && !row.is_short
    && !row.manual_edited_at
    && (Boolean(row.ai_generated_at) || Boolean(text(row.ai_subject)) || Boolean(text(row.caption)));
}

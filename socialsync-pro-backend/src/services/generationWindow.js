// socialsync-pro-backend/src/services/generationWindow.js
// Fenêtre de rédaction : une semaine ne peut être rédigée qu'à partir de son ouverture.
// Les thèmes et thématiques peuvent être proposés à l'avance ; seule la rédaction est différée,
// pour ne pas consommer de jetons sur un thème qui sera modifié.
// Ouverture : GEN_OPENS_DAYS_BEFORE jours avant le lundi (3 = vendredi, 2 = samedi).
import { addDays, parisToday } from './calendarBlocks.js';

export const GEN_OPENS_DAYS_BEFORE = 3;

const DAY_FR = { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' };

// Date (AAAA-MM-JJ) à partir de laquelle la semaine peut être rédigée
export const genOpensOn = (weekStart) => addDays(weekStart, -GEN_OPENS_DAYS_BEFORE);

// Vrai si la rédaction de la semaine est ouverte à la date donnée (aujourd'hui, par défaut).
// Une semaine déjà commencée reste ouverte.
export function isGenerationOpen(weekStart, today = parisToday()) {
  return today >= genOpensOn(weekStart);
}

// Libellé lisible de l'ouverture, ex. « vendredi 11 décembre »
export function opensOnLabel(weekStart) {
  return new Date(`${genOpensOn(weekStart)}T00:00:00Z`).toLocaleDateString('fr-FR', DAY_FR);
}

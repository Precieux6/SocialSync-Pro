// socialsync-pro-backend/src/services/generationWindow.js
// Fenêtre de rédaction : le contenu complet (légende, script, visuels) n'est rédigé que du vendredi
// au dimanche qui précèdent la semaine. Le brief éditorial, lui, peut être écrit dès que le thème
// est saisi : il ne consomme pas la fenêtre et sert de base au contenu complet.
// Le fuseau de référence est Europe/Paris.
import { addDays, parisToday } from './calendarBlocks.js';

// Jours avant le lundi où la fenêtre s'ouvre (3 = vendredi)
export const GEN_OPENS_DAYS_BEFORE = 3;
// Jours avant le lundi où la fenêtre se ferme (1 = dimanche inclus)
export const GEN_CLOSES_DAYS_BEFORE = 1;

const DAY_FR = { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' };

// Premier jour de la fenêtre (AAAA-MM-JJ) : le vendredi précédant la semaine
export const genOpensOn = (weekStart) => addDays(weekStart, -GEN_OPENS_DAYS_BEFORE);

// Dernier jour de la fenêtre (AAAA-MM-JJ) : le dimanche précédant la semaine
export const genClosesOn = (weekStart) => addDays(weekStart, -GEN_CLOSES_DAYS_BEFORE);

// Vrai si le contenu complet de la semaine peut être rédigé à la date donnée.
// Ouverte du vendredi au dimanche inclus. Une fois le lundi atteint, la semaine est en cours : la fenêtre
// est fermée, aucune nouvelle rédaction complète ne se lance. Une rédaction déjà commencée peut se terminer.
export function isGenerationOpen(weekStart, today = parisToday()) {
  return today >= genOpensOn(weekStart) && today <= genClosesOn(weekStart);
}

// Vrai si le brief peut être écrit (dès la saisie du thème, tant que la semaine n'est pas écoulée)
export function isBriefOpen(weekStart, today = parisToday()) {
  return today <= addDays(weekStart, 6);
}

// Libellé lisible de l'ouverture, ex. « vendredi 11 décembre »
export function opensOnLabel(weekStart) {
  return new Date(`${genOpensOn(weekStart)}T00:00:00Z`).toLocaleDateString('fr-FR', DAY_FR);
}

// Libellé lisible de la fermeture, ex. « dimanche 13 décembre »
export function closesOnLabel(weekStart) {
  return new Date(`${genClosesOn(weekStart)}T00:00:00Z`).toLocaleDateString('fr-FR', DAY_FR);
}

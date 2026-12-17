// socialsync-pro-backend/src/services/publishGate.js
// Contrôles bloquants avant publication. Source unique, appelée par la publication automatique.
// La légende est vérifiée sans son bloc de hashtags final, qui se termine toujours par un mot-clé.
import { looksComplete } from './textGuards.js';

const TAIL_HASHTAGS_RE = /(?:\s*#[\p{L}\p{N}_]+)+\s*$/u;

// Retourne le motif du blocage, ou null si la légende peut partir.
export function captionBlocker(caption) {
  const text = String(caption ?? '').trim();
  if (!text) return 'légende vide : publication bloquée';

  const body = text.replace(TAIL_HASHTAGS_RE, '').trim();
  if (!body) return 'légende vide : publication bloquée';

  if (!looksComplete(body)) {
    return 'légende coupée en fin de texte : publication bloquée, corrigez la légende avant de reprogrammer';
  }
  return null;
}

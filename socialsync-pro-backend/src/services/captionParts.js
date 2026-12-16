// socialsync-pro-backend/src/services/captionParts.js
// Assemblage de la légende finale : corps, call-to-action, puis hashtags en bas.
// Source unique pour la rédaction à partir du script (captionFromScript.js) et les déclinaisons (variants.js).
import { looksComplete } from './textGuards.js';

export const HASHTAG_TARGET = 8;
const HASHTAG_MIN = 6;

const TAIL_HASHTAGS_RE = /(?:\s*#[\p{L}\p{N}_]+)+\s*$/u;

// Hashtags : sans #, sans accents, minuscules, lettres latines et chiffres, sans doublon
export function sanitizeHashtags(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const tag = String(raw ?? '')
      .replace(/^#+/, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '');
    if (tag.length < 2 || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length === HASHTAG_TARGET) break;
  }
  return out;
}

// Corps d'une légende existante : sans call-to-action ni bloc de hashtags final
export function bodyOf(caption, ctas = []) {
  let out = String(caption || '');
  for (const c of ctas) out = out.split(c.texte).join('');
  return out.replace(TAIL_HASHTAGS_RE, '').trim();
}

// Légende finale : corps validé, call-to-action, puis hashtags. Jamais tronquée.
export function composeCaption({ body, cta, hashtags, max }) {
  const text = String(body ?? '').trim();
  if (!text) return { error: 'légende vide' };
  if (!looksComplete(text)) return { error: 'légende coupée en fin de texte' };
  if (text.includes('#')) return { error: 'la légende contient des hashtags : les retirer du corps' };

  const tags = sanitizeHashtags(hashtags);
  if (tags.length < HASHTAG_MIN) {
    return { error: `hashtags insuffisants (${HASHTAG_MIN} à ${HASHTAG_TARGET} attendus)` };
  }

  const parts = [text];
  if (cta?.texte) parts.push(cta.texte);
  parts.push(tags.map((t) => `#${t}`).join(' '));

  const full = parts.join('\n\n');
  const length = Array.from(full).length;
  if (length > max) return { error: `légende trop longue (${length} caractères, ${max} maximum)` };
  return { caption: full };
}

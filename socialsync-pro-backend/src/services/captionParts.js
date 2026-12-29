// socialsync-pro-backend/src/services/captionParts.js
// Assemblage de la légende finale : corps, call-to-action, puis hashtags en bas.
// Source unique pour la rédaction à partir du script (captionFromScript.js) et les déclinaisons (variants.js).
// Le call-to-action passé ici est déjà choisi et, le cas échéant, reformulé par l'appelant.
// Ce module ne reformule rien : il assemble, et refuse ce qui est incomplet ou trop long.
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

// Vrai si le texte contient l'un des call-to-action donnés, original ou reformulé.
// Sert à retirer tout call-to-action d'un corps existant, quelle que soit la version écrite.
export function ctaIsPresent(text, ctas = []) {
  const haystack = String(text || '');
  return ctas.some((c) => c?.texte && haystack.includes(c.texte));
}

// Corps d'une légende existante : sans call-to-action (original ou reformulé) ni bloc de hashtags final.
export function bodyOf(caption, ctas = [], extraCtaTexts = []) {
  let out = String(caption || '');
  const texts = [...ctas.map((c) => c?.texte), ...extraCtaTexts].filter(Boolean);
  for (const t of texts) out = out.split(t).join('');
  return out.replace(TAIL_HASHTAGS_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

// Légende finale : corps validé, call-to-action (facultatif), puis hashtags. Jamais tronquée.
// cta : { texte } ou null. Sans CTA, la légende reste valide : le corps et les hashtags suffisent.
export function composeCaption({ body, cta, hashtags, max }) {
  const text = String(body ?? '').trim();
  if (!text) return { error: 'légende vide' };
  if (!looksComplete(text)) return { error: 'légende coupée en fin de texte' };
  if (text.includes('#')) return { error: 'la légende contient des hashtags : les retirer du corps' };

  const tags = sanitizeHashtags(hashtags);
  if (tags.length < HASHTAG_MIN) {
    return { error: `hashtags insuffisants (${HASHTAG_MIN} à ${HASHTAG_TARGET} attendus)` };
  }

  const ctaText = String(cta?.texte ?? '').trim();
  if (ctaText && text.includes(ctaText)) {
    return { error: 'le call-to-action est déjà dans le corps : le retirer du corps' };
  }

  const parts = [text];
  if (ctaText) parts.push(ctaText);
  parts.push(tags.map((t) => `#${t}`).join(' '));

  const full = parts.join('\n\n');
  const length = Array.from(full).length;
  if (length > max) return { error: `légende trop longue (${length} caractères, ${max} maximum)` };
  return { caption: full };
}

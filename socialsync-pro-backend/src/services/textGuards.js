// socialsync-pro-backend/src/services/textGuards.js
// Contrôle de complétude des textes générés par Claude.
// Un texte coupé en pleine phrase se termine par une lettre ou un chiffre : il est rejeté.

const TRAILING_NOISE = /[\uFE0F\u200D\s]+$/u;
const TERMINAL_PUNCTUATION = /[.!?…»)"\]]/;

export function looksComplete(text) {
  const t = String(text ?? '').replace(TRAILING_NOISE, '');
  if (!t) return false;
  const last = Array.from(t).at(-1);
  return TERMINAL_PUNCTUATION.test(last) || /\p{Extended_Pictographic}/u.test(last);
}

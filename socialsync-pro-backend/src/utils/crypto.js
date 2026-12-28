// socialsync-pro-backend/src/utils/crypto.js
import crypto from 'crypto';

function getKey() {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw || raw.length < 32) {
    throw new Error('ENCRYPTION_KEY manquante ou trop courte (32 caractères minimum).');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

export function isEncryptionConfigured() {
  const raw = process.env.ENCRYPTION_KEY;
  return Boolean(raw && raw.length >= 32);
}

export function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${iv.toString('hex')}:${tag.toString('hex')}:${data.toString('hex')}`;
}

// Déchiffrement détaillé. Ne lève jamais d'exception.
// reason : 'absent' | 'cle_serveur_absente' | 'format_inconnu' | 'cle_incorrecte'
export function decryptSecretDetailed(payload) {
  if (!payload) return { ok: false, reason: 'absent' };
  if (!isEncryptionConfigured()) return { ok: false, reason: 'cle_serveur_absente' };

  const [version, ivHex, tagHex, dataHex] = String(payload).split(':');
  if (version !== 'v2' || !ivHex || !tagHex || !dataHex) {
    return { ok: false, reason: 'format_inconnu' };
  }

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const value = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]).toString('utf8');
    return { ok: true, value };
  } catch {
    return { ok: false, reason: 'cle_incorrecte' };
  }
}

// Compatibilité : renvoie la valeur ou null, comme avant.
export function decryptSecret(payload) {
  const r = decryptSecretDetailed(payload);
  return r.ok ? r.value : null;
}

const REASON_TEXT = {
  absent: 'clé Claude absente de cet espace',
  cle_serveur_absente: 'ENCRYPTION_KEY absente ou trop courte sur le serveur',
  format_inconnu: 'clé Claude enregistrée dans un format inconnu (à ressaisir)',
  cle_incorrecte: 'clé Claude illisible : ENCRYPTION_KEY différente de celle du chiffrement (à ressaisir)',
};
export const describeDecryptFailure = (reason) => REASON_TEXT[reason] || 'clé Claude illisible';

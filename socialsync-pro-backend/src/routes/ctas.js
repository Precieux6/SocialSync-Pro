// socialsync-pro-backend/src/routes/ctas.js
// Call-to-action de l'espace : ajoutés automatiquement en fin de légende lors de la rédaction.
import express from 'express';
import { requireRole } from '../middleware/auth.js';

const router = express.Router();

const MAX_COUNT = 20;
// Limite d'un call-to-action : 1 000 caractères (alignée avec la contrainte SQL et le formulaire)
const MAX_TEXT = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Caractères de contrôle interdits (les sauts de ligne sont autorisés)
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

// Lecture : tous les membres de l'espace. Écriture : hors relecteur / client.
const READ = requireRole('Propriétaire', 'Éditeur', 'Community Manager', 'Relecteur / Client');
const WRITE = requireRole('Propriétaire', 'Éditeur', 'Community Manager');

// Erreur serveur : journalise la cause réelle et renvoie un motif lisible.
// Une contrainte SQL (longueur, valeur) devient un message compréhensible au lieu d'un 500 muet.
const dbError = (res, where, err) => {
  console.error(`${where} :`, err);
  const code = err?.code || '';
  const message = String(err?.message || '');

  // 23514 : violation de contrainte CHECK (longueur du texte, par exemple)
  if (code === '23514') {
    return res.status(400).json({
      success: false,
      error: `Texte refusé par la base de données (contrainte de longueur). Vérifiez la migration SQL de la table call_to_actions. Détail : ${message}`,
    });
  }
  // 42501 : permission refusée (RLS)
  if (code === '42501') {
    return res.status(403).json({
      success: false,
      error: "Accès refusé par la base de données (règles RLS sur call_to_actions). Vérifiez les politiques.",
    });
  }
  // 42P01 : table absente
  if (code === '42P01') {
    return res.status(500).json({
      success: false,
      error: "La table call_to_actions n'existe pas. Exécutez la migration SQL.",
    });
  }
  return res.status(500).json({
    success: false,
    error: `Erreur serveur : ${message || 'cause inconnue'}`,
  });
};

// Retourne { ok, value } ou { ok: false, error }.
// La longueur est comptée en caractères (les emojis et accents comptent pour un caractère).
function parseText(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Texte du call-to-action requis.' };
  const value = raw.replace(/\r\n?/g, '\n').trim();
  if (!value) return { ok: false, error: 'Le call-to-action ne peut pas être vide.' };
  if (Array.from(value).length > MAX_TEXT) {
    return { ok: false, error: `Call-to-action trop long (${MAX_TEXT} caractères maximum).` };
  }
  if (CONTROL_RE.test(value)) {
    return { ok: false, error: 'Caractères non autorisés dans le call-to-action.' };
  }
  return { ok: true, value };
}

// GET /api/ctas : tous les call-to-action de l'espace (actifs et inactifs), dans l'ordre choisi
router.get('/', READ, async (req, res) => {
  try {
    const { data, error } = await req.db
      .from('call_to_actions')
      .select('id, text, enabled, position, created_at, updated_at')
      .eq('owner_id', req.ownerId)
      .order('position', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) return dbError(res, 'ctas/list', error);
    res.json({ success: true, ctas: data || [], max: MAX_COUNT, maxText: MAX_TEXT });
  } catch (err) {
    dbError(res, 'ctas/list (global)', err);
  }
});

// POST /api/ctas : ajoute un call-to-action, actif par défaut
// Corps : { text, enabled? }
router.post('/', WRITE, async (req, res) => {
  const parsed = parseText(req.body?.text);
  if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
  const enabled = req.body?.enabled !== false;

  try {
    const { count, error: cErr } = await req.db
      .from('call_to_actions')
      .select('id', { count: 'exact', head: true })
      .eq('owner_id', req.ownerId);
    if (cErr) return dbError(res, 'ctas/count', cErr);
    if ((count ?? 0) >= MAX_COUNT) {
      return res.status(409).json({
        success: false,
        error: `Limite atteinte : ${MAX_COUNT} call-to-action maximum. Supprimez-en un avant d'en ajouter.`,
      });
    }

    const { data: last, error: lErr } = await req.db
      .from('call_to_actions')
      .select('position')
      .eq('owner_id', req.ownerId)
      .order('position', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lErr) return dbError(res, 'ctas/position', lErr);

    const { data, error } = await req.db
      .from('call_to_actions')
      .insert([{
        owner_id: req.ownerId,
        created_by: req.user.id,
        text: parsed.value,
        enabled,
        position: (last?.position ?? -1) + 1,
      }])
      .select('id, text, enabled, position, created_at, updated_at')
      .single();
    if (error) return dbError(res, 'ctas/insert', error);
    res.status(201).json({ success: true, cta: data });
  } catch (err) {
    dbError(res, 'ctas/create (global)', err);
  }
});

// PUT /api/ctas/:id : modifie le texte et/ou l'état actif
// Corps : { text?, enabled? }
router.put('/:id', WRITE, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }

  const patch = {};
  if (req.body?.text !== undefined) {
    const parsed = parseText(req.body.text);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    patch.text = parsed.value;
  }
  if (req.body?.enabled !== undefined) {
    if (typeof req.body.enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Valeur « enabled » invalide.' });
    }
    patch.enabled = req.body.enabled;
  }
  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ success: false, error: 'Aucune modification fournie.' });
  }
  patch.updated_at = new Date().toISOString();

  try {
    const { data, error } = await req.db
      .from('call_to_actions')
      .update(patch)
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .select('id, text, enabled, position, created_at, updated_at')
      .maybeSingle();
    if (error) return dbError(res, 'ctas/update', error);
    if (!data) return res.status(404).json({ success: false, error: 'Call-to-action introuvable.' });
    res.json({ success: true, cta: data });
  } catch (err) {
    dbError(res, 'ctas/update (global)', err);
  }
});

// DELETE /api/ctas/:id
router.delete('/:id', WRITE, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }
  try {
    const { data, error } = await req.db
      .from('call_to_actions')
      .delete()
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .select('id')
      .maybeSingle();
    if (error) return dbError(res, 'ctas/delete', error);
    if (!data) return res.status(404).json({ success: false, error: 'Call-to-action introuvable.' });
    res.json({ success: true });
  } catch (err) {
    dbError(res, 'ctas/delete (global)', err);
  }
});

export default router;

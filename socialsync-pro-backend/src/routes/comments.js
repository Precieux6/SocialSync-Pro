// socialsync-pro-backend/src/routes/comments.js
// Commentaires de l'espace : lecture (tous les membres) et réponse publiée sur le réseau (rôles d'édition).
import express from 'express';
import { requireRole } from '../middleware/auth.js';
import { decryptSecret } from '../utils/crypto.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';
import { replyToComment as replyOnMeta } from '../services/publishers/metaComments.js';
import { replyToComment as replyOnYouTube } from '../services/publishers/youtube.js';

const router = express.Router();
const EDIT_ROLES = ['Propriétaire', 'Éditeur', 'Community Manager'];
const WRITE = requireRole(...EDIT_ROLES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPLY_MAX = 2200;
const LIST_MAX = 300;
// TikTok n'expose pas de réponse aux commentaires dans l'API publique utilisée : refus explicite
const UNSUPPORTED_PLATFORMS = ['tiktok'];

const dateFr = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('fr-FR', {
    timeZone: 'Europe/Paris',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

// Forme attendue par l'interface : les colonnes brutes ne sortent pas telles quelles
const toView = (c) => ({
  id: c.id,
  platform: c.platform,
  author: c.author || 'Anonyme',
  avatar: c.avatar || '',
  text: c.text || '',
  postTitle: c.post_title || 'Publication',
  date: dateFr(c.comment_at || c.created_at),
  repliedAt: c.replied_at || null,
  replyText: c.reply_text || null,
  replyError: c.reply_error || null,
});

// GET /api/comments : commentaires de l'espace actif, du plus récent au plus ancien
router.get('/', async (req, res) => {
  try {
    const { data, error } = await req.db
      .from('comments')
      .select('id, platform, author, avatar, text, post_title, comment_at, created_at, replied_at, reply_text, reply_error')
      .eq('owner_id', req.ownerId)
      .order('comment_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(LIST_MAX);
    if (error) return res.status(500).json({ success: false, error: error.message });

    const comments = (data || []).map(toView);
    res.json({ success: true, count: comments.length, comments });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Identifiants de connexion de l'espace pour une plateforme, déchiffrés côté serveur uniquement
async function credentialsFor(ownerId, platform) {
  const { data, error } = await getSupabaseAdmin()
    .from('owner_settings')
    .select('social_accounts_encrypted')
    .eq('owner_id', ownerId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const raw = decryptSecret(data?.social_accounts_encrypted);
  if (!raw) return null;
  try {
    return JSON.parse(raw)[platform] || null;
  } catch {
    return null;
  }
}

// POST /api/comments/:id/reply : publie la réponse sur le réseau, puis l'enregistre dans la table comments
router.post('/:id/reply', WRITE, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ success: false, error: 'Identifiant invalide.' });
  }

  const text = String(req.body?.text || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return res.status(400).json({ success: false, error: 'Réponse vide.' });
  if (Array.from(text).length > REPLY_MAX) {
    return res.status(400).json({ success: false, error: `Réponse trop longue (${REPLY_MAX} caractères maximum).` });
  }

  try {
    const { data: comment, error } = await req.db
      .from('comments')
      .select('id, owner_id, platform, external_id, post_external_id, replied_at')
      .eq('id', req.params.id)
      .eq('owner_id', req.ownerId)
      .maybeSingle();
    if (error) return res.status(500).json({ success: false, error: error.message });
    if (!comment) return res.status(404).json({ success: false, error: 'Commentaire introuvable.' });

    if (comment.replied_at) {
      return res.status(409).json({ success: false, error: 'Ce commentaire a déjà reçu une réponse.' });
    }

    if (UNSUPPORTED_PLATFORMS.includes(comment.platform)) {
      return res.status(501).json({
        success: false,
        error: `La réponse aux commentaires n'est pas disponible sur ${comment.platform} via l'API publique.`,
      });
    }

    const creds = await credentialsFor(req.ownerId, comment.platform);
    if (!creds) {
      return res.status(400).json({
        success: false,
        error: `Compte ${comment.platform} non connecté pour cet espace.`,
      });
    }

    let reply;
    if (comment.platform === 'facebook' || comment.platform === 'instagram') {
      reply = await replyOnMeta(comment, text, creds);
    } else if (comment.platform === 'youtube') {
      reply = await replyOnYouTube(comment, text, creds);
    } else {
      return res.status(400).json({ success: false, error: `Plateforme non prise en charge : ${comment.platform}.` });
    }

    const now = new Date().toISOString();
    const { error: uErr } = await req.db
      .from('comments')
      .update({
        replied_at: now,
        reply_text: text,
        reply_external_id: reply.externalId,
        reply_error: null,
      })
      .eq('id', comment.id)
      .eq('owner_id', req.ownerId);
    if (uErr) console.error('comments/reply : enregistrement impossible', uErr.message);

    res.json({ success: true, externalId: reply.externalId, repliedAt: now });
  } catch (err) {
    console.error('comments/reply :', err.message);
    const message = err?.message || 'Réponse impossible pour le moment.';
    res.status(502).json({ success: false, error: message });
  }
});

export default router;

// socialsync-pro-backend/src/routes/incidents.js
// Signalements de problème ouverts à tous les membres de l'espace.
// Chaque signalement est enregistré puis envoyé par e-mail au propriétaire.
import express from 'express';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import { resend } from '../config/resend.js';
import { requireOwner } from '../middleware/auth.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';

dotenv.config();
const router = express.Router();

const APP_URL = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
const FROM_ADDRESS = process.env.RESEND_FROM || 'SocialSync Pro <onboarding@resend.dev>';
const ALERT_EMAIL = String(process.env.ALERT_EMAIL || '').trim();
const CATEGORIES = ['bug', 'indisponibilite', 'contenu', 'autre'];
const CATEGORY_LABEL = {
  bug: 'Bug',
  indisponibilite: 'Indisponibilité',
  contenu: 'Contenu généré',
  autre: 'Autre',
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

const serverError = (res, where, err) => {
  console.error(`${where} :`, err);
  return res.status(500).json({ success: false, error: 'Erreur serveur. Réessayez plus tard.' });
};

// 10 signalements par heure et par utilisateur : évite le spam sans gêner un usage normal
const reportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? req.ip,
  message: { success: false, error: 'Trop de signalements envoyés. Réessayez plus tard.' },
});

// Envoi de l'alerte au propriétaire. Un échec n'annule pas le signalement déjà enregistré.
async function alertOwner({ ownerId, incident, reporterName }) {
  if (!process.env.RESEND_API_KEY || process.env.RESEND_API_KEY === 'votre_cle_resend') {
    return { sent: false, reason: 'Envoi e-mail non configuré.' };
  }

  let to = ALERT_EMAIL;
  if (!to) {
    const { data: owner, error } = await getSupabaseAdmin()
      .from('team_member')
      .select('email')
      .eq('id', ownerId)
      .maybeSingle();
    if (error) return { sent: false, reason: `Adresse du propriétaire introuvable : ${error.message}` };
    to = owner?.email || '';
  }
  if (!to) return { sent: false, reason: 'Aucune adresse de destination.' };

  const label = CATEGORY_LABEL[incident.category] || incident.category;
  const link = APP_URL ? `<p><a href="${esc(APP_URL)}">Ouvrir SocialSync Pro</a></p>` : '';

  try {
    const { data, error } = await resend.emails.send({
      from: FROM_ADDRESS,
      to,
      subject: `[SocialSync] Signalement : ${label}`,
      html: `<p><strong>${esc(reporterName)}</strong> a signalé un problème.</p>
             <p><strong>Type :</strong> ${esc(label)}<br>
             <strong>Page :</strong> ${esc(incident.page || 'non précisée')}<br>
             <strong>Date :</strong> ${esc(new Date(incident.created_at).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' }))}</p>
             <blockquote style="border-left:3px solid #D6AC66;padding-left:12px;color:#333">${esc(incident.message).replace(/\n/g, '<br>')}</blockquote>
             ${link}`,
    });
    if (error) return { sent: false, reason: `Resend a refusé l'envoi : ${error.message}` };
    return { sent: true, id: data?.id ?? null };
  } catch (err) {
    console.error('Resend (signalement) :', err);
    return { sent: false, reason: "L'e-mail n'a pas pu être envoyé." };
  }
}

// POST /api/incidents : tout membre de l'espace peut signaler un problème
router.post('/', reportLimiter, async (req, res) => {
  const category = CATEGORIES.includes(req.body?.category) ? req.body.category : 'autre';
  const message = String(req.body?.message || '').trim().slice(0, 2000);
  const page = String(req.body?.page || '').trim().slice(0, 200);

  if (message.length < 10) {
    return res.status(400).json({ success: false, error: 'Décrivez le problème en quelques mots (10 caractères minimum).' });
  }

  const reporterName = String(req.user.user_metadata?.full_name || req.user.email || 'Un membre').slice(0, 120);

  try {
    const { data, error } = await req.db
      .from('incident_reports')
      .insert([{
        owner_id: req.ownerId,
        reporter_id: req.user.id,
        reporter_name: reporterName,
        category,
        message,
        page,
      }])
      .select('id, category, message, page, created_at')
      .single();
    if (error) return serverError(res, 'incidents/insert', error);

    const mail = await alertOwner({ ownerId: req.ownerId, incident: data, reporterName });
    res.status(201).json({ success: true, id: data.id, email: mail });
  } catch (err) {
    serverError(res, 'incidents/create (global)', err);
  }
});

// GET /api/incidents : liste des signalements de l'espace (propriétaire)
router.get('/', requireOwner, async (req, res) => {
  const { data, error } = await req.db
    .from('incident_reports')
    .select('id, reporter_name, category, message, page, status, created_at, resolved_at')
    .eq('owner_id', req.ownerId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) return serverError(res, 'incidents/list', error);
  res.json({ success: true, incidents: data || [] });
});

// PUT /api/incidents/:id/resolve : marque un signalement comme traité (propriétaire)
router.put('/:id/resolve', requireOwner, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ success: false, error: 'Identifiant invalide.' });

  const { data, error } = await req.db
    .from('incident_reports')
    .update({ status: 'traite', resolved_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('owner_id', req.ownerId)
    .select('id, status')
    .maybeSingle();
  if (error) return serverError(res, 'incidents/resolve', error);
  if (!data) return res.status(404).json({ success: false, error: 'Signalement introuvable.' });
  res.json({ success: true, incident: data });
});

export default router;

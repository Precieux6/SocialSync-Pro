// socialsync-pro-backend/src/services/reminders.js
// Rappels de tournage. L'heure et le jour sont calculés dans le fuseau du propriétaire.
// Les shorts sont exclus : ils sont produits à partir de la vidéo longue, sans tournage.
// Un rappel ne part que pour une vidéo réellement en préparation : programmée, ou rédigée
// (brief ou légende renseigné). Une publication vide n'entraîne aucun envoi.
import { resend } from '../config/resend.js';
import { VIDEO_FORMATS } from '../config/formats.js';

const FROM_ADDRESS = process.env.RESEND_FROM || 'SocialSync Pro <onboarding@resend.dev>';
const APP_URL = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
const DAYS_BEFORE = 3;
const LEAD_HOURS = 3;
const DEFAULT_PUBLISH_TIME = '18:00';
const DEFAULT_TZ = 'Europe/Paris';
// Statuts pour lesquels un tournage peut encore être attendu
const REMINDABLE_STATUSES = ['programme', 'brouillon'];

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const daysBetween = (later, earlier) =>
  Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 864e5);

const whenLabel = (n) => (n === 0 ? "aujourd'hui" : n === 1 ? 'demain' : `dans ${n} jours`);

const dateFr = (iso) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
  });

// Fuseau valide, sinon Europe/Paris
const validTz = (tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_TZ;
  }
};

// Date du jour dans le fuseau donné (AAAA-MM-JJ)
const todayIn = (tz) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());

// Minutes écoulées depuis minuit dans le fuseau donné
const minutesIn = (tz) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const v = (t) => Number(parts.find((p) => p.type === t).value);
  return v('hour') * 60 + v('minute');
};

const toMinutes = (t) => {
  const [h, m] = String(t || DEFAULT_PUBLISH_TIME).slice(0, 5).split(':').map(Number);
  return h * 60 + (m || 0);
};

const emailConfigured = () =>
  Boolean(process.env.RESEND_API_KEY) && process.env.RESEND_API_KEY !== 'votre_cle_resend';

// Une publication a du contenu si son brief ou sa légende n'est pas vide
const hasContent = (p) =>
  Boolean(String(p.brief || '').trim()) || Boolean(String(p.caption || '').trim());

// Le client administrateur ignore la RLS : chaque publication doit appartenir à l'espace visé
function assertSameOwner(posts, ownerId) {
  const foreign = (posts || []).filter((p) => p.owner_id !== ownerId);
  if (foreign.length) {
    throw new Error(
      `reminders : ${foreign.length} publication(s) n'appartiennent pas à l'espace ${ownerId}, envoi annulé.`
    );
  }
}

/**
 * Envoie au propriétaire de l'espace un e-mail listant les vidéos à tourner.
 * Le paramètre today est ignoré : la date est calculée dans le fuseau du propriétaire.
 */
export async function sendVideoReminders({ admin, ownerId }) {
  if (!APP_URL) return { skipped: 'APP_URL absente' };
  if (!emailConfigured()) return { skipped: 'Resend non configuré' };

  const { data: owner, error: oErr } = await admin
    .from('team_member')
    .select('id, email, name, timezone')
    .eq('id', ownerId)
    .maybeSingle();
  if (oErr) throw new Error(oErr.message);
  if (!owner?.email) return { skipped: 'e-mail du propriétaire introuvable' };
  if (owner.id !== ownerId) {
    throw new Error("reminders : destinataire différent du propriétaire de l'espace, envoi annulé.");
  }

  const tz = validTz(owner.timezone);
  const today = todayIn(tz);
  const nowMin = minutesIn(tz);

  const { data: posts, error } = await admin
    .from('editorial_posts')
    .select('id, owner_id, post_date, format, brief, caption, publish_time, status, reminders_sent, last_reminder_on')
    .eq('owner_id', ownerId)
    .eq('is_short', false)
    .eq('is_adhoc', false)
    .in('format', VIDEO_FORMATS)
    .in('status', REMINDABLE_STATUSES)
    .is('video_url', null)
    .gte('post_date', today)
    .lte('post_date', addDays(today, DAYS_BEFORE))
    .order('post_date', { ascending: true });
  if (error) throw new Error(error.message);

  assertSameOwner(posts, ownerId);

  // Règle de contenu : une publication vide ne déclenche jamais de rappel
  const candidates = (posts || []).filter(hasContent);

  const due = candidates.filter((p) => {
    if (p.last_reminder_on === today) return false;
    const n = daysBetween(p.post_date, today);
    if (n === 0) return nowMin >= toMinutes(p.publish_time) - LEAD_HOURS * 60;
    return true;
  });
  if (!due.length) return { sent: 0, timezone: tz };

  // Verrou : marquer d'abord, pour qu'une exécution concurrente ne renvoie pas le même rappel
  const { data: locked, error: lErr } = await admin
    .from('editorial_posts')
    .update({ last_reminder_on: today })
    .in('id', due.map((p) => p.id))
    .eq('owner_id', ownerId)
    .or(`last_reminder_on.is.null,last_reminder_on.neq.${today}`)
    .select('id');
  if (lErr) throw new Error(lErr.message);

  const lockedIds = new Set((locked || []).map((r) => r.id));
  const toSend = due.filter((p) => lockedIds.has(p.id));
  if (!toSend.length) return { sent: 0, timezone: tz };

  const items = toSend.map((p) => {
    const n = daysBetween(p.post_date, today);
    const brief = String(p.brief || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const hour = String(p.publish_time || DEFAULT_PUBLISH_TIME).slice(0, 5);
    return `<li><strong>${esc(p.format)}</strong> : ${esc(dateFr(p.post_date))} à ${esc(hour)} (${esc(whenLabel(n))})${brief ? `<br>${esc(brief)}` : ''}</li>`;
  }).join('');

  const html = `<p>Bonjour ${esc(owner.name || '')},</p>
    <p>Ces vidéos sont à tourner :</p>
    <ul>${items}</ul>
    <p>Déposez la vidéo dans « À tourner » ou dans le calendrier éditorial : ce rappel s'arrêtera pour cette publication.</p>
    <p><a href="${esc(APP_URL)}">Ouvrir SocialSync Pro</a></p>`;

  console.log(JSON.stringify({
    event: 'reminder_send',
    ownerId,
    recipient: owner.email,
    timezone: tz,
    postIds: toSend.map((p) => p.id),
    at: new Date().toISOString(),
  }));

  try {
    const { error: sErr } = await resend.emails.send({
      from: FROM_ADDRESS,
      to: owner.email,
      subject: `${toSend.length} vidéo(s) à tourner`,
      html,
    });
    if (sErr) throw new Error(`Resend a refusé l'envoi : ${sErr.message}`);
  } catch (err) {
    // Échec d'envoi : on libère le verrou pour qu'un prochain passage réessaie
    for (const p of toSend) {
      const { error: rbErr } = await admin
        .from('editorial_posts')
        .update({ last_reminder_on: p.last_reminder_on ?? null })
        .eq('id', p.id)
        .eq('owner_id', ownerId);
      if (rbErr) console.error('reminders : verrou non libéré', p.id, rbErr.message);
    }
    throw err;
  }

  for (const p of toSend) {
    const { error: cErr } = await admin
      .from('editorial_posts')
      .update({ reminders_sent: (p.reminders_sent || 0) + 1 })
      .eq('id', p.id)
      .eq('owner_id', ownerId);
    if (cErr) console.error('reminders : compteur non mis à jour', p.id, cErr.message);
  }

  return { sent: toSend.length, timezone: tz };
}

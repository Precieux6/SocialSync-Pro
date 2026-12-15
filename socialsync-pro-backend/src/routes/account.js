// socialsync-pro-backend/src/routes/account.js
// Gestion du compte de l'utilisateur connecté.
// Règle centrale : seules les données de l'espace dont l'utilisateur est encore le propriétaire
// peuvent être purgées. Un espace transféré porte l'identifiant de l'ancien propriétaire :
// il n'est jamais purgé depuis le compte de celui-ci.
// Ces routes travaillent uniquement sur req.user.id : l'en-tête X-Owner-Id est ignoré.
import express from 'express';
import { S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';

const router = express.Router();

const GRACE_DAYS = 30;
const OWNER_ROLE = 'Propriétaire';
const MEDIA_BUCKET = process.env.SUPABASE_MEDIA_BUCKET || 'media';
const AVATAR_BUCKET = 'avatars';
const R2_BUCKET = process.env.R2_BUCKET;
const R2_CLIPS_BUCKET = process.env.R2_CLIPS_BUCKET;
const R2_PUBLIC_BASE = String(process.env.R2_PUBLIC_BASE || '').replace(/\/+$/, '');
const SUPABASE_PUBLIC_RE = /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/;

// Tables de l'espace, enfants avant parents. Ne sont purgées que pour un espace détenu.
const SPACE_TABLES = [
  ['shorts_jobs', 'owner_id'],
  ['team_media_cache', 'owner_id'],
  ['media_library', 'owner_id'],
  ['comments', 'owner_id'],
  ['social_stats', 'owner_id'],
  ['content_examples', 'owner_id'],
  ['call_to_actions', 'owner_id'],
  ['daily_themes', 'owner_id'],
  ['weeks_themes', 'owner_id'],
  ['editorial_posts', 'owner_id'],
  ['weekly_template_slots', 'owner_id'],
  ['weekly_template_state', 'owner_id'],
  ['invitations', 'owner_id'],
  ['incident_reports', 'owner_id'],
  ['owner_settings', 'owner_id'],
  ['memberships', 'owner_id'],
];

// Données personnelles : toujours purgées avec le compte
const PERSONAL_TABLES = [
  ['memberships', 'user_id'],
  ['team_member', 'id'],
];

let cachedR2 = null;
function getR2() {
  if (!cachedR2 && process.env.R2_ENDPOINT && R2_BUCKET && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY) {
    cachedR2 = new S3Client({
      region: 'auto',
      endpoint: process.env.R2_ENDPOINT,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return cachedR2;
}

const must = (error, label) => {
  if (error) throw new Error(`${label} : ${error.message}`);
};

// Situation de l'espace qui porte l'identifiant de l'utilisateur.
// transferredTo : identifiant du nouveau propriétaire si l'espace a été transféré, sinon null.
// memberCount : membres actifs (uniquement pour un espace détenu).
async function spaceContextOf(userId) {
  const admin = getSupabaseAdmin();

  const { data: holder, error: hErr } = await admin
    .from('memberships')
    .select('user_id')
    .eq('owner_id', userId)
    .eq('role', OWNER_ROLE)
    .neq('user_id', userId)
    .limit(1)
    .maybeSingle();
  must(hErr, 'contrôle de la propriété');

  const transferredTo = holder?.user_id ?? null;
  let memberCount = 0;

  if (!transferredTo) {
    const { count, error } = await admin
      .from('memberships')
      .select('user_id', { count: 'exact', head: true })
      .eq('owner_id', userId)
      .eq('status', 'active')
      .neq('user_id', userId);
    must(error, 'comptage des membres');
    memberCount = count ?? 0;
  }

  return { transferredTo, ownsSpace: !transferredTo, memberCount };
}

// Dissolution de l'équipe de l'espace détenu. Les membres perdent l'accès à cet espace uniquement.
async function dissolveTeam(ownerId) {
  const admin = getSupabaseAdmin();
  const { error: mErr } = await admin
    .from('memberships')
    .update({ status: 'removed' })
    .eq('owner_id', ownerId)
    .neq('user_id', ownerId);
  must(mErr, 'dissolution de l\'équipe');

  const { error: iErr } = await admin
    .from('invitations')
    .delete()
    .eq('owner_id', ownerId)
    .is('accepted_at', null);
  must(iErr, 'suppression des invitations');
}

/**
 * Contrôle préalable à la désactivation ou à la suppression.
 * - Espace transféré : la désactivation reste possible ; la suppression est refusée.
 * - Espace détenu avec équipe : refus, sauf si l'utilisateur choisit de dissoudre l'équipe.
 * Retourne null si l'opération peut continuer, sinon { status, error }.
 */
async function guardSpace(userId, { dissolve, forDeletion }) {
  const ctx = await spaceContextOf(userId);

  if (ctx.transferredTo) {
    if (forDeletion) {
      return {
        status: 409,
        error: "Votre espace a été transféré à un autre propriétaire et porte encore votre identifiant. "
          + "Le compte ne peut pas être supprimé tant que l'espace n'a pas été rattaché au nouveau propriétaire. "
          + 'Vous pouvez désactiver le compte, ou contacter le support.',
      };
    }
    return null;
  }

  if (ctx.memberCount > 0) {
    if (!dissolve) {
      return {
        status: 409,
        error: `Votre équipe compte ${ctx.memberCount} membre(s). Transférez la propriété, ou dissolvez l'équipe avant de continuer.`,
      };
    }
    await dissolveTeam(userId);
  }
  return null;
}

// GET /api/account/status
router.get('/status', async (req, res) => {
  try {
    const { data, error } = await getSupabaseAdmin()
      .from('team_member')
      .select('deactivated_at, deletion_scheduled_for')
      .eq('id', req.user.id)
      .maybeSingle();
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({
      success: true,
      deactivatedAt: data?.deactivated_at ?? null,
      deletionScheduledFor: data?.deletion_scheduled_for ?? null,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/account/deactivate : suppression programmée dans 30 jours.
// Corps : { confirm, dissolveTeam? }
router.post('/deactivate', async (req, res) => {
  const confirm = String(req.body?.confirm || '').trim();
  const email = String(req.user.email || '').toLowerCase();
  if (confirm !== 'SUPPRIMER' && confirm.toLowerCase() !== email) {
    return res.status(400).json({ success: false, error: 'Confirmation incorrecte.' });
  }

  try {
    const blocked = await guardSpace(req.user.id, {
      dissolve: req.body?.dissolveTeam === true,
      forDeletion: false,
    });
    if (blocked) return res.status(blocked.status).json({ success: false, error: blocked.error });

    const now = new Date();
    const scheduled = new Date(now.getTime() + GRACE_DAYS * 24 * 60 * 60 * 1000);

    const { error } = await getSupabaseAdmin()
      .from('team_member')
      .update({
        deactivated_at: now.toISOString(),
        deletion_scheduled_for: scheduled.toISOString(),
      })
      .eq('id', req.user.id);
    if (error) return res.status(500).json({ success: false, error: error.message });

    const { error: mErr } = await getSupabaseAdmin()
      .from('memberships')
      .update({ status: 'suspended' })
      .eq('user_id', req.user.id);
    if (mErr) return res.status(500).json({ success: false, error: mErr.message });

    res.json({ success: true, deletionScheduledFor: scheduled.toISOString() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/account/reactivate
router.post('/reactivate', async (req, res) => {
  try {
    const { error } = await getSupabaseAdmin()
      .from('team_member')
      .update({ deactivated_at: null, deletion_scheduled_for: null })
      .eq('id', req.user.id);
    if (error) return res.status(500).json({ success: false, error: error.message });

    const { error: mErr } = await getSupabaseAdmin()
      .from('memberships')
      .update({ status: 'active' })
      .eq('user_id', req.user.id)
      .eq('status', 'suspended');
    if (mErr) return res.status(500).json({ success: false, error: mErr.message });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/account : suppression définitive immédiate. Corps : { confirm, dissolveTeam? }
router.delete('/', async (req, res) => {
  const confirm = String(req.body?.confirm || '').trim();
  const email = String(req.user.email || '').toLowerCase();
  if (confirm !== 'SUPPRIMER' && confirm.toLowerCase() !== email) {
    return res.status(400).json({ success: false, error: 'Confirmation incorrecte.' });
  }

  try {
    const blocked = await guardSpace(req.user.id, {
      dissolve: req.body?.dissolveTeam === true,
      forDeletion: true,
    });
    if (blocked) return res.status(blocked.status).json({ success: false, error: blocked.error });

    await purgeUserData(req.user.id);

    const { error } = await getSupabaseAdmin().auth.admin.deleteUser(req.user.id);
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Fichiers de stockage de l'espace détenu, plus l'avatar personnel
async function collectOwnedFiles(admin, userId) {
  const supabase = new Map();
  const r2Keys = new Set();
  const clipKeys = new Set();

  const addSupabase = (bucket, path) => {
    if (!bucket || !path) return;
    if (!supabase.has(bucket)) supabase.set(bucket, new Set());
    supabase.get(bucket).add(path);
  };

  const addUrl = (raw) => {
    const str = String(raw || '').trim();
    if (!str) return;

    if (str.startsWith('r2://')) {
      const rest = str.slice(5);
      const slash = rest.indexOf('/');
      if (slash > 0) {
        const bucket = rest.slice(0, slash);
        const key = rest.slice(slash + 1);
        if (bucket === R2_BUCKET) r2Keys.add(key);
      }
      return;
    }

    if (R2_PUBLIC_BASE && str.startsWith(`${R2_PUBLIC_BASE}/`)) {
      clipKeys.add(str.slice(R2_PUBLIC_BASE.length + 1).split('?')[0]);
      return;
    }

    try {
      const m = new URL(str).pathname.match(SUPABASE_PUBLIC_RE);
      if (m) addSupabase(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
    } catch {
      // Chemin relatif : ignoré
    }
  };

  const { data: cache, error: cErr } = await admin
    .from('team_media_cache')
    .select('bucket_name, storage_path')
    .eq('owner_id', userId);
  must(cErr, 'lecture des fichiers en cache');
  for (const row of cache || []) {
    if (row.bucket_name === R2_BUCKET) r2Keys.add(row.storage_path);
    else addSupabase(row.bucket_name, row.storage_path);
  }

  const { data: posts, error: pErr } = await admin
    .from('editorial_posts')
    .select('media_urls, video_url')
    .eq('owner_id', userId);
  must(pErr, 'lecture des publications');
  for (const p of posts || []) {
    (Array.isArray(p.media_urls) ? p.media_urls : []).forEach(addUrl);
    addUrl(p.video_url);
  }

  const { data: files, error: lErr } = await admin.storage.from(MEDIA_BUCKET).list(userId, { limit: 1000 });
  must(lErr, 'liste des médias');
  for (const f of files || []) addSupabase(MEDIA_BUCKET, `${userId}/${f.name}`);

  // Avatar : donnée personnelle, supprimée dans tous les cas
  addSupabase(AVATAR_BUCKET, `${userId}/avatar`);

  return { supabase, r2Keys, clipKeys };
}

async function deleteOwnedFiles(admin, userId) {
  const { supabase, r2Keys, clipKeys } = await collectOwnedFiles(admin, userId);

  for (const [bucket, paths] of supabase) {
    const list = [...paths];
    for (let i = 0; i < list.length; i += 100) {
      const { error } = await admin.storage.from(bucket).remove(list.slice(i, i + 100));
      if (error) throw new Error(`suppression des fichiers (${bucket}) : ${error.message}`);
    }
  }

  const needsR2 = r2Keys.size > 0 || clipKeys.size > 0;
  if (needsR2) {
    const r2 = getR2();
    if (!r2) throw new Error('Cloudflare R2 non configuré : impossible de supprimer les vidéos.');

    for (const key of r2Keys) {
      await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    }
    if (clipKeys.size > 0) {
      if (!R2_CLIPS_BUCKET) throw new Error('R2_CLIPS_BUCKET non configuré : impossible de supprimer les clips.');
      for (const key of clipKeys) {
        await r2.send(new DeleteObjectCommand({ Bucket: R2_CLIPS_BUCKET, Key: key }));
      }
    }
  }
}

// Anonymise les traces laissées dans les espaces d'autrui (meilleur effort, rien n'est supprimé)
async function anonymizeTraces(admin, userId) {
  const steps = [
    ['incident_reports', { reporter_id: null, reporter_name: 'Compte supprimé' }, 'reporter_id'],
    ['content_examples', { created_by: null }, 'created_by'],
    ['call_to_actions', { created_by: null }, 'created_by'],
    ['weekly_template_slots', { created_by: null }, 'created_by'],
    ['shorts_jobs', { requested_by: null }, 'requested_by'],
  ];
  for (const [table, patch, col] of steps) {
    const { error } = await admin.from(table).update(patch).eq(col, userId);
    if (error) console.warn(`purge : anonymisation ${table} non effectuée :`, error.message);
  }
}

/**
 * Purge les données de l'utilisateur.
 * Garde-fou : refuse de purger un espace qui n'appartient plus à l'utilisateur,
 * même si la fonction est appelée directement.
 */
export async function purgeUserData(userId) {
  const ctx = await spaceContextOf(userId);
  if (ctx.transferredTo) {
    throw new Error('purge refusée : l\'espace a été transféré à un autre propriétaire');
  }

  const admin = getSupabaseAdmin();

  // 1. Fichiers et données de l'espace détenu
  await deleteOwnedFiles(admin, userId);
  await anonymizeTraces(admin, userId);
  for (const [table, col] of SPACE_TABLES) {
    const { error } = await admin.from(table).delete().eq(col, userId);
    must(error, `purge ${table}`);
  }

  // 2. Données personnelles
  for (const [table, col] of PERSONAL_TABLES) {
    const { error } = await admin.from(table).delete().eq(col, userId);
    must(error, `purge ${table}`);
  }
}

export default router;

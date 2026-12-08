// socialsync-pro-backend/src/routes/account.js
import express from 'express';
import { S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';

const router = express.Router();

const GRACE_DAYS = 30;
const MEDIA_BUCKET = process.env.SUPABASE_MEDIA_BUCKET || 'media';
const AVATAR_BUCKET = 'avatars';
const R2_BUCKET = process.env.R2_BUCKET;
const R2_CLIPS_BUCKET = process.env.R2_CLIPS_BUCKET;
const R2_PUBLIC_BASE = String(process.env.R2_PUBLIC_BASE || '').replace(/\/+$/, '');
const SUPABASE_PUBLIC_RE = /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/;

// Tables à purger, enfants avant parents (clés étrangères).
// Ordre validé à partir du schéma réel :
//   shorts_jobs -> editorial_posts, team_member
//   call_to_actions, content_examples -> team_member
//   editorial_posts -> editorial_posts (source_post_id) : une seule requête par espace
// Non purgées volontairement : editorial_posts_backup_20261205 (sauvegarde à traiter à part),
// et les tables inutilisées par le code (calendar_themes, posts, profiles, teams, videos_to_film),
// à supprimer seulement après confirmation.
const TABLES = [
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
  ['memberships', 'user_id'],
  ['memberships', 'owner_id'],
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

// Membres actifs rattachés à mon espace (propriétaire)
async function activeMembersOf(ownerId) {
  const { data, error } = await getSupabaseAdmin()
    .from('memberships')
    .select('user_id')
    .eq('owner_id', ownerId)
    .eq('status', 'active')
    .neq('user_id', ownerId);
  if (error) throw new Error(error.message);
  return data || [];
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

// POST /api/account/deactivate : suppression programmée dans 30 jours
router.post('/deactivate', async (req, res) => {
  const confirm = String(req.body?.confirm || '').trim();
  const email = String(req.user.email || '').toLowerCase();
  if (confirm !== 'SUPPRIMER' && confirm.toLowerCase() !== email) {
    return res.status(400).json({ success: false, error: 'Confirmation incorrecte.' });
  }

  try {
    if (req.userRole === 'Propriétaire' && req.ownerId === req.user.id) {
      const members = await activeMembersOf(req.user.id);
      if (members.length > 0) {
        return res.status(409).json({
          success: false,
          error: `Retirez ou transférez d'abord les ${members.length} membre(s) de votre équipe.`,
        });
      }
    }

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

// DELETE /api/account : suppression définitive immédiate
router.delete('/', async (req, res) => {
  const confirm = String(req.body?.confirm || '').trim();
  const email = String(req.user.email || '').toLowerCase();
  if (confirm !== 'SUPPRIMER' && confirm.toLowerCase() !== email) {
    return res.status(400).json({ success: false, error: 'Confirmation incorrecte.' });
  }

  try {
    if (req.userRole === 'Propriétaire' && req.ownerId === req.user.id) {
      const members = await activeMembersOf(req.user.id);
      if (members.length > 0) {
        return res.status(409).json({
          success: false,
          error: `Retirez ou transférez d'abord les ${members.length} membre(s) de votre équipe.`,
        });
      }
    }

    await purgeUserData(req.user.id);

    const { error } = await getSupabaseAdmin().auth.admin.deleteUser(req.user.id);
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Collecte les fichiers de stockage rattachés à l'utilisateur
async function collectOwnedFiles(admin, userId) {
  const supabase = new Map(); // bucket -> Set(chemins)
  const r2Keys = new Set();   // clés du bucket privé R2_BUCKET
  const clipKeys = new Set(); // clés du bucket public R2_CLIPS_BUCKET (clips de shorts)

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

    // Clip de short : URL publique du bucket R2_CLIPS_BUCKET
    if (R2_PUBLIC_BASE && str.startsWith(`${R2_PUBLIC_BASE}/`)) {
      clipKeys.add(str.slice(R2_PUBLIC_BASE.length + 1).split('?')[0]);
      return;
    }

    try {
      const m = new URL(str).pathname.match(SUPABASE_PUBLIC_RE);
      if (m) addSupabase(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
    } catch {
      // Chemin relatif : ignoré, il n'a pas été créé par l'application
    }
  };

  // Médiathèque et vidéos d'équipe
  const { data: cache, error: cErr } = await admin
    .from('team_media_cache')
    .select('bucket_name, storage_path')
    .eq('owner_id', userId);
  must(cErr, 'lecture des fichiers en cache');
  for (const row of cache || []) {
    if (row.bucket_name === R2_BUCKET) r2Keys.add(row.storage_path);
    else addSupabase(row.bucket_name, row.storage_path);
  }

  // Médias et vidéos référencés par les publications (y compris les clips de shorts)
  const { data: posts, error: pErr } = await admin
    .from('editorial_posts')
    .select('media_urls, video_url')
    .eq('owner_id', userId);
  must(pErr, 'lecture des publications');
  for (const p of posts || []) {
    (Array.isArray(p.media_urls) ? p.media_urls : []).forEach(addUrl);
    addUrl(p.video_url);
  }

  // Fichiers du dossier propre de l'utilisateur dans le bucket des médias
  const { data: files, error: lErr } = await admin.storage.from(MEDIA_BUCKET).list(userId, { limit: 1000 });
  must(lErr, 'liste des médias');
  for (const f of files || []) addSupabase(MEDIA_BUCKET, `${userId}/${f.name}`);

  // Avatar
  addSupabase(AVATAR_BUCKET, `${userId}/avatar`);

  return { supabase, r2Keys, clipKeys };
}

// Supprime les fichiers. Toute erreur interrompt la purge : les lignes restent pour une nouvelle tentative.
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

// Anonymise les traces laissées dans les espaces d'autrui (meilleur effort : un échec est journalisé)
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

// Efface les données propres à l'utilisateur : fichiers, traces, puis lignes, dans l'ordre des dépendances
export async function purgeUserData(userId) {
  const admin = getSupabaseAdmin();

  await deleteOwnedFiles(admin, userId);
  await anonymizeTraces(admin, userId);

  for (const [table, col] of TABLES) {
    const { error } = await admin.from(table).delete().eq(col, userId);
    must(error, `purge ${table}`);
  }
}

export default router;

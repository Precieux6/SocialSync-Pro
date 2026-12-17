// socialsync-pro-backend/src/services/shortsJobs.js
// Création d'un job de découpe en shorts et déclenchement du workflow GitHub.
// Utilisé par le bouton manuel (routes/shorts.js) et par la liaison automatique d'une vidéo
// à une « Vidéo long format » (routes/calendar.js).
// Jours de diffusion : choisis par publication longue (paramètre days) ; à défaut, ceux du plan de l'équipe.
// Les heures viennent toujours du plan de l'équipe. Sans plan, aucune découpe n'est lancée.
// La configuration validée est copiée dans shorts_jobs.config : un changement ultérieur n'affecte pas le job.
import { decryptSecret } from '../utils/crypto.js';
import { getSupabaseAdmin } from '../utils/supabaseAdmin.js';
import { normalizeShortsPlan } from '../config/shortsPlan.js';

const ACTIVE = ['queued', 'running'];
const MAX_ACTIVE_PER_SPACE = 3;
const GH_API = 'https://api.github.com';

async function dispatchWorkflow(jobId) {
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  const workflow = process.env.GITHUB_SHORTS_WORKFLOW || 'shorts.yml';
  const ref = process.env.GITHUB_SHORTS_REF || 'main';
  if (!repo || !token) {
    throw new Error('déclenchement GitHub non configuré (GITHUB_REPO ou GITHUB_DISPATCH_TOKEN absent)');
  }

  const res = await fetch(`${GH_API}/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'socialsync-pro',
    },
    body: JSON.stringify({ ref, inputs: { job_id: jobId } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`GitHub a refusé le déclenchement (HTTP ${res.status}) ${detail.slice(0, 200)}`);
  }
}

// Construit le plan du job : jours choisis (ou ceux de l'équipe), heures de l'équipe.
// Lève une Error au message lisible si le plan de l'équipe est absent ou invalide.
function buildJobPlan(teamPlanRaw, days) {
  if (!teamPlanRaw) {
    const err = new Error("Aucun plan de shorts n'est configuré pour cet espace. Définissez les heures de diffusion dans Profil & paramètres.");
    err.code = 'NOT_CONFIGURED';
    throw err;
  }
  const teamPlan = normalizeShortsPlan(teamPlanRaw);
  if (!days) return teamPlan;

  // Les heures sont celles du premier créneau de l'équipe, appliquées à chaque jour choisi
  const times = teamPlan.slots[0].publish_times;
  return normalizeShortsPlan({
    max_per_day: teamPlan.max_per_day,
    slots: days.map((weekday) => ({ weekday, publish_times: times })),
  });
}

// Retourne { started: true, jobId } ou { started: false, code, error }.
// Codes : ACTIVE (déjà en cours), LIMIT (trop de découpes), NO_KEY (clé Claude absente),
// NOT_CONFIGURED (aucun plan de shorts), PLAN (plan invalide), DB (erreur base),
// DISPATCH (workflow non déclenché).
export async function startShortsJob({ db, ownerId, postId, requestedBy, days = null }) {
  const { data: same, error: sErr } = await db
    .from('shorts_jobs')
    .select('id')
    .eq('owner_id', ownerId)
    .eq('post_id', postId)
    .in('status', ACTIVE)
    .limit(1);
  if (sErr) return { started: false, code: 'DB', error: sErr.message };
  if (same?.length) {
    return { started: false, code: 'ACTIVE', error: 'Une découpe est déjà en cours pour cette vidéo.' };
  }

  const { count, error: cErr } = await db
    .from('shorts_jobs')
    .select('id', { count: 'exact', head: true })
    .eq('owner_id', ownerId)
    .in('status', ACTIVE);
  if (cErr) return { started: false, code: 'DB', error: cErr.message };
  if ((count ?? 0) >= MAX_ACTIVE_PER_SPACE) {
    return {
      started: false,
      code: 'LIMIT',
      error: `${MAX_ACTIVE_PER_SPACE} découpes sont déjà en cours dans cet espace. Patientez avant d'en lancer une autre.`,
    };
  }

  // Lecture via le client administrateur : la clé et la configuration ne dépendent pas des droits de l'appelant
  const admin = getSupabaseAdmin();
  const { data: settings, error: kErr } = await admin
    .from('owner_settings')
    .select('claude_key_encrypted, shorts_plan')
    .eq('owner_id', ownerId)
    .maybeSingle();
  if (kErr) return { started: false, code: 'DB', error: kErr.message };
  if (!decryptSecret(settings?.claude_key_encrypted)) {
    return {
      started: false,
      code: 'NO_KEY',
      error: 'Aucune clé Claude valide pour cet espace. Le propriétaire doit la renseigner dans Mon profil.',
    };
  }

  let plan;
  try {
    plan = buildJobPlan(settings?.shorts_plan ?? null, days);
  } catch (err) {
    if (err.code === 'NOT_CONFIGURED') {
      return { started: false, code: 'NOT_CONFIGURED', error: err.message };
    }
    return { started: false, code: 'PLAN', error: `Configuration des shorts invalide : ${err.message}` };
  }

  const { data: job, error: iErr } = await db
    .from('shorts_jobs')
    .insert([{
      owner_id: ownerId,
      post_id: postId,
      requested_by: requestedBy,
      status: 'queued',
      config: plan,
    }])
    .select('id')
    .single();
  if (iErr) return { started: false, code: 'DB', error: iErr.message };

  try {
    await dispatchWorkflow(job.id);
  } catch (err) {
    await admin
      .from('shorts_jobs')
      .update({
        status: 'failed',
        finished_at: new Date().toISOString(),
        error: `Déclenchement impossible : ${err.message}`,
      })
      .eq('id', job.id);
    return {
      started: false,
      code: 'DISPATCH',
      error: `Déclenchement impossible : ${err.message}`,
    };
  }

  return { started: true, jobId: job.id };
}

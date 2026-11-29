// socialsync-pro-backend/src/services/instagramInsights.js
// Synchronisation des statistiques Instagram dans social_stats (une ligne par jour).
// Lecture seule côté Meta. Une erreur sur une publication n'interrompt pas la synchronisation.
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const PLATFORM = 'instagram';
const WINDOW_DAYS = 30;
const MEDIA_LIMIT = 50;
const REQUEST_TIMEOUT_MS = 20_000;

// Métriques selon le type de média (les Reels n'exposent pas les mêmes métriques que les images)
const METRICS_VIDEO = 'plays,reach,saved,shares,total_interactions';
const METRICS_IMAGE = 'reach,saved,shares,total_interactions';

async function graph(path, token, params = {}) {
  const url = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(json.error?.message || `erreur ${res.status}`);
  }
  return json;
}

// Valeur d'une métrique dans la réponse /insights (format v21 : data[].values[].value)
function metricValue(json, name) {
  const item = json?.data?.find((d) => d.name === name);
  const value = item?.values?.[0]?.value;
  return typeof value === 'number' ? value : 0;
}

// Insights d'une publication. Repli sur les métriques communes si la liste complète est refusée.
async function mediaInsights(media, token) {
  const isVideo = media.media_type === 'VIDEO' || media.media_product_type === 'REELS';
  const primary = isVideo ? METRICS_VIDEO : METRICS_IMAGE;
  try {
    const json = await graph(`${media.id}/insights`, token, { metric: primary });
    return { ok: true, reach: metricValue(json, 'reach'), saved: metricValue(json, 'saved'),
      shares: metricValue(json, 'shares'), interactions: metricValue(json, 'total_interactions'),
      plays: isVideo ? metricValue(json, 'plays') : 0 };
  } catch (err) {
    try {
      const json = await graph(`${media.id}/insights`, token, { metric: 'reach,saved' });
      return { ok: true, reach: metricValue(json, 'reach'), saved: metricValue(json, 'saved'),
        shares: 0, interactions: 0, plays: 0, partial: true };
    } catch {
      return { ok: false, error: err.message, reach: 0, saved: 0, shares: 0, interactions: 0, plays: 0 };
    }
  }
}

// Écrit une ligne par jour : mise à jour si elle existe, création sinon (pas de contrainte unique requise)
async function upsertDay(admin, ownerId, day, metrics) {
  const { data: rows, error: sErr } = await admin
    .from('social_stats')
    .select('owner_id')
    .eq('owner_id', ownerId)
    .eq('platform', PLATFORM)
    .eq('period_start', day);
  if (sErr) throw new Error(`lecture social_stats : ${sErr.message}`);

  const payload = { metrics, synced_at: new Date().toISOString() };
  if (rows?.length) {
    const { error } = await admin
      .from('social_stats')
      .update(payload)
      .eq('owner_id', ownerId)
      .eq('platform', PLATFORM)
      .eq('period_start', day);
    if (error) throw new Error(`mise à jour social_stats : ${error.message}`);
  } else {
    const { error } = await admin
      .from('social_stats')
      .insert([{ owner_id: ownerId, platform: PLATFORM, period_start: day, ...payload }]);
    if (error) throw new Error(`insertion social_stats : ${error.message}`);
  }
}

// Point d'entrée. Retourne un résumé pour la route stats-job.
export async function syncInstagramStats({ admin, ownerId, accountId, token }) {
  if (!accountId || !token) throw new Error('identifiants Instagram incomplets.');

  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
  const sinceUnix = Math.floor(since.getTime() / 1000);
  const untilUnix = Math.floor(Date.now() / 1000);

  // 1. Publications récentes
  const list = await graph(`${accountId}/media`, token, {
    fields: 'id,media_type,media_product_type,timestamp,like_count,comments_count',
    limit: MEDIA_LIMIT,
  });
  const medias = (list.data || []).filter((m) => new Date(m.timestamp) >= since);

  // 2. Agrégation par jour de publication
  const days = new Map();
  const bucket = (day) => {
    if (!days.has(day)) {
      days.set(day, { posts: 0, likes: 0, comments: 0, reach: 0, saved: 0, shares: 0,
        interactions: 0, plays: 0, account_reach: 0, followers: null, insights_errors: 0 });
    }
    return days.get(day);
  };

  for (const m of medias) {
    const b = bucket(String(m.timestamp).slice(0, 10));
    const ins = await mediaInsights(m, token);
    b.posts += 1;
    b.likes += m.like_count || 0;
    b.comments += m.comments_count || 0;
    b.reach += ins.reach;
    b.saved += ins.saved;
    b.shares += ins.shares;
    b.interactions += ins.interactions;
    b.plays += ins.plays;
    if (!ins.ok) b.insights_errors += 1;
  }

  // 3. Portée du compte par jour
  try {
    const acc = await graph(`${accountId}/insights`, token, {
      metric: 'reach', period: 'day', since: sinceUnix, until: untilUnix,
    });
    const values = acc.data?.find((d) => d.name === 'reach')?.values || [];
    for (const v of values) {
      const day = String(v.end_time || '').slice(0, 10);
      if (day) bucket(day).account_reach = typeof v.value === 'number' ? v.value : 0;
    }
  } catch {
    // La portée du compte est facultative : on continue sans elle
  }

  // 4. Abonnés, rattachés au jour de la synchronisation
  let followers = null;
  try {
    const acc = await graph(accountId, token, { fields: 'followers_count' });
    followers = typeof acc.followers_count === 'number' ? acc.followers_count : null;
  } catch {
    // facultatif
  }
  if (followers !== null) bucket(new Date().toISOString().slice(0, 10)).followers = followers;

  // 5. Écriture
  for (const [day, metrics] of days) {
    await upsertDay(admin, ownerId, day, metrics);
  }

  return { media: medias.length, days: days.size, followers };
}

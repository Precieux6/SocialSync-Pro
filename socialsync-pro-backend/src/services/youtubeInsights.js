// socialsync-pro-backend/src/services/youtubeInsights.js
// Synchronisation des statistiques YouTube dans social_stats (une ligne par jour).
// Source : YouTube Analytics API, sur la chaîne de l'espace. Lecture seule.
// Scope requis : https://www.googleapis.com/auth/yt-analytics.readonly (à ajouter à l'écran de consentement).
import { accessTokenFrom } from './publishers/youtube.js';

const PLATFORM = 'youtube';
const WINDOW_DAYS = 30;
const REQUEST_TIMEOUT_MS = 20_000;
const ANALYTICS_URL = 'https://youtubeanalytics.googleapis.com/v2/reports';

const fmt = (d) => d.toISOString().slice(0, 10);

// Une requête par jour n'est pas nécessaire : l'API renvoie une ligne par jour avec dimensions=day
async function report(accessToken, channelId, startDate, endDate) {
  const url = new URL(ANALYTICS_URL);
  url.searchParams.set('ids', `channel==${channelId}`);
  url.searchParams.set('startDate', startDate);
  url.searchParams.set('endDate', endDate);
  url.searchParams.set('metrics', 'views,estimatedMinutesWatched,likes,comments,shares,subscribersGained,subscribersLost');
  url.searchParams.set('dimensions', 'day');
  url.searchParams.set('sort', 'day');

  let res;
  let json;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new Error('YouTube Analytics injoignable.');
  }
  if (!res.ok || json.error) {
    throw new Error(`YouTube Analytics : ${json.error?.message || `erreur ${res.status}`}`);
  }
  return json;
}

// Écrit une ligne par jour : mise à jour si elle existe, création sinon (même logique qu'Instagram)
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

// Point d'entrée. refreshToken et channelId viennent des identifiants YouTube de l'espace.
export async function syncYouTubeStats({ admin, ownerId, channelId, refreshToken }) {
  if (!channelId || !refreshToken) throw new Error('identifiants YouTube incomplets.');

  const end = new Date();
  const start = new Date(end.getTime() - WINDOW_DAYS * 86_400_000);
  const accessToken = await accessTokenFrom(refreshToken);

  const json = await report(accessToken, channelId, fmt(start), fmt(end));
  const headers = (json.columnHeaders || []).map((h) => h.name);
  const rows = json.rows || [];

  for (const row of rows) {
    const v = Object.fromEntries(headers.map((name, i) => [name, row[i]]));
    const metrics = {
      views: Number(v.views) || 0,
      watch_minutes: Number(v.estimatedMinutesWatched) || 0,
      likes: Number(v.likes) || 0,
      comments: Number(v.comments) || 0,
      shares: Number(v.shares) || 0,
      subscribers_net: (Number(v.subscribersGained) || 0) - (Number(v.subscribersLost) || 0),
    };
    await upsertDay(admin, ownerId, String(v.day), metrics);
  }

  return { days: rows.length };
}

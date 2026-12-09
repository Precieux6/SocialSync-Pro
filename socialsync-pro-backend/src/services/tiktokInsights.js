// socialsync-pro-backend/src/services/tiktokInsights.js
// Synchronisation des statistiques TikTok dans social_stats (une ligne par jour de publication).
// TikTok ne fournit pas de série journalière : les totaux sont calculés par vidéo, puis regroupés
// par jour de publication. Chaque synchronisation recalcule les totaux : aucun doublon.
// Permission requise : video.list (à demander dans la configuration TikTok).
import { fetchVideoStats } from './publishers/tiktok.js';

const PLATFORM = 'tiktok';
const WINDOW_DAYS = 30;
const LIST_URL = 'https://open.tiktokapis.com/v2/video/list/';
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 20;
const MAX_PAGES = 10;

// Vidéos publiées par le compte, sur la fenêtre demandée
async function listVideos(accessToken) {
  const videos = [];
  let cursor = null;
  const sinceUnix = Math.floor((Date.now() - WINDOW_DAYS * 86_400_000) / 1000);

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(LIST_URL);
    url.searchParams.set('fields', 'id,create_time,title');
    const body = { max_count: PAGE_SIZE };
    if (cursor) body.cursor = cursor;

    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error?.code !== 'ok') {
      throw new Error(`TikTok : ${json.error?.message || `erreur ${res.status}`}`);
    }

    const list = json.data?.videos || [];
    for (const v of list) {
      if (v.create_time && v.create_time >= sinceUnix) videos.push(v);
    }
    // La liste est triée par date décroissante : inutile d'aller plus loin dès qu'on sort de la fenêtre
    const oldest = list.length ? list[list.length - 1].create_time : 0;
    if (!json.data?.has_more || oldest < sinceUnix) break;
    cursor = json.data.cursor;
  }
  return videos;
}

// Écrit une ligne par jour : mise à jour si elle existe, création sinon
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

// Point d'entrée. userToken : access token TikTok renouvelé (voir oauth.js).
export async function syncTikTokStats({ admin, ownerId, userToken }) {
  if (!userToken) throw new Error('jeton TikTok absent.');

  const videos = await listVideos(userToken);

  // Totaux par jour de publication
  const byDay = new Map();
  for (const v of videos) {
    const day = new Date(v.create_time * 1000).toISOString().slice(0, 10);
    const stats = await fetchVideoStats(v.id, userToken);
    const cur = byDay.get(day) || { posts: 0, views: 0, likes: 0, comments: 0, shares: 0 };
    cur.posts += 1;
    if (stats) {
      cur.views += stats.views;
      cur.likes += stats.likes;
      cur.comments += stats.comments;
      cur.shares += stats.shares;
    }
    byDay.set(day, cur);
  }

  for (const [day, metrics] of byDay) {
    await upsertDay(admin, ownerId, day, metrics);
  }

  return { videos: videos.length, days: byDay.size };
}

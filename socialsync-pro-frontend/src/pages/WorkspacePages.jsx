// socialsync-pro-frontend/src/pages/WorkspacePages.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { api, uploadFileWithProgress } from '../services/api';
import { useAuth } from '../context/AuthContext';
import CommentsManager from '../components/Comments/CommentsManager';

const WEEKLY_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 Go / 7 jours

const formatBytes = (bytes) => {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 Mo';
  const go = n / (1024 * 1024 * 1024);
  if (go >= 1) return `${go.toFixed(2)} Go`;
  return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
};

const Empty = ({ children }) => (
  <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-3xl p-12 text-center text-stone-500 text-xs font-medium">
    {children}
  </div>
);

const UploadBanner = ({ banner, onDismiss }) => {
  if (!banner) return null;
  return (
    <div
      className={`rounded-2xl border p-4 text-xs space-y-2 ${
        banner.error
          ? 'bg-red-50 border-red-200 text-red-800'
          : 'bg-[#F4EFE6] border-[#D6AC66] text-stone-800'
      }`}
    >
      <div className="flex items-center justify-between gap-2 font-bold">
        <span className="truncate">
          {banner.fileName}
          {banner.sizeLabel ? ` (${banner.sizeLabel})` : ''}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          <span>{banner.error ? 'Erreur' : `${banner.percent ?? 0} %`}</span>
          {banner.error && onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              className="text-red-700 hover:text-red-950 font-bold px-1"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {!banner.error ? (
        <>
          <div className="w-full h-2.5 bg-[#E2D5C3] rounded-full overflow-hidden">
            <div
              className="h-full bg-stone-900 transition-all duration-200"
              style={{ width: `${Math.min(100, Math.max(0, banner.percent ?? 0))}%` }}
            />
          </div>
          <p className="text-[11px] text-stone-600">{banner.stage || 'Envoi en cours...'}</p>
        </>
      ) : (
        <p className="text-[11px] font-medium text-red-700">{banner.error}</p>
      )}
    </div>
  );
};

const STATE_STYLE = {
  attente: { label: 'Rédaction en attente', cls: 'bg-stone-100 text-stone-600 border-stone-200' },
  a_valider: { label: 'À valider', cls: 'bg-amber-100 text-amber-800 border-amber-200' },
  valide: { label: 'Validé', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
};

const dateFr = (iso) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });

const wordCount = (text) => (text || '').trim().split(/\s+/).filter(Boolean).length;

export function ToFilmPage({ notify }) {
  const { activeSpace, userRole } = useAuth();
  const [videos, setVideos] = useState(null);
  const [active, setActive] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [uploadBanner, setUploadBanner] = useState(null);

  // Un relecteur consulte la liste mais ne dépose pas de vidéo (le serveur refuserait de toute façon)
  const canUpload = Boolean(userRole) && userRole !== 'Relecteur / Client';

  useEffect(() => {
    api.videos.toFilm()
      .then((r) => setVideos(r.videos || []))
      .catch((e) => { notify(e.message); setVideos([]); });
  }, [notify]);

  const deposer = async (v, file) => {
    if (!file) return;
    if (!activeSpace?.ownerId) {
      notify('Espace non déterminé : rechargez la page.');
      return;
    }
    setBusyId(v.id);
    setUploadBanner({
      fileName: file.name,
      sizeLabel: formatBytes(file.size),
      percent: 1,
      stage: 'Vérification du quota 5 Go / 7 jours...',
      error: null,
    });

    try {
      const qCheck = await api.media.quota(file.size);
      if (qCheck && qCheck.allowed === false) {
        throw new Error(
          `Quota hebdomadaire dépassé : il reste ${formatBytes(qCheck.quota?.remainingBytes)} sur 5 Go (7 jours).`
        );
      }

      // Chemin imposé par l'espace : exigé par les règles de stockage et par le backend
      const safe = file.name.replace(/[^\w.\-]+/g, '_');
      const storagePath = `${activeSpace.ownerId}/posts/${v.id}/video_${Date.now()}_${safe}`;
      const url = await uploadFileWithProgress('videos', storagePath, file, ({ percent, stage }) => {
        setUploadBanner((prev) => ({
          ...(prev || { fileName: file.name, sizeLabel: formatBytes(file.size) }),
          percent,
          stage,
          error: null,
        }));
      });

      const mediaKind = v.format === 'Vidéo courte' ? 'short' : 'long';

      await api.media.register({
        name: file.name,
        type: 'video',
        url,
        size: formatBytes(file.size),
        sizeBytes: file.size,
        postId: v.id,
        mimeType: file.type || 'video/mp4',
        mediaKind,
      });

      await api.calendar.updatePost(v.id, { video_url: url });
      setVideos((list) => list.map((x) => (x.id === v.id ? { ...x, video_url: url } : x)));
      setUploadBanner(null);
      notify('Vidéo déposée (conservation max 10 jours). Les rappels de tournage sont arrêtés.');
    } catch (e) {
      const msg = e?.message || 'Erreur lors du dépôt de la vidéo.';
      setUploadBanner({
        fileName: file.name,
        sizeLabel: formatBytes(file.size),
        percent: 0,
        stage: 'Dépôt interrompu',
        error: msg,
      });
      notify(msg);
    } finally {
      setBusyId(null);
    }
  };

  if (!videos) return <p className="text-xs text-stone-500">Chargement...</p>;

  return (
    <div className="space-y-8">
      <div className="bg-[#FAF7F2] border-2 border-[#E2D5C3] rounded-3xl p-6 shadow-sm space-y-3">
        <h2 className="text-2xl md:text-3xl font-serif font-bold text-stone-900 flex items-center gap-3">
          <i className="fa-solid fa-clapperboard text-gold-600"></i>
          <span>Vidéos à tourner ({videos.length})</span>
        </h2>
        <p className="text-xs text-stone-500">
          Triées par date de publication. Les vidéos sont conservées 10 jours maximum (quota 5 Go / semaine par équipe).
        </p>
        <UploadBanner banner={uploadBanner} onDismiss={() => setUploadBanner(null)} />
      </div>

      {videos.length === 0 ? (
        <Empty>Aucune vidéo en attente de tournage.</Empty>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {videos.map((v) => {
            const state = STATE_STYLE[v.content_state] || STATE_STYLE.attente;
            const busy = busyId === v.id;
            return (
              <div key={v.id} className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-3xl p-6 space-y-3 shadow-sm flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-2">
                    <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-amber-700 text-white">{v.format}</span>
                    <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full border ${state.cls}`}>{state.label}</span>
                    {v.video_url && (
                      <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full border bg-sky-100 text-sky-800 border-sky-200">Vidéo déposée</span>
                    )}
                  </div>
                  <p className="text-sm font-serif font-bold text-stone-900 leading-snug line-clamp-3">{v.title}</p>
                  <p className="text-xs text-stone-500 capitalize">{dateFr(v.release_date)}</p>
                  <p className="text-[11px] text-stone-500">
                    {v.script ? `Script : ${wordCount(v.script)} mots` : 'Script non encore rédigé'}
                  </p>
                </div>
                <div className="pt-3 border-t border-[#E2D5C3] flex items-center justify-between gap-3">
                  {canUpload ? (
                    <label
                      className={`text-xs font-bold text-stone-800 bg-[#F4EFE6] border border-[#E2D5C3] px-3 py-1.5 rounded-xl cursor-pointer hover:bg-[#E8DFC9] ${busy ? 'opacity-50 pointer-events-none' : ''}`}
                    >
                      {busy ? 'Envoi...' : v.video_url ? 'Remplacer la vidéo' : 'Déposer la vidéo'}
                      <input
                        type="file"
                        accept="video/*"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          deposer(v, file);
                        }}
                      />
                    </label>
                  ) : (
                    <span className="text-[11px] text-stone-400 italic">Consultation seule</span>
                  )}
                  <button
                    onClick={() => setActive(v)}
                    className="font-bold text-gold-700 hover:text-stone-900 text-xs"
                  >
                    Consulter le script &gt;
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {active && (
        <div className="fixed inset-0 z-50 bg-stone-900/60 flex items-center justify-center p-4">
          <div className="bg-[#FAF7F2] border-2 border-[#D6AC66] w-full max-w-2xl rounded-3xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="font-serif font-bold text-stone-900">{active.title}</h3>
              <button onClick={() => setActive(null)} className="text-stone-400 hover:text-stone-900 text-xl px-2">×</button>
            </div>
            <div className="bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-4 text-xs whitespace-pre-line max-h-96 overflow-y-auto leading-relaxed">
              {active.script || "Le script n'est pas encore rédigé. Il sera généré environ une semaine avant la date de publication."}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function MediaPage({ notify }) {
  const { activeSpace, userRole } = useAuth();
  const [items, setItems] = useState(null);
  const [cacheItems, setCacheItems] = useState([]);
  const [quota, setQuota] = useState({
    usedBytes: 0,
    limitBytes: WEEKLY_QUOTA_BYTES,
    remainingBytes: WEEKLY_QUOTA_BYTES,
  });
  const [uploading, setUploading] = useState(false);
  const [uploadBanner, setUploadBanner] = useState(null);

  const canWrite = Boolean(userRole) && userRole !== 'Relecteur / Client';

  const load = useCallback(async () => {
    const r = await api.media.list();
    setItems(r.media || []);
    setCacheItems(r.cache || []);
    if (r?.quota) setQuota(r.quota);
  }, []);

  useEffect(() => {
    load().catch((e) => { notify(e.message); setItems([]); });
  }, [load, notify]);

  const onUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!activeSpace?.ownerId) {
      notify('Espace non déterminé : rechargez la page.');
      return;
    }
    const type = file.type.startsWith('video/') ? 'video' : file.type.startsWith('image/') ? 'image' : null;
    if (!type) {
      notify('Formats acceptés : image ou vidéo.');
      return;
    }
    setUploading(true);
    setUploadBanner({
      fileName: file.name,
      sizeLabel: formatBytes(file.size),
      percent: 1,
      stage: type === 'video' ? 'Vérification du quota 5 Go / 7 jours...' : 'Préparation du fichier...',
      error: null,
    });

    try {
      if (type === 'video') {
        const qCheck = await api.media.quota(file.size);
        if (qCheck?.quota) setQuota(qCheck.quota);
        if (qCheck && qCheck.allowed === false) {
          throw new Error(
            `Quota hebdomadaire dépassé : il reste ${formatBytes(qCheck.quota?.remainingBytes)} sur 5 Go (7 jours).`
          );
        }
      }

      const safe = file.name.replace(/[^\w.\-]+/g, '_');
      const bucket = type === 'video' ? 'videos' : 'media';
      const storagePath = `${activeSpace.ownerId}/${Date.now()}-${safe}`;
      const url = await uploadFileWithProgress(bucket, storagePath, file, ({ percent, stage }) => {
        setUploadBanner((prev) => ({
          ...(prev || { fileName: file.name, sizeLabel: formatBytes(file.size) }),
          percent,
          stage,
          error: null,
        }));
      });

      await api.media.register({
        name: file.name,
        type,
        url,
        size: formatBytes(file.size),
        sizeBytes: file.size,
        mimeType: file.type || null,
        mediaKind: type === 'video' ? 'video' : 'image',
      });
      setUploadBanner(null);
      notify('Média ajouté à la médiathèque.');
      await load();
    } catch (err) {
      const msg = err?.message || 'Erreur lors du téléversement.';
      setUploadBanner({
        fileName: file.name,
        sizeLabel: formatBytes(file.size),
        percent: 0,
        stage: 'Téléversement interrompu',
        error: msg,
      });
      notify(msg);
    } finally {
      setUploading(false);
    }
  };

  const handleCopyMediaLink = async (m) => {
    try {
      let targetUrl = m.url;
      if (m.type === 'video' && api.media?.signedUrl) {
        const res = await api.media.signedUrl({ url: m.url, type: 'video', expiresIn: 600 });
        if (res?.signedUrl) targetUrl = res.signedUrl;
      }
      await navigator.clipboard?.writeText(targetUrl);
      notify(m.type === 'video' ? 'Lien temporaire (10 min) copié.' : 'Lien copié.');
    } catch {
      notify('Impossible de copier le lien.');
    }
  };

  if (!items) return <p className="text-xs text-stone-500">Chargement...</p>;

  const usagePercent = Math.min(
    100,
    Math.round(((quota.usedBytes || 0) / (quota.limitBytes || WEEKLY_QUOTA_BYTES)) * 100)
  );

  return (
    <div className="space-y-6">
      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3] flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-2xl font-serif font-bold text-stone-900">Médiathèque</h2>
          <p className="text-xs text-stone-500">
            Visuels et vidéos prêts à être utilisés · Quota vidéos : {formatBytes(quota.usedBytes)} / {formatBytes(quota.limitBytes)} sur 7 jours (purge auto sous 10 jours).
          </p>
          <div className="w-full max-w-sm bg-[#E8DFC9] h-2 rounded-full overflow-hidden mt-2">
            <div className="bg-stone-900 h-full transition-all" style={{ width: `${usagePercent}%` }} />
          </div>
        </div>
        {canWrite ? (
          <label className={`bg-stone-900 hover:bg-stone-800 text-amber-200 text-xs font-bold px-5 py-3 rounded-2xl cursor-pointer shadow flex items-center gap-2 ${uploading ? 'opacity-50 pointer-events-none' : ''}`}>
            <i className="fa-solid fa-cloud-arrow-up text-gold-400"></i>
            <span>{uploading && uploadBanner ? `Envoi (${uploadBanner.percent ?? 0} %)...` : 'Téléverser un fichier'}</span>
            <input type="file" accept="image/*,video/*" onChange={onUpload} className="hidden" />
          </label>
        ) : (
          <span className="text-[11px] text-stone-400 italic">Consultation seule</span>
        )}
      </div>

      <UploadBanner banner={uploadBanner} onDismiss={() => setUploadBanner(null)} />

      {cacheItems.length > 0 && (
        <div className="bg-[#FAF7F2] p-5 rounded-3xl border border-[#E2D5C3] space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-serif font-bold text-sm text-stone-900">
              Cache vidéos d'équipe ({cacheItems.length}) — Expiration auto 10 jours
            </h3>
            <span className="text-[11px] text-stone-500">
              Reste disponible : {formatBytes(quota.remainingBytes)}
            </span>
          </div>
          <div className="divide-y divide-[#E2D5C3] text-xs">
            {cacheItems.map((c) => (
              <div key={c.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="truncate">
                  <span className="font-bold text-stone-900">{c.file_name}</span>
                  <span className="text-stone-500 ml-2">({formatBytes(c.size_bytes)})</span>
                </div>
                <span className="text-[11px] text-stone-600 shrink-0">
                  Expire le {new Date(c.expires_at).toLocaleDateString('fr-FR')}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {items.length === 0 ? (
        <Empty>Aucun média dans la médiathèque pour l'instant.</Empty>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {items.map((m) => (
            <div key={m.id} className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-3xl p-5 space-y-4 shadow-sm">
              <div className="w-full h-40 bg-stone-900 rounded-2xl overflow-hidden flex items-center justify-center relative">
                {m.type === 'image' ? (
                  <img src={m.url} alt={m.name} className="w-full h-full object-cover" />
                ) : (
                  <i className="fa-solid fa-video text-3xl text-amber-200"></i>
                )}
                {m.size && (
                  <span className="absolute top-3 right-3 bg-stone-900/80 text-amber-200 text-[10px] px-2.5 py-1 rounded-full font-bold">{m.size}</span>
                )}
              </div>
              <div className="flex items-center justify-between">
                <span className="font-serif font-bold text-xs text-stone-900 truncate max-w-[180px]">{m.name}</span>
                <button
                  onClick={() => handleCopyMediaLink(m)}
                  className="text-gold-700 hover:text-stone-900 text-xs font-bold"
                  title="Copier le lien"
                >
                  <i className="fa-regular fa-copy"></i>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function CommentsPage({ notify }) {
  const [comments, setComments] = useState(null);

  useEffect(() => {
    api.comments.list()
      .then((r) => setComments(r.comments))
      .catch((e) => { notify(e.message); setComments([]); });
  }, [notify]);

  if (!comments) return <p className="text-xs text-stone-500">Chargement...</p>;
  return <CommentsManager comments={comments} triggerNotification={notify} />;
}

export function AnalyticsPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    api.analytics.get().then(setData).catch((e) => setError(e.message));
  }, []);

  if (error) return <Empty>Impossible de charger les statistiques : {error}</Empty>;
  if (!data) return <p className="text-xs text-stone-500">Chargement...</p>;

  return (
    <div className="space-y-6">
      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3]">
        <h2 className="text-2xl font-serif font-bold text-stone-900">Mes statistiques</h2>
        <p className="text-xs text-stone-500 mt-1">
          {data.lastSync ? `Dernière synchronisation : ${new Date(data.lastSync).toLocaleString('fr-FR')}` : 'Synchronisation non effectuée'}
        </p>
      </div>

      {!data.hasData ? (
        <Empty>
          Aucune statistique pour le moment. Les données apparaîtront ici après la première synchronisation de vos comptes réseaux.
        </Empty>
      ) : (
        <div className="bg-[#FAF7F2] rounded-3xl border border-[#E2D5C3] overflow-hidden shadow-sm overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#F4EFE6] text-stone-600 border-b border-[#E2D5C3]">
                <th className="p-3.5 font-bold">Plateforme</th>
                <th className="p-3.5 font-bold">Période</th>
                <th className="p-3.5 font-bold">Indicateurs</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2D5C3] text-stone-700">
              {data.stats.map((s, idx) => (
                <tr key={`${s.platform}-${s.period_start}-${idx}`}>
                  <td className="p-3.5 font-bold text-stone-900 capitalize">{s.platform}</td>
                  <td className="p-3.5">{s.period_start}</td>
                  <td className="p-3.5">
                    {Object.entries(s.metrics || {}).map(([k, v]) => `${k} : ${v}`).join(' · ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

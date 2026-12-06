// socialsync-pro-frontend/src/components/calendar/ShortsPanel.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../services/api';

const POLL_MS = 5000;

const STATUS = {
  queued: { label: 'En file d\'attente', style: 'bg-amber-100 text-amber-800 border-amber-200' },
  running: { label: 'Découpe en cours', style: 'bg-amber-100 text-amber-800 border-amber-200' },
  done: { label: 'Terminé', style: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  failed: { label: 'Échec', style: 'bg-red-100 text-red-700 border-red-200' },
};

const formatDuration = (sec) => {
  if (!Number.isFinite(sec)) return '';
  if (sec < 60) return `${sec} s`;
  return `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, '0')} s`;
};

// Découpe d'une « Vidéo long format » en deux shorts. Visible pour tous les rédacteurs.
export default function ShortsPanel({ postId, hasVideo, canEdit, notify }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.shorts.list(postId);
      setData(r);
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [postId]);

  useEffect(() => {
    load();
  }, [load]);

  // Rafraîchissement tant qu'un job est en cours
  const active = Boolean(data?.active);
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  const start = async () => {
    setStarting(true);
    try {
      await api.shorts.start(postId);
      notify('Découpe lancée. Les shorts apparaîtront en brouillon à valider.');
      await load();
    } catch (e) {
      notify(e.message);
    } finally {
      setStarting(false);
    }
  };

  if (error) {
    return (
      <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex items-center justify-between gap-3">
        <span>Découpe indisponible : {error}</span>
        <button onClick={load} className="px-3 py-1.5 rounded-lg bg-white border border-red-200 font-bold">Réessayer</button>
      </div>
    );
  }

  if (!data) return <p className="text-xs text-stone-500">Chargement des découpes...</p>;

  const latest = data.jobs?.[0] || null;
  const disabled = !canEdit || !hasVideo || active || starting;

  return (
    <section className="rounded-2xl border border-[#E2D5C3] bg-[#F4EFE6]/70 p-4 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <label className="text-xs font-bold uppercase tracking-wider text-stone-800 block">Shorts depuis cette vidéo</label>
          <span className="text-[10px] text-stone-500">
            Deux temps forts choisis par l'IA, créés en brouillon (mercredi et samedi), sur les 4 réseaux.
          </span>
        </div>
        {canEdit && (
          <button
            type="button"
            onClick={start}
            disabled={disabled}
            title={
              !hasVideo ? 'Déposez d\'abord la vidéo'
                : active ? 'Une découpe est déjà en cours'
                : undefined
            }
            className="px-4 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 disabled:opacity-50 whitespace-nowrap"
          >
            {starting ? 'Lancement...' : 'Créer les shorts 🎬'}
          </button>
        )}
      </div>

      {latest && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`px-2 py-0.5 rounded-full border font-bold ${STATUS[latest.status]?.style || ''}`}>
              {STATUS[latest.status]?.label || latest.status}
            </span>
            <span className="text-stone-500">
              {new Date(latest.created_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}
            </span>
            {latest.status === 'done' && latest.result && (
              <span className="text-stone-700">
                {latest.result.created} créé(s) · {latest.result.replaced} remplacé(s) · {latest.result.alreadyDone} déjà présent(s)
                {latest.result.conflicts > 0 && ` · ${latest.result.conflicts} conflit(s) ignoré(s)`}
                {latest.result.durationSec ? ` · ${formatDuration(latest.result.durationSec)}` : ''}
              </span>
            )}
          </div>
          {latest.status === 'failed' && latest.error && (
            <p className="text-[11px] text-red-700">{latest.error}</p>
          )}
          {active && (
            <p className="text-[11px] text-stone-600">
              Le traitement prend plusieurs minutes (analyse, découpe, rédaction). Cette page se met à jour seule.
            </p>
          )}
        </div>
      )}

      {!hasVideo && (
        <p className="text-[11px] text-stone-500 italic">Aucune vidéo déposée : la découpe est disponible après le dépôt.</p>
      )}
    </section>
  );
}

// socialsync-pro-frontend/src/components/calendar/ShortsPanel.jsx
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';

const POLL_MS = 3000;
const WEEKDAYS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

const STATUS = {
  queued: { label: 'En file d\'attente', style: 'bg-amber-100 text-amber-800 border-amber-200' },
  running: { label: 'En cours', style: 'bg-amber-100 text-amber-800 border-amber-200' },
  done: { label: 'Terminé', style: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  failed: { label: 'Échec', style: 'bg-red-100 text-red-700 border-red-200' },
};

const LEVEL_STYLE = {
  info: 'text-stone-600',
  warn: 'text-amber-700',
  error: 'text-red-700 font-bold',
};

const formatDateTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'medium' });
};

const formatTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

const summaryOf = (result) => {
  if (!result || typeof result !== 'object') return null;
  const parts = [
    `${result.created ?? 0} créé(s)`,
    `${result.replaced ?? 0} remplacé(s)`,
    `${result.alreadyDone ?? 0} déjà présent(s)`,
  ];
  if (result.conflicts > 0) parts.push(`${result.conflicts} ignoré(s)`);
  return parts.join(' · ');
};

// « mercredi et samedi », « lundi, mercredi et vendredi »
const joinDays = (days) => {
  if (days.length <= 1) return days.join('');
  return `${days.slice(0, -1).join(', ')} et ${days[days.length - 1]}`;
};

// Description lisible du plan de l'espace
const describePlan = (plan) => {
  if (!plan?.slots?.length) return "selon la configuration de l'espace (Mon profil)";
  const days = [...plan.slots]
    .sort((a, b) => a.weekday - b.weekday)
    .map((s) => WEEKDAYS[s.weekday]);
  return `${plan.slots.length} short(s) par vidéo, prévus ${joinDays(days)}`;
};

// Découpe d'une « Vidéo long format » en shorts, avec progression en direct.
export default function ShortsPanel({ postId, hasVideo, canEdit, notify, onFinished }) {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [plan, setPlan] = useState(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState(null);
  const [showLog, setShowLog] = useState(false);
  const wasActive = useRef(false);

  const load = useCallback(async () => {
    try {
      const r = await api.shorts.list(postId);
      setData(r);
      setLoadError(null);
      return r;
    } catch (e) {
      setLoadError(e.message);
      return null;
    }
  }, [postId]);

  useEffect(() => {
    load();
  }, [load]);

  // Plan de l'espace, pour le texte d'introduction (non renvoyé aux membres autres que le propriétaire)
  useEffect(() => {
    api.profile.get()
      .then((r) => setPlan(r.settings?.shorts_plan ?? null))
      .catch(() => setPlan(null));
  }, []);

  const active = Boolean(data?.active);

  // Relecture du statut toutes les 3 secondes tant qu'un job est en cours
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  // Fin d'un job : rechargement de la publication parente
  useEffect(() => {
    if (wasActive.current && !active && onFinished) onFinished();
    wasActive.current = active;
  }, [active, onFinished]);

  const start = async () => {
    if (starting || active) return;
    setStarting(true);
    setStartError(null);
    try {
      await api.shorts.start(postId);
      notify('Découpe lancée. La progression s\'affiche ci-dessous.');
      await load();
    } catch (e) {
      setStartError(e.message);
      notify(e.message);
    } finally {
      setStarting(false);
    }
  };

  if (loadError && !data) {
    return (
      <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex items-center justify-between gap-3">
        <span>Découpe indisponible : {loadError}</span>
        <button type="button" onClick={load} className="px-3 py-1.5 rounded-lg bg-white border border-red-200 font-bold">
          Réessayer
        </button>
      </div>
    );
  }

  if (!data) return <p className="text-xs text-stone-500">Chargement des découpes...</p>;

  const current = data.current || null;
  const latest = data.jobs?.[0] || null;
  const disabled = !canEdit || !hasVideo || active || starting;
  const percent = current ? Math.max(0, Math.min(100, Number(current.progress) || 0)) : 0;
  const isFailed = latest?.status === 'failed';
  const isDone = latest?.status === 'done';
  const barColor = isFailed ? 'bg-red-600' : isDone ? 'bg-emerald-600' : 'bg-stone-900';
  const lastEvent = current?.events?.length ? current.events[current.events.length - 1] : null;

  return (
    <section className="rounded-2xl border border-[#E2D5C3] bg-[#F4EFE6]/70 p-4 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <label className="text-xs font-bold uppercase tracking-wider text-stone-800 block">
            Shorts depuis cette vidéo
          </label>
          <span className="text-[10px] text-stone-500">
            Temps forts choisis par l'IA ({describePlan(plan)}), créés en brouillon sur les 4 réseaux.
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

      {startError && <p className="text-[11px] text-red-700">Lancement impossible : {startError}</p>}

      {latest && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`px-2 py-0.5 rounded-full border font-bold ${STATUS[latest.status]?.style || 'bg-stone-100 text-stone-700 border-stone-200'}`}>
              {STATUS[latest.status]?.label || latest.status}
            </span>
            <span className="text-stone-500">{formatDateTime(latest.created_at)}</span>
            {isDone && latest.result && <span className="text-stone-700">{summaryOf(latest.result)}</span>}
          </div>

          {(active || isFailed) && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-bold text-stone-800">
                <span>Progression</span>
                <span className="tabular-nums">{percent} %</span>
              </div>
              <div className="w-full h-2.5 bg-[#E8DFC9] rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-500 ease-out ${barColor}`}
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>
          )}

          {active && (
            <p className="text-[12px] text-stone-800 bg-white border border-[#E2D5C3] rounded-lg px-3 py-2">
              <strong>En cours :</strong> {current?.step || 'préparation'}
              {lastEvent && (
                <span className="block text-[10px] text-stone-500 mt-0.5">
                  {formatTime(lastEvent.at)} · {lastEvent.message}
                </span>
              )}
            </p>
          )}

          {isFailed && (
            <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-800 space-y-1">
              <p><strong>Échec à l'étape :</strong> {latest.failed_step || current?.failedStep || 'inconnue'}</p>
              <p>{latest.error}</p>
              <p className="text-[10px] text-red-700">Corrigez la cause, puis relancez la découpe.</p>
            </div>
          )}

          {current?.events?.length > 0 && (
            <div>
              <button
                type="button"
                onClick={() => setShowLog((v) => !v)}
                className="text-[11px] font-bold text-stone-700 hover:text-stone-900 underline underline-offset-2"
              >
                {showLog ? 'Masquer le journal' : `Voir le journal (${current.events.length})`}
              </button>
              {showLog && (
                <ol className="mt-2 max-h-56 overflow-y-auto bg-white border border-[#E2D5C3] rounded-lg divide-y divide-[#E2D5C3]">
                  {current.events.map((e, i) => (
                    <li key={`${e.at}-${i}`} className={`px-3 py-1.5 text-[11px] ${LEVEL_STYLE[e.level] || 'text-stone-600'}`}>
                      <span className="text-stone-400 tabular-nums mr-2">{formatTime(e.at)}</span>
                      {e.message}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </div>
      )}

      {!hasVideo && (
        <p className="text-[11px] text-stone-500 italic">
          Aucune vidéo déposée : la découpe est disponible après le dépôt.
        </p>
      )}
    </section>
  );
}

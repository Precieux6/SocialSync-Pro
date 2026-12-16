// socialsync-pro-frontend/src/components/calendar/AiProgressPanel.jsx
// Suivi en direct de la rédaction d'une semaine : pourcentage, étape en cours, verdict de cohérence,
// et actions (arrêter, reprendre, couper la clé).
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../services/api';

const POLL_MS = 3000;

const STATUS = {
  en_cours: { label: 'En cours', cls: 'text-amber-700' },
  en_attente: { label: 'En attente', cls: 'text-stone-600' },
  termine: { label: 'Terminée', cls: 'text-emerald-700' },
  arrete: { label: 'Arrêtée par vous', cls: 'text-stone-700' },
  arret_auto: { label: 'Arrêt automatique', cls: 'text-red-700' },
  inactif: { label: 'Aucune rédaction', cls: 'text-stone-500' },
};

// Verdict lisible : la rédaction évolue-t-elle dans le bon sens ?
const verdictOf = (p) => {
  if (p.rejected > 0) {
    return { text: `Attention : ${p.rejected} contenu(s) non conforme(s) au sujet.`, cls: 'text-red-700' };
  }
  if (p.verified > 0) {
    return { text: 'Sur la bonne voie : les contenus contrôlés sont conformes au sujet.', cls: 'text-emerald-700' };
  }
  return null;
};

export default function AiProgressPanel({
  weekStart,
  isOwner,
  notify,
  refreshKey = 0,
  onResume = null,
  onStopped = null,
}) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.calendar.progress(weekStart).then(setData).catch(() => {});
  }, [weekStart]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const running = Boolean(data?.canStop);
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  if (!data?.requestedAt) return null;

  const p = data.progress;
  const st = STATUS[p.status] || STATUS.inactif;
  const verdict = verdictOf(p);
  const lastEvents = (p.events || []).slice(-3).reverse();
  const stoppable = p.status === 'en_cours' || p.status === 'en_attente';
  const resumable = p.status === 'arrete' || p.status === 'arret_auto';

  const stop = async () => {
    setBusy(true);
    try {
      await api.calendar.stopWeek(weekStart);
      notify('Rédaction arrêtée. Aucun nouvel appel ne sera lancé.');
      load();
      if (onStopped) onStopped();
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  const cutKey = async () => {
    if (!window.confirm("Couper la clé Claude ? L'IA ne sera plus appelée pour cet espace, et la rédaction automatique sera désactivée.")) {
      return;
    }
    setBusy(true);
    try {
      await api.profile.cutAi();
      notify('Clé coupée. Plus aucun appel ne sera lancé.');
      load();
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white border border-[#E2D5C3] rounded-2xl p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className={`font-bold ${st.cls}`}>{st.label} · {p.percent} %</span>
        <span className="text-stone-600">
          {p.written} / {p.planned} contenu(s) · {p.usage?.calls ?? 0} appel(s) IA
        </span>
        <div className="flex flex-wrap gap-2">
          {stoppable && (
            <button
              type="button"
              onClick={stop}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-700 font-bold disabled:opacity-50"
            >
              Arrêter la rédaction
            </button>
          )}
          {resumable && onResume && (
            <button
              type="button"
              onClick={onResume}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 font-bold disabled:opacity-50"
            >
              Reprendre
            </button>
          )}
          {isOwner && (
            <button
              type="button"
              onClick={cutKey}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg bg-stone-900 text-amber-200 font-bold disabled:opacity-50"
            >
              Couper la clé
            </button>
          )}
        </div>
      </div>

      <div className="w-full h-2.5 bg-[#E8DFC9] rounded-full overflow-hidden">
        <div
          className="h-full bg-stone-900 transition-all duration-500"
          style={{ width: `${p.percent}%` }}
        />
      </div>

      {p.current && (
        <p className="text-[11px] text-stone-800">
          En cours : <strong>{p.current}</strong>
        </p>
      )}
      {p.reason && !stoppable && (
        <p className="text-[11px] text-stone-600">{p.reason}</p>
      )}
      {verdict && <p className={`text-[11px] font-bold ${verdict.cls}`}>{verdict.text}</p>}

      {lastEvents.map((e, i) => (
        <p
          key={`${e.at}-${i}`}
          className={`text-[10px] ${
            e.level === 'error' ? 'text-red-700' : e.level === 'warn' ? 'text-amber-700' : 'text-stone-500'
          }`}
        >
          {new Date(e.at).toLocaleTimeString('fr-FR')} · {e.message}
        </p>
      ))}
    </div>
  );
}

// socialsync-pro-frontend/src/components/calendar/AiProgressPanel.jsx
// Suivi de la rédaction d'une semaine : pourcentage, étape en cours, éléments mis de côté,
// et actions (suspendre, reprendre, couper la clé). La rédaction continue côté serveur
// même si cette fenêtre est fermée : le panneau ne fait qu'afficher l'état.
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../services/api';

const POLL_MS = 3000;

const STATUS = {
  en_cours: { label: 'En cours', cls: 'text-amber-700' },
  en_attente: { label: 'En attente', cls: 'text-stone-600' },
  termine: { label: 'Terminée', cls: 'text-emerald-700' },
  arrete: { label: 'Suspendue', cls: 'text-stone-700' },
  arret_auto: { label: 'Arrêt automatique', cls: 'text-red-700' },
  inactif: { label: 'Aucune rédaction', cls: 'text-stone-500' },
};

const LEVEL_CLS = {
  error: 'text-red-700',
  warn: 'text-amber-700',
  info: 'text-stone-500',
};

export default function AiProgressPanel({ weekStart, isOwner, notify, refreshKey = 0 }) {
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
  const skipped = Object.keys(p.skipped || {});
  const events = (p.events || []).slice(-6).reverse();
  const suspendable = p.status === 'en_cours' || p.status === 'en_attente';
  const resumable = p.status === 'arrete' || p.status === 'arret_auto';

  const suspend = async () => {
    setBusy(true);
    try {
      await api.calendar.stopWeek(weekStart);
      notify('Rédaction suspendue. Rien ne sera plus écrit tant que vous ne la reprenez pas.');
      load();
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  const resume = async () => {
    setBusy(true);
    try {
      await api.calendar.resumeWeek(weekStart);
      notify('Rédaction reprise. Elle continue même si vous fermez cette page.');
      load();
      // Un premier pas immédiat ; la suite est assurée par le serveur
      api.ai.generateWeek(weekStart).catch(() => {});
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
          {p.written} / {p.planned} contenu(s) terminé(s) · {p.usage?.calls ?? 0} appel(s) IA
          {p.relaunches ? ` · relance ${p.relaunches}/2` : ''}
        </span>
        <div className="flex flex-wrap gap-2">
          {suspendable && (
            <button
              type="button"
              onClick={suspend}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-700 font-bold disabled:opacity-50"
            >
              Suspendre
            </button>
          )}
          {resumable && (
            <button
              type="button"
              onClick={resume}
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

      {skipped.length > 0 && (
        <p className="text-[11px] font-bold text-red-700">
          {skipped.length} élément(s) mis de côté après correction automatique. Ils seront repris dans la relance suivante.
        </p>
      )}

      {p.reason && !suspendable && (
        <p className="text-[11px] text-stone-600">{p.reason}</p>
      )}

      {events.map((e, i) => (
        <p key={`${e.at}-${i}`} className={`text-[10px] ${LEVEL_CLS[e.level] || 'text-stone-500'}`}>
          {new Date(e.at).toLocaleTimeString('fr-FR')} · {e.message}
        </p>
      ))}
    </div>
  );
}

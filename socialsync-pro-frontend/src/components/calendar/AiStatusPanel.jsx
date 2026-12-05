// socialsync-pro-frontend/src/components/calendar/AiStatusPanel.jsx
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import { shortDate } from '../../utils/calendarGrid';

const POLL_MS = 3000;
const DAY_NAMES = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);

// Panneau de statut d'une semaine.
// Réduit par défaut (barre + compte + erreurs), « Détails » ouvre le jour par jour, la clé et les erreurs.
// Se rafraîchit tant que la semaine est en cours (busy : rédaction manuelle ; inProgress : file serveur).
export default function AiStatusPanel({ weekStart, notify, autoGenerate = null, busy = false, canCheckKey = true }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [checking, setChecking] = useState(false);
  const [keyResult, setKeyResult] = useState(null);
  const wasBusy = useRef(busy);

  const load = useCallback(async () => {
    try {
      const r = await api.ai.status(weekStart);
      setStatus(r);
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [weekStart]);

  useEffect(() => {
    load();
  }, [load]);

  // Une dernière lecture dès que la rédaction manuelle se termine
  useEffect(() => {
    if (wasBusy.current && !busy) load();
    wasBusy.current = busy;
  }, [busy, load]);

  const live = busy || Boolean(status?.inProgress);
  useEffect(() => {
    if (!live) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [live, load]);

  const testKey = async () => {
    setChecking(true);
    setKeyResult(null);
    try {
      const r = await api.ai.checkKey();
      setKeyResult({ ok: true, text: `Clé valide · réponse en ${r.latencyMs} ms` });
    } catch (e) {
      setKeyResult({ ok: false, text: e.message });
    } finally {
      setChecking(false);
    }
  };

  if (error) {
    return (
      <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex items-center justify-between gap-3">
        <span>Statut IA indisponible : {error}</span>
        <button onClick={load} className="px-3 py-1 rounded-lg bg-white border border-red-200 font-bold">
          Réessayer
        </button>
      </div>
    );
  }

  if (!status) return <p className="text-[11px] text-stone-500">Chargement du statut IA...</p>;

  const { summary, days, failedPosts, inProgress, key, reference } = status;
  const globalPct = pct(summary.ready, summary.total);
  const barColor = summary.failed > 0 ? 'bg-red-600' : 'bg-stone-900';

  // Aucune publication à rédiger dans cette semaine : rien à afficher
  if (summary.total === 0) return null;

  return (
    <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-700">
          <span className="text-[10px] font-bold uppercase tracking-wider text-gold-700">
            Semaine du {shortDate(weekStart)}
          </span>
          <span>
            {summary.ready} prête(s) sur {summary.total}
            {summary.remaining > 0 && ` · ${summary.remaining} restante(s)`}
          </span>
          {summary.failed > 0 && (
            <span className="font-bold text-red-700">{summary.failed} en erreur</span>
          )}
          {live && <span className="font-bold text-amber-700">rédaction en cours</span>}
        </div>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="px-2.5 py-1 rounded-lg bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-[11px] font-bold"
        >
          {expanded ? 'Réduire' : 'Détails'}
        </button>
      </div>

      <div className="w-full h-2 bg-[#E8DFC9] rounded-full overflow-hidden">
        <div
          className={`h-full transition-all duration-500 ${barColor}`}
          style={{ width: `${globalPct}%` }}
        />
      </div>

      {expanded && (
        <div className="space-y-3 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2 text-[11px]">
              <span className={`px-2 py-0.5 rounded-full border font-bold ${key.configured && key.readable ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'}`}>
                Clé Claude : {!key.configured ? 'absente' : key.readable ? 'valide' : 'illisible'}
              </span>
              <span className={`px-2 py-0.5 rounded-full border font-bold ${reference ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'}`}>
                Calendrier de référence : {reference ? 'importé' : 'absent'}
              </span>
              {autoGenerate !== null && (
                <span className="px-2 py-0.5 rounded-full border bg-[#F4EFE6] border-[#E2D5C3] text-stone-700 font-bold">
                  Rédaction automatique : {autoGenerate ? 'activée' : 'désactivée'}
                </span>
              )}
            </div>
            {canCheckKey && (
              <button
                type="button"
                onClick={testKey}
                disabled={checking}
                className="px-3 py-1.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold disabled:opacity-50"
              >
                {checking ? 'Test...' : 'Tester la clé'}
              </button>
            )}
          </div>

          {keyResult && (
            <p className={`text-xs ${keyResult.ok ? 'text-emerald-700' : 'text-red-700'}`}>{keyResult.text}</p>
          )}

          <div className="grid grid-cols-7 gap-1.5">
            {days.map((d, i) => {
              const done = d.total > 0 && d.ready === d.total;
              return (
                <div key={d.date} className="rounded-lg border border-[#E2D5C3] bg-white p-1.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[9px] font-bold uppercase text-stone-500">{DAY_NAMES[i]}</span>
                    <span className={`text-[9px] font-bold ${done ? 'text-emerald-700' : 'text-stone-600'}`}>
                      {d.ready}/{d.total}
                    </span>
                  </div>
                  <div className="w-full h-1.5 bg-[#E8DFC9] rounded-full overflow-hidden">
                    <div
                      className={`h-full transition-all duration-500 ${d.failed > 0 ? 'bg-red-600' : done ? 'bg-emerald-600' : 'bg-amber-500'}`}
                      style={{ width: `${pct(d.ready, d.total)}%` }}
                    />
                  </div>
                  {d.failed > 0 && <span className="block text-[9px] font-bold text-red-700">{d.failed} erreur(s)</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {failedPosts.length > 0 && (
        <div className="space-y-1.5">
          {failedPosts.map((f) => (
            <div key={f.id} className="p-2 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-800">
              <span className="font-bold">{shortDate(f.date)} · {f.format}</span> : {f.error}
            </div>
          ))}
          <p className="text-[10px] text-stone-500">
            Corrigez la cause puis relancez « Rédiger » sur cette semaine.
          </p>
        </div>
      )}
    </div>
  );
}

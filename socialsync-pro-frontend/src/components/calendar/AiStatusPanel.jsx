// socialsync-pro-frontend/src/components/calendar/AiStatusPanel.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../services/api';
import { addDays, startOfWeek, todayIso, shortDate } from '../../utils/calendarGrid';

const POLL_MS = 4000;

const DAY_NAMES = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);

export default function AiStatusPanel({ notify, autoGenerate }) {
  const weekStart = addDays(startOfWeek(todayIso()), 7);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [checking, setChecking] = useState(false);
  const [keyResult, setKeyResult] = useState(null);

  const load = useCallback(async () => {
    try {
      const r = await api.ai.status(weekStart);
      setStatus(r);
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [weekStart]);

  // Rafraîchissement régulier tant que la semaine est en cours de rédaction, et au chargement
  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!status?.inProgress) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [status?.inProgress, load]);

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
      <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex items-center justify-between gap-3">
        <span>Statut IA indisponible : {error}</span>
        <button onClick={load} className="px-3 py-1.5 rounded-lg bg-white border border-red-200 font-bold">
          Réessayer
        </button>
      </div>
    );
  }

  if (!status) return <p className="text-xs text-stone-500">Chargement du statut IA...</p>;

  const { summary, days, failedPosts, inProgress, key, reference } = status;
  const globalPct = pct(summary.ready, summary.total);

  return (
    <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-gold-700">
            Rédaction de la semaine du {shortDate(weekStart)}
          </p>
          <p className="text-xs text-stone-700 mt-0.5">
            {summary.ready} prête(s) sur {summary.total} · {summary.remaining} restante(s)
            {summary.failed > 0 && <span className="text-red-700 font-bold"> · {summary.failed} en erreur</span>}
            {inProgress && <span className="text-amber-700 font-bold"> · rédaction en cours</span>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={testKey}
            disabled={checking}
            className="px-3 py-1.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold disabled:opacity-50"
          >
            {checking ? 'Test...' : 'Tester la clé'}
          </button>
          <button onClick={load} className="px-3 py-1.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold">
            Actualiser
          </button>
        </div>
      </div>

      <div className="w-full h-2.5 bg-[#E8DFC9] rounded-full overflow-hidden">
        <div
          className={`h-full transition-all duration-500 ${summary.failed > 0 ? 'bg-red-600' : 'bg-stone-900'}`}
          style={{ width: `${globalPct}%` }}
        />
      </div>
      <p className="text-[10px] text-stone-500">{globalPct} % rédigé</p>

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

      {failedPosts.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-red-700">Publications en erreur</p>
          {failedPosts.map((f) => (
            <div key={f.id} className="p-2 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-800">
              <span className="font-bold">{shortDate(f.date)} · {f.format}</span> : {f.error}
            </div>
          ))}
          <p className="text-[10px] text-stone-500">
            Corrigez la cause (clé, calendrier, réponse de Claude) puis relancez « Rédiger » sur la semaine.
          </p>
        </div>
      )}
    </div>
  );
}

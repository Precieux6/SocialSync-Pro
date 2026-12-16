// socialsync-pro-frontend/src/components/calendar/ContentProgressPanel.jsx
// Légende d'une publication à partir de son script : pourcentage, étape en cours,
// et journal en temps réel (appels à Claude, contrôles, rejets, corrections, échecs).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';

const POLL_MS = 1500;
const STATUS = {
  en_cours: 'En cours',
  termine: 'Terminée',
  echec: 'Échec',
  interrompu: 'Interrompue',
};
const LEVEL_CLS = {
  error: 'text-red-700',
  warn: 'text-amber-700',
  info: 'text-stone-600',
};

const clockFr = (iso) => new Date(iso).toLocaleTimeString('fr-FR');

export default function ContentProgressPanel({ postId, hasScript, onBeforeRun, onDone, notify }) {
  const [journal, setJournal] = useState(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(() => {
    api.ai
      .postJournal(postId)
      .then((r) => {
        if (mounted.current) setJournal(r.journal);
      })
      .catch(() => {});
  }, [postId]);

  useEffect(() => {
    setJournal(null);
    load();
  }, [postId, load]);

  // Suivi en direct tant que la rédaction tourne (côté serveur ou dans cet onglet)
  const running = busy || journal?.status === 'en_cours';
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const generate = async () => {
    setBusy(true);
    try {
      // Le brief et le script affichés sont enregistrés avant la rédaction
      await onBeforeRun?.();
      const r = await api.ai.captionForPost(postId);
      if (mounted.current) setJournal(r.journal);
      if (r.ok && r.caption) {
        onDone?.(r.caption);
        notify?.('Légende rédigée à partir du script. Relisez-la avant de valider.');
      } else {
        notify?.('La légende n’a pas été validée. Le journal indique la cause.');
      }
    } catch (e) {
      notify?.(e.message);
      load();
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const status = journal?.status;
  const events = (journal?.events || []).slice(-40);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={generate}
          disabled={busy || !hasScript}
          className="px-4 py-2 rounded-xl bg-[#B38F45] text-white text-sm font-bold disabled:opacity-50"
        >
          {busy ? 'Rédaction en cours…' : 'Générer à partir du script'}
        </button>
        {journal && (
          <span className="text-xs font-bold text-stone-800">
            {STATUS[status] || 'Aucune rédaction'} · {journal.percent ?? 0} %
          </span>
        )}
      </div>

      {!hasScript && (
        <p className="text-[11px] text-amber-700">
          Rédigez d’abord le brief ou le script : la légende en dépend.
        </p>
      )}

      {journal && (
        <>
          <div className="w-full h-2 bg-[#E8DFC9] rounded-full overflow-hidden">
            <div
              className="h-full bg-stone-900 transition-all duration-500"
              style={{ width: `${journal.percent ?? 0}%` }}
            />
          </div>

          {running && journal.step && (
            <p className="text-[11px] text-stone-800">
              En cours : <strong>{journal.step}</strong>
            </p>
          )}

          <ol className="space-y-1 max-h-64 overflow-y-auto pr-1">
            {events.map((e, i) => (
              <li key={`${e.at}-${i}`} className={`text-[11px] ${LEVEL_CLS[e.level] || 'text-stone-600'}`}>
                {clockFr(e.at)} · {e.message}
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}

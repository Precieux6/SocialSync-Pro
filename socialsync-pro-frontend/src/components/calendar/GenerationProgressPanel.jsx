// socialsync-pro-frontend/src/components/calendar/GenerationProgressPanel.jsx
// Panneau de progression d'une rédaction : pourcentage, étape en cours, ce que l'IA produit à l'instant,
// et derniers événements. Interroge le serveur toutes les 2 secondes tant qu'il est actif.
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../services/api';

const POLL_MS = 2000;

const STATUS_LABEL = {
  en_cours: 'En cours',
  en_attente: 'En attente de démarrage',
  termine: 'Terminée',
  arrete: 'Suspendue',
  arret_auto: 'Arrêt automatique',
  inactif: 'Aucune rédaction',
};

const LEVEL_CLS = {
  error: 'text-red-700',
  warn: 'text-amber-700',
  info: 'text-stone-500',
};

const clockFr = (iso) =>
  new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export default function GenerationProgressPanel({
  weekStart,
  active,
  label = null,
  title = 'Rédaction en cours',
}) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(() => {
    if (!weekStart) return;
    api.calendar.progress(weekStart)
      .then((r) => {
        setData(r);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, [weekStart]);

  useEffect(() => {
    if (!active) return undefined;
    load();
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  if (!active) return null;

  if (!data && error) {
    return (
      <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl">
        Suivi indisponible : {error}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="p-4 bg-white border border-[#E2D5C3] rounded-2xl text-xs text-stone-600">
        Démarrage de la rédaction...
      </div>
    );
  }

  const p = data.progress || {};
  const percent = Math.max(0, Math.min(100, Number(p.percent) || 0));
  const statusLabel = STATUS_LABEL[p.status] || p.status || 'Inconnu';
  const events = (p.events || []).slice(-6).reverse();
  const waiting = Boolean(p.waiting);

  return (
    <div className="bg-white border border-[#D6AC66] rounded-2xl p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[10px] font-bold uppercase tracking-widest text-gold-700">{title}</span>
        <span className="text-xs font-bold text-stone-900 tabular-nums">
          {statusLabel} · {percent} %
        </span>
      </div>

      <div className="w-full h-2.5 bg-[#E8DFC9] rounded-full overflow-hidden">
        <div
          className="h-full bg-stone-900 transition-all duration-500 ease-out"
          style={{ width: `${percent}%` }}
        />
      </div>

      {label && (
        <p className="text-[11px] text-stone-700">
          Traitement de : <strong>{label}</strong>
        </p>
      )}

      <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-xl p-3 space-y-1">
        <p className="text-[10px] font-bold uppercase tracking-wider text-stone-500">
          Ce que l'IA produit à l'instant
        </p>
        <p className="text-xs text-stone-900">
          {waiting
            ? 'Le service IA est momentanément indisponible. Nouvelle tentative automatique en cours, rien à faire.'
            : p.current || 'Préparation de la prochaine étape...'}
        </p>
        {typeof p.written === 'number' && typeof p.planned === 'number' && (
          <p className="text-[10px] text-stone-500">
            {p.written} / {p.planned} étape(s) enregistrée(s)
          </p>
        )}
      </div>

      {events.length > 0 && (
        <ol className="space-y-1 max-h-40 overflow-y-auto">
          {events.map((e, i) => (
            <li key={`${e.at}-${i}`} className={`text-[11px] ${LEVEL_CLS[e.level] || 'text-stone-500'}`}>
              {clockFr(e.at)} · {e.message}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

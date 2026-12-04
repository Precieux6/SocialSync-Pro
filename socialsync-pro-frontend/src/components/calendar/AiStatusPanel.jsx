// socialsync-pro-frontend/src/components/calendar/AiStatusPanel.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../services/api';

const shortDate = (iso) =>
  iso ? new Date(iso).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '-';

export default function AiStatusPanel({ notify }) {
  const [s, setS] = useState(null);
  const [error, setError] = useState(null);
  const [checking, setChecking] = useState(false);
  const [keyCheck, setKeyCheck] = useState(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setS(await api.ai.status());
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);

  const check = async () => {
    setChecking(true);
    try {
      const r = await api.ai.checkKey();
      setKeyCheck({ ok: true, text: `Clé valide, réponse en ${r.latencyMs} ms.` });
    } catch (e) {
      setKeyCheck({ ok: false, text: e.message });
    } finally {
      setChecking(false);
    }
  };

  if (error) return <p className="text-xs text-red-700">Statut IA indisponible : {error}</p>;
  if (!s) return null;

  const row = (label, value) => (
    <div className="flex justify-between gap-4 py-1 border-b border-[#E2D5C3] last:border-0">
      <span className="text-stone-500">{label}</span>
      <span className="font-bold text-stone-800 text-right">{value}</span>
    </div>
  );

  return (
    <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-4 space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <span className="font-bold text-stone-900">Statut de la rédaction</span>
        <button
          type="button"
          onClick={check}
          disabled={checking || !s.key.configured}
          className="px-3 py-1.5 rounded-lg bg-stone-900 text-amber-200 font-bold disabled:opacity-50"
        >
          {checking ? 'Test...' : 'Tester la clé'}
        </button>
      </div>

      {keyCheck && (
        <p className={keyCheck.ok ? 'text-emerald-700' : 'text-red-700'}>{keyCheck.text}</p>
      )}

      <div>
        {row('Clé Claude', s.key.configured ? (s.key.readable ? 'Enregistrée' : 'Illisible, à ressaisir') : 'Absente')}
        {row('Calendrier de référence', s.reference ? 'Importé' : 'Absent')}
        {row('Modèle', s.model)}
        {row('Rédaction automatique', s.autoGenerate ? 'Activée' : 'Désactivée')}
        {row('Semaines en file', s.queue.length)}
        {row('Publications à valider', s.toReview)}
        {row('Échecs', s.failedPosts.length)}
      </div>

      {s.queue.length > 0 && (
        <div className="space-y-1">
          <p className="font-bold text-stone-700">En attente de rédaction</p>
          {s.queue.map((w) => (
            <p key={w.weekStart} className="text-stone-600">
              Semaine du {w.weekStart} · demandée le {shortDate(w.requestedAt)}
            </p>
          ))}
        </div>
      )}

      {s.failedPosts.length > 0 && (
        <div className="space-y-1">
          <p className="font-bold text-red-700">Dernières erreurs</p>
          {s.failedPosts.map((p) => (
            <p key={p.id} className="text-red-700">
              {p.post_date} · {p.format} : {p.last_error || 'erreur inconnue'}
            </p>
          ))}
        </div>
      )}

      <p className="text-[10px] text-stone-400">Mis à jour à {shortDate(s.checkedAt)}</p>
    </div>
  );
}

// socialsync-pro-frontend/src/components/TermsGate.jsx
import React, { useState } from 'react';
import { api } from '../services/api';

// Écran bloquant : affiché tant que la version courante des CGU n'est pas acceptée
export default function TermsGate({ onAccepted, onLogout, notify }) {
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);

  const accept = async () => {
    setBusy(true);
    try {
      await api.profile.acceptTerms();
      notify('Conditions acceptées. Bienvenue.');
      onAccepted();
    } catch (err) {
      notify(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#FAF7F2] flex items-center justify-center p-4">
      <div className="bg-white border border-[#E2D5C3] rounded-3xl p-8 max-w-lg w-full space-y-5 shadow-sm">
        <h2 className="font-serif font-bold text-xl text-stone-900">Avant de continuer</h2>
        <p className="text-xs text-stone-700 leading-relaxed">
          SocialSync Pro a mis à jour ses Conditions générales d'utilisation et sa Politique de confidentialité.
          Vous devez les accepter pour utiliser le service.
        </p>
        <div className="flex flex-col gap-2 text-xs font-bold">
          <a href="/cgu.html" target="_blank" rel="noreferrer" className="text-gold-700 underline">Lire les Conditions générales d'utilisation</a>
          <a href="/confidentialite.html" target="_blank" rel="noreferrer" className="text-gold-700 underline">Lire la Politique de confidentialité</a>
        </div>
        <label className="flex items-start gap-3 text-xs text-stone-800 cursor-pointer">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
            className="mt-0.5 w-4 h-4 shrink-0"
          />
          <span>J'ai lu et j'accepte les Conditions générales d'utilisation et la Politique de confidentialité.</span>
        </label>
        <div className="flex flex-wrap justify-between gap-3 pt-2">
          <button onClick={onLogout} className="px-4 py-2.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold">
            Refuser et me déconnecter
          </button>
          <button
            onClick={accept}
            disabled={!checked || busy}
            className="px-5 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow disabled:opacity-50"
          >
            {busy ? 'Enregistrement...' : 'Accepter et continuer'}
          </button>
        </div>
      </div>
    </div>
  );
}

// socialsync-pro-frontend/src/components/setup/MetaConnectButtons.jsx
import React, { useEffect, useState } from 'react';
import { api } from '../../services/api';

const EDIT_ROLES = ['Propriétaire', 'Éditeur', 'Community Manager'];

const MESSAGES = {
  ok: 'Compte Meta connecté. Facebook et Instagram sont à jour.',
  error: 'La connexion Meta a échoué.',
};

// Lit le retour de Meta : le backend renvoie vers l'application avec #oauth=ok ou #oauth=error
function readReturnState() {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash.includes('oauth=')) return null;
  const params = new URLSearchParams(hash);
  return {
    status: params.get('oauth'),
    platform: params.get('platform'),
    message: params.get('message'),
  };
}

function clearReturnState() {
  if (window.location.hash.includes('oauth=')) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

export default function MetaConnectButtons({ notify, userRole, metaConfigured, facebookConnected, instagramConnected, onConnected }) {
  const [busy, setBusy] = useState(false);
  const [returned, setReturned] = useState(null);

  const canConnect = EDIT_ROLES.includes(userRole);

  // Au retour de Meta : afficher le résultat une fois, puis nettoyer l'URL
  useEffect(() => {
    const state = readReturnState();
    if (!state || state.platform !== 'meta') return;
    setReturned(state);
    if (state.status === 'ok') {
      notify(MESSAGES.ok);
      if (onConnected) onConnected();
    } else {
      notify(state.message || MESSAGES.error);
    }
    clearReturnState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connect = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.oauth.metaStart();
      // Redirection complète vers Meta : la page courante est quittée
      window.location.href = r.url;
    } catch (e) {
      notify(e.message || 'Connexion Meta impossible pour le moment.');
      setBusy(false);
    }
  };

  const btnClass = (connected) =>
    `px-4 py-2.5 rounded-xl text-xs font-bold shadow disabled:opacity-50 ${
      connected
        ? 'bg-[#F4EFE6] border border-emerald-300 text-emerald-800 hover:bg-[#E8DFC9]'
        : 'bg-stone-900 text-amber-200 hover:bg-stone-800'
    }`;

  const statusLabel = (connected) => (connected ? 'Connecté · Reconnecter' : 'Connecter');

  return (
    <div className="space-y-3">
      {!metaConfigured && (
        <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
          La connexion Meta n'est pas encore activée sur le serveur. Utilisez la saisie manuelle ci-dessous.
        </p>
      )}

      {returned?.status === 'error' && (
        <p className="text-[11px] text-red-800 bg-red-50 border border-red-200 rounded-xl p-2.5">
          {returned.message || MESSAGES.error}
        </p>
      )}

      <div className="flex flex-col sm:flex-row gap-3">
        <div className="flex-1 bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="font-bold text-stone-900 text-sm">Facebook</h4>
            <span className={`text-[10px] px-2 py-0.5 rounded font-bold ${facebookConnected ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
              {facebookConnected ? 'Connecté' : 'Non connecté'}
            </span>
          </div>
          <p className="text-[11px] text-stone-500">Publication sur la Page Facebook administrée par votre compte.</p>
          <button
            type="button"
            onClick={connect}
            disabled={!canConnect || !metaConfigured || busy}
            className={btnClass(facebookConnected)}
            title={!canConnect ? 'Réservé aux rôles d’édition' : undefined}
          >
            {busy ? 'Redirection...' : `Connecter Facebook · ${statusLabel(facebookConnected)}`}
          </button>
        </div>

        <div className="flex-1 bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="font-bold text-stone-900 text-sm">Instagram</h4>
            <span className={`text-[10px] px-2 py-0.5 rounded font-bold ${instagramConnected ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
              {instagramConnected ? 'Connecté' : 'Non connecté'}
            </span>
          </div>
          <p className="text-[11px] text-stone-500">Compte Instagram professionnel relié à la Page Facebook.</p>
          <button
            type="button"
            onClick={connect}
            disabled={!canConnect || !metaConfigured || busy}
            className={btnClass(instagramConnected)}
            title={!canConnect ? 'Réservé aux rôles d’édition' : undefined}
          >
            {busy ? 'Redirection...' : `Connecter Instagram · ${statusLabel(instagramConnected)}`}
          </button>
        </div>
      </div>

      <p className="text-[11px] text-stone-500">
        Une seule autorisation Meta connecte Facebook et Instagram. Vous serez redirigé vers facebook.com pour vous connecter
        et choisir les accès. SocialSync Pro ne voit jamais votre mot de passe.
      </p>
    </div>
  );
}

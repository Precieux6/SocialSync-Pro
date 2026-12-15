// socialsync-pro-frontend/src/components/setup/OAuthConnectButtons.jsx
import React, { useEffect, useState } from 'react';
import { api } from '../../services/api';

const EDIT_ROLES = ['Propriétaire', 'Éditeur', 'Community Manager'];

// Facebook et Instagram partagent une seule autorisation Meta : une seule carte, deux états
const PLATFORMS = [
  {
    id: 'meta',
    label: 'Facebook et Instagram',
    hint: 'Une seule autorisation Meta : la Page Facebook et le compte Instagram professionnel lié.',
    start: () => api.oauth.metaStart(),
    group: 'meta',
    subs: [
      { id: 'facebook', label: 'Facebook' },
      { id: 'instagram', label: 'Instagram' },
    ],
  },
  {
    id: 'youtube',
    label: 'YouTube',
    hint: 'Publication de vidéos et réponses aux commentaires sur votre chaîne.',
    start: () => api.oauth.youtubeStart(),
    group: 'youtube',
  },
  {
    id: 'tiktok',
    label: 'TikTok',
    hint: 'Publication de vidéos courtes sur votre compte TikTok.',
    start: () => api.oauth.tiktokStart(),
    group: 'tiktok',
  },
];

const RETURN_MESSAGES = {
  meta: 'Compte Meta connecté. Facebook et Instagram sont à jour.',
  youtube: 'Chaîne YouTube connectée.',
  tiktok: 'Compte TikTok connecté.',
};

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

const btnClass = (connected) =>
  `px-4 py-2.5 rounded-xl text-xs font-bold shadow disabled:opacity-50 ${
    connected
      ? 'bg-[#F4EFE6] border border-emerald-300 text-emerald-800 hover:bg-[#E8DFC9]'
      : 'bg-stone-900 text-amber-200 hover:bg-stone-800'
  }`;

/**
 * Boutons de connexion OAuth.
 * - configured : { meta, youtube, tiktok } (connexion activée sur le serveur)
 * - connected : { facebook, instagram, youtube, tiktok } (état réel enregistré)
 */
export default function OAuthConnectButtons({ notify, userRole, configured = {}, connected = {}, onConnected }) {
  const [busy, setBusy] = useState(null);
  const [returned, setReturned] = useState(null);

  const canConnect = EDIT_ROLES.includes(userRole);

  useEffect(() => {
    const state = readReturnState();
    if (!state || !RETURN_MESSAGES[state.platform] && state.platform !== 'meta') return;
    setReturned(state);
    if (state.status === 'ok') {
      notify(RETURN_MESSAGES[state.platform] || 'Connexion réussie.');
      if (onConnected) onConnected();
    } else {
      notify(state.message || 'La connexion a échoué.');
    }
    clearReturnState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connect = async (platform) => {
    if (busy) return;
    setBusy(platform.id);
    try {
      const r = await platform.start();
      window.location.href = r.url;
    } catch (e) {
      notify(e.message || `Connexion ${platform.label} impossible pour le moment.`);
      setBusy(null);
    }
  };

  const isConfigured = (p) => Boolean(configured[p.group]);
  const isConnected = (p) => (p.subs ? p.subs.some((s) => connected[s.id]) : Boolean(connected[p.id]));

  return (
    <div className="space-y-3">
      {returned?.status === 'error' && (
        <p className="text-[11px] text-red-800 bg-red-50 border border-red-200 rounded-xl p-2.5">
          {returned.message || 'La connexion a échoué.'}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {PLATFORMS.map((p) => {
          const enabled = canConnect && isConfigured(p) && busy === null;
          const linked = isConnected(p);
          return (
            <div key={p.id} className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-bold text-stone-900 text-sm">{p.label}</h4>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded font-bold ${
                    linked ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {linked ? 'Connecté' : 'Non connecté'}
                </span>
              </div>

              {p.subs && (
                <ul className="space-y-1">
                  {p.subs.map((s) => (
                    <li key={s.id} className="text-[11px] text-stone-700 flex items-center justify-between">
                      <span>{s.label}</span>
                      <span className={connected[s.id] ? 'font-bold text-emerald-700' : 'text-stone-400'}>
                        {connected[s.id] ? '✓ relié' : 'non relié'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              <p className="text-[11px] text-stone-500">{p.hint}</p>

              <button
                type="button"
                onClick={() => connect(p)}
                disabled={!enabled}
                className={btnClass(linked)}
                title={
                  !canConnect ? 'Réservé aux rôles d’édition'
                    : !isConfigured(p) ? 'Connexion non activée sur le serveur'
                    : undefined
                }
              >
                {busy === p.id
                  ? 'Redirection...'
                  : linked
                    ? `Reconnecter ${p.label}`
                    : `Connecter ${p.label}`}
              </button>
              {!isConfigured(p) && (
                <p className="text-[10px] text-stone-400">Non activée sur le serveur : utilisez la saisie manuelle.</p>
              )}
            </div>
          );
        })}
      </div>

      <p className="text-[11px] text-stone-500">
        Chaque bouton vous redirige vers la plateforme pour vous connecter et choisir les accès. SocialSync Pro ne voit jamais
        votre mot de passe.
      </p>
    </div>
  );
}

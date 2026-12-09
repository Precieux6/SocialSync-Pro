// socialsync-pro-frontend/src/components/setup/PlatformDisconnect.jsx
import React, { useState } from 'react';
import { api } from '../../services/api';

// Bouton de déconnexion d'une plateforme : révoque l'accès côté réseau et supprime les jetons de SocialSync Pro.
export default function PlatformDisconnect({ platform, label, notify, onDone }) {
  const [busy, setBusy] = useState(false);

  const run = async () => {
    const ok = window.confirm(
      `Déconnecter ${label} ? SocialSync Pro supprimera les jetons de ce compte et tentera de révoquer l'accès côté réseau. ` +
      'Les publications déjà faites et les statistiques déjà synchronisées ne sont pas supprimées.'
    );
    if (!ok) return;

    setBusy(true);
    try {
      const r = await api.setup.disconnect(platform);
      const detail = r.revocation?.message || '';
      notify(r.revocation?.confirmed
        ? `${label} déconnecté. ${detail}`
        : `${label} déconnecté. ${detail}`.trim());
      if (onDone) await onDone();
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={run}
      disabled={busy}
      className="text-[11px] font-bold text-red-700 hover:underline disabled:opacity-50"
    >
      {busy ? 'Déconnexion...' : 'Déconnecter'}
    </button>
  );
}

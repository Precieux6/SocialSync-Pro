// socialsync-pro-frontend/src/components/calendar/ShortDeleteButton.jsx
import React, { useState } from 'react';
import { api } from '../../services/api';

const LOCKED = ['programme', 'en_cours', 'publie'];

// Supprime le short entier : toutes les lignes réseau qui partagent son clip, puis le fichier.
export default function ShortDeleteButton({ postId, status, notify, onDeleted }) {
  const [busy, setBusy] = useState(false);
  const locked = LOCKED.includes(status);

  const run = async () => {
    if (busy || locked) return;
    const ok = window.confirm(
      'Supprimer ce short entier ? Ses publications sur tous les réseaux et le fichier vidéo seront effacés. Cette action est définitive.'
    );
    if (!ok) return;

    setBusy(true);
    try {
      const r = await api.shorts.removeShort(postId);
      const detail = r.clipDeleted
        ? ' Fichier vidéo effacé.'
        : r.clipKept
          ? ' Fichier conservé : il est encore utilisé ailleurs.'
          : '';
      notify(`Short supprimé (${r.deleted} publication(s)).${detail}`);
      if (onDeleted) onDeleted(r);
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
      disabled={busy || locked}
      title={locked ? 'Annulez la programmation avant de supprimer ce short' : undefined}
      className="px-3 py-1.5 rounded-xl bg-red-50 text-red-700 border border-red-200 text-xs font-bold hover:bg-red-100 disabled:opacity-50"
    >
      {busy ? 'Suppression...' : '🗑️ Supprimer le short'}
    </button>
  );
}

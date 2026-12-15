// socialsync-pro-frontend/src/components/setup/OwnershipTransfer.jsx
import React, { useEffect, useState } from 'react';
import { api, setActiveSpaceId } from '../../services/api';
import { useAuth } from '../../context/AuthContext';

const OLD_ROLES = ['Éditeur', 'Community Manager', 'Relecteur / Client'];
const CONFIRM_WORD = 'TRANSFÉRER';

const input =
  'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500';

// Transfert de la propriété de l'espace actif à un membre de l'équipe.
// Après transfert, l'espace porte l'identifiant du nouveau propriétaire : on le sélectionne
// avant rechargement, sinon l'ancien propriétaire retomberait sur un espace personnel vide.
export default function OwnershipTransfer({ notify }) {
  const { user } = useAuth();
  const [members, setMembers] = useState(null);
  const [target, setTarget] = useState('');
  const [oldRole, setOldRole] = useState('Éditeur');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.team.members()
      .then((r) => setMembers((r.members || []).filter((m) => m.user_id !== user?.id)))
      .catch((e) => {
        notify(e.message);
        setMembers([]);
      });
  }, [user?.id, notify]);

  const confirmOk = confirmText.trim().toUpperCase() === CONFIRM_WORD;
  const selected = members?.find((m) => m.user_id === target);

  const transfer = async () => {
    if (!target || !confirmOk || busy) return;
    const who = selected?.name || selected?.email || 'ce membre';
    if (!window.confirm(`Transférer la propriété de l'espace à ${who} ? Vous deviendrez ${oldRole}. Cette action est immédiate.`)) {
      return;
    }
    setBusy(true);
    try {
      await api.team.transfer(target, oldRole);
      // L'espace porte désormais l'identifiant du nouveau propriétaire
      setActiveSpaceId(target);
      notify('Propriété transférée. Rechargement de l\'espace...');
      window.location.reload();
    } catch (e) {
      notify(e.message);
      setBusy(false);
    }
  };

  if (members === null) {
    return <p className="text-xs text-stone-500">Chargement des membres...</p>;
  }

  if (members.length === 0) {
    return (
      <p className="text-[11px] text-stone-500 italic">
        Aucun membre à qui transférer la propriété. Invitez d'abord un collaborateur dans « Équipes & accès ».
      </p>
    );
  }

  return (
    <div className="bg-white border border-[#E2D5C3] rounded-2xl p-4 space-y-3">
      <h5 className="text-xs font-bold text-stone-900">Transférer la propriété</h5>
      <p className="text-[11px] text-stone-600">
        Le membre choisi devient propriétaire de cet espace, avec tous les droits. Vous gardez un accès avec le rôle que vous choisissez.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-[10px] font-bold uppercase tracking-wider text-stone-600 mb-1">Nouveau propriétaire</label>
          <select className={input} value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Choisir un membre</option>
            {members.map((m) => (
              <option key={m.user_id} value={m.user_id}>
                {m.name || m.email} ({m.role})
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-[10px] font-bold uppercase tracking-wider text-stone-600 mb-1">Votre rôle ensuite</label>
          <select className={input} value={oldRole} onChange={(e) => setOldRole(e.target.value)}>
            {OLD_ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
      </div>

      <input
        className={input}
        placeholder={`Tapez ${CONFIRM_WORD} pour confirmer`}
        value={confirmText}
        onChange={(e) => setConfirmText(e.target.value)}
      />

      <div className="flex justify-end">
        <button
          type="button"
          onClick={transfer}
          disabled={!target || !confirmOk || busy}
          className="px-5 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow disabled:opacity-50"
        >
          {busy ? 'Transfert...' : 'Transférer la propriété'}
        </button>
      </div>
    </div>
  );
}

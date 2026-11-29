// socialsync-pro-frontend/src/components/IncidentReportButton.jsx
import React, { useState } from 'react';
import { api } from '../services/api';

const CATEGORIES = [
  { id: 'bug', label: 'Bug ou erreur' },
  { id: 'indisponibilite', label: 'Indisponibilité (publication, rédaction, connexion)' },
  { id: 'contenu', label: 'Contenu généré incorrect' },
  { id: 'autre', label: 'Autre' },
];

const input =
  'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500';

// Bouton flottant visible par tous les membres de l'espace
export default function IncidentReportButton({ notify, page = '' }) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState('bug');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const close = () => {
    setOpen(false);
    setMessage('');
    setCategory('bug');
  };

  const submit = async (e) => {
    e.preventDefault();
    if (message.trim().length < 10) {
      notify('Décrivez le problème en quelques mots (10 caractères minimum).');
      return;
    }
    setBusy(true);
    try {
      const r = await api.incidents.create({ category, message: message.trim(), page });
      notify(r.email?.sent
        ? 'Signalement envoyé. Le propriétaire a été alerté.'
        : 'Signalement enregistré. L\'alerte e-mail n\'a pas pu être envoyée.');
      close();
    } catch (err) {
      notify(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Signaler un problème"
        className="fixed bottom-6 right-6 z-40 bg-stone-900 text-amber-200 text-xs font-bold px-4 py-3 rounded-2xl shadow-lg hover:bg-stone-800 flex items-center gap-2"
      >
        <i className="fa-solid fa-triangle-exclamation text-gold-400"></i>
        <span>Signaler un problème</span>
      </button>

      {open && (
        <div className="fixed inset-0 z-50 bg-stone-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={submit}
            className="bg-[#FAF7F2] border-2 border-[#D6AC66] w-full max-w-md rounded-3xl p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[#E2D5C3] pb-3">
              <h3 className="font-serif font-bold text-stone-900 text-lg">Signaler un problème</h3>
              <button type="button" onClick={close} className="text-stone-400 hover:text-stone-900 text-xl px-2">×</button>
            </div>

            <div className="space-y-1">
              <label className="block text-[10px] font-bold uppercase tracking-wider text-stone-600">Type</label>
              <select className={input} value={category} onChange={(e) => setCategory(e.target.value)}>
                {CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-[10px] font-bold uppercase tracking-wider text-stone-600">Description</label>
              <textarea
                rows={5}
                maxLength={2000}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Ce que vous faisiez, ce qui s'est passé, et ce que vous attendiez."
                className={input}
              />
              <p className="text-[10px] text-stone-500">{message.length} / 2000</p>
            </div>

            <div className="flex justify-end gap-2">
              <button type="button" onClick={close} className="px-4 py-2.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold">
                Annuler
              </button>
              <button type="submit" disabled={busy} className="px-5 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow disabled:opacity-50">
                {busy ? 'Envoi...' : 'Envoyer l\'alerte'}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

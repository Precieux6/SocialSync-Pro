// socialsync-pro-frontend/src/components/setup/CallToActionsManager.jsx
import React, { useEffect, useState } from 'react';
import { api } from '../../services/api';

const MAX_TEXT = 300;
const MAX_COUNT = 20;

const input =
  'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500';

const btnPrimary =
  'px-4 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 disabled:opacity-50';
const btnSecondary =
  'px-3 py-1.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold hover:bg-[#E8DFC9] disabled:opacity-50';
const btnDanger =
  'px-3 py-1.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-bold hover:bg-red-100 disabled:opacity-50';

export default function CallToActionsManager({ notify, canWrite = true }) {
  const [items, setItems] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editText, setEditText] = useState('');

  const load = async () => {
    try {
      const r = await api.ctas.list();
      setItems(r.ctas || []);
    } catch (e) {
      notify(e.message);
      setItems([]);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Une action à la fois, puis rechargement de la liste
  const run = async (fn, message) => {
    if (busy) return false;
    setBusy(true);
    try {
      await fn();
      if (message) notify(message);
      await load();
      return true;
    } catch (e) {
      notify(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    const text = draft.trim();
    if (!text) return;
    const ok = await run(() => api.ctas.create({ text }), 'Call-to-action ajouté.');
    if (ok) setDraft('');
  };

  const toggle = (item) =>
    run(
      () => api.ctas.update(item.id, { enabled: !item.enabled }),
      item.enabled ? 'Call-to-action désactivé.' : 'Call-to-action activé.'
    );

  const startEdit = (item) => {
    setEditingId(item.id);
    setEditText(item.text);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditText('');
  };

  const saveEdit = async (item) => {
    const text = editText.trim();
    if (!text) {
      notify('Le call-to-action ne peut pas être vide.');
      return;
    }
    const ok = await run(() => api.ctas.update(item.id, { text }), 'Call-to-action modifié.');
    if (ok) cancelEdit();
  };

  const remove = (item) => {
    if (!window.confirm('Supprimer ce call-to-action ? Les légendes déjà rédigées ne sont pas modifiées.')) return;
    run(() => api.ctas.remove(item.id), 'Call-to-action supprimé.');
  };

  if (items === null) {
    return <p className="text-xs text-stone-500">Chargement des call-to-action...</p>;
  }

  const activeCount = items.filter((i) => i.enabled).length;
  const full = items.length >= MAX_COUNT;

  return (
    <div className="space-y-4">
      <p className="text-xs text-stone-600">
        Cochez les call-to-action à utiliser. Pour chaque légende, Claude choisit celui qui convient le mieux au sujet,
        et son texte exact est ajouté en fin de légende. Modifier ou supprimer un call-to-action n'affecte que les prochaines rédactions.
        {' '}Actifs : <strong>{activeCount}</strong> · Total : <strong>{items.length} / {MAX_COUNT}</strong>
      </p>

      {canWrite && (
        <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-4 space-y-3">
          <label className="block text-[10px] font-bold uppercase tracking-wider text-stone-600">
            Nouveau call-to-action
          </label>
          <textarea
            rows={2}
            maxLength={MAX_TEXT}
            value={draft}
            disabled={busy || full}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Ex. : Écrivez-moi en message privé pour réserver votre séance 💬"
            className={input}
          />
          <div className="flex items-center justify-between gap-3">
            <span className="text-[10px] text-stone-500">
              {draft.length} / {MAX_TEXT}
              {full && ' · limite atteinte'}
            </span>
            <button
              type="button"
              onClick={add}
              disabled={busy || full || !draft.trim()}
              className={btnPrimary}
            >
              {busy ? 'Enregistrement...' : 'Ajouter le call-to-action'}
            </button>
          </div>
        </div>
      )}

      {items.length === 0 && (
        <p className="text-xs text-stone-400 italic">Aucun call-to-action pour le moment.</p>
      )}

      <div className="space-y-3">
        {items.map((item) => {
          const editing = editingId === item.id;
          return (
            <div
              key={item.id}
              className={`bg-[#FAF7F2] border rounded-2xl p-4 space-y-3 ${
                item.enabled ? 'border-[#E2D5C3]' : 'border-[#E2D5C3] opacity-60'
              }`}
            >
              <div className="flex items-start gap-3">
                <label className="flex items-center gap-2 shrink-0 pt-1 cursor-pointer" title="Utiliser ce call-to-action">
                  <input
                    type="checkbox"
                    checked={item.enabled}
                    disabled={!canWrite || busy}
                    onChange={() => toggle(item)}
                    className="w-4 h-4 accent-stone-900"
                  />
                  <span className="text-[10px] font-bold uppercase tracking-wider text-stone-600">
                    {item.enabled ? 'Actif' : 'Inactif'}
                  </span>
                </label>

                <div className="flex-1 min-w-0">
                  {editing ? (
                    <textarea
                      rows={2}
                      maxLength={MAX_TEXT}
                      value={editText}
                      disabled={busy}
                      onChange={(e) => setEditText(e.target.value)}
                      className={input}
                    />
                  ) : (
                    <p className="text-xs text-stone-800 whitespace-pre-line leading-relaxed">{item.text}</p>
                  )}
                </div>
              </div>

              {canWrite && (
                <div className="flex justify-end gap-2">
                  {editing ? (
                    <>
                      <button type="button" onClick={cancelEdit} disabled={busy} className={btnSecondary}>
                        Annuler
                      </button>
                      <button type="button" onClick={() => saveEdit(item)} disabled={busy} className={btnPrimary}>
                        Enregistrer
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" onClick={() => startEdit(item)} disabled={busy} className={btnSecondary}>
                        Modifier
                      </button>
                      <button type="button" onClick={() => remove(item)} disabled={busy} className={btnDanger}>
                        Supprimer
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

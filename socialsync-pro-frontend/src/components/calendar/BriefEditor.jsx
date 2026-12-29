// socialsync-pro-frontend/src/components/calendar/BriefEditor.jsx
// Brief éditorial d'une publication. Lecture par défaut, « Modifier » pour changer.
// À l'enregistrement, l'utilisateur choisit la nature de la modification :
//  - « retouche » : le brief change, la légende, le script et les prompts sont conservés ;
//  - « changement de fond » : la trajectoire du contenu change, le contenu est purgé puis réécrit.
// Le choix est transmis au serveur sous la forme brief_mode.
// onSaved reçoit (post, generation) : generation.reset indique si la purge a eu lieu.
import React, { useEffect, useState } from 'react';
import { api } from '../../services/api';

const MAX = 5000;

const inputClass =
  'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500 leading-relaxed';

const btnPrimary =
  'px-4 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 disabled:opacity-50';
const btnSecondary =
  'px-4 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold hover:bg-[#E8DFC9] disabled:opacity-50';

const MODE_OPTIONS = [
  {
    id: 'retouche',
    label: 'Retouche',
    help: 'Reformulation ou correction. La légende, le script et les prompts sont conservés.',
  },
  {
    id: 'fond',
    label: 'Changement de fond',
    help: 'Le sujet ou la trajectoire change. Le contenu existant est effacé (légende, script, prompts, vidéo) puis réécrit à partir du nouveau brief. La validation est retirée.',
  },
];

export default function BriefEditor({ post, canEdit, notify, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(post.brief || '');
  const [mode, setMode] = useState('retouche');
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState(null);

  // Une version venue d'un autre membre s'affiche au rechargement, sans écraser une saisie en cours
  useEffect(() => {
    if (!editing) setDraft(post.brief || '');
  }, [post.brief, editing]);

  const start = () => {
    setDraft(post.brief || '');
    setMode('retouche');
    setEditing(true);
    setInfo(null);
  };

  const cancel = () => {
    setEditing(false);
    setDraft(post.brief || '');
  };

  const save = async () => {
    const text = draft.trim();
    if (!text) {
      notify('Le brief ne peut pas être vide.');
      return;
    }
    if (text === String(post.brief || '').trim()) {
      setEditing(false);
      return;
    }

    setBusy(true);
    try {
      const r = await api.calendar.updatePost(post.id, { brief: text, brief_mode: mode });
      const g = r.generation || {};
      let message = "Brief enregistré pour toute l'équipe.";
      if (g.reset) {
        message = g.message || 'Brief enregistré. Le contenu a été effacé et sera réécrit à partir du nouveau brief.';
      } else if (g.skipped) {
        message = g.skipped;
      } else if (g.message) {
        message = g.message;
      }
      setEditing(false);
      setInfo(message);
      notify(message);
      if (onSaved) onSaved(r.post, g);
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  const selected = MODE_OPTIONS.find((m) => m.id === mode);

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">Brief éditorial</label>
        {canEdit && !editing && (
          <button type="button" onClick={start} disabled={busy} className={btnSecondary}>
            Modifier ✏️
          </button>
        )}
      </div>

      {!editing && (
        <div className="bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-800 whitespace-pre-line leading-relaxed min-h-[3rem]">
          {post.brief || <span className="italic text-stone-400">Aucun brief pour le moment.</span>}
        </div>
      )}

      {editing && (
        <>
          <textarea
            rows={4}
            value={draft}
            maxLength={MAX}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Intention du post, angle, points clés à aborder."
            className={inputClass}
          />

          <fieldset className="space-y-2">
            <legend className="text-[10px] font-bold uppercase tracking-wider text-stone-600 mb-1">
              Nature de la modification
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {MODE_OPTIONS.map((opt) => (
                <label
                  key={opt.id}
                  className={`flex items-start gap-2 p-3 rounded-xl border cursor-pointer text-xs ${
                    mode === opt.id
                      ? 'bg-white border-gold-500'
                      : 'bg-[#F4EFE6] border-[#E2D5C3] hover:bg-[#E8DFC9]'
                  }`}
                >
                  <input
                    type="radio"
                    name={`brief-mode-${post.id}`}
                    value={opt.id}
                    checked={mode === opt.id}
                    disabled={busy}
                    onChange={() => setMode(opt.id)}
                    className="mt-0.5 accent-stone-900"
                  />
                  <span className="font-bold text-stone-900">{opt.label}</span>
                </label>
              ))}
            </div>
            {selected && <p className="text-[11px] text-stone-600">{selected.help}</p>}
          </fieldset>

          <div className="flex items-center justify-between gap-3">
            <span className="text-[10px] text-stone-500">
              {draft.length} / {MAX} · Enregistrer met à jour le brief pour toute l'équipe.
            </span>
            <div className="flex gap-2">
              <button type="button" onClick={cancel} disabled={busy} className={btnSecondary}>
                Annuler
              </button>
              <button type="button" onClick={save} disabled={busy || !draft.trim()} className={btnPrimary}>
                {busy ? 'Enregistrement...' : 'Enregistrer le brief'}
              </button>
            </div>
          </div>
        </>
      )}

      {info && !editing && <p className="text-[11px] text-emerald-700">{info}</p>}
    </section>
  );
}

// socialsync-pro-frontend/src/pages/DayPage.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../services/api';
import PostEditor from '../components/calendar/PostEditor';
import { FORMATS } from '../constants/formats';
import { addDays, shortDate, startOfWeek } from '../utils/calendarGrid';

export const NETWORKS = [
  { id: 'instagram', label: 'Instagram', icon: 'fa-brands fa-instagram' },
  { id: 'facebook', label: 'Facebook', icon: 'fa-brands fa-facebook' },
  { id: 'tiktok', label: 'TikTok', icon: 'fa-brands fa-tiktok' },
  { id: 'youtube', label: 'YouTube', icon: 'fa-brands fa-youtube' },
];

export default function DayPage({ date, notify, canEdit, timezone, onBack, onNavigate }) {
  const [posts, setPosts] = useState(null);
  const [themes, setThemes] = useState({});
  const [draft, setDraft] = useState({});
  const [busy, setBusy] = useState(false);
  const weekStart = startOfWeek(date);

  const load = useCallback(async () => {
    setPosts(null);
    try {
      const r = await api.calendar.posts(weekStart, addDays(weekStart, 6));
      setPosts((r.posts || []).filter((p) => p.post_date === date));
      setThemes(r.themes || {});
    } catch (e) {
      notify(e.message);
      setPosts([]);
    }
  }, [date, weekStart, notify]);

  useEffect(() => { load(); }, [load]);

  const addPost = async (platform) => {
    setBusy(true);
    try {
      const r = await api.calendar.createPost({
        post_date: date,
        format: draft[platform] || 'Photo',
        platform,
      });
      setPosts((list) => [...(list || []), r.post]);
      notify('Publication ajoutée.');
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  const updated = (p) => setPosts((list) => list.map((x) => (x.id === p.id ? p : x)));
  const deleted = (id) => setPosts((list) => list.filter((x) => x.id !== id));
  const theme = themes[weekStart] || 'Thème à définir';

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3] flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <button onClick={onBack} className="text-xs font-bold text-gold-700 hover:text-stone-900">
            ← Retour au calendrier
          </button>
          <h2 className="text-2xl font-serif font-bold text-stone-900 mt-2">{shortDate(date)}</h2>
          <p className="text-xs text-stone-500">Thème de la semaine : {theme}</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => onNavigate(addDays(date, -1))} className="px-3 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] font-bold">‹ Jour précédent</button>
          <button onClick={() => onNavigate(addDays(date, 1))} className="px-3 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] font-bold">Jour suivant ›</button>
        </div>
      </div>

      {!posts && <p className="text-xs text-stone-500">Chargement...</p>}

      {posts && NETWORKS.map((n) => {
        const list = posts.filter((p) => p.platform === n.id);
        return (
          <section key={n.id} className="bg-white border border-[#E2D5C3] rounded-3xl p-6 space-y-4">
            <header className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="font-serif font-bold text-lg text-stone-900 flex items-center gap-2">
                <i className={n.icon}></i> {n.label}
                <span className="text-xs text-stone-500 font-sans">({list.length})</span>
              </h3>
              {canEdit && (
                <div className="flex items-center gap-2">
                  <select
                    value={draft[n.id] || 'Photo'}
                    onChange={(e) => setDraft((d) => ({ ...d, [n.id]: e.target.value }))}
                    className="bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-2 text-xs font-bold"
                  >
                    {FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
                  </select>
                  <button
                    onClick={() => addPost(n.id)}
                    disabled={busy}
                    className="px-3 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold disabled:opacity-50"
                  >
                    + Ajouter
                  </button>
                </div>
              )}
            </header>

            {list.length === 0 && (
              <p className="text-xs italic text-stone-400">Aucune publication sur {n.label} ce jour.</p>
            )}

            {list.map((p) => (
              <PostEditor
                key={p.id}
                post={p}
                themeTitle={theme}
                ownerTimezone={timezone}
                lockedPlatform={n.id}
                onUpdated={updated}
                onDeleted={deleted}
                onClose={onBack}
                onRefresh={load}
                notify={notify}
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}

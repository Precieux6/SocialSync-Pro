// socialsync-pro-frontend/src/pages/DayPage.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import PostEditor from '../components/calendar/PostEditor';
import ShortDeleteButton from '../components/calendar/ShortDeleteButton';
import AiProgressPanel from '../components/calendar/AiProgressPanel';
import { FORMATS } from '../constants/formats';
import { addDays, shortDate, startOfWeek } from '../utils/calendarGrid';

export const NETWORKS = [
  { id: 'instagram', label: 'Instagram', icon: 'fa-brands fa-instagram' },
  { id: 'facebook', label: 'Facebook', icon: 'fa-brands fa-facebook' },
  { id: 'youtube', label: 'YouTube', icon: 'fa-brands fa-youtube' },
  { id: 'tiktok', label: 'TikTok', icon: 'fa-brands fa-tiktok' },
];

const NONE = 'none';
const labelOf = (id) => NETWORKS.find((n) => n.id === id)?.label || id;

// Une publication principale et ses déclinaisons forment un groupe
const groupRoot = (p) => p.source_post_id || p.id;

// Groupe d'une publication. Un short est un groupe à part : les quatre réseaux partagent le même clip.
// Il n'appartient jamais au groupe de la vidéo longue source, même s'ils ont la même source.
const groupOf = (p, list) => (p.is_short
  ? list.filter((x) => x.is_short && x.video_url === p.video_url)
  : list.filter((x) => !x.is_short && groupRoot(x) === groupRoot(p)));

const needsValidation = (p) =>
  p.status !== 'publie'
  && Boolean(p.ai_generated_at)
  && !p.reviewed_at
  && String(p.caption || '').trim().length > 0;

const sameContent = (a, b) =>
  a.source_post_id
    ? a.source_post_id === b.source_post_id && a.video_url === b.video_url
    : !b.source_post_id && a.format === b.format;

export default function DayPage({ route, notify, canEdit, timezone, onBack }) {
  const { userRole } = useAuth();
  const isOwner = userRole === 'Propriétaire';
  const [date, setDate] = useState(route.date);
  const [platform, setPlatform] = useState(route.platform || 'instagram');
  const [focusId, setFocusId] = useState(route.id || null);
  const [dayPosts, setDayPosts] = useState([]);
  const [themes, setThemes] = useState({});
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [format, setFormat] = useState('Photo');
  // Incrémenté à chaque rechargement : force le panneau de progression à relire le serveur
  const [progressKey, setProgressKey] = useState(0);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const weekStart = startOfWeek(date);
      const r = await api.calendar.posts(weekStart, addDays(weekStart, 6));
      setDayPosts((r.posts || []).filter((p) => p.post_date === date));
      setThemes(r.themes || {});
    } catch (e) {
      setLoadError(e.message);
      setDayPosts([]);
      notify(e.message);
    } finally {
      setReady(true);
      setProgressKey((k) => k + 1);
    }
  }, [date, notify]);

  useEffect(() => {
    load();
  }, [load]);

  const focused = focusId && focusId !== NONE ? dayPosts.find((p) => p.id === focusId) : null;
  const current = focusId === NONE
    ? null
    : focused || dayPosts.find((p) => p.platform === platform) || null;
  const network = current ? current.platform : platform;
  const netLabel = labelOf(network);
  const theme = themes[startOfWeek(date)] || 'Thème à définir';
  const postsForNetwork = dayPosts.filter((p) => p.platform === network);

  const group = current ? groupOf(current, dayPosts) : [];
  const toValidate = group.filter(needsValidation);
  // Un short est déjà produit sur les quatre réseaux : pas de déclinaison manuelle
  const isShort = Boolean(current?.is_short);

  const switchNetwork = (net) => {
    setPlatform(net);
    if (!current) {
      const firstOnNet = dayPosts.find((p) => p.platform === net);
      setFocusId(firstOnNet ? firstOnNet.id : null);
      return;
    }
    const sibling = dayPosts.find((p) => p.platform === net && sameContent(current, p));
    if (sibling) {
      setFocusId(sibling.id);
      return;
    }
    const anyOnNet = dayPosts.find((p) => p.platform === net);
    setFocusId(anyOnNet ? anyOnNet.id : NONE);
  };

  const moveDay = (delta) => {
    setReady(false);
    setFocusId(null);
    setDate((d) => addDays(d, delta));
  };

  const addPost = async () => {
    setBusy(true);
    try {
      const r = await api.calendar.createPost({ post_date: date, format, platform: network });
      setDayPosts((list) => [...list, r.post]);
      setFocusId(r.post.id);
      notify(`Publication ajoutée sur ${netLabel}.`);
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  const cloneToNetwork = async (targetNet) => {
    if (!current || current.is_short) return;
    setBusy(true);
    try {
      const r = await api.calendar.createPost({
        post_date: date,
        format: current.format,
        platform: targetNet,
        brief: current.brief || '',
        caption: current.caption || '',
        script: current.script || '',
        slides: Array.isArray(current.slides) ? current.slides : [],
        tags: Array.isArray(current.tags) ? current.tags : [],
        image_prompt: current.image_prompt || '',
        thumbnail_prompt: current.thumbnail_prompt || '',
      });
      await load();
      setPlatform(targetNet);
      setFocusId(r.post?.id || null);
      notify(`Contenu décliné sur ${labelOf(targetNet)}.`);
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  // Validation de toutes les versions du groupe, une par une, puis rechargement
  const validateGroup = async () => {
    if (!toValidate.length || busy) return;
    setBusy(true);
    const done = [];
    try {
      for (const p of toValidate) {
        await api.calendar.validate(p.id);
        done.push(labelOf(p.platform));
      }
      notify(`Validé : ${done.join(', ')}.`);
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
      await load();
    }
  };

  const onUpdated = (p) =>
    setDayPosts((list) => list.map((x) => (x.id === p.id ? { ...x, ...p } : x)));

  const onDeleted = (id) => {
    setDayPosts((list) => list.filter((x) => x.id !== id));
    setFocusId(null);
  };

  const onShortDeleted = () => onBack();

  if (!ready) return <p className="text-xs text-stone-500">Chargement...</p>;

  const otherNetworks = NETWORKS.filter((n) => n.id !== network);

  return (
    <div className="space-y-6 max-w-4xl">
      {loadError && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span>Erreur de chargement : {loadError}</span>
          <button
            onClick={load}
            type="button"
            className="px-3 py-1.5 rounded-lg bg-white border border-red-200 text-red-700 font-bold shrink-0"
          >
            Réessayer
          </button>
        </div>
      )}

      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3] space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <button onClick={onBack} type="button" className="text-xs font-bold text-gold-700 hover:text-stone-900">
              ← Retour au calendrier
            </button>
            <h2 className="text-2xl font-serif font-bold text-stone-900 mt-2">{shortDate(date)}</h2>
            <p className="text-xs text-stone-500">Thème de la semaine : {theme}</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => moveDay(-1)}
              type="button"
              className="px-3 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-xs font-bold text-stone-800"
            >
              ‹ Jour précédent
            </button>
            <button
              onClick={() => moveDay(1)}
              type="button"
              className="px-3 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-xs font-bold text-stone-800"
            >
              Jour suivant ›
            </button>
          </div>
        </div>

        {/* Progression de la rédaction de la semaine, affichée sur chaque page de jour */}
        {canEdit && (
          <AiProgressPanel
            weekStart={startOfWeek(date)}
            isOwner={isOwner}
            notify={notify}
            refreshKey={progressKey}
          />
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {NETWORKS.map((n) => {
            const active = network === n.id;
            const count = dayPosts.filter((p) => p.platform === n.id).length;
            return (
              <button
                key={n.id}
                type="button"
                onClick={() => switchNetwork(n.id)}
                className={`py-2.5 px-3 rounded-xl text-xs font-bold transition-all border ${
                  active
                    ? 'bg-stone-900 text-amber-200 border-stone-900 shadow'
                    : 'bg-[#F4EFE6] text-stone-700 border-[#E2D5C3] hover:bg-[#E8DFC9]'
                }`}
              >
                <i className={`${n.icon} mr-1.5`}></i>
                {n.label} <span className="opacity-70">({count})</span>
              </button>
            );
          })}
        </div>

        {postsForNetwork.length > 1 && (
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[#E2D5C3]">
            <span className="text-[11px] text-stone-500 font-semibold">Publications du jour sur {netLabel} :</span>
            {postsForNetwork.map((item, idx) => {
              const selected = current?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setFocusId(item.id)}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-bold border transition-all ${
                    selected
                      ? 'bg-stone-900 text-amber-200 border-stone-900'
                      : 'bg-white text-stone-700 border-[#E2D5C3] hover:bg-[#F4EFE6]'
                  }`}
                >
                  #{idx + 1} · {item.format}{item.is_short ? ' · short' : ''}
                </button>
              );
            })}
          </div>
        )}

        {canEdit && current && group.length > 1 && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-[#E2D5C3]">
            <div className="text-[11px] text-stone-600">
              <span className="font-bold text-stone-800">
                {isShort ? 'Même short sur :' : 'Même publication sur :'}
              </span>{' '}
              {group.map((g) => `${labelOf(g.platform)} (${g.reviewed_at ? 'validé' : g.ai_generated_at ? 'à valider' : 'à rédiger'})`).join(' · ')}
            </div>
            {toValidate.length > 0 && (
              <button
                type="button"
                onClick={validateGroup}
                disabled={busy}
                className="px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold shadow hover:bg-emerald-800 disabled:opacity-50 whitespace-nowrap"
              >
                {busy ? 'Validation...' : `Valider les ${toValidate.length} version(s)`}
              </button>
            )}
          </div>
        )}

        {canEdit && current && !isShort && (
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[#E2D5C3]">
            <span className="text-[11px] text-stone-500 font-semibold">Décliner vers :</span>
            {otherNetworks.map((n) => (
              <button
                key={n.id}
                type="button"
                disabled={busy}
                onClick={() => cloneToNetwork(n.id)}
                className="px-3 py-1.5 rounded-full bg-white hover:bg-[#F4EFE6] border border-[#E2D5C3] text-[11px] font-bold text-stone-800 disabled:opacity-50"
              >
                <i className={`${n.icon} mr-1`}></i>
                {n.label}
              </button>
            ))}
          </div>
        )}

        {canEdit && current && isShort && (
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[#E2D5C3]">
            <span className="text-[11px] text-stone-500 font-semibold">Ce short (tous réseaux) :</span>
            <ShortDeleteButton
              postId={current.id}
              status={current.status}
              notify={notify}
              onDeleted={onShortDeleted}
            />
          </div>
        )}
      </div>

      {current ? (
        <PostEditor
          key={current.id}
          post={current}
          themeTitle={theme}
          ownerTimezone={timezone}
          lockedPlatform={current.platform}
          onUpdated={onUpdated}
          onDeleted={onDeleted}
          onClose={onBack}
          onRefresh={load}
          notify={notify}
        />
      ) : (
        <div className="bg-white border border-[#E2D5C3] rounded-3xl p-10 text-center space-y-4">
          <p className="text-sm text-stone-600">
            {focusId === NONE
              ? `Aucune fiche dédiée sur ${netLabel} pour cette date.`
              : `Aucune publication sur ${netLabel} pour cette date.`}
          </p>
          {canEdit && (
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value)}
                className="bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-2.5 text-xs font-bold"
              >
                {FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
              <button
                onClick={addPost}
                disabled={busy}
                type="button"
                className="px-4 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow disabled:opacity-50"
              >
                + Ajouter sur {netLabel}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

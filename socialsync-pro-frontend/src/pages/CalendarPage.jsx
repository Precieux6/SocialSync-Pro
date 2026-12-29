// socialsync-pro-frontend/src/pages/CalendarPage.jsx
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, isGenerationNotOpen } from '../services/api';
import { useAuth } from '../context/AuthContext';
import DayPage from './DayPage';
import AiStatusPanel from '../components/calendar/AiStatusPanel';
import {
  MONTH_NAMES, addDays, buildMonthWeeks, buildWeek, dayMonth, shortDate, todayIso,
} from '../utils/calendarGrid';
import { FORMATS } from '../constants/formats';

const READ_ONLY_ROLE = 'Relecteur / Client';
const NO_THEME = 'Thème à définir';
// Réseau principal : seul il produit une carte par créneau dans la grille
const MAIN_PLATFORM = 'instagram';

const STATUS_STYLE = {
  brouillon: 'bg-stone-100 text-stone-700 border-stone-200',
  programme: 'bg-amber-100 text-amber-800 border-amber-200',
  publie: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  echec: 'bg-red-100 text-red-700 border-red-200',
};

const STATUS_LABEL = {
  brouillon: 'Brouillon',
  programme: 'Programmé',
  publie: 'Publié',
  echec: 'Échec',
};

// Une publication en erreur de rédaction est signalée tant qu'elle n'a pas été rédigée
const isGenError = (post) => Boolean(post.gen_error) && !post.ai_generated_at;

const badgeOf = (post) => {
  if (isGenError(post)) {
    return { label: 'Erreur', style: 'bg-red-100 text-red-700 border-red-200' };
  }
  if (post.ai_generated_at && !post.reviewed_at && post.status === 'brouillon') {
    return { label: 'À valider', style: 'bg-amber-100 text-amber-800 border-amber-200' };
  }
  return {
    label: STATUS_LABEL[post.status] || post.status,
    style: STATUS_STYLE[post.status] || STATUS_STYLE.brouillon,
  };
};

// Fenêtre d'une semaine, telle que renvoyée par le serveur dans le statut ou la réponse de rédaction.
// briefOpen : le brief peut être écrit. open : le contenu complet peut être rédigé (vendredi à dimanche).
const windowLabelOf = (win) => {
  if (!win) return null;
  if (win.open) return { text: 'Rédaction complète ouverte', style: 'text-emerald-700' };
  if (win.briefOpen) {
    return {
      text: `Brief possible · rédaction complète à partir du ${shortDate(win.opensOn)}`,
      style: 'text-stone-600',
    };
  }
  return { text: 'Semaine écoulée', style: 'text-stone-400' };
};

const shiftMonthAnchor = (iso, delta) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + delta, 1)).toISOString().slice(0, 10);
};

const routeFromHash = () => {
  const h = window.location.hash;
  let m = /^#post\/(\d{4}-\d{2}-\d{2})\/([0-9a-f-]{36})$/i.exec(h);
  if (m) return { date: m[1], id: m[2], platform: null };
  m = /^#jour\/(\d{4}-\d{2}-\d{2})\/(instagram|facebook|tiktok|youtube)$/.exec(h);
  if (m) return { date: m[1], id: null, platform: m[2] };
  return null;
};

// Libellé lisible d'un créneau renvoyé par le serveur : « lundi 7 décembre · Photo »
const libelleOf = (c) => {
  const jour = new Date(`${c.date}T00:00:00Z`).toLocaleDateString('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
  });
  return `${jour} · ${c.format}`;
};

// Trois propositions de thème, à la demande. Choisir l'une d'elles la renseigne comme thème de la semaine.
function ThemeProposalsPanel({ state, busy, onPick, onClose }) {
  return (
    <div className="bg-white border border-[#D6AC66] rounded-2xl p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[10px] font-bold text-gold-700 uppercase tracking-widest">Propositions de thème</span>
        <button type="button" onClick={onClose} className="text-xs font-bold text-stone-500 hover:text-stone-900">
          Fermer
        </button>
      </div>

      {state.loading && <p className="text-xs text-stone-500">Recherche des idées en cours...</p>}
      {!state.loading && state.items.length === 0 && (
        <p className="text-xs italic text-stone-400">Aucune proposition.</p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {state.items.map((p, i) => (
          <div key={`${p.titre}-${i}`} className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-xl p-3 space-y-2 flex flex-col">
            <h4 className="font-serif font-bold text-sm text-stone-900">{p.titre}</h4>
            <p className="text-[11px] text-stone-600 flex-1">{p.angle}</p>
            <button
              type="button"
              disabled={busy}
              onClick={() => onPick(p.titre)}
              className="px-3 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold disabled:opacity-50"
            >
              Choisir ce thème
            </button>
          </div>
        ))}
      </div>

      <p className="text-[10px] text-stone-500">
        Le thème choisi remplace le thème actuel de la semaine. Les contenus déjà rédigés pour l'ancien thème sont effacés
        et seront réécrits. Le brief des jours de la semaine est ensuite proposé.
      </p>
    </div>
  );
}

function AddPostModal({ date, onClose, onCreated, notify }) {
  const [busy, setBusy] = useState(false);

  const create = async (format) => {
    setBusy(true);
    try {
      const r = await api.calendar.createPost({ post_date: date, format, platform: MAIN_PLATFORM });
      onCreated(r.post);
    } catch (e) {
      notify(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-stone-900/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-[#FAF7F2] border-2 border-[#D6AC66] w-full max-w-md rounded-3xl p-6 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#E2D5C3] pb-3">
          <div>
            <span className="text-[10px] font-bold text-gold-700 uppercase tracking-widest block">Hors calendrier</span>
            <h3 className="font-serif font-bold text-stone-900 text-lg">{shortDate(date)}</h3>
          </div>
          <button onClick={onClose} className="text-stone-400 hover:text-stone-900 text-xl px-2">×</button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {FORMATS.map((f) => (
            <button
              key={f}
              disabled={busy}
              onClick={() => create(f)}
              className="px-3 py-3 rounded-xl bg-[#F4EFE6] hover:bg-white border border-[#E2D5C3] hover:border-gold-500 text-xs font-bold text-stone-800 disabled:opacity-50"
            >
              {f}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function CalendarPage({ notify }) {
  const { userRole } = useAuth();
  // Affichage par défaut : semaine
  const [mode, setMode] = useState('week');
  const [anchor, setAnchor] = useState(() => todayIso());
  const [scrollToToday, setScrollToToday] = useState(false);
  const today = todayIso();
  const todayRef = useRef(null);

  const [route, setRoute] = useState(routeFromHash);
  const canEdit = Boolean(userRole) && userRole !== READ_ONLY_ROLE;

  // Rédaction automatique : lue depuis le profil (l'API de statut ne la renvoie pas)
  const [autoGenerate, setAutoGenerate] = useState(null);

  const view = useMemo(() => {
    if (mode === 'week') return buildWeek(anchor);
    const [y, m] = anchor.split('-').map(Number);
    return buildMonthWeeks(y, m - 1);
  }, [mode, anchor]);
  const { from, to, weeks } = view;

  const [posts, setPosts] = useState([]);
  const [themes, setThemes] = useState({});
  // Fenêtres par semaine : { [weekStart]: { briefOpen, open, opensOn, closesOn } }, renvoyées par le serveur
  const [windows, setWindows] = useState({});
  const [timezone, setTimezone] = useState('Europe/Paris');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [editingWeek, setEditingWeek] = useState(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [busyWeek, setBusyWeek] = useState(null);
  const [adding, setAdding] = useState(null);
  // Progression de la rédaction manuelle : contenu en cours (libellé complet), nombre rédigé
  const [progress, setProgress] = useState(null);
  // Propositions de thème, par semaine : { [weekStart]: { loading, items } }
  const [proposals, setProposals] = useState({});

  useEffect(() => {
    const onHash = () => setRoute(routeFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (!canEdit) return;
    api.profile.get()
      .then((r) => setAutoGenerate(Boolean(r.automation?.autoGenerate)))
      .catch(() => setAutoGenerate(null));
  }, [canEdit]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const r = await api.calendar.posts(from, to);
      setPosts(r.posts || []);
      setThemes(r.themes || {});
      setWindows(r.windows || {});
      setTimezone(r.timezone || 'Europe/Paris');
    } catch (e) {
      setLoadError(e.message);
      setPosts([]);
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  // Données rechargées au montage, puis à chaque retour du détail d'un jour (la grille reflète alors l'état réel)
  useEffect(() => {
    if (!route) load();
  }, [load, route]);

  useEffect(() => {
    if (scrollToToday && todayRef.current) {
      todayRef.current.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      setScrollToToday(false);
    }
  }, [scrollToToday, weeks]);

  // Seules les lignes du réseau principal alimentent la grille : une carte par créneau
  const mainPostsByDate = useMemo(() => {
    const map = {};
    for (const p of posts) {
      if ((p.platform || MAIN_PLATFORM) !== MAIN_PLATFORM) continue;
      (map[p.post_date] ||= []).push(p);
    }
    return map;
  }, [posts]);

  const goPrev = () => setAnchor((a) => (mode === 'week' ? addDays(a, -7) : shiftMonthAnchor(a, -1)));
  const goNext = () => setAnchor((a) => (mode === 'week' ? addDays(a, 7) : shiftMonthAnchor(a, 1)));
  const goToday = () => {
    setAnchor(todayIso());
    setScrollToToday(true);
  };

  const openPost = (post) => {
    const net = post.platform || MAIN_PLATFORM;
    window.location.hash = `jour/${post.post_date}/${net}`;
  };
  const closeDayPage = () => {
    window.location.hash = '';
  };

  const titleLabel = mode === 'week'
    ? `Du ${dayMonth(from)} au ${dayMonth(to)} ${to.slice(0, 4)}`
    : `${MONTH_NAMES[Number(anchor.slice(5, 7)) - 1]} ${anchor.slice(0, 4)}`;

  // Rédaction complète d'une semaine. Ne se lance que dans la fenêtre vendredi-dimanche.
  // Le brief, lui, est écrit automatiquement dès la saisie du thème : ce bouton ne le déclenche pas.
  // Arrêt à la première erreur, à la fin, ou si la rédaction ne peut pas avancer.
  const generateWeek = useCallback(async (weekStart) => {
    setBusyWeek(weekStart);
    setProgress({ weekStart, date: null, label: null, produced: 0 });

    let opened = true;
    try {
      await api.calendar.requestWeek(weekStart);
    } catch (e) {
      if (!isGenerationNotOpen(e)) {
        notify(e.message);
        setBusyWeek(null);
        setProgress(null);
        return;
      }
      opened = false;
    }

    let produced = 0;
    let failed = 0;
    let skipped = null;
    try {
      if (opened) {
        for (let step = 0; step < 120; step++) {
          const r = await api.ai.generateWeek(weekStart);
          if (r.done) break;
          if (r.skipped) {
            skipped = r.skipped;
            break;
          }
          produced += r.generated || 0;
          failed += r.failed || 0;
          const cur = Array.isArray(r.current) && r.current.length ? r.current[0] : null;
          setProgress({
            weekStart,
            date: cur?.date ?? null,
            label: cur ? libelleOf(cur) : null,
            produced,
          });
          // Arrêt à la première erreur : sans cela, la même publication serait retentée jusqu'à 120 fois
          if (r.failed > 0) break;
        }
      }

      if (!opened) {
        notify(`La rédaction complète de la semaine du ${shortDate(weekStart)} s'ouvre le vendredi précédent. Le brief, lui, est déjà écrit.`);
      } else if (skipped === 'hors_fenetre') {
        notify(`La rédaction complète de la semaine du ${shortDate(weekStart)} n'est pas encore ouverte.`);
      } else if (skipped === 'budget') {
        notify('Temps imparti atteint. Relancez « Rédiger » pour poursuivre.');
      } else if (failed > 0) {
        notify(`${failed} publication(s) en erreur. Ouvrez le jour concerné, corrigez la cause puis relancez « Rédiger ».`);
      } else {
        notify(produced
          ? `${produced} élément(s) rédigé(s) pour la semaine du ${shortDate(weekStart)}.`
          : 'Rien à rédiger : cette semaine est déjà prête.');
      }
    } catch (e) {
      notify(e.message);
    } finally {
      setBusyWeek(null);
      setProgress(null);
      await load();
    }
  }, [load, notify]);

  // Enregistrement du thème. Un titre passé en argument (proposition choisie) remplace la saisie.
  // Le serveur efface les contenus de l'ancien thème, propose les thématiques du jour puis écrit le brief.
  // Le contenu complet n'est pas lancé ici : il attend la fenêtre vendredi-dimanche.
  const saveTheme = async (weekStart, forcedTitle = null) => {
    const title = String(forcedTitle ?? draftTitle).trim();
    if (!title) return;
    try {
      const r = await api.calendar.updateTheme(weekStart, title);
      setEditingWeek(null);
      closeProposals(weekStart);
      await load();

      const g = r?.generation || {};
      notify(g.message || `Thème de la semaine du ${shortDate(weekStart)} enregistré.`);
    } catch (e) {
      notify(e.message);
    }
  };

  const proposeThemes = async (weekStart) => {
    setProposals((p) => ({ ...p, [weekStart]: { loading: true, items: [] } }));
    try {
      const r = await api.ai.proposeThemes(weekStart);
      setProposals((p) => ({ ...p, [weekStart]: { loading: false, items: r.propositions || [] } }));
    } catch (e) {
      notify(e.message);
      closeProposals(weekStart);
    }
  };

  const closeProposals = (weekStart) => {
    setProposals((p) => {
      const next = { ...p };
      delete next[weekStart];
      return next;
    });
  };

  const onPostCreated = (post) => {
    setAdding(null);
    notify('Publication ajoutée.');
    if (post?.post_date && post?.id) {
      window.location.hash = `jour/${post.post_date}/${post.platform || MAIN_PLATFORM}`;
    } else {
      load();
    }
  };

  if (route) {
    return (
      <DayPage
        key={window.location.hash}
        route={route}
        notify={notify}
        canEdit={canEdit}
        timezone={timezone}
        onBack={closeDayPage}
      />
    );
  }

  return (
    <div className="space-y-6">
      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-serif font-bold text-stone-900">Calendrier éditorial</h2>
          <p className="text-xs text-stone-500 mt-1">
            Cliquez sur une publication pour l'ouvrir sur sa page. Le « + » ajoute une publication hors plan.
          </p>
          <p className="text-xs font-bold text-gold-700 mt-2">Aujourd'hui : {shortDate(today)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] p-1">
            {[['week', 'Semaine'], ['month', 'Mois']].map(([id, label]) => (
              <button
                key={id}
                onClick={() => setMode(id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                  mode === id ? 'bg-white text-stone-900 shadow' : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <button onClick={goPrev} className="px-3 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 font-bold">‹</button>
          <button onClick={goToday} className="px-3 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-xs font-bold text-stone-800">
            Aujourd'hui
          </button>
          <button onClick={goNext} className="px-3 py-2 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 font-bold">›</button>
          <div className="min-w-[200px] text-center font-serif font-bold text-stone-900 text-sm">
            {titleLabel}
          </div>
        </div>
      </div>

      {loadError && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span>Impossible de charger le calendrier : {loadError}</span>
          <button onClick={load} className="px-3 py-1.5 rounded-lg bg-white border border-red-200 text-red-700 font-bold shrink-0">
            Réessayer
          </button>
        </div>
      )}

      {loading && <p className="text-xs text-stone-500">Chargement du calendrier...</p>}

      <div className="bg-[#FAF7F2] border-2 border-[#D6AC66]/60 rounded-3xl p-4 overflow-x-auto">
        <div className="min-w-[860px] space-y-4">
          {weeks.map((week) => {
            const title = themes[week.weekStart];
            const busy = busyWeek === week.weekStart;
            const win = windowLabelOf(windows[week.weekStart]);
            return (
              <div key={week.weekStart} className="space-y-2 border-b border-[#E2D5C3] pb-4 last:border-b-0">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  {editingWeek === week.weekStart ? (
                    <div className="flex flex-1 flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        maxLength={200}
                        placeholder="Thème de la semaine"
                        className="flex-1 bg-[#F4EFE6] border border-[#D6AC66] rounded-xl p-2.5 text-sm font-semibold text-stone-900 focus:outline-none"
                      />
                      <button onClick={() => saveTheme(week.weekStart)} className="px-4 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold">
                        Enregistrer
                      </button>
                      <button onClick={() => setEditingWeek(null)} className="px-4 py-2 rounded-xl bg-[#F4EFE6] text-stone-700 text-xs font-bold">
                        Annuler
                      </button>
                    </div>
                  ) : (
                    <div className="flex-1 min-w-0">
                      <span className="text-[10px] font-bold text-gold-700 uppercase tracking-wider">
                        {week.weekNum ? `S${week.weekNum} · ` : ''}du {dayMonth(week.days[0].date)} au {dayMonth(week.days[6].date)}
                      </span>
                      <h3 className={`font-serif font-bold text-base uppercase tracking-wide truncate ${title ? 'text-stone-900' : 'text-stone-400 italic normal-case'}`}>
                        {title || NO_THEME}
                      </h3>
                      {win && <p className={`text-[10px] font-bold ${win.style}`}>{win.text}</p>}
                    </div>
                  )}

                  <div className="flex items-center gap-2 flex-wrap">
                    {busy && (
                      <span className="text-[11px] font-bold text-gold-700">
                        {progress?.label ? `En cours : ${progress.label}` : 'Rédaction en cours...'}
                      </span>
                    )}
                    {canEdit && editingWeek !== week.weekStart && (
                      <button
                        onClick={() => { setEditingWeek(week.weekStart); setDraftTitle(title || ''); }}
                        className="bg-[#FAF7F2] hover:bg-gold-500 hover:text-white text-stone-800 text-xs font-bold px-3 py-1.5 rounded-full border border-gold-600 transition-all"
                      >
                        {title ? 'Modifier le thème' : 'Saisir le thème'}
                      </button>
                    )}
                    {canEdit && (
                      <button
                        onClick={() => proposeThemes(week.weekStart)}
                        disabled={busyWeek !== null || proposals[week.weekStart]?.loading}
                        title="Trois idées de thème, à choisir : rien n'est enregistré avant votre choix"
                        className="bg-[#FAF7F2] hover:bg-gold-500 hover:text-white text-stone-800 text-xs font-bold px-3 py-1.5 rounded-full border border-gold-600 transition-all disabled:opacity-50"
                      >
                        Proposer des thèmes ✨
                      </button>
                    )}
                    {canEdit && (
                      <button
                        onClick={() => generateWeek(week.weekStart)}
                        disabled={busyWeek !== null}
                        title="Rédige le contenu complet des publications vides (légende, script, visuels). Disponible du vendredi au dimanche précédant la semaine."
                        className="bg-stone-900 text-amber-200 hover:bg-stone-800 text-xs font-bold px-3 py-1.5 rounded-full disabled:opacity-50"
                      >
                        {busy ? 'En cours...' : 'Rédiger 🤖'}
                      </button>
                    )}
                  </div>
                </div>

                {canEdit && proposals[week.weekStart] && (
                  <ThemeProposalsPanel
                    state={proposals[week.weekStart]}
                    busy={busyWeek !== null}
                    onPick={(t) => saveTheme(week.weekStart, t)}
                    onClose={() => closeProposals(week.weekStart)}
                  />
                )}

                {canEdit && (
                  <AiStatusPanel
                    weekStart={week.weekStart}
                    notify={notify}
                    autoGenerate={autoGenerate}
                    busy={busy}
                    canCheckKey={userRole !== READ_ONLY_ROLE}
                    currentLabel={busy ? progress?.label : null}
                  />
                )}

                <div className="grid grid-cols-7 gap-2">
                  {week.days.map((day) => {
                    const isToday = day.date === today;
                    const dayPosts = mainPostsByDate[day.date] || [];
                    const enCours = progress?.weekStart === week.weekStart && progress?.date === day.date;
                    return (
                      <div
                        key={day.date}
                        ref={isToday ? todayRef : null}
                        className={`rounded-xl border border-[#E2D5C3] p-1.5 min-h-[120px] space-y-1 ${
                          day.inMonth ? 'bg-white' : 'bg-[#F4EFE6]/50 opacity-60'
                        } ${isToday ? 'ring-2 ring-gold-500' : ''} ${enCours ? 'ring-2 ring-amber-500 bg-amber-50' : ''}`}
                      >
                        <div className="flex items-start justify-between">
                          <div className="leading-tight">
                            <span className="block text-[9px] font-bold uppercase tracking-wider text-stone-500">
                              {day.label}{isToday ? ' · auj.' : ''}
                            </span>
                            <span className="text-xs font-bold text-stone-800">{day.day}</span>
                          </div>
                          <button
                            onClick={() => setAdding({ date: day.date })}
                            title="Ajouter une publication hors plan"
                            className="w-5 h-5 rounded-full bg-[#FAF7F2] border border-[#D6AC66] text-stone-800 font-bold text-xs flex items-center justify-center hover:bg-stone-900 hover:text-amber-200"
                          >
                            +
                          </button>
                        </div>

                        {dayPosts.map((post) => {
                          const badge = badgeOf(post);
                          const failed = isGenError(post);
                          return (
                            <button
                              key={post.id}
                              onClick={() => openPost(post)}
                              title={failed ? `Erreur de rédaction : ${post.gen_error}` : undefined}
                              className={`w-full text-left rounded-lg border p-1.5 transition-all ${
                                failed
                                  ? 'border-red-300 bg-red-50 hover:border-red-500'
                                  : 'border-[#E2D5C3] bg-[#FAF7F2] hover:border-gold-500'
                              }`}
                            >
                              <span className="text-[10px] font-bold text-stone-800 block leading-tight">
                                {post.format}{post.is_adhoc ? ' · hors plan' : ''}
                              </span>
                              <span className={`inline-block mt-0.5 text-[9px] font-bold px-1.5 py-0.5 rounded-full border ${badge.style}`}>
                                {badge.label}
                              </span>
                              {post.subject_stale && (
                                <span className="block text-[9px] font-bold text-amber-700 mt-0.5">Sujet modifié</span>
                              )}
                              {post.scheduled_at && post.status === 'programme' && (
                                <span className="block text-[9px] text-stone-500 mt-0.5">
                                  {new Date(post.scheduled_at).toLocaleString('fr-FR', {
                                    dateStyle: 'short', timeStyle: 'short', timeZone: timezone,
                                  })}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {adding && (
        <AddPostModal
          date={adding.date}
          onClose={() => setAdding(null)}
          onCreated={onPostCreated}
          notify={notify}
        />
      )}
    </div>
  );
}

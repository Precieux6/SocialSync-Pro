// socialsync-pro-frontend/src/components/setup/ShortsPlanForm.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../services/api';

// Réseaux visés par chaque short (même liste que le backend : SHORTS_NETWORKS)
const NETWORKS = [
  { id: 'instagram', label: 'Instagram' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'tiktok', label: 'TikTok' },
  { id: 'youtube', label: 'YouTube' },
];

// Index 0 = lundi, comme dans le backend
const WEEKDAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];

const MAX_PER_DAY = 2;
const MAX_SLOTS = 10;
const DEFAULT_TIME = '18:00';
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// Configuration par défaut, identique à DEFAULT_SHORTS_PLAN côté backend
const DEFAULT_SLOTS = [2, 5].map((weekday) => ({
  weekday,
  publish_times: Object.fromEntries(NETWORKS.map((n) => [n.id, DEFAULT_TIME])),
}));

const input =
  'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500';

const btnPrimary =
  'px-5 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 disabled:opacity-50';
const btnSecondary =
  'px-4 py-2.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold hover:bg-[#E8DFC9] disabled:opacity-50';
const btnDanger =
  'px-3 py-1.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-bold hover:bg-red-100 disabled:opacity-50';

// Clé React stable pour chaque créneau affiché
let uid = 0;
const newKey = () => ++uid;

const toEditable = (slot) => ({
  _k: newKey(),
  weekday: Number(slot.weekday),
  publish_times: {
    ...Object.fromEntries(NETWORKS.map((n) => [n.id, DEFAULT_TIME])),
    ...(slot.publish_times || {}),
  },
});

const toPayload = (slots) => slots.map(({ _k, ...rest }) => rest);

// Nombre de shorts par jour de la semaine
function countsByDay(slots) {
  const counts = new Map();
  for (const s of slots) counts.set(s.weekday, (counts.get(s.weekday) || 0) + 1);
  return counts;
}

// Premier message d'erreur de la configuration, ou null si elle est valide
function validate(slots) {
  if (slots.length === 0) return 'Ajoutez au moins un short.';
  if (slots.length > MAX_SLOTS) return `${MAX_SLOTS} shorts maximum par semaine.`;

  for (const [day, count] of countsByDay(slots)) {
    if (count > MAX_PER_DAY) {
      return `${WEEKDAYS[day]} : ${MAX_PER_DAY} shorts maximum par jour (${count} configurés).`;
    }
  }

  for (const s of slots) {
    for (const n of NETWORKS) {
      const value = s.publish_times[n.id];
      if (!TIME_RE.test(value || '')) {
        return `${WEEKDAYS[s.weekday]} : heure invalide pour ${n.label} (« ${value || ''} »).`;
      }
    }
  }
  return null;
}

// Jour le moins chargé, pour proposer un nouveau créneau sans dépasser le maximum
function freeWeekday(slots) {
  const counts = countsByDay(slots);
  for (let d = 0; d < 7; d++) {
    if ((counts.get(d) || 0) < MAX_PER_DAY) return d;
  }
  return 0;
}

export default function ShortsPlanForm({ notify }) {
  const [slots, setSlots] = useState(null);
  const [isDefault, setIsDefault] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const r = await api.profile.get();
      const plan = r.settings?.shorts_plan;
      setSlots((plan?.slots || []).map(toEditable));
      setIsDefault(Boolean(r.settings?.shorts_plan_is_default));
      setDirty(false);
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const touch = (next) => {
    setSlots(next);
    setDirty(true);
    setError(null);
  };

  const changeDay = (key, weekday) =>
    touch(slots.map((s) => (s._k === key ? { ...s, weekday: Number(weekday) } : s)));

  const changeTime = (key, networkId, value) =>
    touch(slots.map((s) => (
      s._k === key
        ? { ...s, publish_times: { ...s.publish_times, [networkId]: value } }
        : s
    )));

  const remove = (key) => touch(slots.filter((s) => s._k !== key));

  const add = () => {
    if (slots.length >= MAX_SLOTS) return;
    touch([
      ...slots,
      toEditable({
        weekday: freeWeekday(slots),
        publish_times: Object.fromEntries(NETWORKS.map((n) => [n.id, DEFAULT_TIME])),
      }),
    ]);
  };

  const restoreDefault = () => {
    touch(DEFAULT_SLOTS.map(toEditable));
  };

  const save = async () => {
    const problem = validate(slots);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.profile.saveShortsPlan({
        max_per_day: MAX_PER_DAY,
        max_per_week: MAX_SLOTS,
        slots: toPayload(slots),
      });
      if (notify) notify(r.message || 'Configuration des shorts enregistrée.');
      await load();
    } catch (e) {
      setError(e.message);
      if (notify) notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (slots === null) {
    return error
      ? <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl">{error}</div>
      : <p className="text-xs text-stone-500">Chargement de la configuration des shorts...</p>;
  }

  const counts = countsByDay(slots);

  return (
    <div className="space-y-4">
      <p className="text-xs text-stone-600">
        Pour chaque vidéo « Vidéo long format », SocialSync Pro extrait un short par créneau ci-dessous.
        Chaque créneau donne l'heure de publication sur chaque réseau. Maximum {MAX_PER_DAY} shorts par jour
        et {MAX_SLOTS} par semaine. Les changements ne concernent que les prochaines découpes.
      </p>

      {isDefault && !dirty && (
        <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 text-xs rounded-xl">
          Configuration par défaut affichée. Elle sera enregistrée dès votre première modification.
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl">{error}</div>
      )}

      {slots.length === 0 && (
        <p className="text-xs italic text-stone-400">Aucun short configuré : les découpes seront refusées.</p>
      )}

      <div className="space-y-3">
        {slots.map((s, i) => {
          const dayCount = counts.get(s.weekday) || 0;
          return (
            <div key={s._k} className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-bold text-stone-500">Short {i + 1}</span>
                  <select
                    className={`${input} w-40 font-bold`}
                    value={s.weekday}
                    onChange={(e) => changeDay(s._k, e.target.value)}
                  >
                    {WEEKDAYS.map((label, d) => (
                      <option key={d} value={d}>{label}</option>
                    ))}
                  </select>
                  {dayCount > MAX_PER_DAY && (
                    <span className="text-[10px] font-bold text-red-700">Trop de shorts ce jour-là</span>
                  )}
                </div>
                <button type="button" onClick={() => remove(s._k)} className={btnDanger}>
                  Retirer
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {NETWORKS.map((n) => (
                  <div key={n.id}>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-stone-600 mb-1">
                      {n.label}
                    </label>
                    <input
                      type="time"
                      className={input}
                      value={s.publish_times[n.id] || ''}
                      onChange={(e) => changeTime(s._k, n.id, e.target.value)}
                    />
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#E2D5C3]">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={add}
            disabled={busy || slots.length >= MAX_SLOTS}
            className={btnSecondary}
          >
            + Ajouter un short
          </button>
          <button type="button" onClick={restoreDefault} disabled={busy} className={btnSecondary}>
            Rétablir la valeur par défaut
          </button>
        </div>
        <button type="button" onClick={save} disabled={busy || !dirty} className={btnPrimary}>
          {busy ? 'Enregistrement...' : 'Enregistrer les shorts'}
        </button>
      </div>

      <p className="text-[10px] text-stone-500">
        {slots.length} / {MAX_SLOTS} shorts configurés cette semaine.
      </p>
    </div>
  );
}

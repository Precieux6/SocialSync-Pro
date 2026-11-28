// socialsync-pro-frontend/src/components/calendar/PostEditor.jsx
import React, { useState } from 'react';
import { api, uploadFile } from '../../services/api';
import { addDays } from '../../utils/calendarGrid';

const PLATFORMS = [
  { id: 'instagram', label: 'Instagram' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'youtube', label: 'YouTube' },
  { id: 'tiktok', label: 'TikTok' },
];

const SUGGESTED_TAGS = ['@followers', '@everyone'];
const MAX_TAGS = 30;
// Formats filmés : médias vidéo, script et miniature
const VIDEO_FORMAT_LIST = ['Vidéo courte', 'Vidéo long format', 'Séance YouTube', 'Live'];
// Instagram n'accepte que le JPEG pour les images publiées via l'API
const ACCEPTED_IMAGE_TYPES = 'image/jpeg, image/jpg';
// Une semaine peut compter plusieurs étapes avant d'atteindre la publication modifiée
const MAX_REGEN_STEPS = 12;

const toForm = (post) => ({
  brief: post.brief || '',
  caption: post.caption || '',
  image_prompt: post.image_prompt || '',
  thumbnail_prompt: post.thumbnail_prompt || '',
  script: post.script || '',
  slides: post.slides?.length ? post.slides : [''],
  media_urls: post.media_urls || [],
  video_url: post.video_url || '',
  tags: post.tags || [],
  first_comment: post.first_comment || '',
});

const toLocalInputValue = (date, tz) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const v = (type) => parts.find((p) => p.type === type).value;
  return `${v('year')}-${v('month')}-${v('day')}T${v('hour')}:${v('minute')}`;
};

export default function PostEditor({
  post,
  themeTitle,
  ownerTimezone,
  onUpdated,
  onDeleted,
  onClose,
  notify,
}) {
  const [form, setForm] = useState(toForm(post));
  const [platform, setPlatform] = useState(post.platform || 'instagram');
  const [tagInput, setTagInput] = useState('');
  const [scheduleAt, setScheduleAt] = useState(() =>
    toLocalInputValue(new Date(Date.now() + 60 * 60 * 1000), ownerTimezone || 'Europe/Paris')
  );
  const [busy, setBusy] = useState(false);
  const [uploadingMedia, setUploadingMedia] = useState(false);

  const readOnly = post.status === 'publie';
  const canDelete = post.is_adhoc && !readOnly;
  const isVideo = VIDEO_FORMAT_LIST.includes(post.format);
  const isCarrousel = post.format === 'Carrousel';
  // Contenu généré par l'IA et pas encore relu : bloque programmation et publication
  const needsReview = Boolean(post.ai_generated_at && !post.reviewed_at);
  const briefChanged = form.brief.trim() !== (post.brief || '').trim();

  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));

  const addTag = (raw) => {
    const tag = String(raw).trim();
    if (!tag || form.tags.includes(tag) || form.tags.length >= MAX_TAGS) return;
    set('tags', [...form.tags, tag]);
  };

  const removeTag = (tag) => set('tags', form.tags.filter((t) => t !== tag));

  // Gestion des slides
  const addSlide = () => set('slides', [...form.slides, '']);
  const updateSlide = (index, value) => {
    const newSlides = [...form.slides];
    newSlides[index] = value;
    set('slides', newSlides);
  };
  const removeSlide = (index) => {
    set('slides', form.slides.filter((_, i) => i !== index));
  };

  // Upload d'images multiples
  const handleImageUpload = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    if (form.media_urls.length + files.length > 10) {
      notify('Vous pouvez téléverser un maximum de 10 fichiers images.');
      return;
    }

    setUploadingMedia(true);
    try {
      const urls = await Promise.all(
        files.map((file, idx) => uploadFile('media', `posts/${post.id}/media_${Date.now()}_${idx}`, file))
      );
      set('media_urls', [...form.media_urls, ...urls]);
      notify('Images ajoutées avec succès.');
    } catch (err) {
      notify(err.message || 'Erreur lors du téléversement des images.');
    } finally {
      setUploadingMedia(false);
    }
  };

  const removeMedia = (index) => {
    set('media_urls', form.media_urls.filter((_, i) => i !== index));
  };

  // Liaison vidéo
  const handleVideoUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingMedia(true);
    try {
      const url = await uploadFile('videos', `posts/${post.id}/video_${Date.now()}`, file);
      set('video_url', url);
      notify('Vidéo synchronisée.');
    } catch (err) {
      notify(err.message || 'Erreur lors du téléversement de la vidéo.');
    } finally {
      setUploadingMedia(false);
    }
  };

  // Téléchargement du script en texte brut
  const downloadScript = () => {
    const content = `TITRE DU POST : ${post.format} (${post.post_date})\nTHÈME : ${themeTitle}\n\nSCRIPT :\n${form.script || 'Aucun script rédigé.'}`;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `script-post-${post.id}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    notify('Script téléchargé (.txt)');
  };

  // Relit la publication depuis le calendrier (la semaine ouverte par weekStart)
  const refreshPost = async (weekStart) => {
    const r = await api.calendar.posts(weekStart, addDays(weekStart, 6));
    return (r.posts || []).find((p) => p.id === post.id) || null;
  };

  // Rédige la semaine étape par étape, jusqu'à ce que la publication modifiée ait un contenu
  const regenerate = async (weekStart) => {
    for (let step = 0; step < MAX_REGEN_STEPS; step++) {
      const r = await api.ai.generateWeek(weekStart);
      if (r.done || !r.generated) return;
      const fresh = await refreshPost(weekStart).catch(() => null);
      if (fresh?.caption?.trim()) return;
    }
  };

  // Enregistre les champs. Un brief modifié sur un contenu validé demande une confirmation.
  const persist = async () => {
    if (briefChanged && post.reviewed_at && post.status !== 'programme') {
      const ok = window.confirm(
        'Ce contenu est validé. Modifier le brief le remplacera par une nouvelle rédaction. Continuer ?'
      );
      if (!ok) return null;
    }
    return api.calendar.updatePost(post.id, { ...form, platform });
  };

  // Suite logique après enregistrement : régénération si le backend l'a demandée
  const afterSave = async (r) => {
    const gen = r.generation;

    if (gen?.reset) {
      notify('Brief enregistré. Rédaction du contenu en cours…');
      let fresh = null;
      try {
        await regenerate(gen.weekStart);
      } finally {
        fresh = await refreshPost(gen.weekStart).catch(() => null);
        onUpdated(fresh || r.post);
      }
      notify('Contenu régénéré. Relisez-le avant de valider.');
      onClose();
      return;
    }

    if (gen?.skipped) notify(gen.skipped);
    else notify('Publication enregistrée.');
    onUpdated(r.post);
  };

  const withBusy = async (fn) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  const onSave = () =>
    withBusy(async () => {
      const r = await persist();
      if (!r) return;
      await afterSave(r);
    });

  const onValidate = () =>
    withBusy(async () => {
      if (briefChanged) {
        notify("Enregistrez d'abord votre modification de brief.");
        return;
      }
      const saved = await api.calendar.updatePost(post.id, { ...form, platform });
      onUpdated(saved.post);
      const r = await api.calendar.validate(post.id);
      onUpdated(r.post);
      notify('Contenu validé.');
    });

  const onGenerateCaption = () =>
    withBusy(async () => {
      const r = await api.ai.caption(form.brief.trim() || post.format, themeTitle, platform);
      set('caption', r.caption || '');
      notify('Légende générée.');
    });

  const onCopyText = async (text, label) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(`${label} copié.`);
    } catch {
      notify('Copie impossible.');
    }
  };

  const onGeneratePrompt = () =>
    withBusy(async () => {
      const r = await api.ai.prompt(themeTitle, platform);
      if (isVideo) {
        set('thumbnail_prompt', r.prompt || '');
      } else {
        set('image_prompt', r.prompt || '');
      }
    });

  const onSchedule = () => {
    if (briefChanged) {
      notify("Enregistrez d'abord votre modification de brief, puis programmez.");
      return;
    }
    withBusy(async () => {
      const saved = await api.calendar.updatePost(post.id, { ...form, platform });
      onUpdated(saved.post);
      const r = await api.calendar.schedule(post.id, scheduleAt);
      onUpdated(r.post);
      notify('Publication programmée.');
    });
  };

  const onPublishNow = () => {
    if (briefChanged) {
      notify("Enregistrez d'abord votre modification de brief, puis publiez.");
      return;
    }
    if (!window.confirm('Publier maintenant ?')) return;
    withBusy(async () => {
      const saved = await api.calendar.updatePost(post.id, { ...form, platform });
      onUpdated(saved.post);
      const r = await api.calendar.publishNow(post.id);
      onUpdated(r.post);
      notify(r.message || 'Publication enregistrée.');
    });
  };

  const onCancelSchedule = () =>
    withBusy(async () => {
      const r = await api.calendar.cancelSchedule(post.id);
      onUpdated(r.post);
      notify('Programmation annulée.');
    });

  const onDelete = () => {
    if (!window.confirm('Supprimer cette publication ?')) return;
    withBusy(async () => {
      await api.calendar.deletePost(post.id);
      notify('Publication supprimée.');
      onDeleted(post.id);
    });
  };

  const inputClass =
    'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500 leading-relaxed disabled:opacity-60';

  return (
    <div className="bg-[#FAF7F2] border-2 border-gold-400 rounded-3xl p-6 space-y-6 shadow-2xl">
      {/* En-tête */}
      <div className="flex flex-col md:flex-row md:items-start justify-between gap-4 border-b border-[#E2D5C3] pb-4">
        <div>
          <span className="text-xs font-bold text-gold-700 uppercase tracking-widest">
            Configuration · {post.format}{post.is_adhoc ? ' (hors plan)' : ''}
          </span>
          <h3 className="font-serif font-bold text-xl text-stone-900 mt-1">
            {post.format} · {post.post_date}
          </h3>
          <p className="text-xs text-stone-500">Thème : {themeTitle}</p>
        </div>
        <button onClick={onClose} type="button" className="text-xs font-bold text-stone-600 hover:text-stone-900 px-4 py-2 bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl">
          Fermer ✕
        </button>
      </div>

      {/* Bandeau de relecture */}
      {needsReview && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <p className="text-xs font-bold text-amber-900">Contenu généré par l'IA, à relire</p>
            <p className="text-[11px] text-amber-800">
              Vérifiez le texte, le ton et les faits avant de valider. Toute modification demandera une nouvelle validation.
            </p>
          </div>
          <button
            type="button"
            onClick={onValidate}
            disabled={busy || readOnly}
            className="px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold shadow hover:bg-emerald-800 shrink-0 disabled:opacity-50"
          >
            Valider le contenu
          </button>
        </div>
      )}

      {/* Onglets horizontaux des réseaux sociaux */}
      <div className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">Réseau social cible</label>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {PLATFORMS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setPlatform(p.id)}
              className={`py-2.5 px-3 rounded-xl text-xs font-bold transition-all border ${
                platform === p.id
                  ? 'bg-stone-900 text-amber-200 border-stone-900 shadow'
                  : 'bg-[#F4EFE6] text-stone-700 border-[#E2D5C3] hover:bg-[#E8DFC9]'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* Brief */}
      <section className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">Brief éditorial</label>
        <textarea
          rows={3}
          value={form.brief}
          disabled={readOnly}
          maxLength={5000}
          onChange={(e) => set('brief', e.target.value)}
          placeholder="Intention du post, angle, points clés à aborder."
          className={inputClass}
        />
        {briefChanged && !readOnly && (
          <p className="text-[11px] font-bold text-gold-700">
            Enregistrer ce brief réécrira le contenu de cette publication.
          </p>
        )}
      </section>

      {/* Médias / vidéo */}
      {!isVideo ? (
        <section className="space-y-3 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex items-center justify-between">
            <div>
              <label className="text-xs font-bold uppercase tracking-wider text-stone-800 block">Médias associés (Images)</label>
              <span className="text-[10px] text-stone-500">Format JPEG recommandé pour Instagram (Max 10)</span>
            </div>
            {!readOnly && form.media_urls.length < 10 && (
              <label className={`px-3 py-1.5 bg-stone-900 text-amber-200 text-xs font-bold rounded-xl cursor-pointer shadow hover:bg-stone-800 ${uploadingMedia ? 'opacity-50 pointer-events-none' : ''}`}>
                📁 {uploadingMedia ? 'Envoi...' : 'Ajouter des images'}
                <input type="file" multiple accept={ACCEPTED_IMAGE_TYPES} className="hidden" onChange={handleImageUpload} />
              </label>
            )}
          </div>
          {form.media_urls.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-2">
              {form.media_urls.map((url, idx) => (
                <div key={idx} className="relative group rounded-xl overflow-hidden border border-[#E2D5C3] bg-white h-20">
                  <img src={url} alt={`Media ${idx + 1}`} className="w-full h-full object-cover" />
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => removeMedia(idx)}
                      className="absolute top-1 right-1 bg-red-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] opacity-80 hover:opacity-100"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="space-y-3 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <label className="text-xs font-bold uppercase tracking-wider text-stone-800 block">Vidéo associée</label>
              <span className="text-[10px] text-stone-500">
                {post.format === 'Vidéo courte' ? 'Format vertical 9:16 recommandé' : 'Format horizontal 16:9 recommandé'}
              </span>
            </div>
            {!readOnly && (
              <label className={`px-3 py-1.5 bg-stone-900 text-amber-200 text-xs font-bold rounded-xl cursor-pointer shadow hover:bg-stone-800 ${uploadingMedia ? 'opacity-50 pointer-events-none' : ''}`}>
                🎬 {uploadingMedia ? 'Envoi...' : 'Sélectionner / Upload'}
                <input type="file" accept="video/*" className="hidden" onChange={handleVideoUpload} />
              </label>
            )}
          </div>
          {form.video_url ? (
            <div className="p-3 bg-white rounded-xl border border-[#E2D5C3] flex items-center justify-between">
              <span className="text-xs font-semibold text-stone-800 truncate max-w-xs">📹 {form.video_url.split('/').pop()}</span>
              <a href={form.video_url} target="_blank" rel="noreferrer" className="text-xs font-bold text-gold-700 hover:underline">
                Prévisualiser
              </a>
            </div>
          ) : (
            <p className="text-xs text-stone-400 italic">Aucune vidéo liée pour le moment.</p>
          )}
        </section>
      )}

      {/* Slides du carrousel */}
      {isCarrousel && (
        <section className="space-y-3 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold uppercase tracking-wider text-stone-800">Slides du Carrousel</label>
            {!readOnly && (
              <button onClick={addSlide} type="button" className="px-3 py-1 bg-stone-900 text-amber-200 text-xs font-bold rounded-lg">
                + Ajouter un slide
              </button>
            )}
          </div>
          {form.slides.map((slideText, idx) => (
            <div key={idx} className="flex gap-2 items-center">
              <span className="text-xs font-bold text-stone-500 w-16">Slide {idx + 1}</span>
              <input
                type="text"
                value={slideText}
                disabled={readOnly}
                onChange={(e) => updateSlide(idx, e.target.value)}
                placeholder={`Contenu du slide ${idx + 1}...`}
                className={inputClass}
              />
              {!readOnly && form.slides.length > 1 && (
                <button onClick={() => removeSlide(idx)} type="button" className="text-red-600 font-bold px-2 hover:bg-red-50 rounded">
                  ✕
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      {/* Script de vidéo */}
      {isVideo && (
        <section className="space-y-3 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <label className="text-xs font-bold uppercase tracking-wider text-stone-800">Script de la vidéo (À lire)</label>
            <button
              type="button"
              onClick={downloadScript}
              className="px-3 py-1.5 bg-stone-900 text-amber-200 text-xs font-bold rounded-xl shadow hover:bg-stone-800"
            >
              📥 Télécharger (.txt)
            </button>
          </div>
          <textarea
            rows={4}
            value={form.script}
            disabled={readOnly}
            onChange={(e) => set('script', e.target.value)}
            placeholder="Rédigez ou générez le script complet..."
            className={inputClass}
          />
        </section>
      )}

      {/* Légende */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">Légende à publier</label>
          <div className="flex gap-2">
            <button
              onClick={onGenerateCaption}
              disabled={busy || readOnly}
              type="button"
              className="bg-gold-600 hover:bg-gold-700 text-white text-xs font-bold px-3 py-1.5 rounded-xl shadow disabled:opacity-50"
            >
              Générer 🤖
            </button>
            <button
              onClick={() => onCopyText(form.caption, 'Légende')}
              disabled={!form.caption}
              type="button"
              className="bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold px-3 py-1.5 rounded-xl hover:bg-[#E8DFC9] disabled:opacity-50"
            >
              Copier
            </button>
          </div>
        </div>
        <textarea
          rows={5}
          value={form.caption}
          disabled={readOnly}
          maxLength={2200}
          onChange={(e) => set('caption', e.target.value)}
          className={inputClass}
        />
        <span className="text-[10px] text-stone-500">{form.caption.length} / 2200 caractères</span>
      </section>

      {/* Prompt image / miniature */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">
            {isVideo ? 'Prompt miniature' : 'Prompt image'}
          </label>
          <div className="flex gap-2">
            <button onClick={onGeneratePrompt} disabled={busy || readOnly} type="button" className="bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold px-3 py-1.5 rounded-xl hover:bg-[#E8DFC9] disabled:opacity-50">
              Suggérer 💡
            </button>
            <button onClick={() => onCopyText(isVideo ? form.thumbnail_prompt : form.image_prompt, 'Prompt')} disabled={!(isVideo ? form.thumbnail_prompt : form.image_prompt)} type="button" className="bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold px-3 py-1.5 rounded-xl hover:bg-[#E8DFC9] disabled:opacity-50">
              Copier
            </button>
          </div>
        </div>
        <textarea
          rows={3}
          value={isVideo ? form.thumbnail_prompt : form.image_prompt}
          disabled={readOnly}
          maxLength={1000}
          onChange={(e) => set(isVideo ? 'thumbnail_prompt' : 'image_prompt', e.target.value)}
          className={`${inputClass} font-mono`}
        />
      </section>

      {/* Tags */}
      <section className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">
          Tags ({form.tags.length} / {MAX_TAGS})
        </label>
        <div className="flex flex-wrap gap-2">
          {form.tags.map((tag) => (
            <span key={tag} className="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 border border-amber-200">
              {tag}
              {!readOnly && <button onClick={() => removeTag(tag)} type="button" className="text-amber-700 hover:text-red-600">×</button>}
            </span>
          ))}
        </div>
        {!readOnly && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              {SUGGESTED_TAGS.map((t) => (
                <button key={t} onClick={() => addTag(t)} type="button" className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-[#F4EFE6] border border-[#E2D5C3] text-stone-700 hover:bg-[#E8DFC9]">
                  + {t}
                </button>
              ))}
            </div>
            <input
              type="text"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addTag(tagInput);
                  setTagInput('');
                }
              }}
              placeholder="Ajouter un tag puis Entrée..."
              className={inputClass}
            />
          </div>
        )}
      </section>

      {/* Premier commentaire */}
      <section className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">Premier commentaire sous le post</label>
        <textarea
          rows={2}
          value={form.first_comment}
          disabled={readOnly}
          maxLength={2200}
          onChange={(e) => set('first_comment', e.target.value)}
          placeholder="Ex. : Dites-moi en commentaire si ce sujet résonne avec vous ✨"
          className={inputClass}
        />
      </section>

      {/* Actions */}
      {!readOnly && (
        <section className="border-t border-[#E2D5C3] pt-4 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">
              Date de programmation ({ownerTimezone || 'Europe/Paris'})
            </label>
            <input
              type="datetime-local"
              value={scheduleAt}
              onChange={(e) => setScheduleAt(e.target.value)}
              disabled={needsReview}
              className="bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-2.5 text-xs font-bold text-stone-800 focus:outline-none disabled:opacity-50"
            />
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {canDelete && (
              <button onClick={onDelete} disabled={busy} type="button" className="px-4 py-2.5 rounded-xl bg-red-50 text-red-700 border border-red-200 text-xs font-bold whitespace-nowrap">
                Supprimer
              </button>
            )}
            <button onClick={onSave} disabled={busy} type="button" className="px-4 py-2.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold hover:bg-[#E8DFC9] whitespace-nowrap">
              {briefChanged ? 'Enregistrer et régénérer' : 'Enregistrer'}
            </button>
            {post.status === 'programme' ? (
              <button onClick={onCancelSchedule} disabled={busy} type="button" className="px-4 py-2.5 rounded-xl bg-red-100 text-red-700 text-xs font-bold whitespace-nowrap">
                Annuler programmation
              </button>
            ) : (
              <>
                <button
                  onClick={onPublishNow}
                  disabled={busy || needsReview}
                  type="button"
                  title={needsReview ? 'Validez le contenu avant de publier' : undefined}
                  className="px-4 py-2.5 rounded-xl bg-emerald-700 text-white text-xs font-bold shadow hover:bg-emerald-800 whitespace-nowrap disabled:opacity-50"
                >
                  Publier maintenant
                </button>
                <button
                  onClick={onSchedule}
                  disabled={busy || needsReview}
                  type="button"
                  title={needsReview ? 'Validez le contenu avant de programmer' : undefined}
                  className="px-4 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 whitespace-nowrap disabled:opacity-50"
                >
                  Programmer
                </button>
              </>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

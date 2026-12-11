// socialsync-pro-frontend/src/components/Comments/CommentsManager.jsx
import React, { useState } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';

// Rôles autorisés à répondre (le relecteur et le client consultent seulement)
const REPLY_ROLES = ['Propriétaire', 'Éditeur', 'Community Manager'];
// Réseaux sur lesquels la réponse est branchée côté serveur
const REPLY_PLATFORMS = ['facebook', 'instagram', 'youtube'];
const REPLY_MAX = 2200;

const PLATFORM_STYLE = {
  instagram: 'bg-pink-100 text-pink-700 border-pink-200',
  facebook: 'bg-blue-100 text-blue-700 border-blue-200',
  youtube: 'bg-red-100 text-red-700 border-red-200',
  tiktok: 'bg-teal-100 text-teal-700 border-teal-200',
};

const PLATFORM_ICON = {
  instagram: 'fa-brands fa-instagram text-pink-600',
  facebook: 'fa-brands fa-facebook text-blue-600',
  youtube: 'fa-brands fa-youtube text-red-600',
  tiktok: 'fa-brands fa-tiktok text-teal-600',
};

const FILTER_ITEMS = [
  { id: 'instagram', label: 'Instagram', icon: 'fa-brands fa-instagram', active: 'bg-pink-600 text-white shadow', idle: 'text-pink-700 hover:bg-pink-100' },
  { id: 'facebook', label: 'Facebook', icon: 'fa-brands fa-facebook', active: 'bg-blue-600 text-white shadow', idle: 'text-blue-700 hover:bg-blue-100' },
  { id: 'youtube', label: 'YouTube', icon: 'fa-brands fa-youtube', active: 'bg-red-600 text-white shadow', idle: 'text-red-700 hover:bg-red-100' },
  { id: 'tiktok', label: 'TikTok', icon: 'fa-brands fa-tiktok', active: 'bg-teal-700 text-white shadow', idle: 'text-teal-700 hover:bg-teal-100' },
];

const formatAt = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
};

export default function CommentsManager({ comments, triggerNotification }) {
  const { userRole } = useAuth();
  const canReply = REPLY_ROLES.includes(userRole);

  const [filter, setFilter] = useState('all');
  const [drafts, setDrafts] = useState({});   // id -> texte en cours de rédaction
  const [sending, setSending] = useState(null); // id du commentaire en cours d'envoi
  const [sent, setSent] = useState({});       // id -> { text, at } : réponses envoyées pendant cette session
  const [errors, setErrors] = useState({});   // id -> message d'erreur

  const visible = filter === 'all' ? comments : comments.filter((c) => c.platform === filter);
  const countOf = (p) => comments.filter((c) => c.platform === p).length;

  const setDraft = (id, value) => setDrafts((d) => ({ ...d, [id]: value }));

  const send = async (comment) => {
    const text = String(drafts[comment.id] || '').replace(/\r\n?/g, '\n').trim();
    const label = String(comment.platform || '').toUpperCase();

    if (!text) {
      setErrors((e) => ({ ...e, [comment.id]: 'Rédigez une réponse avant l’envoi.' }));
      return;
    }
    if (Array.from(text).length > REPLY_MAX) {
      setErrors((e) => ({ ...e, [comment.id]: `Réponse trop longue (${REPLY_MAX} caractères maximum).` }));
      return;
    }

    setSending(comment.id);
    setErrors((e) => ({ ...e, [comment.id]: null }));
    try {
      const r = await api.comments.reply(comment.id, text);
      setSent((s) => ({ ...s, [comment.id]: { text, at: r.repliedAt } }));
      setDraft(comment.id, '');
      triggerNotification(`Réponse publiée sur ${label} à ${comment.author}.`);
    } catch (err) {
      setErrors((e) => ({ ...e, [comment.id]: err.message }));
      triggerNotification(err.message);
    } finally {
      setSending(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3] flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-serif font-bold text-stone-900">Mes commentaires</h2>
          <p className="text-xs text-stone-500 mt-1">
            Commentaires des 30 derniers jours, importés toutes les heures. Réponses possibles sur Facebook, Instagram et YouTube.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 bg-[#F4EFE6] p-2 rounded-2xl border border-[#E2D5C3]">
          <button
            type="button"
            onClick={() => setFilter('all')}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
              filter === 'all' ? 'bg-stone-900 text-amber-200 shadow' : 'text-stone-700 hover:bg-[#E8DFC9]'
            }`}
          >
            <i className="fa-regular fa-comments"></i>
            <span>Tous ({comments.length})</span>
          </button>
          {FILTER_ITEMS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
                filter === f.id ? f.active : f.idle
              }`}
            >
              <i className={f.icon}></i>
              <span>{f.label} ({countOf(f.id)})</span>
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-4">
        {visible.length === 0 ? (
          <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-3xl p-12 text-center text-stone-500 font-medium">
            <i className="fa-regular fa-comment-dots text-3xl text-stone-300 mb-3 block"></i>
            Aucun commentaire à afficher pour ce réseau social.
          </div>
        ) : (
          visible.map((comment) => {
            const reply = sent[comment.id]
              || (comment.repliedAt ? { text: comment.replyText, at: comment.repliedAt } : null);
            const canReplyHere = canReply && REPLY_PLATFORMS.includes(comment.platform) && !reply;
            const isSending = sending === comment.id;

            return (
              <div key={comment.id} className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-5 space-y-4 shadow-sm">
                <div className="flex items-center gap-3">
                  {comment.avatar ? (
                    <img src={comment.avatar} alt={comment.author} className="w-9 h-9 rounded-full object-cover" />
                  ) : (
                    <div className="w-9 h-9 rounded-full bg-stone-200 text-stone-700 font-bold flex items-center justify-center text-xs">
                      {(comment.author || '?').charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h4 className="text-xs font-bold text-stone-900">{comment.author}</h4>
                      <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase border flex items-center gap-1 ${PLATFORM_STYLE[comment.platform] || 'bg-stone-100 text-stone-700 border-stone-200'}`}>
                        <i className={PLATFORM_ICON[comment.platform] || 'fa-regular fa-comments'}></i>
                        {comment.platform}
                      </span>
                    </div>
                    <span className="text-[10px] text-stone-500">Publication : « {comment.postTitle} » · {comment.date}</span>
                  </div>
                </div>

                <p className="text-xs text-stone-700 italic bg-[#F4EFE6] p-3 rounded-xl border border-[#E2D5C3] whitespace-pre-line break-words">
                  « {comment.text} »
                </p>

                {reply && (
                  <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 space-y-1">
                    <span className="text-[11px] font-bold text-emerald-800">
                      Réponse publiée{reply.at ? ` le ${formatAt(reply.at)}` : ''}
                    </span>
                    <p className="text-xs text-emerald-900 whitespace-pre-line break-words">{reply.text}</p>
                  </div>
                )}

                {!reply && comment.replyError && (
                  <p className="text-[11px] text-red-700">Dernière tentative échouée : {comment.replyError}</p>
                )}

                {canReplyHere && (
                  <div className="space-y-2 bg-[#F4EFE6]/60 p-4 rounded-xl border border-[#E2D5C3]">
                    <textarea
                      rows={3}
                      value={drafts[comment.id] || ''}
                      disabled={isSending}
                      maxLength={REPLY_MAX}
                      onChange={(e) => setDraft(comment.id, e.target.value)}
                      placeholder={`Votre réponse sur ${String(comment.platform).toUpperCase()}...`}
                      className="w-full bg-[#FAF7F2] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-800 focus:outline-none focus:border-gold-500 disabled:opacity-60"
                    />
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[10px] text-stone-500">
                        {(drafts[comment.id] || '').length} / {REPLY_MAX}
                        {errors[comment.id] && <span className="ml-2 text-red-700 font-bold">{errors[comment.id]}</span>}
                      </span>
                      <button
                        type="button"
                        onClick={() => send(comment)}
                        disabled={isSending || !String(drafts[comment.id] || '').trim()}
                        className="bg-stone-900 text-amber-200 text-xs font-bold px-5 py-2 rounded-xl flex items-center gap-2 shadow disabled:opacity-50"
                      >
                        <i className="fa-solid fa-paper-plane text-xs"></i>
                        {isSending ? 'Envoi...' : 'Publier la réponse'}
                      </button>
                    </div>
                  </div>
                )}

                {!reply && canReply && comment.platform === 'tiktok' && (
                  <p className="text-[11px] text-stone-500 italic">
                    La réponse aux commentaires n'est pas disponible sur TikTok via l'API publique.
                  </p>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

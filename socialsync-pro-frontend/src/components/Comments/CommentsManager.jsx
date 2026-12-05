// socialsync-pro-frontend/src/components/Comments/CommentsManager.jsx
import React, { useState } from 'react';

// Réponses aux commentaires : non branchées côté serveur (POST /api/comments/:id/reply renvoie 501).
// Les boutons restent visibles mais désactivés, pour ne pas laisser croire qu'un envoi a eu lieu.
const REPLY_AVAILABLE = false;
const UNAVAILABLE_LABEL = 'Bientôt disponible';

export default function CommentsManager({ comments, triggerNotification }) {
  const [commentsPlatformFilter, setCommentsPlatformFilter] = useState('all');

  const filteredComments = commentsPlatformFilter === 'all'
    ? comments
    : comments.filter((c) => c.platform === commentsPlatformFilter);

  const getPlatformBadgeColor = (platform) => {
    switch (platform) {
      case 'instagram': return 'bg-pink-100 text-pink-700 border-pink-200';
      case 'facebook': return 'bg-blue-100 text-blue-700 border-blue-200';
      case 'youtube': return 'bg-red-100 text-red-700 border-red-200';
      case 'tiktok': return 'bg-teal-100 text-teal-700 border-teal-200';
      default: return 'bg-stone-100 text-stone-700 border-stone-200';
    }
  };

  const getPlatformIcon = (platform) => {
    switch (platform) {
      case 'instagram': return 'fa-brands fa-instagram text-pink-600';
      case 'facebook': return 'fa-brands fa-facebook text-blue-600';
      case 'youtube': return 'fa-brands fa-youtube text-red-600';
      case 'tiktok': return 'fa-brands fa-tiktok text-teal-600';
      default: return 'fa-regular fa-comments';
    }
  };

  const platformCount = (p) => comments.filter((c) => c.platform === p).length;

  const filterButton = (id, label, icon, activeCls, idleCls) => (
    <button
      key={id}
      onClick={() => setCommentsPlatformFilter(id)}
      className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
        commentsPlatformFilter === id ? activeCls : idleCls
      }`}
    >
      <i className={icon}></i>
      <span>{label}</span>
    </button>
  );

  return (
    <div className="space-y-6">
      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3] flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-serif font-bold text-stone-900">Mes commentaires</h2>
          <p className="text-xs text-stone-500 mt-1">Consultation des commentaires par réseau social.</p>
          {!REPLY_AVAILABLE && (
            <p className="text-[11px] text-amber-800 mt-2">
              La réponse directe aux commentaires n'est pas encore disponible : les intégrations des réseaux sociaux sont en cours.
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 bg-[#F4EFE6] p-2 rounded-2xl border border-[#E2D5C3]">
          {filterButton('all', `Tous (${comments.length})`, 'fa-regular fa-comments',
            'bg-stone-900 text-amber-200 shadow', 'text-stone-700 hover:bg-[#E8DFC9]')}
          {filterButton('instagram', `Instagram (${platformCount('instagram')})`, 'fa-brands fa-instagram',
            'bg-pink-600 text-white shadow', 'text-pink-700 hover:bg-pink-100')}
          {filterButton('facebook', `Facebook (${platformCount('facebook')})`, 'fa-brands fa-facebook',
            'bg-blue-600 text-white shadow', 'text-blue-700 hover:bg-blue-100')}
          {filterButton('youtube', `YouTube (${platformCount('youtube')})`, 'fa-brands fa-youtube',
            'bg-red-600 text-white shadow', 'text-red-700 hover:bg-red-100')}
          {filterButton('tiktok', `TikTok (${platformCount('tiktok')})`, 'fa-brands fa-tiktok',
            'bg-teal-700 text-white shadow', 'text-teal-700 hover:bg-teal-100')}
        </div>
      </div>

      <div className="space-y-4">
        {filteredComments.length === 0 ? (
          <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-3xl p-12 text-center text-stone-500 font-medium">
            <i className="fa-regular fa-comment-dots text-3xl text-stone-300 mb-3 block"></i>
            Aucun commentaire à afficher pour ce réseau social.
          </div>
        ) : (
          filteredComments.map((comment) => (
            <div key={comment.id} className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-2xl p-5 space-y-4 shadow-sm">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  {comment.avatar ? (
                    <img src={comment.avatar} alt={comment.author} className="w-9 h-9 rounded-full object-cover" />
                  ) : (
                    <div className="w-9 h-9 rounded-full bg-stone-200 text-stone-700 font-bold flex items-center justify-center text-xs">
                      {(comment.author || '?').charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-xs font-bold text-stone-900">{comment.author}</h4>
                      <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase border flex items-center gap-1 ${getPlatformBadgeColor(comment.platform)}`}>
                        <i className={getPlatformIcon(comment.platform)}></i>
                        {comment.platform}
                      </span>
                    </div>
                    <span className="text-[10px] text-stone-500">Post : « {comment.postTitle} » · {comment.date}</span>
                  </div>
                </div>
              </div>

              <p className="text-xs text-stone-700 italic bg-[#F4EFE6] p-3 rounded-xl border border-[#E2D5C3]">« {comment.text} »</p>

              {comment.aiReply && (
                <div className="space-y-3 bg-[#F4EFE6]/60 p-4 rounded-xl border border-[#E2D5C3]">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-stone-800">Brouillon de réponse ({String(comment.platform || '').toUpperCase()})</span>
                    <button
                      type="button"
                      disabled
                      title={UNAVAILABLE_LABEL}
                      className="bg-[#FAF7F2] border border-[#D6AC66] text-stone-500 text-xs font-bold px-3 py-1 rounded-lg flex items-center gap-1.5 opacity-60 cursor-not-allowed"
                    >
                      <i className="fa-solid fa-wand-magic-sparkles"></i> Adapter ({UNAVAILABLE_LABEL})
                    </button>
                  </div>

                  <textarea
                    rows={2}
                    defaultValue={comment.aiReply}
                    readOnly
                    className="w-full bg-[#FAF7F2] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-800 focus:outline-none"
                  />

                  <div className="flex justify-end items-center gap-3">
                    <span className="text-[11px] text-stone-500">Envoi non disponible pour le moment.</span>
                    <button
                      type="button"
                      disabled={!REPLY_AVAILABLE}
                      onClick={() => {
                        if (!REPLY_AVAILABLE) return;
                        triggerNotification(`Réponse envoyée sur ${String(comment.platform || '').toUpperCase()} à ${comment.author}.`);
                      }}
                      className="bg-stone-900 text-amber-200 text-xs font-bold px-5 py-2 rounded-xl flex items-center gap-2 shadow opacity-50 cursor-not-allowed"
                    >
                      <i className="fa-solid fa-paper-plane text-xs"></i> Répondre ({UNAVAILABLE_LABEL})
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

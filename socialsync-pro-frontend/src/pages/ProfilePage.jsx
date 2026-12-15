// socialsync-pro-frontend/src/pages/ProfilePage.jsx
import React, { useEffect, useState } from 'react';
import { api, uploadFile } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { supabase } from '../supabaseClient';
import { ClaudeKeyForm, ReferenceCalendarForm } from '../components/setup/SetupForms';
import CallToActionsManager from '../components/setup/CallToActionsManager';
import ShortsPlanForm from '../components/setup/ShortsPlanForm';
import WeeklyTemplate from '../components/template/WeeklyTemplate';

export const TIMEZONES = [
  'Europe/Paris', 'Africa/Porto-Novo', 'Africa/Abidjan', 'Africa/Casablanca',
  'America/Montreal', 'America/New_York', 'Pacific/Tahiti', 'UTC',
];

const input =
  'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500';

const READ_ONLY_ROLE = 'Relecteur / Client';

export default function ProfilePage({ notify }) {
  const { user, isOwner, myProfile, refreshProfiles, handleLogout, userRole } = useAuth();
  const isReadOnly = userRole === READ_ONLY_ROLE;

  const [saving, setSaving] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [settings, setSettings] = useState(null);
  const [automation, setAutomation] = useState(null);
  const [form, setForm] = useState({ name: '', bio: '', avatar: '', timezone: 'Europe/Paris' });
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });

  const [accountState, setAccountState] = useState(null);
  const [confirmText, setConfirmText] = useState('');
  const [dangerBusy, setDangerBusy] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);
  const [teamCount, setTeamCount] = useState(null);
  const [dissolveChecked, setDissolveChecked] = useState(false);

  // Une équipe existe-t-elle encore dans mon espace ? Elle conditionne la désactivation.
  const hasTeam = Boolean(isOwner) && teamCount !== null && teamCount > 0;

  useEffect(() => {
    if (!myProfile && !user) return;
    setForm({
      name: myProfile?.name || user?.user_metadata?.name || user?.user_metadata?.full_name || '',
      bio: myProfile?.bio || '',
      avatar: myProfile?.avatar || user?.user_metadata?.avatar_url || '',
      timezone: myProfile?.timezone || 'Europe/Paris',
    });
  }, [myProfile, user]);

  const loadSettings = async () => {
    try {
      const r = await api.profile.get();
      setSettings(r.settings);
      setAutomation(r.automation);
    } catch (e) {
      if (notify) notify(e.message);
    }
  };

  const loadAccountState = async () => {
    try {
      const r = await api.account.status();
      setAccountState(r);
    } catch (e) {
      if (notify) notify(e.message);
    }
  };

  const loadTeam = async () => {
    if (!isOwner) return;
    try {
      const r = await api.team.members();
      setTeamCount((r.members || []).length);
    } catch {
      setTeamCount(0);
    }
  };

  useEffect(() => {
    loadSettings();
    loadAccountState();
    loadTeam();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userRole]);

  const onAvatar = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !file.type.startsWith('image/')) {
      if (notify) notify('Choisissez une image.');
      return;
    }
    if (!user?.id) return;
    setUploadingAvatar(true);
    try {
      const url = await uploadFile('avatars', `${user.id}/avatar`, file);
      setForm((f) => ({ ...f, avatar: `${url}?v=${Date.now()}` }));
      if (notify) notify('Photo importée. Pensez à enregistrer le profil.');
    } catch (err) {
      if (notify) notify(`Import de la photo impossible : ${err.message}`);
    } finally {
      setUploadingAvatar(false);
    }
  };

  const saveProfile = async () => {
    setSaving(true);
    try {
      await api.profile.update({
        name: form.name,
        bio: form.bio,
        avatar: form.avatar,
        timezone: form.timezone,
      });
      if (refreshProfiles) await refreshProfiles();
      if (notify) notify('Profil enregistré.');
    } catch (e) {
      if (notify) notify(e.message);
    } finally {
      setSaving(false);
    }
  };

  const toggleAutoGenerate = async (e) => {
    const enabled = e.target.checked;
    setAutoBusy(true);
    try {
      await api.profile.setAutoGenerate(enabled);
      setAutomation((a) => ({ ...(a || {}), autoGenerate: enabled }));
      if (notify) {
        notify(enabled ? 'Rédaction automatique activée pour cet espace.' : 'Rédaction automatique désactivée.');
      }
    } catch (err) {
      if (notify) notify(err.message);
    } finally {
      setAutoBusy(false);
    }
  };

  const changePassword = async () => {
    if (pw.next.length < 8) return notify('Le nouveau mot de passe doit contenir au moins 8 caractères.');
    if (pw.next !== pw.confirm) return notify('Les deux mots de passe ne correspondent pas.');
    try {
      await api.profile.changePassword(pw.current, pw.next);
      setPw({ current: '', next: '', confirm: '' });
      if (notify) notify('Mot de passe modifié.');
    } catch (e) {
      if (notify) notify(e.message);
    }
  };

  const deactivate = async () => {
    setDangerBusy(true);
    try {
      const r = await api.account.deactivate(confirmText.trim(), hasTeam && dissolveChecked);
      if (notify) notify('Compte désactivé. Suppression définitive prévue dans 30 jours.');
      setConfirmText('');
      setDissolveChecked(false);
      setAccountState({ success: true, deactivatedAt: new Date().toISOString(), deletionScheduledFor: r.deletionScheduledFor });
      await loadTeam();
    } catch (e) {
      if (notify) notify(e.message);
    } finally {
      setDangerBusy(false);
    }
  };

  const reactivate = async () => {
    setDangerBusy(true);
    try {
      await api.account.reactivate();
      if (notify) notify('Compte réactivé.');
      await loadAccountState();
    } catch (e) {
      if (notify) notify(e.message);
    } finally {
      setDangerBusy(false);
    }
  };

  const deleteNow = async () => {
    if (!window.confirm('Supprimer définitivement votre compte et toutes vos données ? Action irréversible.')) return;
    setDangerBusy(true);
    try {
      await api.account.deleteNow(confirmText.trim(), hasTeam && dissolveChecked);
      await supabase.auth.signOut().catch(() => {});
      if (handleLogout) handleLogout();
    } catch (e) {
      if (notify) notify(e.message);
      setDangerBusy(false);
    }
  };

  const profileData = myProfile || {
    name: user?.user_metadata?.name || '',
    email: user?.email || '',
    bio: '',
    avatar: '',
    timezone: 'Europe/Paris',
  };

  const displayName = form.name || profileData.email || user?.email || 'Utilisateur';
  const initial = displayName.trim().charAt(0).toUpperCase();
  const isDeactivated = Boolean(accountState?.deactivatedAt);
  const confirmOk = confirmText.trim().toUpperCase() === 'SUPPRIMER'
    || confirmText.trim().toLowerCase() === (profileData.email || user?.email || '').toLowerCase();
  // Propriétaire avec une équipe : il faut choisir une option avant toute désactivation ou suppression
  const teamBlocks = hasTeam && !dissolveChecked;

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="bg-[#FAF7F2] p-6 rounded-3xl border border-[#E2D5C3]">
        <h2 className="text-2xl font-serif font-bold text-stone-900">Mon profil & paramètres</h2>
        <p className="text-xs text-stone-500 mt-1">
          Vos informations personnelles, votre photo, votre fuseau horaire et votre sécurité.
        </p>
      </div>

      <div className="bg-[#FAF7F2] border border-[#E2D5C3] rounded-3xl p-6 space-y-6 shadow-sm">
        <div className="flex items-center gap-4 border-b border-[#E2D5C3] pb-6">
          <div className="relative">
            {form.avatar ? (
              <img src={form.avatar} alt={displayName} className="w-16 h-16 rounded-2xl object-cover border-2 border-gold-500" />
            ) : (
              <div className="w-16 h-16 rounded-2xl bg-stone-900 text-amber-200 flex items-center justify-center font-serif font-bold text-xl">
                {initial}
              </div>
            )}
            <label
              className={`absolute -bottom-1 -right-1 bg-stone-900 text-amber-200 p-1.5 rounded-full cursor-pointer shadow text-[10px] ${
                uploadingAvatar ? 'opacity-50 pointer-events-none' : ''
              }`}
            >
              <i className={`fa-solid ${uploadingAvatar ? 'fa-spinner fa-spin' : 'fa-camera'}`}></i>
              <input type="file" accept="image/*" className="hidden" onChange={onAvatar} />
            </label>
          </div>
          <div>
            <h3 className="font-serif font-bold text-lg text-stone-900">{displayName}</h3>
            <span className="text-xs text-stone-500">{profileData.email || user?.email}</span>
            <span className="ml-2 text-[10px] font-bold text-gold-800">{isOwner ? 'Propriétaire' : userRole || 'Membre'}</span>
          </div>
        </div>

        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-stone-600 mb-1">Prénom & Nom</label>
              <input className={input} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Votre nom complet" />
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-stone-600 mb-1">Fuseau horaire</label>
              <select className={`${input} font-bold`} value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })}>
                {TIMEZONES.map((tz) => <option key={tz} value={tz}>{tz}</option>)}
              </select>
              <p className="text-[10px] text-stone-500 mt-1">Les rappels de tournage et le « jour J » suivent ce fuseau.</p>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-stone-600 mb-1">Bio</label>
            <textarea rows={3} className={`${input} leading-relaxed`} value={form.bio} onChange={(e) => setForm({ ...form, bio: e.target.value })} />
          </div>

          <div className="flex justify-end">
            <button onClick={saveProfile} disabled={saving || uploadingAvatar} className="px-6 py-3 bg-stone-900 text-amber-200 text-xs font-bold rounded-2xl shadow disabled:opacity-50">
              {saving ? 'Enregistrement...' : 'Enregistrer le profil'}
            </button>
          </div>
        </div>

        <div className="pt-6 border-t border-[#E2D5C3] space-y-4">
          <h4 className="font-serif font-bold text-sm text-stone-900">Sécurité</h4>
          <input type="password" className={input} placeholder="Mot de passe actuel" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <input type="password" className={input} placeholder="Nouveau mot de passe" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
            <input type="password" className={input} placeholder="Confirmer le nouveau mot de passe" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
          </div>
          <div className="flex justify-end">
            <button onClick={changePassword} disabled={!pw.current || !pw.next} className="px-5 py-2.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold disabled:opacity-50">
              Changer le mot de passe
            </button>
          </div>
        </div>

        {automation && (
          <div className="pt-6 border-t border-[#E2D5C3] space-y-3">
            <h4 className="font-serif font-bold text-sm text-stone-900">Rédaction automatique de l'espace</h4>
            <label className="flex items-center justify-between gap-4 bg-[#F4EFE6] border border-[#E2D5C3] rounded-2xl p-4 cursor-pointer">
              <span className="text-xs text-stone-700">
                Rédige chaque jour les publications des semaines à venir et propose les thèmes manquants.
                Utilise la clé Claude et le calendrier de référence de l'espace, configurés par son propriétaire.
                {!automation.canToggle && <em className="block mt-1 text-stone-500">Seuls l'éditeur, le community manager et le propriétaire peuvent la modifier.</em>}
              </span>
              <input
                type="checkbox"
                checked={automation.autoGenerate}
                disabled={!automation.canToggle || autoBusy}
                onChange={toggleAutoGenerate}
                className="w-5 h-5 accent-stone-900 shrink-0"
              />
            </label>
          </div>
        )}

        {!isReadOnly && (
          <div className="pt-6 border-t border-[#E2D5C3] space-y-3">
            <h4 className="font-serif font-bold text-sm text-stone-900">Call-to-action des légendes</h4>
            <CallToActionsManager notify={notify} canWrite={!isReadOnly} />
          </div>
        )}

        {isOwner && (
          <div className="pt-6 border-t border-[#E2D5C3] space-y-6">
            <div className="space-y-3">
              <h4 className="font-serif font-bold text-sm text-stone-900">Intelligence artificielle (Claude)</h4>
              <ClaudeKeyForm configured={Boolean(settings?.has_claude_key)} onSaved={loadSettings} notify={notify} />
            </div>
            <div className="space-y-3">
              <h4 className="font-serif font-bold text-sm text-stone-900">Calendrier éditorial de référence</h4>
              <ReferenceCalendarForm
                configured={Boolean(settings?.has_reference_calendar)}
                sourceName={settings?.reference_calendar_name}
                onSaved={loadSettings}
                notify={notify}
              />
            </div>
            <div className="space-y-3">
              <h4 className="font-serif font-bold text-sm text-stone-900">Shorts extraits des vidéos long format</h4>
              <ShortsPlanForm notify={notify} />
            </div>
          </div>
        )}

        <div className="pt-6 border-t border-[#E2D5C3] space-y-3">
          <h4 className="font-serif font-bold text-sm text-stone-900">Modèle de la semaine</h4>
          <p className="text-[11px] text-stone-500">
            Le calendrier éditorial suit ce modèle : une modification retire ou ajoute les publications non encore validées
            et non modifiées à la main. Les contenus validés, modifiés ou programmés sont conservés.
          </p>
          <WeeklyTemplate notify={notify} canEdit={!isReadOnly} />
        </div>

        <div className="pt-6 border-t-2 border-red-200 space-y-4">
          <h4 className="font-serif font-bold text-sm text-red-700">Zone de danger</h4>

          {isDeactivated ? (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 space-y-3">
              <p className="text-xs text-amber-900">
                Compte désactivé. Suppression définitive prévue le{' '}
                <strong>{new Date(accountState.deletionScheduledFor).toLocaleDateString('fr-FR')}</strong>.
              </p>
              <div className="flex flex-wrap gap-2 justify-end">
                <button onClick={reactivate} disabled={dangerBusy} className="px-5 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold disabled:opacity-50">
                  Réactiver mon compte
                </button>
                <button onClick={deleteNow} disabled={dangerBusy || teamBlocks} className="px-5 py-2.5 rounded-xl bg-red-700 text-white text-xs font-bold disabled:opacity-50">
                  Supprimer définitivement maintenant
                </button>
              </div>
            </div>
          ) : (
            <div className="bg-red-50 border border-red-200 rounded-2xl p-4 space-y-4">
              <p className="text-xs text-red-800">
                La désactivation retire immédiatement votre accès. Votre compte est supprimé définitivement dans 30 jours, sauf réactivation.
              </p>

              {hasTeam && (
                <div className="space-y-3">
                  <p className="text-xs font-bold text-red-900">
                    Votre espace compte {teamCount} membre(s). Choisissez ce qu'il advient de l'équipe :
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="bg-white border border-[#E2D5C3] rounded-2xl p-4 space-y-2 opacity-70">
                      <h5 className="text-xs font-bold text-stone-900">Transférer la propriété</h5>
                      <p className="text-[11px] text-stone-600">
                        Un membre devient propriétaire de l'espace. Non disponible pour le moment.
                      </p>
                      <button type="button" disabled className="px-3 py-1.5 rounded-lg bg-[#F4EFE6] text-stone-500 text-[11px] font-bold">
                        Bientôt disponible
                      </button>
                    </div>
                    <div className="bg-white border border-red-200 rounded-2xl p-4 space-y-2">
                      <h5 className="text-xs font-bold text-red-800">Dissoudre l'équipe</h5>
                      <p className="text-[11px] text-stone-600">
                        Tous les membres perdent l'accès à cet espace immédiatement. Leurs autres espaces restent accessibles.
                      </p>
                      <label className="flex items-start gap-2 text-[11px] text-stone-800 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={dissolveChecked}
                          onChange={(e) => setDissolveChecked(e.target.checked)}
                          className="mt-0.5 w-4 h-4 shrink-0"
                        />
                        <span>Je comprends que l'équipe sera dissoute immédiatement.</span>
                      </label>
                    </div>
                  </div>
                </div>
              )}

              <input
                className={input}
                placeholder={`Tapez SUPPRIMER ou ${profileData.email || user?.email || ''}`}
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
              />
              <div className="flex justify-end">
                <button
                  onClick={deactivate}
                  disabled={!confirmOk || dangerBusy || teamBlocks}
                  className="px-5 py-2.5 rounded-xl bg-red-700 text-white text-xs font-bold disabled:opacity-50"
                >
                  {hasTeam ? 'Dissoudre l\'équipe et désactiver mon compte' : 'Désactiver mon compte'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

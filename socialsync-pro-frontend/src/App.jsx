// socialsync-pro-frontend/src/App.jsx
import React, { useCallback, useEffect, useState } from 'react';
import { useAuth } from './context/AuthContext';
import { supabase } from './supabaseClient';
import Login from './components/Login';
import Landing from './components/Landing';
import ResetPassword from './components/ResetPassword';
import Sidebar from './components/Sidebar';
import Onboarding from './components/setup/Onboarding';
import IncidentReportButton from './components/IncidentReportButton';
import TermsGate from './components/TermsGate';
import CalendarPage from './pages/CalendarPage';
import ProfilePage from './pages/ProfilePage';
import { ToFilmPage, MediaPage, CommentsPage, AnalyticsPage } from './pages/WorkspacePages';
import { TeamPage, ApisPage } from './pages/AdminPages';
import { api, TERMS_REQUIRED_EVENT } from './services/api';

const OWNER_TABS = ['team', 'apis'];

// Message renvoyé par le serveur quand les CGU ne sont pas acceptées (code 451)
const TERMS_MESSAGE = /Acceptez les Conditions/;

const Loader = ({ text = 'Chargement de SocialSync Pro...' }) => (
  <div className="min-h-screen bg-[#FAF7F2] flex items-center justify-center text-xs font-bold uppercase tracking-widest text-stone-500">
    {text}
  </div>
);

export default function App() {
  const {
    session,
    loadingSession,
    isOwner,
    isOwnSpace,
    activeSpace,
    spaces,
    switchSpace,
    userRole,
    ownerName,
    myName,
    myAvatar,
    invitationError,
    handleLogout,
  } = useAuth();

  const [tab, setTab] = useState('calendar');
  const [menuOpen, setMenuOpen] = useState(false);
  const [toast, setToast] = useState(null);
  const [setup, setSetup] = useState({ loading: true, complete: false, error: null });
  const [terms, setTerms] = useState({ loading: true, accepted: true });
  // Réinitialisation du mot de passe : lien reçu par e-mail
  const [recovery, setRecovery] = useState(() => window.location.hash.includes('type=recovery'));
  // Page de présentation publique, avant la connexion
  const [showLogin, setShowLogin] = useState(false);

  const notify = useCallback((msg) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  }, []);

  // Signale un échec d'acceptation d'invitation
  useEffect(() => {
    if (invitationError) {
      notify(`Invitation non acceptée : ${invitationError}`);
    }
  }, [invitationError, notify]);

  // Supabase émet PASSWORD_RECOVERY lorsqu'un lien de réinitialisation est ouvert
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') setRecovery(true);
    });
    return () => subscription.unsubscribe();
  }, []);

  // Une route renvoie 451 (CGU non acceptées) : on affiche l'écran d'acceptation
  useEffect(() => {
    const onTermsRequired = () => setTerms({ loading: false, accepted: false });
    window.addEventListener(TERMS_REQUIRED_EVENT, onTermsRequired);
    return () => window.removeEventListener(TERMS_REQUIRED_EVENT, onTermsRequired);
  }, []);

  // Vérifie l'acceptation des CGU à chaque connexion.
  // Un refus explicite du serveur (451) bloque l'accès ; une simple erreur réseau ne bloque pas.
  useEffect(() => {
    if (!session) return;
    setTerms({ loading: true, accepted: true });
    api.profile.get()
      .then((r) => setTerms({ loading: false, accepted: Boolean(r.terms?.accepted) }))
      .catch((e) => setTerms({ loading: false, accepted: !TERMS_MESSAGE.test(e.message) }));
  }, [session?.user?.id]);

  // Espace propre du propriétaire connecté
  const ownSpace = Boolean(session && isOwner && isOwnSpace && activeSpace?.ownerId === session.user.id);

  const refreshSetup = useCallback(async () => {
    // Un membre invité n'a pas de configuration à faire
    if (!isOwner || !activeSpace || activeSpace.ownerId !== session?.user?.id) {
      setSetup({ loading: false, complete: true, error: null });
      return;
    }
    setSetup((s) => ({ ...s, loading: true }));
    try {
      const r = await api.setup.status();
      setSetup({ loading: false, complete: r.complete, error: null });
    } catch (e) {
      // CGU non acceptées : l'écran d'acceptation prend le relais, pas le message d'erreur
      if (TERMS_MESSAGE.test(e.message)) {
        setTerms({ loading: false, accepted: false });
        setSetup({ loading: false, complete: false, error: null });
        return;
      }
      setSetup({ loading: false, complete: false, error: e.message });
    }
  }, [isOwner, activeSpace, session?.user?.id]);

  useEffect(() => {
    if (!session || !activeSpace) return;
    refreshSetup();
  }, [session?.user?.id, activeSpace?.ownerId, ownSpace]);

  // Changement d'espace : retour au calendrier pour ne pas afficher une page
  // chargée pour l'espace précédent
  const onSwitchSpace = useCallback(
    async (ownerId) => {
      if (ownerId === activeSpace?.ownerId) return;
      setTab('calendar');
      setMenuOpen(false);
      await switchSpace(ownerId);
      notify('Espace changé.');
    },
    [activeSpace, switchSpace, notify]
  );

  // Écran de nouveau mot de passe : avant tout le reste, y compris le chargement de session
  if (recovery) {
    return (
      <ResetPassword
        notify={notify}
        onDone={() => {
          window.history.replaceState(null, '', window.location.pathname);
          setRecovery(false);
        }}
      />
    );
  }

  if (loadingSession) return <Loader />;

  // Visiteur non connecté : page de présentation, puis connexion sur demande.
  // Les retours OAuth (#oauth=...) passent directement à la connexion, pour ne pas perdre le résultat.
  if (!session) {
    const oauthReturn = window.location.hash.includes('oauth=');
    return (showLogin || oauthReturn)
      ? <Login />
      : <Landing onLogin={() => setShowLogin(true)} />;
  }

  if (!activeSpace || setup.loading) return <Loader text="Préparation de votre espace..." />;

  // CGU non acceptées : écran d'acceptation, avant tout autre écran
  if (!terms.loading && !terms.accepted) {
    return (
      <TermsGate
        notify={notify}
        onLogout={handleLogout}
        onAccepted={() => {
          setTerms({ loading: false, accepted: true });
          refreshSetup();
        }}
      />
    );
  }

  if (setup.error && ownSpace) {
    return (
      <div className="min-h-screen bg-[#FAF7F2] flex items-center justify-center p-4">
        <div className="bg-white border border-[#E2D5C3] rounded-3xl p-8 max-w-md text-center space-y-4">
          <p className="text-sm text-stone-800">Impossible de charger votre espace : {setup.error}</p>
          <button onClick={refreshSetup} className="px-5 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold">
            Réessayer
          </button>
        </div>
      </div>
    );
  }

  // L'onboarding ne concerne que le propriétaire sur son propre espace, tant que sa configuration est incomplète
  if (ownSpace && !setup.complete) {
    return <Onboarding onComplete={refreshSetup} onLogout={handleLogout} notify={notify} />;
  }

  if (terms.loading) return <Loader text="Vérification de votre compte..." />;

  const currentTab = !isOwner && OWNER_TABS.includes(tab) ? 'calendar' : tab;

  const renderPage = () => {
    switch (currentTab) {
      case 'calendar': return <CalendarPage notify={notify} />;
      case 'to_film': return <ToFilmPage notify={notify} />;
      case 'comments': return <CommentsPage notify={notify} />;
      case 'media': return <MediaPage notify={notify} />;
      case 'analytics': return <AnalyticsPage />;
      case 'profile': return <ProfilePage notify={notify} />;
      case 'team': return <TeamPage notify={notify} />;
      case 'apis': return <ApisPage notify={notify} />;
      default: return null;
    }
  };

  return (
    <div className="min-h-screen bg-[#FAF7F2] text-stone-800 font-sans antialiased flex flex-col md:flex-row">
      {toast && (
        <div className="fixed top-5 right-5 z-[60] bg-stone-900 text-amber-200 text-xs font-bold px-4 py-3 rounded-2xl shadow-2xl border border-gold-500">
          {toast}
        </div>
      )}

      {/* Barre d'en-tête mobile */}
      <div className="md:hidden bg-[#F4EFE6] border-b border-[#E2D5C3] p-4 flex items-center justify-between">
        <button onClick={() => setTab('calendar')} className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg overflow-hidden bg-stone-900 flex items-center justify-center border border-gold-400 shrink-0">
            <img
              src="/logo-social-sync-pro.png"
              alt="Logo"
              className="w-full h-full object-cover"
              onError={(e) => {
                e.target.style.display = 'none';
                if (e.currentTarget.parentElement) {
                  e.currentTarget.parentElement.innerHTML = '<span class="text-amber-200 font-serif font-bold text-[10px]">SSP</span>';
                }
              }}
            />
          </div>
          <span className="font-serif font-bold text-stone-900 text-sm">SocialSync Pro</span>
        </button>
        <button onClick={() => setMenuOpen(true)} className="p-2 text-stone-700">
          <i className="fa-solid fa-bars text-xl"></i>
        </button>
      </div>

      <Sidebar
        tab={currentTab}
        onNavigate={setTab}
        isOwner={isOwner}
        userName={myName}
        userAvatar={myAvatar}
        roleLabel={userRole}
        spaceName={isOwnSpace ? null : ownerName}
        spaces={spaces}
        activeSpace={activeSpace}
        onSwitchSpace={onSwitchSpace}
        onLogout={handleLogout}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
      />

      <main className="flex-1 min-w-0 overflow-y-auto p-4 md:p-8 space-y-6">
        {renderPage()}
      </main>

      <IncidentReportButton notify={notify} page={currentTab} />
    </div>
  );
}

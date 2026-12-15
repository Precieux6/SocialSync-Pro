// socialsync-pro-frontend/src/context/AuthContext.jsx
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { supabase } from '../supabaseClient';
import { api, getActiveSpaceId, setActiveSpaceId } from '../services/api';
import { clearSecretDrafts } from '../components/setup/SetupForms';

const AuthContext = createContext(null);

const OWNER_ROLE = 'Propriétaire';
const RELOAD_EVENTS = ['SIGNED_IN', 'SIGNED_OUT', 'USER_UPDATED'];
const TERMS_MESSAGE = /Acceptez les Conditions/;
const LEGACY_KEYS = ['onboarding_current_step', 'social_accounts_draft', 'claude_key_draft'];

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [loadingSession, setLoadingSession] = useState(true);
  const [spaces, setSpaces] = useState([]);
  const [activeSpace, setActiveSpace] = useState(null);
  const [ownerProfile, setOwnerProfile] = useState(null);
  const [myProfile, setMyProfile] = useState(null);
  const [invitationError, setInvitationError] = useState(null);
  const [spacesError, setSpacesError] = useState(null);

  const currentUserId = useRef(null);

  const loadOwnerProfile = useCallback(async (ownerId) => {
    try {
      const { data } = await supabase
        .from('team_member')
        .select('id, name, email, avatar, bio')
        .eq('id', ownerId)
        .maybeSingle();
      setOwnerProfile(data ?? null);
    } catch (err) {
      console.error('Profil propriétaire :', err);
    }
  }, []);

  const loadMyProfile = useCallback(async (userId) => {
    try {
      const { data } = await supabase
        .from('team_member')
        .select('id, name, email, avatar, bio, timezone')
        .eq('id', userId)
        .maybeSingle();
      setMyProfile(data ?? null);
    } catch (err) {
      console.error('Mon profil :', err);
    }
  }, []);

  const loadSpaces = useCallback(async (user) => {
    // 1. Acceptation des invitations en attente
    try {
      await api.team.acceptInvitations();
      setInvitationError(null);
    } catch (err) {
      if (!TERMS_MESSAGE.test(err.message)) {
        console.warn('Acceptation des invitations :', err.message);
        setInvitationError(err.message);
      }
    }

    try {
      // 2. Rattachements actifs de l'utilisateur
      const { data: links, error: linksErr } = await supabase
        .from('memberships')
        .select('owner_id, role')
        .eq('user_id', user.id)
        .eq('status', 'active');
      if (linksErr) throw new Error(linksErr.message);

      // 3. Noms des propriétaires des espaces partagés (hors mon propre espace)
      const sharedLinks = (links || []).filter((l) => l.owner_id !== user.id);
      const ownerIds = sharedLinks.map((l) => l.owner_id);
      const { data: owners, error: ownersErr } = ownerIds.length
        ? await supabase.from('team_member').select('id, name').in('id', ownerIds)
        : { data: [], error: null };
      if (ownersErr) throw new Error(ownersErr.message);
      const names = Object.fromEntries((owners || []).map((o) => [o.id, o.name]));

      // Le rôle de mon propre espace vient de l'appartenance : après un transfert,
      // l'ancien propriétaire n'a plus le rôle « Propriétaire » sur son propre espace.
      const ownLink = (links || []).find((l) => l.owner_id === user.id);

      const ownSpace = {
        ownerId: user.id,
        ownerName: 'Mon espace',
        role: ownLink?.role ?? OWNER_ROLE,
        isOwn: true,
      };

      const sharedSpaces = sharedLinks.map((l) => ({
        ownerId: l.owner_id,
        ownerName: names[l.owner_id] || 'Espace partagé',
        role: l.role,
        isOwn: false,
      }));

      const list = [ownSpace, ...sharedSpaces];

      // 4. Choix de l'espace actif : toujours explicite.
      //    Sans espace enregistré, ou si l'espace enregistré n'est plus accessible : l'espace propre.
      const savedId = getActiveSpaceId();
      const chosen = list.find((s) => s.ownerId === savedId) ?? ownSpace;

      setSpaces(list);
      setActiveSpace(chosen);
      setActiveSpaceId(chosen.ownerId);
      setSpacesError(null);

      await Promise.all([loadOwnerProfile(chosen.ownerId), loadMyProfile(user.id)]);
    } catch (err) {
      console.error('Chargement des espaces :', err);
      setSpacesError(err.message || 'Impossible de charger vos espaces.');
    }
  }, [loadOwnerProfile, loadMyProfile]);

  useEffect(() => {
    let mounted = true;

    supabase.auth
      .getSession()
      .then(async ({ data: { session: current } }) => {
        if (!mounted) return;
        setSession(current);
        if (current?.user) {
          currentUserId.current = current.user.id;
          await loadSpaces(current.user);
        }
      })
      .catch((err) => console.error('Session :', err))
      .finally(() => {
        if (mounted) setLoadingSession(false);
      });

    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, s) => {
      if (!RELOAD_EVENTS.includes(event)) {
        if (s) setSession(s);
        return;
      }

      setSession(s);

      if (s?.user) {
        if (event === 'SIGNED_IN' && currentUserId.current === s.user.id) return;
        currentUserId.current = s.user.id;
        await loadSpaces(s.user);
      } else {
        currentUserId.current = null;
        setSpaces([]);
        setActiveSpace(null);
        setOwnerProfile(null);
        setMyProfile(null);
        setInvitationError(null);
        setSpacesError(null);
        setActiveSpaceId(null);
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [loadSpaces]);

  // Nouvelle tentative de chargement des espaces (bouton « Réessayer » de l'application)
  const retrySpaces = useCallback(async () => {
    if (session?.user) await loadSpaces(session.user);
  }, [session, loadSpaces]);

  // Changement d'espace : seule action qui modifie l'espace actif, toujours à la demande de l'utilisateur
  const switchSpace = useCallback(
    async (ownerId) => {
      const next = spaces.find((s) => s.ownerId === ownerId);
      if (!next) return;
      setActiveSpace(next);
      setActiveSpaceId(next.ownerId);
      await loadOwnerProfile(next.ownerId);
    },
    [spaces, loadOwnerProfile]
  );

  const refreshProfiles = useCallback(async () => {
    if (!session?.user) return;
    await Promise.all([
      activeSpace ? loadOwnerProfile(activeSpace.ownerId) : Promise.resolve(),
      loadMyProfile(session.user.id),
    ]);
  }, [session, activeSpace, loadOwnerProfile, loadMyProfile]);

  const handleLogout = async () => {
    clearSecretDrafts();
    LEGACY_KEYS.forEach((key) => localStorage.removeItem(key));

    await supabase.auth.signOut().catch(() => {});
    setActiveSpaceId(null);
  };

  const isOwner = activeSpace?.role === OWNER_ROLE;
  const isOwnSpace = Boolean(session && activeSpace?.isOwn);
  const ownerName = ownerProfile?.name || ownerProfile?.email || activeSpace?.ownerName || '';

  const user = session?.user ?? null;
  const myName =
    myProfile?.name ||
    user?.user_metadata?.full_name ||
    user?.user_metadata?.name ||
    user?.email ||
    '';
  const myAvatar = myProfile?.avatar || user?.user_metadata?.avatar_url || '';

  return (
    <AuthContext.Provider
      value={{
        session,
        user,
        loadingSession,
        spaces,
        activeSpace,
        userRole: activeSpace?.role ?? null,
        isOwner,
        isOwnSpace,
        invitationError,
        spacesError,
        retrySpaces,
        ownerProfile,
        ownerName,
        ownerAvatar: ownerProfile?.avatar || '',
        ownerBio: ownerProfile?.bio || '',
        myProfile,
        myName,
        myAvatar,
        refreshProfiles,
        switchSpace,
        handleLogout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}

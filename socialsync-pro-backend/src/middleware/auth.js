// socialsync-pro-backend/src/middleware/auth.js
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import { TERMS_VERSION } from '../config/legal.js';

dotenv.config();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Routes accessibles même si le compte est désactivé ou si les CGU ne sont pas acceptées :
// réactivation, suppression, export, acceptation des CGU et lecture du profil
const DEACTIVATION_EXEMPT_PREFIXES = ['/api/account'];
const TERMS_EXEMPT_PREFIXES = ['/api/account', '/api/profile/terms'];

export const requireAuth = async (req, res, next) => {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Token manquant.' });
    }
    const token = header.slice(7).trim();
    if (!token) {
      return res.status(401).json({ success: false, error: 'Token manquant.' });
    }

    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { data: { user }, error } = await db.auth.getUser(token);
    if (error || !user) {
      return res.status(401).json({ success: false, error: 'Token invalide ou expiré.' });
    }

    const exempt = DEACTIVATION_EXEMPT_PREFIXES.some((p) => req.originalUrl.startsWith(p));
    const termsExempt = TERMS_EXEMPT_PREFIXES.some((p) => req.originalUrl.startsWith(p));

    if (!exempt || !termsExempt) {
      const { data: profile, error: pErr } = await db
        .from('team_member')
        .select('deactivated_at, terms_version')
        .eq('id', user.id)
        .maybeSingle();
      if (pErr) {
        console.error('requireAuth/profil :', pErr);
        return res.status(500).json({ success: false, error: 'Vérification du compte impossible.' });
      }

      if (!exempt && profile?.deactivated_at) {
        return res.status(403).json({
          success: false,
          error: 'Compte désactivé. Réactivez-le depuis « Mon profil » pour continuer.',
        });
      }

      // Le profil n'existe pas encore (première connexion) : il est créé par GET /api/profile
      const accepted = profile?.terms_version === TERMS_VERSION;
      if (!termsExempt && profile && !accepted) {
        return res.status(451).json({
          success: false,
          code: 'TERMS_REQUIRED',
          error: 'Acceptez les Conditions générales et la Politique de confidentialité pour continuer.',
        });
      }
    }

    const headerSpace = req.headers['x-owner-id'];
    const spaceId = typeof headerSpace === 'string' && headerSpace.trim()
      ? headerSpace.trim().toLowerCase()
      : user.id;
    if (!UUID_RE.test(spaceId)) {
      return res.status(400).json({ success: false, error: 'Espace invalide.' });
    }

    const { data: role, error: roleErr } = await db.rpc('my_role_in', { p_owner: spaceId });
    if (roleErr) {
      console.error('requireAuth/role :', roleErr);
      return res.status(500).json({ success: false, error: 'Vérification de l\'espace impossible.' });
    }
    if (!role) {
      return res.status(403).json({ success: false, error: 'Accès à cet espace refusé.' });
    }

    req.user = user;
    req.db = db;
    req.ownerId = spaceId;
    req.userRole = role;
    next();
  } catch (err) {
    console.error('requireAuth:', err);
    res.status(500).json({ success: false, error: 'Erreur d\'authentification.' });
  }
};

export const requireRole = (...allowed) => (req, res, next) => {
  if (!allowed.includes(req.userRole)) {
    return res.status(403).json({ success: false, error: 'Permissions insuffisantes.' });
  }
  next();
};

export const requireOwner = requireRole('Propriétaire');

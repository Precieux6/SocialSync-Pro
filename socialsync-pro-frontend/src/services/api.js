// socialsync-pro-frontend/src/services/api.js
import { supabase } from '../supabaseClient';

const API_URL = import.meta.env.VITE_API_URL
  ? `${import.meta.env.VITE_API_URL.replace(/\/$/, '')}/api`
  : '/api';
const STORAGE_KEY = 'socialsync.activeSpaceId';

// Délai d'attente par défaut : 5 minutes
export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

// Règles appliquées côté client avant l'envoi direct vers le stockage
const UPLOAD_RULES = {
  avatars: {
    maxBytes: 5 * 1024 * 1024,
    types: ['image/png', 'image/jpeg', 'image/webp'],
  },
};

// Événement émis quand le serveur refuse l'accès tant que les CGU ne sont pas acceptées
export const TERMS_REQUIRED_EVENT = 'socialsync:terms-required';

// Code renvoyé par le serveur quand la rédaction d'une semaine n'est pas encore ouverte
export const GENERATION_NOT_OPEN = 'GENERATION_NOT_OPEN';

// Routes qui ne concernent jamais un espace : aucun en-tête X-Owner-Id n'est envoyé
const SPACELESS_PREFIXES = ['/account', '/team/accept', '/auth/'];

let activeSpaceId = localStorage.getItem(STORAGE_KEY);

export const getActiveSpaceId = () => activeSpaceId;

export const setActiveSpaceId = (id) => {
  activeSpaceId = id || null;
  if (id) localStorage.setItem(STORAGE_KEY, id);
  else localStorage.removeItem(STORAGE_KEY);
};

async function authHeaders({ space = true } = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  const headers = {};
  if (session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;

  // L'en-tête X-Owner-Id indique explicitement l'espace visé, y compris pour les espaces de l'utilisateur lui-même
  if (space && activeSpaceId) {
    headers['X-Owner-Id'] = activeSpaceId;
  }
  return { headers, session };
}

async function fetchWithTimeout(url, options, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Le serveur ne répond pas. Vérifiez votre connexion et réessayez.');
    }
    throw new Error('Impossible de joindre le serveur. Vérifiez votre connexion et réessayez.');
  } finally {
    clearTimeout(timer);
  }
}

// Signale à l'application que les CGU doivent être acceptées avant de continuer
function notifyIfTermsRequired(res, json) {
  if (res.status === 451 && json?.code === 'TERMS_REQUIRED') {
    window.dispatchEvent(new CustomEvent(TERMS_REQUIRED_EVENT));
  }
}

// Erreur applicative : porte le message lisible, le code serveur (ex. OBJECT_MISSING) et le statut HTTP
export class ApiError extends Error {
  constructor(message, { code = null, status = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

// Vrai si l'erreur signifie « la rédaction de cette semaine n'est pas encore ouverte »
export const isGenerationNotOpen = (err) =>
  err instanceof ApiError && err.code === GENERATION_NOT_OPEN;

async function request(path, { method = 'GET', body, space, timeoutMs } = {}) {
  // Par défaut, une route est liée à l'espace actif sauf si elle est listée comme sans espace
  const spaceScoped = space ?? !SPACELESS_PREFIXES.some((p) => path.startsWith(p));

  // Garde-fou : une écriture dans un espace exige un espace explicite
  const isWrite = method !== 'GET';
  if (spaceScoped && isWrite && !activeSpaceId) {
    throw new ApiError('Aucun espace sélectionné. Rechargez la page avant de modifier des données.');
  }

  const { headers } = await authHeaders({ space: spaceScoped });
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetchWithTimeout(
    `${API_URL}${path}`,
    {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    timeoutMs
  );

  const json = await res.json().catch(() => ({ success: false, error: 'Réponse invalide du serveur.' }));
  notifyIfTermsRequired(res, json);

  if (!res.ok || json.success === false) {
    throw new ApiError(json.error || json.message || `Erreur ${res.status}`, {
      code: json.code ?? null,
      status: res.status,
    });
  }
  return json;
}

export function uploadFileWithProgress(bucket, path, file, onProgress) {
  const rule = UPLOAD_RULES[bucket];
  if (rule) {
    if (rule.types && !rule.types.includes(file.type)) {
      return Promise.reject(new Error('Format non accepté. Utilisez une image PNG, JPEG ou WebP.'));
    }
    if (rule.maxBytes && file.size > rule.maxBytes) {
      return Promise.reject(new Error('Fichier trop volumineux (5 Mo maximum).'));
    }
  }

  return (async () => {
    onProgress?.({ percent: 3, stage: 'Préparation et vérification du quota...' });

    // Pour les vidéos, demande au backend si Cloudflare R2 est sélectionné
    if (bucket === 'videos' || file.type?.startsWith('video/')) {
      const presign = await request('/media/presign-upload', {
        method: 'POST',
        body: {
          fileName: file.name,
          mimeType: file.type || 'video/mp4',
          sizeBytes: file.size || 0,
          path,
        },
      });

      if (presign?.provider === 'r2' && presign?.uploadUrl && presign?.storedRef) {
        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('PUT', presign.uploadUrl, true);
          xhr.timeout = 15 * 60 * 1000;
          xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');

          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable && event.total > 0) {
              const pct = Math.min(99, Math.max(5, Math.round((event.loaded / event.total) * 100)));
              onProgress?.({ percent: pct, stage: `Envoi vers Cloudflare R2 (${pct} %)...` });
            }
          };

          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              onProgress?.({ percent: 100, stage: 'Envoi terminé (100 %)' });
              resolve();
            } else {
              reject(
                new Error(
                  `Échec de l'envoi vers Cloudflare R2 (HTTP ${xhr.status}). Vérifiez la règle CORS du bucket.`
                )
              );
            }
          };

          xhr.onerror = () => {
            reject(new Error("Erreur réseau ou CORS pendant l'envoi vers Cloudflare R2."));
          };

          xhr.ontimeout = () => {
            reject(new Error("Délai d'envoi dépassé vers Cloudflare R2."));
          };

          xhr.send(file);
        });

        return presign.storedRef;
      }
    }

    onProgress?.({ percent: 40, stage: 'Envoi vers le stockage...' });
    const { error } = await supabase.storage
      .from(bucket)
      .upload(path, file, { upsert: true, contentType: file.type });
    if (error) throw new Error(error.message);

    onProgress?.({ percent: 100, stage: 'Envoi terminé (100 %)' });

    // Le bucket "videos" est privé : on conserve le chemin relatif et on passe par une URL signée
    if (bucket === 'videos') {
      return path;
    }

    const { data } = supabase.storage.from(bucket).getPublicUrl(path);
    return data.publicUrl;
  })();
}

export async function uploadFile(bucket, path, file) {
  return uploadFileWithProgress(bucket, path, file);
}

export const api = {
  setup: {
    status: () => request('/setup/status'),
    getSocialAccounts: () => request('/setup/social-accounts'),
    saveSocialAccounts: (accounts) =>
      request('/setup/social-accounts', { method: 'PUT', body: accounts }),
    disconnect: (platform) =>
      request(`/setup/social-accounts/${encodeURIComponent(platform)}`, { method: 'DELETE' }),
  },

  profile: {
    get: () => request('/profile'),
    update: (data) => request('/profile', { method: 'PUT', body: data }),
    acceptTerms: () => request('/profile/terms', { method: 'POST', body: { accepted: true } }),
    changePassword: (currentPassword, newPassword) =>
      request('/profile/password', { method: 'PUT', body: { currentPassword, newPassword } }),
    saveClaudeKey: (apiKey) => request('/profile/claude-key', { method: 'PUT', body: { apiKey } }),
    deleteClaudeKey: () => request('/profile/claude-key', { method: 'DELETE' }),
    cutAi: () => request('/profile/cut-ai', { method: 'POST' }),
    saveReferenceCalendar: (content) =>
      request('/profile/reference-calendar', { method: 'PUT', body: { content } }),
    uploadReferenceCalendar: (file) => {
      return authHeaders().then(async ({ headers }) => {
        const form = new FormData();
        form.append('file', file);
        delete headers['Content-Type'];
        const res = await fetchWithTimeout(`${API_URL}/profile/reference-calendar/upload`, {
          method: 'POST',
          headers,
          body: form,
        });
        const json = await res.json().catch(() => ({ success: false, error: 'Réponse invalide du serveur.' }));
        notifyIfTermsRequired(res, json);
        if (!res.ok || json.success === false) {
          throw new ApiError(json.error || `Erreur ${res.status}`, {
            code: json.code ?? null,
            status: res.status,
          });
        }
        return json;
      });
    },
    deleteReferenceCalendar: () => request('/profile/reference-calendar', { method: 'DELETE' }),
    setAutoGenerate: (enabled) =>
      request('/profile/auto-generate', { method: 'PUT', body: { enabled } }),
    saveShortsPlan: (shorts_plan) =>
      request('/profile/shorts-plan', { method: 'PUT', body: { shorts_plan } }),
  },

  account: {
    status: () => request('/account/status', { space: false }),
    deactivate: (confirm, dissolveTeam = false) =>
      request('/account/deactivate', { method: 'POST', body: { confirm, dissolveTeam }, space: false }),
    reactivate: () => request('/account/reactivate', { method: 'POST', space: false }),
    deleteNow: (confirm, dissolveTeam = false) =>
      request('/account', { method: 'DELETE', body: { confirm, dissolveTeam }, space: false }),
  },

  team: {
    members: () => request('/team/members'),
    invitations: () => request('/team/invitations'),
    invite: (email, role) => request('/team/invite', { method: 'POST', body: { email, role } }),
    resendInvitation: (id) => request(`/team/invitations/${id}/resend`, { method: 'POST' }),
    deleteInvitation: (id) => request(`/team/invitations/${id}`, { method: 'DELETE' }),
    setMemberRole: (userId, role) =>
      request(`/team/members/${userId}/role`, { method: 'POST', body: { role } }),
    removeMember: (userId) => request(`/team/members/${userId}`, { method: 'DELETE' }),
    transfer: (userId, oldRole) =>
      request('/team/transfer', { method: 'POST', body: { userId, oldRole } }),
    acceptInvitations: () => request('/team/accept', { method: 'POST', space: false }),
  },

  calendar: {
    themes: () => request('/calendar/themes'),
    updateTheme: (weekStart, title) =>
      request(`/calendar/themes/${weekStart}`, { method: 'PUT', body: { title } }),
    // Ouvre la demande de rédaction d'une semaine (bouton « Rédiger ») : crée le suivi côté serveur
    requestWeek: (weekStart) =>
      request(`/calendar/themes/${weekStart}/request`, { method: 'POST' }),
    // Suivi de la rédaction d'une semaine (pourcentage, étape, attente, ouverture, journal)
    progress: (weekStart) => request(`/calendar/themes/${weekStart}/progress`),
    stopWeek: (weekStart) => request(`/calendar/themes/${weekStart}/stop`, { method: 'POST' }),
    resumeWeek: (weekStart) => request(`/calendar/themes/${weekStart}/resume`, { method: 'POST' }),
    dailyTheme: (date) => request(`/calendar/daily-themes/${date}`),
    saveDailyTheme: (date, title, includeValidated = false) =>
      request(`/calendar/daily-themes/${date}`, {
        method: 'PUT',
        body: { title, includeValidated },
      }),
    posts: (from, to) => request(`/calendar/posts?from=${from}&to=${to}`),
    createPost: (data) => request('/calendar/posts', { method: 'POST', body: data }),
    updatePost: (id, data) => request(`/calendar/posts/${id}`, { method: 'PUT', body: data }),
    validate: (id) => request(`/calendar/posts/${id}/validate`, { method: 'POST' }),
    schedule: (id, local_datetime) =>
      request(`/calendar/posts/${id}/schedule`, { method: 'POST', body: { local_datetime } }),
    publishNow: (id) => request(`/calendar/posts/${id}/publish-now`, { method: 'POST' }),
    status: (id) => request(`/calendar/posts/${id}/status`),
    cancelSchedule: (id) => request(`/calendar/posts/${id}/cancel`, { method: 'POST' }),
    deletePost: (id) => request(`/calendar/posts/${id}`, { method: 'DELETE' }),
  },

  template: {
    get: () => request('/template'),
    save: (days, slots) => request('/template', { method: 'PUT', body: { days, slots } }),
  },

  videos: {
    toFilm: () => request('/videos/to-film'),
  },

  media: {
    list: () => request('/media'),
    quota: (sizeBytes = 0) =>
      request(`/media/quota?sizeBytes=${encodeURIComponent(sizeBytes)}`),
    presignUpload: (payload) =>
      request('/media/presign-upload', { method: 'POST', body: payload }),
    signedUrl: (payload) =>
      request('/media/signed-url', { method: 'POST', body: payload }),
    register: (file) => request('/media/upload', { method: 'POST', body: file }),
    deleteVideo: (payload) =>
      request('/media/video', { method: 'DELETE', body: payload }),
  },

  comments: {
    list: () => request('/comments'),
    reply: (id, text) => request(`/comments/${id}/reply`, { method: 'POST', body: { text } }),
  },

  analytics: {
    get: () => request('/analytics'),
  },

  ai: {
    // Légende écrite à partir du script (ou du brief), contrôlée. Renvoie { ok, caption, reason, journal }
    captionForPost: (id) =>
      request(`/ai/posts/${encodeURIComponent(id)}/caption`, { method: 'POST' }),
    // Journal de la dernière rédaction de légende (lu en direct pendant la rédaction)
    postJournal: (id) => request(`/ai/posts/${encodeURIComponent(id)}/journal`),
    prompt: (theme, platform) =>
      request('/ai/generate-prompt', { method: 'POST', body: { theme, platform } }),
    generateNow: () => request('/ai/generate-now', { method: 'POST' }),
    generateWeek: (weekStart) =>
      request('/ai/generate-week', { method: 'POST', body: { weekStart } }),
    status: (weekStart) => request(`/ai/status?weekStart=${encodeURIComponent(weekStart)}`),
    checkKey: () => request('/ai/check-key', { method: 'POST' }),
    proposeThemes: (weekStart) => request('/ai/propose-themes', { method: 'POST', body: { weekStart } }),
  },

  ctas: {
    list: () => request('/ctas'),
    create: (data) => request('/ctas', { method: 'POST', body: data }),
    update: (id, data) => request(`/ctas/${id}`, { method: 'PUT', body: data }),
    remove: (id) => request(`/ctas/${id}`, { method: 'DELETE' }),
  },

  shorts: {
    list: (postId) => request(`/shorts/post/${postId}`),
    start: (postId) => request(`/shorts/post/${postId}`, { method: 'POST' }),
    removeShort: (postId) => request(`/shorts/post/${postId}`, { method: 'DELETE' }),
    removeVideo: (postId) => request(`/shorts/post/${postId}/video`, { method: 'DELETE' }),
  },

  examples: {
    list: () => request('/examples'),
    create: (data) => request('/examples', { method: 'POST', body: data }),
    remove: (id) => request(`/examples/${id}`, { method: 'DELETE' }),
  },

  incidents: {
    create: (data) => request('/incidents', { method: 'POST', body: data }),
    list: () => request('/incidents'),
    resolve: (id) => request(`/incidents/${id}/resolve`, { method: 'PUT' }),
  },

  auth: {
    forgotPassword: (email) =>
      request('/auth/forgot-password', { method: 'POST', body: { email }, space: false }),
  },

  oauth: {
    metaStart: () => request('/oauth/meta/start', { method: 'POST' }),
    youtubeStart: () => request('/oauth/youtube/start', { method: 'POST' }),
    tiktokStart: () => request('/oauth/tiktok/start', { method: 'POST' }),
  },
};

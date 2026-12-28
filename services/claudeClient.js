// socialsync-pro-backend/src/services/claudeClient.js
// Point unique d'appel à l'API Claude pour le backend.
// Responsabilités :
//   - création du client (sans réessai automatique : un réessai doublerait la durée d'un appel
//     et dépasserait la limite de la fonction Vercel ; les relances sont gérées par les appelants) ;
//   - délai borné par le temps restant de l'étape ;
//   - contrôle du stop_reason (réponse tronquée = erreur, jamais une réponse partielle utilisée) ;
//   - extraction du texte et parsing JSON tolérant (balises ```json, texte autour de l'objet) ;
//   - classification des erreurs : clé refusée, transitoire, réponse invalide ;
//   - comptabilisation des jetons dans un objet « usage » fourni par l'appelant.
// Les liens et les call-to-action anciens ne sont pas gérés ici : ils relèvent du contexte métier.
import Anthropic from '@anthropic-ai/sdk';

export const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';

export const MIN_REQUEST_MS = 15_000;

const AUTH_STATUS = new Set([401, 403]);
const TRANSIENT_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const TRANSIENT_RE = /overloaded|timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|rate limit|temporarily/i;

// Erreurs typées : l'appelant décide quoi faire sans analyser de texte.
export class ClaudeError extends Error {
  constructor(message, { kind, status = null, cause = null } = {}) {
    super(message);
    this.name = 'ClaudeError';
    this.kind = kind;     // 'auth' | 'transient' | 'invalid' | 'truncated' | 'unknown'
    this.status = status;
    this.cause = cause;
  }
}

export const isAuthError = (err) => err instanceof ClaudeError && err.kind === 'auth';
export const isTransientError = (err) => err instanceof ClaudeError && err.kind === 'transient';

// Classe une erreur brute du SDK ou de réseau.
function classify(err) {
  const status = err?.status ?? null;
  if (AUTH_STATUS.has(status)) {
    return new ClaudeError('clé Claude refusée par Anthropic', { kind: 'auth', status, cause: err });
  }
  if (TRANSIENT_STATUS.has(status) || TRANSIENT_RE.test(String(err?.message || ''))) {
    return new ClaudeError(err?.message || 'service Claude indisponible', { kind: 'transient', status, cause: err });
  }
  return new ClaudeError(err?.message || 'erreur Claude inconnue', { kind: 'unknown', status, cause: err });
}

// Comptabilise les jetons consommés. usage peut être null : l'appel n'est alors pas compté.
export function trackUsage(usage, response) {
  if (!usage) return;
  usage.calls = (usage.calls || 0) + 1;
  usage.inputTokens = (usage.inputTokens || 0) + (response?.usage?.input_tokens || 0);
  usage.outputTokens = (usage.outputTokens || 0) + (response?.usage?.output_tokens || 0);
}

// Délai d'un appel : le temps restant jusqu'à l'échéance, avec un plancher.
export function timeoutUntil(deadline) {
  return Math.max(MIN_REQUEST_MS, deadline - Date.now());
}

// Texte d'une réponse (blocs « text » concaténés).
export function responseText(response) {
  return (response?.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

// Extrait le premier objet JSON d'un texte. Tolère les balises ```json et le texte autour.
// Lève une ClaudeError de type « invalid » si aucun objet exploitable n'est trouvé.
export function parseJsonObject(text) {
  const cleaned = String(text || '').replace(/```json|```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new ClaudeError('réponse sans objet JSON', { kind: 'invalid' });
  }
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new ClaudeError(`JSON invalide (${err.message})`, { kind: 'invalid', cause: err });
  }
}

/**
 * Appel générique. Retourne { text, response } si la réponse est complète.
 * Lève ClaudeError :
 *   - 'truncated' si stop_reason n'est pas 'end_turn' (la réponse est incomplète, jamais utilisée) ;
 *   - 'auth', 'transient' ou 'unknown' pour une erreur d'API.
 *
 * Options :
 *   apiKey      clé déchiffrée de l'espace
 *   system      chaîne ou blocs système (cache_control possible)
 *   messages    tableau de messages
 *   maxTokens   limite de sortie
 *   deadline    échéance absolue (ms epoch) ; le délai de l'appel en dépend
 *   usage       objet de comptabilisation, optionnel
 *   tools       outils (ex. recherche web), optionnel
 *   expect      'text' (défaut) ou 'json' : en mode json, le texte est parsé et renvoyé dans data
 */
export async function callClaude({
  apiKey,
  system,
  messages,
  maxTokens,
  deadline,
  usage = null,
  tools = undefined,
  expect = 'text',
}) {
  const anthropic = new Anthropic({ apiKey, maxRetries: 0 });

  let response;
  try {
    response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: maxTokens,
      ...(system ? { system } : {}),
      ...(tools ? { tools } : {}),
      messages,
    }, { timeout: timeoutUntil(deadline) });
  } catch (err) {
    throw classify(err);
  }

  trackUsage(usage, response);

  if (response.stop_reason !== 'end_turn') {
    throw new ClaudeError(`réponse non terminée (stop_reason=${response.stop_reason})`, {
      kind: 'truncated',
    });
  }

  const text = responseText(response);
  if (expect === 'json') {
    return { text, data: parseJsonObject(text), response };
  }
  return { text, response };
}

/**
 * Appel en deux temps pour les pauses de recherche web : si stop_reason vaut 'pause_turn',
 * la conversation est reprise avec la réponse de l'assistant. Borné par maxTurns.
 */
export async function callClaudeWithPauses(options, maxTurns = 3) {
  const messages = [...options.messages];
  for (let turn = 0; turn < maxTurns; turn++) {
    const anthropic = new Anthropic({ apiKey: options.apiKey, maxRetries: 0 });
    let response;
    try {
      response = await anthropic.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: options.maxTokens,
        ...(options.system ? { system: options.system } : {}),
        ...(options.tools ? { tools: options.tools } : {}),
        messages,
      }, { timeout: timeoutUntil(options.deadline) });
    } catch (err) {
      throw classify(err);
    }

    trackUsage(options.usage, response);

    if (response.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: response.content });
      continue;
    }
    if (response.stop_reason !== 'end_turn') {
      throw new ClaudeError(`réponse non terminée (stop_reason=${response.stop_reason})`, {
        kind: 'truncated',
      });
    }

    const text = responseText(response);
    if (options.expect === 'json') {
      return { text, data: parseJsonObject(text), response };
    }
    return { text, response };
  }
  throw new ClaudeError('recherche trop longue : aucune réponse finale', { kind: 'transient' });
}

// Blocs système avec cache de contexte. Les blocs vides sont ignorés.
export function systemBlocks(...parts) {
  return parts
    .filter((p) => typeof p === 'string' && p.trim())
    .map((text) => ({ type: 'text', text, cache_control: { type: 'ephemeral' } }));
}

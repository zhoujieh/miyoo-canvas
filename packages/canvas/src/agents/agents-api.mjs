// @ts-check

const API_PREFIX = '/api/';

/**
 * Agent / Bot / 面板线程（`agents/`）领域 API 路径单一真源。
 */
export const AGENTS_API = Object.freeze({
  orcaCatalog: '/api/agents/orca-catalog',
  orcaModels: '/api/agents/orca-models',
  orcaCandidates: '/api/agents/orca-candidates',
  sessionsLaunch: '/api/agents/sessions/launch',
  sessionsLink: '/api/agents/sessions/link',
  sessionsBind: '/api/agents/sessions/bind',
  sessionsUnlink: '/api/agents/sessions/unlink',
  bots: '/api/agents/bots',
  botsSelect: '/api/agents/bots/select',
  botsAvatar: '/api/agents/bots/avatar',
  refresh: '/api/agents/refresh',
  threads: '/api/threads',
  agentCapabilities: '/api/agent-capabilities',
  opLog: '/api/op-log',
});

/**
 * 判断相对路径是否属于后端 `/api/` 接口路径。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isApiRelativePath(value) {
  return typeof value === 'string' && value.startsWith(API_PREFIX);
}

/**
 * @param {{ force?: boolean }} [options]
 * @returns {string}
 */
export function buildOrcaCatalogPath({ force = false } = {}) {
  return `${AGENTS_API.orcaCatalog}${force ? '?force=1' : ''}`;
}

/**
 * @param {string} agentId
 * @param {{ force?: boolean }} [options]
 * @returns {string}
 */
export function buildOrcaModelsPath(agentId, { force = false } = {}) {
  const qs = `agent=${encodeURIComponent(agentId)}${force ? '&force=1' : ''}`;
  return `${AGENTS_API.orcaModels}?${qs}`;
}

/**
 * @param {{ force?: boolean }} [options]
 * @returns {string}
 */
export function buildAgentsBotsPath({ force = false } = {}) {
  return `${AGENTS_API.bots}${force ? '?force=1' : ''}`;
}

/**
 * @param {string} host
 * @param {string} id
 * @returns {string}
 */
export function buildBotAvatarPath(host, id) {
  return `${AGENTS_API.botsAvatar}?host=${encodeURIComponent(host)}&id=${encodeURIComponent(id)}`;
}

/**
 * @param {string} [query]
 * @returns {string}
 */
export function buildThreadsPath(query = '') {
  return `${AGENTS_API.threads}${query ? `?${query}` : ''}`;
}

/**
 * @param {string} askId
 * @returns {string}
 */
export function buildAskUserAnswerPath(askId) {
  return `/api/ask-user/${encodeURIComponent(askId)}/answer`;
}

/**
 * @param {number} sinceRev
 * @returns {string}
 */
export function buildAgentOpLogPath(sinceRev) {
  const safeRev = Number.isFinite(sinceRev) && sinceRev >= 0 ? Math.floor(sinceRev) : 0;
  return `${AGENTS_API.opLog}?actorKind=agent&includeUndone=false&sinceRev=${safeRev}`;
}

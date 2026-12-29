// @ts-check
import { isLiveWebLikeSource } from '@miyoo/schema/surface-model';
import { projectUrl, readPageToken } from '../canvas/project-path.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const UNSAFE_URL_CHARS = /[\s\p{Cc}\\]/u;
const AUTHORITY_LOOPBACK_WITH_PORT = /^(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;
const RESUME_MAX_AGE_MS = 15_000;

export const LOOPBACK_CONNECT_TEXT = '本机直连画板未接入画布代理，无法编辑元素属性';
export const EXTERNAL_DIRECT_TEXT = '外部直连页面未接入画布代理，无法编辑元素属性';

export function formatLoopbackConnectText(/** @type {any} */ origin) {
  return typeof origin === 'string' && origin
    ? `本机直连画板（${origin}）未接入画布代理，无法编辑元素属性`
    : LOOPBACK_CONNECT_TEXT;
}

export function parseDirectLoopbackHttpUrl(/** @type {any} */ raw) {
  if (typeof raw !== 'string' || !raw || UNSAFE_URL_CHARS.test(raw)) return null;
  if (!/^http:\/\//i.test(raw)) return null;
  const rest = raw.slice(7);
  const slashIndex = rest.search(/[/?#]/);
  const authority = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  if (!authority || authority.includes('@')) return null;
  const match = AUTHORITY_LOOPBACK_WITH_PORT.exec(authority);
  if (!match) return null;
  const [, rawHost, rawPort] = match;
  const portNum = Number(rawPort);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || String(portNum) !== rawPort) {
    return null;
  }
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== 'http:' || parsed.username || parsed.password) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname) || parsed.hostname !== rawHost.toLowerCase()) return null;
  return parsed;
}

function lookupService(/** @type {any} */ services, /** @type {any} */ serviceId) {
  if (!serviceId || !services) return null;
  if (typeof services.get === 'function') return services.get(serviceId) ?? null;
  if (Array.isArray(services)) return services.find((/** @type {any} */ item) => item?.id === serviceId) ?? null;
  return null;
}

export function classifyUnbridgedDirectBoard(/** @type {any} */ board, /** @type {any} */ services) {
  const source = board?.source;
  if (!isLiveWebLikeSource(source)) return null;

  if (typeof source.url === 'string' && source.url) {
    const loopbackUrl = parseDirectLoopbackHttpUrl(source.url);
    if (loopbackUrl) {
      return {
        unbridged: true,
        kind: 'loopback',
        origin: loopbackUrl.origin,
        url: source.url,
      };
    }
    return {
      unbridged: true,
      kind: 'external',
      origin: null,
      url: source.url,
    };
  }

  if (typeof source.service === 'string' && source.service) {
    const service = lookupService(services, source.service);
    if (board.embed?.bridge === false || (service && service.proxy === false)) {
      return {
        unbridged: true,
        kind: 'external',
        origin: null,
        url: service?.origin ?? null,
      };
    }
  }

  return null;
}

export function buildDirectConnectPrompt(/** @type {any} */ board, /** @type {any} */ services, trigger = 'edit') {
  const info = classifyUnbridgedDirectBoard(board, services);
  if (!info) return null;
  return {
    boardId: board.id,
    kind: info.kind,
    origin: info.origin,
    trigger,
    busy: false,
  };
}

export function directPromptToToast(/** @type {any} */ prompt, /** @type {any} */ { onConnect, onClose } = {}) {
  if (!prompt) return null;
  if (prompt.kind === 'loopback') {
    return {
      kind: 'direct-loopback',
      text: formatLoopbackConnectText(prompt.origin),
      action: {
        label: prompt.busy ? '接入中…' : '一键接入代理',
        disabled: Boolean(prompt.busy),
        onClick: () => onConnect?.(prompt),
      },
      onClose,
    };
  }
  return {
    kind: 'direct-external',
    text: EXTERNAL_DIRECT_TEXT,
    onClose,
  };
}

export async function connectBoardProxy(/** @type {any} */ {
  boardId,
  origin,
  fetchImpl = fetch,
  pageToken = readPageToken(),
} = {}) {
  const response = await fetchImpl(projectUrl(`/api/boards/${encodeURIComponent(boardId)}/connect-proxy`), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(pageToken ? { 'X-Miyoo-Page-Token': pageToken } : {}),
    },
    body: JSON.stringify({ origin }),
  });
  const payload = await response.json().then((/** @type {any} */ v) => v, () => ({}));
  return {
    ...payload,
    ok: response.ok && payload.ok !== false,
    status: response.status,
  };
}

function resumeStorageKey(/** @type {any} */ scope) {
  return 'miyoo-connect-proxy-resume:' + (scope || 'default');
}

export function saveConnectProxyResume(/** @type {any} */ storageObj, /** @type {any} */ scope, /** @type {any} */ { boardId, mode = 'edit', now = Date.now() } = {}) {
  if (!storageObj || !boardId) return false;
  try {
    storageObj.setItem(resumeStorageKey(scope), JSON.stringify({ boardId, mode, timestamp: now }));
    return true;
  } catch {
    return false;
  }
}

export function consumeConnectProxyResume(/** @type {any} */ storageObj, /** @type {any} */ scope, /** @type {any} */ now = Date.now()) {
  if (!storageObj) return null;
  const key = resumeStorageKey(scope);
  try {
    const raw = storageObj.getItem(key);
    storageObj.removeItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.boardId !== 'string' ||
      !parsed.boardId ||
      !Number.isFinite(parsed?.timestamp) ||
      now - parsed.timestamp > RESUME_MAX_AGE_MS
    ) {
      return null;
    }
    return {
      boardId: parsed.boardId,
      mode: parsed.mode === 'edit' ? 'edit' : 'preview',
    };
  } catch {
    return null;
  }
}

// @ts-check
import { randomUUID } from 'node:crypto';
import { assertBrowserWriteAuthorized } from '../changes/changes.mjs';

export const DEFAULT_ASK_USER_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_ASK_USER_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_ASK_USER_TIMEOUT_MS = 1_000;
const MAX_PENDING_ASKS = 32;
const MAX_OPTIONS = 8;
const SAFE_ASK_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function cleanText(/** @type {unknown} */ raw, /** @type {number} */ maxLen) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').trim().slice(0, maxLen);
}

function normalizeOptions(/** @type {unknown} */ rawOptions) {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0 || rawOptions.length > MAX_OPTIONS) {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const entry = rawOptions[i];
    if (typeof entry === 'string') {
      const label = cleanText(entry, 120);
      if (!label) return null;
      const id = `opt_${i + 1}`;
      seen.add(id);
      out.push({ id, label, description: null });
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const label = cleanText(entry.label ?? entry.title ?? '', 120);
    if (!label) return null;
    const id = cleanText(entry.id ?? `opt_${i + 1}`, 48) || `opt_${i + 1}`;
    if (seen.has(id)) return null;
    seen.add(id);
    const description = cleanText(entry.description ?? '', 240) || null;
    out.push({ id, label, description });
  }
  return out;
}

/**
 * 画布内拍板选项卡片协调器（供 `miyoo_ask_user` MCP 工具与前端 SSE 双向联动）。
 */
/** @param {{ broadcast?: (event: any) => void, defaultTimeoutMs?: number }} [options] */
export function createAskUserHub({
  broadcast = () => {},
  defaultTimeoutMs = DEFAULT_ASK_USER_TIMEOUT_MS,
} = {}) {
  /** @type {Map<string, any>} */
  const pending = new Map();

  function publicView(/** @type {any} */ record) {
    return {
      askId: record.askId,
      question: record.question,
      options: record.options,
      multiSelect: record.multiSelect,
      allowCustom: record.allowCustom,
      agentId: record.agentId,
      boardId: record.boardId,
      sceneId: record.sceneId,
      itemId: record.itemId,
      anchorId: record.anchorId,
      turnId: record.turnId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  function listPending() {
    return [...pending.values()].map(publicView);
  }

  /** @param {Record<string, any>} [input] */
  function ask(input = {}) {
    if (pending.size >= MAX_PENDING_ASKS) {
      return Promise.resolve({ ok: false, status: 'overloaded', message: '待拍板问题已达上限' });
    }
    const question = cleanText(input.question, 500);
    if (!question) {
      return Promise.resolve({ ok: false, status: 'invalid', message: '问题内容不能为空' });
    }
    const options = normalizeOptions(input.options);
    if (!options) {
      return Promise.resolve({ ok: false, status: 'invalid', message: `options 必须是 1–${MAX_OPTIONS} 项有效选项` });
    }
    const timeoutMs = Math.max(
      MIN_ASK_USER_TIMEOUT_MS,
      Math.min(MAX_ASK_USER_TIMEOUT_MS, Number(input.timeoutMs) || defaultTimeoutMs),
    );
    const askId = `ask_${randomUUID().slice(0, 12)}`;
    const nowMs = Date.now();
    /** @type {any} */
    const record = {
      askId,
      question,
      options,
      multiSelect: Boolean(input.multiSelect),
      allowCustom: input.allowCustom !== false,
      agentId: cleanText(input.agentId ?? '', 64) || null,
      boardId: cleanText(input.boardId ?? '', 64) || null,
      sceneId: cleanText(input.sceneId ?? '', 64) || null,
      itemId: cleanText(input.itemId ?? '', 256) || null,
      anchorId: cleanText(input.anchorId ?? '', 128) || null,
      turnId: cleanText(input.turnId ?? '', 128) || null,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + timeoutMs).toISOString(),
      resolve: null,
      timer: null,
    };

    const promise = new Promise(resolve => {
      record.resolve = resolve;
      record.timer = setTimeout(() => {
        if (!pending.has(askId)) return;
        pending.delete(askId);
        broadcast({ type: 'expired', askId });
        resolve({ ok: false, status: 'timeout', askId, message: '等待画布用户拍板超时' });
      }, timeoutMs);
      record.timer.unref?.();
    });

    pending.set(askId, record);
    broadcast({ type: 'created', ask: publicView(record) });
    return promise;
  }

  /** @param {string} askId @param {Record<string, any>} [payload] */
  function answer(askId, payload = {}) {
    if (typeof askId !== 'string' || !SAFE_ASK_ID_RE.test(askId)) {
      return { ok: false, statusCode: 422, code: 'INVALID_ASK_ID', message: 'askId 格式无效' };
    }
    const record = pending.get(askId);
    if (!record) {
      return { ok: false, statusCode: 404, code: 'ASK_NOT_FOUND', message: '该拍板问题已结束或不存在' };
    }
    const cancelled = payload?.cancelled === true;
    const validIds = new Set(record.options.map((/** @type {any} */ o) => o.id));
    const rawSelected = Array.isArray(payload?.selectedIds)
      ? payload.selectedIds
      : (typeof payload?.selectedId === 'string' ? [payload.selectedId] : []);
    const selectedIds = Array.from(new Set(rawSelected.filter(id => typeof id === 'string' && validIds.has(id))));
    const customText = record.allowCustom ? cleanText(payload?.customText ?? '', 500) : '';

    if (!cancelled) {
      if (!selectedIds.length && !customText) {
        return { ok: false, statusCode: 422, code: 'ANSWER_EMPTY', message: '请选择至少一个选项或填写自定义说明' };
      }
      if (!record.multiSelect && selectedIds.length > 1) {
        return { ok: false, statusCode: 422, code: 'SINGLE_SELECT_ONLY', message: '当前问题仅支持单选' };
      }
    }

    pending.delete(askId);
    clearTimeout(record.timer);
    const selectedOptions = record.options.filter((/** @type {any} */ o) => selectedIds.includes(o.id));
    const result = {
      ok: true,
      status: cancelled ? 'cancelled' : 'answered',
      askId,
      selectedIds,
      selectedLabels: selectedOptions.map((/** @type {any} */ o) => o.label),
      customText: customText || null,
      answeredAt: new Date().toISOString(),
    };
    broadcast({ type: 'answered', ...result });
    record.resolve(result);
    return { ok: true, statusCode: 200, result };
  }

  function close() {
    for (const [askId, record] of pending) {
      clearTimeout(record.timer);
      record.resolve?.({ ok: false, status: 'closed', askId, message: '画布服务已关闭' });
    }
    pending.clear();
  }

  /** @param {any} request @param {string} subpath @param {string} origin @param {{ isPublicReview?: boolean, verifyPageToken?: any, verifyAgentToken?: any, verifyControlToken?: any, readJsonBody?: any }} [options] */
  async function handleRoute(request, subpath, origin, {
    isPublicReview = false,
    verifyPageToken = null,
    verifyAgentToken = null,
    verifyControlToken = null,
    readJsonBody,
  } = {}) {
    if (isPublicReview) {
      return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止访问拍板接口' } };
    }

    if (subpath === '/api/ask-user') {
      if (request.method === 'GET') {
        return { status: 200, body: { ok: true, pending: listPending() } };
      }
      if (request.method === 'POST') {
        // 仅允许本地回环受信任 Agent/服务端发起拍板（拒绝跨站浏览器与无凭证调用）
        const fetchSite = request.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          return { status: 403, body: { code: 'CROSS_SITE_FORBIDDEN', message: '禁止跨站发起拍板请求' } };
        }
        if (request.headers.origin !== undefined && request.headers.origin !== origin) {
          return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
        }
        if (typeof verifyAgentToken === 'function' || typeof verifyControlToken === 'function') {
          const agentToken = request.headers['x-miyoo-agent-token'];
          const controlToken = request.headers['x-miyoo-control-token'];
          const agentOk = typeof verifyAgentToken === 'function' && Boolean(verifyAgentToken(agentToken));
          const controlOk = typeof verifyControlToken === 'function' && Boolean(verifyControlToken(controlToken));
          if (!agentOk && !controlOk) {
            return {
              status: 403,
              body: {
                code: 'AUTH_REQUIRED',
                message: '发起拍板请求必须携带有效的 X-Miyoo-Agent-Token 或 X-Miyoo-Control-Token',
              },
            };
          }
        }
        const body = await readJsonBody(request, 32 * 1024);
        const result = await ask(body ?? {});
        const status = result.status === 'invalid' ? 422 : (result.status === 'overloaded' ? 429 : 200);
        return { status, body: result };
      }
      return { status: 405, headers: { Allow: 'GET, POST' }, body: { message: '请求方法不受支持' } };
    }

    const answerMatch = /^\/api\/ask-user\/([^/]+)\/answer$/.exec(subpath);
    if (answerMatch) {
      if (request.method !== 'POST') {
        return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
      }
      try {
        assertBrowserWriteAuthorized(request, origin, /** @type {any} */ ({
          forbidAgentHeader: true,
          verifyPageToken,
          requirePageToken: true,
        }));
      } catch (error) {
        const err = /** @type {{ status?: number, code?: string, message?: string }} */ (error);
        return { status: err.status ?? 403, body: { code: err.code ?? 'FORBIDDEN', message: err.message } };
      }
      const body = await readJsonBody(request, 16 * 1024);
      const res = answer(answerMatch[1], body ?? {});
      if (!res.ok) return { status: res.statusCode, body: { code: res.code, message: res.message } };
      return { status: 200, body: res.result };
    }

    return null;
  }

  return { ask, answer, listPending, close, handleRoute };
}

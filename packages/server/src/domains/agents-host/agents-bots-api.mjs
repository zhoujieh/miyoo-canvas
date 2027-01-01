// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  getBotSelection,
  normalizeGroupKey,
  readAgentSessions,
  setBotSelection,
} from './agent-sessions.mjs';
import { assertBrowserWriteAuthorized } from '../changes/changes.mjs';
import { normalizeBotDescriptor, validateBotSelection } from './host-bots.mjs';
import { resolveHostAdapter } from './host-wakeup.mjs';
import { isSameOriginUrl as isValidSameOriginReferer } from '../security-public/security-gateway.mjs';

const MAX_BOT_BODY_BYTES = 16 * 1024;
const BOT_QUERY_HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BOT_QUERY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

async function readJsonBody(/** @type {any} */ request) {
  const ct = request.headers['content-type'] ?? '';
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(ct)) {
    throw Object.assign(new Error('请求体必须是 application/json'), { status: 415, code: 'CONTENT_TYPE_UNSUPPORTED' });
  }
  if (Number(request.headers['content-length']) > MAX_BOT_BODY_BYTES) {
    throw Object.assign(new Error('请求体超过 16 KiB'), { status: 413, code: 'BODY_TOO_LARGE' });
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BOT_BODY_BYTES) {
      throw Object.assign(new Error('请求体超过 16 KiB'), { status: 413, code: 'BODY_TOO_LARGE' });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw Object.assign(new Error('请求体不是有效的 UTF-8 JSON'), { status: 422, code: 'INVALID_JSON' });
  }
}

function assertReadOrigin(/** @type {any} */ request, /** @type {string} */ origin) {
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { status: 403, body: { code: 'CROSS_SITE_FORBIDDEN', message: '禁止跨站读取总管信息' } };
  }
  if (!isValidSameOriginReferer(request.headers.referer, origin)) {
    return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Referer 来源不匹配' } };
  }
  return null;
}

function formatSceneBotsMap(/** @type {any} */ sceneBots) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!sceneBots || typeof sceneBots !== 'object') return out;
  for (const [key, val] of Object.entries(sceneBots)) {
    const valid = validateBotSelection(val);
    if (valid) out[key] = valid;
  }
  return out;
}

/**
 * 宿主平台无关的常驻总管（Bot）中立 API 路由处理器：
 * - `GET  /api/agents/bots`        列出当前宿主可用总管与已记忆选择
 * - `GET  /api/agents/bots/avatar` 按校验后的 host+id 安全读取总管头像
 * - `POST /api/agents/bots/select` 持久化项目/场景总管选择（受 Origin/CSRF/PageToken 保护）
 */
/** @param {any} request @param {string} subpath @param {string} origin @param {Record<string, any>} [opts] */
export async function handleAgentsBotsRoute(request, subpath, origin, {
  projectDir,
  profileDir,
  projectId,
  hostAdapter,
  isPublicReview = false,
  verifyPageToken = null,
  requirePageToken = true,
  broadcastAgents = null,
  getAgentsSnapshot = null,
} = {}) {
  if (
    subpath !== '/api/agents/bots'
    && subpath !== '/api/agents/bots/select'
    && subpath !== '/api/agents/bots/avatar'
  ) {
    return null;
  }

  if (isPublicReview) {
    return { status: 403, body: { code: 'PUBLIC_REVIEW_FORBIDDEN', message: '公网评审模式禁止访问总管接口' } };
  }

  const adapter = /** @type {any} */ (resolveHostAdapter(hostAdapter));
  const url = new URL(request.url ?? subpath, origin);

  if (subpath === '/api/agents/bots/avatar') {
    if (request.method !== 'GET') {
      return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
    }
    const readErr = assertReadOrigin(request, origin);
    if (readErr) return readErr;
    const host = (url.searchParams.get('host') ?? '').trim().toLowerCase();
    const id = (url.searchParams.get('id') ?? '').trim();
    if (!BOT_QUERY_HOST_RE.test(host) || !BOT_QUERY_ID_RE.test(id)) {
      return { status: 400, body: { code: 'INVALID_AVATAR_QUERY', message: '头像参数无效' } };
    }
    if (typeof adapter.getBotAvatar !== 'function') {
      return { status: 404, body: { code: 'AVATAR_NOT_FOUND', message: '当前宿主不支持总管头像' } };
    }
    /** @type {any} */ let res = null;
    await disposeQuietly(async () => { res = await adapter.getBotAvatar({ host, id }); });
    if (!res?.ok || !Buffer.isBuffer(res.buffer) || !res.mimeType) {
      return { status: 404, body: { code: 'AVATAR_NOT_FOUND', message: '未找到总管头像' } };
    }
    return {
      status: 200,
      raw: true,
      headers: {
        'Content-Type': res.mimeType,
        'Content-Length': String(res.buffer.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
      },
      body: res.buffer,
    };
  }

  if (subpath === '/api/agents/bots') {
    if (request.method !== 'GET') {
      return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
    }
    const readErr = assertReadOrigin(request, origin);
    if (readErr) return readErr;
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
    /** @type {any} */ let doc = null;
    if (profileDir) {
      try { doc = await readAgentSessions({ projectDir, profileDir, projectId }); }
      catch { doc = null; }
    }
    const selectedBot = getBotSelection(doc);
    const sceneBots = formatSceneBotsMap(doc?.sceneBots);

    if (!adapter.canListBots) {
      return {
        status: 200,
        body: {
          ok: true,
          supported: false,
          host: adapter.defaultHost,
          bots: [],
          selectedBot,
          sceneBots,
        },
      };
    }

    const listed = await adapter.listBots({ force }).catch(() => ({ ok: false, bots: [], message: '读取总管列表失败' }));
    if (!listed?.ok) {
      return {
        status: 200,
        body: {
          ok: false,
          supported: true,
          host: adapter.defaultHost,
          bots: [],
          selectedBot,
          sceneBots,
          reason: listed?.reason ?? 'bot_list_failed',
          message: listed?.message ?? '无法读取可用总管列表',
        },
      };
    }

    const bots = (Array.isArray(listed.bots) ? listed.bots : [])
      .map((/** @type {any} */ item) => normalizeBotDescriptor(item, { defaultHost: adapter.defaultHost }))
      .filter(Boolean);
    return {
      status: 200,
      body: {
        ok: true,
        supported: true,
        host: adapter.defaultHost,
        bots,
        selectedBot,
        sceneBots,
      },
    };
  }

  // POST /api/agents/bots/select
  if (request.method !== 'POST') {
    return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
  }
  try {
    assertBrowserWriteAuthorized(request, origin, {
      forbidAgentHeader: true,
      verifyPageToken,
      requirePageToken,
    });
    if (!profileDir) {
      return { status: 422, body: { code: 'PROFILE_DIR_MISSING', message: '缺少本机配置目录，无法保存总管选择' } };
    }
    const body = await readJsonBody(request);
    const sceneId = typeof body?.sceneId === 'string' && body.sceneId.trim() ? body.sceneId.trim() : null;
    const rawGroupId = Object.hasOwn(body ?? {}, 'groupId') ? body.groupId : null;
    const groupId = rawGroupId === null || rawGroupId === '' ? null : normalizeGroupKey(rawGroupId);
    if (rawGroupId !== null && rawGroupId !== '' && !groupId) {
      return { status: 422, body: { code: 'INVALID_GROUP_ID', message: '场景分组 ID 无效' } };
    }
    if (sceneId && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(sceneId)) {
      return { status: 422, body: { code: 'INVALID_SCENE_ID', message: '画板 ID 无效' } };
    }

    const isClear = body?.clear === true || body?.botId === null;
    /** @type {any} */
    let selection = null;
    if (!isClear) {
      const requestedBotId = typeof body?.botId === 'string' ? body.botId.trim() : '';
      const requestedHost = typeof body?.host === 'string' && body.host.trim()
        ? body.host.trim().toLowerCase()
        : adapter.defaultHost;
      if (!requestedBotId) {
        return { status: 422, body: { code: 'INVALID_BOT_ID', message: '请选择有效的总管' } };
      }
      if (!adapter.supportsHost(requestedHost)) {
        return { status: 422, body: { code: 'HOST_UNSUPPORTED', message: `当前宿主不支持：${requestedHost}` } };
      }
      if (adapter.canListBots) {
        /** @type {any} */ let listed = null;
        await disposeQuietly(async () => { listed = await adapter.listBots({ force: false }); });
        const matched = (listed?.bots ?? [])
          .map((/** @type {any} */ item) => normalizeBotDescriptor(item, { defaultHost: adapter.defaultHost }))
          .filter(Boolean)
          .find((/** @type {any} */ item) => item.id === requestedBotId && item.host === requestedHost);
        if (listed?.ok && !matched) {
          return { status: 404, body: { code: 'BOT_NOT_FOUND', message: '未找到指定的总管' } };
        }
        if (matched) {
          selection = validateBotSelection({
            host: matched.host,
            kind: 'bot',
            botId: matched.id,
            targetAddress: matched.targetAddress,
          });
        }
      }
      if (!selection) {
        selection = validateBotSelection({
          host: requestedHost,
          kind: 'bot',
          botId: requestedBotId,
          targetAddress: body?.targetAddress ?? requestedBotId,
        });
      }
      if (!selection) {
        return { status: 422, body: { code: 'INVALID_BOT_SELECTION', message: '总管选择参数无效' } };
      }
    }

    const nextDoc = await setBotSelection({
      projectDir,
      profileDir,
      projectId,
      selection,
      sceneId,
      groupId,
    });
    if (typeof broadcastAgents === 'function' && typeof getAgentsSnapshot === 'function') {
      broadcastAgents(getAgentsSnapshot());
    }
    return {
      status: 200,
      body: {
        ok: true,
        selection,
        selectedBot: getBotSelection(nextDoc),
        sceneBots: formatSceneBotsMap(nextDoc?.sceneBots),
      },
    };
  } catch (error) {
    const err = /** @type {{ status?: number, code?: string, message?: string }} */ (error);
    if (typeof err?.status === 'number' && Number.isInteger(err.status) && typeof err?.code === 'string') {
      return { status: err.status, body: { code: err.code, message: err.message } };
    }
    throw error;
  }
}

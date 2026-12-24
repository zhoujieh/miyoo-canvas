import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createAgentCapabilitiesService } from './agent-capabilities.mjs';
import { expectedOrcaAgentId } from './host-wakeup.mjs';
import { listThreadTurns, readThreadTurn } from './thread-store.mjs';

const defaultCapabilitiesService = createAgentCapabilitiesService();

function isSameOriginUrl(headerValue, origin) {
  if (!headerValue) return true;
  try {
    return new URL(headerValue).origin === origin;
  } catch {
    return false;
  }
}

function assertLocalSameOriginAndPageToken(request, origin, verifyPageToken) {
  const fetchSite = request.headers?.['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { status: 403, body: { code: 'CROSS_SITE_FORBIDDEN', message: '禁止跨站读取对话归档' } };
  }
  if (request.headers?.origin && request.headers.origin !== origin) {
    return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
  }
  if (!isSameOriginUrl(request.headers?.referer, origin)) {
    return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Referer 来源不匹配' } };
  }
  const pageToken = request.headers?.['x-miyoo-page-token'];
  if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
    return { status: 403, body: { code: 'PAGE_TOKEN_INVALID', message: '可信画布页面令牌缺失或无效' } };
  }
  return null;
}

function resolveMappedSessionIdsForAgent(rt, agentId) {
  if (!agentId) return [];
  const doc = rt?.events?.sessionsBridge?.getSessionDoc?.() ?? null;
  const out = new Set();
  for (const [sid, entry] of Object.entries(doc?.sessions ?? {})) {
    if (!entry) continue;
    if (entry.agentId === agentId || expectedOrcaAgentId(sid) === agentId) {
      out.add(sid);
    }
  }
  const live = rt?.events?.agents?.getRoutingCandidate?.(agentId) ?? null;
  if (live?.sessionId) out.add(live.sessionId);
  return [...out];
}

export async function readJsonBodyLimited(request, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function readOptionalJsonFile(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export async function buildProjectsListPayload({ syncRegistry, getVisibleMetas, runtimes }) {
  await syncRegistry();
  const visibleMetas = await getVisibleMetas();
  const list = [];
  for (const meta of visibleMetas) {
    const rt = runtimes.get(meta.slug);
    let boardCount = 0;
    if (rt) {
      const data = await rt.load().catch(() => null);
      boardCount = data?.canvas?.scenes?.length ?? 0;
    } else {
      const canvasJson = await readOptionalJsonFile(path.join(meta.projectDir, 'canvas', 'canvas.json'));
      boardCount = Array.isArray(canvasJson?.scenes) ? canvasJson.scenes.length : 0;
    }
    list.push({
      slug: meta.slug,
      projectId: meta.projectId,
      projectDir: meta.projectDir,
      profileDir: meta.profileDir,
      title: meta.title,
      lastUsedAt: meta.lastUsedAt,
      loaded: Boolean(rt),
      boardCount,
      url: `/${meta.slug}/`,
    });
  }
  return list;
}

/**
 * 分发 v0.14.0 新增本地协作接口（`/api/ask-user`、`/api/threads`、`/api/agent-capabilities`），
 * 保持 `server.mjs` 体积精简且所有高敏感只读/交互接口严格遵守本地同源与公网 403 边界。
 */
export async function handleV14ProjectRoute(request, subpath, {
  origin,
  meta,
  rt,
  profileDir,
  isPublicReview,
  readJsonBody,
  verifyControlToken = null,
  capabilitiesResolver = null,
}) {
  if (subpath === '/api/ask-user' || /^\/api\/ask-user\/[^/]+\/answer$/.test(subpath)) {
    return rt.events.askUser.handleRoute(request, subpath, origin, {
      isPublicReview,
      verifyPageToken: rt.verifyPageToken,
      verifyAgentToken: token => Boolean(typeof token === 'string' && token && rt.events.agents.getByLeaseToken(token)),
      verifyControlToken,
      readJsonBody,
    });
  }

  if (subpath === '/api/threads') {
    if (isPublicReview) {
      return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止读取本地对话归档' } };
    }
    if (request.method !== 'GET') {
      return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
    }
    const authError = assertLocalSameOriginAndPageToken(request, origin, rt?.verifyPageToken);
    if (authError) return authError;
    const parsed = new URL(request.url, origin);
    const agentId = parsed.searchParams.get('agentId')?.trim() || null;
    const mappedSessionIds = agentId ? resolveMappedSessionIdsForAgent(rt, agentId) : [];
    const turnId = parsed.searchParams.get('turnId');
    if (turnId) {
      const turn = await readThreadTurn({ projectDir: meta.projectDir, profileDir, turnId });
      if (!turn) return { status: 404, body: { code: 'TURN_NOT_FOUND', message: '未找到对应轮次归档' } };
      if (agentId && turn.agentId !== agentId && !(turn.sessionId && mappedSessionIds.includes(turn.sessionId))) {
        return { status: 404, body: { code: 'TURN_NOT_FOUND', message: '未找到对应轮次归档' } };
      }
      return { status: 200, body: { ok: true, turn } };
    }
    const turns = await listThreadTurns({
      projectDir: meta.projectDir,
      profileDir,
      sessionId: parsed.searchParams.get('sessionId'),
      agentId,
      sessionIds: mappedSessionIds,
      anchorId: parsed.searchParams.get('anchorId'),
      itemId: parsed.searchParams.get('itemId'),
      limit: Number(parsed.searchParams.get('limit')) || 50,
    });
    return { status: 200, body: { ok: true, turns } };
  }

  if (subpath === '/api/agent-capabilities') {
    const resolver = typeof capabilitiesResolver === 'function'
      ? capabilitiesResolver
      : (req, ctx) => defaultCapabilitiesService.handleRequest(req, ctx);
    return resolver(request, {
      origin,
      meta,
      rt,
      isPublicReview,
    });
  }

  return null;
}

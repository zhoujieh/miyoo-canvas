// @ts-check
import { readFile } from 'node:fs/promises';
import { createAgentCapabilitiesService } from '../collab/agent-capabilities.mjs';
import { sharedFallbackBoardCountCache } from '../collab/board-count-cache.mjs';
import { expectedOrcaAgentId } from '../agents-host/host-wakeup.mjs';
import { handlePostPaneThread, isAllowedPaneThreadKey, reconcileStalePaneTurns } from '../collab/pane-chat-api.mjs';
import { profileDirFor } from './project-location.mjs';
import { normalizeProjectStage } from './project-stage.mjs';
import {
  TRUST_DOMAINS,
  enforceZeroTrustRoute,
  redactOutboundPayload,
} from '../security-public/security-gateway.mjs';
import { listThreadTurns, readThreadTurn } from '../storage/thread-store.mjs';

const INLINE_CAPABILITIES_SYM = Symbol.for('miyoo.collab.inlineCapabilitiesService');

export function clearBoardCountCache() {
  sharedFallbackBoardCountCache.clear();
}

/** @param {any} rt */
function resolveFallbackCapabilitiesService(rt) {
  if (rt && typeof rt === 'object') {
    if (!rt[INLINE_CAPABILITIES_SYM]) {
      Object.defineProperty(rt, INLINE_CAPABILITIES_SYM, {
        value: createAgentCapabilitiesService(),
        enumerable: false,
        configurable: true,
      });
    }
    return rt[INLINE_CAPABILITIES_SYM];
  }
  return createAgentCapabilitiesService();
}

/**
 * @param {any} rt
 * @param {string | null | undefined} agentId
 * @returns {string[]}
 */
function resolveMappedSessionIdsForAgent(rt, agentId) {
  if (!agentId) return [];
  const doc = rt?.events?.sessionsBridge?.getSessionDoc?.() ?? null;
  /** @type {Set<string>} */
  const out = new Set();
  for (const [sid, entry] of Object.entries(doc?.sessions ?? {})) {
    if (!entry) continue;
    if (/** @type {any} */ (entry).agentId === agentId || expectedOrcaAgentId(sid) === agentId) {
      out.add(sid);
    }
  }
  const live = rt?.events?.agents?.getRoutingCandidate?.(agentId) ?? null;
  if (live?.sessionId) out.add(live.sessionId);
  return [...out];
}

/**
 * @param {any} request
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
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

/**
 * @param {string} filePath
 * @returns {Promise<any>}
 */
export async function readOptionalJsonFile(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   syncRegistry: () => Promise<any>,
 *   getVisibleMetas: () => Promise<any[]>,
 *   runtimes: Map<string, any>,
 *   isPublicReview?: boolean,
 *   readJsonFile?: (filePath: string) => Promise<any>,
 *   boardCountCache?: { readBoardCount: (projectDir: string, readJsonFile: (filePath: string) => Promise<any>) => Promise<number> } | null,
 * }} params
 */
export async function buildProjectsListPayload({
  syncRegistry,
  getVisibleMetas,
  runtimes,
  isPublicReview = false,
  readJsonFile = readOptionalJsonFile,
  boardCountCache = null,
}) {
  const activeCache = boardCountCache ?? sharedFallbackBoardCountCache;
  await syncRegistry();
  const visibleMetas = await getVisibleMetas();
  const list = [];
  for (const meta of visibleMetas) {
    const rt = runtimes.get(meta.slug);
    const boardCount = await activeCache.readBoardCount(meta.projectDir, readJsonFile);
    const item = {
      slug: meta.slug,
      projectId: meta.projectId,
      ...(isPublicReview ? {} : { projectDir: meta.projectDir, profileDir: meta.profileDir }),
      title: typeof meta.title === 'string' ? redactOutboundPayload(meta.title) : meta.title,
      iteration: typeof meta.iteration === 'string' && meta.iteration.trim() ? redactOutboundPayload(meta.iteration.trim()) : null,
      lastUsedAt: meta.lastUsedAt,
      stage: normalizeProjectStage(meta.stage),
      stageOrder: typeof meta.stageOrder === 'number' && Number.isFinite(meta.stageOrder) ? meta.stageOrder : null,
      loaded: Boolean(rt),
      boardCount,
      url: `/${meta.slug}/`,
    };
    list.push(item);
  }
  return list;
}

/**
 * @param {{ request: any, origin: string, meta: any, rt: any, profileDir: any, hostAdapter: any }} ctx
 */
async function handleGetThreads({ request, origin, meta, rt, profileDir, hostAdapter }) {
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
  const sceneGroupId = parsed.searchParams.get('sceneGroupId')?.trim() || null;
  const anchorId = parsed.searchParams.get('anchorId')?.trim() || sceneGroupId || null;
  const turns = await listThreadTurns({
    projectDir: meta.projectDir,
    profileDir,
    sessionId: parsed.searchParams.get('sessionId'),
    agentId,
    sessionIds: mappedSessionIds,
    anchorId,
    itemId: parsed.searchParams.get('itemId'),
    limit: Number(parsed.searchParams.get('limit')) || 50,
  });
  let resolvedTurns = turns;
  if (isAllowedPaneThreadKey(anchorId) && Array.isArray(turns) && turns.some(t => t?.status === 'running')) {
    try {
      resolvedTurns = await reconcileStalePaneTurns({ turns, meta, profileDir, hostAdapter });
    } catch {
      resolvedTurns = turns;
    }
  }
  return { status: 200, body: { ok: true, turns: resolvedTurns } };
}

/**
 * 分发本地协作接口（`/api/ask-user`、`/api/threads`、`/api/agent-capabilities`）
 * @param {any} request
 * @param {string} subpath
 * @param {{ origin: string, meta: any, rt: any, profileDir?: string | null, miyooHomeDir?: string, isPublicReview?: boolean, readJsonBody: any, verifyControlToken?: any, capabilitiesResolver?: any, hostAdapter?: any, directManager?: any }} options
 */
export async function handleV14ProjectRoute(request, subpath, {
  origin,
  meta,
  rt,
  profileDir,
  miyooHomeDir = undefined,
  isPublicReview,
  readJsonBody,
  verifyControlToken = null,
  capabilitiesResolver = null,
  hostAdapter = null,
  directManager = null,
}) {
  /** @param {unknown} token */
  const verifyAgentToken = token => Boolean(typeof token === 'string' && token && rt?.events?.agents?.getByLeaseToken?.(token));
  const effectiveProfileDir = profileDir
    || (!isPublicReview && meta?.projectId ? profileDirFor(meta.projectId, miyooHomeDir) : null);
  const knownDirs = [meta?.projectDir, effectiveProfileDir].filter(Boolean);

  if (subpath === '/api/ask-user' || /^\/api\/ask-user\/[^/]+\/answer$/.test(subpath)) {
    return enforceZeroTrustRoute(
      request,
      {
        allowedDomains: [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT],
        methods: subpath === '/api/ask-user' ? ['GET', 'POST'] : ['POST'],
        requirePageToken: false,
        publicForbiddenMessage: '公网评审模式禁止访问拍板接口',
        crossSiteMessage: '禁止跨站访问拍板接口',
        redactOutbound: true,
      },
      {
        origin,
        isPublicReview,
        verifyPageToken: null,
        verifyAgentToken,
        verifyControlToken,
        knownDirs,
      },
      () => rt.events.askUser.handleRoute(request, subpath, origin, {
        isPublicReview,
        verifyPageToken: rt?.verifyPageToken,
        verifyAgentToken,
        verifyControlToken,
        readJsonBody,
      }),
    );
  }

  if (subpath === '/api/threads') {
    return enforceZeroTrustRoute(
      request,
      {
        allowedDomains: [TRUST_DOMAINS.LOCAL_OWNER],
        methods: ['GET', 'POST'],
        requirePageToken: true,
        publicForbiddenMessage: '公网评审模式禁止访问本地对话通道',
        crossSiteMessage: '禁止跨站访问对话通道',
        redactOutbound: true,
        omitOutboundKeys: ['sessionId', 'cursorBefore', 'cursorAfter'],
      },
      {
        origin,
        isPublicReview,
        verifyPageToken: rt?.verifyPageToken,
        knownDirs,
      },
      async () => {
        if (request.method === 'POST') {
          return handlePostPaneThread({
            request,
            meta,
            rt,
            profileDir: effectiveProfileDir,
            miyooHomeDir,
            readJsonBody,
            hostAdapter,
            directManager,
          });
        }
        return handleGetThreads({ request, origin, meta, rt, profileDir: effectiveProfileDir, hostAdapter });
      },
    );
  }

  if (subpath === '/api/agent-capabilities') {
    return enforceZeroTrustRoute(
      request,
      {
        allowedDomains: [TRUST_DOMAINS.LOCAL_OWNER],
        methods: ['GET'],
        requirePageToken: true,
        publicForbiddenMessage: '公网评审模式禁止访问本地能力发现接口',
        crossSiteMessage: '禁止跨站读取本地能力清单',
        redactOutbound: true,
        scrubPathsAlways: true,
      },
      {
        origin,
        isPublicReview,
        verifyPageToken: rt?.verifyPageToken,
        knownDirs,
      },
      () => {
        const resolver = typeof capabilitiesResolver === 'function'
          ? capabilitiesResolver
          : /** @param {any} req @param {any} ctx */ (req, ctx) => resolveFallbackCapabilitiesService(rt).handleRequest(req, ctx);
        return resolver(request, { origin, meta, rt, isPublicReview });
      },
    );
  }

  return null;
}

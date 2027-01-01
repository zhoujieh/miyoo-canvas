// @ts-check
import { stripPublicAnchorFields } from '@miyoo/schema/element-anchor';
import { isPlainObject } from '@miyoo/schema/runtime-primitives';
import { hitTestUiNodeTree, normalizeUiNodeTree } from '@miyoo/schema/ui-node-tree';
import {
  handleNativeLiveRoute,
  handleSimulatorControlAction,
  handleSimulatorStatusQuery,
  resolveActiveSimulatorCache,
  surfaceBad as bad,
} from '../surfaces/surfaces-simulators-live.mjs';
import { analyzeMiniAppCapsuleCollisions, buildMiniAppSandboxEnv } from '../surfaces/miniapp-sandbox.mjs';
import { loadProjectMocks } from '../surfaces/mock-engine.mjs';
import { createMockGateway } from '../surfaces/mock-gateway.mjs';
import { createNativeSurfaceRegistry } from '../surfaces/native-surfaces.mjs';
import { TRUST_DOMAINS, enforceZeroTrustRoute } from '../security-public/security-gateway.mjs';
import { readJsonBodyLimited } from './v14-routes.mjs';

const SURFACE_ROUTES = new Set([
  '/api/native-surfaces',
  '/api/native-live',
  '/api/native-simulators/status',
  '/api/native-simulators/action',
  '/api/miniapp-sandbox',
  '/api/mock-gateway',
]);
const MAX_SURFACE_BODY_BYTES = 1024 * 1024;
const VALID_MOCK_SURFACES = new Set(['web', 'miniapp', 'native-app']);
const READ_DOMAINS = [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT, TRUST_DOMAINS.PUBLIC_REVIEWER];
const WRITE_DOMAINS = [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT];

/** @param {any} body @param {string} trustDomain @param {string[]} knownDirs */
const stripIfPublic = (body, trustDomain, knownDirs) =>
  trustDomain === TRUST_DOMAINS.PUBLIC_REVIEWER ? stripPublicAnchorFields(body, { knownDirs }) : body;

/** @param {any} rt @returns {Promise<any>} */
async function loadRuntimeSafe(rt) {
  if (typeof rt?.load !== 'function') return null;
  try {
    return await rt.load();
  } catch {
    return null;
  }
}

/** @param {URLSearchParams} searchParams */
function parseQueryCoords(searchParams) {
  const rawX = searchParams.get('x');
  const rawY = searchParams.get('y');
  if (rawX === null && rawY === null) return { hasCoords: false };
  if (rawX === null || rawY === null || !rawX.trim() || !rawY.trim()) {
    return { error: '坐标查询必须同时提供数值参数 x 与 y' };
  }
  const x = Number(rawX);
  const y = Number(rawY);
  return Number.isFinite(x) && Number.isFinite(y)
    ? { hasCoords: true, x, y }
    : { error: '参数 x 与 y 必须为有限数值' };
}

/** @param {any} data @param {string} boardId */
function findBoardContext(data, boardId) {
  const scenes = data?.view?.scenes ?? data?.canvas?.scenes ?? [];
  const board = Array.isArray(scenes) ? (scenes.find(item => item?.id === boardId) ?? null) : null;
  if (!board) return { board: null, service: null, device: undefined };
  const serviceId = typeof board?.source?.service === 'string' ? board.source.service : null;
  const service = serviceId && data?.routing?.services instanceof Map ? (data.routing.services.get(serviceId) ?? null) : null;
  const device = typeof board.device === 'string' ? data?.devices?.[board.device] : undefined;
  return { board, service, device };
}

/** @param {string} boardId @param {any} tree */
function buildInlineTreeMeta(boardId, tree) {
  return {
    boardId,
    nodeCount: Array.isArray(tree?.nodes) ? tree.nodes.length : 0,
    unit: tree?.unit ?? null,
    platform: tree?.platform ?? null,
    updatedAt: null,
    version: null,
  };
}

/** @param {any} result */
function serializeGatewayResult({ payload, ...rest }) {
  if (!Buffer.isBuffer(payload)) return rest;
  const text = payload.toString('utf8');
  let body = text;
  if (/json/i.test(String(rest.headers?.['content-type'] ?? ''))) {
    try { body = JSON.parse(text); } catch { /* 保留原始文本 */ }
  }
  return { ...rest, body, payloadBytes: payload.length };
}

/** @param {any} request @param {{ verifyControlToken: any, verifyAgentToken: any }} tokens */
function rejectExplicitInvalidTokens(request, { verifyControlToken, verifyAgentToken }) {
  const headers = request?.headers ?? {};
  for (const [header, code, msg, fn] of [
    ['x-miyoo-control-token', 'CONTROL_TOKEN_INVALID', '控制令牌无效', verifyControlToken],
    ['x-miyoo-agent-token', 'AGENT_TOKEN_INVALID', 'Agent 租约令牌缺失或无效', verifyAgentToken],
  ]) {
    if (headers[header] === undefined) continue;
    const tok = headers[header];
    if (typeof tok !== 'string' || !tok || typeof fn !== 'function' || !fn(tok)) return bad(403, code, msg);
  }
  return null;
}

/** @param {any} request @param {any} readJsonBody */
async function parseJsonObject(request, readJsonBody) {
  let body;
  try {
    body = await readJsonBody(request, MAX_SURFACE_BODY_BYTES);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return { error: bad(e?.status === 413 ? 413 : 400, e?.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_BODY', e?.message || '请求体解析失败') };
  }
  return isPlainObject(body) ? { body } : { error: bad(400, 'INVALID_BODY', '请求体必须为 JSON 对象') };
}

/** @param {any} loaded @param {string | undefined} descDir */
async function resolveProjectMocksMap(loaded, descDir) {
  if (loaded?.routing?.mocks instanceof Map) {
    return { mocks: loaded.routing.mocks, etag: loaded?.etags?.mocks ?? null };
  }
  if (!descDir) return { mocks: new Map(), etag: null };
  const disk = await loadProjectMocks(descDir).catch(() => ({ mocks: new Map(), etag: null }));
  return { mocks: disk.mocks instanceof Map ? disk.mocks : new Map(), etag: disk.etag ?? null };
}

/** @param {any} request @param {{ origin: string, rt: any, nativeSurfaces: any, trustDomain: string, knownDirs: string[] }} opts */
async function handleGetNativeSurfaces(request, { origin, rt, nativeSurfaces, trustDomain, knownDirs }) {
  const parsed = new URL(request.url, origin);
  const boardId = parsed.searchParams.get('boardId')?.trim() || '';
  if (!boardId) return bad(400, 'MISSING_BOARD_ID', '缺少必填参数 boardId');
  const coords = parseQueryCoords(parsed.searchParams);
  if (coords.error) return bad(400, 'INVALID_COORDS', coords.error);

  const loaded = await loadRuntimeSafe(rt);
  const { board, service, device } = findBoardContext(loaded, boardId);
  const cachedTree = nativeSurfaces.getUiTree(boardId);
  const rawInline = !cachedTree && isPlainObject(board?.source?.uiTree) ? board.source.uiTree : null;
  if (!board && !cachedTree) return bad(404, 'BOARD_NOT_FOUND', `未找到画板: ${boardId}`);

  const surface = board ? nativeSurfaces.describeBoard(board, { service, device }) : null;
  const inlineTree = rawInline
    ? normalizeUiNodeTree(rawInline, {
        surfaceKind: surface?.surfaceKind, platform: surface?.platform, unit: surface?.unit, viewport: surface?.viewport,
      })
    : null;
  const effectiveTree = cachedTree ?? inlineTree;
  const uiTreeMeta = cachedTree ? nativeSurfaces.getMeta(boardId) : (inlineTree ? buildInlineTreeMeta(boardId, inlineTree) : null);

  let hitTest;
  if (coords.hasCoords) {
    const unit = parsed.searchParams.get('unit')?.trim() || undefined;
    const opts = unit || surface?.viewport ? { ...(unit ? { unit } : {}), ...(surface?.viewport ? { viewport: surface.viewport } : {}) } : undefined;
    const rawHit = cachedTree
      ? nativeSurfaces.hitTest(boardId, coords.x, coords.y, opts)
      : (inlineTree ? hitTestUiNodeTree(inlineTree, coords.x ?? 0, coords.y ?? 0, opts) : null);
    hitTest = rawHit ? structuredClone(rawHit) : null;
  }
  const payload = {
    ok: true, boardId, surface,
    treeSource: cachedTree ? 'cache' : (inlineTree ? 'canvas' : 'none'),
    uiTreeMeta,
    ...(effectiveTree ? { uiTree: effectiveTree } : {}),
    ...(coords.hasCoords ? { hitTest } : {}),
  };
  return { status: 200, body: stripIfPublic(payload, trustDomain, knownDirs) };
}

/** @param {any} request @param {{ rt: any, nativeSurfaces: any, readJsonBody: any }} opts */
async function handlePostNativeSurfaces(request, { rt, nativeSurfaces, readJsonBody }) {
  const { body, error } = await parseJsonObject(request, readJsonBody);
  if (error) return error;
  const boardId = typeof body.boardId === 'string' ? body.boardId.trim() : '';
  if (!boardId) return bad(400, 'INVALID_BOARD_ID', 'boardId 必须为非空字符串');
  if (!isPlainObject(body.uiTree)) return bad(400, 'INVALID_UI_TREE', 'uiTree 必须为 JSON 对象');
  if (body.version !== undefined && body.version !== null && typeof body.version !== 'string' && typeof body.version !== 'number') {
    return bad(400, 'INVALID_VERSION', 'version 必须为字符串或数值');
  }

  const loaded = await loadRuntimeSafe(rt);
  const { board, service, device } = findBoardContext(loaded, boardId);
  const surface = board ? nativeSurfaces.describeBoard(board, { service, device }) : null;
  let entry;
  try {
    entry = nativeSurfaces.setUiTree(boardId, body.uiTree, {
      validate: true, version: body.version,
      ...(surface ? {
        surfaceKind: body.uiTree.surfaceKind ?? surface.surfaceKind,
        platform: body.uiTree.platform ?? surface.platform,
        unit: body.uiTree.unit ?? surface.unit,
        viewport: body.uiTree.viewport ?? surface.viewport,
      } : {}),
    });
  } catch (err) {
    const e = /** @type {any} */ (err);
    if (e?.code === 'UI_TREE_INVALID') return bad(422, 'UI_TREE_INVALID', e.message, { errors: e.errors ?? [] });
    return bad(400, 'INVALID_UI_TREE', e?.message || 'UiNodeTree 写入失败');
  }
  rt?.events?.notifyChangesUpdated?.({ doc: 'native-surfaces', patch: { boardId, version: entry.version } });
  return { status: 200, body: { ok: true, boardId, uiTreeMeta: nativeSurfaces.getMeta(boardId), stats: nativeSurfaces.stats() } };
}

/** @param {Record<string, any>} ctx */
async function handleMockGatewayEval(ctx) {
  const { request, readJsonBody, rt, mockGateway } = ctx;
  const { body, error } = await parseJsonObject(request, readJsonBody);
  if (error) return error;
  const surface = body.surface === undefined ? 'web' : body.surface;
  if (typeof surface !== 'string' || !VALID_MOCK_SURFACES.has(surface)) return bad(400, 'INVALID_SURFACE', 'surface 必须是 web、miniapp 或 native-app');
  const method = body.method === undefined ? 'GET' : body.method;
  const url = body.url === undefined ? '/' : body.url;
  if (typeof method !== 'string' || !method.trim()) return bad(400, 'INVALID_METHOD', 'method 必须为非空字符串');
  if (typeof url !== 'string' || !url.trim()) return bad(400, 'INVALID_URL', 'url 必须为非空字符串');

  const boardId = typeof body.boardId === 'string' && body.boardId.trim() ? body.boardId.trim() : null;
  const loaded = await loadRuntimeSafe(rt);
  const { mocks: mocksMap, etag } = await resolveProjectMocksMap(loaded, rt?.descDir);
  const { board } = boardId ? findBoardContext(loaded, boardId) : { board: null };
  const mockId = typeof body.mockId === 'string' && body.mockId.trim()
    ? body.mockId.trim()
    : (typeof board?.data?.mock === 'string' && board.data.mock.trim() ? board.data.mock.trim() : null);

  const gateway = mockGateway ?? createMockGateway(/** @type {any} */ ({
    resolveProfile: (/** @param {{ mockId?: string }} arg */ ({ mockId: id }) => (id ? (mocksMap.get(id) ?? null) : null)),
  }));
  gateway.syncEtag(etag);
  const mockProfile = mockId ? (mocksMap.get(mockId) ?? null) : null;
  const evaluated = await gateway.evaluatePreUpstream(
    { method: method.trim().toUpperCase(), url: url.trim() },
    { surface, boardId, mockId, mockProfile, skipDelay: true },
  );
  return { status: 200, body: { ok: true, ...serializeGatewayResult(evaluated) } };
}

/**
 * 分发多端运行时路由（`/api/native-surfaces`、`/api/native-live`、`/api/native-simulators/*`、`/api/miniapp-sandbox`、`/api/mock-gateway`）
 * @param {any} request
 * @param {string} subpath
 * @param {Record<string, any>} [ctx]
 */
export async function handleSurfaceProjectRoutes(request, subpath, ctx = {}) {
  if (!SURFACE_ROUTES.has(subpath)) return null;
  const {
    origin, meta, rt, profileDir = null, isPublicReview = false,
    readJsonBody = readJsonBodyLimited,
    verifyControlToken = null,
    verifyAgentToken = (/** @type {unknown} */ token) => Boolean(typeof token === 'string' && token && rt?.events?.agents?.getByLeaseToken?.(token)),
    nativeSurfaces = createNativeSurfaceRegistry(),
    nativeLive = null,
    mockGateway = null,
    simulatorStatusCache = null,
    execFileImpl,
    hostPlatform = process.platform,
    now = () => Date.now(),
  } = ctx;

  const knownDirs = [meta?.projectDir, rt?.descDir, profileDir].filter(Boolean);
  if (!isPublicReview) {
    const err = rejectExplicitInvalidTokens(request, { verifyControlToken, verifyAgentToken });
    if (err) return err;
  }
  const gatewayCtx = { origin, isPublicReview, verifyPageToken: rt?.verifyPageToken ?? null, verifyAgentToken, verifyControlToken, knownDirs };
  const basePolicy = { requirePageToken: true, redactOutbound: true, scrubPathsInPublic: true };
  const simCache = resolveActiveSimulatorCache(simulatorStatusCache, nativeLive, rt);

  if (subpath === '/api/native-surfaces') {
    const isRead = request.method === 'GET';
    return enforceZeroTrustRoute(
      request,
      { ...basePolicy, allowedDomains: isRead ? READ_DOMAINS : WRITE_DOMAINS, methods: ['GET', 'POST'], publicForbiddenMessage: '公网评审模式禁止写入原生控件树缓存', crossSiteMessage: '禁止跨站访问多端运行时接口' },
      gatewayCtx,
      ({ trustDomain }) => (isRead
        ? handleGetNativeSurfaces(request, { origin, rt, nativeSurfaces, trustDomain, knownDirs })
        : handlePostNativeSurfaces(request, { rt, nativeSurfaces, readJsonBody })),
    );
  }
  if (subpath === '/api/native-simulators/status') {
    return enforceZeroTrustRoute(
      request,
      { ...basePolicy, allowedDomains: WRITE_DOMAINS, methods: ['GET'], publicForbiddenMessage: '公网评审模式禁止查询本机模拟器状态', crossSiteMessage: '禁止跨站查询本机模拟器状态' },
      gatewayCtx,
      () => handleSimulatorStatusQuery({ request, origin, nativeLive, simCache, execFileImpl, hostPlatform, now }),
    );
  }
  if (subpath === '/api/native-simulators/action') {
    return enforceZeroTrustRoute(
      request,
      { ...basePolicy, allowedDomains: WRITE_DOMAINS, methods: ['POST'], publicForbiddenMessage: '公网评审模式禁止操作本机模拟器', crossSiteMessage: '禁止跨站操作本机模拟器' },
      gatewayCtx,
      () => handleSimulatorControlAction({ request, parseJsonObject, readJsonBody, nativeLive, simCache, execFileImpl, hostPlatform }),
    );
  }
  if (subpath === '/api/native-live') {
    return enforceZeroTrustRoute(
      request,
      { ...basePolicy, allowedDomains: WRITE_DOMAINS, methods: ['GET', 'POST'], redactOutbound: false, publicForbiddenMessage: '公网评审模式禁止访问实时原生模拟器', crossSiteMessage: '禁止跨站访问实时原生模拟器接口' },
      gatewayCtx,
      () => handleNativeLiveRoute({ request, origin, rt, nativeLive, nativeSurfaces, parseJsonObject, readJsonBody, loadRuntimeSafe, findBoardContext }),
    );
  }
  if (subpath === '/api/miniapp-sandbox') {
    return enforceZeroTrustRoute(
      request,
      { ...basePolicy, allowedDomains: READ_DOMAINS, methods: ['GET'], publicForbiddenMessage: '公网评审模式禁止访问小程序沙箱接口', crossSiteMessage: '禁止跨站访问小程序沙箱接口' },
      gatewayCtx,
      async ({ trustDomain }) => {
        const boardId = new URL(request.url, origin).searchParams.get('boardId')?.trim() || '';
        if (!boardId) return bad(400, 'MISSING_BOARD_ID', '缺少必填参数 boardId');
        const loaded = await loadRuntimeSafe(rt);
        const { board, service, device } = findBoardContext(loaded, boardId);
        if (!board) return bad(404, 'BOARD_NOT_FOUND', `未找到画板: ${boardId}`);
        const sandbox = buildMiniAppSandboxEnv(board, { service, device });
        const cachedTree = nativeSurfaces.getUiTree(boardId);
        const inlineTree = !cachedTree && isPlainObject(board?.source?.uiTree)
          ? normalizeUiNodeTree(board.source.uiTree, { surfaceKind: 'miniapp', unit: sandbox.unit.unit, viewport: sandbox.capsule.viewport })
          : null;
        const capsuleCollisions = analyzeMiniAppCapsuleCollisions(board, cachedTree ?? inlineTree, { service, device });
        const payload = { ok: true, boardId, treeSource: cachedTree ? 'cache' : (inlineTree ? 'canvas' : 'none'), sandbox, capsuleCollisions };
        return { status: 200, body: stripIfPublic(payload, trustDomain, knownDirs) };
      },
    );
  }
  return enforceZeroTrustRoute(
    request,
    { ...basePolicy, allowedDomains: WRITE_DOMAINS, methods: ['POST'], redactOutbound: false, publicForbiddenMessage: '公网评审模式禁止访问 Mock 网关接口', crossSiteMessage: '禁止跨站访问 Mock 网关接口' },
    gatewayCtx,
    () => handleMockGatewayEval({ request, readJsonBody, rt, mockGateway }),
  );
}

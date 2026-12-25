import { stripPublicAnchorFields } from '@miyoo/schema/element-anchor';
import { hitTestUiNodeTree, normalizeUiNodeTree } from '@miyoo/schema/ui-node-tree';
import { analyzeMiniAppCapsuleCollisions, buildMiniAppSandboxEnv } from './miniapp-sandbox.mjs';
import { loadProjectMocks } from './mock-engine.mjs';
import { createMockGateway } from './mock-gateway.mjs';
import { createNativeLiveSessionManager } from './native-live-session.mjs';
import { createNativeSurfaceRegistry } from './native-surfaces.mjs';
import { isPlainObject } from './runtime-utils.mjs';
import { TRUST_DOMAINS, enforceZeroTrustRoute } from './security-gateway.mjs';
import { readJsonBodyLimited } from './v14-routes.mjs';

const SURFACE_ROUTES = new Set(['/api/native-surfaces', '/api/native-live', '/api/miniapp-sandbox', '/api/mock-gateway']);
const MAX_SURFACE_BODY_BYTES = 1024 * 1024;
const VALID_MOCK_SURFACES = new Set(['web', 'miniapp', 'native-app']);
const READ_DOMAINS = [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT, TRUST_DOMAINS.PUBLIC_REVIEWER];
const WRITE_DOMAINS = [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT];

const bad = (status, code, message, extra = {}) => ({ status, body: { ok: false, code, message, ...extra } });
const stripIfPublic = (body, trustDomain, knownDirs) =>
  trustDomain === TRUST_DOMAINS.PUBLIC_REVIEWER ? stripPublicAnchorFields(body, { knownDirs }) : body;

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

function findBoardContext(data, boardId) {
  const scenes = data?.view?.scenes ?? data?.canvas?.scenes ?? [];
  const board = Array.isArray(scenes) ? (scenes.find(item => item?.id === boardId) ?? null) : null;
  if (!board) return { board: null, service: null, device: undefined };
  const serviceId = typeof board?.source?.service === 'string' ? board.source.service : null;
  const service = serviceId && data?.routing?.services instanceof Map ? (data.routing.services.get(serviceId) ?? null) : null;
  const device = typeof board.device === 'string' ? data?.devices?.[board.device] : undefined;
  return { board, service, device };
}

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

function serializeGatewayResult({ payload, ...rest }) {
  if (!Buffer.isBuffer(payload)) return rest;
  const text = payload.toString('utf8');
  let body = text;
  if (/json/i.test(String(rest.headers?.['content-type'] ?? ''))) {
    try { body = JSON.parse(text); } catch { /* 保留原始文本 */ }
  }
  return { ...rest, body, payloadBytes: payload.length };
}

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

async function parseJsonObject(request, readJsonBody) {
  let body;
  try {
    body = await readJsonBody(request, MAX_SURFACE_BODY_BYTES);
  } catch (err) {
    return { error: bad(err?.status === 413 ? 413 : 400, err?.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_BODY', err?.message || '请求体解析失败') };
  }
  return isPlainObject(body) ? { body } : { error: bad(400, 'INVALID_BODY', '请求体必须为 JSON 对象') };
}

async function resolveProjectMocksMap(loaded, descDir) {
  if (loaded?.routing?.mocks instanceof Map) {
    return { mocks: loaded.routing.mocks, etag: loaded?.etags?.mocks ?? null };
  }
  if (!descDir) return { mocks: new Map(), etag: null };
  const disk = await loadProjectMocks(descDir).catch(() => ({ mocks: new Map(), etag: null }));
  return { mocks: disk.mocks instanceof Map ? disk.mocks : new Map(), etag: disk.etag ?? null };
}

async function handleGetNativeSurfaces(request, { origin, rt, nativeSurfaces, trustDomain, knownDirs }) {
  const parsed = new URL(request.url, origin);
  const boardId = parsed.searchParams.get('boardId')?.trim() || '';
  if (!boardId) return bad(400, 'MISSING_BOARD_ID', '缺少必填参数 boardId');
  const coords = parseQueryCoords(parsed.searchParams);
  if (coords.error) return bad(400, 'INVALID_COORDS', coords.error);

  const loaded = typeof rt?.load === 'function' ? await rt.load().catch(() => null) : null;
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
    const rawHit = cachedTree ? nativeSurfaces.hitTest(boardId, coords.x, coords.y, opts)
      : (inlineTree ? hitTestUiNodeTree(inlineTree, coords.x, coords.y, opts) : null);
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

async function handlePostNativeSurfaces(request, { rt, nativeSurfaces, readJsonBody }) {
  const { body, error } = await parseJsonObject(request, readJsonBody);
  if (error) return error;
  const boardId = typeof body.boardId === 'string' ? body.boardId.trim() : '';
  if (!boardId) return bad(400, 'INVALID_BOARD_ID', 'boardId 必须为非空字符串');
  if (!isPlainObject(body.uiTree)) return bad(400, 'INVALID_UI_TREE', 'uiTree 必须为 JSON 对象');
  if (body.version !== undefined && body.version !== null && typeof body.version !== 'string' && typeof body.version !== 'number') {
    return bad(400, 'INVALID_VERSION', 'version 必须为字符串或数值');
  }

  const loaded = typeof rt?.load === 'function' ? await rt.load().catch(() => null) : null;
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
    if (err?.code === 'UI_TREE_INVALID') return bad(422, 'UI_TREE_INVALID', err.message, { errors: err.errors ?? [] });
    return bad(400, 'INVALID_UI_TREE', err?.message || 'UiNodeTree 写入失败');
  }
  rt?.events?.notifyChangesUpdated?.({ doc: 'native-surfaces', patch: { boardId, version: entry.version } });
  return { status: 200, body: { ok: true, boardId, uiTreeMeta: nativeSurfaces.getMeta(boardId), stats: nativeSurfaces.stats() } };
}

/**
 * 分发多端运行时路由（`/api/native-surfaces`、`/api/miniapp-sandbox`、`/api/mock-gateway`）。
 * 统一经 `security-gateway.mjs` 核验信任域、同源与页面/控制/Agent 令牌；
 * 公网评审模式写接口一律 403 `PUBLIC_FORBIDDEN`，读接口递归脱敏并剥离 `sourceRef` / `sourceHint`。
 */
export async function handleSurfaceProjectRoutes(request, subpath, ctx = {}) {
  if (!SURFACE_ROUTES.has(subpath)) return null;
  const {
    origin, meta, rt, profileDir = null, isPublicReview = false,
    readJsonBody = readJsonBodyLimited,
    verifyControlToken = null,
    verifyAgentToken = token => Boolean(typeof token === 'string' && token && rt?.events?.agents?.getByLeaseToken?.(token)),
    nativeSurfaces = createNativeSurfaceRegistry(),
    nativeLive = null,
    mockGateway = null,
  } = ctx;

  const knownDirs = [meta?.projectDir, rt?.descDir, profileDir].filter(Boolean);
  if (!isPublicReview) {
    const err = rejectExplicitInvalidTokens(request, { verifyControlToken, verifyAgentToken });
    if (err) return err;
  }
  const gatewayCtx = {
    origin, isPublicReview, verifyPageToken: rt?.verifyPageToken ?? null,
    verifyAgentToken, verifyControlToken, knownDirs,
  };
  const basePolicy = { requirePageToken: true, redactOutbound: true, scrubPathsInPublic: true };

  if (subpath === '/api/native-surfaces') {
    const isRead = request.method === 'GET';
    return enforceZeroTrustRoute(
      request,
      {
        ...basePolicy,
        allowedDomains: isRead ? READ_DOMAINS : WRITE_DOMAINS,
        methods: ['GET', 'POST'],
        publicForbiddenMessage: '公网评审模式禁止写入原生控件树缓存',
        crossSiteMessage: '禁止跨站访问多端运行时接口',
      },
      gatewayCtx,
      ({ trustDomain }) => isRead
        ? handleGetNativeSurfaces(request, { origin, rt, nativeSurfaces, trustDomain, knownDirs })
        : handlePostNativeSurfaces(request, { rt, nativeSurfaces, readJsonBody }),
    );
  }

  if (subpath === '/api/native-live') {
    return enforceZeroTrustRoute(
      request,
      {
        ...basePolicy,
        allowedDomains: WRITE_DOMAINS,
        methods: ['GET', 'POST'],
        redactOutbound: false,
        publicForbiddenMessage: '公网评审模式禁止访问实时原生模拟器',
        crossSiteMessage: '禁止跨站访问实时原生模拟器接口',
      },
      gatewayCtx,
      async () => {
        if (!nativeLive) return bad(503, 'NATIVE_LIVE_UNAVAILABLE', '当前服务未启用实时原生模拟器');
        if (request.method === 'GET') {
          const parsed = new URL(request.url, origin);
          const boardId = parsed.searchParams.get('boardId')?.trim() || '';
          if (!boardId) return bad(400, 'MISSING_BOARD_ID', '缺少必填参数 boardId');
          if (parsed.searchParams.get('stream') === 'mjpeg') {
            if (typeof nativeLive.subscribeFrames !== 'function') {
              return bad(501, 'STREAM_UNSUPPORTED', '当前会话管理器不支持 MJPEG 推流');
            }
            return {
              stream: (res, req) => new Promise(resolve => {
                let ended = false;
                let unsubscribe = null;
                const finish = () => {
                  if (ended) return;
                  ended = true;
                  try { unsubscribe?.(); } catch { /* 忽略清理错误 */ }
                  try { if (!res.writableEnded) res.end(); } catch { /* 忽略 */ }
                  resolve();
                };
                try {
                  res.writeHead(200, {
                    'Content-Type': 'multipart/x-mixed-replace; boundary=miyoo-frame',
                    'Cache-Control': 'no-store',
                    Connection: 'keep-alive',
                  });
                  res.flushHeaders?.();
                  unsubscribe = nativeLive.subscribeFrames({
                    boardId,
                    onFrame: (buffer, mime = 'image/jpeg') => {
                      if (ended || res.destroyed || res.writableEnded) return;
                      const header = Buffer.from(
                        `--miyoo-frame\r\nContent-Type: ${mime}\r\nContent-Length: ${buffer.length}\r\n\r\n`,
                        'ascii',
                      );
                      res.write(header);
                      res.write(buffer);
                      res.write('\r\n');
                    },
                    onError: () => { /* 单帧失败不中断流 */ },
                  });
                } catch (err) {
                  if (!res.headersSent) {
                    res.writeHead(err?.status ?? 500, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, code: err?.code ?? 'STREAM_ERROR', message: err?.message || 'MJPEG 推流启动失败' }));
                  }
                  finish();
                  return;
                }
                req.once('close', finish);
                res.once('close', finish);
              }),
            };
          }
          const force = parsed.searchParams.get('force') === '1';
          try {
            const frame = await nativeLive.captureFrame({ boardId, force });
            const inm = String(request.headers['if-none-match'] ?? '').trim();
            if (inm && (inm === frame.etag || inm === `"${frame.etag}"`)) {
              return { raw: true, status: 304, body: '', headers: { ETag: `"${frame.etag}"`, 'Cache-Control': 'no-store' } };
            }
            return {
              raw: true,
              status: 200,
              body: frame.buffer,
              headers: {
                'Content-Type': frame.mime,
                ETag: `"${frame.etag}"`,
                'Cache-Control': 'no-store',
                'X-Miyoo-Frame-Hash': frame.etag,
              },
            };
          } catch (err) {
            return bad(err?.status ?? 500, err?.code ?? 'FRAME_CAPTURE_FAILED', err?.message || '画面帧采集失败');
          }
        }
        const { body, error } = await parseJsonObject(request, readJsonBody);
        if (error) return error;
        const boardId = typeof body.boardId === 'string' ? body.boardId.trim() : '';
        if (!boardId) return bad(400, 'INVALID_BOARD_ID', 'boardId 必须为非空字符串');
        const action = String(body.action ?? '').trim();
        try {
          if (action === 'attach') {
            const loaded = typeof rt?.load === 'function' ? await rt.load().catch(() => null) : null;
            const { board, service, device } = findBoardContext(loaded, boardId);
            if (!board) return bad(404, 'BOARD_NOT_FOUND', `未找到画板: ${boardId}`);
            const surface = nativeSurfaces.describeBoard(board, { service, device });
            const res = await nativeLive.attach({ board, viewport: surface?.viewport });
            return { status: 200, body: res };
          }
          if (action === 'input') {
            const res = await nativeLive.sendInput({ boardId, event: body.event });
            return { status: 200, body: res };
          }
          if (action === 'sync_tree') {
            const res = await nativeLive.syncTree({ boardId, nativeSurfaces });
            return { status: 200, body: res };
          }
          if (action === 'detach') {
            const res = nativeLive.detach({ boardId });
            return { status: 200, body: res };
          }
          return bad(400, 'INVALID_ACTION', `不支持的原生交互动作: ${action}`);
        } catch (err) {
          return bad(
            err?.status ?? 500,
            err?.code ?? 'NATIVE_LIVE_ERROR',
            err?.message || '原生实时会话操作失败',
            err?.manualGuides ? { manualGuides: err.manualGuides } : {},
          );
        }
      },
    );
  }

  if (subpath === '/api/miniapp-sandbox') {
    return enforceZeroTrustRoute(
      request,
      {
        ...basePolicy,
        allowedDomains: READ_DOMAINS,
        methods: ['GET'],
        publicForbiddenMessage: '公网评审模式禁止访问小程序沙箱接口',
        crossSiteMessage: '禁止跨站访问小程序沙箱接口',
      },
      gatewayCtx,
      async ({ trustDomain }) => {
        const boardId = new URL(request.url, origin).searchParams.get('boardId')?.trim() || '';
        if (!boardId) return bad(400, 'MISSING_BOARD_ID', '缺少必填参数 boardId');
        const loaded = typeof rt?.load === 'function' ? await rt.load().catch(() => null) : null;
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
    {
      ...basePolicy,
      allowedDomains: WRITE_DOMAINS,
      methods: ['POST'],
      redactOutbound: false,
      publicForbiddenMessage: '公网评审模式禁止访问 Mock 网关接口',
      crossSiteMessage: '禁止跨站访问 Mock 网关接口',
    },
    gatewayCtx,
    async () => {
      const { body, error } = await parseJsonObject(request, readJsonBody);
      if (error) return error;
      const surface = body.surface === undefined ? 'web' : body.surface;
      if (typeof surface !== 'string' || !VALID_MOCK_SURFACES.has(surface)) return bad(400, 'INVALID_SURFACE', 'surface 必须是 web、miniapp 或 native-app');
      const method = body.method === undefined ? 'GET' : body.method;
      const url = body.url === undefined ? '/' : body.url;
      if (typeof method !== 'string' || !method.trim()) return bad(400, 'INVALID_METHOD', 'method 必须为非空字符串');
      if (typeof url !== 'string' || !url.trim()) return bad(400, 'INVALID_URL', 'url 必须为非空字符串');

      const boardId = typeof body.boardId === 'string' && body.boardId.trim() ? body.boardId.trim() : null;
      const loaded = typeof rt?.load === 'function' ? await rt.load().catch(() => null) : null;
      const { mocks: mocksMap, etag } = await resolveProjectMocksMap(loaded, rt?.descDir);
      const { board } = boardId ? findBoardContext(loaded, boardId) : { board: null };
      const mockId = typeof body.mockId === 'string' && body.mockId.trim()
        ? body.mockId.trim()
        : (typeof board?.data?.mock === 'string' && board.data.mock.trim() ? board.data.mock.trim() : null);

      const gateway = mockGateway ?? createMockGateway({ resolveProfile: ({ mockId: id }) => (id ? (mocksMap.get(id) ?? null) : null) });
      gateway.syncEtag(etag);
      const mockProfile = mockId ? (mocksMap.get(mockId) ?? null) : null;
      const evaluated = await gateway.evaluatePreUpstream(
        { method: method.trim().toUpperCase(), url: url.trim() },
        { surface, boardId, mockId, mockProfile, skipDelay: true },
      );
      return { status: 200, body: { ok: true, ...serializeGatewayResult(evaluated) } };
    },
  );
}

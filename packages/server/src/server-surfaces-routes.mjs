// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { stripPublicAnchorFields } from '@miyoo/schema/element-anchor';
import { isRunnerVirtualBoardId } from '@miyoo/schema/surface-model';
import { hitTestUiNodeTree, normalizeUiNodeTree } from '@miyoo/schema/ui-node-tree';
import { analyzeMiniAppCapsuleCollisions, buildMiniAppSandboxEnv } from './miniapp-sandbox.mjs';
import { loadProjectMocks } from './mock-engine.mjs';
import { createMockGateway } from './mock-gateway.mjs';
import { sanitizeNativeParams, sanitizeOverrideRoute, sanitizeOverrideScheme } from './native-live-helpers.mjs';
import { createNativeSurfaceRegistry } from './native-surfaces.mjs';
import { resolveVirtualRunnerNativeBoard } from './runner-native-target.mjs';
import { isPlainObject } from './runtime-utils.mjs';
import { TRUST_DOMAINS, enforceZeroTrustRoute } from './security-gateway.mjs';
import { readJsonBodyLimited } from './v14-routes.mjs';

import {
  autoPrepareSurface,
  cleanupSurfaceResources,
  openIosSimulatorWindow,
  probeNativeSimulators,
} from './surface-doctor.mjs';
import { DEVICE_ID_RE } from './surface-doctor-plans.mjs';

const SURFACE_ROUTES = new Set([
  '/api/native-surfaces',
  '/api/native-live',
  '/api/native-simulators/status',
  '/api/native-simulators/action',
  '/api/miniapp-sandbox',
  '/api/mock-gateway',
]);
const SIMULATOR_STATUS_CACHE_TTL_MS = 15_000;
const VALID_SIM_PLATFORMS = new Set(['ios', 'android']);
const VALID_SIM_ACTIONS = new Set(['start', 'stop', 'open-window']);
const DEFAULT_CACHE_KEY = {};
const simulatorStatusCache = new WeakMap();
const MAX_SURFACE_BODY_BYTES = 1024 * 1024;
const VALID_MOCK_SURFACES = new Set(['web', 'miniapp', 'native-app']);
const READ_DOMAINS = [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT, TRUST_DOMAINS.PUBLIC_REVIEWER];
const WRITE_DOMAINS = [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT];

/** @param {number} status @param {string} code @param {string} message @param {Record<string, any>} [extra] */
const bad = (status, code, message, extra = {}) => ({ status, body: { ok: false, code, message, ...extra } });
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

/**
 * @param {any} request
 * @param {{ origin: string, rt: any, nativeSurfaces: any, trustDomain: string, knownDirs: string[] }} opts
 */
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
    const rawHit = cachedTree ? nativeSurfaces.hitTest(boardId, coords.x, coords.y, opts)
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

/**
 * @param {any} request
 * @param {{ rt: any, nativeSurfaces: any, readJsonBody: any }} opts
 */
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

/** @param {any} probed @param {any} runtimeState */
function mergeRuntimePlatformState(probed, runtimeState) {
  if (!runtimeState || runtimeState.phase === 'idle') return probed;
  const next = { ...probed };
  next.phase = runtimeState.phase;
  if (runtimeState.phase === 'booting_simulator' || runtimeState.phase === 'launching_app') {
    next.state = 'booting';
    if (runtimeState.message) next.phaseMessage = runtimeState.message;
    next.error = '';
    if (runtimeState.deviceId && (!next.devices?.length || next.state === 'booting')) {
      next.activeDeviceName = runtimeState.deviceName || runtimeState.deviceId;
    }
  } else if (runtimeState.phase === 'streaming' || runtimeState.phase === 'live') {
    if (runtimeState.deviceId) {
      next.installed = true;
      next.state = 'booted';
      if (!Array.isArray(next.devices) || next.devices.length === 0) {
        next.devices = [{
          id: runtimeState.deviceId,
          name: runtimeState.deviceName || runtimeState.deviceId,
          state: 'Booted',
          platform: next.platform || 'ios',
        }];
      }
    } else if (next.state !== 'unavailable') {
      next.state = 'booted';
    }
    next.error = '';
    if (runtimeState.deviceName || runtimeState.deviceId) {
      next.activeDeviceName = runtimeState.deviceName || runtimeState.deviceId;
    }
  } else if (runtimeState.phase === 'error') {
    const errText = runtimeState.error || runtimeState.message || '';
    if (errText) next.error = errText;
  }
  return next;
}

/** @param {any} nativeLive */
function getSimulatorCacheKey(nativeLive) {
  return nativeLive && typeof nativeLive === 'object' ? nativeLive : DEFAULT_CACHE_KEY;
}

/** @param {any} nativeLive */
function invalidateSimulatorStatusCache(nativeLive) {
  simulatorStatusCache.delete(getSimulatorCacheKey(nativeLive));
}

/**
 * 分发多端运行时路由（`/api/native-surfaces`、`/api/native-live`、`/api/native-simulators/*`、`/api/miniapp-sandbox`、`/api/mock-gateway`）。
 * 统一经 `security-gateway.mjs` 核验信任域、同源与页面/控制/Agent 令牌；
 * 公网评审模式写接口与本机模拟器控制接口一律 403 `PUBLIC_FORBIDDEN`，读接口递归脱敏并剥离 `sourceRef` / `sourceHint`。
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
    verifyAgentToken = /** @param {unknown} token */ token => Boolean(typeof token === 'string' && token && rt?.events?.agents?.getByLeaseToken?.(token)),
    nativeSurfaces = createNativeSurfaceRegistry(),
    nativeLive = null,
    mockGateway = null,
    execFileImpl,
    hostPlatform = process.platform,
    now = () => Date.now(),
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

  if (subpath === '/api/native-simulators/status') {
    return enforceZeroTrustRoute(
      request,
      {
        ...basePolicy,
        allowedDomains: WRITE_DOMAINS,
        methods: ['GET'],
        publicForbiddenMessage: '公网评审模式禁止查询本机模拟器状态',
        crossSiteMessage: '禁止跨站查询本机模拟器状态',
      },
      gatewayCtx,
      async () => {
        const parsed = new URL(request.url, origin);
        const forceRefresh = parsed.searchParams.get('refresh') === '1';
        const cacheKey = getSimulatorCacheKey(nativeLive);
        const currentMs = now();
        let cached = simulatorStatusCache.get(cacheKey);
        if (!cached || forceRefresh || currentMs - cached.cachedAt >= SIMULATOR_STATUS_CACHE_TTL_MS) {
          const platforms = await probeNativeSimulators({ execFileImpl, platform: hostPlatform });
          cached = { cachedAt: currentMs, platforms };
          simulatorStatusCache.set(cacheKey, cached);
        }
        const liveStates = nativeLive?.getAllPlatformStates?.() ?? {};
        /** @type {Record<string, any>} */
        const mergedPlatforms = {
          ios: mergeRuntimePlatformState(cached.platforms.ios, liveStates.ios),
          android: mergeRuntimePlatformState(cached.platforms.android, liveStates.android),
        };
        if (cached.platforms.harmony) {
          mergedPlatforms.harmony = mergeRuntimePlatformState(cached.platforms.harmony, liveStates.harmony);
        }
        return {
          status: 200,
          body: {
            ok: true,
            cachedAt: cached.cachedAt,
            platforms: mergedPlatforms,
          },
        };
      },
    );
  }

  if (subpath === '/api/native-simulators/action') {
    return enforceZeroTrustRoute(
      request,
      {
        ...basePolicy,
        allowedDomains: WRITE_DOMAINS,
        methods: ['POST'],
        publicForbiddenMessage: '公网评审模式禁止操作本机模拟器',
        crossSiteMessage: '禁止跨站操作本机模拟器',
      },
      gatewayCtx,
      async () => {
        const { body, error } = await parseJsonObject(request, readJsonBody);
        if (error) return error;
        const platform = String(body.platform ?? '').trim();
        const action = String(body.action ?? '').trim();
        const rawDeviceId = body.deviceId === undefined || body.deviceId === null ? '' : String(body.deviceId).trim();
        if (!VALID_SIM_PLATFORMS.has(platform)) {
          return bad(400, 'INVALID_PLATFORM', 'platform 必须是 ios 或 android');
        }
        if (!VALID_SIM_ACTIONS.has(action)) {
          return bad(400, 'INVALID_ACTION', 'action 必须是 start、stop 或 open-window');
        }
        if (rawDeviceId && !DEVICE_ID_RE.test(rawDeviceId)) {
          return bad(400, 'INVALID_DEVICE_ID', `设备标识格式非法：${rawDeviceId}`);
        }
        const deviceId = rawDeviceId || undefined;

        try {
          if (action === 'open-window') {
            if (platform !== 'ios') {
              return bad(400, 'UNSUPPORTED_ACTION', '仅 iOS 支持主动唤起 Simulator 窗口');
            }
            const res = await openIosSimulatorWindow({ execFileImpl, platform: hostPlatform });
            if (!res.ok) {
              return bad(res.status === 'unsupported_os' ? 400 : 500, 'OPEN_WINDOW_FAILED', res.message || '打开 Simulator 窗口失败');
            }
            return { status: 200, body: { ok: true, platform, action } };
          }
          if (action === 'start') {
            const res = typeof nativeLive?.startSimulator === 'function'
              ? await nativeLive.startSimulator({ platform, deviceId })
              : await autoPrepareSurface({ surface: platform, deviceId, execFileImpl, platform: hostPlatform });
            invalidateSimulatorStatusCache(nativeLive);
            if (!res?.ok) {
              return bad(res?.status === 'boot_timeout' ? 504 : 503, 'SIMULATOR_START_FAILED', res?.message || '启动模拟器失败');
            }
            return { status: 200, body: { ok: true, platform, action, device: res.device ?? null } };
          }
          const res = typeof nativeLive?.stopSimulator === 'function'
            ? await nativeLive.stopSimulator({ platform, deviceId })
            : await cleanupSurfaceResources({ surface: platform, deviceId, execFileImpl });
          invalidateSimulatorStatusCache(nativeLive);
          return {
            status: 200,
            body: {
              ok: true,
              platform,
              action,
              stopped: res?.stopped ?? [],
              ...(res?.skippedPhysical?.length ? { skippedPhysical: res.skippedPhysical } : {}),
            },
          };
        } catch (err) {
          const e = /** @type {any} */ (err);
          invalidateSimulatorStatusCache(nativeLive);
          return bad(e?.status ?? 500, e?.code ?? 'SIMULATOR_ACTION_FAILED', e?.message || '模拟器操作失败');
        }
      },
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
          if (parsed.searchParams.get('status') === '1') {
            const st = typeof nativeLive.getBoardStatus === 'function'
              ? nativeLive.getBoardStatus(boardId)
              : { boardId, attached: false, phase: 'idle', message: '', deviceId: '', deviceName: '', error: '' };
            return { status: 200, body: { ok: true, ...st } };
          }
          if (parsed.searchParams.get('stream') === 'mjpeg') {
            if (typeof nativeLive.subscribeFrames !== 'function') {
              return bad(501, 'STREAM_UNSUPPORTED', '当前会话管理器不支持 MJPEG 推流');
            }
            return {
              stream: /** @param {any} res @param {any} req */ (res, req) => new Promise(resolve => {
                let ended = false;
                /** @type {(() => void) | null} */
                let unsubscribe = null;
                const finish = () => {
                  if (ended) return;
                  ended = true;
                  try { unsubscribe?.(); } catch { /* 忽略清理错误 */ }
                  try { if (!res.writableEnded) res.end(); } catch { /* 忽略 */ }
                  resolve(undefined);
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
                    /** @param {Buffer} buffer @param {string} [mime] */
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
                  const e = /** @type {any} */ (err);
                  if (!res.headersSent) {
                    res.writeHead(e?.status ?? 500, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, code: e?.code ?? 'STREAM_ERROR', message: e?.message || 'MJPEG 推流启动失败' }));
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
            const e = /** @type {any} */ (err);
            return bad(e?.status ?? 500, e?.code ?? 'FRAME_CAPTURE_FAILED', e?.message || '画面帧采集失败');
          }
        }
        const { body, error } = await parseJsonObject(request, readJsonBody);
        if (error) return error;
        const boardId = typeof body.boardId === 'string' ? body.boardId.trim() : '';
        if (!boardId) return bad(400, 'INVALID_BOARD_ID', 'boardId 必须为非空字符串');
        const action = String(body.action ?? '').trim();
        try {
          if (action === 'attach') {
            const loaded = await loadRuntimeSafe(rt);
            let board = null;
            let service = null;
            let device;
            let targetViewport;
            let targetRoute;
            let targetScheme;
            let targetParams;
            if (isRunnerVirtualBoardId(boardId)) {
              const virtualRes = resolveVirtualRunnerNativeBoard(boardId, body.nativeTarget, loaded);
              if (virtualRes.error) return virtualRes.error;
              board = virtualRes.board;
              targetViewport = virtualRes.viewport;
              targetRoute = virtualRes.route;
              targetScheme = virtualRes.scheme;
              targetParams = virtualRes.params;
            } else {
              const found = findBoardContext(loaded, boardId);
              board = found.board;
              service = found.service;
              device = found.device;
            }
            if (!board) return bad(404, 'BOARD_NOT_FOUND', `未找到画板: ${boardId}`);
            let overrideRoute = targetRoute;
            if (body.overrideRoute !== undefined && body.overrideRoute !== null && body.overrideRoute !== '') {
              const cleanRoute = sanitizeOverrideRoute(body.overrideRoute);
              if (!cleanRoute) return bad(400, 'INVALID_OVERRIDE_ROUTE', 'overrideRoute 格式非法或包含危险字符');
              overrideRoute = cleanRoute;
            }
            let overrideScheme = targetScheme;
            if (body.overrideScheme !== undefined && body.overrideScheme !== null && body.overrideScheme !== '') {
              const cleanScheme = sanitizeOverrideScheme(body.overrideScheme);
              if (!cleanScheme) return bad(400, 'INVALID_OVERRIDE_SCHEME', 'overrideScheme 格式非法或包含危险协议');
              overrideScheme = cleanScheme;
            }
            let params = targetParams;
            if (body.params !== undefined && body.params !== null) {
              if (!isPlainObject(body.params)) return bad(400, 'INVALID_PARAMS', 'params 必须为 JSON 对象');
              params = sanitizeNativeParams(body.params) ?? undefined;
            }
            const surface = nativeSurfaces.describeBoard(board, { service, device });
            const res = await nativeLive.attach({
              board,
              viewport: targetViewport ?? surface?.viewport,
              forceReload: Boolean(body.forceReload),
              ...(overrideRoute ? { overrideRoute } : {}),
              ...(overrideScheme ? { overrideScheme } : {}),
              ...(params ? { params } : {}),
            });
            return { status: 200, body: res };
          }
          if (action === 'prewarm') {
            const loaded = await loadRuntimeSafe(rt);
            let board = null;
            let service = null;
            let device;
            /** @type {any} */
            let targetViewport;
            if (isRunnerVirtualBoardId(boardId)) {
              const virtualRes = resolveVirtualRunnerNativeBoard(boardId, body.nativeTarget, loaded);
              if (virtualRes.error) return virtualRes.error;
              board = virtualRes.board;
              targetViewport = virtualRes.viewport;
            } else {
              const found = findBoardContext(loaded, boardId);
              board = found.board;
              service = found.service;
              device = found.device;
            }
            if (!board) return bad(404, 'BOARD_NOT_FOUND', `未找到画板: ${boardId}`);
            const surface = nativeSurfaces.describeBoard(board, { service, device });
            if (typeof nativeLive.prewarm === 'function') {
              void disposeQuietly(() => nativeLive.prewarm({ board, viewport: targetViewport ?? surface?.viewport }));
            }
            const status = typeof nativeLive.getBoardStatus === 'function'
              ? nativeLive.getBoardStatus(boardId)
              : { boardId, attached: false, phase: 'idle', message: '', deviceId: '', deviceName: '', error: '' };
            return { status: 200, body: { ok: true, accepted: true, status } };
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
          const e = /** @type {any} */ (err);
          return bad(
            e?.status ?? 500,
            e?.code ?? 'NATIVE_LIVE_ERROR',
            e?.message || '原生实时会话操作失败',
            e?.manualGuides ? { manualGuides: e.manualGuides } : {},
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
      const loaded = await loadRuntimeSafe(rt);
      const { mocks: mocksMap, etag } = await resolveProjectMocksMap(loaded, rt?.descDir);
      const { board } = boardId ? findBoardContext(loaded, boardId) : { board: null };
      const mockId = typeof body.mockId === 'string' && body.mockId.trim()
        ? body.mockId.trim()
        : (typeof board?.data?.mock === 'string' && board.data.mock.trim() ? board.data.mock.trim() : null);

      const gateway = mockGateway ?? createMockGateway(/** @type {any} */ ({ resolveProfile: /** @param {{ mockId?: string }} arg */ ({ mockId: id }) => (id ? (mocksMap.get(id) ?? null) : null) }));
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

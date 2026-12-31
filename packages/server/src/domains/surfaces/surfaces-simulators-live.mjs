// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { isPlainObject } from '@miyoo/schema/runtime-primitives';
import { isRunnerVirtualBoardId } from '@miyoo/schema/surface-model';
import { sanitizeNativeParams, sanitizeOverrideRoute, sanitizeOverrideScheme } from '../../native-live-helpers.mjs';
import { resolveVirtualRunnerNativeBoard } from '../../runner-native-target.mjs';
import {
  autoPrepareSurface,
  cleanupSurfaceResources,
  openIosSimulatorWindow,
  probeNativeSimulators,
} from '../../surface-doctor.mjs';
import { DEVICE_ID_RE } from '../../surface-doctor-plans.mjs';

const SIMULATOR_STATUS_CACHE_TTL_MS = 15_000;
const VALID_SIM_PLATFORMS = new Set(['ios', 'android']);
const VALID_SIM_ACTIONS = new Set(['start', 'stop', 'open-window']);
const INLINE_SIM_CACHE_SYM = Symbol.for('miyoo.surfaces.inlineSimCache');

/** @param {number} status @param {string} code @param {string} message @param {Record<string, any>} [extra] */
export const surfaceBad = (status, code, message, extra = {}) => ({
  status,
  body: { ok: false, code, message, ...extra },
});

/**
 * 创建受控模拟器探测缓存（由 `surfacesDomain` 持有并在 `onProjectUnload` / `dispose` 时回收）
 */
export function createSimulatorStatusCache() {
  /** @type {Map<any, { cachedAt: number, platforms: any }>} */
  const map = new Map();
  const defaultKey = Symbol('defaultSimKey');
  /** @param {any} nativeLive */
  const keyOf = nativeLive => (nativeLive && typeof nativeLive === 'object' ? nativeLive : defaultKey);
  return {
    /** @param {any} nativeLive */
    get: nativeLive => map.get(keyOf(nativeLive)) ?? null,
    /** @param {any} nativeLive @param {{ cachedAt: number, platforms: any }} val */
    set: (nativeLive, val) => { map.set(keyOf(nativeLive), val); },
    /** @param {any} nativeLive */
    invalidate: nativeLive => { map.delete(keyOf(nativeLive)); },
    clear: () => { map.clear(); },
  };
}

/**
 * 解析当前请求应使用的模拟器状态缓存：优先使用领域容器注入的受控实例，单测直调时挂于入参实例属性上（零模块顶层全局缓存）
 * @param {any} injectedCache
 * @param {any} nativeLive
 * @param {any} rt
 */
export function resolveActiveSimulatorCache(injectedCache, nativeLive, rt) {
  if (injectedCache && typeof injectedCache.get === 'function') return injectedCache;
  const hostObj = (nativeLive && typeof nativeLive === 'object') ? nativeLive : (rt && typeof rt === 'object' ? rt : null);
  if (!hostObj) return createSimulatorStatusCache();
  if (!hostObj[INLINE_SIM_CACHE_SYM]) {
    Object.defineProperty(hostObj, INLINE_SIM_CACHE_SYM, {
      value: createSimulatorStatusCache(),
      enumerable: false,
      configurable: true,
    });
  }
  return hostObj[INLINE_SIM_CACHE_SYM];
}

/** @param {any} probed @param {any} runtimeState */
function mergeRuntimePlatformState(probed, runtimeState) {
  if (!runtimeState || runtimeState.phase === 'idle') return probed;
  const next = { ...probed, phase: runtimeState.phase };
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
        next.devices = [{ id: runtimeState.deviceId, name: runtimeState.deviceName || runtimeState.deviceId, state: 'Booted', platform: next.platform || 'ios' }];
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

/** @param {Record<string, any>} ctx */
export async function handleSimulatorStatusQuery(ctx) {
  const { request, origin, nativeLive, simCache, execFileImpl, hostPlatform, now } = ctx;
  const parsed = new URL(request.url, origin);
  const forceRefresh = parsed.searchParams.get('refresh') === '1';
  const currentMs = now();
  let cached = simCache.get(nativeLive);
  if (!cached || forceRefresh || currentMs - cached.cachedAt >= SIMULATOR_STATUS_CACHE_TTL_MS) {
    const platforms = await probeNativeSimulators({ execFileImpl, platform: hostPlatform });
    cached = { cachedAt: currentMs, platforms };
    simCache.set(nativeLive, cached);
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
  return { status: 200, body: { ok: true, cachedAt: cached.cachedAt, platforms: mergedPlatforms } };
}

/** @param {Record<string, any>} ctx */
export async function handleSimulatorControlAction(ctx) {
  const { request, parseJsonObject, readJsonBody, nativeLive, simCache, execFileImpl, hostPlatform } = ctx;
  const { body, error } = await parseJsonObject(request, readJsonBody);
  if (error) return error;
  const platform = String(body.platform ?? '').trim();
  const action = String(body.action ?? '').trim();
  const rawDeviceId = body.deviceId === undefined || body.deviceId === null ? '' : String(body.deviceId).trim();
  if (!VALID_SIM_PLATFORMS.has(platform)) return surfaceBad(400, 'INVALID_PLATFORM', 'platform 必须是 ios 或 android');
  if (!VALID_SIM_ACTIONS.has(action)) return surfaceBad(400, 'INVALID_ACTION', 'action 必须是 start、stop 或 open-window');
  if (rawDeviceId && !DEVICE_ID_RE.test(rawDeviceId)) return surfaceBad(400, 'INVALID_DEVICE_ID', `设备标识格式非法：${rawDeviceId}`);
  const deviceId = rawDeviceId || undefined;

  try {
    if (action === 'open-window') {
      if (platform !== 'ios') return surfaceBad(400, 'UNSUPPORTED_ACTION', '仅 iOS 支持主动唤起 Simulator 窗口');
      const res = await openIosSimulatorWindow({ execFileImpl, platform: hostPlatform });
      if (!res.ok) return surfaceBad(res.status === 'unsupported_os' ? 400 : 500, 'OPEN_WINDOW_FAILED', res.message || '打开 Simulator 窗口失败');
      return { status: 200, body: { ok: true, platform, action } };
    }
    if (action === 'start') {
      const res = typeof nativeLive?.startSimulator === 'function'
        ? await nativeLive.startSimulator({ platform, deviceId })
        : await autoPrepareSurface({ surface: platform, deviceId, execFileImpl, platform: hostPlatform });
      simCache.invalidate(nativeLive);
      if (!res?.ok) return surfaceBad(res?.status === 'boot_timeout' ? 504 : 503, 'SIMULATOR_START_FAILED', res?.message || '启动模拟器失败');
      return { status: 200, body: { ok: true, platform, action, device: res.device ?? null } };
    }
    const res = typeof nativeLive?.stopSimulator === 'function'
      ? await nativeLive.stopSimulator({ platform, deviceId })
      : await cleanupSurfaceResources({ surface: platform, deviceId, execFileImpl });
    simCache.invalidate(nativeLive);
    return {
      status: 200,
      body: {
        ok: true, platform, action,
        stopped: res?.stopped ?? [],
        ...(res?.skippedPhysical?.length ? { skippedPhysical: res.skippedPhysical } : {}),
      },
    };
  } catch (err) {
    const e = /** @type {any} */ (err);
    simCache.invalidate(nativeLive);
    return surfaceBad(e?.status ?? 500, e?.code ?? 'SIMULATOR_ACTION_FAILED', e?.message || '模拟器操作失败');
  }
}

/** @param {any} nativeLive @param {string} boardId */
function createMjpegStreamDescriptor(nativeLive, boardId) {
  return {
    stream: /** @param {any} res @param {any} req */ (res, req) => new Promise(resolve => {
      let ended = false;
      /** @type {(() => void) | null} */ let unsubscribe = null;
      const finish = () => {
        if (ended) return;
        ended = true;
        try { unsubscribe?.(); } catch { /* 忽略退订异常 */ }
        try { if (!res.writableEnded) res.end(); } catch { /* 忽略流结束异常 */ }
        resolve(undefined);
      };
      try {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=miyoo-frame', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.flushHeaders?.();
        unsubscribe = nativeLive.subscribeFrames({
          boardId,
          /** @param {Buffer} buffer @param {string} [mime] */
          onFrame: (buffer, mime = 'image/jpeg') => {
            if (ended || res.destroyed || res.writableEnded) return;
            res.write(Buffer.from(`--miyoo-frame\r\nContent-Type: ${mime}\r\nContent-Length: ${buffer.length}\r\n\r\n`, 'ascii'));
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

/** @param {any} request @param {string} origin @param {any} nativeLive */
async function handleNativeLiveGet(request, origin, nativeLive) {
  const parsed = new URL(request.url, origin);
  const boardId = parsed.searchParams.get('boardId')?.trim() || '';
  if (!boardId) return surfaceBad(400, 'MISSING_BOARD_ID', '缺少必填参数 boardId');
  if (parsed.searchParams.get('status') === '1') {
    const st = typeof nativeLive.getBoardStatus === 'function'
      ? nativeLive.getBoardStatus(boardId)
      : { boardId, attached: false, phase: 'idle', message: '', deviceId: '', deviceName: '', error: '' };
    return { status: 200, body: { ok: true, ...st } };
  }
  if (parsed.searchParams.get('stream') === 'mjpeg') {
    if (typeof nativeLive.subscribeFrames !== 'function') return surfaceBad(501, 'STREAM_UNSUPPORTED', '当前会话管理器不支持 MJPEG 推流');
    return createMjpegStreamDescriptor(nativeLive, boardId);
  }
  const force = parsed.searchParams.get('force') === '1';
  try {
    const frame = await nativeLive.captureFrame({ boardId, force });
    const inm = String(request.headers['if-none-match'] ?? '').trim();
    if (inm && (inm === frame.etag || inm === `"${frame.etag}"`)) {
      return { raw: true, status: 304, body: '', headers: { ETag: `"${frame.etag}"`, 'Cache-Control': 'no-store' } };
    }
    return {
      raw: true, status: 200, body: frame.buffer,
      headers: { 'Content-Type': frame.mime, ETag: `"${frame.etag}"`, 'Cache-Control': 'no-store', 'X-Miyoo-Frame-Hash': frame.etag },
    };
  } catch (err) {
    const e = /** @type {any} */ (err);
    return surfaceBad(e?.status ?? 500, e?.code ?? 'FRAME_CAPTURE_FAILED', e?.message || '画面帧采集失败');
  }
}

/** @param {{ boardId: string, body: any, loaded: any, findBoardContext: (data: any, id: string) => any }} opts */
function resolveLiveBoardTarget({ boardId, body, loaded, findBoardContext }) {
  if (isRunnerVirtualBoardId(boardId)) {
    const virtualRes = resolveVirtualRunnerNativeBoard(boardId, body.nativeTarget, loaded);
    if (virtualRes.error) return { error: virtualRes.error };
    return {
      board: virtualRes.board, service: null, device: undefined,
      viewport: virtualRes.viewport, route: virtualRes.route, scheme: virtualRes.scheme, params: virtualRes.params,
    };
  }
  const found = findBoardContext(loaded, boardId);
  if (!found.board) return { error: surfaceBad(404, 'BOARD_NOT_FOUND', `未找到画板: ${boardId}`) };
  return { ...found, viewport: undefined, route: undefined, scheme: undefined, params: undefined };
}

/** @param {Record<string, any>} ctx */
export async function handleNativeLiveRoute(ctx) {
  const { request, origin, rt, nativeLive, nativeSurfaces, parseJsonObject, readJsonBody, loadRuntimeSafe, findBoardContext } = ctx;
  if (!nativeLive) return surfaceBad(503, 'NATIVE_LIVE_UNAVAILABLE', '当前服务未启用实时原生模拟器');
  if (request.method === 'GET') return handleNativeLiveGet(request, origin, nativeLive);

  const { body, error } = await parseJsonObject(request, readJsonBody);
  if (error) return error;
  const boardId = typeof body.boardId === 'string' ? body.boardId.trim() : '';
  if (!boardId) return surfaceBad(400, 'INVALID_BOARD_ID', 'boardId 必须为非空字符串');
  const action = String(body.action ?? '').trim();

  try {
    if (action === 'attach') {
      const loaded = await loadRuntimeSafe(rt);
      const target = resolveLiveBoardTarget({ boardId, body, loaded, findBoardContext });
      if (target.error) return target.error;
      let overrideRoute = target.route;
      if (body.overrideRoute !== undefined && body.overrideRoute !== null && body.overrideRoute !== '') {
        overrideRoute = sanitizeOverrideRoute(body.overrideRoute);
        if (!overrideRoute) return surfaceBad(400, 'INVALID_OVERRIDE_ROUTE', 'overrideRoute 格式非法或包含危险字符');
      }
      let overrideScheme = target.scheme;
      if (body.overrideScheme !== undefined && body.overrideScheme !== null && body.overrideScheme !== '') {
        overrideScheme = sanitizeOverrideScheme(body.overrideScheme);
        if (!overrideScheme) return surfaceBad(400, 'INVALID_OVERRIDE_SCHEME', 'overrideScheme 格式非法或包含危险协议');
      }
      let params = target.params;
      if (body.params !== undefined && body.params !== null) {
        if (!isPlainObject(body.params)) return surfaceBad(400, 'INVALID_PARAMS', 'params 必须为 JSON 对象');
        params = sanitizeNativeParams(body.params) ?? undefined;
      }
      const surface = nativeSurfaces.describeBoard(target.board, { service: target.service, device: target.device });
      const res = await nativeLive.attach({
        board: target.board, viewport: target.viewport ?? surface?.viewport, forceReload: Boolean(body.forceReload),
        ...(overrideRoute ? { overrideRoute } : {}), ...(overrideScheme ? { overrideScheme } : {}), ...(params ? { params } : {}),
      });
      return { status: 200, body: res };
    }
    if (action === 'prewarm') {
      const loaded = await loadRuntimeSafe(rt);
      const target = resolveLiveBoardTarget({ boardId, body, loaded, findBoardContext });
      if (target.error) return target.error;
      const surface = nativeSurfaces.describeBoard(target.board, { service: target.service, device: target.device });
      if (typeof nativeLive.prewarm === 'function') {
        void disposeQuietly(() => nativeLive.prewarm({ board: target.board, viewport: target.viewport ?? surface?.viewport }));
      }
      const status = typeof nativeLive.getBoardStatus === 'function'
        ? nativeLive.getBoardStatus(boardId)
        : { boardId, attached: false, phase: 'idle', message: '', deviceId: '', deviceName: '', error: '' };
      return { status: 200, body: { ok: true, accepted: true, status } };
    }
    if (action === 'input') return { status: 200, body: await nativeLive.sendInput({ boardId, event: body.event }) };
    if (action === 'sync_tree') return { status: 200, body: await nativeLive.syncTree({ boardId, nativeSurfaces }) };
    if (action === 'detach') return { status: 200, body: nativeLive.detach({ boardId }) };
    return surfaceBad(400, 'INVALID_ACTION', `不支持的原生交互动作: ${action}`);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return surfaceBad(e?.status ?? 500, e?.code ?? 'NATIVE_LIVE_ERROR', e?.message || '原生实时会话操作失败', e?.manualGuides ? { manualGuides: e.manualGuides } : {});
  }
}

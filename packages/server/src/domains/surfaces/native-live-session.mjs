// @ts-check
import { spawn } from 'node:child_process';
import path from 'node:path';
import { disposeQuietly, formatErrorMessage, isExpectedErrorCode } from '@miyoo/schema/errors';
import { normalizeNativePlatform } from '@miyoo/schema/surface-model';
import { createIdbCompanionPool } from './idb-companion-client.mjs';
import { buildTargetSignature, createNativeDeviceDriver } from './native-live-device.mjs';
import {
  DEFAULT_IDLE_HIBERNATE_MS,
  DEVICE_ID_RE,
  FRAME_COALESCE_TTL_MS,
  IOS_LAUNCH_READY_MAX_WAIT_MS,
  IOS_LAUNCH_READY_POLL_MS,
  buildDynamicLaunchTarget,
  computeFrameEtag,
  createIdlePlatformState,
  delay,
  isMostlyBlankLiveFrame,
  makeDeviceError,
  makeNotAttachedError,
} from './native-live-helpers.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-redaction.mjs';
import { readImageDimensions } from './surface-capture.mjs';
import { autoPrepareSurface, cleanupSurfaceResources } from './surface-doctor.mjs';
import { makeLaunchError } from './surface-doctor-plans.mjs';

export { isMostlyBlankLiveFrame };

const autoPrepareDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (autoPrepareSurface);
const cleanupResourcesDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (cleanupSurfaceResources);
const makeLaunchErrorDynamic = /** @type {(msg: string, opts?: Record<string, any>) => Error} */ (makeLaunchError);
const readImageDimsDynamic = /** @type {(buf: Buffer) => { width: number, height: number }} */ (readImageDimensions);
const createCompanionPoolDynamic = /** @type {(opts: Record<string, any>) => any} */ (createIdbCompanionPool);

/**
 * 关闭指定平台关联的全部活跃画面流订阅，防止 detach 或切板后后台继续抓帧
 * @param {Map<() => void, string>} activeStreamClosers
 * @param {string | null} targetPlatform
 * @param {(err: unknown) => void} onCleanupErr
 */
function closeStreamClosersForPlatform(activeStreamClosers, targetPlatform, onCleanupErr) {
  for (const [closeSub, platform] of [...activeStreamClosers.entries()]) {
    if (targetPlatform !== null && platform !== targetPlatform) continue;
    activeStreamClosers.delete(closeSub);
    disposeQuietly(closeSub, onCleanupErr);
  }
}

/** @param {any} session */
function syncSessionViewerCount(session) {
  const attachedBase = session.attached !== false ? 1 : 0;
  const streams = Math.max(0, Number(session.streamCount) || 0);
  session.viewerCount = attachedBase + streams;
}

/** @param {(...args: unknown[]) => unknown} spawnImpl @param {{ trackProcess?: (...args: unknown[]) => unknown } | null} subprocessSupervisor */
function wrapNativeSpawn(spawnImpl, subprocessSupervisor) {
  if (!subprocessSupervisor) return spawnImpl;
  return (/** @type {unknown[]} */ ...callArgs) => {
    const child = spawnImpl(...callArgs);
    const opts = /** @type {{ detached?: boolean } | undefined} */ (callArgs[2]);
    subprocessSupervisor.trackProcess?.(child, { label: `native-live:${path.basename(String(callArgs[0] || 'child'))}`, kind: 'native-live', scope: 'server', detached: Boolean(opts?.detached) });
    return child;
  };
}

/**
 * 每平台单共享模拟器/真机实时交互会话管理器。
 * - 同一平台最多只维持 1 个活跃会话，切换画板时复用同一台设备并自动卸载前一画板；
 * - 帧抓取合并并发请求、按 SHA-1 ETag 支持 304 零字节响应；
 * - 开机/启动过程按平台去重并在后台完成，不因客户端失焦取消而被中止；
 * - 空闲超过 `idleHibernateMs` 自动断开并关闭模拟器（绝不关闭物理 USB 真机）。
 * @param {{
 *   execFileImpl?: any,
 *   spawnImpl?: any,
 *   companionPool?: any,
 *   subprocessSupervisor?: { trackProcess?: (...args: unknown[]) => unknown } | null,
 *   idleHibernateMs?: number,
 *   checkIntervalMs?: number,
 *   waitReadyTimeoutMs?: number,
 *   waitReadyPollMs?: number,
 *   frameReadyCheck?: ((frame: any, session: any) => boolean | Promise<boolean>),
 * }} [options]
 */
export function createNativeLiveSessionManager({
  execFileImpl, spawnImpl = spawn, companionPool, subprocessSupervisor = null,
  idleHibernateMs = DEFAULT_IDLE_HIBERNATE_MS, checkIntervalMs = 60_000,
  waitReadyTimeoutMs, waitReadyPollMs = IOS_LAUNCH_READY_POLL_MS, frameReadyCheck,
} = {}) {
  /** @type {Map<string, any>} */
  const sessionsByPlatform = new Map();
  /** @type {Map<string, string>} */
  const lastLaunchedSignatureByDevice = new Map();
  /** @type {Map<string, any>} */
  const platformStates = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inflightBootByPlatform = new Map();
  /** @type {Map<string, { targetSignature: string, promise: Promise<any> }>} */
  const inflightAttachByPlatform = new Map();
  /** @type {Map<string, string>} */
  const boardTargetState = new Map();
  const iosCompanion = companionPool !== undefined ? companionPool : (execFileImpl ? null : createCompanionPoolDynamic({ spawnImpl: wrapNativeSpawn(spawnImpl, subprocessSupervisor) }));
  /** @type {Map<() => void, string>} */
  const activeStreamClosers = new Map();
  /** @param {string} label @returns {(err: unknown) => void} */
  const reportCleanup = label => err => {
    if (!isExpectedErrorCode(err, ['ENOENT', 'ESRCH'])) console.error(`[miyoo-native-live] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(err))}`);
  };
  /** @param {string} label @param {unknown} err */
  const logQuiet = (label, err) => {
    if (!isExpectedErrorCode(err, ['ENOENT', 'ENOTDIR']) && typeof (/** @type {any} */ (err)?.code) !== 'number') {
      console.error(`[miyoo-native-live] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(err))}`);
    }
  };
  let disposed = false;

  /** @param {string} platform @param {Record<string, any>} patch */
  const setPlatformState = (platform, patch) => {
    const next = { ...(platformStates.get(platform) ?? createIdlePlatformState(platform)), ...patch, platform, updatedAt: Date.now() };
    platformStates.set(platform, next);
    return next;
  };
  /** @param {string} platform */
  const getPlatformState = platform => ({ ...(platformStates.get(platform) ?? createIdlePlatformState(platform)) });
  const getAllPlatformStates = () => ({ ios: getPlatformState('ios'), android: getPlatformState('android'), harmony: getPlatformState('harmony') });

  /** @type {ReturnType<typeof setInterval> | null} */
  let hibernateTimer = null;
  if (Number.isFinite(idleHibernateMs) && idleHibernateMs > 0 && Number.isFinite(checkIntervalMs) && checkIntervalMs > 0) {
    hibernateTimer = setInterval(() => {
      if (disposed) return;
      const now = Date.now();
      for (const [platform, session] of sessionsByPlatform) {
        if (session.viewerCount > 0) continue;
        if (inflightBootByPlatform.has(platform) || inflightAttachByPlatform.has(platform)) continue;
        if (now - session.lastActivityAt < idleHibernateMs) continue;
        sessionsByPlatform.delete(platform);
        lastLaunchedSignatureByDevice.delete(session.deviceId);
        setPlatformState(platform, { phase: 'idle', message: '', error: '' });
        if (platform === 'ios') void disposeQuietly(() => iosCompanion?.resetTarget?.(session.deviceId), reportCleanup('休眠重置伴生连接失败'));
        void disposeQuietly(() => cleanupResourcesDynamic({ surface: platform, deviceId: session.deviceId, execFileImpl }), reportCleanup('休眠清理模拟器失败'));
      }
    }, checkIntervalMs);
    hibernateTimer.unref?.();
  }

  /** @param {string} boardId */
  function findSessionByBoardId(boardId) {
    for (const session of sessionsByPlatform.values()) {
      if (session.boardId === boardId && session.attached !== false) return session;
    }
    return null;
  }

  /** @param {string} platform @param {{ preferredDeviceId?: string, bundleId?: string }} [opts] */
  function runSharedBoot(platform, { preferredDeviceId, bundleId } = {}) {
    const existing = inflightBootByPlatform.get(platform);
    if (existing) return existing;
    const label = platform === 'ios' ? 'iOS' : 'Android';
    /** @param {any} u */
    const onPhase = u => setPlatformState(platform, { phase: u.phase || 'booting_simulator', deviceId: u.deviceId || '', deviceName: u.deviceName || '', bundleId: bundleId || '', message: u.message || '', error: '' });
    setPlatformState(platform, { phase: 'booting_simulator', deviceId: preferredDeviceId || '', deviceName: '', bundleId: bundleId || '', message: `正在准备 ${label} 模拟器…`, error: '' });
    const task = (async () => {
      try {
        const prep = await autoPrepareDynamic({ surface: platform, deviceId: preferredDeviceId, bundleId, onPhase, execFileImpl, spawnImpl });
        if (!prep.ok || !prep.device?.id) {
          throw makeDeviceError(prep.message || `未找到可用 ${label} 模拟器`, prep.manualGuides ?? [], { code: prep.status === 'boot_timeout' ? 'BOOT_TIMEOUT' : 'DEVICE_UNAVAILABLE' });
        }
        if (platform === 'ios' && prep.action === 'booted_ios_simulator') {
          await disposeQuietly(() => iosCompanion?.resetTarget?.(prep.device.id), reportCleanup('重置新启动模拟器连接失败'));
          lastLaunchedSignatureByDevice.delete(prep.device.id);
        }
        const name = prep.device.name || prep.device.id;
        setPlatformState(platform, { deviceId: prep.device.id, deviceName: name, error: '' });
        return { id: prep.device.id, name, action: prep.action, freshlyBooted: prep.action === 'booted_ios_simulator' || prep.action === 'booted_android_emulator' };
      } catch (err) {
        const errMsg = redactHeadersAndSecrets(formatErrorMessage(err, '模拟器启动失败'));
        setPlatformState(platform, { phase: 'error', message: errMsg, error: errMsg });
        throw err;
      } finally { inflightBootByPlatform.delete(platform); }
    })();
    inflightBootByPlatform.set(platform, task);
    return task;
  }

  const deviceDriver = createNativeDeviceDriver({
    execFileImpl, spawnImpl, iosCompanion, setPlatformState,
    getInflightBoot: platform => inflightBootByPlatform.get(platform),
    runSharedBoot, lastLaunchedSignatureByDevice, logQuiet, reportCleanup,
  });

  /** @param {{ boardId?: string, force?: boolean }} [opts] */
  async function captureFrame({ boardId, force = false } = {}) {
    const session = findSessionByBoardId(boardId ?? '');
    if (!session) throw makeNotAttachedError(boardId ?? '');
    const now = Date.now();
    session.lastActivityAt = now;
    if (!force && !session.dirty && session.lastFrameBuf && now - session.lastCapturedAt < FRAME_COALESCE_TTL_MS) {
      return { buffer: session.lastFrameBuf, mime: session.lastFrameMime, etag: session.lastFrameEtag, pixelSize: session.pixelSize };
    }
    if (session.inflightCapture) return session.inflightCapture;
    session.inflightCapture = (async () => {
      const { buffer, mime } = await deviceDriver.captureRawFrame(session);
      if (!buffer?.length) throw new Error('模拟器返回了空画面帧');
      try {
        const dims = readImageDimsDynamic(buffer);
        session.pixelSize = { w: dims.width, h: dims.height };
      } catch (err) { logQuiet('解析画面尺寸失败，沿用上次尺寸', err); }
      const etag = computeFrameEtag(buffer);
      session.lastFrameBuf = buffer;
      session.lastFrameMime = mime;
      session.lastFrameEtag = etag;
      session.lastCapturedAt = Date.now();
      session.dirty = false;
      return { buffer, mime, etag, pixelSize: session.pixelSize };
    })();
    try { return await session.inflightCapture; } finally { session.inflightCapture = null; }
  }

  /** @param {any} session */
  async function waitForReadyLaunchFrame(session) {
    const maxWaitMs = Number.isFinite(waitReadyTimeoutMs) && (/** @type {number} */ (waitReadyTimeoutMs)) > 0 ? /** @type {number} */ (waitReadyTimeoutMs) : IOS_LAUNCH_READY_MAX_WAIT_MS;
    const pollMs = Number.isFinite(waitReadyPollMs) && waitReadyPollMs >= 0 ? waitReadyPollMs : IOS_LAUNCH_READY_POLL_MS;
    const deadline = Date.now() + maxWaitMs;
    let lastFrame = null;
    while (true) {
      let frame = null;
      try { frame = await captureFrame({ boardId: session.boardId, force: true }); } catch (err) { logQuiet('等待首帧采样失败', err); }
      if (frame) {
        lastFrame = frame;
        let ready = false;
        if (typeof frameReadyCheck === 'function') {
          try { ready = Boolean(await Promise.resolve(frameReadyCheck(frame, session))); } catch (err) { logQuiet('frameReadyCheck 回调异常', err); }
        } else ready = !isMostlyBlankLiveFrame(frame.buffer, frame.mime);
        if (ready) return frame;
      }
      if (Date.now() >= deadline) return lastFrame;
      if (pollMs > 0) await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }
  }

  /** @param {Record<string, any>} [opts] */
  async function attach({ board, viewport, forceReload = false, overrideRoute, overrideScheme, params } = {}) {
    const boardId = typeof board?.id === 'string' ? board.id.trim() : '';
    if (!boardId) throw new TypeError('attach 缺少 board.id');
    const platform = normalizeNativePlatform(board?.source?.platform, 'ios');
    const preferredDeviceId = board?.source?.liveAttach?.deviceId ?? undefined;
    const dynamicTarget = buildDynamicLaunchTarget({ source: board?.source ?? {}, overrideRoute, overrideScheme, params });
    const effectiveBoard = dynamicTarget.hasDynamicOverride
      ? { ...board, source: { ...board?.source, ...(dynamicTarget.route ? { route: dynamicTarget.route } : {}), ...(dynamicTarget.scheme ? { scheme: dynamicTarget.scheme } : {}) } }
      : board;
    const { bundleOrApp, targetSignature } = buildTargetSignature(effectiveBoard, boardId, dynamicTarget);
    boardTargetState.set(boardId, platform);
    const existingAttach = inflightAttachByPlatform.get(platform);
    if (!forceReload && existingAttach && existingAttach.targetSignature === targetSignature) return existingAttach.promise;
    const runAttach = async () => {
      const device = await deviceDriver.ensureDeviceOnline(platform, preferredDeviceId, { bundleId: bundleOrApp }).catch(err => {
        setPlatformState(platform, { phase: 'error', message: err?.message || '模拟器启动失败', error: err?.message || '模拟器启动失败' });
        throw err;
      });
      // 与 simctl launch 并行预热 idb_companion 连接，首帧就绪时可立即抓帧
      if (platform === 'ios' && iosCompanion?.isAvailable?.() && typeof iosCompanion.warmup === 'function') {
        void disposeQuietly(() => iosCompanion.warmup(device.id), reportCleanup('预热 idb_companion 失败'));
      }
      const logicalViewport = {
        w: Number(viewport?.w ?? board?.w) > 0 ? Number(viewport?.w ?? board?.w) : 393,
        h: Number(viewport?.h ?? board?.h) > 0 ? Number(viewport?.h ?? board?.h) : 852,
      };
      const existing = sessionsByPlatform.get(platform);
      const isSameDevice = existing && existing.deviceId === device.id;
      if (existing && (existing.boardId !== boardId || !isSameDevice)) {
        closeStreamClosersForPlatform(activeStreamClosers, platform, reportCleanup('关闭旧画板订阅失败'));
        existing.streamCount = 0;
      }
      const previousSig = lastLaunchedSignatureByDevice.get(device.id);
      const isWarmTarget = !forceReload && !device.freshlyBooted && ((isSameDevice && existing.targetSignature === targetSignature) || previousSig === targetSignature);
      const isTargetChanged = Boolean(forceReload || !isWarmTarget);
      const session = isSameDevice ? existing : {
        boardId, platform, deviceId: device.id, deviceName: device.name, targetSignature, logicalViewport,
        presentation: dynamicTarget.presentation,
        pixelSize: { w: logicalViewport.w * 3, h: logicalViewport.h * 3 },
        lastTapPx: { x: Math.round(logicalViewport.w * 1.5), y: Math.round(logicalViewport.h * 1.5) },
        lastFrameBuf: null, lastFrameMime: 'image/jpeg', lastFrameEtag: null, lastCapturedAt: 0,
        dirty: true, inflightCapture: null, attached: true, streamCount: 0, viewerCount: 1, lastActivityAt: Date.now(),
      };
      Object.assign(session, {
        boardId, targetSignature, logicalViewport, presentation: dynamicTarget.presentation,
        attached: true, lastActivityAt: Date.now(), dirty: true,
      });
      syncSessionViewerCount(session);
      sessionsByPlatform.set(platform, session);
      const launchMeta = await deviceDriver.navigateOrLaunch(session, effectiveBoard, isTargetChanged, {
        freshlyBooted: Boolean(device.freshlyBooted), forceReload: Boolean(forceReload), launchParams: dynamicTarget.params,
      }).catch(err => {
        const msg = err?.message || '打开目标应用失败';
        setPlatformState(platform, { phase: 'error', deviceId: session.deviceId, deviceName: session.deviceName, bundleId: bundleOrApp, message: msg, error: msg });
        throw err;
      });
      const shouldWaitReady = Boolean(session.platform === 'ios' && launchMeta?.needsReadyWait && (!execFileImpl || waitReadyTimeoutMs !== undefined || typeof frameReadyCheck === 'function'));
      let frame = null;
      if (shouldWaitReady) frame = await waitForReadyLaunchFrame(session);
      else try { frame = await captureFrame({ boardId, force: true }); } catch (err) { logQuiet('附着后首帧抓取失败', err); }
      setPlatformState(platform, { phase: 'streaming', deviceId: session.deviceId, deviceName: session.deviceName, bundleId: bundleOrApp, message: '', error: '' });
      return {
        ok: true, phase: 'streaming', boardId, platform, deviceId: session.deviceId, deviceName: session.deviceName,
        ...(dynamicTarget.presentation ? { presentation: dynamicTarget.presentation } : {}),
        ...(dynamicTarget.route ? { route: dynamicTarget.route } : {}),
        ...(dynamicTarget.scheme ? { scheme: dynamicTarget.scheme } : {}),
        warmReconnect: !isTargetChanged && !device.freshlyBooted,
        logicalViewport: session.logicalViewport, pixelSize: session.pixelSize, hasFrame: Boolean(frame), ...(frame ? { frameEtag: frame.etag } : {}),
      };
    };
    const promise = runAttach();
    inflightAttachByPlatform.set(platform, { targetSignature, promise });
    try { return await promise; } finally {
      if (inflightAttachByPlatform.get(platform)?.promise === promise) inflightAttachByPlatform.delete(platform);
    }
  }

  /** @param {Record<string, any>} [opts] */
  function prewarm({ board, viewport } = {}) {
    if (disposed) return Promise.resolve({ ok: false, accepted: false, reason: 'disposed' });
    const boardId = typeof board?.id === 'string' ? board.id.trim() : '';
    if (!boardId) return Promise.resolve({ ok: false, accepted: false, reason: 'invalid_board' });
    const platform = normalizeNativePlatform(board?.source?.platform, 'ios');
    const st = getPlatformState(platform);
    const { targetSignature } = buildTargetSignature(board, boardId);
    const existing = sessionsByPlatform.get(platform);
    if (inflightBootByPlatform.has(platform) || inflightAttachByPlatform.has(platform)
      || st.phase === 'booting_simulator' || st.phase === 'launching_app' || st.phase === 'streaming'
      || (existing && existing.targetSignature === targetSignature)) {
      return Promise.resolve({ ok: true, accepted: true, reused: true, boardId, platform, status: st });
    }
    return attach({ board, viewport });
  }

  /** @param {{ boardId?: string, event?: Record<string, any> }} [opts] */
  async function sendInput({ boardId, event } = {}) {
    const session = findSessionByBoardId(boardId ?? '');
    if (!session) throw makeNotAttachedError(boardId ?? '');
    if (!event || typeof event !== 'object') throw new Error('无效的输入事件');
    session.lastActivityAt = Date.now();
    session.lastInputAt = session.lastActivityAt;
    return deviceDriver.sendDeviceInput(session, event);
  }

  /** @param {{ boardId?: string, nativeSurfaces?: any }} [opts] */
  async function syncTree({ boardId, nativeSurfaces } = {}) {
    const session = findSessionByBoardId(boardId ?? '');
    if (!session) throw makeNotAttachedError(boardId ?? '');
    session.lastActivityAt = Date.now();
    const tree = await deviceDriver.dumpUiTree(session);
    if (tree && nativeSurfaces?.setUiTree) nativeSurfaces.setUiTree(boardId, tree, { version: Date.now() });
    return { ok: true, boardId, uiTree: tree, nodeCount: tree?.nodes?.length ?? 0 };
  }

  /** @param {{ boardId?: string, onFrame?: (buf: Buffer, mime: string, etag: string) => void, onError?: (err: unknown) => void }} [opts] */
  function subscribeFrames({ boardId, onFrame, onError } = {}) {
    const session = findSessionByBoardId(boardId ?? '');
    if (!session) throw makeNotAttachedError(boardId ?? '');
    let closed = false;
    /** @type {any} */
    let streamHandle = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let pollTimer = null;
    let lastPushedEtag = '';
    session.streamCount = (session.streamCount || 0) + 1;
    syncSessionViewerCount(session);
    session.lastActivityAt = Date.now();
    /** @param {Buffer} buffer @param {string} [mime] */
    const emitFrame = (buffer, mime = 'image/jpeg') => {
      if (closed || !buffer?.length) return;
      const etag = computeFrameEtag(buffer);
      Object.assign(session, { lastActivityAt: Date.now(), lastFrameBuf: buffer, lastFrameMime: mime, lastFrameEtag: etag, lastCapturedAt: Date.now(), dirty: false });
      if (etag === lastPushedEtag) return;
      lastPushedEtag = etag;
      onFrame?.(buffer, mime, etag);
    };
    const startFallbackLoop = () => {
      if (closed) return;
      const tick = async () => {
        if (closed) return;
        try { const f = await captureFrame({ boardId, force: true }); emitFrame(f.buffer, f.mime); } catch (err) { if (!closed) onError?.(err); }
        if (!closed) {
          pollTimer = setTimeout(tick, Date.now() - (session.lastInputAt || 0) < 2500 ? 120 : 300);
          pollTimer.unref?.();
        }
      };
      void tick();
    };
    const closeSub = () => {
      if (closed) return;
      closed = true;
      activeStreamClosers.delete(closeSub);
      session.streamCount = Math.max(0, (session.streamCount || 1) - 1);
      syncSessionViewerCount(session);
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      disposeQuietly(() => streamHandle?.close?.(), reportCleanup('关闭 MJPEG 流失败'));
      streamHandle = null;
    };
    activeStreamClosers.set(closeSub, session.platform);
    // 先立即推送首帧，确保静止屏幕也能 <100ms 出画面
    void Promise.resolve(disposeQuietly(() => captureFrame({ boardId, force: true }).then(f => emitFrame(f.buffer, f.mime)), err => { if (!closed) logQuiet('订阅首帧抓取失败', err); })).finally(async () => {
      if (closed) return;
      if (session.platform === 'ios' && typeof iosCompanion?.openMjpegStream === 'function' && iosCompanion.isAvailable?.()) {
        try {
          streamHandle = await iosCompanion.openMjpegStream(session.deviceId, {
            fps: 24, quality: 0.62, scaleFactor: 0.5, onFrame: (/** @type {Buffer} */ buf) => emitFrame(buf, 'image/jpeg'),
            onError: () => { if (!closed) { streamHandle = null; startFallbackLoop(); } },
          });
          return;
        } catch (err) { logQuiet('打开 MJPEG 流失败，回退轮询', err); }
      }
      startFallbackLoop();
    });
    return closeSub;
  }

  /** @param {{ boardId?: string }} [opts] */
  function detach({ boardId } = {}) {
    for (const [platform, session] of sessionsByPlatform) {
      if (session.boardId === boardId && session.attached !== false) {
        if (inflightBootByPlatform.has(platform) || inflightAttachByPlatform.has(platform)) {
          return { ok: true, detached: false, keptBooting: true, platform, deviceId: session.deviceId };
        }
        session.attached = false;
        closeStreamClosersForPlatform(activeStreamClosers, platform, reportCleanup('关闭订阅失败'));
        session.streamCount = 0;
        session.viewerCount = 0;
        session.lastActivityAt = Date.now();
        return { ok: true, detached: true, platform, deviceId: session.deviceId };
      }
    }
    return { ok: true, detached: false };
  }

  /** @param {{ platform?: string, deviceId?: string, bundleId?: string }} [opts] */
  async function startSimulator({ platform, deviceId, bundleId } = {}) {
    if (platform !== 'ios' && platform !== 'android') throw makeLaunchErrorDynamic(`不支持启动的平台：${String(platform)}`, { code: 'INVALID_PLATFORM', status: 400 });
    const preferredDeviceId = deviceId && DEVICE_ID_RE.test(deviceId) ? deviceId : undefined;
    const device = await runSharedBoot(platform, { preferredDeviceId, bundleId });
    setPlatformState(platform, { phase: 'idle', deviceId: device.id, deviceName: device.name, message: '', error: '' });
    return { ok: true, platform, device };
  }

  /** @param {{ platform?: string, deviceId?: string }} [opts] */
  async function stopSimulator({ platform, deviceId } = {}) {
    if (platform !== 'ios' && platform !== 'android') throw makeLaunchErrorDynamic(`不支持停止的平台：${String(platform)}`, { code: 'INVALID_PLATFORM', status: 400 });
    const res = await cleanupResourcesDynamic({ surface: platform, deviceId, execFileImpl });
    for (const stopped of res.stopped ?? []) {
      lastLaunchedSignatureByDevice.delete(stopped.id);
      if (sessionsByPlatform.get(platform)?.deviceId === stopped.id) sessionsByPlatform.delete(platform);
      if (platform === 'ios') await disposeQuietly(() => iosCompanion?.resetTarget?.(stopped.id), reportCleanup('停止模拟器后重置伴生连接失败'));
    }
    setPlatformState(platform, { phase: 'idle', message: '', error: '' });
    return res;
  }

  /** @param {string} boardId */
  function getBoardStatus(boardId) {
    const active = findSessionByBoardId(boardId);
    const platform = active?.platform ?? boardTargetState.get(boardId) ?? null;
    if (!platform) return { boardId, attached: false, phase: 'idle', message: '', deviceId: '', deviceName: '', error: '' };
    const st = getPlatformState(platform);
    return {
      boardId, attached: Boolean(active), platform, phase: st.phase, message: st.message,
      deviceId: st.deviceId || active?.deviceId || '', deviceName: st.deviceName || active?.deviceName || '',
      bundleId: st.bundleId || '', error: st.error, updatedAt: st.updatedAt,
      ...(active?.presentation ? { presentation: active.presentation } : {}),
    };
  }

  return {
    attach, prewarm, captureFrame, subscribeFrames, sendInput, syncTree, detach,
    startSimulator, stopSimulator, getPlatformState, getAllPlatformStates, getBoardStatus,
    getActiveSessions: () => [...sessionsByPlatform.values()].filter(s => s.attached !== false).map(s => ({
      boardId: s.boardId, platform: s.platform, deviceId: s.deviceId, deviceName: s.deviceName, lastActivityAt: s.lastActivityAt,
    })),
    hasCachedSession: (/** @type {string} */ platform) => sessionsByPlatform.has(platform),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (hibernateTimer) { clearInterval(hibernateTimer); hibernateTimer = null; }
      closeStreamClosersForPlatform(activeStreamClosers, null, reportCleanup('关闭订阅失败'));
      sessionsByPlatform.clear(); lastLaunchedSignatureByDevice.clear(); platformStates.clear();
      inflightBootByPlatform.clear(); inflightAttachByPlatform.clear(); boardTargetState.clear();
      disposeQuietly(() => iosCompanion?.dispose?.(), reportCleanup('释放 idb_companion 池失败'));
    },
  };
}

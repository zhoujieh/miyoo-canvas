// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { isPageTokenError, projectUrl, refreshPageToken, withPageTokenHeaders } from '../canvas/project-path.mjs';
import {
  NATIVE_BURST_POLL_MS,
  NATIVE_IDLE_POLL_MS,
  NATIVE_LIVE_LAUNCH_EVENT,
  NATIVE_LIVE_RELOAD_EVENT,
  NATIVE_LIVE_TREE_UPDATED_EVENT,
  NATIVE_PHASE_POLL_MS,
  NATIVE_SIM_CHANGED_EVENT,
  consumePendingNativeLaunch,
  createMjpegChunkParser,
  setLatestLiveUiTree,
} from './native-live-model.mjs';

const NATIVE_NOTIFY_PHASES = new Set(['idle', 'booting_simulator', 'launching_app', 'live', 'error']);
const IDLE_ATTACH = /** @type {{ phase: string, message: string, deviceName: string, error: string }} */ (Object.freeze({
  phase: 'idle',
  message: '',
  deviceName: '',
  error: '',
}));

/**
 * 发起带页面令牌的 `/api/native-live` 请求；服务端重启导致 403 `PAGE_TOKEN_INVALID` 时自动续签并重试 1 次。
 * @param {string} subpath
 * @param {{ method?: string, headers?: Record<string, string>, body?: string, keepalive?: boolean, signal?: AbortSignal }} [opts]
 */
async function fetchNativeLiveWithRefresh(subpath, { method = 'GET', headers = {}, body, keepalive = false, signal } = {}) {
  const url = projectUrl(subpath);
  const run = () => fetch(url, {
    method,
    headers: withPageTokenHeaders(headers),
    ...(body !== undefined ? { body } : {}),
    keepalive,
    signal,
  });
  const res = await run();
  if (keepalive || res.status !== 403) return res;
  const payload = await res.clone().json().then((/** @type {any} */ v) => v, () => null);
  if (!isPageTokenError(res.status, payload)) return res;
  const refreshed = await refreshPageToken();
  return refreshed ? run() : res;
}

export function postNativeLive(/** @type {any} */ body, /** @type {any} */ { keepalive = false, signal } = {}) {
  return fetchNativeLiveWithRefresh('/api/native-live', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive,
    signal,
  });
}

/** @param {any} params */
function createNativeFrameStreamers({ boardId, etagRef, burstUntilRef, paintJpegBytes, signal, isCancelled, setTimer }) {
  async function pollFrame() {
    if (isCancelled()) return;
    try {
      const res = await fetchNativeLiveWithRefresh(
        `/api/native-live?boardId=${encodeURIComponent(boardId)}`,
        { method: 'GET', headers: etagRef.current ? { 'If-None-Match': `"${etagRef.current}"` } : {}, signal },
      );
      if (!isCancelled() && res.status === 200) {
        const nextEtag = res.headers.get('X-Miyoo-Frame-Hash') || res.headers.get('ETag')?.replace(/^"|"$/g, '') || '';
        const buf = new Uint8Array(await res.arrayBuffer());
        if (!isCancelled() && buf.byteLength > 0) {
          etagRef.current = nextEtag;
          void paintJpegBytes(buf, isCancelled);
        }
      }
    } catch { /* 设备暂忙或已取消，静默保留当前画面帧 */ }
    if (!isCancelled()) {
      const waitMs = Date.now() < burstUntilRef.current ? NATIVE_BURST_POLL_MS : NATIVE_IDLE_POLL_MS;
      setTimer(setTimeout(pollFrame, waitMs));
    }
  }

  async function startMjpegStream() {
    try {
      const res = await fetchNativeLiveWithRefresh(
        `/api/native-live?boardId=${encodeURIComponent(boardId)}&stream=mjpeg`,
        { method: 'GET', signal },
      );
      if (!res.ok || !res.body?.getReader) {
        if (!isCancelled()) void pollFrame();
        return;
      }
      const reader = res.body.getReader();
      const parser = createMjpegChunkParser((/** @type {any} */ frame) => {
        if (!isCancelled()) void paintJpegBytes(frame, isCancelled);
      });
      for (;;) {
        const { value, done } = await reader.read();
        if (done || isCancelled()) break;
        if (value?.length) parser.push(value);
      }
      if (!isCancelled()) void pollFrame();
    } catch (err) {
      if (!isCancelled() && /** @type {any} */ (err)?.name !== 'AbortError') void pollFrame();
    }
  }

  return { startMjpegStream };
}

/** @param {any} params */
function startNativeStreamSession(params) {
  const {
    boardId,
    nativeTarget,
    pendingLaunch,
    forceReload,
    etagRef,
    burstUntilRef,
    paintJpegBytes,
    setAttach,
    onCleanupFlush,
    sessionStopRef,
  } = params;

  let cancelled = false;
  let attachSettled = false;
  let timer = 0;
  let phaseTimer = 0;
  const controller = new AbortController();
  const isCancelled = () => cancelled;
  const stopLocalStream = () => {
    cancelled = true;
    clearTimeout(timer);
    clearTimeout(phaseTimer);
    controller.abort();
  };
  if (sessionStopRef) sessionStopRef.current = stopLocalStream;
  const { startMjpegStream } = createNativeFrameStreamers({
    boardId, etagRef, burstUntilRef, paintJpegBytes, signal: controller.signal, isCancelled, setTimer: (/** @type {any} */ t) => { timer = t; },
  });

  async function pollAttachPhase() {
    if (cancelled || attachSettled) return;
    try {
      const res = await fetchNativeLiveWithRefresh(
        `/api/native-live?boardId=${encodeURIComponent(boardId)}&status=1`,
        { method: 'GET', signal: controller.signal },
      );
      if (!cancelled && !attachSettled && res.ok) {
        const data = await res.json().then((/** @type {any} */ v) => v, () => null);
        if (!cancelled && !attachSettled && data && (data.phase === 'booting_simulator' || data.phase === 'launching_app')) {
          setAttach((/** @type {any} */ prev) => ({
            ...prev,
            phase: data.phase,
            deviceName: data.deviceName ? String(data.deviceName) : prev.deviceName,
            message: data.message ? String(data.message) : prev.message,
          }));
        }
      }
    } catch { /* 状态查询失败不影响主附着流程 */ }
    if (!cancelled && !attachSettled) phaseTimer = setTimeout(pollAttachPhase, NATIVE_PHASE_POLL_MS);
  }

  phaseTimer = setTimeout(pollAttachPhase, 250);
  void postNativeLive(
    {
      action: 'attach',
      boardId,
      ...(nativeTarget ? { nativeTarget } : {}),
      ...(forceReload ? { forceReload: true } : {}),
      ...(pendingLaunch?.overrideRoute ? { overrideRoute: pendingLaunch.overrideRoute } : {}),
      ...(pendingLaunch?.overrideScheme ? { overrideScheme: pendingLaunch.overrideScheme } : {}),
      ...(pendingLaunch?.params ? { params: pendingLaunch.params } : {}),
    },
    { signal: controller.signal },
  )
    .then(async (/** @type {any} */ res) => {
      attachSettled = true;
      clearTimeout(phaseTimer);
      if (cancelled) return;
      if (res.ok) {
        const payload = await res.json().then((/** @type {any} */ v) => v, () => null);
        if (cancelled) return;
        setAttach((/** @type {any} */ prev) => ({
          ...prev,
          phase: 'live',
          message: '',
          error: '',
          deviceName: payload?.deviceName ? String(payload.deviceName) : prev.deviceName,
        }));
        void startMjpegStream();
        return;
      }
      let message = '共享模拟器连接失败';
      try {
        const payload = await res.json();
        if (payload?.message) message = String(payload.message);
      } catch { /* 保持默认文案 */ }
      if (!cancelled) setAttach((/** @type {any} */ prev) => ({ ...prev, phase: 'error', error: message }));
    })
    .catch((/** @type {any} */ err) => {
      attachSettled = true;
      clearTimeout(phaseTimer);
      if (cancelled || err?.name === 'AbortError') return;
      setAttach((/** @type {any} */ prev) => ({
        ...prev,
        phase: 'error',
        error: err?.message ? String(err.message) : '共享模拟器连接失败',
      }));
    });

  return () => {
    const wasCancelled = cancelled;
    stopLocalStream();
    if (sessionStopRef?.current === stopLocalStream) sessionStopRef.current = null;
    onCleanupFlush();
    // 仅在已完成附着进入实时流且非外部停机中止后才通知 detach；开机/启动中失焦不中断后台开机
    if (attachSettled && !wasCancelled) {
      void disposeQuietly(postNativeLive({ action: 'detach', boardId }, { keepalive: true }));
    }
  };
}

/** @param {any} params */
function bindNativeLiveWindowEvents({ boardId, platform, liveActive, metaRef, sessionStopRef, resetLiveCanvas, setRetryNonce, setLiveUiTree, setAttach }) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
  const myPlatform = platform ? String(platform).toLowerCase() : '';
  const onLaunch = (/** @type {any} */ event) => {
    if (event?.detail?.boardId !== boardId) return;
    const d = event.detail;
    metaRef.current.pendingLaunch = {
      ...(d.overrideRoute ? { overrideRoute: d.overrideRoute } : {}),
      ...(d.overrideScheme ? { overrideScheme: d.overrideScheme } : {}),
      ...(d.params && typeof d.params === 'object' ? { params: d.params } : {}),
      ...(d.presentation ? { presentation: d.presentation } : {}),
    };
    if (!liveActive) return;
    metaRef.current.forceReloadNext = true;
    setRetryNonce((/** @type {any} */ n) => n + 1);
  };
  const onReload = (/** @type {any} */ event) => {
    if (event?.detail?.boardId !== boardId || !liveActive) return;
    event.detail.handled = true;
    metaRef.current.forceReloadNext = event.detail?.forceReload !== false;
    resetLiveCanvas();
    setRetryNonce((/** @type {any} */ n) => n + 1);
  };
  const onTreeUpdated = (/** @type {any} */ event) => {
    if (event?.detail?.boardId !== boardId || !event?.detail?.uiTree) return;
    setLatestLiveUiTree(boardId, event.detail.uiTree);
    setLiveUiTree(event.detail.uiTree);
  };
  const onSimChanged = (/** @type {any} */ event) => {
    if (event?.detail?.action !== 'stop') return;
    const stoppedPlatform = event.detail?.platform ? String(event.detail.platform).toLowerCase() : '';
    if (stoppedPlatform && myPlatform && stoppedPlatform !== myPlatform) return;
    sessionStopRef?.current?.();
    if (sessionStopRef) sessionStopRef.current = null;
    resetLiveCanvas();
    setAttach(IDLE_ATTACH);
  };
  window.addEventListener(NATIVE_LIVE_LAUNCH_EVENT, onLaunch);
  window.addEventListener(NATIVE_LIVE_RELOAD_EVENT, onReload);
  window.addEventListener(NATIVE_LIVE_TREE_UPDATED_EVENT, onTreeUpdated);
  window.addEventListener(NATIVE_SIM_CHANGED_EVENT, onSimChanged);
  return () => {
    window.removeEventListener(NATIVE_LIVE_LAUNCH_EVENT, onLaunch);
    window.removeEventListener(NATIVE_LIVE_RELOAD_EVENT, onReload);
    window.removeEventListener(NATIVE_LIVE_TREE_UPDATED_EVENT, onTreeUpdated);
    window.removeEventListener(NATIVE_SIM_CHANGED_EVENT, onSimChanged);
  };
}

/**
 * 管理原生共享模拟器的附着状态机、MJPEG 实时流、轮询降级、窗口自定义事件与控件树同步。
 * @param {any} params
 */
export function useNativeLiveStream({
  board,
  liveActive,
  inspectActive,
  nativeTarget,
  frameCache,
  burstUntilRef,
  flushPendingTextRef,
  markBurstRef,
}) {
  const [attach, setAttach] = useState(IDLE_ATTACH);
  const [liveUiTree, setLiveUiTree] = useState(/** @type {any} */ (null));
  const [retryNonce, setRetryNonce] = useState(0);

  const { etagRef, bumpEpoch, resetLiveCanvas, snapshotCanvasOnIdle, paintJpegBytes } = frameCache;

  const sessionStopRef = useRef(/** @type {(() => void) | null} */ (null));
  const metaRef = useRef(/** @type {any} */ ({
    forceReloadNext: false,
    pendingLaunch: null,
    prevPhase: 'idle',
    nativeTarget,
  }));
  metaRef.current.nativeTarget = nativeTarget;
  const nativeTargetKey = nativeTarget ? JSON.stringify(nativeTarget) : '';

  useEffect(
    () => bindNativeLiveWindowEvents({
      boardId: board.id,
      platform: board?.source?.platform,
      liveActive,
      metaRef,
      sessionStopRef,
      resetLiveCanvas,
      setRetryNonce,
      setLiveUiTree,
      setAttach,
    }),
    [board.id, board?.source?.platform, liveActive, resetLiveCanvas],
  );

  useEffect(() => {
    const prev = metaRef.current.prevPhase;
    metaRef.current.prevPhase = attach.phase;
    if (prev === attach.phase || !NATIVE_NOTIFY_PHASES.has(attach.phase)) return;
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
    const platform = board?.source?.platform ? String(board.source.platform).toLowerCase() : '';
    window.dispatchEvent(new CustomEvent(NATIVE_SIM_CHANGED_EVENT, { detail: { platform, phase: attach.phase } }));
  }, [attach.phase, board?.source?.platform]);

  useEffect(() => {
    if (!liveActive) {
      flushPendingTextRef.current?.();
      snapshotCanvasOnIdle();
      setAttach(IDLE_ATTACH);
      return undefined;
    }
    bumpEpoch();
    setAttach({ phase: 'connecting', message: '', deviceName: '', error: '' });
    markBurstRef.current?.();
    const pendingLaunch = metaRef.current.pendingLaunch ?? consumePendingNativeLaunch(board.id);
    metaRef.current.pendingLaunch = null;
    const forceReload = metaRef.current.forceReloadNext || Boolean(pendingLaunch);
    metaRef.current.forceReloadNext = false;

    return startNativeStreamSession({
      boardId: board.id,
      nativeTarget: metaRef.current.nativeTarget,
      pendingLaunch,
      forceReload,
      etagRef,
      burstUntilRef,
      paintJpegBytes,
      setAttach,
      sessionStopRef,
      onCleanupFlush: () => {
        flushPendingTextRef.current?.();
        resetLiveCanvas();
        bumpEpoch();
      },
    });
  }, [
    liveActive, board.id, nativeTargetKey, etagRef, bumpEpoch, resetLiveCanvas,
    snapshotCanvasOnIdle, paintJpegBytes, burstUntilRef, flushPendingTextRef, markBurstRef, retryNonce,
  ]);

  useEffect(() => {
    if (!inspectActive) return undefined;
    let cancelled = false;
    void disposeQuietly(postNativeLive({ action: 'sync_tree', boardId: board.id })
      .then((/** @type {any} */ res) => (res.ok ? res.json() : null))
      .then((/** @type {any} */ data) => {
        if (!cancelled && data?.uiTree) {
          setLatestLiveUiTree(board.id, data.uiTree);
          setLiveUiTree(data.uiTree);
        }
      }));
    return () => { cancelled = true; };
  }, [inspectActive, board.id]);

  const retry = useCallback(() => setRetryNonce((/** @type {any} */ n) => n + 1), []);
  const triggerForceReload = useCallback(() => {
    metaRef.current.forceReloadNext = true;
    setRetryNonce((/** @type {any} */ n) => n + 1);
  }, []);

  return {
    attachPhase: attach.phase,
    attachPhaseMessage: attach.message,
    attachDeviceName: attach.deviceName,
    attachError: attach.error,
    liveUiTree,
    retry,
    triggerForceReload,
  };
}

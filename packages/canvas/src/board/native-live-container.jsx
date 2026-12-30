// @ts-check
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { LoadingOverlay as _LoadingOverlay, StateView as _StateView } from '../ui';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { SurfaceTreeOverlay as _SurfaceTreeOverlay } from '../review/surface-tree-overlay';
import {
  NATIVE_BURST_MS,
  NATIVE_BURST_POLL_MS,
  NATIVE_IDLE_POLL_MS,
  NATIVE_LIVE_LAUNCH_EVENT,
  NATIVE_LIVE_RELOAD_EVENT,
  NATIVE_LIVE_TREE_UPDATED_EVENT,
  NATIVE_PHASE_POLL_MS,
  NATIVE_SIM_CHANGED_EVENT,
  classifyPointerGesture,
  consumePendingNativeLaunch,
  createLiveFrameCache,
  createMjpegChunkParser,
  formatNativeLiveOverlayCopy,
  setLatestLiveUiTree,
  shouldActivateNativeLive,
  shouldShowNativeLiveStatus,
  wheelDeltaToSwipe,
} from './native-live-model.mjs';
import './surface-chrome.css';

const LoadingOverlay = /** @type {any} */ (_LoadingOverlay);
const StateView = /** @type {any} */ (_StateView);
const SurfaceTreeOverlay = /** @type {any} */ (_SurfaceTreeOverlay);

const sharedFrameCache = createLiveFrameCache(24);
const TEXT_COALESCE_MS = 16;
const NATIVE_NOTIFY_PHASES = new Set(['idle', 'booting_simulator', 'launching_app', 'live', 'error']);

function postNativeLive(/** @type {any} */ body, /** @type {any} */ { keepalive = false, signal } = {}) {
  return fetch(projectUrl('/api/native-live'), {
    method: 'POST',
    headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    keepalive,
    signal,
  });
}

/**
 * 原生 App（iOS / Android / HarmonyOS）单共享模拟器实时交互容器：
 * - 未选中或切离时仅展示最新定格帧（零 CPU / 零模拟器占用）；
 * - 预览模式点击选中后自动附着到每端唯一共享模拟器，优先订阅 MJPEG 24fps 推送流 + 双缓冲 canvas 防闪屏；
 * - 所有点击/滑动/打字经 FIFO 串行队列并合并快速按键，避免远程与连打乱序；
 * - 切到 `V`（编辑）或 `C`（评论）时自动同步当前实时控件树，供 `SurfaceTreeOverlay` 精确拾取。
 */
export function NativeLiveContainer(/** @type {any} */ {
  board,
  posterUrl = null,
  rawSrc = '',
  selected = false,
  visible = true,
  interactive = false,
  mode = 'preview',
  isPublicReview = false,
  selectedNodeId = null,
  onSelectSurfaceNode = null,
  stageScale = 1,
  nativeTarget = null,
  actionRef = null,
}) {
  const cachedEntry = sharedFrameCache.get(board.id);
  const [liveFrameUrl, setLiveFrameUrl] = useState(cachedEntry?.objectUrl ?? null);
  const [hasLiveCanvasFrame, setHasLiveCanvasFrame] = useState(false);
  const [liveUiTree, setLiveUiTree] = useState(/** @type {any} */ (null));
  const [broken, setBroken] = useState(false);
  const [imgAttempt, setImgAttempt] = useState(0);
  const [attachPhase, setAttachPhase] = useState('idle');
  const [attachPhaseMessage, setAttachPhaseMessage] = useState('');
  const [attachDeviceName, setAttachDeviceName] = useState('');
  const [attachError, setAttachError] = useState('');
  const [retryNonce, setRetryNonce] = useState(0);

  const containerRef = useRef(/** @type {any} */ (null));
  const canvasRef = useRef(/** @type {any} */ (null));
  const inputRef = useRef(/** @type {any} */ (null));
  const pointerRef = useRef(/** @type {any} */ (null));
  const burstUntilRef = useRef(0);
  const etagRef = useRef(cachedEntry?.etag ?? '');
  const composingRef = useRef(false);
  const wheelPendingRef = useRef(false);
  const inputQueueRef = useRef(Promise.resolve());
  const pendingTextRef = useRef('');
  const pendingTextTimerRef = useRef(0);
  const decodingRef = useRef(false);
  const queuedFrameRef = useRef(/** @type {any} */ (null));
  const hasPaintedRef = useRef(false);
  const forceReloadNextRef = useRef(false);
  const pendingLaunchRef = useRef(/** @type {any} */ (null));
  const prevAttachPhaseRef = useRef(attachPhase);
  const nativeTargetRef = useRef(nativeTarget);
  nativeTargetRef.current = nativeTarget;
  const nativeTargetKey = nativeTarget ? JSON.stringify(nativeTarget) : '';

  const liveActive = shouldActivateNativeLive({ board, selected, visible, interactive, mode, isPublicReview });
  const liveReady = liveActive && attachPhase === 'live' && hasLiveCanvasFrame;
  const inspectActive = selected && !isPublicReview && (mode === 'edit' || mode === 'comment');

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const myPlatform = board?.source?.platform ? String(board.source.platform).toLowerCase() : '';
    const onLaunch = (/** @type {any} */ event) => {
      if (event?.detail?.boardId !== board.id) return;
      const d = event.detail;
      pendingLaunchRef.current = {
        ...(d.overrideRoute ? { overrideRoute: d.overrideRoute } : {}),
        ...(d.overrideScheme ? { overrideScheme: d.overrideScheme } : {}),
        ...(d.params && typeof d.params === 'object' ? { params: d.params } : {}),
        ...(d.presentation ? { presentation: d.presentation } : {}),
      };
      if (!liveActive) return;
      forceReloadNextRef.current = true;
      setRetryNonce((/** @type {any} */ n) => n + 1);
    };
    const onReload = (/** @type {any} */ event) => {
      if (event?.detail?.boardId !== board.id || !liveActive) return;
      event.detail.handled = true;
      forceReloadNextRef.current = event.detail?.forceReload !== false;
      hasPaintedRef.current = false;
      setHasLiveCanvasFrame(false);
      setRetryNonce((/** @type {any} */ n) => n + 1);
    };
    const onTreeUpdated = (/** @type {any} */ event) => {
      if (event?.detail?.boardId !== board.id || !event?.detail?.uiTree) return;
      setLatestLiveUiTree(board.id, event.detail.uiTree);
      setLiveUiTree(event.detail.uiTree);
    };
    const onSimChanged = (/** @type {any} */ event) => {
      if (event?.detail?.action !== 'stop') return;
      const stoppedPlatform = event.detail?.platform ? String(event.detail.platform).toLowerCase() : '';
      if (stoppedPlatform && myPlatform && stoppedPlatform !== myPlatform) return;
      hasPaintedRef.current = false;
      setHasLiveCanvasFrame(false);
      setAttachPhase('idle');
      setAttachPhaseMessage('');
      setAttachError('');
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
  }, [board.id, board?.source?.platform, liveActive]);

  useEffect(() => {
    const prev = prevAttachPhaseRef.current;
    prevAttachPhaseRef.current = attachPhase;
    if (prev === attachPhase || !NATIVE_NOTIFY_PHASES.has(attachPhase)) return;
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
    const platform = board?.source?.platform ? String(board.source.platform).toLowerCase() : '';
    window.dispatchEvent(new CustomEvent(NATIVE_SIM_CHANGED_EVENT, { detail: { platform, phase: attachPhase } }));
  }, [attachPhase, board?.source?.platform]);

  const markBurst = useCallback(() => {
    burstUntilRef.current = Date.now() + NATIVE_BURST_MS;
  }, []);

  const enqueueInput = useCallback((/** @type {any} */ event) => {
    if (!event) return;
    markBurst();
    inputQueueRef.current = inputQueueRef.current
      .then(() => postNativeLive({ action: 'input', boardId: board.id, event }))
      .then(() => undefined, () => undefined);
  }, [board.id, markBurst]);

  const flushPendingText = useCallback(() => {
    if (pendingTextTimerRef.current) {
      clearTimeout(pendingTextTimerRef.current);
      pendingTextTimerRef.current = 0;
    }
    const text = pendingTextRef.current;
    pendingTextRef.current = '';
    if (text) enqueueInput({ kind: 'text', text });
  }, [enqueueInput]);

  const sendInput = useCallback((/** @type {any} */ event) => {
    if (!event || !liveReady) return;
    if (event.kind === 'text') {
      pendingTextRef.current += event.text;
      if (!pendingTextTimerRef.current) {
        pendingTextTimerRef.current = setTimeout(flushPendingText, TEXT_COALESCE_MS);
      }
      return;
    }
    flushPendingText();
    enqueueInput(event);
  }, [enqueueInput, flushPendingText, liveReady]);

  const paintJpegBytes = useCallback(async (/** @type {any} */ bytes, /** @type {any} */ isCancelled) => {
    if (typeof createImageBitmap !== 'function' || !canvasRef.current) {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      sharedFrameCache.set(board.id, url, '');
      if (!isCancelled()) {
        setLiveFrameUrl(url);
        setBroken(false);
      }
      return;
    }
    if (decodingRef.current) {
      // 背压保护：解码未完成时仅保留最新一帧，避免弱网/远程堆积旧帧卡顿
      queuedFrameRef.current = bytes;
      return;
    }
    decodingRef.current = true;
    let nextBytes = bytes;
    try {
      while (nextBytes && !isCancelled()) {
        const bitmap = await createImageBitmap(new Blob([nextBytes], { type: 'image/jpeg' }));
        if (isCancelled()) {
          bitmap.close?.();
          return;
        }
        const canvas = canvasRef.current;
        if (canvas) {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          const ctx = canvas.getContext('2d');
          ctx?.drawImage(bitmap, 0, 0);
          if (!hasPaintedRef.current) {
            hasPaintedRef.current = true;
            setHasLiveCanvasFrame(true);
            setBroken(false);
          }
        }
        bitmap.close?.();
        nextBytes = queuedFrameRef.current;
        queuedFrameRef.current = null;
      }
    } catch {
      // 忽略单帧损坏，保留上一帧避免黑屏
    } finally {
      decodingRef.current = false;
    }
  }, [board.id]);

  // 预览模式选中 → 附着共享模拟器 → 优先 MJPEG 推流 + canvas 双缓冲（失败自动退回轻量轮询）
  useEffect(() => {
    if (!liveActive) {
      flushPendingText();
      if (hasPaintedRef.current && canvasRef.current?.toBlob) {
        const canvas = canvasRef.current;
        canvas.toBlob((/** @type {any} */ blob) => {
          if (blob?.size > 0) {
            const url = URL.createObjectURL(blob);
            sharedFrameCache.set(board.id, url, etagRef.current);
            setLiveFrameUrl(url);
          }
        }, 'image/jpeg', 0.8);
      }
      hasPaintedRef.current = false;
      setHasLiveCanvasFrame(false);
      setAttachPhase('idle');
      setAttachPhaseMessage('');
      setAttachDeviceName('');
      setAttachError('');
      return undefined;
    }
    let cancelled = false;
    let attachSettled = false;
    let timer = 0;
    let phaseTimer = 0;
    const controller = new AbortController();
    const isCancelled = () => cancelled;

    async function pollAttachPhase() {
      if (cancelled || attachSettled) return;
      try {
        const res = await fetch(
          projectUrl(`/api/native-live?boardId=${encodeURIComponent(board.id)}&status=1`),
          { method: 'GET', headers: withPageTokenHeaders(), signal: controller.signal },
        );
        if (!cancelled && !attachSettled && res.ok) {
          const data = await res.json().then((/** @type {any} */ v) => v, () => null);
          if (data && (data.phase === 'booting_simulator' || data.phase === 'launching_app')) {
            setAttachPhase(data.phase);
            if (data.deviceName) setAttachDeviceName(String(data.deviceName));
            if (data.message) setAttachPhaseMessage(String(data.message));
          }
        }
      } catch {
        // 状态查询失败不影响主附着流程
      }
      if (!cancelled && !attachSettled) {
        phaseTimer = setTimeout(pollAttachPhase, NATIVE_PHASE_POLL_MS);
      }
    }

    async function pollFrame() {
      if (cancelled) return;
      try {
        const headers = withPageTokenHeaders(
          etagRef.current ? { 'If-None-Match': `"${etagRef.current}"` } : {},
        );
        const res = await fetch(
          projectUrl(`/api/native-live?boardId=${encodeURIComponent(board.id)}`),
          { method: 'GET', headers, signal: controller.signal },
        );
        if (!cancelled && res.status === 200) {
          const nextEtag = res.headers.get('X-Miyoo-Frame-Hash')
            || res.headers.get('ETag')?.replace(/^"|"$/g, '')
            || '';
          const buf = new Uint8Array(await res.arrayBuffer());
          if (!cancelled && buf.byteLength > 0) {
            etagRef.current = nextEtag;
            void paintJpegBytes(buf, isCancelled);
          }
        }
      } catch {
        // 设备暂忙或已取消，静默保留当前画面帧
      }
      if (!cancelled) {
        const waitMs = Date.now() < burstUntilRef.current ? NATIVE_BURST_POLL_MS : NATIVE_IDLE_POLL_MS;
        timer = setTimeout(pollFrame, waitMs);
      }
    }

    async function startMjpegStream() {
      try {
        const res = await fetch(
          projectUrl(`/api/native-live?boardId=${encodeURIComponent(board.id)}&stream=mjpeg`),
          { method: 'GET', headers: withPageTokenHeaders(), signal: controller.signal },
        );
        if (!res.ok || !res.body?.getReader) {
          if (!cancelled) void pollFrame();
          return;
        }
        const reader = res.body.getReader();
        const parser = createMjpegChunkParser((/** @type {any} */ frame) => {
          if (!cancelled) void paintJpegBytes(frame, isCancelled);
        });
        for (;;) {
          const { value, done } = await reader.read();
          if (done || cancelled) break;
          if (value?.length) parser.push(value);
        }
        if (!cancelled) void pollFrame();
      } catch (err) {
        if (!cancelled && /** @type {any} */ (err)?.name !== 'AbortError') {
          void pollFrame();
        }
      }
    }

    setAttachPhase('connecting');
    setAttachPhaseMessage('');
    setAttachDeviceName('');
    setAttachError('');
    markBurst();
    const pendingLaunch = pendingLaunchRef.current ?? consumePendingNativeLaunch(board.id);
    pendingLaunchRef.current = null;
    const forceReload = forceReloadNextRef.current || Boolean(pendingLaunch);
    forceReloadNextRef.current = false;
    phaseTimer = setTimeout(pollAttachPhase, 250);
    void postNativeLive(
      {
        action: 'attach',
        boardId: board.id,
        ...(nativeTargetRef.current ? { nativeTarget: nativeTargetRef.current } : {}),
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
          if (payload?.deviceName) setAttachDeviceName(String(payload.deviceName));
          setAttachPhaseMessage('');
          setAttachPhase('live');
          void startMjpegStream();
          return;
        }
        let message = '共享模拟器连接失败';
        try {
          const payload = await res.json();
          if (payload?.message) message = String(payload.message);
        } catch { /* 保持默认文案 */ }
        if (!cancelled) {
          setAttachError(message);
          setAttachPhase('error');
        }
      })
      .catch((/** @type {any} */ err) => {
        attachSettled = true;
        clearTimeout(phaseTimer);
        if (cancelled || err?.name === 'AbortError') return;
        setAttachError(err?.message ? String(err.message) : '共享模拟器连接失败');
        setAttachPhase('error');
      });

    return () => {
      cancelled = true;
      flushPendingText();
      clearTimeout(timer);
      clearTimeout(phaseTimer);
      controller.abort();
      queuedFrameRef.current = null;
      // 仅在已完成附着进入实时流后才通知 detach；开机/启动中失焦不中断后台开机
      if (attachSettled) {
        void disposeQuietly(postNativeLive({ action: 'detach', boardId: board.id }, { keepalive: true }));
      }
    };
  }, [liveActive, board.id, nativeTargetKey, flushPendingText, markBurst, paintJpegBytes, retryNonce]);

  // 切到 V / C 时同步实时屏幕控件树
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

  useEffect(() => {
    if (!actionRef) return undefined;
    actionRef.current = {
      reload: () => {
        forceReloadNextRef.current = true;
        setRetryNonce((/** @type {any} */ n) => n + 1);
      },
      sendKey: (/** @type {string} */ key) => {
        if (!liveReady || !key) return;
        sendInput({ kind: 'key', key });
      },
      sendSwipeBack: () => {
        if (!liveReady) return;
        sendInput({ kind: 'swipe', x1: 0.02, y1: 0.5, x2: 0.72, y2: 0.5, durationMs: 220 });
      },
    };
    return () => {
      if (actionRef) actionRef.current = null;
    };
  }, [actionRef, liveReady, sendInput]);

  // 原生非被动 wheel 监听：在激活的原生容器内滚动直接驱动 App 滑动
  useEffect(() => {
    const el = containerRef.current;
    if (!liveReady || !el) return undefined;
    const handleWheel = (/** @type {any} */ event) => {
      if (event.metaKey || event.ctrlKey || event.defaultPrevented) return;
      if (el.closest?.('[data-space-pan]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (wheelPendingRef.current) return;
      const rect = el.getBoundingClientRect();
      const swipe = wheelDeltaToSwipe({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        rectWidth: rect.width,
        rectHeight: rect.height,
        stageScale,
      });
      if (!swipe) return;
      wheelPendingRef.current = true;
      sendInput(swipe);
      setTimeout(() => { wheelPendingRef.current = false; }, 120);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [liveReady, sendInput, stageScale]);

  const handlePointerDown = useCallback((/** @type {any} */ event) => {
    if (!liveReady || event.button !== 0) return;
    if (containerRef.current?.closest?.('[data-space-pan]')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    pointerRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth: rect.width,
      rectHeight: rect.height,
      timestamp: Date.now(),
    };
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    inputRef.current?.focus({ preventScroll: true });
  }, [liveReady]);

  const handlePointerUp = useCallback((/** @type {any} */ event) => {
    const start = pointerRef.current;
    pointerRef.current = null;
    if (!liveReady || !start || start.pointerId !== event.pointerId) return;
    const gesture = classifyPointerGesture(
      start,
      {
        clientX: event.clientX,
        clientY: event.clientY,
        timestamp: Date.now(),
      },
      { stageScale },
    );
    if (gesture) sendInput(gesture);
    inputRef.current?.focus({ preventScroll: true });
  }, [liveReady, sendInput, stageScale]);

  const handleKeyDown = useCallback((/** @type {any} */ event) => {
    if (!liveReady || composingRef.current) return;
    if (event.key === 'Escape') {
      inputRef.current?.blur();
      return;
    }
    if (event.key === 'Enter' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      sendInput({ kind: 'key', key: event.key });
    }
  }, [liveReady, sendInput]);

  const flushText = useCallback((/** @type {any} */ text) => {
    if (!text) return;
    sendInput({ kind: 'text', text });
  }, [sendInput]);

  const displaySrc = liveFrameUrl || posterUrl;
  const effectiveUiTree = liveUiTree ?? board?.source?.uiTree ?? null;
  const showOverlay = Boolean(effectiveUiTree) && !liveActive;
  const showStatusPill = liveActive && shouldShowNativeLiveStatus({ attachPhase, hasLiveCanvasFrame });
  const overlayCopy = formatNativeLiveOverlayCopy({
    phase: attachPhase,
    deviceName: attachDeviceName,
    bundleId: board?.source?.bundleId || board?.source?.appId || '',
    message: attachPhase === 'error' ? attachError : attachPhaseMessage,
  });

  return (
    <div
      ref={containerRef}
      className="device-native-live nodrag"
      data-surface-kind="native-app"
      data-native-live-active={liveActive ? 'true' : undefined}
      data-native-live-phase={liveActive ? attachPhase : undefined}
      onPointerDown={liveReady ? handlePointerDown : undefined}
      onPointerUp={liveReady ? handlePointerUp : undefined}
      onPointerCancel={() => { pointerRef.current = null; }}
    >
      {displaySrc && !broken ? (
        <img
          key={imgAttempt}
          className="board-image device-native-live-frame"
          data-content-state={liveActive ? 'native-live' : 'native-snapshot'}
          data-surface-kind="native-app"
          src={displaySrc}
          alt={board.title}
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      ) : showStatusPill ? null : (
        <StateView
          isCompact
          kind={rawSrc ? 'image-failed' : 'unconnected'}
          theme={board.theme}
          isPublicReview={isPublicReview}
          diagnostic={{
            boardTitle: board.title,
            boardId: board.id,
            filePath: rawSrc || '',
            summary: rawSrc ? '原生画面资源加载失败' : (effectiveUiTree ? '未提供首帧图，已挂载控件树' : '尚未连接原生模拟器或首帧'),
          }}
          onRetry={rawSrc ? () => { setBroken(false); setImgAttempt((/** @type {any} */ v) => v + 1); } : undefined}
        />
      )}
      {liveActive && (
        <canvas
          ref={canvasRef}
          className="board-image device-native-live-canvas"
          data-has-frame={hasLiveCanvasFrame ? 'true' : 'false'}
          aria-hidden="true"
        />
      )}
      <LoadingOverlay
        visible={showStatusPill}
        phase={attachPhase === 'error' ? 'error' : 'loading'}
        title={overlayCopy.title}
        detail={overlayCopy.detail}
        actionLabel="重试"
        onAction={() => setRetryNonce((/** @type {any} */ n) => n + 1)}
        testId="native-live-loading-overlay"
      />
      {liveActive && (
        <textarea
          ref={inputRef}
          className="device-native-live-input"
          aria-label={`${board.title} 键盘输入`}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={(/** @type {any} */ event) => {
            composingRef.current = false;
            const value = event.currentTarget.value;
            event.currentTarget.value = '';
            flushText(value);
          }}
          onInput={(/** @type {any} */ event) => {
            if (composingRef.current) return;
            const value = event.currentTarget.value;
            if (!value) return;
            event.currentTarget.value = '';
            flushText(value);
          }}
          onKeyDown={handleKeyDown}
        />
      )}
      {showOverlay && (
        <SurfaceTreeOverlay
          board={board}
          uiTree={effectiveUiTree}
          viewport={board.device ? { w: board.device.w, h: board.device.h } : null}
          interactive={interactive}
          selectedNodeId={selectedNodeId}
          onSelectNode={onSelectSurfaceNode}
        />
      )}
    </div>
  );
}

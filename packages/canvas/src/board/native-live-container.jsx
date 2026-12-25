import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StateView } from '../ui';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { SurfaceTreeOverlay } from '../review/surface-tree-overlay';
import {
  NATIVE_BURST_MS,
  NATIVE_BURST_POLL_MS,
  NATIVE_IDLE_POLL_MS,
  classifyPointerGesture,
  createLiveFrameCache,
  createMjpegChunkParser,
  shouldActivateNativeLive,
  wheelDeltaToSwipe,
} from './native-live-model.mjs';
import './surface-chrome.css';

const sharedFrameCache = createLiveFrameCache(24);
const TEXT_COALESCE_MS = 16;

function postNativeLive(body, { keepalive = false, signal } = {}) {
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
export function NativeLiveContainer({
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
}) {
  const cachedEntry = sharedFrameCache.get(board.id);
  const [liveFrameUrl, setLiveFrameUrl] = useState(cachedEntry?.objectUrl ?? null);
  const [hasLiveCanvasFrame, setHasLiveCanvasFrame] = useState(false);
  const [liveUiTree, setLiveUiTree] = useState(null);
  const [broken, setBroken] = useState(false);
  const [imgAttempt, setImgAttempt] = useState(0);
  const [attachPhase, setAttachPhase] = useState('idle');
  const [attachError, setAttachError] = useState('');
  const [retryNonce, setRetryNonce] = useState(0);

  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const inputRef = useRef(null);
  const pointerRef = useRef(null);
  const burstUntilRef = useRef(0);
  const etagRef = useRef(cachedEntry?.etag ?? '');
  const composingRef = useRef(false);
  const wheelPendingRef = useRef(false);
  const inputQueueRef = useRef(Promise.resolve());
  const pendingTextRef = useRef('');
  const pendingTextTimerRef = useRef(0);
  const decodingRef = useRef(false);
  const queuedFrameRef = useRef(null);
  const hasPaintedRef = useRef(false);

  const liveActive = shouldActivateNativeLive({ board, selected, visible, mode, isPublicReview });
  const liveReady = liveActive && attachPhase === 'live';
  const inspectActive = selected && !isPublicReview && (mode === 'edit' || mode === 'comment');

  const markBurst = useCallback(() => {
    burstUntilRef.current = Date.now() + NATIVE_BURST_MS;
  }, []);

  const enqueueInput = useCallback(event => {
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

  const sendInput = useCallback(event => {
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

  const paintJpegBytes = useCallback(async (bytes, isCancelled) => {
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
        canvas.toBlob(blob => {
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
      setAttachError('');
      return undefined;
    }
    let cancelled = false;
    let timer = 0;
    const controller = new AbortController();
    const isCancelled = () => cancelled;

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
        const parser = createMjpegChunkParser(frame => {
          if (!cancelled) void paintJpegBytes(frame, isCancelled);
        });
        for (;;) {
          const { value, done } = await reader.read();
          if (done || cancelled) break;
          if (value?.length) parser.push(value);
        }
        if (!cancelled) void pollFrame();
      } catch (err) {
        if (!cancelled && err?.name !== 'AbortError') {
          void pollFrame();
        }
      }
    }

    setAttachPhase('connecting');
    setAttachError('');
    markBurst();
    void postNativeLive({ action: 'attach', boardId: board.id }, { signal: controller.signal })
      .then(async res => {
        if (cancelled) return;
        if (res.ok) {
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
      .catch(err => {
        if (cancelled || err?.name === 'AbortError') return;
        setAttachError(err?.message ? String(err.message) : '共享模拟器连接失败');
        setAttachPhase('error');
      });

    return () => {
      cancelled = true;
      flushPendingText();
      clearTimeout(timer);
      controller.abort();
      queuedFrameRef.current = null;
      void postNativeLive({ action: 'detach', boardId: board.id }, { keepalive: true }).catch(() => {});
    };
  }, [liveActive, board.id, flushPendingText, markBurst, paintJpegBytes, retryNonce]);

  // 切到 V / C 时同步实时屏幕控件树
  useEffect(() => {
    if (!inspectActive) return undefined;
    let cancelled = false;
    void postNativeLive({ action: 'sync_tree', boardId: board.id })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!cancelled && data?.uiTree) setLiveUiTree(data.uiTree);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [inspectActive, board.id]);

  // 原生非被动 wheel 监听：在激活的原生容器内滚动直接驱动 App 滑动
  useEffect(() => {
    const el = containerRef.current;
    if (!liveReady || !el) return undefined;
    const handleWheel = event => {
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
      });
      if (!swipe) return;
      wheelPendingRef.current = true;
      sendInput(swipe);
      setTimeout(() => { wheelPendingRef.current = false; }, 120);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [liveReady, sendInput]);

  const handlePointerDown = useCallback(event => {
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

  const handlePointerUp = useCallback(event => {
    const start = pointerRef.current;
    pointerRef.current = null;
    if (!liveReady || !start || start.pointerId !== event.pointerId) return;
    const gesture = classifyPointerGesture(start, {
      clientX: event.clientX,
      clientY: event.clientY,
      timestamp: Date.now(),
    });
    if (gesture) sendInput(gesture);
    inputRef.current?.focus({ preventScroll: true });
  }, [liveReady, sendInput]);

  const handleKeyDown = useCallback(event => {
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

  const flushText = useCallback(text => {
    if (!text) return;
    sendInput({ kind: 'text', text });
  }, [sendInput]);

  const displaySrc = liveFrameUrl || posterUrl;
  const effectiveUiTree = liveUiTree ?? board?.source?.uiTree ?? null;
  const showOverlay = Boolean(effectiveUiTree) && !liveActive;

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
      ) : (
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
          onRetry={rawSrc ? () => { setBroken(false); setImgAttempt(v => v + 1); } : undefined}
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
      {liveActive && (attachPhase === 'connecting' || attachPhase === 'error') && (
        <div
          className="device-native-live-status"
          data-phase={attachPhase}
          role="status"
          aria-live="polite"
          onPointerDown={event => event.stopPropagation()}
        >
          <span>{attachPhase === 'connecting' ? '正在连接共享模拟器…' : attachError}</span>
          {attachPhase === 'error' && (
            <button
              type="button"
              className="device-native-live-retry"
              onClick={event => {
                event.stopPropagation();
                setRetryNonce(n => n + 1);
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      {liveActive && (
        <textarea
          ref={inputRef}
          className="device-native-live-input"
          aria-label={`${board.title} 键盘输入`}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={event => {
            composingRef.current = false;
            const value = event.currentTarget.value;
            event.currentTarget.value = '';
            flushText(value);
          }}
          onInput={event => {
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

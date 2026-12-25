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
  shouldActivateNativeLive,
  wheelDeltaToSwipe,
} from './native-live-model.mjs';
import './surface-chrome.css';

const sharedFrameCache = createLiveFrameCache(24);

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
 * - 预览模式点击选中后自动附着到每端唯一共享模拟器，支持点击、拖拽/滚轮滑动、键盘与中文输入；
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
  const [liveUiTree, setLiveUiTree] = useState(null);
  const [broken, setBroken] = useState(false);
  const [imgAttempt, setImgAttempt] = useState(0);
  const [attachPhase, setAttachPhase] = useState('idle');
  const [attachError, setAttachError] = useState('');
  const [retryNonce, setRetryNonce] = useState(0);

  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const pointerRef = useRef(null);
  const burstUntilRef = useRef(0);
  const etagRef = useRef(cachedEntry?.etag ?? '');
  const composingRef = useRef(false);
  const wheelPendingRef = useRef(false);

  const liveActive = shouldActivateNativeLive({ board, selected, visible, mode, isPublicReview });
  const liveReady = liveActive && attachPhase === 'live';
  const inspectActive = selected && !isPublicReview && (mode === 'edit' || mode === 'comment');

  const markBurst = useCallback(() => {
    burstUntilRef.current = Date.now() + NATIVE_BURST_MS;
  }, []);

  const sendInput = useCallback(event => {
    if (!event || !liveReady) return;
    markBurst();
    void postNativeLive({ action: 'input', boardId: board.id, event }).catch(() => {});
  }, [board.id, liveReady, markBurst]);

  // 预览模式选中 → 附着到单共享模拟器 + 自适应轮询（支持 304 零字节）
  useEffect(() => {
    if (!liveActive) {
      setAttachPhase('idle');
      setAttachError('');
      return undefined;
    }
    let cancelled = false;
    let timer = 0;
    const controller = new AbortController();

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
          const blob = await res.blob();
          if (!cancelled && blob.size > 0) {
            const url = URL.createObjectURL(blob);
            sharedFrameCache.set(board.id, url, nextEtag);
            etagRef.current = nextEtag;
            setLiveFrameUrl(url);
            setBroken(false);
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

    setAttachPhase('connecting');
    setAttachError('');
    markBurst();
    void postNativeLive({ action: 'attach', boardId: board.id }, { signal: controller.signal })
      .then(async res => {
        if (cancelled) return;
        if (res.ok) {
          setAttachPhase('live');
          void pollFrame();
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
      clearTimeout(timer);
      controller.abort();
      void postNativeLive({ action: 'detach', boardId: board.id }, { keepalive: true }).catch(() => {});
    };
  }, [liveActive, board.id, markBurst, retryNonce]);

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

// @ts-check
import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { projectUrl, readPageToken, refreshPageToken } from '../canvas/project-path.mjs';
import { Button as RawButton, ContextMenu as RawContextMenu, Text as RawText } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { computeCdpModifiers, mapKeyEventToCdp, mapMouseButtonToCdp, mapWheelEventToCdp } from './docs-browser-model.mjs';
import {
  NON_RECOVERABLE_ERROR_CODES,
  RECONNECT_BACKOFF_MS,
  decodeBase64ToBytes,
  encodeBytesToBase64,
  parseBinaryImageFrame,
} from './docs-browser-viewport-codec.mjs';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {string} [pathname] */
function buildDocsBrowserWsUrl(pathname) {
  if (typeof window === 'undefined') return '';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = readPageToken();
  return `${proto}//${window.location.host}${projectUrl('/api/docs-browser/ws', pathname)}${token ? `?pageToken=${encodeURIComponent(token)}` : ''}`;
}

/**
 * 绘制一帧到 canvas（同步尺寸并释放 ImageBitmap）。
 * @param {HTMLCanvasElement | null} canvas
 * @param {CanvasImageSource & { width?: number, height?: number, naturalWidth?: number, naturalHeight?: number, close?: () => void }} source
 */
function paintCanvasFrame(canvas, source) {
  const ctx = canvas?.getContext?.('2d');
  if (!canvas || !ctx) {
    source.close?.();
    return false;
  }
  const w = source.naturalWidth || source.width || 0;
  const h = source.naturalHeight || source.height || 0;
  if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  source.close?.();
  return true;
}

function closeSocketQuietly(/** @type {any} */ wsRef) {
  const ws = wsRef.current;
  wsRef.current = null;
  if (!ws) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  try {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'close' }));
    ws.close();
  } catch { /* 忽略关闭异常 */ }
}

async function refreshTokenSafely() {
  try {
    return await refreshPageToken();
  } catch {
    return '';
  }
}

/** @param {{ hasFrame: boolean, status: string, errorMessage: string, onRetry: () => void }} props */
function ViewportOverlays({ hasFrame, status, errorMessage, onRetry }) {
  return (
    <>
      {!hasFrame && status === 'idle' && (
        <div className="docs-browser-state-overlay" data-testid="docs-browser-empty">
          <Glyph name="Globe" size={24} />
          <Text color="secondary" size="sm">输入飞书或任意网页链接回车打开</Text>
        </div>
      )}
      {!hasFrame && (status === 'connecting' || status === 'reconnecting' || status === 'ready') && (
        <div className="docs-browser-state-overlay" data-testid="docs-browser-loading">
          <Text color="secondary" size="sm">正在连接页面…</Text>
        </div>
      )}
      {hasFrame && (status === 'connecting' || status === 'reconnecting') && (
        <div className="docs-browser-reconnecting-pill" data-testid="docs-browser-reconnecting">
          <Text color="secondary" size="xs">正在重连…</Text>
        </div>
      )}
      {status === 'error' && (
        <div className="docs-browser-state-overlay" data-testid="docs-browser-error">
          <Text color="danger" size="sm">{errorMessage || '无法加载网页'}</Text>
          <Button size="sm" variant="primary" label="重试" data-testid="docs-browser-retry-btn" onClick={onRetry} />
        </div>
      )}
    </>
  );
}

/**
 * 默认网页投屏视口实现：基于本机 Chrome CDP Screencast + WebSocket 双向桥接。
 * @param {{
 *   tabId: string,
 *   initialUrl?: string,
 *   active?: boolean,
 *   controllerRef?: any,
 *   onNavChange?: ((nav: any) => void) | null,
 *   onStatusChange?: ((status: { status: string, error: string }) => void) | null,
 *   onOpenExternal?: ((url: string) => void) | null,
 *   onCopyUrl?: ((url: string) => void) | null,
 *   wsFactory?: ((url: string) => WebSocket) | null,
 * }} props
 */
export function CdpScreencastViewport({
  tabId,
  initialUrl = '',
  active = true,
  controllerRef = null,
  onNavChange = null,
  onStatusChange = null,
  onOpenExternal = null,
  onCopyUrl = null,
  wsFactory = null,
}) {
  /** @type {import('react').MutableRefObject<HTMLDivElement | null>} */
  const hostRef = useRef(null);
  /** @type {import('react').MutableRefObject<HTMLCanvasElement | null>} */
  const canvasRef = useRef(null);
  /** @type {import('react').MutableRefObject<HTMLTextAreaElement | null>} */
  const imeInputRef = useRef(null);
  /** @type {import('react').MutableRefObject<WebSocket | null>} */
  const wsRef = useRef(null);
  const composingRef = useRef(false);
  const lastMoveAtRef = useRef(0);
  const lastSizeRef = useRef({ width: 0, height: 0, dpr: 1 });
  const navRef = useRef({ url: initialUrl, title: '', canGoBack: false, canGoForward: false });
  const pendingUrlRef = useRef(initialUrl);
  const onNavChangeRef = useRef(onNavChange);
  const onStatusChangeRef = useRef(onStatusChange);
  const wsFactoryRef = useRef(wsFactory);
  const tabIdRef = useRef(tabId);
  /** @type {import('react').MutableRefObject<{ retryAttempt: number, retryTimer: ReturnType<typeof setTimeout> | null, fatal: boolean, unmounted: boolean, hasFrame: boolean }>} */
  const connRef = useRef({ retryAttempt: 0, retryTimer: null, fatal: false, unmounted: false, hasFrame: false });
  /** @type {import('react').MutableRefObject<{ seq: number, lastDrawnSeq: number, pending: any, decoding: boolean }>} */
  const frameRef = useRef({ seq: 0, lastDrawnSeq: 0, pending: null, decoding: false });
  onNavChangeRef.current = onNavChange;
  onStatusChangeRef.current = onStatusChange;
  wsFactoryRef.current = wsFactory;
  tabIdRef.current = tabId;
  const [status, setStatus] = useState(initialUrl ? 'connecting' : 'idle');
  const [errorMessage, setErrorMessage] = useState('');
  const [hasFrame, setHasFrame] = useState(false);

  const sendMessage = useCallback((/** @type {any} */ payload) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(payload)); return true; } catch { return false; }
  }, []);

  const updateStatus = useCallback((/** @type {string} */ nextStatus, nextError = '') => {
    setStatus(nextStatus);
    setErrorMessage(nextError);
    onStatusChangeRef.current?.({ status: nextStatus, error: nextError });
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (connRef.current.retryTimer !== null) {
      clearTimeout(connRef.current.retryTimer);
      connRef.current.retryTimer = null;
    }
  }, []);

  const measureViewport = useCallback(() => {
    const rect = hostRef.current?.getBoundingClientRect?.();
    const width = Math.max(320, Math.round(rect?.width || 560));
    const height = Math.max(240, Math.round(rect?.height || 640));
    return { width, height, dpr: Math.min(2, Math.max(1, Number(window?.devicePixelRatio) || 1)) };
  }, []);

  const drainLatestBitmap = useCallback(async () => {
    const state = frameRef.current;
    if (state.decoding) return;
    state.decoding = true;
    try {
      while (state.pending && !connRef.current.unmounted) {
        const next = state.pending;
        state.pending = null;
        try {
          const bytes = next.bytes ?? decodeBase64ToBytes(next.base64);
          const bitmap = await createImageBitmap(new Blob([bytes], { type: next.mime }));
          if (connRef.current.unmounted || next.seq < state.lastDrawnSeq) {
            bitmap.close?.();
            continue;
          }
          if (paintCanvasFrame(canvasRef.current, bitmap)) {
            state.lastDrawnSeq = next.seq;
            connRef.current.hasFrame = true;
            setHasFrame(true);
          }
        } catch {
          // 丢弃损坏单帧，等待下一帧覆盖
        }
      }
    } finally {
      state.decoding = false;
    }
  }, []);

  const drawFrame = useCallback((/** @type {{ mime: string, bytes?: Uint8Array, base64?: string }} */ payload) => {
    if (!canvasRef.current) return;
    const state = frameRef.current;
    const seq = ++state.seq;
    if (typeof createImageBitmap === 'function' && typeof Blob === 'function') {
      state.pending = { seq, ...payload };
      void drainLatestBitmap();
      return;
    }
    if (typeof Image === 'undefined') return;
    const base64 = payload.base64 ?? (payload.bytes ? encodeBytesToBase64(payload.bytes) : '');
    if (!base64) return;
    const img = new Image();
    img.onload = () => {
      if (connRef.current.unmounted || seq < state.lastDrawnSeq) return;
      if (paintCanvasFrame(canvasRef.current, img)) {
        state.lastDrawnSeq = seq;
        connRef.current.hasFrame = true;
        setHasFrame(true);
      }
    };
    img.src = `data:${payload.mime};base64,${base64}`;
  }, [drainLatestBitmap]);

  const ensureConnectedAndOpen = useCallback((targetUrl = '', { isRetry = false } = {}) => {
    const urlToOpen = targetUrl || pendingUrlRef.current || '';
    pendingUrlRef.current = urlToOpen;
    if (wsRef.current && wsRef.current.readyState === 1) {
      if (urlToOpen) sendMessage({ type: 'navigate', url: urlToOpen });
      return;
    }
    if (wsRef.current && wsRef.current.readyState === 0) return;

    if (!isRetry) {
      connRef.current.retryAttempt = 0;
      connRef.current.fatal = false;
      clearRetryTimer();
    }

    const wsUrl = buildDocsBrowserWsUrl();
    if (!wsUrl) return;
    updateStatus(connRef.current.hasFrame ? 'reconnecting' : 'connecting', '');
    const factory = wsFactoryRef.current;
    const ws = typeof factory === 'function' ? factory(wsUrl) : new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    const attemptTabId = tabId;
    wsRef.current = ws;

    const scheduleReconnect = () => {
      if (connRef.current.unmounted || tabIdRef.current !== attemptTabId || connRef.current.fatal) return;
      clearRetryTimer();
      const attempt = connRef.current.retryAttempt;
      if (attempt >= RECONNECT_BACKOFF_MS.length) {
        updateStatus('error', '无法连接内置浏览器投屏通道');
        return;
      }
      connRef.current.retryAttempt = attempt + 1;
      updateStatus(connRef.current.hasFrame ? 'reconnecting' : 'connecting', '');
      connRef.current.retryTimer = setTimeout(() => {
        connRef.current.retryTimer = null;
        if (connRef.current.unmounted || tabIdRef.current !== attemptTabId || connRef.current.fatal) return;
        void refreshTokenSafely().then(() => {
          if (!connRef.current.unmounted && tabIdRef.current === attemptTabId && !connRef.current.fatal) {
            ensureConnectedAndOpen(pendingUrlRef.current, { isRetry: true });
          }
        });
      }, RECONNECT_BACKOFF_MS[attempt]);
    };

    ws.onopen = () => {
      connRef.current.retryAttempt = 0;
      clearRetryTimer();
      const { width, height, dpr } = measureViewport();
      lastSizeRef.current = { width, height, dpr };
      ws.send(JSON.stringify({ type: 'open', tabId: attemptTabId, url: pendingUrlRef.current, width, height, dpr }));
    };

    ws.onmessage = (/** @type {MessageEvent} */ event) => {
      const data = event?.data;
      if (typeof data !== 'string') {
        const parsed = parseBinaryImageFrame(data);
        if (!parsed) return;
        if (typeof /** @type {any} */ (parsed).then === 'function') {
          void /** @type {Promise<any>} */ (parsed).then(frame => {
            if (!frame || connRef.current.unmounted) return;
            updateStatus('ready', '');
            drawFrame(frame);
          });
          return;
        }
        updateStatus('ready', '');
        drawFrame(/** @type {any} */ (parsed));
        return;
      }
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'ready') return void updateStatus('ready', '');
      if (msg.type === 'frame' && typeof msg.data === 'string') {
        updateStatus('ready', '');
        return void drawFrame({ mime: msg.format === 'png' ? 'image/png' : 'image/jpeg', base64: msg.data });
      }
      if (msg.type === 'nav') {
        if (msg.url && msg.url !== 'about:blank') pendingUrlRef.current = msg.url;
        const nextNav = { url: msg.url || '', title: msg.title || '', canGoBack: Boolean(msg.canGoBack), canGoForward: Boolean(msg.canGoForward) };
        navRef.current = nextNav;
        return void onNavChangeRef.current?.(nextNav);
      }
      if (msg.type === 'error') {
        if (NON_RECOVERABLE_ERROR_CODES.has(msg.code)) {
          connRef.current.fatal = true;
          clearRetryTimer();
        }
        updateStatus('error', msg.message || '内置浏览器连接异常');
      }
    };

    ws.onerror = () => {};
    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      scheduleReconnect();
    };
  }, [clearRetryTimer, drawFrame, measureViewport, sendMessage, tabId, updateStatus]);

  const handleRetry = useCallback(() => {
    connRef.current.retryAttempt = 0;
    connRef.current.fatal = false;
    clearRetryTimer();
    closeSocketQuietly(wsRef);
    const target = pendingUrlRef.current || navRef.current.url || '';
    updateStatus(connRef.current.hasFrame ? 'reconnecting' : 'connecting', '');
    void refreshTokenSafely().finally(() => {
      if (!connRef.current.unmounted && tabIdRef.current === tabId) ensureConnectedAndOpen(target, { isRetry: true });
    });
  }, [clearRetryTimer, ensureConnectedAndOpen, tabId, updateStatus]);

  useEffect(() => {
    const conn = connRef.current;
    const frame = frameRef.current;
    conn.unmounted = false;
    return () => {
      conn.unmounted = true;
      clearRetryTimer();
      frame.pending = null;
      closeSocketQuietly(wsRef);
    };
  }, [clearRetryTimer, tabId]);

  useEffect(() => { if (initialUrl) ensureConnectedAndOpen(initialUrl); }, [ensureConnectedAndOpen, initialUrl]);

  useEffect(() => {
    if (!active) return undefined;
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return undefined;
    /** @type {ReturnType<typeof setTimeout> | undefined} */ let timer;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const next = measureViewport();
        const prev = lastSizeRef.current;
        if (prev.width === next.width && prev.height === next.height && prev.dpr === next.dpr) return;
        lastSizeRef.current = next;
        sendMessage({ type: 'resize', ...next });
      }, 80);
    });
    observer.observe(host);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [active, measureViewport, sendMessage]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    /** @param {WheelEvent} event */
    function onWheel(event) {
      if (!wsRef.current || wsRef.current.readyState !== 1) return;
      event.preventDefault();
      sendMessage({ type: 'mouse', event: mapWheelEventToCdp(event, canvas?.getBoundingClientRect()) });
    }
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [sendMessage]);

  useImperativeHandle(controllerRef, () => ({
    navigate(/** @type {string} */ nextUrl) { pendingUrlRef.current = nextUrl; ensureConnectedAndOpen(nextUrl); },
    back() { sendMessage({ type: 'back' }); },
    forward() { sendMessage({ type: 'forward' }); },
    reload() {
      if (!wsRef.current || wsRef.current.readyState !== 1) {
        if (pendingUrlRef.current || navRef.current.url) ensureConnectedAndOpen(navRef.current.url || pendingUrlRef.current);
        return;
      }
      sendMessage({ type: 'reload' });
    },
  }), [ensureConnectedAndOpen, sendMessage]);

  const toCanvasPoint = useCallback((/** @type {any} */ event) => {
    const rect = canvasRef.current?.getBoundingClientRect?.();
    return rect ? { x: Math.max(0, Math.round(event.clientX - rect.left)), y: Math.max(0, Math.round(event.clientY - rect.top)) } : { x: 0, y: 0 };
  }, []);

  const handleMouse = useCallback((/** @type {'mousePressed' | 'mouseReleased' | 'mouseMoved'} */ type, /** @type {any} */ event) => {
    if (type !== 'mouseMoved' && event.button === 2) return;
    if (type === 'mousePressed') imeInputRef.current?.focus?.({ preventScroll: true });
    if (type === 'mouseMoved') {
      const now = Date.now();
      if (now - lastMoveAtRef.current < 16) return;
      lastMoveAtRef.current = now;
    }
    const { x, y } = toCanvasPoint(event);
    const extra = type === 'mouseMoved' ? {} : { button: mapMouseButtonToCdp(event.button), clickCount: Math.max(1, event.detail || 1) };
    sendMessage({ type: 'mouse', event: { type, x, y, ...extra, modifiers: computeCdpModifiers(event) } });
  }, [sendMessage, toCanvasPoint]);

  const handleImeKeyDown = useCallback((/** @type {any} */ event) => {
    if (composingRef.current || event.nativeEvent?.isComposing || event.key === 'Process') return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'r') { event.preventDefault(); return void sendMessage({ type: 'reload' }); }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') return;
    if (event.key.length > 1 || event.metaKey || event.ctrlKey || event.altKey) event.preventDefault();
    sendMessage({ type: 'key', event: mapKeyEventToCdp(event, 'rawKeyDown') });
  }, [sendMessage]);

  const handleImeKeyUp = useCallback((/** @type {any} */ event) => {
    if (!composingRef.current && !event.nativeEvent?.isComposing && event.key !== 'Process') {
      sendMessage({ type: 'key', event: mapKeyEventToCdp(event, 'keyUp') });
    }
  }, [sendMessage]);

  const handleCompositionEnd = useCallback((/** @type {any} */ event) => {
    composingRef.current = false;
    const text = event.data || event.currentTarget.value || '';
    event.currentTarget.value = '';
    if (text) sendMessage({ type: 'insertText', text });
  }, [sendMessage]);

  const handleImeInput = useCallback((/** @type {any} */ event) => {
    if (composingRef.current || event.nativeEvent?.isComposing) return;
    const text = event.currentTarget.value;
    event.currentTarget.value = '';
    if (text && (text.length > 1 || /[^\x20-\x7E]/.test(text))) sendMessage({ type: 'insertText', text });
  }, [sendMessage]);

  const handlePaste = useCallback((/** @type {any} */ event) => {
    const text = event.clipboardData?.getData?.('text/plain');
    if (text) { event.preventDefault(); sendMessage({ type: 'insertText', text }); }
  }, [sendMessage]);

  const currentUrl = navRef.current.url || pendingUrlRef.current || '';
  const contextItems = [
    { id: 'reload', label: '刷新页面', icon: <Glyph name="RefreshCw" size={14} />, onClick: () => sendMessage({ type: 'reload' }) },
    ...(currentUrl ? [
      { id: 'copy-url', label: '复制当前链接', icon: <Glyph name="Copy" size={14} />, onClick: () => onCopyUrl?.(currentUrl) },
      { id: 'open-external', label: '在系统浏览器打开', icon: <Glyph name="ExternalLink" size={14} />, onClick: () => onOpenExternal?.(currentUrl) },
    ] : []),
  ];

  return (
    <div ref={hostRef} className="docs-browser-viewport-host" data-testid="docs-browser-viewport">
      <ContextMenu label="网页操作菜单" size="sm" menuWidth={180} items={contextItems}>
        <div className="docs-browser-context-trigger">
          <canvas
            ref={canvasRef}
            className="docs-browser-canvas"
            data-testid="docs-browser-canvas"
            onMouseDown={event => handleMouse('mousePressed', event)}
            onMouseUp={event => handleMouse('mouseReleased', event)}
            onMouseMove={event => handleMouse('mouseMoved', event)}
          />
          <textarea
            ref={imeInputRef}
            className="docs-browser-ime-proxy"
            data-testid="docs-browser-ime-proxy"
            aria-label="网页输入代理"
            tabIndex={-1}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onKeyDown={handleImeKeyDown}
            onKeyUp={handleImeKeyUp}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={handleCompositionEnd}
            onInput={handleImeInput}
            onPaste={handlePaste}
          />
          <ViewportOverlays hasFrame={hasFrame} status={status} errorMessage={errorMessage} onRetry={handleRetry} />
        </div>
      </ContextMenu>
    </div>
  );
}

/** @param {any} props */
export function BrowserViewport({ adapter = null, ...props }) {
  const ViewportImpl = adapter || CdpScreencastViewport;
  return <ViewportImpl {...props} />;
}

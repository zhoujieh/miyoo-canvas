// @ts-check
import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { projectUrl, readPageToken, refreshPageToken } from '../canvas/project-path.mjs';
import { ContextMenu as RawContextMenu, Text as RawText } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  computeCdpModifiers,
  mapKeyEventToCdp,
  mapMouseButtonToCdp,
  mapWheelEventToCdp,
} from './docs-browser-model.mjs';

const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {string} [pathname] */
function buildDocsBrowserWsUrl(pathname) {
  if (typeof window === 'undefined') return '';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = projectUrl('/api/docs-browser/ws', pathname);
  const token = readPageToken();
  const query = token ? `?pageToken=${encodeURIComponent(token)}` : '';
  return `${proto}//${window.location.host}${base}${query}`;
}

/**
 * 默认网页投屏视口实现：基于本机 Chrome CDP Screencast + WebSocket 双向桥接。
 * 支持高清 DPR 渲染、触控板双指平滑滚动、快捷键与中文 IME 组合输入转发。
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
  const tokenRetriedRef = useRef(false);
  const isUnmountedRef = useRef(false);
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
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }, []);

  const updateStatus = useCallback((/** @type {string} */ nextStatus, nextError = '') => {
    setStatus(nextStatus);
    setErrorMessage(nextError);
    onStatusChangeRef.current?.({ status: nextStatus, error: nextError });
  }, []);

  const measureViewport = useCallback(() => {
    const el = hostRef.current;
    const rect = el?.getBoundingClientRect?.();
    const width = Math.max(320, Math.round(rect?.width || 560));
    const height = Math.max(240, Math.round(rect?.height || 640));
    const dpr = Math.min(2, Math.max(1, Number(window?.devicePixelRatio) || 1));
    return { width, height, dpr };
  }, []);

  const drawFrame = useCallback((/** @type {string} */ base64Data, format = 'jpeg') => {
    const canvas = canvasRef.current;
    if (!canvas || typeof Image === 'undefined') return;
    const img = new Image();
    img.onload = () => {
      const targetCanvas = canvasRef.current;
      if (!targetCanvas) return;
      const ctx = targetCanvas.getContext('2d');
      if (!ctx) return;
      if (targetCanvas.width !== img.naturalWidth || targetCanvas.height !== img.naturalHeight) {
        targetCanvas.width = img.naturalWidth;
        targetCanvas.height = img.naturalHeight;
      }
      ctx.drawImage(img, 0, 0, targetCanvas.width, targetCanvas.height);
      setHasFrame(true);
    };
    const mime = format === 'png' ? 'image/png' : 'image/jpeg';
    img.src = `data:${mime};base64,${base64Data}`;
  }, []);

  const ensureConnectedAndOpen = useCallback((targetUrl = '', { isRetry = false } = {}) => {
    const urlToOpen = targetUrl || pendingUrlRef.current || '';
    pendingUrlRef.current = urlToOpen;
    if (wsRef.current && wsRef.current.readyState === 1) {
      if (urlToOpen) {
        sendMessage({ type: 'navigate', url: urlToOpen });
      }
      return;
    }
    if (wsRef.current && wsRef.current.readyState === 0) return;

    if (!isRetry) {
      tokenRetriedRef.current = false;
    }

    const wsUrl = buildDocsBrowserWsUrl();
    if (!wsUrl) return;
    updateStatus('connecting', '');
    const factory = wsFactoryRef.current;
    const ws = typeof factory === 'function' ? factory(wsUrl) : new WebSocket(wsUrl);
    const attemptTabId = tabId;
    let opened = false;
    wsRef.current = ws;

    ws.onopen = () => {
      opened = true;
      tokenRetriedRef.current = false;
      const { width, height, dpr } = measureViewport();
      lastSizeRef.current = { width, height, dpr };
      ws.send(JSON.stringify({
        type: 'open',
        tabId: attemptTabId,
        url: pendingUrlRef.current,
        width,
        height,
        dpr,
      }));
    };

    ws.onmessage = (/** @type {MessageEvent} */ event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'ready') {
        updateStatus('ready', '');
        return;
      }
      if (msg.type === 'frame' && typeof msg.data === 'string') {
        updateStatus('ready', '');
        drawFrame(msg.data, msg.format);
        return;
      }
      if (msg.type === 'nav') {
        const nextNav = {
          url: msg.url || '',
          title: msg.title || '',
          canGoBack: Boolean(msg.canGoBack),
          canGoForward: Boolean(msg.canGoForward),
        };
        navRef.current = nextNav;
        onNavChangeRef.current?.(nextNav);
        return;
      }
      if (msg.type === 'error') {
        updateStatus('error', msg.message || '内置浏览器连接异常');
      }
    };

    ws.onerror = () => {
      // 首次建连尚未 open 时，留给 onclose 自动尝试续签 pageToken 并重连一次
      if (opened || tokenRetriedRef.current) {
        updateStatus('error', '无法连接内置浏览器投屏通道');
      }
    };

    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      if (isUnmountedRef.current || tabIdRef.current !== attemptTabId) return;
      if (!opened && !tokenRetriedRef.current) {
        tokenRetriedRef.current = true;
        updateStatus('connecting', '');
        Promise.resolve(refreshPageToken()).then(nextToken => {
          if (isUnmountedRef.current || tabIdRef.current !== attemptTabId) return;
          if (nextToken) {
            ensureConnectedAndOpen(pendingUrlRef.current, { isRetry: true });
          } else {
            updateStatus('error', '无法连接内置浏览器投屏通道');
          }
        }).catch(() => {
          if (!isUnmountedRef.current && tabIdRef.current === attemptTabId) {
            updateStatus('error', '无法连接内置浏览器投屏通道');
          }
        });
      }
    };
  }, [drawFrame, measureViewport, sendMessage, tabId, updateStatus]);

  // 仅在组件真正卸载或 tabId 变化时清理 WS，避免父组件回调引用变动误杀连接
  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'close' }));
          ws.close();
        } catch { /* 忽略关闭异常 */ }
      }
    };
  }, [tabId]);

  useEffect(() => {
    if (initialUrl) {
      ensureConnectedAndOpen(initialUrl);
    }
  }, [ensureConnectedAndOpen, initialUrl]);

  useEffect(() => {
    if (!active) return undefined;
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return undefined;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const { width, height, dpr } = measureViewport();
        const prev = lastSizeRef.current;
        if (prev.width === width && prev.height === height && prev.dpr === dpr) return;
        lastSizeRef.current = { width, height, dpr };
        sendMessage({ type: 'resize', width, height, dpr });
      }, 80);
    });
    observer.observe(host);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [active, measureViewport, sendMessage]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    /** @param {WheelEvent} event */
    function onWheel(event) {
      if (!wsRef.current || wsRef.current.readyState !== 1) return;
      event.preventDefault();
      const rect = canvas?.getBoundingClientRect();
      sendMessage({ type: 'mouse', event: mapWheelEventToCdp(event, rect) });
    }
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [sendMessage]);

  useImperativeHandle(controllerRef, () => ({
    navigate(/** @type {string} */ nextUrl) {
      pendingUrlRef.current = nextUrl;
      ensureConnectedAndOpen(nextUrl);
    },
    back() {
      sendMessage({ type: 'back' });
    },
    forward() {
      sendMessage({ type: 'forward' });
    },
    reload() {
      if (!wsRef.current || wsRef.current.readyState !== 1) {
        if (pendingUrlRef.current || navRef.current.url) {
          ensureConnectedAndOpen(navRef.current.url || pendingUrlRef.current);
        }
        return;
      }
      sendMessage({ type: 'reload' });
    },
  }), [ensureConnectedAndOpen, sendMessage]);

  const focusImeProxy = useCallback(() => {
    imeInputRef.current?.focus?.({ preventScroll: true });
  }, []);

  const toCanvasPoint = useCallback((/** @type {any} */ event) => {
    const rect = canvasRef.current?.getBoundingClientRect?.();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.round(event.clientX - rect.left)),
      y: Math.max(0, Math.round(event.clientY - rect.top)),
    };
  }, []);

  const handleMouseDown = useCallback((/** @type {any} */ event) => {
    if (event.button === 2) return;
    focusImeProxy();
    const { x, y } = toCanvasPoint(event);
    sendMessage({
      type: 'mouse',
      event: {
        type: 'mousePressed',
        x,
        y,
        button: mapMouseButtonToCdp(event.button),
        clickCount: Math.max(1, event.detail || 1),
        modifiers: computeCdpModifiers(event),
      },
    });
  }, [focusImeProxy, sendMessage, toCanvasPoint]);

  const handleMouseUp = useCallback((/** @type {any} */ event) => {
    if (event.button === 2) return;
    const { x, y } = toCanvasPoint(event);
    sendMessage({
      type: 'mouse',
      event: {
        type: 'mouseReleased',
        x,
        y,
        button: mapMouseButtonToCdp(event.button),
        clickCount: Math.max(1, event.detail || 1),
        modifiers: computeCdpModifiers(event),
      },
    });
  }, [sendMessage, toCanvasPoint]);

  const handleMouseMove = useCallback((/** @type {any} */ event) => {
    const now = Date.now();
    if (now - lastMoveAtRef.current < 16) return;
    lastMoveAtRef.current = now;
    const { x, y } = toCanvasPoint(event);
    sendMessage({
      type: 'mouse',
      event: {
        type: 'mouseMoved',
        x,
        y,
        modifiers: computeCdpModifiers(event),
      },
    });
  }, [sendMessage, toCanvasPoint]);

  const handleImeKeyDown = useCallback((/** @type {any} */ event) => {
    if (composingRef.current || event.nativeEvent?.isComposing || event.key === 'Process') return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'r') {
      event.preventDefault();
      sendMessage({ type: 'reload' });
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
      // 交给 paste 事件通过 Input.insertText 准确透传剪贴板文本。
      return;
    }
    const mapped = mapKeyEventToCdp(event, 'rawKeyDown');
    if (event.key.length > 1 || event.metaKey || event.ctrlKey || event.altKey) {
      event.preventDefault();
    }
    sendMessage({ type: 'key', event: mapped });
  }, [sendMessage]);

  const handleImeKeyUp = useCallback((/** @type {any} */ event) => {
    if (composingRef.current || event.nativeEvent?.isComposing || event.key === 'Process') return;
    sendMessage({ type: 'key', event: mapKeyEventToCdp(event, 'keyUp') });
  }, [sendMessage]);

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback((/** @type {any} */ event) => {
    composingRef.current = false;
    const text = event.data || event.currentTarget.value || '';
    event.currentTarget.value = '';
    if (text) {
      sendMessage({ type: 'insertText', text });
    }
  }, [sendMessage]);

  const handleImeInput = useCallback((/** @type {any} */ event) => {
    if (composingRef.current || event.nativeEvent?.isComposing) return;
    const text = event.currentTarget.value;
    event.currentTarget.value = '';
    if (!text) return;
    // 单字符 ASCII 已在 rawKeyDown 透传；多字符或非 ASCII（如中文/粘贴回退）走 insertText。
    if (text.length > 1 || /[^\x20-\x7E]/.test(text)) {
      sendMessage({ type: 'insertText', text });
    }
  }, [sendMessage]);

  const handlePaste = useCallback((/** @type {any} */ event) => {
    const text = event.clipboardData?.getData?.('text/plain');
    if (!text) return;
    event.preventDefault();
    sendMessage({ type: 'insertText', text });
  }, [sendMessage]);

  const currentUrl = navRef.current.url || pendingUrlRef.current || '';
  const contextItems = [
    {
      id: 'reload',
      label: '刷新页面',
      icon: <Glyph name="RefreshCw" size={14} />,
      onClick: () => sendMessage({ type: 'reload' }),
    },
    ...(currentUrl ? [
      {
        id: 'copy-url',
        label: '复制当前链接',
        icon: <Glyph name="Copy" size={14} />,
        onClick: () => onCopyUrl?.(currentUrl),
      },
      {
        id: 'open-external',
        label: '在系统浏览器打开',
        icon: <Glyph name="ExternalLink" size={14} />,
        onClick: () => onOpenExternal?.(currentUrl),
      },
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
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onMouseMove={handleMouseMove}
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
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onInput={handleImeInput}
            onPaste={handlePaste}
          />
          {!hasFrame && status === 'idle' && (
            <div className="docs-browser-state-overlay" data-testid="docs-browser-empty">
              <Glyph name="Globe" size={24} />
              <Text color="secondary" size="sm">输入飞书或任意网页链接回车打开</Text>
            </div>
          )}
          {!hasFrame && (status === 'connecting' || status === 'ready') && (
            <div className="docs-browser-state-overlay" data-testid="docs-browser-loading">
              <Text color="secondary" size="sm">正在连接页面…</Text>
            </div>
          )}
          {status === 'error' && (
            <div className="docs-browser-state-overlay" data-testid="docs-browser-error">
              <Text color="danger" size="sm">{errorMessage || '无法加载网页'}</Text>
            </div>
          )}
        </div>
      </ContextMenu>
    </div>
  );
}

/**
 * 面向未来桌面端抽象的通用网页视口适配器：
 * - 默认使用 CdpScreencastViewport（本机 Chrome CDP 投屏）；
 * - 未来桌面端可注入自定义 adapter（如原生 WebContentsView），上层地址栏与 Tab 容器零感知。
 * @param {any} props
 */
export function BrowserViewport({ adapter = null, ...props }) {
  const ViewportImpl = adapter || CdpScreencastViewport;
  return <ViewportImpl {...props} />;
}

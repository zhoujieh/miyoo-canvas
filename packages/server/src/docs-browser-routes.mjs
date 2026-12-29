// @ts-check
import { spawn } from 'node:child_process';
import { disposeQuietly } from '@miyoo/schema/errors';
import { normalizeAllowedHttpUrl } from './docs-browser-engine.mjs';
import { rejectUpgradeSocket } from './public-auth.mjs';
import { verifySameOriginAndPageToken } from './security-gateway.mjs';
import { readJsonBodyLimited } from './v14-routes.mjs';
import { acceptWebSocketUpgrade } from './ws-server-codec.mjs';

const PUBLIC_FORBIDDEN_BODY = Object.freeze({
  ok: false,
  code: 'PUBLIC_ROUTE_FORBIDDEN',
  message: '公网评审模式禁止访问内置浏览器接口',
});

export const DOCS_BROWSER_FRAME_BACKPRESSURE_BYTES = 512 * 1024;
const FRAME_HEADER_JPEG = 0x01;
const FRAME_HEADER_PNG = 0x02;

/**
 * 将投屏帧编码为二进制 WS 载荷：[1 字节格式头: 0x01=jpeg, 0x02=png] + 原始图片字节。
 * @param {string | undefined} format
 * @param {Buffer | Uint8Array | string | undefined} data
 * @returns {Buffer | null}
 */
export function encodeBinaryImageFrame(format, data) {
  const raw = Buffer.isBuffer(data)
    ? data
    : (data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : (typeof data === 'string' && data.length > 0 ? Buffer.from(data, 'base64') : null));
  if (!raw || raw.length === 0) return null;
  const out = Buffer.allocUnsafe(1 + raw.length);
  out[0] = format === 'png' ? FRAME_HEADER_PNG : FRAME_HEADER_JPEG;
  raw.copy(out, 1);
  return out;
}

/**
 * @param {string} targetUrl
 * @param {{ platform?: string, launch?: typeof spawn }} [options]
 */
async function openUrlInSystemBrowser(targetUrl, { platform = process.platform, launch = spawn } = {}) {
  const safeUrl = normalizeAllowedHttpUrl(targetUrl);
  if (!safeUrl) return { status: 400, body: { ok: false, message: '仅支持在系统浏览器打开 http:// 或 https:// 链接' } };
  /** @type {Record<string, [string, string[]]>} */
  const commands = {
    darwin: ['open', [safeUrl]],
    linux: ['xdg-open', [safeUrl]],
    win32: ['cmd.exe', ['/d', '/c', 'start', '""', safeUrl]],
  };
  if (!Object.hasOwn(commands, platform)) {
    return { status: 501, body: { ok: false, message: '当前平台不支持打开系统浏览器' } };
  }
  const [command, args] = commands[platform];
  try {
    await new Promise((resolve, reject) => {
      let stderrTail = '';
      const child = launch(command, args, {
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: platform === 'win32',
      });
      child.stderr?.on?.('data', chunk => {
        stderrTail = (stderrTail + Buffer.from(chunk).toString('utf8')).slice(-512);
      });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve(undefined);
        else reject(new Error((signal ?? `退出码 ${code}`) + (stderrTail.trim() ? `：${stderrTail.trim()}` : '')));
      });
    });
    return { status: 200, body: { ok: true } };
  } catch (error) {
    const err = /** @type {NodeJS.ErrnoException} */ (error);
    return { status: 502, body: { ok: false, message: `无法打开系统浏览器：${err.code ?? err.message}` } };
  }
}

/**
 * 处理 /{slug}/api/docs-browser/* HTTP 路由。
 * 公网评审模式一律物理拒绝 403，绝不触发本机 Chrome 探测或启动。
 */
/**
 * @param {import('node:http').IncomingMessage} request
 * @param {string} subpath
 * @param {{ origin?: string, isPublicReview?: boolean, verifyPageToken?: ((token: string) => boolean) | null, engine?: any, openExternalUrl?: (url: string) => Promise<any> }} [options]
 */
export async function handleDocsBrowserRoute(request, subpath, {
  origin,
  isPublicReview = false,
  verifyPageToken = null,
  engine = null,
  openExternalUrl = openUrlInSystemBrowser,
} = {}) {
  if (isPublicReview) {
    return { status: 403, body: PUBLIC_FORBIDDEN_BODY };
  }

  const originErr = verifySameOriginAndPageToken(request, /** @type {string} */ (origin), {
    verifyPageToken: /** @type {any} */ (verifyPageToken),
    requirePageToken: subpath === '/api/docs-browser/warmup',
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站访问内置浏览器接口',
  });
  if (originErr) {
    return { status: originErr.status, body: originErr.body };
  }

  if (subpath === '/api/docs-browser/warmup') {
    if (request.method !== 'POST') {
      return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'POST' } };
    }
    void engine?.warmup?.();
    return { status: 200, body: { ok: true } };
  }

  if (subpath === '/api/docs-browser/status') {
    if (request.method !== 'GET') {
      return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'GET' } };
    }
    if (!engine) {
      return { status: 503, body: { ok: false, message: '内置浏览器引擎未启用' } };
    }
    return { status: 200, body: await engine.status() };
  }

  if (subpath === '/api/docs-browser/open-external') {
    if (request.method !== 'POST') {
      return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'POST' } };
    }
    const body = await readJsonBodyLimited(request, 4096);
    if (!body || typeof body.url !== 'string') {
      return { status: 400, body: { ok: false, message: '缺少有效的网页链接 url' } };
    }
    return await openExternalUrl(body.url);
  }

  if (subpath === '/api/docs-browser/close-tab') {
    if (request.method !== 'POST') {
      return { status: 405, body: { ok: false, message: '请求方法不受支持' }, headers: { Allow: 'POST' } };
    }
    const body = await readJsonBodyLimited(request, 2048);
    if (!body || typeof body.tabId !== 'string' || !body.tabId.trim()) {
      return { status: 400, body: { ok: false, message: '缺少 tabId' } };
    }
    await engine?.closeTab?.(body.tabId.trim());
    return { status: 200, body: { ok: true } };
  }

  return { status: 404, body: { ok: false, message: '内置浏览器接口路径不存在' } };
}

/** @param {any} socket */
function isUsableSocket(socket) {
  return Boolean(socket && !socket.destroyed && !socket.readableEnded && socket.writable);
}

/**
 * 在主服务 upgrade 阶段解析项目短名、按需加载 runtime 并严格执行鉴权后再升级 WS。
 * 未知 slug 或无法取得 verifyPageToken 一律 403 拒绝，绝不退化放行。
 * @param {any} params
 */
export async function resolveAndUpgradeDocsBrowserWs({
  request,
  socket,
  head,
  rawSlug,
  origin,
  isPublicReview = false,
  projectsBySlug,
  syncRegistry,
  getOrLoadRuntime,
  engine = null,
  upgrades = null,
  docsBrowserWsCounts = null,
  isClosing = () => false,
  touchGlobalActivity = null,
}) {
  if (!isUsableSocket(socket)) return socket?.destroy?.();
  if (isPublicReview) return rejectUpgradeSocket(socket, 403, 'Forbidden');
  upgrades?.add?.(socket);
  socket.once?.('close', () => upgrades?.delete?.(socket));
  socket.once?.('end', () => socket.destroy?.());
  socket.on?.('error', () => socket.destroy?.());

  let slug = null;
  let rt = null;
  try {
    slug = rawSlug ? decodeURIComponent(rawSlug) : null;
    if (!slug) return rejectUpgradeSocket(socket, 403, 'Forbidden');
    let meta = projectsBySlug?.get?.(slug);
    if (!meta && typeof syncRegistry === 'function') {
      await syncRegistry();
      if (!isUsableSocket(socket) || isClosing()) return socket.destroy?.();
      meta = projectsBySlug?.get?.(slug);
    }
    if (!meta) return rejectUpgradeSocket(socket, 403, 'Forbidden');
    rt = await getOrLoadRuntime(meta);
  } catch {
    return isUsableSocket(socket) ? rejectUpgradeSocket(socket, 403, 'Forbidden') : socket.destroy?.();
  }
  if (!isUsableSocket(socket) || isClosing()) return socket.destroy?.();
  if (!rt || typeof rt.verifyPageToken !== 'function') {
    return rejectUpgradeSocket(socket, 403, 'Forbidden');
  }

  let counted = false;
  const onActivity = () => {
    const now = Date.now();
    rt.lastActivity = now;
    touchGlobalActivity?.(now);
  };
  handleDocsBrowserWsUpgrade({
    request,
    socket,
    head,
    origin,
    isPublicReview: false,
    verifyPageToken: rt.verifyPageToken,
    engine,
    upgrades,
    onActivity,
    onConnectionOpen: () => {
      if (counted || !docsBrowserWsCounts) return;
      counted = true;
      docsBrowserWsCounts.set(slug, (docsBrowserWsCounts.get(slug) ?? 0) + 1);
    },
    onConnectionClose: () => {
      if (!counted || !docsBrowserWsCounts) return;
      counted = false;
      const next = (docsBrowserWsCounts.get(slug) ?? 1) - 1;
      if (next <= 0) docsBrowserWsCounts.delete(slug);
      else docsBrowserWsCounts.set(slug, next);
    },
  });
}

/**
 * @param {any} ws
 * @param {(() => void) | null} onActivity
 * @param {() => void} onChromeExited
 */
function createDocsBrowserEventForwarder(ws, onActivity, onChromeExited) {
  return Object.assign((/** @type {any} */ event) => {
    if (event?.type === 'error' && event?.code === 'CHROME_EXITED') {
      onChromeExited();
    }
    if (!ws.isOpen()) return;
    if (event?.type === 'frame') {
      onActivity?.();
      const binaryFrame = encodeBinaryImageFrame(event.format, event.data);
      if (binaryFrame) ws.send(binaryFrame);
      return;
    }
    ws.send(event);
  }, {
    whenDrained: () => {
      if (!ws.isOpen()) return null;
      const buffered = typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0;
      if (buffered <= DOCS_BROWSER_FRAME_BACKPRESSURE_BYTES) return null;
      return typeof ws.whenDrained === 'function' ? ws.whenDrained(1500) : null;
    },
  });
}

/**
 * 处理本机同源 /api/docs-browser/ws（或 /{slug}/api/docs-browser/ws）WebSocket 升级与 CDP 双向桥接。
 * 公网评审模式物理拒绝 403，严格校验 Origin 同源与页面令牌。
 */
/** @param {{ request?: any, socket?: any, head?: any, origin?: string, isPublicReview?: boolean, verifyPageToken?: ((token: string) => boolean) | null, engine?: any, upgrades?: Set<any> | null, onActivity?: (() => void) | null, onConnectionOpen?: ((ws: any) => void) | null, onConnectionClose?: ((ws: any) => void) | null }} [options] */
export function handleDocsBrowserWsUpgrade({
  request,
  socket,
  head,
  origin,
  isPublicReview = false,
  verifyPageToken = null,
  engine = null,
  upgrades = null,
  onActivity = null,
  onConnectionOpen = null,
  onConnectionClose = null,
} = {}) {
  if (isPublicReview) {
    return rejectUpgradeSocket(socket, 403, 'Forbidden');
  }
  if (!engine) {
    return rejectUpgradeSocket(socket, 503, 'Service Unavailable');
  }
  const reqOrigin = request.headers.origin;
  if (!reqOrigin || reqOrigin !== origin) {
    return rejectUpgradeSocket(socket, 403, 'Forbidden');
  }
  if (typeof verifyPageToken !== 'function') {
    return rejectUpgradeSocket(socket, 403, 'Forbidden');
  }
  let queryToken = '';
  try {
    queryToken = new URL(request.url ?? '/', origin).searchParams.get('pageToken') || '';
  } catch {
    return rejectUpgradeSocket(socket, 403, 'Forbidden');
  }
  if (!queryToken || !verifyPageToken(queryToken)) {
    return rejectUpgradeSocket(socket, 403, 'Forbidden');
  }

  if (!isUsableSocket(socket)) return socket?.destroy?.();
  const ws = acceptWebSocketUpgrade(request, socket, head);
  if (!ws) return;

  upgrades?.add?.(socket);
  onConnectionOpen?.(ws);
  onActivity?.();
  socket.once?.('close', () => upgrades?.delete?.(socket));

  /** @type {string | null} */
  let boundTabId = null;
  let openToken = 0;
  const onEngineEvent = createDocsBrowserEventForwarder(ws, onActivity, () => { boundTabId = null; });

  ws.onMessage(async (/** @type {string | Buffer} */ raw) => {
    onActivity?.();
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const type = msg.type;
    try {
      if (type === 'open') {
        const nextTabId = typeof msg.tabId === 'string' ? msg.tabId.trim() : '';
        if (!nextTabId) return;
        const attemptToken = ++openToken;
        const prevTabId = boundTabId;
        if (prevTabId && prevTabId !== nextTabId) {
          boundTabId = null;
          await engine.closeTab(prevTabId, onEngineEvent);
        }
        const opened = await engine.openTab({
          tabId: nextTabId,
          url: typeof msg.url === 'string' ? msg.url : '',
          width: msg.width,
          height: msg.height,
          dpr: msg.dpr,
          onEvent: onEngineEvent,
        });
        if (!ws.isOpen() || attemptToken !== openToken) {
          void disposeQuietly(() => engine.closeTab(nextTabId, onEngineEvent));
          return;
        }
        boundTabId = nextTabId;
        ws.send({ type: 'ready', tabId: nextTabId, url: opened.url, title: opened.title });
        return;
      }
      if (!boundTabId) return;
      if (type === 'navigate') {
        await engine.navigateTab(boundTabId, msg.url);
      } else if (type === 'back') {
        await engine.goBack(boundTabId);
      } else if (type === 'forward') {
        await engine.goForward(boundTabId);
      } else if (type === 'reload') {
        await engine.reloadTab(boundTabId);
      } else if (type === 'resize') {
        await engine.resizeTab(boundTabId, { width: msg.width, height: msg.height, dpr: msg.dpr });
      } else if (type === 'mouse') {
        await engine.dispatchMouse(boundTabId, msg.event ?? msg);
      } else if (type === 'key') {
        await engine.dispatchKey(boundTabId, msg.event ?? msg);
      } else if (type === 'insertText') {
        await engine.insertText(boundTabId, msg.text);
      } else if (type === 'close') {
        openToken += 1;
        const closingId = boundTabId;
        boundTabId = null;
        await engine.closeTab(closingId, onEngineEvent);
      }
    } catch (error) {
      if (type === 'open') boundTabId = null;
      if (ws.isOpen()) {
        const err = /** @type {NodeJS.ErrnoException} */ (error);
        ws.send({
          type: 'error',
          code: err?.code || 'DOCS_BROWSER_ERROR',
          message: err?.message || '内置浏览器操作失败',
        });
      }
    }
  });

  ws.onClose(() => {
    openToken += 1;
    onConnectionClose?.(ws);
    if (boundTabId) {
      const closingId = boundTabId;
      boundTabId = null;
      void disposeQuietly(() => engine.closeTab(closingId, onEngineEvent));
    }
  });
}

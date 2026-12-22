import { createHash } from 'node:crypto';
import { isAppContainerActive } from '@miyoo/schema/container';
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { effectiveBoardIdentityId, effectiveBoardMockId } from '@miyoo/schema/board-subdomain';
import { deviceGeometry } from '@miyoo/schema/layout';
import { isLoginEligibleService, isValidLoggedInCookieName } from '@miyoo/schema/service-login';
import { liveSource } from '../../canvas/src/board/live-budget.mjs';

export const DEFAULT_SNAPSHOT_TTL_MS = 30 * 60_000;
export const MIN_SNAPSHOT_TTL_MS = 10_000;
export const MAX_SNAPSHOT_TTL_MS = 86_400_000;
export const DEFAULT_SNAPSHOT_CONCURRENCY = 4;
export const MIN_SNAPSHOT_CONCURRENCY = 1;
export const MAX_SNAPSHOT_CONCURRENCY = 8;
const DEFAULT_QUEUE_LIMIT = 64;

const browserIdle = 30_000;
const pageDeadline = 15_000;
const cacheBytes = 32 * 1024 * 1024;

function parsePositiveIntClamped(value, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  const parsed = typeof value === 'number'
    ? value
    : (typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : NaN);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function resolveSnapshotConcurrency(value = process.env.MIYOO_SNAPSHOT_CONCURRENCY) {
  return parsePositiveIntClamped(value, DEFAULT_SNAPSHOT_CONCURRENCY, MIN_SNAPSHOT_CONCURRENCY, MAX_SNAPSHOT_CONCURRENCY);
}

export function resolveSnapshotTtlMs(value = process.env.MIYOO_SNAPSHOT_TTL_MS) {
  return parsePositiveIntClamped(value, DEFAULT_SNAPSHOT_TTL_MS, MIN_SNAPSHOT_TTL_MS, MAX_SNAPSHOT_TTL_MS);
}

// 在隔离的画布源内只挂一块已登记的 App 入口。沿用正常宿主的来源、窗口、
// 逐文档绑定及 CSP，未确认上下文或跳转到别处时不产图。此函数在快照浏览器执行。
function mountAppEntry({ origin, slug, id, url, bridgeOrigin, width, height, theme, themeVia, params, deviceSafeArea, isPc }) {
  const entry = new URL(url);
  if (location.origin !== origin || (slug && location.pathname !== '/' + encodeURIComponent(slug) + '/') ||
      entry.origin !== bridgeOrigin || !document.getElementById('workspace')) return false;
  const frameContextPath = (slug ? '/' + encodeURIComponent(slug) : '') + '/api/frame-context';
  const frame = document.createElement('iframe');
  frame.style.cssText = 'border:0;position:fixed;inset:0;width:100%;height:100%';
  const channel = 'miyoo-bridge/1';
  const frameId = crypto.randomUUID(), token = crypto.randomUUID();
  let confirmation;
  window.addEventListener('message', async event => {
    const msg = event.data;
    if (event.source !== frame.contentWindow || event.origin !== bridgeOrigin || msg?.channel !== channel) return;
    if (msg.type === 'board-request' || msg.type === 'nested-release') {
      const nested = msg.type === 'nested-release';
      const format = nested ? /^[a-f0-9]{36}$/ : /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
      if (typeof msg.nonce !== 'string' || !format.test(msg.nonce)) return;
      const reply = fetch(frameContextPath, { method: 'POST', headers: {
        'X-Miyoo-Frame': msg.nonce, 'X-Miyoo-Origin': bridgeOrigin,
        'X-Miyoo-Board': nested ? '' : encodeURIComponent(id),
      } }).then(response => response.status === 204, () => false);
      if (!nested) {
        confirmation = reply;
        window.miyooSnapshotReady = undefined;
      }
    } else if (msg.type === 'hello' && msg.sandboxed === false) {
      const initialSafeArea = deviceSafeArea ? {
        safeArea: deviceSafeArea,
        deviceSafeArea,
        isPc: Boolean(isPc),
        theme,
        stackEnabled: false,
        hasStackParent: false,
        themeParam: '',
      } : null;
      frame.contentWindow.postMessage({
        channel, frameId, token, type: 'init',
        ...(initialSafeArea ? { initialSafeArea } : {}),
      }, bridgeOrigin);
    } else if (msg.frameId === frameId && msg.token === token && msg.type === 'pagehide') {
      confirmation = null;
      window.miyooSnapshotReady = false;
    } else if (msg.frameId === frameId && msg.token === token && msg.type === 'state') {
      const pending = confirmation;
      const confirmed = await pending;
      if (pending !== confirmation) return;
      const state = msg.state;
      const actual = new URL(state.url);
      for (const key of params) if (!entry.searchParams.has(key)) actual.searchParams.delete(key);
      window.miyooSnapshotReady = confirmed && !state.loadFailed && !state.sandboxed &&
        actual.origin === entry.origin && actual.pathname === entry.pathname && actual.hash === entry.hash &&
        actual.searchParams.toString() === entry.searchParams.toString() &&
        state.viewport?.w === width && state.viewport?.h === height;
      if (window.miyooSnapshotReady && themeVia === 'bridge') {
        frame.contentWindow.postMessage({ channel, frameId, token, type: 'request',
          id: 'theme', cmd: 'setTheme', payload: { theme } }, bridgeOrigin);
      }
    }
  });
  frame.src = url;
  document.body.replaceChildren(frame);
  return true;
}

async function launchRenderer() {
  const candidates = [process.env.MIYOO_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  let executable;
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) {
      executable = candidate;
      break;
    }
  }
  if (!executable) throw new Error('找不到用于生成画板快照的 Chromium');
  const profile = await mkdtemp(path.join(tmpdir(), 'miyoo-snapshots-'));
  const chrome = spawn(executable, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const listeners = new Set();
  let serial = 0, buffer = '', closed = false;
  const stopped = new Promise(resolve => chrome.once('close', resolve)).then(async () => {
    closed = true;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('快照浏览器已关闭'));
    }
    pending.clear();
    await rm(profile, { recursive: true, force: true });
  });
  chrome.on('error', () => {});
  const [input, output] = chrome.stdio.slice(3);
  input.on('error', () => chrome.kill());
  output.on('error', () => chrome.kill());
  output.setEncoding('utf8');
  output.on('data', data => {
    buffer += data;
    const messages = buffer.split('\0');
    buffer = messages.pop();
    for (const message of messages) {
      if (!message) continue;
      const reply = JSON.parse(message);
      if (reply.method) {
        for (const listener of listeners) listener(reply);
        continue;
      }
      const request = pending.get(reply.id);
      if (!request) continue;
      pending.delete(reply.id);
      clearTimeout(request.timer);
      if (reply.error) request.reject(new Error('浏览器快照指令失败'));
      else request.resolve(reply.result);
    }
  });
  function call(method, params = {}, sessionId) {
    if (closed) return Promise.reject(new Error('快照浏览器已关闭'));
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('浏览器快照指令超时'));
      }, method === 'Page.navigate' ? pageDeadline : 15000);
      pending.set(id, { resolve, reject, timer });
      input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  return {
    get closed() { return closed; },
    async close() { chrome.kill(); await stopped; },
    async render({ url, width, height, theme, themeVia, app }) {
      const { browserContextId } = await call('Target.createBrowserContext');
      let session;
      const statuses = new Map();
      const responseStatus = ({ sessionId, method, params }) => {
        if (sessionId === session && method === 'Network.responseReceived' && params.type === 'Document') {
          statuses.set(params.loaderId, params.response.status);
        }
      };
      listeners.add(responseStatus);
      try {
        const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
        ({ sessionId: session } = await call('Target.attachToTarget', { targetId, flatten: true }));
        const page = (method, params) => call(method, params, session);
        // 页面仍按原设备尺寸排版，只缩小高分辨率快照的输出。
        const scale = Math.min(1, 1200 / Math.max(width, height));
        await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
        await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme },
          { name: 'prefers-reduced-motion', value: 'reduce' }] });
        await page('Network.enable');
        const start = Date.now();
        if (app) await page('Network.setBlockedURLs', { urls: [app.origin + '/ui/*'] });
        const appUrl = app ? app.origin + (app.slug ? '/' + encodeURIComponent(app.slug) + '/' : '/') : url;
        const navigation = await page('Page.navigate', { url: appUrl });
        let mounted = false;
        if (navigation.errorText || navigation.isDownload || !navigation.loaderId) throw new Error('页面无法打开');
        while (Date.now() - start < pageDeadline) {
          const status = statuses.get(navigation.loaderId);
          if (status >= 400) throw new Error('页面返回错误状态');
          if (status >= 200) {
            const { result } = await page('Runtime.evaluate', {
              expression: 'document.readyState === "complete" && location.protocol !== "chrome-error:"',
              returnByValue: true,
            });
            if (result?.value === true) {
              if (app && !mounted) {
                const args = JSON.stringify({ ...app, url, width, height, theme, themeVia });
                const mountedFrame = await page('Runtime.evaluate', {
                  expression: '(' + mountAppEntry.toString() + ')(' + args + ')', returnByValue: true,
                });
                if (!mountedFrame.result?.value) throw new Error('快照宿主未就绪');
                mounted = true;
              }
              if (app) {
                const ready = await page('Runtime.evaluate', { expression: 'window.miyooSnapshotReady', returnByValue: true });
                if (ready.result?.value === false) throw new Error('快照与入口不符');
                if (!ready.result?.value) { await delay(30); continue; }
              }
              const prepare = !app && themeVia === 'bridge'
                ? 'window.dispatchEvent(new CustomEvent("miyoo:theme", { detail: { theme: ' + JSON.stringify(theme) + ' } }));' : '';
              await page('Runtime.evaluate', { awaitPromise: true, expression: prepare +
                'Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 200))])' +
                '.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))' });
              const { data } = await page('Page.captureScreenshot', { format: 'webp', quality: 84 });
              if (app && !(await page('Runtime.evaluate', { expression: 'window.miyooSnapshotReady === true' })).result?.value) {
                throw new Error('截图时页面已切换');
              }
              return Buffer.from(data, 'base64');
            }
          }
          await delay(30);
        }
        throw new Error('页面未完成加载');
      } finally {
        listeners.delete(responseStatus);
        await call('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    },
  };
}

export function createBoardSnapshots({
  render,
  launch = launchRenderer,
  lifetime,
  concurrency,
  queueLimit = DEFAULT_QUEUE_LIMIT,
  authThrottleMs = 1000,
} = {}) {
  const maxConcurrency = concurrency === undefined
    ? resolveSnapshotConcurrency(process.env.MIYOO_SNAPSHOT_CONCURRENCY)
    : parsePositiveIntClamped(concurrency, DEFAULT_SNAPSHOT_CONCURRENCY, MIN_SNAPSHOT_CONCURRENCY, MAX_SNAPSHOT_CONCURRENCY);
  // 显式传 lifetime: 0 供单测模拟立即过期；未传或非法值则读取并夹紧 MIYOO_SNAPSHOT_TTL_MS。
  const effectiveLifetime = lifetime === 0
    ? 0
    : (Number.isSafeInteger(lifetime) && lifetime > 0
      ? Math.max(MIN_SNAPSHOT_TTL_MS, Math.min(MAX_SNAPSHOT_TTL_MS, lifetime))
      : resolveSnapshotTtlMs(process.env.MIYOO_SNAPSHOT_TTL_MS));
  const maxQueue = parsePositiveIntClamped(queueLimit, DEFAULT_QUEUE_LIMIT, 1, 256);
  let renderer, idle, closed = false, running = 0, bytes = 0;
  const cache = new Map(), requests = new Map(), authNotifyAt = new Map(), authPending = new Map(), queue = [];

  async function browserRender(input) {
    renderer ??= launch();
    const browser = await renderer.catch(error => {
      renderer = undefined;
      throw error;
    });
    if (closed) throw new Error('快照服务已关闭');
    if (browser.closed) {
      renderer = launch();
      return (await renderer).render(input);
    }
    return browser.render(input);
  }

  function cacheImage(key, image, meta) {
    if (closed || image.length > cacheBytes) return;
    bytes -= cache.get(key)?.image.length ?? 0;
    cache.delete(key);
    cache.set(key, { image, time: Date.now(), meta });
    bytes += image.length;
    while (bytes > cacheBytes || cache.size > 96) {
      const oldest = cache.keys().next().value;
      bytes -= cache.get(oldest).image.length;
      cache.delete(oldest);
    }
  }

  function run() {
    while (!closed && running < maxConcurrency && queue.length) {
      running++;
      void queue.shift()().finally(() => {
        running--;
        run();
        if (!running && !closed) idle = setTimeout(stopRenderer, browserIdle);
      });
    }
  }

  function stopRenderer() {
    const browser = renderer;
    renderer = undefined;
    return browser?.then(value => value.close()).catch(() => {});
  }

  function get(key, input, refresh, meta) {
    if (closed) return Promise.reject(new Error('快照服务已关闭'));
    const saved = cache.get(key);
    if (saved) {
      cache.delete(key);
      cache.set(key, saved);
      if (!refresh && Date.now() - saved.time < effectiveLifetime) return Promise.resolve(saved.image);
    }
    const stale = !refresh && saved;
    const existing = requests.get(key);
    if (existing) return stale ? Promise.resolve(stale.image) : existing.promise;
    if (queue.length >= maxQueue) return stale ? Promise.resolve(stale.image) : Promise.reject(new Error('快照队列已满'));
    clearTimeout(idle);
    const reqEntry = { promise: null, meta };
    const promise = new Promise((resolve, reject) => queue.push(async () => {
      try {
        if (closed) throw new Error('快照服务已关闭');
        const image = await (render ?? browserRender)(input);
        if (requests.get(key) === reqEntry) cacheImage(key, image, meta);
        resolve(image);
      } catch (error) {
        if (saved && !refresh) resolve(saved.image);
        else reject(error);
      } finally {
        if (requests.get(key) === reqEntry) requests.delete(key);
      }
    }));
    reqEntry.promise = promise;
    requests.set(key, reqEntry);
    run();
    return stale ? Promise.resolve(stale.image) : promise;
  }

  function deleteKey(key) {
    requests.delete(key);
    const saved = cache.get(key);
    if (!saved) return false;
    bytes -= saved.image.length;
    return cache.delete(key);
  }

  function invalidateWhere(predicate) {
    let removed = false;
    for (const [key, entry] of [...requests]) {
      if (predicate(entry.meta, key)) {
        requests.delete(key);
        removed = true;
      }
    }
    for (const [key, saved] of [...cache]) {
      if (predicate(saved.meta, key)) {
        bytes -= saved.image.length;
        cache.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  return {
    get,
    peek(key) {
      const saved = cache.get(key);
      if (!saved || Date.now() - saved.time >= effectiveLifetime) return undefined;
      return saved.image;
    },
    delete: deleteKey,
    invalidateBoard: boardId => Boolean(boardId) && invalidateWhere(meta => meta?.boardId === boardId),
    invalidateService: (serviceId, { includeShared = false } = {}) => Boolean(serviceId) && invalidateWhere(
      meta => meta?.serviceId === serviceId || (includeShared && meta?.shareCookies === true),
    ),
    notifyAuthChanged(serviceId, includeShared = false, options = null) {
      if (closed) return false;
      const isolatedBoardId = typeof options?.boardId === 'string' && options.boardId ? options.boardId : null;
      if (isolatedBoardId) {
        return invalidateWhere(meta => meta?.boardId === isolatedBoardId);
      }
      if (!serviceId) return false;
      const runInvalidate = shared => invalidateWhere(
        meta => meta?.serviceId === serviceId || (shared && meta?.shareCookies === true),
      );
      const now = Date.now();
      const last = authNotifyAt.get(serviceId) ?? -Infinity;
      const remaining = authThrottleMs - (now - last);
      const pending = authPending.get(serviceId);
      if (remaining <= 0) {
        if (pending) {
          clearTimeout(pending.timer);
          authPending.delete(serviceId);
        }
        authNotifyAt.set(serviceId, now);
        return runInvalidate(Boolean(includeShared || pending?.includeShared));
      }
      if (pending) {
        pending.includeShared = Boolean(pending.includeShared || includeShared);
        return false;
      }
      const entry = { includeShared: Boolean(includeShared), timer: null };
      entry.timer = setTimeout(() => {
        authPending.delete(serviceId);
        if (closed) return;
        authNotifyAt.set(serviceId, Date.now());
        runInvalidate(entry.includeShared);
      }, remaining);
      entry.timer.unref?.();
      authPending.set(serviceId, entry);
      return false;
    },
    async close() {
      closed = true;
      clearTimeout(idle);
      for (const entry of authPending.values()) clearTimeout(entry.timer);
      authPending.clear();
      while (queue.length) await queue.shift()();
      await stopRenderer();
      await Promise.allSettled([...requests.values()].map(entry => entry.promise));
      cache.clear();
    },
  };
}

function isLoginGatedWithoutScenario(board, service) {
  return isLoginEligibleService(service) && isValidLoggedInCookieName(service.loggedInCookie) &&
    !effectiveBoardIdentityId(board) && !effectiveBoardMockId(board);
}

export async function boardSnapshot(request, url, origin, load, snapshots, { slug } = {}) {
  if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' } };
  if (request.headers.origin !== origin || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
    return { status: 403 };
  }
  const id = url.searchParams.get('id');
  if (!id) return { status: 400 };
  const { canvas, view, layout, devices, routing, etags } = await load();
  const board = (view ?? canvas)?.scenes?.find(item => item.id === id);
  if (!board || board.source.kind !== 'url') return { status: 404 };
  const defaults = (view ?? canvas).defaults;
  const theme = (board.theme ?? defaults?.theme) === 'dark' ? 'dark' : 'light';
  const services = new Map(routing.summary.services.map(service => [service.id, service]));
  const previews = routing.summary.previews ?? routing.previews ?? [];
  const source = liveSource({ ...board, theme }, services, previews, {
    identities: routing.summary.identities ?? [],
    mocks: routing.summary.mocks ?? [],
  });
  if (!source) return { status: 404 };
  if (source.offline) {
    return {
      status: 503,
      body: JSON.stringify({ offline: true, previewId: source.previewId }),
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    };
  }
  const device = deviceGeometry(board, layout?.nodes?.[id], defaults, devices);
  const app = source.bridgeOrigin && isAppContainerActive(source.container, board.context) &&
    !device.isPc && ['phone', 'tablet'].includes(device.kind);
  const width = Math.round(device.w);
  const height = Math.round(device.h);
  if (width > 8192 || height > 8192) return { status: 422 };
  const deviceSafeArea = device.isPc ? { top: 0, right: 0, bottom: 0, left: 0 } : {
    top: Math.round(device.top * 100) / 100,
    right: Math.round(device.right * 100) / 100,
    bottom: Math.round(device.bottom * 100) / 100,
    left: Math.round(device.left * 100) / 100,
  };
  const hideNotchParam = url.searchParams.get('hideDeviceNotch');
  const hideDeviceNotch = hideNotchParam === null ? true : (hideNotchParam === '1' || hideNotchParam === 'true');
  const input = {
    url: source.url, width, height, theme, themeVia: source.themeVia,
    deviceSafeArea, hideDeviceNotch,
  };
  const preview = board['x-preview']
    ? previews.find(item => item.previewId === board['x-preview'] && item.serviceId === board.source.service)
    : null;
  const service = [...routing.services.values()].find(item => item.id === board.source.service);
  // 服务端无头浏览器没有访客的登录态：需要登录且画板未绑定场景身份 / 模拟方案时，只会拍到登录页或错误内容，直接不渲染。
  if (url.searchParams.get('invalidate') !== '1' && isLoginGatedWithoutScenario(board, service)) return { status: 204 };
  const upstream = preview?.origin ?? service?.origin;
  const projectSlug = slug ?? (/^\/([^/]+)\/api\/board-snapshot$/.exec(url.pathname)?.[1] || undefined);
  if (app) input.app = { origin, ...(projectSlug && { slug: projectSlug }), id, bridgeOrigin: source.bridgeOrigin,
    deviceSafeArea, isPc: Boolean(device.isPc), hideDeviceNotch,
    params: [...Object.keys(service?.container?.query ?? {}), source.container.fullscreenParam].filter(Boolean) };
  const context = app ? createHash('sha256').update(JSON.stringify([device, service?.container])).digest('hex') : null;
  const key = JSON.stringify([id, etags.canvas, upstream, input, context, source.configHash ?? null, deviceSafeArea, hideDeviceNotch]);
  try {
    if (url.searchParams.get('invalidate') === '1') {
      snapshots.invalidateBoard?.(id);
      snapshots.delete?.(key);
      return { status: 204 };
    }
    const meta = { boardId: id, serviceId: board.source.service, shareCookies: service?.shareCookies !== false };
    // 方向预读不得创建页面，过期缓存也不触发后台刷新或返回旧图。
    const body = url.searchParams.get('cached') === '1'
      ? snapshots.peek(key) : await snapshots.get(key, input, url.searchParams.get('refresh') === '1', meta);
    if (!body) return { status: 204 };
    return { status: 200, body,
      headers: { 'Content-Type': 'image/webp' } };
  } catch {
    return { status: 502 };
  }
}

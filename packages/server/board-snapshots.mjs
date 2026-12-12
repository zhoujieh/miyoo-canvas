import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { deviceGeometry } from '../canvas/src/board/devices.mjs';
import { liveSource } from '../canvas/src/board/live-budget.mjs';

const cacheLifetime = 60_000;
const browserIdle = 30_000;
const pageDeadline = 15_000;
const concurrency = 2;
const cacheBytes = 32 * 1024 * 1024;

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
      }, method === 'Page.navigate' ? pageDeadline : 3500);
      pending.set(id, { resolve, reject, timer });
      input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  return {
    get closed() { return closed; },
    async close() { chrome.kill(); await stopped; },
    async render({ url, width, height, theme, themeVia }) {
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
        const navigation = await page('Page.navigate', { url });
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
              const prepare = themeVia === 'bridge'
                ? 'window.dispatchEvent(new CustomEvent("miyoo:theme", { detail: { theme: ' + JSON.stringify(theme) + ' } }));' : '';
              await page('Runtime.evaluate', { awaitPromise: true, expression: prepare +
                'Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 200))])' +
                '.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))' });
              const { data } = await page('Page.captureScreenshot', { format: 'webp', quality: 84 });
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

export function createBoardSnapshots({ render, launch = launchRenderer, lifetime = cacheLifetime } = {}) {
  let renderer, idle, closed = false, running = 0, bytes = 0;
  const cache = new Map(), requests = new Map(), queue = [];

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

  function cacheImage(key, image) {
    if (closed || image.length > cacheBytes) return;
    bytes -= cache.get(key)?.image.length ?? 0;
    cache.delete(key);
    cache.set(key, { image, time: Date.now() });
    bytes += image.length;
    while (bytes > cacheBytes || cache.size > 96) {
      const oldest = cache.keys().next().value;
      bytes -= cache.get(oldest).image.length;
      cache.delete(oldest);
    }
  }

  function run() {
    while (!closed && running < concurrency && queue.length) {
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

  function get(key, input, refresh) {
    if (closed) return Promise.reject(new Error('快照服务已关闭'));
    const saved = cache.get(key);
    if (saved) {
      cache.delete(key);
      cache.set(key, saved);
      if (!refresh && Date.now() - saved.time < lifetime) return Promise.resolve(saved.image);
    }
    const stale = !refresh && saved;
    if (requests.has(key)) return stale ? Promise.resolve(stale.image) : requests.get(key);
    if (queue.length >= 32) return stale ? Promise.resolve(stale.image) : Promise.reject(new Error('快照队列已满'));
    clearTimeout(idle);
    const promise = new Promise((resolve, reject) => queue.push(async () => {
      try {
        if (closed) throw new Error('快照服务已关闭');
        const image = await (render ?? browserRender)(input);
        cacheImage(key, image);
        resolve(image);
      } catch (error) {
        if (saved && !refresh) resolve(saved.image);
        else reject(error);
      } finally {
        requests.delete(key);
      }
    }));
    requests.set(key, promise);
    run();
    return stale ? Promise.resolve(stale.image) : promise;
  }

  return {
    get,
    peek: key => cache.get(key)?.image,
    async close() {
      closed = true;
      clearTimeout(idle);
      while (queue.length) await queue.shift()();
      await stopRenderer();
      await Promise.allSettled(requests.values());
      cache.clear();
    },
  };
}

export async function boardSnapshot(request, url, origin, load, snapshots) {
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
  const source = liveSource({ ...board, theme }, services, previews);
  if (!source) return { status: 404 };
  if (source.offline) {
    return {
      status: 503,
      body: JSON.stringify({ offline: true, previewId: source.previewId }),
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    };
  }
  const device = deviceGeometry(board, layout?.nodes?.[id], defaults, devices);
  const width = Math.round(device.w - device.left - device.right);
  const height = Math.round(device.h - device.top - device.bottom);
  if (width > 8192 || height > 8192) return { status: 422 };
  const input = { url: source.url, width, height, theme, themeVia: source.themeVia };
  const preview = board['x-preview']
    ? previews.find(item => item.previewId === board['x-preview'] && item.serviceId === board.source.service)
    : null;
  const upstream = preview?.origin ?? [...routing.services.values()].find(service => service.id === board.source.service)?.origin;
  const key = JSON.stringify([id, etags.canvas, upstream, input]);
  try {
    // 方向预读不得创建页面，过期缓存也不触发后台刷新。
    const body = url.searchParams.get('cached') === '1'
      ? snapshots.peek(key) : await snapshots.get(key, input, url.searchParams.get('refresh') === '1');
    if (!body) return { status: 204 };
    return { status: 200, body,
      headers: { 'Content-Type': 'image/webp' } };
  } catch {
    return { status: 502 };
  }
}

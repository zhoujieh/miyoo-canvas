import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import {
  boardSnapshot,
  createBoardSnapshots,
  createSharedBrowserRenderer,
  DEFAULT_SNAPSHOT_CONCURRENCY,
  DEFAULT_SNAPSHOT_TTL_MS,
  launchRenderer,
  mountAppEntry,
  resolveSnapshotConcurrency,
  resolveSnapshotTtlMs,
  SHARED_BROWSER_IDLE_MS,
} from '../src/domains/proxy-snapshot/board-snapshots.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import { start } from '../src/server.mjs';

const host = 'miyoo.localhost:47631';
const origin = 'http://' + host;
const request = { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin' } };
const data = {
  canvas: { scenes: [
    { id: 'demo', theme: 'dark', device: { w: 360, h: 640 }, source: { kind: 'url', service: 'site', path: '/order' } },
    { id: 'image', source: { kind: 'image', src: 'assets/board.svg' } },
  ] },
  routing: proxyRuntime({ id: 'test', services: [{ id: 'site', origin: 'http://localhost:3000',
    themeVia: 'query', themeParam: 'mode' }] }, host),
  etags: { canvas: 'v1' },
  layout: { nodes: { demo: { w: 380 } } },
  devices: {},
};
const endpoint = (id, query = '') => new URL('/api/board-snapshot?id=' + id + query, origin);

test('[鉴权] 快照请求需要画布同源 POST，且只接受当前项目的 URL 画板', async () => {
  const load = async () => { throw new Error('未通过准入不应读取项目'); };
  const fail = (request, status) => boardSnapshot(request, endpoint('demo'), origin, load)
    .then(reply => assert.equal(reply.status, status));
  await fail({ method: 'GET', headers: request.headers }, 405);
  await fail({ method: 'POST', headers: {} }, 403);
  await fail({ method: 'POST', headers: { origin: 'http://site.test.' + host } }, 403);
  await fail({ ...request, headers: { origin, 'sec-fetch-site': 'same-site' } }, 403);
  for (const id of ['unknown', 'image']) {
    assert.equal((await boardSnapshot(request, endpoint(id), origin, () => data)).status, 404);
  }
});

test('[代理] 快照使用配置的来源、尺寸和主题，合并并发并按版本和重试更新缓存', async () => {
  let calls = 0;
  const captured = [];
  const snapshots = createBoardSnapshots({ render: async input => {
    captured.push(input);
    return Buffer.from(String(++calls));
  } });
  const get = (query, version = 'v1') => boardSnapshot(request, endpoint('demo', query), origin,
    () => ({ ...data, etags: { canvas: version } }), snapshots);
  try {
    assert.equal((await get('&cached=1')).status, 204);
    assert.equal(calls, 0, '方向预读未命中时不渲染');
    const replies = await Promise.all([get('&url=http://example.com/'), get(''), get('')]);
    assert.deepEqual(replies.map(({ status, body }) => [status, body.toString()]), [[200, '1'], [200, '1'], [200, '1']]);
    assert.deepEqual(captured, [{ url: 'http://site.test.' + host + '/order?mode=dark', width: 380,
      height: 640, theme: 'dark', themeVia: 'query',
      deviceSafeArea: { top: 0, right: 0, bottom: 0, left: 0 }, hideDeviceNotch: true }]);
    assert.equal((await get('&cached=1')).body.toString(), '1');
    assert.equal((await get('&cached=1', 'v2')).status, 204);
    assert.equal((await get('')).body.toString(), '1');
    assert.equal((await get('', 'v2')).body.toString(), '2');
    assert.equal((await get('&refresh=1')).body.toString(), '3');
  } finally {
    await snapshots.close();
  }
});

test('[代理] 代理 Host 无法调用画布快照接口', async () => {
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-board-snapshots-home-'));
  const app = await start({ port: 0, miyooHome });
  try {
    const proxy = app.origin.replace('miyoo.localhost', 'site.test.miyoo.localhost');
    const response = await fetch(proxy + '/api/board-snapshot?id=demo', { method: 'POST', headers: { Origin: app.origin } });
    assert.equal(response.status, 421);
  } finally {
    await app.close();
    await rm(miyooHome, { recursive: true, force: true });
  }
});

test('[代理] 过期快照立即返回旧图，同键后台刷新只渲染一次', async () => {
  let calls = 0, finishRefresh;
  const cache = createBoardSnapshots({ lifetime: 0, render: () => {
    calls++;
    return calls === 1 ? Promise.resolve(Buffer.from('旧图')) : new Promise(resolve => { finishRefresh = resolve; });
  } });
  try {
    assert.equal((await cache.get('board', {})).toString(), '旧图');
    assert.deepEqual((await Promise.all([cache.get('board', {}), cache.get('board', {})])).map(String), ['旧图', '旧图']);
    assert.equal(calls, 2);
    const refreshed = cache.get('board', {}, true);
    finishRefresh(Buffer.from('新图'));
    assert.equal((await refreshed).toString(), '新图');
  } finally {
    finishRefresh?.(Buffer.from('新图'));
    await cache.close();
  }
});

test('[代理] App 入口快照使用全屏设备和已登记服务，配置不同不能命中同一个缓存', async () => {
  const renders = [];
  const snapshots = createBoardSnapshots({ render: async input => {
    renders.push(input);
    return Buffer.from('image');
  } });
  const get = (version, query = '', slug) => boardSnapshot(request, endpoint('demo', query), origin, () => ({
    ...data,
    canvas: { scenes: [{ ...data.canvas.scenes[0], device: 'iphone-14' }] },
    layout: {},
    routing: proxyRuntime({ id: 'test', services: [{ id: 'site', origin: 'http://localhost:3000',
      container: { kind: 'app', defaults: { version }, query: { version: '${version}' } } }] }, host),
  }), snapshots, slug ? { slug } : undefined);
  try {
    assert.equal((await get('1', '&url=http://example.com/&route=/elsewhere', 'app-a')).status, 200);
    assert.deepEqual(renders[0], {
      url: 'http://site.test.' + host + '/order', width: 390, height: 844, theme: 'dark', themeVia: null,
      deviceSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      hideDeviceNotch: true,
      app: {
        id: 'demo', origin, slug: 'app-a', bridgeOrigin: 'http://site.test.' + host,
        deviceSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
        isPc: false,
        hideDeviceNotch: true,
        params: ['version'],
      },
    });
    assert.equal((await get('1', '&cached=1', 'app-a')).status, 200);
    assert.equal((await get('1', '&cached=1', 'app-b')).status, 204, '不同项目 slug 不共享 App 入口缓存键');
    assert.equal((await get('2', '&cached=1', 'app-a')).status, 204);
    assert.equal((await get('1', '&invalidate=1', 'app-a')).status, 204);
    assert.equal((await get('1', '&cached=1', 'app-a')).status, 204);
    assert.equal(renders.length, 1);
  } finally {
    await snapshots.close();
  }
});

test('[代理] 普通设备画板快照同样使用完整设备屏幕尺寸，不扣除安全区高度', async () => {
  const renders = [];
  const snapshots = createBoardSnapshots({ render: async input => {
    renders.push(input);
    return Buffer.from('image');
  } });
  try {
    const reply = await boardSnapshot(request, endpoint('demo'), origin, () => ({
      ...data,
      canvas: { scenes: [{ ...data.canvas.scenes[0], device: 'iphone-14' }] },
      layout: {},
    }), snapshots);
    assert.equal(reply.status, 200);
    assert.deepEqual(renders[0], {
      url: 'http://site.test.' + host + '/order?mode=dark',
      width: 390,
      height: 844,
      theme: 'dark',
      themeVia: 'query',
      deviceSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      hideDeviceNotch: true,
    });
    assert.equal((await boardSnapshot(request, endpoint('demo', '&cached=1&hideDeviceNotch=1'), origin, () => ({
      ...data,
      canvas: { scenes: [{ ...data.canvas.scenes[0], device: 'iphone-14' }] },
      layout: {},
    }), snapshots)).status, 200);
    assert.equal((await boardSnapshot(request, endpoint('demo', '&cached=1&hideDeviceNotch=0'), origin, () => ({
      ...data,
      canvas: { scenes: [{ ...data.canvas.scenes[0], device: 'iphone-14' }] },
      layout: {},
    }), snapshots)).status, 204, 'hideDeviceNotch 不同不得共享快照缓存');
    assert.equal((await boardSnapshot(request, endpoint('demo', '&hideDeviceNotch=0'), origin, () => ({
      ...data,
      canvas: { scenes: [{ ...data.canvas.scenes[0], device: 'iphone-14' }] },
      layout: {},
    }), snapshots)).status, 200);
    assert.equal(renders[1].hideDeviceNotch, false);
    assert.deepEqual(renders[1].deviceSafeArea, { top: 47, right: 0, bottom: 34, left: 0 });
  } finally {
    await snapshots.close();
  }
});

test('[代理] 默认快照缓存 TTL 为 30 分钟，超过 TTL 后过期且 peek 不再返回旧图（#209）', async () => {
  let calls = 0;
  let releaseRefresh;
  const cache = createBoardSnapshots({
    render: () => {
      calls++;
      if (calls === 1) return Promise.resolve(Buffer.from('1'));
      if (calls === 2) return Promise.resolve(Buffer.from('2'));
      return new Promise(resolve => { releaseRefresh = () => resolve(Buffer.from('3')); });
    },
  });
  mock.timers.enable({ apis: ['Date'] });
  try {
    assert.equal((await cache.get('board', {})).toString(), '1');
    mock.timers.tick(10 * 60_000);
    assert.equal((await cache.get('board', {})).toString(), '1');
    assert.equal(calls, 1);
    assert.equal((await cache.get('board', {}, true)).toString(), '2');
    assert.equal(calls, 2);
    // 超过默认 30 分钟 TTL 后，peek 不再返回过期旧图，get 触发后台刷新。
    mock.timers.tick(DEFAULT_SNAPSHOT_TTL_MS + 1);
    assert.equal(cache.peek('board'), undefined);
    assert.equal((await cache.get('board', {})).toString(), '2');
    assert.equal(calls, 3);
    releaseRefresh?.();
    await Promise.resolve();
  } finally {
    releaseRefresh?.();
    mock.timers.reset();
    await cache.close();
  }
});

test('[代理] createBoardSnapshots：默认 4 并发并支持环境变量解析与越界夹紧（#209）', async t => {
  const prevConcurrency = process.env.MIYOO_SNAPSHOT_CONCURRENCY;
  const prevTtl = process.env.MIYOO_SNAPSHOT_TTL_MS;
  t.after(() => {
    if (prevConcurrency === undefined) delete process.env.MIYOO_SNAPSHOT_CONCURRENCY;
    else process.env.MIYOO_SNAPSHOT_CONCURRENCY = prevConcurrency;
    if (prevTtl === undefined) delete process.env.MIYOO_SNAPSHOT_TTL_MS;
    else process.env.MIYOO_SNAPSHOT_TTL_MS = prevTtl;
  });

  delete process.env.MIYOO_SNAPSHOT_CONCURRENCY;
  delete process.env.MIYOO_SNAPSHOT_TTL_MS;
  assert.equal(DEFAULT_SNAPSHOT_CONCURRENCY, 4);
  assert.equal(DEFAULT_SNAPSHOT_TTL_MS, 30 * 60_000);
  assert.equal(resolveSnapshotConcurrency('12'), 8);
  assert.equal(resolveSnapshotConcurrency('0'), 4);
  assert.equal(resolveSnapshotConcurrency('abc'), 4);
  assert.equal(resolveSnapshotConcurrency('2'), 2);
  assert.equal(resolveSnapshotTtlMs('500'), 10_000);
  assert.equal(resolveSnapshotTtlMs('999999999'), 86_400_000);
  assert.equal(resolveSnapshotTtlMs('-1'), DEFAULT_SNAPSHOT_TTL_MS);
  assert.equal(resolveSnapshotTtlMs('bad'), DEFAULT_SNAPSHOT_TTL_MS);

  let active = 0;
  let peak = 0;
  const gates = [];
  const snapshots = createBoardSnapshots({
    render: () => new Promise(resolve => {
      active += 1;
      peak = Math.max(peak, active);
      gates.push(() => {
        active -= 1;
        resolve(Buffer.from('ok'));
      });
    }),
  });
  try {
    const jobs = Array.from({ length: 6 }, (_, i) => snapshots.get('k' + i, {}));
    await Promise.resolve();
    assert.equal(peak, 4, '默认并发上限应为 4');
    assert.equal(active, 4);
    while (gates.length < 6 || gates.length > 0) {
      const done = gates.shift();
      if (done) done();
      await Promise.resolve();
      if (gates.length === 0 && active === 0) break;
    }
    await Promise.all(jobs);
  } finally {
    while (gates.length) gates.shift()();
    await snapshots.close();
  }

  let overrideActive = 0;
  let overridePeak = 0;
  const overrideGates = [];
  const overrideSnapshots = createBoardSnapshots({
    concurrency: 2,
    render: () => new Promise(resolve => {
      overrideActive += 1;
      overridePeak = Math.max(overridePeak, overrideActive);
      overrideGates.push(() => {
        overrideActive -= 1;
        resolve(Buffer.from('ok'));
      });
    }),
  });
  try {
    const jobs = Array.from({ length: 4 }, (_, i) => overrideSnapshots.get('o' + i, {}));
    await Promise.resolve();
    assert.equal(overridePeak, 2, '显式 concurrency 参数应生效');
    while (overrideGates.length) {
      overrideGates.shift()();
      await Promise.resolve();
    }
    await Promise.all(jobs);
  } finally {
    while (overrideGates.length) overrideGates.shift()();
    await overrideSnapshots.close();
  }
});

test('[代理] invalidateBoard 与 invalidateService 清除全部变体并阻止在途旧渲染回写', async () => {
  let calls = 0;
  let finishFirst;
  const cache = createBoardSnapshots({
    render: () => {
      calls++;
      if (calls === 1) return new Promise(resolve => { finishFirst = resolve; });
      return Promise.resolve(Buffer.from('render-' + calls));
    },
  });
  try {
    const inflight = cache.get('b1-v1', {}, false, { boardId: 'b1', serviceId: 'web', shareCookies: true });
    assert.equal(cache.invalidateBoard('b1'), true);
    finishFirst(Buffer.from('stale-1'));
    await inflight;
    assert.equal(cache.peek('b1-v1'), undefined, '失效后的在途渲染不得回写缓存');

    await cache.get('b1-v2', {}, false, { boardId: 'b1', serviceId: 'web', shareCookies: true });
    await cache.get('b2-v1', {}, false, { boardId: 'b2', serviceId: 'api', shareCookies: true });
    await cache.get('b3-v1', {}, false, { boardId: 'b3', serviceId: 'iso', shareCookies: false });

    // 单服务失效不影响其他服务
    cache.invalidateService('iso', { includeShared: false });
    assert.equal(cache.peek('b3-v1'), undefined);
    assert.ok(cache.peek('b1-v2'));
    assert.ok(cache.peek('b2-v1'));

    // 共享 Cookie 服务登录态变化清除同项目共享服务，但保留隔离服务
    await cache.get('b3-v1', {}, false, { boardId: 'b3', serviceId: 'iso', shareCookies: false });
    cache.invalidateService('web', { includeShared: true });
    assert.equal(cache.peek('b1-v2'), undefined);
    assert.equal(cache.peek('b2-v1'), undefined);
    assert.ok(cache.peek('b3-v1'));
  } finally {
    finishFirst?.(Buffer.from('stale-1'));
    await cache.close();
  }
});

test('[代理] notifyAuthChanged 采用 leading + trailing 节流并合并 includeShared，窗口内后续登录态切换不被吞', async () => {
  const cache = createBoardSnapshots({
    render: async input => Buffer.from(input.tag),
    authThrottleMs: 1000,
  });
  mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  try {
    await cache.get('w1', { tag: 'v1' }, false, { boardId: 'b1', serviceId: 'web', shareCookies: true });
    await cache.get('s1', { tag: 'v1' }, false, { boardId: 'b2', serviceId: 'shop', shareCookies: true });

    // t=0: leading 立即清除 web（includeShared=false，shop 保留）
    assert.equal(cache.notifyAuthChanged('web', false), true);
    assert.equal(cache.peek('w1'), undefined);
    assert.ok(cache.peek('s1'));

    // t=100: web 重新写入旧图；t=200: 窗口内再次收到 Set-Cookie（includeShared=true），应延迟到 t=1000 补发
    mock.timers.tick(100);
    await cache.get('w1', { tag: 'stale-between' }, false, { boardId: 'b1', serviceId: 'web', shareCookies: true });
    mock.timers.tick(100);
    assert.equal(cache.notifyAuthChanged('web', true), false);
    assert.ok(cache.peek('w1'), '窗口内尚未到 trailing 触发点');

    // t=1000: trailing 触发，清除 w1 且合并了 includeShared=true 一并清除 s1
    mock.timers.tick(800);
    assert.equal(cache.peek('w1'), undefined);
    assert.equal(cache.peek('s1'), undefined);

    // b-- 隔离画板定向失效：仅清除目标 boardId，绝不株连同服务其他画板
    await cache.get('iso-a', { tag: 'a' }, false, { boardId: 'board-a', serviceId: 'web', shareCookies: true });
    await cache.get('iso-b', { tag: 'b' }, false, { boardId: 'board-b', serviceId: 'web', shareCookies: true });
    assert.equal(cache.notifyAuthChanged('web', true, { boardId: 'board-a' }), true);
    assert.equal(cache.peek('iso-a'), undefined);
    assert.ok(cache.peek('iso-b'), '同服务其他画板快照应保留');
  } finally {
    mock.timers.reset();
    await cache.close();
  }
});

test('[隔离] 多项目下 App 容器画板快照打开对应项目路径返回 200 实图，且根列表页保持 frame-src none', async () => {
  const upstream = createServer((req, res) => {
    const color = req.url.startsWith('/alpha') ? '#1d4ed8' : '#15803d';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><body style="margin:0;background:${color};height:100vh"><h1>${req.url}</h1></body>`);
  });
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-snap-multi-'));
  const miyooHomeDir = path.join(tmp, 'home');
  const writeJson = (file, value) => writeFile(file, JSON.stringify({ schema: 'miyoo/0', ...value }));
  const makeProject = async (name, routePath) => {
    const projectDir = path.join(tmp, name);
    const profileDir = path.join(tmp, 'profiles', name);
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await mkdir(profileDir, { recursive: true });
    const id = projectIdFor(await realpath(projectDir));
    await writeJson(path.join(profileDir, 'profile.json'), {
      id,
      slug: name,
      services: [{
        id: 'app-web',
        origin: 'http://127.0.0.1:' + upstream.address().port,
        container: { kind: 'app', defaults: { version: '100' }, query: { version: '${version}' } },
      }],
    });
    await writeJson(path.join(projectDir, 'canvas', 'canvas.json'), {
      title: name,
      scenes: [{
        id: 'app-home',
        title: 'App 入口',
        device: 'iphone-14',
        source: { kind: 'url', service: 'app-web', path: routePath },
      }],
    });
    await writeJson(path.join(projectDir, 'canvas', 'layout.json'), { nodes: { 'app-home': { x: 0, y: 0 } } });
    return { projectDir, profileDir, id };
  };

  let app;
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const alpha = await makeProject('alpha', '/alpha');
    const beta = await makeProject('beta', '/beta');
    app = await start({ project: alpha.projectDir, profile: alpha.profileDir, port: 0, miyooHome: miyooHomeDir });

    const regRes = await fetch(app.origin + '/api/projects/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir: beta.projectDir, profileDir: beta.profileDir, slug: 'beta' }),
    });
    assert.equal(regRes.status, 200);

    const rootHtml = await fetch(app.origin + '/');
    assert.equal(rootHtml.status, 200);
    const rootCsp = rootHtml.headers.get('content-security-policy') ?? '';
    assert.match(rootCsp, /\bframe-src 'none'(?:;|$)/, '根项目列表页 CSP 必须维持 frame-src none');

    const canvasHost = new URL(app.origin).host;
    const images = {};
    for (const [slug] of [['alpha', alpha.id], ['beta', beta.id]]) {
      const pageRes = await fetch(app.origin + '/' + slug + '/');
      assert.equal(pageRes.status, 200);
      const pageCsp = pageRes.headers.get('content-security-policy') ?? '';
      assert.match(pageCsp, new RegExp(`frame-src http://app-web\\.${slug}\\.${canvasHost.replace('.', '\\.')}`));

      const snapRes = await fetch(app.origin + '/' + slug + '/api/board-snapshot?id=app-home', {
        method: 'POST',
        headers: { Origin: app.origin, 'Sec-Fetch-Site': 'same-origin' },
      });
      assert.equal(snapRes.status, 200, `${slug} 项目 App 容器快照应返回 200`);
      assert.equal(snapRes.headers.get('content-type'), 'image/webp');
      const bytes = Buffer.from(await snapRes.arrayBuffer());
      assert.ok(bytes.length > 100 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
        bytes.subarray(8, 12).toString('ascii') === 'WEBP', `${slug} 应返回真实 WebP 图片`);
      images[slug] = bytes;
    }
    assert.notEqual(Buffer.compare(images.alpha, images.beta), 0, '两个项目应分别渲染各自页面');
  } finally {
    await app?.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('[隔离] mountAppEntry 对同一 nonce 的重复 board-request 去重，换新 nonce 重新校验且非法跳转仍失败', async () => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };
  const canvasOrigin = origin;
  const bridgeOrigin = 'http://app-web.alpha.' + host;
  const entryUrl = bridgeOrigin + '/alpha';
  const consumed = new Set();
  const fetchCalls = [];
  const posted = [];
  const listeners = [];
  const frameWindow = {
    postMessage: (msg, targetOrigin) => posted.push({ msg, targetOrigin }),
  };
  const fakeFrame = {
    style: {},
    src: '',
    contentWindow: frameWindow,
  };
  const fakeWindow = {
    miyooSnapshotReady: undefined,
    addEventListener: (type, handler) => {
      if (type === 'message') listeners.push(handler);
    },
  };
  const fakeLocation = { origin: canvasOrigin, pathname: '/alpha/' };
  const fakeDocument = {
    getElementById: id => (id === 'workspace' ? {} : null),
    createElement: tag => (tag === 'iframe' ? fakeFrame : null),
    body: { replaceChildren: () => {} },
  };
  const fakeFetch = async (url, init) => {
    const nonce = init?.headers?.['X-Miyoo-Frame'];
    fetchCalls.push({ url, nonce, board: init?.headers?.['X-Miyoo-Board'] });
    if (consumed.has(nonce)) return { status: 404 };
    consumed.add(nonce);
    return { status: 204 };
  };
  const globals = ['window', 'location', 'document', 'fetch'];
  const saved = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'location', { value: fakeLocation, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'fetch', { value: fakeFetch, configurable: true, writable: true });
  try {
    const ok = mountAppEntry({
      origin: canvasOrigin,
      slug: 'alpha',
      id: 'app-home',
      url: entryUrl,
      bridgeOrigin,
      width: 390,
      height: 844,
      theme: 'light',
      themeVia: null,
      params: ['version'],
      deviceSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      isPc: false,
    });
    assert.equal(ok, true);
    const dispatch = data => listeners.forEach(fn => fn({ source: frameWindow, origin: bridgeOrigin, data }));

    // 1. 同一 nonce 首次 board-request 返回 204；150ms 重试再次发送同一 nonce（服务端返回 404），不得覆写 confirmation
    const nonce1 = '11111111-1111-4111-8111-111111111111';
    dispatch({ channel: 'miyoo-bridge/1', type: 'board-request', nonce: nonce1 });
    await flushMicrotasks();
    dispatch({ channel: 'miyoo-bridge/1', type: 'board-request', nonce: nonce1 });
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 1, '重复 board-request 不应再次 POST /api/frame-context');

    dispatch({ channel: 'miyoo-bridge/1', type: 'hello', sandboxed: false });
    const initMsg = posted.find(item => item.msg?.type === 'init')?.msg;
    assert.ok(initMsg, '收到 hello 后应回复 init');
    dispatch({
      channel: 'miyoo-bridge/1',
      type: 'state',
      frameId: initMsg.frameId,
      token: initMsg.token,
      state: { url: entryUrl + '?version=100', loadFailed: false, sandboxed: false, viewport: { w: 390, h: 844 } },
    });
    await flushMicrotasks();
    assert.equal(fakeWindow.miyooSnapshotReady, true, '重复 nonce 重试不应导致快照握手失败');

    // 2. 非法跳转仍必须判定为 false
    dispatch({
      channel: 'miyoo-bridge/1',
      type: 'state',
      frameId: initMsg.frameId,
      token: initMsg.token,
      state: { url: bridgeOrigin + '/evil', loadFailed: false, sandboxed: false, viewport: { w: 390, h: 844 } },
    });
    await flushMicrotasks();
    assert.equal(fakeWindow.miyooSnapshotReady, false, '非法跳转必须返回 false');

    // 3. 新文档导航携带新 nonce 仍必须重新校验；未通过确认时 state 必须为 false
    const nonce2 = '22222222-2222-4222-8222-222222222222';
    consumed.add(nonce2);
    dispatch({ channel: 'miyoo-bridge/1', type: 'board-request', nonce: nonce2 });
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 2, '新 nonce 必须重新 POST 校验');
    dispatch({
      channel: 'miyoo-bridge/1',
      type: 'state',
      frameId: initMsg.frameId,
      token: initMsg.token,
      state: { url: entryUrl, loadFailed: false, sandboxed: false, viewport: { w: 390, h: 844 } },
    });
    await flushMicrotasks();
    assert.equal(fakeWindow.miyooSnapshotReady, false, '新 nonce 未确认时必须返回 false');

    // 4. 重复 nested-release 同样去重，只 POST 一次
    const release1 = 'abcdef0123456789abcdef0123456789abcd';
    dispatch({ channel: 'miyoo-bridge/1', type: 'nested-release', nonce: release1 });
    dispatch({ channel: 'miyoo-bridge/1', type: 'nested-release', nonce: release1 });
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 3, '重复 nested-release 不应重复 POST');
  } finally {
    for (const key of globals) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    }
  }
});

test('[代理] launchRenderer：CDP 管道坏帧不击穿主进程并安全强杀坏浏览器，close 超时升级 SIGKILL', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const errorLogs = [];
  const signals = [];
  let pipeIn;
  let pipeOut;

  const browser = await launchRenderer({
    executablePath: process.execPath,
    killGraceMs: 40,
    logger: { error: msg => errorLogs.push(msg) },
    spawnImpl: () => {
      const proc = new EventEmitter();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.stderr = new PassThrough();
      pipeIn = new PassThrough();
      pipeOut = new PassThrough();
      proc.stdio = [null, null, proc.stderr, pipeIn, pipeOut];
      proc.kill = sig => {
        signals.push(sig);
        if (sig === 'SIGKILL') {
          proc.signalCode = 'SIGKILL';
          queueMicrotask(() => proc.emit('close', null, 'SIGKILL'));
        }
      };
      return proc;
    },
  });

  // 发起 render 请求令 pending 挂起，随后向 CDP 管道注入非法 JSON 坏帧
  const renderPromise = browser.render({ url: 'http://127.0.0.1:1/', width: 360, height: 640, theme: 'light' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(pipeIn.read() !== null);
  pipeOut.write('{corrupted-cdp-json\0');

  await assert.rejects(() => renderPromise, /协议帧损坏|已关闭/);
  assert.equal(browser.closed, true);
  assert.equal(errorLogs.length, 1);
  assert.match(errorLogs[0], /协议坏帧/);

  // 模拟浏览器忽略 SIGTERM，等待 killGraceMs 升级 SIGKILL 收敛
  await browser.close();
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('[隔离] createSharedBrowserRenderer：服务级多项目共享单浏览器、重拉失败自愈与 3 分钟空闲关闭', async () => {
  assert.equal(SHARED_BROWSER_IDLE_MS, 3 * 60_000);
  let launches = 0;
  let closes = 0;
  let failNextLaunch = false;
  let idleTask = null;

  const shared = createSharedBrowserRenderer({
    idleMs: SHARED_BROWSER_IDLE_MS,
    setTimer: fn => { idleTask = fn; return { unref() {} }; },
    clearTimer: () => { idleTask = null; },
    launch: async () => {
      launches += 1;
      if (failNextLaunch) {
        failNextLaunch = false;
        throw new Error('transient-chrome-launch-fail');
      }
      const id = launches;
      let isClosed = false;
      return {
        get closed() { return isClosed; },
        async render(input) { return Buffer.from(`chrome-${id}:${input.tag}`); },
        async close() { isClosed = true; closes += 1; },
      };
    },
  });

  const projA = createBoardSnapshots({ sharedRenderer: shared });
  const projB = createBoardSnapshots({ sharedRenderer: shared });
  try {
    const [imgA, imgB] = await Promise.all([
      projA.get('ka', { tag: 'A' }),
      projB.get('kb', { tag: 'B' }),
    ]);
    assert.equal(imgA.toString(), 'chrome-1:A');
    assert.equal(imgB.toString(), 'chrome-1:B');
    assert.equal(launches, 1, '两个项目应复用同一个共享无头浏览器实例');

    // 卸载单个项目缓存不应销毁服务级共享浏览器
    await projA.close();
    assert.equal(closes, 0);

    // 3 分钟无活跃渲染自动关闭共享浏览器
    assert.equal(typeof idleTask, 'function');
    idleTask();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(closes, 1);
    assert.equal(shared.isRunning, false);

    // 重拉失败必须清空 renderer 引用，下次请求可自动恢复重拉
    failNextLaunch = true;
    await assert.rejects(() => projB.get('kb-2', { tag: 'B2' }, true), /transient-chrome-launch-fail/);
    const recovered = await projB.get('kb-3', { tag: 'B3' }, true);
    assert.equal(recovered.toString(), 'chrome-3:B3');
  } finally {
    await projB.close();
    await shared.close();
  }
});

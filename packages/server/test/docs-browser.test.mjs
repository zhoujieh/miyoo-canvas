import assert from 'node:assert/strict';
import { lstat, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  CHROME_NOT_FOUND_MESSAGE,
  buildChromeLaunchArgs,
  createDocsBrowserEngine,
  detectChromeExecutable,
  normalizeAllowedHttpUrl,
  resolveDocsBrowserProfileDir,
} from '../src/docs-browser-engine.mjs';
import {
  cleanStaleSingletonLock,
  createPipeMessageParser,
  sanitizeHeadlessUserAgent,
} from '../src/docs-browser-process.mjs';
import {
  DOCS_BROWSER_FRAME_BACKPRESSURE_BYTES,
  encodeBinaryImageFrame,
  handleDocsBrowserRoute,
  handleDocsBrowserWsUpgrade,
  resolveAndUpgradeDocsBrowserWs,
} from '../src/docs-browser-routes.mjs';
import { checkPublicProjectRoute, capabilitiesFor } from '../src/public-review-guard.mjs';

function createFakeCdpSession({
  userAgent = 'Mozilla/5.0 HeadlessChrome/125.0.0.0 Safari/537.36',
  historyEntries = [
    { id: 1, url: 'https://example.com/', title: '首页' },
    { id: 2, url: 'https://docs.example.com/prd', title: '需求文档 v1' },
  ],
  onCaptureScreenshot = null,
  onNavigate = null,
} = {}) {
  const calls = [];
  const listeners = new Set();
  let closed = false;
  let targetSeq = 0;

  return {
    calls,
    get pid() { return 43210; },
    get closed() { return closed; },
    async call(method, params = {}, sessionId = undefined, callOptions = undefined) {
      calls.push({ method, params, sessionId, callOptions });
      if (method === 'Browser.getVersion') return { userAgent };
      if (method === 'Target.createTarget') {
        targetSeq += 1;
        return { targetId: `target-${targetSeq}` };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: `session-${params.targetId}` };
      }
      if (method === 'Page.navigate' && onNavigate) {
        return await onNavigate(params, callOptions);
      }
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: historyEntries.length - 1,
          entries: historyEntries,
        };
      }
      if (method === 'Page.captureScreenshot') {
        if (onCaptureScreenshot) return await onCaptureScreenshot(params);
        return { data: Buffer.from('fake-png-2x').toString('base64') };
      }
      return {};
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) {
      for (const listener of listeners) listener(event);
    },
    async close() {
      closed = true;
    },
  };
}

test('detectChromeExecutable 优先使用 MIYOO_CHROME_PATH，缺失时返回中文引导不崩溃', async () => {
  const hit = await detectChromeExecutable({
    env: { MIYOO_CHROME_PATH: '/opt/custom/chrome' },
    platform: 'darwin',
    accessFn: async p => {
      if (p !== '/opt/custom/chrome') throw new Error('ENOENT');
    },
  });
  assert.equal(hit.ok, true);
  assert.equal(hit.executable, '/opt/custom/chrome');

  const miss = await detectChromeExecutable({
    env: {},
    platform: 'darwin',
    accessFn: async () => { throw new Error('ENOENT'); },
  });
  assert.equal(miss.ok, false);
  assert.equal(miss.code, 'CHROME_NOT_FOUND');
  assert.equal(miss.message, CHROME_NOT_FOUND_MESSAGE);
});

test('独立 profile 目录隔离在 MIYOO_HOME/docs-browser-profile 且启动参数包含 pipe 与 user-data-dir', () => {
  const home = path.join('/tmp', 'miyoo-test-home');
  const profileDir = resolveDocsBrowserProfileDir(home);
  assert.equal(profileDir, path.join(home, 'docs-browser-profile'));

  const args = buildChromeLaunchArgs({ profileDir });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--force-device-scale-factor=2'));
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(args.includes(`--user-data-dir=${profileDir}`));
  assert.ok(!args.includes('--password-store=basic'));
  assert.equal(normalizeAllowedHttpUrl('https://feishu.cn/docx/abc'), 'https://feishu.cn/docx/abc');
  assert.equal(normalizeAllowedHttpUrl('file:///etc/passwd'), null);
  assert.equal(normalizeAllowedHttpUrl('javascript:alert(1)'), null);
});

test('docs-browser 引擎支持并行起跑开页、UA 清洗、JPEG 78 投屏、280ms 单飞补帧与背压 Ack', async () => {
  let fakeSession = null;
  let launches = 0;
  let captureCount = 0;
  let releaseCapture = null;
  const engine = createDocsBrowserEngine({
    miyooHomeDir: path.join('/tmp', 'miyoo-docs-browser-unit'),
    idleTimeoutMs: 40,
    crispFrameDelayMs: 280,
    detectChrome: async () => ({ ok: true, executable: '/opt/fake/chrome' }),
    launchSession: async () => {
      launches += 1;
      fakeSession = createFakeCdpSession({
        onCaptureScreenshot: () => {
          captureCount += 1;
          if (captureCount === 1) {
            return new Promise(resolve => {
              releaseCapture = () => resolve({ data: Buffer.from('crisp-png-1').toString('base64') });
            });
          }
          return { data: Buffer.from('crisp-png-2').toString('base64') };
        },
      });
      return fakeSession;
    },
  });

  const received = [];
  let releaseDrain = null;
  let drainWaitCalls = 0;
  const onEvent = Object.assign(evt => received.push(evt), {
    whenDrained: () => {
      drainWaitCalls += 1;
      if (drainWaitCalls === 1) {
        return new Promise(resolve => { releaseDrain = resolve; });
      }
      return null;
    },
  });

  await engine.openTab({
    tabId: 'tab-1',
    url: 'https://docs.example.com/prd',
    width: 600,
    height: 800,
    dpr: 3,
    onEvent,
  });

  assert.equal(launches, 1);
  assert.equal(engine.getTabCount(), 1);
  assert.equal(engine.isRunning(), true);

  // Target.createTarget 以 about:blank 起跑，先完成去 HeadlessChrome 的 UA 覆盖，再发首跳 Page.navigate
  const createCall = fakeSession.calls.find(c => c.method === 'Target.createTarget');
  assert.equal(createCall?.params?.url, 'about:blank');
  const uaIndex = fakeSession.calls.findIndex(c => c.method === 'Emulation.setUserAgentOverride');
  const navIndex = fakeSession.calls.findIndex(c => c.method === 'Page.navigate');
  assert.ok(uaIndex >= 0 && navIndex > uaIndex, 'UA 覆盖必须严格早于首跳 Page.navigate');
  assert.equal(fakeSession.calls[uaIndex]?.params?.userAgent, 'Mozilla/5.0 Chrome/125.0.0.0 Safari/537.36');
  assert.equal(fakeSession.calls[navIndex]?.params?.url, 'https://docs.example.com/prd');
  assert.equal(fakeSession.calls[navIndex]?.callOptions?.timeoutMs, 45_000);

  const metricsCall = fakeSession.calls.find(c => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(metricsCall?.params?.deviceScaleFactor, 2);

  const screencastCall = fakeSession.calls.find(c => c.method === 'Page.startScreencast');
  assert.equal(screencastCall?.params?.format, 'jpeg');
  assert.equal(screencastCall?.params?.quality, 78);
  assert.equal(screencastCall?.params?.maxWidth, 1200);
  assert.equal(screencastCall?.params?.maxHeight, 1600);

  // 背压：第一帧 whenDrained 未结算前不应回发 screencastFrameAck
  fakeSession.emit({
    sessionId: 'session-target-1',
    method: 'Page.screencastFrame',
    params: { data: Buffer.from('fake-jpeg').toString('base64'), sessionId: 99 },
  });
  assert.ok(received.some(evt => evt.type === 'frame' && evt.format === 'jpeg'));
  assert.equal(fakeSession.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 99), false);
  releaseDrain();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(fakeSession.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 99));

  // 280ms 防抖单飞补帧：停顿 100ms 尚未触发，340ms 后触发第 1 次，且飞行中不会并发第 2 次
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(captureCount, 0);
  await new Promise(resolve => setTimeout(resolve, 240));
  assert.equal(captureCount, 1);
  // 再次推帧触发防抖，飞行中只记 pending，不并发 captureScreenshot
  fakeSession.emit({
    sessionId: 'session-target-1',
    method: 'Page.screencastFrame',
    params: { data: Buffer.from('fake-jpeg-2').toString('base64'), sessionId: 100 },
  });
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(captureCount, 1);
  releaseCapture();
  await new Promise(resolve => setTimeout(resolve, 360));
  assert.equal(captureCount, 2);

  // 导航超时降级不抛出致命错误
  await engine.navigateTab('tab-1', 'https://slow.example.com/doc');
  await engine.dispatchMouse('tab-1', { type: 'mouseWheel', x: 120, y: 200, deltaX: 0, deltaY: 84.5 });
  await engine.insertText('tab-1', '中文评审需求文档');
  assert.ok(fakeSession.calls.some(c => c.method === 'Page.navigate' && c.callOptions?.timeoutMs === 45_000));
  assert.ok(fakeSession.calls.some(c => c.method === 'Input.insertText' && c.params.text === '中文评审需求文档'));

  await engine.closeTab('tab-1');
  assert.equal(engine.getTabCount(), 0);
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(engine.isRunning(), false);
  await engine.dispose();
});

test('about:blank 跳过 PNG 补帧且 navigateTab 超时不炸断会话', async () => {
  const fakeSession = createFakeCdpSession({
    historyEntries: [{ id: 1, url: 'about:blank', title: '' }],
    onNavigate: async () => {
      throw new Error('CDP 指令超时：Page.navigate');
    },
  });
  const engine = createDocsBrowserEngine({
    miyooHomeDir: path.join('/tmp', 'miyoo-docs-browser-blank-unit'),
    idleTimeoutMs: 0,
    crispFrameDelayMs: 40,
    detectChrome: async () => ({ ok: true, executable: '/opt/fake/chrome' }),
    launchSession: async () => fakeSession,
  });
  await engine.openTab({ tabId: 'blank-1', url: '', width: 600, height: 800, dpr: 1 });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(fakeSession.calls.some(c => c.method === 'Page.captureScreenshot'), false);

  const navResult = await engine.navigateTab('blank-1', 'https://slow.example.com/');
  assert.equal(navResult.ok, false);
  assert.equal(navResult.timedOut, true);
  assert.equal(engine.getTabCount(), 1);
  await engine.dispose();
});

test('公网评审模式物理拒绝 docs-browser，warmup 接口校验同源与 pageToken', async () => {
  assert.deepEqual(checkPublicProjectRoute('GET', '/api/docs-browser/status'), { allowed: false, status: 403 });
  assert.deepEqual(checkPublicProjectRoute('POST', '/api/docs-browser/warmup'), { allowed: false, status: 403 });
  assert.deepEqual(checkPublicProjectRoute('GET', '/api/docs-browser/ws'), { allowed: false, status: 403 });
  assert.ok(capabilitiesFor({ isPublicReview: false }).includes('docs:browser'));
  assert.ok(!capabilitiesFor({ isPublicReview: true, role: 'viewer' }).includes('docs:browser'));

  let warmed = 0;
  const origin = 'http://127.0.0.1:8080';
  const engine = { warmup: async () => { warmed += 1; return { ok: true }; } };
  const verifyPageToken = token => token === 'tok-ok';

  // 公网 403
  assert.equal((await handleDocsBrowserRoute(
    { method: 'POST', headers: { host: '127.0.0.1:8080', origin, 'x-miyoo-page-token': 'tok-ok' } },
    '/api/docs-browser/warmup',
    { origin, isPublicReview: true, verifyPageToken, engine },
  )).status, 403);
  // 缺 token 403
  assert.equal((await handleDocsBrowserRoute(
    { method: 'POST', headers: { host: '127.0.0.1:8080', origin } },
    '/api/docs-browser/warmup',
    { origin, isPublicReview: false, verifyPageToken, engine },
  )).status, 403);
  // 方法错误 405
  assert.equal((await handleDocsBrowserRoute(
    { method: 'GET', headers: { host: '127.0.0.1:8080', origin, 'x-miyoo-page-token': 'tok-ok' } },
    '/api/docs-browser/warmup',
    { origin, isPublicReview: false, verifyPageToken, engine },
  )).status, 405);
  // 合法预热 200
  const ok = await handleDocsBrowserRoute(
    { method: 'POST', headers: { host: '127.0.0.1:8080', origin, 'x-miyoo-page-token': 'tok-ok' } },
    '/api/docs-browser/warmup',
    { origin, isPublicReview: false, verifyPageToken, engine },
  );
  assert.equal(ok.status, 200);
  assert.equal(warmed, 1);
});

test('二进制图像帧编码格式正确，WS 升级严格拒绝无 verifyPageToken 并按需加载 runtime 与保活计数', async () => {
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const jpegFrame = encodeBinaryImageFrame('jpeg', jpegBytes);
  const pngFrame = encodeBinaryImageFrame('png', pngBytes.toString('base64'));
  assert.equal(jpegFrame[0], 0x01);
  assert.deepEqual(jpegFrame.subarray(1), jpegBytes);
  assert.equal(pngFrame[0], 0x02);
  assert.deepEqual(pngFrame.subarray(1), pngBytes);
  assert.equal(DOCS_BROWSER_FRAME_BACKPRESSURE_BYTES, 512 * 1024);

  const fakeSession = createFakeCdpSession();
  const engine = createDocsBrowserEngine({
    miyooHomeDir: path.join('/tmp', 'miyoo-docs-browser-ws-unit'),
    idleTimeoutMs: 0,
    crispFrameDelayMs: 500,
    detectChrome: async () => ({ ok: true, executable: '/opt/fake/chrome' }),
    launchSession: async () => fakeSession,
  });

  const VALID_TOKEN = 'valid-page-token-204';
  const projectsBySlug = new Map([['demo', { slug: 'demo' }]]);
  const loadedRt = { lastActivity: 0, verifyPageToken: token => token === VALID_TOKEN };
  const docsBrowserWsCounts = new Map();
  let getOrLoadCalls = 0;
  let globalActivityCalls = 0;
  let origin = '';
  let forceNullVerifier = false;

  const server = http.createServer((_req, res) => res.writeHead(404).end());
  server.on('upgrade', (request, socket, head) => {
    const rawUrl = request.url || '';
    const match = /^\/([^/]+)\/api\/docs-browser\/ws/.exec(rawUrl.split('?', 1)[0]);
    if (forceNullVerifier) {
      handleDocsBrowserWsUpgrade({ request, socket, head, origin, verifyPageToken: null, engine });
      return;
    }
    void resolveAndUpgradeDocsBrowserWs({
      request,
      socket,
      head,
      rawSlug: match ? match[1] : null,
      origin,
      isPublicReview: false,
      projectsBySlug,
      getOrLoadRuntime: async () => {
        getOrLoadCalls += 1;
        return loadedRt;
      },
      engine,
      docsBrowserWsCounts,
      touchGlobalActivity: () => { globalActivityCalls += 1; },
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  origin = `http://127.0.0.1:${port}`;

  try {
    // verifyPageToken 为 null 绝不退化放行
    forceNullVerifier = true;
    const nullRejected = await new Promise(resolve => {
      const badWs = new WebSocket(`ws://127.0.0.1:${port}/demo/api/docs-browser/ws?pageToken=${VALID_TOKEN}`, { headers: { Origin: origin } });
      badWs.addEventListener('open', () => { badWs.close(); resolve(false); });
      badWs.addEventListener('error', () => resolve(true));
    });
    assert.equal(nullRejected, true);
    forceNullVerifier = false;

    // 未知 slug 必须 403
    const unknownRejected = await new Promise(resolve => {
      const badWs = new WebSocket(`ws://127.0.0.1:${port}/missing/api/docs-browser/ws?pageToken=${VALID_TOKEN}`, { headers: { Origin: origin } });
      badWs.addEventListener('open', () => { badWs.close(); resolve(false); });
      badWs.addEventListener('error', () => resolve(true));
    });
    assert.equal(unknownRejected, true);

    // 合法连接：按需加载 runtime、递增活跃计数、接收二进制 JPEG 帧
    const ws = new WebSocket(`ws://127.0.0.1:${port}/demo/api/docs-browser/ws?pageToken=${VALID_TOKEN}`, {
      headers: { Origin: origin },
    });
    ws.binaryType = 'arraybuffer';
    const gotBinary = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS 二进制帧超时')), 3000);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'open', tabId: 'ws-tab-1', url: 'https://example.com', width: 560, height: 700, dpr: 2 }));
      });
      ws.addEventListener('message', event => {
        if (typeof event.data === 'string') {
          const msg = JSON.parse(event.data);
          if (msg.type === 'ready') {
            fakeSession.emit({
              sessionId: 'session-target-1',
              method: 'Page.screencastFrame',
              params: { data: jpegBytes.toString('base64'), sessionId: 7 },
            });
          }
          return;
        }
        clearTimeout(timer);
        resolve(new Uint8Array(event.data));
      });
      ws.addEventListener('error', err => { clearTimeout(timer); reject(err); });
    });

    assert.equal(getOrLoadCalls, 1);
    assert.equal(docsBrowserWsCounts.get('demo'), 1);
    assert.ok(globalActivityCalls >= 2);
    assert.ok(loadedRt.lastActivity > 0);
    assert.equal(gotBinary[0], 0x01);
    assert.deepEqual(Buffer.from(gotBinary.subarray(1)), jpegBytes);

    ws.close();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(docsBrowserWsCounts.has('demo'), false);
  } finally {
    await engine.dispose();
    await new Promise(resolve => server.close(resolve));
  }
});

test('createPipeMessageParser 按 0x00 切分跨片多字节 UTF-8，sanitizeHeadlessUserAgent 与孤儿锁自愈安全', async () => {
  assert.equal(sanitizeHeadlessUserAgent('Chrome/125 HeadlessChrome/125.0'), 'Chrome/125 Chrome/125.0');

  const messages = [];
  const parse = createPipeMessageParser(msg => messages.push(msg));
  const full = Buffer.concat([
    Buffer.from(JSON.stringify({ id: 1, result: { title: '中文标题🚀' } }), 'utf8'),
    Buffer.from([0x00]),
    Buffer.from(JSON.stringify({ id: 2, result: { ok: true } }), 'utf8'),
    Buffer.from([0x00]),
  ]);
  // 在 UTF-8 中文/Emoji 字节中间切断
  parse(full.subarray(0, 29));
  parse(full.subarray(29));
  assert.equal(messages.length, 2);
  assert.equal(messages[0].result.title, '中文标题🚀');
  assert.equal(messages[1].result.ok, true);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-singleton-'));
  try {
    const lock = path.join(dir, 'SingletonLock');
    const cookie = path.join(dir, 'SingletonCookie');
    await writeFile(cookie, 'c');
    await symlink(`${os.hostname()}-999991`, lock);

    // 存活进程：绝不删除
    const aliveRes = await cleanStaleSingletonLock(dir, { killFn: () => true });
    assert.equal(aliveRes, false);
    assert.ok((await lstat(lock)).isSymbolicLink());

    // 远端主机锁：绝不删除
    await rm(lock);
    await symlink('other-host.local-999991', lock);
    const remoteRes = await cleanStaleSingletonLock(dir, {
      killFn: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
    });
    assert.equal(remoteRes, false);

    // 本机已死进程：安全清理 SingletonLock 与 SingletonCookie
    await rm(lock);
    await symlink(`${os.hostname()}-999991`, lock);
    const deadRes = await cleanStaleSingletonLock(dir, {
      killFn: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
    });
    assert.equal(deadRes, true);
    await assert.rejects(() => lstat(lock), { code: 'ENOENT' });
    await assert.rejects(() => lstat(cookie), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 超大单帧触发限额报错后丢弃并恢复解析下一条正常帧
  const errs = [];
  const recovered = [];
  const boundedParse = createPipeMessageParser(msg => recovered.push(msg), err => errs.push(err), { maxFrameBytes: 32 });
  boundedParse(Buffer.from('{"a":"' + 'x'.repeat(64) + '"}\0{"ok":true}\0', 'utf8'));
  assert.equal(errs.length, 1);
  assert.match(errs[0].message, /超出上限/);
  assert.deepEqual(recovered, [{ ok: true }]);
});

test('评审回归：upgrade await 期间断连/异常不泄漏，openTab 并发串行与失败回收，CHROME_EXITED 清 boundTabId', async () => {
  // 1) resolveAndUpgradeDocsBrowserWs: syncRegistry 抛错与 await 期间 socket FIN/RST 均不泄漏计数或抛出未捕获异常
  const { EventEmitter } = await import('node:events');
  const makeFakeSocket = () => {
    const sock = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      writable: true,
      written: [],
      write(chunk) { this.written.push(String(chunk)); },
      end(chunk, cb) {
        if (chunk && typeof chunk !== 'function') this.written.push(String(chunk));
        this.writable = false;
        this.emit('close');
        if (typeof chunk === 'function') chunk();
        else if (typeof cb === 'function') cb();
      },
      destroy() { if (!this.destroyed) { this.destroyed = true; this.writable = false; this.emit('close'); } },
    });
    return sock;
  };
  const upgrades = new Set();
  const counts = new Map();

  const syncErrSock = makeFakeSocket();
  await resolveAndUpgradeDocsBrowserWs({
    request: { headers: { origin: 'http://127.0.0.1:4321' }, url: '/new/api/docs-browser/ws?pageToken=t' },
    socket: syncErrSock,
    head: Buffer.alloc(0),
    rawSlug: 'new',
    origin: 'http://127.0.0.1:4321',
    projectsBySlug: new Map(),
    syncRegistry: async () => { throw new Error('boom'); },
    getOrLoadRuntime: async () => ({ verifyPageToken: () => true }),
    upgrades,
    docsBrowserWsCounts: counts,
  });
  assert.match(syncErrSock.written.join(''), /403/);
  assert.equal(upgrades.size, 0);
  assert.equal(counts.size, 0);

  let releaseLoad = null;
  const finSock = makeFakeSocket();
  const pendingUpgrade = resolveAndUpgradeDocsBrowserWs({
    request: { headers: { origin: 'http://127.0.0.1:4321' }, url: '/demo/api/docs-browser/ws?pageToken=t' },
    socket: finSock,
    head: Buffer.alloc(0),
    rawSlug: 'demo',
    origin: 'http://127.0.0.1:4321',
    projectsBySlug: new Map([['demo', { slug: 'demo' }]]),
    getOrLoadRuntime: () => new Promise(resolve => {
      releaseLoad = () => resolve({ lastActivity: 0, verifyPageToken: () => true });
    }),
    upgrades,
    docsBrowserWsCounts: counts,
  });
  finSock.readableEnded = true;
  finSock.emit('error', new Error('ECONNRESET'));
  releaseLoad();
  await pendingUpgrade;
  assert.equal(finSock.destroyed, true);
  assert.equal(upgrades.size, 0);
  assert.equal(counts.size, 0);

  // 2) 引擎同 tabId 并发 openTab 串行化只建 1 个 Target，中途失败兜底 Target.closeTarget
  const fakeSession = createFakeCdpSession();
  const engine = createDocsBrowserEngine({
    miyooHomeDir: path.join('/tmp', 'miyoo-docs-browser-lock-unit'),
    idleTimeoutMs: 0,
    detectChrome: async () => ({ ok: true, executable: '/opt/fake/chrome' }),
    launchSession: async () => fakeSession,
  });
  await Promise.all([
    engine.openTab({ tabId: 'dup-1', url: 'https://example.com/a', width: 600, height: 800, dpr: 1 }),
    engine.openTab({ tabId: 'dup-1', url: 'https://example.com/b', width: 600, height: 800, dpr: 1 }),
  ]);
  assert.equal(fakeSession.calls.filter(c => c.method === 'Target.createTarget').length, 1);
  await engine.dispose();

  const failingSession = createFakeCdpSession();
  const origCall = failingSession.call.bind(failingSession);
  failingSession.call = async (method, params, sessionId, callOptions) => {
    if (method === 'Page.enable') throw new Error('enable failed');
    return origCall(method, params, sessionId, callOptions);
  };
  const failEngine = createDocsBrowserEngine({
    miyooHomeDir: path.join('/tmp', 'miyoo-docs-browser-rollback-unit'),
    idleTimeoutMs: 0,
    detectChrome: async () => ({ ok: true, executable: '/opt/fake/chrome' }),
    launchSession: async () => failingSession,
  });
  await assert.rejects(() => failEngine.openTab({ tabId: 'fail-1', url: 'https://example.com/' }), /enable failed/);
  assert.equal(failEngine.getTabCount(), 0);
  assert.ok(failingSession.calls.some(c => c.method === 'Target.closeTarget' && c.params?.targetId === 'target-1'));
  await failEngine.dispose();

  // 3) routes 层：冷启动 openTab 期间断连立即 closeTab，CHROME_EXITED 清空 boundTabId
  let releaseOpen = null;
  let capturedOnEvent = null;
  const routeEngineCalls = [];
  const routeEngine = {
    openTab: ({ tabId, onEvent }) => {
      routeEngineCalls.push(['open', tabId]);
      capturedOnEvent = onEvent;
      return new Promise(resolve => {
        releaseOpen = () => resolve({ url: 'https://example.com/', title: 't' });
      });
    },
    closeTab: async tabId => { routeEngineCalls.push(['close', tabId]); },
    navigateTab: async tabId => { routeEngineCalls.push(['navigate', tabId]); },
  };
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  let origin = '';
  server.on('upgrade', (request, socket, head) => {
    handleDocsBrowserWsUpgrade({
      request, socket, head, origin, verifyPageToken: t => t === 'ok', engine: routeEngine,
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  try {
    // 3a) openTab 尚未完成客户端就断开，落地后立即 closeTab
    const ws1 = new WebSocket(`${origin.replace('http:', 'ws:')}/demo/api/docs-browser/ws?pageToken=ok`, { headers: { Origin: origin } });
    await new Promise(resolve => ws1.addEventListener('open', resolve));
    ws1.send(JSON.stringify({ type: 'open', tabId: 'race-1', url: 'https://example.com/' }));
    await new Promise(resolve => setTimeout(resolve, 20));
    ws1.close();
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseOpen();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(routeEngineCalls, [['open', 'race-1'], ['close', 'race-1']]);

    // 3b) CHROME_EXITED 触发后清空 boundTabId，后续 navigate 被忽略
    routeEngineCalls.length = 0;
    const ws2 = new WebSocket(`${origin.replace('http:', 'ws:')}/demo/api/docs-browser/ws?pageToken=ok`, { headers: { Origin: origin } });
    await new Promise(resolve => ws2.addEventListener('open', resolve));
    ws2.send(JSON.stringify({ type: 'open', tabId: 'exit-1', url: 'https://example.com/' }));
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseOpen();
    await new Promise(resolve => setTimeout(resolve, 20));
    capturedOnEvent({ type: 'error', code: 'CHROME_EXITED', message: 'exited' });
    ws2.send(JSON.stringify({ type: 'navigate', url: 'https://example.com/after' }));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(routeEngineCalls.some(([op]) => op === 'navigate'), false);
    ws2.close();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

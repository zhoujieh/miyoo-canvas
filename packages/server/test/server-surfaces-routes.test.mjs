import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { readServerLock } from '../src/domains/kernel/control.mjs';
import { createNativeSurfaceRegistry } from '../src/domains/surfaces/native-surfaces.mjs';
import { proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import { SnapshotFetchError, assertBoardInProject } from '../src/domains/proxy-snapshot/safe-fetch.mjs';
import { start } from '../src/server.mjs';
import { createProjectRequestHandler } from '../src/domains/kernel/server-project-routes.mjs';
import { handleSurfaceProjectRoutes } from '../src/domains/kernel/server-surfaces-routes.mjs';
import { closeAllLedgers } from '../src/domains/storage/sqlite-ledger.mjs';

const fixture = new URL('./fixtures/schema-v0/', import.meta.url);

const makeJsonReq = (method, url, headers = {}, body = undefined) => ({
  method,
  url,
  headers,
  iterator: () => Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])[Symbol.asyncIterator](),
});

function makeFakeResponse() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    writeHead(status, headers = {}) { state.status = status; state.headers = headers; },
    end(chunk = '') { state.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk); },
  };
}

function assertNoSourceLeaks(value, at = '$') {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) return value.forEach((item, idx) => assertNoSourceLeaks(item, `${at}[${idx}]`));
  for (const [k, v] of Object.entries(value)) {
    assert.notEqual(k, 'sourceRef', `公网响应不得泄露 sourceRef: ${at}.${k}`);
    assert.notEqual(k, 'sourceHint', `公网响应不得泄露 sourceHint: ${at}.${k}`);
    assertNoSourceLeaks(v, `${at}.${k}`);
  }
}

async function makeSurfaceFixture({ slug = 'demo', mockProfile = null } = {}) {
  const project = await mkdtemp(path.join(tmpdir(), `miyoo-surf-proj-${slug}-`));
  const miyooHome = await mkdtemp(path.join(tmpdir(), `miyoo-surf-home-${slug}-`));
  const profileDir = await mkdtemp(path.join(tmpdir(), `miyoo-surf-prof-${slug}-`));
  await cp(fixture, project, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({ schema: 'miyoo/0', id: `proj-${slug}`, services: [] }));
  const canvas = {
    schema: 'miyoo/0',
    title: `多端测试-${slug}`,
    groups: [{ id: 'scene-main', title: '主场景', kind: 'free', nav: true }],
    pages: [],
    scenes: [
      {
        id: 'ios-home', title: 'iOS 首页', parent: 'scene-main', device: 'iphone-14',
        source: { kind: 'native-app', platform: 'ios', route: '/home', bundleId: 'com.example.shop' },
        data: { mock: 'shop-edge' },
      },
      {
        id: 'android-inline', title: 'Android 内联树', parent: 'scene-main', device: 'iphone-14',
        source: {
          kind: 'native-app', platform: 'android', route: '/detail',
          uiTree: {
            surfaceKind: 'native-app', platform: 'android', unit: 'dp',
            nodes: [
              { nodeId: 'detail-card', role: 'container', bounds: { x: 16, y: 100, w: 320, h: 160 }, sourceRef: { file: 'Detail.kt', line: 42 } },
              { nodeId: 'detail-buy', role: 'button', text: '购买', interactive: true, bounds: { x: 200, y: 200, w: 100, h: 40 }, sourceRef: { file: 'Buy.kt', line: 18 } },
            ],
          },
        },
      },
      {
        id: 'mini-home', title: '小程序首页', parent: 'scene-main',
        device: { kind: 'phone', w: 375, h: 812, top: 44, right: 0, bottom: 34, left: 0 },
        source: {
          kind: 'miniapp', appId: 'wx1234567890abcdef', entryPath: '/pages/home/index',
          pageStack: { navigationStyle: 'custom', maxDepth: 10 },
          uiTree: {
            surfaceKind: 'miniapp', unit: 'rpx',
            nodes: [
              { nodeId: 'top-right-btn', role: 'button', text: '设置', interactive: true, bounds: { x: 560, y: 96, w: 170, h: 64 }, sourceRef: { file: 'home.wxml', line: 12 } },
            ],
          },
        },
      },
    ],
    links: [],
  };
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify(canvas));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    nodes: { 'ios-home': { x: 0, y: 0 }, 'android-inline': { x: 480, y: 0 }, 'mini-home': { x: 960, y: 0 } },
  }));
  if (mockProfile) {
    await mkdir(path.join(project, 'canvas/mocks'), { recursive: true });
    await writeFile(path.join(project, 'canvas/mocks', `${mockProfile.id}.json`), JSON.stringify(mockProfile));
  }
  return { project, miyooHome, profileDir };
}

test('[路由] /api/native-surfaces、/api/miniapp-sandbox 与 /api/mock-gateway 本地端到端闭环', { timeout: 15000 }, async t => {
  const mockProfile = {
    schema: 'miyoo/0', id: 'shop-edge', name: '商城模拟',
    rules: [
      { id: 'orders-replace', match: { method: 'GET', path: '/api/orders', pathMatch: 'exact' }, mode: 'replace', status: 200, body: { items: [{ id: 101, status: 'paid' }] } },
      { id: 'profile-patch', match: { method: 'GET', path: '/api/profile', pathMatch: 'exact' }, mode: 'patch', patch: { user: { vip: true } } },
      { id: 'checkout-fault', match: { method: 'POST', path: '/api/checkout', pathMatch: 'exact' }, mode: 'fault', fault: 'business-error', delayMs: 5000, skipFirst: 1, times: 1, body: { code: 'OUT_OF_STOCK' } },
    ],
  };
  const { project, miyooHome, profileDir } = await makeSurfaceFixture({ slug: 'main', mockProfile });
  const app = await start({ project, profile: profileDir, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app.close();
    closeAllLedgers();
    await Promise.all([project, miyooHome, profileDir].map(dir => rm(dir, { recursive: true, force: true })));
  });

  const lock = await readServerLock(app.port, miyooHome);
  const auth = { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': lock.token };
  const base = `${app.origin}/${app.slug}`;

  assert.equal((await fetch(`${base}/api/native-surfaces?boardId=ios-home`)).status, 403);
  assert.equal((await fetch(`${base}/api/mock-gateway`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ surface: 'web', method: 'GET', url: '/api/orders' }) })).status, 403);

  const badTree = await fetch(`${base}/api/native-surfaces`, { method: 'POST', headers: auth, body: JSON.stringify({ boardId: 'ios-home', uiTree: { nodes: [{ nodeId: 'bad', bounds: { x: 0, y: 0, w: -10, h: 20 } }] } }) });
  assert.equal(badTree.status, 422);
  assert.equal((await badTree.json()).code, 'UI_TREE_INVALID');

  const sseRes = await fetch(`${base}/api/events`);
  const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  await reader.read();

  const postRes = await fetch(`${base}/api/native-surfaces`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({
      boardId: 'ios-home', version: 'v2',
      uiTree: {
        surfaceKind: 'native-app', platform: 'ios', unit: 'pt',
        nodes: [
          { nodeId: 'card', role: 'container', bounds: { x: 16, y: 120, w: 358, h: 180 } },
          { nodeId: 'cta', role: 'button', text: '立即购买', interactive: true, bounds: { x: 240, y: 240, w: 120, h: 44 }, sourceRef: { file: 'HomeView.swift', line: 88 } },
        ],
      },
    }),
  });
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(postJson.uiTreeMeta.version, 'v2');
  assert.equal(postJson.uiTreeMeta.nodeCount, 2);

  let sseBuf = '';
  const deadline = Date.now() + 2000;
  while (!/native-surfaces/.test(sseBuf) && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise((_, rej) => setTimeout(() => rej(new Error('未收到 SSE')), Math.max(1, deadline - Date.now())))]);
    if (chunk.done) break;
    sseBuf += chunk.value ?? '';
  }
  assert.match(sseBuf, /native-surfaces/);

  const cachedJson = await (await fetch(`${base}/api/native-surfaces?boardId=ios-home&x=260&y=260`, { headers: { 'X-Miyoo-Control-Token': lock.token } })).json();
  assert.equal(cachedJson.treeSource, 'cache');
  assert.equal(cachedJson.surface.platform, 'ios');
  assert.equal(cachedJson.hitTest?.nodeId, 'cta');
  assert.equal(cachedJson.hitTest?.sourceRef?.file, 'HomeView.swift');
  assert.deepEqual(cachedJson.uiTree.nodes.map(n => n.styleTokens), [{}, {}]);

  const inlineJson = await (await fetch(`${base}/api/native-surfaces?boardId=android-inline&x=220&y=220`, { headers: { 'X-Miyoo-Control-Token': lock.token } })).json();
  assert.equal(inlineJson.treeSource, 'canvas');
  assert.equal(inlineJson.hitTest?.nodeId, 'detail-buy');
  assert.deepEqual(inlineJson.uiTree.nodes.map(n => n.styleTokens), [{}, {}]);

  const miniJson = await (await fetch(`${base}/api/miniapp-sandbox?boardId=mini-home`, { headers: { 'X-Miyoo-Control-Token': lock.token } })).json();
  assert.equal(miniJson.sandbox.unit.unit, 'rpx');
  assert.equal(miniJson.sandbox.unit.designWidth, 750);
  assert.equal(miniJson.sandbox.env.MINIAPP_SANDBOX_SURFACE, 'miniapp');
  assert.equal(miniJson.sandbox.env.MINIAPP_SANDBOX_CAPSULE_WIDTH, '87');
  assert.equal(miniJson.capsuleCollisions.hasCollisions, true);
  assert.equal(miniJson.capsuleCollisions.collisions[0].nodeId, 'top-right-btn');

  const webMock = await (await fetch(`${base}/api/mock-gateway`, { method: 'POST', headers: auth, body: JSON.stringify({ surface: 'web', boardId: 'ios-home', method: 'GET', url: '/api/orders' }) })).json();
  assert.equal(webMock.handled, true);
  assert.equal(webMock.action, 'respond');
  assert.equal(webMock.mockTag, 'shop-edge:orders-replace');
  assert.deepEqual(webMock.body, { items: [{ id: 101, status: 'paid' }] });

  const miniPatch = await (await fetch(`${base}/api/mock-gateway`, { method: 'POST', headers: auth, body: JSON.stringify({ surface: 'miniapp', boardId: 'mini-home', mockId: 'shop-edge', method: 'GET', url: '/api/profile' }) })).json();
  assert.equal(miniPatch.matched, true);
  assert.equal(miniPatch.action, 'pass');
  assert.equal(miniPatch.mode, 'patch');

  const t0 = performance.now();
  const skip1 = await (await fetch(`${base}/api/mock-gateway`, { method: 'POST', headers: auth, body: JSON.stringify({ surface: 'native-app', boardId: 'ios-home', mockId: 'shop-edge', method: 'POST', url: '/api/checkout' }) })).json();
  const hit2 = await (await fetch(`${base}/api/mock-gateway`, { method: 'POST', headers: auth, body: JSON.stringify({ surface: 'native-app', boardId: 'ios-home', mockId: 'shop-edge', method: 'POST', url: '/api/checkout' }) })).json();
  assert.equal(skip1.handled, false);
  assert.equal(hit2.handled, true);
  assert.equal(hit2.fault, 'business-error');
  assert.ok(performance.now() - t0 < 1500, 'skipDelay 应跳过 5s 延迟');
});

test('[安全] 公网评审模式写接口 403 PUBLIC_FORBIDDEN，读接口脱敏并剥离 sourceRef/sourceHint', async () => {
  const origin = 'http://miyoo.localhost:47639';
  const secretJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIzNDU2Nzg';
  const rt = {
    verifyPageToken: tok => tok === 'pub-page-tok',
    descDir: '',
    load: async () => ({
      canvas: {
        scenes: [{
          id: 'mini-pub',
          device: { kind: 'phone', w: 375, h: 812, top: 44, right: 0, bottom: 34, left: 0 },
          source: {
            kind: 'miniapp', appId: 'wx-pub',
            entryPath: `/pages/index?token=${secretJwt}&dir=/srv/proj-secret/app`,
            sourceHint: 'internal/secret/component.vue:99',
            uiTree: {
              surfaceKind: 'miniapp', unit: 'rpx',
              nodes: [
                { nodeId: 'cap-hit', role: 'button', text: '联系客服 /srv/prof-secret/key', interactive: true, bounds: { x: 560, y: 96, w: 170, h: 64 }, sourceRef: { file: 'pub.wxml', line: 7 } },
                { nodeId: 'sub-btn', role: 'button', text: '返回', interactive: true, bounds: { x: 20, y: 96, w: 120, h: 64 }, sourceRef: { file: 'pub.wxml', line: 12 } },
              ],
            },
          },
        }],
      },
      routing: { mocks: new Map() },
      etags: { mocks: 'm1' },
    }),
  };
  const ctx = {
    origin, meta: { slug: 'pub', projectDir: '/srv/proj-secret' }, rt, profileDir: '/srv/prof-secret',
    isPublicReview: true, verifyControlToken: t => t === 'ctrl', verifyAgentToken: t => t === 'agent',
    nativeSurfaces: createNativeSurfaceRegistry(),
  };

  const w1 = await handleSurfaceProjectRoutes(makeJsonReq('POST', '/api/native-surfaces', { 'x-miyoo-control-token': 'ctrl', 'x-miyoo-agent-token': 'agent' }, { boardId: 'mini-pub', uiTree: { nodes: [] } }), '/api/native-surfaces', ctx);
  assert.equal(w1.status, 403);
  assert.equal(w1.body.code, 'PUBLIC_FORBIDDEN');
  const w2 = await handleSurfaceProjectRoutes(makeJsonReq('POST', '/api/mock-gateway', { 'x-miyoo-control-token': 'ctrl' }, { surface: 'web', method: 'GET', url: '/' }), '/api/mock-gateway', ctx);
  assert.equal(w2.status, 403);
  assert.equal(w2.body.code, 'PUBLIC_FORBIDDEN');
  const xs = await handleSurfaceProjectRoutes(makeJsonReq('GET', '/api/native-surfaces?boardId=mini-pub', { 'sec-fetch-site': 'cross-site', 'x-miyoo-page-token': 'pub-page-tok' }), '/api/native-surfaces', ctx);
  assert.equal(xs.status, 403);

  const pubHeaders = { 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': 'pub-page-tok' };
  const pubGet = await handleSurfaceProjectRoutes(makeJsonReq('GET', '/api/native-surfaces?boardId=mini-pub&x=600&y=110', pubHeaders), '/api/native-surfaces', ctx);
  assert.equal(pubGet.status, 200);
  assert.equal(pubGet.body.hitTest?.nodeId, 'cap-hit');
  assert.deepEqual(pubGet.body.uiTree.nodes.map(n => n.styleTokens), [{}, {}]);
  assertNoSourceLeaks(pubGet.body);
  assert.doesNotMatch(JSON.stringify(pubGet.body), /proj-secret|prof-secret|\/srv\//);

  const pubMini = await handleSurfaceProjectRoutes(makeJsonReq('GET', '/api/miniapp-sandbox?boardId=mini-pub', pubHeaders), '/api/miniapp-sandbox', ctx);
  assert.equal(pubMini.status, 200);
  assert.equal(pubMini.body.capsuleCollisions.hasCollisions, true);
  assertNoSourceLeaks(pubMini.body);
  assert.doesNotMatch(JSON.stringify(pubMini.body), new RegExp(secretJwt));
  assert.doesNotMatch(JSON.stringify(pubMini.body), /proj-secret|prof-secret|\/srv\//);
});

test('[代理] safe-fetch：assertBoardInProject 支持带 service+path 实时代理的 miniapp 画板并拦截离线画板', async () => {
  const host = 'miyoo.localhost:47632';
  const routing = proxyRuntime({ id: 'p-mp', slug: 'demo', services: [{ id: 'mp-web', origin: 'http://127.0.0.1:4200', proxy: true }] }, host, [], 'demo');
  const load = async () => ({
    canvas: {
      scenes: [
        { id: 'mp-live', source: { kind: 'miniapp', appId: 'wx1', service: 'mp-web', path: '/pages/home/index' } },
        { id: 'mp-offline', source: { kind: 'miniapp', appId: 'wx1', entryPath: '/pages/home/index' } },
        { id: 'mp-direct', source: { kind: 'miniapp', appId: 'wx1', url: 'https://mp.example.com/home' } },
        { id: 'native-only', source: { kind: 'native-app', platform: 'ios', route: '/home' } },
      ],
    },
    routing,
  });

  await assert.doesNotReject(() => assertBoardInProject('mp-live', load));
  for (const id of ['mp-offline', 'mp-direct', 'native-only', 'missing']) {
    await assert.rejects(() => assertBoardInProject(id, load), err => err instanceof SnapshotFetchError && err.status === 404);
  }
});

test('[隔离] server-project-routes WeakMap 按 rt 实例隔离 nativeSurfaces 与 mockGateway，且保留模拟 token/JWT 字段', async () => {
  const origin = 'http://miyoo.localhost:47640';
  const mockJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJtb2NrIn0.c2lnbmF0dXJlMTIzNDU2Nzg';
  const makeRt = label => ({
    verifyPageToken: tok => tok === `tok-${label}`,
    descDir: '',
    events: { agents: { getByLeaseToken: () => null }, notifyChangesUpdated: () => {} },
    load: async () => ({
      canvas: { scenes: [{ id: 'shared-board', source: { kind: 'native-app', platform: 'ios', route: `/${label}` } }] },
      routing: {
        mocks: new Map([['shared-mock', {
          id: 'shared-mock',
          rules: [{
            id: 'once',
            match: { method: 'GET', path: '/api/ping', pathMatch: 'exact' },
            mode: 'replace',
            status: 200,
            body: { project: label, token: `mock-tok-${label}`, accessToken: `access-${label}`, jwt: mockJwt },
            times: 1,
          }],
        }]]),
      },
      etags: { mocks: `etag-${label}` },
    }),
  });
  const handler = createProjectRequestHandler({
    network: { isPublicReview: false }, cloudConfig: { projects: new Map(), sessionSecret: '' },
    rateLimiter: null, capturedMiyooHome: '', serverInstanceId: 'srv-iso',
    controlToken: 'ctrl-iso', validControlToken: (a, b) => a === b,
    hostAdapter: null, directManager: null, voiceSummarizer: null, browserSttManager: null,
    frames: null, wsRegistry: null, runtimes: new Map(),
    getOrLoadRuntime: async meta => meta.rt, resolveEffectiveProfileDir: () => null,
    getBoundNetwork: () => ({ origin }), getHost: () => 'miyoo.localhost:47640', getServerPort: () => 47640,
    serveHtml: async () => {},
    send: (res, s, b, h) => { res.writeHead(s, h); res.end(b); },
    json: (res, s, b, h) => { res.writeHead(s, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(b)); },
    types: {}, options: {},
  });
  const metaA = { slug: 'proj-a', projectDir: 'a', rt: makeRt('a') };
  const metaB = { slug: 'proj-b', projectDir: 'b', rt: makeRt('b') };
  const call = async (meta, method, url, body) => {
    const res = makeFakeResponse();
    await handler(makeJsonReq(method, url, { 'x-miyoo-control-token': 'ctrl-iso' }, body), res, meta, url.split('?')[0]);
    return JSON.parse(res.state.body);
  };

  await call(metaA, 'POST', '/api/native-surfaces', { boardId: 'shared-board', uiTree: { nodes: [{ nodeId: 'node-a', bounds: { x: 0, y: 0, w: 100, h: 100 } }] } });
  await call(metaB, 'POST', '/api/native-surfaces', { boardId: 'shared-board', uiTree: { nodes: [{ nodeId: 'node-b', bounds: { x: 0, y: 0, w: 100, h: 100 } }] } });
  assert.equal((await call(metaA, 'GET', '/api/native-surfaces?boardId=shared-board&x=10&y=10')).hitTest?.nodeId, 'node-a');
  assert.equal((await call(metaB, 'GET', '/api/native-surfaces?boardId=shared-board&x=10&y=10')).hitTest?.nodeId, 'node-b');

  const a1 = await call(metaA, 'POST', '/api/mock-gateway', { surface: 'web', boardId: 'shared-board', mockId: 'shared-mock', method: 'GET', url: '/api/ping' });
  const a2 = await call(metaA, 'POST', '/api/mock-gateway', { surface: 'web', boardId: 'shared-board', mockId: 'shared-mock', method: 'GET', url: '/api/ping' });
  const b1 = await call(metaB, 'POST', '/api/mock-gateway', { surface: 'web', boardId: 'shared-board', mockId: 'shared-mock', method: 'GET', url: '/api/ping' });
  assert.deepEqual(a1.body, { project: 'a', token: 'mock-tok-a', accessToken: 'access-a', jwt: mockJwt });
  assert.equal(a2.handled, false);
  assert.deepEqual(b1.body, { project: 'b', token: 'mock-tok-b', accessToken: 'access-b', jwt: mockJwt });
});

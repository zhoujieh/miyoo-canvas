import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { flatServiceSubdomainLabel, BUILTIN_FRAMES_SERVICE_ID } from '@miyoo/schema/board-subdomain';
import { buildSafeSelector } from '../src/bridge/anchor-fingerprint.js';
import { describeElement } from '../src/bridge/selection-describe.js';
import { applyInlineStylePatch } from '../src/bridge/styles-inline-patch.js';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { createBlankFrameHtml } from '../src/domains/surfaces/frames/frame-html-store.mjs';
import { createFramesFigmaRouteHandlers } from '../src/domains/surfaces/frames/frame-figma-routes.mjs';
import { createCollabRouteHandlers } from '../src/domains/kernel/project-route-collab-handlers.mjs';
import { createCoreRouteHandlers } from '../src/domains/kernel/project-route-core-handlers.mjs';
import {
  PROJECT_ROUTE_REGISTRY,
  createProjectRouteDispatcher,
} from '../src/domains/kernel/project-routes-registry.mjs';
import { redactHeadersAndSecrets } from '../src/domains/security-public/public-redaction.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { start } from '../src/server.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

function rawHttpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null
      ? null
      : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const reqHeaders = {
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
      ...headers,
    };
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers: reqHeaders }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function connectSseEvents(port, reqPath, hostHeader) {
  /** @type {Array<{ event: string, data: any }>} */
  const received = [];
  let buffer = '';
  const req = http.request({
    hostname: '127.0.0.1',
    port,
    method: 'GET',
    path: reqPath,
    headers: { Host: hostHeader, Accept: 'text/event-stream' },
  });
  /** @type {import('node:http').IncomingMessage | null} */
  let response = null;
  const ready = new Promise((resolve, reject) => {
    req.on('error', reject);
    req.on('response', res => {
      response = res;
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer += chunk;
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let eventName = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n');
            let parsed = raw;
            try { parsed = JSON.parse(raw); } catch { /* 保留原始文本 */ }
            received.push({ event: eventName, data: parsed });
          }
          idx = buffer.indexOf('\n\n');
        }
      });
      resolve(undefined);
    });
  });
  req.end();
  return {
    ready,
    received,
    close() {
      response?.destroy();
      req.destroy();
    },
  };
}

function buildMinimalCanvas() {
  return {
    schema: SCHEMA_VERSION,
    groups: [{ id: 'scene-main', title: '主流程', nav: true }],
    scenes: [
      {
        id: 'board-welcome',
        title: '欢迎页',
        parent: 'scene-main',
        device: 'iphone-15-pro',
        source: { kind: 'placeholder', note: '空项目占位' },
      },
    ],
  };
}

test('[鉴权] 路由注册表 1-to-1 对账：frames-api / figma-token / figma-import 全量登记且公网物理拒绝 403', () => {
  const byId = new Map(PROJECT_ROUTE_REGISTRY.map(route => [route.id, route]));
  for (const id of ['frames-api', 'figma-token', 'figma-import']) {
    const route = byId.get(id);
    assert.ok(route, `PROJECT_ROUTE_REGISTRY 必须包含 ${id}`);
    assert.equal(route.publicPolicy, 'deny', `${id} 必须显式声明 publicPolicy: 'deny'`);
  }

  // 验证 core + collab + frames/figma handler 与 PROJECT_ROUTE_REGISTRY 严格 1-to-1 覆盖
  const dispatch = createProjectRouteDispatcher(PROJECT_ROUTE_REGISTRY, {
    ...createCoreRouteHandlers(),
    ...createCollabRouteHandlers(),
    ...createFramesFigmaRouteHandlers(),
  });
  assert.equal(typeof dispatch, 'function');

  for (const [method, subpath] of [
    ['POST', '/api/frames'],
    ['PATCH', '/api/frames/frame-home-1'],
    ['DELETE', '/api/frames/frame-home-1'],
    ['GET', '/api/figma/token'],
    ['PUT', '/api/figma/token'],
    ['DELETE', '/api/figma/token'],
    ['POST', '/api/figma/inspect'],
    ['POST', '/api/figma/import'],
    ['GET', '/api/figma/import/figjob-abc123'],
  ]) {
    assert.deepEqual(
      checkPublicProjectRoute(method, subpath),
      { allowed: false, status: 403 },
      `${method} ${subpath} 在公网评审模式必须返回 403`,
    );
  }
});

test('[代理] 本地模式（无 profile.json）：自动挂载 miyoo-frames 跨源代理、POST/PATCH/DELETE、严格禁脚本 CSP 与越权拦截', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-frames-local-e2e-'));
  const projectDir = path.join(base, 'design-only');
  const descDir = path.join(projectDir, 'canvas');
  const outsideDir = path.join(base, 'outside');
  const miyooHome = path.join(base, 'miyoo-home');
  await Promise.all([
    mkdir(path.join(descDir, 'assets', 'figma'), { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
    mkdir(miyooHome, { recursive: true }),
  ]);
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify(buildMinimalCanvas(), null, 2));
  await writeFile(path.join(descDir, 'assets', 'figma', 'icon_01.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
  await writeFile(path.join(outsideDir, 'secret.html'), '<h1>TOP SECRET</h1>');

  const app = await start({ project: projectDir, port: 0, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
    await rm(base, { recursive: true, force: true });
  });

  const framesHost = `${BUILTIN_FRAMES_SERVICE_ID}.${app.slug}.${CANVAS_HOSTNAME}:${app.port}`;
  const expectedFramesOrigin = `http://${framesHost}`;

  // 1) 无 profile.json 时首页 CSP frame-src 与 /api/canvas runtime.services 自动包含 miyoo-frames
  const indexRes = await fetch(`${app.origin}/${app.slug}/`);
  assert.equal(indexRes.status, 200);
  const indexCsp = indexRes.headers.get('content-security-policy') ?? '';
  assert.match(indexCsp, new RegExp(`frame-src[^;]*${expectedFramesOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  const canvasRes = await fetch(`${app.origin}/${app.slug}/api/canvas`);
  assert.equal(canvasRes.status, 200);
  const canvasBody = await canvasRes.json();
  const framesSvc = canvasBody.runtime.services.find(svc => svc.id === BUILTIN_FRAMES_SERVICE_ID);
  assert.ok(framesSvc, 'runtime.services 必须自动挂载 miyoo-frames');
  assert.equal(framesSvc.builtin, true);
  assert.equal(framesSvc.proxy, true);
  assert.equal(framesSvc.proxyOrigin, expectedFramesOrigin);
  assert.equal(framesSvc.shareCookies, false);

  const statusRes = await fetch(`${app.origin}/${app.slug}/api/status`);
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(
    statusBody.services.some(svc => svc.id === BUILTIN_FRAMES_SERVICE_ID),
    false,
    '/api/status services 不得暴露内置 miyoo-frames',
  );

  const rootStatusRes = await fetch(`${app.origin}/api/status`);
  assert.equal(rootStatusRes.status, 200);
  const rootStatusBody = await rootStatusRes.json();
  assert.equal(
    rootStatusBody.services.some(svc => svc.id === BUILTIN_FRAMES_SERVICE_ID),
    false,
    '根 /api/status services 不得暴露内置 miyoo-frames',
  );

  const pageToken = await fetchPageToken(app.origin, app.slug);
  const apiHeaders = {
    Host: `${CANVAS_HOSTNAME}:${app.port}`,
    Origin: app.origin,
    Referer: `${app.origin}/${app.slug}/`,
    'Sec-Fetch-Site': 'same-origin',
    'X-Miyoo-Page-Token': pageToken,
  };

  // 2) POST /api/frames 创建空白 Frame
  const createRes = await rawHttpRequest(app.port, {
    method: 'POST',
    path: `/${app.slug}/api/frames`,
    headers: apiHeaders,
    body: { frameId: 'frame-e2e-home', title: '首页设计稿', width: 390, height: 844 },
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.json.frameId, 'frame-e2e-home');
  assert.equal(createRes.json.path, 'frames/frame-e2e-home.html');

  // 3) 通过 miyoo-frames 跨源代理 GET Frame HTML：验证 200 + bridge.js + 严格禁脚本 CSP 与 nonce 一致
  const frameRes = await rawHttpRequest(app.port, {
    path: '/frames/frame-e2e-home.html',
    headers: { Host: framesHost },
  });
  assert.equal(frameRes.status, 200);
  const frameCsp = String(frameRes.headers['content-security-policy'] ?? '');
  assert.match(frameCsp, /default-src 'none'/);
  assert.match(frameCsp, /connect-src 'none'/);
  assert.doesNotMatch(frameCsp, /script-src[^;]*'unsafe-inline'/);
  const nonceMatch = /script-src 'self' 'nonce-([A-Za-z0-9+/=_-]{8,128})'/.exec(frameCsp);
  assert.ok(nonceMatch, `响应头必须包含 script-src nonce，实际：${frameCsp}`);
  const cspNonce = nonceMatch[1];
  assert.ok(frameRes.body.includes('/__miyoo/bridge.js'), '响应 HTML 必须自动注入 bridge.js');
  assert.ok(
    frameRes.body.includes(`nonce="${cspNonce}"`),
    '注入的 <script> 标签 nonce 必须与响应头 CSP nonce 严格一致',
  );

  // 4) PATCH /api/frames/:id 原子落盘覆写 CSS 后再 GET 命中覆写规则
  const patchRes = await rawHttpRequest(app.port, {
    method: 'PATCH',
    path: `/${app.slug}/api/frames/frame-e2e-home`,
    headers: apiHeaders,
    body: {
      ops: [{ nodeId: 'root', styles: { backgroundColor: '#123456' } }],
    },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.ok, true);

  const patchedRes = await rawHttpRequest(app.port, {
    path: '/frames/frame-e2e-home.html',
    headers: { Host: framesHost },
  });
  assert.equal(patchedRes.status, 200);
  assert.match(patchedRes.body, /\[data-miyoo-node="root"\]/);
  assert.match(patchedRes.body, /background-color:\s*#123456\s*!important/);

  // 5) 允许 /assets/figma/* 只读访问，严格拦截 /canvas.json、路径穿越与符号链接
  const assetRes = await rawHttpRequest(app.port, {
    path: '/assets/figma/icon_01.svg',
    headers: { Host: framesHost },
  });
  assert.equal(assetRes.status, 200);
  assert.match(String(assetRes.headers['content-security-policy'] ?? ''), /sandbox/);

  await symlink(path.join(outsideDir, 'secret.html'), path.join(descDir, 'frames', 'frame-sym-leak.html'));
  for (const blockedPath of [
    '/canvas.json',
    '/layout.json',
    '/frames/../canvas.json',
    '/frames/%2e%2e/canvas.json',
    '/frames/frame-sym-leak.html',
  ]) {
    const blockedRes = await rawHttpRequest(app.port, {
      path: blockedPath,
      headers: { Host: framesHost },
    });
    assert.ok(
      blockedRes.status === 403 || blockedRes.status === 404,
      `越权路径 ${blockedPath} 必须被严格拦截 403/404，实际 ${blockedRes.status}`,
    );
    assert.doesNotMatch(blockedRes.body, /TOP SECRET|board-welcome/);
  }

  // 6) DELETE /api/frames/:id 删除后再 GET 返回 404
  const delRes = await rawHttpRequest(app.port, {
    method: 'DELETE',
    path: `/${app.slug}/api/frames/frame-e2e-home`,
    headers: apiHeaders,
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted, true);

  const afterDelRes = await rawHttpRequest(app.port, {
    path: '/frames/frame-e2e-home.html',
    headers: { Host: framesHost },
  });
  assert.equal(afterDelRes.status, 404);
});

test('[业务] 本地模式 Figma 导入端到端：Token 保存 → inspect → import → SSE 进度广播 → 写盘零外部冲突告警', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-figma-sse-e2e-'));
  const projectDir = path.join(base, 'figma-proj');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(base, 'miyoo-home');
  await Promise.all([mkdir(descDir, { recursive: true }), mkdir(miyooHome, { recursive: true })]);
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify(buildMinimalCanvas(), null, 2));
  await writeFile(path.join(descDir, 'layout.json'), JSON.stringify({ schema: SCHEMA_VERSION, nodes: {} }, null, 2));

  const mockFetch = async (url, init) => {
    const u = String(url);
    assert.equal(init?.headers?.['X-Figma-Token'], 'figd_testtoken1234567890abcdef');
    if (u.endsWith('/v1/me')) {
      return new Response(JSON.stringify({ id: 'u1', handle: 'Designer', email: 'd@example.com' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.includes('/v1/files/AbCdEf123456?depth=2')) {
      return new Response(JSON.stringify({
        name: 'App 改版设计稿',
        document: {
          id: '0:0',
          type: 'DOCUMENT',
          children: [
            {
              id: '0:1',
              name: '首页改版',
              type: 'CANVAS',
              children: [{ id: '1:2', name: '首页 Hero', type: 'FRAME' }],
            },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/v1/files/AbCdEf123456/nodes')) {
      return new Response(JSON.stringify({
        name: 'App 改版设计稿',
        nodes: {
          '0:1': {
            document: {
              id: '0:1',
              name: '首页改版',
              type: 'CANVAS',
              children: [
                {
                  id: '1:2',
                  name: '首页 Hero',
                  type: 'FRAME',
                  absoluteBoundingBox: { x: 0, y: 0, width: 390, height: 844 },
                  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, visible: true }],
                  children: [
                    {
                      id: '1:3',
                      name: 'Title',
                      type: 'TEXT',
                      characters: '立即体验',
                      absoluteBoundingBox: { x: 24, y: 40, width: 120, height: 32 },
                      style: { fontFamily: 'Inter', fontSize: 20, fontWeight: 600 },
                      fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.1, a: 1 }, visible: true }],
                    },
                  ],
                },
              ],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };

  const app = await start({
    project: projectDir,
    port: 0,
    miyooHome,
    figmaImportOptions: { fetchImpl: mockFetch, sleepImpl: async () => {} },
  });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
    await rm(base, { recursive: true, force: true });
  });

  const hostHeader = `${CANVAS_HOSTNAME}:${app.port}`;
  const sse = connectSseEvents(app.port, `/${app.slug}/api/events`, hostHeader);
  t.after(() => sse.close());
  await sse.ready;

  const pageToken = await fetchPageToken(app.origin, app.slug);
  const apiHeaders = {
    Host: hostHeader,
    Origin: app.origin,
    Referer: `${app.origin}/${app.slug}/`,
    'Sec-Fetch-Site': 'same-origin',
    'X-Miyoo-Page-Token': pageToken,
  };

  // 1) PUT /api/figma/token
  const tokenRes = await rawHttpRequest(app.port, {
    method: 'PUT',
    path: `/${app.slug}/api/figma/token`,
    headers: apiHeaders,
    body: { token: 'figd_testtoken1234567890abcdef' },
  });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.json.configured, true);

  // 2) POST /api/figma/inspect
  const inspectRes = await rawHttpRequest(app.port, {
    method: 'POST',
    path: `/${app.slug}/api/figma/inspect`,
    headers: apiHeaders,
    body: { url: 'https://www.figma.com/design/AbCdEf123456/Demo' },
  });
  assert.equal(inspectRes.status, 200);
  assert.equal(inspectRes.json.fileKey, 'AbCdEf123456');
  assert.equal(inspectRes.json.pages.length, 1);

  // 3) POST /api/figma/import -> 轮询 GET /api/figma/import/:jobId 至完成
  const startRes = await rawHttpRequest(app.port, {
    method: 'POST',
    path: `/${app.slug}/api/figma/import`,
    headers: apiHeaders,
    body: { fileKey: 'AbCdEf123456', scope: 'pages', pageIds: ['0:1'] },
  });
  assert.equal(startRes.status, 202);
  const { jobId } = startRes.json;
  assert.ok(jobId);

  let job = null;
  for (let i = 0; i < 40; i++) {
    const pollRes = await rawHttpRequest(app.port, {
      method: 'GET',
      path: `/${app.slug}/api/figma/import/${jobId}`,
      headers: apiHeaders,
    });
    assert.equal(pollRes.status, 200);
    job = pollRes.json.job;
    if (job.status === 'completed' || job.status === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(job?.status, 'completed', `导入应成功，实际：${JSON.stringify(job)}`);
  assert.equal(job.createdBoardIds.length, 1);

  // 等待 SSE 队列刷出并确认无外部冲突告警
  await new Promise(resolve => setTimeout(resolve, 80));
  const progressEvents = sse.received.filter(ev => ev.event === 'figma-import-progress');
  assert.ok(progressEvents.length > 0, 'SSE 必须广播 figma-import-progress 事件');
  const finalProgress = progressEvents.at(-1)?.data;
  assert.equal(finalProgress?.jobId, jobId);
  assert.equal(finalProgress?.status, 'completed');
  assert.deepEqual(finalProgress?.createdBoardIds, job.createdBoardIds);

  const externalAlerts = sse.received.filter(
    ev => ev.event === 'layout-external-change' && ev.data && ev.data.status === 'detected',
  );
  assert.equal(externalAlerts.length, 0, 'Figma 导入写盘不得触发外部布局冲突告警');

  const updatedCanvas = JSON.parse(await readFile(path.join(descDir, 'canvas.json'), 'utf8'));
  const importedBoard = updatedCanvas.scenes.find(s => s.id === job.createdBoardIds[0]);
  assert.equal(importedBoard?.source?.kind, 'frame');

  // 导入产物可直接经 miyoo-frames 代理打开
  const framesHost = `${BUILTIN_FRAMES_SERVICE_ID}.${app.slug}.${CANVAS_HOSTNAME}:${app.port}`;
  const htmlRes = await rawHttpRequest(app.port, {
    path: `/${importedBoard.source.path}`,
    headers: { Host: framesHost },
  });
  assert.equal(htmlRes.status, 200);
  assert.ok(htmlRes.body.includes('立即体验'));
});

test('[鉴权] 公网评审模式（public-review）：禁止写接口 403，且经 p--miyoo-frames--<slug> 只读拉取 Frame 返回 200 + 禁脚本 CSP', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-frames-public-e2e-'));
  const projectDir = path.join(base, 'pub-demo');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(base, 'miyoo-home');
  await Promise.all([mkdir(descDir, { recursive: true }), mkdir(miyooHome, { recursive: true })]);
  await createBlankFrameHtml(descDir, { frameId: 'frame-pub-1', title: '公网只读帧' });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'scene-pub', title: '公网评审', nav: true }],
    scenes: [
      {
        id: 'board-pub-frame',
        title: '公网帧',
        parent: 'scene-pub',
        device: { w: 390, h: 844 },
        source: { kind: 'frame', frameId: 'frame-pub-1', path: 'frames/frame-pub-1.html', origin: 'manual' },
      },
    ],
  }, null, 2));

  const app = await start({
    project: projectDir,
    slug: 'demo',
    port: 0,
    miyooHome,
    serverMode: 'public-review',
    publicProtocol: 'https',
    baseDomain: 'canvas.example.com',
    cloudConfig: {
      sessionSecret: 'super-secret-session-key-123456',
      projects: {
        demo: {
          projectDir,
          viewToken: 'view-tok-abcdef123456',
          reviewToken: 'review-tok-abcdef123456',
          upstreams: {},
        },
      },
    },
  });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
    await rm(base, { recursive: true, force: true });
  });

  // 1) 登录获取公网访客 Cookie
  const loginRes = await rawHttpRequest(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: {
      Host: 'canvas.example.com',
      Origin: 'https://canvas.example.com',
      'Sec-Fetch-Site': 'same-origin',
    },
    body: { token: 'view-tok-abcdef123456' },
  });
  assert.equal(loginRes.status, 200);
  const cookies = (loginRes.headers['set-cookie'] ?? []).map(c => c.split(';')[0]).join('; ');
  assert.ok(cookies.length > 0);

  const authHeaders = {
    Host: 'canvas.example.com',
    Origin: 'https://canvas.example.com',
    'Sec-Fetch-Site': 'same-origin',
    Cookie: cookies,
  };

  // 2) 主站首页 CSP frame-src 自动包含公网单层子域 p--miyoo-frames--demo.canvas.example.com
  const flatLabel = flatServiceSubdomainLabel(BUILTIN_FRAMES_SERVICE_ID, 'demo');
  assert.equal(flatLabel, 'p--miyoo-frames--demo');
  const flatHost = `${flatLabel}.canvas.example.com`;
  const indexRes = await rawHttpRequest(app.port, { path: '/demo/', headers: authHeaders });
  assert.equal(indexRes.status, 200);
  assert.match(
    String(indexRes.headers['content-security-policy'] ?? ''),
    new RegExp(`https://${flatHost.replaceAll('.', '\\.')}:443`),
  );

  // 3) 所有 /api/frames 与 /api/figma/* 写/读接口一律严格返回 403
  for (const [method, reqPath, body] of [
    ['POST', '/demo/api/frames', { title: 'x' }],
    ['PATCH', '/demo/api/frames/frame-pub-1', { ops: [] }],
    ['DELETE', '/demo/api/frames/frame-pub-1', null],
    ['GET', '/demo/api/figma/token', null],
    ['PUT', '/demo/api/figma/token', { token: 'figd_1234567890abcdef' }],
    ['DELETE', '/demo/api/figma/token', null],
    ['POST', '/demo/api/figma/inspect', { url: 'https://www.figma.com/design/AbCdEf123456/Demo' }],
    ['POST', '/demo/api/figma/import', { fileKey: 'AbCdEf123456', scope: 'pages', pageIds: ['0:1'] }],
    ['GET', '/demo/api/figma/import/figjob-1', null],
  ]) {
    const res = await rawHttpRequest(app.port, { method, path: reqPath, headers: authHeaders, body });
    assert.equal(res.status, 403, `公网模式 ${method} ${reqPath} 必须返回 403，实际 ${res.status}`);
  }

  // 4) 经公网单层代理子域只读拉取 Frame HTML 返回 200 + 注入 bridge.js + 严格禁脚本 CSP
  const frameRes = await rawHttpRequest(app.port, {
    path: '/frames/frame-pub-1.html',
    headers: { Host: flatHost, Cookie: cookies },
  });
  assert.equal(frameRes.status, 200);
  const csp = String(frameRes.headers['content-security-policy'] ?? '');
  assert.match(csp, /default-src 'none'/);
  const nonceMatch = /script-src 'self' 'nonce-([A-Za-z0-9+/=_-]{8,128})'/.exec(csp);
  assert.ok(nonceMatch);
  assert.ok(frameRes.body.includes('/__miyoo/bridge.js'));
  assert.ok(frameRes.body.includes(`nonce="${nonceMatch[1]}"`));

  // 公网代理访问 /canvas.json 严格 403
  const leakRes = await rawHttpRequest(app.port, {
    path: '/canvas.json',
    headers: { Host: flatHost, Cookie: cookies },
  });
  assert.equal(leakRes.status, 403);
});

test('[安全] public-redaction 对 figd_ Figma PAT 与 X-Figma-Token 头完整脱敏', () => {
  const tokenA = 'figd_AbCdEf0123456789_-XYZ';
  const tokenB = 'figd_1234567890abcdef-';
  assert.equal(
    redactHeadersAndSecrets(`Failed calling Figma with ${tokenA} and ${tokenB}`),
    'Failed calling Figma with [REDACTED] and [REDACTED]',
  );
  assert.equal(
    redactHeadersAndSecrets(new Error(`X-Figma-Token: ${tokenA}`)),
    'X-Figma-Token: [REDACTED]',
  );
  assert.deepEqual(
    redactHeadersAndSecrets({
      'X-Figma-Token': tokenA,
      detail: { msg: `token=${tokenA}` },
    }),
    {
      'X-Figma-Token': '[REDACTED]',
      detail: { msg: 'token=[REDACTED]' },
    },
  );
});

function makeFakeElement({ tagName = 'DIV', id = '', attrs = {}, text = '', parent = null } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  if (id) attrMap.set('id', id);
  const styleValues = new Map();
  let textVal = text;
  const el = {
    nodeType: 1,
    isConnected: true,
    tagName,
    localName: tagName.toLowerCase(),
    id,
    className: '',
    classList: [],
    parentElement: parent,
    children: [],
    childNodes: [],
    get textContent() { return textVal; },
    set textContent(v) { textVal = String(v ?? ''); },
    get innerText() { return textVal; },
    getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : null),
    hasAttribute: name => attrMap.has(name),
    matches: sel => {
      const m = /^\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
      if (m) return attrMap.get(m[1]) === m[2];
      if (sel.startsWith('#')) return id === sel.slice(1);
      return false;
    },
    style: {
      getPropertyValue: prop => styleValues.get(prop) ?? '',
      setProperty: (prop, val) => { styleValues.set(prop, String(val)); },
      removeProperty: prop => { styleValues.delete(prop); },
    },
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 120, height: 32, left: 10, top: 20, right: 130, bottom: 52 }),
    getClientRects: () => [{ x: 10, y: 20, width: 120, height: 32 }],
  };
  if (textVal) el.childNodes.push({ nodeType: 3, textContent: textVal, nodeValue: textVal });
  if (parent) {
    parent.children.push(el);
    parent.childNodes.push(el);
  }
  return el;
}

test('[桥接] anchor-fingerprint / selection-describe / styles-inline-patch：最高优先级 data-miyoo-node 与安全叶子文案编辑', () => {
  const root = makeFakeElement({ tagName: 'DIV', id: 'frame-root', attrs: { 'data-miyoo-node': 'root' } });
  const card = makeFakeElement({ tagName: 'DIV', id: 'card-1', attrs: { 'data-miyoo-node': 'n-card' }, parent: root });
  const cta = makeFakeElement({ tagName: 'SPAN', id: 'buy-btn', attrs: { 'data-miyoo-node': 'n-12_34', 'data-testid': 'buy-cta' }, text: '立即购买', parent: card });
  const bad = makeFakeElement({ tagName: 'SPAN', id: 'fallback-id', attrs: { 'data-miyoo-node': 'bad"][x' }, text: '非法属性', parent: card });
  const all = [root, card, cta, bad];
  const document = {
    body: root,
    documentElement: root,
    getElementById: id => all.find(el => el.id === id) ?? null,
    querySelector: sel => all.find(el => el.matches(sel)) ?? null,
    querySelectorAll: sel => all.filter(el => el.matches(sel)),
  };
  const window = { document, innerWidth: 1440, innerHeight: 900, scrollX: 0, scrollY: 0 };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  globalThis.document = document;
  globalThis.window = window;
  globalThis.getComputedStyle = el => ({
    visibility: 'visible',
    getPropertyValue: prop => el.style?.getPropertyValue?.(prop) ?? '',
  });
  try {

    // 1) buildSafeSelector 最高优先级命中合法 data-miyoo-node（优先于 #id 与 data-testid）
    assert.equal(buildSafeSelector(cta), '[data-miyoo-node="n-12_34"]');
    assert.equal(buildSafeSelector(bad), '#fallback-id');

    // 2) describeElement 上报 miyooNodeId / isLeafText / textContent
    const ctaDesc = describeElement(cta, { includeTokens: false, selectorOf: el => buildSafeSelector(el) || '' });
    assert.equal(ctaDesc.selector, '[data-miyoo-node="n-12_34"]');
    assert.equal(ctaDesc.miyooNodeId, 'n-12_34');
    assert.equal(ctaDesc.isLeafText, true);
    assert.equal(ctaDesc.textContent, '立即购买');

    const cardDesc = describeElement(card, { includeTokens: false, selectorOf: el => buildSafeSelector(el) || '' });
    assert.equal(cardDesc.miyooNodeId, 'n-card');
    assert.equal(cardDesc.isLeafText, false);

    // 3) APPLY_STYLES 安全修改叶子 textContent（纯文本，绝不解析 HTML）并支持还原
    const originals = new WeakMap();
    const modified = new Set();
    const styleEntries = new Map();
    const patchCtx = {
      originals,
      modified,
      styleEntries,
      cleanURL: () => '/frames/frame-1.html',
      find: sel => document.querySelector(sel),
      describe: (el, sel) => describeElement(el, { selector: sel, includeTokens: false, selectorOf: node => buildSafeSelector(node) || '' }),
      renderOverlay: () => {},
    };

    const res = applyInlineStylePatch(patchCtx, {
      payload: { selector: '[data-miyoo-node="n-12_34"]', patch: { textContent: '<b>马上抢购</b>' } },
    });
    assert.equal(cta.textContent, '<b>马上抢购</b>');
    assert.equal(cta.children.length, 0, '严禁使用 innerHTML 注入子元素');
    assert.equal(res.element.textContent, '<b>马上抢购</b>');
    assert.ok(res.changes.some(c => c.prop === 'textContent' && c.before === '立即购买' && c.after === '<b>马上抢购</b>'));

    // 拒绝修改含子元素的非叶子容器
    assert.throws(
      () => applyInlineStylePatch(patchCtx, {
        payload: { selector: '[data-miyoo-node="n-card"]', patch: { textContent: '覆盖容器' } },
      }),
      /仅支持编辑纯文本叶子节点/,
    );

    // 传入 null 还原原始文案
    applyInlineStylePatch(patchCtx, {
      payload: { selector: '[data-miyoo-node="n-12_34"]', patch: { textContent: null } },
    });
    assert.equal(cta.textContent, '立即购买');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGetComputedStyle;
  }
});

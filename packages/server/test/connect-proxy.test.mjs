import assert from 'node:assert/strict';
import http from 'node:http';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { profileDirFor, projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { parseLoopbackHttpUrl } from '../src/domains/proxy-snapshot/connect-proxy.mjs';

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function startUpstreamApp(t, html = '<!doctype html><html><head></head><body><button id="pay-btn">支付</button></body></html>') {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => srv.close(() => resolve())));
  const { port } = srv.address();
  return { port, origin: `http://127.0.0.1:${port}` };
}

import { fetchPageToken } from './helpers/fetch-page-token.mjs';

async function rawRequest(baseUrl, reqPath, { method = 'POST', headers = {}, body, hostHeader } = {}) {
  const target = new URL(reqPath, baseUrl);
  const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  return await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers: {
        Host: hostHeader ?? target.host,
        ...(payload !== null && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        try { jsonBody = JSON.parse(text); } catch { /* 非 JSON 响应。 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json: jsonBody });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('[代理] parseLoopbackHttpUrl 严格只放行带端口无账密的 http 回环地址', () => {
  for (const valid of [
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5173/checkout?a=1#h',
    'http://localhost:3000/app',
    'http://[::1]:8080/home',
    'http://127.0.0.1:80/root',
  ]) {
    assert.ok(parseLoopbackHttpUrl(valid), `应允许合法回环地址: ${valid}`);
  }

  for (const rejected of [
    '',
    null,
    undefined,
    'http://127.0.0.1',
    'http://localhost/path',
    'http://[::1]/path',
    'http://127.0.0.1:0/path',
    'http://127.0.0.1:65536/path',
    'http://127.0.0.1:05173/path',
    'https://127.0.0.1:5173/path',
    'http://0.0.0.0:5173/path',
    'http://192.168.1.10:5173/path',
    'http://10.0.0.5:5173/path',
    'http://8.8.8.8:5173/path',
    'http://example.com:5173/path',
    'http://127.0.0.1.evil.com:5173/path',
    'http://0177.0.0.1:5173/path',
    'http://[::ffff:127.0.0.1]:5173/path',
    'http://user:pass@127.0.0.1:5173/path',
    'http://127.0.0.1@evil.com:5173/path',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://127.0.0.1:5173/path\n',
  ]) {
    assert.equal(parseLoopbackHttpUrl(rejected), null, `必须拒绝非法地址: ${String(rejected)}`);
  }
});

test('[持久化] connect-proxy 鉴权、安全边界、未点击前不静默修改、点击后原子写入并立即代理生效', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-connect-sec-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const miyooHomeDir = path.join(root, 'home');
  const projectDir = path.join(root, 'proj');
  const upstream = await startUpstreamApp(t);
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });

  const projectId = projectIdFor(projectDir);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  await mkdir(profileDir, { recursive: true });
  const profileFile = path.join(profileDir, 'profile.json');
  const canvasFile = path.join(projectDir, 'canvas', 'canvas.json');

  const initialProfile = {
    schema: 'miyoo/0',
    id: projectId,
    slug: 'shop-app',
    name: '商城测试',
    codeRoot: './src',
    devices: { 'my-mini': { w: 320, h: 568 } },
    services: [{ id: 'existing-api', origin: 'http://127.0.0.1:5999' }],
  };
  await writeFile(profileFile, JSON.stringify(initialProfile, null, 2));

  const initialCanvas = {
    schema: 'miyoo/0',
    title: '直连测试画布',
    scenes: [
      {
        id: 'local-checkout',
        title: '本机直连结账',
        source: { kind: 'url', url: `${upstream.origin}/checkout?step=2#pay`, 'x-note': 'keep-me' },
      },
      {
        id: 'ext-page',
        title: '外部网页',
        source: { kind: 'url', url: 'https://example.invalid/pricing' },
      },
    ],
  };
  await writeFile(canvasFile, JSON.stringify(initialCanvas, null, 2));

  const app = await start({ project: projectDir, profile: profileDir, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
  });

  // 1) 未点击接入前，不得静默修改 profile.json，且 /api/canvas 中该画板无 bridgeOrigin。
  assert.deepEqual(await readJson(profileFile), initialProfile);
  const beforeCanvasRes = await fetch(`${app.origin}/${app.slug}/api/canvas`);
  assert.equal(beforeCanvasRes.status, 200);
  const beforeCanvas = await beforeCanvasRes.json();
  const nonBuiltinServices = beforeCanvas.runtime.services.filter(svc => svc.id !== 'miyoo-frames');
  assert.equal(nonBuiltinServices.length, 1);
  assert.equal(beforeCanvas.runtime.services.some(svc => svc.id === 'miyoo-frames'), true);

  const pageToken = await fetchPageToken(app.origin, app.slug);
  const endpoint = `/${app.slug}/api/boards/local-checkout/connect-proxy`;
  const validHeaders = {
    Origin: app.origin,
    Referer: `${app.origin}/${app.slug}/`,
    'Sec-Fetch-Site': 'same-origin',
    'X-Miyoo-Page-Token': pageToken,
  };

  // 2) 安全拦截检查。
  assert.equal((await rawRequest(app.origin, endpoint, { method: 'GET', headers: validHeaders })).status, 405);

  const proxyHost = `existing-api.${app.slug}.${CANVAS_HOSTNAME}:${app.port}`;
  assert.equal((await rawRequest(app.origin, '/api/boards/local-checkout/connect-proxy', {
    hostHeader: proxyHost,
    headers: validHeaders,
    body: { origin: upstream.origin },
  })).status, 421);
  assert.equal((await rawRequest(app.origin, endpoint, {
    hostHeader: proxyHost,
    headers: validHeaders,
    body: { origin: upstream.origin },
  })).status, 421);

  const badOrigin = await rawRequest(app.origin, endpoint, {
    headers: { ...validHeaders, Origin: 'http://evil.example' },
    body: { origin: upstream.origin },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.code, 'ORIGIN_FORBIDDEN');

  const crossSite = await rawRequest(app.origin, endpoint, {
    headers: { ...validHeaders, 'Sec-Fetch-Site': 'cross-site' },
    body: { origin: upstream.origin },
  });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.json.code, 'CROSS_SITE_FORBIDDEN');

  const badReferer = await rawRequest(app.origin, endpoint, {
    headers: { ...validHeaders, Referer: 'http://evil.example/attack' },
    body: { origin: upstream.origin },
  });
  assert.equal(badReferer.status, 403);
  assert.equal(badReferer.json.code, 'ORIGIN_FORBIDDEN');

  for (const agentHeader of [{ 'X-Miyoo-Agent': 'bot' }, { 'X-Miyoo-Mcp': 'bot' }, { 'X-Miyoo-Agent-Token': 'secret' }]) {
    const res = await rawRequest(app.origin, endpoint, {
      headers: { ...validHeaders, ...agentHeader },
      body: { origin: upstream.origin },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'AGENT_HEADER_FORBIDDEN');
  }

  const missingTokenHeaders = { ...validHeaders };
  delete missingTokenHeaders['X-Miyoo-Page-Token'];
  assert.equal((await rawRequest(app.origin, endpoint, {
    headers: missingTokenHeaders,
    body: { origin: upstream.origin },
  })).json.code, 'PAGE_TOKEN_REQUIRED');

  assert.equal((await rawRequest(app.origin, endpoint, {
    headers: { ...validHeaders, 'X-Miyoo-Page-Token': 'f'.repeat(64) },
    body: { origin: upstream.origin },
  })).json.code, 'PAGE_TOKEN_INVALID');

  assert.equal((await rawRequest(app.origin, endpoint, {
    headers: { ...validHeaders, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ origin: upstream.origin }),
  })).status, 415);

  const extraFieldRes = await rawRequest(app.origin, endpoint, {
    headers: validHeaders,
    body: { origin: upstream.origin, serviceId: 'hack', profileDir: '/tmp' },
  });
  assert.equal(extraFieldRes.status, 422);
  assert.equal(extraFieldRes.json.code, 'FORBIDDEN_FIELDS');

  for (const badTarget of [
    'http://0.0.0.0:5173',
    'http://192.168.1.20:5173',
    'http://example.com:5173',
    'https://127.0.0.1:5173',
    'http://127.0.0.1',
    'http://user:pass@127.0.0.1:5173',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
  ]) {
    const res = await rawRequest(app.origin, endpoint, {
      headers: validHeaders,
      body: { origin: badTarget },
    });
    assert.equal(res.status, 422, badTarget);
    assert.equal(res.json.code, 'INVALID_LOOPBACK_ORIGIN');
  }

  assert.equal((await rawRequest(app.origin, `/${app.slug}/api/boards/missing-board/connect-proxy`, {
    headers: validHeaders,
    body: { origin: upstream.origin },
  })).status, 404);

  assert.equal((await rawRequest(app.origin, `/${app.slug}/api/boards/ext-page/connect-proxy`, {
    headers: validHeaders,
    body: { origin: upstream.origin },
  })).json.code, 'BOARD_NOT_LOOPBACK');

  assert.equal((await rawRequest(app.origin, endpoint, {
    headers: validHeaders,
    body: { origin: 'http://127.0.0.1:5999' },
  })).json.code, 'ORIGIN_MISMATCH');

  // 确认以上所有拦截请求都未改写 profile.json 或 canvas.json（允许服务加载时自动补齐 projectUuid）。
  assert.deepEqual(await readJson(profileFile), initialProfile);
  const actualCanvas = await readJson(canvasFile);
  delete actualCanvas.projectUuid;
  assert.deepEqual(actualCanvas, initialCanvas);

  // 3) 合法请求确认接入：原子写 profile.json + canvas.json + 立即路由生效并注入 bridge.js。
  const ok = await rawRequest(app.origin, endpoint, {
    headers: validHeaders,
    body: { origin: upstream.origin },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.reusedService, false);
  assert.equal(ok.json.service.id, `local-${upstream.port}`);
  assert.equal(ok.json.service.origin, upstream.origin);
  assert.ok(ok.json.service.proxyOrigin?.startsWith(`http://local-${upstream.port}.${app.slug}.${CANVAS_HOSTNAME}:`));
  assert.deepEqual(ok.json.board.source, {
    kind: 'url',
    service: `local-${upstream.port}`,
    path: '/checkout?step=2#pay',
    'x-note': 'keep-me',
  });

  const savedProfile = await readJson(profileFile);
  assert.equal(savedProfile.name, '商城测试');
  assert.equal(savedProfile.codeRoot, './src');
  assert.deepEqual(savedProfile.devices, { 'my-mini': { w: 320, h: 568 } });
  assert.equal(savedProfile.services.length, 2);
  assert.deepEqual(savedProfile.services[1], { id: `local-${upstream.port}`, origin: upstream.origin });

  const savedCanvas = await readJson(canvasFile);
  assert.deepEqual(savedCanvas.scenes[0].source, {
    kind: 'url',
    service: `local-${upstream.port}`,
    path: '/checkout?step=2#pay',
    'x-note': 'keep-me',
  });

  // 立即通过代理子域访问上游页面，验证路由即刻生效且注入画布桥脚本。
  const proxiedRes = await fetch(`${ok.json.service.proxyOrigin}/checkout?step=2`);
  assert.equal(proxiedRes.status, 200);
  const proxiedHtml = await proxiedRes.text();
  assert.match(proxiedHtml, /\/__miyoo\/bridge\.js/);

  // 已接入的画板再次调用返回 409 BOARD_ALREADY_PROXIED。
  const repeat = await rawRequest(app.origin, endpoint, {
    headers: validHeaders,
    body: { origin: upstream.origin },
  });
  assert.equal(repeat.status, 409);
  assert.equal(repeat.json.code, 'BOARD_ALREADY_PROXIED');
});

test('[隔离] connect-proxy 复用同 origin 已有服务 ID、在无 profile.json 时安全创建并隔离多项目', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-connect-multi-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const miyooHomeDir = path.join(root, 'home');
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  const upstreamA = await startUpstreamApp(t, '<html><body>App A</body></html>');
  const upstreamB = await startUpstreamApp(t, '<html><body>App B</body></html>');

  await mkdir(path.join(projA, 'canvas'), { recursive: true });
  await mkdir(path.join(projB, 'canvas'), { recursive: true });

  // 项目 A 预先没有 profile.json。
  await writeFile(path.join(projA, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: '项目 A',
    scenes: [
      { id: 'board-a', title: 'A 直连', source: { kind: 'url', url: `http://localhost:${upstreamA.port}/dash` } },
    ],
  }, null, 2));

  // 项目 B 已有 profile.json 且登记了同 origin 但设置 proxy: false。
  const profDirB = profileDirFor(projectIdFor(projB), miyooHomeDir);
  await mkdir(profDirB, { recursive: true });
  await writeFile(path.join(profDirB, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectIdFor(projB),
    slug: 'proj-b',
    services: [{ id: 'custom-b', origin: upstreamB.origin, proxy: false }],
  }, null, 2));
  await writeFile(path.join(projB, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: '项目 B',
    scenes: [
      { id: 'board-b1', title: 'B1', source: { kind: 'url', url: `${upstreamB.origin}/home` } },
      { id: 'board-b2', title: 'B2', source: { kind: 'url', url: `${upstreamB.origin}/settings` } },
    ],
  }, null, 2));

  const app = await start({ project: projA, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
  });

  // 注册第二个项目 projB。
  const regRes = await rawRequest(app.origin, '/api/projects/register', {
    headers: { 'X-Miyoo-Control-Token': app.controlToken },
    body: { projectDir: projB, profileDir: profDirB, slug: 'proj-b' },
  });
  assert.equal(regRes.status, 200);

  const tokenA = await fetchPageToken(app.origin, app.slug);
  const resA = await rawRequest(app.origin, `/${app.slug}/api/boards/board-a/connect-proxy`, {
    headers: {
      Origin: app.origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': tokenA,
    },
    body: { origin: `http://localhost:${upstreamA.port}` },
  });
  assert.equal(resA.status, 200, JSON.stringify(resA.json));
  assert.equal(resA.json.reusedService, false);
  assert.equal(resA.json.service.id, `local-${upstreamA.port}`);
  assert.equal((await readJson(path.join(projA, 'canvas', 'canvas.json'))).scenes[0].source.service, `local-${upstreamA.port}`);
  const createdProfA = await readJson(path.join(profileDirFor(projectIdFor(projA), miyooHomeDir), 'profile.json'));
  assert.equal(createdProfA.id, projectIdFor(projA));
  assert.equal(createdProfA.services[0].origin, `http://localhost:${upstreamA.port}`);

  // 项目 B 已有 profile.json 且登记了同 origin 但设置 proxy: false：S2 应返回 409 且不得静默删除 proxy: false。
  const tokenB = await fetchPageToken(app.origin, 'proj-b');
  const headersB = {
    Origin: app.origin,
    'Sec-Fetch-Site': 'same-origin',
    'X-Miyoo-Page-Token': tokenB,
  };
  const resB1 = await rawRequest(app.origin, '/proj-b/api/boards/board-b1/connect-proxy', {
    headers: headersB,
    body: { origin: upstreamB.origin },
  });
  assert.equal(resB1.status, 409, JSON.stringify(resB1.json));
  assert.equal(resB1.json.code, 'SERVICE_PROXY_DISABLED');
  assert.match(resB1.json.message, /proxy: false/);
  assert.equal((await readJson(path.join(profDirB, 'profile.json'))).services[0].proxy, false);

  // 项目 A 连接第二个同 origin 画板：复用已有 local-<port> 服务且不重复登记。
  const resA2 = await rawRequest(app.origin, `/${app.slug}/api/boards/board-a/connect-proxy`, {
    headers: {
      Origin: app.origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': tokenA,
    },
    body: { origin: `http://localhost:${upstreamA.port}` },
  });
  assert.equal(resA2.status, 409, '已接入代理的画板再次接入应返回 BOARD_ALREADY_PROXIED');
  assert.equal(resA2.json.code, 'BOARD_ALREADY_PROXIED');

  const aProxyRes = await fetch(`${resA.json.service.proxyOrigin}/app`);
  assert.equal(aProxyRes.status, 200);
  assert.match(await aProxyRes.text(), /App A/);
});

test('[代理] S3 与 N2：canvas 预检失败时不写入 profile.json，且仓库内不存在的子目录不会先被 mkdir 创建', async t => {
  const upstream = await startUpstreamApp(t);
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-connect-s3-n2-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const miyooHomeDir = path.join(root, 'miyoo-home');
  const project = path.join(root, 'project');
  await mkdir(path.join(project, 'canvas'), { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });

  // 构造一个存在校验错误的 canvas.json（links 引用了不存在的目标画板），确保模拟改写后 validate 报 /canvas.json 错误。
  await writeFile(path.join(project, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'S3 预检失败项目',
    scenes: [
      { id: 'board-1', title: 'B1', source: { kind: 'url', url: `${upstream.origin}/home` } },
    ],
    links: [
      { id: 'bad-link', from: 'board-1', to: 'missing-board' },
    ],
  }, null, 2));

  const app = await start({ project, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
  });

  const token = await fetchPageToken(app.origin, app.slug);
  const resS3 = await rawRequest(app.origin, `/${app.slug}/api/boards/board-1/connect-proxy`, {
    headers: {
      Origin: app.origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': token,
    },
    body: { origin: upstream.origin },
  });
  assert.equal(resS3.status, 422, JSON.stringify(resS3.json));
  assert.equal(resS3.json.code, 'CANVAS_INVALID');

  const expectedProfileFile = path.join(profileDirFor(projectIdFor(await realpath(project)), miyooHomeDir), 'profile.json');
  await assert.rejects(() => access(expectedProfileFile), { code: 'ENOENT' }, 'S3 预检失败后不得创建或遗留 profile.json');

  // N2：profileDir 指向仓库内尚未存在的嵌套子目录时，必须先 realpath 拒绝且不能创建目录。
  const { handleConnectProxyRequest } = await import('../src/domains/proxy-snapshot/connect-proxy.mjs');
  const nestedInRepo = path.join(project, 'uncreated-profile-dir', 'nested');
  const n2Res = await handleConnectProxyRequest({
    method: 'POST',
    headers: {
      origin: app.origin,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-page-token': token,
      'content-type': 'application/json',
    },
    async *iterator() {
      yield Buffer.from(JSON.stringify({ origin: upstream.origin }));
    },
  }, {
    subpath: '/api/boards/board-1/connect-proxy',
    origin: app.origin,
    meta: { projectDir: project, slug: app.slug },
    profileDir: nestedInRepo,
    miyooHomeDir,
    verifyPageToken: () => true,
  });
  assert.equal(n2Res.status, 403);
  assert.equal(n2Res.body.code, 'PROFILE_IN_REPO');
  await assert.rejects(() => access(path.join(project, 'uncreated-profile-dir')), { code: 'ENOENT' }, 'N2 拒绝前不得在仓库内创建空目录');
});

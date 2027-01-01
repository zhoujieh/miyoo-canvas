import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CANVAS_HOSTNAME,
  canvasOriginFor,
  ensureProjectServer,
  fetchServerStatus,
  isCanvasServerPid,
  LEGACY_CANVAS_HOSTNAME,
  pidAlive,
  readServerLock,
  stopRunningServer,
  verifyLockHolder,
} from '../src/domains/kernel/control.mjs';
import { lockFilePath } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { RUNTIME_VERSION } from '../src/domains/kernel/version.mjs';

const fixture = new URL('./fixtures/schema-v0/', import.meta.url);
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const serverScript = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const canvasDist = fileURLToPath(new URL('../../canvas/dist/', import.meta.url));
const protocolKey = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function rawRequest(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers,
    }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function makeLegacyOnlyServerSource({ port, reportedPort = port, token = null, projectDir = null }) {
  return [
    "import http from 'node:http';",
    `const expectedHost = ${JSON.stringify(LEGACY_CANVAS_HOSTNAME + ':' + port)};`,
    `const expectedToken = ${JSON.stringify(token)};`,
    'const srv = http.createServer((req, res) => {',
    "  if (req.headers.host !== expectedHost) {",
    "    res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });",
    "    return res.end('Host 不匹配');",
    '  }',
    "  if (req.url === '/api/status' && req.method === 'GET') {",
    "    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });",
    `    return res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(RUNTIME_VERSION)}, pid: process.pid, port: ${reportedPort}, projectDir: ${JSON.stringify(projectDir)}, profileDir: null }));`,
    '  }',
    "  if (req.url === '/api/shutdown' && req.method === 'POST') {",
    "    if (expectedToken && req.headers['x-miyoo-control-token'] !== expectedToken) {",
    '      res.writeHead(403);',
    "      return res.end('forbidden');",
    '    }',
    "    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });",
    "    res.once('finish', () => srv.close(() => process.exit(0)));",
    '    return res.end(JSON.stringify({ ok: true, pid: process.pid }));',
    '  }',
    '  res.writeHead(404);',
    "  res.end('not found');",
    '});',
    "process.once('SIGTERM', () => srv.close(() => process.exit(0)));",
    `srv.listen(${port}, '127.0.0.1', () => process.stdout.write('READY\\n'));`,
  ].join('\n');
}

async function spawnReadyChild(cmd, args, children) {
  const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(proc);
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`子进程启动超时: ${stderr}`)), 5000);
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`子进程提前退出(${code}): ${stderr}`));
    });
    proc.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (buf.includes('READY\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return proc;
}

test('[持久化] 服务端严格校验 miyoo.localhost 整串，拒绝旧域名与所有伪造 Host 且不做重定向', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'miyoo-host-strict-'));
  const miyooHome = path.join(base, 'home');
  const project = path.join(base, 'project');
  const profileDir = path.join(base, 'profile');
  await Promise.all([cp(fixture, project, { recursive: true }), mkdir(profileDir, { recursive: true })]);

  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head></head><body>UPSTREAM_OK</body></html>');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamOrigin = 'http://127.0.0.1:' + upstream.address().port;

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'demo',
    slug: 'demo',
    services: [{ id: 'shop-web', origin: upstreamOrigin }],
  }));

  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  let app = null;
  t.after(async () => {
    app?.server.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([
      app?.close().catch(() => {}),
      new Promise(resolve => upstream.close(resolve)),
    ]);
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(base, { recursive: true, force: true });
  });

  app = await start({ project, profile: profileDir, port: 0 });
  const port = app.port;
  const validHost = `${CANVAS_HOSTNAME}:${port}`;
  const validProxyHost = `shop-web.demo.${CANVAS_HOSTNAME}:${port}`;
  assert.equal(app.origin, canvasOriginFor(port));

  // 注册一个 P23b 预览二级子域，验证新域名后缀下的预览路由。
  const regRes = await rawRequest(port, '/' + app.slug + '/api/previews', {
    method: 'POST',
    headers: { Host: validHost, 'X-Miyoo-Control-Token': app.controlToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ previewId: 'wt-a', serviceId: 'shop-web', origin: upstreamOrigin }),
  });
  assert.equal(regRes.status, 200);
  const previewJson = JSON.parse(regRes.body);
  assert.equal(previewJson.preview.proxyOrigin, `http://wt-a.${validProxyHost}`);

  // 合法画布主机、主代理主机、二级子域预览主机均放行。
  assert.equal((await rawRequest(port, '/api/status', { headers: { Host: validHost } })).status, 200);
  assert.equal((await rawRequest(port, '/', { headers: { Host: validProxyHost } })).status, 200);
  assert.equal((await rawRequest(port, '/', { headers: { Host: `wt-a.${validProxyHost}` } })).status, 200);

  // 同域名下旧 `--` 代理地址 GET/HEAD 302 跳转到新三级/四级地址。
  const legacyMain = await rawRequest(port, '/items?tab=hot', { headers: { Host: `shop-web--demo.${CANVAS_HOSTNAME}:${port}` } });
  assert.equal(legacyMain.status, 302);
  assert.equal(legacyMain.headers.location, `http://${validProxyHost}/items?tab=hot`);
  const legacyPrev = await rawRequest(port, '/preview?v=2', {
    method: 'HEAD',
    headers: { Host: `wt-a.shop-web--demo.${CANVAS_HOSTNAME}:${port}` },
  });
  assert.equal(legacyPrev.status, 302);
  assert.equal(legacyPrev.headers.location, `http://wt-a.${validProxyHost}/preview?v=2`);

  // 旧主机名（画布/代理/子域）及各类伪造主机名必须全部返回 421，绝不重定向。
  const rejectedHosts = [
    `${LEGACY_CANVAS_HOSTNAME}:${port}`,
    LEGACY_CANVAS_HOSTNAME,
    `shop-web--demo.${LEGACY_CANVAS_HOSTNAME}:${port}`,
    `wt-a.shop-web--demo.${LEGACY_CANVAS_HOSTNAME}:${port}`,
    `shop-web.demo.${LEGACY_CANVAS_HOSTNAME}:${port}`,
    `wt-a.shop-web.demo.${LEGACY_CANVAS_HOSTNAME}:${port}`,
    `${CANVAS_HOSTNAME}.evil.com:${port}`,
    `${CANVAS_HOSTNAME}.evil.com`,
    `evil${CANVAS_HOSTNAME}:${port}`,
    `evil${CANVAS_HOSTNAME}`,
    CANVAS_HOSTNAME,
    `${CANVAS_HOSTNAME}:${port + 1}`,
    `shop-web.demo.${CANVAS_HOSTNAME}`,
    `shop-web.demo.${CANVAS_HOSTNAME}:${port + 1}`,
    `shop-web--demo.${CANVAS_HOSTNAME}`,
    `shop-web--demo.${CANVAS_HOSTNAME}:${port + 1}`,
    `x.${CANVAS_HOSTNAME}.evil.com:${port}`,
    `shop-web.demo.${CANVAS_HOSTNAME}.evil.com:${port}`,
    `shop-web.demo.${CANVAS_HOSTNAME.replace('.', 'x')}:${port}`,
    `Miyoo.localhost:${port}`,
    `MIYOO.LOCALHOST:${port}`,
    `shop-web.demo.Miyoo.localhost:${port}`,
    `Shop-web.demo.${CANVAS_HOSTNAME}:${port}`,
    `Wt-a.shop-web.demo.${CANVAS_HOSTNAME}:${port}`,
    `Shop-web--demo.${CANVAS_HOSTNAME}:${port}`,
    `Wt-a.shop-web--demo.${CANVAS_HOSTNAME}:${port}`,
    `user@${CANVAS_HOSTNAME}:${port}`,
    `user:pass@${CANVAS_HOSTNAME}:${port}`,
    `user@${validProxyHost}`,
    `${validHost}@evil.com`,
  ];

  for (const badHost of rejectedHosts) {
    for (const [pathname, method, extraHeaders] of [
      ['/', 'GET', {}],
      ['/api/status', 'GET', {}],
      ['/api/shutdown', 'POST', { 'X-Miyoo-Control-Token': app.controlToken }],
    ]) {
      const res = await rawRequest(port, pathname, {
        method,
        headers: { Host: badHost, ...extraHeaders },
      });
      assert.equal(res.status, 421, `期望 ${method} ${pathname} Host=${badHost} 返回 421，实际为 ${res.status}`);
      assert.equal(res.headers.location, undefined, `禁止对伪造/旧 Host(${badHost}) 做重定向`);
      assert.match(res.headers['content-type'] ?? '', /text\/plain.*charset=utf-8/i, `421 响应必须带 UTF-8 纯文本头 (${badHost})`);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.ok(res.body.includes(`http://${validHost}`), `421 正文必须提示新地址 http://${validHost}`);
    }
  }

  const notFoundRes = await rawRequest(port, '/non-existent-plain-text', { headers: { Host: validHost } });
  assert.equal(notFoundRes.status, 404);
  assert.match(notFoundRes.headers['content-type'] ?? '', /text\/plain.*charset=utf-8/i, '纯文本错误响应必须带 UTF-8 头');
  assert.equal(notFoundRes.headers['x-content-type-options'], 'nosniff');

  // WebSocket 升级在旧代理主机名下必须直接断开。
  await new Promise((resolve, reject) => {
    const key = Buffer.from('0123456789abcdef').toString('base64');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        Host: `shop-web--demo.${LEGACY_CANVAS_HOSTNAME}:${port}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Accept': createHash('sha1').update(key + protocolKey).digest('base64'),
      },
    });
    req.on('upgrade', () => reject(new Error('旧主机名不应允许 WebSocket 升级')));
    req.on('response', res => reject(new Error(`旧主机名不应返回 HTTP 响应 ${res.statusCode}`)));
    req.on('error', () => resolve());
    req.end();
  });

  // 合法画布 Host 下 /api/shutdown 正常生效。
  const shutdownRes = await rawRequest(port, '/api/shutdown', {
    method: 'POST',
    headers: { Host: validHost, 'X-Miyoo-Control-Token': app.controlToken },
  });
  assert.equal(shutdownRes.status, 200);
});

test('[持久化] 控制端升级期兼容：先探 miyoo.localhost，失败后回退旧主机名识别并关闭旧服务（不放宽 P23c 校验）', { timeout: 20000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-legacy-upgrade-'));
  const miyooHome = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  await cp(fixture, project, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const children = [];
  const ports = [];
  t.after(async () => {
    for (const port of ports) {
      await stopRunningServer({ port }).catch(() => {});
    }
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch {}
    }
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 带锁与控制令牌的旧主机名服务：verifyLockHolder 应通过旧主机名识别；ensureProjectServer 不得复用旧主机名服务，应先关旧再起新。
  const port1 = await getFreePort();
  ports.push(port1);
  const oldDistScript = path.join(tmp, 'packages/server/dist/server.mjs');
  await mkdir(path.dirname(oldDistScript), { recursive: true });
  await writeFile(oldDistScript, makeLegacyOnlyServerSource({ port: port1, token: 'legacy-tok-1', projectDir: project }), 'utf8');
  const oldSrv1 = await spawnReadyChild(process.execPath, [oldDistScript], children);
  assert.equal(await isCanvasServerPid(oldSrv1.pid), true);

  const lock1 = { pid: oldSrv1.pid, port: port1, version: RUNTIME_VERSION, projectDir: project, profileDir: null, token: 'legacy-tok-1' };
  await mkdir(path.dirname(lockFilePath(port1)), { recursive: true });
  await writeFile(lockFilePath(port1), JSON.stringify(lock1), { mode: 0o600 });

  const lockCheck = await verifyLockHolder(lock1, port1);
  assert.equal(lockCheck.valid, true, lockCheck.reason);
  assert.equal(lockCheck.status.pid, oldSrv1.pid);

  const upgraded = await ensureProjectServer({
    projectDir: project,
    profileDir: null,
    port: port1,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(upgraded.action, 'repointed', '旧服务虽版本与项目相同，但仅认旧主机名，必须重指向重启为新服务');
  assert.equal(upgraded.origin, canvasOriginFor(port1));
  assert.equal(pidAlive(oldSrv1.pid), false, '旧主机名服务必须已被关闭');
  assert.notEqual(upgraded.status.pid, oldSrv1.pid);
  assert.equal((await fetchServerStatus(canvasOriginFor(port1)))?.pid, upgraded.status.pid);
  assert.equal((await readServerLock(port1))?.pid, upgraded.status.pid);
  assert.equal(await stopRunningServer({ port: port1 }), true);

  // 2) 无锁文件的旧主机名服务：stopRunningServer 走旧主机名探活 + isCanvasServerPid + SIGTERM 关闭。
  const port2 = await getFreePort();
  ports.push(port2);
  const oldRuntimeScript = path.join(tmp, 'runtime/releases/v0/server/server.mjs');
  await mkdir(path.dirname(oldRuntimeScript), { recursive: true });
  await writeFile(oldRuntimeScript, makeLegacyOnlyServerSource({ port: port2 }), 'utf8');
  const oldSrv2 = await spawnReadyChild(process.execPath, [oldRuntimeScript], children);
  assert.equal(await stopRunningServer({ port: port2 }), true);
  assert.equal(pidAlive(oldSrv2.pid), false);

  // 3) 反向安全验证（P23c 规则不放宽）：旧主机名路径下若端口不一致或非画布脚本进程，绝不能 kill。
  const port3 = await getFreePort();
  const wrongPortScript = path.join(tmp, 'wrong-port/packages/server/src/server.mjs');
  await mkdir(path.dirname(wrongPortScript), { recursive: true });
  await writeFile(wrongPortScript, makeLegacyOnlyServerSource({ port: port3, reportedPort: port3 + 1 }), 'utf8');
  const wrongPortSrv = await spawnReadyChild(process.execPath, [wrongPortScript], children);
  assert.equal(await stopRunningServer({ port: port3 }), false);
  assert.equal(pidAlive(wrongPortSrv.pid), true, '旧主机名返回端口不一致时绝不能 kill');
  wrongPortSrv.kill('SIGKILL');

  const port4 = await getFreePort();
  const fakeSrv = await spawnReadyChild(
    process.execPath,
    ['--input-type=module', '-e', makeLegacyOnlyServerSource({ port: port4 }), 'packages/server/src/server.mjs'],
    children,
  );
  assert.equal(await isCanvasServerPid(fakeSrv.pid), false);
  assert.equal(await stopRunningServer({ port: port4 }), false);
  assert.equal(pidAlive(fakeSrv.pid), true, '旧主机名遇到假进程绝不能 kill');
  fakeSrv.kill('SIGKILL');
});

async function collectScanFiles(dir, skipDirs = new Set(['dist', 'node_modules'])) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      files.push(...await collectScanFiles(path.join(dir, entry.name), skipDirs));
    } else if (entry.isFile()) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

test('[持久化] 防回潮：packages/（含 plugin）与 README.md 中除旧主机名回退常量外不得再出现旧画布域名', async () => {
  const legacyNeedle = 'canvas' + '.localhost';
  const targets = [
    ...(await collectScanFiles(path.join(repoRoot, 'packages'))),
    path.join(repoRoot, 'README.md'),
  ];

  const hits = [];
  for (const file of targets) {
    const rel = path.relative(repoRoot, file).replaceAll('\\', '/');
    const content = await readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    lines.forEach((lineText, idx) => {
      if (lineText.toLowerCase().includes(legacyNeedle)) {
        hits.push({ rel, line: idx + 1, text: lineText.trim() });
      }
    });
  }

  assert.equal(hits.length, 1, `仅允许控制端旧主机名常量定义处出现 ${legacyNeedle}，实际命中: ${JSON.stringify(hits, null, 2)}`);
  assert.equal(hits[0].rel, 'packages/schema/src/host/control.mjs');
  assert.equal(hits[0].text, `export const LEGACY_CANVAS_HOSTNAME = '${legacyNeedle}';`);
});

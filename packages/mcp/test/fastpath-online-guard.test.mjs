// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { lockFilePath } from '@miyoo/server/project-location';
import { handleBoardTool } from '../src/tools/boards.mjs';

/**
 * @param {import('node:test').TestContext} t
 */
async function createProjectFixture(t) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-fp-guard-')));
  const project = path.join(base, 'proj');
  const miyooHome = path.join(base, 'home');
  await mkdir(path.join(project, 'canvas'), { recursive: true });
  await mkdir(miyooHome, { recursive: true, mode: 0o700 });
  const canvasPath = path.join(project, 'canvas', 'canvas.json');
  const layoutPath = path.join(project, 'canvas', 'layout.json');
  await writeFile(canvasPath, JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '在线防旁路写盘测试',
    groups: [{ id: 'scene-core', title: '主流程', kind: 'free', nav: true }],
    pages: [],
    scenes: [{
      id: 'home',
      title: '首页',
      parent: 'scene-core',
      source: { kind: 'placeholder', reason: '初始' },
    }],
    links: [],
  }, null, 2) + '\n');
  await writeFile(layoutPath, JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: { home: { x: 80, y: 80 } },
  }, null, 2) + '\n');
  t.after(() => rm(base, { recursive: true, force: true }));
  return { project, miyooHome, canvasPath, layoutPath };
}

test('[守卫] 在线画布服务存活时 503 与超时仅重试 1 次并报 SERVER_BUSY，严禁旁路直写磁盘', async t => {
  const { project, miyooHome, canvasPath, layoutPath } = await createProjectFixture(t);
  let mode = 'always-503';
  let fastpathAttempts = 0;

  /** @type {Set<import('node:http').ServerResponse>} */
  const hangingResponses = new Set();
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [{ slug: 'proj', projectDir: project }] }));
      return;
    }
    if (req.url === '/proj/api/mcp-fastpath' && req.method === 'POST') {
      fastpathAttempts += 1;
      if (mode === 'always-503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'OVERLOADED', message: 'busy' }));
        return;
      }
      if (mode === 'timeout') {
        hangingResponses.add(res);
        res.on('close', () => hangingResponses.delete(res));
        return;
      }
      if (mode === 'recover-on-retry') {
        if (fastpathAttempts === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'TRANSIENT', message: 'retry me' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          board: { id: 'recovered', title: '重试恢复板', parent: 'scene-core', source: { kind: 'placeholder' } },
          _meta: { scenes: [] },
        }));
        return;
      }
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(async () => {
    for (const r of hangingResponses) r.destroy();
    await new Promise(resolve => srv.close(() => resolve(undefined)));
  });

  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  const lockPath = lockFilePath(port, miyooHome);
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({
    pid: process.pid,
    port,
    projectDir: project,
    slug: 'proj',
  }));

  const canvasBefore = await readFile(canvasPath, 'utf8');
  const layoutBefore = await readFile(layoutPath, 'utf8');

  const ctx = /** @type {any} */ ({
    project,
    origin: new URL(`http://127.0.0.1:${port}`),
    miyooHomeDir: miyooHome,
    fastpathTimeoutMs: 120,
    fastpathBusyRetryDelayMs: 20,
    isCanvasServerPid: () => true,
    runSerializedWrite: (/** @type {() => Promise<any>} */ fn) => fn(),
  });

  // 1) 持续 503：重试 1 次（共 2 次请求）后抛 SERVER_BUSY，canvas.json / layout.json 0 变化
  await assert.rejects(
    () => handleBoardTool('miyoo_upsert_board', {
      boardId: 'should-not-bypass-503',
      title: '不应旁路落盘',
      parent: 'scene-core',
      source: { kind: 'placeholder' },
    }, ctx),
    err => /** @type {any} */ (err)?.code === 'SERVER_BUSY' && /** @type {any} */ (err)?.status === 503,
  );
  assert.equal(fastpathAttempts, 2, '503 时应仅退避重试 1 次（总计 2 次）');
  assert.equal(await readFile(canvasPath, 'utf8'), canvasBefore);
  assert.equal(await readFile(layoutPath, 'utf8'), layoutBefore);

  // 2) 持续超时：重试 1 次（共 2 次请求）后抛 SERVER_BUSY，canvas.json / layout.json 0 变化
  mode = 'timeout';
  fastpathAttempts = 0;
  await assert.rejects(
    () => handleBoardTool('miyoo_upsert_board', {
      boardId: 'should-not-bypass-timeout',
      title: '超时也不应旁路落盘',
      parent: 'scene-core',
      source: { kind: 'placeholder' },
    }, ctx),
    err => /** @type {any} */ (err)?.code === 'SERVER_BUSY' && /** @type {any} */ (err)?.status === 503,
  );
  assert.equal(fastpathAttempts, 2, '超时时应仅退避重试 1 次（总计 2 次）');
  assert.equal(await readFile(canvasPath, 'utf8'), canvasBefore);
  assert.equal(await readFile(layoutPath, 'utf8'), layoutBefore);

  // 3) 首次 503、第 2 次恢复 200：自动经在线服务完成，不触碰本地磁盘回退路径
  mode = 'recover-on-retry';
  fastpathAttempts = 0;
  const recovered = await handleBoardTool('miyoo_upsert_board', {
    boardId: 'recovered',
    title: '重试恢复板',
    parent: 'scene-core',
    source: { kind: 'placeholder' },
  }, ctx);
  assert.equal(fastpathAttempts, 2);
  assert.equal(/** @type {any} */ (recovered).board?.id, 'recovered');
  assert.equal(await readFile(canvasPath, 'utf8'), canvasBefore);
});

test('[守卫] 无存活服务锁且端口离线时仍正常走离线直写', async t => {
  const { project, miyooHome, canvasPath } = await createProjectFixture(t);
  // 分配一个空闲未监听端口并写入已死亡 PID 的陈旧锁
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = probe.address();
  assert.ok(addr && typeof addr === 'object');
  const deadPort = addr.port;
  await new Promise(resolve => probe.close(() => resolve(undefined)));

  const deadLockPath = lockFilePath(deadPort, miyooHome);
  await mkdir(path.dirname(deadLockPath), { recursive: true });
  await writeFile(deadLockPath, JSON.stringify({
    pid: 99999999,
    port: deadPort,
    projectDir: project,
    slug: 'proj',
  }));

  const ctx = /** @type {any} */ ({
    project,
    origin: new URL(`http://127.0.0.1:${deadPort}`),
    miyooHomeDir: miyooHome,
    fastpathTimeoutMs: 120,
    fastpathBusyRetryDelayMs: 10,
    runSerializedWrite: (/** @type {() => Promise<any>} */ fn) => fn(),
  });

  const res = await handleBoardTool('miyoo_upsert_board', {
    boardId: 'offline-written',
    title: '离线写入成功',
    parent: 'scene-core',
    source: { kind: 'placeholder' },
  }, ctx);
  assert.equal(/** @type {any} */ (res).board?.id, 'offline-written');
  const saved = JSON.parse(await readFile(canvasPath, 'utf8'));
  assert.ok(saved.scenes.some((/** @type {any} */ s) => s.id === 'offline-written'));
});

test('[回归][P1] PID 被非画布进程复用时不误判 503 SERVER_BUSY', async t => {
  const { project, miyooHome, canvasPath } = await createProjectFixture(t);
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [{ slug: 'proj', projectDir: project }] }));
      return;
    }
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'unavailable' }));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => new Promise(resolve => srv.close(() => resolve(undefined))));
  const port = /** @type {import('node:net').AddressInfo} */ (srv.address()).port;
  const lockPath = lockFilePath(port, miyooHome);
  await mkdir(path.dirname(lockPath), { recursive: true });
  // process.pid 存活但并非画布 server.mjs，模拟 OS PID 复用
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, port, projectDir: project, slug: 'proj' }));

  const ctx = /** @type {any} */ ({
    project,
    origin: new URL(`http://127.0.0.1:${port}`),
    miyooHomeDir: miyooHome,
    fastpathTimeoutMs: 120,
    fastpathBusyRetryDelayMs: 10,
    runSerializedWrite: (/** @type {() => Promise<any>} */ fn) => fn(),
  });
  const res = await handleBoardTool('miyoo_upsert_board', {
    boardId: 'pid-reused-ok',
    title: 'PID 复用不误拦',
    parent: 'scene-core',
    source: { kind: 'placeholder' },
  }, ctx);
  assert.equal(/** @type {any} */ (res).board?.id, 'pid-reused-ok');
  const saved = JSON.parse(await readFile(canvasPath, 'utf8'));
  assert.ok(saved.scenes.some((/** @type {any} */ s) => s.id === 'pid-reused-ok'));
});

test('[回归][P1] 显式 --server 指向开发预览端口自动推导 ~/.miyoo-dev 与端口', async () => {
  const { DEFAULT_DEV_PORT, resolveMcpServerTarget } = await import('../src/tools/status.mjs');
  const { DEFAULT_SERVER_PORT } = await import('@miyoo/server/project-location');
  const fakeHome = path.join(os.tmpdir(), 'miyoo-fake-home-dev');
  const devTarget = await resolveMcpServerTarget({
    server: `http://miyoo.localhost:${DEFAULT_DEV_PORT}`,
    homeDir: fakeHome,
  });
  assert.equal(devTarget.port, DEFAULT_DEV_PORT);
  assert.equal(devTarget.isDevPreview, true);
  assert.equal(devTarget.miyooHomeDir, path.join(fakeHome, '.miyoo-dev'));

  const prodTarget = await resolveMcpServerTarget({
    server: `http://miyoo.localhost:${DEFAULT_SERVER_PORT}`,
    homeDir: fakeHome,
  });
  assert.equal(prodTarget.port, DEFAULT_SERVER_PORT);
  assert.equal(prodTarget.isDevPreview, false);
  assert.equal(prodTarget.miyooHomeDir, null);

  const customHome = path.join(os.tmpdir(), 'miyoo-custom-home');
  const overrideTarget = await resolveMcpServerTarget({
    server: `http://miyoo.localhost:${DEFAULT_DEV_PORT}`,
    miyooHome: customHome,
    homeDir: fakeHome,
  });
  assert.equal(overrideTarget.miyooHomeDir, path.resolve(customHome));
});

test('[回归][P1] 存活服务返回非业务 403 时禁止旁路写盘，且 figma/scenarios 写路径补齐守卫', async t => {
  const { project, miyooHome, canvasPath } = await createProjectFixture(t);
  const { handleFigmaTool } = await import('../src/tools/figma.mjs');
  const { handleScenarioTool } = await import('../src/tools/scenarios.mjs');
  let reRegisterCalls = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [{ slug: 'proj', projectDir: project }] }));
      return;
    }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'token mismatch' }));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => new Promise(resolve => srv.close(() => resolve(undefined))));
  const port = /** @type {import('node:net').AddressInfo} */ (srv.address()).port;
  const lockPath = lockFilePath(port, miyooHome);
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, port, projectDir: project, slug: 'proj' }));
  const canvasBefore = await readFile(canvasPath, 'utf8');

  const ctx = /** @type {any} */ ({
    project,
    origin: new URL(`http://127.0.0.1:${port}`),
    miyooHomeDir: miyooHome,
    registeredAgentId: 'agent-1',
    getLeaseToken: () => 'stale-lease',
    ensureRegistered: async () => { reRegisterCalls += 1; return false; },
    isCanvasServerPid: () => true,
    fastpathTimeoutMs: 200,
    runSerializedWrite: (/** @type {() => Promise<any>} */ fn) => fn(),
  });

  // 1) 普通写操作遇到非业务 403 且重注册失败 -> 抛 403，严禁旁路写盘
  await assert.rejects(
    () => handleBoardTool('miyoo_upsert_board', {
      boardId: 'should-not-bypass-403',
      title: '不应旁路',
      parent: 'scene-core',
      source: { kind: 'placeholder' },
    }, ctx),
    err => /** @type {any} */ (err)?.status === 403 && /禁止绕过在线服务/.test(String(err?.message ?? '')),
  );
  assert.equal(reRegisterCalls, 1);
  assert.equal(await readFile(canvasPath, 'utf8'), canvasBefore);

  // 2) figma import 写路径遇到存活服务 403 -> 抛 403，不回退本地
  await assert.rejects(
    () => handleFigmaTool('miyoo_import_figma', {
      url: 'https://www.figma.com/design/Key12345678/Demo',
    }, ctx),
    err => /** @type {any} */ (err)?.status === 403,
  );

  // 3) scenarios record_mock 写路径遇到存活服务 403 -> 抛 403，不回退本地
  await assert.rejects(
    () => handleScenarioTool('miyoo_record_mock', {
      mockId: 'empty-cart',
      path: '/api/cart',
      serviceId: 'web',
    }, ctx),
    err => /** @type {any} */ (err)?.status === 403,
  );
  assert.equal(await readFile(canvasPath, 'utf8'), canvasBefore);
});

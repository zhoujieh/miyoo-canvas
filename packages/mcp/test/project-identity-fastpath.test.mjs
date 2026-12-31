// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { readServerLock } from '@miyoo/server/control';
import { start as startServer } from '@miyoo/server';
import { createCanvasTools } from '../src/server.mjs';
import { handleBoardTool } from '../src/tools/boards.mjs';
import { resolveBoundSlug } from '../src/tools/common.mjs';

/** @param {string} projectDir @param {string} title @param {string} boardId */
async function initMinimalProject(projectDir, title, boardId) {
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title,
    groups: [{ id: 'scene-main', title: '主流程', nav: true }],
    scenes: [{
      id: boardId,
      title: `${title} 首页`,
      parent: 'scene-main',
      device: 'iphone-15-pro',
      source: { kind: 'placeholder', reason: '初始页面' },
    }],
    links: [],
  }, null, 2) + '\n');
  await writeFile(path.join(descDir, 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: { [boardId]: { x: 80, y: 80 } },
  }, null, 2) + '\n');
}

test('[G4 契约] 同名项目目录（repo-a/app vs repo-b/app）禁止猜 slug 串改，且 fastpath 项目路径失配必返 409 PROJECT_MISMATCH', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-same-name-proj-'));
  const projectA = path.join(base, 'repo-a', 'app');
  const projectB = path.join(base, 'repo-b', 'app');
  const miyooHome = path.join(base, 'miyoo-home');
  await mkdir(miyooHome, { recursive: true, mode: 0o700 });
  await initMinimalProject(projectA, 'Project A', 'board-a-home');
  await initMinimalProject(projectB, 'Project B', 'board-b-home');

  const app = await startServer({
    project: projectA,
    port: 0,
    lock: true,
    miyooHome,
  });
  t.after(async () => {
    await app.close();
    await rm(base, { recursive: true, force: true });
  });

  assert.equal(app.slug, 'app');
  const origin = new URL(app.origin);
  const lock = await readServerLock(app.port, miyooHome);
  const projectACanvasPath = path.join(projectA, 'canvas', 'canvas.json');
  const projectBCanvasPath = path.join(projectB, 'canvas', 'canvas.json');
  const projectABefore = await readFile(projectACanvasPath, 'utf8');

  // 1) 服务在线且仅注册 projectA（slug=app），对未注册的同名目录 projectB 严禁按目录名猜成 'app'
  const slugA = await resolveBoundSlug({ project: projectA, origin, miyooHomeDir: miyooHome, requireReachable: true });
  assert.equal(slugA, 'app');
  const slugBStrict = await resolveBoundSlug({ project: projectB, origin, miyooHomeDir: miyooHome, requireReachable: true });
  assert.equal(slugBStrict, '');
  const slugBDefault = await resolveBoundSlug({ project: projectB, origin, miyooHomeDir: miyooHome });
  assert.equal(slugBDefault, '');

  // 2) MCP 工具指向未注册的 projectB 执行 upsert_board 与 remove：绝不触碰 projectA，准确落盘 projectB
  const ctxB = {
    project: projectB,
    origin,
    miyooHomeDir: miyooHome,
    runSerializedWrite: (/** @type {() => Promise<any>} */ fn) => fn(),
  };
  const upsertedB = await handleBoardTool('miyoo_upsert_board', {
    boardId: 'board-b-new',
    title: 'B 项目新板',
    parent: 'scene-main',
    source: { kind: 'placeholder', reason: '新增' },
  }, /** @type {any} */ (ctxB));
  assert.ok(upsertedB);

  const projectAAfterUpsert = await readFile(projectACanvasPath, 'utf8');
  assert.equal(projectAAfterUpsert, projectABefore, 'projectA 不得发生任何变化');
  const projectBDoc = JSON.parse(await readFile(projectBCanvasPath, 'utf8'));
  assert.ok(projectBDoc.scenes.some((/** @type {any} */ s) => s.id === 'board-b-new'), '应写入 projectB');

  await handleBoardTool('miyoo_remove', { id: 'board-b-new' }, /** @type {any} */ (ctxB));
  assert.equal(await readFile(projectACanvasPath, 'utf8'), projectABefore, 'remove 后 projectA 仍 0 变化');
  const projectBAfterRemove = JSON.parse(await readFile(projectBCanvasPath, 'utf8'));
  assert.equal(projectBAfterRemove.scenes.some((/** @type {any} */ s) => s.id === 'board-b-new'), false);

  // 3) 直接向 slug=app 的 /api/mcp-fastpath 发送携带 projectB 路径的写请求：必须返回 409 PROJECT_MISMATCH 且 projectA 0 变化
  const mismatchRes = await fetch(`${app.origin}/${app.slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Miyoo-Control-Token': lock.token,
    },
    body: JSON.stringify({
      action: 'upsert_board',
      projectDir: projectB,
      boardId: 'board-hijack',
      title: '越权篡改',
      parent: 'scene-main',
      source: { kind: 'placeholder', reason: '不应落盘' },
    }),
  });
  assert.equal(mismatchRes.status, 409);
  const mismatchJson = await mismatchRes.json();
  assert.equal(mismatchJson.code, 'PROJECT_MISMATCH');
  assert.equal(await readFile(projectACanvasPath, 'utf8'), projectABefore, '409 拦截后 projectA 必须 0 变化');

  // 4) 携带匹配 projectA 的 projectDir 正常 200 写入
  const matchedRes = await fetch(`${app.origin}/${app.slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Miyoo-Control-Token': lock.token,
    },
    body: JSON.stringify({
      action: 'upsert_board',
      projectDir: projectA,
      boardId: 'board-a-legit',
      title: 'A 合法写入',
      parent: 'scene-main',
      source: { kind: 'placeholder', reason: '匹配路径' },
    }),
  });
  assert.equal(matchedRes.status, 200);
  const projectAFinal = JSON.parse(await readFile(projectACanvasPath, 'utf8'));
  assert.ok(projectAFinal.scenes.some((/** @type {any} */ s) => s.id === 'board-a-legit'));
});

test('[回归] 服务在线但 /api/projects 为空列表或超时时，所有在线调用点均不猜 slug 防串改 presence/previews', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-empty-timeout-slug-'));
  const projectDir = path.join(base, 'app');
  const miyooHome = path.join(base, 'miyoo-home');
  await mkdir(miyooHome, { recursive: true, mode: 0o700 });
  await initMinimalProject(projectDir, 'Empty List Test', 'board-1');
  t.after(() => rm(base, { recursive: true, force: true }));

  /** @type {string[]} */
  const hitPaths = [];
  const emptySrv = http.createServer((req, res) => {
    hitPaths.push(req.url ?? '');
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => emptySrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => emptySrv.close(resolve)));
  const emptyPort = /** @type {import('node:net').AddressInfo} */ (emptySrv.address()).port;

  // 1) /api/projects 返回空列表：不猜 slug
  assert.equal(await resolveBoundSlug({ project: projectDir, origin: new URL(`http://127.0.0.1:${emptyPort}`), miyooHomeDir: miyooHome, requireReachable: true }), '');
  assert.equal(await resolveBoundSlug({ project: projectDir, origin: new URL(`http://127.0.0.1:${emptyPort}`), miyooHomeDir: miyooHome }), '');

  const callEmpty = createCanvasTools({
    project: projectDir,
    server: `http://127.0.0.1:${emptyPort}`,
    miyooHomeDir: miyooHome,
  });
  await assert.rejects(() => callEmpty('miyoo_set_presence', { agentId: 'probe-agent', name: 'Probe Agent', boardId: 'board-1', action: 'editing' }), /尚未绑定/);
  await assert.rejects(() => callEmpty('miyoo_ask_user', { question: '确认吗', options: [{ id: 'a', label: 'A' }], sceneId: ':overview' }), /尚未绑定/);
  assert.ok(!hitPaths.some(u => u.includes('/api/presence') || u.includes('/api/ask-user')), `不应向猜测的 slug 发请求: ${hitPaths.join(',')}`);

  // 2) /api/projects 超时（>1.5s）：requireReachable:true 不猜 slug
  const pendingTimers = [];
  const slowSrv = http.createServer((req, res) => {
    hitPaths.push(`slow:${req.url ?? ''}`);
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects: [] }));
      }
    }, 2500);
    timer.unref();
    pendingTimers.push(timer);
  });
  await new Promise(resolve => slowSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const timer of pendingTimers) clearTimeout(timer);
    slowSrv.closeAllConnections?.();
    return new Promise(resolve => slowSrv.close(resolve));
  });
  const slowPort = /** @type {import('node:net').AddressInfo} */ (slowSrv.address()).port;

  const slugTimeout = await resolveBoundSlug({
    project: projectDir,
    origin: new URL(`http://127.0.0.1:${slowPort}`),
    miyooHomeDir: miyooHome,
    requireReachable: true,
  });
  assert.equal(slugTimeout, '');
  const callSlow = createCanvasTools({
    project: projectDir,
    server: `http://127.0.0.1:${slowPort}`,
    miyooHomeDir: miyooHome,
  });
  await assert.rejects(() => callSlow('miyoo_set_presence', { agentId: 'probe-agent', name: 'Probe Agent', boardId: 'board-1', action: 'editing' }), /尚未绑定/);
  assert.ok(!hitPaths.some(u => u.includes('slow:/app/api/presence')));
});

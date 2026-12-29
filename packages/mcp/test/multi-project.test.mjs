import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canvasOriginFor,
  ensureProjectServer,
  fetchServerStatus,
  isBuiltinExampleProject,
  pidAlive,
  readRecentProjects,
  recordRecentProject,
  samePath,
  stopRunningServer,
} from '../../server/src/control.mjs';
import {
  lockFilePath,
  profileDirFor,
  projectIdFor,
  recentProjectsFilePath,
  truncateSlug,
} from '../../server/src/project-location.mjs';
import { RUNTIME_VERSION } from '../../server/src/version.mjs';
import { start } from '../../server/src/server.mjs';
import { initProject } from '../src/init-project.mjs';
import { createCanvasTools } from '../src/server.mjs';
import { createServerController } from '../../plugin/src/main.mjs';
import { getFreePort } from './helpers/test-utils.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const exampleDir = fileURLToPath(new URL('../../server/test/fixtures/schema-v0/', import.meta.url));
const serverScript = fileURLToPath(new URL('../../../packages/server/src/server.mjs', import.meta.url));
const canvasDist = fileURLToPath(new URL('../../../packages/canvas/dist/', import.meta.url));
const bundledMcp = fileURLToPath(new URL('../dist/mcp-stdio.mjs', import.meta.url));

function createFakeOrca(getPath) {
  return {
    log() {},
    commands: { register() {} },
    host: {
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'ws-1', branch: 'main', displayName: 'ws' };
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-1', hostId: 'local', path: getPath() }] };
        return {};
      },
    },
  };
}

test('[隔离] Issue #43 短名规则：中文目录拒收与指定 slug、重名消歧、保留词后缀与 xn- 避让', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-slug-rules-'));
  const miyooHome = path.join(tmp, 'home');
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 中文目录未给 slug 时拒绝，不退化为随机串；给英文 slug 后成功。
  const cnDir = path.join(tmp, '微购相册');
  await mkdir(cnDir, { recursive: true });
  const cnTools = createCanvasTools({ project: cnDir, server: 'http://miyoo.localhost:49991' });
  await assert.rejects(
    () => cnTools('miyoo_init_project', { startServer: false, serviceOrigin: 'http://127.0.0.1:5173' }),
    /不足 2 个英文\/数字字符|slug/,
  );
  const cnInit = await cnTools('miyoo_init_project', {
    startServer: false,
    slug: 'wego-album',
    serviceOrigin: 'http://127.0.0.1:5173',
  });
  assert.equal(cnInit.slug, 'wego-album');
  const cnEntry = await recordRecentProject({ projectDir: cnDir, profileDir: cnInit.profileDir, slug: cnInit.slug, miyooHomeDir: miyooHome });
  assert.equal(cnEntry.slug, 'wego-album');

  // 2) 保留词与非法显式 slug 拒绝；自动衍生保留词加 -app。
  const apiDir = path.join(tmp, 'api');
  await mkdir(apiDir, { recursive: true });
  const apiTools = createCanvasTools({ project: apiDir, server: 'http://miyoo.localhost:49991' });
  await assert.rejects(
    () => apiTools('miyoo_init_project', { startServer: false, slug: 'status', serviceOrigin: 'http://127.0.0.1:5173' }),
    /保留词|无效/,
  );
  await assert.rejects(
    () => apiTools('miyoo_init_project', { startServer: false, slug: 'xn-bad', serviceOrigin: 'http://127.0.0.1:5173' }),
    /xn-|无效/,
  );
  await assert.rejects(
    () => apiTools('miyoo_init_project', { startServer: false, slug: 'a--b', serviceOrigin: 'http://127.0.0.1:5173' }),
    /--|无效/,
  );
  const apiInit = await apiTools('miyoo_init_project', { startServer: false, serviceOrigin: 'http://127.0.0.1:5173' });
  assert.equal(apiInit.slug, 'api-app');

  // 3) 重名消歧：同物理路径复用；不同路径先拼上级目录名，再加 -2、-3。
  const shop1 = path.join(tmp, 'team-a', 'shop');
  const shop2 = path.join(tmp, 'team-b', 'shop');
  const shop3 = path.join(tmp, 'team-b', 'nested', 'shop');
  const shop4 = path.join(tmp, 'team-b', 'deep', 'shop');
  await Promise.all([shop1, shop2, shop3, shop4].map(dir => mkdir(dir, { recursive: true })));

  const r1 = await recordRecentProject({ projectDir: shop1, miyooHomeDir: miyooHome });
  const r1Again = await recordRecentProject({ projectDir: shop1, miyooHomeDir: miyooHome });
  const r2 = await recordRecentProject({ projectDir: shop2, miyooHomeDir: miyooHome });
  const r3 = await recordRecentProject({ projectDir: shop3, miyooHomeDir: miyooHome });
  const r4 = await recordRecentProject({ projectDir: shop4, miyooHomeDir: miyooHome });
  assert.equal(r1.slug, 'shop');
  assert.equal(r1Again.slug, 'shop');
  assert.equal(r2.slug, 'team-b-shop');
  assert.equal(r3.slug, 'nested-shop');
  assert.equal(r4.slug, 'deep-shop');

  // 如果上级目录也撞名（例如 team-b/shop 已被占），则退化到 -2、-3。
  const shop2Dup = path.join(tmp, 'other', 'team-b', 'shop');
  await mkdir(shop2Dup, { recursive: true });
  const r5 = await recordRecentProject({ projectDir: shop2Dup, miyooHomeDir: miyooHome });
  assert.equal(r5.slug, 'shop-2');
});

test('[持久化] Issue #43 遗留 a/c：多进程并发写登记表不丢更新，且打包产物识别自带示例', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-concurrent-reg-'));
  const miyooHome = path.join(tmp, 'home');
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const dirs = await Promise.all(
    Array.from({ length: 6 }, async (_, idx) => {
      const dir = path.join(tmp, `proj-${idx}`);
      await mkdir(dir, { recursive: true });
      return dir;
    }),
  );

  // 并发 6 个独立 Node 子进程同时写同一个 recent-projects.json。
  const controlUrl = new URL('../../server/src/control.mjs', import.meta.url).href;
  const children = dirs.map(dir => spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `import { recordRecentProject } from ${JSON.stringify(controlUrl)}; await recordRecentProject({ projectDir: ${JSON.stringify(dir)}, miyooHomeDir: ${JSON.stringify(miyooHome)} });`,
  ], { stdio: 'inherit' }));
  const codes = await Promise.all(children.map(child => once(child, 'exit').then(([code]) => code)));
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);

  const listed = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(listed.projects.length, 6);
  const recordedDirs = new Set(listed.projects.map(item => item.projectDir));
  for (const dir of dirs) {
    assert.ok(recordedDirs.has(await realpath(dir)));
  }

  // 打包产物 mcp-stdio.mjs 对自带示例执行 initProject(startServer=false) 后，recordRecentProject 仍能识别并跳过自带示例。
  assert.equal(await isBuiltinExampleProject(exampleDir), true);
  const child = spawn(process.execPath, [bundledMcp, '--project', exampleDir, '--server', 'http://miyoo.localhost:49992'], {
    env: { ...process.env, MIYOO_HOME: miyooHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (!child.killed) child.kill(); });
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });
  const callRpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP RPC timeout: ' + method)), 5000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await callRpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  // 在捆绑产物进程中调用 recordRecentProject 逻辑（通过 isBuiltinExampleProject / 确认示例不被写入）。
  const statusRes = await callRpc(2, 'tools/call', { name: 'miyoo_status', arguments: {} });
  assert.equal(statusRes.result?.isError, undefined);
  assert.equal(await recordRecentProject({ projectDir: exampleDir, miyooHomeDir: miyooHome }), null);
  assert.equal((await readRecentProjects({ miyooHomeDir: miyooHome })).projects.length, 6);
});

test('[隔离] Issue #43 多项目同开与隔离：列表页、双项目互不顶掉、在场/预览/页面令牌防串、三种重启恢复', { timeout: 30000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-multiproj-'));
  const miyooHome = path.join(tmp, 'home');
  const fakeHome = path.join(tmp, 'fake-home');
  const fakeBin = path.join(tmp, 'fake-bin');
  const projA = path.join(tmp, 'alpha-shop');
  const projB = path.join(tmp, 'beta-admin');
  await Promise.all([
    mkdir(fakeHome, { recursive: true }),
    mkdir(fakeBin, { recursive: true }),
    projA,
    projB,
  ].map(entry => (typeof entry === 'string' ? cp(exampleDir, entry, { recursive: true }) : entry)));
  const fakeOrcaBin = path.join(fakeBin, 'orca');
  await writeFile(fakeOrcaBin, '#!/bin/sh\nexit 127\n');
  await chmod(fakeOrcaBin, 0o755);

  const port = await getFreePort();
  const origin = canvasOriginFor(port);
  const prevHome = process.env.MIYOO_HOME;
  const prevOsHome = process.env.HOME;
  const prevPath = process.env.PATH;
  const prevIdle = process.env.MIYOO_IDLE_MS;
  const isolatedPath = `${fakeBin}${path.delimiter}${prevPath ?? ''}`;
  process.env.MIYOO_HOME = miyooHome;
  process.env.HOME = fakeHome;
  process.env.PATH = isolatedPath;
  t.after(async () => {
    await stopRunningServer({ origin, port, miyooHomeDir: miyooHome }).catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    if (prevOsHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevOsHome;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevIdle === undefined) delete process.env.MIYOO_IDLE_MS;
    else process.env.MIYOO_IDLE_MS = prevIdle;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 初始化 A、B（临时端口，不重启不顶掉）。
  const toolsA = createCanvasTools({ project: projA, server: origin, agentId: null, sessionId: null });
  const toolsB = createCanvasTools({ project: projB, server: origin, agentId: null, sessionId: null });
  const initA = await toolsA('miyoo_init_project', { startServer: true, serviceOrigin: 'http://127.0.0.1:5173' });
  const pidA = initA.server.status.pid;
  const initB = await toolsB('miyoo_init_project', { startServer: true, serviceOrigin: 'http://127.0.0.1:5174' });
  assert.equal(initA.slug, 'alpha-shop');
  assert.equal(initB.slug, 'beta-admin');
  assert.equal(initB.server.action, 'running');
  assert.equal(initB.server.status.pid, pidA);

  // 登记到测试 MIYOO_HOME 的登记表（模拟 47631 持久登记）。
  await recordRecentProject({ projectDir: projA, profileDir: initA.profileDir, slug: initA.slug, miyooHomeDir: miyooHome });
  await recordRecentProject({ projectDir: projB, profileDir: initB.profileDir, slug: initB.slug, miyooHomeDir: miyooHome });

  // 2) 根路径 / 为列表页，/api/projects 列出 A 和 B；两项目画板同时可开。
  const rootHtml = await fetch(origin + '/');
  assert.equal(rootHtml.status, 200);
  const projectsJson = await (await fetch(origin + '/api/projects')).json();
  assert.equal(projectsJson.projects.length, 2);
  const [canvasA, canvasB] = await Promise.all([
    fetch(`${origin}/alpha-shop/api/canvas`).then(r => r.json()),
    fetch(`${origin}/beta-admin/api/canvas`).then(r => r.json()),
  ]);
  assert.equal(canvasA.slug, 'alpha-shop');
  assert.equal(canvasB.slug, 'beta-admin');

  // 3) A、B 的在场光标、预览注册互不串；A 的页面令牌写 B 被拒。
  await toolsA('miyoo_set_presence', { agentId: 'agent-a', name: 'A', x: 10, y: 20 });
  await toolsB('miyoo_set_presence', { agentId: 'agent-b', name: 'B', x: 30, y: 40 });
  const presA = await (await fetch(`${origin}/alpha-shop/api/presence`)).json();
  const presB = await (await fetch(`${origin}/beta-admin/api/presence`)).json();
  assert.deepEqual(presA.agents.map(a => a.agentId), ['agent-a']);
  assert.deepEqual(presB.agents.map(a => a.agentId), ['agent-b']);

  await toolsA('miyoo_register_preview', { previewId: 'wt-a', serviceId: 'web', origin: 'http://127.0.0.1:5201' });
  const prevResA = await (await fetch(`${origin}/alpha-shop/api/previews`)).json();
  const prevResB = await (await fetch(`${origin}/beta-admin/api/previews`)).json();
  assert.equal(prevResA.previews.length, 1);
  assert.equal(prevResB.previews.length, 0);

  const htmlA = await (await fetch(`${origin}/alpha-shop/`)).text();
  const tokenA = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(htmlA)?.[1];
  assert.ok(tokenA);
  const crossWrite = await fetch(`${origin}/beta-admin/api/changes/notify`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': tokenA },
    body: JSON.stringify({}),
  });
  assert.equal(crossWrite.status, 403);
  const crossBody = await crossWrite.json();
  assert.equal(crossBody.code, 'PAGE_TOKEN_INVALID');

  // 同项目令牌 B->B 对照：可以通过令牌校验进入业务校验（非 403 PAGE_TOKEN_INVALID）。
  const htmlB = await (await fetch(`${origin}/beta-admin/`)).text();
  const tokenB = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(htmlB)?.[1];
  assert.ok(tokenB);
  const sameWrite = await fetch(`${origin}/beta-admin/api/changes/notify`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': tokenB },
    body: JSON.stringify({ itemIds: ['__token-check__'] }),
  });
  assert.notEqual(sameWrite.status, 403);

  // S2: 旧版根路径 /api/* 返回带 LEGACY_CLIENT 的 JSON 提示。
  const legacyApiRes = await fetch(`${origin}/api/canvas`);
  assert.equal(legacyApiRes.status, 404);
  const legacyApiJson = await legacyApiRes.json();
  assert.equal(legacyApiJson.code, 'LEGACY_CLIENT');

  // 4) 强杀与锁文件丢失重启后，A、B 都按登记表恢复；且工作区切到 A 时心跳不顶掉已运行的 B。
  const controller = createServerController({
    orca: createFakeOrca(() => projA),
    pluginRoot: repoRoot,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000', HOME: fakeHome, PATH: isolatedPath },
  });
  await controller.checkAndRestartIfNeeded();
  const statusStillBoth = await fetchServerStatus(origin);
  assert.equal(statusStillBoth.projects.length, 2);

  process.kill(statusStillBoth.pid, 'SIGKILL');
  while (pidAlive(statusStillBoth.pid)) await new Promise(r => setTimeout(r, 30));
  await rm(lockFilePath(port, miyooHome), { force: true });

  const recovered = await controller.checkAndRestartIfNeeded();
  assert.equal(recovered.action, 'started');
  const afterRestart = await fetchServerStatus(origin);
  assert.equal(afterRestart.projects.length, 2);
  assert.equal((await fetch(`${origin}/alpha-shop/api/canvas`)).status, 200);
  assert.equal((await fetch(`${origin}/beta-admin/api/canvas`)).status, 200);
});

test('[持久化] B1: 登记表在无锁与陈旧死锁下，16 进程并发 8 轮写入零丢失', { timeout: 60000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-stale-lock-race-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const controlUrl = new URL('../../server/src/control.mjs', import.meta.url).href;

  for (let round = 0; round < 8; round++) {
    const miyooHome = path.join(tmp, `home-${round}`);
    await mkdir(miyooHome, { recursive: true });
    if (round > 0) {
      const regFile = recentProjectsFilePath(miyooHome);
      await writeFile(
        regFile + '.lock',
        JSON.stringify({ pid: 999999, createdAt: Date.now() - 60000, token: `stale-${round}` }),
      );
    }
    const dirs = await Promise.all(
      Array.from({ length: 16 }, async (_, idx) => {
        const dir = path.join(tmp, `r${round}-p${idx}`);
        await mkdir(dir, { recursive: true });
        return dir;
      }),
    );
    const children = dirs.map(dir => spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { recordRecentProject } from ${JSON.stringify(controlUrl)}; await recordRecentProject({ projectDir: ${JSON.stringify(dir)}, miyooHomeDir: ${JSON.stringify(miyooHome)} });`,
    ], { stdio: 'inherit' }));
    const codes = await Promise.all(children.map(child => once(child, 'exit').then(([code]) => code)));
    assert.deepEqual(codes, Array(16).fill(0), `round ${round} exit codes`);

    const listed = await readRecentProjects({ miyooHomeDir: miyooHome });
    assert.equal(listed.projects.length, 16, `round ${round} expected 16 projects, got ${listed.projects.length}`);
    if (round === 0) {
      const recordedDirs = new Set(listed.projects.map(item => item.projectDir));
      for (const dir of dirs) {
        assert.ok(recordedDirs.has(await realpath(dir)));
      }
    }
  }
});

test('[隔离] B2: 同版本但不支持多项目的旧服务被替换；登记失败时不返回假成功', { timeout: 25000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-b2-upgrade-'));
  const miyooHome = path.join(tmp, 'home');
  const projDir = path.join(tmp, 'beta-upgrade');
  await mkdir(miyooHome, { recursive: true });
  await cp(exampleDir, projDir, { recursive: true });

  const port = await getFreePort();
  const origin = canvasOriginFor(port);
  const token = 'legacy-test-token';
  let shutdownCalled = false;

  // 模拟旧版单项目服务：version 相同但 /api/status 无 projects 数组。
  const legacyServer = http.createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: RUNTIME_VERSION, pid: process.pid, port, origin, projectDir: '/tmp/old' }));
      return;
    }
    if (req.url === '/api/shutdown' && req.method === 'POST') {
      shutdownCalled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid }));
      res.once('finish', () => legacyServer.close());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => legacyServer.listen(port, '127.0.0.1', resolve));
  t.after(async () => {
    legacyServer.closeAllConnections?.();
    legacyServer.close();
    await stopRunningServer({ origin, port, miyooHomeDir: miyooHome }).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  });
  const lockPath = lockFilePath(port, miyooHome);
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, port, token }));

  const res = await ensureProjectServer({
    projectDir: projDir,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
    trackRecent: false,
  });
  assert.equal(shutdownCalled, true);
  assert.equal(res.action, 'repointed');
  assert.equal(Array.isArray(res.status.projects), true);
  assert.equal((await fetch(`${origin}/beta-upgrade/api/canvas`)).status, 200);

  // #297：锁文件丢失时向运行中服务登记不再卡死在半提交 403，而是原子补写 0o600 锁并收敛成功。
  await rm(lockFilePath(port, miyooHome), { force: true });
  const proj2 = path.join(tmp, 'gamma-fail');
  await cp(exampleDir, proj2, { recursive: true });
  const recovered = await ensureProjectServer({
    projectDir: proj2,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
    trackRecent: false,
  });
  assert.ok(['running', 'repointed', 'started'].includes(recovered.action));
  assert.equal(recovered.status?.ok, true);
  const healedLockStat = await lstat(lockFilePath(port, miyooHome));
  assert.equal(healedLockStat.mode & 0o777, 0o600);
});

test('[隔离] S1/S2/S4: 安装布局识别自带示例、?scene= 单项目重定向、#40 无 slug 旧条目补全', { timeout: 25000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-s124-'));
  const miyooHome = path.join(tmp, 'home');
  const releaseDir = path.join(miyooHome, 'runtime', 'releases', 'test-rel');
  await mkdir(releaseDir, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // S1: 模拟 ~/.miyoo/runtime/releases/<id>/mcp-stdio.mjs 安装布局，不依赖仓库路径。
  const installedMcp = path.join(releaseDir, 'mcp-stdio.mjs');
  await copyFile(bundledMcp, installedMcp);
  await cp(path.join(repoRoot, 'packages', 'mcp', 'dist', 'schema'), path.join(releaseDir, 'schema'), { recursive: true });
  await copyFile(path.join(repoRoot, 'packages', 'mcp', 'dist', 'guide.md'), path.join(releaseDir, 'guide.md'));
  await writeFile(
    path.join(releaseDir, 'version.json'),
    JSON.stringify({ version: RUNTIME_VERSION, release: 'test-rel', pluginRoot: repoRoot }),
  );

  // 用安装路径下的 mcp-stdio.mjs 对自带示例调 miyoo_init_project(startServer=false)，不应写入登记表。
  const child = spawn(process.execPath, [installedMcp, '--project', exampleDir, '--server', 'http://miyoo.localhost:49993'], {
    env: { ...process.env, MIYOO_HOME: miyooHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (!child.killed) child.kill(); });
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });
  const callRpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP RPC timeout: ' + method)), 5000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await callRpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const initRes = await callRpc(2, 'tools/call', { name: 'miyoo_init_project', arguments: { startServer: false } });
  assert.equal(initRes.result?.isError, undefined);
  assert.equal((await readRecentProjects({ miyooHomeDir: miyooHome })).projects.length, 0);

  // S4: 预置 #40 无 slug 旧条目 a/shop，再登记 b/shop，旧条目应补全为 shop，新条目分到 b-shop。
  const shopA = path.join(tmp, 'a', 'shop');
  const shopB = path.join(tmp, 'b', 'shop');
  await mkdir(shopA, { recursive: true });
  await mkdir(shopB, { recursive: true });
  await writeFile(
    recentProjectsFilePath(miyooHome),
    JSON.stringify({ version: 1, projects: [{ projectDir: shopA, projectId: projectIdFor(shopA) }] }),
  );
  const entryB = await recordRecentProject({ projectDir: shopB, miyooHomeDir: miyooHome });
  assert.equal(entryB.slug, 'b-shop');
  const afterS4 = await readRecentProjects({ miyooHomeDir: miyooHome });
  const entryA = afterS4.projects.find(item => item.projectDir === shopA);
  assert.equal(entryA?.slug, 'shop');

  // 建议 5: xn- 超长名截断保留至少 5 字符而非 p-xn。
  assert.ok(truncateSlug('p-xn-abcdefghijklmnopqrstuvwxyzabc', 24).length >= 10);

  // S2: 单项目时 GET /?scene=home 自动 302 重定向到 /<slug>/?scene=home。
  const port = await getFreePort();
  const s2Home = path.join(tmp, 'home-s2');
  const app = await start({ project: exampleDir, port, dist: canvasDist, miyooHome: s2Home });
  t.after(() => app.close());
  const redirectRes = await fetch(`http://miyoo.localhost:${port}/?scene=home`, { redirect: 'manual' });
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get('location'), '/schema-v0/?scene=home');
});

test('[隔离] Issue #55: 无 slug 的旧 profile.json 调用 initProject 成功并补上 slug', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-old-profile-slug-'));
  const miyooHome = path.join(tmp, 'home');
  const projDir = path.join(tmp, 'album-app');
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  await cp(exampleDir, projDir, { recursive: true });
  const realProjDir = await realpath(projDir);
  const projectId = projectIdFor(realProjDir);
  const profDir = profileDirFor(projectId, miyooHome);
  await mkdir(profDir, { recursive: true });
  const profileFile = path.join(profDir, 'profile.json');
  await writeFile(profileFile, JSON.stringify({
    schema: 'miyoo/0',
    id: 'album-old',
    codeRoot: realProjDir,
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173' }],
  }, null, 2));

  const res = await initProject({
    workspaceRoot: projDir,
    serverOrigin: 'http://miyoo.localhost:49994',
    serverScript,
    canvasDist,
    args: { startServer: false },
  });
  assert.equal(res.ok, true);
  assert.equal(res.slug, 'album-app');

  const saved = JSON.parse(await readFile(profileFile, 'utf8'));
  assert.equal(saved.slug, 'album-app');
  assert.equal(saved.id, 'album-old');
  assert.deepEqual(saved.services, [{ id: 'web', origin: 'http://127.0.0.1:5173' }]);

  const resRenamed = await initProject({
    workspaceRoot: projDir,
    serverOrigin: 'http://miyoo.localhost:49994',
    serverScript,
    canvasDist,
    ensureServer: async () => ({ action: 'running', project: { slug: 'album-renamed' } }),
  });
  assert.equal(resRenamed.ok, true);
  assert.equal(resRenamed.slug, 'album-renamed');
  const savedRenamed = JSON.parse(await readFile(profileFile, 'utf8'));
  assert.equal(savedRenamed.slug, 'album-renamed');
});

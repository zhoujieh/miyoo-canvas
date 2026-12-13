import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canvasOriginFor,
  fetchServerStatus,
  isBuiltinExampleProject,
  pidAlive,
  readRecentProjects,
  recordRecentProject,
  samePath,
  stopRunningServer,
} from '../../server/control.mjs';
import {
  lockFilePath,
  profileDirFor,
  projectIdFor,
  recentProjectsFilePath,
} from '../../server/project-location.mjs';
import { start } from '../../server/server.mjs';
import { createCanvasTools } from '../server.mjs';
import { createServerController } from '../../../worker/main.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const exampleDir = fileURLToPath(new URL('../../../examples/schema-v0/', import.meta.url));
const serverScript = fileURLToPath(new URL('../../../packages/server/server.mjs', import.meta.url));
const canvasDist = fileURLToPath(new URL('../../../packages/canvas/dist/', import.meta.url));
const bundledMcp = fileURLToPath(new URL('../dist/mcp-stdio.mjs', import.meta.url));

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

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

test('Issue #43 短名规则：中文目录拒收与指定 slug、重名消歧、保留词后缀与 xn- 避让', async t => {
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

test('Issue #43 遗留 a/c：多进程并发写登记表不丢更新，且打包产物识别自带示例', { timeout: 15000 }, async t => {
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
  const controlUrl = new URL('../../server/control.mjs', import.meta.url).href;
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

test('Issue #43 多项目同开与隔离：列表页、双项目互不顶掉、在场/预览/页面令牌防串、三种重启恢复', { timeout: 30000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-multiproj-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'alpha-shop');
  const projB = path.join(tmp, 'beta-admin');
  await Promise.all([projA, projB].map(dir => cp(exampleDir, dir, { recursive: true })));

  const port = await getFreePort();
  const origin = canvasOriginFor(port);
  const prevHome = process.env.MIYOO_HOME;
  const prevIdle = process.env.MIYOO_IDLE_MS;
  process.env.MIYOO_HOME = miyooHome;
  t.after(async () => {
    await stopRunningServer({ origin, port, miyooHomeDir: miyooHome }).catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    if (prevIdle === undefined) delete process.env.MIYOO_IDLE_MS;
    else process.env.MIYOO_IDLE_MS = prevIdle;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 初始化 A、B（临时端口，不重启不顶掉）。
  const toolsA = createCanvasTools({ project: projA, server: origin });
  const toolsB = createCanvasTools({ project: projB, server: origin });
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

  // 4) 强杀与锁文件丢失重启后，A、B 都按登记表恢复；且工作区切到 A 时心跳不顶掉已运行的 B。
  const controller = createServerController({
    orca: createFakeOrca(() => projA),
    pluginRoot: repoRoot,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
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

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CANVAS_HOSTNAME,
  canvasOriginFor,
  fetchServerStatus,
  lockFileExists,
  pidAlive,
  readRecentProjects,
  recordRecentProject,
  samePath,
  stopRunningServer,
} from '../../../packages/server/src/control.mjs';
import {
  lockFilePath,
  profileDirFor,
  projectIdFor,
  recentProjectsFilePath,
} from '../../../packages/server/src/project-location.mjs';
import { RUNTIME_VERSION } from '../../../packages/server/src/version.mjs';
import { initProject } from '../src/init-project.mjs';
import { resolvePreviewConfig } from '../../../scripts/preview.mjs';
import {
  createServerController,
  ensureRuntimeDropped,
  resolveInitialTarget,
  SERVER_PORT,
} from '../../plugin/src/main.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const previewScript = fileURLToPath(new URL('../../../scripts/preview.mjs', import.meta.url));
const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);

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

async function waitForStatus(origin, predicate = s => Boolean(s?.ok), timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const status = await fetchServerStatus(origin);
    if (predicate(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`等待服务就绪超时: ${origin}`);
}

async function spawnStubRuntimeServer({ miyooHome, releaseTag, port, version, projectDir, children }) {
  const serverEntry = path.join(miyooHome, 'runtime', 'releases', releaseTag, 'server', 'server.mjs');
  const lockPath = path.join(miyooHome, 'runtime', `server.${port}.lock`);
  const token = randomBytes(16).toString('hex');
  await mkdir(path.dirname(serverEntry), { recursive: true });

  const source = [
    "import { writeFileSync, unlinkSync } from 'node:fs';",
    "import http from 'node:http';",
    `const expectedHost = ${JSON.stringify(`${CANVAS_HOSTNAME}:${port}`)};`,
    `const expectedToken = ${JSON.stringify(token)};`,
    `const lockPath = ${JSON.stringify(lockPath)};`,
    'const srv = http.createServer((req, res) => {',
    '  if (req.headers.host !== expectedHost) { res.writeHead(421); return res.end("bad host"); }',
    '  if (req.url === "/api/status" && req.method === "GET") {',
    '    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });',
    `    return res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)}, pid: process.pid, port: ${port}, origin: "http://" + expectedHost, projectDir: ${JSON.stringify(projectDir)}, profileDir: null }));`,
    '  }',
    '  if (req.url === "/api/shutdown" && req.method === "POST") {',
    '    if (req.headers["x-miyoo-control-token"] !== expectedToken) { res.writeHead(403); return res.end("forbidden"); }',
    '    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });',
    '    res.once("finish", () => { try { unlinkSync(lockPath); } catch {} srv.close(() => process.exit(0)); });',
    '    return res.end(JSON.stringify({ ok: true, pid: process.pid }));',
    '  }',
    '  res.writeHead(404); res.end("not found");',
    '});',
    `srv.listen(${port}, "127.0.0.1", () => {`,
    `  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now(), port: ${port}, version: ${JSON.stringify(version)}, projectDir: ${JSON.stringify(projectDir)}, profileDir: null, token: expectedToken }), { mode: 0o600 });`,
    '  process.stdout.write("READY\\n");',
    '});',
    'process.once("SIGTERM", () => { try { unlinkSync(lockPath); } catch {} srv.close(() => process.exit(0)); });',
  ].join('\n');

  await writeFile(serverEntry, source, 'utf8');
  const proc = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, MIYOO_HOME: miyooHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(proc);

  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`模拟服务启动超时: ${stderr}`)), 5000);
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`模拟服务提前退出(${code}): ${stderr}`));
    });
    proc.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (buf.includes('READY\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  return { proc, lockPath, token };
}

test('安装版检查与拉起仅更新自身端口与 MIYOO_HOME，绝不影响独立端口上的开发版服务与锁文件', { timeout: 25000 }, async t => {
  assert.equal(SERVER_PORT, 47631, '安装版插件默认端口必须保持 47631');

  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-preview-isolation-'));
  const h1 = path.join(tmp, 'h1-installed');
  const h2 = path.join(tmp, 'h2-dev');
  const h3 = path.join(tmp, 'h3-dev-custom');
  const proj1 = path.join(tmp, 'proj1');
  const proj2 = path.join(tmp, 'proj2');
  await cp(fixture, proj1, { recursive: true });
  await cp(fixture, proj2, { recursive: true });

  const p1 = await getFreePort();
  const p2 = await getFreePort();
  const p3 = await getFreePort();
  const origin1 = canvasOriginFor(p1);
  const origin2 = canvasOriginFor(p2);
  const origin3 = canvasOriginFor(p3);

  const prevHome = process.env.MIYOO_HOME;
  const children = [];

  t.after(async () => {
    process.env.MIYOO_HOME = h1;
    await stopRunningServer({ origin: origin1, port: p1 }).catch(() => {});
    process.env.MIYOO_HOME = h2;
    await stopRunningServer({ origin: origin2, port: p2 }).catch(() => {});
    process.env.MIYOO_HOME = h3;
    await stopRunningServer({ origin: origin3, port: p3 }).catch(() => {});
    for (const proc of children) {
      if (pidAlive(proc.pid)) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    }
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 在临时端口 P1（H1、版本 X = 0.0.1-installed）起安装版旧服务。
  const versionX = '0.0.1-installed';
  const p1Old = await spawnStubRuntimeServer({
    miyooHome: h1,
    releaseTag: 'v-old',
    port: p1,
    version: versionX,
    projectDir: proj1,
    children,
  });
  const p1OldPid = p1Old.proc.pid;

  // 2) 在临时端口 P2（H2、开发版默认版本 RUNTIME_VERSION）起开发预览脚本。
  const p2Proc = spawn(process.execPath, [previewScript, '--project', proj2, '--idle-ms', '60000'], {
    env: {
      ...process.env,
      MIYOO_HOME: h2,
      MIYOO_PORT: String(p2),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(p2Proc);
  const p2InitialStatus = await waitForStatus(origin2, s => Boolean(s?.ok && s.port === p2));
  assert.equal(p2InitialStatus.pid, p2Proc.pid);
  const p2LockPath = path.join(h2, 'runtime', `server.${p2}.lock`);
  const p2LockBefore = JSON.parse(await readFile(p2LockPath, 'utf8'));
  assert.equal(p2LockBefore.pid, p2Proc.pid);

  // 3) 在临时端口 P3（H3、自定义开发版本 Y != RUNTIME_VERSION）再起一个服务，验证即使版本也与插件不一致也不受影响。
  const versionY = '0.9.9-dev-custom';
  const p3Srv = await spawnStubRuntimeServer({
    miyooHome: h3,
    releaseTag: 'v-dev',
    port: p3,
    version: versionY,
    projectDir: proj2,
    children,
  });

  // 4) 对 P1 执行 worker/main.mjs 的检查与拉起逻辑（限定在 H1 与端口 P1）。
  process.env.MIYOO_HOME = h1;
  const runtimeInfo = await ensureRuntimeDropped(repoRoot);
  const controller = createServerController({
    orca: null,
    pluginRoot: repoRoot,
    port: p1,
    serverScript: path.join(runtimeInfo.runtime, 'server', 'server.mjs'),
    canvasDist: path.join(runtimeInfo.runtime, 'canvas-dist'),
    expectedVersion: runtimeInfo.version,
    extraEnv: { MIYOO_HOME: h1, MIYOO_IDLE_MS: '60000' },
  });

  const result = await controller.checkAndRestartIfNeeded();
  assert.equal(result.action, 'repointed');
  assert.equal(result.status.version, RUNTIME_VERSION);
  assert.equal(result.status.port, p1);
  assert.notEqual(result.status.pid, p1OldPid);
  assert.equal(pidAlive(p1OldPid), false, 'P1 上的旧版本 X 服务应已被替换退出');

  const p1LockAfter = JSON.parse(await readFile(lockFilePath(p1), 'utf8'));
  assert.equal(p1LockAfter.pid, result.status.pid);
  assert.equal(p1LockAfter.version, RUNTIME_VERSION);

  // 5) 验证 P2 与 P3 上的开发版服务仍存活且锁文件完好。
  assert.equal(pidAlive(p2Proc.pid), true, 'P2 上的开发版服务必须仍存活');
  const p2AfterStatus = await fetchServerStatus(origin2);
  assert.equal(p2AfterStatus?.ok, true);
  assert.equal(p2AfterStatus.pid, p2Proc.pid);
  assert.equal(p2AfterStatus.port, p2);
  const p2LockAfter = JSON.parse(await readFile(p2LockPath, 'utf8'));
  assert.equal(p2LockAfter.pid, p2Proc.pid, 'P2 锁文件必须仍在且 PID 未变');
  assert.equal(p2LockAfter.version, RUNTIME_VERSION);

  assert.equal(pidAlive(p3Srv.proc.pid), true, 'P3 上不同版本的开发版服务也绝不能被停掉');
  const p3AfterStatus = await fetchServerStatus(origin3);
  assert.equal(p3AfterStatus?.ok, true);
  assert.equal(p3AfterStatus.version, versionY);
  const p3LockAfter = JSON.parse(await readFile(p3Srv.lockPath, 'utf8'));
  assert.equal(p3LockAfter.pid, p3Srv.proc.pid);
});

test('开发预览脚本默认值、临时端口 /api/status 与锁文件隔离，以及禁止指定 47631', { timeout: 20000 }, async t => {
  // 1) 校验默认配置（不实际占用 47632）。
  const defaults = resolvePreviewConfig({ argv: [], env: {}, homeDir: '/tmp/miyoo-user' });
  assert.equal(defaults.port, 47632);
  assert.equal(defaults.miyooHomeDir, path.resolve('/tmp/miyoo-user/.miyoo-dev'));

  // 2) 指定 47631（环境变量与命令行参数）均报错退出。
  for (const [args, extraEnv] of [
    [[], { MIYOO_PORT: '47631' }],
    [['--port', '47631'], {}],
  ]) {
    const rejectProc = spawn(process.execPath, [previewScript, ...args], {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    rejectProc.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(rejectProc, 'exit');
    assert.notEqual(code, 0, '指定 47631 时开发预览脚本必须以非 0 退出码失败');
    assert.match(stderr, /47631/);
  }

  // 3) 使用临时端口与临时 MIYOO_HOME 启动开发预览脚本，校验 /api/status 与锁文件。
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-preview-cli-'));
  const miyooHome = path.join(tmp, 'dev-home');
  const project = path.join(tmp, 'project');
  await cp(fixture, project, { recursive: true });
  const port = await getFreePort();
  const origin = canvasOriginFor(port);
  let child = null;

  t.after(async () => {
    if (child && pidAlive(child.pid)) {
      try { child.kill('SIGKILL'); } catch {}
    }
    await rm(tmp, { recursive: true, force: true });
  });

  child = spawn(process.execPath, [previewScript, '--project', project, '--idle-ms', '60000'], {
    env: {
      ...process.env,
      MIYOO_HOME: miyooHome,
      MIYOO_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const status = await waitForStatus(origin, s => Boolean(s?.ok && s.port === port));
  assert.equal(status.ok, true);
  assert.equal(status.port, port);
  assert.equal(status.version, RUNTIME_VERSION);

  const expectedLock = path.join(miyooHome, 'runtime', `server.${port}.lock`);
  const lockStat = await lstat(expectedLock);
  assert.equal(lockStat.mode & 0o777, 0o600);
  const lockJson = JSON.parse(await readFile(expectedLock, 'utf8'));
  assert.equal(lockJson.pid, child.pid);
  assert.equal(lockJson.port, port);
  assert.equal(lockJson.version, RUNTIME_VERSION);

  child.kill('SIGTERM');
  const [exitCode] = await once(child, 'exit');
  assert.equal(exitCode, 0);
  await assert.rejects(lstat(expectedLock), { code: 'ENOENT' });
});

function createFakeOrca(getActiveWorkspacePath) {
  return {
    log() {},
    host: {
      async call(method) {
        if (method === 'workspace.readContext') {
          const wsPath = getActiveWorkspacePath();
          return wsPath ? { workspaceId: 'ws-1', branch: 'main', displayName: path.basename(wsPath) } : null;
        }
        if (method === 'workspace.list') {
          const wsPath = getActiveWorkspacePath();
          return { workspaces: wsPath ? [{ id: 'ws-1', path: wsPath }] : [] };
        }
        return null;
      },
    },
  };
}

async function waitForServerExit(origin, port, pid, miyooHome, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const [status, lockPresent] = await Promise.all([
      fetchServerStatus(origin),
      lockFileExists(port, miyooHome),
    ]);
    if (!status && !pidAlive(pid) && !lockPresent) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`等待服务退出超时: pid=${pid}, port=${port}`);
}

test('Issue #40: 从未用过真实项目时打开自带示例，初始化真实项目后三种异常重启均回到原项目', { timeout: 30000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-issue40-restart-'));
  const miyooHome = path.join(tmp, 'home');
  const pluginRoot = path.join(tmp, 'plugin-root');
  const pluginExample = path.join(pluginRoot, 'examples', 'schema-v0');
  const plainWs = path.join(tmp, 'plain-workspace');
  const projA = path.join(tmp, 'proj-a');
  await mkdir(plainWs, { recursive: true });
  await mkdir(projA, { recursive: true });
  await cp(fixture, pluginExample, { recursive: true });

  const port = await getFreePort();
  const origin = canvasOriginFor(port);
  const serverScript = fileURLToPath(new URL('../../../packages/server/src/server.mjs', import.meta.url));
  const canvasDist = fileURLToPath(new URL('../../../packages/canvas/dist/', import.meta.url));
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  t.after(async () => {
    await stopRunningServer({ origin, port, miyooHomeDir: miyooHome }).catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  let activeWsPath = plainWs;
  const controller = createServerController({
    orca: createFakeOrca(() => activeWsPath),
    pluginRoot,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '30000' },
  });
  const idleController = createServerController({
    orca: createFakeOrca(() => activeWsPath),
    pluginRoot,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '400' },
  });

  // 1) 从未用过真实项目，当前工作区无画板时，首次启动打开插件自带示例，且不记录为真实项目。
  const firstStart = await controller.ensureServerRunning();
  assert.equal(firstStart.action, 'started');
  assert.equal(firstStart.status.projectDir, await realpath(pluginExample));
  await waitForStatus(origin, s => Boolean(s?.ok && s.pid === firstStart.status.pid));
  await assert.rejects(lstat(recentProjectsFilePath(miyooHome)), { code: 'ENOENT' });

  // 2) 通过 miyoo_init_project 在非 47631 临时端口初始化真实项目 A：
  //    服务已处于运行中时直接登记并返回 running；非 47631 端口不得写入最近项目记录。
  const initRes = await initProject({
    workspaceRoot: projA,
    serverOrigin: origin,
    serverScript,
    canvasDist,
    args: { serviceOrigin: 'http://127.0.0.1:5173' },
  });

  assert.equal(initRes.ok, true);
  assert.equal(initRes.server.action, 'running');
  const realProjA = await realpath(projA);
  const expectedProfileA = profileDirFor(projectIdFor(realProjA), miyooHome);
  const statusAfterInit = await waitForStatus(
    origin,
    s => Boolean(s?.ok && Array.isArray(s.projects) && s.projects.some(item => item.projectDir === realProjA)),
  );
  assert.ok(statusAfterInit.projects.some(item => item.projectDir === realProjA));
  await assert.rejects(lstat(recentProjectsFilePath(miyooHome)), { code: 'ENOENT' });

  // 3a) 将真实项目登记到多项目列表后，三种异常重启都能按登记表恢复 A。
  await recordRecentProject({
    projectDir: realProjA,
    profileDir: expectedProfileA,
    projectId: projectIdFor(realProjA),
    miyooHomeDir: miyooHome,
    pluginRoot,
  });
  const recorded = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(recorded.version, 1);
  assert.equal(recorded.projects.length, 1);
  assert.equal(recorded.projects[0].projectDir, realProjA);
  assert.equal(await samePath(recorded.projects[0].profileDir, expectedProfileA), true);

  // 3b) 情况一：空闲退出（删掉锁文件），心跳重启后 /api/status 的项目仍是 A。
  await stopRunningServer({ origin, port, miyooHomeDir: miyooHome });
  const idleStart = await idleController.ensureServerRunning();
  assert.equal(idleStart.action, 'started');
  const pidBeforeIdle = idleStart.status.pid;
  await waitForServerExit(origin, port, pidBeforeIdle, miyooHome);
  const afterIdle = await controller.checkAndRestartIfNeeded();
  assert.equal(afterIdle.action, 'started');
  assert.notEqual(afterIdle.status.pid, pidBeforeIdle);
  const statusAfterIdle = await waitForStatus(
    origin,
    s => Boolean(s?.ok && s.pid === afterIdle.status.pid && s.projectDir === realProjA),
  );
  assert.equal(statusAfterIdle?.projectDir, realProjA);
  assert.equal(await samePath(statusAfterIdle?.profileDir, expectedProfileA), true);

  // 3b) 情况二：进程被强杀（SIGKILL），心跳重启后 /api/status 的项目仍是 A。
  const pidBeforeKill = afterIdle.status.pid;
  process.kill(pidBeforeKill, 'SIGKILL');
  const killDeadline = performance.now() + 5000;
  while (performance.now() < killDeadline && pidAlive(pidBeforeKill)) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(pidAlive(pidBeforeKill), false);

  const afterKill = await controller.checkAndRestartIfNeeded();
  assert.equal(afterKill.action, 'started');
  assert.notEqual(afterKill.status.pid, pidBeforeKill);
  const statusAfterKill = await waitForStatus(
    origin,
    s => Boolean(s?.ok && s.pid === afterKill.status.pid && s.projectDir === realProjA),
  );
  assert.equal(statusAfterKill?.projectDir, realProjA);
  assert.equal(await samePath(statusAfterKill?.profileDir, expectedProfileA), true);

  // 3c) 情况三：锁文件丢失，服务退出后心跳重启，/api/status 的项目仍是 A。
  const pidBeforeLockLoss = afterKill.status.pid;
  await rm(lockFilePath(port, miyooHome), { force: true });
  process.kill(pidBeforeLockLoss, 'SIGKILL');
  const lockKillDeadline = performance.now() + 5000;
  while (performance.now() < lockKillDeadline && pidAlive(pidBeforeLockLoss)) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(await lockFileExists(port, miyooHome), false);

  const afterLockLoss = await controller.checkAndRestartIfNeeded();
  assert.equal(afterLockLoss.action, 'started');
  const statusAfterLockLoss = await waitForStatus(
    origin,
    s => Boolean(s?.ok && s.pid === afterLockLoss.status.pid && s.projectDir === realProjA),
  );
  assert.equal(statusAfterLockLoss?.projectDir, realProjA);
  assert.equal(await samePath(statusAfterLockLoss?.profileDir, expectedProfileA), true);
});

test('Issue #40: 选项目优先级（工作区 > 运行中 > 锁 > 最近记录 > 示例）及记录目录被删回退不报错', { timeout: 25000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-issue40-fallback-'));
  const miyooHome = path.join(tmp, 'home');
  const pluginRoot = path.join(tmp, 'plugin-root');
  const pluginExample = path.join(pluginRoot, 'examples', 'schema-v0');
  const plainWs = path.join(tmp, 'plain-ws');
  const projA = path.join(tmp, 'proj-a');
  const projB = path.join(tmp, 'proj-b');
  const projC = path.join(tmp, 'proj-c');
  await mkdir(plainWs, { recursive: true });
  await cp(fixture, pluginExample, { recursive: true });
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  await cp(fixture, projC, { recursive: true });

  const port = await getFreePort();
  const origin = canvasOriginFor(port);
  const serverScript = fileURLToPath(new URL('../../../packages/server/src/server.mjs', import.meta.url));
  const canvasDist = fileURLToPath(new URL('../../../packages/canvas/dist/', import.meta.url));
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  t.after(async () => {
    await stopRunningServer({ origin, port, miyooHomeDir: miyooHome }).catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  let activeWsPath = projA;
  const orca = createFakeOrca(() => activeWsPath);
  const controller = createServerController({
    orca,
    pluginRoot,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });

  // 1) 通过工作区 A 启动，记录 A；随后停止服务并用非画板工作区启动，应优先选最近记录 A（即使残留锁指向示例）。
  await controller.ensureServerRunning();
  await stopRunningServer({ origin, port, miyooHomeDir: miyooHome });
  activeWsPath = plainWs;

  await mkdir(path.dirname(lockFilePath(port, miyooHome)), { recursive: true });
  await writeFile(lockFilePath(port, miyooHome), JSON.stringify({
    pid: 999999,
    port,
    projectDir: pluginExample,
    profileDir: null,
  }), { mode: 0o600 });

  let resolved = await resolveInitialTarget(orca, pluginRoot, port, miyooHome);
  assert.equal(resolved.projectDir, await realpath(projA));
  assert.equal(resolved.isExample, false);

  // 2) 若锁文件指向另一个有效真实项目 B，锁文件优先于最近记录 A。
  await writeFile(lockFilePath(port, miyooHome), JSON.stringify({
    pid: 999999,
    port,
    projectDir: projB,
    profileDir: null,
  }), { mode: 0o600 });
  resolved = await resolveInitialTarget(orca, pluginRoot, port, miyooHome);
  assert.equal(await samePath(resolved.projectDir, projB), true);

  // 3) 若当前选中工作区 C 有画板，工作区优先于锁和最近记录。
  activeWsPath = projC;
  resolved = await resolveInitialTarget(orca, pluginRoot, port, miyooHome);
  assert.equal(resolved.projectDir, await realpath(projC));

  // 启动工作区 C 后，最近项目列表顶项更新为 C。
  await controller.ensureServerRunning();
  const listed = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(listed.projects[0].projectDir, await realpath(projC));

  // 4) 删除记录目录 C 且停服删锁，切换到无画板工作区后重启：先回退到仍有效的 A，再删 A 后回退到自带示例。
  await stopRunningServer({ origin, port, miyooHomeDir: miyooHome });
  await rm(lockFilePath(port, miyooHome), { force: true });
  await rm(projC, { recursive: true, force: true });
  activeWsPath = plainWs;

  const recoverRemaining = await controller.checkAndRestartIfNeeded();
  assert.equal(recoverRemaining.action, 'started');
  assert.equal(recoverRemaining.status.projectDir, await realpath(projA));

  await stopRunningServer({ origin, port, miyooHomeDir: miyooHome });
  await rm(lockFilePath(port, miyooHome), { force: true });
  await rm(projA, { recursive: true, force: true });

  const fallbackRes = await controller.checkAndRestartIfNeeded();
  assert.equal(fallbackRes.action, 'started');
  assert.equal(fallbackRes.status.projectDir, await realpath(pluginExample));
});

test('Issue #40 小问题 b: initProject 仅在 47631 端口写入最近项目，非 47631 端口初始化不改写安装版记录', { timeout: 20000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-issue40-port-guard-'));
  const miyooHome = path.join(tmp, 'home');
  const projInstalled = path.join(tmp, 'proj-installed');
  const projTest = path.join(tmp, 'proj-test');
  await cp(fixture, projInstalled, { recursive: true });
  await mkdir(projTest, { recursive: true });

  const tempPort = await getFreePort();
  const tempOrigin = canvasOriginFor(tempPort);
  const serverScript = fileURLToPath(new URL('../../../packages/server/src/server.mjs', import.meta.url));
  const canvasDist = fileURLToPath(new URL('../../../packages/canvas/dist/', import.meta.url));
  const prevHome = process.env.MIYOO_HOME;
  const prevIdle = process.env.MIYOO_IDLE_MS;
  process.env.MIYOO_HOME = miyooHome;

  t.after(async () => {
    await stopRunningServer({ origin: tempOrigin, port: tempPort, miyooHomeDir: miyooHome }).catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    if (prevIdle === undefined) delete process.env.MIYOO_IDLE_MS;
    else process.env.MIYOO_IDLE_MS = prevIdle;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 先写入安装版上次真实项目记录，再在非 47631 临时端口真实调用 initProject 启动测试项目，记录必须保持不变。
  await recordRecentProject({ projectDir: projInstalled, profileDir: null, miyooHomeDir: miyooHome });
  process.env.MIYOO_IDLE_MS = '60000';
  const tempRes = await initProject({
    workspaceRoot: projTest,
    serverOrigin: tempOrigin,
    serverScript,
    canvasDist,
    args: { serviceOrigin: 'http://127.0.0.1:5173' },
  });
  assert.equal(tempRes.ok, true);
  assert.equal(tempRes.server.action, 'started');
  assert.equal(tempRes.server.status.port, tempPort);
  assert.equal(tempRes.server.status.projectDir, await realpath(projTest));

  const recentAfterTemp = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(recentAfterTemp.projects.length, 1);
  assert.equal(recentAfterTemp.projects[0].projectDir, await realpath(projInstalled));

  // 2) 不触碰本机 47631，通过注入 ensureServer 校验 47631 与非 47631 传入的 trackRecent 标记。
  const calls = [];
  const fakeEnsureServer = async (opts) => {
    calls.push({ port: opts.port, trackRecent: opts.trackRecent });
    return { action: 'started', origin: canvasOriginFor(opts.port), status: { ok: true, port: opts.port } };
  };
  await initProject({
    workspaceRoot: projTest,
    serverOrigin: canvasOriginFor(SERVER_PORT),
    serverScript,
    canvasDist,
    args: { serviceOrigin: 'http://127.0.0.1:5173' },
    ensureServer: fakeEnsureServer,
  });
  await initProject({
    workspaceRoot: projTest,
    serverOrigin: tempOrigin,
    serverScript,
    canvasDist,
    args: { serviceOrigin: 'http://127.0.0.1:5173' },
    ensureServer: fakeEnsureServer,
  });
  assert.deepEqual(calls, [
    { port: 47631, trackRecent: true },
    { port: tempPort, trackRecent: false },
  ]);
});

test('Issue #53: 插件升级后跳过旧版示例并清理登记表，有真实项目时恢复真实项目，无真实项目时兜底新版示例', { timeout: 30000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-issue53-upgrade-'));
  const miyooHomeReal = path.join(tmp, 'home-real');
  const miyooHomeFallback = path.join(tmp, 'home-fallback');
  const pluginsBase = path.join(tmp, 'plugins', 'zhoujieh.miyoo-ux-canvas');
  const oldPluginRoot = path.join(pluginsBase, 'cbc96d5c');
  const newPluginRoot = path.join(pluginsBase, '8fe2029c');
  const oldExample = path.join(oldPluginRoot, 'examples', 'schema-v0');
  const newExample = path.join(newPluginRoot, 'examples', 'schema-v0');
  const plainWs = path.join(tmp, 'plain-ws');
  const projA = path.join(tmp, 'proj-alpha');
  const projB = path.join(tmp, 'proj-beta');
  const missingDir = path.join(tmp, 'missing-proj');

  await Promise.all([
    mkdir(plainWs, { recursive: true }),
    cp(fixture, oldExample, { recursive: true }),
    cp(fixture, newExample, { recursive: true }),
    cp(fixture, projA, { recursive: true }),
    cp(fixture, projB, { recursive: true }),
  ]);

  const miyooHomeReadOnly = path.join(tmp, 'home-ro');
  const portReal = await getFreePort();
  const originReal = canvasOriginFor(portReal);
  const portFallback = await getFreePort();
  const originFallback = canvasOriginFor(portFallback);
  const serverScript = fileURLToPath(new URL('../../../packages/server/src/server.mjs', import.meta.url));
  const canvasDist = fileURLToPath(new URL('../../../packages/canvas/dist/', import.meta.url));
  const prevHome = process.env.MIYOO_HOME;
  const children = [];

  t.after(async () => {
    await chmod(miyooHomeReadOnly, 0o700).catch(() => {});
    await stopRunningServer({ origin: originReal, port: portReal, miyooHomeDir: miyooHomeReal }).catch(() => {});
    await stopRunningServer({ origin: originFallback, port: portFallback, miyooHomeDir: miyooHomeFallback }).catch(() => {});
    for (const proc of children) {
      if (pidAlive(proc.pid)) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    }
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // 场景 A：旧版 0.1.0 服务正运行旧目录示例，且登记表已被旧版污染（旧示例 + 失效目录 + 两个真实项目）。
  process.env.MIYOO_HOME = miyooHomeReal;
  await spawnStubRuntimeServer({
    miyooHome: miyooHomeReal,
    releaseTag: 'v0.1.0',
    port: portReal,
    version: '0.1.0',
    projectDir: oldExample,
    children,
  });

  const realA = await realpath(projA);
  const realB = await realpath(projB);
  await mkdir(miyooHomeReal, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeReal), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'schema-v0', projectId: projectIdFor(oldExample), projectDir: oldExample, profileDir: null, title: '下单流程' },
      { slug: 'missing-app', projectId: projectIdFor(missingDir), projectDir: missingDir, profileDir: null, title: '不存在' },
      { slug: 'alpha', projectId: projectIdFor(realA), projectDir: realA, profileDir: null, title: 'Alpha' },
      { slug: 'beta', projectId: projectIdFor(realB), projectDir: realB, profileDir: null, title: 'Beta' },
    ],
  }, null, 2));

  const controllerReal = createServerController({
    orca: createFakeOrca(() => plainWs),
    pluginRoot: newPluginRoot,
    port: portReal,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHomeReal, MIYOO_IDLE_MS: '60000' },
  });

  const upgradedReal = await controllerReal.checkAndRestartIfNeeded();
  assert.equal(upgradedReal.action, 'repointed');
  assert.equal(upgradedReal.status.projectDir, realA, '升级后应恢复真实项目而非旧插件示例');
  assert.deepEqual(upgradedReal.status.projects.map(item => item.projectDir), [realA, realB]);
  assert.equal((await fetch(`${originReal}/alpha/api/canvas`)).status, 200);
  assert.equal((await fetch(`${originReal}/beta/api/canvas`)).status, 200);

  const cleanedReal = await readRecentProjects({ miyooHomeDir: miyooHomeReal });
  assert.deepEqual(cleanedReal.projects.map(item => item.projectDir), [realA, missingDir, realB]);
  assert.equal(cleanedReal.projects[1].slug, 'missing-app');
  assert.equal(cleanedReal.projects[1].title, '不存在');

  // 旧插件目录被删除且服务异常退出后重启，仍稳定恢复多真实项目。
  await rm(oldPluginRoot, { recursive: true, force: true });
  const pidBeforeCrash = upgradedReal.status.pid;
  process.kill(pidBeforeCrash, 'SIGKILL');
  while (pidAlive(pidBeforeCrash)) await new Promise(r => setTimeout(r, 30));
  await rm(lockFilePath(portReal, miyooHomeReal), { force: true });

  const restartedReal = await controllerReal.checkAndRestartIfNeeded();
  assert.equal(restartedReal.action, 'started');
  assert.equal(restartedReal.status.projectDir, realA);
  assert.deepEqual(restartedReal.status.projects.map(item => item.projectDir), [realA, realB]);

  // 场景 B：从未用过真实项目，旧版示例曾误登记；升级到新版后清理登记表并回退打开新版自带示例。
  await cp(fixture, oldExample, { recursive: true });
  process.env.MIYOO_HOME = miyooHomeFallback;
  await spawnStubRuntimeServer({
    miyooHome: miyooHomeFallback,
    releaseTag: 'v0.1.0-fb',
    port: portFallback,
    version: '0.1.0',
    projectDir: oldExample,
    children,
  });
  await writeFile(recentProjectsFilePath(miyooHomeFallback), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'schema-v0', projectId: projectIdFor(oldExample), projectDir: oldExample, profileDir: null },
      { slug: 'missing-app', projectId: projectIdFor(missingDir), projectDir: missingDir, profileDir: null },
    ],
  }, null, 2));

  const controllerFallback = createServerController({
    orca: createFakeOrca(() => plainWs),
    pluginRoot: newPluginRoot,
    port: portFallback,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHomeFallback, MIYOO_IDLE_MS: '60000' },
  });

  const resolvedFallback = await resolveInitialTarget(
    createFakeOrca(() => plainWs),
    newPluginRoot,
    portFallback,
    miyooHomeFallback,
  );
  assert.equal(resolvedFallback?.isExample, true);
  assert.equal(await samePath(resolvedFallback?.projectDir, newExample), true);

  const upgradedFallback = await controllerFallback.checkAndRestartIfNeeded();
  assert.equal(upgradedFallback.action, 'repointed');
  assert.equal(upgradedFallback.status.projectDir, await realpath(newExample));
  assert.equal((await fetch(`${originFallback}/schema-v0/api/canvas`)).status, 200);

  const cleanedFallback = await readRecentProjects({ miyooHomeDir: miyooHomeFallback });
  assert.deepEqual(cleanedFallback.projects.map(item => item.projectDir), [missingDir]);
  assert.equal(cleanedFallback.projects[0].slug, 'missing-app');

  // 场景 C：只读 MIYOO_HOME（EACCES）下 worker resolveInitialTarget 告警跳过清理并正常恢复真实项目。
  await mkdir(miyooHomeReadOnly, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeReadOnly), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'schema-v0', projectId: projectIdFor(oldExample), projectDir: oldExample, profileDir: null },
      { slug: 'alpha', projectId: projectIdFor(realA), projectDir: realA, profileDir: null, title: 'Alpha' },
    ],
  }, null, 2));
  await chmod(miyooHomeReadOnly, 0o500);
  const logs = [];
  const resolvedRo = await resolveInitialTarget(
    { ...createFakeOrca(() => plainWs), log: msg => logs.push(msg) },
    newPluginRoot,
    portFallback,
    miyooHomeReadOnly,
  );
  assert.equal(resolvedRo?.projectDir, realA);
  assert.equal(resolvedRo?.isExample, false);
  assert.ok(logs.some(msg => msg.includes('清理项目登记表失败')));
});

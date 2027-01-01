import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  cleanRecentProjects,
  ensureProjectServer,
  fetchServerStatus,
  findSystemNode,
  hasValidCanvasProject,
  isBuiltinExampleProject,
  isCanvasServerPid,
  matchCanvasServerCommand,
  pidAlive,
  readRecentProjects,
  readServerLock,
  recordRecentProject,
  stopLegacyProbeIfPresent,
  stopRunningServer,
} from '../src/domains/kernel/control.mjs';
import {
  legacyLockFilePath,
  legacyProbeLockFilePath,
  lockFilePath,
  profileDirFor,
  projectIdFor,
  recentProjectsFilePath,
} from '../src/domains/kernel/project-location.mjs';
import { acquireLock, start } from '../src/server.mjs';
import { RUNTIME_VERSION } from '../src/domains/kernel/version.mjs';

const fixture = new URL('./fixtures/schema-v0/', import.meta.url);
const serverScript = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const canvasDist = fileURLToPath(new URL('../../canvas/dist/', import.meta.url));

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

test('[业务] GET /api/status 与受保护 POST /api/shutdown 安全校验及分端口锁文件权限', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-ctrl-'));
  const miyooHome = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  await cp(fixture, project, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  let app = null;
  t.after(async () => {
    await app?.close().catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });
  app = await start({ project, port: 0, lock: true });

  // 锁文件按端口分文件，权限应为 0o600，包含 port、token 与版本。
  const lockPath = lockFilePath(app.port);
  const st = await lstat(lockPath);
  assert.equal(st.mode & 0o777, 0o600);
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(lock.port, app.port);
  assert.equal(lock.version, RUNTIME_VERSION);
  assert.equal(lock.token, app.controlToken);

  // /api/status 返回完整状态，仅放行缺失 Sec-Fetch-Site、same-origin、none，拒绝跨站及代理 Host。
  const statusRes = await fetch(app.origin + '/api/status');
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.ok, true);
  assert.equal(statusBody.version, RUNTIME_VERSION);
  assert.equal(statusBody.pid, process.pid);
  assert.equal(statusBody.port, app.port);
  assert.ok(statusBody.boardCount >= 1);

  assert.equal((await fetch(app.origin + '/api/status', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  assert.equal((await fetch(app.origin + '/api/status', { headers: { 'Sec-Fetch-Site': 'none' } })).status, 200);
  assert.equal((await fetch(app.origin + '/api/status', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(app.origin + '/api/status', { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);

  assert.equal((await fetch(app.origin + '/api/status', { method: 'POST' })).status, 405);
  assert.equal((await fetch(app.origin.replace('miyoo.localhost', 'site.test.miyoo.localhost') + '/api/status')).status, 421);

  // /api/shutdown 安全护栏：拒绝 GET、错 token、带 Origin、以及任何带 Sec-Fetch-Site 的请求。
  assert.equal((await fetch(app.origin + '/api/shutdown')).status, 405);
  assert.equal((await fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': 'wrong-token' },
  })).status, 403);
  assert.equal((await fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, Origin: app.origin },
  })).status, 403);
  for (const fetchSite of ['cross-site', 'same-origin', 'none']) {
    assert.equal((await fetch(app.origin + '/api/shutdown', {
      method: 'POST',
      headers: { 'X-Miyoo-Control-Token': app.controlToken, 'Sec-Fetch-Site': fetchSite },
    })).status, 403);
  }

  // 合法请求关闭服务并释放锁文件。
  const okRes = await fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': app.controlToken },
  });
  assert.equal(okRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 150));
  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });
});

test('[隔离] ensureProjectServer 启停、同项目复用、跨项目安全切换及 PID 身份校验', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-repoint-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-a');
  const projB = path.join(tmp, 'proj-b');
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  const port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  assert.equal(await isCanvasServerPid(process.pid), false);

  t.after(async () => {
    await stopRunningServer({ origin }).catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  const started = await ensureProjectServer({
    projectDir: projA,
    profileDir: null,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(started.action, 'started');
  assert.equal(await isCanvasServerPid(started.status.pid), true);

  const reused = await ensureProjectServer({
    projectDir: projA,
    profileDir: null,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(reused.action, 'running');
  assert.equal(reused.status.pid, started.status.pid);

  const repointed = await ensureProjectServer({
    projectDir: projB,
    profileDir: null,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(repointed.action, 'running');
  assert.equal(repointed.status.pid, started.status.pid);
  assert.ok(repointed.status.projects.some(item => item.projectDir === projB || item.slug === repointed.project?.slug));
});

test('[业务] 进程身份判定精确校验可执行文件与脚本参数位置，且不误杀假进程', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-pidcheck-'));
  const miyooHome = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  await cp(fixture, project, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  // 纯命令行解析矩阵。
  assert.equal(matchCanvasServerCommand({ execPath: '/usr/local/bin/node', argsLine: '/usr/local/bin/node packages/server/src/server.mjs --port 47631' }), true);
  assert.equal(matchCanvasServerCommand({ execPath: '/usr/local/bin/node', argsLine: '/usr/local/bin/node --no-warnings packages/server/dist/server.mjs --port 47631' }), true);
  assert.equal(matchCanvasServerCommand({ execPath: '/usr/local/bin/node', argsLine: '/usr/local/bin/node /home/a/.miyoo/runtime/server/server.mjs' }), true);
  assert.equal(matchCanvasServerCommand({ execPath: '/usr/local/bin/node', argsLine: '/usr/local/bin/node /home/a/.miyoo/runtime/releases/r1/server/server.mjs' }), true);
  assert.equal(matchCanvasServerCommand({ execPath: '/usr/local/bin/node', argsLine: '/usr/local/bin/node -e setTimeout(()=>{},60000) packages/server/src/server.mjs' }), false);
  assert.equal(matchCanvasServerCommand({ execPath: '/usr/local/bin/node', argsLine: '/usr/local/bin/node /tmp/evil.mjs packages/server/src/server.mjs' }), false);
  assert.equal(matchCanvasServerCommand({ execPath: '/usr/bin/vim', argsLine: '/usr/bin/vim packages/server/src/server.mjs' }), false);
  assert.equal(matchCanvasServerCommand({
    execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
    argsLine: '/Applications/Orca.app/Contents/MacOS/Orca /tmp/runtime/server/server.mjs',
    envText: ' ELECTRON_RUN_AS_NODE=1',
  }), true);
  assert.equal(matchCanvasServerCommand({
    execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
    argsLine: '/Applications/Orca.app/Contents/MacOS/Orca /tmp/runtime/server/server.mjs',
    envText: '',
  }), false);

  const children = [];
  let port = null;

  t.after(async () => {
    if (port !== null) {
      await stopRunningServer({ origin: `http://miyoo.localhost:${port}`, port }).catch(() => {});
    }
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch {}
    }
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  const fakeArgsProc = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)', 'packages/server/src/server.mjs'], { stdio: 'ignore' });
  children.push(fakeArgsProc);
  const fakeScriptDir = path.join(tmp, 'evil.mjs');
  await writeFile(fakeScriptDir, 'setTimeout(()=>{}, 60000);\n');
  const fakeSecondArgProc = spawn(process.execPath, [fakeScriptDir, 'packages/server/src/server.mjs'], { stdio: 'ignore' });
  children.push(fakeSecondArgProc);

  // 模拟 Electron + ELECTRON_RUN_AS_NODE。
  const electronBin = path.join(tmp, 'Electron');
  await symlink(process.execPath, electronBin);
  const fakeElectronNoFlag = spawn(electronBin, [fakeScriptDir], { stdio: 'ignore' });
  children.push(fakeElectronNoFlag);
  const fakeElectronNoEnvOnServer = spawn(electronBin, [serverScript, '--port', '0'], { stdio: 'ignore' });
  children.push(fakeElectronNoEnvOnServer);
  const electronRealServer = spawn(electronBin, [serverScript, '--port', '0', '--idle-ms', '60000'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MIYOO_HOME: miyooHome },
    stdio: 'ignore',
  });
  children.push(electronRealServer);

  port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;

  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await isCanvasServerPid(fakeArgsProc.pid), false);
  assert.equal(await isCanvasServerPid(fakeSecondArgProc.pid), false);
  assert.equal(await isCanvasServerPid(fakeElectronNoFlag.pid), false);
  assert.equal(await isCanvasServerPid(fakeElectronNoEnvOnServer.pid), false);
  assert.equal(await isCanvasServerPid(electronRealServer.pid), true, '带 ELECTRON_RUN_AS_NODE=1 的 Electron 画布服务进程应被识别');

  // 把假进程 PID 写入锁文件与旧探针锁，验证不会被误杀，且真画布服务能正常启动并关闭。
  await mkdir(path.dirname(lockFilePath(port)), { recursive: true });
  await writeFile(lockFilePath(port), JSON.stringify({ pid: fakeArgsProc.pid, port }), { mode: 0o600 });
  await writeFile(legacyProbeLockFilePath(), JSON.stringify({ pid: fakeSecondArgProc.pid, port }), { mode: 0o600 });

  const started = await ensureProjectServer({
    projectDir: project,
    profileDir: null,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(started.action, 'started');
  assert.equal(await isCanvasServerPid(started.status.pid), true);
  assert.equal(pidAlive(fakeArgsProc.pid), true, '带 server.mjs 参数的假进程绝不能被误杀');
  assert.equal(pidAlive(fakeSecondArgProc.pid), true, '以 server.mjs 作为第二参数的假脚本绝不能被误杀');

  assert.equal(await stopRunningServer({ origin }), true);
  assert.equal(pidAlive(started.status.pid), false);
  assert.equal(pidAlive(fakeArgsProc.pid), true);
  await assert.rejects(lstat(lockFilePath(port)), { code: 'ENOENT' });
});

test('[业务] 实例锁防死锁、损坏锁恢复、旧锁兼容及同 MIYOO_HOME 多端口互不干扰', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-lock-isolation-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-a');
  const projB = path.join(tmp, 'proj-b');
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const portA = await getFreePort();
  const portB = await getFreePort();
  const originA = `http://miyoo.localhost:${portA}`;
  const originB = `http://miyoo.localhost:${portB}`;
  let unrelated = null;

  t.after(async () => {
    await stopRunningServer({ origin: originA }).catch(() => {});
    await stopRunningServer({ origin: originB }).catch(() => {});
    try { unrelated?.kill('SIGKILL'); } catch {}
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  unrelated = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore' });

  await new Promise(resolve => setTimeout(resolve, 100));
  await mkdir(path.dirname(lockFilePath(portA)), { recursive: true });

  // 1) 锁里写入存活但无关的 PID，acquireLock 与 ensureProjectServer 均应在 3 秒内恢复，不死锁、不杀无关进程。
  await writeFile(lockFilePath(portA), JSON.stringify({ pid: unrelated.pid, startedAt: Date.now() }), { mode: 0o600 });
  const t0 = performance.now();
  const releaseA = await acquireLock(portA, { token: 't1' });
  assert.ok(performance.now() - t0 < 3000, 'acquireLock 应在 3 秒内从无关 PID 锁恢复');
  assert.equal(pidAlive(unrelated.pid), true);
  await releaseA();

  await writeFile(lockFilePath(portA), JSON.stringify({ pid: unrelated.pid, port: portA, startedAt: Date.now() }), { mode: 0o600 });
  const t1 = performance.now();
  const srvA = await ensureProjectServer({
    projectDir: projA,
    profileDir: null,
    port: portA,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.ok(performance.now() - t1 < 3000, 'ensureProjectServer 应在 3 秒内从无关 PID 锁恢复');
  assert.equal(srvA.action, 'started');
  assert.equal(pidAlive(unrelated.pid), true);

  // 2) 旧格式 server.lock（含无关存活 PID 且无 port）存在时，不影响端口 B 启动，也不误杀。
  await writeFile(legacyLockFilePath(), JSON.stringify({ pid: unrelated.pid, startedAt: Date.now() }), { mode: 0o600 });

  // 3) 同一 MIYOO_HOME 下启动端口 B，两端口各持一把锁，关闭 A 绝不影响 B，且即使在 A 上误传 B 的 PID 也不跨端口杀。
  const srvB = await ensureProjectServer({
    projectDir: projB,
    profileDir: null,
    port: portB,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(srvB.action, 'started');
  assert.equal((await readServerLock(portA)).port, portA);
  assert.equal((await readServerLock(portB)).port, portB);

  assert.equal(await stopRunningServer({ origin: originA }), true);
  assert.equal(await fetchServerStatus(originA), null);
  assert.equal((await fetchServerStatus(originB))?.pid, srvB.status.pid, '关闭端口 A 绝不能影响端口 B');
  assert.equal((await readServerLock(portB))?.pid, srvB.status.pid, '端口 B 的锁必须完好保留');
  assert.equal(pidAlive(unrelated.pid), true, '旧 server.lock 中的进程绝不能被终止');

  // 4) 半写入或损坏的锁文件，acquireLock、stopRunningServer 与 ensureProjectServer 均明确恢复且不崩溃。
  await writeFile(lockFilePath(portA), '{"pid": 123', { mode: 0o600 });
  const releaseCorrupt = await acquireLock(portA, { token: 't2' });
  assert.equal((await readServerLock(portA)).pid, process.pid);
  await releaseCorrupt();

  await writeFile(lockFilePath(portA), '', { mode: 0o600 });
  assert.equal(await stopRunningServer({ origin: originA }), true);
  await assert.rejects(lstat(lockFilePath(portA)), { code: 'ENOENT' });

  await writeFile(lockFilePath(portA), '{"broken', { mode: 0o600 });
  const srvARecovered = await ensureProjectServer({
    projectDir: projA,
    profileDir: null,
    port: portA,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(srvARecovered.action, 'started');
});

async function spawnStubStatusServer(cmd, args, children) {
  const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(proc);
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`假服务启动超时: ${stderr}`)), 5000);
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`假服务提前退出(${code}): ${stderr}`));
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

function makeStubServerSource(port, reportedPortExpression) {
  return [
    "import http from 'node:http';",
    'const srv = http.createServer((req, res) => {',
    "  res.writeHead(200, { 'Content-Type': 'application/json' });",
    `  const body = { ok: true, pid: process.pid${reportedPortExpression} };`,
    '  res.end(JSON.stringify(body));',
    '});',
    `srv.listen(${port}, '127.0.0.1', () => process.stdout.write('READY\\n'));`,
  ].join('\n');
}

test('[业务] S2: stopRunningServer 与 stopLegacyProbeIfPresent 校验进程身份、status.port 及旧探针锁 PID，不误杀假进程或跨端口服务', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-s2-'));
  const miyooHome = path.join(tmp, 'home');
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const children = [];
  t.after(async () => {
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch {}
    }
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) stopRunningServer：命令行带 packages/server/src/server.mjs 的假进程监听端口并响应 /api/status，不得被 kill 且返回 false。
  const port1 = await getFreePort();
  const origin1 = `http://miyoo.localhost:${port1}`;
  const fakeSrv = await spawnStubStatusServer(
    process.execPath,
    ['--input-type=module', '-e', makeStubServerSource(port1, `, port: ${port1}`), 'packages/server/src/server.mjs'],
    children,
  );
  assert.equal(await isCanvasServerPid(fakeSrv.pid), false);
  assert.equal(await stopRunningServer({ origin: origin1, port: port1 }), false);
  assert.equal(pidAlive(fakeSrv.pid), true, '假进程即使响应 /api/status 且命令行含 server.mjs 也绝不能被 kill');

  // 2) stopRunningServer：真实脚本路径但 status.port 与目标端口不一致，或非 47631 端口缺少 port 字段，均不得 kill。
  const port2 = await getFreePort();
  const wrongPort = port2 + 1;
  const origin2 = `http://miyoo.localhost:${port2}`;
  const fakeEntryServerDir = path.join(tmp, 'packages/server/src');
  await mkdir(fakeEntryServerDir, { recursive: true });
  const fakeEntryServer = path.join(fakeEntryServerDir, 'server.mjs');
  await writeFile(fakeEntryServer, makeStubServerSource(port2, `, port: ${wrongPort}`), 'utf8');
  const wrongPortSrv = await spawnStubStatusServer(process.execPath, [fakeEntryServer], children);
  assert.equal(await isCanvasServerPid(wrongPortSrv.pid), true);
  assert.equal(await stopRunningServer({ origin: origin2, port: port2 }), false);
  assert.equal(pidAlive(wrongPortSrv.pid), true, 'status.port 与目标端口不一致时绝不能 kill');
  wrongPortSrv.kill('SIGKILL');

  const port2b = await getFreePort();
  const origin2b = `http://miyoo.localhost:${port2b}`;
  const missingPortServer = path.join(fakeEntryServerDir, 'missing-port/packages/server/src/server.mjs');
  await mkdir(path.dirname(missingPortServer), { recursive: true });
  await writeFile(missingPortServer, makeStubServerSource(port2b, ''), 'utf8');
  const noPortSrv = await spawnStubStatusServer(process.execPath, [missingPortServer], children);
  assert.equal(await stopRunningServer({ origin: origin2b, port: port2b }), false);
  assert.equal(pidAlive(noPortSrv.pid), true, '非 47631 端口响应缺少 port 字段时绝不能 kill');
  noPortSrv.kill('SIGKILL');

  // 3) stopLegacyProbeIfPresent：假进程监听 /status 并写在 detached.lock 里，不得被 kill 且返回 false。
  const port3 = await getFreePort();
  const origin3 = `http://miyoo.localhost:${port3}`;
  const fakeProbe = await spawnStubStatusServer(
    process.execPath,
    ['--input-type=module', '-e', makeStubServerSource(port3, `, port: ${port3}`), 'server/probe-server.mjs'],
    children,
  );
  await mkdir(path.dirname(legacyProbeLockFilePath()), { recursive: true });
  await writeFile(legacyProbeLockFilePath(), JSON.stringify({ pid: fakeProbe.pid, port: port3 }), { mode: 0o600 });
  assert.equal(await stopLegacyProbeIfPresent(origin3), false);
  assert.equal(pidAlive(fakeProbe.pid), true, '旧探针分支遇到假进程绝不能 kill');

  // 4) stopLegacyProbeIfPresent：真实 server/probe-server.mjs 路径，校验 status.port 与 detached.lock PID 一致性。
  const port4 = await getFreePort();
  const origin4 = `http://miyoo.localhost:${port4}`;
  const probeDir = path.join(tmp, 'server');
  await mkdir(probeDir, { recursive: true });
  const realProbeScript = path.join(probeDir, 'probe-server.mjs');

  // 4a) status.port 与目标端口不一致 -> 不 kill。
  await writeFile(realProbeScript, makeStubServerSource(port4, `, port: ${port4 + 2}`), 'utf8');
  const mismatchPortProbe = await spawnStubStatusServer(process.execPath, [realProbeScript], children);
  await writeFile(legacyProbeLockFilePath(), JSON.stringify({ pid: mismatchPortProbe.pid, port: port4 }), { mode: 0o600 });
  assert.equal(await stopLegacyProbeIfPresent(origin4), false);
  assert.equal(pidAlive(mismatchPortProbe.pid), true, '旧探针 status.port 与目标端口不一致时绝不能 kill');
  mismatchPortProbe.kill('SIGKILL');

  // 4b) status.port 匹配，但 detached.lock PID 不匹配或缺失 -> 不 kill。
  const port4b = await getFreePort();
  const origin4b = `http://miyoo.localhost:${port4b}`;
  await writeFile(realProbeScript, makeStubServerSource(port4b, `, port: ${port4b}`), 'utf8');
  const validProbe = await spawnStubStatusServer(process.execPath, [realProbeScript], children);
  await writeFile(legacyProbeLockFilePath(), JSON.stringify({ pid: 999999, port: port4b }), { mode: 0o600 });
  assert.equal(await stopLegacyProbeIfPresent(origin4b), false);
  assert.equal(pidAlive(validProbe.pid), true, '旧探针锁 PID 与状态 PID 不一致时绝不能 kill');
  assert.equal(await stopLegacyProbeIfPresent(origin4b), false);
  assert.equal(pidAlive(validProbe.pid), true, '缺失旧探针锁时绝不能 kill');

  // 4c) 探针锁 PID 与端口均匹配且脚本合法 -> 正常终止并删旧锁。
  await writeFile(legacyProbeLockFilePath(), JSON.stringify({ pid: validProbe.pid, port: port4b }), { mode: 0o600 });
  assert.equal(await stopLegacyProbeIfPresent(origin4b), true);
  assert.equal(pidAlive(validProbe.pid), false);
  await assert.rejects(lstat(legacyProbeLockFilePath()), { code: 'ENOENT' });
});

test('[业务] 非默认端口下的服务启停、MIYOO_PORT 自动加锁与旧锁令牌优雅关闭', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-nondefault-'));
  const miyooHome = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  await cp(fixture, project, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;
  let child = null;

  t.after(async () => {
    await stopRunningServer({ origin, port }).catch(() => {});
    if (child && pidAlive(child.pid)) {
      try { child.kill('SIGKILL'); } catch {}
    }
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 通过 MIYOO_PORT 启动 server.mjs（不显式传 --lock），也应自动写入 server.<port>.lock。
  child = spawn(process.execPath, [serverScript, '--project', project, '--idle-ms', '60000'], {
    env: {
      ...process.env,
      MIYOO_HOME: miyooHome,
      MIYOO_PORT: String(port),
      MIYOO_CANVAS_DIST: canvasDist,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let ready = false;
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    const st = await fetchServerStatus(origin);
    if (st?.ok && st.port === port) {
      ready = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(ready, true, '非默认端口服务应正常启动并响应 /api/status');

  const lock = await readServerLock(port);
  assert.equal(lock?.pid, child.pid);
  assert.equal(lock?.port, port);
  assert.equal(lock?.version, RUNTIME_VERSION);

  // 2) 将令牌转移到旧格式 server.lock（移除 server.<port>.lock），stopRunningServer 在非 47631 端口仍可通过控制令牌优雅退出。
  await writeFile(legacyLockFilePath(), JSON.stringify({
    pid: lock.pid,
    port,
    token: lock.token,
  }), { mode: 0o600 });
  await rm(lockFilePath(port));

  assert.equal(await stopRunningServer({ origin, port }), true);
  assert.equal(pidAlive(child.pid), false, '非默认端口携带旧锁令牌时应优雅退出');
});

test('[持久化] 最近真实项目持久化列表去重置顶、跳过内置示例与损坏兜底', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-recent-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-a');
  const projB = path.join(tmp, 'proj-b');
  const fakePluginRoot = path.join(tmp, 'plugin');
  const pluginExample = path.join(fakePluginRoot, 'examples', 'schema-v0');
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  await cp(fixture, pluginExample, { recursive: true });

  const port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;

  t.after(async () => {
    await stopRunningServer({ origin, port, miyooHomeDir: miyooHome }).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 空记录、损坏 JSON 与符号链接文件均安全返回空列表，不抛错。
  assert.deepEqual(await readRecentProjects({ miyooHomeDir: miyooHome }), { version: 1, projects: [] });
  await mkdir(miyooHome, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHome), '{broken-json', 'utf8');
  assert.deepEqual(await readRecentProjects({ miyooHomeDir: miyooHome }), { version: 1, projects: [] });

  // 2) 内置示例不会被记录（包括仓库自带与插件根目录自带示例）。
  const repoExample = fileURLToPath(fixture);
  assert.equal(await isBuiltinExampleProject(repoExample), true);
  assert.equal(await isBuiltinExampleProject(pluginExample, { pluginRoot: fakePluginRoot }), true);
  assert.equal(await isBuiltinExampleProject(projA, { pluginRoot: fakePluginRoot }), false);

  assert.equal(await recordRecentProject({ projectDir: repoExample, miyooHomeDir: miyooHome }), null);
  assert.equal(
    await recordRecentProject({ projectDir: pluginExample, miyooHomeDir: miyooHome, pluginRoot: fakePluginRoot }),
    null,
  );
  assert.deepEqual((await readRecentProjects({ miyooHomeDir: miyooHome })).projects, []);

  // 3) 依次记录 A -> B -> A，应按最近使用置顶去重，保留可扩展列表结构。
  const profileA = profileDirFor(projectIdFor(projA), miyooHome);
  await mkdir(profileA, { recursive: true });
  await writeFile(path.join(profileA, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectIdFor(projA),
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173' }],
  }), 'utf8');

  await recordRecentProject({ projectDir: projA, profileDir: profileA, miyooHomeDir: miyooHome });
  await recordRecentProject({ projectDir: projB, profileDir: null, miyooHomeDir: miyooHome });
  let listed = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(listed.version, 1);
  assert.equal(listed.projects.length, 2);
  assert.equal(listed.projects[0].projectDir, await realpath(projB));
  assert.equal(listed.projects[0].profileDir, null);
  assert.equal(listed.projects[1].projectDir, await realpath(projA));
  assert.equal(listed.projects[1].profileDir, await realpath(profileA));
  assert.ok(listed.projects[0].lastUsedAt);

  await recordRecentProject({ projectDir: projA, profileDir: profileA, miyooHomeDir: miyooHome });
  listed = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(listed.projects.length, 2);
  assert.equal(listed.projects[0].projectDir, await realpath(projA));
  assert.equal(listed.projects[1].projectDir, await realpath(projB));

  // 4) ensureProjectServer 启动真实项目时自动持久化（即使未改全局 process.env.MIYOO_HOME）；trackRecent=false 时不覆盖。
  const started = await ensureProjectServer({
    projectDir: projB,
    profileDir: null,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
  });
  assert.equal(started.action, 'started');
  listed = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(listed.projects[0].projectDir, await realpath(projB));

  const skippedTrack = await ensureProjectServer({
    projectDir: pluginExample,
    profileDir: null,
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
    trackRecent: false,
    pluginRoot: fakePluginRoot,
  });
  assert.equal(skippedTrack.action, 'running');
  listed = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(listed.projects[0].projectDir, await realpath(projB), '打开示例不得覆盖最近真实项目记录');

  // 5) 符号链接形式的 recent-projects.json 读取被忽略且写入时原子替换不跟随符号链接。
  const outsideTarget = path.join(tmp, 'outside.json');
  await writeFile(outsideTarget, 'KEEP_SAFE', 'utf8');
  await rm(recentProjectsFilePath(miyooHome), { force: true });
  await symlink(outsideTarget, recentProjectsFilePath(miyooHome));
  assert.deepEqual(await readRecentProjects({ miyooHomeDir: miyooHome }), { version: 1, projects: [] });
  await recordRecentProject({ projectDir: projA, profileDir: profileA, miyooHomeDir: miyooHome });
  assert.equal(await readFile(outsideTarget, 'utf8'), 'KEEP_SAFE');
  assert.equal((await lstat(recentProjectsFilePath(miyooHome))).isSymbolicLink(), false);
});

test('[业务] Issue #53: 跨版本插件示例识别、启动清理自带示例并保留缺失目录与真实项目', { timeout: 20000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-issue53-srv-'));
  const pluginsBase = path.join(tmp, 'plugins', 'zhoujieh.miyoo-canvas');
  const oldPluginRoot = path.join(pluginsBase, 'cbc96d5c');
  const newPluginRoot = path.join(pluginsBase, '8fe2029c');
  const oldExample = path.join(oldPluginRoot, 'examples', 'schema-v0');
  const newExample = path.join(newPluginRoot, 'examples', 'schema-v0');
  const deletedOldExample = path.join(pluginsBase, '0000aaaa', 'examples', 'schema-v0');
  const customOldRoot = path.join(tmp, 'custom-plugins', 'v1');
  const customNewRoot = path.join(tmp, 'custom-plugins', 'v2');
  const customOldExample = path.join(customOldRoot, 'examples', 'schema-v0');

  const userExampleNamed = path.join(tmp, 'user-repo', 'examples', 'demo');
  const userWithoutAuthor = path.join(tmp, 'plugins', 'miyoo-canvas', 'v1', 'examples', 'my-app');
  const userShortPluginPath = path.join(tmp, 'plugins', 'miyoo-canvas', 'my-proj');
  const otherPluginExample = path.join(tmp, 'plugins', 'other.plugin', 'v1', 'examples', 'demo');
  const mockRepoCheckout = path.join(tmp, 'repo-checkout');
  const userInRepoExamples = path.join(mockRepoCheckout, 'examples', 'user-in-repo');
  const symlinkToPluginExample = path.join(tmp, 'alias-plugin-example');
  const symlinkToCustomExample = path.join(tmp, 'alias-custom-example');
  const symlinkToDeletedOld = path.join(tmp, 'alias-deleted-old');
  const realProjA = path.join(tmp, 'real-alpha');
  const realProjB = path.join(tmp, 'real-beta');
  const missingProj = path.join(tmp, 'external-drive-proj');

  await Promise.all([
    cp(fixture, oldExample, { recursive: true }),
    cp(fixture, newExample, { recursive: true }),
    cp(fixture, customOldExample, { recursive: true }),
    cp(fixture, userExampleNamed, { recursive: true }),
    cp(fixture, userWithoutAuthor, { recursive: true }),
    cp(fixture, userShortPluginPath, { recursive: true }),
    cp(fixture, otherPluginExample, { recursive: true }),
    cp(fixture, userInRepoExamples, { recursive: true }),
    cp(fixture, realProjA, { recursive: true }),
    cp(fixture, realProjB, { recursive: true }),
    mkdir(path.join(mockRepoCheckout, '.git'), { recursive: true }),
  ]);
  await writeFile(path.join(customOldRoot, 'orca-plugin.json'), JSON.stringify({ id: 'miyoo-canvas' }));
  await writeFile(path.join(mockRepoCheckout, 'orca-plugin.json'), JSON.stringify({ id: 'miyoo-canvas' }));
  await symlink(oldExample, symlinkToPluginExample);
  await symlink(customOldExample, symlinkToCustomExample);
  await symlink(deletedOldExample, symlinkToDeletedOld);

  const miyooHomeA = path.join(tmp, 'home-a');
  const miyooHomeB = path.join(tmp, 'home-b');
  const miyooHomeEmpty = path.join(tmp, 'home-empty');
  const miyooHomeReadOnly = path.join(tmp, 'home-ro');
  const apps = [];

  t.after(async () => {
    await chmod(miyooHomeReadOnly, 0o700).catch(() => {});
    for (const app of apps) {
      await app.close().catch(() => {});
    }
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 跨版本完整安装根、软链指向插件示例、含插件清单标记的示例目录均识别为自带示例；
  // 缺少 zhoujieh. 前缀的 plugins/miyoo-canvas 路径与仓库 checkout 下用户项目均不误判。
  assert.equal(await isBuiltinExampleProject(oldExample, { pluginRoot: newPluginRoot }), true);
  assert.equal(await isBuiltinExampleProject(deletedOldExample, { pluginRoot: newPluginRoot }), true);
  assert.equal(await isBuiltinExampleProject(customOldExample, { pluginRoot: customNewRoot }), true);
  assert.equal(await isBuiltinExampleProject(symlinkToPluginExample, { pluginRoot: newPluginRoot }), true);
  assert.equal(await isBuiltinExampleProject(symlinkToCustomExample, { pluginRoot: customNewRoot }), true);
  assert.equal(await isBuiltinExampleProject(symlinkToDeletedOld, { pluginRoot: newPluginRoot }), true);
  assert.equal(await isBuiltinExampleProject(userExampleNamed, { pluginRoot: newPluginRoot }), false);
  assert.equal(await isBuiltinExampleProject(userWithoutAuthor, { pluginRoot: newPluginRoot }), false);
  assert.equal(await isBuiltinExampleProject(userShortPluginPath, { pluginRoot: newPluginRoot }), false);
  assert.equal(await isBuiltinExampleProject(otherPluginExample, { pluginRoot: newPluginRoot }), false);
  assert.equal(await isBuiltinExampleProject(userInRepoExamples, { pluginRoot: mockRepoCheckout }), false);
  assert.equal(await isBuiltinExampleProject(realProjA, { pluginRoot: newPluginRoot }), false);

  // 2) recordRecentProject 拒绝写入旧版本插件示例与软链指向示例；cleanRecentProjects 不凭空新建缺失的登记表。
  assert.equal(
    await recordRecentProject({ projectDir: oldExample, miyooHomeDir: miyooHomeEmpty, pluginRoot: newPluginRoot }),
    null,
  );
  assert.equal(
    await recordRecentProject({ projectDir: symlinkToPluginExample, miyooHomeDir: miyooHomeEmpty, pluginRoot: newPluginRoot }),
    null,
  );
  const emptyClean = await cleanRecentProjects({ miyooHomeDir: miyooHomeEmpty, pluginRoot: newPluginRoot });
  assert.equal(emptyClean.cleaned, false);
  await assert.rejects(lstat(recentProjectsFilePath(miyooHomeEmpty)), { code: 'ENOENT' });

  // 3) 登记表含旧版本示例（存在/已删/软链）、plugins/miyoo-canvas 用户项目、暂时缺失目录与两个真实项目：
  // 启动清理仅永久删除自带示例；缺失目录条目（含 slug/title）保留但在列表/恢复中隐藏；plugins/miyoo-canvas 用户项目保留。
  const realA = await realpath(realProjA);
  const realB = await realpath(realProjB);
  const userNoAuthorReal = await realpath(userWithoutAuthor);
  await mkdir(miyooHomeA, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeA), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'schema-v0', projectId: projectIdFor(oldExample), projectDir: oldExample, profileDir: null, title: '下单流程', lastUsedAt: '2026-12-13T00:00:00.000Z' },
      { slug: 'deleted-old', projectId: projectIdFor(deletedOldExample), projectDir: deletedOldExample, profileDir: null, title: '旧示例', lastUsedAt: '2026-12-12T00:00:00.000Z' },
      { slug: 'alias-old', projectId: projectIdFor(symlinkToPluginExample), projectDir: symlinkToPluginExample, profileDir: null, title: '软链示例', lastUsedAt: '2026-12-11T12:00:00.000Z' },
      { slug: 'gone-app', projectId: projectIdFor(missingProj), projectDir: missingProj, profileDir: null, title: '外接盘项目', lastUsedAt: '2026-12-11T00:00:00.000Z' },
      { slug: 'alpha-custom', projectId: projectIdFor(realA), projectDir: realA, profileDir: null, title: 'Alpha', lastUsedAt: '2026-12-10T00:00:00.000Z' },
      { slug: 'my-app', projectId: projectIdFor(userNoAuthorReal), projectDir: userNoAuthorReal, profileDir: null, title: 'UserPluginPath', lastUsedAt: '2026-12-09T12:00:00.000Z' },
      { slug: 'beta-custom', projectId: projectIdFor(realB), projectDir: realB, profileDir: null, title: 'Beta', lastUsedAt: '2026-12-09T00:00:00.000Z' },
    ],
  }, null, 2));

  const appA = await start({ port: 0, lock: false, miyooHome: miyooHomeA });
  apps.push(appA);

  const cleanedA = await readRecentProjects({ miyooHomeDir: miyooHomeA });
  assert.deepEqual(cleanedA.projects.map(item => item.projectDir), [missingProj, realA, userNoAuthorReal, realB]);
  assert.equal(cleanedA.projects[0].slug, 'gone-app');
  assert.equal(cleanedA.projects[0].title, '外接盘项目');
  assert.equal(cleanedA.projects[1].slug, 'alpha-custom');
  assert.equal(appA.projectDir, realA);

  // 缺失目录在列表与路由中隐藏；写入其他项目时亦不得把暂时缺失目录从登记表删掉。
  const listedA = await (await fetch(appA.origin + '/api/projects')).json();
  assert.deepEqual(listedA.projects.map(item => item.projectDir), [realA, userNoAuthorReal, realB]);
  assert.equal((await fetch(appA.origin + '/alpha-custom/api/canvas')).status, 200);
  assert.equal((await fetch(appA.origin + '/my-app/api/canvas')).status, 200);
  assert.equal((await fetch(appA.origin + '/beta-custom/api/canvas')).status, 200);
  await recordRecentProject({ projectDir: realB, miyooHomeDir: miyooHomeA, pluginRoot: newPluginRoot });
  const afterRecordA = await readRecentProjects({ miyooHomeDir: miyooHomeA });
  assert.ok(afterRecordA.projects.some(item => item.projectDir === missingProj && item.slug === 'gone-app'));

  // 当暂时缺失的目录重新挂载可用后，列表自动按原 slug/title 出现。
  await cp(fixture, missingProj, { recursive: true });
  const listedRestored = await (await fetch(appA.origin + '/api/projects')).json();
  const restoredEntry = listedRestored.projects.find(item => item.slug === 'gone-app');
  assert.ok(restoredEntry, '恢复可用后的目录应自动重新出现在项目列表');
  assert.equal(restoredEntry.title, '外接盘项目');
  assert.equal((await fetch(appA.origin + '/gone-app/api/canvas')).status, 200);
  await rm(missingProj, { recursive: true, force: true });

  // 4) 仅剩旧插件示例与暂时缺失目录（无可用真实项目）时：清理示例并保留缺失目录条目，仍兜底打开自带示例。
  await mkdir(miyooHomeB, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeB), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'schema-v0', projectId: projectIdFor(oldExample), projectDir: oldExample, profileDir: null },
      { slug: 'gone-app', projectId: projectIdFor(missingProj), projectDir: missingProj, profileDir: null, title: '外接盘项目' },
    ],
  }, null, 2));

  const appB = await start({ port: 0, lock: false, miyooHome: miyooHomeB });
  apps.push(appB);

  const cleanedB = await readRecentProjects({ miyooHomeDir: miyooHomeB });
  assert.deepEqual(cleanedB.projects.map(item => item.projectDir), [missingProj]);
  assert.equal(cleanedB.projects[0].slug, 'gone-app');
  const statusB = await (await fetch(appB.origin + '/api/status')).json();
  assert.equal(statusB.projects.length, 1);
  assert.equal(statusB.projects[0].slug, 'schema-v0');
  const redirectB = await fetch(appB.origin + '/?scene=home', { redirect: 'manual' });
  assert.equal(redirectB.status, 302);
  assert.equal(redirectB.headers.get('location'), '/schema-v0/?scene=home');

  // 5) EACCES（只读 MIYOO_HOME）下 cleanRecentProjects 失败仅告警并继续启动，start() 不抛错。
  await mkdir(miyooHomeReadOnly, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeReadOnly), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'schema-v0', projectId: projectIdFor(oldExample), projectDir: oldExample, profileDir: null },
      { slug: 'alpha-ro', projectId: projectIdFor(realA), projectDir: realA, profileDir: null, title: 'AlphaRO' },
    ],
  }, null, 2));
  await chmod(miyooHomeReadOnly, 0o500);

  const appRo = await start({ port: 0, lock: false, miyooHome: miyooHomeReadOnly });
  apps.push(appRo);
  assert.equal(appRo.projectDir, realA);
  const listedRo = await (await fetch(appRo.origin + '/api/projects')).json();
  assert.deepEqual(listedRo.projects.map(item => item.projectDir), [realA]);
});

test('[业务] Issue #108: 默认过滤无有效 canvas/canvas.json 的空壳目录，保留空画板真实项目与内置示例兜底', { timeout: 20000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-issue108-srv-'));
  const miyooHomeA = path.join(tmp, 'home-a');
  const miyooHomeB = path.join(tmp, 'home-b');
  const emptyShellDir = path.join(tmp, 'shell-repo');
  const brokenCanvasDir = path.join(tmp, 'broken-canvas');
  const validEmptyScenesDir = path.join(tmp, 'valid-empty-scenes');
  const realProj = path.join(tmp, 'real-proj');

  await mkdir(emptyShellDir, { recursive: true });
  await writeFile(path.join(emptyShellDir, 'package.json'), '{"name":"shell-repo"}\n', 'utf8');

  await mkdir(path.join(brokenCanvasDir, 'canvas'), { recursive: true });
  await writeFile(path.join(brokenCanvasDir, 'canvas', 'canvas.json'), '{broken-json', 'utf8');

  await mkdir(path.join(validEmptyScenesDir, 'canvas'), { recursive: true });
  await writeFile(
    path.join(validEmptyScenesDir, 'canvas', 'canvas.json'),
    JSON.stringify({ schema: 'miyoo/0', title: 'EmptyScenes', scenes: [] }),
    'utf8',
  );

  await cp(fixture, realProj, { recursive: true });

  const apps = [];
  t.after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) hasValidCanvasProject 识别有效/空画板/空壳/损坏目录；ensureProjectServer 不将空壳或损坏目录写入 recent-projects.json
  assert.equal(await hasValidCanvasProject(emptyShellDir), false);
  assert.equal(await hasValidCanvasProject(brokenCanvasDir), false);
  assert.equal(await hasValidCanvasProject(validEmptyScenesDir), true);
  assert.equal(await hasValidCanvasProject(realProj), true);

  const shellPort = await getFreePort();
  const shellOrigin = `http://miyoo.localhost:${shellPort}`;
  t.after(async () => {
    await stopRunningServer({ origin: shellOrigin, port: shellPort, miyooHomeDir: miyooHomeA }).catch(() => {});
  });
  await ensureProjectServer({
    projectDir: emptyShellDir,
    profileDir: null,
    port: shellPort,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHomeA, MIYOO_IDLE_MS: '60000' },
  });
  await stopRunningServer({ origin: shellOrigin, port: shellPort, miyooHomeDir: miyooHomeA }).catch(() => {});
  assert.deepEqual((await readRecentProjects({ miyooHomeDir: miyooHomeA })).projects, []);

  // 2) recent-projects.json 历史遗留空壳与损坏项目时，/api/projects 默认过滤；有效空画板项目与真实项目正常返回
  const shellReal = await realpath(emptyShellDir);
  const brokenReal = await realpath(brokenCanvasDir);
  const emptyScenesReal = await realpath(validEmptyScenesDir);
  const realProjReal = await realpath(realProj);

  await mkdir(miyooHomeA, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeA), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'shell-repo', projectId: projectIdFor(shellReal), projectDir: shellReal, profileDir: null, title: 'ShellRepo' },
      { slug: 'broken-canvas', projectId: projectIdFor(brokenReal), projectDir: brokenReal, profileDir: null, title: 'BrokenCanvas' },
      { slug: 'empty-scenes', projectId: projectIdFor(emptyScenesReal), projectDir: emptyScenesReal, profileDir: null, title: 'EmptyScenes' },
      { slug: 'real-proj', projectId: projectIdFor(realProjReal), projectDir: realProjReal, profileDir: null, title: 'RealProj' },
    ],
  }, null, 2));

  const appA = await start({ port: 0, lock: false, miyooHome: miyooHomeA });
  apps.push(appA);

  const listedA = await (await fetch(appA.origin + '/api/projects')).json();
  assert.deepEqual(
    listedA.projects.map(item => ({ slug: item.slug, boardCount: item.boardCount })),
    [
      { slug: 'empty-scenes', boardCount: 0 },
      { slug: 'real-proj', boardCount: listedA.projects[1]?.boardCount },
    ],
  );
  assert.ok(listedA.projects[1].boardCount > 0);

  // 3) 运行中删除某个项目的 canvas/canvas.json 后，再次请求 /api/projects 立即隐藏
  await rm(path.join(realProjReal, 'canvas', 'canvas.json'));
  const listedAfterDelete = await (await fetch(appA.origin + '/api/projects')).json();
  assert.deepEqual(listedAfterDelete.projects.map(item => item.slug), ['empty-scenes']);

  // 4) 仅剩空壳目录（无有效真实项目）时，内置示例兜底正常
  await mkdir(miyooHomeB, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeB), JSON.stringify({
    version: 1,
    projects: [
      { slug: 'shell-repo', projectId: projectIdFor(shellReal), projectDir: shellReal, profileDir: null, title: 'ShellRepo' },
    ],
  }, null, 2));

  const appB = await start({ port: 0, lock: false, miyooHome: miyooHomeB });
  apps.push(appB);

  const listedB = await (await fetch(appB.origin + '/api/projects')).json();
  assert.equal(listedB.projects.length, 1);
  assert.equal(listedB.projects[0].slug, 'schema-v0');
  const redirectB = await fetch(appB.origin + '/?scene=home', { redirect: 'manual' });
  assert.equal(redirectB.status, 302);
  assert.equal(redirectB.headers.get('location'), '/schema-v0/?scene=home');
});

test('[业务] control：Bun AOT 宿主与非 node execPath 时 findSystemNode 查系统 node 且绝不回退 orca-runtime（#217）', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-find-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeBinDir = path.join(root, 'bin');
  await mkdir(fakeBinDir, { recursive: true });
  const fakeNode = path.join(fakeBinDir, 'node');
  await writeFile(fakeNode, '#!/bin/sh\necho v24.1.0\n', 'utf8');
  await chmod(fakeNode, 0o755);

  const orcaRuntime = '/Applications/Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime';

  // 标准 Node 直接复用 execPath
  const standard = findSystemNode({
    execPath: '/usr/local/bin/node',
    versions: {},
    env: { PATH: '' },
    checkExecutable: () => false,
  });
  assert.deepEqual(standard, { cmd: '/usr/local/bin/node', env: {}, how: 'execPath' });

  // electron 为空但 execPath 为 orca-runtime：必须查找系统 node
  const byExecPath = findSystemNode({
    execPath: orcaRuntime,
    versions: {},
    env: { PATH: fakeBinDir },
  });
  assert.equal(byExecPath.cmd, fakeNode);
  assert.deepEqual(byExecPath.env, {});

  // versions.bun 存在即使 execPath 名为 node：也必须查找系统 node
  const byBunVersion = findSystemNode({
    execPath: '/opt/fake/node',
    versions: { bun: '1.2.0' },
    env: { PATH: fakeBinDir },
  });
  assert.equal(byBunVersion.cmd, fakeNode);
  assert.deepEqual(byBunVersion.env, {});

  // Bun AOT 宿主找不到系统 node 时抛清晰错误，绝不回退 orca-runtime
  assert.throws(
    () => findSystemNode({
      execPath: orcaRuntime,
      versions: { bun: '1.2.0' },
      env: { PATH: '' },
      checkExecutable: () => false,
    }),
    /未找到系统 node 可执行文件/,
  );

  // Electron 宿主找不到系统 node 时允许回退 ELECTRON_RUN_AS_NODE=1
  const electronFallback = findSystemNode({
    execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
    versions: { electron: '35.0.0' },
    env: { PATH: '' },
    checkExecutable: () => false,
  });
  assert.deepEqual(electronFallback, {
    cmd: '/Applications/Orca.app/Contents/MacOS/Orca',
    env: { ELECTRON_RUN_AS_NODE: '1' },
    how: 'execPath+ELECTRON_RUN_AS_NODE',
  });
});

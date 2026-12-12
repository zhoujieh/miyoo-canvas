import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CANVAS_HOSTNAME,
  canvasOriginFor,
  fetchServerStatus,
  pidAlive,
  stopRunningServer,
} from '../../../packages/server/control.mjs';
import { lockFilePath } from '../../../packages/server/project-location.mjs';
import { RUNTIME_VERSION } from '../../../packages/server/version.mjs';
import { resolvePreviewConfig } from '../../../scripts/preview.mjs';
import { createServerController, ensureRuntimeDropped, SERVER_PORT } from '../../../worker/main.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const previewScript = fileURLToPath(new URL('../../../scripts/preview.mjs', import.meta.url));
const fixture = new URL('../../../examples/schema-v0/', import.meta.url);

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

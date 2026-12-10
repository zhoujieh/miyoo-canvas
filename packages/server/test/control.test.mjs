import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureProjectServer, isCanvasServerPid, readServerLock, stopRunningServer } from '../control.mjs';
import { start } from '../server.mjs';
import { RUNTIME_VERSION } from '../version.mjs';

const fixture = new URL('../../../examples/schema-v0/', import.meta.url);
const serverScript = fileURLToPath(new URL('../server.mjs', import.meta.url));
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

test('GET /api/status 与受保护 POST /api/shutdown 安全校验及锁文件权限', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-ctrl-'));
  const miyooHome = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  await cp(fixture, project, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const app = await start({ project, port: 0, lock: true });
  t.after(async () => {
    await app.close().catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // 锁文件权限应为 0o600，包含 token 与版本。
  const lockPath = path.join(miyooHome, 'runtime', 'server.lock');
  const st = await lstat(lockPath);
  assert.equal(st.mode & 0o777, 0o600);
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(lock.version, RUNTIME_VERSION);
  assert.equal(lock.token, app.controlToken);

  // /api/status 返回完整状态，并拒绝错误方法与代理 Host。
  const statusRes = await fetch(app.origin + '/api/status');
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.ok, true);
  assert.equal(statusBody.version, RUNTIME_VERSION);
  assert.equal(statusBody.pid, process.pid);
  assert.ok(statusBody.boardCount >= 1);

  assert.equal((await fetch(app.origin + '/api/status', { method: 'POST' })).status, 405);
  assert.equal((await fetch(app.origin.replace('canvas.localhost', 'site--test.canvas.localhost') + '/api/status')).status, 421);

  // /api/shutdown 安全护栏：拒绝 GET、错 token、无 token、带 Origin。
  assert.equal((await fetch(app.origin + '/api/shutdown')).status, 405);
  assert.equal((await fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': 'wrong-token' },
  })).status, 403);
  assert.equal((await fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, Origin: app.origin },
  })).status, 403);

  // 合法请求关闭服务并释放锁文件。
  const okRes = await fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': app.controlToken },
  });
  assert.equal(okRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 150));
  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });
});

test('ensureProjectServer 启停、同项目复用、跨项目安全切换及 PID 身份校验', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-srv-repoint-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-a');
  const projB = path.join(tmp, 'proj-b');
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  const port = await getFreePort();
  const origin = `http://canvas.localhost:${port}`;
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  // 当前测试 runner 进程不是画布服务，PID 身份校验必须返回 false。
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
  assert.equal(repointed.action, 'repointed');
  assert.notEqual(repointed.status.pid, started.status.pid);
  assert.equal(repointed.status.projectDir, (await readServerLock()).projectDir);
});

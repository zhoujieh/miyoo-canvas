import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ensureProjectServer,
  localRequest,
  pidAlive,
  readRecentProjects,
  recordRecentProject,
  stopRunningServer,
} from '../src/domains/kernel/control.mjs';
import { lockFilePath } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';

const fixture = fileURLToPath(new URL('./fixtures/schema-v0/', import.meta.url));
const serverScript = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const canvasDist = fileURLToPath(new URL('../../canvas/dist/', import.meta.url));

async function getFreePort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const addr = srv.address();
  await new Promise(resolve => srv.close(resolve));
  return addr.port;
}

test('[业务] #297 stopRunningServer 绝不删除存活画布进程的锁文件', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-lock-alive-guard-'));
  const miyooHome = path.join(tmp, 'home');
  const fakeScript = path.join(tmp, 'packages', 'server', 'src', 'server.mjs');
  await mkdir(path.dirname(fakeScript), { recursive: true });
  // 模拟命令行匹配 packages/server/src/server.mjs 但不响应 /api/status（等价事件循环繁忙/超时）的存活画布进程
  await writeFile(fakeScript, 'setTimeout(() => {}, 60000);\n', 'utf8');

  const port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;
  const proc = spawn(process.execPath, [fakeScript, '--port', String(port)], { stdio: 'ignore' });

  t.after(async () => {
    try { proc.kill('SIGKILL'); } catch {}
    await rm(tmp, { recursive: true, force: true });
  });

  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(pidAlive(proc.pid), true);

  const lockPath = lockFilePath(port, miyooHome);
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ pid: proc.pid, port, token: 'alive-token' }), { mode: 0o600 });

  const stopped = await stopRunningServer({ origin, port, miyooHomeDir: miyooHome });
  assert.equal(stopped, false);
  assert.equal(pidAlive(proc.pid), true, '存活画布进程不得被杀掉');
  const afterLock = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(afterLock.pid, proc.pid, '存活画布进程的锁文件绝不能被误删');
  assert.equal(afterLock.token, 'alive-token');
});

test('[业务] #297 /api/projects/register 锁丢失原子自愈与反向 403 拦截及 ensureProjectServer 防半提交', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-lock-heal-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-a');
  const projB = path.join(tmp, 'proj-b');
  const projC = path.join(tmp, 'proj-c');
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  await cp(fixture, projC, { recursive: true });

  const port = await getFreePort();
  const app = await start({
    project: projA,
    port,
    lock: true,
    miyooHome,
  });

  t.after(async () => {
    await app.close().catch(() => {});
    await stopRunningServer({ origin: app.origin, port, miyooHomeDir: miyooHome }).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  });

  const lockPath = lockFilePath(port, miyooHome);

  // 1) 反向：锁文件存在但令牌错误 → 403
  const wrongTokenRes = await localRequest(app.origin, '/api/projects/register', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': 'wrong-token' },
    body: { projectDir: projB },
  });
  assert.equal(wrongTokenRes.status, 403);

  // 2) 反向：即使锁文件已 ENOENT 丢失，带浏览器 Origin 请求头仍必须返回 403 且不得补写锁
  await rm(lockPath, { force: true });
  const browserOriginRes = await localRequest(app.origin, '/api/projects/register', {
    method: 'POST',
    headers: { Origin: 'http://evil.example' },
    body: { projectDir: projB },
  });
  assert.equal(browserOriginRes.status, 403);
  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });

  // 3) 正向 A：锁文件丢失但项目已在 recent-projects.json → 原子补写 0o600 锁并返回 200 (lockHealed: true)
  await recordRecentProject({ projectDir: projB, slug: 'proj-b', miyooHomeDir: miyooHome });
  const healedRes = await localRequest(app.origin, '/api/projects/register', {
    method: 'POST',
    body: { projectDir: projB },
  });
  assert.equal(healedRes.status, 200);
  assert.equal(healedRes.json?.ok, true);
  assert.equal(healedRes.json?.lockHealed, true);
  assert.equal(healedRes.json?.project?.slug, 'proj-b');

  const healedStat = await lstat(lockPath);
  assert.equal(healedStat.mode & 0o777, 0o600);
  const healedLock = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(healedLock.token, app.controlToken);
  assert.equal(healedLock.pid, process.pid);

  // 4) 正向 B：锁文件再次丢失且项目 C 尚未在 recent-projects.json → ensureProjectServer 自动自愈锁重试登记收敛成功
  await rm(lockPath, { force: true });
  const ensured = await ensureProjectServer({
    projectDir: projC,
    slug: 'proj-c',
    port,
    serverScript,
    canvasDist,
    extraEnv: { MIYOO_HOME: miyooHome },
  });
  assert.equal(ensured.action, 'running');
  assert.equal(ensured.project?.slug, 'proj-c');
  const recentAfter = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.ok(recentAfter.projects.some(item => item.slug === 'proj-c'));
});

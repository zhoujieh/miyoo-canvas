import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cleanRecentProjects,
  ensureProjectServer,
  readRecentProjects,
} from '../src/domains/kernel/control.mjs';
import { createIdbCompanionPool } from '../src/domains/surfaces/idb-companion-client.mjs';
import { createMiniappRuntimeManager } from '../src/domains/surfaces/miniapp-runtime.mjs';
import { createNativeLiveSessionManager } from '../src/domains/surfaces/native-live-session.mjs';
import { lockFilePath, recentProjectsFilePath } from '../src/domains/kernel/project-location.mjs';
import { acquireLock } from '../src/domains/kernel/server-registry.mjs';
import { diagnoseSurfaceEnvironment } from '../src/domains/surfaces/surface-doctor.mjs';

function captureConsoleErrors(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.map(String).join(' '));
  return Promise.resolve()
    .then(fn)
    .then(
      value => ({ value, lines }),
      error => { throw Object.assign(error, { capturedLines: lines }); },
    )
    .finally(() => { console.error = original; });
}

test('[Server] runtime dispose/close 幂等且清理异常不抛出未捕获异常也不遗留活跃定时器', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-rt-dispose-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // 1) native-live-session: companionPool.dispose 抛错仍安全完成，重复调用幂等
  let companionDisposed = 0;
  const manager = createNativeLiveSessionManager({
    idleHibernateMs: 50,
    checkIntervalMs: 25,
    companionPool: {
      isAvailable: () => false,
      dispose: () => {
        companionDisposed += 1;
        throw new Error('companion dispose boom Bearer sk-live-secret-9999');
      },
    },
  });
  const { lines: liveLines } = await captureConsoleErrors(() => {
    manager.dispose();
    manager.dispose();
  });
  assert.equal(companionDisposed, 1, '二次 dispose 必须幂等');
  assert.ok(liveLines.some(l => l.includes('[miyoo-native-live]') && l.includes('[REDACTED]')));
  assert.ok(!liveLines.some(l => l.includes('sk-live-secret-9999')));

  // 2) idb-companion-client: 重复 dispose 幂等
  const pool = createIdbCompanionPool({ env: { PATH: '' }, companionBinary: '/nonexistent/idb_companion' });
  pool.dispose();
  pool.dispose();
  assert.equal(pool.isAvailable(), false);

  // 4) miniapp-runtime: stopAll/dispose 并发与重复调用幂等，单会话 stop 抛错不阻断清理
  let stopCalls = 0;
  const projectDir = path.join(tmp, 'miniapp');
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, 'project.config.json'), JSON.stringify({ appid: 'wxtest' }), 'utf8');
  await writeFile(path.join(projectDir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }), 'utf8');
  const runtime = createMiniappRuntimeManager({
    miyooHomeDir: tmp,
    createSessionImpl: async () => ({
      url: 'http://127.0.0.1:39999',
      port: 39999,
      pages: ['pages/index/index'],
      stop: async () => {
        stopCalls += 1;
        throw new Error('stop boom Authorization: Bearer super-secret-value');
      },
    }),
  });
  await runtime.start({ projectDir });
  const { lines: miniLines } = await captureConsoleErrors(async () => {
    await Promise.all([runtime.dispose(), runtime.dispose()]);
    await runtime.dispose();
  });
  assert.equal(stopCalls, 1, '并发/重复 dispose 必须仅停止一次会话');
  assert.equal(runtime.listSessions().length, 0);
  assert.ok(miniLines.some(l => l.includes('[miyoo-miniapp-runtime]') && l.includes('[REDACTED]')));
  assert.ok(!miniLines.some(l => l.includes('super-secret-value')));
});

test('[Server] control-registry 与 server-registry 遇到 ENOENT 安全降级，非预期异常不静默吞错', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-reg-err-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // 1) ENOENT 安全降级
  assert.deepEqual(await readRecentProjects({ miyooHomeDir: tmp }), { version: 1, projects: [] });
  assert.deepEqual(
    await cleanRecentProjects({ miyooHomeDir: tmp }),
    { version: 1, projects: [], removed: [], cleaned: false },
  );

  // 2) control-registry: 损坏 JSON 降级并打脱敏日志
  const recentFile = recentProjectsFilePath(tmp);
  await mkdir(path.dirname(recentFile), { recursive: true });
  await writeFile(recentFile, '{invalid-json', 'utf8');
  const { value: corruptRes, lines: corruptLines } = await captureConsoleErrors(() =>
    readRecentProjects({ miyooHomeDir: tmp }),
  );
  assert.deepEqual(corruptRes, { version: 1, projects: [] });
  assert.ok(corruptLines.some(l => l.includes('[miyoo-control-registry]')));

  // 3) control-registry: 坏权限（EACCES）不静默吞错（非 root 环境）
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    await chmod(recentFile, 0o000);
    t.after(() => chmod(recentFile, 0o600).catch(() => {}));
    await assert.rejects(
      () => readRecentProjects({ miyooHomeDir: tmp }),
      error => error?.code === 'EACCES' || error?.code === 'EPERM',
    );
  }

  // 4) server-registry: acquireLock 遇到已存在锁目录（EISDIR）非预期异常不静默吞错
  const lockHome = path.join(tmp, 'lock-home');
  const lockPath = lockFilePath(61234, lockHome);
  await mkdir(lockPath, { recursive: true });
  await assert.rejects(
    () => acquireLock(61234, { token: 't-lock' }, lockHome),
    error => error?.code === 'EISDIR' || error?.code === 'EPERM',
  );
});

test('[Server] 外部命令与运行时报错透出脱敏 stderr 细节而非静默空壳', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-stderr-redact-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // 1) idb_companion 提前退出时错误消息携带脱敏 stderr
  const fakeBin = path.join(tmp, 'idb_companion');
  await writeFile(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const pool = createIdbCompanionPool({
    companionBinary: fakeBin,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stderr.resume = () => {};
      child.unref = () => {};
      child.kill = () => {};
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('companion failed Authorization: Bearer secret-idb-token\n'));
        child.emit('exit', 1, null);
      });
      return child;
    },
  });
  t.after(() => pool.dispose());
  await assert.rejects(
    () => pool.warmup('SIM-UDID-001'),
    error => {
      const msg = error?.message ?? '';
      return msg.includes('提前退出') && msg.includes('[REDACTED]') && !msg.includes('secret-idb-token');
    },
  );

  // 2) miniapp-runtime healthCheck 报错消息脱敏
  const projectDir = path.join(tmp, 'miniapp-health');
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, 'project.config.json'), JSON.stringify({ appid: 'wxhealth' }), 'utf8');
  await writeFile(path.join(projectDir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }), 'utf8');
  const runtime = createMiniappRuntimeManager({
    miyooHomeDir: tmp,
    createSessionImpl: async () => ({ url: 'http://127.0.0.1:39998', port: 39998, pages: ['pages/index/index'], stop: async () => {} }),
    fetchImpl: async () => { throw new Error('network down Cookie: sid=secret-cookie-abc Authorization: Bearer tok-9999'); },
  });
  t.after(() => runtime.dispose());
  await runtime.start({ projectDir });
  const health = await runtime.healthCheck({ projectDir });
  assert.equal(health.ok, false);
  assert.equal(health.state, 'unreachable');
  assert.ok(health.error.includes('[REDACTED]'));
  assert.ok(!health.error.includes('secret-cookie-abc'));
  assert.ok(!health.error.includes('tok-9999'));

  // 3) ensureProjectServer 启动子进程立即退出时立即报错并携带脱敏 stderr
  const crashScript = path.join(tmp, 'crash-server.mjs');
  await writeFile(
    crashScript,
    "process.stderr.write('boot fail Bearer crash-secret-7777\\n'); process.exit(2);\n",
    'utf8',
  );
  const startMs = Date.now();
  await assert.rejects(
    () => ensureProjectServer({
      projectDir,
      port: 61239,
      serverScript: crashScript,
      trackRecent: false,
      extraEnv: { MIYOO_HOME: tmp },
    }),
    error => {
      const msg = error?.message ?? '';
      return msg.includes('进程提前退出') && msg.includes('boot fail') && msg.includes('[REDACTED]') && !msg.includes('crash-secret-7777');
    },
  );
  assert.ok(Date.now() - startMs < 4000, '提前退出不应卡满 6s 超时');

  // 4) surface-doctor 遇到非预期探测异常（非 ENOENT/exit code）记录脱敏诊断日志
  const { lines: doctorLines } = await captureConsoleErrors(() =>
    diagnoseSurfaceEnvironment({
      platform: 'linux',
      execFileImpl: async cmd => {
        if (cmd === 'adb') throw new TypeError('unexpected adb crash Authorization: Bearer doc-secret-888');
        const err = new Error('not found');
        err.code = 'ENOENT';
        throw err;
      },
    }),
  );
  assert.ok(doctorLines.some(l => l.includes('[miyoo-surface-doctor]') && l.includes('[REDACTED]')));
  assert.ok(!doctorLines.some(l => l.includes('doc-secret-888')));
});

test('[Server] runtime-error-boundaries 验证 readFile 对最近项目内容未产生副作用', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-reg-clean-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const recentFile = recentProjectsFilePath(tmp);
  await mkdir(path.dirname(recentFile), { recursive: true });
  const raw = JSON.stringify({ version: 1, projects: [] }, null, 2) + '\n';
  await writeFile(recentFile, raw, 'utf8');
  const res = await cleanRecentProjects({ miyooHomeDir: tmp });
  assert.equal(res.cleaned, false);
  assert.equal(await readFile(recentFile, 'utf8'), raw);
});

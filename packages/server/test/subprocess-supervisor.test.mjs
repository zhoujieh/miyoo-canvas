import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pidAlive } from '@miyoo/schema/host';
import { createSubprocessSupervisor } from '../src/domains/kernel/subprocess-supervisor.mjs';
import { createDomainServiceContainer, defineDomain } from '../src/domains/service-container.mjs';

/**
 * 启动一个会再派生孙子进程的常驻 Node 子进程，并在 stdout 打印两者 PID 供断言 0 残留。
 */
const CHILD_WITH_GRANDCHILD_SCRIPT = `
const { spawn } = require('node:child_process');
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
console.log(JSON.stringify({ pid: process.pid, grandPid: grand.pid }));
setInterval(() => {}, 10000);
`;

async function waitForPidMessage(child, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('等待子进程输出 PID 超时')), timeoutMs);
    timer.unref?.();
    const onData = chunk => {
      buf += String(chunk ?? '');
      for (const line of buf.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.pid && parsed.grandPid) {
            clearTimeout(timer);
            child.stdout?.off('data', onData);
            resolve(parsed);
            return;
          }
        } catch { /* 等待完整行 */ }
      }
    };
    child.stdout?.on('data', onData);
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`子进程提前退出: code=${code}`));
    });
  });
}

async function waitUntilDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await delay(40);
  }
  return !pidAlive(pid);
}

test('[Server/Supervisor] unloadProject 与 dispose 级联清退常驻子进程及孙子进程，0 残留 PID', async () => {
  const supervisor = createSubprocessSupervisor({ killGraceMs: 250 });
  const container = createDomainServiceContainer([
    defineDomain({
      id: 'kernel-test',
      serverServices: {
        subprocessSupervisor: {
          create: () => supervisor,
          onProjectUnload: (sup, meta) => sup.unloadProject(meta),
          dispose: sup => sup.dispose(),
        },
      },
    }),
  ]);
  const sup = container.get('subprocessSupervisor');

  const projHandle = sup.spawnDaemon({
    label: 'proj-worker',
    kind: 'miniapp-runtime',
    cmd: process.execPath,
    args: ['-e', CHILD_WITH_GRANDCHILD_SCRIPT],
    scope: { projectSlug: 'demo-proj', projectDir: '/tmp/demo-proj' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const srvHandle = sup.spawnDaemon({
    label: 'srv-worker',
    kind: 'voice-asr',
    cmd: process.execPath,
    args: ['-e', CHILD_WITH_GRANDCHILD_SCRIPT],
    scope: 'server',
  });

  const [projPids, srvPids] = await Promise.all([
    waitForPidMessage(projHandle.child),
    waitForPidMessage(srvHandle.child),
  ]);

  assert.equal(pidAlive(projPids.pid), true);
  assert.equal(pidAlive(projPids.grandPid), true);
  assert.equal(pidAlive(srvPids.pid), true);
  assert.equal(pidAlive(srvPids.grandPid), true);

  const snapBefore = sup.getSnapshot();
  assert.equal(snapBefore.activeCount, 2);
  assert.ok(snapBefore.active.some(p => p.label === 'proj-worker' && p.scopeType === 'project' && p.projectSlug === 'demo-proj'));
  assert.ok(snapBefore.active.some(p => p.label === 'srv-worker' && p.scopeType === 'server'));

  // 卸载项目时仅清退绑定该项目的子进程与孙子进程，服务端级子进程不受影响
  await container.unloadProject({ slug: 'demo-proj', projectDir: '/tmp/demo-proj' });
  assert.equal(await waitUntilDead(projPids.pid), true, '项目子进程应已退出');
  assert.equal(await waitUntilDead(projPids.grandPid), true, '项目孙子进程应已级联退出');
  assert.equal(pidAlive(srvPids.pid), true, '服务级子进程应继续存活');
  assert.equal(sup.getSnapshot().activeCount, 1);

  // 容器 dispose 清退剩余所有子进程与孙子进程
  await container.dispose();
  assert.equal(await waitUntilDead(srvPids.pid), true, '服务级子进程应已退出');
  assert.equal(await waitUntilDead(srvPids.grandPid), true, '服务级孙子进程应已级联退出');
  assert.equal(sup.getSnapshot().activeCount, 0);
});

test('[Server/Supervisor] 非零退出子进程强制捕获脱敏 stderr 尾行并写入监督器快照', async () => {
  const supervisor = createSubprocessSupervisor({ killGraceMs: 200 });
  try {
    const res = await supervisor.execCommand(process.execPath, [
      '-e',
      'console.error("fatal boom Authorization: Bearer secret_token_xyz"); process.exit(7);',
    ], {
      label: 'failing-cmd',
      kind: 'probe',
      timeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 7);
    assert.ok(res.stderrTail.some(line => line.includes('fatal boom') && !line.includes('secret_token_xyz') && line.includes('[REDACTED]')));

    const snap = supervisor.getSnapshot();
    assert.equal(snap.activeCount, 0);
    assert.equal(snap.recentFailures.length, 1);
    assert.equal(snap.recentFailures[0].label, 'failing-cmd');
    assert.equal(snap.recentFailures[0].code, 7);
    assert.ok(snap.recentFailures[0].stderrTail.some(line => line.includes('fatal boom') && line.includes('[REDACTED]')));
  } finally {
    await supervisor.dispose();
  }
});

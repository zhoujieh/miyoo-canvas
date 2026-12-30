import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_CLIPBOARD_TIMEOUT_MS, writeClipboardText } from '../src/clipboard-helper.mjs';
import { buildUpdateRunnerLaunch, spawnUpdateRunner } from '../src/main.mjs';

test('[业务] spawnUpdateRunner：废除 stdio ignore 重定向 stderr 至日志文件 → 捕获异步 error 不崩宿主', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-subproc-'));
  const origError = console.error;
  const errorLines = [];
  console.error = (...args) => errorLines.push(args.join(' '));
  try {
    const receiptPath = path.join(tmp, 'receipt.json');
    const bareLaunch = buildUpdateRunnerLaunch({
      findNode: () => ({ cmd: process.execPath, env: {} }),
      receiptPath,
      fromVersion: '0.18.0',
      targetVersion: '0.18.1',
    });
    assert.notEqual(bareLaunch.spawnOpts.stdio, 'ignore');
    assert.deepEqual(bareLaunch.spawnOpts.stdio, ['ignore', 'ignore', 'pipe']);

    let capturedOpts = null;
    let fakeChild = null;
    const { logFile } = spawnUpdateRunner({
      findNode: () => ({ cmd: process.execPath, env: {} }),
      receiptPath,
      fromVersion: '0.18.0',
      targetVersion: '0.18.1',
      spawnImpl: (_cmd, _args, opts) => {
        capturedOpts = opts;
        fakeChild = new EventEmitter();
        fakeChild.unref = () => {};
        return fakeChild;
      },
    });

    assert.equal(Array.isArray(capturedOpts?.stdio), true);
    assert.equal(capturedOpts.stdio[0], 'ignore');
    assert.equal(capturedOpts.stdio[1], 'ignore');
    assert.equal(typeof capturedOpts.stdio[2], 'number', 'stderr 必须重定向至打开的日志文件 fd');
    assert.equal(await readFile(logFile, 'utf8'), '');

    // 触发异步 spawn error 事件不得导致未捕获崩溃，且必须输出 [miyoo-plugin] 诊断日志
    fakeChild.emit('error', new Error('spawn ENOENT https://bob:secret123@example.com'));
    assert.equal(errorLines.length, 1);
    assert.match(errorLines[0], /^\[miyoo-plugin\] 启动后台更新进程失败:/);
    assert.doesNotMatch(errorLines[0], /secret123/);
  } finally {
    console.error = origError;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('[业务] writeClipboardText：剪贴板子进程挂起超时 → 默认 3000ms 且超时发送 SIGKILL 硬回收', async () => {
  assert.equal(DEFAULT_CLIPBOARD_TIMEOUT_MS, 3000);
  const signals = [];
  const res = await writeClipboardText('hang-clipboard-text', {
    platform: 'darwin',
    timeoutMs: 45,
    spawn() {
      const child = new EventEmitter();
      child.stdin = { end() {} };
      child.stderr = new EventEmitter();
      child.kill = sig => {
        signals.push(sig);
        queueMicrotask(() => child.emit('close', null, sig));
      };
      return child;
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error, /超时/);
  assert.deepEqual(signals, ['SIGKILL']);
});

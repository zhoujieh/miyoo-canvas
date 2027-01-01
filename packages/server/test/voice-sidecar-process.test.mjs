import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { defaultStartPass2Worker } from '../src/domains/voice/voice-local-asr-pass2.mjs';
import { defaultStartSherpaWorker } from '../src/domains/voice/voice-local-asr-worker.mjs';
import { createVoiceLocalAsrService } from '../src/domains/voice/voice-local-asr.mjs';
import { createLocalPolishManager } from '../src/domains/voice/voice-local-polish.mjs';
import { createIdleProcessReaper } from '../src/domains/voice/voice-runtime-manager.mjs';
import {
  SIDECAR_STDERR_RING_BYTES,
  attachSidecarStderr,
  getTrackedSidecarCount,
} from '../src/domains/voice/voice-sidecar-process.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-voice-sidecar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedSherpaAssets(versionDir) {
  const binDir = path.join(versionDir, 'runtime', 'extracted', 'bin');
  const modelDir = path.join(versionDir, 'model');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(modelDir, { recursive: true });
  for (const rel of [
    path.join(binDir, 'sherpa-onnx-online-websocket-server'),
    path.join(binDir, 'sherpa-onnx-offline-websocket-server'),
    path.join(modelDir, 'encoder-epoch-99-avg-1.int8.onnx'),
    path.join(modelDir, 'decoder-epoch-99-avg-1.onnx'),
    path.join(modelDir, 'joiner-epoch-99-avg-1.int8.onnx'),
    path.join(modelDir, 'tokens.txt'),
  ]) {
    writeFileSync(rel, '');
  }
  return {
    serverBin: path.join(binDir, 'sherpa-onnx-offline-websocket-server'),
    modelPath: path.join(modelDir, 'encoder-epoch-99-avg-1.int8.onnx'),
    tokensPath: path.join(modelDir, 'tokens.txt'),
  };
}

function seedPolishAssets(homeDir, version = 'v-sidecar') {
  const root = path.join(homeDir, 'voice-runtime', 'polish', version);
  mkdirSync(path.join(root, 'runtime', 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'model'), { recursive: true });
  writeFileSync(path.join(root, 'runtime', 'r.tar.gz'), 'r');
  writeFileSync(path.join(root, 'runtime', 'bin', 'llama-server'), '#!/bin/sh\n');
  writeFileSync(path.join(root, 'model', 'm.gguf'), 'm');
  return [
    { key: 'runtime/r.tar.gz', kind: 'runtime-archive', size: 1, sha256: 'a'.repeat(64), urls: ['https://github.com/a'] },
    { key: 'model/m.gguf', kind: 'model', size: 1, sha256: 'b'.repeat(64), urls: ['https://huggingface.co/b'] },
  ];
}

function makeStubbornChild() {
  const child = new EventEmitter();
  child.pid = 77001;
  child.exitCode = null;
  child.signalCode = null;
  child.stderr = new PassThrough();
  child.signals = [];
  child.unref = () => {};
  child.kill = sig => {
    child.signals.push(sig);
    if (sig === 'SIGKILL') {
      child.signalCode = 'SIGKILL';
      queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
    }
  };
  return child;
}

describe('P0-4 本地语音三边车探活超时强杀、崩溃自愈与 4KB 环形 stderr', () => {
  test('[业务] defaultStartSherpaWorker 与 Pass2：探活超时 → 先发 SIGTERM 超时升级 SIGKILL 零残留', async t => {
    const versionDir = makeTempDir(t);
    const pass2Assets = seedSherpaAssets(versionDir);

    const sherpaChild = makeStubbornChild();
    await assert.rejects(
      () => defaultStartSherpaWorker(versionDir, {
        readyTimeoutMs: 40,
        killGraceMs: 40,
        logger: { error() {} },
        spawnImpl: () => sherpaChild,
      }),
      { code: 'ASR_WORKER_TIMEOUT' },
    );
    assert.deepEqual(sherpaChild.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(getTrackedSidecarCount(), 0);

    const pass2Child = makeStubbornChild();
    await assert.rejects(
      () => defaultStartPass2Worker(pass2Assets, {
        readyTimeoutMs: 40,
        killGraceMs: 40,
        logger: { error() {} },
        spawnImpl: () => pass2Child,
      }),
      { code: 'ASR_PASS2_TIMEOUT' },
    );
    assert.deepEqual(pass2Child.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(getTrackedSidecarCount(), 0);
  });

  test('[业务] createLocalPolishManager：waitReadyImpl 抛错或 allocatePort 期间 dispose → 强杀子进程零孤儿', async t => {
    const home = makeTempDir(t);
    const manifest = seedPolishAssets(home);

    // 1) waitReadyImpl 抛错时必须对已 spawn 的顽固子进程执行 SIGTERM -> SIGKILL
    const stubborn = makeStubbornChild();
    const mgrThrow = createLocalPolishManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-sidecar',
      platform: 'darwin',
      arch: 'arm64',
      killGraceMs: 40,
      logger: { error() {} },
      allocatePort: async () => 51200,
      spawnImpl: () => stubborn,
      waitReadyImpl: async () => { throw new Error('probe-socket-exploded'); },
    });
    t.after(() => mgrThrow.dispose());

    await assert.rejects(() => mgrThrow.ensureServerRunning(), /probe-socket-exploded/);
    assert.deepEqual(stubborn.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(mgrThrow.getStatus().running, false);
    assert.equal(getTrackedSidecarCount(), 0);

    // 2) allocatePort 异步返回时已 dispose：绝不拉起孤儿进程
    let releasePort;
    const portGate = new Promise(resolve => { releasePort = resolve; });
    let spawnedAfterDispose = 0;
    const mgrDisposed = createLocalPolishManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-sidecar',
      platform: 'darwin',
      arch: 'arm64',
      allocatePort: async () => { await portGate; return 51201; },
      spawnImpl: () => { spawnedAfterDispose += 1; return makeStubbornChild(); },
    });
    const pendingStart = mgrDisposed.ensureServerRunning();
    mgrDisposed.dispose();
    releasePort();
    assert.equal(await pendingStart, null);
    assert.equal(spawnedAfterDispose, 0);
  });

  test('[业务] createIdleProcessReaper：子进程意外崩溃退出 → 立即清空死句柄且下次 acquire 自动重拉自愈', async t => {
    const children = [];
    let scheduledIdle = null;
    const reaper = createIdleProcessReaper({
      idleTimeoutMs: 480_000,
      setTimeoutImpl: fn => { scheduledIdle = fn; return { unref() {} }; },
      clearTimeoutImpl: () => { scheduledIdle = null; },
      startProcess: async () => {
        const child = new EventEmitter();
        child.pid = 88000 + children.length;
        children.push(child);
        return {
          pid: child.pid,
          child,
          stop: async () => {},
        };
      },
    });
    t.after(() => reaper.dispose());

    const first = await reaper.acquire();
    reaper.release();
    assert.equal(reaper.getState().running, true);
    assert.NotEqual?.(scheduledIdle, null);
    assert.ok(scheduledIdle !== null);

    // 模拟后台 C++ 边车意外崩溃退出
    children[0].emit('exit', 137, 'SIGKILL');
    assert.equal(reaper.getState().running, false);
    assert.equal(scheduledIdle, null);

    // 下次 acquire 立即拉起新进程自愈，不复用已死句柄
    const second = await reaper.acquire();
    reaper.release();
    assert.notEqual(second.pid, first.pid);
    assert.equal(children.length, 2);
    assert.equal(reaper.getState().running, true);

    // 端到端验证 createVoiceLocalAsrService 崩溃后下次 startSession 自动自愈
    const home = makeTempDir(t);
    const verDir = path.join(home, 'voice-runtime', 'asr', 'v-heal');
    mkdirSync(path.join(verDir, 'model'), { recursive: true });
    writeFileSync(path.join(verDir, 'model', 'a.bin'), 'abc');
    writeFileSync(path.join(verDir, '.ready.json'), JSON.stringify({ manifestVersion: 'v-heal' }));

    const asrChildren = [];
    const asr = createVoiceLocalAsrService({
      miyooHomeDir: home,
      manifest: [{ key: 'model/a.bin', size: 3, sha256: 'a'.repeat(64), license: 'Apache-2.0', urls: ['https://github.com/a/b'] }],
      manifestVersion: 'v-heal',
      platformSupported: true,
      startWorker: async () => {
        const child = new EventEmitter();
        asrChildren.push(child);
        const workerIdx = asrChildren.length;
        return {
          pid: 9000 + workerIdx,
          child,
          async openSession() {
            return {
              async pushChunk() { return { text: `worker-${workerIdx}`, isFinal: false }; },
              async finish() { return { text: `worker-${workerIdx}`, isFinal: true }; },
              async cancel() {},
            };
          },
          async stop() {},
        };
      },
    });
    t.after(() => asr.dispose());

    const s1 = await asr.startSession({ format: 'pcm_s16le' });
    await asr.cancelSession({ sessionId: s1.sessionId });
    assert.equal(asr.getStatus().workerPid, 9001);

    asrChildren[0].emit('exit', 1, null);
    assert.equal(asr.getStatus().workerRunning, false);
    assert.equal(asr.getStatus().workerPid, null);

    const s2 = await asr.startSession({ format: 'pcm_s16le' });
    assert.equal(asr.getStatus().workerRunning, true);
    assert.equal(asr.getStatus().workerPid, 9002);
    await asr.cancelSession({ sessionId: s2.sessionId });
  });

  test('[业务] attachSidecarStderr：ready 后保持 4KB 固定环形缓冲 → 仅非预期崩溃打印脱敏尾行', () => {
    const logs = [];
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    const cap = attachSidecarStderr(child, {
      tag: 'miyoo-voice-test',
      prefix: '测试边车',
      logger: { error: msg => logs.push(msg) },
    });
    assert.equal(cap.capacity, SIDECAR_STDERR_RING_BYTES);
    assert.equal(SIDECAR_STDERR_RING_BYTES, 4096);

    cap.markReady();
    // 写入超过 8KB 数据验证定长 4KB 环形覆盖且包含敏感凭据
    child.stderr.write('noise-'.repeat(1500));
    child.stderr.write('\nAuthorization: Bearer sk-secret-token-9999999999999999\nfatal: onnx ort crash\n');
    assert.equal(cap.bufferedBytes, 4096);
    assert.equal(logs.length, 0);

    // 非预期退出时打印脱敏尾行
    child.emit('exit', 1, null);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /运行期异常退出 stderr:/);
    assert.match(logs[0], /fatal: onnx ort crash/);
    assert.equal(logs[0].includes('sk-secret-token-9999999999999999'), false);
    assert.equal(child.stderr.listenerCount('data'), 0);
  });
});

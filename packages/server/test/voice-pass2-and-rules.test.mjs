import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createVoiceLocalStreamClient } from '../../canvas/src/review/voice-local-stream-client.mjs';
import {
  PASS2_DEFAULT_IDLE_MS,
  PASS2_TAIL_SILENCE_SAMPLES,
  appendTailSilence,
  createVoicePass2Service,
  decodePass2ViaWs,
  joinPass2ChunkTexts,
  resolvePass2AssetPaths,
  splitPcmForPass2,
} from '../src/domains/voice/voice-local-asr-pass2.mjs';
import {
  analyzePcmSilence,
  createVoiceLocalAsrService,
} from '../src/domains/voice/voice-local-asr.mjs';
import {
  applyDeterministicSelfCorrections,
  applyLcsContentGuardrail,
  runTier1Polish,
  selectTopHotwords,
  shouldEscalateToLlm,
} from '../src/domains/voice/voice-polish-rules.mjs';
import { createLocalPolishManager } from '../src/domains/voice/voice-local-polish.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-voice-p0-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeToneSamples(length, amplitude = 0.2) {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) out[i] = Math.sin((i / 16000) * Math.PI * 2 * 440) * amplitude;
  return out;
}

describe('voice-local-asr-pass2 与分段定稿/容错链路', () => {
  test('[业务] appendTailSilence(240ms)、超 22s 能量谷底软切（120ms 缓冲）与边界重叠去重', () => {
    const raw = makeToneSamples(1600, 0.2);
    const padded = appendTailSilence(raw);
    assert.equal(PASS2_TAIL_SILENCE_SAMPLES, 3840);
    assert.equal(padded.length, 1600 + 3840);
    assert.equal(padded[padded.length - 1], 0);

    // 构造 28s 音频，在 20.5s 处植入 300ms 静音谷底
    const pcm28s = makeToneSamples(28 * 16000, 0.25);
    pcm28s.fill(0, Math.round(20.4 * 16000), Math.round(20.7 * 16000));
    const chunks = splitPcmForPass2(pcm28s, { sampleRate: 16000, maxChunkSec: 22, searchWindowSec: 3, overlapMs: 120 });
    assert.equal(chunks.length, 2);
    assert.ok(chunks[0].length <= 22 * 16000 + 1920);
    assert.ok(chunks[0].length >= 20 * 16000);
    // 120ms 边界重叠文本自动消重不丢字不重字
    assert.equal(joinPass2ChunkTexts(['把顶部导航栏留白增加到24px，', '增加到24px，其次把按钮圆角调大']), '把顶部导航栏留白增加到24px，其次把按钮圆角调大');
  });

  test('[鉴权] resolvePass2AssetPaths 拦截符号链接且资产缺失时返回 null 平滑降级', t => {
    const home = makeTempDir(t);
    const asrDir = path.join(home, 'voice-runtime', 'asr', 'v-test');
    mkdirSync(asrDir, { recursive: true });
    assert.equal(resolvePass2AssetPaths({ miyooHomeDir: home, asrVersionDir: asrDir }), null);

    const evilDir = makeTempDir(t);
    symlinkSync(evilDir, path.join(home, 'stt-browser'));
    assert.throws(
      () => resolvePass2AssetPaths({ miyooHomeDir: home, asrVersionDir: asrDir }),
      { code: 'RUNTIME_SYMLINK_FORBIDDEN' },
    );
  });

  test('[业务] decodePass2ViaWs 8 字节头二进制帧与 <|nospeech|> 静音 100% 判空', async () => {
    let capturedFrame = null;
    let mockPayload = JSON.stringify({ event: '<|Speech|>', lang: '<|zh|>', text: '<|zh|>把圆角调大16px。' });
    class FakeWs extends EventEmitter {
      static OPEN = 1;
      constructor() {
        super();
        this.readyState = 1;
        queueMicrotask(() => this.emit('open'));
      }
      addEventListener(type, fn, opts) { if (opts?.once) this.once(type, fn); else this.on(type, fn); }
      send(data) {
        if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
          capturedFrame = Buffer.from(data);
          queueMicrotask(() => this.emit('message', { data: mockPayload }));
        }
      }
      close() { this.readyState = 3; }
    }
    const samples = makeToneSamples(320, 0.2);
    const res = await decodePass2ViaWs('ws://127.0.0.1:9999', samples, { sampleRate: 16000, WebSocketImpl: FakeWs });
    assert.equal(res.empty, false);
    assert.equal(res.text, '把圆角调大16px。');
    assert.equal(capturedFrame.readInt32LE(0), 16000);
    assert.equal(capturedFrame.readInt32LE(4), samples.byteLength);

    mockPayload = JSON.stringify({ event: '<|nospeech|>', lang: '<|nospeech|>', text: '嗯' });
    const silent = await decodePass2ViaWs('ws://127.0.0.1:9999', samples, { sampleRate: 16000, WebSocketImpl: FakeWs });
    assert.equal(silent.empty, true);
    assert.equal(silent.text, '');
  });

  test('[业务] finalize_segment 重置流式上下文防叠句、放宽轻声门限、Pass-2 120s 空闲卸载与前端合并队列容错', async t => {
    // 放宽静音初筛门限：远场轻声（rms=0.0025, peak=0.009）不得被误杀，纯静音仍判静
    const quietSpeech = makeToneSamples(1600, 0.007);
    assert.equal(analyzePcmSilence(quietSpeech).silent, false);
    const pureSilence = makeToneSamples(1600, 0.0005);
    assert.equal(analyzePcmSilence(pureSilence).silent, true);

    const home = makeTempDir(t);
    const manifest = [{ key: 'model/a.bin', size: 3, sha256: 'a'.repeat(64), license: 'Apache-2.0', urls: ['https://github.com/a/b'] }];
    const verDir = path.join(home, 'voice-runtime', 'asr', 'v-pass2-test');
    mkdirSync(path.join(verDir, 'model'), { recursive: true });
    writeFileSync(path.join(verDir, 'model', 'a.bin'), 'abc');
    writeFileSync(path.join(verDir, '.ready.json'), JSON.stringify({ manifestVersion: 'v-pass2-test', ok: true }));

    let clock = 1000;
    let pass2Stopped = 0;
    let openSessions = 0;
    const pass2Inputs = [];
    const timers = [];
    const pass2 = createVoicePass2Service({
      miyooHomeDir: home,
      asrVersionDir: verDir,
      platformSupported: true,
      idleTimeoutMs: PASS2_DEFAULT_IDLE_MS,
      now: () => clock,
      setTimeoutImpl: (fn, ms) => { const e = { fn, ms, cleared: false }; timers.push(e); return e; },
      clearTimeoutImpl: e => { if (e) e.cleared = true; },
      startWorker: async () => ({
        pid: 43210,
        async decode(samples) {
          pass2Inputs.push(samples.length);
          return { text: pass2Inputs.length === 1 ? '测试一下，' : '看看会不会叠句', empty: false, event: '<|Speech|>' };
        },
        async stop() { pass2Stopped += 1; },
      }),
    });

    const asr = createVoiceLocalAsrService({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-pass2-test',
      platformSupported: true,
      pass2Service: pass2,
      startWorker: async () => ({
        async openSession() {
          openSessions += 1;
          return {
            async pushChunk() { return { text: `draft-${openSessions}`, isFinal: false }; },
            async finish() { return { text: 'stream-fallback', isFinal: true }; },
            async cancel() {},
          };
        },
      }),
    });
    t.after(() => asr.dispose());

    const started = await asr.startSession({ sampleRate: 16000, format: 'pcm_s16le' });
    const speechB64 = Buffer.from(Int16Array.from([4000, -4000, 4000, -4000]).buffer).toString('base64');
    await asr.pushChunk({ sessionId: started.sessionId, audioBase64: speechB64, format: 'pcm_s16le' });
    const seg1 = await asr.finalizeSegment({ sessionId: started.sessionId, segmentId: 'seg-1' });
    assert.equal(seg1.pass2, true);
    assert.equal(seg1.text, '测试一下，');
    assert.equal(openSessions, 2, 'finalize_segment 必须重开干净流式上下文防前缀叠句');
    // 送入 Pass-2 的长度必须含 240ms（3840 采样）尾静音补帧
    assert.equal(pass2Inputs[0], 4 + PASS2_TAIL_SILENCE_SAMPLES);

    // 末段无新增语音时 finish 返回空不重复吐字
    const finEmpty = await asr.finishSession({ sessionId: started.sessionId });
    assert.equal(finEmpty.empty, true);
    assert.equal(finEmpty.alreadyFinalized, true);

    // 120s 空闲超时卸载 Pass-2 释放内存
    clock += PASS2_DEFAULT_IDLE_MS + 1;
    timers.filter(item => !item.cleared && item.ms === PASS2_DEFAULT_IDLE_MS).at(-1).fn();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(pass2Stopped, 1);

    // 前端单飞合并队列 + 瞬态失败保原音兜底 Pass-2
    let chunkPosts = 0;
    let resolveFirst = null;
    let failSecond = true;
    const client = createVoiceLocalStreamClient({
      baseUrl: 'http://127.0.0.1:49000',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.action === 'start') {
          assert.equal(body.format, 'pcm_s16le');
          return { ok: true, status: 200, json: async () => ({ sessionId: `sid-${chunkPosts}` }) };
        }
        if (body.action === 'chunk') {
          chunkPosts += 1;
          if (chunkPosts === 1) {
            await new Promise(r => { resolveFirst = r; });
            return { ok: true, status: 200, json: async () => ({ text: '第一片', empty: false }) };
          }
          if (chunkPosts === 2 && failSecond) {
            failSecond = false;
            return { ok: false, status: 502, json: async () => ({ code: 'TRANSIENT', message: 'blip' }) };
          }
          return { ok: true, status: 200, json: async () => ({ text: '恢复分片', empty: false }) };
        }
        if (body.action === 'finish') {
          return { ok: true, status: 200, json: async () => ({ text: '瞬态恢复完整文稿', empty: false, pass2: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: 'cancelled' }) };
      },
    });
    await client.start();
    const p1 = client.pushAudioChunk(makeToneSamples(320));
    const p2 = client.pushAudioChunk(makeToneSamples(320));
    const p3 = client.pushAudioChunk(makeToneSamples(320));
    resolveFirst();
    await Promise.all([p1, p2, p3]);
    // p2 与 p3 在 p1 在途期间应合并为 1 次 POST（总计仅 2 次 chunk POST，而非 3 次）
    assert.equal(chunkPosts, 2);
    assert.equal(client.hasRetryableAudio(), true);
    const recovered = await client.finish();
    assert.equal(recovered.text, '瞬态恢复完整文稿');
  });
});

describe('voice-polish-rules 四级分层纠偏与 LCS 实词防篡改护栏', () => {
  test('[业务] Tier-1 画布动态热词同音纠偏、数值改口正则与单短句去尾句号', () => {
    const res1 = runTier1Polish('对齐欧卡的角囊登录页，把米优画版的哈弗圆角和派丁吊小。', {
      hotwords: ['Poteto', 'Orca', '胶囊登录页', 'MiYoo', 'Hover', 'Padding'],
    });
    assert.equal(res1.text, '对齐Orca的胶囊登录页，把MiYoo画板的Hover圆角和Padding调小');

    assert.equal(applyDeterministicSelfCorrections('把按钮字号改成12，不对改成16，背景浅蓝保持不变'), '把按钮字号改成16，背景浅蓝保持不变');
    const res2 = runTier1Polish('嗯那个把按钮字号改成12，不对改成16，背景浅蓝保持不变。');
    assert.equal(res2.text, '把按钮字号改成16，背景浅蓝保持不变');
    assert.ok(!res2.text.includes('12'));
    assert.ok(res2.text.includes('16'));

    const hot20 = Array.from({ length: 20 }, (_, i) => `词条${i}`).concat(['Orca', '胶囊登录页']);
    const top12 = selectTopHotwords('把欧卡胶囊登录页对齐', hot20, 12);
    assert.equal(top12.length, 12);
    assert.ok(top12.includes('Orca'));
    assert.ok(top12.includes('胶囊登录页'));
  });

  test('[业务] Tier-2 智能门控：≤35 字干净短句免进 1.7B，复杂改口与多要点长口述放行 LLM', () => {
    assert.equal(shouldEscalateToLlm('把圆角调大一点', { mode: 'stop' }).escalate, false);
    assert.equal(shouldEscalateToLlm('把按钮字号改成16，背景浅蓝保持不变', { mode: 'stop' }).escalate, false);
    assert.equal(shouldEscalateToLlm('把背景改成浅蓝算了重说改成深灰', { mode: 'stop' }).escalate, true);
    assert.equal(shouldEscalateToLlm('首先把导航留白加大，其次把圆角调大，最后精简提示', { mode: 'stop' }).escalate, true);
  });

  test('[业务] LCS 实词防篡改反向拦截实测：100% 拦截圆角调大→圆角边框并局部回退', async t => {
    // 直接单测护栏算法
    const g1 = applyLcsContentGuardrail('把圆角调大一点', '把圆角边框调大一点');
    assert.equal(g1.guardrailTriggered, true);
    assert.equal(g1.text, '把圆角调大一点');

    const g2 = applyLcsContentGuardrail('把圆角调大一点', '把圆角边框改一下');
    assert.equal(g2.guardrailTriggered, true);
    assert.equal(g2.text, '把圆角调大一点');

    // 局部回退：保留合法口水删除与 Orca 热词映射，仅回退非法「边框」
    const g3 = applyLcsContentGuardrail('嗯把欧卡圆角调大一点', '把Orca圆角边框调大一点', { hotwords: ['Orca'] });
    assert.equal(g3.guardrailTriggered, true);
    assert.equal(g3.text, '把Orca圆角调大一点');

    // 非改口态过度删词 >30% 触发整句回退
    const g4 = applyLcsContentGuardrail('把顶部导航栏留白增加到24px并统一按钮圆角', '把导航栏');
    assert.equal(g4.guardrailTriggered, true);
    assert.equal(g4.text, '把顶部导航栏留白增加到24px并统一按钮圆角');

    // 端到端通过 createLocalPolishManager 注入恶意篡改 Mock 模型验证反向拦截
    const home = makeTempDir(t);
    const verDir = path.join(home, 'voice-runtime', 'polish', 'v-guard');
    mkdirSync(path.join(verDir, 'runtime', 'bin'), { recursive: true });
    mkdirSync(path.join(verDir, 'model'), { recursive: true });
    writeFileSync(path.join(verDir, 'runtime', 'r.tar.gz'), 'r');
    writeFileSync(path.join(verDir, 'runtime', 'bin', 'llama-server'), '#!/bin/sh\n');
    writeFileSync(path.join(verDir, 'model', 'm.gguf'), 'm');
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifestVersion: 'v-guard',
      manifest: [
        { key: 'runtime/r.tar.gz', kind: 'runtime-archive', size: 1, sha256: 'a'.repeat(64), urls: ['https://github.com/a'] },
        { key: 'model/m.gguf', kind: 'model', size: 1, sha256: 'b'.repeat(64), urls: ['https://huggingface.co/b'] },
      ],
      platform: 'darwin',
      arch: 'arm64',
      waitReadyImpl: async () => true,
      allocatePort: async () => 50991,
      spawnImpl: () => { const p = new EventEmitter(); p.kill = () => {}; return p; },
      chatRequestImpl: async () => ({
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: '把圆角边框调大一点' } }] }),
      }),
    });
    t.after(() => manager.dispose());
    const res = await manager.polish({ mode: 'stop', text: '把圆角调大一点', forceLlm: true });
    assert.equal(res.guardrailTriggered, true);
    assert.equal(res.text, '把圆角调大一点');
  });

  test('[业务] 停顿切段并发停录/取消/销毁：服务端立即释放挂起 WS 槽位，客户端等待切段完成不丢末段 Pass-2 稿', async t => {
    const home = makeTempDir(t);
    const manifest = [{ key: 'model/a.bin', size: 3, sha256: 'a'.repeat(64), license: 'Apache-2.0', urls: ['https://github.com/a/b'] }];
    const verDir = path.join(home, 'voice-runtime', 'asr', 'v-race-test');
    mkdirSync(path.join(verDir, 'model'), { recursive: true });
    writeFileSync(path.join(verDir, 'model', 'a.bin'), 'abc');
    writeFileSync(path.join(verDir, '.ready.json'), JSON.stringify({ manifestVersion: 'v-race-test', ok: true }));

    const createdRunners = [];
    let openCount = 0;
    /** @type {((runner: any) => void) | null} */
    let resolveDelayedOpen = null;
    const pass2 = createVoicePass2Service({
      miyooHomeDir: home,
      asrVersionDir: verDir,
      platformSupported: true,
      startWorker: async () => ({
        pid: 43211,
        async decode() { return { text: '末段高清稿', empty: false, event: '<|Speech|>' }; },
        async stop() {},
      }),
    });
    const asr = createVoiceLocalAsrService({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-race-test',
      platformSupported: true,
      pass2Service: pass2,
      startWorker: async () => ({
        pid: 43212,
        async openSession() {
          openCount += 1;
          const idx = openCount;
          const makeRunner = () => {
            const r = {
              id: idx,
              cancelled: false,
              async pushChunk() { return { text: '流式草稿' }; },
              async finish() { return { text: '流式草稿' }; },
              async cancel() { this.cancelled = true; },
            };
            createdRunners.push(r);
            return r;
          };
          if (idx === 2) {
            return await new Promise(resolve => { resolveDelayedOpen = () => resolve(makeRunner()); });
          }
          return makeRunner();
        },
        async stop() {},
      }),
    });
    t.after(() => asr.dispose());

    const started = await asr.startSession({ sampleRate: 16000, format: 'pcm_f32le' });
    const toneB64 = Buffer.from(makeToneSamples(1600, 0.2).buffer).toString('base64');
    await asr.pushChunk({ sessionId: started.sessionId, format: 'pcm_f32le', audioBase64: toneB64 });

    // 触发停顿切段，使其挂起在 openSession()
    const finSegPromise = asr.finalizeSegment({ sessionId: started.sessionId, segmentId: 'seg-race' });
    await new Promise(r => setTimeout(r, 10));
    // 切段挂起期间并发 cancelSession 删除会话
    await asr.cancelSession({ sessionId: started.sessionId });
    assert.equal(createdRunners[0].cancelled, true);

    // 此时挂起的 openSession 才返回新 runner，必须立即被 cancel() 不泄漏 WS 槽位
    assert.ok(resolveDelayedOpen, '第二次 openSession 应处于挂起态');
    resolveDelayedOpen();
    const segRes = await finSegPromise;
    assert.equal(createdRunners.length, 2);
    assert.equal(createdRunners[1].cancelled, true, '死会话挂起的 openSession 新建 runner 必须立即 cancel');
    assert.equal(segRes.text, '末段高清稿');

    // 客户端：finalizeSegment 在途时并发 finish()，必须等 finalize_segment 返回后再发 finish
    const actionLog = [];
    /** @type {((val: any) => void) | null} */
    let resolveFinalizeFetch = null;
    const client = createVoiceLocalStreamClient({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        actionLog.push(body.action);
        if (body.action === 'start') {
          return { ok: true, status: 200, json: async () => ({ sessionId: 'cli-s1' }) };
        }
        if (body.action === 'chunk') {
          return { ok: true, status: 200, json: async () => ({ text: '草稿句', empty: false, isFinal: false }) };
        }
        if (body.action === 'finalize_segment') {
          return await new Promise(resolve => {
            resolveFinalizeFetch = () => resolve({
              ok: true,
              status: 200,
              json: async () => ({ segmentId: body.segmentId, text: '末段高清定稿', empty: false, pass2: true, isFinal: true }),
            });
          });
        }
        if (body.action === 'finish') {
          return { ok: true, status: 200, json: async () => ({ text: '', empty: true, isFinal: true, alreadyFinalized: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: 'cancelled', empty: true, text: '' }) };
      },
    });
    await client.start();
    await client.pushAudioChunk(makeToneSamples(1600, 0.2));

    const segCall = client.finalizeSegment({ segmentId: 'seg-tail' });
    await new Promise(r => setTimeout(r, 10));
    // 停顿切段尚在途中时点击停录/发送
    const finishCall = client.finish();
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(actionLog, ['start', 'chunk', 'finalize_segment'], 'finalize_segment 完成前不得抢发 finish');

    assert.ok(resolveFinalizeFetch);
    resolveFinalizeFetch();
    const [segDone, finishDone] = await Promise.all([segCall, finishCall]);
    assert.equal(segDone.text, '末段高清定稿');
    assert.equal(segDone.pass2, true);
    assert.deepEqual(actionLog, ['start', 'chunk', 'finalize_segment', 'finish']);
    assert.equal(finishDone.alreadyFinalized, true);
  });
});

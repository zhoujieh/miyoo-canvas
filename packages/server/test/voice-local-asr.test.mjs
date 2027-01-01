import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import {
  createVoiceLocalStreamClient,
  fetchVoiceStreamStatus,
  float32ToBase64,
  prepareVoiceStreamRuntime,
} from '../../canvas/src/review/voice-local-stream-client.mjs';
import {
  VOICE_ASR_DEFAULT_IDLE_MS,
  VOICE_ASR_MANIFEST,
  VOICE_ASR_MANIFEST_VERSION,
  VOICE_ASR_TOTAL_BYTES,
  analyzePcmSilence,
  createSherpaWsSession,
  createVoiceLocalAsrService,
  decodeAudioChunkToFloat32,
  defaultStartSherpaWorker,
  handleVoiceStreamRequest,
  isEmptyOrNoiseTranscript,
} from '../src/domains/voice/voice-local-asr.mjs';
import {
  DEFAULT_VOICE_RUNTIME_IDLE_MS,
  createIdleProcessReaper,
  createVoiceRuntimeManager,
  isAllowedVoiceRuntimeHost,
  resolveVoiceRuntimePinnedAddresses,
  validateVoiceRuntimeUrl,
} from '../src/domains/voice/voice-runtime-manager.mjs';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const TEST_TOKEN = 'test-page-token-234';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempHome(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-voice-asr-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeResponse(statusCode, chunks = [], headers = {}) {
  const stream = new PassThrough();
  stream.statusCode = statusCode;
  stream.headers = headers;
  queueMicrotask(() => {
    for (const chunk of chunks) stream.write(chunk);
    stream.end();
  });
  return stream;
}

function makeSpeechSamples(length = 1600, amplitude = 0.25) {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.sin((i / 16000) * Math.PI * 2 * 440) * amplitude;
  }
  return out;
}

function makeSilentSamples(length = 1600, amplitude = 0.0005) {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.sin(i) * amplitude;
  }
  return out;
}

function makeDoc(token = TEST_TOKEN) {
  return {
    querySelector: selector => (selector === 'meta[name="miyoo-page-token"]'
      ? { getAttribute: () => token }
      : null),
  };
}

function makeMockManifest(payloads) {
  return payloads.map(([key, content, url]) => {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
    return {
      key,
      size: buf.length,
      sha256: sha256Hex(buf),
      license: 'Apache-2.0',
      urls: [url],
      _buf: buf,
    };
  });
}

async function startTempVoiceServer(t, { service, isPublicReview = false } = {}) {
  let origin = '';
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', origin);
    await handleVoiceStreamRequest(req, res, {
      origin,
      subpath: url.pathname,
      isPublicReview,
      verifyPageToken: token => token === TEST_TOKEN,
      service,
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  origin = `http://127.0.0.1:${addr.port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { origin, port: addr.port };
}

function createFakeWorkerFactory(behavior = {}) {
  let startCount = 0;
  let stopCount = 0;
  let running = false;
  const factory = {
    get startCount() { return startCount; },
    get stopCount() { return stopCount; },
    get running() { return running; },
    startWorker: async () => {
      startCount += 1;
      running = true;
      return {
        async openSession() {
          let chunkIdx = 0;
          return {
            async pushChunk(_samples, meta) {
              if (behavior.onPushChunk) return await behavior.onPushChunk(meta, chunkIdx++);
              chunkIdx += 1;
              if (chunkIdx === 1) return { text: '把按钮', isFinal: false };
              return { text: '把按钮 Hover 颜色改成蓝色', isFinal: false };
            },
            async finish() {
              if (behavior.onFinish) return await behavior.onFinish(chunkIdx);
              return { text: '把按钮 Hover 颜色改成蓝色。', isFinal: true };
            },
            async cancel() {
              behavior.onCancel?.();
            },
          };
        },
      };
    },
    stopWorker: async () => {
      stopCount += 1;
      running = false;
    },
  };
  return factory;
}

describe('voice-runtime-manager 白名单、SSRF、SHA-256 校验与离线复用', () => {
  test('[业务] VOICE_ASR_MANIFEST：全量 Apache-2.0 且 URL/字节数/SHA-256 格式合法', () => {
    assert.equal(VOICE_ASR_DEFAULT_IDLE_MS, 120_000);
    assert.equal(DEFAULT_VOICE_RUNTIME_IDLE_MS, 8 * 60 * 1000);
    assert.equal(VOICE_ASR_MANIFEST_VERSION, 'v2-sherpa-onnx-2.0.4-zipformer-bilingual-zh-en-fp32dec');
    const decoderItem = VOICE_ASR_MANIFEST.find(item => item.key === 'model/decoder-epoch-99-avg-1.onnx');
    assert.ok(decoderItem, '清单必须包含 fp32 decoder-epoch-99-avg-1.onnx');
    assert.equal(decoderItem.size, 13876452);
    assert.equal(decoderItem.sha256, '2e3b5ec371f8899ee6acd829fd753ba45772df57a91bdf37cde3136354e7db7d');
    assert.equal(VOICE_ASR_MANIFEST.some(item => item.key.includes('decoder-epoch-99-avg-1.int8.onnx')), false);
    let sum = 0;
    const keys = new Set();
    for (const item of VOICE_ASR_MANIFEST) {
      assert.equal(item.license, 'Apache-2.0');
      assert.ok(item.key && !item.key.includes('..') && !keys.has(item.key));
      keys.add(item.key);
      assert.ok(Number.isInteger(item.size) && item.size > 0);
      assert.match(item.sha256, /^[0-9a-f]{64}$/);
      assert.ok(Array.isArray(item.urls) && item.urls.length >= 1);
      for (const u of item.urls) {
        assert.equal(validateVoiceRuntimeUrl(u).parsed.protocol, 'https:');
      }
      sum += item.size;
    }
    assert.equal(sum, VOICE_ASR_TOTAL_BYTES);
    assert.equal(isAllowedVoiceRuntimeHost('github.com'), true);
    assert.equal(isAllowedVoiceRuntimeHost('release-assets.githubusercontent.com'), true);
    assert.equal(isAllowedVoiceRuntimeHost('hf-mirror.com'), true);
    assert.equal(isAllowedVoiceRuntimeHost('huggingface.co'), true);
    assert.equal(isAllowedVoiceRuntimeHost('cdn.jsdelivr.net'), true);
    assert.equal(isAllowedVoiceRuntimeHost('evil.example.org'), false);
  });

  test('[鉴权] URL 校验、3xx 越界重定向、DNS SSRF 与软链防护', async t => {
    assert.throws(() => validateVoiceRuntimeUrl('http://github.com/a'), { code: 'RUNTIME_HTTPS_REQUIRED' });
    assert.throws(() => validateVoiceRuntimeUrl('https://github.com:8443/a'), { code: 'RUNTIME_PORT_FORBIDDEN' });
    assert.throws(() => validateVoiceRuntimeUrl('https://user:pw@github.com/a'), { code: 'RUNTIME_URL_AUTH_FORBIDDEN' });
    assert.throws(() => validateVoiceRuntimeUrl('https://evil.invalid/model.onnx'), { code: 'RUNTIME_HOST_FORBIDDEN' });
    assert.throws(() => validateVoiceRuntimeUrl('https://127.0.0.1/model.onnx'), { code: 'RUNTIME_SSRF_BLOCKED' });

    const target = validateVoiceRuntimeUrl('https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/a.tar.bz2');
    await assert.rejects(
      () => resolveVoiceRuntimePinnedAddresses(target, async () => [{ address: '127.0.0.1', family: 4 }]),
      { code: 'RUNTIME_SSRF_BLOCKED' },
    );
    await assert.rejects(
      () => resolveVoiceRuntimePinnedAddresses(target, async () => [{ address: '169.254.169.254', family: 4 }]),
      { code: 'RUNTIME_SSRF_BLOCKED' },
    );
    // 放行代理 TUN Fake-IP
    const fakePinned = await resolveVoiceRuntimePinnedAddresses(target, async () => [{ address: '198.18.1.22', family: 4 }]);
    assert.deepEqual(fakePinned, [{ address: '198.18.1.22', family: 4 }]);

    const home = makeTempHome(t);
    const items = makeMockManifest([['model/a.bin', 'hello', 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/a.bin']]);
    const redirMgr = createVoiceRuntimeManager({
      miyooHomeDir: home,
      namespace: 'asr',
      manifest: items,
      manifestVersion: 'v-redir',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(302, [], { location: 'https://attacker.invalid/a.bin' }),
    });
    const redirRes = await redirMgr.startPrepare().promise;
    assert.equal(redirRes.state, 'error');
    assert.match(redirRes.error, /白名单/);

    // 符号链接根目录拒绝读写（使用独立 temp home 避免与上一子用例冲突）
    const symHome = makeTempHome(t);
    const symRoot = path.join(symHome, 'voice-runtime');
    const outside = path.join(symHome, 'outside-dir');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, symRoot);
    const symMgr = createVoiceRuntimeManager({
      miyooHomeDir: symHome,
      namespace: 'asr',
      manifest: items,
      manifestVersion: 'v-sym',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(200, [items[0]._buf]),
    });
    const symRes = await symMgr.startPrepare().promise;
    assert.equal(symRes.state, 'error');
    assert.match(symRes.error, /不安全|符号链接/);
  });

  test('[持久化] SHA-256 校验失败与体积溢出时原子回滚且不留 .part 残留', async t => {
    const home = makeTempHome(t);
    const items = makeMockManifest([['model/weights.onnx', 'expected-model-bytes', 'https://huggingface.co/repo/resolve/main/weights.onnx']]);

    const badHashMgr = createVoiceRuntimeManager({
      miyooHomeDir: home,
      namespace: 'asr',
      manifest: items,
      manifestVersion: 'v-bad-hash',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(200, [Buffer.from('tampered-model-bytes')]),
    });
    const badHash = await badHashMgr.startPrepare().promise;
    assert.equal(badHash.state, 'error');
    assert.match(badHash.error, /SHA-256/);
    assert.deepEqual(readdirSync(path.join(home, 'voice-runtime', 'asr', 'v-bad-hash', 'model')), []);

    const overflowMgr = createVoiceRuntimeManager({
      miyooHomeDir: home,
      namespace: 'asr',
      manifest: items,
      manifestVersion: 'v-overflow',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(200, [Buffer.from('expected-model-bytes-overflow')]),
    });
    const overflow = await overflowMgr.startPrepare().promise;
    assert.equal(overflow.state, 'error');
    assert.match(overflow.error, /体积超出/);
    assert.deepEqual(readdirSync(path.join(home, 'voice-runtime', 'asr', 'v-overflow', 'model')), []);

    // 缺少钉死 SHA-256 时默认拒绝下载
    const unpinnedMgr = createVoiceRuntimeManager({
      miyooHomeDir: home,
      namespace: 'asr',
      manifest: [{ key: 'model/x.bin', size: 3, sha256: null, urls: ['https://huggingface.co/repo/resolve/main/x.bin'] }],
      manifestVersion: 'v-unpinned',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(200, [Buffer.from('abc')]),
    });
    const unpinned = await unpinnedMgr.startPrepare().promise;
    assert.equal(unpinned.state, 'error');
    assert.match(unpinned.error, /SHA-256/);
  });

  test('[持久化] 静默下载进度、3xx 官方 CDN 重定向、离线永久复用与不支持平台状态', async t => {
    const home = makeTempHome(t);
    const items = makeMockManifest([
      ['model/encoder.onnx', 'encoder-payload-data', 'https://hf-mirror.com/org/repo/resolve/main/encoder.onnx'],
      ['model/tokens.txt', 'a\nb\nc\n', 'https://huggingface.co/org/repo/resolve/main/tokens.txt'],
    ]);
    let networkCalls = 0;
    const mgr = createVoiceRuntimeManager({
      miyooHomeDir: home,
      namespace: 'asr',
      manifest: items,
      manifestVersion: 'v-offline',
      lookupAll: publicLookup,
      requestImpl: async ({ url }) => {
        networkCalls += 1;
        if (url.hostname === 'hf-mirror.com') {
          return makeFakeResponse(308, [], { location: 'https://us.aws.cdn.hf.co/blob/encoder.onnx' });
        }
        const match = items.find(i => url.pathname.endsWith(path.basename(i.key)));
        return makeFakeResponse(200, [match._buf]);
      },
    });

    assert.equal(mgr.getStatus().state, 'idle');
    const started = mgr.startPrepare();
    const dedup = mgr.startPrepare();
    assert.equal(started.started, true);
    assert.equal(dedup.started, false);
    assert.equal(started.status.state, 'downloading');

    const ready = await started.promise;
    assert.equal(ready.state, 'ready');
    assert.equal(ready.offlineReady, true);
    assert.equal(ready.progress, 1);
    assert.equal(networkCalls, 3);

    // 模拟断网重建实例：离线复用，零网络请求
    const offlineMgr = createVoiceRuntimeManager({
      miyooHomeDir: home,
      namespace: 'asr',
      manifest: items,
      manifestVersion: 'v-offline',
      lookupAll: async () => { throw new Error('offline - DNS must not be called'); },
      requestImpl: async () => { throw new Error('offline - network must not be called'); },
    });
    assert.equal(offlineMgr.getStatus().state, 'ready');
    assert.equal(offlineMgr.getStatus().offlineReady, true);
    const nop = offlineMgr.startPrepare();
    assert.equal(nop.started, false);
    assert.equal((await nop.promise).state, 'ready');
    assert.equal(existsSync(offlineMgr.resolveAssetPath('model/encoder.onnx')), true);

    // 非 Apple Silicon 平台返回 unsupported 且拒绝下载
    const unsupported = createVoiceRuntimeManager({
      miyooHomeDir: home,
      namespace: 'asr',
      manifest: items,
      manifestVersion: 'v-unsupported',
      platformSupported: false,
      unsupportedReason: '仅支持 darwin-arm64',
    });
    assert.equal(unsupported.getStatus().state, 'unsupported');
    assert.equal(unsupported.startPrepare().started, false);
  });
});

describe('voice-local-asr 静音拦截、闲置休眠、HTTP 鉴权与前端流式重转', () => {
  test('[业务] 静音与空文本检测 + PCM/WAV 解码准确性', () => {
    assert.equal(analyzePcmSilence(new Float32Array(0)).silent, true);
    assert.equal(analyzePcmSilence(makeSilentSamples(1600, 0.0005)).silent, true);
    assert.equal(analyzePcmSilence(makeSpeechSamples(1600, 0.25)).silent, false);
    assert.equal(isEmptyOrNoiseTranscript(''), true);
    assert.equal(isEmptyOrNoiseTranscript('   ... 。，！ '), true);
    assert.equal(isEmptyOrNoiseTranscript('<unk>'), true);
    assert.equal(isEmptyOrNoiseTranscript('把按钮圆角改成 8px'), false);

    // 校验 16-bit PCM 解码
    const s16 = new Int16Array([0, 16384, -16384]);
    const decoded = decodeAudioChunkToFloat32(Buffer.from(s16.buffer).toString('base64'), 'pcm_s16le');
    assert.equal(decoded.length, 3);
    assert.ok(Math.abs(decoded[1] - 0.5) < 0.001);
    assert.ok(Math.abs(decoded[2] + 0.5) < 0.001);
  });

  test('[业务] 闲置超时自动卸载工作进程释放内存，活跃会话期间不被误杀，下次秒级唤醒', async () => {
    let starts = 0;
    let stops = 0;
    let scheduledCb = null;
    const reaper = createIdleProcessReaper({
      idleTimeoutMs: 500,
      setTimeoutImpl: cb => { scheduledCb = cb; return 1; },
      clearTimeoutImpl: () => { scheduledCb = null; },
      startProcess: async () => { starts += 1; return { id: starts }; },
      stopProcess: async () => { stops += 1; },
    });

    // 会话活跃期间不触发闲置卸载
    await reaper.acquire();
    assert.equal(reaper.getState().running, true);
    assert.equal(reaper.getState().activeCount, 1);
    assert.equal(scheduledCb, null);

    // 结束会话后安排闲置卸载
    reaper.release();
    assert.equal(reaper.getState().activeCount, 0);
    assert.equal(typeof scheduledCb, 'function');

    // 触发闲置卸载
    scheduledCb();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stops, 1);
    assert.equal(reaper.getState().running, false);

    // 下次请求快速重新唤醒
    await reaper.acquire();
    assert.equal(starts, 2);
    assert.equal(reaper.getState().running, true);
    reaper.release();
    await reaper.dispose();
  });

  test('[隔离] 公网评审模式 403 拦截与同源/PageToken 鉴权校验', async t => {
    const home = makeTempHome(t);
    const items = makeMockManifest([['model/a.onnx', 'data', 'https://huggingface.co/repo/resolve/main/a.onnx']]);
    const service = createVoiceLocalAsrService({
      miyooHomeDir: home,
      manifest: items,
      manifestVersion: 'v-auth',
      platformSupported: true,
      postInstall: null,
      lookupAll: publicLookup,
      requestImpl: async () => makeFakeResponse(200, [items[0]._buf]),
      ...createFakeWorkerFactory(),
    });
    t.after(() => service.dispose());

    const pubServer = await startTempVoiceServer(t, { service, isPublicReview: true });
    for (const [method, subpath] of [
      ['GET', '/api/voice/stream/status'],
      ['POST', '/api/voice/stream/prepare'],
      ['POST', '/api/voice/stream/session'],
    ]) {
      const res = await fetch(`${pubServer.origin}${subpath}`, {
        method,
        headers: { 'X-Miyoo-Page-Token': TEST_TOKEN, Origin: pubServer.origin, 'Content-Type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 403);
    }

    const localServer = await startTempVoiceServer(t, { service, isPublicReview: false });
    // 缺 pageToken 返回 403
    const noTok = await fetch(`${localServer.origin}/api/voice/stream/status`);
    assert.equal(noTok.status, 403);
    // 跨站请求返回 403
    const crossSite = await fetch(`${localServer.origin}/api/voice/stream/status`, {
      headers: { 'X-Miyoo-Page-Token': TEST_TOKEN, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSite.status, 403);
    // Agent 头访问返回 403
    const agentHeader = await fetch(`${localServer.origin}/api/voice/stream/status`, {
      headers: { 'X-Miyoo-Page-Token': TEST_TOKEN, 'X-Miyoo-Agent': 'bot-1' },
    });
    assert.equal(agentHeader.status, 403);
    // POST 缺 Origin 返回 403
    const noOrigin = await fetch(`${localServer.origin}/api/voice/stream/prepare`, {
      method: 'POST',
      headers: { 'X-Miyoo-Page-Token': TEST_TOKEN },
    });
    assert.equal(noOrigin.status, 403);
    // 合法请求返回 200
    const ok = await fetch(`${localServer.origin}/api/voice/stream/status`, {
      headers: { 'X-Miyoo-Page-Token': TEST_TOKEN },
    });
    assert.equal(ok.status, 200);
    const statusJson = await ok.json();
    assert.equal(statusJson.engine, 'sherpa-onnx');
    assert.equal(statusJson.license, 'Apache-2.0');
  });

  test('[业务] 完整端到端流式 partial→final、静音空单 100% 拦截、cancel 与前端 retryLast/confirmSent', async t => {
    const home = makeTempHome(t);
    const items = makeMockManifest([['model/a.onnx', 'data', 'https://huggingface.co/repo/resolve/main/a.onnx']]);
    let normalMode = false;
    const realWorker = createFakeWorkerFactory({
      onPushChunk: (_meta, idx) => (idx === 0
        ? { text: '把按钮', isFinal: false }
        : { text: '把按钮 Hover 改成蓝色', isFinal: false }),
      onFinish: () => ({
        text: normalMode ? '把按钮 Hover 改成蓝色。' : '幻觉文本不该透出',
        isFinal: true,
      }),
    });
    const service = createVoiceLocalAsrService({
      miyooHomeDir: home,
      manifest: items,
      manifestVersion: 'v-e2e',
      platformSupported: true,
      postInstall: null,
      idleTimeoutMs: 60_000,
      lookupAll: publicLookup,
      requestImpl: async () => makeFakeResponse(200, [items[0]._buf]),
      startWorker: realWorker.startWorker,
      stopWorker: realWorker.stopWorker,
    });
    t.after(() => service.dispose());

    const { origin } = await startTempVoiceServer(t, { service, isPublicReview: false });
    const doc = makeDoc();
    // 模拟浏览器同源 fetch 自动携带 Origin 头
    const browserFetch = (url, init = {}) => fetch(url, {
      ...init,
      headers: { Origin: origin, ...(init.headers || {}) },
    });

    // 1. 触发准备并等待就绪
    const initStatus = await fetchVoiceStreamStatus({ baseUrl: origin, doc, fetchImpl: browserFetch });
    assert.equal(initStatus.state, 'idle');
    const prep = await prepareVoiceStreamRuntime({ baseUrl: origin, doc, fetchImpl: browserFetch });
    assert.ok(prep.state === 'downloading' || prep.state === 'ready');
    await service.prepare().promise;
    const readyStatus = await fetchVoiceStreamStatus({ baseUrl: origin, doc, fetchImpl: browserFetch });
    assert.equal(readyStatus.state, 'ready');

    // 2. 全段静音即使底层引擎吐出幻觉也 100% 拦截为空单
    let sawEmpty = false;
    const silentClient = createVoiceLocalStreamClient({
      baseUrl: origin,
      doc,
      fetchImpl: browserFetch,
      onEmpty: () => { sawEmpty = true; },
    });
    await silentClient.start();
    await silentClient.pushAudioChunk(makeSilentSamples(1600, 0.0002));
    const silentRes = await silentClient.finish();
    assert.equal(sawEmpty, true);
    assert.equal(silentRes.empty, true);
    assert.equal(silentRes.text, '');

    // 3. 正常说话增量 partial → final 流程
    normalMode = true;
    const partials = [];
    let finalResult = null;
    const client = createVoiceLocalStreamClient({
      baseUrl: origin,
      doc,
      fetchImpl: browserFetch,
      onPartial: text => partials.push(text),
      onFinal: (text, info) => { finalResult = { text, empty: info.empty }; },
    });
    await client.start();
    await client.pushAudioChunk(makeSpeechSamples(1600, 0.2));
    await client.pushAudioChunk(makeSpeechSamples(1600, 0.2));
    const done = await client.finish();
    assert.deepEqual(partials, ['把按钮', '把按钮 Hover 改成蓝色']);
    assert.equal(done.empty, false);
    assert.equal(done.text, '把按钮 Hover 改成蓝色。');
    assert.deepEqual(finalResult, { text: '把按钮 Hover 改成蓝色。', empty: false });
    // 发送确认前原音保留在内存中
    assert.equal(client.hasRetryableAudio(), true);
    assert.equal(client.getRetainedAudio().length, 3200);

    // 4. 模拟瞬态 finish 失败 → 原音不丢 → retryLast 重转成功 → confirmSent 后清空
    let failNextFinish = true;
    const flakyFetch = async (url, init) => {
      if (failNextFinish && typeof init?.body === 'string' && init.body.includes('"action":"finish"')) {
        failNextFinish = false;
        return new Response(JSON.stringify({ code: 'ASR_TRANSIENT', message: '引擎短暂繁忙' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return await browserFetch(url, init);
    };
    const retryPartials = [];
    let retryFinal = '';
    const retryClient = createVoiceLocalStreamClient({
      baseUrl: origin,
      doc,
      fetchImpl: flakyFetch,
      onPartial: text => retryPartials.push(text),
      onFinal: text => { retryFinal = text; },
    });
    await retryClient.start();
    await retryClient.pushAudioChunk(makeSpeechSamples(1600, 0.25));
    await retryClient.pushAudioChunk(makeSpeechSamples(1600, 0.25));
    await assert.rejects(() => retryClient.finish(), /引擎短暂繁忙/);
    assert.equal(retryClient.hasRetryableAudio(), true);

    retryPartials.length = 0;
    const retried = await retryClient.retryLast({ chunkSize: 1600 });
    assert.equal(retried.empty, false);
    assert.equal(retried.text, '把按钮 Hover 改成蓝色。');
    assert.equal(retryFinal, '把按钮 Hover 改成蓝色。');
    assert.deepEqual(retryPartials, ['把按钮', '把按钮 Hover 改成蓝色']);

    retryClient.confirmSent();
    assert.equal(retryClient.hasRetryableAudio(), false);
    assert.equal(retryClient.getRetainedAudio(), null);

    // 5. 直接 cancel 会释放会话并保持无残留
    const started = await service.startSession({ format: 'pcm_f32le' });
    assert.equal(service.getStatus().activeSessions, 1);
    const chunkRes = await service.pushChunk({
      sessionId: started.sessionId,
      audioBase64: float32ToBase64(makeSpeechSamples(800, 0.2)),
    });
    assert.equal(chunkRes.status, 'listening');
    const cancelled = await service.cancelSession({ sessionId: started.sessionId });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(service.getStatus().activeSessions, 0);
  });

  test('[业务] sherpa-onnx WS 协议：多句 is_final 断句累积不丢字且收到 Done! 帧立即结束无 1.5s 悬挂', async () => {
    class MockWebSocket extends EventTarget {
      static OPEN = 1;
      constructor() {
        super();
        this.readyState = 1;
        this.sent = [];
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(data) {
        this.sent.push(data);
        if (data === 'Done') {
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({ text: '圆角改成 8px', segment: 1, is_final: true }),
            }));
            this.dispatchEvent(new MessageEvent('message', { data: 'Done!' }));
          });
        }
      }
      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event('close'));
      }
      emitJson(obj) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(obj) }));
      }
    }

    let wsInstance;
    class CapturingMockWS extends MockWebSocket {
      constructor(url) { super(url); wsInstance = this; }
    }

    const session = await createSherpaWsSession('ws://127.0.0.1:19999', {
      WebSocketImpl: CapturingMockWS,
      chunkSettleMs: 0,
      finishTimeoutMs: 2000,
    });

    // 第一句说话 → 停顿触发 is_final Reset
    wsInstance.emitJson({ text: '把按钮', segment: 0, is_final: false });
    assert.equal((await session.pushChunk(makeSpeechSamples(160, 0.2))).text, '把按钮');
    wsInstance.emitJson({ text: '把按钮颜色改蓝', segment: 0, is_final: true });
    // 重复同一 segment id 不重复累积
    wsInstance.emitJson({ text: '把按钮颜色改蓝', segment: 0, is_final: true });
    // 第二句开始，payload.text 被 C++ 重置为新句
    wsInstance.emitJson({ text: '圆角', segment: 1, is_final: false });
    assert.equal((await session.pushChunk(makeSpeechSamples(160, 0.2))).text, '把按钮颜色改蓝圆角');

    // 发送 Done → 收到尾句 + "Done!" 应在远小于 1500ms 内完成
    const t0 = Date.now();
    const res = await session.finish();
    const elapsedMs = Date.now() - t0;
    assert.equal(res.isFinal, true);
    assert.equal(res.text, '把按钮颜色改蓝圆角改成 8px');
    assert.ok(elapsedMs < 300, `expected fast Done! settlement, got ${elapsedMs}ms`);
  });

  test('[健壮性] sherpa-onnx WS 协议：支持 is_eof JSON 帧立即结束与英文词间空格拼接', async () => {
    let wsInstance;
    class MockEofWS extends EventTarget {
      static OPEN = 1;
      constructor() {
        super();
        wsInstance = this;
        this.readyState = 1;
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(data) {
        if (data === 'Done') {
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ text: 'Color', segment: 1, is_final: true, is_eof: true }),
          })));
        }
      }
      close() { this.readyState = 3; }
    }
    const session = await createSherpaWsSession('ws://127.0.0.1:19999', {
      WebSocketImpl: MockEofWS,
      chunkSettleMs: 0,
      finishTimeoutMs: 2000,
    });
    wsInstance.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ text: 'Hover', segment: 0, is_final: true }),
    }));
    const t0 = Date.now();
    const res = await session.finish();
    assert.equal(res.text, 'Hover Color');
    assert.ok(Date.now() - t0 < 300);
  });

  test('[修复] defaultStartSherpaWorker：使用 zipformer 模型类型并清洗记录启动崩溃 stderr 且不泄漏监听', async t => {
    const versionDir = makeTempHome(t);
    const binDir = path.join(versionDir, 'runtime', 'extracted', 'bin');
    const modelDir = path.join(versionDir, 'model');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(modelDir, { recursive: true });
    for (const file of [
      path.join(binDir, 'sherpa-onnx-online-websocket-server'),
      path.join(modelDir, 'encoder-epoch-99-avg-1.int8.onnx'),
      path.join(modelDir, 'decoder-epoch-99-avg-1.onnx'),
      path.join(modelDir, 'joiner-epoch-99-avg-1.int8.onnx'),
      path.join(modelDir, 'tokens.txt'),
    ]) {
      writeFileSync(file, '');
    }

    // 1. 进程早期异常退出：核对参数为 --model-type=zipformer 且不含 zipformer2，stderr 截取末尾单行并卸载监听
    let capturedArgs = null;
    let capturedOpts = null;
    let crashedStderr = null;
    const errorLogs = [];
    const logger = { error: msg => errorLogs.push(msg) };
    await assert.rejects(
      () => defaultStartSherpaWorker(versionDir, {
        logger,
        spawnImpl(_bin, args, opts) {
          capturedArgs = args;
          capturedOpts = opts;
          const child = new EventEmitter();
          crashedStderr = new PassThrough();
          child.stderr = crashedStderr;
          child.unref = () => {};
          queueMicrotask(() => {
            crashedStderr.write('x'.repeat(600));
            crashedStderr.write('\n  fatal:\n  init failed  \n');
            child.emit('exit', 1, null);
          });
          return child;
        },
      }),
      err => err.code === 'ASR_WORKER_EXITED' && err.status === 503,
    );
    assert.ok(capturedArgs.includes('--model-type=zipformer'));
    assert.ok(!capturedArgs.some(arg => arg.includes('zipformer2')));
    assert.deepEqual(capturedOpts.stdio, ['ignore', 'ignore', 'pipe']);
    assert.equal(errorLogs.length, 1);
    assert.match(errorLogs[0], /fatal: init failed$/);
    assert.ok(!errorLogs[0].includes('\n'));
    const snippet = errorLogs[0].split('stderr: ')[1] || '';
    assert.ok(Buffer.byteLength(snippet, 'utf8') <= 512);
    assert.equal(crashedStderr.listenerCount('data'), 0);

    // 2. 进程正常就绪：保留 4KB 环形 stderr 缓冲监听，运行期普通噪音与主动停止均不误报且停止后卸载监听
    const readyLogs = [];
    let readyStderr = null;
    let readyServer = null;
    const worker = await defaultStartSherpaWorker(versionDir, {
      logger: { error: msg => readyLogs.push(msg) },
      spawnImpl(_bin, args) {
        const portArg = args.find(arg => arg.startsWith('--port='));
        const port = Number(portArg.slice('--port='.length));
        const child = new EventEmitter();
        readyStderr = new PassThrough();
        child.stderr = readyStderr;
        child.unref = () => {};
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          readyServer?.close();
          queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
        };
        readyServer = net.createServer();
        readyServer.listen(port, '127.0.0.1');
        return child;
      },
    });
    t.after(async () => {
      readyServer?.close();
      await worker.stop();
    });
    assert.equal(readyStderr.listenerCount('data'), 1);
    assert.equal(readyLogs.length, 0);
    readyStderr.write('post-ready noise\n');
    assert.equal(readyLogs.length, 0);
    await worker.stop();
    assert.equal(readyStderr.listenerCount('data'), 0);
    assert.equal(readyLogs.length, 0);
  });
});

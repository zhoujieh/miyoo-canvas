import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCanvasApiResponse, checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { start } from '../src/server.mjs';
import {
  BROWSER_STT_MANIFEST,
  BROWSER_STT_MANIFEST_VERSION,
  BROWSER_STT_TOTAL_BYTES,
  isAllowedBrowserSttHost,
} from '../src/domains/voice/voice-browser-stt-manifest.mjs';
import {
  createBrowserSttManager,
  isTunFakeIp,
  resolveBrowserSttPinnedAddresses,
  validateBrowserSttUrl,
} from '../src/domains/voice/voice-browser-stt.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempHome(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-browser-stt-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeResponse(statusCode, chunks = [], headers = {}) {
  const stream = new PassThrough();
  stream.statusCode = statusCode;
  stream.headers = headers;
  queueMicrotask(() => {
    for (const chunk of chunks) {
      stream.write(chunk);
    }
    stream.end();
  });
  return stream;
}

function makeHttpMock({ method = 'GET', origin = 'http://127.0.0.1:47631', headers = {} } = {}) {
  const host = new URL(origin).host;
  const req = new EventEmitter();
  req.method = method;
  req.headers = {
    host,
    'sec-fetch-site': 'same-origin',
    ...headers,
  };
  let status = 0;
  let resHeaders = {};
  const chunks = [];
  const res = new PassThrough();
  res.writeHead = (code, h = {}) => {
    status = code;
    resHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
  };
  const origEnd = res.end.bind(res);
  res.end = chunk => {
    if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return origEnd();
  };
  res.on('data', c => chunks.push(Buffer.from(c)));
  return {
    req,
    res,
    result: () => ({
      status,
      headers: resHeaders,
      body: Buffer.concat(chunks),
      json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
    }),
  };
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

describe('voice-browser-stt 清单与 URL 安全校验', () => {
  test('[业务] voice-browser-stt-manifest：固定清单为 v4 SenseVoiceSmall int8 且运行时为 ort.wasm.min.mjs', () => {
    assert.equal(BROWSER_STT_MANIFEST_VERSION, 'v4-sensevoice-small-int8-ort');
    assert.equal(BROWSER_STT_MANIFEST[0].key, 'runtime/ort.wasm.min.mjs');
    assert.equal(BROWSER_STT_MANIFEST.length, 6);
    let sum = 0;
    const keys = new Set();
    for (const item of BROWSER_STT_MANIFEST) {
      assert.ok(item.key && !item.key.includes('..') && !keys.has(item.key));
      keys.add(item.key);
      assert.ok(Number.isInteger(item.size) && item.size > 0);
      assert.match(item.sha256, /^[0-9a-f]{64}$/);
      assert.ok(typeof item.contentType === 'string' && item.contentType.length > 0);
      assert.ok(Array.isArray(item.urls) && item.urls.length >= 2);
      for (const url of item.urls) {
        const parsed = validateBrowserSttUrl(url);
        assert.equal(parsed.parsed.protocol, 'https:');
      }
      sum += item.size;
    }
    assert.equal(keys.has('runtime/ort-wasm-simd-threaded.mjs'), true);
    assert.equal(keys.has('runtime/ort-wasm-simd-threaded.wasm'), true);
    assert.equal(keys.has('sensevoice-small/model.int8.onnx'), true);
    assert.equal(keys.has('sensevoice-small/tokens.txt'), true);
    assert.equal(keys.has('sensevoice-small/am.mvn'), true);
    assert.equal(sum, BROWSER_STT_TOTAL_BYTES);
    assert.equal(isAllowedBrowserSttHost('us.aws.cdn.hf.co'), true);
    assert.equal(isAllowedBrowserSttHost('cas-bridge.xethub.hf.co'), true);
    assert.equal(isAllowedBrowserSttHost('evil.example.com'), false);

    // 若已构建 dist，核验独立 Worker 不含 new Function 与旧版 transformers.min.js
    const workerDist = path.join(REPO_ROOT, 'packages/canvas/dist/voice-stt-worker.js');
    if (existsSync(workerDist)) {
      const workerCode = readFileSync(workerDist, 'utf8');
      assert.equal(workerCode.includes('new Function'), false);
      assert.equal(workerCode.includes('transformers.min.js'), false);
      assert.equal(workerCode.includes('runtime/ort.wasm.min.mjs'), true);
    }
  });

  test('[鉴权] validateBrowserSttUrl：拒绝非 HTTPS、非 443 端口、未授权域名、凭据与私网 IP', () => {
    assert.throws(() => validateBrowserSttUrl('http://huggingface.co/a'), { code: 'STT_HTTPS_REQUIRED' });
    assert.throws(() => validateBrowserSttUrl('https://huggingface.co:8443/a'), { code: 'STT_PORT_FORBIDDEN' });
    assert.equal(validateBrowserSttUrl('https://huggingface.co:443/a').parsed.protocol, 'https:');
    assert.throws(() => validateBrowserSttUrl('https://evil.example.com/model.onnx'), { code: 'STT_HOST_FORBIDDEN' });
    assert.throws(() => validateBrowserSttUrl('https://user:pass@huggingface.co/a'), { code: 'STT_URL_AUTH_FORBIDDEN' });
    assert.throws(() => validateBrowserSttUrl('https://127.0.0.1/model.onnx'), { code: 'STT_SSRF_BLOCKED' });
    assert.throws(() => validateBrowserSttUrl('https://169.254.169.254/latest'), { code: 'STT_SSRF_BLOCKED' });
    assert.throws(() => validateBrowserSttUrl('https://198.18.2.231/model.onnx'), { code: 'STT_SSRF_BLOCKED' });
  });

  test('[鉴权] isTunFakeIp 与 resolveBrowserSttPinnedAddresses：放行 TUN Fake-IP 并拦死私网混入', async () => {
    const allowedFakeIps = [
      { address: '198.18.2.231', family: 4 },
      { address: '198.19.1.5', family: 4 },
      { address: '::ffff:198.18.2.231', family: 6 },
      { address: '::ffff:c612:02e7', family: 6 },
    ];
    for (const rec of allowedFakeIps) {
      assert.equal(isTunFakeIp(rec.address), true, `expected Fake-IP: ${rec.address}`);
    }
    const target = validateBrowserSttUrl('https://cdn.jsdelivr.net/npm/pkg/test.js');
    for (const rec of allowedFakeIps) {
      const pinned = await resolveBrowserSttPinnedAddresses(target, async () => [rec]);
      assert.deepEqual(pinned, [rec]);
    }

    const blockedAddresses = [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '192.168.1.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ];
    for (const addr of blockedAddresses) {
      assert.equal(isTunFakeIp(addr), false, `expected non-Fake-IP: ${addr}`);
      await assert.rejects(
        () => resolveBrowserSttPinnedAddresses(target, async () => [{ address: addr, family: addr.includes(':') ? 6 : 4 }]),
        { status: 403, code: 'STT_SSRF_BLOCKED' },
      );
    }
    // 198.18.0.0/15 边界外地址不属于 TUN Fake-IP
    assert.equal(isTunFakeIp('198.17.255.255'), false);
    assert.equal(isTunFakeIp('198.20.0.1'), false);

    // 混入受限地址必须整体拦截
    await assert.rejects(
      () => resolveBrowserSttPinnedAddresses(target, async () => [
        { address: '198.18.2.231', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
      { status: 403, code: 'STT_SSRF_BLOCKED' },
    );
  });
});

describe('voice-browser-stt 下载校验、重定向与缓存管理', () => {
  test('[持久化] browser-stt：重定向至官方 CDN 并通过 SHA-256 校验后原子落盘就绪', async t => {
    const home = makeTempHome(t);
    const payload = Buffer.from('{"model":"whisper-small"}');
    const manifest = [{
      key: 'whisper-small/config.json',
      size: payload.length,
      sha256: sha256Hex(payload),
      contentType: 'application/json; charset=utf-8',
      urls: ['https://hf-mirror.com/onnx-community/whisper-small/resolve/rev/config.json'],
    }];
    const visited = [];
    const manager = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-test',
      lookupAll: publicLookup,
      requestImpl: async ({ url }) => {
        visited.push(url.href);
        if (url.hostname === 'hf-mirror.com') {
          return makeFakeResponse(308, [], {
            location: 'https://us.aws.cdn.hf.co/xet-bridge-us/blob',
          });
        }
        return makeFakeResponse(200, [payload]);
      },
    });

    assert.equal(manager.getStatus().state, 'not_installed');
    const { started, promise } = manager.startDownload();
    assert.equal(started, true);
    const finalStatus = await promise;
    assert.equal(finalStatus.state, 'ready');
    assert.equal(finalStatus.downloadedBytes, payload.length);
    assert.deepEqual(visited, [
      'https://hf-mirror.com/onnx-community/whisper-small/resolve/rev/config.json',
      'https://us.aws.cdn.hf.co/xet-bridge-us/blob',
    ]);
    const asset = manager.resolveAssetFile('whisper-small/config.json');
    assert.equal(asset.stat.size, payload.length);
  });

  test('[鉴权] browser-stt：SHA-256 篡改或体积超限时拒绝落盘并清理 .part 文件', async t => {
    const home = makeTempHome(t);
    const good = Buffer.from('expected-bytes');
    const manifest = [{
      key: 'runtime/test.js',
      size: good.length,
      sha256: sha256Hex(good),
      contentType: 'application/javascript; charset=utf-8',
      urls: ['https://cdn.jsdelivr.net/npm/pkg/test.js'],
    }];

    // 1. 哈希篡改
    const m1 = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-tamper',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(200, [Buffer.from('tampered-bytes')]),
    });
    const r1 = await m1.startDownload().promise;
    assert.equal(r1.state, 'error');
    assert.match(r1.error, /SHA-256/);
    const dir1 = path.join(home, 'stt-browser', 'v-tamper', 'runtime');
    assert.deepEqual(readdirSync(dir1), []);

    // 2. 体积超限
    const m2 = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-oversize',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(200, [Buffer.from('expected-bytes-extra-overflow')]),
    });
    const r2 = await m2.startDownload().promise;
    assert.equal(r2.state, 'error');
    assert.match(r2.error, /体积超出/);
    const dir2 = path.join(home, 'stt-browser', 'v-oversize', 'runtime');
    assert.deepEqual(readdirSync(dir2), []);
  });

  test('[鉴权] browser-stt：拦截重定向至非法域名与 DNS 解析至私网 IP 的 SSRF', async t => {
    const home = makeTempHome(t);
    const payload = Buffer.from('ok');
    const manifest = [{
      key: 'runtime/a.js',
      size: payload.length,
      sha256: sha256Hex(payload),
      contentType: 'application/javascript; charset=utf-8',
      urls: ['https://huggingface.co/a.js'],
    }];

    // 重定向至非法域名
    const m1 = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-redir',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => makeFakeResponse(302, [], { location: 'https://attacker.invalid/a.js' }),
    });
    const r1 = await m1.startDownload().promise;
    assert.equal(r1.state, 'error');
    assert.match(r1.error, /白名单/);

    // DNS 解析到私网回环 IP
    const m2 = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-ssrf',
      lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
      logger: { error() {} },
      requestImpl: async () => {
        throw new Error('should not invoke requestImpl when DNS is private');
      },
    });
    const r2 = await m2.startDownload().promise;
    assert.equal(r2.state, 'error');
    assert.match(r2.error, /受限地址/);

    // DNS 解析到代理 TUN Fake-IP 时允许下载并 pin 到该地址
    let pinnedSeen = null;
    const m3 = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-fake-ip',
      lookupAll: async () => [{ address: '198.18.2.231', family: 4 }],
      logger: { error() {} },
      requestImpl: async ({ pinnedAddress, pinnedFamily }) => {
        pinnedSeen = { pinnedAddress, pinnedFamily };
        return makeFakeResponse(200, [payload]);
      },
    });
    const r3 = await m3.startDownload().promise;
    assert.equal(r3.state, 'ready');
    assert.deepEqual(pinnedSeen, { pinnedAddress: '198.18.2.231', pinnedFamily: 4 });
  });

  test('[业务] browser-stt：单飞并发锁防重复下载，支持取消清 .part 与清理缓存', async t => {
    const home = makeTempHome(t);
    const payload = Buffer.from('0123456789');
    const manifest = [{
      key: 'runtime/slow.js',
      size: payload.length,
      sha256: sha256Hex(payload),
      contentType: 'application/javascript; charset=utf-8',
      urls: ['https://cdn.jsdelivr.net/npm/pkg/slow.js'],
    }];
    let requestCalls = 0;
    let activeStream = null;
    const manager = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-cancel',
      lookupAll: publicLookup,
      requestImpl: async () => {
        requestCalls += 1;
        activeStream = new PassThrough();
        activeStream.statusCode = 200;
        activeStream.headers = {};
        activeStream.write(Buffer.from('0123'));
        return activeStream;
      },
    });

    const first = manager.startDownload();
    const second = manager.startDownload();
    assert.equal(first.started, true);
    assert.equal(second.started, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requestCalls, 1);

    const afterCancel = await manager.cancelDownload();
    assert.equal(afterCancel.state, 'not_installed');
    const dir = path.join(home, 'stt-browser', 'v-cancel', 'runtime');
    assert.deepEqual(readdirSync(dir), []);

    // 正常完成后再清理缓存
    const fastManager = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-cancel',
      lookupAll: publicLookup,
      requestImpl: async () => makeFakeResponse(200, [payload]),
    });
    await fastManager.startDownload().promise;
    assert.equal(fastManager.getStatus().state, 'ready');
    const cleared = await fastManager.clearCache();
    assert.equal(cleared.state, 'not_installed');
    assert.equal(existsSync(path.join(home, 'stt-browser')), false);
  });

  test('[持久化] browser-stt：响应流提前 close 截断时不悬挂且清理 .part，startDownload 清理遗留 .part', async t => {
    const home = makeTempHome(t);
    const payload = Buffer.from('0123456789');
    const manifest = [{
      key: 'runtime/trunc.js',
      size: payload.length,
      sha256: sha256Hex(payload),
      contentType: 'application/javascript; charset=utf-8',
      urls: ['https://cdn.jsdelivr.net/npm/pkg/trunc.js'],
    }];
    const staleDir = path.join(home, 'stt-browser', 'v-trunc', 'runtime');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(path.join(staleDir, 'old.js.part.deadbeef1234'), 'stale');

    const manager = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-trunc',
      lookupAll: publicLookup,
      logger: { error() {} },
      requestImpl: async () => {
        const stream = new PassThrough();
        stream.statusCode = 200;
        stream.headers = {};
        queueMicrotask(() => {
          stream.write(Buffer.from('0123'));
          stream.destroy(); // 不触发 end，直接 close
        });
        return stream;
      },
    });
    const res = await manager.startDownload().promise;
    assert.equal(res.state, 'error');
    assert.match(res.error, /中断/);
    assert.deepEqual(readdirSync(staleDir), []);
  });

  test('[业务] browser-stt：clearCache 与并发 startDownload 互斥，防止删盘竞态', async t => {
    const home = makeTempHome(t);
    const payload = Buffer.from('hello-world');
    const manifest = [{
      key: 'runtime/mutex.js',
      size: payload.length,
      sha256: sha256Hex(payload),
      contentType: 'application/javascript; charset=utf-8',
      urls: ['https://cdn.jsdelivr.net/npm/pkg/mutex.js'],
    }];
    let requestCalls = 0;
    const manager = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-mutex',
      lookupAll: publicLookup,
      requestImpl: async () => {
        requestCalls += 1;
        const stream = new PassThrough();
        stream.statusCode = 200;
        stream.headers = {};
        stream.write(Buffer.from('hel'));
        return stream;
      },
    });

    manager.startDownload();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requestCalls, 1);

    const clearing = manager.clearCache();
    // 清理期间并发触发 startDownload 不得抢入启动新下载
    const raced = manager.startDownload();
    assert.equal(raced.started, false);
    const clearedStatus = await clearing;
    assert.equal(clearedStatus.state, 'not_installed');
    assert.equal(requestCalls, 1);
    assert.equal(existsSync(path.join(home, 'stt-browser')), false);
  });

  test('[持久化] browser-stt：v4 下载就绪后自动清理旧 v2/v3 目录并拒绝跟随软链', async t => {
    const home = makeTempHome(t);
    const cacheRoot = path.join(home, 'stt-browser');
    const legacyV2 = path.join(cacheRoot, 'v2-whisper-small-q8-tf3.8.1');
    const legacyV3 = path.join(cacheRoot, 'v3-whisper-small-q4-tf3.8.1');
    mkdirSync(path.join(legacyV2, 'whisper-small'), { recursive: true });
    writeFileSync(path.join(legacyV2, 'whisper-small', 'old.bin'), 'legacy-v2');
    mkdirSync(path.join(legacyV3, 'whisper-small'), { recursive: true });
    writeFileSync(path.join(legacyV3, 'whisper-small', 'old.bin'), 'legacy-v3');

    const outsideDir = path.join(home, 'outside-keep');
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'keep.txt');
    writeFileSync(outsideFile, 'must-not-delete');
    const symlinkEntry = path.join(cacheRoot, 'v1-symlink');
    symlinkSync(outsideDir, symlinkEntry);

    const payload = Buffer.from('sensevoice-int8-payload');
    const manifest = [{
      key: 'sensevoice-small/model.int8.onnx',
      size: payload.length,
      sha256: sha256Hex(payload),
      contentType: 'application/octet-stream',
      urls: ['https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx'],
    }];
    const manager = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: BROWSER_STT_MANIFEST_VERSION,
      lookupAll: publicLookup,
      requestImpl: async () => makeFakeResponse(200, [payload]),
    });

    const status = await manager.startDownload().promise;
    assert.equal(status.state, 'ready');
    // 旧 v2/v3 真实目录已被清理
    assert.equal(existsSync(legacyV2), false);
    assert.equal(existsSync(legacyV3), false);
    // 新 v4 目录完好保留
    assert.equal(existsSync(path.join(cacheRoot, BROWSER_STT_MANIFEST_VERSION, 'sensevoice-small', 'model.int8.onnx')), true);
    // 软链与软链指向的外部目录未被删除
    assert.equal(existsSync(symlinkEntry), true);
    assert.equal(existsSync(outsideFile), true);
  });
});

describe('voice-browser-stt 路由鉴权、公网 403 物理隔离与资产安全分发', () => {
  test('[隔离] public-review-guard：公网模式物理拦死全部 /api/voice/stt-browser/* 且不暴露本机状态', () => {
    for (const [method, subpath] of [
      ['GET', '/api/voice/stt-browser/status'],
      ['POST', '/api/voice/stt-browser/download'],
      ['POST', '/api/voice/stt-browser/cancel'],
      ['DELETE', '/api/voice/stt-browser/cache'],
      ['GET', '/api/voice/stt-browser/asset/runtime/transformers.web.min.js'],
    ]) {
      const verdict = checkPublicProjectRoute(method, subpath);
      assert.equal(verdict.allowed, false);
      assert.equal(verdict.status, 403);
    }

    const publicPayload = buildCanvasApiResponse({
      data: { canvas: { id: 'c1' } },
      routing: null,
      meta: { slug: 'demo', title: 'Demo' },
      isPublicReview: true,
      browserStt: { enabled: true, state: 'ready', totalBytes: 123, downloadedBytes: 123, modelId: 'x', error: '' },
    });
    assert.deepEqual(publicPayload.runtime.browserStt, { enabled: false });
  });

  test('[鉴权] browser-stt HTTP handler：公网 403、防路径穿越、拒绝符号链接并正常分发已校验资产', async t => {
    const home = makeTempHome(t);
    const payload = Buffer.from('export const ok = 1;');
    const manifest = [{
      key: 'runtime/transformers.web.min.js',
      size: payload.length,
      sha256: sha256Hex(payload),
      contentType: 'application/javascript; charset=utf-8',
      urls: ['https://cdn.jsdelivr.net/npm/pkg/transformers.web.min.js'],
    }];
    const manager = createBrowserSttManager({
      miyooHomeDir: home,
      manifest,
      manifestVersion: 'v-http',
      lookupAll: publicLookup,
      requestImpl: async () => makeFakeResponse(200, [payload]),
    });
    const origin = 'http://127.0.0.1:47631';
    const verifyPageToken = token => token === 'valid-token';

    // 公网模式物理返回 403
    const pub = makeHttpMock({ method: 'GET', origin, headers: { 'x-miyoo-page-token': 'valid-token' } });
    await manager.handle(pub.req, pub.res, '/api/voice/stt-browser/status', {
      origin, verifyPageToken, isPublicReview: true,
    });
    assert.equal(pub.result().status, 403);

    // 缺少 pageToken 拒绝 status
    const noTok = makeHttpMock({ method: 'GET', origin });
    await manager.handle(noTok.req, noTok.res, '/api/voice/stt-browser/status', {
      origin, verifyPageToken, isPublicReview: false,
    });
    assert.equal(noTok.result().status, 403);

    // 先完成下载
    await manager.startDownload().promise;

    // 路径穿越返回 404
    const trav = makeHttpMock({ method: 'GET', origin });
    await manager.handle(trav.req, trav.res, '/api/voice/stt-browser/asset/../../etc/passwd', {
      origin, verifyPageToken, isPublicReview: false,
    });
    assert.equal(trav.result().status, 404);

    // 正常资产分发带安全响应头
    const okAsset = makeHttpMock({ method: 'GET', origin });
    await manager.handle(okAsset.req, okAsset.res, '/api/voice/stt-browser/asset/runtime/transformers.web.min.js', {
      origin, verifyPageToken, isPublicReview: false,
    });
    const assetRes = okAsset.result();
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers['content-type'], 'application/javascript; charset=utf-8');
    assert.equal(assetRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(assetRes.headers['cache-control'], 'private, no-store');
    assert.equal(assetRes.body.toString('utf8'), payload.toString('utf8'));

    // 替换为符号链接后拒绝分发
    const assetPath = path.join(home, 'stt-browser', 'v-http', 'runtime', 'transformers.web.min.js');
    const outsideFile = path.join(home, 'secret.txt');
    writeFileSync(outsideFile, payload);
    rmSync(assetPath);
    symlinkSync(outsideFile, assetPath);
    const symAsset = makeHttpMock({ method: 'GET', origin });
    await manager.handle(symAsset.req, symAsset.res, '/api/voice/stt-browser/asset/runtime/transformers.web.min.js', {
      origin, verifyPageToken, isPublicReview: false,
    });
    assert.equal(symAsset.result().status, 500);
  });

  test('[隔离] server /ui/voice-stt-worker.js：本机模式含 wasm-unsafe-eval 且无 unsafe-eval，公网模式禁用 wasm-unsafe-eval', async t => {
    const distDir = mkdtempSync(path.join(tmpdir(), 'miyoo-stt-dist-'));
    const homeDir = makeTempHome(t);
    t.after(() => rmSync(distDir, { recursive: true, force: true }));
    writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(distDir, 'voice-stt-worker.js'), 'export const worker = true;');
    const fixtureProject = path.join(REPO_ROOT, 'packages/server/test/fixtures/schema-v0');

    const fetchHeader = (port, hostHeader, urlPath) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: { Host: hostHeader },
      }, res => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, csp: res.headers['content-security-policy'] || '' }));
      });
      req.on('error', reject);
      req.end();
    });

    const localApp = await start({ port: 0, dist: distDir, miyooHome: homeDir, project: fixtureProject });
    t.after(() => localApp.close());
    const localWorker = await fetchHeader(localApp.port, new URL(localApp.origin).host, '/ui/voice-stt-worker.js');
    assert.equal(localWorker.status, 200);
    assert.match(localWorker.csp, /script-src 'self' 'wasm-unsafe-eval'/);
    assert.equal(localWorker.csp.includes("'unsafe-eval'"), false);

    const publicApp = await start({
      port: 0,
      dist: distDir,
      miyooHome: homeDir,
      serverMode: 'public-review',
      baseDomain: 'canvas.example.com',
      publicProtocol: 'https',
      cloudConfig: {
        sessionSecret: 'valid-secret-0123456789abcdef',
        projects: { demo: { projectDir: fixtureProject, viewToken: 'v-tok', reviewToken: 'r-tok' } },
      },
    });
    t.after(() => publicApp.close());
    const pubWorker = await fetchHeader(publicApp.port, new URL(publicApp.origin).host, '/ui/voice-stt-worker.js');
    assert.equal(pubWorker.status, 200);
    assert.equal(pubWorker.csp.includes("'wasm-unsafe-eval'"), false);
    assert.equal(pubWorker.csp.includes("'unsafe-eval'"), false);
  });
});

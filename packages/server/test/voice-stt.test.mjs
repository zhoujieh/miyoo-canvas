import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { start } from '../src/server.mjs';
import {
  clearLocalSttCache,
  getServerVoiceRuntimeInfo,
  resolveServerSttConfig,
} from '../src/domains/voice/voice-config.mjs';
import {
  buildMultipartFormData,
  buildWhisperTargetUrl,
  defaultExecFilePromise,
  transcribeViaHttpWhisper,
  transcribeViaLocalCli,
} from '../src/domains/voice/voice-stt.mjs';
import {
  defaultPinnedRequest,
  scrubVoiceText,
  validateAndPinVoiceEndpoint,
} from '../src/domains/voice/voice-summarize.mjs';

const FIXTURE_CANVAS_DIR = new URL('./fixtures/schema-v0/canvas/', import.meta.url);

function buildMinimalWebm() {
  const docType = Buffer.from('webm', 'ascii');
  const docElem = Buffer.concat([Buffer.from([0x42, 0x82, 0x80 | docType.length]), docType]);
  const header = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docElem.length]), docElem]);
  const segment = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xec, 0x84, 0, 0, 0, 0]);
  return Buffer.concat([header, segment]);
}

function buildMinimalWav() {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(0, 40);
  return buf;
}

async function fetchPageToken(projectBase) {
  const url = new URL(`${projectBase}/`);
  const { status, html } = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: Number(url.port), path: url.pathname, method: 'GET', agent: false,
      headers: { Host: url.host, Connection: 'close', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, html: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 200);
  const match = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})"/i.exec(html);
  assert.ok(match, 'HTML 应下发 miyoo-page-token');
  return match[1];
}

async function setupLocalServer(t, voiceSummarizerOptions = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-stt-srv-'));
  const projectDir = path.join(tmp, 'proj');
  const homeDir = path.join(tmp, 'home');
  await cp(FIXTURE_CANVAS_DIR, path.join(projectDir, 'canvas'), { recursive: true });

  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = homeDir;
  let app;
  try {
    app = await start({ project: projectDir, port: 0, voiceSummarizerOptions });
  } finally {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
  }
  t.after(async () => {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  });
  return {
    app,
    origin: app.origin,
    projectBase: `${app.origin}/${app.slug}`,
    port: app.server.address().port,
  };
}

test('[业务] voice-stt：3 级自动发现优先级与公网模式物理隔离 → 严格按序且公网禁本地 CLI 与 voice.json（#189）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-stt-cfg-'));
  t.after(async () => {
    clearLocalSttCache();
    await rm(tmp, { recursive: true, force: true });
  });

  const homeDir = path.join(tmp, 'home');
  const binDir = path.join(tmp, 'bin');
  const modelsDir = path.join(homeDir, 'models');
  await mkdir(modelsDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  const fakeWhisperCpp = path.join(binDir, 'whisper-cli');
  const fakeModel = path.join(modelsDir, 'ggml-small.bin');
  await writeFile(fakeWhisperCpp, '#!/bin/sh\nexit 0\n');
  await chmod(fakeWhisperCpp, 0o755);
  await writeFile(fakeModel, 'fake-ggml-model');

  await writeFile(path.join(homeDir, 'voice.json'), JSON.stringify({
    stt: {
      apiBaseUrl: 'http://whisper.lan.test:8080',
      allowNoKey: true,
      model: 'whisper-large-v3',
    },
  }));

  // 1. 环境变量优先于 voice.json 与本地 CLI
  const envCfg = resolveServerSttConfig({
    env: {
      MIYOO_STT_API_BASE_URL: 'http://stt.lan.test:9000/v1',
      MIYOO_STT_API_KEY: 'sk-stt-env',
      MIYOO_STT_MODEL: 'whisper-1',
    },
    miyooHomeDir: homeDir,
    detectLocalCli: () => ({ cliKind: 'whisper-cli', cliPath: fakeWhisperCpp, modelPath: fakeModel, needsWav: true }),
  });
  assert.equal(envCfg.configured, true);
  assert.equal(envCfg.source, 'env-stt');
  assert.equal(envCfg.transport, 'http');
  assert.equal(envCfg.needsWav, false);

  // 2. 127.0.0.1 可免 Key；官方 api.openai.com 设 allowNoKey 仍不可用
  const localLoopback = resolveServerSttConfig({
    env: { MIYOO_STT_API_BASE_URL: 'http://127.0.0.1:8080/v1' },
    miyooHomeDir: path.join(tmp, 'empty-home'),
    detectLocalCli: () => null,
  });
  assert.equal(localLoopback.configured, true);
  assert.equal(localLoopback.allowNoKey, true);

  const officialNoKey = resolveServerSttConfig({
    env: { MIYOO_STT_API_BASE_URL: 'https://api.openai.com/v1', MIYOO_STT_ALLOW_NO_KEY: '1' },
    miyooHomeDir: path.join(tmp, 'empty-home'),
    detectLocalCli: () => null,
  });
  assert.equal(officialNoKey.configured, false);
  assert.equal(officialNoKey.source, 'none');

  // 3. voice.json stt 字段次之（仅本机模式），且拒绝符号链接
  const fileCfg = resolveServerSttConfig({
    env: {},
    miyooHomeDir: homeDir,
    detectLocalCli: () => ({ cliKind: 'whisper-cli', cliPath: fakeWhisperCpp, modelPath: fakeModel, needsWav: true }),
  });
  assert.equal(fileCfg.source, 'local-config-stt');
  assert.equal(fileCfg.allowNoKey, true);
  assert.equal(fileCfg.needsWav, false);

  const symHome = path.join(tmp, 'sym-home');
  await mkdir(symHome, { recursive: true });
  await symlink(path.join(homeDir, 'voice.json'), path.join(symHome, 'voice.json'));
  const symCfg = resolveServerSttConfig({ env: {}, miyooHomeDir: symHome, detectLocalCli: () => null });
  assert.equal(symCfg.source, 'none');

  // 4. 本地 CLI 自动发现：whisper-cli（需可执行文件与可读 ggml 模型）
  clearLocalSttCache();
  const cliCfg = resolveServerSttConfig({
    env: { PATH: binDir },
    miyooHomeDir: path.join(tmp, 'cli-home'),
  });
  // 没有模型文件时 whisper-cli 不判定可用
  assert.equal(cliCfg.configured, false);

  clearLocalSttCache();
  const cliWithModel = resolveServerSttConfig({
    env: { PATH: binDir, MIYOO_STT_MODEL_PATH: fakeModel },
    miyooHomeDir: path.join(tmp, 'cli-home'),
  });
  assert.equal(cliWithModel.configured, true);
  assert.equal(cliWithModel.source, 'local-whisper');
  assert.equal(cliWithModel.cliKind, 'whisper-cli');
  assert.equal(cliWithModel.needsWav, true);

  // 5. 公网模式物理屏蔽 voice.json 与本地 CLI（仅放行 MIYOO_STT_* 环境变量）
  let cliProbeCalled = false;
  const pubBlocked = resolveServerSttConfig({
    env: {},
    miyooHomeDir: homeDir,
    serverMode: 'public-review',
    detectLocalCli: () => {
      cliProbeCalled = true;
      return { cliKind: 'whisper-cli', cliPath: fakeWhisperCpp, modelPath: fakeModel, needsWav: true };
    },
  });
  assert.equal(pubBlocked.configured, false);
  assert.equal(pubBlocked.source, 'none');
  assert.equal(cliProbeCalled, false);

  const pubEnvAllowed = resolveServerSttConfig({
    env: { MIYOO_STT_API_BASE_URL: 'http://stt.lan.test:9000', MIYOO_STT_ALLOW_NO_KEY: '1' },
    miyooHomeDir: homeDir,
    serverMode: 'public-review',
  });
  assert.equal(pubEnvAllowed.configured, true);
  assert.equal(pubEnvAllowed.source, 'env-stt');
});

test('[鉴权] voice-stt：HTTP Whisper multipart 组装、路径兼容、selfPort/3xx 拦截与 Key 脱敏（#189）', async t => {
  // 1. URL 路径兼容（不带 /v1、带 /v1、带 /audio/transcriptions）
  assert.equal(buildWhisperTargetUrl('http://stt.lan.test:8080'), 'http://stt.lan.test:8080/v1/audio/transcriptions');
  assert.equal(buildWhisperTargetUrl('http://stt.lan.test:8080/v1/'), 'http://stt.lan.test:8080/v1/audio/transcriptions');
  assert.equal(buildWhisperTargetUrl('http://stt.lan.test:8080/custom/audio/transcriptions'), 'http://stt.lan.test:8080/custom/audio/transcriptions');

  // 2. multipart 组装规范
  const audioBytes = buildMinimalWebm();
  const form = buildMultipartFormData({
    audioBytes,
    audioMime: 'audio/webm',
    model: 'whisper-1',
    language: 'zh',
    boundary: '----TestBoundary123',
  });
  assert.equal(form.contentType, 'multipart/form-data; boundary=----TestBoundary123');
  const formStr = form.body.toString('latin1');
  assert.ok(formStr.includes('name="file"; filename="audio.webm"'));
  assert.ok(formStr.includes('Content-Type: audio/webm'));
  assert.ok(formStr.includes('name="model"\r\n\r\nwhisper-1'));
  assert.ok(formStr.includes('name="response_format"\r\n\r\njson'));
  assert.ok(formStr.includes('name="language"\r\n\r\nzh'));

  // 3. 本地回环临时 HTTP Whisper 服务：200 转写 + 3xx 重定向拦截 + 错误日志 Key 脱敏
  const sttSecret = 'sk-stt-secret-token-987654';
  let mode = 'ok';
  let receivedContentType = '';
  let receivedAuth = '';
  const sttServer = http.createServer((req, res) => {
    receivedContentType = req.headers['content-type'] || '';
    receivedAuth = req.headers.authorization || '';
    req.resume();
    req.on('end', () => {
      if (mode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9999/evil' });
        res.end();
        return;
      }
      if (mode === 'error') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`upstream failed for key ${sttSecret}`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: '把搜索框宽度改为 320px' }));
    });
  });
  await new Promise(resolve => sttServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => sttServer.close(resolve)));
  const sttPort = sttServer.address().port;

  const okRes = await transcribeViaHttpWhisper({
    sttConfig: {
      configured: true,
      transport: 'http',
      apiBaseUrl: `http://127.0.0.1:${sttPort}`,
      apiKey: sttSecret,
      model: 'whisper-1',
    },
    audioBytes,
    audioMime: 'audio/webm',
    selfPort: sttPort + 1,
    validateAndPin: validateAndPinVoiceEndpoint,
    requestImpl: defaultPinnedRequest,
    secretsToRedact: [sttSecret],
    scrubText: scrubVoiceText,
  });
  assert.equal(okRes.text, '把搜索框宽度改为 320px');
  assert.ok(receivedContentType.startsWith('multipart/form-data; boundary='));
  assert.equal(receivedAuth, `Bearer ${sttSecret}`);

  // selfPort 强制拦截
  await assert.rejects(
    transcribeViaHttpWhisper({
      sttConfig: { configured: true, transport: 'http', apiBaseUrl: `http://127.0.0.1:${sttPort}`, allowNoKey: true },
      audioBytes,
      audioMime: 'audio/webm',
      selfPort: sttPort,
      validateAndPin: validateAndPinVoiceEndpoint,
      requestImpl: defaultPinnedRequest,
    }),
    err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
  );

  // 3xx 重定向物理拒绝
  mode = 'redirect';
  await assert.rejects(
    transcribeViaHttpWhisper({
      sttConfig: { configured: true, transport: 'http', apiBaseUrl: `http://127.0.0.1:${sttPort}`, allowNoKey: true },
      audioBytes,
      audioMime: 'audio/webm',
      selfPort: sttPort + 1,
      validateAndPin: validateAndPinVoiceEndpoint,
      requestImpl: defaultPinnedRequest,
    }),
    err => err.status === 502 && err.code === 'VOICE_UPSTREAM_REDIRECT_FORBIDDEN',
  );

  // 错误日志 Key 脱敏
  mode = 'error';
  const logs = [];
  await assert.rejects(
    transcribeViaHttpWhisper({
      sttConfig: { configured: true, transport: 'http', apiBaseUrl: `http://127.0.0.1:${sttPort}`, apiKey: sttSecret },
      audioBytes,
      audioMime: 'audio/webm',
      selfPort: sttPort + 1,
      validateAndPin: validateAndPinVoiceEndpoint,
      requestImpl: defaultPinnedRequest,
      secretsToRedact: [sttSecret],
      scrubText: scrubVoiceText,
      logger: { error: msg => logs.push(msg) },
    }),
    err => err.status === 502 && err.code === 'VOICE_STT_FAILED',
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes(sttSecret), false);
  assert.match(logs[0], /\[REDACTED\]|<redacted>/i);
});

test('[业务] voice-stt：本地 CLI 参数数组（shell:false）、临时目录清理、VOICE_AUDIO_NEEDS_WAV 与超时中止（#189）', async () => {
  const cliConfig = {
    configured: true,
    source: 'local-whisper',
    transport: 'cli',
    cliKind: 'whisper-cli',
    cliPath: '/opt/mock/whisper-cli',
    modelPath: '/opt/mock/ggml-small.bin',
    needsWav: true,
  };

  // 1. 非 WAV 输入立即返回 422 VOICE_AUDIO_NEEDS_WAV
  await assert.rejects(
    transcribeViaLocalCli({
      sttConfig: cliConfig,
      audioBytes: buildMinimalWebm(),
      audioMime: 'audio/webm',
      execFileImpl: async () => { throw new Error('should not execute'); },
    }),
    err => err.status === 422 && err.code === 'VOICE_AUDIO_NEEDS_WAV',
  );

  // 2. WAV 输入使用 execFile 参数数组（shell: false），并在 finally 清理独立临时目录
  let capturedCall = null;
  let capturedTmpDir = '';
  const cliResult = await transcribeViaLocalCli({
    sttConfig: cliConfig,
    audioBytes: buildMinimalWav(),
    audioMime: 'audio/wav',
    execFileImpl: async (file, args, options) => {
      capturedCall = { file, args, options };
      capturedTmpDir = options.cwd;
      const dirStat = await stat(capturedTmpDir);
      assert.equal(dirStat.mode & 0o777, 0o700);
      const ofIdx = args.indexOf('-of');
      assert.ok(ofIdx >= 0);
      await writeFile(`${args[ofIdx + 1]}.txt`, '  把卡片阴影调浅一点  \n');
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(cliResult.text, '把卡片阴影调浅一点');
  assert.equal(capturedCall.file, '/opt/mock/whisper-cli');
  assert.equal(capturedCall.options.shell, false);
  assert.equal(capturedCall.args[0], '-m');
  assert.equal(capturedCall.args[1], '/opt/mock/ggml-small.bin');
  await assert.rejects(stat(capturedTmpDir), err => err.code === 'ENOENT');

  // 3. Abort 中止时透传 499 且同样清理临时目录
  let abortedTmpDir = '';
  const abortController = new AbortController();
  await assert.rejects(
    transcribeViaLocalCli({
      sttConfig: cliConfig,
      audioBytes: buildMinimalWav(),
      audioMime: 'audio/wav',
      signal: abortController.signal,
      execFileImpl: async (_file, _args, options) => {
        abortedTmpDir = options.cwd;
        abortController.abort();
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    }),
    err => err.status === 499 && err.code === 'VOICE_ABORTED',
  );
  await assert.rejects(stat(abortedTmpDir), err => err.code === 'ENOENT');
});

test('[业务] voice-stt：主链路 no_audio 自动串联 STT -> 文本提炼、PREFER_STT 直连与 /api/canvas 零明文泄露（#189）', async t => {
  const requests = [];
  const { origin, projectBase } = await setupLocalServer(t, {
    env: {
      MIYOO_VOICE_API_BASE_URL: 'http://10.0.0.5:8787',
      MIYOO_VOICE_ALLOW_NO_KEY: '1',
      MIYOO_STT_API_BASE_URL: 'http://10.0.0.9:9000',
      MIYOO_STT_ALLOW_NO_KEY: '1',
    },
    requestImpl: async req => {
      requests.push({ href: req.url.href, contentType: req.headers['Content-Type'] });
      // 1. 首次音频直传：模拟纯文本网关返回 no_audio
      if (req.url.pathname.includes(':generateContent') && requests.length === 1) {
        return {
          status: 200,
          text: JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"status":"no_audio","summary":"","transcript":""}' }] } }],
          }),
        };
      }
      // 2. 自动触发 STT HTTP Whisper 转写
      if (req.url.pathname.endsWith('/v1/audio/transcriptions')) {
        return {
          status: 200,
          text: JSON.stringify({ text: '嗯把这个标题字号加大到 20px' }),
        };
      }
      // 3. 拿到 transcript 后立刻走同一通用网关文本提炼
      if (req.url.pathname.includes(':generateContent')) {
        return {
          status: 200,
          text: JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"标题字号改为 20px","transcript":"把这个标题字号加大到 20px"}' }] } }],
          }),
        };
      }
      throw new Error(`unexpected request: ${req.url.href}`);
    },
  });

  // /api/canvas 仅下发脱敏枚举，绝不泄露内网 IP/URL
  const canvasRaw = await (await fetch(`${projectBase}/api/canvas`)).text();
  const canvasData = JSON.parse(canvasRaw);
  assert.equal(canvasData.runtime.voiceSttSource, 'env-stt');
  assert.equal(canvasData.runtime.voiceSttNeedsWav, false);
  assert.equal(canvasRaw.includes('10.0.0.9'), false);
  assert.equal(canvasRaw.includes('10.0.0.5'), false);

  const pageToken = await fetchPageToken(projectBase);
  const res = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'Content-Type': 'audio/webm',
    },
    body: buildMinimalWebm(),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    status: 'ok',
    summary: '标题字号改为 20px',
    transcript: '把这个标题字号加大到 20px',
  });
  assert.equal(requests.length, 3);
  assert.ok(requests[1].href.endsWith('/v1/audio/transcriptions'));

  // 2. MIYOO_VOICE_PREFER_STT=1 直接跳过音频直传，一步走 STT -> 文本提炼（仅 2 次上游调用）
  const preferRequests = [];
  const { origin: o2, projectBase: b2 } = await setupLocalServer(t, {
    env: {
      MIYOO_VOICE_API_BASE_URL: 'http://10.0.0.5:8787',
      MIYOO_VOICE_ALLOW_NO_KEY: '1',
      MIYOO_VOICE_PREFER_STT: '1',
      MIYOO_STT_API_BASE_URL: 'http://10.0.0.9:9000',
      MIYOO_STT_ALLOW_NO_KEY: '1',
    },
    requestImpl: async req => {
      preferRequests.push(req.url.pathname);
      if (req.url.pathname.endsWith('/v1/audio/transcriptions')) {
        return { status: 200, text: JSON.stringify({ text: '按钮改成圆角 8px' }) };
      }
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"按钮改为圆角 8px","transcript":"按钮改成圆角 8px"}' }] } }],
        }),
      };
    },
  });
  const token2 = await fetchPageToken(b2);
  const res2 = await fetch(`${b2}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: o2,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': token2,
      'Content-Type': 'audio/webm',
    },
    body: buildMinimalWebm(),
  });
  assert.equal(res2.status, 200);
  assert.equal(preferRequests.length, 2);
  assert.ok(preferRequests[0].endsWith('/v1/audio/transcriptions'));

  // 3. 无 STT 时 no_audio 仍透传 audioUnsupported: true
  const { origin: o3, projectBase: b3 } = await setupLocalServer(t, {
    env: { MIYOO_VOICE_API_BASE_URL: 'http://10.0.0.5:8787', MIYOO_VOICE_ALLOW_NO_KEY: '1' },
    detectLocalCli: () => null,
    requestImpl: async () => ({
      status: 200,
      text: JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"status":"no_audio","summary":"","transcript":""}' }] } }],
      }),
    }),
  });
  const token3 = await fetchPageToken(b3);
  const res3 = await fetch(`${b3}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: o3,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': token3,
      'Content-Type': 'audio/webm',
    },
    body: buildMinimalWebm(),
  });
  assert.equal(res3.status, 200);
  assert.deepEqual(await res3.json(), {
    status: 'empty',
    summary: '',
    transcript: '',
    audioUnsupported: true,
  });

  // 4. getServerVoiceRuntimeInfo 零明文路径泄露（本地 CLI 模式仅返回枚举与布尔）
  const runtimeInfo = getServerVoiceRuntimeInfo({
    env: { GEMINI_API_KEY: 'k-secret' },
    detectLocalCli: () => ({ cliKind: 'whisper-cli', cliPath: '/secret/bin/whisper-cli', modelPath: '/secret/models/ggml.bin', needsWav: true }),
  });
  assert.deepEqual(runtimeInfo, {
    voiceSummarizeEnabled: true,
    voiceSummarizeSource: 'env-gemini',
    voiceSummarizeProtocol: 'gemini',
    voiceSttSource: 'local-whisper',
    voiceSttNeedsWav: true,
  });
  assert.equal(JSON.stringify(runtimeInfo).includes('/secret/'), false);
});

test('[鉴权] voice-stt：AbortSignal 强杀忽略 SIGTERM 的子进程并等待退出后清理临时目录（P0-1 #189）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-stt-kill-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const pidFile = path.join(tmp, 'child.pid');
  let capturedTmpDir = '';
  const abortController = new AbortController();

  const childScript = [
    "const fs = require('node:fs');",
    "process.on('SIGTERM', () => {});",
    'fs.writeFileSync(process.argv[1], String(process.pid));',
    'setInterval(() => {}, 60000);',
  ].join(' ');

  const cliPromise = transcribeViaLocalCli({
    sttConfig: {
      configured: true,
      source: 'local-whisper',
      transport: 'cli',
      cliKind: 'whisper-cli',
      cliPath: '/opt/mock/whisper-cli',
      modelPath: '/opt/mock/ggml-small.bin',
      needsWav: true,
    },
    audioBytes: buildMinimalWav(),
    audioMime: 'audio/wav',
    signal: abortController.signal,
    execFileImpl: (_file, _args, options) => {
      capturedTmpDir = options.cwd;
      return defaultExecFilePromise(process.execPath, ['-e', childScript, pidFile], options);
    },
  });

  // 等待真实子进程启动并落盘 PID（实等说明：需确认子进程已注册 SIGTERM 忽略处理器）
  let childPid = 0;
  for (let i = 0; i < 100; i += 1) {
    try {
      const raw = await readFile(pidFile, 'utf8');
      if (raw.trim()) {
        childPid = Number(raw.trim());
        break;
      }
    } catch {
      // 尚未落盘继续短等
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(Number.isInteger(childPid) && childPid > 0, '测试子进程应已启动并写入 PID');

  abortController.abort();
  await assert.rejects(cliPromise, err => err.status === 499 && err.code === 'VOICE_ABORTED');

  // promise settle 时子进程已被 SIGKILL 彻底杀死且临时目录已清理干净
  assert.throws(() => process.kill(childPid, 0), err => err.code === 'ESRCH');
  assert.ok(capturedTmpDir);
  await assert.rejects(stat(capturedTmpDir), err => err.code === 'ENOENT');
});

test('[鉴权] voice-stt：CLI 白名单、绝对路径、模型符号链接与参数注入纵深防御（P0-2 & P2-1 #189）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-stt-sec-'));
  t.after(async () => {
    clearLocalSttCache();
    await rm(tmp, { recursive: true, force: true });
  });

  const homeDir = path.join(tmp, 'home');
  const binDir = path.join(tmp, 'bin');
  const modelsDir = path.join(tmp, 'models');
  await mkdir(homeDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(modelsDir, { recursive: true });

  const badBin = path.join(binDir, 'not-whisper');
  const goodBin = path.join(binDir, 'whisper-cli');
  const realModel = path.join(modelsDir, 'ggml-base.bin');
  const symModel = path.join(modelsDir, 'ggml-link.bin');
  await writeFile(badBin, '#!/bin/sh\nexit 0\n');
  await writeFile(goodBin, '#!/bin/sh\nexit 0\n');
  await chmod(badBin, 0o755);
  await chmod(goodBin, 0o755);
  await writeFile(realModel, 'model-bytes');
  await symlink(realModel, symModel);

  // 1. voice.json cliPath 指向非白名单程序被拒
  await writeFile(path.join(homeDir, 'voice.json'), JSON.stringify({ stt: { cliPath: badBin, modelPath: realModel } }));
  assert.equal(resolveServerSttConfig({ env: { PATH: '' }, miyooHomeDir: homeDir }).configured, false);

  // 2. 相对路径 cliPath / modelPath 被拒
  await writeFile(path.join(homeDir, 'voice.json'), JSON.stringify({ stt: { cliPath: 'whisper-cli', modelPath: 'ggml-base.bin' } }));
  clearLocalSttCache();
  assert.equal(resolveServerSttConfig({ env: { PATH: '' }, miyooHomeDir: homeDir }).configured, false);

  // 3. 模型符号链接（voice.json 与 MIYOO_STT_MODEL_PATH）均被拒
  await writeFile(path.join(homeDir, 'voice.json'), JSON.stringify({ stt: { cliPath: goodBin, modelPath: symModel } }));
  clearLocalSttCache();
  assert.equal(resolveServerSttConfig({ env: { PATH: '' }, miyooHomeDir: homeDir }).configured, false);

  clearLocalSttCache();
  assert.equal(resolveServerSttConfig({
    env: { PATH: binDir, MIYOO_STT_MODEL_PATH: symModel },
    miyooHomeDir: path.join(tmp, 'empty-home'),
  }).configured, false);

  // 4. `-` 开头 model（如 --help）或非法 language 在配置与执行双层均被拒
  clearLocalSttCache();
  assert.equal(resolveServerSttConfig({
    env: { PATH: binDir, MIYOO_STT_MODEL_PATH: realModel, MIYOO_STT_MODEL: '--help' },
    miyooHomeDir: path.join(tmp, 'empty-home'),
  }).configured, false);

  await assert.rejects(
    transcribeViaLocalCli({
      sttConfig: { configured: true, transport: 'cli', cliKind: 'mlx_whisper', cliPath: '/opt/mock/mlx_whisper', model: '--help', needsWav: true },
      audioBytes: buildMinimalWav(),
      audioMime: 'audio/wav',
      execFileImpl: async () => { throw new Error('should not execute'); },
    }),
    err => err.status === 503 && err.code === 'VOICE_STT_NOT_CONFIGURED',
  );

  await assert.rejects(
    transcribeViaLocalCli({
      sttConfig: { configured: true, transport: 'cli', cliKind: 'whisper-cli', cliPath: '/opt/mock/whisper-cli', modelPath: '/opt/mock/ggml-small.bin', needsWav: true },
      audioBytes: buildMinimalWav(),
      audioMime: 'audio/wav',
      language: '--evil-flag',
      execFileImpl: async () => { throw new Error('should not execute'); },
    }),
    err => err.status === 503 && err.code === 'VOICE_STT_NOT_CONFIGURED',
  );

  // 5. P2-1：multipart CRLF 注入拒绝与官方域名 allowNoKey 二次拦截
  assert.throws(
    () => buildMultipartFormData({ audioBytes: buildMinimalWebm(), audioMime: 'audio/webm', model: 'whisper-1\r\nX-Evil: 1' }),
    err => err.status === 400 && err.code === 'VOICE_STT_INVALID_INPUT',
  );
  await assert.rejects(
    transcribeViaHttpWhisper({
      sttConfig: { configured: true, transport: 'http', apiBaseUrl: 'https://api.openai.com/v1', allowNoKey: true, apiKey: '' },
      audioBytes: buildMinimalWebm(),
      audioMime: 'audio/webm',
      validateAndPin: async url => ({ url: new URL(url), hostname: 'api.openai.com', port: 443, pinnedAddresses: [{ address: '1.2.3.4', family: 4 }], isLocalInference: false }),
      requestImpl: async () => { throw new Error('should not send'); },
    }),
    err => err.status === 503 && err.code === 'VOICE_STT_NOT_CONFIGURED',
  );
});

test('[业务] voice-stt：mode=text 系统提示词不含 no_audio 冲突条款且 mode=audio 保留（P1-1 #189）', async t => {
  const capturedBodies = [];
  const { origin, projectBase } = await setupLocalServer(t, {
    env: {
      MIYOO_VOICE_API_BASE_URL: 'http://10.0.0.5:8787',
      MIYOO_VOICE_ALLOW_NO_KEY: '1',
      MIYOO_STT_API_BASE_URL: 'http://10.0.0.9:9000',
      MIYOO_STT_ALLOW_NO_KEY: '1',
    },
    requestImpl: async req => {
      if (req.url.pathname.endsWith('/v1/audio/transcriptions')) {
        return { status: 200, text: JSON.stringify({ text: '把按钮文案改为保存' }) };
      }
      const parsed = JSON.parse(req.body);
      const sysPrompt = parsed?.systemInstruction?.parts?.[0]?.text || '';
      capturedBodies.push(sysPrompt);
      if (capturedBodies.length === 1) {
        return {
          status: 200,
          text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"status":"no_audio","summary":"","transcript":""}' }] } }] }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"按钮文案改为保存","transcript":"把按钮文案改为保存"}' }] } }] }),
      };
    },
  });

  const pageToken = await fetchPageToken(projectBase);
  const res = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'audio/webm' },
    body: buildMinimalWebm(),
  });
  assert.equal(res.status, 200);
  assert.equal(capturedBodies.length, 2);
  // 首次 audio 模式保留 no_audio 区分条款
  assert.ok(capturedBodies[0].includes('no_audio'));
  // STT 转写后二次 text 模式绝不含 no_audio 或强迫听取音频条款
  assert.equal(capturedBodies[1].includes('no_audio'), false);
  assert.equal(capturedBodies[1].includes('请直接听取音频'), false);
});

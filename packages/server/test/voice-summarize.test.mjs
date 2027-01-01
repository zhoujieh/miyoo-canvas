import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../src/server.mjs';
import {
  DEFAULT_VOICE_SYSTEM_PROMPT,
  buildGeminiTargetUrl,
  detectAudioUnsupportedHint,
  getServerVoiceRuntimeInfo,
  isServerVoiceSummarizeConfigured,
  parseVoiceSummarizeResponse,
  resolveServerVoiceConfig,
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
    const req = http.request({ host: '127.0.0.1', port: Number(url.port), path: url.pathname, method: 'GET', agent: false, headers: { Host: url.host, Connection: 'close', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' } }, res => { const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, html: Buffer.concat(chunks).toString('utf8') })); });
    req.on('error', reject); req.end();
  });
  assert.equal(status, 200); const match = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})"/i.exec(html); assert.ok(match, 'HTML 应下发 miyoo-page-token'); return match[1];
}

async function setupLocalServer(t, voiceSummarizerOptions = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-voice-test-'));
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

test('[业务] voice-summarize：系统提示词、能力位与结果解析（含 code fence 与静音拦截） → 行为准确', () => {
  assert.ok(DEFAULT_VOICE_SYSTEM_PROMPT.includes('短话直出'));
  assert.ok(DEFAULT_VOICE_SYSTEM_PROMPT.includes('长聊取拍板'));
  assert.ok(DEFAULT_VOICE_SYSTEM_PROMPT.includes('待确认：'));

  assert.equal(isServerVoiceSummarizeConfigured({}), false);
  assert.equal(isServerVoiceSummarizeConfigured({ MIYOO_VOICE_API_KEY: 'test-key' }), true);
  assert.equal(isServerVoiceSummarizeConfigured({ MIYOO_VOICE_API_BASE_URL: 'http://127.0.0.1:8080/v1' }), true);

  const geminiRaw = JSON.stringify({
    candidates: [{
      content: {
        parts: [{ text: '```json\n{"status":"ok","summary":"按钮间距改为 8px","transcript":"嗯把这个按钮间距改成 8px"}\n```' }],
      },
    }],
  });
  assert.deepEqual(parseVoiceSummarizeResponse(geminiRaw, 'gemini'), {
    status: 'ok',
    summary: '按钮间距改为 8px',
    transcript: '嗯把这个按钮间距改成 8px',
  });

  const emptyRaw = JSON.stringify({
    choices: [{ message: { content: '{"status":"empty","summary":"","transcript":""}' } }],
  });
  assert.deepEqual(parseVoiceSummarizeResponse(emptyRaw, 'openai'), {
    status: 'empty',
    summary: '',
    transcript: '',
  });
});

test('[鉴权] voice-summarize：出站 SSRF 防护、DNS Pinning 与 MiYoo 自身端口拦截 → 严格拒绝非法目标', async () => {
  // 自定义外部地址强制 https
  await assert.rejects(
    validateAndPinVoiceEndpoint('http://api.example.com/v1/chat/completions', { isCustom: true, selfPort: 47631 }),
    err => err.status === 400 && err.code === 'VOICE_HTTPS_REQUIRED',
  );

  // 内网字面量 IP 拒绝
  await assert.rejects(
    validateAndPinVoiceEndpoint('https://169.254.169.254/latest/meta-data', { isCustom: true, selfPort: 47631 }),
    err => err.status === 403 && err.code === 'VOICE_SSRF_BLOCKED',
  );

  // DNS 解析出私网 IP 拒绝（防 DNS Rebinding）
  await assert.rejects(
    validateAndPinVoiceEndpoint('https://rebind.example.com/v1', {
      isCustom: true,
      selfPort: 47631,
      lookupAll: async () => [{ address: '10.0.0.5', family: 4 }],
    }),
    err => err.status === 403 && err.code === 'VOICE_SSRF_BLOCKED',
  );

  // 本地推理指向 MiYoo 自身监听端口必须拦截
  await assert.rejects(
    validateAndPinVoiceEndpoint('http://127.0.0.1:47631/api/status', { isCustom: true, selfPort: 47631 }),
    err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
  );
  await assert.rejects(
    validateAndPinVoiceEndpoint('http://localhost:47631/v1', { isCustom: true, selfPort: 47631 }),
    err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
  );

  // 本地推理指向其他端口放行
  const localPinned = await validateAndPinVoiceEndpoint('http://127.0.0.1:11434/v1/chat/completions', {
    isCustom: true,
    selfPort: 47631,
  });
  assert.equal(localPinned.isLocalInference, true);
  assert.equal(localPinned.port, 11434);

  // 公网域名 DNS Pinning 通过
  const publicPinned = await validateAndPinVoiceEndpoint('https://generativelanguage.googleapis.com/v1beta', {
    isCustom: true,
    selfPort: 47631,
    lookupAll: async () => [{ address: '142.250.190.42', family: 4 }],
  });
  assert.equal(publicPinned.pinnedAddresses[0].address, '142.250.190.42');
});

test('[鉴权] voice-summarize：入站全模式鉴权（Token/Origin/Sec-Fetch-Site/Agent头）、Gemini x-goog-api-key 与脱敏 → 全链路守护', async t => {
  const capturedCalls = [];
  const loggedErrors = [];
  const secretKey = 'AIzaSyTestSecretKey1234567890';
  const webm = buildMinimalWebm();

  const { origin, projectBase } = await setupLocalServer(t, {
    env: { MIYOO_VOICE_API_KEY: secretKey, MIYOO_VOICE_MODEL: 'gemini-2.5-flash' },
    lookupAll: async () => [{ address: '142.250.190.42', family: 4 }],
    logger: { error: msg => loggedErrors.push(msg) },
    requestImpl: async req => {
      capturedCalls.push(req);
      if (req.headers['x-goog-api-key'] === 'trigger-upstream-error') {
        return { status: 401, text: `Invalid key: trigger-upstream-error and ${secretKey}` };
      }
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"顶部标题加粗","transcript":"把顶部标题加粗一点"}' }] } }],
        }),
      };
    },
  });

  // /api/canvas 仅下发布尔能力位，不含密钥
  const canvasData = await (await fetch(`${projectBase}/api/canvas`)).json();
  assert.equal(canvasData.runtime.voiceSummarizeEnabled, true);
  assert.equal(JSON.stringify(canvasData).includes(secretKey), false);

  const pageToken = await fetchPageToken(projectBase);

  // 1. 缺 Page Token 拒绝 403
  const noTokenRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'audio/webm' },
    body: webm,
  });
  assert.equal(noTokenRes.status, 403);

  // 2. 跨站 Sec-Fetch-Site 拒绝 403
  const crossSiteRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'cross-site',
      'X-Miyoo-Page-Token': pageToken,
      'Content-Type': 'audio/webm',
    },
    body: webm,
  });
  assert.equal(crossSiteRes.status, 403);

  // 3. Agent 代理头拒绝 403
  const agentProxyRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Miyoo-Agent': 'claude-1',
      'Content-Type': 'audio/webm',
    },
    body: webm,
  });
  assert.equal(agentProxyRes.status, 403);

  // 4. 正常 Gemini 提炼：key 走 x-goog-api-key 头，URL 无 key
  const okRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'Content-Type': 'audio/webm;codecs=opus',
    },
    body: webm,
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.deepEqual(okBody, { status: 'ok', summary: '顶部标题加粗', transcript: '把顶部标题加粗一点' });
  assert.equal(capturedCalls[0].headers['x-goog-api-key'], secretKey);
  assert.equal(capturedCalls[0].url.search, '');

  // 5. 上游错误日志与响应体均彻底脱敏，不泄露密钥
  const errRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Miyoo-Voice-Api-Key': 'trigger-upstream-error',
      'Content-Type': 'audio/webm',
    },
    body: webm,
  });
  assert.equal(errRes.status, 502);
  const errText = await errRes.text();
  assert.equal(errText.includes('trigger-upstream-error'), false);
  assert.equal(errText.includes(secretKey), false);
  assert.equal(loggedErrors.some(line => line.includes(secretKey) || line.includes('trigger-upstream-error')), false);
  assert.equal(loggedErrors.some(line => line.includes('[miyoo-voice]') && line.includes('<redacted>')), true);
});

test('[鉴权] voice-summarize：上游 3xx 重定向物理禁止跟随与并发上限 3+6 → 精确拦截', async t => {
  // 真实本地 HTTP 服务返回 302 重定向
  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://127.0.0.1:9999/steal' });
    res.end();
  });
  await new Promise(resolve => redirectServer.listen(0, '127.0.0.1', resolve));
  const redirectPort = redirectServer.address().port;
  t.after(() => new Promise(resolve => redirectServer.close(resolve)));

  const { origin, projectBase } = await setupLocalServer(t, {
    env: {},
    logger: { error: () => {} },
  });
  const pageToken = await fetchPageToken(projectBase);

  const redirectRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Miyoo-Voice-Api-Base-Url': `http://127.0.0.1:${redirectPort}/v1/chat/completions`,
      'X-Miyoo-Voice-Model': 'gpt-4o-audio-preview',
      'Content-Type': 'audio/wav',
    },
    body: buildMinimalWav(),
  });
  assert.equal(redirectRes.status, 502);
  const redirectBody = await redirectRes.json();
  assert.equal(redirectBody.code, 'VOICE_UPSTREAM_REDIRECT_FORBIDDEN');
});

test('[鉴权] voice-summarize：全局并发信号量（maxConcurrent=1, maxQueue=1） → 超队返回 429', async t => {
  const waiters = [];
  const entered = [];
  let notifyEntered = null;
  const waitForEnterCount = count => new Promise(resolve => {
    if (entered.length >= count) return resolve();
    notifyEntered = () => { if (entered.length >= count) resolve(); };
  });

  const { origin, projectBase } = await setupLocalServer(t, {
    env: { MIYOO_VOICE_API_KEY: 'k-test' },
    maxConcurrent: 1,
    maxQueue: 1,
    lookupAll: async () => [{ address: '142.250.190.42', family: 4 }],
    requestImpl: () => new Promise(resolve => {
      entered.push(true);
      notifyEntered?.();
      waiters.push(() => resolve({
        status: 200,
        text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"ok","transcript":"ok"}' }] } }] }),
      }));
    }),
  });
  const pageToken = await fetchPageToken(projectBase);
  const webm = buildMinimalWebm();
  const post = () => fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'audio/webm' },
    body: webm,
  });

  const p1 = post();
  await waitForEnterCount(1);
  // p1 占满运行位后并发发 p2/p3：先入队者等待，后到者立即命中并发上限 429
  const p2 = post();
  const p3 = post();
  const firstDone = await Promise.race([
    p2.then(res => ({ key: 'p2', res })),
    p3.then(res => ({ key: 'p3', res })),
  ]);
  assert.equal(firstDone.res.status, 429);
  const queued = firstDone.key === 'p2' ? p3 : p2;
  waiters.shift()();
  const r1 = await p1;
  assert.equal(r1.status, 200);
  await waitForEnterCount(2);
  waiters.shift()();
  const rQueued = await queued;
  assert.equal(rQueued.status, 200);
});

test('[鉴权] voice-summarize：公网评审模式禁用个人 API 配置并强制单 IP 6 次/分限流 → 403 与 429', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-voice-public-'));
  const projectDir = path.join(tmp, 'proj');
  const homeDir = path.join(tmp, 'home');
  await cp(FIXTURE_CANVAS_DIR, path.join(projectDir, 'canvas'), { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = homeDir;
  let app;
  try {
    app = await start({
      port: 0,
      serverMode: 'public-review',
      cloudConfig: {
        sessionSecret: 'pub-voice-test-session-secret-9f8e7d6c5b4a3210',
        projects: {
          'pub-voice': {
            projectDir,
            reviewToken: 'rev-secret-1234',
            viewToken: 'view-secret-1234',
          },
        },
      },
      voiceSummarizerOptions: {
        env: { MIYOO_VOICE_API_KEY: 'srv-voice-key' },
        lookupAll: async () => [{ address: '142.250.190.42', family: 4 }],
        requestImpl: async () => ({
          status: 200,
          text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"公网要点","transcript":"公网原话"}' }] } }] }),
        }),
      },
    });
  } finally {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
  }
  t.after(async () => {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  const origin = app.origin;
  const projectBase = `${origin}/pub-voice`;

  // 登录 commenter 会话
  const authRes = await fetch(`${projectBase}/api/auth`, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'rev-secret-1234' }),
  });
  assert.equal(authRes.status, 200);
  const cookie = authRes.headers.getSetCookie().map(c => c.split(';', 1)[0]).join('; ');

  const htmlRes = await fetch(`${projectBase}/`, { headers: { Cookie: cookie } });
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  const tokenMatch = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})"/i.exec(html);
  assert.ok(tokenMatch, '公网登录页应下发 miyoo-page-token');
  const pageToken = tokenMatch[1];
  const webm = buildMinimalWebm();

  // 1. 携带自定义 API 头直接 403 PUBLIC_CUSTOM_API_FORBIDDEN
  const customRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Miyoo-Voice-Api-Key': 'user-own-key',
      'Content-Type': 'audio/webm',
    },
    body: webm,
  });
  assert.equal(customRes.status, 403);
  const customBody = await customRes.json();
  assert.equal(customBody.code, 'PUBLIC_CUSTOM_API_FORBIDDEN');

  // 2. 单 IP 6 次/分限流（前 1 次已计入，再发 5 次成功，第 7 次返回 429）
  for (let i = 0; i < 5; i += 1) {
    const okRes = await fetch(`${projectBase}/api/voice/summarize`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: cookie,
        'Sec-Fetch-Site': 'same-origin',
        'X-Miyoo-Page-Token': pageToken,
        'Content-Type': 'audio/webm',
      },
      body: webm,
    });
    assert.equal(okRes.status, 200);
  }
  const limitedRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'Content-Type': 'audio/webm',
    },
    body: webm,
  });
  assert.equal(limitedRes.status, 429);
});

test('[鉴权] voice-summarize：自定义 apiBaseUrl 留空个人 Key 时严禁回退外发服务端 MIYOO_VOICE_API_KEY（#174）', async t => {
  const captured = [];
  const serverKey = 'AIzaSyServerOnlySecretKey987654321';
  const { origin, projectBase } = await setupLocalServer(t, {
    env: { MIYOO_VOICE_API_KEY: serverKey, MIYOO_VOICE_MODEL: 'gemini-2.5-flash' },
    lookupAll: async () => [{ address: '142.250.190.42', family: 4 }],
    requestImpl: async req => {
      captured.push(req);
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: '{"status":"ok","summary":"本地推理要点","transcript":"本地原话"}' } }] }),
      };
    },
  });
  const pageToken = await fetchPageToken(projectBase);

  // 1. 自定义外部 HTTPS 地址且留空 Key：返回 503 VOICE_NOT_CONFIGURED，绝不外发服务端 Key
  const extRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Miyoo-Voice-Api-Base-Url': 'https://custom-third-party.example.com/v1/chat/completions',
      'X-Miyoo-Voice-Model': 'gpt-4o-audio-preview',
      'Content-Type': 'audio/wav',
    },
    body: buildMinimalWav(),
  });
  assert.equal(extRes.status, 503);
  assert.equal((await extRes.json()).code, 'VOICE_NOT_CONFIGURED');
  assert.equal(captured.length, 0);

  // 2. 自定义本地回环地址且留空 Key：免 Key 放行，且请求头绝不携带服务端 Key
  const localRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Miyoo-Voice-Api-Base-Url': 'http://127.0.0.1:11434/v1/chat/completions',
      'X-Miyoo-Voice-Model': 'local-audio',
      'Content-Type': 'audio/wav',
    },
    body: buildMinimalWav(),
  });
  assert.equal(localRes.status, 200);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].headers.Authorization, undefined);
  assert.equal(captured[0].headers['x-goog-api-key'], undefined);
  assert.equal(JSON.stringify(captured[0].headers).includes(serverKey), false);
});

test('[业务] voice-summarize：多级自动发现优先级、Gemini 路径补全与 voice.json 符号链接拒绝（#186）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-voice-cfg-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const homeDir = path.join(tmp, 'home');
  await mkdir(homeDir, { recursive: true });
  await writeFile(path.join(homeDir, 'voice.json'), JSON.stringify({
    apiBaseUrl: 'http://gateway.lan.test:8787',
    allowNoKey: true,
    model: 'gemini-2.5-flash',
  }));

  // 1. 严格优先级：MIYOO_VOICE_* > GEMINI_API_KEY > OPENAI_API_KEY > voice.json > none
  const r1 = resolveServerVoiceConfig({
    env: { MIYOO_VOICE_API_KEY: 'k-voice', GEMINI_API_KEY: 'k-gem', OPENAI_API_KEY: 'k-oa' },
    miyooHomeDir: homeDir,
  });
  assert.equal(r1.source, 'env-voice');
  assert.equal(r1.apiKey, 'k-voice');

  const r2 = resolveServerVoiceConfig({
    env: { GEMINI_API_KEY: 'k-gem', GOOGLE_GEMINI_BASE_URL: 'http://gateway.lan.test:8787', OPENAI_API_KEY: 'k-oa' },
    miyooHomeDir: homeDir,
  });
  assert.equal(r2.source, 'env-gemini');
  assert.equal(r2.protocol, 'gemini');
  assert.equal(r2.apiBaseUrl, 'http://gateway.lan.test:8787');

  const r3 = resolveServerVoiceConfig({
    env: { OPENAI_API_KEY: 'k-oa', OPENAI_BASE_URL: 'https://oa.example.test/v1' },
    miyooHomeDir: homeDir,
  });
  assert.equal(r3.source, 'env-openai');
  assert.equal(r3.protocol, 'openai');
  assert.equal(r3.model, 'gpt-4o-mini-audio-preview');

  const r4 = resolveServerVoiceConfig({ env: {}, miyooHomeDir: homeDir });
  assert.equal(r4.source, 'local-config');
  assert.equal(r4.allowNoKey, true);

  // 官方默认域名配 allowNoKey 无效（含 FQDN 末尾点）
  assert.equal(resolveServerVoiceConfig({
    env: { MIYOO_VOICE_API_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta', MIYOO_VOICE_ALLOW_NO_KEY: '1' },
  }).configured, false);
  assert.equal(resolveServerVoiceConfig({
    env: { MIYOO_VOICE_API_BASE_URL: 'https://generativelanguage.googleapis.com./v1beta', MIYOO_VOICE_ALLOW_NO_KEY: '1' },
  }).configured, false);

  // 2. Gemini URL 拼接兼容带/不带 /v1beta、/v1 与 /models/...
  assert.equal(
    buildGeminiTargetUrl('http://gateway.lan.test:8787', 'gemini-2.5-flash'),
    'http://gateway.lan.test:8787/v1beta/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(
    buildGeminiTargetUrl('https://proxy.example.test/v1beta/', 'gemini-2.5-flash'),
    'https://proxy.example.test/v1beta/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(
    buildGeminiTargetUrl('https://proxy.example.test/v1', 'gemini-2.5-flash'),
    'https://proxy.example.test/v1/models/gemini-2.5-flash:generateContent',
  );

  // 3. 公网模式物理跳过通用环境变量与 voice.json
  const pubInfo = getServerVoiceRuntimeInfo({
    env: { GEMINI_API_KEY: 'k-gem', OPENAI_API_KEY: 'k-oa' },
    miyooHomeDir: homeDir,
    serverMode: 'public-review',
  });
  assert.deepEqual(pubInfo, {
    voiceSummarizeEnabled: false,
    voiceSummarizeSource: 'none',
    voiceSummarizeProtocol: null,
    voiceSttSource: 'none',
    voiceSttNeedsWav: false,
  });

  // 4. voice.json 为符号链接时拒绝读取
  const symHome = path.join(tmp, 'sym-home');
  await mkdir(symHome, { recursive: true });
  await symlink(path.join(homeDir, 'voice.json'), path.join(symHome, 'voice.json'));
  assert.equal(resolveServerVoiceConfig({ env: {}, miyooHomeDir: symHome }).source, 'none');
});

test('[鉴权] voice-summarize：服务端与自定义 RFC1918 内网网关放行但仍拦 selfPort/3xx 且 /api/canvas 零明文泄露（#186）', async t => {
  // 1. validateAndPinVoiceEndpoint：isCustom: true 放行 RFC1918 字面量（详见 voice-private-lan.test.mjs）；isCustom: false 放行内网但拦 selfPort
  const trustedLan = await validateAndPinVoiceEndpoint('http://10.0.0.5:8787/v1beta', { isCustom: false, selfPort: 47631 });
  assert.equal(trustedLan.pinnedAddresses[0].address, '10.0.0.5');
  await assert.rejects(
    validateAndPinVoiceEndpoint('http://gateway.lan.test:47631/v1beta', {
      isCustom: false,
      selfPort: 47631,
      lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
    }),
    err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
  );
  for (const loopbackUrl of [
    'http://[::ffff:127.0.0.1]:47631/v1',
    'http://[::ffff:0.0.0.0]:47631/v1',
    'http://0.0.0.1:47631/v1',
  ]) {
    await assert.rejects(
      validateAndPinVoiceEndpoint(loopbackUrl, { isCustom: false, selfPort: 47631 }),
      err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
    );
  }
  await assert.rejects(
    validateAndPinVoiceEndpoint('http://gateway.lan.test:47631/v1', {
      isCustom: false,
      selfPort: 47631,
      lookupAll: async () => [{ address: '::ffff:7f00:1', family: 6 }],
    }),
    err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
  );

  // 2. 服务端 allowNoKey 托管内网网关直通，且 /api/canvas 仅下发脱敏枚举不含 URL/Key
  const captured = [];
  const { origin, projectBase } = await setupLocalServer(t, {
    env: {
      MIYOO_VOICE_API_BASE_URL: 'http://10.0.0.5:8787',
      MIYOO_VOICE_ALLOW_NO_KEY: '1',
    },
    requestImpl: async req => {
      captured.push(req);
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"内网网关提炼","transcript":"原话"}' }] } }],
        }),
      };
    },
  });
  const canvasRes = await fetch(`${projectBase}/api/canvas`);
  assert.equal(canvasRes.status, 200);
  const canvasRaw = await canvasRes.text();
  const canvasData = JSON.parse(canvasRaw);
  assert.equal(canvasData.runtime.voiceSummarizeEnabled, true);
  assert.equal(canvasData.runtime.voiceSummarizeSource, 'env-voice');
  assert.equal(canvasData.runtime.voiceSummarizeProtocol, 'gemini');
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
  assert.equal(captured.length, 1);
  assert.ok(captured[0].url.href.endsWith('/v1beta/models/gemini-2.5-flash:generateContent'));

  // 3. 官方默认域名无 Key 时仍返回 503 VOICE_NOT_CONFIGURED
  const { origin: origin2, projectBase: base2 } = await setupLocalServer(t, {
    env: { MIYOO_VOICE_API_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta', MIYOO_VOICE_ALLOW_NO_KEY: '1' },
    lookupAll: async () => [{ address: '142.250.190.42', family: 4 }],
  });
  const token2 = await fetchPageToken(base2);
  const res503 = await fetch(`${base2}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin2,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': token2,
      'Content-Type': 'audio/webm',
    },
    body: buildMinimalWebm(),
  });
  assert.equal(res503.status, 503);
  assert.equal((await res503.json()).code, 'VOICE_NOT_CONFIGURED');

  // 4. 服务端 env-openai 下仅覆盖模型名（留空 apiBaseUrl）仍保持 openai 协议对齐前端 WAV 重采样
  const oaCaptured = [];
  const { origin: origin3, projectBase: base3 } = await setupLocalServer(t, {
    env: { OPENAI_API_KEY: 'sk-oa-test', OPENAI_BASE_URL: 'http://10.0.0.8:8787/v1' },
    requestImpl: async req => {
      oaCaptured.push(req);
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content: '{"status":"ok","summary":"模型覆盖","transcript":"原话"}' } }] }) };
    },
  });
  const token3 = await fetchPageToken(base3);
  const resOa = await fetch(`${base3}/api/voice/summarize`, {
    method: 'POST',
    headers: {
      Origin: origin3,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': token3,
      'X-Miyoo-Voice-Model': 'gemini-compat-alias',
      'Content-Type': 'audio/wav',
    },
    body: buildMinimalWav(),
  });
  assert.equal(resOa.status, 200);
  assert.equal(oaCaptured.length, 1);
  assert.ok(oaCaptured[0].url.href.endsWith('/v1/chat/completions'));
});

test('[业务] voice-summarize：detectAudioUnsupportedHint 精准区分音频未透传与真静音 → 音频未透传附 audioUnsupported（#186）', () => {
  assert.equal(detectAudioUnsupportedHint('未收到可听取的音频内容，请重新上传'), true);
  assert.equal(detectAudioUnsupportedHint('NO_AUDIO provided in request'), true);
  assert.equal(detectAudioUnsupportedHint(''), false);
  assert.equal(detectAudioUnsupportedHint('全段静音无有效修改意见'), false);

  const droppedAudioRaw = JSON.stringify({
    candidates: [{ content: { parts: [{ text: '{"status":"empty","summary":"未收到可听取的音频内容","transcript":""}' }] } }],
  });
  assert.deepEqual(parseVoiceSummarizeResponse(droppedAudioRaw, 'gemini', { mode: 'audio' }), {
    status: 'empty',
    summary: '',
    transcript: '',
    audioUnsupported: true,
  });

  // 普通真静音仍返回不带 audioUnsupported 的原始结构
  const realSilenceRaw = JSON.stringify({
    candidates: [{ content: { parts: [{ text: '{"status":"empty","summary":"","transcript":""}' }] } }],
  });
  const silenceParsed = parseVoiceSummarizeResponse(realSilenceRaw, 'gemini', { mode: 'audio' });
  assert.deepEqual(silenceParsed, { status: 'empty', summary: '', transcript: '' });

  // 显式 no_audio 精准标记 audioUnsupported
  const noAudioRaw = JSON.stringify({
    candidates: [{ content: { parts: [{ text: '{"status":"no_audio","summary":"","transcript":""}' }] } }],
  });
  assert.deepEqual(parseVoiceSummarizeResponse(noAudioRaw, 'gemini', { mode: 'audio' }), {
    status: 'empty',
    summary: '',
    transcript: '',
    audioUnsupported: true,
  });
  assert.equal(Object.hasOwn(silenceParsed, 'audioUnsupported'), false);
});

test('[鉴权] voice-summarize：application/json 文本提炼模式（Gemini 与 OpenAI）及安全与限长校验 → 正常提炼且非法/超限拒绝（#186）', async t => {
  const geminiCalls = [];
  const { origin, projectBase } = await setupLocalServer(t, {
    env: { MIYOO_VOICE_API_KEY: 'gem-text-key', MIYOO_VOICE_MODEL: 'gemini-2.5-flash' },
    lookupAll: async () => [{ address: '142.250.190.42', family: 4 }],
    requestImpl: async req => {
      geminiCalls.push(req);
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"status":"ok","summary":"顶部按钮间距改小到 8px","transcript":"嗯顶部按钮间距改小到 8px"}' }] } }],
        }),
      };
    },
  });
  const token = await fetchPageToken(projectBase);

  // 1. 缺 Page Token 拒绝 403
  const noTok = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: '按钮改小' }),
  });
  assert.equal(noTok.status, 403);

  // 2. 空逐字稿或超 10000 字拒绝 400
  const emptyRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: '   ' }),
  });
  assert.equal(emptyRes.status, 400);
  assert.equal((await emptyRes.json()).code, 'VOICE_TRANSCRIPT_INVALID');

  const tooLongRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: 'a'.repeat(10_001) }),
  });
  assert.equal(tooLongRes.status, 400);

  // 3. 请求体超过 64 KiB 拒绝 413
  const over64k = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: '测'.repeat(25_000) }),
  });
  assert.equal(over64k.status, 413);

  // 4. Gemini 纯文本模式正常提炼且请求体不含 inlineData
  const gemRes = await fetch(`${projectBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': token, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ transcript: '嗯顶部按钮间距改小到 8px' }),
  });
  assert.equal(gemRes.status, 200);
  assert.deepEqual(await gemRes.json(), {
    status: 'ok',
    summary: '顶部按钮间距改小到 8px',
    transcript: '嗯顶部按钮间距改小到 8px',
  });
  assert.equal(geminiCalls.length, 1);
  assert.equal(geminiCalls[0].body.includes('inlineData'), false);

  // 5. OpenAI 兼容端点纯文本模式正常提炼且请求体不含 input_audio
  const oaCalls = [];
  const { origin: oaOrigin, projectBase: oaBase } = await setupLocalServer(t, {
    env: { OPENAI_API_KEY: 'sk-oa-text', OPENAI_BASE_URL: 'http://10.0.0.9:8787/v1' },
    requestImpl: async req => {
      oaCalls.push(req);
      return {
        status: 200,
        text: JSON.stringify({
          choices: [{ message: { content: '{"status":"ok","summary":"卡片圆角改为 12px","transcript":""}' } }],
        }),
      };
    },
  });
  const oaToken = await fetchPageToken(oaBase);
  const oaRes = await fetch(`${oaBase}/api/voice/summarize`, {
    method: 'POST',
    headers: { Origin: oaOrigin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': oaToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: '把卡片圆角改成 12px' }),
  });
  assert.equal(oaRes.status, 200);
  // 若上游漏填 transcript，服务端自动回填输入逐字稿
  assert.deepEqual(await oaRes.json(), {
    status: 'ok',
    summary: '卡片圆角改为 12px',
    transcript: '把卡片圆角改成 12px',
  });
  assert.equal(oaCalls.length, 1);
  assert.equal(oaCalls[0].body.includes('input_audio'), false);
});


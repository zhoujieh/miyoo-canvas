import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import {
  DEFAULT_POLISH_IDLE_MS,
  LOCAL_POLISH_MANIFEST,
  LOCAL_POLISH_SYSTEM_PROMPT,
  PAUSE_POLISH_SYSTEM_PROMPT,
  createLocalPolishManager,
  deterministicPausePolish,
  handleVoicePolishRequest,
  isAllowedPolishHost,
  isWithinPauseLengthGuardrail,
  validatePolishDownloadUrl,
  waitForPolishHealth,
} from '../src/domains/voice/voice-local-polish.mjs';

function makeTempHome(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-voice-polish-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFakeStream(statusCode, buf, headers = {}) {
  const stream = new PassThrough();
  stream.statusCode = statusCode;
  stream.headers = headers;
  queueMicrotask(() => {
    if (buf !== undefined) stream.write(buf);
    stream.end();
  });
  return stream;
}

function makeHttpMock({ method = 'POST', url = undefined, origin = 'http://127.0.0.1:48123', body = null, headers = {} } = {}) {
  const host = new URL(origin).host;
  const req = new PassThrough();
  req.method = method;
  req.url = url || (method === 'GET' ? '/api/voice/polish/status' : '/api/voice/polish');
  req.headers = {
    host,
    origin,
    'sec-fetch-site': 'same-origin',
    'x-miyoo-page-token': 'valid-token',
    'content-type': 'application/json',
    ...headers,
  };
  if (body !== null) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    req.end(Buffer.from(raw, 'utf8'));
  } else {
    req.end();
  }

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
  return {
    req,
    res,
    result: () => ({
      status,
      headers: resHeaders,
      json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
    }),
  };
}

function createFakeManifest(version = 'v-test') {
  const runtimeData = Buffer.from('fake-tar-gz-bytes');
  const modelData = Buffer.from('fake-gguf-model-bytes');
  return {
    version,
    runtimeData,
    modelData,
    manifest: [
      {
        key: 'runtime/llama-test.tar.gz',
        kind: 'runtime-archive',
        license: 'MIT',
        size: runtimeData.length,
        sha256: sha256Hex(runtimeData),
        urls: ['https://github.com/ggml-org/llama.cpp/releases/download/test/llama-test.tar.gz'],
      },
      {
        key: 'model/qwen-test.gguf',
        kind: 'model',
        license: 'Apache-2.0',
        size: modelData.length,
        sha256: sha256Hex(modelData),
        urls: ['https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/test/qwen-test.gguf'],
      },
    ],
  };
}

function seedInstalledRuntime(homeDir, fake) {
  const root = path.join(homeDir, 'voice-runtime', 'polish', fake.version);
  mkdirSync(path.join(root, 'runtime', 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'model'), { recursive: true });
  writeFileSync(path.join(root, 'runtime', 'llama-test.tar.gz'), fake.runtimeData);
  writeFileSync(path.join(root, 'runtime', 'bin', 'llama-server'), '#!/bin/sh\n');
  writeFileSync(path.join(root, 'model', 'qwen-test.gguf'), fake.modelData);
}

describe('voice-local-polish', () => {
  test('[业务] 停顿确定性兜底：去口水词、去口吃与同音纠错 → 产出精简准确文本', () => {
    const out = deterministicPausePolish('嗯，那个，就是说把欧卡的绘画面板原角改大一点，，，', {
      hotwords: ['Orca', '会话', '圆角'],
    });
    assert.equal(out, '把Orca的会话面板圆角改大一点');
    assert.equal(isWithinPauseLengthGuardrail('把欧卡的绘画改成圆角', '把Orca的会话改成圆角'), true);
    assert.equal(isWithinPauseLengthGuardrail('把派丁改成16', '把Padding改成16'), true);
    assert.equal(isWithinPauseLengthGuardrail('改一下圆角', '请把当前选中按钮的圆角修改为更大更柔和的样式'), false);
  });

  test('[业务] pause 模式防扩写与锁定段保护：模型扩写或篡改 lockedSegments 时 → 回退兜底且 100% 原样保留手改片段', async t => {
    const home = makeTempHome(t);
    const fake = createFakeManifest();
    seedInstalledRuntime(home, fake);

    const capturedPayloads = [];
    let mockReply = '请把当前Orca界面里所有按钮的样式都全面重新设计一遍并增加说明文案';
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      waitReadyImpl: async () => true,
      allocatePort: async () => 50123,
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.kill = () => {};
        return proc;
      },
      chatRequestImpl: async ({ payload }) => {
        capturedPayloads.push(payload);
        return { status: 200, text: JSON.stringify({ choices: [{ message: { content: mockReply } }] }) };
      },
    });
    t.after(() => manager.dispose());

    const locked = '手动改好的8px圆角';
    // 含超长/复杂语句越过 Tier-2 门控，验证 Tier-3 LLM 防扩写与锁定段保护
    const complexText = `嗯那个把欧卡的${locked}和绘画标题对齐，然后再把卡片底部的文字间距和阴影层次都统一理一下`;
    const resExpand = await manager.polish({
      mode: 'pause',
      text: complexText,
      hotwords: ['Orca', '会话'],
      lockedSegments: [locked],
    });
    assert.equal(resExpand.guardrailTriggered, true);
    assert.equal(resExpand.source, 'deterministic-fallback');
    assert.ok(resExpand.text.includes(locked));
    assert.ok(resExpand.text.includes('Orca'));
    assert.ok(resExpand.text.includes('会话'));
    assert.equal(capturedPayloads[0].messages[0].content, PAUSE_POLISH_SYSTEM_PROMPT);
    assert.equal(capturedPayloads[0].cache_prompt, true);
    assert.ok(capturedPayloads[0].messages[1].content.includes('[[__LOCK_0__]]'));

    // 模型篡改/丢弃锁定占位符时必须拒绝并原样保护手改段
    mockReply = '把Orca的8像素圆角和会话标题对齐，再把卡片底部的文字间距和阴影层次都统一理一下';
    const resTampered = await manager.polish({
      mode: 'pause',
      text: complexText,
      hotwords: ['Orca', '会话'],
      lockedSegments: [locked],
    });
    assert.equal(resTampered.guardrailTriggered, true);
    assert.ok(resTampered.text.includes(locked));

    // 正常合规返回时应走 local-llm 并还原锁定段
    mockReply = '把Orca的[[__LOCK_0__]]和会话标题对齐，再把卡片底部的文字间距和阴影层次统一理一下';
    const resOk = await manager.polish({
      mode: 'pause',
      text: complexText,
      hotwords: ['Orca', '会话'],
      lockedSegments: [locked],
    });
    assert.equal(resOk.source, 'local-llm');
    assert.equal(resOk.tier, 'tier3-llm');
    assert.equal(resOk.guardrailTriggered, false);
    assert.equal(resOk.text, `把Orca的${locked}和会话标题对齐，再把卡片底部的文字间距和阴影层次统一理一下`);
  });

  test('[业务] submit/stop 模式：短指令 Tier-1 零等待直出并去单句尾句号，长段口述走纯文本结构化分条', async t => {
    const home = makeTempHome(t);
    const fake = createFakeManifest();
    seedInstalledRuntime(home, fake);

    const calls = [];
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      waitReadyImpl: async () => true,
      allocatePort: async () => 50124,
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.kill = () => {};
        return proc;
      },
      chatRequestImpl: async ({ payload }) => {
        calls.push(payload);
        return {
          status: 200,
          text: JSON.stringify({
            choices: [{
              message: {
                content: '- 顶部导航栏留白再增加一些\n- 底部确认按钮圆角统一改成胶囊形状并加强悬停反馈\n- 错误提示气泡文字精简到一行以内',
              },
            }],
          }),
        };
      },
    });
    t.after(() => manager.dispose());

    const shortRes = await manager.polish({
      mode: 'submit',
      text: '嗯，把欧卡按钮改大一点。',
      hotwords: ['Orca'],
    });
    assert.equal(shortRes.source, 'fast-path');
    assert.equal(shortRes.tier, 'tier1');
    assert.equal(shortRes.rawText, '嗯，把欧卡按钮改大一点。');
    assert.equal(shortRes.changed, true);
    assert.equal(shortRes.text, '把Orca按钮改大一点');
    assert.equal(calls.length, 0);

    const longText = '首先把登录页面顶部导航栏的留白再增加一些，方便手机端单手点击。其次把底部确认按钮的圆角统一改成胶囊形状并加强悬停反馈。最后把错误提示气泡的文字精简到一行以内，避免遮挡表单输入框内容。';
    const longRes = await manager.polish({
      mode: 'stop',
      text: longText,
      hotwords: ['胶囊', '留白'],
    });
    assert.equal(longRes.source, 'local-llm');
    assert.equal(longRes.tier, 'tier3-llm');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cache_prompt, true);
    assert.equal(calls[0].messages[0].content, LOCAL_POLISH_SYSTEM_PROMPT);
    assert.ok(longRes.summary.includes('- 顶部导航栏留白再增加一些'));
  });

  test('[业务] 运行时未就绪优雅降级：未下载模型时仍返回可用去口水/分条结果', async t => {
    const home = makeTempHome(t);
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: createFakeManifest().manifest,
      manifestVersion: 'v-missing',
      autoStartDownload: false,
      platform: 'darwin',
      arch: 'arm64',
    });
    t.after(() => manager.dispose());

    assert.equal(manager.getStatus().state, 'not_installed');
    const shortRes = await manager.polish({
      mode: 'pause',
      text: '呃，那个，把哈弗效果和流白调一下',
      hotwords: ['Hover', '留白'],
    });
    assert.equal(shortRes.tier, 'tier1');
    assert.equal(shortRes.source, 'fast-path');
    assert.equal(shortRes.text, '把Hover效果和留白调一下');

    const submitRes = await manager.polish({
      mode: 'submit',
      text: '第一把导航栏字号调大到十六像素以便阅读，第二把底部弹出抽屉的遮罩透明度再降低一些不要太黑，最后把所有图标统一对齐到网格中线上。',
      hotwords: ['导航栏', '抽屉'],
    });
    assert.equal(submitRes.degraded, true);
    assert.equal(submitRes.tier, 'deterministic-fallback');
    assert.ok(submitRes.text.includes('\n- '));
  });

  test('[业务] 闲置自动休眠：超过 idleTimeoutMs 后自动终止 llama-server 释放内存', async t => {
    const home = makeTempHome(t);
    const fake = createFakeManifest();
    seedInstalledRuntime(home, fake);

    let clock = 1000;
    let killed = 0;
    const timers = [];
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      idleTimeoutMs: DEFAULT_POLISH_IDLE_MS,
      platform: 'darwin',
      arch: 'arm64',
      now: () => clock,
      waitReadyImpl: async () => true,
      setTimer: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry;
      },
      clearTimer: entry => {
        if (entry) entry.cleared = true;
      },
      allocatePort: async () => 50125,
      spawnImpl: (_bin, args) => {
        assert.ok(args.includes('--host') && args.includes('127.0.0.1'));
        const proc = new EventEmitter();
        proc.kill = () => { killed += 1; };
        return proc;
      },
      chatRequestImpl: async () => ({
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: '把Orca对齐' } }] }),
      }),
    });
    t.after(() => manager.dispose());

    assert.equal(DEFAULT_POLISH_IDLE_MS, 90_000);
    await manager.polish({ mode: 'stop', text: '首先把欧卡标题对齐到网格中线，其次把卡片底部按钮间距拉大，最后去掉多余说明文字', hotwords: ['Orca'] });
    assert.equal(manager.getStatus().running, true);
    assert.equal(killed, 0);

    clock += DEFAULT_POLISH_IDLE_MS + 1;
    const activeTimer = timers.filter(item => !item.cleared && item.ms === DEFAULT_POLISH_IDLE_MS).at(-1);
    assert.ok(activeTimer);
    activeTimer.fn();

    assert.equal(killed, 1);
    assert.equal(manager.getStatus().running, false);
  });

  test('[鉴权] 下载白名单、SHA-256 校验与符号链接防护 → 拦截非法域名、篡改产物与软链', async t => {
    assert.equal(isAllowedPolishHost('huggingface.co'), true);
    assert.equal(isAllowedPolishHost('hf-mirror.com'), true);
    assert.equal(isAllowedPolishHost('github.com'), true);
    assert.equal(isAllowedPolishHost('evil.example.com'), false);
    assert.throws(() => validatePolishDownloadUrl('http://huggingface.co/model.gguf'));
    assert.throws(() => validatePolishDownloadUrl('https://evil.example.com/model.gguf'));
    // 上游清单不得包含伪造占位 SHA-256
    for (const item of LOCAL_POLISH_MANIFEST) {
      assert.match(item.sha256, /^[0-9a-f]{64}$/);
      assert.ok(item.size > 0);
    }

    // 下载并校验 SHA-256 成功
    const home = makeTempHome(t);
    const fake = createFakeManifest();
    const okManager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      lookupAll: async () => [{ address: '151.101.1.1', family: 4 }],
      downloadRequestImpl: async ({ url }) => {
        const buf = url.href.endsWith('.tar.gz') ? fake.runtimeData : fake.modelData;
        return makeFakeStream(200, buf);
      },
      extractArchiveImpl: async (_archive, destDir) => {
        writeFileSync(path.join(destDir, 'llama-server'), '#!/bin/sh\n');
      },
    });
    const finalStatus = await okManager.startDownload().promise;
    assert.equal(finalStatus.state, 'ready');
    assert.ok(existsSync(path.join(okManager.versionDir(), 'model', 'qwen-test.gguf')));

    // SHA-256 不匹配必须失败并清理 .part
    const badHome = makeTempHome(t);
    const badManager = createLocalPolishManager({
      miyooHomeDir: badHome,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      lookupAll: async () => [{ address: '151.101.1.1', family: 4 }],
      downloadRequestImpl: async ({ url }) => {
        const buf = Buffer.alloc(url.href.endsWith('.tar.gz') ? fake.runtimeData.length : fake.modelData.length, 0x58);
        return makeFakeStream(200, buf);
      },
      logger: { error: () => {} },
    });
    const badStatus = await badManager.startDownload().promise;
    assert.equal(badStatus.state, 'error');
    assert.match(badStatus.error, /SHA-256/);

    // 符号链接目录必须被拒绝
    const symHome = makeTempHome(t);
    const realTarget = makeTempHome(t);
    mkdirSync(path.join(symHome, 'voice-runtime'), { recursive: true });
    symlinkSync(realTarget, path.join(symHome, 'voice-runtime', 'polish'));
    const symManager = createLocalPolishManager({
      miyooHomeDir: symHome,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      logger: { error: () => {} },
    });
    const symStatus = await symManager.startDownload().promise;
    assert.equal(symStatus.state, 'error');
    assert.match(symStatus.error, /不安全|符号链接/);
  });

  test('[鉴权] handleVoicePolishRequest：公网 403、缺失令牌 403、同源状态与顺句路由正常', async t => {
    const home = makeTempHome(t);
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: createFakeManifest().manifest,
      manifestVersion: 'v-route',
      autoStartDownload: false,
      platform: 'darwin',
      arch: 'arm64',
    });
    t.after(() => manager.dispose());

    const pub = makeHttpMock({ method: 'POST', body: { mode: 'pause', text: '测试' } });
    await handleVoicePolishRequest(pub.req, pub.res, {
      origin: 'http://127.0.0.1:48123',
      verifyPageToken: tok => tok === 'valid-token',
      isPublicReview: true,
      manager,
    });
    assert.equal(pub.result().status, 403);

    const noTok = makeHttpMock({
      method: 'POST',
      body: { mode: 'pause', text: '测试' },
      headers: { 'x-miyoo-page-token': '' },
    });
    await handleVoicePolishRequest(noTok.req, noTok.res, {
      origin: 'http://127.0.0.1:48123',
      verifyPageToken: tok => tok === 'valid-token',
      manager,
    });
    assert.equal(noTok.result().status, 403);

    const statusMock = makeHttpMock({ method: 'GET' });
    await handleVoicePolishRequest(statusMock.req, statusMock.res, {
      origin: 'http://127.0.0.1:48123',
      verifyPageToken: tok => tok === 'valid-token',
      manager,
    });
    assert.equal(statusMock.result().status, 200);
    assert.equal(statusMock.result().json().state, 'not_installed');

    const polishMock = makeHttpMock({
      method: 'POST',
      body: { mode: 'pause', text: '嗯把欧卡的画版对齐', hotwords: ['Orca', '画板'] },
    });
    await handleVoicePolishRequest(polishMock.req, polishMock.res, {
      origin: 'http://127.0.0.1:48123',
      verifyPageToken: tok => tok === 'valid-token',
      manager,
    });
    assert.equal(polishMock.result().status, 200);
    assert.equal(polishMock.result().json().text, '把Orca的画板对齐');
  });

  test('[业务] ensureServerRunning 透出 stderr 尾行且 /prepare ready 异步预热不阻塞响应', async t => {
    let prewarmCalled = 0;
    const readyFakeManager = {
      startDownload: () => ({ started: false, status: { state: 'ready', running: false } }),
      ensureServerRunning: () => { prewarmCalled += 1; return new Promise(() => {}); },
    };
    const prep = makeHttpMock({ method: 'POST', url: '/api/voice/polish/prepare', body: {} });
    await handleVoicePolishRequest(prep.req, prep.res, {
      origin: 'http://127.0.0.1:48123',
      verifyPageToken: tok => tok === 'valid-token',
      manager: readyFakeManager,
    });
    assert.equal(prep.result().status, 200);
    assert.equal(prewarmCalled, 1);

    const home = makeTempHome(t);
    const fake = createFakeManifest();
    seedInstalledRuntime(home, fake);
    const logs = [];
    let spawnOpts = null;
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      allocatePort: async () => 50129,
      waitReadyImpl: async () => false,
      logger: { error: msg => logs.push(msg) },
      spawnImpl: (_bin, _args, opts) => {
        spawnOpts = opts;
        const proc = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.stderr.resume = () => {};
        proc.kill = () => {};
        queueMicrotask(() => {
          proc.stderr.emit('data', Buffer.from('X'.repeat(600) + 'metal-init-failed'));
          proc.emit('exit', 1);
        });
        return proc;
      },
    });
    t.after(() => manager.dispose());

    const res = await manager.ensureServerRunning();
    assert.equal(res, null);
    assert.deepEqual(spawnOpts?.stdio, ['ignore', 'ignore', 'pipe']);
    assert.ok(logs.some(line => line.includes('metal-init-failed') && line.length < 620));
  });

  test('[鉴权] /api/voice/polish：优先走本机个人 RFC1918 HTTP API，失败/SSRF 拦截/脱敏后平滑降级本地', async t => {
    const home = makeTempHome(t);
    const fake = createFakeManifest();
    const calls = [];
    const logs = [];
    let failRemote = false;
    const manager = createLocalPolishManager({
      miyooHomeDir: home,
      manifest: fake.manifest,
      manifestVersion: 'v-missing',
      autoStartDownload: false,
      platform: 'darwin',
      arch: 'arm64',
      logger: { error: msg => logs.push(msg) },
      remoteRequestImpl: async req => {
        calls.push(req);
        if (failRemote) throw new Error(`boom sk-lan-secret-1234`);
        return {
          status: 200,
          text: JSON.stringify({ choices: [{ message: { content: '把Orca[[__LOCK_0__]]对齐，把顶部导航和底部按钮间距统一调整一下' } }] }),
        };
      },
    });
    t.after(() => manager.dispose());

    const longInput = '嗯把欧卡标题对齐，算了重新说把顶部导航和底部按钮间距统一调整一下';
    const okMock = makeHttpMock({
      method: 'POST',
      body: { mode: 'stop', text: longInput, hotwords: ['Orca'], lockedSegments: ['标题'] },
      headers: {
        'x-miyoo-voice-api-base-url': 'http://192.168.97.68:8787',
        'x-miyoo-voice-api-key': 'sk-lan-secret-1234',
        'x-miyoo-voice-model': 'qwen2.5',
      },
    });
    await handleVoicePolishRequest(okMock.req, okMock.res, { origin: 'http://127.0.0.1:48123', verifyPageToken: tok => tok === 'valid-token', selfPort: 48123, manager });
    assert.equal(okMock.result().status, 200);
    assert.equal(okMock.result().json().source, 'custom-api');
    assert.equal(okMock.result().json().tier, 'remote-llm');
    assert.equal(okMock.result().json().text, '把Orca标题对齐，把顶部导航和底部按钮间距统一调整一下');
    assert.equal(calls[0].url.href, 'http://192.168.97.68:8787/v1/chat/completions');
    assert.equal(calls[0].headers.Authorization, 'Bearer sk-lan-secret-1234');

    // 远程失败时脱敏 apiKey 并无缝降级回确定性顺句
    failRemote = true;
    const fallbackMock = makeHttpMock({
      method: 'POST',
      body: { mode: 'stop', text: longInput, hotwords: ['Orca'] },
      headers: {
        'x-miyoo-voice-api-base-url': 'http://172.31.0.33:8787',
        'x-miyoo-voice-api-key': 'sk-lan-secret-1234',
      },
    });
    await handleVoicePolishRequest(fallbackMock.req, fallbackMock.res, { origin: 'http://127.0.0.1:48123', verifyPageToken: tok => tok === 'valid-token', selfPort: 48123, manager });
    assert.equal(fallbackMock.result().status, 200);
    assert.equal(fallbackMock.result().json().source, 'deterministic-fallback');
    assert.ok(fallbackMock.result().json().text.includes('Orca'));
    assert.equal(logs.some(msg => msg.includes('sk-lan-secret-1234')), false);

    // SSRF 阻断（169.254.169.254）不发起请求，安全降级
    const prevCalls = calls.length;
    const ssrfMock = makeHttpMock({
      method: 'POST',
      body: { mode: 'stop', text: longInput, hotwords: ['Orca'] },
      headers: { 'x-miyoo-voice-api-base-url': 'https://169.254.169.254/v1', 'x-miyoo-voice-api-key': 'sk-ssrf' },
    });
    await handleVoicePolishRequest(ssrfMock.req, ssrfMock.res, { origin: 'http://127.0.0.1:48123', verifyPageToken: tok => tok === 'valid-token', selfPort: 48123, manager });
    assert.equal(calls.length, prevCalls);
    assert.equal(ssrfMock.result().json().source, 'deterministic-fallback');
  });

  test('[业务] waitForPolishHealth 轮询与 POST /prepare 及未安装自动后台拉取', async t => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        hits += 1;
        res.writeHead(hits >= 3 ? 200 : 503);
        res.end(hits >= 3 ? '{"status":"ok"}' : 'loading');
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    assert.equal(await waitForPolishHealth(server.address().port, { timeoutMs: 2000, intervalMs: 15 }), true);
    assert.ok(hits >= 3);

    const fake = createFakeManifest();
    let dlResolve;
    const dlStarted = new Promise(resolve => { dlResolve = resolve; });
    let dlCalls = 0;
    const dlManager = createLocalPolishManager({
      miyooHomeDir: makeTempHome(t),
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      lookupAll: async () => [{ address: '151.101.1.1', family: 4 }],
      downloadRequestImpl: async ({ url }) => {
        dlCalls += 1;
        dlResolve();
        return makeFakeStream(200, url.href.endsWith('.tar.gz') ? fake.runtimeData : fake.modelData);
      },
      extractArchiveImpl: async (_archive, destDir) => {
        writeFileSync(path.join(destDir, 'llama-server'), '#!/bin/sh\n');
      },
    });
    t.after(() => dlManager.dispose());

    const pubPrep = makeHttpMock({ method: 'POST', headers: {} });
    pubPrep.req.url = '/api/voice/polish/prepare';
    await handleVoicePolishRequest(pubPrep.req, pubPrep.res, {
      origin: 'http://127.0.0.1:48123',
      verifyPageToken: tok => tok === 'valid-token',
      isPublicReview: true,
      manager: dlManager,
    });
    assert.equal(pubPrep.result().status, 403);

    const prepMock = makeHttpMock({ method: 'POST' });
    prepMock.req.url = '/api/voice/polish/prepare';
    await handleVoicePolishRequest(prepMock.req, prepMock.res, {
      origin: 'http://127.0.0.1:48123',
      verifyPageToken: tok => tok === 'valid-token',
      manager: dlManager,
    });
    assert.equal(prepMock.result().status, 202);
    assert.equal(prepMock.result().json().state, 'downloading');
    await dlStarted;
    assert.ok(dlCalls >= 1);

    let autoDlResolve;
    const autoDlStarted = new Promise(resolve => { autoDlResolve = resolve; });
    let autoDlCalls = 0;
    const autoManager = createLocalPolishManager({
      miyooHomeDir: makeTempHome(t),
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      lookupAll: async () => [{ address: '151.101.1.1', family: 4 }],
      downloadRequestImpl: async ({ url }) => {
        autoDlCalls += 1;
        autoDlResolve();
        return makeFakeStream(200, url.href.endsWith('.tar.gz') ? fake.runtimeData : fake.modelData);
      },
      extractArchiveImpl: async (_archive, destDir) => {
        writeFileSync(path.join(destDir, 'llama-server'), '#!/bin/sh\n');
      },
    });
    t.after(() => autoManager.dispose());
    const degraded = await autoManager.polish({ mode: 'stop', text: '首先把欧卡标题对齐到网格中线，其次把按钮圆角调大，最后精简错误提示文案', hotwords: ['Orca'] });
    assert.equal(degraded.degraded, true);
    assert.equal(autoManager.getStatus().state, 'downloading');
    await autoDlStarted;
    assert.ok(autoDlCalls >= 1);
  });

  test('[业务] 并发启动单飞与子进程异步 error 防崩溃', async t => {
    const fake = createFakeManifest();
    const raceHome = makeTempHome(t);
    seedInstalledRuntime(raceHome, fake);
    let spawns = 0;
    const raceManager = createLocalPolishManager({
      miyooHomeDir: raceHome,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      allocatePort: async () => 50129,
      spawnImpl: () => {
        spawns += 1;
        const proc = new EventEmitter();
        proc.kill = () => {};
        return proc;
      },
      waitReadyImpl: async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return true;
      },
    });
    t.after(() => raceManager.dispose());
    const [s1, s2] = await Promise.all([raceManager.ensureServerRunning(), raceManager.ensureServerRunning()]);
    assert.equal(spawns, 1);
    assert.equal(s1?.port, 50129);
    assert.equal(s2?.port, 50129);

    const errHome = makeTempHome(t);
    seedInstalledRuntime(errHome, fake);
    const errManager = createLocalPolishManager({
      miyooHomeDir: errHome,
      manifest: fake.manifest,
      manifestVersion: fake.version,
      platform: 'darwin',
      arch: 'arm64',
      allocatePort: async () => 50130,
      logger: { error: () => {} },
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.kill = () => {};
        queueMicrotask(() => proc.emit('error', new Error('ENOENT')));
        return proc;
      },
      waitReadyImpl: async (_p, { shouldAbort }) => {
        await new Promise(resolve => setTimeout(resolve, 15));
        return !shouldAbort();
      },
    });
    t.after(() => errManager.dispose());
    assert.equal(await errManager.ensureServerRunning(), null);
    assert.equal(errManager.getStatus().running, false);
  });
});

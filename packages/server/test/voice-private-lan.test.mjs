import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLocalPolishManager } from '../src/domains/voice/voice-local-polish.mjs';
import {
  buildOpenAiChatTargetUrl,
  buildUpstreamPayload,
  isRfc1918PrivateIpv4,
  validateAndPinVoiceEndpoint,
} from '../src/domains/voice/voice-summarize.mjs';

test('[鉴权] voice-private-lan：RFC1918 私网 IPv4 边界判定、自定义 HTTP/HTTPS 放行与 SSRF 红线（#299）', async () => {
  for (const okIp of ['10.0.0.5', '172.16.0.1', '172.31.0.33', '192.168.97.68']) {
    assert.equal(isRfc1918PrivateIpv4(okIp), true, `${okIp} 应判定为 RFC1918 私网 IPv4`);
  }
  for (const badIp of ['172.15.255.255', '172.32.0.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '8.8.8.8', '::ffff:192.168.1.1', 'fe80::1', '192.168.01.1', 'api.example.com']) {
    assert.equal(isRfc1918PrivateIpv4(badIp), false, `${badIp} 不得判定为 RFC1918 私网 IPv4`);
  }

  for (const lanUrl of ['http://192.168.97.68:8787', 'https://192.168.97.68:8787', 'http://172.31.0.33:8787', 'http://10.0.0.5:8787/v1beta']) {
    const pinned = await validateAndPinVoiceEndpoint(lanUrl, { isCustom: true, selfPort: 48123 });
    assert.equal(pinned.isPrivateLan, true);
    assert.equal(pinned.pinnedAddresses[0].address, new URL(lanUrl).hostname);
  }

  for (const httpsRequiredUrl of ['http://api.example.com/v1', 'http://8.8.8.8:8787/v1', 'http://192.168.01.1:8787', 'http://0xc0a80101:8787']) {
    await assert.rejects(
      validateAndPinVoiceEndpoint(httpsRequiredUrl, { isCustom: true, selfPort: 48123 }),
      err => err.status === 400 && err.code === 'VOICE_HTTPS_REQUIRED',
    );
  }

  for (const blockedUrl of ['https://169.254.169.254/latest/meta-data', 'https://[fe80::1]/v1', 'https://0.0.0.0/v1', 'https://[::ffff:192.168.1.1]/v1']) {
    await assert.rejects(
      validateAndPinVoiceEndpoint(blockedUrl, { isCustom: true, selfPort: 48123 }),
      err => err.status === 403 && err.code === 'VOICE_SSRF_BLOCKED',
    );
  }

  await assert.rejects(
    validateAndPinVoiceEndpoint('https://rebind.example.com/v1', {
      isCustom: true,
      selfPort: 48123,
      lookupAll: async () => [{ address: '10.0.0.5', family: 4 }],
    }),
    err => err.status === 403 && err.code === 'VOICE_SSRF_BLOCKED',
  );

  await assert.rejects(
    validateAndPinVoiceEndpoint('http://127.0.0.1:48123/v1', { isCustom: true, selfPort: 48123 }),
    err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
  );

  // P2-2：空 @ / userinfo、八进制/十六进制/整数/简写回环编码与私网 selfPort 一律拦截
  for (const userinfoUrl of ['http://@127.0.0.1:8787/v1', 'http://user@127.0.0.1:8787/v1', 'http://@192.168.97.68:8787/v1']) {
    await assert.rejects(
      validateAndPinVoiceEndpoint(userinfoUrl, { isCustom: true, selfPort: 48123 }),
      err => err.status === 400 && err.code === 'VOICE_URL_INVALID',
    );
  }
  for (const encodedLoopback of ['http://0177.0.0.1:8787/v1', 'http://2130706433:8787/v1', 'http://0x7f000001:8787/v1', 'http://127.1:8787/v1']) {
    await assert.rejects(
      validateAndPinVoiceEndpoint(encodedLoopback, { isCustom: true, selfPort: 48123 }),
      err => err.status === 400 && err.code === 'VOICE_HTTPS_REQUIRED',
    );
  }
  await assert.rejects(
    validateAndPinVoiceEndpoint('http://192.168.97.68:48123/v1', { isCustom: true, selfPort: 48123 }),
    err => err.status === 403 && err.code === 'VOICE_SELF_PORT_FORBIDDEN',
  );
  const normalLan = await validateAndPinVoiceEndpoint('http://192.168.97.68:8787/v1', { isCustom: true, selfPort: 48123 });
  assert.equal(normalLan.isPrivateLan, true);

  assert.equal(buildOpenAiChatTargetUrl('http://192.168.97.68:8787'), 'http://192.168.97.68:8787/v1/chat/completions');
  assert.equal(buildOpenAiChatTargetUrl('http://172.31.0.33:8787/'), 'http://172.31.0.33:8787/v1/chat/completions');
  assert.equal(buildOpenAiChatTargetUrl('http://192.168.97.68:8787/v1'), 'http://192.168.97.68:8787/v1/chat/completions');
  assert.equal(buildOpenAiChatTargetUrl('http://192.168.97.68:8787/v1/chat/completions'), 'http://192.168.97.68:8787/v1/chat/completions');

  const bareOpenAi = buildUpstreamPayload({
    apiBaseUrl: 'http://192.168.97.68:8787', apiKey: 'sk-lan', model: 'qwen2.5',
    systemPrompt: 'sys', mode: 'text', transcript: '你好',
  });
  assert.equal(bareOpenAi.targetUrl, 'http://192.168.97.68:8787/v1/chat/completions');

  const bareGemini = buildUpstreamPayload({
    apiBaseUrl: 'http://172.31.0.33:8787', apiKey: 'sk-lan', model: 'gemini-2.5-flash',
    systemPrompt: 'sys', mode: 'text', transcript: '你好',
  });
  assert.equal(bareGemini.targetUrl, 'http://172.31.0.33:8787/v1beta/models/gemini-2.5-flash:generateContent');
});

test('[业务] submit 模式保留 lockedSegments 且 OpenAI 兼容纯文本默认使用 gpt-4o-mini（#299）', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'miyoo-voice-submit-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const version = 'v-test';
  const runtimeData = Buffer.from('fake-tar-gz-bytes');
  const modelData = Buffer.from('fake-gguf-model-bytes');
  const sha = buf => createHash('sha256').update(buf).digest('hex');
  const manifest = [
    { key: 'runtime/llama-test.tar.gz', kind: 'runtime-archive', license: 'MIT', size: runtimeData.length, sha256: sha(runtimeData), urls: ['https://github.com/ggml-org/llama.cpp/releases/download/test/llama-test.tar.gz'] },
    { key: 'model/qwen-test.gguf', kind: 'model', license: 'Apache-2.0', size: modelData.length, sha256: sha(modelData), urls: ['https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/test/qwen-test.gguf'] },
  ];
  const root = path.join(home, 'voice-runtime', 'polish', version);
  mkdirSync(path.join(root, 'runtime', 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'model'), { recursive: true });
  writeFileSync(path.join(root, 'runtime', 'llama-test.tar.gz'), runtimeData);
  writeFileSync(path.join(root, 'runtime', 'bin', 'llama-server'), '#!/bin/sh\n');
  writeFileSync(path.join(root, 'model', 'qwen-test.gguf'), modelData);

  const lockedPhrase = 'Orca，保留此字段';
  const longUtterance = `首先把首页顶部按钮圆角调大到十六像素，其次保留${lockedPhrase}，最后把底部导航栏间距改宽一点并补齐点击态。`;
  const fakeSpawn = () => { const p = new EventEmitter(); p.kill = () => {}; return p; };

  // 1. 远端 OpenAI 兼容未传 model 时默认使用纯文本模型 gpt-4o-mini，并传占位符且还原锁定段
  const remoteBodies = [];
  const remoteOkManager = createLocalPolishManager({
    miyooHomeDir: home, manifest, manifestVersion: version, platform: 'darwin', arch: 'arm64',
    waitReadyImpl: async () => true, spawnImpl: fakeSpawn,
    remoteRequestImpl: async ({ body }) => {
      const parsedBody = JSON.parse(body);
      remoteBodies.push(parsedBody);
      const prompt = parsedBody.messages[1].content;
      assert.ok(prompt.includes('[[__LOCK_0__]]'), 'submit 请求必须替换锁定段为占位符');
      assert.ok(!prompt.includes(lockedPhrase), 'submit 请求不得裸露锁定段原文本');
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: JSON.stringify({ status: 'ok', summary: '- 首页顶部按钮圆角改为 16px\n- 保留[[__LOCK_0__]]\n- 底部导航间距加宽', transcript: '[[__LOCK_0__]]' }) } }] }),
      };
    },
  });
  t.after(() => remoteOkManager.dispose());
  const remoteRes = await remoteOkManager.polish({
    mode: 'submit', text: longUtterance, lockedSegments: [lockedPhrase],
    customApi: { apiBaseUrl: 'http://192.168.97.68:8787', apiKey: 'sk-test-key', model: '' }, selfPort: 48123,
  });
  assert.equal(remoteBodies[0].model, 'gpt-4o-mini');
  assert.equal(remoteRes.source, 'custom-api');
  assert.ok(remoteRes.text.includes(lockedPhrase));
  assert.ok(!remoteRes.text.includes('[[__LOCK_0__]]'));

  // 2. 本地 LLM 破坏占位符时安全降级回带锁定段保护的 deterministicSubmitStructure
  const localBrokenManager = createLocalPolishManager({
    miyooHomeDir: home, manifest, manifestVersion: version, platform: 'darwin', arch: 'arm64',
    allocatePort: async () => 50131, waitReadyImpl: async () => true, spawnImpl: fakeSpawn,
    chatRequestImpl: async ({ payload }) => {
      assert.ok(payload.messages[1].content.includes('[[__LOCK_0__]]'));
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: JSON.stringify({ status: 'ok', summary: '把占位符删掉了', transcript: 'x' }) } }] }),
      };
    },
  });
  t.after(() => localBrokenManager.dispose());
  const localRes = await localBrokenManager.polish({ mode: 'submit', text: longUtterance, lockedSegments: [lockedPhrase] });
  assert.equal(localRes.source, 'deterministic-fallback');
  assert.equal(localRes.guardrailTriggered, true);
  assert.equal(localRes.lockedPreserved, true);
  assert.ok(localRes.text.includes(lockedPhrase), '降级结果仍须完整保留含逗号的锁定片段');
  assert.ok(!localRes.text.includes('[[__LOCK_0__]]'));
});

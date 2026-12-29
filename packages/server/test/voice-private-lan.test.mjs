import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOpenAiChatTargetUrl,
  buildUpstreamPayload,
  isRfc1918PrivateIpv4,
  validateAndPinVoiceEndpoint,
} from '../src/voice-summarize.mjs';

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

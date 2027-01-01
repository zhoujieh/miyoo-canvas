// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFigmaRestClient, MAX_FIGMA_ASSET_URL_LENGTH } from '../src/domains/surfaces/figma/figma-rest-client.mjs';
import { parseExternalUrl } from '../src/domains/proxy-snapshot/safe-fetch.mjs';

describe('figma-rest-client safe-fetch SSRF protection & AbortSignal', () => {
  it('blocks IPv6 loopback [::1], link-local metadata, CGNAT, and 302 redirects to internal/HTTP hosts', async () => {
    /** @type {string[]} */
    const visited = [];
    const redirectFetch = async (/** @type {any} */ rawUrl) => {
      const url = String(rawUrl);
      visited.push(url);
      if (url === 'https://s3.figma.com/redir-loopback.png') {
        return new Response('', { status: 302, headers: { Location: 'http://127.0.0.1:47631/secret' } });
      }
      if (url === 'https://s3.figma.com/redir-ipv6.png') {
        return new Response('', { status: 302, headers: { Location: 'https://[::1]/secret.png' } });
      }
      if (url === 'https://s3.figma.com/redir-downgrade.png') {
        return new Response('', { status: 302, headers: { Location: 'http://cdn.example.com/downgrade.png' } });
      }
      if (url === 'https://s3.figma.com/redir-ok.png') {
        return new Response('', { status: 302, headers: { Location: 'https://cdn.figma.com/final.png' } });
      }
      if (url === 'https://cdn.figma.com/final.png') {
        return new Response(Buffer.from('PNG_OK'), { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('not found', { status: 404 });
    };

    const client = createFigmaRestClient({
      token: 'figd_ssrf_test_1234',
      fetchImpl: /** @type {any} */ (redirectFetch),
    });

    for (const badUrl of [
      'https://[::1]/secret.png',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/cgnat.png',
      'https://user:pass@cdn.figma.com/a.png',
    ]) {
      await assert.rejects(
        () => client.downloadBinary(badUrl),
        (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
        `应拦截不安全地址: ${badUrl}`,
      );
    }

    await assert.rejects(
      () => client.downloadBinary('https://s3.figma.com/redir-loopback.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );
    await assert.rejects(
      () => client.downloadBinary('https://s3.figma.com/redir-ipv6.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );
    await assert.rejects(
      () => client.downloadBinary('https://s3.figma.com/redir-downgrade.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );
    assert.ok(!visited.some(u => u.includes('127.0.0.1') || u.includes('[::1]') || u.startsWith('http://')));

    // 合法 HTTPS -> HTTPS 重定向正常下载
    const ok = await client.downloadBinary('https://s3.figma.com/redir-ok.png');
    assert.equal(ok.buffer.toString('utf8'), 'PNG_OK');
    assert.equal(ok.contentType, 'image/png');
  });

  it('delegates production binary downloads to safe-fetch DNS pinning and blocks DNS rebinding to private IPs', async () => {
    const clientV4 = createFigmaRestClient({
      token: 'figd_dns_pin_1234',
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    await assert.rejects(
      () => clientV4.downloadBinary('https://rebind.example.com/asset.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );

    const clientV6 = createFigmaRestClient({
      token: 'figd_dns_pin_1234',
      lookup: async () => [{ address: '::1', family: 6 }],
    });
    await assert.rejects(
      () => clientV6.downloadBinary('https://rebind-v6.example.com/asset.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );

    const clientCgnat = createFigmaRestClient({
      token: 'figd_dns_pin_1234',
      lookup: async () => [{ address: '100.64.12.34', family: 4 }],
    });
    await assert.rejects(
      () => clientCgnat.downloadBinary('https://rebind-cgnat.example.com/asset.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );
  });

  it('allows long AWS STS signed Figma S3 URLs (>2048 chars, up to 8192) while keeping default safe-fetch cap at 2048', async () => {
    const longToken = 'FwoGZXIvYXdz' + 'A'.repeat(2100);
    const longSignedUrl = `https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/node-123.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Security-Token=${longToken}`;
    assert.ok(longSignedUrl.length > 2048 && longSignedUrl.length < MAX_FIGMA_ASSET_URL_LENGTH);

    // 其他调用方默认 safe-fetch 上限仍保持 2048 不变
    assert.equal(parseExternalUrl(longSignedUrl), null);

    // Figma 下载链路放宽到 8192，合法长签名 URL 正常下载
    const client = createFigmaRestClient({
      token: 'figd_long_url_1234',
      fetchImpl: /** @type {any} */ (async rawUrl => {
        assert.equal(String(rawUrl), longSignedUrl);
        return new Response(Buffer.from('SIGNED_PNG_OK'), { status: 200, headers: { 'Content-Type': 'image/png' } });
      }),
    });
    const ok = await client.downloadBinary(longSignedUrl);
    assert.equal(ok.buffer.toString('utf8'), 'SIGNED_PNG_OK');

    // 超出 8192 仍被拒绝
    const tooLongUrl = `https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/a.png?t=${'B'.repeat(MAX_FIGMA_ASSET_URL_LENGTH)}`;
    await assert.rejects(
      () => client.downloadBinary(tooLongUrl),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );
  });
});

// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveEffectiveRuntimeVersion, RUNTIME_VERSION } from '../src/domains/kernel/version.mjs';
import { loadCloudConfig } from '../src/domains/security-public/cloud-config.mjs';
import { enforcePublicProjectAccess } from '../src/domains/security-public/public-auth.mjs';
import { createRateLimiter, extractClientIp } from '../src/domains/security-public/rate-limit.mjs';

function makeMockResponse() {
  /** @type {{ status: number, headers: Record<string, any>, body: any }} */
  const out = { status: 0, headers: {}, body: null };
  return {
    out,
    send(_res, status, body, headers = {}) {
      out.status = status;
      out.body = body;
      out.headers = headers;
    },
    json(_res, status, body, headers = {}) {
      out.status = status;
      out.body = body;
      out.headers = headers;
    },
  };
}

test('[鉴权] cloud-config 与 public-auth：trustProxy 默认 true，显式 false 时忽略 X-Forwarded-For 按 remoteAddress 限流', async () => {
  const defaultCfg = await loadCloudConfig({
    cloudConfig: { sessionSecret: 's'.repeat(32) },
  });
  assert.equal(defaultCfg.trustProxy, true);

  const disabledCfg = await loadCloudConfig({
    cloudConfig: { sessionSecret: 's'.repeat(32), trustProxy: false },
  });
  assert.equal(disabledCfg.trustProxy, false);

  await assert.rejects(
    () => loadCloudConfig({ cloudConfig: { sessionSecret: 's'.repeat(32), trustProxy: 'false' } }),
    /trustProxy 必须是布尔值/,
  );

  // extractClientIp 直接校验
  const forgedReqA = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.10' } };
  const forgedReqB = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.11' } };
  assert.equal(extractClientIp(forgedReqA, { trustProxy: true }), '203.0.113.10');
  assert.equal(extractClientIp(forgedReqA, { trustProxy: false }), '127.0.0.1');

  // enforcePublicProjectAccess：trustProxy=false 时不同伪造 X-Forwarded-For 共享同一 127.0.0.1 限流桶并触发 429
  const rateLimiter = createRateLimiter({ auth: { max: 1, windowMs: 60_000 } });
  const projectConfig = {
    slug: 'demo',
    viewToken: 'v'.repeat(24),
    reviewToken: 'r'.repeat(24),
  };

  const r1 = makeMockResponse();
  await enforcePublicProjectAccess({
    request: { method: 'GET', headers: { 'x-forwarded-for': '203.0.113.10' }, socket: { remoteAddress: '127.0.0.1' } },
    response: {},
    slug: 'demo',
    subpath: '/',
    rawSearch: 'token=wrong-token-1',
    projectConfig,
    globalSecret: 's'.repeat(32),
    origin: 'https://canvas.example.com',
    routeDecision: { kind: 'project', auth: 'view', rateKey: null },
    rateLimiter,
    trustProxy: false,
    send: r1.send,
    json: r1.json,
  });
  assert.equal(r1.out.status, 401);

  const r2 = makeMockResponse();
  await enforcePublicProjectAccess({
    request: { method: 'GET', headers: { 'x-forwarded-for': '203.0.113.99' }, socket: { remoteAddress: '127.0.0.1' } },
    response: {},
    slug: 'demo',
    subpath: '/',
    rawSearch: 'token=wrong-token-2',
    projectConfig,
    globalSecret: 's'.repeat(32),
    origin: 'https://canvas.example.com',
    routeDecision: { kind: 'project', auth: 'view', rateKey: null },
    rateLimiter,
    trustProxy: false,
    send: r2.send,
    json: r2.json,
  });
  assert.equal(r2.out.status, 429, 'trustProxy: false 必须忽略 X-Forwarded-For 并对同一 socket remoteAddress 限流');

  // 对比 trustProxy=true：不同最右端 X-Forwarded-For 分桶独立，不会互相触发 429
  const trustLimiter = createRateLimiter({ auth: { max: 1, windowMs: 60_000 } });
  for (const ip of ['198.51.100.1', '198.51.100.2']) {
    const res = makeMockResponse();
    await enforcePublicProjectAccess({
      request: { method: 'GET', headers: { 'x-forwarded-for': ip }, socket: { remoteAddress: '127.0.0.1' } },
      response: {},
      slug: 'demo',
      subpath: '/',
      rawSearch: 'token=wrong-token',
      projectConfig,
      globalSecret: 's'.repeat(32),
      origin: 'https://canvas.example.com',
      routeDecision: { kind: 'project', auth: 'view', rateKey: null },
      rateLimiter: trustLimiter,
      trustProxy: true,
      send: res.send,
      json: res.json,
    });
    assert.equal(res.out.status, 401);
  }
  assert.equal(extractClientIp(forgedReqB, { trustProxy: false }), '127.0.0.1');
});

test('[运行时] resolveEffectiveRuntimeVersion：释放目录含合法 ../version.json 时优先返回释放版本号，缺失或损坏回退 RUNTIME_VERSION', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-ver-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const serverDir = path.join(base, 'runtime', 'server');
  await mkdir(serverDir, { recursive: true });
  const fakeEntryUrl = pathToFileURL(path.join(serverDir, 'server.mjs')).href;

  // 1) 无 version.json 时回退 RUNTIME_VERSION
  assert.equal(resolveEffectiveRuntimeVersion(fakeEntryUrl), RUNTIME_VERSION);

  // 2) 合法 ../version.json 时返回释放版本号
  await writeFile(
    path.join(base, 'runtime', 'version.json'),
    JSON.stringify({ version: '0.19.1-local.deadbee' }),
    'utf8',
  );
  assert.equal(resolveEffectiveRuntimeVersion(fakeEntryUrl), '0.19.1-local.deadbee');

  // 3) 非法 JSON 时安全回退 RUNTIME_VERSION
  await writeFile(path.join(base, 'runtime', 'version.json'), '{bad-json', 'utf8');
  assert.equal(resolveEffectiveRuntimeVersion(fakeEntryUrl), RUNTIME_VERSION);
});

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBoardProxyOrigin, flatServiceSubdomainLabel } from '@miyoo/schema/board-subdomain';
import { getPhishingHintCopy, installPhishingHint } from '../src/bridge/phishing-hint.js';
import { loadCloudConfig } from '../src/domains/security-public/cloud-config.mjs';
import {
  applySetCookieToJar,
  createIdentityStore,
  credentialConfigHash,
  DEFAULT_IDENTITY_STORE_LIMITS,
  DEFAULT_VISITOR_KEY,
  summarizeIdentities,
} from '../src/domains/security-public/identities.mjs';
import {
  buildLogoutCookieHeaders,
  deriveVisitorKey,
  enforcePublicProjectAccess,
  filterUpstreamSetCookies,
  isInternalMiyooCookieName,
  issueSessionCookie,
  parseCookieCandidates,
  reviewerCookieNameFor,
  sessionCookieNameFor,
  stripInternalMiyooCookies,
  verifySessionCookie,
} from '../src/domains/security-public/public-auth.mjs';
import {
  checkPublicProxyWsWriteGate,
  isDeniedWritePath,
  normalizeDenyCheckPath,
  redactHeadersAndSecrets,
  resolvePublicPhishingMode,
} from '../src/domains/security-public/public-proxy-policy.mjs';
import { createPublicWsRegistry } from '../src/domains/security-public/public-ws-upgrade.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { createRateLimiter } from '../src/domains/security-public/rate-limit.mjs';
import { start } from '../src/server.mjs';
import { cookiePairHeader, createPublicCredTestApp, deriveTestSigningKey, rawReq, signTestPayload } from './helpers/public-review-harness.mjs';

test('[隔离] createIdentityStore 多访客（A/B/C）Jar 与 boardStates 严格隔离，且本机 local 模式零回归', () => {
  const store = createIdentityStore({ sweepIntervalMs: 0 });
  const creds = {
    vip: {
      cookies: { sid: 'SEED_VIP', region: 'cn' },
      headers: { Authorization: 'Bearer vip-seed-token' },
    },
    normal: {
      cookies: { sid: 'SEED_NORMAL' },
    },
  };

  // A/B/C 三访客隔离
  const initA = store.prepareUpstream('vip', creds, 'visitor-a');
  const initB = store.prepareUpstream('vip', creds, 'visitor-b');
  const initC = store.prepareUpstream('vip', creds, 'visitor-c');
  assert.equal(initA.cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.equal(initB.cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.equal(initC.cookieHeader, 'sid=SEED_VIP; region=cn');

  // 上游仅对 A 刷新 Set-Cookie，B/C 不受任何影响
  assert.equal(store.recordSetCookies('vip', ['sid=A_NEW; Path=/; HttpOnly', 'csrf=tokA'], creds, 'visitor-a'), true);
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-a').cookieHeader, 'sid=A_NEW; region=cn; csrf=tokA');
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-b').cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-c').cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.deepEqual(store.snapshotCookieNames('vip', 'visitor-a'), ['csrf', 'region', 'sid']);
  assert.deepEqual(store.snapshotCookieNames('vip', 'visitor-b'), ['region', 'sid']);

  // 各访客独立维护 boardStates，A 切换画板身份不触发 B 的存储清理
  store.observeBoardIdentity('board-1', 'normal', creds, 'visitor-a');
  store.observeBoardIdentity('board-1', 'normal', creds, 'visitor-b');
  store.observeBoardIdentity('board-1', 'vip', creds, 'visitor-a');
  assert.deepEqual(store.consumeBoardStorageReset('board-1', 'visitor-a'), {
    clearStorage: true,
    expireCookieNames: ['sid'],
  });
  assert.equal(store.consumeBoardStorageReset('board-1', 'visitor-b'), null);

  // 本机默认模式（省略 visitorKey -> 'local'）与旧签名 100% 兼容，与公网访客互不干扰
  const localPrep = store.prepareUpstream('vip', creds);
  assert.equal(localPrep.visitorKey, DEFAULT_VISITOR_KEY);
  assert.equal(localPrep.cookieHeader, 'sid=SEED_VIP; region=cn');
  store.recordSetCookies('vip', 'sid=LOCAL_ONLY', creds);
  assert.equal(store.prepareUpstream('vip', creds).cookieHeader, 'sid=LOCAL_ONLY; region=cn');
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-b').cookieHeader, 'sid=SEED_VIP; region=cn');

  store.close();
  assert.equal(store.size(), 0);
});

test('[鉴权] createIdentityStore 四重硬上限（maxVisitors LRU / maxIdentitiesPerVisitor / maxCookiesPerJar / maxJarBytes）与 TTL 清扫', () => {
  let fakeNow = 1_000_000;
  const store = createIdentityStore({
    maxVisitors: 3,
    maxIdentitiesPerVisitor: 2,
    maxCookiesPerJar: 3,
    maxJarBytes: 64,
    idleTtlMs: 10_000,
    sweepIntervalMs: 0,
    now: () => fakeNow,
  });

  const creds = {
    id_a: { cookies: { sid: 'a1' } },
    id_b: { cookies: { sid: 'b1' } },
    id_c: { cookies: { sid: 'c1' } },
  };

  // 1) maxVisitors: 3 的 O(1) LRU 淘汰
  store.prepareUpstream('id_a', creds, 'v1');
  store.prepareUpstream('id_a', creds, 'v2');
  store.prepareUpstream('id_a', creds, 'v3');
  assert.equal(store.size(), 3);
  // 访问 v1 刷新其活跃度，此时 v2 成为最久未访问桶
  store.prepareUpstream('id_a', creds, 'v1');
  store.prepareUpstream('id_a', creds, 'v4');
  assert.equal(store.size(), 3);
  assert.equal(store.hasVisitor('v2'), false);
  assert.equal(store.hasVisitor('v1'), true);
  assert.equal(store.hasVisitor('v3'), true);
  assert.equal(store.hasVisitor('v4'), true);

  // 2) maxIdentitiesPerVisitor: 2 的单访客 Jar 上限
  store.prepareUpstream('id_b', creds, 'v1');
  store.prepareUpstream('id_a', creds, 'v1'); // 刷新 id_a，使 id_b 成为 LRU
  store.prepareUpstream('id_c', creds, 'v1');
  assert.deepEqual(store.snapshotCookieNames('id_b', 'v1'), []);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v1'), ['sid']);
  assert.deepEqual(store.snapshotCookieNames('id_c', 'v1'), ['sid']);

  // 3) maxCookiesPerJar: 3 与 maxJarBytes: 64 超限安全丢弃不崩进程
  assert.equal(store.recordSetCookies('id_a', ['c2=2', 'c3=3', 'c4=4', 'c5=5'], creds, 'v1'), true);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v1'), ['c2', 'c3', 'sid']);
  // 删除一个 Cookie 后释放名额，允许写入新 Cookie
  assert.equal(store.recordSetCookies('id_a', ['c3=; Max-Age=0', 'c4=4'], creds, 'v1'), true);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v1'), ['c2', 'c4', 'sid']);
  // 超大 Set-Cookie（无论新增还是覆盖已有键）安全丢弃且保留原有效 Cookie
  assert.equal(store.recordSetCookies('id_a', `huge=${'x'.repeat(20_000)}`, creds, 'v1'), false);
  assert.equal(store.recordSetCookies('id_a', `sid=${'y'.repeat(128)}`, creds, 'v1'), false);
  assert.equal(store.prepareUpstream('id_a', creds, 'v1').cookieHeader, 'sid=a1; c2=2; c4=4');
  const st = store.stats();
  assert.equal(st.visitors, 3);
  assert.ok(st.totalBytes <= 64 * st.totalJars);
  assert.equal(st.limits.maxVisitors, 3);
  assert.equal(st.limits.maxJarBytes, 64);

  // 4) idleTtlMs 过期清扫与 sessionExp 上限截断
  fakeNow += 4_000;
  store.prepareUpstream('id_a', creds, { visitorKey: 'v3', sessionExp: fakeNow + 2_000 }); // 2s 后随 sessionExp 过期
  fakeNow += 2_500; // 距 v1/v4 上次访问仅 6.5s，但 v3 已超 sessionExp
  assert.equal(store.sweep(), 1);
  assert.equal(store.hasVisitor('v3'), false);
  assert.equal(store.hasVisitor('v1'), true);
  fakeNow += 10_001; // 全部超过 idleTtlMs
  assert.equal(store.size(), 0);

  // 5) 确认默认值常量对齐设计规范
  assert.deepEqual(DEFAULT_IDENTITY_STORE_LIMITS, {
    maxVisitors: 256,
    maxIdentitiesPerVisitor: 16,
    maxCookiesPerJar: 64,
    maxJarBytes: 16384,
    idleTtlMs: 2 * 60 * 60 * 1000,
    sweepIntervalMs: 60_000,
  });

  // 6) applySetCookieToJar 直接调用带上限同样安全
  const directMap = new Map([['k1', 'v1']]);
  assert.equal(applySetCookieToJar(directMap, `big=${'z'.repeat(100)}`, { maxCookies: 4, maxBytes: 32 }), false);
  assert.deepEqual([...directMap.entries()], [['k1', 'v1']]);

  // 7) clear(identityId, scope) 与全量 clear() 生命周期验证
  store.prepareUpstream('id_a', creds, 'v10');
  store.prepareUpstream('id_b', creds, 'v10');
  store.prepareUpstream('id_a', creds, 'v11');
  store.clear('id_a', 'v10');
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v10'), []);
  assert.deepEqual(store.snapshotCookieNames('id_b', 'v10'), ['sid']);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v11'), ['sid']);
  store.clear();
  assert.equal(store.size(), 0);

  store.close();
});

test('[鉴权] createIdentityStore 定时惰性清扫与 close() 清理定时器', async () => {
  let fakeNow = 2_000_000;
  const store = createIdentityStore({
    idleTtlMs: 500,
    sweepIntervalMs: 25,
    now: () => fakeNow,
  });
  try {
    const creds = { vip: { cookies: { sid: 's1' } } };
    store.prepareUpstream('vip', creds, 'v-timer');
    assert.equal(store.hasVisitor('v-timer'), true);
    fakeNow += 1_000;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(store.hasVisitor('v-timer'), false);
    assert.equal(store.size(), 0);
  } finally {
    store.close();
  }
});

test('[鉴权] summarizeIdentities publicSafe 零泄密：仅输出白名单字段并用 HMAC 派生 configHash', () => {
  const canvasIdentities = [
    { id: 'vip', name: 'VIP 测试号', description: '内部备注不应下发公网', isDefault: true, note: 'secret-note' },
    { id: 'empty', name: '未配置号' },
  ];
  const profileIdentities = {
    vip: {
      cookies: { __Host_sess: 'super-secret-cookie', refresh: 'tok-999' },
      headers: { Authorization: 'Bearer super-secret-bearer', 'X-Api-Key': 'k-123' },
      updatedAt: '2026-12-19T00:00:00.000Z',
      note: 'do-not-leak',
    },
  };
  const hmacKey = 'public-session-secret-hmac-key-0123456789';
  const rawHash = credentialConfigHash(profileIdentities.vip);
  const expectedHmacHash = createHmac('sha256', hmacKey).update(rawHash, 'utf8').digest('hex').slice(0, 16);

  const publicSummary = summarizeIdentities(canvasIdentities, profileIdentities, {
    publicSafe: true,
    hmacKey,
  });
  assert.deepEqual(publicSummary, [
    {
      id: 'vip',
      name: 'VIP 测试号',
      isDefault: true,
      configured: true,
      configHash: expectedHmacHash,
    },
    {
      id: 'empty',
      name: '未配置号',
      isDefault: false,
      configured: false,
    },
  ]);

  const serialized = JSON.stringify(publicSummary);
  assert.notEqual(publicSummary[0].configHash, rawHash);
  for (const forbidden of [
    'super-secret-cookie',
    'super-secret-bearer',
    'tok-999',
    '__Host_sess',
    'authorization',
    'x-api-key',
    'cookieNames',
    'headerNames',
    'updatedAt',
    'do-not-leak',
    'secret-note',
    'description',
    rawHash,
  ]) {
    assert.equal(serialized.includes(forbidden), false, `publicSafe 摘要不得包含敏感内容: ${forbidden}`);
  }

  // 防御性 fail-closed：publicSafe=true 但未传 hmacKey 时，绝不回退泄露裸 SHA-256 rawHash
  const withoutKey = summarizeIdentities(canvasIdentities, profileIdentities, { publicSafe: true });
  assert.equal(Object.hasOwn(withoutKey[0], 'configHash'), false);
  assert.equal(withoutKey[0].configured, true);

  // 本机默认模式零回归：保留 cookieNames / headerNames / updatedAt / description / 原始 configHash
  const localSummary = summarizeIdentities(canvasIdentities, profileIdentities);
  assert.equal(localSummary[0].configHash, rawHash);
  assert.deepEqual(localSummary[0].cookieNames, ['__Host_sess', 'refresh']);
  assert.deepEqual(localSummary[0].headerNames, ['authorization', 'x-api-key']);
  assert.equal(localSummary[0].updatedAt, '2026-12-19T00:00:00.000Z');
  assert.equal(localSummary[0].description, '内部备注不应下发公网');
});


test('[鉴权] G1 云端凭据装载：POSIX 0600/0400 与禁软链硬校验、$ENV 注入、credentialsFile 与策略冲突 fail-fast', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-g1-cfg-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const credFile = path.join(tmp, 'credentials.json');
  await writeFile(credFile, JSON.stringify({
    identities: {
      vip: {
        cookies: { sid: '$ENV:VIP_SID_COOKIE' },
        headers: { Authorization: '$ENV:VIP_AUTH_HEADER' },
      },
    },
  }));
  await chmod(credFile, 0o644);

  const cfgFile = path.join(tmp, 'cloud-config.json');
  await writeFile(cfgFile, JSON.stringify({
    sessionSecret: '$ENV:CLOUD_SESSION_SECRET',
    projects: {
      demo: {
        viewToken: '$ENV:DEMO_VIEW_TOKEN',
        reviewToken: '$ENV:DEMO_REVIEW_TOKEN',
        credentialsFile: './credentials.json',
        upstreams: {
          shop: {
            type: 'remote',
            target: 'https://staging.example.com',
            writePolicy: 'allow-all',
            credentialMode: 'scenario-only',
            defaultIdentity: 'vip',
            viewerWritePolicy: 'block',
            denyWritePaths: ['/api/custom/destroy'],
            exposeCookieNames: ['XSRF-TOKEN'],
            headers: { 'X-Staging-Bypass': '$ENV:STAGING_WAF_BYPASS' },
          },
        },
      },
    },
  }));
  await chmod(cfgFile, 0o644);

  const validEnv = {
    MIYOO_CLOUD_CONFIG: cfgFile,
    CLOUD_SESSION_SECRET: 'g1-secret-0123456789abcdef',
    DEMO_VIEW_TOKEN: 'v-env-tok',
    DEMO_REVIEW_TOKEN: 'r-env-tok',
    VIP_SID_COOKIE: 'vip-cookie-from-env',
    VIP_AUTH_HEADER: 'Bearer vip-token-from-env',
    STAGING_WAF_BYPASS: 'waf-token-from-env',
  };

  // 1) 0644 权限的 cloud-config.json 必须 fail-fast 报错
  if (process.platform !== 'win32') {
    await assert.rejects(() => loadCloudConfig({}, validEnv), /文件权限过宽/);
    await chmod(cfgFile, 0o600);
    // 2) cloud-config 为 0600 但 credentialsFile 为 0644 同样 fail-fast
    await assert.rejects(() => loadCloudConfig({}, validEnv), /文件权限过宽/);
    await chmod(credFile, 0o400);
  } else {
    await chmod(cfgFile, 0o600);
    await chmod(credFile, 0o400);
  }

  // 3) 软链加载 MIYOO_CLOUD_CONFIG 或 credentialsFile 均直接拒绝
  const linkCfg = path.join(tmp, 'link-config.json');
  await symlink(cfgFile, linkCfg);
  await assert.rejects(() => loadCloudConfig({}, { ...validEnv, MIYOO_CLOUD_CONFIG: linkCfg }), /符号链接/);

  // 4) 0600 + 0400 + 完整 $ENV 正常加载
  const loaded = await loadCloudConfig({}, validEnv);
  assert.equal(loaded.sessionSecret, 'g1-secret-0123456789abcdef');
  const demo = loaded.projects.get('demo');
  assert.equal(demo.viewToken, 'v-env-tok');
  assert.equal(demo.identities.vip.cookies.sid, 'vip-cookie-from-env');
  assert.equal(demo.identities.vip.headers.authorization, 'Bearer vip-token-from-env');
  const shop = demo.upstreams.get('shop');
  assert.equal(shop.credentialMode, 'scenario-only');
  assert.equal(shop.defaultIdentity, 'vip');
  assert.equal(shop.viewerWritePolicy, 'block');
  assert.deepEqual(shop.denyWritePaths, ['/api/custom/destroy']);
  assert.deepEqual(shop.exposeCookieNames, ['XSRF-TOKEN']);
  assert.deepEqual(shop.upstreamHeaders, [['x-staging-bypass', 'waf-token-from-env']]);

  // 5) 缺失或空字符串 $ENV 变量 fail-fast
  await assert.rejects(
    () => loadCloudConfig({}, { ...validEnv, VIP_SID_COOKIE: '' }),
    /VIP_SID_COOKIE.*未定义或为空/,
  );
  await assert.rejects(
    () => loadCloudConfig({}, { ...validEnv, STAGING_WAF_BYPASS: undefined }),
    /STAGING_WAF_BYPASS.*未定义或为空/,
  );

  // 6) defaultIdentity + credentialMode='visitor-login' 冲突报错
  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        projects: {
          demo: {
            upstreams: {
              shop: {
                type: 'remote',
                target: 'https://staging.example.com',
                credentialMode: 'visitor-login',
                defaultIdentity: 'vip',
              },
            },
          },
        },
      },
    }),
    /defaultIdentity.*visitor-login/,
  );

  // 7) 禁止头黑名单与 \r\n\0 防请求走私（identities.headers 与 upstreams.headers）
  for (const badHeaders of [
    { Host: 'evil.example' },
    { Cookie: 'a=1' },
    { 'Set-Cookie': 'a=1' },
    { 'Transfer-Encoding': 'chunked' },
    { 'Proxy-Custom': 'x' },
    { 'X-Inject': 'ok\r\nEvil: 1' },
  ]) {
    await assert.rejects(
      () => loadCloudConfig({
        cloudConfig: {
          projects: {
            demo: {
              upstreams: { shop: { type: 'remote', target: 'https://staging.example.com', headers: badHeaders } },
            },
          },
        },
      }),
      /不允许或非法的请求头/,
    );
    await assert.rejects(
      () => loadCloudConfig({
        cloudConfig: {
          projects: {
            demo: {
              identities: { vip: { headers: badHeaders } },
            },
          },
        },
      }),
      /不允许或非法的请求头/,
    );
  }

  // 8) exposeCookieNames 禁止声明内部 miyoo_* Cookie
  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        projects: {
          demo: {
            upstreams: {
              shop: {
                type: 'remote',
                target: 'https://staging.example.com',
                exposeCookieNames: ['miyoo_review_session_demo'],
              },
            },
          },
        },
      },
    }),
    /exposeCookieNames/,
  );
});

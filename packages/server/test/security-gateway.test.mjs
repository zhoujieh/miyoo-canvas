import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAskUserHub } from '../src/domains/collab/ask-user.mjs';
import {
  TRUST_DOMAINS,
  createZeroTrustRouteGuard,
  redactOutboundPayload,
  resolveTrustDomain,
  verifySameOriginAndPageToken,
} from '../src/domains/security-public/security-gateway.mjs';
import { closeAllLedgers } from '../src/domains/storage/sqlite-ledger.mjs';
import { saveThreadTurn } from '../src/domains/storage/thread-store.mjs';
import { handleV14ProjectRoute } from '../src/domains/kernel/v14-routes.mjs';

test('[鉴权] security-gateway：信任域解析严格区分 local-owner / trusted-agent / public-reviewer 且公网禁提权', () => {
  const verifyAgentToken = tok => tok === 'valid-agent-lease';
  const verifyControlToken = tok => tok === 'valid-ctrl-tok';

  // 公网模式即使伪造控制令牌或 Agent 令牌也恒锁定为 public-reviewer
  const spoofedPublic = resolveTrustDomain(
    {
      headers: {
        'x-miyoo-control-token': 'valid-ctrl-tok',
        'x-miyoo-agent-token': 'valid-agent-lease',
      },
    },
    { isPublicReview: true, verifyAgentToken, verifyControlToken },
  );
  assert.equal(spoofedPublic.domain, TRUST_DOMAINS.PUBLIC_REVIEWER);

  const agentTrust = resolveTrustDomain(
    { headers: { 'x-miyoo-agent-token': 'valid-agent-lease' } },
    { isPublicReview: false, verifyAgentToken, verifyControlToken },
  );
  assert.equal(agentTrust.domain, TRUST_DOMAINS.TRUSTED_AGENT);
  assert.equal(agentTrust.via, 'agent-token');

  const ctrlTrust = resolveTrustDomain(
    { headers: { 'x-miyoo-control-token': 'valid-ctrl-tok' } },
    { isPublicReview: false, verifyAgentToken, verifyControlToken },
  );
  assert.equal(ctrlTrust.domain, TRUST_DOMAINS.LOCAL_OWNER);
  assert.equal(ctrlTrust.via, 'control-token');
});

test('[鉴权] security-gateway：同源 Origin / Referer / Sec-Fetch-Site 与 X-Miyoo-Page-Token 联合校验', () => {
  const origin = 'http://miyoo.localhost:47631';
  const verifyPageToken = tok => tok === 'page-tok-123';

  const crossSite = verifySameOriginAndPageToken(
    { headers: { 'sec-fetch-site': 'cross-site', 'x-miyoo-page-token': 'page-tok-123' } },
    origin,
    { verifyPageToken, requirePageToken: true },
  );
  assert.equal(crossSite?.status, 403);
  assert.equal(crossSite?.body.code, 'CROSS_SITE_FORBIDDEN');

  const badReferer = verifySameOriginAndPageToken(
    { headers: { 'sec-fetch-site': 'same-origin', referer: 'https://evil.example/phish', 'x-miyoo-page-token': 'page-tok-123' } },
    origin,
    { verifyPageToken, requirePageToken: true },
  );
  assert.equal(badReferer?.status, 403);
  assert.equal(badReferer?.body.code, 'ORIGIN_FORBIDDEN');

  const missingToken = verifySameOriginAndPageToken(
    { headers: { 'sec-fetch-site': 'same-origin', origin } },
    origin,
    { verifyPageToken, requirePageToken: true },
  );
  assert.equal(missingToken?.status, 403);
  assert.equal(missingToken?.body.code, 'PAGE_TOKEN_INVALID');

  const valid = verifySameOriginAndPageToken(
    {
      headers: {
        'sec-fetch-site': 'same-origin',
        origin,
        referer: `${origin}/demo/`,
        'x-miyoo-page-token': 'page-tok-123',
      },
    },
    origin,
    { verifyPageToken, requirePageToken: true },
  );
  assert.equal(valid, null);
});

test('[鉴权] security-gateway：基于 @miyoo/schema/redaction 递归脱敏敏感键、JWT、已知 Token 与 URL 账密', () => {
  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const fakeGh = 'ghp_1234567890abcdefghijklmnopqrstuv';
  const fakeSk = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
  const raw = {
    ok: true,
    clientSecret: 'super-secret-val',
    access_token: 'tok-abc',
    internalCursor: { pos: 9 },
    nested: {
      note: `Authorization: Bearer my-secret-bearer and ${fakeJwt} plus ${fakeGh} and ${fakeSk}`,
      endpoint: 'https://admin:hunter2@internal.example.com/v1?api_key=leak999&safe=1',
    },
  };

  const cleaned = redactOutboundPayload(raw, {
    omitKeys: ['internalCursor'],
  });

  assert.equal(cleaned.clientSecret, '[REDACTED]');
  assert.equal(cleaned.access_token, '[REDACTED]');
  assert.equal(Object.hasOwn(cleaned, 'internalCursor'), false);
  assert.doesNotMatch(cleaned.nested.note, /my-secret-bearer/);
  assert.doesNotMatch(cleaned.nested.note, /ghp_1234567890/);
  assert.doesNotMatch(cleaned.nested.note, /sk-proj-/);
  assert.match(cleaned.nested.note, /\[REDACTED_JWT\]/);
  assert.equal(cleaned.nested.endpoint, 'https://[REDACTED]@internal.example.com/v1?api_key=[REDACTED]&safe=1');
});

test('[鉴权] security-gateway：redactOutboundPayload 递归祖先栈保留共享 DAG 空对象并拦截真实循环引用', () => {
  const EMPTY_STYLE_TOKENS = Object.freeze({});
  const sharedMeta = Object.freeze({ role: 'button', tags: Object.freeze(['cta']) });
  const dagPayload = {
    nodes: [
      { nodeId: 'n1', styleTokens: EMPTY_STYLE_TOKENS, meta: sharedMeta },
      { nodeId: 'n2', styleTokens: EMPTY_STYLE_TOKENS, meta: sharedMeta },
      { nodeId: 'n3', styleTokens: EMPTY_STYLE_TOKENS, meta: sharedMeta },
    ],
  };
  const cleanedDag = redactOutboundPayload(dagPayload);
  assert.deepEqual(cleanedDag.nodes.map(n => n.styleTokens), [{}, {}, {}]);
  assert.deepEqual(cleanedDag.nodes.map(n => n.meta), [
    { role: 'button', tags: ['cta'] },
    { role: 'button', tags: ['cta'] },
    { role: 'button', tags: ['cta'] },
  ]);

  const selfCycle = { id: 'root' };
  selfCycle.self = selfCycle;
  const parent = { name: 'p' };
  const child = { name: 'c', parent };
  parent.child = child;
  const arrCycle = ['head'];
  arrCycle.push(arrCycle);

  const cleanedCycle = redactOutboundPayload({ selfCycle, parent, arrCycle });
  assert.deepEqual(cleanedCycle.selfCycle, { id: 'root', self: '[CIRCULAR]' });
  assert.deepEqual(cleanedCycle.parent, { name: 'p', child: { name: 'c', parent: '[CIRCULAR]' } });
  assert.deepEqual(cleanedCycle.arrCycle, ['head', '[CIRCULAR]']);
});

test('[隔离] v14-routes：零信任网关在 public-review 下物理拒绝读归档，本地 /api/threads 出站剥离 sessionId 与凭据', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-sec-gw-')));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'home', 'projects', 'p1');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const askUser = createAskUserHub();
  t.after(() => {
    askUser.close();
    closeAllLedgers();
    return rm(root, { recursive: true, force: true });
  });

  const sid = 'orca_session_id:99999999-aaaa-4bbb-8ccc-dddddddddddd';
  await saveThreadTurn({
    projectDir,
    profileDir,
    projectId: 'p1',
    turn: {
      turnId: 'turn_sec_1',
      sessionId: sid,
      agentId: 'agent-sec',
      cursorBefore: { count: 2, lastId: 'm2' },
      replyExcerpt: '已修复，使用密钥 sk-live-1234567890abcdefghijklmnop 测试完毕',
      messages: [
        { index: 0, role: 'assistant', kind: 'message', text: 'Bearer secret_token_xyz987654' },
      ],
    },
  });

  const origin = 'http://miyoo.localhost:47631';
  const rt = {
    verifyPageToken: tok => tok === 'valid-page-tok',
    events: {
      askUser,
      sessionsBridge: { getSessionDoc: () => ({ sessions: { [sid]: { agentId: 'agent-sec' } } }) },
      agents: { getRoutingCandidate: () => null, getByLeaseToken: () => null },
    },
  };

  // 1) public-review 模式下即使携带合法 PageToken 也严格 403 拒绝访问 /api/threads 与 /api/agent-capabilities
  for (const subpath of ['/api/threads', '/api/agent-capabilities', '/api/ask-user']) {
    const pubRes = await handleV14ProjectRoute(
      {
        method: 'GET',
        url: subpath,
        headers: { 'sec-fetch-site': 'same-origin', origin, 'x-miyoo-page-token': 'valid-page-tok' },
      },
      subpath,
      { origin, meta: { projectDir, slug: 'demo' }, rt, profileDir, isPublicReview: true },
    );
    assert.equal(pubRes.status, 403);
    assert.equal(pubRes.body.code, 'PUBLIC_FORBIDDEN');
  }

  // 2) 本地合法同源 + PageToken 读取 /api/threads：成功返回且剥离原始 sessionId/cursorBefore 并脱敏正文密钥
  const localRes = await handleV14ProjectRoute(
    {
      method: 'GET',
      url: '/api/threads?agentId=agent-sec',
      headers: { 'sec-fetch-site': 'same-origin', origin, 'x-miyoo-page-token': 'valid-page-tok' },
    },
    '/api/threads',
    { origin, meta: { projectDir, slug: 'demo' }, rt, profileDir, isPublicReview: false },
  );
  assert.equal(localRes.status, 200);
  assert.equal(localRes.body.turns.length, 1);
  const outTurn = localRes.body.turns[0];
  assert.equal(outTurn.turnId, 'turn_sec_1');
  assert.equal(Object.hasOwn(outTurn, 'sessionId'), false, '出站不得暴露内部 Orca sessionId');
  assert.equal(Object.hasOwn(outTurn, 'cursorBefore'), false, '出站不得暴露内部游标');
  assert.doesNotMatch(outTurn.replyExcerpt, /sk-live-/);
  assert.doesNotMatch(outTurn.messages[0].text, /secret_token_xyz987654/);

  // 3) 声明式 createZeroTrustRouteGuard 方法白名单（405）校验
  const guard = createZeroTrustRouteGuard(
    { allowedDomains: [TRUST_DOMAINS.LOCAL_OWNER], methods: ['GET'] },
    async () => ({ status: 200, body: { ok: true } }),
  );
  const methodErr = await guard({ method: 'DELETE', headers: {} }, { origin, isPublicReview: false });
  assert.equal(methodErr.status, 405);
  assert.equal(methodErr.headers.Allow, 'GET');
});

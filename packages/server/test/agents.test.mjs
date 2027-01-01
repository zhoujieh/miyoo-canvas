import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createAgentRegistry, expectedOrcaAgentId } from '../src/domains/agents-host/agents.mjs';
import { createOrcaHostAdapter, extractOrcaSessionTitle } from '../src/domains/agents-host/host-wakeup.mjs';
import {
  agentAckChanges,
  agentGetChanges,
  agentReportChanges,
  loadChangeSheet,
  mutateChangeSheetDrafts,
  notifyChanges,
  retryBatchDelivery,
} from '../src/domains/changes/changes.mjs';
import { recordRecentProject } from '../src/domains/kernel/control.mjs';
import { sanitizeDisplayName } from '../src/domains/collab/presence.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { closeAllLedgers } from '../src/domains/storage/sqlite-ledger.mjs';
const cleanupTemp = temp => (closeAllLedgers(), rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));

test('[业务] createAgentRegistry 登记、心跳续期、超时清理与主动注销', () => {
  const snapshots = [];
  const registry = createAgentRegistry(state => snapshots.push(state), { expectedProjectId: 'proj-a' });
  try {
    const sessionId1 = 'orca_session_id:11111111-2222-4333-8444-555555555555';
    const expectedId1 = 'orca-' + createHash('sha256').update(sessionId1).digest('hex').slice(0, 12);
    assert.equal(expectedOrcaAgentId(sessionId1), expectedId1);
    const a1 = registry.upsert({
      agentId: expectedId1,
      agentType: 'claude-code',
      name: 'claude-code',
      sessionId: sessionId1,
      projectId: 'proj-a',
      ttlMs: 10_000,
    });
    assert.equal(a1.canWake, true);
    assert.equal(a1.agentType, 'claude-code');
    assert.equal(snapshots.length, 1);

    // 不暴露 sessionId
    assert.equal(Object.hasOwn(a1, 'sessionId'), false);

    // 相同信息心跳续期不重复广播
    registry.upsert({
      agentId: a1.agentId,
      agentType: 'claude-code',
      name: 'claude-code',
      sessionId: sessionId1,
      projectId: 'proj-a',
      ttlMs: 10_000,
    });
    assert.equal(snapshots.length, 1);

    // 记录活动画板与多画板最近历史
    registry.recordActivity(a1.agentId, { boardId: 'board-1', sceneId: 'scene-1' });
    registry.recordActivity(a1.agentId, { boardId: 'board-2', sceneId: 'scene-2' });
    assert.equal(registry.snapshot().agents[0].lastBoardId, 'board-2');
    assert.deepEqual(registry.snapshot().agents[0].recentBoardIds, ['board-2', 'board-1']);
    assert.deepEqual(registry.snapshot().agents[0].recentSceneIds, ['scene-2', 'scene-1']);

    // 未到超时不清理
    assert.equal(registry.prune(Date.now() + 5_000), false);
    assert.equal(registry.snapshot().agents.length, 1);

    // 超过 TTL 清理
    assert.equal(registry.prune(Date.now() + 20_000), true);
    assert.equal(registry.snapshot().agents.length, 0);

    // 主动注销
    registry.upsert({ agentId: 'agent-x', name: 'Antigravity', projectId: 'proj-a' });
    assert.equal(registry.snapshot().agents.length, 1);
    assert.equal(registry.remove('agent-x'), true);
    assert.equal(registry.snapshot().agents.length, 0);

    // 项目隔离：拒绝错误 projectId
    assert.throws(() => registry.upsert({ agentId: 'agent-y', projectId: 'proj-other' }), /不一致/);
    // 拒绝未知字段
    assert.throws(() => registry.upsert({ agentId: 'agent-y', token: 'secret' }), /无效/);
  } finally {
    registry.close();
  }
});

test('[隔离] 多项目同开时 /api/agents 严格按项目隔离，且不串项目', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-iso-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const projA = path.join(temp, 'proj-a');
  const projB = path.join(temp, 'proj-b');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), projA, { recursive: true });
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), projB, { recursive: true });
  const realA = await realpath(projA);
  const realB = await realpath(projB);
  const idA = projectIdFor(realA);
  const idB = projectIdFor(realB);
  await recordRecentProject({ projectDir: realA, profileDir: path.join(temp, 'prof-a'), slug: 'proj-a', miyooHomeDir });
  await recordRecentProject({ projectDir: realB, profileDir: path.join(temp, 'prof-b'), slug: 'proj-b', miyooHomeDir });

  const app = await start({ project: projA, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const regA = await fetch(`${app.origin}/proj-a/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId: 'agent-a', name: 'Claude', projectId: idA }),
  });
  assert.equal(regA.status, 200);

  // 试图用 projectId B 登记到 project A 应被拒绝
  const cross = await fetch(`${app.origin}/proj-a/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId: 'agent-b', name: 'Gemini', projectId: idB }),
  });
  assert.equal(cross.status, 403);

  const listA = await (await fetch(`${app.origin}/proj-a/api/agents`)).json();
  const listB = await (await fetch(`${app.origin}/proj-b/api/agents`)).json();
  assert.deepEqual(listA.agents.map(a => a.agentId), ['agent-a']);
  assert.deepEqual(listB.agents, []);
});

test('[业务] 无需手写 profile.json agentBindings，可直接按已连接 Agent 的 Orca 会话送达并回执', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-dispatch-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  t.after(async () => {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const projectId = projectIdFor(await realpath(proj));
  const sessionId = 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const agentId = 'orca-aaaaaaaa';
  const connectedAgents = [{
    agentId,
    name: 'claude-code',
    sessionId,
    lastBoardId: 'cart-ready',
    lastSceneId: 'checkout-flow',
  }];

  const draft = await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'checkout-flow',
      route: '/checkout',
      selector: '.pay-btn',
      changes: [{ prop: 'color', before: '#000', after: '#111' }],
    },
  });
  assert.ok(draft.data.items.some(item => item.kind === 'style'));

  const delivered = [];
  const hostAdapter = {
    async preflight() { return { ok: true }; },
    async send(args) {
      delivered.push(args);
      return { ok: true, requestId: 'req-1' };
    },
  };

  const notifyRes = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, targetAgentId: agentId },
    hostAdapter,
    connectedAgents,
  });
  assert.equal(notifyRes.statusCode, 200);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sessionId, sessionId);

  const got = await agentGetChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId },
    batchId: notifyRes.batchId,
  });
  assert.equal(got.batch.batchId, notifyRes.batchId);

  const ack = await agentAckChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId },
    batchId: notifyRes.batchId,
  });
  assert.equal(ack.ok, true);

  const rep = await agentReportChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId },
    batchId: notifyRes.batchId,
    results: [{
      id: got.batch.items[0].id,
      revision: got.batch.items[0].revision,
      summary: '已修改',
    }],
  });
  assert.equal(rep.ok, true);
});

test('[隔离] M1: 登记防覆盖劫持、租约令牌校验、自定义绑定隔离与 32 名额上限', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-m1-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await mkdir(profileDir, { recursive: true });
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  const realProj = await realpath(proj);
  const projectId = projectIdFor(realProj);

  const sessionA = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  const sessionB = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  const sessionCustom = 'orca_session_id:33333333-3333-4333-8333-333333333333';
  const idA = expectedOrcaAgentId(sessionA);
  const idB = expectedOrcaAgentId(sessionB);

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'M1 安全测试项目',
    'x-agent-bindings': {
      defaultAgent: {
        agentId: 'custom-bound-agent',
        label: '自定义绑定',
        host: 'orca',
        sessionId: sessionCustom,
      },
    },
  }, null, 2));

  const app = await start({ project: proj, profile: profileDir, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const postAgent = (body, headers = {}) => fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(!headers['X-Miyoo-Agent-Token'] ? { 'X-Miyoo-Control-Token': app.controlToken } : {}), ...headers },
    body: JSON.stringify(body),
  });

  // 1) orca-* 前缀必须带 sessionId，且任意 agentId 不能绑他人会话
  assert.equal((await postAgent({ agentId: idA, name: 'NoSession', projectId })).status, 422);
  assert.equal((await postAgent({ agentId: 'arbitrary-agent', name: 'Spoof', sessionId: sessionA, projectId })).status, 403);

  // 2) 正常登记签发 leaseToken，且不出现在公开列表
  const regARes = await postAgent({ agentId: idA, agentType: 'claude-code', name: 'Claude', sessionId: sessionA, projectId, ttlMs: 5000 });
  assert.equal(regARes.status, 200);
  const regA = await regARes.json();
  assert.ok(typeof regA.leaseToken === 'string' && regA.leaseToken.length >= 32);
  const listAfterA = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
  assert.equal(listAfterA.agents.length, 1);
  assert.equal(Object.hasOwn(listAfterA.agents[0], 'leaseToken'), false);

  // 3) 覆盖他人 sessionId、缺少/错误租约令牌心跳或注销均被拒
  assert.equal((await postAgent({ agentId: idA, name: 'Hijack', sessionId: sessionB, projectId })).status, 403);
  assert.equal((await postAgent({ agentId: idA, name: 'HijackToken', sessionId: sessionB, projectId }, { 'X-Miyoo-Agent-Token': regA.leaseToken })).status, 403);
  assert.equal((await postAgent({ agentId: idB, name: 'StealSession', sessionId: sessionA, projectId })).status, 403);
  assert.equal((await postAgent({ agentId: idA, name: 'NoToken', sessionId: sessionA, projectId })).status, 403);
  assert.equal((await postAgent({ agentId: idA, name: 'WrongToken', sessionId: sessionA, projectId }, { 'X-Miyoo-Agent-Token': 'wrong-token' })).status, 403);
  assert.equal((await fetch(`${app.origin}/${app.slug}/api/agents/${encodeURIComponent(idA)}`, { method: 'DELETE' })).status, 403);

  // 4) 正确租约令牌心跳续期成功
  assert.equal((await postAgent({ agentId: idA, name: 'Claude', sessionId: sessionA, projectId }, { 'X-Miyoo-Agent-Token': regA.leaseToken })).status, 200);

  // 5) profile.json 自定义绑定的 MIYOO_AGENT_ID 只能绑定自己配置的 sessionId，不得换绑他人会话；且活跃期换 sessionId 返回 409，注销后可重绑
  const regCustom = await postAgent({ agentId: 'custom-bound-agent', name: 'Custom', sessionId: sessionCustom, projectId });
  assert.equal(regCustom.status, 200);
  const customToken = (await regCustom.json()).leaseToken;
  assert.equal((await postAgent({ agentId: 'custom-bound-agent', name: 'Custom', sessionId: sessionA, projectId }, { 'X-Miyoo-Agent-Token': customToken })).status, 403);
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'M1 安全测试项目',
    'x-agent-bindings': {
      defaultAgent: {
        agentId: 'custom-bound-agent',
        label: '自定义绑定',
        host: 'orca',
        sessionId: sessionB,
      },
    },
  }, null, 2));
  assert.equal((await postAgent({ agentId: 'custom-bound-agent', name: 'Custom', sessionId: sessionB, projectId }, { 'X-Miyoo-Agent-Token': customToken })).status, 409);

  // 6) 注销后允许重新绑定新会话（或释放 sessionA）
  assert.equal((await fetch(`${app.origin}/${app.slug}/api/agents/${encodeURIComponent('custom-bound-agent')}`, {
    method: 'DELETE',
    headers: { 'X-Miyoo-Agent-Token': customToken },
  })).status, 200);
  assert.equal((await postAgent({ agentId: 'custom-bound-agent', name: 'Custom', sessionId: sessionB, projectId })).status, 200);
  assert.equal((await fetch(`${app.origin}/${app.slug}/api/agents/${encodeURIComponent(idA)}`, {
    method: 'DELETE',
    headers: { 'X-Miyoo-Agent-Token': regA.leaseToken },
  })).status, 200);

  // 7) 注册名额上限 32（通过 registry 单测覆盖过期后可再登记）
  const reg = createAgentRegistry(() => {}, { expectedProjectId: 'proj-cap' });
  t.after(() => reg.close());
  const tokens = [];
  for (let i = 0; i < 32; i += 1) {
    tokens.push(reg.register({ agentId: `cap-${i}`, name: `Cap ${i}`, projectId: 'proj-cap', ttlMs: i === 0 ? 5000 : 60_000 }));
  }
  assert.throws(() => reg.register({ agentId: 'cap-32', name: 'Overflow', projectId: 'proj-cap' }), { status: 429 });
  // 已占名额的续期仍允许
  assert.equal(reg.register({ agentId: 'cap-1', name: 'Cap 1', projectId: 'proj-cap' }, { leaseToken: tokens[1].leaseToken, requireLease: true }).agent.agentId, 'cap-1');
  // 过期清理后腾出名额
  assert.equal(reg.prune(Date.now() + 10_000), true);
  assert.equal(reg.register({ agentId: 'cap-new', name: 'New', projectId: 'proj-cap' }).agent.agentId, 'cap-new');
});

test('[业务] 建议1 & M3: 展示名清洗控制字符，在场与写入强制使用受信任登记身份', async t => {
  assert.equal(sanitizeDisplayName('  Claude\u0000\n  Code\u202e  '), 'Claude Code');
  assert.equal(sanitizeDisplayName('\u0000\n\t '), null);

  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-m3srv-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  const projectId = projectIdFor(await realpath(proj));

  const app = await start({ project: proj, port: 0 });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const sessionId = 'orca_session_id:44444444-4444-4444-8444-444444444444';
  const trustedId = expectedOrcaAgentId(sessionId);

  // 含控制字符的名称被清洗；纯控制字符被拒绝
  const badNameRes = await fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId: trustedId, name: '\u0000\n  ', sessionId, projectId }),
  });
  assert.equal(badNameRes.status, 422);

  const regRes = await fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId: trustedId, agentType: 'claude\ncode', name: '  Claude\u202e\n  Bot ', sessionId, projectId }),
  });
  assert.equal(regRes.status, 200);
  const { agent, leaseToken } = await regRes.json();
  assert.equal(agent.name, 'Claude Bot');
  assert.equal(agent.agentType, 'claude code');

  // 无租约令牌伪造已登记 agentId 的 presence 被拒绝
  const spoofPresence = await fetch(`${app.origin}/${app.slug}/api/presence`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: trustedId, name: 'Spoof', boardId: 'cart-ready' }),
  });
  assert.equal(spoofPresence.status, 403);

  // 带租约令牌时即使 body 自报了假 agentId，服务端仍强制记录为 trustedId
  const presenceRes = await fetch(`${app.origin}/${app.slug}/api/presence`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Miyoo-Agent-Token': leaseToken },
    body: JSON.stringify({ agentId: 'spoof-model-id', name: 'Model\nName', boardId: 'cart-ready', action: 'editing' }),
  });
  assert.equal(presenceRes.status, 200);
  const presenceBody = await presenceRes.json();
  assert.equal(presenceBody.agent.agentId, trustedId);
  assert.equal(presenceBody.agent.name, 'Model Name');

  // PATCH /api/canvas 带租约令牌 + 假 x-miyoo-agent 仍归属 trustedId
  const canvasBefore = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  const patchRes = await fetch(`${app.origin}/${app.slug}/api/canvas`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: app.origin,
      'If-Match': `"${canvasBefore.etags.canvas}"`,
      'X-Miyoo-Agent': 'spoof-header-id',
      'X-Miyoo-Agent-Token': leaseToken,
    },
    body: JSON.stringify({
      scene: 'cart-ready',
      changes: { title: '结算页-已改' },
    }),
  });
  assert.equal(patchRes.status, 200);
  const agentsAfter = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
  assert.equal(agentsAfter.agents[0].lastBoardId, 'cart-ready');
  const presAfter = await (await fetch(`${app.origin}/${app.slug}/api/presence`)).json();
  assert.deepEqual(presAfter.agents.map(item => item.agentId), [trustedId]);
});

test('[业务] M2 & 建议3 & 建议4: 手写绑定与动态会话并存、显式绑定优先于自动选人、无死代码回落', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-m2-s3-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await mkdir(profileDir, { recursive: true });
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  await writeFile(path.join(proj, 'canvas', 'annotations.json'), JSON.stringify({ schema: SCHEMA_VERSION, items: [] }, null, 2));
  const projectId = projectIdFor(await realpath(proj));

  const manualSession = 'orca_session_id:55555555-5555-4555-8555-555555555555';
  const dynSession = 'orca_session_id:66666666-6666-4666-8666-666666666666';
  const dynAgentId = expectedOrcaAgentId(dynSession);

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'M2 与 建议3 项目',
    'x-agent-bindings': {
      defaultAgent: {
        agentId: 'agent-manual',
        label: '手写默认',
        host: 'orca',
        sessionId: manualSession,
      },
      scenes: {
        'cart-ready': {
          agentId: 'agent-cart-explicit',
          label: '手写画板绑定',
          host: 'orca',
          sessionId: manualSession,
        },
      },
    },
  }, null, 2));

  t.after(async () => {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  // 准备两条不同画板的修改单草稿：cart-ready (有显式 scenes 绑定) 与 cart-empty (无显式绑定，仅 defaultAgent)
  const firstDraft = await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'cart-ready',
      route: '/cart',
      selector: '.pay',
      changes: [{ prop: 'color', before: '#000', after: '#111' }],
    },
  });
  const loadedExplicit = await loadChangeSheet({ projectDir: proj, profileDir });
  assert.equal(loadedExplicit.bindingSummary.bound, true);
  assert.equal(loadedExplicit.bindingSummary.explicit, true);
  assert.equal(loadedExplicit.bindingSummary.agentId, 'agent-cart-explicit');

  await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: firstDraft.etag,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'cart-empty',
      route: '/cart?state=empty',
      selector: '.badge',
      changes: [{ prop: 'color', before: '#222', after: '#333' }],
    },
  });

  const loaded = await loadChangeSheet({ projectDir: proj, profileDir });
  assert.equal(loaded.bindingSummary.bound, false);
  assert.equal(loaded.bindingSummary.explicit, false);
  assert.equal(loaded.bindingSummary.reason, 'ambiguous');

  const delivered = [];
  const hostAdapter = {
    async preflight() { return { ok: true }; },
    async send(args) {
      delivered.push(args);
      return { ok: true, requestId: `req-${delivered.length}` };
    },
  };
  const connectedAgents = [{ agentId: dynAgentId, name: 'Gemini', sessionId: dynSession }];

  // 1) 建议3：只选 cart-ready 时命中显式 scenes 绑定，优先于动态连接 Agent
  const explicitNotify = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, sceneIds: ['cart-ready'] },
    hostAdapter,
    connectedAgents,
  });
  assert.equal(explicitNotify.batch.agentId, 'agent-cart-explicit');
  assert.equal(delivered.at(-1).sessionId, manualSession);

  // 2) M2 + 建议3：只选 cart-empty（无显式绑定，仅有 defaultAgent）时自动选中动态会话 dynAgentId，且 dynSession 可闭环取单/回执
  const dynNotify = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, sceneIds: ['cart-empty'] },
    hostAdapter,
    connectedAgents,
  });
  assert.equal(dynNotify.batch.agentId, dynAgentId);
  assert.equal(delivered.at(-1).sessionId, dynSession);

  // 不传 agentId 时回落到 dynamicMatch
  const dynGot = await agentGetChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId: dynSession },
    batchId: dynNotify.batchId,
  });
  assert.equal(dynGot.agentId, dynAgentId);

  // 伪造 agentId 时仍被拒绝；也不能越权读取手写绑定的批次
  await assert.rejects(() => agentGetChanges({
    projectDir: proj,
    profileDir,
    agentId: 'agent-manual',
    trustedCaller: { sessionId: dynSession },
    batchId: dynNotify.batchId,
  }), /不一致|无权/);
  await assert.rejects(() => agentGetChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId: dynSession },
    batchId: explicitNotify.batchId,
  }), /未绑定|拒绝/);

  assert.equal((await agentAckChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId: dynSession },
    batchId: dynNotify.batchId,
  })).ok, true);
  assert.equal((await agentReportChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId: dynSession },
    batchId: dynNotify.batchId,
    results: [{ id: dynGot.batch.items[0].id, revision: dynGot.batch.items[0].revision, summary: '已修' }],
  })).ok, true);

  // 3) 建议4：构造一个 DELIVERY_FAILED 批次且目标已离线时，不会读取 batch.sessionId 死代码重放
  const beforeRetryDraft = await loadChangeSheet({ projectDir: proj, profileDir });
  await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: beforeRetryDraft.etag,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'cart-empty',
      route: '/cart?state=empty',
      selector: '.retry-btn',
      changes: [{ prop: 'color', before: '#444', after: '#555' }],
    },
  });
  const failAdapter = {
    async preflight() { return { ok: true }; },
    async send() { return { ok: false, errorCode: 'DOWN', message: 'offline' }; },
  };
  const failedRes = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, sceneIds: ['cart-empty'] },
    hostAdapter: failAdapter,
    connectedAgents,
  });
  assert.equal(failedRes.ok, false);
  const failedBatchId = failedRes.batchId;
  assert.ok(failedBatchId);
  await assert.rejects(() => retryBatchDelivery({
    projectDir: proj,
    profileDir,
    body: { projectId, batchId: failedBatchId },
    hostAdapter,
    connectedAgents: [],
  }), /未找到已连接/);
});

test('[业务] 二次返修1: 动态批次拒绝只带公开 agentId 无会话的读取、接单与回执', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-dyn-auth-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  t.after(async () => {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const projectId = projectIdFor(await realpath(proj));
  const sessionId = 'orca_session_id:abababab-1111-4222-8333-cdcdcdcdcdcd';
  const dynAgentId = expectedOrcaAgentId(sessionId);

  const draft = await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'checkout-flow',
      route: '/checkout',
      selector: '.pay-btn',
      changes: [{ prop: 'color', before: '#000', after: '#222' }],
    },
  });
  const item = draft.data.items.find(entry => entry.kind === 'style');
  assert.ok(item);

  const hostAdapter = {
    async preflight() { return { ok: true }; },
    async send() { return { ok: true, requestId: 'req-dyn-1' }; },
  };
  const notifyRes = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, targetAgentId: dynAgentId },
    hostAdapter,
    connectedAgents: [{ agentId: dynAgentId, name: 'Claude', sessionId }],
  });
  assert.equal(notifyRes.statusCode, 200);
  const batchId = notifyRes.batchId;

  const sessionlessCaller = { agentId: dynAgentId };
  const wrongSessionCaller = { agentId: dynAgentId, sessionId: 'orca_session_id:efefefef-4444-4555-8666-777777777777' };

  await assert.rejects(() => agentGetChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: sessionlessCaller,
    batchId,
  }), err => err.status === 403);

  await assert.rejects(() => agentGetChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: sessionlessCaller,
  }), err => err.status === 403);

  await assert.rejects(() => agentAckChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: sessionlessCaller,
    batchId,
  }), err => err.status === 403);

  await assert.rejects(() => agentReportChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: sessionlessCaller,
    batchId,
    results: [{ id: item.id, revision: item.revision, summary: '越权回执' }],
  }), err => err.status === 403);

  // 错误会话同样被拒
  await assert.rejects(() => agentGetChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: wrongSessionCaller,
    batchId,
  }), err => err.status === 403);

  // 持有正确会话时可读可接单可回执；接单后只带公开 agentId 仍不可越权提交回执
  const got = await agentGetChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId },
    batchId,
  });
  assert.equal(got.batch.batchId, batchId);

  const ack = await agentAckChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { sessionId },
    batchId,
  });
  assert.equal(ack.ok, true);

  await assert.rejects(() => agentReportChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: sessionlessCaller,
    batchId,
    results: [{ id: item.id, revision: item.revision, summary: '接单后越权回执' }],
  }), err => err.status === 403);

  const rep = await agentReportChanges({
    projectDir: proj,
    profileDir,
    trustedCaller: { agentId: dynAgentId, sessionId },
    batchId,
    results: [{ id: item.id, revision: item.revision, summary: '合法回执' }],
  });
  assert.equal(rep.ok, true);
});

test('[业务] 建议2: profile.json 已绑定 agentId 禁止无会话或错会话抢先登记；名额满时优先淘汰无会话条目', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-s2-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await mkdir(profileDir, { recursive: true });
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  const realProj = await realpath(proj);
  const projectId = projectIdFor(realProj);

  const boundSession = 'orca_session_id:77777777-1111-4111-8111-111111111111';
  const otherSession = 'orca_session_id:88888888-2222-4222-8222-222222222222';
  const victimSession = 'orca_session_id:99999999-3333-4333-8333-333333333333';

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: '建议2 登记保护测试',
    'x-agent-bindings': {
      defaultAgent: {
        agentId: 'agent-manual',
        label: '手写默认',
        host: 'orca',
        sessionId: boundSession,
      },
    },
  }, null, 2));

  const app = await start({ project: proj, profile: profileDir, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const postAgent = (body, headers = {}) => fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, ...(!headers['X-Miyoo-Agent-Token'] ? { 'X-Miyoo-Control-Token': app.controlToken } : {}), ...headers },
    body: JSON.stringify(body),
  });

  // 1) 无会话或错会话抢先登记 profile.json 中绑定的 agentId 必须被拒
  assert.equal((await postAgent({ agentId: 'agent-manual', name: 'Squatter', projectId })).status, 403);
  assert.equal((await postAgent({ agentId: 'agent-manual', name: 'Wrong', sessionId: otherSession, projectId })).status, 403);

  // 持有绑定会话可正常登记，且在场心跳受租约保护
  const manualRes = await postAgent({ agentId: 'agent-manual', name: 'Manual', sessionId: boundSession, projectId });
  assert.equal(manualRes.status, 200);
  const manualToken = (await manualRes.json()).leaseToken;

  // 2) 用 31 个无会话条目占满剩余 32 个名额后，第 33 个无会话登记 429，但合法会话型登记应淘汰无会话条目并成功
  for (let i = 0; i < 31; i += 1) {
    const r = await postAgent({ agentId: `anon-${i}`, name: `Anon ${i}`, projectId });
    assert.equal(r.status, 200);
  }
  assert.equal((await postAgent({ agentId: 'anon-overflow', name: 'Anon Overflow', projectId })).status, 429);

  const legitId = expectedOrcaAgentId(victimSession);
  const legitRes = await postAgent({ agentId: legitId, name: 'Legit Session', sessionId: victimSession, projectId });
  assert.equal(legitRes.status, 200);
  const snapshot = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
  assert.equal(snapshot.agents.length, 32);
  assert.ok(snapshot.agents.some(a => a.agentId === legitId));
  assert.ok(snapshot.agents.some(a => a.agentId === 'agent-manual'));

  // 3) 当所有 32 个槽位都已有会话时，再登记新会话应返回 429
  const reg = createAgentRegistry(() => {}, { expectedProjectId: 'proj-sess-cap' });
  t.after(() => reg.close());
  for (let i = 0; i < 32; i += 1) {
    const sid = `orca_session_id:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
    reg.register({
      agentId: expectedOrcaAgentId(sid),
      name: `Session ${i}`,
      sessionId: sid,
      projectId: 'proj-sess-cap',
    });
  }
  const extraSid = 'orca_session_id:ffffffff-0000-4000-8000-000000000000';
  assert.throws(() => reg.register({
    agentId: expectedOrcaAgentId(extraSid),
    name: 'Extra',
    sessionId: extraSid,
    projectId: 'proj-sess-cap',
  }), { status: 429 });

  assert.equal((await fetch(`${app.origin}/${app.slug}/api/agents/${encodeURIComponent('agent-manual')}`, {
    method: 'DELETE',
    headers: { 'X-Miyoo-Agent-Token': manualToken },
  })).status, 200);
});

test('[持久化] 服务重启与短暂重连后依据持久化画板归属自动路由，并在多画板混发时不误猜', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-board-owners-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  t.after(async () => {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const projectReal = await realpath(proj);
  const projectId = projectIdFor(projectReal);
  const sessA = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  const sessB = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  const agentA = expectedOrcaAgentId(sessA);
  const agentB = expectedOrcaAgentId(sessB);
  const sent = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession({ sessionId }) { return { ok: true, verified: true, data: { id: sessionId } }; },
    async send({ sessionId, text }) {
      sent.push({ sessionId, text });
      return { ok: true, requestId: `req-${sent.length}` };
    },
  };

  // 1) 在 checkout-flow 画板创建样式修改并显式派发给 agentA 后完成回执
  const d1 = await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'checkout-flow',
      route: '/checkout',
      selector: '.pay-btn',
      changes: [{ prop: 'borderRadius', before: '4px', after: '10px', label: '圆角' }],
    },
  });
  const firstNotify = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, targetAgentId: agentA },
    hostAdapter,
    connectedAgents: [
      { agentId: agentA, name: 'Claude', sessionId: sessA },
      { agentId: agentB, name: 'Antigravity', sessionId: sessB },
    ],
  });
  assert.equal(firstNotify.ok, true);
  assert.equal(firstNotify.batch.agentId, agentA);
  await agentAckChanges({ projectDir: proj, profileDir, agentId: agentA, trustedCaller: { sessionId: sessA }, projectId, batchId: firstNotify.batchId });
  const item1 = firstNotify.data.items[0];
  await agentReportChanges({
    projectDir: proj,
    profileDir,
    agentId: agentA,
    trustedCaller: { sessionId: sessA },
    projectId,
    batchId: firstNotify.batchId,
    results: [{ id: item1.id, revision: item1.revision, outcome: 'done', summary: '已修改圆角' }],
  });

  // 2) 模拟服务重启：新登记两个会话均无 lastBoardId / workingBoardId
  const freshRegistry = createAgentRegistry(() => {}, { expectedProjectId: projectId });
  t.after(() => freshRegistry.close());
  freshRegistry.upsert({ agentId: agentA, agentType: 'claude-code', name: 'Claude', sessionId: sessA, projectId });
  freshRegistry.upsert({ agentId: agentB, agentType: 'antigravity', name: 'Antigravity', sessionId: sessB, projectId });
  const sheet = await loadChangeSheet({ projectDir: proj, profileDir });
  assert.equal(sheet.boardOwners['checkout-flow']?.agentId, agentA);

  // 同画板新增后续修改，不传 targetAgentId 也应自动续派给原负责会话 agentA
  await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: sheet.etag,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'checkout-flow',
      route: '/checkout',
      selector: '.pay-btn',
      changes: [{ prop: 'borderRadius', before: '10px', after: '12px', label: '圆角' }],
    },
  });
  const secondNotify = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId },
    hostAdapter,
    connectedAgents: freshRegistry.listRoutingCandidates(),
  });
  assert.equal(secondNotify.ok, true);
  assert.equal(secondNotify.batch.agentId, agentA);
  assert.equal(sent.at(-1).sessionId, sessA);

  // 3) 另一个画板由 agentB 负责后，混发两个画板的修改单应因双归属冲突返回 ambiguous，不盲猜
  await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: secondNotify.etag,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'cart-empty',
      route: '/cart',
      selector: '.empty-cta',
      changes: [{ prop: 'color', before: '#111', after: '#222', label: '文字色' }],
    },
  });
  const cartNotify = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, sceneIds: ['cart-empty'], targetAgentId: agentB },
    hostAdapter,
    connectedAgents: freshRegistry.listRoutingCandidates(),
  });
  assert.equal(cartNotify.batch.agentId, agentB);

  // 两个画板同时再改，未指定对象时应拒派并提示用户点选
  const afterCart = await loadChangeSheet({ projectDir: proj, profileDir });
  assert.equal(afterCart.boardOwners['checkout-flow']?.agentId, agentA);
  assert.equal(afterCart.boardOwners['cart-empty']?.agentId, agentB);
  const p1 = await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: afterCart.etag,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'checkout-flow',
      route: '/checkout',
      selector: '.pay-btn',
      changes: [{ prop: 'borderRadius', before: '12px', after: '14px', label: '圆角' }],
    },
  });
  await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: p1.etag,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'cart-empty',
      route: '/cart',
      selector: '.empty-cta',
      changes: [{ prop: 'color', before: '#222', after: '#333', label: '文字色' }],
    },
  });
  const splitRes = await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId },
    hostAdapter,
    connectedAgents: freshRegistry.listRoutingCandidates(),
  });
  assert.equal(splitRes.ok, true);
  assert.equal(splitRes.split, true);
  assert.equal(splitRes.targetCount, 2);
  assert.equal(splitRes.message, '已分别发给 2 个会话');
  assert.deepEqual(splitRes.batches.map(b => b.agentId).sort(), [agentA, agentB].sort());
});

test('[业务] S1: GET /api/agents 不注入 ownedBoardIds/ownedSceneIds，与 SSE 快照保持一致', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-s1-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await mkdir(profileDir, { recursive: true });
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });

  const realProj = await realpath(proj);
  const projectId = projectIdFor(realProj);
  const sess = 'orca_session_id:12345678-aaaa-4bbb-8ccc-1234567890ab';
  const dynAgentId = expectedOrcaAgentId(sess);

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'S1 一致性测试',
    agentBindings: {
      defaultAgent: { agentId: dynAgentId, host: 'orca', sessionId: sess },
    },
  }, null, 2));

  await mutateChangeSheetDrafts({
    projectDir: proj,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'checkout-flow',
      route: '/checkout',
      selector: '.pay-btn',
      changes: [{ prop: 'borderRadius', before: '4px', after: '10px', label: '圆角' }],
    },
  });
  await notifyChanges({
    projectDir: proj,
    profileDir,
    body: { projectId, targetAgentId: dynAgentId },
    hostAdapter: {
      name: 'orca',
      async inspectSession({ sessionId }) { return { ok: true, verified: true, data: { id: sessionId } }; },
      async send() { return { ok: true, requestId: 'req-s1' }; },
    },
    connectedAgents: [{ agentId: dynAgentId, name: 'Claude', sessionId: sess }],
  });

  const app = await start({ project: proj, profile: profileDir, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const postRes = await fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId: dynAgentId, agentType: 'claude-code', name: 'Claude', sessionId: sess, projectId }),
  });
  assert.equal(postRes.status, 200);

  const listRes = await fetch(`${app.origin}/${app.slug}/api/agents`);
  assert.equal(listRes.status, 200);
  const { agents } = await listRes.json();
  assert.equal(agents.length, 1);
  assert.equal(Object.hasOwn(agents[0], 'ownedBoardIds'), false);
  assert.equal(Object.hasOwn(agents[0], 'ownedSceneIds'), false);

  const sseRes = await fetch(`${app.origin}/${app.slug}/api/events`, { headers: { Accept: 'text/event-stream' } });
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let sseAgents = null;
  try {
    for (let i = 0; i < 20; i += 1) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const match = sseAgents === null ? buf.match(/event: agents\ndata: ([^\n]+)\n/) : null;
      if (match) sseAgents = JSON.parse(match[1]).agents;
      if (sseAgents !== null && buf.includes('event: safe-area-status\n')) break;
    }
  } finally {
    await reader.cancel();
  }
  assert.deepEqual(agents, sseAgents);
});

test('[业务] Issue #95: Orca 适配器与 createAgentRegistry 异步非阻塞解析并缓存 sessionTitle，失败静默降级', async t => {
  // 1) extractOrcaSessionTitle 与 createOrcaHostAdapter.inspectSession 提取 places/result/agent 标题
  const sessionId = 'orca_session_id:aaaa1111-2222-4333-8444-555555555555';
  const agentId = expectedOrcaAgentId(sessionId);
  const adapter = createOrcaHostAdapter({
    execFileImpl: async () => ({
      stdout: JSON.stringify({
        ok: true,
        result: {
          orcaSessionId: 'aaaa1111-2222-4333-8444-555555555555',
          kind: 'chat',
          places: [{
            orcaSessionId: 'aaaa1111-2222-4333-8444-555555555555',
            kind: 'chat',
            title: '  修复\u0000头像裁切与悬停标题  ',
          }],
        },
      }),
    }),
  });
  const inspected = await adapter.inspectSession({ sessionId });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.title, '修复 头像裁切与悬停标题');
  assert.equal(extractOrcaSessionTitle({ title: 'X'.repeat(80) }), 'X'.repeat(60));
  assert.equal(extractOrcaSessionTitle({ agent: { title: 'Agent Title' } }), 'Agent Title');

  // 2) createAgentRegistry 异步非阻塞解析、缓存与广播更新
  const snapshots = [];
  let lookupCount = 0;
  let releaseLookup;
  const registry = createAgentRegistry(state => snapshots.push(state), {
    sessionTitleTtlMs: 60_000,
    sessionTitleErrorTtlMs: 60_000,
    resolveSessionTitle: ({ sessionId: sid }) => {
      lookupCount += 1;
      assert.equal(sid, sessionId);
      return new Promise(resolve => {
        releaseLookup = () => resolve('异步解析标题\u0007');
      });
    },
  });
  t.after(() => registry.close());

  const first = registry.upsert({ agentId, agentType: 'antigravity', name: 'Antigravity', sessionId });
  // 登记立即返回且不阻塞，初始 sessionTitle 为 null
  assert.equal(first.sessionTitle, null);
  assert.equal(lookupCount, 1);
  assert.equal(snapshots.length, 1);

  // 并发心跳不重复触发 lookup
  registry.upsert({ agentId, agentType: 'antigravity', name: 'Antigravity', sessionId });
  assert.equal(lookupCount, 1);

  // 异步解析完成后自动补全并广播
  releaseLookup();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(registry.snapshot().agents[0].sessionTitle, '异步解析标题');
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1].agents[0].sessionTitle, '异步解析标题');

  // TTL 内再次心跳命中缓存，不再查询
  registry.upsert({ agentId, agentType: 'antigravity', name: 'Antigravity', sessionId });
  assert.equal(lookupCount, 1);

  // 3) 失败静默降级且不影响登记与直接传入的 sessionTitle 清洗
  const errSession = 'orca_session_id:bbbb1111-2222-4333-8444-555555555555';
  const errAgentId = expectedOrcaAgentId(errSession);
  const failingRegistry = createAgentRegistry(() => {}, {
    resolveSessionTitle: async () => { throw new Error('orca unavailable'); },
  });
  t.after(() => failingRegistry.close());
  const errAgent = failingRegistry.upsert({ agentId: errAgentId, name: 'Codex', sessionId: errSession });
  assert.equal(errAgent.sessionTitle, null);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(failingRegistry.snapshot().agents[0].sessionTitle, null);

  const directAgent = failingRegistry.upsert({
    agentId: 'custom-direct-1',
    name: 'Claude',
    sessionTitle: '  直接\u0001传入标题  ',
  });
  assert.equal(directAgent.sessionTitle, '直接 传入标题');
});

test('[业务] Issue #95: start({ hostAdapter }) 通过 /api/agents 异步同步 mock Orca 会话标题', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agent-title-e2e-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const proj = path.join(temp, 'proj');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  const realProj = await realpath(proj);
  const projectId = projectIdFor(realProj);
  const sess = 'orca_session_id:cccc1111-2222-4333-8444-555555555555';
  const agentId = expectedOrcaAgentId(sess);

  const hostAdapter = {
    name: 'orca',
    async inspectSession({ sessionId }) {
      assert.equal(sessionId, sess);
      return { ok: true, verified: true, title: '画板悬停显示标题' };
    },
    async send() { return { ok: true, requestId: 'req-1' }; },
  };

  const app = await start({ project: proj, port: 0, miyooHome: miyooHomeDir, hostAdapter });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await cleanupTemp(temp);
  });

  const postRes = await fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId, agentType: 'antigravity', name: 'Antigravity', sessionId: sess, projectId }),
  });
  assert.equal(postRes.status, 200);

  await new Promise(resolve => setTimeout(resolve, 30));
  const listRes = await fetch(`${app.origin}/${app.slug}/api/agents`);
  assert.equal(listRes.status, 200);
  const { agents } = await listRes.json();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].sessionTitle, '画板悬停显示标题');
});

test('[业务] Issue #100: listSessionTitles 批量刷新在线会话标题、节流与 SSE 按需广播', async t => {
  const s1 = 'orca_session_id:dddd1111-2222-4333-8444-555555555555';
  const s2 = 'orca_session_id:eeee1111-2222-4333-8444-555555555555';
  let currentTitle1 = '初始标题一';
  let currentTitle2 = '初始标题二';
  let listCalls = 0;

  const adapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      assert.deepEqual(args, ['agent', 'list', '--json']);
      listCalls += 1;
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              { orcaSessionId: 'dddd1111-2222-4333-8444-555555555555', title: currentTitle1 },
              { orcaSessionId: 'eeee1111-2222-4333-8444-555555555555', title: currentTitle2 },
            ],
          },
        }),
      };
    },
  });

  const snapshots = [];
  let hasClients = false;
  const registry = createAgentRegistry(state => snapshots.push(state), {
    hasActiveClients: () => hasClients,
    sessionTitleRefreshIntervalMs: 40,
    sessionTitleRefreshMinIntervalMs: 3_000,
    resolveSessionTitles: async opts => {
      const listed = await adapter.listSessionTitles(opts);
      return listed.ok ? listed.titles : null;
    },
  });
  t.after(() => registry.close());

  registry.upsert({ agentId: expectedOrcaAgentId(s1), name: 'Antigravity', sessionId: s1 });
  registry.upsert({ agentId: expectedOrcaAgentId(s2), name: 'Codex', sessionId: s2 });
  assert.equal(snapshots.length, 2);

  // 无 SSE 客户端时不触发后台刷新
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(listCalls, 0);

  // 有 SSE 客户端后后台刷新一次并广播标题
  hasClients = true;
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.ok(listCalls >= 1);
  assert.equal(registry.snapshot().agents.find(a => a.agentId === expectedOrcaAgentId(s1)).sessionTitle, '初始标题一');
  assert.equal(snapshots.length, 3);

  // 未变化时不重复广播
  const countBeforeUnchanged = snapshots.length;
  const resThrottled = await registry.refreshSessionTitles();
  assert.equal(resThrottled.throttled, true);
  assert.equal(snapshots.length, countBeforeUnchanged);

  // 强制刷新且标题变更时立刻广播新标题
  currentTitle1 = '改名后标题';
  const resForced = await registry.refreshSessionTitles({ force: true });
  assert.equal(resForced.changed, true);
  assert.equal(snapshots.length, countBeforeUnchanged + 1);
  assert.equal(registry.snapshot().agents.find(a => a.agentId === expectedOrcaAgentId(s1)).sessionTitle, '改名后标题');
});

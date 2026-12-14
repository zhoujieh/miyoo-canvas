import assert from 'node:assert/strict';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAgentRegistry } from '../agents.mjs';
import { agentAckChanges, agentGetChanges, agentReportChanges, mutateChangeSheetDrafts, notifyChanges } from '../changes.mjs';
import { recordRecentProject } from '../control.mjs';
import { projectIdFor } from '../project-location.mjs';
import { start } from '../server.mjs';

test('createAgentRegistry 登记、心跳续期、超时清理与主动注销', () => {
  const snapshots = [];
  const registry = createAgentRegistry(state => snapshots.push(state), { expectedProjectId: 'proj-a' });
  try {
    const a1 = registry.upsert({
      agentId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
      agentType: 'claude-code',
      name: 'claude-code',
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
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
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
      projectId: 'proj-a',
      ttlMs: 10_000,
    });
    assert.equal(snapshots.length, 1);

    // 记录活动画板
    registry.recordActivity(a1.agentId, { boardId: 'board-1', sceneId: 'scene-1' });
    assert.equal(registry.snapshot().agents[0].lastBoardId, 'board-1');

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

test('多项目同开时 /api/agents 严格按项目隔离，且不串项目', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-iso-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const projA = path.join(temp, 'proj-a');
  const projB = path.join(temp, 'proj-b');
  await cp(new URL('../../../examples/schema-v0/', import.meta.url), projA, { recursive: true });
  await cp(new URL('../../../examples/schema-v0/', import.meta.url), projB, { recursive: true });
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
    await rm(temp, { recursive: true, force: true });
  });

  const regA = await fetch(`${app.origin}/proj-a/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'agent-a', name: 'Claude', projectId: idA }),
  });
  assert.equal(regA.status, 200);

  // 试图用 projectId B 登记到 project A 应被拒绝
  const cross = await fetch(`${app.origin}/proj-a/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'agent-b', name: 'Gemini', projectId: idB }),
  });
  assert.equal(cross.status, 403);

  const listA = await (await fetch(`${app.origin}/proj-a/api/agents`)).json();
  const listB = await (await fetch(`${app.origin}/proj-b/api/agents`)).json();
  assert.deepEqual(listA.agents.map(a => a.agentId), ['agent-a']);
  assert.deepEqual(listB.agents, []);
});

test('无需手写 profile.json agentBindings，可直接按已连接 Agent 的 Orca 会话送达并回执', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-agents-dispatch-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  const profileDir = path.join(temp, 'profile');
  await cp(new URL('../../../examples/schema-v0/', import.meta.url), proj, { recursive: true });
  t.after(async () => {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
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

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createAgentRegistry } from '../src/domains/agents-host/agents.mjs';
import { createProjectAgentSessionsBridge } from '../src/domains/agents-host/agent-sessions-api.mjs';
import { expectedOrcaAgentId } from '../src/domains/agents-host/host-wakeup.mjs';
import { reconcileOrphanBuildingBoards } from '../src/domains/agents-host/orca-presence-observer.mjs';
import { BUILDING_LEASE_TTL_MS, createPresenceHub } from '../src/domains/collab/presence.mjs';

test('[业务] 批量骨架 building 租期提升至 180_000ms，会话异常退出自动收口僵尸占位板并保留可恢复标记', async t => {
  assert.equal(BUILDING_LEASE_TTL_MS, 180_000);

  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-v14-m4-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const descDir = path.join(temp, 'canvas');
  await mkdir(descDir, { recursive: true });
  const canvasFile = path.join(descDir, 'canvas.json');

  const sidCrashed = 'orca_session_id:aaaa2222-2222-4222-8222-222222222201';
  const sidAlive = 'orca_session_id:bbbb2222-2222-4222-8222-222222222202';
  const aidCrashed = expectedOrcaAgentId(sidCrashed);
  const aidAlive = expectedOrcaAgentId(sidAlive);

  await writeFile(canvasFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'checkout', title: '结算流程', nav: true }],
    scenes: [
      { id: 'cart_page', title: '购物车', parent: 'checkout', source: { kind: 'url', service: 'web', path: '/cart' }, 'x-agent-status': 'ready' },
      { id: 'confirm_page', title: '确认订单', parent: 'checkout', source: { kind: 'placeholder' }, 'x-agent-status': 'building', 'x-agent-owner': aidCrashed },
      { id: 'pay_result', title: '支付结果', parent: 'checkout', source: { kind: 'placeholder' }, 'x-agent-status': 'building', 'x-agent-owner': aidCrashed },
      { id: 'alive_wip', title: '其他会话施工中', parent: 'checkout', source: { kind: 'placeholder' }, 'x-agent-status': 'building', 'x-agent-owner': aidAlive },
    ],
  }, null, 2));

  const hub = createPresenceHub();
  const registry = createAgentRegistry();
  t.after(() => { hub.close(); registry.close(); });

  registry.register({ agentId: aidCrashed, name: 'CrashedAgent', sessionId: sidCrashed });
  registry.register({ agentId: aidAlive, name: 'AliveAgent', sessionId: sidAlive });
  hub.upsert({ agentId: aidCrashed, name: 'CrashedAgent', boardId: 'confirm_page', action: 'generating', buildingLease: true, ttlMs: BUILDING_LEASE_TTL_MS });
  hub.upsert({ agentId: aidAlive, name: 'AliveAgent', boardId: 'alive_wip', action: 'generating', buildingLease: true, ttlMs: BUILDING_LEASE_TTL_MS });

  const recorded = [];
  const layoutGuard = { recordKnownPatch: (name, etag) => recorded.push({ name, etag }) };

  const hostAdapter = {
    listSessions: async () => ({
      ok: true,
      agents: [
        { id: sidCrashed, state: 'error', title: '异常退出会话', agent: 'claude' },
        { id: sidAlive, state: 'working', title: '正常施工会话', agent: 'codex' },
      ],
    }),
    listProjectSessions: async () => ({ ok: true, sessions: [] }),
  };

  const bridge = createProjectAgentSessionsBridge({
    projectDir: temp,
    descDir,
    profileDir: null,
    projectId: 'proj-m4',
    agentRegistry: registry,
    hostAdapter,
    presenceHub: hub,
    layoutGuard,
    orphanReconcileDelayMs: 0,
  });
  t.after(() => bridge.close());

  await bridge.refreshFromOrca({ force: true });
  // 等待立即触发的异步 reconcile 完成
  await new Promise(r => setTimeout(r, 40));

  // 异常退出会话光标被清空，正常会话光标保留
  assert.equal(hub.get(aidCrashed), null);
  assert.equal(hub.get(aidAlive)?.action, 'generating');

  const after = JSON.parse(await readFile(canvasFile, 'utf8'));
  const byId = new Map(after.scenes.map(s => [s.id, s]));

  // 已完成的真页面不动
  assert.equal(byId.get('cart_page')['x-agent-status'], 'ready');
  // 异常退出会话残留的 2 块 building 骨架板转为 interrupted + 可恢复标记（不留永久转圈僵尸板）
  for (const id of ['confirm_page', 'pay_result']) {
    assert.equal(byId.get(id)['x-agent-status'], 'interrupted');
    assert.equal(byId.get(id)['x-agent-interrupted']?.resumable, true);
    assert.equal(byId.get(id)['x-agent-interrupted']?.reason, 'session_ended');
    assert.equal(byId.get(id)['x-agent-interrupted']?.agentId, aidCrashed);
  }
  // 仍在施工的另一会话画板保持 building 不误伤
  assert.equal(byId.get('alive_wip')['x-agent-status'], 'building');
  assert.ok(recorded.length >= 1, '变更应同步 layoutGuard 防止误报外部直改');

  // 无 owner 占位板在最后活跃会话退出后同样不留僵尸
  await writeFile(canvasFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    scenes: [
      { id: 'unowned_skel', title: '无主骨架', source: { kind: 'placeholder' }, 'x-agent-status': 'building' },
    ],
  }, null, 2));
  hub.removeIfPresent(aidAlive);
  const directRes = await reconcileOrphanBuildingBoards({
    descDir,
    presenceHub: hub,
    layoutGuard,
    endedAgentIds: [aidAlive],
  });
  assert.deepEqual(directRes.interruptedBoardIds, ['unowned_skel']);
  const finalDoc = JSON.parse(await readFile(canvasFile, 'utf8'));
  assert.equal(finalDoc.scenes[0]['x-agent-status'], 'interrupted');
  assert.equal(finalDoc.scenes[0]['x-agent-interrupted']?.resumable, true);
});

import assert from 'node:assert/strict';
import { cp, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAgentRegistry, expectedOrcaAgentId } from '../src/domains/agents-host/agents.mjs';
import { createAgentSessionsPresenceSync } from '../src/domains/agents-host/agent-sessions-sync.mjs';
import { buildGenericCoordinatorRules } from '../src/domains/agents-host/bot-lifecycle.mjs';
import { collectBotSessionContext, collectPreferredBotSessionIds } from '../src/domains/agents-host/bot-session-leases.mjs';
import {
  agentAckChanges,
  agentGetChanges,
  agentReportChanges,
  BATCH_STATUS,
  CHANGE_STATUS,
  loadChangeSheet,
} from '../src/domains/changes/changes.mjs';
import { buildBotAgentId, createOrcaBotOps, selectBotProjectChat } from '../src/domains/agents-host/host-bots.mjs';
import { ORCA_ADAPTER_CAPABILITIES } from '../src/domains/agents-host/host-wakeup-adapter.mjs';
import { readDeliveryReceipt, saveDeliveryReceipt } from '../src/domains/agents-host/host-wakeup-receipts.mjs';
import { syncInferredOrcaPresence } from '../src/domains/agents-host/orca-presence-observer.mjs';
import { createPresenceHub, handlePresence } from '../src/domains/collab/presence.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { formatWakeupBatchMessage } from '../src/domains/agents-host/wakeup-message.mjs';
import { handleChangeTool } from '../../mcp/src/tools/changes.mjs';

const BOT_UUID = '36ca9738-aaaa-4bbb-8ccc-111122223333';
const BOT_AGENT_ID = buildBotAgentId('orca', BOT_UUID);
const HOME_SID = 'orca_session_id:11111111-aaaa-4bbb-8ccc-000000000001';
const WORKER_SID = 'orca_session_id:22222222-aaaa-4bbb-8ccc-000000000002';
const OTHER_WORKER_SID = 'orca_session_id:33333333-aaaa-4bbb-8ccc-000000000003';
const OUTSIDE_SID = 'orca_session_id:44444444-aaaa-4bbb-8ccc-000000000004';
const NON_BOT_SID = 'orca_session_id:55555555-aaaa-4bbb-8ccc-000000000005';
const WORKER_AGENT_ID = expectedOrcaAgentId(WORKER_SID);
const NON_BOT_AGENT_ID = expectedOrcaAgentId(NON_BOT_SID);

async function setupProject(t, prefix = 'miyoo-303-') {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const projectDir = path.join(temp, 'shop277');
  const profileDir = path.join(temp, 'profile');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), projectDir, { recursive: true });
  const realProj = await realpath(projectDir);
  const projectId = projectIdFor(realProj);
  t.after(async () => {
    await rm(temp, { recursive: true, force: true });
  });
  return { temp, projectDir: realProj, profileDir, projectId };
}

async function seedChangesDoc({ projectDir, profileDir, projectId, batch, items, receipt = null }) {
  const now = '2026-12-29T04:00:00.000Z';
  const doc = {
    schema: 'miyoo/0',
    projectId,
    items,
    batches: [batch],
    updatedAt: now,
  };
  await writeFile(path.join(projectDir, 'canvas', 'changes.json'), JSON.stringify(doc, null, 2));
  if (receipt) {
    await saveDeliveryReceipt({ projectDir, profileDir, projectId, receipt });
  }
}

function makeBotBatch({
  projectId = 'demo-app',
  batchId = 'batch-303-01',
  agentId = BOT_AGENT_ID,
  agentLabel = 'WEGO',
  status = BATCH_STATUS.NOTIFIED,
  executorSessionId = null,
  itemId = 'chg-1',
  revision = 1,
} = {}) {
  const now = '2026-12-29T04:00:00.000Z';
  const payloadHash = 'a'.repeat(64);
  const frozenItem = {
    id: itemId,
    projectId,
    kind: 'comment',
    sceneId: 'scene-home',
    sceneTitle: '首页',
    revision,
    text: '调整按钮间距',
  };
  return {
    item: {
      ...frozenItem,
      status: status === BATCH_STATUS.ACKED ? CHANGE_STATUS.ACKED : (status === BATCH_STATUS.DONE ? CHANGE_STATUS.DONE : CHANGE_STATUS.NOTIFIED),
      activeBatchId: status === BATCH_STATUS.DONE ? null : batchId,
      pendingDeliveredRevision: status === BATCH_STATUS.DONE ? null : revision,
      deliveredRevision: status === BATCH_STATUS.DONE ? revision : 0,
      createdAt: now,
      updatedAt: now,
    },
    batch: {
      batchId,
      projectId,
      turnId: `turn_${batchId}`,
      agentId,
      agentLabel,
      status,
      deliveryState: status,
      hasHostReceipt: true,
      payloadHash,
      frozenAt: now,
      updatedAt: now,
      frozenItems: [frozenItem],
      ...(executorSessionId ? { executorSessionId } : {}),
    },
    receipt: {
      batchId,
      projectId,
      host: 'orca',
      kind: agentId.startsWith('bot:') ? 'bot' : 'session',
      botId: agentId.startsWith('bot:') ? BOT_UUID : null,
      agentId,
      sessionId: agentId.startsWith('bot:') ? HOME_SID : NON_BOT_SID,
      targetAddress: agentId.startsWith('bot:') ? 'bot:WEGO' : NON_BOT_SID,
      state: status,
      requestId: `req-${batchId}`,
      payloadHash,
      createdAt: now,
      updatedAt: now,
      ...(executorSessionId ? { executorSessionId } : {}),
    },
  };
}

test('[支柱一] 唤醒消息显式附带【批次号：batch-...】且总管守则包含受托派工提示', () => {
  const mcpMsg = formatWakeupBatchMessage({
    projectName: 'shop277',
    batchId: 'batch-abc123',
    frozenItems: [{ kind: 'comment', sceneTitle: '首页', text: '优化卡片间距' }],
    isBotTarget: true,
    bot: { id: BOT_UUID, name: 'WEGO' },
    connectionMode: 'mcp',
  });
  assert.equal(mcpMsg.includes('【批次号：batch-abc123】'), true);
  assert.equal(mcpMsg.includes('miyoo_ack_changes({ batchId })'), true);
  assert.equal(mcpMsg.includes('batchId 传给 Worker'), true);

  const directMsg = formatWakeupBatchMessage({
    projectName: 'shop277',
    batchId: 'batch-abc123',
    frozenItems: [{ kind: 'comment', sceneTitle: '首页', text: '优化卡片间距' }],
    connectionMode: 'orca-direct',
  });
  assert.equal(directMsg.includes('【批次号：batch-abc123】'), false);

  const rules = buildGenericCoordinatorRules();
  assert.equal(rules.includes('miyoo_ack_changes({ batchId })'), true);
  assert.equal(rules.includes('miyoo_report_changes({ batchId, results })'), true);

  const botOps = createOrcaBotOps({ cli: { runExec: async () => ({ stdout: '{}' }), listCache: { get: async (_k, fn) => fn() } } });
  const hint = botOps.buildCoordinatorHint({ bot: { name: 'WEGO' }, projectName: 'shop277' });
  assert.equal(hint.includes('batchId'), true);
});

test('[支柱一] 同项目受信任 Worker 凭 batchId 完成 get/ack/report 并原子落盘 executorSessionId（保持 bot: 主体）', async t => {
  const { projectDir, profileDir, projectId } = await setupProject(t);
  const { item, batch, receipt } = makeBotBatch({ projectId, batchId: 'batch-deleg-1', status: BATCH_STATUS.NOTIFIED });
  await seedChangesDoc({ projectDir, profileDir, projectId, batch, items: [item], receipt });

  const hostAdapter = {
    name: 'orca',
    async listProjectSessions({ projectDir: dir }) {
      assert.equal(dir, projectDir);
      return { ok: true, sessions: [{ sessionId: WORKER_SID, state: 'working' }] };
    },
  };
  const workerCaller = { agentId: WORKER_AGENT_ID, sessionId: WORKER_SID };

  // 1) Worker 凭 batchId 读取 Bot 批次
  const got = await agentGetChanges({
    projectDir,
    profileDir,
    trustedCaller: workerCaller,
    batchId: 'batch-deleg-1',
    hostAdapter,
  });
  assert.equal(got.agentId, BOT_AGENT_ID);
  assert.equal(got.batch.batchId, 'batch-deleg-1');

  // 2) Worker 接单认领：原子落盘 executorSessionId，同时保持 batch.agentId = bot:...
  const acked = await agentAckChanges({
    projectDir,
    profileDir,
    trustedCaller: workerCaller,
    batchId: 'batch-deleg-1',
    hostAdapter,
  });
  assert.equal(acked.ok, true);
  assert.equal(acked.agentId, BOT_AGENT_ID);
  assert.equal(acked.ackedCount, 1);

  const afterAck = await loadChangeSheet({ projectDir, profileDir });
  const ackedBatch = afterAck.data.batches.find(b => b.batchId === 'batch-deleg-1');
  assert.equal(ackedBatch.agentId, BOT_AGENT_ID);
  assert.equal(ackedBatch.executorSessionId, WORKER_SID);

  const savedReceipt = await readDeliveryReceipt({ projectDir, profileDir, batchId: 'batch-deleg-1' });
  assert.equal(savedReceipt.executorSessionId, WORKER_SID);
  assert.equal(savedReceipt.sessionId, HOME_SID);

  // 3) Worker 直接回报待验收
  const reported = await agentReportChanges({
    projectDir,
    profileDir,
    trustedCaller: workerCaller,
    batchId: 'batch-deleg-1',
    results: [{ id: 'chg-1', revision: 1, summary: '已调整按钮间距' }],
    hostAdapter,
  });
  assert.equal(reported.ok, true);
  assert.equal(reported.agentId, BOT_AGENT_ID);
  assert.deepEqual(reported.applied, ['chg-1']);

  const afterReport = await loadChangeSheet({ projectDir, profileDir });
  const doneBatch = afterReport.data.batches.find(b => b.batchId === 'batch-deleg-1');
  assert.equal(doneBatch.status, BATCH_STATUS.DONE);
  assert.equal(doneBatch.agentId, BOT_AGENT_ID);
  assert.equal(doneBatch.executorSessionId, WORKER_SID);

  // 4) done 批次仍允许原执行者读取，拒绝其他 Worker
  const reReadByOwner = await agentGetChanges({
    projectDir,
    profileDir,
    trustedCaller: workerCaller,
    batchId: 'batch-deleg-1',
    hostAdapter,
  });
  assert.equal(reReadByOwner.batch.batchId, 'batch-deleg-1');

  const otherAdapter = {
    name: 'orca',
    async listProjectSessions() {
      return { ok: true, sessions: [{ sessionId: WORKER_SID }, { sessionId: OTHER_WORKER_SID }] };
    },
  };
  await assert.rejects(
    () => agentGetChanges({
      projectDir,
      profileDir,
      trustedCaller: { sessionId: OTHER_WORKER_SID },
      batchId: 'batch-deleg-1',
      hostAdapter: otherAdapter,
    }),
    err => err?.status === 403,
  );
});

test('[支柱一] 总管已先 ack 但未锁定 executorSessionId 时，受托 Worker 可补写租约并直接 report', async t => {
  const { projectDir, profileDir, projectId } = await setupProject(t);
  const { item, batch, receipt } = makeBotBatch({ projectId, batchId: 'batch-pre-acked', status: BATCH_STATUS.ACKED });
  await seedChangesDoc({ projectDir, profileDir, projectId, batch, items: [item], receipt });

  const hostAdapter = {
    name: 'orca',
    async listProjectSessions() {
      return { ok: true, sessions: [{ sessionId: WORKER_SID }] };
    },
  };
  const acked = await agentAckChanges({
    projectDir,
    profileDir,
    trustedCaller: { sessionId: WORKER_SID },
    batchId: 'batch-pre-acked',
    hostAdapter,
  });
  assert.equal(acked.ok, true);
  assert.equal(acked.idempotent, false);

  const afterAck = await loadChangeSheet({ projectDir, profileDir });
  assert.equal(afterAck.data.batches[0].executorSessionId, WORKER_SID);
  assert.equal(afterAck.data.batches[0].agentId, BOT_AGENT_ID);
});

test('[支柱一] 安全拒绝矩阵：跨项目、伪造自报、无 batchId、已锁定、listProjectSessions 失败、非 Bot 批次一律拒绝', async t => {
  const { projectDir, profileDir, projectId } = await setupProject(t);
  const { item, batch, receipt } = makeBotBatch({ projectId, batchId: 'batch-sec-1', status: BATCH_STATUS.NOTIFIED });
  await seedChangesDoc({ projectDir, profileDir, projectId, batch, items: [item], receipt });

  const validAdapter = {
    name: 'orca',
    async listProjectSessions() {
      return { ok: true, sessions: [{ sessionId: WORKER_SID }, { sessionId: OTHER_WORKER_SID }] };
    },
  };

  // 1) 未显式传 batchId
  await assert.rejects(
    () => agentGetChanges({ projectDir, profileDir, trustedCaller: { sessionId: WORKER_SID }, hostAdapter: validAdapter }),
    err => err?.status === 403,
  );

  // 2) 无 trustedCaller.sessionId（仅自报 agentId）
  await assert.rejects(
    () => agentGetChanges({ projectDir, profileDir, agentId: BOT_AGENT_ID, trustedCaller: null, batchId: 'batch-sec-1', hostAdapter: validAdapter }),
    err => err?.status === 403,
  );

  // 3) 跨项目会话（不在 listProjectSessions 返回列表内）
  await assert.rejects(
    () => agentAckChanges({ projectDir, profileDir, trustedCaller: { sessionId: OUTSIDE_SID }, batchId: 'batch-sec-1', hostAdapter: validAdapter }),
    err => err?.status === 403,
  );

  // 4) listProjectSessions 异常 / ok:false → fail-closed 拒绝
  const failingAdapter = {
    name: 'orca',
    async listProjectSessions() {
      throw new Error('orca cli unavailable');
    },
  };
  await assert.rejects(
    () => agentAckChanges({ projectDir, profileDir, trustedCaller: { sessionId: WORKER_SID }, batchId: 'batch-sec-1', hostAdapter: failingAdapter }),
    err => err?.status === 403,
  );

  // 5) 伪造入参 agentId
  await assert.rejects(
    () => agentAckChanges({
      projectDir,
      profileDir,
      agentId: BOT_AGENT_ID,
      trustedCaller: { agentId: WORKER_AGENT_ID, sessionId: WORKER_SID },
      batchId: 'batch-sec-1',
      hostAdapter: validAdapter,
    }),
    err => err?.status === 403,
  );

  // 6) 已被其他 Worker 锁定的批次
  const locked = makeBotBatch({ projectId, batchId: 'batch-locked', status: BATCH_STATUS.ACKED, executorSessionId: WORKER_SID });
  await seedChangesDoc({ projectDir, profileDir, projectId, batch: locked.batch, items: [locked.item], receipt: locked.receipt });
  await assert.rejects(
    () => agentAckChanges({ projectDir, profileDir, trustedCaller: { sessionId: OTHER_WORKER_SID }, batchId: 'batch-locked', hostAdapter: validAdapter }),
    err => err?.status === 403,
  );

  // 7) 非 Bot 批次严禁受托认领
  const nonBot = makeBotBatch({ projectId, batchId: 'batch-nonbot', agentId: NON_BOT_AGENT_ID, agentLabel: 'Claude', status: BATCH_STATUS.NOTIFIED });
  await seedChangesDoc({ projectDir, profileDir, projectId, batch: nonBot.batch, items: [nonBot.item], receipt: nonBot.receipt });
  await assert.rejects(
    () => agentAckChanges({ projectDir, profileDir, trustedCaller: { sessionId: WORKER_SID }, batchId: 'batch-nonbot', hostAdapter: validAdapter }),
    err => err?.status === 403,
  );
});

test('[支柱二] 受托 Worker 调 MCP 工具时将光标折叠到 bot: 主体，且 HTTP /api/presence 仅放行已锁租约的受托者', async t => {
  const { projectDir, profileDir, projectId } = await setupProject(t);
  const { item, batch, receipt } = makeBotBatch({
    projectId,
    batchId: 'batch-presence-fold',
    status: BATCH_STATUS.ACKED,
    executorSessionId: WORKER_SID,
  });
  await seedChangesDoc({ projectDir, profileDir, projectId, batch, items: [item], receipt });

  // 1) MCP tools/changes.mjs syncPresence 折叠到 Bot 主体而非 Worker registeredAgentId
  const reportedPayloads = [];
  const fakeCtx = {
    project: projectDir,
    profile: profileDir,
    miyooHomeDir: path.dirname(profileDir),
    registeredAgentId: WORKER_AGENT_ID,
    trustedCaller: { agentId: BOT_AGENT_ID, sessionId: HOME_SID },
    waitForPendingWrite: async () => {},
    runSerializedWrite: async fn => fn(),
    enqueuePresence: async fn => fn(),
    getClientDisplayName: () => 'Claude Code',
    getClientType: () => 'claude-code',
    report: async (payload, remove) => {
      reportedPayloads.push({ payload, remove });
      return { ok: true };
    },
  };
  await handleChangeTool('miyoo_ack_changes', { batchId: 'batch-presence-fold' }, fakeCtx);
  assert.equal(reportedPayloads.length, 1);
  assert.equal(reportedPayloads[0].payload.agentId, BOT_AGENT_ID);
  assert.equal(reportedPayloads[0].payload.name, 'WEGO');
  assert.equal(reportedPayloads[0].payload.batchId, 'batch-presence-fold');
  assert.equal(reportedPayloads[0].payload.delegatedBotPresence, true);

  // 2) HTTP /api/presence 路由级鉴权：受托 Worker 可写 bot: 主体，非受托 Worker 返回 403
  const hostAdapter = {
    name: 'orca',
    async listBots() {
      return { ok: true, bots: [{ id: BOT_UUID, host: 'orca', name: 'WEGO', status: 'available', targetAddress: 'bot:WEGO' }] };
    },
    async listSessions() { return { ok: true, agents: [] }; },
    async listProjectSessions() { return { ok: true, sessions: [] }; },
  };
  const app = await start({ project: projectDir, port: 0, miyooHome: path.join(path.dirname(profileDir), 'home'), hostAdapter });
  t.after(() => app.close());

  const register = async (agentId, sessionId, name) => {
    const r = await fetch(`${app.origin}/${app.slug}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Miyoo-Control-Token': app.controlToken },
      body: JSON.stringify({ agentId, sessionId, name, projectId }),
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  const workerReg = await register(WORKER_AGENT_ID, WORKER_SID, 'Worker A');
  const otherReg = await register(expectedOrcaAgentId(OTHER_WORKER_SID), OTHER_WORKER_SID, 'Worker B');

  const postPresence = (token, body) => fetch(`${app.origin}/${app.slug}/api/presence`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Miyoo-Agent-Token': token },
    body: JSON.stringify(body),
  });

  // 已受托 Worker A 投射到 bot: 主体 → 200 且 agentId 保持为 WEGO
  const okRes = await postPresence(workerReg.leaseToken, {
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    batchId: 'batch-presence-fold',
    boardId: 'scene-home',
    action: 'editing',
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.agent.agentId, BOT_AGENT_ID);
  assert.equal(okJson.agent.name, 'WEGO');

  // 非受托 Worker B 试图冒写 bot: 主体 → 403
  const denyRes = await postPresence(otherReg.leaseToken, {
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    batchId: 'batch-presence-fold',
    boardId: 'scene-home',
    action: 'editing',
  });
  assert.equal(denyRes.status, 403);

  // 未传 batchId 尝试写 bot: 主体 → 403
  const noBatchRes = await postPresence(workerReg.leaseToken, {
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    boardId: 'scene-home',
    action: 'editing',
  });
  assert.equal(noBatchRes.status, 403);
});

test('[支柱二] 跳过受托 Worker 分身光标 + 总管 done 但 Worker working 时保持活跃 + 全部终态后防抖收尾', async () => {
  const hub = createPresenceHub();
  const registry = createAgentRegistry();

  // 先预设一个遗留的推导分身光标
  hub.upsert({
    agentId: WORKER_AGENT_ID,
    name: 'Worker',
    boardId: 'scene-home',
    action: 'editing',
    source: 'orca-inferred',
    ttlMs: 12_000,
  });
  // 设置总管主体光标
  hub.upsert({
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    boardId: 'scene-home',
    batchId: 'batch-tree-1',
    action: 'editing',
    ttlMs: 60_000,
  });

  const botCtx = await collectBotSessionContext({
    agentRegistry: registry,
    cachedDoc: { sessions: { [HOME_SID]: { agentId: BOT_AGENT_ID, sessionId: HOME_SID } } },
    batches: [{ batchId: 'batch-tree-1', agentId: BOT_AGENT_ID, executorSessionId: WORKER_SID }],
  });
  assert.equal(botCtx.botSessionIds.has(WORKER_SID), true);
  assert.equal(botCtx.botAgentBySessionId.get(WORKER_SID), BOT_AGENT_ID);

  // syncInferredOrcaPresence 跳过受托 Worker 并清掉遗留分身
  const inferred = syncInferredOrcaPresence({
    projectSessions: [{ sessionId: WORKER_SID, state: 'working', title: '首页优化' }],
    presenceHub: hub,
    agentRegistry: registry,
    canvas: { groups: [{ id: 'scene-home', title: '首页' }], scenes: [{ id: 'b1', title: '首页' }] },
    botSessionIds: botCtx.botSessionIds,
    botAgentBySessionId: botCtx.botAgentBySessionId,
  });
  assert.equal(inferred.updated, 0);
  assert.equal(hub.get(WORKER_AGENT_ID), null);
  assert.equal(hub.get(BOT_AGENT_ID).action, 'editing');

  // 联合收尾状态机验证
  const sync = createAgentSessionsPresenceSync({
    effectiveDescDir: null,
    agentRegistry: registry,
    hostAdapter: null,
    directManager: null,
    presenceHub: hub,
    layoutGuard: null,
    hasActiveClients: () => true,
    syncIntervalMs: 3000,
    orphanReconcileDelayMs: 3000,
    batchStartGraceMs: 1000,
    botHandoffConfirmCycles: 2,
    getCachedDoc: () => ({ sessions: { [HOME_SID]: { agentId: BOT_AGENT_ID, sessionId: HOME_SID } } }),
    getOrcaMeta: () => new Map(),
    getLastOrcaSyncAt: () => 0,
    refreshFromOrca: async () => ({ ok: true }),
    snapshot: () => ({ agents: [] }),
  });

  const t0 = 1_000_000;
  // 第 1 拍：总管 done，受托 Worker working → 保持 editing 不收尾
  const metaWorking = new Map([
    [HOME_SID, { state: 'done', title: 'WEGO' }],
    [WORKER_SID, { state: 'working', title: 'Worker' }],
  ]);
  assert.equal(sync.settleFinishedOrcaPresence(new Map(), metaWorking, { botSessionIdsByAgentId: botCtx.botSessionIdsByAgentId, now: t0 }), 0);
  assert.equal(hub.get(BOT_AGENT_ID).action, 'editing');

  // 第 2 拍：两者均 done，第 1 个防抖周期 → 仍保持 editing
  const metaBothDone = new Map([
    [HOME_SID, { state: 'done', title: 'WEGO' }],
    [WORKER_SID, { state: 'done', title: 'Worker' }],
  ]);
  assert.equal(sync.settleFinishedOrcaPresence(metaWorking, metaBothDone, { botSessionIdsByAgentId: botCtx.botSessionIdsByAgentId, now: t0 + 3000 }), 0);
  assert.equal(hub.get(BOT_AGENT_ID).action, 'editing');

  // 第 3 拍：连续第 2 个防抖周期确认终态 → 精准收尾为 done
  assert.equal(sync.settleFinishedOrcaPresence(metaBothDone, metaBothDone, { botSessionIdsByAgentId: botCtx.botSessionIdsByAgentId, now: t0 + 6000 }), 1);
  assert.equal(hub.get(BOT_AGENT_ID).action, 'done');
  sync.close();
  hub.close();
});

test('[支柱三] selectBotProjectChat 4 级优先级 + 跨项目缓存隔离 + collectPreferredBotSessionIds', async () => {
  const realChats = [
    { id: 'home-owner-id', title: 'WEGO', home: true, homeOf: 'owner', closed: false, lastActivityAt: '2026-12-29T04:00:00Z' },
    { id: 'b79f11b3-shop', title: 'shop277（美学朋友圈优化）', home: false, closed: false, lastActivityAt: '2026-12-29T03:00:00Z' },
    { id: 'c88f11b3-older', title: '其他项目会话', home: false, closed: false, lastActivityAt: '2026-12-29T01:00:00Z' },
    { id: 'd99f11b3-newer', title: '最新显式项目会话', home: false, closed: false, lastActivityAt: '2026-12-29T03:30:00Z' },
    { id: 'closed-shop', title: 'shop277 旧会话', home: false, closed: true, lastActivityAt: '2026-12-29T03:50:00Z' },
  ];

  // 1) preferredSessionIds 命中非关闭且非 Home（多条取 lastActivityAt 最新）；Home Chat 不会抢走标题匹配
  const p1 = selectBotProjectChat(realChats, {
    projectDir: '/repo/shop277',
    preferredSessionIds: ['orca_session_id:c88f11b3-older', 'orca_session_id:d99f11b3-newer', 'orca_session_id:closed-shop'],
  });
  assert.equal(p1.matchReason, 'preferred_session');
  assert.equal(p1.chat.id, 'd99f11b3-newer');

  // Home Chat 即使在 preferredSessionIds 中也不阻挡第 3 级标题匹配
  const pHomeIgnored = selectBotProjectChat(realChats, {
    projectDir: '/repo/shop277',
    preferredSessionIds: ['orca_session_id:home-owner-id'],
  });
  assert.equal(pHomeIgnored.matchReason, 'unique_title');
  assert.equal(pHomeIgnored.chat.id, 'b79f11b3-shop');

  // 2) worktreeId / path 结构化命中优先于标题匹配
  const chatsWithPath = [
    ...realChats,
    { id: 'wt-matched-id', title: '无关标题', worktreeId: 'repo::/repo/shop277', home: false, closed: false, lastActivityAt: '2026-12-29T02:00:00Z' },
  ];
  const p2 = selectBotProjectChat(chatsWithPath, { projectDir: '/repo/shop277' });
  assert.equal(p2.matchReason, 'worktree_path');
  assert.equal(p2.chat.id, 'wt-matched-id');

  // 3) 唯一标题匹配命中 shop277；歧义（≥ 2 条）与泛词（app / demo）安全回退 Home Chat
  const p3 = selectBotProjectChat(realChats, { projectDir: '/repo/shop277' });
  assert.equal(p3.matchReason, 'unique_title');
  assert.equal(p3.chat.id, 'b79f11b3-shop');

  const ambigChats = [
    ...realChats,
    { id: 'dup-shop', title: 'shop277 另一个会话', home: false, closed: false, lastActivityAt: '2026-12-29T03:20:00Z' },
  ];
  const pAmbig = selectBotProjectChat(ambigChats, { projectDir: '/repo/shop277' });
  assert.equal(pAmbig.matchReason, 'home_fallback');
  assert.equal(pAmbig.chat.id, 'home-owner-id');

  const pGeneric = selectBotProjectChat([
    { id: 'home-id', title: 'WEGO', home: true, homeOf: 'owner', closed: false },
    { id: 'app-id', title: 'app 优化任务', home: false, closed: false },
  ], { projectDir: '/repo/app', projectName: 'demo' });
  assert.equal(pGeneric.matchReason, 'home_fallback');
  assert.equal(pGeneric.chat.id, 'home-id');

  // 4) resolveBotProjectChatSession 跨项目缓存隔离
  let chatListCalls = 0;
  const botOps = createOrcaBotOps({
    cli: {
      listCache: { get: async (_k, fn) => fn() },
      runExec: async args => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          chatListCalls += 1;
          return { stdout: JSON.stringify({ ok: true, result: { chats: realChats } }) };
        }
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: 'req-1' } }) };
      },
    },
  });
  const shopRes1 = await botOps.resolveBotProjectChatSession({ botId: 'WEGO', projectDir: '/repo/shop277' });
  const otherRes1 = await botOps.resolveBotProjectChatSession({ botId: 'WEGO', projectDir: '/repo/other-proj' });
  const shopRes2 = await botOps.resolveBotProjectChatSession({ botId: 'WEGO', projectDir: '/repo/shop277' });
  assert.equal(shopRes1.sessionId, 'orca_session_id:b79f11b3-shop');
  assert.equal(otherRes1.sessionId, 'orca_session_id:home-owner-id');
  assert.equal(shopRes2.sessionId, 'orca_session_id:b79f11b3-shop');
  assert.equal(chatListCalls, 2); // shop277 命中缓存，other-proj 独立缓存

  assert.notEqual(
    ORCA_ADAPTER_CAPABILITIES.getTargetCacheKey({ kind: 'bot', targetAddress: 'bot:WEGO', environment: 'local', projectDir: '/repo/shop277' }),
    ORCA_ADAPTER_CAPABILITIES.getTargetCacheKey({ kind: 'bot', targetAddress: 'bot:WEGO', environment: 'local', projectDir: '/repo/other-proj' }),
  );

  // 5) collectPreferredBotSessionIds 按最新时间倒序汇总且过滤 failed_not_sent
  const preferred = collectPreferredBotSessionIds({
    botAgentId: BOT_AGENT_ID,
    agentSessions: {
      sessions: {
        s1: { agentId: BOT_AGENT_ID, sessionId: 'orca_session_id:aaaaaaaa-0000-0000-0000-000000000001', updatedAt: '2026-12-29T01:00:00Z' },
        s2: { agentId: 'orca-other', sessionId: 'orca_session_id:aaaaaaaa-0000-0000-0000-000000000099', updatedAt: '2026-12-29T05:00:00Z' },
      },
    },
    deliveries: {
      d1: { kind: 'bot', agentId: BOT_AGENT_ID, sessionId: 'orca_session_id:bbbbbbbb-0000-0000-0000-000000000002', state: 'notified', updatedAt: '2026-12-29T03:00:00Z' },
      d2: { kind: 'bot', agentId: BOT_AGENT_ID, sessionId: 'orca_session_id:cccccccc-0000-0000-0000-000000000003', state: 'failed_not_sent', updatedAt: '2026-12-29T04:00:00Z' },
    },
  });
  assert.deepEqual(preferred, [
    'orca_session_id:bbbbbbbb-0000-0000-0000-000000000002',
    'orca_session_id:aaaaaaaa-0000-0000-0000-000000000001',
  ]);

  // 顺手确认 handlePresence 仍导出正常
  assert.equal(typeof handlePresence, 'function');
});

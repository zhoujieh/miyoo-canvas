import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPresenceHub } from '../src/domains/collab/presence.mjs';
import { readDeliveryReceipt } from '../src/domains/agents-host/host-wakeup.mjs';
import { readThreadTurn, saveThreadTurn } from '../src/domains/storage/thread-store.mjs';
import { start } from '../src/server.mjs';
import {
  agentAckChanges,
  forceDismissChangeItems,
  loadChangeSheet,
  markChangeItemsHandled,
  mutateChangeSheetDrafts,
  notifyChanges,
} from '../src/domains/changes/changes.mjs';
import {
  DEFAULT_ACKED_STALE_TIMEOUT_MS,
  applyExpiredAckedUnlock,
  applyMarkItemsHandled,
} from '../src/domains/changes/changes-recovery.mjs';
import { httpJson, setupIsolatedProject, trackApp } from './helpers/changes-harness.mjs';

test('[业务] force-dismiss：acked prompt 单步终止清除，同步清理批次/回执/presence/thread_turns 并释放排队下一批', async t => {
  const env = await setupIsolatedProject(t, { annotations: [] });
  let sendCount = 0;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { sendCount += 1; return { ok: true, accepted: true, requestId: `req-fd-${sendCount}` }; },
  };
  const presenceHub = createPresenceHub();
  t.after(() => presenceHub.close());
  const holder = trackApp(t, await start({
    project: env.projectDir,
    profile: env.profileDir,
    port: 0,
    hostAdapter,
    presenceHub,
  }));
  const app = holder.get();
  const baseUrl = app.origin + '/' + app.slug;
  const caller = { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };

  // 创建 2 条 prompt：p1 接单后卡在 acked，p2 排队在 notified
  const p1 = await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: { op: 'upsertPrompt', id: 'prompt:stuck-1', sceneId: 'home', text: '把首屏按钮改成主色' },
  });
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: p1.etag,
    body: { op: 'upsertPrompt', id: 'prompt:queued-2', sceneId: 'home', text: '微调副标题字号' },
  });

  const t1 = new Date().toISOString();
  const n1 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { serviceId: 'shop-web', itemIds: ['prompt:stuck-1'] },
    hostAdapter,
    presenceHub,
    now: t1,
  });
  assert.equal(n1.batch.status, 'notified');

  await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: n1.batchId,
    now: t1,
  });

  // 写入一条与该批次关联的 running thread_turn（模拟接单后卡住）
  const receiptBefore = await readDeliveryReceipt({ projectDir: env.projectDir, profileDir: env.profileDir, batchId: n1.batchId });
  const turnId = receiptBefore?.turnId || `turn_stuck_${n1.batchId.slice(-8)}`;
  await saveThreadTurn({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    turn: {
      turnId,
      batchId: n1.batchId,
      agentId: 'agent-shop',
      itemIds: ['prompt:stuck-1'],
      status: 'running',
      source: 'mcp',
    },
  });

  // 同 Agent 第二批排队（notified）
  const n2 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { serviceId: 'shop-web', itemIds: ['prompt:queued-2'] },
    hostAdapter,
    presenceHub,
    now: t1,
  });
  assert.equal(n2.batch.status, 'notified');

  // 模拟在场光效仍挂在卡住的 n1 批次上
  presenceHub.upsert({
    agentId: 'agent-shop',
    name: 'Shop Agent',
    sceneId: 'home',
    boardId: 'home',
    batchId: n1.batchId,
    itemId: 'prompt:stuck-1',
    action: 'editing',
    ttlMs: 600_000,
  });

  // 1) 确认普通 /api/changes/verify 仍以 409 ITEM_NOT_DONE 拒绝 acked 条目
  const sheetBefore = await httpJson(baseUrl, '/api/changes');
  assert.equal(sheetBefore.status, 200);
  const badVerify = await httpJson(baseUrl, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${sheetBefore.json.etag}"` },
    body: { itemIds: ['prompt:stuck-1'], allowPending: true },
  });
  assert.equal(badVerify.status, 409);
  assert.equal(badVerify.json.code, 'ITEM_NOT_DONE');

  // 2) 确认携带 x-miyoo-agent 头的 force-dismiss 被 403 硬拦
  const agentForbidden = await httpJson(baseUrl, '/api/changes/force-dismiss', {
    method: 'POST',
    headers: { 'If-Match': `"${sheetBefore.json.etag}"`, 'x-miyoo-agent': 'agent-shop' },
    body: { itemIds: ['prompt:stuck-1'] },
  });
  assert.equal(agentForbidden.status, 403);
  assert.equal(agentForbidden.json.code, 'AGENT_HEADER_FORBIDDEN');

  // 3) 确认缺少 If-Match 返回 428
  const missingEtag = await httpJson(baseUrl, '/api/changes/force-dismiss', {
    method: 'POST',
    body: { itemIds: ['prompt:stuck-1'] },
  });
  assert.equal(missingEtag.status, 428);
  assert.equal(missingEtag.json.code, 'ETAG_REQUIRED');

  // 4) 浏览器正常调用 /api/changes/force-dismiss
  const dismissed = await httpJson(baseUrl, '/api/changes/force-dismiss', {
    method: 'POST',
    headers: { 'If-Match': `"${sheetBefore.json.etag}"` },
    body: { itemIds: ['prompt:stuck-1'] },
  });
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.json.ok, true);
  assert.deepEqual(dismissed.json.dismissedIds, ['prompt:stuck-1']);
  assert.deepEqual(dismissed.json.supersededBatchIds, [n1.batchId]);

  const dismissedItem = dismissed.json.data.items.find(i => i.id === 'prompt:stuck-1');
  assert.equal(dismissedItem.status, 'verified');
  assert.equal(dismissedItem.verifiedBy, 'user_force_dismiss');
  assert.equal(dismissedItem.activeBatchId, null);
  assert.equal(dismissedItem.pendingDeliveredRevision, null);
  assert.equal(dismissedItem.hasUnverifiedFollowUp, false);

  const batch1 = dismissed.json.data.batches.find(b => b.batchId === n1.batchId);
  assert.equal(batch1.status, 'superseded');
  assert.equal(batch1.deliveryState, 'superseded');
  assert.equal(batch1.errorReason, 'dismissed_by_user');
  assert.ok(batch1.supersededAt);

  // 同 Agent 排队下一批应刷新 queueReleasedAt
  const batch2 = dismissed.json.data.batches.find(b => b.batchId === n2.batchId);
  assert.equal(batch2.status, 'notified');
  assert.ok(batch2.queueReleasedAt, '同 Agent 排队中的下一批应刷新 queueReleasedAt');

  // delivery receipt 同步变 superseded
  const receiptAfter = await readDeliveryReceipt({ projectDir: env.projectDir, profileDir: env.profileDir, batchId: n1.batchId });
  assert.equal(receiptAfter?.state, 'superseded');
  assert.equal(receiptAfter?.errorReason, 'dismissed_by_user');

  // SQLite thread_turns 从 running 收敛为 cancelled
  const turnAfter = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId });
  assert.equal(turnAfter?.status, 'cancelled');

  // 若把第二批也清除，presenceHub 中已无活跃批次应彻底清空
  const dismissed2 = await forceDismissChangeItems({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: dismissed.json.etag,
    body: { itemIds: ['prompt:queued-2'] },
    presenceHub,
  });
  assert.equal(dismissed2.ok, true);
  assert.equal(presenceHub.snapshot().agents.length, 0);
});

test('[业务] mark-handled：applyMarkItemsHandled 清空 activeBatchId 并同步结算 SQLite thread_turns', async t => {
  const env = await setupIsolatedProject(t, { annotations: [] });
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { return { ok: true, accepted: true, requestId: 'req-mh-1' }; },
  };
  const caller = { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };

  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: { op: 'upsertPrompt', id: 'prompt:mh-1', sceneId: 'home', text: '测试 mark-handled 清 activeBatchId' },
  });
  const n1 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { serviceId: 'shop-web', itemIds: ['prompt:mh-1'] },
    hostAdapter,
  });
  await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: n1.batchId,
  });

  // 纯函数校验 activeBatchId 清空
  const pureRes = applyMarkItemsHandled({
    items: [{ id: 'p1', status: 'acked', activeBatchId: 'b1', revision: 1 }],
    batches: [{ batchId: 'b1', status: 'acked', agentId: 'agent-shop', frozenItems: [{ id: 'p1' }] }],
  }, { itemIds: ['p1'], now: '2026-12-20T02:00:00.000Z' });
  assert.equal(pureRes.changed, true);
  assert.equal(pureRes.doc.items[0].status, 'done');
  assert.equal(pureRes.doc.items[0].activeBatchId, null);

  // 端到端校验 SQLite thread_turns 结算
  const receipt = await readDeliveryReceipt({ projectDir: env.projectDir, profileDir: env.profileDir, batchId: n1.batchId });
  const turnId = receipt?.turnId || 'turn_mh_1';
  await saveThreadTurn({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    turn: { turnId, batchId: n1.batchId, agentId: 'agent-shop', itemIds: ['prompt:mh-1'], status: 'running', source: 'mcp' },
  });

  const marked = await markChangeItemsHandled({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { itemIds: ['prompt:mh-1'] },
  });
  const itemAfter = marked.data.items.find(i => i.id === 'prompt:mh-1');
  assert.equal(itemAfter.status, 'done');
  assert.equal(itemAfter.activeBatchId, null);

  const turnAfter = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId });
  assert.equal(turnAfter?.status, 'done');
});

test('[业务] acked 僵尸批次失活超时自动解锁：有活跃 directManager 或未过期心跳时不误解锁，超时失活后自动解锁并释放排队与结算 turn', async t => {
  const tAcked = '2026-12-20T01:00:00.000Z';
  const tWithin = '2026-12-20T01:20:00.000Z';
  const tExpired = '2026-12-20T01:35:00.000Z';
  assert.equal(DEFAULT_ACKED_STALE_TIMEOUT_MS, 30 * 60 * 1000);

  const makeDoc = () => ({
    items: [
      { id: 'prompt:z1', status: 'acked', activeBatchId: 'batch-z1', pendingDeliveredRevision: 1, turnId: 'turn-z1' },
      { id: 'prompt:z2', status: 'notified', activeBatchId: 'batch-z2', pendingDeliveredRevision: 1 },
    ],
    batches: [
      {
        batchId: 'batch-z1',
        status: 'acked',
        deliveryState: 'acked',
        agentId: 'agent-shop',
        ackedAt: tAcked,
        updatedAt: tAcked,
        turnId: 'turn-z1',
        frozenItems: [{ id: 'prompt:z1', turnId: 'turn-z1' }],
      },
      {
        batchId: 'batch-z2',
        status: 'notified',
        deliveryState: 'notified',
        agentId: 'agent-shop',
        frozenAt: '2026-12-20T01:02:00.000Z',
        updatedAt: '2026-12-20T01:02:00.000Z',
        frozenItems: [{ id: 'prompt:z2' }],
      },
    ],
  });

  // 1) 未超阈值不解锁
  const rWithin = applyExpiredAckedUnlock(makeDoc(), { now: tWithin, directManager: { isActiveBatch: () => false } });
  assert.equal(rWithin.changed, false);

  // 2) directManager 仍在活跃等待时不误解锁
  const rDirectActive = applyExpiredAckedUnlock(makeDoc(), {
    now: tExpired,
    directManager: { isActiveBatch: (id) => id === 'batch-z1' },
  });
  assert.equal(rDirectActive.changed, false);

  // 3) presenceHub 存在未过期活跃心跳时不误解锁
  const activePresence = {
    snapshot: () => ({ agents: [{ agentId: 'agent-shop', expiresAt: Date.parse(tExpired) + 60_000 }] }),
  };
  const rPresenceActive = applyExpiredAckedUnlock(makeDoc(), {
    now: tExpired,
    directManager: { isActiveBatch: () => false },
    presenceHub: activePresence,
  });
  assert.equal(rPresenceActive.changed, false);

  // 4) 超阈值且无活跃 directManager、心跳已过期 -> 自动解锁并释放同 Agent 排队下一批
  const expiredPresence = {
    snapshot: () => ({ agents: [{ agentId: 'agent-shop', expiresAt: Date.parse(tExpired) - 1000 }] }),
  };
  const rUnlocked = applyExpiredAckedUnlock(makeDoc(), {
    now: tExpired,
    directManager: { isActiveBatch: () => false },
    presenceHub: expiredPresence,
  });
  assert.equal(rUnlocked.changed, true);
  assert.deepEqual(rUnlocked.unlockedBatchIds, ['batch-z1']);
  assert.deepEqual(rUnlocked.unlockedItemIds, ['prompt:z1']);

  const item1 = rUnlocked.doc.items.find(i => i.id === 'prompt:z1');
  assert.equal(item1.status, 'pending');
  assert.equal(item1.activeBatchId, null);
  assert.equal(item1.pendingDeliveredRevision, null);
  assert.equal(item1.errorReason, 'acked_timeout');

  const b1 = rUnlocked.doc.batches.find(b => b.batchId === 'batch-z1');
  assert.equal(b1.status, 'superseded');
  assert.equal(b1.deliveryState, 'superseded');
  assert.equal(b1.errorReason, 'acked_timeout');

  const b2 = rUnlocked.doc.batches.find(b => b.batchId === 'batch-z2');
  assert.equal(b2.queueReleasedAt, tExpired);

  // 5) 端到端通过 loadChangeSheet 触发自动解锁并结算 SQLite thread_turns
  const env = await setupIsolatedProject(t, { annotations: [] });
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { return { ok: true, accepted: true, requestId: 'req-stale-1' }; },
  };
  const caller = { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: { op: 'upsertPrompt', id: 'prompt:stale-e2e', sceneId: 'home', text: '超时自动解锁端到端验证' },
    now: tAcked,
  });
  const n = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { serviceId: 'shop-web', itemIds: ['prompt:stale-e2e'] },
    hostAdapter,
    now: tAcked,
  });
  await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: n.batchId,
    now: tAcked,
  });
  const receipt = await readDeliveryReceipt({ projectDir: env.projectDir, profileDir: env.profileDir, batchId: n.batchId });
  const turnId = receipt?.turnId;
  assert.ok(turnId, 'agentAckChanges 应落盘 turnId');
  const turnBefore = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId });
  assert.equal(turnBefore?.status, 'running');

  const loaded = await loadChangeSheet({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    now: tExpired,
    directManager: { isActiveBatch: () => false },
  });
  assert.ok(loaded.autoUnlockedNotice);
  const unlockedItem = loaded.data.items.find(i => i.id === 'prompt:stale-e2e');
  assert.equal(unlockedItem.status, 'pending');
  assert.equal(unlockedItem.activeBatchId, null);
  assert.equal(unlockedItem.errorReason, 'acked_timeout');

  const turnAfter = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId });
  assert.equal(turnAfter?.status, 'timeout');
});

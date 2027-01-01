import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createOrcaHostAdapter, readAllDeliveryReceipts } from '../src/domains/agents-host/host-wakeup.mjs';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import {
  agentAckChanges,
  agentGetChanges,
  agentReportChanges,
  notifyChanges,
} from '../src/domains/changes/changes.mjs';
import { httpJson, setupIsolatedProject, trackApp } from './helpers/changes-harness.mjs';

test('[持久化] #71 未接单前支持部分/全量撤回，已接单及 ETag 冲突安全拒绝', async t => {
  const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'r1', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '撤回项1', status: 'open' },
      { id: 'r2', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '撤回项2', status: 'open' },
    ],
  });
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { return { ok: true, accepted: true, requestId: 'orca-recall-1' }; },
  };
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter })).get();

  const notified = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:r1', 'comment:r2'] },
  });
  assert.equal(notified.status, 200);
  const batchId = notified.json.batchId;

  // 错误 ETag 撤回被拦截
  const badEtag = await httpJson(app.origin + '/' + app.slug, '/api/changes/recall', {
    method: 'POST',
    headers: { 'If-Match': `"${'0'.repeat(64)}"` },
    body: { itemIds: ['comment:r1'] },
  });
  assert.equal(badEtag.status, 409);
  assert.equal(badEtag.json.code, 'ETAG_CONFLICT');

  // 部分撤回 r1 -> r1 回退为待发送 pending，batch 仍保留 r2
  const partialRecall = await httpJson(app.origin + '/' + app.slug, '/api/changes/recall', {
    method: 'POST',
    headers: { 'If-Match': `"${notified.json.etag}"` },
    body: { itemIds: ['comment:r1'] },
  });
  assert.equal(partialRecall.status, 200);
  assert.deepEqual(partialRecall.json.recalledIds, ['comment:r1']);
  assert.equal(partialRecall.json.data.items.find(i => i.id === 'comment:r1').unifiedState, 'pending');
  assert.equal(partialRecall.json.data.items.find(i => i.id === 'comment:r2').unifiedState, 'queued');
  const activeBatchAfterPartial = partialRecall.json.data.batches.find(b => b.batchId === batchId);
  assert.deepEqual(activeBatchAfterPartial.frozenItems.map(i => i.id), ['comment:r2']);

  // 全量撤空 r2 -> 原批次 superseded (recalled_by_user)，账本同步废止，MCP 拒读
  const fullRecall = await httpJson(app.origin + '/' + app.slug, '/api/changes/recall', {
    method: 'POST',
    headers: { 'If-Match': `"${partialRecall.json.etag}"` },
    body: { itemIds: ['comment:r2'] },
  });
  assert.equal(fullRecall.status, 200);
  assert.equal(fullRecall.json.summary.latestBatch, null);
  const deadBatch = fullRecall.json.data.batches.find(b => b.batchId === batchId);
  assert.equal(deadBatch.status, 'superseded');
  assert.equal(deadBatch.errorReason, 'recalled_by_user');
  const ledger = await readAllDeliveryReceipts({ projectDir: env.projectDir, profileDir: env.profileDir });
  assert.equal(ledger[batchId].state, 'superseded');
  await assert.rejects(
    () => agentGetChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: { agentId: 'agent-shop', sessionId }, batchId }),
    err => err.code === 'BATCH_SUPERSEDED',
  );

  // 重新派发后若已 ack，撤回必须被拒绝
  const renotified = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:r1'] },
  });
  await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: { agentId: 'agent-shop', sessionId },
    batchId: renotified.json.batchId,
  });
  const afterAck = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const rejectedRecall = await httpJson(app.origin + '/' + app.slug, '/api/changes/recall', {
    method: 'POST',
    headers: { 'If-Match': `"${afterAck.etag}"` },
    body: { itemIds: ['comment:r1'] },
  });
  assert.equal(rejectedRecall.status, 409);
  assert.equal(rejectedRecall.json.code, 'ITEM_ALREADY_ACKED');
});

test('[持久化] #71 M1：get 后再次直发不再静默合并且不改写 ETag，payloadHash 冲突返回 409 并附最新 items', async t => {
  const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'm1-a', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '条目 A', status: 'open' },
      { id: 'm1-b', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '条目 B', status: 'open' },
      { id: 'm1-c', scene: 'home', point: { x: 0.6, y: 0.6 }, text: '条目 C', status: 'open' },
    ],
    profileOverrides: {
      'x-agent-bindings': {
        defaultAgent: {
          agentId: 'agent-shop',
          label: '商城前端 Agent',
          host: 'orca',
          sessionId,
          now: true,
        },
      },
    },
  });
  const sends = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send(args) {
      sends.push({ now: args.now, text: args.text });
      return { ok: true, accepted: true, requestId: `orca-m1-${sends.length}` };
    },
  };
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter })).get();
  const caller = { agentId: 'agent-shop', sessionId };

  // 用例 1：直发 A -> get 读取批次 1 -> ETag 不变且写 readAt -> 再次直发 B -> 不合并进批次 1，新建排队批次 2 (now: false)
  const n1 = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:m1-a'] },
  });
  assert.equal(n1.status, 200);
  const batch1Id = n1.json.batchId;
  const etagBeforeGet = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json.etag;
  assert.doesNotMatch(sends[0].text, /共\s*\d+\s*项/, 'S3: 唤醒文案不应写死易过时的固定数量');
  assert.match(sends[0].text, /miyoo_get_changes.*miyoo_ack_changes.*miyoo_report_changes/);
  assert.ok(sends[0].text.includes(`【批次号：${batch1Id}】`), '#303: 唤醒文案应显式附带【批次号：batchId】');

  const got1 = await agentGetChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: batch1Id,
  });
  assert.deepEqual(got1.batch.items.map(i => i.id), ['comment:m1-a']);
  const etagAfterGet = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json.etag;
  assert.equal(etagAfterGet, etagBeforeGet, 'agentGetChanges 严禁修改 changes.json 以免破坏画布 ETag');

  const deliveriesAfterGet = await readAllDeliveryReceipts({ projectDir: env.projectDir, profileDir: env.profileDir });
  assert.ok(deliveriesAfterGet[batch1Id]?.readAt, 'agentGetChanges 应在本机账本记录 readAt');

  const n2 = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:m1-b'] },
  });
  assert.equal(n2.status, 200);
  assert.notEqual(n2.json.batchId, batch1Id, '已被 Agent 读走的批次不得再作为合并目标');
  assert.equal(n2.json.merged, undefined);
  assert.equal(n2.json.queued, true);
  assert.equal(n2.json.wakeupSkipped, true);
  assert.equal(sends.length, 1, '#105: 存在未接单唤醒时，新批次只入队列不重复发送唤醒');
  assert.equal(n2.json.batch.dispatchOptions.now, false, '新建排队批次 2 绝不传 now: true 打断 Agent 当前轮处理');
  const batch2Id = n2.json.batchId;

  const ack1 = await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: batch1Id,
    payloadHash: got1.batch.payloadHash,
  });
  assert.equal(ack1.ackedCount, 1);
  assert.deepEqual(ack1.items.map(i => i.id), ['comment:m1-a']);

  const rep1 = await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: batch1Id,
    results: [{ id: 'comment:m1-a', revision: 1, summary: '完成 A' }],
  });
  assert.deepEqual(rep1.nextBatchIds, [batch2Id]);
  assert.equal(rep1.pendingBatchCount, 1);

  const got2 = await agentGetChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: batch2Id,
  });
  const ack2 = await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: batch2Id,
    payloadHash: got2.batch.payloadHash,
  });
  assert.deepEqual(ack2.items.map(i => i.id), ['comment:m1-b']);

  // 用例 2：未读走前批次被合并变更后，传入旧 payloadHash 应返回 409 BATCH_PAYLOAD_CHANGED 且不改变批次状态
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: batch2Id,
    results: [{ id: 'comment:m1-b', revision: 1, summary: '完成 B' }],
  });
  const preReopen = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${preReopen.etag}"` },
    body: { op: 'reopen', id: 'comment:m1-a' },
  });
  const n3 = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:m1-a'] },
  });
  const batch3Id = n3.json.batchId;
  const staleHash = n3.json.batch.payloadHash;
  const merged3 = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:m1-c'] },
  });
  assert.equal(merged3.json.batchId, batch3Id);
  assert.equal(merged3.json.merged, true);
  const latestHash = merged3.json.batch.payloadHash;
  assert.notEqual(latestHash, staleHash);

  await assert.rejects(
    () => agentAckChanges({
      projectDir: env.projectDir,
      profileDir: env.profileDir,
      trustedCaller: caller,
      batchId: batch3Id,
      payloadHash: staleHash,
    }),
    err => (
      err.status === 409
      && err.code === 'BATCH_PAYLOAD_CHANGED'
      && err.payloadHash === latestHash
      && Array.isArray(err.items)
      && err.items.length === 2
    ),
  );
  const viewAfterConflict = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  assert.equal(viewAfterConflict.data.batches.find(b => b.batchId === batch3Id).status, 'notified');

  // 传最新 payloadHash 或省略 payloadHash（向后兼容）均可正常接单
  const ack3 = await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: batch3Id,
    payloadHash: latestHash,
  });
  assert.equal(ack3.ackedCount, 2);
});

test('[业务] #71 S1/S4：itemIds 空数组返回 422；超龄或会话已关闭的僵死批次不静默吞并新直发', async t => {
  const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 's-1', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '条目1', status: 'open' },
      { id: 's-2', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '条目2', status: 'open' },
      { id: 's-3', scene: 'home', point: { x: 0.6, y: 0.6 }, text: '条目3', status: 'open' },
    ],
    profileOverrides: {
      'x-agent-bindings': {
        defaultAgent: {
          agentId: 'agent-shop',
          label: '商城前端 Agent',
          host: 'orca',
          sessionId,
        },
      },
    },
  });
  let sessionAlive = true;
  const sends = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      if (!sessionAlive) {
        return {
          ok: false,
          definiteNotSent: true,
          unconfirmed: false,
          reason: 'offline',
          message: '目标 Orca 会话当前未打开或已离线',
        };
      }
      return { ok: true, verified: true };
    },
    async send(args) {
      sends.push({ now: args.now, text: args.text });
      return { ok: true, accepted: true, requestId: `orca-s1-${sends.length}` };
    },
  };
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter })).get();

  // S4: itemIds 为空数组返回 422 PATCH_INVALID，不误触发整批发送
  const emptyItemIds = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: [] },
  });
  assert.equal(emptyItemIds.status, 422);
  assert.equal(emptyItemIds.json.code, 'PATCH_INVALID');
  assert.equal(emptyItemIds.json.message, 'itemIds 不能为空数组');
  assert.equal(sends.length, 0);

  // S1-a: 批次超过 mergeMaxAgeMs 后不再静默合并，改为创建新批次并唤醒存活会话
  const t0 = '2026-12-14T10:00:00.000Z';
  const tOld = '2026-12-14T10:15:00.000Z';
  const n1 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { itemIds: ['comment:s-1'] },
    hostAdapter,
    now: t0,
  });
  assert.equal(n1.statusCode, 200);
  assert.equal(sends.length, 1);

  const n2Expired = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { itemIds: ['comment:s-2'] },
    hostAdapter,
    mergeMaxAgeMs: 10 * 60 * 1000,
    now: tOld,
  });
  assert.equal(n2Expired.statusCode, 200);
  assert.notEqual(n2Expired.batchId, n1.batchId, '超龄批次不得再静默合并');
  assert.equal(n2Expired.merged, undefined);
  assert.equal(n2Expired.queued, true);
  assert.equal(n2Expired.wakeupSkipped, true);
  assert.equal(sends.length, 1, '#105: 超龄跳过合并后新建批次只入队列不重复唤醒');

  // S1-b: 会话已关闭/失效时，不静默合并入原未读批次，改为走预检报错且条目保持 pending
  sessionAlive = false;
  const n3Dead = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:s-3'] },
  });
  assert.equal(n3Dead.status, 422);
  assert.equal(n3Dead.json.reason, 'offline');
  assert.equal(sends.length, 1, '会话失效时不得调用 send，也不得静默吞进旧批次');
  const afterDead = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  assert.equal(afterDead.data.items.find(i => i.id === 'comment:s-3').status, 'pending');
  assert.equal(afterDead.data.batches.find(b => b.batchId === n2Expired.batchId).frozenItems.length, 1);
});

test('[业务] 返修 #3：评论验证通过后同步将 annotations.json 标为 resolved + x-verified，重载后保留历史记录不降级为已处理', async t => {
  const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c-verify', scene: 'home', point: { x: 0.2, y: 0.3 }, text: '修好后同步隐藏标点', status: 'open' },
    ],
    profileOverrides: {
      'x-agent-bindings': {
        defaultAgent: {
          agentId: 'agent-shop',
          label: '商城前端 Agent',
          host: 'orca',
          sessionId,
        },
      },
    },
  });
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      return { ok: true, verified: true };
    },
    async send() {
      return { ok: true, accepted: true, requestId: 'orca-verify-1' };
    },
  };
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter })).get();

  const initial = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const item = initial.data.items.find(entry => entry.annotationId === 'c-verify');
  const notifyRes = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    headers: { 'If-Match': initial.etag ? `"${initial.etag}"` : '"missing"' },
    body: { itemIds: [item.id] },
  });
  assert.equal(notifyRes.status, 200);

  const caller = { agentId: 'agent-shop', sessionId };
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: notifyRes.json.batchId });
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: notifyRes.json.batchId,
    results: [{ id: item.id, revision: item.revision, summary: '已修复' }],
  });

  const awaiting = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const verifyRes = await httpJson(app.origin + '/' + app.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${awaiting.etag}"` },
    body: { itemIds: [item.id] },
  });
  assert.equal(verifyRes.status, 200);

  const annotationsDoc = JSON.parse(await readFile(path.join(env.descDir, 'annotations.json'), 'utf8'));
  const note = annotationsDoc.items.find(entry => entry.id === 'c-verify');
  assert.equal(note.status, 'resolved');
  assert.equal(note['x-verified'], true);

  // 重载视图后，该评论必须保持 verified（不降级成 legacyResolved=true），仅保留在历史修改单
  const reloaded = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const reloadedItem = reloaded.data.items.find(entry => entry.id === item.id);
  assert.equal(reloadedItem.status, 'verified');
  assert.equal(reloadedItem.unifiedState, 'verified');
  assert.equal(reloadedItem.legacyResolved, false);
});

test('[撤销] upsertStyle 持久化规则级字段并按 serviceId + ruleSelector/fallbackSignature + prop 去重与撤销删除', async t => {
  const env = await setupIsolatedProject(t);
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0 })).get();
  const initial = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;

  // 1. 首次在 home 画板编辑 .card:nth-child(1) 的 borderRadius（规则级 .card）
  const firstRes = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': initial.etag ? `"${initial.etag}"` : '"missing"' },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      route: '/',
      serviceId: 'store-web',
      selector: '.card:nth-child(1)',
      scopeMode: 'rule',
      ruleSelector: '.card',
      affectedCount: 5,
      affectedScenes: ['home', 'detail'],
      changes: [{ prop: 'borderRadius', label: '圆角', before: '8px', after: '16px' }],
      note: '改共享源头（组件/样式类/设计变量，勿硬写元素）；命中规则：.card；受影响个数：5；涉及画板：home、detail',
    },
  });
  assert.equal(firstRes.status, 200);
  const firstItems = firstRes.json.data.items.filter(item => item.kind === 'style');
  assert.equal(firstItems.length, 1);
  assert.equal(firstItems[0].scopeMode, 'rule');
  assert.equal(firstItems[0].ruleSelector, '.card');
  assert.equal(firstItems[0].affectedCount, 5);
  assert.deepEqual(firstItems[0].affectedScenes, ['home', 'detail']);

  // 2. 在另一张画板 detail 选中另一张同规则卡片 .card:nth-child(2) 再次修改 borderRadius -> 必须复用同一条规则级条目
  const secondRes = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${firstRes.json.etag}"` },
    body: {
      op: 'upsertStyle',
      sceneId: 'detail',
      route: '/detail',
      serviceId: 'store-web',
      selector: '.card:nth-child(2)',
      scopeMode: 'rule',
      ruleSelector: '.card',
      affectedCount: 5,
      affectedScenes: ['detail', 'home'],
      changes: [{ prop: 'borderRadius', label: '圆角', before: '8px', after: '20px' }],
    },
  });
  assert.equal(secondRes.status, 200);
  const secondItems = secondRes.json.data.items.filter(item => item.kind === 'style');
  assert.equal(secondItems.length, 1);
  assert.equal(secondItems[0].id, firstItems[0].id);
  assert.equal(secondItems[0].after, '20px');

  // 3. 撤销还原到原始值（after === before）时，删除该规则级条目
  const revertRes = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${secondRes.json.etag}"` },
    body: {
      op: 'upsertStyle',
      sceneId: 'detail',
      route: '/detail',
      serviceId: 'store-web',
      selector: '.card:nth-child(2)',
      scopeMode: 'rule',
      ruleSelector: '.card',
      changes: [{ prop: 'borderRadius', label: '圆角', before: '8px', after: '8px' }],
    },
  });
  assert.equal(revertRes.status, 200);
  assert.equal(revertRes.json.data.items.filter(item => item.kind === 'style').length, 0);
});

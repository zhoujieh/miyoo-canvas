import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createOrcaHostAdapter } from '../src/domains/agents-host/host-wakeup.mjs';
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

test('[业务] R2 可逆 missing 语义：源单条缺席后写入与重启保留验证/批次并可同 ID 回归恢复 vs 显式删除不可逆且绝不复活', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c-miss', scene: 'home', point: { x: 0.25, y: 0.25 }, text: '可逆缺席已核验项', status: 'open' },
      { id: 'c-miss-active', scene: 'home', point: { x: 0.35, y: 0.35 }, text: '可逆缺席进行中批次项', status: 'open' },
      { id: 'c-del-api', scene: 'home', point: { x: 0.55, y: 0.55 }, text: '将经 API 显式删除', status: 'open' },
      { id: 'c-del-flag', scene: 'home', point: { x: 0.75, y: 0.75 }, text: '将标 deleted 显式删除', status: 'open' },
    ],
  });

  let sendCount = 0;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { sendCount += 1; return { ok: true, accepted: true, requestId: `req-r2-${sendCount}` }; },
  };
  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  let app = holder.get();
  const caller = { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };

  // 先让 c-miss 走完 notify -> ack -> report -> verify（建立 verified 与历史批次）
  const notifyMiss = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c-miss'] },
  });
  assert.equal(notifyMiss.status, 200);
  const missBatchId = notifyMiss.json.batchId;
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: missBatchId });
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: missBatchId,
    results: [{ id: 'comment:c-miss', revision: 1, summary: '完成核验前修改' }],
  });
  const preVerify = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const verifiedRes = await httpJson(app.origin + '/' + app.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${preVerify.json.etag}"` },
    body: { itemIds: ['comment:c-miss'], verifiedBy: 'qa-lead' },
  });
  assert.equal(verifiedRes.status, 200);
  const origVerifiedAt = verifiedRes.json.data.items.find(i => i.id === 'comment:c-miss').verifiedAt;

  // 再让 c-miss-active 处于已接单进行中状态（保留 activeBatchId）
  const notifyActiveMiss = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c-miss-active'] },
  });
  assert.equal(notifyActiveMiss.status, 200);
  const activeMissBatchId = notifyActiveMiss.json.batchId;
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: activeMissBatchId });

  // 1) 从 annotations.json 移除 c-miss 与 c-miss-active（无显式删除信号 -> 仅标 missing）
  const annPath = path.join(env.descDir, 'annotations.json');
  const annWithoutMiss = JSON.parse(await readFile(annPath, 'utf8'));
  annWithoutMiss.items = annWithoutMiss.items.filter(a => a.id !== 'c-miss' && a.id !== 'c-miss-active');
  await writeFile(annPath, JSON.stringify(annWithoutMiss, null, 2));

  // 在缺席状态下发生一次 PATCH 写入并重启服务
  const viewWhileMissing = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const patchDuringMissing = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${viewWhileMissing.json.etag}"` },
    body: { op: 'select', selectedItemId: 'comment:c-del-api' },
  });
  assert.equal(patchDuringMissing.status, 200);

  app = await holder.replace(await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  const afterRestartMissing = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const keptMissing = afterRestartMissing.json.data.items.find(i => i.id === 'comment:c-miss');
  assert.ok(keptMissing, '缺席后经历写入与重启仍必须保留原记录');
  assert.equal(keptMissing.anchorState, 'missing');
  assert.equal(keptMissing.removedFromSource, false);
  assert.equal(keptMissing.status, 'verified');
  assert.equal(keptMissing.verifiedAt, origVerifiedAt);
  assert.equal(keptMissing.verifiedBy, 'qa-lead');
  assert.equal(keptMissing.deliveredRevision, 1);
  assert.ok(afterRestartMissing.json.data.batches.some(b => b.batchId === missBatchId));

  const keptActiveMissing = afterRestartMissing.json.data.items.find(i => i.id === 'comment:c-miss-active');
  assert.ok(keptActiveMissing);
  assert.equal(keptActiveMissing.anchorState, 'missing');
  assert.equal(keptActiveMissing.removedFromSource, false);
  assert.equal(keptActiveMissing.status, 'acked');
  assert.equal(keptActiveMissing.activeBatchId, activeMissBatchId);

  // 2) 同 ID 回归 annotations.json -> 恢复 located 关联且保留原 verified/进行中批次
  const annReturn = JSON.parse(await readFile(annPath, 'utf8'));
  annReturn.items.push(
    { id: 'c-miss', scene: 'home', point: { x: 0.25, y: 0.25 }, text: '可逆缺席已核验项', status: 'open' },
    { id: 'c-miss-active', scene: 'home', point: { x: 0.35, y: 0.35 }, text: '可逆缺席进行中批次项', status: 'open' },
  );
  await writeFile(annPath, JSON.stringify(annReturn, null, 2));
  const afterReturn = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const returnedItem = afterReturn.json.data.items.find(i => i.id === 'comment:c-miss');
  assert.equal(returnedItem.anchorState, 'located');
  assert.equal(returnedItem.removedFromSource, false);
  assert.equal(returnedItem.status, 'verified');
  assert.equal(returnedItem.verifiedBy, 'qa-lead');
  const returnedActiveItem = afterReturn.json.data.items.find(i => i.id === 'comment:c-miss-active');
  assert.equal(returnedActiveItem.anchorState, 'located');
  assert.equal(returnedActiveItem.status, 'acked');
  assert.equal(returnedActiveItem.activeBatchId, activeMissBatchId);

  // 3) 显式删除：c-del-api 走 PATCH /api/annotations op='delete'；c-del-flag 设 status='deleted'
  const canvasInfo = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
  const delApiRes = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
    method: 'PATCH',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, 'If-Match': `"${canvasInfo.json.etags.annotations}"` },
    body: { op: 'delete', id: 'c-del-api' },
  });
  assert.equal(delApiRes.status, 200);

  const annFlagDoc = JSON.parse(await readFile(annPath, 'utf8'));
  annFlagDoc.items = annFlagDoc.items.map(a => (a.id === 'c-del-flag' ? { ...a, status: 'deleted' } : a));
  await writeFile(annPath, JSON.stringify(annFlagDoc, null, 2));

  // 触发落盘保存后即使同 ID 重新写回 annotations.json，也绝不可复活或再派发
  const afterDelView = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(afterDelView.json.data.items.find(i => i.id === 'comment:c-del-api').anchorState, 'removed');
  assert.equal(afterDelView.json.data.items.find(i => i.id === 'comment:c-del-api').removedFromSource, true);
  assert.equal(afterDelView.json.data.items.find(i => i.id === 'comment:c-del-flag').anchorState, 'removed');
  assert.equal(afterDelView.json.data.items.find(i => i.id === 'comment:c-del-flag').removedFromSource, true);
  assert.equal(afterDelView.json.summary.deliverableCount, 0);

  await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${afterDelView.json.etag}"` },
    body: { op: 'select', selectedItemId: null },
  });

  const annAttemptRevive = JSON.parse(await readFile(annPath, 'utf8'));
  annAttemptRevive.items.push(
    { id: 'c-del-api', scene: 'home', point: { x: 0.55, y: 0.55 }, text: '同ID尝试复活1', status: 'open' },
    { id: 'c-del-flag', scene: 'home', point: { x: 0.75, y: 0.75 }, text: '同ID尝试复活2', status: 'open' },
  );
  await writeFile(annPath, JSON.stringify(annAttemptRevive, null, 2));

  const afterReviveAttempt = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(afterReviveAttempt.json.data.items.find(i => i.id === 'comment:c-del-api').removedFromSource, true);
  assert.equal(afterReviveAttempt.json.data.items.find(i => i.id === 'comment:c-del-flag').removedFromSource, true);
  assert.equal(afterReviveAttempt.json.summary.deliverableCount, 0);
  const sendBeforeReviveNotify = sendCount;
  const emptyNotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web' },
  });
  assert.equal(emptyNotify.status, 422);
  assert.equal(emptyNotify.json.code, 'EMPTY_DELIVERY');
  assert.equal(sendCount, sendBeforeReviveNotify);
});

test('[业务] #28 补评重试防重复专项：已完成评论补评重试不重复选单、可恢复再试、新补评单发且旧回报不覆盖及旧失败批改版/重开/验证/新批拒试', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c-followup', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '已完成待补评评论', status: 'open' },
      { id: 'c-edit', scene: 'home', point: { x: 0.3, y: 0.3 }, text: '待改版失败项', status: 'open' },
      { id: 'c-reopen', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '待重开失败项', status: 'open' },
      { id: 'c-verify', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '待验证失败项', status: 'open' },
      { id: 'c-newer', scene: 'home', point: { x: 0.6, y: 0.6 }, text: '待新批覆盖失败项', status: 'open' },
    ],
  });

  let inspectFail = false;
  let sendCount = 0;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      if (inspectFail) throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
      return { ok: true, verified: true };
    },
    async send() {
      sendCount += 1;
      return { ok: true, accepted: true, requestId: `req-followup-${sendCount}` };
    },
  };

  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  const app = holder.get();
  const caller = { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };

  // 先让 c-followup 完成首轮 notify -> ack -> report -> done
  const firstNotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c-followup'] },
  });
  assert.equal(firstNotify.status, 200);
  const bDone = firstNotify.json.batchId;
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: bDone });
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: bDone,
    results: [{ id: 'comment:c-followup', revision: 1, summary: '首轮完成' }],
  });

  // 经真实 PATCH /api/annotations 新增第一条补评 -> revision=2, hasUnverifiedFollowUp=true
  const canvasBeforeR1 = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
  const addReply1 = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
    method: 'PATCH',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, 'If-Match': `"${canvasBeforeR1.json.etags.annotations}"` },
    body: {
      op: 'reply',
      id: 'c-followup',
      reply: {
        id: 'rep-1',
        author: '阿杰',
        text: '补评1：按钮左右内边距再调大 4px',
        createdAt: '2026-12-12T01:00:00Z',
      },
    },
  });
  assert.equal(addReply1.status, 200);

  // 预检失败 -> bFollowFail 落盘 delivery_failed，sendCount 不增加
  inspectFail = true;
  const failFollowNotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c-followup'] },
  });
  assert.equal(failFollowNotify.status, 502);
  const bFollowFail = failFollowNotify.json.batchId;
  assert.equal(sendCount, 1);

  // 重试再次预检失败时，必须恢复可重试状态（pending + hasUnverifiedFollowUp=true + activeBatchId=null）
  const retryFailAgain = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: bFollowFail },
  });
  assert.equal(retryFailAgain.status, 502);
  assert.equal(sendCount, 1);
  const viewAfterRetryFail = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const followAfterFail = viewAfterRetryFail.json.data.items.find(i => i.id === 'comment:c-followup');
  assert.equal(followAfterFail.status, 'pending');
  assert.equal(followAfterFail.activeBatchId, null);
  assert.equal(followAfterFail.revision, 2);
  assert.equal(followAfterFail.hasUnverifiedFollowUp, true);

  // 1) 恢复在线后合法 retry 成功、且在 ack 前：hasUnverifiedFollowUp 必须为 false，可投递数为 0，再 notify 返回 EMPTY_DELIVERY 且不增发
  inspectFail = false;
  const retryFollowOk = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: bFollowFail },
  });
  assert.equal(retryFollowOk.status, 200);
  assert.equal(sendCount, 2);

  const viewAfterRetryOk = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const followAfterOk = viewAfterRetryOk.json.data.items.find(i => i.id === 'comment:c-followup');
  assert.equal(followAfterOk.status, 'notified');
  assert.equal(followAfterOk.activeBatchId, bFollowFail);
  assert.equal(followAfterOk.revision, 2);
  assert.equal(followAfterOk.pendingDeliveredRevision, 2);
  assert.equal(followAfterOk.deliveredRevision, 1);
  assert.equal(followAfterOk.hasUnverifiedFollowUp, false);
  // 此刻其余 4 个测试条目（c-edit 等）尚未派发，因此精确验证只派发单条 c-followup 或全局可投递集合不含 c-followup，
  // 并验证只针对 c-followup（甚至全量场景下先临时只看 c-followup 场景后再建另外 4 条也可——此处先验证全量时不含 c-followup、再用 itemIds 与无其他待改项的干净判定）。
  const retryViewDeliverables = viewAfterRetryOk.json.data.items.filter(i => i.id === 'comment:c-followup');
  assert.equal(retryViewDeliverables[0].hasUnverifiedFollowUp, false);

  // 2) 为精确证明 summary.deliverableCount === 0 且整单 notify 返回 EMPTY_DELIVERY，先在其余 4 条未修改前完成它们，或单独验证：
  // 先让另外 4 条在隔离环境各自失败一次（此时可测 c-followup 的 itemIds notify 拒绝，再等另外 4 条完成/验证后也可再验全局）
  const dupSingleNotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c-followup'] },
  });
  assert.equal(dupSingleNotify.status, 422);
  assert.equal(dupSingleNotify.json.code, 'EMPTY_DELIVERY');
  assert.equal(sendCount, 2);

  // 同时在 ack 前若已存在新补评（rep-2），旧批次 bFollowFail ack + 旧 revision=2 report 绝不可覆盖新补评
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: bFollowFail });
  const canvasBeforeR2 = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
  const addReply2 = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
    method: 'PATCH',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, 'If-Match': `"${canvasBeforeR2.json.etags.annotations}"` },
    body: {
      op: 'reply',
      id: 'c-followup',
      reply: {
        id: 'rep-2',
        author: '阿杰',
        text: '补评2：阴影透明度再减半',
        createdAt: '2026-12-12T01:05:00Z',
      },
    },
  });
  assert.equal(addReply2.status, 200);

  const staleReportBeforeNotify = await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: bFollowFail,
    results: [{ id: 'comment:c-followup', revision: 2, summary: '旧补评1汇报' }],
  });
  assert.deepEqual(staleReportBeforeNotify.applied, []);
  assert.equal(staleReportBeforeNotify.ignored[0].reason, 'stale_revision');

  const viewAfterStaleReport = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const followStillPendingR2 = viewAfterStaleReport.json.data.items.find(i => i.id === 'comment:c-followup');
  assert.equal(followStillPendingR2.revision, 3);
  assert.equal(followStillPendingR2.hasUnverifiedFollowUp, true);
  assert.notEqual(followStillPendingR2.status, 'done');

  // 新补评 rep-2 可正常派发且仅一次
  const notifyR2 = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c-followup'] },
  });
  assert.equal(notifyR2.status, 200);
  const bNewFollow = notifyR2.json.batchId;
  assert.equal(sendCount, 3);

  const dupR2Notify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c-followup'] },
  });
  assert.equal(dupR2Notify.status, 422);
  assert.equal(dupR2Notify.json.code, 'EMPTY_DELIVERY');
  assert.equal(sendCount, 3);

  // 新批派发后旧批再次 report 仍不覆盖
  const staleReportAfterNotify = await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: bFollowFail,
    results: [{ id: 'comment:c-followup', revision: 2, summary: '迟到旧汇报' }],
  });
  assert.deepEqual(staleReportAfterNotify.applied, []);
  assert.equal(staleReportAfterNotify.ignored[0].reason, 'stale_revision');

  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: bNewFollow });
  const reportR2 = await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: bNewFollow,
    results: [{ id: 'comment:c-followup', revision: 3, summary: '已完成补评1与2' }],
  });
  assert.deepEqual(reportR2.applied, ['comment:c-followup']);

  // 3) 失败批次在条目已改版 / 重新打开 / 已验证 / 已有新批次时，旧 retry 全量拒绝，状态不回退、宿主不增发
  inspectFail = true;
  const failEdit = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web', itemIds: ['comment:c-edit'] } });
  const failReopen = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web', itemIds: ['comment:c-reopen'] } });
  const failVerify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web', itemIds: ['comment:c-verify'] } });
  const failNewer = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web', itemIds: ['comment:c-newer'] } });
  assert.equal(failEdit.status, 502);
  assert.equal(failReopen.status, 502);
  assert.equal(failVerify.status, 502);
  assert.equal(failNewer.status, 502);
  const bEditFail = failEdit.json.batchId;
  const bReopenFail = failReopen.json.batchId;
  const bVerifyFail = failVerify.json.batchId;
  const bNewerFail = failNewer.json.batchId;

  inspectFail = false;
  // 3a) 已改版：走真实 PATCH /api/annotations update
  const canvasForEdit = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
  const editNoteRes = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
    method: 'PATCH',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, 'If-Match': `"${canvasForEdit.json.etags.annotations}"` },
    body: { op: 'update', id: 'c-edit', changes: { text: '已改版正文' } },
  });
  assert.equal(editNoteRes.status, 200);

  // 3b) 重新打开：走真实 PATCH /api/changes reopen
  const viewForReopen = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const reopenRes = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${viewForReopen.json.etag}"` },
    body: { op: 'reopen', id: 'comment:c-reopen', note: '重开再改' },
  });
  assert.equal(reopenRes.status, 200);

  // 3c) 已验证：走真实 notify -> ack -> report -> verify
  const nVerifyOk = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web', itemIds: ['comment:c-verify'] } });
  assert.equal(nVerifyOk.status, 200);
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: nVerifyOk.json.batchId });
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: nVerifyOk.json.batchId,
    results: [{ id: 'comment:c-verify', revision: 1, summary: '已修好待核验' }],
  });
  const preVerifyView = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const verifyOk = await httpJson(app.origin + '/' + app.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${preVerifyView.json.etag}"` },
    body: { itemIds: ['comment:c-verify'], verifiedBy: 'qa-reviewer' },
  });
  assert.equal(verifyOk.status, 200);
  const verifiedAtSnap = verifyOk.json.data.items.find(i => i.id === 'comment:c-verify').verifiedAt;

  // 3d) 已有新批次：走真实 notify 发出新批次 bNewerOk
  const nNewerOk = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web', itemIds: ['comment:c-newer'] } });
  assert.equal(nNewerOk.status, 200);
  const bNewerOk = nNewerOk.json.batchId;

  const sendCountBeforeOldRetries = sendCount;
  for (const staleBatchId of [bEditFail, bReopenFail, bVerifyFail, bNewerFail]) {
    const res = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
      method: 'POST',
      body: { batchId: staleBatchId },
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'BATCH_SUPERSEDED');
  }
  assert.equal(sendCount, sendCountBeforeOldRetries, '所有失效旧批次 retry 均不得触发宿主发送');

  const finalView = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const finalEdit = finalView.json.data.items.find(i => i.id === 'comment:c-edit');
  const finalReopen = finalView.json.data.items.find(i => i.id === 'comment:c-reopen');
  const finalVerify = finalView.json.data.items.find(i => i.id === 'comment:c-verify');
  const finalNewer = finalView.json.data.items.find(i => i.id === 'comment:c-newer');
  assert.equal(finalEdit.status, 'pending');
  assert.equal(finalEdit.revision, 2);
  assert.equal(finalEdit.activeBatchId, null);
  assert.equal(finalReopen.status, 'pending');
  assert.equal(finalReopen.revision, 2);
  assert.equal(finalReopen.activeBatchId, null);
  assert.equal(finalVerify.status, 'verified');
  assert.equal(finalVerify.verifiedAt, verifiedAtSnap);
  assert.equal(finalVerify.verifiedBy, 'qa-reviewer');
  assert.equal(finalNewer.status, 'notified');
  assert.equal(finalNewer.activeBatchId, bNewerOk);
});

test('[业务] #28 补评重试后无其他改动时全局可投递数为 0 且无 itemIds 的 notify 返回 EMPTY_DELIVERY', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c-solo', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '单条已完成评论', status: 'open' },
    ],
  });
  let inspectFail = false;
  let sendCount = 0;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      if (inspectFail) throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
      return { ok: true, verified: true };
    },
    async send() {
      sendCount += 1;
      return { ok: true, accepted: true, requestId: `req-solo-${sendCount}` };
    },
  };
  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  const app = holder.get();
  const caller = { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };

  const n1 = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web' } });
  assert.equal(n1.status, 200);
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: n1.json.batchId });
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: n1.json.batchId,
    results: [{ id: 'comment:c-solo', revision: 1, summary: '完成初版' }],
  });

  const cBefore = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
  await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
    method: 'PATCH',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, 'If-Match': `"${cBefore.json.etags.annotations}"` },
    body: {
      op: 'reply',
      id: 'c-solo',
      reply: { id: 'rep-solo', author: '阿杰', text: '补评：字号再大 1px', createdAt: '2026-12-12T01:10:00Z' },
    },
  });

  inspectFail = true;
  const nFail = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web' } });
  assert.equal(nFail.status, 502);
  assert.equal(sendCount, 1);

  inspectFail = false;
  const rOk = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', { method: 'POST', body: { batchId: nFail.json.batchId } });
  assert.equal(rOk.status, 200);
  assert.equal(sendCount, 2);

  // ack 前校验全局 summary.deliverableCount === 0，且整单 POST /api/changes/notify 返回 EMPTY_DELIVERY
  const view = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(view.json.summary.deliverableCount, 0);
  const soloItem = view.json.data.items.find(i => i.id === 'comment:c-solo');
  assert.equal(soloItem.status, 'notified');
  assert.equal(soloItem.hasUnverifiedFollowUp, false);
  assert.equal(soloItem.pendingDeliveredRevision, 2);

  const reNotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web' } });
  assert.equal(reNotify.status, 422);
  assert.equal(reNotify.json.code, 'EMPTY_DELIVERY');
  assert.equal(sendCount, 2);
});

test('[鉴权] #28 Stage B3：正式 agentBindings、禁止并存/命令字段、页面令牌与代理子域拦截', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c-auth', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '校验安全边界', status: 'open' },
    ],
    profileOverrides: {
      agentBindings: {
        projectId: undefined,
        defaultAgent: {
          agentId: 'agent-canonical',
          label: '正式绑定 Agent',
          host: 'orca',
          sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
          environment: 'local',
        },
      },
    },
  });
  // 移除继承自 setupIsolatedProject 的旧 x-agent-bindings 并设置正式 agentBindings.projectId
  const profilePath = path.join(env.profileDir, 'profile.json');
  const prof = JSON.parse(await readFile(profilePath, 'utf8'));
  delete prof['x-agent-bindings'];
  prof.agentBindings.projectId = env.projectId;
  await writeFile(profilePath, JSON.stringify(prof, null, 2));

  let sendCount = 0;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { sendCount += 1; return { ok: true, accepted: true, requestId: `req-b3-${sendCount}` }; },
  };
  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  const app = holder.get();

  // 1) 主画布 HTML 注入 miyoo-page-token（需浏览器文档导航头）；代理子域与 /api/status /api/changes 均不泄露
  const htmlRes = await httpJson(app.origin + '/' + app.slug, '/', {
    headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(htmlRes.status, 200);
  const htmlText = htmlRes.text;
  const tokenMatch = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(htmlText);
  assert.ok(tokenMatch, '主画布 HTML 必须注入 64 hex 页面令牌');
  const pageToken = tokenMatch[1];

  const statusRes = await httpJson(app.origin + '/' + app.slug, '/api/status');
  assert.equal(JSON.stringify(statusRes.json).includes(pageToken), false);
  const initChanges = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(JSON.stringify(initChanges.json).includes(pageToken), false);

  // 2) 代理子域禁止访问 /api/changes/* 与读取页面 HTML；错误 Host 访问 /<slug>/api/changes 同被拦截
  const proxyHost = `shop-web--${env.projectId}.${CANVAS_HOSTNAME}:${app.port}`;
  const proxyGet = await httpJson(app.origin, '/api/changes', { hostHeader: proxyHost });
  assert.equal(proxyGet.status, 421);
  const proxyNotify = await httpJson(app.origin, '/api/changes/notify', {
    method: 'POST',
    hostHeader: proxyHost,
    body: { serviceId: 'shop-web' },
  });
  assert.equal(proxyNotify.status, 421);
  const badHostGet = await httpJson(app.origin + '/' + app.slug, '/api/changes', { hostHeader: 'localhost' });
  assert.equal(badHostGet.status, 421);

  // 3) 浏览器来源请求若缺少或伪造 X-Miyoo-Page-Token，以及携带 x-miyoo-agent / x-miyoo-mcp，一律被拒绝
  const browserMissingToken = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', Referer: `${app.origin}/` },
    body: { serviceId: 'shop-web' },
  });
  assert.equal(browserMissingToken.status, 403);
  assert.equal(browserMissingToken.json.code, 'PAGE_TOKEN_REQUIRED');

  const browserBadToken = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    headers: {
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': '0'.repeat(64),
    },
    body: { serviceId: 'shop-web' },
  });
  assert.equal(browserBadToken.status, 403);
  assert.equal(browserBadToken.json.code, 'PAGE_TOKEN_INVALID');

  const mcpHeaderForbidden = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    headers: {
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Miyoo-Mcp': 'agent-canonical',
    },
    body: { serviceId: 'shop-web' },
  });
  assert.equal(mcpHeaderForbidden.status, 403);
  assert.equal(mcpHeaderForbidden.json.code, 'AGENT_HEADER_FORBIDDEN');
  assert.equal(sendCount, 0);

  // 4) 携带主画布有效 X-Miyoo-Page-Token 可正常派发、完成并核验
  const okNotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    headers: {
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      Referer: `${app.origin}/`,
      'X-Miyoo-Page-Token': pageToken,
    },
    body: { serviceId: 'shop-web' },
  });
  assert.equal(okNotify.status, 200);
  assert.equal(okNotify.json.batch.agentId, 'agent-canonical');
  assert.equal(sendCount, 1);

  const caller = { agentId: 'agent-canonical', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };
  await agentAckChanges({ projectDir: env.projectDir, profileDir: env.profileDir, trustedCaller: caller, batchId: okNotify.json.batchId });
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: okNotify.json.batchId,
    results: [{ id: 'comment:c-auth', revision: 1, summary: '完成校验' }],
  });

  const viewDone = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const verifyMissingToken = await httpJson(app.origin + '/' + app.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${viewDone.json.etag}"`, 'Sec-Fetch-Site': 'same-origin' },
    body: { itemIds: ['comment:c-auth'] },
  });
  assert.equal(verifyMissingToken.status, 403);

  const verifyOk = await httpJson(app.origin + '/' + app.slug, '/api/changes/verify', {
    method: 'POST',
    headers: {
      'If-Match': `"${viewDone.json.etag}"`,
      'Sec-Fetch-Site': 'same-origin',
      Referer: `${app.origin}/`,
      'X-Miyoo-Page-Token': pageToken,
    },
    body: { itemIds: ['comment:c-auth'] },
  });
  assert.equal(verifyOk.status, 200);
  assert.equal(verifyOk.json.data.items.find(i => i.id === 'comment:c-auth').status, 'verified');

  // 5) profile 同时配置 agentBindings 与 x-agent-bindings 时拒绝派单与接单
  const dualProf = structuredClone(prof);
  dualProf['x-agent-bindings'] = { defaultAgent: { agentId: 'agent-other', host: 'custom-adapter' } };
  await writeFile(profilePath, JSON.stringify(dualProf, null, 2));
  const afterDual = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(afterDual.json.bindingSummary.bound, false);
  assert.equal(afterDual.json.bindingSummary.reason, 'ambiguous');

  // 6) 含 command/url 字段的绑定被拒绝
  const cmdProf = structuredClone(prof);
  cmdProf.agentBindings.defaultAgent.command = 'echo pwn';
  await writeFile(profilePath, JSON.stringify(cmdProf, null, 2));
  const afterCmd = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(afterCmd.json.bindingSummary.bound, false);
  assert.equal(afterCmd.json.bindingSummary.reason, 'forbidden_binding_field');
});

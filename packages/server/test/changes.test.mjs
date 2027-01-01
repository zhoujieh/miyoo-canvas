import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createOrcaHostAdapter } from '../src/domains/agents-host/host-wakeup.mjs';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { readAllDeliveryReceipts } from '../src/domains/agents-host/host-wakeup-receipts.mjs';
import { start } from '../src/server.mjs';
import {
  agentAckChanges,
  agentGetChanges,
  agentReportChanges,
  notifyChanges,
} from '../src/domains/changes/changes.mjs';
import { httpJson, setupIsolatedProject, trackApp } from './helpers/changes-harness.mjs';

test('[持久化] 样式草稿合并、ETag 并发冲突、不维护第二份可编辑评论、旧 resolved 不推断 verified 及服务重启恢复', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      {
        id: 'note-open',
        scene: 'home',
        point: { x: 0.4, y: 0.5 },
        text: '主按钮字号偏小',
        author: 'PM',
        createdAt: '2026-12-11T08:00:00.000Z',
        status: 'open',
        'x-attachments': [{ id: 'att-1', kind: 'image', name: 'btn.png', mime: 'image/png', size: 120 }],
        'x-replies': [{ id: 'r1', author: 'Designer', text: '改成 16px', createdAt: '2026-12-11T08:05:00.000Z' }],
      },
      {
        id: 'note-legacy',
        scene: 'home',
        point: { x: 0.2, y: 0.2 },
        text: '历史问题',
        author: 'PM',
        createdAt: '2026-12-10T08:00:00.000Z',
        status: 'resolved',
      },
    ],
  });

  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0 }));
  let app = holder.get();

  const crossSite = await httpJson(app.origin + '/' + app.slug, '/api/changes', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSite.status, 403);

  const initial = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(initial.status, 200);
  assert.equal(initial.json.etag, null);
  assert.equal(initial.json.summary.total, 1);
  assert.equal(initial.json.summary.legacy, 1);

  const legacyItem = initial.json.data.items.find(i => i.id === 'comment:note-legacy');
  assert.equal(legacyItem.legacyResolved, true);
  assert.notEqual(legacyItem.status, 'verified');

  const openComment = initial.json.data.items.find(i => i.id === 'comment:note-open');
  assert.equal(openComment.text, '主按钮字号偏小');
  assert.equal(openComment.attachments.length, 1);
  assert.equal(openComment.replies.length, 1);

  const noOrigin = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    originHeader: 'http://evil.example',
    headers: { 'If-Match': '"missing"' },
    body: { op: 'select', selectedItemId: null },
  });
  assert.equal(noOrigin.status, 403);

  const noIfMatch = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    body: { op: 'select', selectedItemId: null },
  });
  assert.equal(noIfMatch.status, 428);

  const forgeStatus = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: { op: 'select', selectedItemId: null, status: 'verified' },
  });
  assert.equal(forgeStatus.status, 403);

  const addStyle1 = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '.primary-btn',
      changes: [{ prop: 'backgroundColor', label: '背景色', before: '#111111', after: '#2563eb' }],
      note: '更醒目',
    },
  });
  assert.equal(addStyle1.status, 200);
  const etag1 = addStyle1.json.etag;

  const staleWrite = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: { op: 'select', selectedItemId: null },
  });
  assert.equal(staleWrite.status, 409);
  assert.equal(staleWrite.json.code, 'ETAG_CONFLICT');
  assert.equal(staleWrite.json.etag, etag1);

  const addStyle2 = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag1}"` },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '.primary-btn',
      changes: [{ prop: 'backgroundColor', before: '#2563eb', after: '#1d4ed8' }],
    },
  });
  assert.equal(addStyle2.status, 200);
  const styleItem = addStyle2.json.data.items.find(i => i.id === 'style:home::.primary-btn::backgroundColor');
  assert.equal(styleItem.before, '#111111');
  assert.equal(styleItem.after, '#1d4ed8');
  assert.equal(styleItem.revision, 2);

  // changes.json 持久化文件内不保留第二份可编辑评论文本/回复副本
  const persisted = JSON.parse(await readFile(path.join(env.descDir, 'changes.json'), 'utf8'));
  const persistedComment = persisted.items.find(i => i.id === 'comment:note-open');
  assert.equal(persistedComment.text, undefined);
  assert.equal(persistedComment.replies, undefined);
  assert.equal(persistedComment.annotationId, 'note-open');

  // 重启服务并验证持久化完整恢复
  app = await holder.replace(await start({ project: env.projectDir, profile: env.profileDir, port: 0 }));

  const afterRestart = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(afterRestart.status, 200);
  const restoredStyle = afterRestart.json.data.items.find(i => i.id === 'style:home::.primary-btn::backgroundColor');
  assert.equal(restoredStyle.before, '#111111');
  assert.equal(restoredStyle.after, '#1d4ed8');
  assert.equal(restoredStyle.revision, 2);
  const restoredComment = afterRestart.json.data.items.find(i => i.id === 'comment:note-open');
  assert.equal(restoredComment.text, '主按钮字号偏小');
  assert.equal(restoredComment.replies.length, 1);
});

test('[鉴权] 安全边界：画布禁止传命令/URL/会话ID，代理子域禁止访问，未绑定/歧义/离线/终端拒绝派发', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c1', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '首页调整', status: 'open' },
      { id: 'c2', scene: 'cart', point: { x: 0.5, y: 0.5 }, text: '购物车调整', status: 'open' },
    ],
  });

  const sentMixed = [];
  const holder = trackApp(t, await start({
    project: env.projectDir,
    profile: env.profileDir,
    port: 0,
    hostAdapter: {
      name: 'orca',
      async inspectSession() { return { ok: true, verified: true }; },
      async send(req) {
        sentMixed.push(req);
        return { ok: true, accepted: true, requestId: `req-mixed-${sentMixed.length}` };
      },
    },
  }));
  const app = holder.get();

  const proxyReq = await httpJson(app.origin, '/api/changes', {
    hostHeader: `shop-web.${app.slug}.miyoo.localhost:${app.port}`,
  });
  assert.equal(proxyReq.status, 421);
  const wrongHostReq = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    hostHeader: 'localhost',
  });
  assert.equal(wrongHostReq.status, 421);

  for (const forbidden of [
    { command: 'rm -rf /' },
    { sessionId: 'orca_session_id:99999999-9999-4999-8999-999999999999' },
    { url: 'http://127.0.0.1:9999/hook' },
    { credentials: 'secret' },
  ]) {
    const res = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
      method: 'POST',
      body: forbidden,
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'CANVAS_TARGET_FORBIDDEN');
  }

  // #129：跨目标批量派单自动按目标拆批，不再直接以 ambiguous 拒发
  const mixed = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: {},
  });
  assert.equal(mixed.status, 200);
  assert.equal(mixed.json.split, true);
  assert.equal(mixed.json.targetCount, 2);
  assert.equal(mixed.json.message, '已分别发给 2 个会话');

  // 显式歧义绑定（ambiguous: true）仍必须拒绝派发，且为后续离线/终端测试准备待发条目
  await writeFile(path.join(env.profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: env.projectId,
    'x-agent-bindings': { defaultAgent: { agentId: 'a1', host: 'orca', ambiguous: true } },
  }));
  const extraDraft = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${mixed.json.etag}"` },
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 'home',
      route: '/',
      selector: '.hero',
      changes: [{ prop: 'opacity', before: '1', after: '0.9' }],
    },
  });
  assert.equal(extraDraft.status, 200);
  const explicitAmbiguous = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { sceneIds: ['home'] },
  });
  assert.equal(explicitAmbiguous.status, 422);
  assert.equal(explicitAmbiguous.json.reason, 'ambiguous');

  for (const [label, binding, expectedReason] of [
    ['offline', { agentId: 'a1', host: 'orca', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555', online: false }, 'offline'],
    ['terminal', { agentId: 'a1', host: 'orca', kind: 'terminal', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' }, 'terminal_unsupported'],
    ['channel_none', { agentId: 'a1', host: 'none' }, 'channel_unavailable'],
  ]) {
    await writeFile(path.join(env.profileDir, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: env.projectId,
      'x-agent-bindings': { defaultAgent: binding },
    }));
    const res = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
      method: 'POST',
      body: { sceneIds: ['home'] },
    });
    assert.equal(res.status, 422, label);
    assert.equal(res.json.reason, expectedReason, label);
    assert.equal(res.json.deliveryState, 'failed_not_sent', label);
  }
});

test('[持久化] Orca 宿主唤醒适配器（R3 生产路径）：首次不传 --retry-request、accepted=false 写入真实账本、预检超时、无回执/回执过期/同内容重放', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c1', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '把标题改为左对齐', status: 'open' },
      { id: 'c2', scene: 'home', point: { x: 0.5, y: 0.7 }, text: '副标题加深', status: 'open' },
    ],
  });

  const calls = [];
  let showMode = 'preflight-timeout';
  let sendMode = 'timeout';
  const execFileImpl = async (bin, args) => {
    calls.push({ bin, args: [...args] });
    if (args[1] === 'show') {
      if (showMode === 'preflight-timeout') {
        throw Object.assign(new Error('show timed out'), { code: 'ETIMEDOUT', killed: true });
      }
      return { stdout: JSON.stringify({ id: 'rpc-show', ok: true, result: { kind: 'chat', places: [{ kind: 'chat', state: 'idle' }] } }), stderr: '' };
    }
    if (args[1] === 'send') {
      if (sendMode === 'timeout') {
        throw Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT', killed: true });
      }
      if (sendMode === 'accepted-false') {
        return {
          stdout: JSON.stringify({ id: 'rpc-s1', ok: true, result: { accepted: false, requestId: 'orca-req-prod-777' } }),
          stderr: '',
        };
      }
      if (sendMode === 'ok-false-with-req') {
        return {
          stdout: JSON.stringify({ id: 'rpc-s2', ok: false, error: { message: 'timed out waiting reply' }, result: { requestId: 'orca-req-prod-exp' } }),
          stderr: '',
        };
      }
      if (sendMode === 'replay-expired') {
        throw Object.assign(new Error('receipt expired for request'), { code: 1, stderr: 'receipt expired' });
      }
      if (sendMode === 'ok') {
        return { stdout: JSON.stringify({ id: 'rpc-s3', ok: true, result: { accepted: true, requestId: 'orca-req-9001' } }), stderr: '' };
      }
    }
    throw new Error('unexpected call');
  };

  const hostAdapter = createOrcaHostAdapter({ execFileImpl });
  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  const app = holder.get();

  // 1) createOrcaHostAdapter 预检超时 -> definiteNotSent (502 failed_not_sent)，绝不调用 send
  const preflightTimeoutRes = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c1'] },
  });
  assert.equal(preflightTimeoutRes.status, 502);
  assert.equal(preflightTimeoutRes.json.deliveryState, 'failed_not_sent');
  assert.equal(calls.filter(c => c.args[1] === 'send').length, 0);

  // 2) 重试同一失败批次但 send 超时（无 requestId）-> 202 unconfirmed，再次重试因缺回执被拦且不发出第 2 次 send
  showMode = 'ok';
  const resTimeout = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: preflightTimeoutRes.json.batchId },
  });
  assert.equal(resTimeout.status, 202);
  assert.equal(resTimeout.json.deliveryState, 'notified_unconfirmed');
  const sendCall1 = calls.find(c => c.args[1] === 'send');
  assert.ok(sendCall1);
  assert.ok(!sendCall1.args.includes('--retry-request'), '首次发送不得传 --retry-request');
  assert.ok(sendCall1.args[3].includes(`【批次号：${resTimeout.json.batchId}】`), '#303: 唤醒消息应显式附带【批次号：batchId】');
  assert.ok(sendCall1.args[3].includes('把标题改为左对齐'), '唤醒消息应包含人话修改摘要');
  assert.ok(sendCall1.args[3].includes('miyoo_get_changes'), '唤醒消息应引导使用 MiYoo MCP 工具');

  const dupNotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c1'] },
  });
  assert.equal(dupNotify.status, 409);
  assert.equal(dupNotify.json.code, 'UNCONFIRMED_BATCH_PENDING');

  const blindRetry = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: resTimeout.json.batchId },
  });
  assert.equal(blindRetry.status, 409);
  assert.equal(blindRetry.json.reason, 'receipt_missing');
  assert.equal(calls.filter(c => c.args[1] === 'send').length, 1, '缺失 requestId 时绝不能发出第二条消息');

  // 3) 确认风险并 supersede -> renotify，适配器返回真实格式 { result: { accepted: false, requestId } }，经生产写账本路径落盘后正常重放
  const viewMissing = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  sendMode = 'accepted-false';
  const supRenotify = await httpJson(app.origin + '/' + app.slug, '/api/changes/supersede', {
    method: 'POST',
    headers: { 'If-Match': `"${viewMissing.json.etag}"` },
    body: {
      batchId: resTimeout.json.batchId,
      confirmDuplicateRisk: true,
      renotify: true,
      serviceId: 'shop-web',
      itemIds: ['comment:c1'],
    },
  });
  assert.equal(supRenotify.status, 202);
  assert.equal(supRenotify.json.deliveryState, 'notified_unconfirmed');
  const prodBatchId = supRenotify.json.batchId;

  const deliveriesProd = await readAllDeliveryReceipts({ projectDir: env.projectDir, profileDir: env.profileDir });
  assert.equal(deliveriesProd[prodBatchId].requestId, 'orca-req-prod-777');
  assert.equal(deliveriesProd[prodBatchId].state, 'unconfirmed');

  sendMode = 'ok';
  const replay = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: prodBatchId },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.deliveryState, 'notified');
  const replayCall = calls.filter(c => c.args[1] === 'send').at(-1);
  const retryIdx = replayCall.args.indexOf('--retry-request');
  assert.ok(retryIdx > 0);
  assert.equal(replayCall.args[retryIdx + 1], 'orca-req-prod-777');

  // 4) 对 c2 走生产回执过期路径（先接单 prodBatchId，使 c2 作为下一批独立唤醒）：适配器返回 { ok: false, result: { requestId } } 落盘 -> retry 时宿主报 receipt expired -> 后续 retry 拒绝再发
  await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    agentId: 'agent-shop',
    trustedCaller: {
      agentId: 'agent-shop',
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
    },
    batchId: prodBatchId,
  });
  sendMode = 'ok-false-with-req';
  const expInit = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web', itemIds: ['comment:c2'] },
  });
  assert.equal(expInit.status, 202);
  const expBatchId = expInit.json.batchId;

  sendMode = 'replay-expired';
  const sendBeforeExpiredReplay = calls.filter(c => c.args[1] === 'send').length;
  const expiredRetry1 = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: expBatchId },
  });
  assert.equal(expiredRetry1.status, 409);
  assert.equal(expiredRetry1.json.reason, 'receipt_expired');
  assert.equal(calls.filter(c => c.args[1] === 'send').length, sendBeforeExpiredReplay + 1);

  const expiredRetry2 = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: expBatchId },
  });
  assert.equal(expiredRetry2.status, 409);
  assert.equal(expiredRetry2.json.reason, 'receipt_expired');
  assert.equal(calls.filter(c => c.args[1] === 'send').length, sendBeforeExpiredReplay + 1, '回执已过期后不得再发任何 send');

  const repoChangesRaw = await readFile(path.join(env.descDir, 'changes.json'), 'utf8');
  assert.ok(!repoChangesRaw.includes('orca_session_id:'));
  assert.ok(!repoChangesRaw.includes('orca-req-prod-777'));
});

test('[业务] H1 阶段状态机：预检抛错回退 failed_not_sent、双连击互斥 IN_FLIGHT、慢速 send 期间提前 ack 不被晚到结果回退、崩溃重启恢复', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c1', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '调整按钮边距', status: 'open' },
    ],
  });

  // 1) 预检抛错不得卡在 preparing，应自动回退为 failed_not_sent 且条目恢复 pending，随后重试可成功
  let phaseMode = 'preflight-throw';
  let sendCount = 0;
  let releaseSlowSend = null;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      if (phaseMode === 'preflight-throw') {
        throw Object.assign(new Error('preflight boom'), { code: 'ECONNREFUSED' });
      }
      if (phaseMode === 'preflight-timeout') {
        throw Object.assign(new Error('preflight timed out'), { code: 'ETIMEDOUT', killed: true });
      }
      return { ok: true, verified: true };
    },
    async send({ retryRequestId }) {
      sendCount += 1;
      if (phaseMode === 'slow-fail') {
        await new Promise(resolve => { releaseSlowSend = resolve; });
        throw Object.assign(new Error('late send failed'), { code: 'ETIMEDOUT', killed: true });
      }
      if (phaseMode === 'slow-ok') {
        await new Promise(resolve => { releaseSlowSend = resolve; });
        return { ok: true, accepted: true, requestId: `req-slow-${sendCount}`, retryRequestId };
      }
      return { ok: true, accepted: true, requestId: `req-${sendCount}`, retryRequestId };
    },
  };

  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  let app = holder.get();

  const errPreflight = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web' },
  });
  assert.equal(errPreflight.status, 502);
  assert.equal(errPreflight.json.deliveryState, 'failed_not_sent');
  assert.equal(sendCount, 0);

  const afterFailView = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const failedBatch = afterFailView.json.data.batches[0];
  assert.equal(failedBatch.status, 'delivery_failed');
  assert.equal(afterFailView.json.data.items[0].status, 'pending');
  assert.equal(afterFailView.json.data.items[0].activeBatchId, null);

  // 预检超时同样归类为 definiteNotSent（不进 unconfirmed），且可用 /retry 恢复发送
  phaseMode = 'preflight-timeout';
  const retryPreflightTimeout = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: failedBatch.batchId },
  });
  assert.equal(retryPreflightTimeout.status, 502);
  assert.equal(retryPreflightTimeout.json.deliveryState, 'failed_not_sent');
  assert.equal(sendCount, 0);

  // 2) 慢速 send（sending 阶段）中：并发双连击仅放行 1 次，且 Agent 提前 get/ack 后，晚到的 send 超时不能把 acked 回退为 unconfirmed/failed
  phaseMode = 'slow-fail';
  const slowReqPromise = httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web' },
  });

  // 等待进入 sending（send 已调用且挂起）
  for (let i = 0; i < 40 && !releaseSlowSend; i++) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(releaseSlowSend, '应已进入 hostAdapter.send 并挂起');

  const doubleClick = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web' },
  });
  assert.equal(doubleClick.status, 409);
  assert.equal(doubleClick.json.code, 'IN_FLIGHT');
  assert.equal(sendCount, 1);

  const midSending = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const sendingBatch = midSending.json.data.batches.find(b => b.status === 'sending');
  assert.ok(sendingBatch);

  const dupRetry = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: sendingBatch.batchId },
  });
  assert.equal(dupRetry.status, 409);
  assert.equal(dupRetry.json.code, 'IN_FLIGHT');

  const caller = { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' };
  const earlyGet = await agentGetChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: sendingBatch.batchId,
  });
  assert.equal(earlyGet.batch.batchId, sendingBatch.batchId);
  assert.equal(earlyGet.batch.items.length, 1);

  const earlyAck = await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: caller,
    batchId: sendingBatch.batchId,
    note: 'sending 期间提前接单',
  });
  assert.equal(earlyAck.status, 'acked');
  assert.equal(earlyAck.ackedCount, 1);

  // 释放晚到的 send 超时失败，验证批次保持 acked 而不被覆盖回 unconfirmed
  releaseSlowSend();
  releaseSlowSend = null;
  const slowRes = await slowReqPromise;
  assert.equal(slowRes.status, 200);
  assert.equal(slowRes.json.batch.status, 'acked');

  const afterLateSettle = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const settledBatch = afterLateSettle.json.data.batches.find(b => b.batchId === sendingBatch.batchId);
  assert.equal(settledBatch.status, 'acked');
  assert.equal(afterLateSettle.json.data.items[0].status, 'acked');

  // 3) 模拟进程崩溃：构造已绑定活动条目的 preparing / sending 批次（如真实进程中断），验证重启自愈批次与条目且绝不自动重发
  const annCrashPath = path.join(env.descDir, 'annotations.json');
  const annCrashDoc = JSON.parse(await readFile(annCrashPath, 'utf8'));
  annCrashDoc.items.push(
    { id: 'c-prep', scene: 'home', point: { x: 0.3, y: 0.3 }, text: '中断预检绑定项', status: 'open' },
    { id: 'c-send', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '中断发送绑定项', status: 'open' },
  );
  await writeFile(annCrashPath, JSON.stringify(annCrashDoc, null, 2));

  const changesPath = path.join(env.descDir, 'changes.json');
  const rawDoc = JSON.parse(await readFile(changesPath, 'utf8'));
  const expiredIso = '2026-01-01T00:00:00.000Z';
  rawDoc.items.push(
    {
      id: 'comment:c-prep',
      kind: 'comment',
      projectId: env.projectId,
      annotationId: 'c-prep',
      sceneId: 'home',
      serviceId: 'shop-web',
      status: 'notified',
      revision: 1,
      deliveredRevision: 0,
      pendingDeliveredRevision: 1,
      deliveredReplyCount: 0,
      hasUnverifiedFollowUp: false,
      activeBatchId: 'batch-crashed-preparing',
      handledBy: null,
      agentSummary: '',
      createdAt: expiredIso,
      updatedAt: expiredIso,
      verifiedAt: null,
      verifiedBy: null,
    },
    {
      id: 'comment:c-send',
      kind: 'comment',
      projectId: env.projectId,
      annotationId: 'c-send',
      sceneId: 'home',
      serviceId: 'shop-web',
      status: 'notified',
      revision: 1,
      deliveredRevision: 0,
      pendingDeliveredRevision: 1,
      deliveredReplyCount: 0,
      hasUnverifiedFollowUp: false,
      activeBatchId: 'batch-crashed-sending',
      handledBy: null,
      agentSummary: '',
      createdAt: expiredIso,
      updatedAt: expiredIso,
      verifiedAt: null,
      verifiedBy: null,
    },
  );
  rawDoc.batches.push(
    {
      batchId: 'batch-crashed-preparing',
      projectId: env.projectId,
      agentId: 'agent-shop',
      serviceId: 'shop-web',
      sceneIds: ['home'],
      status: 'preparing',
      payloadHash: 'a'.repeat(64),
      textHash: 'b'.repeat(64),
      deliveryState: 'preparing',
      ownerInstanceId: 'dead-instance-1',
      ownerPid: 999991,
      leaseExpiresAt: expiredIso,
      hasHostReceipt: false,
      frozenAt: expiredIso,
      updatedAt: expiredIso,
      frozenItems: [{ id: 'comment:c-prep', kind: 'comment', revision: 1, sceneId: 'home', annotationId: 'c-prep' }],
    },
    {
      batchId: 'batch-crashed-sending',
      projectId: env.projectId,
      agentId: 'agent-shop',
      serviceId: 'shop-web',
      sceneIds: ['home'],
      status: 'sending',
      payloadHash: 'c'.repeat(64),
      textHash: 'd'.repeat(64),
      deliveryState: 'sending',
      ownerInstanceId: 'dead-instance-2',
      ownerPid: 999992,
      leaseExpiresAt: expiredIso,
      sendingAt: expiredIso,
      hasHostReceipt: false,
      frozenAt: expiredIso,
      updatedAt: expiredIso,
      frozenItems: [{ id: 'comment:c-send', kind: 'comment', revision: 1, sceneId: 'home', annotationId: 'c-send' }],
    },
  );
  await writeFile(changesPath, JSON.stringify(rawDoc, null, 2));

  const sendBeforeRestart = sendCount;
  app = await holder.replace(await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  assert.equal(sendCount, sendBeforeRestart, '重启恢复绝不自动重发任何消息');

  const recoveredView = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  const recoveredPrep = recoveredView.json.data.batches.find(b => b.batchId === 'batch-crashed-preparing');
  const recoveredSend = recoveredView.json.data.batches.find(b => b.batchId === 'batch-crashed-sending');
  const prepItem = recoveredView.json.data.items.find(i => i.id === 'comment:c-prep');
  const sendItem = recoveredView.json.data.items.find(i => i.id === 'comment:c-send');
  assert.equal(recoveredPrep.status, 'delivery_failed');
  assert.equal(recoveredPrep.deliveryState, 'failed_not_sent');
  assert.equal(recoveredPrep.errorReason, 'interrupted_before_send');
  assert.equal(prepItem.status, 'pending');
  assert.equal(prepItem.activeBatchId, null);
  assert.equal(prepItem.pendingDeliveredRevision, null);

  assert.equal(recoveredSend.status, 'unconfirmed');
  assert.equal(recoveredSend.deliveryState, 'notified_unconfirmed');
  assert.equal(recoveredSend.errorReason, 'interrupted_during_send');
  assert.equal(sendItem.status, 'notified');
  assert.equal(sendItem.activeBatchId, 'batch-crashed-sending');
});

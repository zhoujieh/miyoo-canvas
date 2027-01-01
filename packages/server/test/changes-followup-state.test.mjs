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

test('[业务] #28 已处理专项：预检失败后处理评论，整批重试失效，补评与重启不复活，明确重开只生效一次', async t => {
  const annotations = ['first', 'second'].map(id => ({
    id, scene: 'home', point: { x: 0.3, y: 0.4 }, text: '原文-' + id, status: 'open',
  }));
  const env = await setupIsolatedProject(t, { annotations });
  let checks = 0;
  let sends = 0;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      if (++checks === 1) throw new Error('模拟离线');
      return { ok: true, verified: true };
    },
    async send() { return { ok: true, accepted: true, requestId: 'test-' + ++sends }; },
  };
  const launch = () => start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter });
  const holder = trackApp(t, await launch());
  const request = (suffix = '', options) => {
    const current = holder.get();
    return httpJson(current.origin + '/' + current.slug, '/api/changes' + suffix, options);
  };
  const view = async () => (await request()).json;
  const notify = () => request('/notify', { method: 'POST', body: {} });
  const update = async body => {
    const { origin, slug, controlToken } = holder.get();
    const base = origin + '/' + slug;
    const { json } = await httpJson(base, '/api/canvas');
    const response = await httpJson(base, '/api/annotations', {
      method: 'PATCH', headers: { 'X-Miyoo-Control-Token': controlToken, 'If-Match': '"' + json.etags.annotations + '"' }, body,
    });
    assert.equal(response.status, 200, response.text);
  };
  const status = (id, value) => update({ op: 'update', id, changes: { status: value } });
  const failed = await notify();
  assert.equal(failed.status, 502);
  assert.equal(failed.json.batch.frozenItems.length, 2);
  const retry = () => request('/retry', { method: 'POST', body: { batchId: failed.json.batchId } });
  await status('first', 'resolved');
  const blocked = await retry();
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'BATCH_SUPERSEDED');
  assert.deepEqual([checks, sends], [1, 0]);
  assert.equal((await view()).summary.deliverableCount, 1);
  await status('second', 'resolved');
  await update({ op: 'reply', id: 'first', reply: {
    id: 'reply-first', author: '测试', text: '仅补充说明', createdAt: '2026-12-12T00:00:00Z',
  } });
  await holder.replace(await launch());
  const closed = await view();
  assert.equal(closed.summary.remaining, 0);
  assert.equal(closed.summary.deliverableCount, 0);
  assert.equal(closed.summary.legacy, 2);
  assert.equal(closed.summary.verified, 0);
  assert.equal(closed.data.items[0].replies[0].text, '仅补充说明');
  assert.deepEqual(closed.data.batches[0].frozenItems, failed.json.batch.frozenItems);
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  assert.deepEqual([checks, sends], [1, 0]);

  const reopen = async () => request('', {
    method: 'PATCH', headers: { 'If-Match': '"' + (await view()).etag + '"' },
    body: { op: 'reopen', id: 'comment:first' },
  });
  const opened = await reopen();
  assert.equal(opened.status, 200);
  assert.equal(opened.json.summary.deliverableCount, 1);
  const revision = opened.json.data.items[0].revision;
  await holder.replace(await launch());
  assert.equal((await view()).summary.deliverableCount, 1);
  assert.equal((await reopen()).json.data.items[0].revision, revision);
  assert.equal((await retry()).json.code, 'BATCH_SUPERSEDED');
  const delivered = await notify();
  assert.equal(delivered.status, 200);
  assert.deepEqual(delivered.json.batch.frozenItems.map(i => i.id), ['comment:first']);
  assert.equal(delivered.json.batch.frozenItems[0].replies[0].text, '仅补充说明');
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  await status('first', 'resolved');
  assert.equal((await view()).summary.legacy, 2, '再次显式处理应撤销修改单重开标记');
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  assert.equal(sends, 1);
});

test('[业务] #28 已处理专项：预检中转已处理，旧批不可读，外部回滚不重开，显式标注重开后再次处理', async t => {
  const note = { id: 'race', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '核对金额', status: 'open' };
  const env = await setupIsolatedProject(t, { annotations: [note] });
  const external = status => writeFile(path.join(env.descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION, items: [{ ...note, status }],
  }));
  let sends = 0;
  let resolveDuringCheck = true;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      if (resolveDuringCheck) await external('resolved');
      return { ok: true, verified: true };
    },
    async send() { return { ok: true, accepted: true, requestId: 'test-' + ++sends }; },
  };
  const started = trackApp(t, await start({
    project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter,
  })).get();
  const origin = started.origin + '/' + started.slug;
  const view = async () => (await httpJson(origin, '/api/changes')).json;
  const notify = () => httpJson(origin, '/api/changes/notify', { method: 'POST', body: {} });
  const edit = async status => {
    const { json } = await httpJson(origin, '/api/canvas');
    const updated = await httpJson(origin, '/api/annotations', {
      method: 'PATCH', headers: { 'X-Miyoo-Control-Token': started.controlToken, 'If-Match': '"' + json.etags.annotations + '"' },
      body: { op: 'update', id: note.id, changes: { status } },
    });
    assert.equal(updated.status, 200, updated.text);
  };
  const preflight = await notify();
  assert.equal(preflight.json.deliveryState, 'failed_not_sent');
  assert.equal(preflight.json.summary.deliverableCount, 0);
  assert.equal(sends, 0);
  const caller = {
    projectDir: env.projectDir, profileDir: env.profileDir,
    trustedCaller: { agentId: 'agent-shop', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' },
  };
  await assert.rejects(agentGetChanges({ ...caller, batchId: preflight.json.batchId }), { code: 'BATCH_NOT_DISPATCHED' });
  resolveDuringCheck = false;
  await external('open');
  assert.equal((await view()).summary.legacy, 1);
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  await edit('open');
  const opened = await view();
  assert.equal(opened.summary.deliverableCount, 1);
  await edit('open');
  assert.equal((await view()).data.items[0].revision, opened.data.items[0].revision);
  await external('resolved');
  const retired = await view();
  assert.equal(retired.summary.remaining, 0);
  await external('open');
  assert.equal((await view()).summary.deliverableCount, 0);
  await edit('open');
  const beforeTransition = await view();
  await external('resolved');
  await edit('open');
  const afterTransition = await view();
  assert.ok(afterTransition.data.items[0].revision > beforeTransition.data.items[0].revision,
    '两次读取间先处理再显式重开也应使原版本失效');
  await external('resolved');
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  await external('open');
  assert.equal((await view()).summary.deliverableCount, 0, '即使通知被拒绝，已处理状态也应持久化');
  await edit('open');
  const delivered = await notify();
  assert.equal(sends, 1);
  const batchId = delivered.json.batchId;
  await agentAckChanges({ ...caller, batchId });
  await agentReportChanges({ ...caller, batchId, results: [{ id: 'comment:race', revision: delivered.json.batch.frozenItems[0].revision }] });
  const verified = await httpJson(origin, '/api/changes/verify', {
    method: 'POST', headers: { 'If-Match': '"' + (await view()).etag + '"' }, body: { itemIds: ['comment:race'] },
  });
  assert.equal(verified.status, 200);
  await edit('resolved');
  const history = await view();
  assert.equal(history.data.items[0].status, 'verified');
  assert.equal(history.data.items[0].verifiedAt, verified.json.data.items[0].verifiedAt);
  assert.equal(history.summary.verified, 1);
  assert.equal(history.summary.deliverableCount, 0);
  assert.equal(sends, 1);
});

for (const existing of [false, true]) {
  test(`[业务] #28 配置错配的 PATCH 不${existing ? '改写既有草稿' : '创建草稿'}，恢复正确配置后可写`, async t => {
    const env = await setupIsolatedProject(t);
    const other = await setupIsolatedProject(t);
    let calls = 0;
    const hostAdapter = {
      async inspectSession() { calls++; },
      async send() { calls++; },
    };
    const app = trackApp(t, await start({
      project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter,
    })).get();
    const file = path.join(env.descDir, 'changes.json');
    const profile = path.join(env.profileDir, 'profile.json');
    const original = await readFile(profile);
    const patchStyle = (etag, after) => httpJson(app.origin + '/' + app.slug, '/api/changes', {
      method: 'PATCH', headers: { 'If-Match': `"${etag ?? 'missing'}"` },
      body: {
        projectId: env.projectId, op: 'upsertStyle', sceneId: 'home', selector: '#buy',
        changes: [{ prop: 'borderRadius', before: '4px', after }],
      },
    });
    if (existing) assert.equal((await patchStyle(null, '8px')).status, 200);
    const before = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
    const bytes = existing ? await readFile(file) : null;
    await writeFile(profile, await readFile(path.join(other.profileDir, 'profile.json')));
    const rejected = await patchStyle(before.etag, '12px');
    assert.equal(rejected.status, 403);
    assert.equal(rejected.json.code, 'PROJECT_MISMATCH');
    assert.equal(calls, 0);
    if (existing) assert.deepEqual(await readFile(file), bytes);
    else await assert.rejects(readFile(file), { code: 'ENOENT' });
    await writeFile(profile, original);
    const restored = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
    assert.equal(restored.etag, before.etag);
    assert.deepEqual(restored.data.items, before.data.items);
    const saved = await patchStyle(before.etag, '16px');
    assert.equal(saved.status, 200);
    assert.equal(saved.json.data.items[0].after, '16px');
    assert.equal(calls, 0);
  });
}

test('#28 同画板两个页面的同选择器同属性是两条样式草稿，各自还原、各自归位，旧 id 数据继续沿用', async t => {
  const env = await setupIsolatedProject(t);
  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0 }));
  const app = holder.get();
  const patchStyle = async (route, change) => {
    const current = await httpJson(app.origin + '/' + app.slug, '/api/changes');
    return httpJson(app.origin + '/' + app.slug, '/api/changes', {
      method: 'PATCH',
      headers: { 'If-Match': `"${current.json.etag ?? 'missing'}"` },
      body: { op: 'upsertStyle', sceneId: 'home', route, selector: '.title', changes: [change] },
    });
  };
  const fontSize = (before, after) => ({ prop: 'fontSize', label: '字号', before, after });

  const first = await patchStyle('/entry', fontSize('16px', '20px'));
  assert.equal(first.status, 200);
  const second = await patchStyle('/detail?id=1', fontSize('12px', '14px'));
  assert.equal(second.status, 200);
  const styleItems = second.json.data.items.filter(item => item.kind === 'style');
  assert.equal(styleItems.length, 2);
  assert.deepEqual(styleItems.map(item => item.route), ['/entry', '/detail?id=1']);
  assert.deepEqual(styleItems.map(item => item.before), ['16px', '12px']);
  assert.equal(new Set(styleItems.map(item => item.id)).size, 2);
  // 先到的页面沿用旧版 id，后到的页面追加路由后缀。
  assert.equal(styleItems[0].id, 'style:home::.title::fontSize');

  // 同一页面再改只更新自己的那一条。
  const again = await patchStyle('/detail?id=1', fontSize('12px', '18px'));
  const afterAgain = again.json.data.items.filter(item => item.kind === 'style');
  assert.equal(afterAgain.length, 2);
  assert.deepEqual(afterAgain.map(item => item.after), ['20px', '18px']);
  assert.equal(afterAgain[1].revision, 2);

  // 调回原值只移除该页面的未发草稿，另一页保留。
  const revertedDetail = await patchStyle('/detail?id=1', fontSize('12px', '12px'));
  const remaining = revertedDetail.json.data.items.filter(item => item.kind === 'style');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].route, '/entry');
  assert.equal(remaining[0].after, '20px');

  // 另一页面回来再改，仍能和旧 id 的条目并存且不重复创建。
  await patchStyle('/detail?id=1', fontSize('12px', '15px'));
  const rewrite = await patchStyle('/detail?id=1', fontSize('12px', '16px'));
  const finalItems = rewrite.json.data.items.filter(item => item.kind === 'style');
  assert.equal(finalItems.length, 2);
  assert.deepEqual(finalItems.map(item => [item.route, item.after]), [['/entry', '20px'], ['/detail?id=1', '16px']]);
});

test('[业务] #28 非入口页的属性补评带路由时命中原页面条目，不覆盖入口页也不新建条目', async t => {
  const env = await setupIsolatedProject(t);
  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0 }));
  const app = holder.get();
  const patchStyle = async (route, change, note) => {
    const current = await httpJson(app.origin + '/' + app.slug, '/api/changes');
    return httpJson(app.origin + '/' + app.slug, '/api/changes', {
      method: 'PATCH',
      headers: { 'If-Match': `"${current.json.etag ?? 'missing'}"` },
      body: { op: 'upsertStyle', sceneId: 'home', route, selector: '.title', changes: [change], ...(note === undefined ? {} : { note }) },
    });
  };
  const size = (before, after) => ({ prop: 'fontSize', label: '字号', before, after });
  await patchStyle('/entry', size('16px', '20px'), '入口页标题');
  const second = await patchStyle('/detail?id=1', size('12px', '14px'), '详情页标题');
  const [entry, detail] = second.json.data.items.filter(item => item.kind === 'style');
  assert.notEqual(entry.id, detail.id);

  const reply = await patchStyle(detail.route, size(detail.before, detail.after), detail.note + '\n再大一点');
  const items = reply.json.data.items.filter(item => item.kind === 'style');
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(item => [item.id, item.route, item.note]), [
    [entry.id, '/entry', '入口页标题'],
    [detail.id, '/detail?id=1', '详情页标题\n再大一点'],
  ]);
});

test('[业务] #38 profile.id 与项目 ID 不一致时 /api/status 报出诊断且控制台有记录，画布仍可加载', async t => {
  const env = await setupIsolatedProject(t);
  const other = await setupIsolatedProject(t, { projectName: 'other-status-proj' });
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0 })).get();
  const profileFile = path.join(env.profileDir, 'profile.json');
  const original = await readFile(profileFile);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  t.after(() => { console.warn = origWarn; });

  // 一致时无 PROJECT_MISMATCH 诊断，/api/changes 正常返回 200
  const okStatus = await httpJson(app.origin + '/' + app.slug, '/api/status');
  assert.equal(okStatus.status, 200);
  assert.equal(okStatus.json.diagnostics.some(item => item.code === 'PROJECT_MISMATCH'), false);
  const okChanges = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(okChanges.status, 200);
  assert.equal(warnings.length, 0);

  // 替换为其他项目的 profile.json 后，/api/status 给出明确诊断且控制台有记录
  await writeFile(profileFile, await readFile(path.join(other.profileDir, 'profile.json')));
  const mismatchStatus = await httpJson(app.origin + '/' + app.slug, '/api/status');
  assert.equal(mismatchStatus.status, 200);
  const mismatch = mismatchStatus.json.diagnostics.find(item => item.code === 'PROJECT_MISMATCH');
  assert.ok(mismatch, 'diagnostics 应包含 PROJECT_MISMATCH');
  assert.equal(mismatch.level, 'warning');
  assert.equal(mismatch.path, '/profile.json/id');
  assert.match(mismatch.message, new RegExp(other.projectId));
  assert.match(mismatch.message, new RegExp(env.projectId));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(other.projectId));
  assert.match(warnings[0], new RegExp(env.projectId));

  // 重复轮询 /api/status 不刷屏控制台
  await httpJson(app.origin + '/' + app.slug, '/api/status');
  assert.equal(warnings.length, 1);

  // /api/changes 被拒绝，但 /api/canvas 仍返回 200 保持画布可见
  const badChanges = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(badChanges.status, 403);
  assert.equal(badChanges.json.code, 'PROJECT_MISMATCH');
  const canvasRes = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
  assert.equal(canvasRes.status, 200);
  assert.ok(canvasRes.json.canvas?.scenes?.length > 0);

  // 恢复一致后诊断消失
  await writeFile(profileFile, original);
  const restoredStatus = await httpJson(app.origin + '/' + app.slug, '/api/status');
  assert.equal(restoredStatus.status, 200);
  assert.equal(restoredStatus.json.diagnostics.some(item => item.code === 'PROJECT_MISMATCH'), false);
  const restoredChanges = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  assert.equal(restoredChanges.status, 200);
});

test('[业务] #71 统一四态模型、唯一结构化字段与 sessionId 隐私边界', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c-u1', scene: 'home', point: { x: 0.25, y: 0.35 }, text: '标题左对齐', status: 'open' },
    ],
  });
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { return { ok: true, accepted: true, requestId: 'orca-u-1' }; },
  };
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter })).get();
  const changesFile = path.join(env.descDir, 'changes.json');

  // 1) 待发送态
  const patchRes = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '#hero-cta',
      changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
    },
  });
  assert.equal(patchRes.status, 200);
  const styleItem = patchRes.json.data.items.find(i => i.kind === 'style');
  const commentItem = patchRes.json.data.items.find(i => i.kind === 'comment');
  assert.equal(styleItem.unifiedState, 'pending');
  assert.equal(styleItem.unifiedLabel, '待发送');
  assert.equal(styleItem.boardId, 'home');
  assert.equal(styleItem.anchorInfo.selector, '#hero-cta');
  assert.equal(styleItem.batch, null);
  assert.equal(commentItem.unifiedState, 'pending');
  assert.deepEqual(patchRes.json.summary.unifiedCounts, {
    pending: 2,
    queued: 0,
    processing: 0,
    awaiting_verify: 0,
    verified: 0,
  });

  // 2) 单条直发后 -> queued（排队中），可撤回，且响应与仓内文件绝不泄露 sessionId
  const notifyRes = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: [commentItem.id] },
  });
  assert.equal(notifyRes.status, 200);
  const queuedComment = notifyRes.json.data.items.find(i => i.id === commentItem.id);
  const stillPendingStyle = notifyRes.json.data.items.find(i => i.id === styleItem.id);
  assert.equal(queuedComment.unifiedState, 'queued');
  assert.equal(queuedComment.unifiedLabel, '排队中');
  assert.equal(queuedComment.batch.recallable, true);
  assert.equal(queuedComment.agent.agentId, 'agent-shop');
  assert.equal(stillPendingStyle.unifiedState, 'pending');
  assert.deepEqual(notifyRes.json.summary.unifiedCounts, {
    pending: 1,
    queued: 1,
    processing: 0,
    awaiting_verify: 0,
    verified: 0,
  });
  assert.ok(!JSON.stringify(notifyRes.json).includes('orca_session_id:'));
  assert.ok(!(await readFile(changesFile, 'utf8')).includes('orca_session_id:'));

  // 3) acked -> processing（处理中），不可撤回
  await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: {
      agentId: 'agent-shop',
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
    },
    batchId: notifyRes.json.batchId,
  });
  const processingView = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const procComment = processingView.data.items.find(i => i.id === commentItem.id);
  assert.equal(procComment.unifiedState, 'processing');
  assert.equal(procComment.unifiedLabel, '处理中');
  assert.equal(procComment.batch.recallable, false);

  // 4) reported -> awaiting_verify（待验证）
  await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: {
      agentId: 'agent-shop',
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
    },
    batchId: notifyRes.json.batchId,
    results: [{ id: commentItem.id, revision: procComment.revision, summary: '已对齐' }],
  });
  const awaitingView = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  assert.equal(awaitingView.data.items.find(i => i.id === commentItem.id).unifiedState, 'awaiting_verify');

  // 5) verify -> verified（已验证）
  const verifyRes = await httpJson(app.origin + '/' + app.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${awaitingView.etag}"` },
    body: { itemIds: [commentItem.id] },
  });
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.json.data.items.find(i => i.id === commentItem.id).unifiedState, 'verified');
  assert.equal(verifyRes.json.summary.unifiedCounts.verified, 1);
  assert.equal(verifyRes.json.summary.unifiedCounts.pending, 1);
});

test('[业务] #71 连续直发：未接单前合并入待接单批次不重复唤醒，已接单后排队下一批且禁传 now', async t => {
  const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c1', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '第一条评论', status: 'open' },
      { id: 'c2', scene: 'home', point: { x: 0.3, y: 0.3 }, text: '第二条评论', status: 'open' },
      { id: 'c3', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '第三条评论', status: 'open' },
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
      return { ok: true, accepted: true, requestId: `orca-q-${sends.length}` };
    },
  };
  const app = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter })).get();

  // 第 1 次直发 -> 创建 batch1 并唤醒一次
  const first = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:c1'] },
  });
  assert.equal(first.status, 200);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].now, true);
  const batch1Id = first.json.batchId;

  // Agent 尚未 ack，第 2 次直发 -> 合并进 batch1，跳过重复唤醒，账本 payloadHash 同步更新
  const second = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:c2'] },
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.merged, true);
  assert.equal(second.json.wakeupSkipped, true);
  assert.equal(second.json.batchId, batch1Id);
  assert.equal(sends.length, 1, '未 ack 前同会话合并入队不应重复唤醒');
  assert.deepEqual(second.json.batch.frozenItems.map(i => i.id), ['comment:c1', 'comment:c2']);
  const deliveries = await readAllDeliveryReceipts({ projectDir: env.projectDir, profileDir: env.profileDir });
  assert.equal(deliveries[batch1Id].payloadHash, second.json.batch.payloadHash);

  // Agent 接单 batch1，收到合并后的全部 2 条
  const ack1 = await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: { agentId: 'agent-shop', sessionId },
    batchId: batch1Id,
  });
  assert.equal(ack1.ackedCount, 2);
  assert.deepEqual(ack1.items.map(i => i.id), ['comment:c1', 'comment:c2']);

  // Agent 已在处理中，第 3 次直发 -> 新建 batch2 排队，并强制 now: false 避免打断当前轮
  const third = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { itemIds: ['comment:c3'] },
  });
  assert.equal(third.status, 200);
  assert.notEqual(third.json.batchId, batch1Id);
  assert.equal(sends.length, 2);
  assert.equal(sends[1].now, false, 'Agent 处理中时后续直发严禁传 now: true 打断当前工作');
  const batch2Id = third.json.batchId;

  // 完成 batch1 时回传待处理下一批提示，顺畅接力 batch2
  const report1 = await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: { agentId: 'agent-shop', sessionId },
    batchId: batch1Id,
    results: [
      { id: 'comment:c1', revision: 1, summary: '完成1' },
      { id: 'comment:c2', revision: 1, summary: '完成2' },
    ],
  });
  assert.equal(report1.pendingBatchCount, 1);
  assert.deepEqual(report1.nextBatchIds, [batch2Id]);
  const got2 = await agentGetChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: { agentId: 'agent-shop', sessionId },
    batchId: batch2Id,
  });
  assert.deepEqual(got2.batch.items.map(i => i.id), ['comment:c3']);
});

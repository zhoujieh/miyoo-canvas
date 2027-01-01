import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { cleanMcpEnv, httpJson, launchMcp, ownerFixture } from './helpers/mcp-changes-harness.mjs';

test('[MCP] #71 stdio MCP：未接单合并入队、接单后连发排队（now:false）、全量撤回拒读及完成后接力下一批', { timeout: 20000 }, async t => {
  const fixture = await ownerFixture(t);
  const { project, projectId, profile, home, source, sessionId, agentId } = fixture;
  await writeFile(source, JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [
      { id: 'c1', scene: 'cart', point: { x: 0.2, y: 0.3 }, text: '注释一', status: 'open' },
      { id: 'c2', scene: 'cart', point: { x: 0.4, y: 0.5 }, text: '注释二', status: 'open' },
      { id: 'c3', scene: 'cart', point: { x: 0.6, y: 0.7 }, text: '注释三', status: 'open' },
    ],
  }));

  const sends = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send(args) {
      sends.push({ now: args.now, text: args.text });
      return { ok: true, accepted: true, requestId: 'mcp-71-' + sends.length };
    },
  };
  const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
    '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
  const notify = itemIds => httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { projectId, itemIds },
  });

  // 1) 连续直发 c1 与 c2（均未 ack）-> 合并入同一批次，仅唤醒 1 次
  const first = await notify(['comment:c1']);
  assert.equal(first.status, 200);
  const batch1 = first.json.batchId;
  const merged = await notify(['comment:c2']);
  assert.equal(merged.status, 200);
  assert.equal(merged.json.batchId, batch1);
  assert.equal(merged.json.merged, true);
  assert.equal(sends.length, 1);

  // 2) 未接单前撤回 c2，MCP 读取仅见 c1；接单后返回 items 列表
  const recalled = await httpJson(app.origin + '/' + app.slug, '/api/changes/recall', {
    method: 'POST',
    headers: { 'If-Match': `"${merged.json.etag}"` },
    body: { itemIds: ['comment:c2'] },
  });
  assert.equal(recalled.status, 200);
  const got1 = await mcp.tool('miyoo_get_changes', { batchId: batch1 });
  assert.deepEqual(got1.batch.items.map(i => i.id), ['comment:c1']);
  const ack1 = await mcp.tool('miyoo_ack_changes', { batchId: batch1 });
  assert.equal(ack1.ackedCount, 1);
  assert.deepEqual(ack1.items.map(i => i.id), ['comment:c1']);

  // 3) 处理中连发 c2 与 c3 -> 形成排队 batch2（未 ack 前合并 c2+c3），且绝不传 now: true
  const queued2 = await notify(['comment:c2']);
  assert.equal(queued2.status, 200);
  const batch2 = queued2.json.batchId;
  assert.notEqual(batch2, batch1);
  assert.equal(sends.length, 2);
  assert.equal(sends[1].now, false);
  const queued2Merge = await notify(['comment:c3']);
  assert.equal(queued2Merge.json.batchId, batch2);
  assert.equal(queued2Merge.json.merged, true);
  assert.equal(sends.length, 2);

  // 4) 完成 batch1 后返回 nextBatchIds=[batch2]，顺畅接力完成 batch2
  const report1 = await mcp.tool('miyoo_report_changes', {
    batchId: batch1,
    results: [{ id: 'comment:c1', revision: 1, summary: '完成 c1' }],
  });
  assert.equal(report1.pendingBatchCount, 1);
  assert.deepEqual(report1.nextBatchIds, [batch2]);

  const got2 = await mcp.tool('miyoo_get_changes', { batchId: batch2 });
  assert.deepEqual(got2.batch.items.map(i => i.id), ['comment:c2', 'comment:c3']);
  const ack2 = await mcp.tool('miyoo_ack_changes', { batchId: batch2 });
  assert.equal(ack2.ackedCount, 2);
  const report2 = await mcp.tool('miyoo_report_changes', {
    batchId: batch2,
    results: [
      { id: 'comment:c2', revision: 1, summary: '完成 c2' },
      { id: 'comment:c3', revision: 1, summary: '完成 c3' },
    ],
  });
  assert.equal(report2.pendingBatchCount, 0);
  assert.deepEqual(report2.nextBatchIds, []);

  // 5) 全量撤回一个未接单批次后，MCP get/ack 均以 BATCH_SUPERSEDED 拒绝
  const { json: preReopenView } = await httpJson(app.origin + '/' + app.slug, '/api/changes');
  await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${preReopenView.etag}"` },
    body: { op: 'reopen', id: 'comment:c1' },
  });
  const batch3Res = await notify(['comment:c1']);
  const batch3 = batch3Res.json.batchId;
  await httpJson(app.origin + '/' + app.slug, '/api/changes/recall', {
    method: 'POST',
    headers: { 'If-Match': `"${batch3Res.json.etag}"` },
    body: { itemIds: ['comment:c1'] },
  });
  const deniedGet = await mcp.tool('miyoo_get_changes', { batchId: batch3 }, { fail: true });
  assert.match(deniedGet, /BATCH_SUPERSEDED|废止/);
});

test('[MCP] #71 M1/S3 MCP 端到端：get 后直发新建排队批次，payloadHash 冲突返回最新 items 后重读接单', { timeout: 20000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-71-m1-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = path.join(root, 'miyoo-home');
  const project = path.join(root, 'repo');
  const desc = path.join(project, 'canvas');
  const projectId = projectIdFor(project);
  const profile = path.join(home, 'projects', projectId);
  const sessionId = 'orca_session_id:dddd4444-5555-4666-8777-888899990000';
  const agentId = 'agent-cart';

  await Promise.all([mkdir(desc, { recursive: true }), mkdir(profile, { recursive: true })]);
  await writeFile(path.join(profile, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'M1 测试项目',
    services: [{ id: 'web', origin: 'http://127.0.0.1:4192' }],
    'x-agent-bindings': {
      defaultAgent: { agentId, label: '购物车 Agent', host: 'orca', sessionId },
    },
  }));
  await writeFile(path.join(desc, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'M1 画布',
    scenes: [{ id: 'cart', title: '购物车', source: { kind: 'url', service: 'web', path: '/cart' } }],
  }));
  await writeFile(path.join(desc, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [
      { id: 'm1', scene: 'cart', point: { x: 0.2, y: 0.2 }, text: '注释 1', status: 'open' },
      { id: 'm2', scene: 'cart', point: { x: 0.4, y: 0.4 }, text: '注释 2', status: 'open' },
      { id: 'm3', scene: 'cart', point: { x: 0.6, y: 0.6 }, text: '注释 3', status: 'open' },
    ],
  }));

  const sends = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send(args) {
      sends.push({ now: args.now, text: args.text });
      return { ok: true, accepted: true, requestId: 'mcp-m1-' + sends.length };
    },
  };
  const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });

  const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
    '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
  const notify = itemIds => httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { projectId, itemIds },
  });

  // 1) 直发 m1 -> MCP get 读走 -> 再次直发 m2 不再合并进 batch1，新建 batch2 (now: false)
  const n1 = await notify(['comment:m1']);
  assert.equal(n1.status, 200);
  const batch1 = n1.json.batchId;
  assert.doesNotMatch(sends[0].text, /共\s*\d+\s*项/);

  const got1 = await mcp.tool('miyoo_get_changes', { batchId: batch1 });
  assert.deepEqual(got1.batch.items.map(i => i.id), ['comment:m1']);

  const n2 = await notify(['comment:m2']);
  assert.equal(n2.status, 200);
  const batch2 = n2.json.batchId;
  assert.notEqual(batch2, batch1);
  assert.equal(n2.json.queued, true);
  assert.equal(n2.json.wakeupSkipped, true);
  assert.equal(sends.length, 1);
  assert.equal(n2.json.batch.dispatchOptions.now, false);

  // 2) batch1 用 payloadHash 接单仅含 m1，完成后 nextBatchIds 返回 [batch2]
  const ack1 = await mcp.tool('miyoo_ack_changes', {
    batchId: batch1,
    payloadHash: got1.batch.payloadHash,
  });
  assert.deepEqual(ack1.items.map(i => i.id), ['comment:m1']);
  const rep1 = await mcp.tool('miyoo_report_changes', {
    batchId: batch1,
    results: [{ id: 'comment:m1', revision: 1, summary: '完成 m1' }],
  });
  assert.deepEqual(rep1.nextBatchIds, [batch2]);

  // 3) batch2 在未 get 前又合并了 m3，若传旧 payloadHash 接单则 409 返回最新 items，重读后接单成功
  const staleHash2 = n2.json.batch.payloadHash;
  const merged2 = await notify(['comment:m3']);
  assert.equal(merged2.json.batchId, batch2);
  assert.equal(merged2.json.merged, true);

  const conflictRaw = await mcp.tool('miyoo_ack_changes', {
    batchId: batch2,
    payloadHash: staleHash2,
  }, { fail: true });
  const conflict = JSON.parse(conflictRaw);
  assert.equal(conflict.code, 'BATCH_PAYLOAD_CHANGED');
  assert.equal(conflict.payloadHash, merged2.json.batch.payloadHash);
  assert.deepEqual(conflict.items.map(i => i.id), ['comment:m2', 'comment:m3']);

  const got2 = await mcp.tool('miyoo_get_changes', { batchId: batch2 });
  const ack2 = await mcp.tool('miyoo_ack_changes', {
    batchId: batch2,
    payloadHash: got2.batch.payloadHash,
  });
  assert.equal(ack2.ackedCount, 2);
  assert.deepEqual(ack2.items.map(i => i.id), ['comment:m2', 'comment:m3']);
});

test('[MCP] #7 MCP get/ack 与直发唤醒为共享样式条目实时附加 sharedGuidance，单元素条目不含该字段', { timeout: 20000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-shared-guidance-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = path.join(root, 'miyoo-home');
  const project = path.join(root, 'repo');
  const desc = path.join(project, 'canvas');
  const projectId = projectIdFor(project);
  const profile = path.join(home, 'projects', projectId);
  const sessionId = 'orca_session_id:eeee5555-6666-4777-8888-999900001111';
  const agentId = 'agent-shared-style';

  await Promise.all([mkdir(desc, { recursive: true }), mkdir(profile, { recursive: true })]);
  await writeFile(path.join(profile, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: '共享样式测试项目',
    services: [{ id: 'web', origin: 'http://127.0.0.1:4193' }],
    'x-agent-bindings': {
      defaultAgent: { agentId, label: '共享样式 Agent', host: 'orca', sessionId },
    },
  }));
  await writeFile(path.join(desc, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '共享样式画布',
    scenes: [
      { id: 'cart', title: '购物车', source: { kind: 'url', service: 'web', path: '/cart' } },
      { id: 'home', title: '首页', source: { kind: 'url', service: 'web', path: '/home' } },
    ],
  }));

  const sends = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send(args) {
      sends.push({ text: args.text });
      return { ok: true, accepted: true, requestId: 'mcp-shared-' + sends.length };
    },
  };
  const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });

  const initial = (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const sharedRes = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': initial.etag ? `"${initial.etag}"` : '"missing"' },
    body: {
      op: 'upsertStyle',
      sceneId: 'cart',
      route: '/cart',
      serviceId: 'web',
      selector: '.card:nth-child(1)',
      scopeMode: 'rule',
      ruleSelector: '.card',
      affectedCount: 4,
      affectedScenes: ['cart', 'home'],
      changes: [{ prop: 'borderRadius', label: '圆角', before: '8px', after: '16px' }],
      note: '圆角统一调整',
    },
  });
  assert.equal(sharedRes.status, 200);

  const singleRes = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${sharedRes.json.etag}"` },
    body: {
      op: 'upsertStyle',
      sceneId: 'cart',
      route: '/cart',
      serviceId: 'web',
      selector: '#hero-title',
      scopeMode: 'single',
      changes: [{ prop: 'color', label: '文字颜色', before: '#111111', after: '#222222' }],
    },
  });
  assert.equal(singleRes.status, 200);

  const itemIds = singleRes.json.data.items.map(item => item.id);
  const notified = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { projectId, itemIds },
  });
  assert.equal(notified.status, 200);
  const batchId = notified.json.batchId;

  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /改共享源头/);
  assert.match(sends[0].text, /miyoo_get_changes/);

  const persisted = JSON.parse(await readFile(path.join(desc, 'changes.json'), 'utf8'));
  for (const item of persisted.items) {
    assert.equal('sharedGuidance' in item, false);
  }
  for (const fi of persisted.batches[0].frozenItems) {
    assert.equal('sharedGuidance' in fi, false);
  }

  const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
    '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));

  const got = await mcp.tool('miyoo_get_changes', { batchId });
  const gotShared = got.batch.items.find(item => item.scopeMode === 'rule');
  const gotSingle = got.batch.items.find(item => item.scopeMode === 'single');
  assert.ok(gotShared);
  assert.ok(gotSingle);
  assert.match(gotShared.sharedGuidance, /改共享源头/);
  assert.match(gotShared.sharedGuidance, /\.card/);
  assert.match(gotShared.sharedGuidance, /4/);
  assert.match(gotShared.sharedGuidance, /cart、home/);
  assert.match(gotShared.sharedGuidance, /若备注\/说明要求只改这一个，以说明为准/);
  assert.equal(gotShared.note, '圆角统一调整');
  assert.equal('sharedGuidance' in gotSingle, false);

  const acked = await mcp.tool('miyoo_ack_changes', {
    batchId,
    payloadHash: got.batch.payloadHash,
  });
  const ackShared = acked.items.find(item => item.scopeMode === 'rule');
  const ackSingle = acked.items.find(item => item.scopeMode === 'single');
  assert.equal(ackShared.sharedGuidance, gotShared.sharedGuidance);
  assert.equal('sharedGuidance' in ackSingle, false);
});

test('[MCP] #105 阶段2：MCP 工具不传 batchId/agentId 时按会话身份自动定位待处理批次', { timeout: 20000 }, async t => {
  const { project, projectId, profile, home, sessionId, agentId } = await ownerFixture(t);
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { return { ok: true, accepted: true, requestId: 'req-auto-1' }; },
  };
  const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });

  const notified = await httpJson(app.origin + '/' + app.slug, '/api/changes/notify', {
    method: 'POST',
    body: { projectId },
  });
  assert.equal(notified.status, 200);
  const expectedBatchId = notified.json.batchId;

  const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
    '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));

  const got = await mcp.tool('miyoo_get_changes', {});
  assert.equal(got.batches.length, 1);
  assert.equal(got.batches[0].batchId, expectedBatchId);
  const item = got.batches[0].items[0];

  const acked = await mcp.tool('miyoo_ack_changes', {});
  assert.equal(acked.batchId, expectedBatchId);
  assert.equal(acked.ackedCount, 1);

  const reported = await mcp.tool('miyoo_report_changes', {
    results: [{ id: item.id, revision: item.revision, summary: '已按会话自动定位完成' }],
  });
  assert.equal(reported.batchId, expectedBatchId);
  assert.deepEqual(reported.applied, [item.id]);
});

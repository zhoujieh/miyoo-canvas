import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../server/project-location.mjs';
import { start } from '../../server/server.mjs';

const mcpEntry = fileURLToPath(new URL('../server.mjs', import.meta.url));

function launchMcp(t, cli, env) {
  const child = spawn(process.execPath, [mcpEntry, ...cli], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) reject(new Error(`MCP 异常退出 ${code}: ${stderr}`));
    pending.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const handler = pending.get(packet.id);
    if (!handler) return;
    pending.delete(packet.id);
    handler.resolve(packet);
  });
  t.after(async () => {
    child.stdin.end();
    const [code] = await exited;
    assert.equal(code, 0, stderr);
  });

  async function rpc(method, params) {
    const id = ++serial;
    const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return result;
  }

  async function tool(name, args, { fail = false } = {}) {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    assert.equal(error, undefined);
    assert.equal(Boolean(result.isError), fail, result.content[0].text);
    const text = result.content[0].text;
    return fail ? text : JSON.parse(text);
  }

  return { rpc, tool };
}

function httpJson(origin, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(origin);
    const req = http.request({
      host: '127.0.0.1',
      port: Number(parsed.port),
      path: pathname,
      method,
      headers: {
        Host: parsed.host,
        ...(method !== 'GET' && { Origin: origin }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

test('隔离端到端验收：项目隔离、未送出草稿拒读、假宿主唤醒驱动 MCP get/ack/report、冻结边界、返修新补评与过期回执保护、人工专属验证', { timeout: 20000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-changes-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const miyooHome = path.join(root, 'miyoo-home');
  const projectA = path.join(root, 'proj-a');
  const projectB = path.join(root, 'proj-b');
  const descA = path.join(projectA, 'canvas');
  const descB = path.join(projectB, 'canvas');
  const projectIdA = projectIdFor(projectA);
  const projectIdB = projectIdFor(projectB);
  const profileDirA = path.join(miyooHome, 'projects', projectIdA);
  const profileDirB = path.join(miyooHome, 'projects', projectIdB);

  await Promise.all([
    mkdir(descA, { recursive: true }),
    mkdir(descB, { recursive: true }),
    mkdir(profileDirA, { recursive: true }),
    mkdir(profileDirB, { recursive: true }),
  ]);

  await writeFile(path.join(descA, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '项目 A',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'url', service: 'web-a', path: '/' } }],
  }));
  await writeFile(path.join(descA, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'c-a1',
      scene: 'home',
      point: { x: 0.3, y: 0.4 },
      text: '卡片圆角改大到 12px',
      author: 'Designer',
      createdAt: '2026-12-11T09:00:00.000Z',
      status: 'open',
      'x-attachments': [{ id: 'img-1', kind: 'image', name: 'ref.png', mime: 'image/png', size: 80 }],
    }],
  }));
  await writeFile(path.join(profileDirA, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectIdA,
    name: '项目 A',
    services: [{ id: 'web-a', origin: 'http://127.0.0.1:4175' }],
    'x-agent-bindings': {
      defaultAgent: {
        agentId: 'agent-a',
        label: 'A 项目 Agent',
        host: 'orca',
        sessionId: 'orca_session_id:12345678-1234-4123-8123-123456789012',
      },
      services: {
        'term-svc': {
          agentId: 'agent-term',
          kind: 'terminal',
          host: 'orca',
          sessionId: 'orca_session_id:22345678-1234-4123-8123-123456789012',
        },
      },
    },
  }));

  await writeFile(path.join(descB, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '项目 B',
    scenes: [{ id: 'home', title: '首页 B', source: { kind: 'placeholder' } }],
  }));
  await writeFile(path.join(profileDirB, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectIdB,
    'x-agent-bindings': {
      defaultAgent: {
        agentId: 'agent-b',
        label: 'B 项目 Agent',
        host: 'orca',
        sessionId: 'orca_session_id:87654321-1234-4123-8123-123456789012',
      },
    },
  }));

  const wakeups = [];
  const fakeHostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send({ sessionId, text, retryRequestId }) {
      assert.equal(retryRequestId, null, '初次通知绝不传 retryRequestId');
      wakeups.push({ sessionId, text });
      return { ok: true, accepted: true, requestId: `req-${wakeups.length}` };
    },
  };

  let appA = await start({ project: projectA, profile: profileDirA, port: 0, hostAdapter: fakeHostAdapter });
  const closeA = async () => {
    if (appA) {
      appA.server.closeAllConnections();
      await appA.close();
      appA = null;
    }
  };
  t.after(closeA);

  const childEnv = { ...process.env, MIYOO_HOME: miyooHome };
  const mcpA = launchMcp(t, ['--project', projectA, '--server', appA.origin], childEnv);
  await mcpA.rpc('initialize', { protocolVersion: '2025-11-25' });

  // 1) 在画布添加未送出的样式草稿：未点击「通知 Agent 修改」前不可读取
  const draftPatch = await httpJson(appA.origin, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '.card',
      changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
    },
  });
  assert.equal(draftPatch.status, 200);

  const unreadGet = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-a' });
  assert.deepEqual(unreadGet.batches, [], '未通知前绝不可读到任何待改草稿');

  // 2) 错误项目、未绑定 Agent、终端 Agent、跨项目 Agent 均被拒绝
  const errWrongProj = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-a', projectId: projectIdB }, { fail: true });
  assert.match(errWrongProj, /不一致|匹配/);

  const errUnbound = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-stranger' }, { fail: true });
  assert.match(errUnbound, /未绑定/);

  const errTerminal = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-term' }, { fail: true });
  assert.match(errTerminal, /终端/);

  const errCrossAgent = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-b' }, { fail: true });
  assert.match(errCrossAgent, /未绑定/);

  // 3) 触发「通知 Agent 修改」并验证：宿主唤醒仅传 batchId 引用；未 ack 前仍为 notified；ack 后变 acked
  const notify1 = await httpJson(appA.origin, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'web-a' },
  });
  assert.equal(notify1.status, 200);
  const batch1Id = notify1.json.batchId;
  assert.equal(wakeups.length, 1);
  assert.ok(wakeups[0].text.includes(batch1Id));
  assert.ok(!wakeups[0].text.includes('卡片圆角改大到 12px'));

  const beforeAckView = await httpJson(appA.origin, '/api/changes');
  assert.equal(beforeAckView.json.summary.notified, 2);
  assert.equal(beforeAckView.json.summary.acked, 0);

  const got1 = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-a', batchId: batch1Id });
  assert.equal(got1.batch.items.length, 2);
  const frozenComment = got1.batch.items.find(i => i.id === 'comment:c-a1');
  assert.equal(frozenComment.text, '卡片圆角改大到 12px');
  assert.equal(frozenComment.attachments[0].name, 'ref.png');
  assert.equal(frozenComment.replyCount, 0);

  const prematureReport = await mcpA.tool('miyoo_report_changes', {
    agentId: 'agent-a',
    batchId: batch1Id,
    results: [{ id: 'style:home::.card::borderRadius', revision: 1, summary: 'done' }],
  }, { fail: true });
  assert.match(prematureReport, /miyoo_ack_changes/);

  const ack1 = await mcpA.tool('miyoo_ack_changes', { agentId: 'agent-a', batchId: batch1Id, note: '开始修改' });
  assert.equal(ack1.status, 'acked');
  assert.equal(ack1.ackedCount, 2);

  // 4) 通知后新增补评，不得污染正在执行的 batch1 冻结快照；且旧批次报告不能覆盖新补评
  const canvasData = await httpJson(appA.origin, '/api/canvas');
  const annEtag = canvasData.json.etags.annotations;
  const replyRes = await httpJson(appA.origin, '/api/annotations', {
    method: 'PATCH',
    headers: { 'If-Match': `"${annEtag}"` },
    body: {
      op: 'reply',
      id: 'c-a1',
      reply: { id: 'rep-followup', text: '再把阴影也加上', author: 'PM', createdAt: '2026-12-11T09:10:00.000Z' },
    },
  });
  assert.equal(replyRes.status, 200);

  const got1Again = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-a', batchId: batch1Id });
  assert.equal(got1Again.batch.items.find(i => i.id === 'comment:c-a1').replyCount, 0);
  assert.equal(got1Again.batch.items.find(i => i.id === 'comment:c-a1').replies.length, 0);

  const report1 = await mcpA.tool('miyoo_report_changes', {
    agentId: 'agent-a',
    batchId: batch1Id,
    results: [
      { id: 'style:home::.card::borderRadius', revision: 1, summary: '已改成 12px' },
      { id: 'comment:c-a1', revision: 1, summary: '按旧版改完' },
    ],
  });
  assert.deepEqual(report1.applied, ['style:home::.card::borderRadius']);
  assert.equal(report1.ignored.length, 1);
  assert.equal(report1.ignored[0].reason, 'stale_revision');

  const tryForgeVerify = await mcpA.tool('miyoo_report_changes', {
    agentId: 'agent-a',
    batchId: batch1Id,
    results: [{ id: 'style:home::.card::borderRadius', revision: 1, status: 'verified' }],
  }, { fail: true });
  assert.match(tryForgeVerify, /参数无效|results/);

  const midView = await httpJson(appA.origin, '/api/changes');
  const styleMid = midView.json.data.items.find(i => i.id === 'style:home::.card::borderRadius');
  const commentMid = midView.json.data.items.find(i => i.id === 'comment:c-a1');
  assert.equal(styleMid.status, 'done');
  assert.equal(commentMid.revision, 2);
  assert.equal(commentMid.hasUnverifiedFollowUp, true);

  // 5) 人工仅能核验 done 项
  const badVerify = await httpJson(appA.origin, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${midView.json.etag}"` },
    body: { itemIds: ['comment:c-a1'] },
  });
  assert.equal(badVerify.status, 409);

  const okVerifyStyle = await httpJson(appA.origin, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${midView.json.etag}"` },
    body: { itemIds: ['style:home::.card::borderRadius'], verifiedBy: 'reviewer' },
  });
  assert.equal(okVerifyStyle.status, 200);
  assert.equal(okVerifyStyle.json.data.items.find(i => i.id === 'style:home::.card::borderRadius').status, 'verified');

  // 6) 再次通知返修批次 batch2，仅冻结含新补评的 comment:c-a1 (rev=2)，Agent ack/report 后人工核验通过
  const notify2 = await httpJson(appA.origin, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'web-a' },
  });
  assert.equal(notify2.status, 200);
  const batch2Id = notify2.json.batchId;
  const got2 = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-a', batchId: batch2Id });
  assert.equal(got2.batch.items.length, 1);
  assert.equal(got2.batch.items[0].id, 'comment:c-a1');
  assert.equal(got2.batch.items[0].revision, 2);
  assert.equal(got2.batch.items[0].replies.length, 1);

  await mcpA.tool('miyoo_ack_changes', { agentId: 'agent-a', batchId: batch2Id });
  const report2 = await mcpA.tool('miyoo_report_changes', {
    agentId: 'agent-a',
    batchId: batch2Id,
    results: [{ id: 'comment:c-a1', revision: 2, summary: '已按新补评补齐阴影' }],
  });
  assert.deepEqual(report2.applied, ['comment:c-a1']);

  const preVerify2 = await httpJson(appA.origin, '/api/changes');
  assert.equal(preVerify2.json.data.items.find(i => i.id === 'comment:c-a1').status, 'done');

  const okVerify2 = await httpJson(appA.origin, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${preVerify2.json.etag}"` },
    body: { itemIds: ['comment:c-a1'] },
  });
  assert.equal(okVerify2.status, 200);
  assert.equal(okVerify2.json.summary.remaining, 0);
  assert.equal(okVerify2.json.summary.verified, 2);

  // 7) 重启服务后，两项 verified 状态及两批记录完整保留
  await closeA();
  appA = await start({ project: projectA, profile: profileDirA, port: 0, hostAdapter: fakeHostAdapter });
  const afterRestart = await httpJson(appA.origin, '/api/changes');
  assert.equal(afterRestart.json.summary.verified, 2);
  assert.equal(afterRestart.json.data.batches.length, 2);

  const persistedDeliveries = JSON.parse(await readFile(path.join(profileDirA, 'change-deliveries.json'), 'utf8'));
  assert.equal(persistedDeliveries.deliveries[batch1Id].requestId, 'req-1');
  assert.equal(persistedDeliveries.deliveries[batch2Id].requestId, 'req-2');
});

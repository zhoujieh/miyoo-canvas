import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';

const mcpEntry = fileURLToPath(new URL('../src/server.mjs', import.meta.url));

function cleanMcpEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.ORCA_AGENT_SESSION_ID;
  delete env.ORCA_SESSION_ID;
  delete env.MIYOO_ORCA_SESSION_ID;
  delete env.MIYOO_AGENT_ID;
  delete env.MIYOO_PROFILE;
  return { ...env, ...overrides };
}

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
    const basePath = parsed.pathname.replace(/\/$/, '');
    const req = http.request({
      host: '127.0.0.1',
      port: Number(parsed.port),
      path: basePath + pathname,
      method,
      agent: false,
      headers: {
        Host: parsed.host,
        Connection: 'close',
        ...(method !== 'GET' && { Origin: parsed.origin }),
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

test('[隔离] 隔离端到端验收：项目隔离、未送出草稿拒读、假宿主唤醒驱动 MCP get/ack/report、冻结边界、返修新补评与过期回执保护、人工专属验证', { timeout: 20000 }, async t => {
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

  const childEnv = cleanMcpEnv({ MIYOO_HOME: miyooHome });
  const mcpA = launchMcp(
    t,
    [
      '--project', projectA,
      '--server', appA.origin,
      '--agent-id', 'agent-a',
      '--session-id', 'orca_session_id:12345678-1234-4123-8123-123456789012',
    ],
    childEnv,
  );
  await mcpA.rpc('initialize', { protocolVersion: '2025-11-25' });

  // 1) 在画布添加未送出的样式草稿：未点击「通知 Agent 修改」前不可读取
  const draftPatch = await httpJson(appA.origin + '/' + appA.slug, '/api/changes', {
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

  // 2) 错误项目、伪造他人的 agentId 均被拒绝；另起未绑定/终端会话进程的 MCP 同样被拒绝
  const errWrongProj = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-a', projectId: projectIdB }, { fail: true });
  assert.match(errWrongProj, /不一致|匹配/);

  const errCrossAgent = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-b' }, { fail: true });
  assert.match(errCrossAgent, /一致|身份|未绑定/);

  const mcpStranger = launchMcp(t, ['--project', projectA, '--server', appA.origin, '--agent-id', 'agent-stranger'], childEnv);
  await mcpStranger.rpc('initialize', { protocolVersion: '2025-11-25' });
  const errUnbound = await mcpStranger.tool('miyoo_get_changes', {}, { fail: true });
  assert.match(errUnbound, /未绑定/);

  const mcpTerminal = launchMcp(t, ['--project', projectA, '--server', appA.origin, '--agent-id', 'agent-term'], childEnv);
  await mcpTerminal.rpc('initialize', { protocolVersion: '2025-11-25' });
  const errTerminal = await mcpTerminal.tool('miyoo_get_changes', {}, { fail: true });
  assert.match(errTerminal, /终端/);

  // 3) 触发「通知 Agent 修改」并验证：宿主唤醒仅传 batchId 引用；未 ack 前仍为 notified；ack 后变 acked
  const notify1 = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'web-a' },
  });
  assert.equal(notify1.status, 200);
  const batch1Id = notify1.json.batchId;
  assert.equal(wakeups.length, 1);
  assert.ok(!wakeups[0].text.includes(batch1Id));
  assert.ok(wakeups[0].text.includes('卡片圆角改大到 12px'));
  assert.ok(wakeups[0].text.includes('miyoo_get_changes'));

  const beforeAckView = await httpJson(appA.origin + '/' + appA.slug, '/api/changes');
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
  const canvasData = await httpJson(appA.origin + '/' + appA.slug, '/api/canvas');
  const annEtag = canvasData.json.etags.annotations;
  const replyRes = await httpJson(appA.origin + '/' + appA.slug, '/api/annotations', {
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

  const midView = await httpJson(appA.origin + '/' + appA.slug, '/api/changes');
  const styleMid = midView.json.data.items.find(i => i.id === 'style:home::.card::borderRadius');
  const commentMid = midView.json.data.items.find(i => i.id === 'comment:c-a1');
  assert.equal(styleMid.status, 'done');
  assert.equal(commentMid.revision, 2);
  assert.equal(commentMid.hasUnverifiedFollowUp, true);

  // 5) 人工仅能核验 done 项
  const badVerify = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${midView.json.etag}"` },
    body: { itemIds: ['comment:c-a1'] },
  });
  assert.equal(badVerify.status, 409);

  const okVerifyStyle = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${midView.json.etag}"` },
    body: { itemIds: ['style:home::.card::borderRadius'], verifiedBy: 'reviewer' },
  });
  assert.equal(okVerifyStyle.status, 200);
  assert.equal(okVerifyStyle.json.data.items.find(i => i.id === 'style:home::.card::borderRadius').status, 'verified');

  // 6) 再次通知返修批次 batch2，仅冻结含新补评的 comment:c-a1 (rev=2)，Agent ack/report 后人工核验通过
  const notify2 = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/notify', {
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

  const preVerify2 = await httpJson(appA.origin + '/' + appA.slug, '/api/changes');
  assert.equal(preVerify2.json.data.items.find(i => i.id === 'comment:c-a1').status, 'done');

  const okVerify2 = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/verify', {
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
  const afterRestart = await httpJson(appA.origin + '/' + appA.slug, '/api/changes');
  assert.equal(afterRestart.json.summary.verified, 2);
  assert.equal(afterRestart.json.data.batches.length, 2);

  const persistedDeliveries = JSON.parse(await readFile(path.join(profileDirA, 'change-deliveries.json'), 'utf8'));
  assert.equal(persistedDeliveries.deliveries[batch1Id].requestId, 'req-1');
  assert.equal(persistedDeliveries.deliveries[batch2Id].requestId, 'req-2');
});

test('[隔离] 双真实运行服务与双真实 stdio MCP 进程隔离、M1 可信会话校验、Low-2 --profile 支持、unconfirmed->supersede->renotify 与重启恢复', { timeout: 25000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-dual-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const miyooHome = path.join(root, 'miyoo-home');
  const projectA = path.join(root, 'proj-a');
  const projectB = path.join(root, 'proj-b');
  const descA = path.join(projectA, 'canvas');
  const descB = path.join(projectB, 'canvas');
  const projectIdA = projectIdFor(projectA);
  const projectIdB = projectIdFor(projectB);
  // Low-2: 为 projectA 使用 --profile 自定义目录（不在 default MIYOO_HOME/projects/<id> 下）
  const customProfileA = path.join(root, 'custom-profiles', 'alpha-profile');
  const profileDirB = path.join(miyooHome, 'projects', projectIdB);

  const uuidA = '1111aaaa-2222-4333-8444-555566667777';
  const uuidB = '9999bbbb-8888-4777-8666-555544443333';
  const sessionA = `orca_session_id:${uuidA}`;
  const sessionB = `orca_session_id:${uuidB}`;

  await Promise.all([
    mkdir(descA, { recursive: true }),
    mkdir(descB, { recursive: true }),
    mkdir(customProfileA, { recursive: true }),
    mkdir(profileDirB, { recursive: true }),
  ]);

  await writeFile(path.join(descA, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '双项目隔离 A',
    scenes: [{ id: 'home', title: '首页 A', source: { kind: 'url', service: 'web-a', path: '/' } }],
  }));
  await writeFile(path.join(descA, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{ id: 'ca-1', scene: 'home', point: { x: 0.2, y: 0.3 }, text: 'A 项标题加粗', status: 'open' }],
  }));
  await writeFile(path.join(customProfileA, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectIdA,
    name: '项目 Alpha',
    services: [{ id: 'web-a', origin: 'http://127.0.0.1:4181' }],
    'x-agent-bindings': {
      defaultAgent: { agentId: 'agent-alpha', host: 'orca', sessionId: sessionA },
    },
  }));

  await writeFile(path.join(descB, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '双项目隔离 B',
    scenes: [{ id: 'home', title: '首页 B', source: { kind: 'url', service: 'web-b', path: '/' } }],
  }));
  await writeFile(path.join(descB, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{ id: 'cb-1', scene: 'home', point: { x: 0.6, y: 0.6 }, text: 'B 项改浅灰背景', status: 'open' }],
  }));
  await writeFile(path.join(profileDirB, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectIdB,
    name: '项目 Beta',
    services: [{ id: 'web-b', origin: 'http://127.0.0.1:4182' }],
    'x-agent-bindings': {
      defaultAgent: { agentId: 'agent-beta', host: 'orca', sessionId: sessionB },
    },
  }));

  let modeA = 'unconfirmed';
  const fakeHostA = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() {
      if (modeA === 'unconfirmed') {
        throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true });
      }
      return { ok: true, accepted: true, requestId: 'req-a-confirmed' };
    },
  };
  const fakeHostB = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { return { ok: true, accepted: true, requestId: 'req-b-confirmed' }; },
  };

  let appA = await start({ project: projectA, profile: customProfileA, port: 0, hostAdapter: fakeHostA });
  let appB = await start({ project: projectB, profile: profileDirB, port: 0, hostAdapter: fakeHostB });
  const closeAll = async () => {
    for (const app of [appA, appB]) {
      if (app) {
        app.server.closeAllConnections();
        await app.close();
      }
    }
    appA = null;
    appB = null;
  };
  t.after(closeAll);

  // 启动 4 个真实 stdio MCP 子进程测试安全与隔离：
  // 1) 无任何可信身份上下文的 MCP -> 被拒绝（CALLER_IDENTITY_REQUIRED）
  // 2) sessionId 不匹配的 MCP -> 被拒绝（SESSION_MISMATCH）
  // 3) mcpA：使用 --profile customProfileA + ORCA_AGENT_SESSION_ID=<uuidA>（不传 --agent-id，工具参数也不传 agentId）
  // 4) mcpB：使用 --project projectB + --agent-id agent-beta + --session-id sessionB
  const mcpAnon = launchMcp(t, ['--project', projectA, '--server', appA.origin, '--profile', customProfileA], cleanMcpEnv({ MIYOO_HOME: miyooHome }));
  await mcpAnon.rpc('initialize', { protocolVersion: '2025-11-25' });
  const anonErr = await mcpAnon.tool('miyoo_get_changes', { agentId: 'agent-alpha' }, { fail: true });
  assert.match(anonErr, /启动身份上下文|可信/);

  const mcpBadSess = launchMcp(
    t,
    ['--project', projectA, '--server', appA.origin, '--profile', customProfileA, '--agent-id', 'agent-alpha', '--session-id', sessionB],
    cleanMcpEnv({ MIYOO_HOME: miyooHome }),
  );
  await mcpBadSess.rpc('initialize', { protocolVersion: '2025-11-25' });
  const badSessErr = await mcpBadSess.tool('miyoo_get_changes', {}, { fail: true });
  assert.match(badSessErr, /会话不一致/);

  const mcpA = launchMcp(
    t,
    ['--project', projectA, '--server', appA.origin, '--profile', customProfileA],
    cleanMcpEnv({ MIYOO_HOME: miyooHome, ORCA_AGENT_SESSION_ID: uuidA }),
  );
  await mcpA.rpc('initialize', { protocolVersion: '2025-11-25' });

  const mcpB = launchMcp(
    t,
    ['--project', projectB, '--server', appB.origin, '--agent-id', 'agent-beta', '--session-id', sessionB],
    cleanMcpEnv({ MIYOO_HOME: miyooHome }),
  );
  await mcpB.rpc('initialize', { protocolVersion: '2025-11-25' });

  // Low-2: 验证 mcpA 的 miyoo_status 正确读取自定义 --profile（无 PROFILE_MISSING 等报错且 profileExists=true）
  const statusA = await mcpA.tool('miyoo_status', {});
  assert.equal(statusA.files.profileExists, true);
  assert.equal(statusA.project.id, projectIdA);

  // M1: mcpA（持有 uuidA）禁止伪装 agentId: 'agent-beta'
  const spoofErr = await mcpA.tool('miyoo_get_changes', { agentId: 'agent-beta' }, { fail: true });
  assert.match(spoofErr, /不一致/);

  // A 发起通知进入 unconfirmed -> supersede 并 renotify -> 旧批次失效、新批次成功走完 ack/report，同时 B 独立工作互不干扰
  const notifyA1 = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'web-a' },
  });
  assert.equal(notifyA1.status, 202);
  const oldBatchA = notifyA1.json.batchId;

  const notifyB1 = await httpJson(appB.origin + '/' + appB.slug, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'web-b' },
  });
  assert.equal(notifyB1.status, 200);
  const batchB = notifyB1.json.batchId;

  // B 仅见 B，A 不跨项目
  const getB = await mcpB.tool('miyoo_get_changes', {});
  assert.equal(getB.batches.length, 1);
  assert.equal(getB.batches[0].batchId, batchB);
  assert.equal(getB.batches[0].items[0].text, 'B 项改浅灰背景');
  const crossGetA = await mcpA.tool('miyoo_get_changes', { batchId: batchB }, { fail: true });
  assert.match(crossGetA, /找不到.*批次/);

  // 对 A 的 unconfirmed 批次执行 supersede + renotify
  const viewAUnconf = await httpJson(appA.origin + '/' + appA.slug, '/api/changes');
  modeA = 'ok';
  const supA = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/supersede', {
    method: 'POST',
    headers: { 'If-Match': `"${viewAUnconf.json.etag}"` },
    body: { batchId: oldBatchA, confirmDuplicateRisk: true, renotify: true, serviceId: 'web-a' },
  });
  assert.equal(supA.status, 200);
  const newBatchA = supA.json.batchId;

  // 旧批次在 MCP stdio 工具侧被彻底拒绝（BATCH_SUPERSEDED）
  const oldGetErr = await mcpA.tool('miyoo_get_changes', { batchId: oldBatchA }, { fail: true });
  assert.match(oldGetErr, /废止/);
  const oldAckErr = await mcpA.tool('miyoo_ack_changes', { batchId: oldBatchA }, { fail: true });
  assert.match(oldAckErr, /废止/);

  // 新批次通过 ORCA_AGENT_SESSION_ID 自动身份（不传 agentId）完成 get / ack / report
  const gotANew = await mcpA.tool('miyoo_get_changes', { batchId: newBatchA });
  assert.equal(gotANew.batch.items[0].id, 'comment:ca-1');
  const ackANew = await mcpA.tool('miyoo_ack_changes', { batchId: newBatchA, note: '已按新批接单' });
  assert.equal(ackANew.ackedCount, 1);
  const repANew = await mcpA.tool('miyoo_report_changes', {
    batchId: newBatchA,
    results: [{ id: 'comment:ca-1', revision: 1, summary: 'A 已改完' }],
  });
  assert.deepEqual(repANew.applied, ['comment:ca-1']);

  // 重启 A 服务后，确认 superseded 批与已完成状态均保留，B 服务仍不受影响
  appA.server.closeAllConnections();
  await appA.close();
  appA = await start({ project: projectA, profile: customProfileA, port: 0, hostAdapter: fakeHostA });

  const viewARestart = await httpJson(appA.origin + '/' + appA.slug, '/api/changes');
  assert.equal(viewARestart.json.data.items.find(i => i.id === 'comment:ca-1').status, 'done');
  assert.equal(viewARestart.json.data.batches.find(b => b.batchId === oldBatchA).status, 'superseded');
  assert.equal(viewARestart.json.data.batches.find(b => b.batchId === newBatchA).status, 'done');

  const verifyA = await httpJson(appA.origin + '/' + appA.slug, '/api/changes/verify', {
    method: 'POST',
    headers: { 'If-Match': `"${viewARestart.json.etag}"` },
    body: { itemIds: ['comment:ca-1'], verifiedBy: 'qa' },
  });
  assert.equal(verifyA.status, 200);
  assert.equal(verifyA.json.summary.verified, 1);

  const viewB = await httpJson(appB.origin + '/' + appB.slug, '/api/changes');
  assert.equal(viewB.json.data.items.find(i => i.id === 'comment:cb-1').status, 'notified');
});

test('[隔离] #28 已处理专项：已入单评论转 resolved，混合通知仅交付剩余项，冻结历史与迟到回报隔离', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-resolved-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'test-project');
  const projectId = projectIdFor(project);
  const home = path.join(root, 'home');
  const profile = path.join(home, 'projects', projectId);
  const canvas = path.join(project, 'canvas');
  const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  const agentId = 'agent-shop';
  await mkdir(profile, { recursive: true });
  await mkdir(canvas, { recursive: true });
  await writeFile(path.join(profile, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION, id: projectId, name: '隔离项目',
    agentBindings: { projectId, defaultAgent: { agentId, sessionId, host: 'orca', environment: 'local' } },
  }));
  await writeFile(path.join(canvas, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION, title: '测试', scenes: [{ id: 'cart', title: '购物车', source: { kind: 'placeholder' } }],
  }));
  const items = ['tracked', 'pending', 'legacy'].map(id => ({
    id, scene: 'cart', point: { x: 0.4, y: 0.5 }, text: '原文-' + id, status: id === 'legacy' ? 'resolved' : 'open',
  }));
  const save = () => writeFile(path.join(canvas, 'annotations.json'), JSON.stringify({ schema: SCHEMA_VERSION, items }));
  await save();
  const calls = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send({ text }) {
      calls.push(text);
      return { ok: true, accepted: true, requestId: 'req-' + calls.length };
    },
  };
  const app = await start({ project, profile, port: 0, hostAdapter });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
    '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
  const view = async () => (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const notify = () => httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { projectId } });
  const selected = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH', headers: { 'If-Match': '"missing"' }, body: { op: 'select', selectedItemId: 'comment:tracked' },
  });
  assert.equal(selected.status, 200);
  assert.equal(selected.json.summary.deliverableCount, 2);
  items[0].status = 'resolved';
  await save();
  const first = await notify();
  assert.equal(first.status, 200);
  const batchId = first.json.batchId;
  assert.equal(calls.length, 1);
  const getBatch = async () => (await mcp.tool('miyoo_get_changes', { batchId })).batch;
  const frozen = await getBatch();
  assert.deepEqual(frozen.items.map(i => i.id), ['comment:pending']);
  assert.equal(first.json.summary.remaining, 1);
  assert.equal(first.json.summary.legacy, 2);
  assert.equal(first.json.summary.verified, 0);
  assert.equal(first.json.data.items.find(i => i.id === 'comment:tracked').text, '原文-tracked');

  items[1].status = 'resolved';
  await save();
  await mcp.tool('miyoo_ack_changes', { batchId });
  const results = [{ id: 'comment:pending', revision: frozen.items[0].revision, summary: '迟到的旧回报' }];
  const late = await mcp.tool('miyoo_report_changes', { batchId, results });
  assert.deepEqual(late.applied, []);
  assert.equal(late.ignored[0].reason, 'stale_revision');
  const closed = await view();
  assert.equal(closed.summary.legacy, 3);
  assert.equal(closed.summary.remaining, 0);
  assert.equal(closed.summary.deliverableCount, 0);
  assert.equal(closed.summary.verified, 0);
  assert.deepEqual((await getBatch()).items, frozen.items);
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  assert.equal(calls.length, 1);

  const reopen = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH', headers: { 'If-Match': '"' + closed.etag + '"' }, body: { op: 'reopen', id: 'comment:pending' },
  });
  assert.equal(reopen.status, 200);
  assert.equal(reopen.json.summary.deliverableCount, 1);
  const second = await notify();
  assert.equal(second.status, 200);
  assert.equal(calls.length, 2);
  const next = (await mcp.tool('miyoo_get_changes', { batchId: second.json.batchId })).batch;
  assert.deepEqual(next.items.map(i => i.id), ['comment:pending']);
  assert.ok(next.items[0].revision > results[0].revision);
  assert.deepEqual((await mcp.tool('miyoo_report_changes', { batchId, results })).applied, []);
  const current = (await view()).data.items.find(i => i.id === 'comment:pending');
  assert.equal(current.activeBatchId, second.json.batchId);
  assert.equal(current.status, 'notified');
  assert.equal(current.agentSummary, '');
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  assert.equal(calls.length, 2);
});

for (const retry of [false, true]) {
  test('[MCP] #28 发送边界：账本等待时处理评论，' + (retry ? '确定未发送的重试' : '首次通知') + '不得误发', { timeout: 20000 }, async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-send-boundary-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = path.join(root, 'test-project');
    const projectId = projectIdFor(project);
    const home = path.join(root, 'home');
    const profile = path.join(home, 'projects', projectId);
    const canvas = path.join(project, 'canvas');
    const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
    const agentId = 'agent-shop';
    await mkdir(profile, { recursive: true });
    await mkdir(canvas, { recursive: true });
    await writeFile(path.join(profile, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION, id: projectId, name: '隔离项目',
      agentBindings: { projectId, defaultAgent: { agentId, sessionId, host: 'orca', environment: 'local' } },
    }));
    await writeFile(path.join(canvas, 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION, title: '测试', scenes: [{ id: 'cart', title: '购物车', source: { kind: 'placeholder' } }],
    }));
    const source = path.join(canvas, 'annotations.json');
    const items = ['tracked', 'pending'].map(id => ({
      id, scene: 'cart', point: { x: 0.4, y: 0.5 }, text: '原文-' + id, status: 'open',
    }));
    await writeFile(source, JSON.stringify({ schema: SCHEMA_VERSION, items }));
    const calls = [];
    const events = [];
    let offline = retry;
    let slowReceipt;
    const started = Promise.withResolvers();
    const hostAdapter = {
      name: 'orca',
      async inspectSession() {
        if (offline) throw new Error('模拟预检失败');
        return { ok: true, verified: true };
      },
      async send({ text }) {
        events.push('hostAdapter.send 开始');
        calls.push(text);
        if (slowReceipt) {
          started.resolve();
          await slowReceipt.promise;
        }
        return { ok: true, accepted: true, requestId: 'req-' + calls.length };
      },
    };
    const app = await start({ project, profile, port: 0, hostAdapter });
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
      '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
    const view = async () => (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
    const notify = () => httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { projectId } });
    const update = async id => {
      const { json } = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
      const result = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
        method: 'PATCH', headers: { 'If-Match': '"' + json.etags.annotations + '"' },
        body: { op: 'update', id, changes: { status: 'resolved' } },
      });
      events.push(id + ' PATCH 返回 ' + result.status);
      assert.equal(result.status, 200);
      assert.equal(JSON.parse(await readFile(source, 'utf8')).items.find(item => item.id === id).status, 'resolved');
    };
    let failedId;
    if (retry) {
      const failed = await notify();
      assert.equal(failed.json.deliveryState, 'failed_not_sent');
      assert.equal(calls.length, 0);
      failedId = failed.json.batchId;
      offline = false;
      events.push('预检失败，确认未发送');
    }

    // 只暂停本项目第一次回执账本加锁，原文件操作照常执行。来源由真实 HTTP 接口修改。
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { link, rename } = fs;
    const ledgerLock = path.join(profile, 'change-deliveries.json.lock');
    t.mock.method(fs, 'link', async (from, to) => {
      if (to === ledgerLock) {
        waiting.resolve();
        await resume.promise;
      }
      return link(from, to);
    });
    t.mock.method(fs, 'rename', async (from, to) => {
      await rename(from, to);
      if (to === source) events.push('annotations.json 已原子替换');
    });
    syncBuiltinESMExports();
    const dispatch = retry
      ? httpJson(app.origin + '/' + app.slug, '/api/changes/retry', { method: 'POST', body: { batchId: failedId } })
      : notify();
    let waitingStatus;
    try {
      await Promise.race([waiting.promise, dispatch.then(() => assert.fail('未到达回执同步点'))]);
      const batch = (await view()).data.batches.at(-1);
      waitingStatus = batch.status;
      events.push('账本等待，批次 ' + batch.status);
      assert.deepEqual(batch.frozenItems.map(item => item.id), ['comment:tracked', 'comment:pending']);
      if (retry) assert.equal(batch.batchId, failedId);
      await update('tracked');
      if (waitingStatus === 'preparing') {
        assert.match(await mcp.tool('miyoo_get_changes', { batchId: batch.batchId }, { fail: true }), /BATCH_NOT_DISPATCHED|未开始投递/);
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      resume.resolve();
    }
    const result = await dispatch;
    const batchId = result.json.batchId;
    if (calls.length) {
      const got = await mcp.tool('miyoo_get_changes', { batchId });
      events.push('MCP 实际取单 ' + got.batch.items.map(i => i.id).join(', '));
    }
    t.diagnostic(events.join(' → '));
    assert.deepEqual(calls, [], '已处理接口先成功，整批必须停止');
    assert.equal(waitingStatus, 'preparing', '账本等待时批次尚不可读');
    assert.equal(result.json.deliveryState, 'failed_not_sent');
    assert.equal(result.json.summary.deliverableCount, 1);
    assert.equal(result.json.summary.legacy, 1);
    assert.equal(result.json.summary.verified, 0);
    assert.match(await mcp.tool('miyoo_get_changes', { batchId }, { fail: true }), /BATCH_NOT_DISPATCHED|未开始投递/);
    const oldRetry = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', { method: 'POST', body: { batchId } });
    assert.equal(oldRetry.json.code, 'BATCH_SUPERSEDED');
    assert.equal(calls.length, 0);

    // 反向顺序：发送提交期间让 PATCH 真实争用标注锁。宿主保持挂起，
    // 确认写入只能在 send 开始后成功，且无需等宿主回执。
    events.length = 0;
    slowReceipt = Promise.withResolvers();
    const committing = Promise.withResolvers();
    const attempted = Promise.withResolvers();
    const changes = path.join(canvas, 'changes.json');
    let competing = false;
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to === changes && JSON.parse(await readFile(from, 'utf8')).batches.at(-1).status === 'sending' && !competing) {
        competing = true;
        committing.resolve();
        await attempted.promise;
      }
      await rename(from, to);
      if (to === source) events.push('annotations.json 已原子替换');
    });
    t.mock.method(fs, 'link', async (from, to) => {
      try {
        await link(from, to);
        if (competing && to === source + '.lock') attempted.resolve('acquired');
      } catch (error) {
        if (competing && to === source + '.lock') attempted.resolve(error.code);
        throw error;
      }
    });
    syncBuiltinESMExports();
    const next = notify();
    try {
      await Promise.race([committing.promise, next.then(() => assert.fail('未到达发送提交点'))]);
      const editing = update('pending');
      assert.equal(await Promise.race([attempted.promise, editing.then(() => '提前返回')]), 'EEXIST');
      await started.promise;
      await editing;
      assert.deepEqual(events, ['hostAdapter.send 开始', 'annotations.json 已原子替换', 'pending PATCH 返回 200']);
      assert.equal(calls.length, 1);
      t.diagnostic(events.join(' → ') + ' → 放行宿主回执');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      attempted.resolve();
      slowReceipt.resolve();
    }
    const sent = await next;
    assert.equal(sent.status, 200);
    assert.equal(calls.length, 1);
    const args = { batchId: sent.json.batchId };
    const frozen = (await mcp.tool('miyoo_get_changes', args)).batch.items;
    assert.deepEqual(frozen.map(item => item.id), ['comment:pending']);
    await mcp.tool('miyoo_ack_changes', args);
    const report = await mcp.tool('miyoo_report_changes', {
      ...args, results: [{ id: 'comment:pending', revision: frozen[0].revision, summary: '迟到回执' }],
    });
    assert.deepEqual(report.applied, []);
    assert.equal(report.ignored[0].reason, 'stale_revision');
    assert.deepEqual((await mcp.tool('miyoo_get_changes', args)).batch.items, frozen);
    const closed = await view();
    assert.equal(closed.summary.deliverableCount, 0);
    assert.equal(closed.summary.legacy, 2);
    assert.equal(closed.summary.verified, 0);
    assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
    assert.equal(calls.length, 1);
  });
}

// 独立进程走真实 start / listen / 实例锁和恢复路径，宿主只在隔离进程内计数。
async function peerMain() {
  const { start } = await import('./server.mjs');
  const [project, profile, port, stopAt] = process.argv.slice(1);
  async function pause(phase) {
    process.send({ phase, sends: calls.length });
    await new Promise(() => {});
  }
  const calls = [];
  try {
    const app = await start({ project, profile, port: Number(port), lock: true, hostAdapter: {
      name: 'orca',
      async inspectSession() {
        if (stopAt === 'preparing') await pause('preparing');
        return { ok: true, verified: true };
      },
      async send({ text }) {
        calls.push(text);
        if (stopAt === 'sending') await pause('sending');
        return { ok: true, accepted: true, requestId: 'peer-' + calls.length };
      },
    } });
    process.once('message', async () => {
      app.server?.closeAllConnections?.();
      await app.close();
      process.send({ calls });
      process.disconnect();
    });
    process.send({ origin: app.origin, slug: app.slug });
  } catch (error) {
    process.send({ error: error.code ?? error.message });
    process.disconnect();
  }
}

async function startPeer(t, { project, profile, home }, port, stopAt = '') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', 'await (' + peerMain.toString() + ')()', project, profile, String(port), stopAt], {
    cwd: new URL('../../server/src/', import.meta.url), env: cleanMcpEnv({ MIYOO_HOME: home }),
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      const timer = setTimeout(() => {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      }, 2000).unref();
      await exited;
      clearTimeout(timer);
      return;
    }
    await exited;
  });
  const first = await Promise.race([
    once(child, 'message').then(([msg]) => ({ kind: 'message', msg })),
    exited.then(([code, signal]) => ({ kind: 'exit', code, signal })),
  ]);
  if (first.kind === 'exit') {
    throw new Error(`peer 进程在就绪前退出: code=${first.code}, signal=${first.signal}`);
  }
  const info = first.msg;
  if (info.error) {
    assert.equal((await exited)[0], 0);
    return { ...info, pid: child.pid };
  }
  return {
    ...info, pid: child.pid,
    async interrupt() {
      const paused = once(child, 'message');
      const pending = httpJson(info.origin + '/' + info.slug, '/api/changes/notify', { method: 'POST', body: {} });
      const [state] = await Promise.race([paused, pending.then(() => assert.fail('未到达中断点'))]);
      assert.equal(state.phase, stopAt);
      assert.equal(state.sends, stopAt === 'sending' ? 1 : 0);
      const disconnected = assert.rejects(pending, { code: 'ECONNRESET' });
      child.kill('SIGKILL');
      assert.equal((await exited)[1], 'SIGKILL');
      await disconnected;
    },
    async close() {
      const result = once(child, 'message');
      child.send('close');
      const [{ calls }] = await result;
      assert.equal((await exited)[0], 0);
      return calls;
    },
  };
}

async function ownerFixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-batch-owner-')));
  const project = path.join(root, 'test-project');
  const projectId = projectIdFor(project);
  const home = path.join(root, 'home');
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = home;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  });
  const profile = path.join(home, 'projects', projectId);
  const canvas = path.join(project, 'canvas');
  const sessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  const agentId = 'agent-shop';
  await mkdir(profile, { recursive: true });
  await mkdir(canvas, { recursive: true });
  await writeFile(path.join(profile, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION, id: projectId, name: '隔离项目',
    agentBindings: { projectId, defaultAgent: { agentId, sessionId, host: 'orca', environment: 'local' } },
  }));
  await writeFile(path.join(canvas, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION, title: '测试', scenes: [{ id: 'cart', title: '购物车', source: { kind: 'placeholder' } }],
  }));
  const source = path.join(canvas, 'annotations.json');
  const items = [{ id: 'tracked', scene: 'cart', point: { x: 0.4, y: 0.5 }, text: '测试评论', status: 'open' }];
  await writeFile(source, JSON.stringify({ schema: SCHEMA_VERSION, items }));
  const readDoc = async () => JSON.parse(await readFile(path.join(canvas, 'changes.json'), 'utf8'));
  return { project, projectId, profile, home, source, sessionId, agentId, readDoc };
}

for (const scenario of ['同端口失败后处理评论', '异端口启动后再次通知', '发送中第二进程尝试废止', '发送中提前接单后显式重开']) {
  test('[MCP] #28 双进程归属：' + scenario, { timeout: 20000 }, async t => {
    const fixture = await ownerFixture(t);
    const { project, projectId, profile, home, source, sessionId, agentId, readDoc } = fixture;
    const calls = [];

    const samePort = scenario.startsWith('同端口');
    const sending = scenario.startsWith('发送中');
    const reopen = scenario.endsWith('显式重开');
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const log = [];
    const hostAdapter = {
      name: 'orca',
      async inspectSession() { return { ok: true, verified: true }; },
      async send({ text }) {
        calls.push(text);
        log.push('A.send 开始');
        if (sending) {
          waiting.resolve();
          await resume.promise;
        }
        return { ok: true, accepted: true, requestId: 'owner-' + calls.length };
      },
    };
    const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
      '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
    const notify = origin => httpJson(origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { projectId } });
    // 同步点只暂停 A 的账本写入，B 独立运行，不改磁盘状态。
    if (!sending) {
      const { link } = fs;
      t.mock.method(fs, 'link', async (from, to) => {
        if (to === path.join(profile, 'change-deliveries.json.lock')) {
          waiting.resolve();
          await resume.promise;
        }
        return link(from, to);
      });
      syncBuiltinESMExports();
    }
    const request = notify(app.origin);
    let before, after, competitor, newBatch, peerCalls = [];
    try {
      await Promise.race([waiting.promise, request.then(() => assert.fail('A 未到同步点'))]);
      before = await readDoc();
      const batch = before.batches[0];
      assert.equal(batch.ownerPid, process.pid);
      assert.equal(before.items[0].activeBatchId, batch.batchId);
      log.push('A 活跃 pid=' + process.pid + ' ' + batch.status);
      const peer = await startPeer(t, fixture, samePort ? app.port : 0);
      assert.notEqual(peer.pid, process.pid);
      log.push('B pid=' + peer.pid + ' ' + (peer.error ?? '监听成功'));
      if (samePort) assert.equal(peer.error, 'EADDRINUSE');
      else assert.ok(peer.origin, peer.error);
      after = await readDoc();
      log.push('B 启动后原批=' + after.batches[0].status + ' 条目归属=' + (after.items[0].activeBatchId === batch.batchId ? 'A' : '已释放'));
      if (samePort) {
        const { json } = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
        const patch = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
          method: 'PATCH', headers: { 'If-Match': '"' + json.etags.annotations + '"' },
          body: { op: 'update', id: 'tracked', changes: { status: 'resolved' } },
        });
        assert.equal(patch.status, 200);
        assert.equal(JSON.parse(await readFile(source, 'utf8')).items[0].status, 'resolved');
        log.push('来源 resolved 且 PATCH 200');
      } else {
        // 已实际开始发送，先由 MCP 接单，再由用户重开，切换到合法的新批。
        if (reopen) await mcp.tool('miyoo_ack_changes', { batchId: batch.batchId });
        const view = (await httpJson(peer.origin + '/' + peer.slug, '/api/changes')).json;
        if (reopen) {
          const opened = await httpJson(peer.origin + '/' + peer.slug, '/api/changes', {
            method: 'PATCH', headers: { 'If-Match': '"' + view.etag + '"' },
            body: { op: 'reopen', id: 'comment:tracked' },
          });
          assert.equal(opened.status, 200);
          assert.equal(opened.json.data.batches[0].status, 'superseded');
          log.push('MCP 已接单，显式重开废止原批');
        }
        competitor = sending && !reopen
          ? await httpJson(peer.origin + '/' + peer.slug, '/api/changes/supersede', {
              method: 'POST', headers: { 'If-Match': '"' + view.etag + '"' },
              body: { batchId: batch.batchId, confirmDuplicateRisk: true, renotify: true },
            })
          : await notify(peer.origin);
        log.push('B 竞争请求=' + competitor.status + ' ' + (competitor.json.code ?? competitor.json.deliveryState));
        if (competitor.status === 200) {
          newBatch = competitor.json.batchId;
          assert.notEqual(newBatch, batch.batchId);
          const got = await mcp.tool('miyoo_get_changes', { batchId: newBatch });
          await mcp.tool('miyoo_ack_changes', { batchId: newBatch });
          assert.equal((await readDoc()).items[0].activeBatchId, newBatch);
          log.push('新批已接单=' + got.batch.items.map(item => item.id).join(','));
        }
        peerCalls = await peer.close();
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      resume.resolve();
    }
    const result = await request;
    const batchId = before.batches[0].batchId;
    log.push('A 迟到结算=' + result.status + ' ' + (result.json.code ?? result.json.deliveryState) + ' 实际调用 A/B=' + calls.length + '/' + peerCalls.length);
    const state = await readDoc();
    const status = state.batches[0].status;
    if (['notified', 'acked', 'done'].includes(status)) {
      const got = await mcp.tool('miyoo_get_changes', { batchId });
      log.push('MCP 原批可取=' + got.batch.items.map(item => item.id).join(','));
      await mcp.tool('miyoo_ack_changes', { batchId });
      const report = await mcp.tool('miyoo_report_changes', {
        batchId, results: got.batch.items.map(({ id, revision }) => ({ id, revision, summary: '旧批结果' })),
      });
      log.push('原批回报应用=' + report.applied.length);
    } else {
      const denied = await mcp.tool('miyoo_get_changes', { batchId }, { fail: true });
      assert.match(denied, /BATCH_NOT_DISPATCHED|未开始投递|BATCH_SUPERSEDED|废止/);
      log.push('MCP 原批拒读');
    }
    const final = await readDoc();
    const item = final.items[0];
    log.push('最终条目=' + item.status + (newBatch ? ' 新批仍持有=' + (item.activeBatchId === newBatch) : ''));
    t.diagnostic(log.join(' → '));
    assert.equal(after.batches[0].status, before.batches[0].status, 'B 不得回收存活 A 的批次');
    assert.deepEqual(after, before);
    if (reopen) {
      assert.equal(result.status, 409);
      assert.equal(result.json.code, 'BATCH_SUPERSEDED');
      assert.equal(calls.length, 1);
      assert.equal(peerCalls.length, 1);
      assert.equal(status, 'superseded');
      assert.equal(item.activeBatchId, newBatch);
      assert.equal(item.status, 'acked');
      const ledger = JSON.parse(await readFile(path.join(profile, 'change-deliveries.json'), 'utf8'));
      assert.equal(ledger.deliveries[batchId].state, 'acked', '迟到的宿主结果不能重写原批接单回执');
      const stale = await mcp.tool('miyoo_report_changes', {
        batchId, results: [{ id: item.id, revision: before.items[0].revision, summary: '过期结果' }],
      }, { fail: true });
      assert.match(stale, /BATCH_SUPERSEDED|废止/);
      assert.deepEqual(await readDoc(), final);
      const accepted = await mcp.tool('miyoo_report_changes', {
        batchId: newBatch, results: [{ id: item.id, revision: item.revision, summary: '新批完成' }],
      });
      assert.deepEqual(accepted.applied, [item.id]);
      assert.equal((await readDoc()).items[0].agentSummary, '新批完成');
      return;
    }
    assert.deepEqual(peerCalls, []);
    if (samePort) {
      assert.deepEqual(calls, []);
      assert.equal(result.json.deliveryState, 'failed_not_sent');
      assert.equal(item.legacyResolved, true);
      assert.equal(result.json.summary.deliverableCount, 0);
    } else {
      assert.equal(competitor.status, 409);
      assert.equal(competitor.json.code, 'IN_FLIGHT');
      assert.equal(calls.length, 1);
      assert.equal(item.status, 'done');
    }
  });
}

for (const phase of ['preparing', 'sending']) {
  test('[MCP] #28 双进程归属：真实中断 ' + phase + ' 后由成功启动的实例恢复', { timeout: 20000 }, async t => {
    const fixture = await ownerFixture(t);
    const owner = await startPeer(t, fixture, 0, phase);
    await owner.interrupt();
    const before = await fixture.readDoc();
    assert.equal(before.batches[0].ownerPid, owner.pid);
    assert.equal(before.batches[0].status, phase);

    // 即使原持有者已经退出，监听失败的进程也不能修改项目。
    const occupied = http.createServer();
    occupied.listen(0, '127.0.0.1');
    await once(occupied, 'listening');
    try {
      const failed = await startPeer(t, fixture, occupied.address().port);
      assert.equal(failed.error, 'EADDRINUSE');
      assert.deepEqual(await fixture.readDoc(), before);
    } finally {
      await new Promise(resolve => occupied.close(resolve));
    }

    const recovery = await startPeer(t, fixture, 0);
    const after = await fixture.readDoc();
    const [batch] = after.batches;
    assert.deepEqual(batch.frozenItems, before.batches[0].frozenItems);
    assert.equal(batch.deliveryState, phase === 'preparing' ? 'failed_not_sent' : 'notified_unconfirmed');
    assert.equal(after.items[0].activeBatchId, phase === 'preparing' ? null : batch.batchId);
    assert.deepEqual(await recovery.close(), [], '崩溃恢复不能自动重发');
    t.diagnostic('原持有进程退出 → 同端口启动失败未写入 → 新实例恢复为 ' + batch.deliveryState + '，无重发');
  });
}

// 暂停在重放账本的首次加锁前，另一进程通过真实 MCP 接单，宿主尚未收到任何重放调用。
for (const outcome of ['acked', 'done', 'superseded']) {
  test('[MCP] #28 未确认重试提前接单：' + outcome, { timeout: 20000 }, async t => {
    const { project, projectId, profile, home, sessionId, agentId, readDoc } = await ownerFixture(t);
    const calls = [];
    const hostAdapter = {
      name: 'orca',
      async inspectSession() { return { ok: true, verified: true }; },
      async send({ text, retryRequestId }) {
        calls.push({ text, retryRequestId });
        return calls.length === 1
          ? { ok: false, unconfirmed: true, requestId: 'req-early-ack', reason: 'delivery_unconfirmed' }
          : { ok: true, accepted: true, requestId: 'req-new-batch' };
      },
    };
    const app = await start({ project, profile, port: 0, hostAdapter });
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
      '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
    const post = (action, body) => httpJson(app.origin + '/' + app.slug, '/api/changes/' + action, { method: 'POST', body });
    const first = await post('notify', { projectId });
    assert.equal(first.status, 202);
    const { batchId } = first.json;
    const ledger = path.join(profile, 'change-deliveries.json');
    const receipt = async () => JSON.parse(await readFile(ledger, 'utf8')).deliveries[batchId];
    const original = await receipt();
    assert.equal(original.state, 'unconfirmed');
    assert.equal(original.requestId, 'req-early-ack');
    const frozen = (await mcp.tool('miyoo_get_changes', { batchId })).batch.items;
    assert.deepEqual(frozen.map(item => item.id), ['comment:tracked']);
    const [{ id, revision }] = frozen;
    const pause = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { link } = fs;
    let paused = false;
    t.mock.method(fs, 'link', async (from, to) => {
      if (!paused && to === ledger + '.lock') {
        paused = true;
        pause.resolve();
        await resume.promise;
      }
      return link(from, to);
    });
    syncBuiltinESMExports();
    const retry = post('retry', { batchId });
    let confirmed, before, newId;
    try {
      await Promise.race([pause.promise, retry.then(() => assert.fail('重试未到达回执写入点'))]);
      assert.equal((await readDoc()).batches[0].status, 'sending');
      assert.deepEqual(await receipt(), original);
      assert.equal(calls.length, 1);
      const ack = await mcp.tool('miyoo_ack_changes', { batchId });
      assert.equal(ack.ackedCount, 1);
      confirmed = await receipt();
      assert.equal(confirmed.state, 'acked');
      assert.equal(confirmed.requestId, original.requestId);
      if (outcome === 'done') {
        const report = await mcp.tool('miyoo_report_changes', { batchId, results: [{ id, revision, summary: '处理完成' }] });
        assert.deepEqual(report.applied, [id]);
      }
      if (outcome === 'superseded') {
        const { json } = await httpJson(app.origin + '/' + app.slug, '/api/changes');
        const reopened = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
          method: 'PATCH', headers: { 'If-Match': '"' + json.etag + '"' }, body: { op: 'reopen', id },
        });
        assert.equal(reopened.status, 200);
        assert.equal(reopened.json.data.items[0].revision, revision + 1);
        const next = await post('notify', { projectId });
        assert.equal(next.status, 200);
        newId = next.json.batchId;
        assert.notEqual(newId, batchId);
        await mcp.tool('miyoo_ack_changes', { batchId: newId });
      }
      before = await readDoc();
      assert.equal(before.batches[0].status, outcome);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      resume.resolve();
    }

    const result = await retry;
    const after = await readDoc();
    const saved = await receipt();
    const got = await mcp.tool('miyoo_get_changes', { batchId: newId ?? batchId });
    if (newId) {
      assert.match(await mcp.tool('miyoo_get_changes', { batchId }, { fail: true }), /BATCH_SUPERSEDED|废止/);
    }
    t.diagnostic('未确认有请求号 → 重放写账本前暂停 → MCP 已接单 → ' + outcome +
      ' → 放行后 HTTP ' + result.status + ' ' + (result.json.code ?? result.json.deliveryState) +
      '，原批=' + after.batches[0].status + '，账本=' + confirmed.state + '→' + saved.state +
      '，宿主总调用=' + calls.length + '，重放调用=' + calls.filter(call => call.retryRequestId).length +
      '，MCP 可取' + (newId ? '新批（旧批拒读）' : '原批') + '版本=' + got.batch.items[0].revision);
    assert.deepEqual(after, before);
    assert.equal(calls.length, newId ? 2 : 1);
    assert.equal(calls.some(call => call.retryRequestId), false);
    assert.equal(got.batch.items[0].revision, newId ? revision + 1 : revision);
    if (newId) {
      assert.equal(result.status, 409);
      assert.equal(result.json.code, 'BATCH_SUPERSEDED');
      assert.equal(after.items[0].activeBatchId, newId);
    } else {
      assert.equal(result.status, 200);
      assert.equal(result.json.ok, true);
      assert.equal(result.json.idempotent, true);
      assert.equal(result.json.deliveryState, outcome);
      assert.equal(result.json.batch.status, outcome);
      assert.equal(result.json.batchId, batchId);
      assert.deepEqual(got.batch.items, frozen);
    }
    assert.equal(saved.state, 'acked');
    assert.deepEqual(saved, confirmed);
  });
}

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
  const app = await start({ project, profile, port: 0, hostAdapter });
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
  const app = await start({ project, profile, port: 0, hostAdapter });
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
  const app = await start({ project, profile, port: 0, hostAdapter });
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
  const app = await start({ project, profile, port: 0, hostAdapter });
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

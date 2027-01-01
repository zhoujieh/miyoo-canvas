import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '../src/server.mjs';
import { expectedOrcaAgentId } from '../../server/src/domains/agents-host/agents.mjs';
import { start } from '../../server/src/server.mjs';
import { hashDeliveryPayload } from '../../server/src/domains/agents-host/host-wakeup.mjs';
import { profileDirFor, projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';
import { isolateProcessAgentEnv } from './helpers/test-utils.mjs';

async function sendRpc(input, output, message) {
  return new Promise(resolve => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        if (parsed.id === message.id) {
          output.off('data', onData);
          resolve(parsed);
          return;
        }
      }
    };
    output.on('data', onData);
    input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  });
}

async function fetchPresence(app) {
  const res = await fetch(new URL('/' + app.slug + '/api/presence', app.origin));
  assert.equal(res.status, 200);
  return (await res.json()).agents;
}

test('[MCP] Issue #69: MCP 只读查询不亮光标，接单/逐项回执自动驱动光标，会话断开立即清理', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-presence-'));
  const miyooHome = path.join(temp, 'home');
  isolateProcessAgentEnv(t, { MIYOO_HOME: miyooHome });
  const projRaw = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), projRaw, { recursive: true });
  const proj = await realpath(projRaw);

  const sessionId = 'orca_session_id:aaaa1111-2222-4333-8444-555566667777';
  const agentId = expectedOrcaAgentId(sessionId);
  const projectId = projectIdFor(proj);
  const profileDir = profileDirFor(projectId, miyooHome);
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectId,
    name: '测试项目',
    agentBindings: {
      projectId,
      defaultAgent: {
        agentId,
        agentType: 'claude',
        sessionId,
        host: 'orca',
        environment: 'local',
        label: 'Claude',
      },
    },
  }, null, 2));

  const item1 = {
    id: 'style:cart-ready::.btn-pay::color',
    kind: 'style',
    projectId,
    revision: 1,
    sceneId: 'cart-ready',
    sceneTitle: '购物车',
    route: '/cart',
    selector: '.btn-pay',
    prop: 'color',
    label: '文字颜色',
    before: '#111111',
    after: '#ffffff',
    status: 'notified',
    activeBatchId: 'batch-69',
    handledBy: agentId,
  };
  const item2 = {
    id: 'style:cart-ready::.cart-title::fontSize',
    kind: 'style',
    projectId,
    revision: 1,
    sceneId: 'cart-ready',
    sceneTitle: '购物车',
    route: '/cart',
    selector: '.cart-title',
    prop: 'fontSize',
    label: '字号',
    before: '16px',
    after: '18px',
    status: 'notified',
    activeBatchId: 'batch-69',
    handledBy: agentId,
  };
  const frozenItems = [item1, item2].map(it => ({
    id: it.id,
    kind: it.kind,
    revision: it.revision,
    sceneId: it.sceneId,
    sceneTitle: it.sceneTitle,
    route: it.route,
    serviceId: null,
    selector: it.selector,
    elementText: null,
    point: null,
    anchor: null,
    prop: it.prop,
    label: it.label,
    before: it.before,
    after: it.after,
    token: null,
    note: '',
  }));
  const payloadHash = hashDeliveryPayload({ projectId, agentId, frozenItems });
  await writeFile(path.join(proj, 'canvas', 'changes.json'), JSON.stringify({
    schema: 'miyoo/0',
    projectId,
    items: [item1, item2],
    batches: [{
      batchId: 'batch-69',
      projectId,
      agentId,
      agentLabel: 'Claude',
      status: 'notified',
      deliveryState: 'notified',
      frozenAt: '2026-12-15T00:00:00.000Z',
      payloadHash,
      frozenItems,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    }],
  }, null, 2));

  const app = await start({ project: proj, port: 0, lock: true, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    project: proj,
    server: app.origin,
    miyooHomeDir: miyooHome,
    sessionId,
  });
  t.after(() => instance.close());

  await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'Claude Code', version: '1.0.0' },
    },
  });

  // 1. guide 包含自动协作光标与元素流光说明
  const guideRes = await sendRpc(input, output, {
    id: 2,
    method: 'tools/call',
    params: { name: 'miyoo_guide', arguments: {} },
  });
  assert.match(guideRes.result.content[0].text, /无需 Agent 手动调用/);

  // 2. 只读 miyoo_get_changes 不触发光标
  await sendRpc(input, output, {
    id: 3,
    method: 'tools/call',
    params: { name: 'miyoo_get_changes', arguments: {} },
  });
  assert.deepEqual(await fetchPresence(app), []);

  // 3. 接单 miyoo_ack_changes 自动亮起第 1 条目的光标
  const ackRes = await sendRpc(input, output, {
    id: 4,
    method: 'tools/call',
    params: { name: 'miyoo_ack_changes', arguments: { batchId: 'batch-69', payloadHash } },
  });
  assert.equal(ackRes.result.isError, undefined, JSON.stringify(ackRes.result));
  let agents = await fetchPresence(app);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agentId, agentId);
  assert.equal(agents[0].boardId, 'cart-ready');
  assert.equal(agents[0].selector, '.btn-pay');
  assert.equal(agents[0].action, 'editing');
  assert.equal(agents[0].ttlMs, 600_000);

  // 3.5 M3: 接单后调用 miyoo_upsert_board 不丢元素上下文，且不把 10 分钟 TTL 缩成 30 秒
  const upsertRes = await sendRpc(input, output, {
    id: 45,
    method: 'tools/call',
    params: {
      name: 'miyoo_upsert_board',
      arguments: { boardId: 'cart-ready', title: '购物车更新' },
    },
  });
  assert.equal(upsertRes.result.isError, undefined, JSON.stringify(upsertRes.result));
  await delay(50);
  agents = await fetchPresence(app);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].batchId, 'batch-69');
  assert.equal(agents[0].itemId, item1.id);
  assert.equal(agents[0].selector, '.btn-pay');
  assert.equal(agents[0].route, '/cart');
  assert.ok(agents[0].ttlMs > 500_000, `expected long TTL preserved, got ${agents[0].ttlMs}`);

  // 4. 回执第 1 项后自动切换到第 2 项
  await sendRpc(input, output, {
    id: 5,
    method: 'tools/call',
    params: {
      name: 'miyoo_report_changes',
      arguments: { batchId: 'batch-69', results: [{ id: item1.id, revision: 1 }] },
    },
  });
  agents = await fetchPresence(app);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].selector, '.cart-title');
  assert.equal(agents[0].itemId, item2.id);

  // 5. 回执第 2 项（全部完成）进入 done 短暂停留
  await sendRpc(input, output, {
    id: 6,
    method: 'tools/call',
    params: {
      name: 'miyoo_report_changes',
      arguments: { batchId: 'batch-69', results: [{ id: item2.id, revision: 1 }] },
    },
  });
  agents = await fetchPresence(app);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].action, 'done');

  // 6. 重新接单/保持亮起后，MCP 会话断开立即清理光标
  await sendRpc(input, output, {
    id: 7,
    method: 'tools/call',
    params: { name: 'miyoo_set_presence', arguments: { agentId: 'forged-id', name: 'Ignored', boardId: 'cart-ready' } },
  });
  agents = await fetchPresence(app);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agentId, agentId);

  input.end();
  const cleanupDeadline = Date.now() + 3000;
  let remaining = await fetchPresence(app);
  while (remaining.length > 0 && Date.now() < cleanupDeadline) {
    await delay(25);
    remaining = await fetchPresence(app);
  }
  assert.deepEqual(remaining, []);
});

test('[MCP] miyoo_set_presence：支持 targets[] / boardIds[] 多目标并兼容旧单目标参数（#165）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-multi-cursor-'));
  const miyooHome = path.join(temp, 'home');
  isolateProcessAgentEnv(t, { MIYOO_HOME: miyooHome });
  const projRaw = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), projRaw, { recursive: true });
  const proj = await realpath(projRaw);

  const app = await start({ project: proj, port: 0, lock: true, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    project: proj,
    server: app.origin,
    miyooHomeDir: miyooHome,
  });
  t.after(() => instance.close());

  await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'Claude Code', version: '1.0.0' },
    },
  });

  // 1) targets[] 多目标上报
  const targetsRes = await sendRpc(input, output, {
    id: 2,
    method: 'tools/call',
    params: {
      name: 'miyoo_set_presence',
      arguments: {
        agentId: 'mcp-multi',
        name: 'Claude',
        targets: [
          { boardId: 'cart-ready', itemId: 'i1', selector: '.btn-pay', action: 'editing', ttlMs: 30_000 },
          { boardId: 'cart-ready', itemId: 'i2', selector: '.cart-title', action: 'editing', ttlMs: 30_000 },
          { boardId: 'order-done', itemId: 'i3', action: 'thinking', ttlMs: 30_000 },
        ],
      },
    },
  });
  assert.equal(targetsRes.result.isError, undefined, JSON.stringify(targetsRes.result));
  let agents = await fetchPresence(app);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].targets.length, 3);
  assert.equal(agents[0].boardId, 'cart-ready');

  // 2) boardIds[] 多画板简写上报
  const boardIdsRes = await sendRpc(input, output, {
    id: 3,
    method: 'tools/call',
    params: {
      name: 'miyoo_set_presence',
      arguments: {
        agentId: 'mcp-multi',
        name: 'Claude',
        boardIds: ['board-1', 'board-2', 'board-3'],
        action: 'reviewing',
      },
    },
  });
  assert.equal(boardIdsRes.result.isError, undefined, JSON.stringify(boardIdsRes.result));
  agents = await fetchPresence(app);
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0].targets.map(entry => entry.boardId), ['board-1', 'board-2', 'board-3']);

  // 3) 旧单目标参数完全兼容
  const legacyRes = await sendRpc(input, output, {
    id: 4,
    method: 'tools/call',
    params: {
      name: 'miyoo_set_presence',
      arguments: {
        agentId: 'mcp-legacy',
        name: 'Codex',
        boardId: 'cart-ready',
        x: 0.4,
        y: 0.5,
        action: 'editing',
      },
    },
  });
  assert.equal(legacyRes.result.isError, undefined, JSON.stringify(legacyRes.result));
  agents = await fetchPresence(app);
  const legacy = agents.find(a => a.agentId === 'mcp-legacy');
  assert.ok(legacy);
  assert.equal(legacy.boardId, 'cart-ready');
  assert.equal(legacy.x, 0.4);
  assert.equal(legacy.y, 0.5);
});

test('[MCP] miyoo_upsert_board/link/remove：增量合并、ready 转 2.5s done 与删板剔除（#197）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-merge-197-'));
  const miyooHome = path.join(temp, 'home');
  isolateProcessAgentEnv(t, { MIYOO_HOME: miyooHome });
  const projRaw = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), projRaw, { recursive: true });
  const proj = await realpath(projRaw);

  const app = await start({ project: proj, port: 0, lock: true, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections?.();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    project: proj,
    server: app.origin,
    miyooHomeDir: miyooHome,
  });
  t.after(() => instance.close());

  await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'Claude Code', version: '1.0.0' },
    },
  });

  // 1) 连续写入两块画板 -> mergeTargets 保留两块画板目标
  await sendRpc(input, output, {
    id: 2,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'board-m1', title: '板1', 'x-agent-status': 'building', agentId: 'mcp-merge-197', agentName: 'Claude' } },
  });
  await sendRpc(input, output, {
    id: 3,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'board-m2', title: '板2', 'x-agent-status': 'building', agentId: 'mcp-merge-197', agentName: 'Claude' } },
  });
  let agents = await fetchPresence(app);
  const waitFor = async pred => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const list = await fetchPresence(app);
      if (pred(list)) return list;
      await delay(30);
    }
    return fetchPresence(app);
  };
  agents = await waitFor(list => list.length === 1 && list[0].targets?.length === 2);
  assert.deepEqual(agents[0].targets.map(x => x.boardId).sort(), ['board-m1', 'board-m2']);

  // 2) board-m1 切为 ready -> 上报 done 且 TTL 为短保活（2500ms），board-m2 仍为 generating
  const beforeReady = Date.now();
  await sendRpc(input, output, {
    id: 4,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'board-m1', 'x-agent-status': 'ready', agentId: 'mcp-merge-197', agentName: 'Claude' } },
  });
  agents = await waitFor(list => list[0]?.targets?.find(x => x.boardId === 'board-m1')?.action === 'done');
  const m1 = agents[0].targets.find(x => x.boardId === 'board-m1');
  const m2 = agents[0].targets.find(x => x.boardId === 'board-m2');
  assert.equal(m1.action, 'done');
  assert.ok(m1.expiresAt - beforeReady <= 4000);
  assert.equal(m2.action, 'generating');

  // 3) 通过 miyoo_set_presence removeBoardIds 精准剔除 m1（未注册会话下 miyoo_remove 无 registeredAgentId）
  await sendRpc(input, output, {
    id: 5,
    method: 'tools/call',
    params: { name: 'miyoo_set_presence', arguments: { agentId: 'mcp-merge-197', name: 'Claude', action: 'editing', mergeTargets: true, removeBoardIds: ['board-m1'] } },
  });
  agents = await waitFor(list => list[0]?.targets?.every(x => x.boardId !== 'board-m1'));
  assert.ok(agents[0].targets.some(x => x.boardId === 'board-m2'));
});


import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';
import {
  ANNOUNCE_WRITE_TTL_MS,
  PRESENCE_MAX_TARGETS,
  PRESENCE_MAX_TTL_MS,
  announceWrite,
  applyBatchPresence,
  createPresenceHub,
  deriveBatchPresence,
  handlePresence,
  reconcileZombiePresence,
} from '../src/domains/collab/presence.mjs';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createAgentRegistry, expectedOrcaAgentId } from '../src/domains/agents-host/agents.mjs';
import { agentAckChanges, loadChangeSheet, notifyChanges, recallChangeItems } from '../src/domains/changes/changes.mjs';

const update = { agentId: 'codex:1', name: 'Codex · 首页', boardId: 'review-order', x: 0.4, y: 0 };
const originMismatch = 'http://outside.invalid';

test('Presence 校验、确定性配色、更新容量与清除', t => {
  const updates = [];
  const hub = createPresenceHub(state => updates.push(state));
  t.after(() => hub.close());
  const first = hub.upsert(update);
  assert.equal(first.action, 'editing');
  assert.equal(first.ttlMs, 12000);
  assert.match(first.color, /^#[a-f0-9]{6}$/);
  for (const bad of [
    { agentId: '' }, { agentId: 'a b' }, { agentId: 'a'.repeat(65) }, { name: ' ' }, { name: '某'.repeat(41) },
    { color: '#xyq' }, { sceneId: 1 }, { boardId: null }, { x: -0.1 }, { y: 1.1 }, { x: Infinity },
    { label: 'x'.repeat(81) }, { action: 'invalid' }, { ttlMs: 999 }, { ttlMs: 600001 }, { ttlMs: 1000.1 },
  ]) assert.throws(() => hub.upsert({ ...update, ...bad }), { status: 422 });
  const world = hub.upsert({ ...update, boardId: undefined, x: -100, y: 80 });
  assert.equal(world.color, first.color);
  assert.equal(world.x, -100);
  assert.equal(hub.snapshot().agents.length, 1);
  for (let i = 0; i < 31; i++) hub.upsert({ ...update, agentId: 'agent-' + i });
  assert.throws(() => hub.upsert({ ...update, agentId: 'overflow' }), { status: 429 });
  assert.equal(hub.upsert({ ...update, action: 'thinking' }).action, 'thinking');
  hub.remove(update.agentId);
  assert.equal(updates.at(-1).agents.length, 31);
});

function request(app, pathname, options = {}) {
  const { port } = app.server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/' + app.slug + pathname,
      method: options.method, headers: { Host: new URL(app.origin).host, ...options.headers } }, response => resolve(response));
    req.on('error', reject);
    if (options.chunks) for (const chunk of options.chunks) req.write(chunk);
    req.end(options.body);
  });
}

async function json(app, pathname, options) {
  const response = await request(app, pathname, options);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, data: JSON.parse(Buffer.concat(chunks)) };
}

async function stream(app, t) {
  const response = await request(app, '/api/events');
  t.after(() => response.destroy());
  const timeout = setTimeout(() => response.destroy(new Error('SSE 接收超时')), 5000).unref();
  t.after(() => clearTimeout(timeout));
  const iterator = response[Symbol.asyncIterator]();
  let queue = '';
  return async function next() {
    while (!queue.includes('\n\n')) {
      const { value, done } = await iterator.next();
      assert.ok(!done, 'SSE 提前关闭');
      queue += value;
    }
    const at = queue.indexOf('\n\n');
    const frame = queue.slice(0, at);
    queue = queue.slice(at + 2);
    return { presence: frame.startsWith('event: presence\n'), payload: JSON.parse(frame.split('data: ')[1]) };
  };
}

test('[代理] Presence HTTP/SSE 同步、TTL 清除、请求体与 Host 边界', async t => {
  const miyooHome = await mkdtemp(path.join(os.tmpdir(), 'miyoo-presence-home-'));
  const app = await start({ port: 0, hostAdapter: null, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(miyooHome, { recursive: true, force: true });
  });
  const events = await stream(app, t);
  assert.equal((await events()).presence, false);
  assert.deepEqual(await events(), { presence: true, payload: { agents: [] } });
  const file = new URL('./fixtures/schema-v0/canvas/canvas.json', import.meta.url);
  const before = await readFile(file);
  const post = ({ headers, ...options }) => json(app, '/api/presence', {
    method: 'POST', headers: {
      'Content-Type': 'application/json',
      ...(!headers?.Origin && !headers?.['X-Miyoo-Control-Token'] && app.controlToken ? { 'X-Miyoo-Control-Token': app.controlToken } : {}),
      ...headers,
    }, ...options,
  });
  const response = await post({ body: JSON.stringify({ ...update, ttlMs: 1000 }) });
  assert.equal(response.status, 200);
  async function nextPresence() {
    for (;;) {
      const event = await events();
      if (event.presence) return event.payload.agents;
    }
  }
  assert.deepEqual(await nextPresence(), [response.data.agent]);
  const second = await stream(app, t);
  assert.equal((await second()).presence, false);
  assert.deepEqual((await second()).payload.agents, [response.data.agent]);
  assert.deepEqual((await json(app, '/api/presence')).data.agents, [response.data.agent]);
  assert.deepEqual(await nextPresence(), []);
  assert.equal((await post({ body: '{' })).status, 422);
  assert.equal((await post({ chunks: [Buffer.alloc(65536), 'x'] })).status, 413);
  assert.equal((await post({ headers: { 'Content-Length': 65537 } })).status, 413);
  assert.equal((await post({ headers: { Origin: originMismatch }, body: '{}' })).status, 403);
  const wrongHost = await request(app, '/api/presence', { headers: { Host: 'localhost' } });
  assert.equal(wrongHost.statusCode, 421);
  wrongHost.resume();
  await post({ body: JSON.stringify(update) });
  assert.equal((await nextPresence())[0].agentId, update.agentId);
  assert.equal((await json(app, '/api/presence/codex%3A1', { method: 'DELETE', headers: { 'X-Miyoo-Control-Token': app.controlToken } })).status, 200);
  assert.deepEqual(await nextPresence(), []);
  assert.deepEqual(await readFile(file), before);
});

test('[隔离] Issue #69: 批次接单自动亮光标、逐项切换、全部完成短暂停留并清除、多 Agent 隔离与 30s announceWrite', t => {
  const updates = [];
  const hub = createPresenceHub(state => updates.push(state));
  t.after(() => hub.close());

  const items = [
    { id: 'item-1', status: 'acked', boardId: 'board-a', sceneId: 'scene-1', selector: '.btn-primary', route: '/home' },
    { id: 'item-2', status: 'acked', boardId: 'board-b', sceneId: 'scene-1', selector: '.card-title', route: '/detail' },
  ];

  const acked = applyBatchPresence(hub, {
    agentId: 'orca-claude-1',
    name: 'Claude',
    agentType: 'claude',
    batchId: 'batch-1',
    items,
  });
  assert.equal(acked.mode, 'active');
  assert.equal(acked.agent.boardId, 'board-a');
  assert.equal(acked.agent.selector, '.btn-primary');
  assert.equal(acked.agent.itemId, 'item-1');
  assert.equal(acked.agent.action, 'editing');
  assert.equal(acked.agent.ttlMs, PRESENCE_MAX_TTL_MS);

  // 第二个 Agent 并行处理另一画板，互不干扰
  const parallel = applyBatchPresence(hub, {
    agentId: 'orca-codex-2',
    name: 'Codex',
    agentType: 'codex',
    batchId: 'batch-2',
    items: [{ id: 'item-3', status: 'acked', boardId: 'board-c', sceneId: 'scene-1', selector: '.nav-bar' }],
  });
  assert.equal(parallel.mode, 'active');
  assert.equal(hub.snapshot().agents.length, 2);

  // item-1 完成后自动切换到 item-2
  const stepped = applyBatchPresence(hub, {
    agentId: 'orca-claude-1',
    name: 'Claude',
    agentType: 'claude',
    batchId: 'batch-1',
    items: [{ ...items[0], status: 'done' }, items[1]],
  });
  assert.equal(stepped.mode, 'active');
  assert.equal(stepped.agent.boardId, 'board-b');
  assert.equal(stepped.agent.selector, '.card-title');
  assert.equal(stepped.agent.itemId, 'item-2');

  // 全部完成后进入 done 短暂停留（2.5s TTL），另一个并行 Agent 仍在
  const finished = applyBatchPresence(hub, {
    agentId: 'orca-claude-1',
    name: 'Claude',
    agentType: 'claude',
    batchId: 'batch-1',
    items: items.map(item => ({ ...item, status: 'done' })),
  });
  assert.equal(finished.mode, 'done');
  assert.equal(finished.agent.action, 'done');
  assert.ok(finished.agent.ttlMs <= 3000);
  assert.equal(hub.snapshot().agents.length, 2);

  // announceWrite 使用 30s TTL；但若该 Agent 已有活跃修改单上下文，不得覆盖上下文或缩短长 TTL
  announceWrite(hub, { 'x-miyoo-agent': 'orca-writer' }, 'board-z', {
    agentId: 'orca-writer',
    name: 'Antigravity',
    agentType: 'antigravity',
    color: '#435AA8',
  });
  const writer = hub.snapshot().agents.find(a => a.agentId === 'orca-writer');
  assert.equal(writer.ttlMs, ANNOUNCE_WRITE_TTL_MS);
  assert.equal(ANNOUNCE_WRITE_TTL_MS, 30_000);

  announceWrite(hub, { 'x-miyoo-agent': 'orca-codex-2' }, 'board-c', {
    agentId: 'orca-codex-2',
    name: 'Codex',
    agentType: 'codex',
  });
  const codexAfterWrite = hub.snapshot().agents.find(a => a.agentId === 'orca-codex-2');
  assert.equal(codexAfterWrite.batchId, 'batch-2');
  assert.equal(codexAfterWrite.itemId, 'item-3');
  assert.equal(codexAfterWrite.selector, '.nav-bar');
  assert.ok(codexAfterWrite.ttlMs > 500_000, `expected long TTL preserved, got ${codexAfterWrite.ttlMs}`);

  // 会话断开 / 租约过期自动清理残留光标
  const sessionId = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  const orcaId = expectedOrcaAgentId(sessionId);
  hub.upsert({ agentId: orcaId, name: 'Claude', boardId: 'board-a', action: 'editing' });
  const registry = createAgentRegistry(() => {}, { onRemove: id => hub.removeIfPresent(id) });
  t.after(() => registry.close());
  const reg = registry.register({ agentId: orcaId, agentType: 'claude', name: 'Claude', sessionId });
  registry.remove(orcaId, { leaseToken: reg.leaseToken, requireLease: true });
  assert.equal(hub.snapshot().agents.some(a => a.agentId === orcaId), false);
  assert.equal(hub.snapshot().agents.some(a => a.agentId === 'orca-codex-2'), true);

  // deriveBatchPresence 无有效画板时返回 clear
  assert.equal(deriveBatchPresence({ agentId: 'orca-x', items: [{ id: '1', status: 'done' }] }).mode, 'clear');

  // 支持真实评论 x-anchor.target.css 结构提取选择器
  const cssAnchorDerived = deriveBatchPresence({
    agentId: 'orca-css',
    name: 'Claude',
    batchId: 'batch-css',
    action: 'thinking',
    items: [{
      id: 'comment:c-css',
      sceneId: 'cart',
      status: 'notified',
      anchor: { target: { css: 'body > header > h1', tag: 'H1', text: '购物车' }, x: 0.5, y: 0.2 },
    }],
  });
  assert.equal(cssAnchorDerived.mode, 'active');
  assert.equal(cssAnchorDerived.payload.action, 'thinking');
  assert.equal(cssAnchorDerived.payload.selector, 'body > header > h1');
});

test('[业务] notifyChanges 立即写入光标 presence、不覆盖 acked 条目且 recallChangeItems 撤回同步清理', async t => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'miyoo-presence-notify-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));
  const projectDir = path.join(tmpRoot, 'project');
  const profileDir = path.join(tmpRoot, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId: 'proj-p1',
    scenes: [{ id: 'cart', title: '购物车', route: '/cart', source: { service: 'web', path: '/cart' } }],
  }));
  await writeFile(path.join(projectDir, 'canvas', 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId: 'proj-p1',
    items: [
      {
        id: 'note-1',
        scene: 'cart',
        route: '/cart',
        text: '把标题字号放大',
        status: 'open',
        point: { x: 0.35, y: 0.25 },
        'x-anchor': { target: { css: 'body > header > h1', tag: 'H1', text: '购物车' }, x: 0.35, y: 0.25 },
      },
      {
        id: 'note-2',
        scene: 'cart',
        route: '/cart',
        text: '把结算按钮调亮',
        status: 'open',
        point: { x: 0.7, y: 0.8 },
        'x-anchor': { target: { css: 'button.checkout', tag: 'BUTTON', text: '去结算' }, x: 0.7, y: 0.8 },
      },
    ],
  }));

  // 确认同步评论时正确提取 x-anchor.target.css 与 target.text
  const sheet = await loadChangeSheet({ projectDir, profileDir });
  const c1 = sheet.data.items.find(i => i.id === 'comment:note-1');
  assert.equal(c1.selector, 'body > header > h1');
  assert.equal(c1.elementText, '购物车');

  const hub = createPresenceHub();
  t.after(() => hub.close());
  const sessionId = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  const agentId = expectedOrcaAgentId(sessionId);
  const connectedAgents = [{ agentId, name: 'claude-code', agentType: 'claude', sessionId, canWake: true }];
  const hostAdapter = {
    async inspectSession() { return { ok: true }; },
    async send() { return { ok: true, requestId: 'req-1' }; },
  };

  // 1. notifyChanges 派单第一条后立刻写入 thinking presence，10 分钟 TTL，定位到首条选择器
  const firstNotify = await notifyChanges({
    projectDir,
    profileDir,
    body: { itemIds: ['comment:note-1'], targetAgentId: agentId },
    hostAdapter,
    connectedAgents,
    presenceHub: hub,
  });
  assert.equal(firstNotify.ok, true);
  let live = hub.snapshot().agents.find(a => a.agentId === agentId);
  assert.ok(live);
  assert.equal(live.action, 'thinking');
  assert.equal(live.boardId, 'cart');
  assert.equal(live.itemId, 'comment:note-1');
  assert.equal(live.selector, 'body > header > h1');
  assert.equal(live.ttlMs, PRESENCE_MAX_TTL_MS);

  // 2. recallChangeItems 撤回全部排队条目时同步清理该批次 presence
  const recalled = await recallChangeItems({
    projectDir,
    profileDir,
    expectedEtag: firstNotify.etag,
    body: { itemIds: ['comment:note-1'] },
    connectedAgents,
    presenceHub: hub,
  });
  assert.equal(recalled.ok, true);
  assert.equal(hub.snapshot().agents.some(a => a.agentId === agentId), false);

  // 3. 重新派单并 ack 后处于 editing；再派第二批排队消息时不得覆盖正在 acked/editing 的上下文
  const renotified = await notifyChanges({
    projectDir,
    profileDir,
    body: { itemIds: ['comment:note-1'], targetAgentId: agentId },
    hostAdapter,
    connectedAgents,
    presenceHub: hub,
  });
  await agentAckChanges({
    projectDir,
    profileDir,
    trustedCaller: { agentId, sessionId },
    batchId: renotified.batchId,
    presenceHub: hub,
  });
  live = hub.snapshot().agents.find(a => a.agentId === agentId);
  assert.equal(live.action, 'editing');
  assert.equal(live.itemId, 'comment:note-1');

  const secondNotify = await notifyChanges({
    projectDir,
    profileDir,
    body: { itemIds: ['comment:note-2'], targetAgentId: agentId },
    hostAdapter,
    connectedAgents,
    presenceHub: hub,
  });
  assert.equal(secondNotify.ok, true);
  live = hub.snapshot().agents.find(a => a.agentId === agentId);
  assert.equal(live.action, 'editing');
  assert.equal(live.batchId, renotified.batchId);
  assert.equal(live.itemId, 'comment:note-1');
});

test('[业务] reconcileZombiePresence 清理 replied 与 delivery_failed 批次及 queued/thinking/editing 僵尸光效', t => {
  const hub = createPresenceHub();
  t.after(() => hub.close());

  // 1) queued + replied 批次 -> 立即清除
  hub.upsert({
    agentId: 'agent-replied',
    name: 'Agent Replied',
    boardId: 'home',
    batchId: 'batch-replied',
    itemId: 'item-1',
    action: 'queued',
    ttlMs: 30_000,
  });
  reconcileZombiePresence(hub, {
    batches: [{ batchId: 'batch-replied', agentId: 'agent-replied', status: 'replied', frozenItems: [{ id: 'item-1', sceneId: 'home' }] }],
    items: [{ id: 'item-1', sceneId: 'home', status: 'replied' }],
  });
  assert.deepEqual(hub.snapshot().agents, []);

  // 2) thinking + delivery_failed 批次 -> 立即清除
  hub.upsert({
    agentId: 'agent-failed',
    name: 'Agent Failed',
    boardId: 'home',
    batchId: 'batch-failed',
    itemId: 'item-2',
    action: 'thinking',
    ttlMs: 30_000,
  });
  reconcileZombiePresence(hub, {
    batches: [{ batchId: 'batch-failed', agentId: 'agent-failed', status: 'delivery_failed', frozenItems: [{ id: 'item-2', sceneId: 'home' }] }],
    items: [{ id: 'item-2', sceneId: 'home', status: 'pending' }],
  });
  assert.deepEqual(hub.snapshot().agents, []);

  // 3) editing + item.status === 'replied' -> 立即清除
  hub.upsert({
    agentId: 'agent-item-replied',
    name: 'Agent Item Replied',
    boardId: 'home',
    itemId: 'item-3',
    action: 'editing',
    ttlMs: 30_000,
  });
  reconcileZombiePresence(hub, {
    batches: [],
    items: [{ id: 'item-3', sceneId: 'home', status: 'replied' }],
  });
  assert.deepEqual(hub.snapshot().agents, []);
});

test('[业务] presence：多目标 targets[] 存取、上限裁剪、单项独立过期与旧字段兼容（#165）', t => {
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  t.after(() => { Date.now = realNow; });

  const hub = createPresenceHub();
  t.after(() => hub.close());

  // 1) 上限 20 项裁剪 + 顶层向后兼容
  const manyTargets = Array.from({ length: 24 }, (_, idx) => ({
    boardId: `board-${idx}`,
    itemId: `item-${idx}`,
    selector: `.el-${idx}`,
    action: 'editing',
    ttlMs: 10_000,
  }));
  const stored = hub.upsert({
    agentId: 'agent-multi',
    name: 'Claude',
    targets: manyTargets,
  });
  assert.equal(PRESENCE_MAX_TARGETS, 20);
  assert.equal(stored.targets.length, 20);
  assert.equal(stored.targets[0].itemId, 'item-4');
  assert.equal(stored.targets[19].itemId, 'item-23');
  assert.equal(stored.boardId, 'board-4');
  assert.equal(stored.itemId, 'item-4');

  // 2) 单项独立过期：short-target 过期后自动移除，long-target 保持活跃并提升为顶层字段
  hub.upsert({
    agentId: 'agent-ttl',
    name: 'Codex',
    targets: [
      { targetKey: 't-short', boardId: 'board-short', itemId: 'item-s', ttlMs: 2_000 },
      { targetKey: 't-long', boardId: 'board-long', itemId: 'item-l', ttlMs: 30_000 },
    ],
  });
  fakeNow += 3_000;
  const afterShortExpired = hub.snapshot().agents.find(a => a.agentId === 'agent-ttl');
  assert.ok(afterShortExpired);
  assert.equal(afterShortExpired.targets.length, 1);
  assert.equal(afterShortExpired.targets[0].targetKey, 't-long');
  assert.equal(afterShortExpired.boardId, 'board-long');
  assert.equal(afterShortExpired.itemId, 'item-l');

  // 3) announceWrite 连续多画板自动合并 targets[] 并各自独立过期
  announceWrite(hub, { 'x-miyoo-agent': 'agent-writer' }, 'board-w1', {
    agentId: 'agent-writer',
    name: 'Claude',
  });
  fakeNow += 10_000;
  announceWrite(hub, { 'x-miyoo-agent': 'agent-writer' }, 'board-w2', {
    agentId: 'agent-writer',
    name: 'Claude',
  });
  let writer = hub.snapshot().agents.find(a => a.agentId === 'agent-writer');
  assert.deepEqual(writer.targets.map(entry => entry.boardId), ['board-w1', 'board-w2']);
  assert.ok(writer.targets[1].expiresAt > writer.targets[0].expiresAt);
  fakeNow += 25_000;
  writer = hub.snapshot().agents.find(a => a.agentId === 'agent-writer');
  assert.deepEqual(writer.targets.map(entry => entry.boardId), ['board-w2']);
  assert.equal(writer.boardId, 'board-w2');

  // 4) boardIds[] 兼容输入
  const viaBoardIds = hub.upsert({
    agentId: 'agent-board-ids',
    name: 'Gemini',
    boardIds: ['b-1', 'b-2', 'b-1', 'b-3'],
    action: 'reviewing',
  });
  assert.deepEqual(viaBoardIds.targets.map(entry => entry.boardId), ['b-1', 'b-2', 'b-3']);
  assert.equal(viaBoardIds.boardId, 'b-1');
});

test('[业务] presence：deriveBatchPresence / reconcileZombiePresence 跨 3 块画板与同画板多任务逐条收口（#165）', t => {
  const hub = createPresenceHub();
  t.after(() => hub.close());

  const items = [
    { id: 'item-a1', status: 'acked', boardId: 'board-a', sceneId: 'scene-1', selector: '.a1' },
    { id: 'item-a2', status: 'acked', boardId: 'board-a', sceneId: 'scene-1', selector: '.a2' },
    { id: 'item-b1', status: 'acked', boardId: 'board-b', sceneId: 'scene-1', selector: '.b1' },
    { id: 'item-c1', status: 'acked', boardId: 'board-c', sceneId: 'scene-1', selector: '.c1' },
  ];

  // 派单后全部 4 条未完成任务（跨 3 块画板）同时展入 targets[]
  const applied = applyBatchPresence(hub, {
    agentId: 'orca-multi',
    name: 'Claude',
    batchId: 'batch-multi',
    items,
  });
  assert.equal(applied.mode, 'active');
  assert.equal(applied.agent.targets.length, 4);
  assert.deepEqual(
    applied.agent.targets.map(entry => `${entry.boardId}:${entry.itemId}`),
    ['board-a:item-a1', 'board-a:item-a2', 'board-b:item-b1', 'board-c:item-c1'],
  );

  // 完成 item-a1 后，reconcileZombiePresence 仅收起 item-a1，其余 3 项（含同画板 item-a2）保留
  reconcileZombiePresence(hub, {
    batches: [{ batchId: 'batch-multi', agentId: 'orca-multi', status: 'acked', frozenItems: items }],
    items: [
      { ...items[0], status: 'done' },
      items[1],
      items[2],
      items[3],
    ],
  });
  let live = hub.snapshot().agents.find(a => a.agentId === 'orca-multi');
  assert.ok(live);
  assert.deepEqual(
    live.targets.map(entry => entry.itemId),
    ['item-a2', 'item-b1', 'item-c1'],
  );
  assert.equal(live.itemId, 'item-a2');

  // 全部完成后，reconcileZombiePresence 清理该会话光标
  reconcileZombiePresence(hub, {
    batches: [{ batchId: 'batch-multi', agentId: 'orca-multi', status: 'done', frozenItems: items }],
    items: items.map(item => ({ ...item, status: 'done' })),
  });
  assert.equal(hub.snapshot().agents.some(a => a.agentId === 'orca-multi'), false);
});

test('[业务] presence：targets[0] 过期晋升 targets[1] 时清空旧顶层定位字段且支持 180+ 字符长样式 itemId（#165）', async t => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const hub = createPresenceHub(() => {});
  t.after(() => {
    Date.now = realNow;
    hub.close();
  });

  // 1. P1-1: targets[0] 带完整定位字段，targets[1] 仅带 boardId；targets[0] 过期后顶层无残留
  hub.upsert({
    agentId: 'claude-prune',
    name: 'Claude',
    action: 'editing',
    targets: [
      {
        targetKey: 'item:first',
        boardId: 'board-a',
        sceneId: 'scene-a',
        itemId: 'item-first',
        selector: '.card > .title',
        anchor: { x: 0.3, y: 0.4 },
        x: 0.3,
        y: 0.4,
        route: '/detail',
        ttlMs: 2_000,
      },
      {
        targetKey: 'board:board-b',
        boardId: 'board-b',
        ttlMs: 20_000,
      },
    ],
  });
  now += 5_000;
  const afterPrune = hub.snapshot().agents.find(a => a.agentId === 'claude-prune');
  assert.ok(afterPrune);
  assert.equal(afterPrune.boardId, 'board-b');
  assert.equal(afterPrune.sceneId, undefined);
  assert.equal(afterPrune.itemId, undefined);
  assert.equal(afterPrune.selector, undefined);
  assert.equal(afterPrune.anchor, undefined);
  assert.equal(afterPrune.x, undefined);
  assert.equal(afterPrune.y, undefined);
  assert.equal(afterPrune.route, undefined);

  // 2. P1-2: 含 180+ 字符长选择器样式 itemId 时 applyBatchPresence、POST /api/presence 与 reconcileZombiePresence 全链路通过
  const longItemId = 'style:board-long:' + 'div.container>section.panel>ul.list>li.item>'.repeat(5) + 'button.submit';
  assert.ok(longItemId.length > 180);
  const longItems = [{
    id: longItemId,
    kind: 'style',
    sceneId: 'board-long',
    selector: 'button.submit',
    status: 'acked',
  }];
  const applied = applyBatchPresence(hub, {
    agentId: 'orca-long',
    name: 'Claude',
    batchId: 'batch-long',
    items: longItems,
  });
  assert.equal(applied.mode, 'active');
  assert.equal(applied.agent.itemId, longItemId);
  assert.equal(applied.agent.targets[0].itemId, longItemId);

  // 通过 POST /api/presence 写入长 itemId 同样 200 返回完整 itemId
  const payload = JSON.stringify({
    agentId: 'orca-long-http',
    name: 'Claude',
    action: 'editing',
    targets: [{ boardId: 'board-long', itemId: longItemId, selector: 'button.submit', ttlMs: 15_000 }],
  });
  const req = {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:47631' },
    async *iterator() { yield Buffer.from(payload); },
  };
  const httpRes = await handlePresence(hub, req, '/api/presence', 'http://127.0.0.1:47631');
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.body.agent.itemId, longItemId);
  assert.equal(httpRes.body.agent.targets[0].itemId, longItemId);

  // reconcileZombiePresence 精确收口长 itemId
  reconcileZombiePresence(hub, {
    batches: [{ batchId: 'batch-long', agentId: 'orca-long', status: 'done', frozenItems: longItems }],
    items: [{ ...longItems[0], status: 'done' }],
  });
  assert.equal(hub.snapshot().agents.some(a => a.agentId === 'orca-long'), false);
});

test('[业务] presence：mergeTargets 增量合并、单目标剔除与 done 短保活覆盖（#197）', async t => {
  const hub = createPresenceHub();
  t.after(() => hub.close());

  // 1. 参数校验拒绝非法 mergeTargets / removeBoardIds / removeTargetKeys
  for (const bad of [
    { mergeTargets: 'yes' },
    { removeBoardIds: 'b1' },
    { removeBoardIds: [''] },
    { removeTargetKeys: [123] },
  ]) {
    assert.throws(() => hub.upsert({ agentId: 'a-bad', name: 'Claude', ...bad }), { status: 422 });
  }

  // 2. mergeTargets: true 增量累加多画板不互相顶掉
  const postJson = async body => {
    const req = {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:47631' },
      async *iterator() { yield Buffer.from(JSON.stringify(body)); },
    };
    return handlePresence(hub, req, '/api/presence', 'http://127.0.0.1:47631');
  };

  let res = await postJson({ agentId: 'claude-197', name: 'Claude', boardId: 'b1', action: 'editing', ttlMs: 30_000, mergeTargets: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.agent.boardId, 'b1');

  res = await postJson({ agentId: 'claude-197', name: 'Claude', boardId: 'b2', action: 'generating', ttlMs: 30_000, mergeTargets: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.agent.targets.map(x => x.boardId), ['b1', 'b2']);

  // 3. 对单板发送 done + 2500ms：只缩短该板 TTL，不影响另一块活跃板且顶层保持活跃态
  const beforeDone = Date.now();
  res = await postJson({ agentId: 'claude-197', name: 'Claude', boardId: 'b1', action: 'done', ttlMs: 2_500, mergeTargets: true });
  assert.equal(res.status, 200);
  const b1 = res.body.agent.targets.find(x => x.boardId === 'b1');
  const b2 = res.body.agent.targets.find(x => x.boardId === 'b2');
  assert.equal(b1.action, 'done');
  assert.ok(b1.expiresAt - beforeDone <= 3_500, 'done 短保活应覆盖原有 30s TTL');
  assert.equal(b2.action, 'generating');
  assert.equal(res.body.agent.action, 'generating');

  // 4. removeBoardIds 精准剔除 b1，保留 b2
  res = await postJson({ agentId: 'claude-197', name: 'Claude', action: 'editing', mergeTargets: true, removeBoardIds: ['b1'] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.agent.targets.map(x => x.boardId), ['b2']);
  assert.equal(res.body.agent.boardId, 'b2');

  // 5. removeTargetKeys 剔除最后目标后自动清空会话
  res = await postJson({ agentId: 'claude-197', name: 'Claude', action: 'editing', mergeTargets: true, removeTargetKeys: ['board:b2'] });
  assert.equal(res.status, 200);
  assert.equal(res.body.agent, null);
  assert.equal(hub.snapshot().agents.some(a => a.agentId === 'claude-197'), false);

  // 6. 对不存在会话执行纯移除不会创建幽灵光标
  res = await postJson({ agentId: 'ghost-197', name: 'Claude', action: 'editing', mergeTargets: true, removeBoardIds: ['b1'] });
  assert.equal(res.status, 200);
  assert.equal(res.body.agent, null);
  assert.equal(hub.snapshot().agents.some(a => a.agentId === 'ghost-197'), false);
});


import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { start } from '../server.mjs';
import {
  ANNOUNCE_WRITE_TTL_MS,
  PRESENCE_MAX_TTL_MS,
  announceWrite,
  applyBatchPresence,
  createPresenceHub,
  deriveBatchPresence,
} from '../presence.mjs';
import { createAgentRegistry, expectedOrcaAgentId } from '../agents.mjs';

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

test('Presence HTTP/SSE 同步、TTL 清除、请求体与 Host 边界', async t => {
  const app = await start({ port: 0 });
  t.after(async () => { app.server.closeAllConnections(); await app.close(); });
  const events = await stream(app, t);
  assert.equal((await events()).presence, false);
  assert.deepEqual(await events(), { presence: true, payload: { agents: [] } });
  const file = new URL('../../../examples/schema-v0/canvas/canvas.json', import.meta.url);
  const before = await readFile(file);
  const post = ({ headers, ...options }) => json(app, '/api/presence', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, ...options,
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
  assert.equal((await post({ chunks: [Buffer.alloc(16384), 'x'] })).status, 413);
  assert.equal((await post({ headers: { 'Content-Length': 16385 } })).status, 413);
  assert.equal((await post({ headers: { Origin: originMismatch }, body: '{}' })).status, 403);
  const wrongHost = await request(app, '/api/presence', { headers: { Host: 'localhost' } });
  assert.equal(wrongHost.statusCode, 421);
  wrongHost.resume();
  await post({ body: JSON.stringify(update) });
  assert.equal((await nextPresence())[0].agentId, update.agentId);
  assert.equal((await json(app, '/api/presence/codex%3A1', { method: 'DELETE' })).status, 200);
  assert.deepEqual(await nextPresence(), []);
  assert.deepEqual(await readFile(file), before);
});

test('Issue #69: 批次接单自动亮光标、逐项切换、全部完成短暂停留并清除、多 Agent 隔离与 30s announceWrite', t => {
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
});

import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { start } from '../server.mjs';
import { createPresenceHub } from '../presence.mjs';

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
    { label: 'x'.repeat(81) }, { action: 'invalid' }, { ttlMs: 999 }, { ttlMs: 60001 }, { ttlMs: 1000.1 },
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

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { start } from '../../server/server.mjs';

const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const fixture = new URL('../../../examples/schema-v0/', import.meta.url);
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

function launch(t, cli, env = process.env) {
  const child = spawn(process.execPath, [server, ...cli], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) reject(new Error('MCP 退出 ' + code + ' ' + stderr));
    pending.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const reply = pending.get(packet.id);
    assert.ok(reply, '收到未请求的 MCP 响应');
    pending.delete(packet.id);
    reply.resolve(packet);
  });
  t.after(async () => {
    child.stdin.end();
    const [code] = await exited;
    assert.equal(code, 0, stderr);
  });
  async function rpc(method, params, badJson = false) {
    const id = badJson ? null : ++serial;
    const packet = { jsonrpc: '2.0', method, params, id };
    const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    child.stdin.write((badJson ? '{' : JSON.stringify(packet)) + '\n');
    return result;
  }
  async function tool(name, args, fail = false) {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    assert.equal(error, undefined);
    assert.equal(Boolean(result.isError), fail, result.content[0].text);
    return fail ? result.content[0].text : JSON.parse(result.content[0].text);
  }
  return { rpc, tool, notification: method => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}

async function eventReader(response) {
  const iterator = response.body.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
  let buffer = '';
  return async function nextPresence() {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await iterator.next();
        assert.ok(!done, 'SSE 提前关闭');
        buffer += value;
      }
      const at = buffer.indexOf('\n\n');
      const message = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      if (message.startsWith('event: presence\n')) return JSON.parse(message.split('data: ')[1]).agents;
    }
  };
}

test('stdio MCP 协议与项目增量写入，并行 Presence 经真实 HTTP/SSE 广播', { timeout: 12000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-'));
  await cp(fixture, project, { recursive: true });
  const canvas = path.join(project, 'canvas/canvas.json');
  const layout = path.join(project, 'canvas/layout.json');
  const app = await start({ project, port: 0 });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(project, { recursive: true, force: true });
  });
  const c = launch(t, ['--project', project, '--server', app.origin]);
  assert.deepEqual((await c.rpc('initialize', { protocolVersion: '2025-03-26' })).result, {
    protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'miyoo-canvas', version: '0.0.0' },
  });
  c.notification('notifications/initialized');
  assert.deepEqual((await c.rpc('ping')).result, {});
  assert.equal((await c.rpc('ping', null, true)).error.code, -32700);
  assert.equal((await c.rpc('unknown')).error.code, -32601);
  assert.equal((await c.rpc('tools/call', {})).error.code, -32602);
  assert.deepEqual((await c.rpc('tools/list')).result.tools.map(tool => tool.name), [
    'canvas_get_state', 'canvas_upsert_board', 'canvas_set_presence', 'canvas_clear_presence',
  ]);
  const prior = await c.tool('canvas_get_state', {});
  assert.ok(prior.groups.length && prior.pages.length && prior.boards.length);
  const response = await fetch(app.origin + '/api/events', { signal: AbortSignal.timeout(8000) });
  const next = await eventReader(response);
  assert.deepEqual(await next(), []);
  const boardId = 'generated-board';
  const upsert = { boardId, title: '实时新增', parent: 'checkout-flow', device: { w: 320, h: 640 },
    x: 21, y: -40, 'x-agent-status': 'building', agentId: 'mcp-alpha', agentName: 'Codex', label: '构建中' };
  const result = await c.tool('canvas_upsert_board', upsert);
  assert.deepEqual(result.board.source, { kind: 'placeholder' });
  assert.deepEqual(result.position, { x: 21, y: -40 });
  assert.equal((await next())[0].agentId, 'mcp-alpha');
  const newDevice = { w: 360, h: 720 };
  await Promise.all([
    c.tool('canvas_upsert_board', { boardId, title: '实时更新', device: newDevice, x: 88, 'x-agent-status': 'ready' }),
    c.tool('canvas_upsert_board', { boardId: 'parallel-board', title: '另一块', x: 2100, y: 356 }),
  ]);
  await Promise.all([
    c.tool('canvas_set_presence', { agentId: 'mcp-beta', name: 'Gemini', boardId, x: 0.1, y: 0.9 }),
    c.tool('canvas_set_presence', { agentId: 'mcp-gamma', name: 'Claude', x: -210, y: 140 }),
  ]);
  assert.equal((await next()).length, 2);
  assert.deepEqual((await next()).map(agent => agent.agentId).sort(), ['mcp-alpha', 'mcp-beta', 'mcp-gamma']);
  await c.tool('canvas_clear_presence', { agentId: 'mcp-beta' });
  assert.deepEqual((await next()).map(agent => agent.agentId), ['mcp-alpha', 'mcp-gamma']);
  const state = await c.tool('canvas_get_state', {});
  assert.equal(state.boards.length, prior.boards.length + 2);
  assert.deepEqual(state.boards.find(board => board.id === boardId), {
    id: boardId, title: '实时更新', parent: 'checkout-flow', position: { x: 88, y: -40 },
    source: { kind: 'placeholder' }, device: newDevice, 'x-agent-status': 'ready',
  });
  assert.deepEqual((await readJson(layout)).nodes['parallel-board'], { x: 2100, y: 356 });
  const beforeInvalid = await Promise.all([readFile(canvas, 'utf8'), readFile(layout, 'utf8')]);
  assert.match(await c.tool('canvas_upsert_board', { boardId, parent: 'missing-parent', x: 72 }, true), /parent/);
  assert.match(await c.tool('canvas_upsert_board', { boardId, device: { w: -1, h: 720 } }, true), /device/);
  assert.deepEqual(await Promise.all([readFile(canvas, 'utf8'), readFile(layout, 'utf8')]), beforeInvalid);
  for (const content of beforeInvalid) assert.doesNotMatch(content, /mcp-(?:alpha|beta|gamma)|agentId|expiresAt/);
});

test('MIYOO_PROJECT 与 MIYOO_SERVER 配置下，服务离线仍保存画板并创建缺省布局', { timeout: 6000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-offline-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await cp(fixture, project, { recursive: true });
  const file = path.join(project, 'canvas/layout.json');
  await unlink(file);
  const app = await start({ project, port: 0 });
  await app.close();
  const c = launch(t, [], { ...process.env, MIYOO_PROJECT: project, MIYOO_SERVER: app.origin });
  const result = await c.tool('canvas_upsert_board', { boardId: 'offline-board', x: 15, agentId: 'offline' });
  assert.equal(result.board.id, 'offline-board');
  assert.deepEqual((await readJson(file)).nodes['offline-board'], { x: 15, y: 0 });
  assert.match(await c.tool('canvas_set_presence', { agentId: 'offline', name: 'Codex' }, true), /fetch failed/);
});

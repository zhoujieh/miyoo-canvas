import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../../server/src/server.mjs';
import { selectProjectFromRoots } from '../src/project-routing.mjs';
import { serve } from '../src/server.mjs';
import { isolateProcessAgentEnv } from './helpers/test-utils.mjs';

const execFileAsync = promisify(execFile);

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

async function waitFor(check, { timeoutMs = 2000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  if (lastError) throw lastError;
  return check();
}

test('[MCP] boards：多 building 占位板并存、单板转 url 局部结算与空场景提示（#201）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-201-boards-'));
  const miyooHome = path.join(temp, 'home');
  isolateProcessAgentEnv(t, { MIYOO_HOME: miyooHome });
  const projRaw = path.join(temp, 'proj');
  await mkdir(path.join(projRaw, 'canvas'), { recursive: true });
  await writeFile(path.join(projRaw, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '测试项目',
    groups: [
      { id: 'scene-large', title: '大屏适配', kind: 'free', nav: true },
    ],
    scenes: [],
  }, null, 2));
  await writeFile(path.join(projRaw, 'canvas', 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {},
  }, null, 2));
  const proj = await realpath(projRaw);

  const app = await start({ project: proj, port: 0, lock: true, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const agentId = 'claude-201-builder';
  const session = serve({
    input,
    output,
    project: proj,
    server: app.origin,
    miyooHomeDir: miyooHome,
    agentId,
    heartbeatMs: 500,
    agentTtlMs: 10_000,
  });
  t.after(() => { input.end(); session.close?.(); });

  const initRes = await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'Claude Code' }, capabilities: {} },
  });
  assert.match(initRes.result.instructions, /x-agent-status.*building/);

  // 1) miyoo_get_state 标记 0 画板空场景 empty: true 并附 _workflowHint
  const stateRes = await sendRpc(input, output, {
    id: 2,
    method: 'tools/call',
    params: { name: 'miyoo_get_state', arguments: {} },
  });
  const state = JSON.parse(stateRes.result.content[0].text);
  assert.equal(state.groups[0].id, 'scene-large');
  assert.equal(state.groups[0].boardCount, 0);
  assert.equal(state.groups[0].empty, true);
  assert.ok(typeof state._workflowHint === 'string' && state._workflowHint.includes('building'));

  // 2) 连续建两块 building 占位板，双板 targets 并存且带 buildingLease
  const b1Res = await sendRpc(input, output, {
    id: 3,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'large-home', title: '大屏首页', parent: 'scene-large', 'x-agent-status': 'building' } },
  });
  const b1Data = JSON.parse(b1Res.result.content[0].text);
  assert.equal(b1Data.pendingReady, true);
  assert.ok(b1Data.nextRequiredAction.includes('large-home'));

  await sendRpc(input, output, {
    id: 4,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'large-detail', title: '大屏详情', parent: 'scene-large', 'x-agent-status': 'building' } },
  });
  let agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    return list.length === 1 && list[0].targets?.length === 2 ? list : null;
  });
  assert.equal(agents.length, 1);
  assert.equal(agents[0].targets.length, 2);
  assert.ok(agents[0].targets.every(x => x.action === 'generating' && x.buildingLease === true));

  // 3) 仅更新 large-home 为真实 url（未显式传 ready）→ 自动转 ready 并局部结算 large-home，large-detail 保持 generating
  const finishB1 = await sendRpc(input, output, {
    id: 5,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'large-home', source: { kind: 'url', url: 'https://example.com/large' } } },
  });
  const finishB1Data = JSON.parse(finishB1.result.content[0].text);
  assert.equal(finishB1Data.board['x-agent-status'], 'ready');
  agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    const home = list[0]?.targets?.find(x => x.boardId === 'large-home');
    return list.length === 1 && home?.action === 'done' ? list : null;
  });
  assert.equal(agents.length, 1);
  assert.equal(agents[0].action, 'generating');
  assert.equal(agents[0].boardId, 'large-detail');
  assert.equal(agents[0].targets.find(x => x.boardId === 'large-home').action, 'done');
  assert.equal(agents[0].targets.find(x => x.boardId === 'large-detail').action, 'generating');
});

test('[MCP][隔离] project-routing：多 root 同属父画布项目时归一去重不报 ambiguous-roots（#201）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-201-roots-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const fakeHome = await realpath(temp);
  const parentProj = path.join(fakeHome, 'shop265');
  const subRepo = path.join(parentProj, 'wsxc_album');
  await mkdir(path.join(parentProj, 'canvas'), { recursive: true });
  await writeFile(path.join(parentProj, 'canvas', 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, scenes: [] }));
  await mkdir(subRepo, { recursive: true });
  await execFileAsync('git', ['init', subRepo]);

  const single = await selectProjectFromRoots([subRepo], { homeDir: fakeHome });
  assert.equal(single.project, parentProj);

  const multi = await selectProjectFromRoots([parentProj, subRepo], { homeDir: fakeHome });
  assert.equal(multi.project, parentProj);
  assert.equal(multi.reason, 'unique-initialized-root');
});

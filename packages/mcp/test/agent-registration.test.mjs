import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { mkdir, cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveMcpServerTarget, serve, shouldAutoRegisterAgent } from '../src/server.mjs';
import { expectedOrcaAgentId } from '../../server/src/domains/agents-host/agents.mjs';
import { start } from '../../server/src/server.mjs';
import { canvasOriginFor } from '../../server/src/domains/kernel/control.mjs';
import { mergeConnectedAndPresence, selectChangeSheetTarget } from '../../canvas/src/agents/agent-target.mjs';
import { lockFilePath, profileDirFor, projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';

const execFileAsync = promisify(execFile);

async function sendRpc(input, output, message) {
  return new Promise(resolve => {
    const onData = chunk => {
      const lines = chunk.toString('utf8').split('\n').filter(Boolean);
      for (const line of lines) {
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

test('[MCP] MCP initialize 读取 clientInfo.name 并登记、心跳续期，stdin 关闭后主动注销', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-reg-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), proj, { recursive: true });

  const app = await start({ project: proj, port: 0, lock: true });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const sessionId = 'orca_session_id:12345678-1234-4123-8123-1234567890ab';
  const instance = serve({
    input,
    output,
    project: proj,
    server: app.origin,
    sessionId,
    heartbeatMs: 120,
    agentTtlMs: 5000,
  });

  const res = await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'claude-code', version: '1.0.0' },
    },
  });
  assert.equal(res.result.serverInfo.name, 'miyoo-canvas');

  // 等待异步登记请求到达
  let agents = [];
  for (let i = 0; i < 200; i += 1) {
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    if (data.agents.length) {
      agents = data.agents;
      break;
    }
    await delay(25);
  }
  const expectedId = 'orca-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agentId, expectedId);
  assert.equal(agents[0].agentType, 'claude-code');
  assert.equal(agents[0].canWake, true);

  // 关闭 stdin，应主动注销
  input.end();
  for (let i = 0; i < 20; i += 1) {
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    if (!data.agents.length) {
      agents = data.agents;
      break;
    }
    await delay(25);
  }
  assert.equal(agents.length, 0);
  instance.close();
});

test('[MCP] 无受信任调用方身份（resolveTrustedCaller 为 null）时不新造身份登记', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-anon-'));
  const oldHome = process.env.MIYOO_HOME;
  const savedEnv = {
    MIYOO_AGENT_ID: process.env.MIYOO_AGENT_ID,
    MIYOO_ORCA_SESSION_ID: process.env.MIYOO_ORCA_SESSION_ID,
    ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
    ORCA_SESSION_ID: process.env.ORCA_SESSION_ID,
  };
  delete process.env.MIYOO_AGENT_ID;
  delete process.env.MIYOO_ORCA_SESSION_ID;
  delete process.env.ORCA_AGENT_SESSION_ID;
  delete process.env.ORCA_SESSION_ID;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), proj, { recursive: true });

  const app = await start({ project: proj, port: 0, lock: true });
  t.after(async () => {
    await app.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({ input, output, project: proj, server: app.origin });
  await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'antigravity' } },
  });
  await delay(100);
  const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
  assert.equal(data.agents.length, 0);
  instance.close();
});

test('[MCP] Worker git worktree 归属主项目可登记，无关项目不串项目', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-wt-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const mainRepo = path.join(temp, 'main-repo');
  const worktreeDir = path.join(temp, 'wt-branch');
  const otherRepo = path.join(temp, 'other-repo');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), mainRepo, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), otherRepo, { recursive: true });

  await execFileAsync('git', ['init', '-b', 'main'], { cwd: mainRepo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
  await execFileAsync('git', ['add', '.'], { cwd: mainRepo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
  await execFileAsync('git', ['worktree', 'add', '-b', 'feat', worktreeDir], { cwd: mainRepo });

  const app = await start({ project: mainRepo, port: 0, lock: true });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  // 1) worktree 应归属 mainRepo 并登记成功
  const inWt = new PassThrough();
  const outWt = new PassThrough();
  const wtSession = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  const srvWt = serve({ input: inWt, output: outWt, project: worktreeDir, server: app.origin, sessionId: wtSession });
  await sendRpc(inWt, outWt, { id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity' } } });

  // 2) 无关项目不应出现在 mainRepo
  const inOther = new PassThrough();
  const outOther = new PassThrough();
  const otherSession = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  const srvOther = serve({ input: inOther, output: outOther, project: otherRepo, server: app.origin, sessionId: otherSession });
  await sendRpc(inOther, outOther, { id: 1, method: 'initialize', params: { clientInfo: { name: 'cursor' } } });

  let agents = [];
  for (let i = 0; i < 200; i += 1) {
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    if (data.agents.length) {
      agents = data.agents;
      break;
    }
    await delay(25);
  }
  const expectedWtId = 'orca-' + createHash('sha256').update(wtSession).digest('hex').slice(0, 12);
  assert.deepEqual(agents.map(a => a.agentId), [expectedWtId]);
  srvWt.close();
  srvOther.close();
});

async function reserveEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(err => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function waitUntil(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(25);
  }
  return null;
}

test('[MCP] 建议1 & 建议5: clientInfo 清洗、心跳续期带令牌、服务重启后重登记、MCP 先于服务启动', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-s5-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), proj, { recursive: true });

  const port = await reserveEphemeralPort();
  const serverOrigin = canvasOriginFor(port);
  const sessionId = 'orca_session_id:33333333-3333-4333-8333-333333333333';
  const expectedId = 'orca-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 12);

  let app = null;
  let instance = null;
  t.after(async () => {
    instance?.close();
    await app?.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  // 1) MCP 先于服务启动
  const input = new PassThrough();
  const output = new PassThrough();
  instance = serve({
    input,
    output,
    project: proj,
    server: serverOrigin,
    sessionId,
    heartbeatMs: 100,
    agentTtlMs: 5000,
  });
  await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: '  Claude\u0000\n  Code\u202e ' } },
  });
  await delay(150);

  // 启动服务后应在下一次心跳内自动完成登记，且 name 已清洗
  app = await start({ project: proj, port });
  let regPosts = [];
  const trackPosts = srv => {
    srv.on('request', req => {
      if (req.method === 'POST' && req.url?.endsWith('/api/agents')) {
        regPosts.push({ token: req.headers['x-miyoo-agent-token'] ?? null });
      }
    });
  };
  trackPosts(app.server);

  const firstAgents = await waitUntil(async () => {
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    return data.agents.length ? data.agents : null;
  });
  assert.ok(firstAgents);
  assert.equal(firstAgents[0].agentId, expectedId);
  assert.equal(firstAgents[0].name, 'Claude Code');

  // 2) 心跳持续续期且后续心跳携带 leaseToken
  const renewed = await waitUntil(() => (regPosts.length >= 3 ? regPosts : null));
  assert.ok(renewed);
  assert.equal(renewed[0].token, null);
  assert.ok(typeof renewed[1].token === 'string' && renewed[1].token.length >= 32);
  assert.equal(renewed[2].token, renewed[1].token);

  // 3) 服务端同端口重启后，下一次心跳内重新登记并拿到新 leaseToken
  await app.close();
  regPosts = [];
  app = await start({ project: proj, port });
  trackPosts(app.server);

  const reRegistered = await waitUntil(async () => {
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    return data.agents.length && regPosts.length >= 2 ? { agents: data.agents, posts: regPosts } : null;
  });
  assert.ok(reRegistered);
  assert.equal(reRegistered.agents[0].agentId, expectedId);
  assert.ok(reRegistered.posts[1].token && reRegistered.posts[1].token !== renewed[1].token);

  input.end();
});

test('[MCP] 建议6: stdin 在初始心跳 POST 在途时关闭，仍等待完成后主动注销', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-s6-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), proj, { recursive: true });

  const app = await start({ project: proj, port: 0, lock: true });
  let delayedFirstPost = false;
  let postInFlightResolve = null;
  const postInFlightStarted = new Promise(resolve => { postInFlightResolve = resolve; });
  const methods = [];

  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.url?.includes('/api/agents')) {
      methods.push(req.method);
      if (req.method === 'POST' && !delayedFirstPost) {
        delayedFirstPost = true;
        postInFlightResolve();
        await delay(150);
      }
    }
    const headers = { ...req.headers, host: new URL(app.origin).host, 'x-miyoo-control-token': app.controlToken };
    delete headers['content-length'];
    const upstream = await fetch(new URL(req.url, app.origin), {
      method: req.method,
      headers,
      ...(chunks.length ? { body } : {}),
    });
    res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyOrigin = `http://127.0.0.1:${proxy.address().port}`;

  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const sessionId = 'orca_session_id:77777777-7777-4777-8777-777777777777';
  const instance = serve({
    input,
    output,
    project: proj,
    server: proxyOrigin,
    sessionId,
    heartbeatMs: 5000,
    agentTtlMs: 10000,
  });

  await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'codex' } },
  });
  await postInFlightStarted;
  // 此时首个 POST /api/agents 仍在途（延迟 150ms），立即关闭 stdin
  input.end();

  const deleted = await waitUntil(async () => {
    if (!methods.includes('DELETE')) return false;
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    return data.agents.length === 0;
  });
  assert.equal(deleted, true);
  assert.deepEqual(methods.slice(0, 2), ['POST', 'DELETE']);
  instance.close();
});

test('[MCP] M3 联调: 真实 MCP 登记 + 在场使用同一受信任身份，单头像且「正在处理 > 上次处理」生效', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-m3-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  const projectId = projectIdFor(await realpath(proj));

  const delivered = [];
  const hostAdapter = {
    async preflight() { return { ok: true }; },
    async send(args) {
      delivered.push(args);
      return { ok: true, requestId: `m3-${delivered.length}` };
    },
  };
  const app = await start({ project: proj, port: 0, lock: true, hostAdapter });

  const s1 = 'orca_session_id:88888888-8888-4888-8888-888888888888';
  const s2 = 'orca_session_id:99999999-9999-4999-8999-999999999999';
  const id1 = 'orca-' + createHash('sha256').update(s1).digest('hex').slice(0, 12);
  const id2 = 'orca-' + createHash('sha256').update(s2).digest('hex').slice(0, 12);

  const in1 = new PassThrough();
  const out1 = new PassThrough();
  const in2 = new PassThrough();
  const out2 = new PassThrough();
  const srv1 = serve({ input: in1, output: out1, project: proj, server: app.origin, sessionId: s1, heartbeatMs: 120, agentTtlMs: 10000 });
  const srv2 = serve({ input: in2, output: out2, project: proj, server: app.origin, sessionId: s2, heartbeatMs: 120, agentTtlMs: 10000 });

  t.after(async () => {
    srv1.close();
    srv2.close();
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  await Promise.all([
    sendRpc(in1, out1, { id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-code' } } }),
    sendRpc(in2, out2, { id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity' } } }),
  ]);

  assert.ok(await waitUntil(async () => {
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    return data.agents.length === 2;
  }));

  // 模型自报伪造 agentId 时，在场与写画板仍强制使用各自受信任登记 ID
  const upsertRes = await sendRpc(in1, out1, {
    id: 2,
    method: 'tools/call',
    params: {
      name: 'miyoo_upsert_board',
      arguments: {
        boardId: 'cart-ready',
        title: '购物车有商品-更新',
        'x-agent-status': 'building',
        agentId: 'spoof-model-1',
        agentName: 'Claude\nSpoof',
        label: '正在改购物车',
      },
    },
  });
  assert.equal(upsertRes.result.isError, undefined);

  const setRes2 = await sendRpc(in2, out2, {
    id: 2,
    method: 'tools/call',
    params: {
      name: 'miyoo_set_presence',
      arguments: {
        agentId: 'spoof-model-2',
        name: 'Antigravity',
        boardId: 'cart-empty',
        action: 'editing',
      },
    },
  });
  assert.equal(setRes2.result.isError, undefined);

  assert.ok(await waitUntil(async () => {
    const [agentsData, presenceData] = await Promise.all([
      fetch(`${app.origin}/${app.slug}/api/agents`).then(r => r.json()),
      fetch(`${app.origin}/${app.slug}/api/presence`).then(r => r.json()),
    ]);
    const merged = mergeConnectedAndPresence(agentsData.agents, presenceData.agents);
    const m1 = merged.find(a => a.agentId === id1);
    return merged.length === 2 && m1?.working === true && m1?.boardId === 'cart-ready' && m1?.lastBoardId === 'cart-ready';
  }));
  const [agentsData, presenceData] = await Promise.all([
    fetch(`${app.origin}/${app.slug}/api/agents`).then(r => r.json()),
    fetch(`${app.origin}/${app.slug}/api/presence`).then(r => r.json()),
  ]);
  const merged = mergeConnectedAndPresence(agentsData.agents, presenceData.agents);
  // 每个真实会话只对应一个头像，绝不分裂出 spoof-model-1 / spoof-model-2
  assert.equal(merged.length, 2);
  assert.deepEqual(new Set(merged.map(a => a.agentId)), new Set([id1, id2]));
  const m1 = merged.find(a => a.agentId === id1);
  assert.equal(m1.working, true);
  assert.equal(m1.boardId, 'cart-ready');
  assert.equal(m1.lastBoardId, 'cart-ready');

  // 1) 完成构建切回 ready（idle）后，工作态结束但 lastBoardId 保留 -> 自动选人命中「上次处理」id1
  await sendRpc(in1, out1, {
    id: 3,
    method: 'tools/call',
    params: {
      name: 'miyoo_upsert_board',
      arguments: { boardId: 'cart-ready', 'x-agent-status': 'ready' },
    },
  });
  assert.ok(await waitUntil(async () => {
    const [agentsAfterReady, presenceAfterReady] = await Promise.all([
      fetch(`${app.origin}/${app.slug}/api/agents`).then(r => r.json()),
      fetch(`${app.origin}/${app.slug}/api/presence`).then(r => r.json()),
    ]);
    const mergedReady = mergeConnectedAndPresence(agentsAfterReady.agents, presenceAfterReady.agents);
    const m = mergedReady.find(a => a.agentId === id1);
    return m && m.working === false && m.lastBoardId === 'cart-ready';
  }));
  const [agentsAfterReady, presenceAfterReady] = await Promise.all([
    fetch(`${app.origin}/${app.slug}/api/agents`).then(r => r.json()),
    fetch(`${app.origin}/${app.slug}/api/presence`).then(r => r.json()),
  ]);
  const mergedReady = mergeConnectedAndPresence(agentsAfterReady.agents, presenceAfterReady.agents);
  assert.equal(mergedReady.find(a => a.agentId === id1).working, false);
  assert.equal(mergedReady.find(a => a.agentId === id1).lastBoardId, 'cart-ready');

  const { fetchPageToken } = await import('../../server/test/helpers/fetch-page-token.mjs');
  const pageToken = await fetchPageToken(app.origin, app.slug);
  assert.ok(pageToken);

  const changes0 = await fetch(`${app.origin}/${app.slug}/api/changes`).then(r => r.json());
  const draftRes = await fetch(`${app.origin}/${app.slug}/api/changes`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: app.origin,
      'X-Miyoo-Page-Token': pageToken,
      'If-Match': `"${changes0.etag ?? 'missing'}"`,
    },
    body: JSON.stringify({
      op: 'upsertStyle',
      projectId,
      sceneId: 'cart-ready',
      route: '/cart',
      selector: '.pay',
      changes: [{ prop: 'color', before: '#000', after: '#111' }],
    }),
  });
  const draftJson = await draftRes.json();
  assert.equal(draftRes.status, 200, JSON.stringify(draftJson));
  const draftItems = draftJson.data.items;

  assert.equal(selectChangeSheetTarget({ agents: mergedReady, items: draftItems }).agentId, id1);

  // 2) 当 id2 正在处理同一画板 cart-ready，而 id1 只是上次处理时 -> 正在处理 > 上次处理，前端与服务端都选 id2
  const setRes2Again = await sendRpc(in2, out2, {
    id: 3,
    method: 'tools/call',
    params: {
      name: 'miyoo_set_presence',
      arguments: { agentId: 'spoof-model-2', name: 'Antigravity', boardId: 'cart-ready', action: 'editing' },
    },
  });
  assert.equal(setRes2Again.result.isError, undefined);
  const [agentsNow, presenceNow] = await Promise.all([
    fetch(`${app.origin}/${app.slug}/api/agents`).then(r => r.json()),
    fetch(`${app.origin}/${app.slug}/api/presence`).then(r => r.json()),
  ]);
  const mergedNow = mergeConnectedAndPresence(agentsNow.agents, presenceNow.agents);
  assert.equal(selectChangeSheetTarget({ agents: mergedNow, items: draftItems }).agentId, id2);

  const notifyRes = await fetch(`${app.origin}/${app.slug}/api/changes/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Miyoo-Page-Token': pageToken },
    body: JSON.stringify({ projectId }),
  });
  assert.equal(notifyRes.status, 200);
  const notifyData = await notifyRes.json();
  assert.equal(notifyData.batch.agentId, id2);
  assert.equal(delivered.at(-1).sessionId, s2);
});

test('[MCP] 建议1: 在场上报后台串行排队不阻塞 miyoo_upsert_board，仍带租约令牌且失败不影响写入', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-async-presence-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  const projectId = projectIdFor(await realpath(proj));

  const sessionId = 'orca_session_id:abababab-8888-4888-8888-cdcdcdcdcdcd';
  const expectedAgentId = 'orca-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
  let failPresence = false;
  let releaseFirstPresence = null;
  let firstPresenceArrived = null;
  const firstPresenceArrivedPromise = new Promise(resolve => { firstPresenceArrived = resolve; });
  const firstPresenceGate = new Promise(resolve => { releaseFirstPresence = resolve; });
  let inFlightPresence = 0;
  let maxConcurrentPresence = 0;
  const presenceEvents = [];

  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      if (req.url === '/api/projects' || req.url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          projectDir: await realpath(proj),
          projectId,
          slug: 'demo',
          projects: [{ projectId, slug: 'demo', projectDir: await realpath(proj) }],
        }));
        return;
      }
      if (req.url === '/demo/api/agents' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          agent: { agentId: expectedAgentId },
          leaseToken: 'lease-async-1',
        }));
        return;
      }
      if (req.url === '/demo/api/presence' && req.method === 'POST') {
        inFlightPresence += 1;
        maxConcurrentPresence = Math.max(maxConcurrentPresence, inFlightPresence);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const token = req.headers['x-miyoo-agent-token'] ?? null;
        if (presenceEvents.length === 0) {
          firstPresenceArrived();
          await firstPresenceGate;
        }
        inFlightPresence -= 1;
        presenceEvents.push({
          action: body.action,
          boardId: body.boardId,
          token,
          failed: failPresence,
        });
        if (failPresence) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'presence boom' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, agent: body }));
        return;
      }
      if (req.url?.startsWith('/demo/api/agents/') && req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();
  const origin = canvasOriginFor(port);

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({ input, output, project: proj, server: origin, sessionId, heartbeatMs: 60_000, agentTtlMs: 60_000 });
  t.after(async () => {
    releaseFirstPresence?.();
    instance.close();
    await new Promise(resolve => mockServer.close(resolve));
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  await sendRpc(input, output, { id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity' } } });

  // 1) 首条 presence 请求被阻塞在闸门处时，连续两次 miyoo_upsert_board 仍立即返回，释放闸门后后台按顺序串行带令牌到达
  const r1 = await sendRpc(input, output, {
    id: 2,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'cart-ready', 'x-agent-status': 'building' } },
  });
  const r2 = await sendRpc(input, output, {
    id: 3,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'cart-ready', 'x-agent-status': 'ready' } },
  });
  assert.equal(r1.result.isError, undefined);
  assert.equal(r2.result.isError, undefined);
  await firstPresenceArrivedPromise;
  // 闸门未放行前，第 2 条 presence 必须仍在队列中等待，不会并发发出
  await delay(50);
  assert.equal(inFlightPresence, 1);
  assert.equal(presenceEvents.length, 0);
  releaseFirstPresence();

  assert.ok(await waitUntil(() => presenceEvents.length === 2, 3000));
  assert.equal(maxConcurrentPresence, 1);
  assert.deepEqual(presenceEvents.map(e => ({ action: e.action, boardId: e.boardId, token: e.token })), [
    { action: 'generating', boardId: 'cart-ready', token: 'lease-async-1' },
    { action: 'done', boardId: 'cart-ready', token: 'lease-async-1' },
  ]);

  // 2) 在场上报返回 500 时，miyoo_upsert_board 写入仍正常成功
  failPresence = true;
  const r3 = await sendRpc(input, output, {
    id: 4,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'cart-ready', title: '失败不影响写入' } },
  });
  assert.equal(r3.result.isError, undefined);
  assert.ok(await waitUntil(() => presenceEvents.length === 3, 2000));
  assert.equal(presenceEvents[2].action, 'editing');
  assert.equal(presenceEvents[2].failed, true);
});

test('[MCP] 开发预览目标解析：托管当前项目时自动连向 47632，不误连未托管项目与 47631', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-target-'));
  const homeDir = path.join(temp, 'user-home');
  const devHomeDir = path.join(homeDir, '.miyoo-dev');
  const devProject = path.join(temp, 'dev-proj');
  const otherProject = path.join(temp, 'other-proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), devProject, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), otherProject, { recursive: true });
  t.after(() => rm(temp, { recursive: true, force: true }));

  const devProjectReal = await realpath(devProject);
  const devProjectId = projectIdFor(devProjectReal);
  const devProfile = profileDirFor(devProjectId, devHomeDir);
  const devPort = await reserveEphemeralPort();
  const installedPort = await reserveEphemeralPort();
  const lockPath = lockFilePath(devPort, devHomeDir);
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ port: devPort, pid: process.pid, projectDir: devProjectReal }));

  const mockFetchStatus = async origin => {
    if (origin === canvasOriginFor(devPort)) {
      return {
        ok: true,
        port: devPort,
        projectDir: devProjectReal,
        profileDir: devProfile,
        projects: [{ projectDir: devProjectReal, profileDir: devProfile, projectId: devProjectId }],
      };
    }
    return null;
  };

  // 1) 未传端口/服务且当前项目正由开发预览托管 -> 自动连向开发预览端口并同步 miyooHomeDir / profileDir
  const devResolved = await resolveMcpServerTarget({
    project: devProject,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockFetchStatus,
  });
  assert.equal(devResolved.reason, 'dev-preview-lock');
  assert.equal(devResolved.isDevPreview, true);
  assert.equal(devResolved.server, canvasOriginFor(devPort));
  assert.equal(devResolved.miyooHomeDir, devHomeDir);
  assert.equal(devResolved.profileDir, devProfile);

  // 2) 未开启开发预览的普通项目 -> 仍保持走安装端口 47631，不误连开发预览
  const normalResolved = await resolveMcpServerTarget({
    project: otherProject,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockFetchStatus,
  });
  assert.equal(normalResolved.reason, 'default-installed');
  assert.equal(normalResolved.isDevPreview, false);
  assert.equal(normalResolved.server, canvasOriginFor(installedPort));
  assert.equal(normalResolved.miyooHomeDir, null);

  // 3) 隔离测试或显式指定 MIYOO_HOME 到自定义目录 -> 不探测用户 .miyoo-dev，走安装端口
  const isolatedResolved = await resolveMcpServerTarget({
    project: devProject,
    miyooHome: path.join(temp, 'isolated-home'),
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockFetchStatus,
  });
  assert.equal(isolatedResolved.reason, 'default-installed');
  assert.equal(isolatedResolved.server, canvasOriginFor(installedPort));

  // 4) 显式 --server 或 MIYOO_PORT 优先于自动发现
  const explicitPort = await resolveMcpServerTarget({
    project: devProject,
    miyooPort: '49001',
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockFetchStatus,
  });
  assert.equal(explicitPort.reason, 'explicit-port');
  assert.equal(explicitPort.server, canvasOriginFor(49001));

  // 5) 锁文件对应进程已退出 -> 安全回落到默认安装端口
  const deadResolved = await resolveMcpServerTarget({
    project: devProject,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockFetchStatus,
    isPidAlive: () => false,
  });
  assert.equal(deadResolved.reason, 'default-installed');
  assert.equal(deadResolved.server, canvasOriginFor(installedPort));
});

test('[MCP] M1: 仓内子项目（.demo/project）由开发预览托管时，仓根会话自动命中且独立 worktree 不劫持', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-m1-'));
  const oldHome = process.env.MIYOO_HOME;
  const homeDir = path.join(temp, 'user-home');
  const devHomeDir = path.join(homeDir, '.miyoo-dev');
  const repoRoot = path.join(temp, 'repo');
  const demoProject = path.join(repoRoot, '.demo', 'project');
  const demoProfile = path.join(repoRoot, '.demo', 'profile');
  const otherSubdir = path.join(repoRoot, 'examples', 'schema-v0');
  const worktreeDir = path.join(temp, 'wt-branch');
  const unrelatedDir = path.join(temp, 'unrelated');

  await mkdir(repoRoot, { recursive: true });
  await writeFile(path.join(repoRoot, 'README.md'), '# test\n');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), demoProject, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), otherSubdir, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), unrelatedDir, { recursive: true });
  await mkdir(demoProfile, { recursive: true });

  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot });
  await execFileAsync('git', ['add', '.'], { cwd: repoRoot });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  await execFileAsync('git', ['worktree', 'add', '-b', 'feat-m1', worktreeDir], { cwd: repoRoot });

  process.env.MIYOO_HOME = devHomeDir;
  const app = await start({ project: demoProject, profile: demoProfile, port: 0, lock: true, miyooHome: devHomeDir });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  const devPort = Number(new URL(app.origin).port);
  const installedPort = await reserveEphemeralPort();
  const demoProjectReal = await realpath(demoProject);
  const demoProfileReal = await realpath(demoProfile);
  const otherSubdirReal = await realpath(otherSubdir);
  const lockPath = lockFilePath(devPort, devHomeDir);
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ port: devPort, pid: process.pid, projectDir: demoProjectReal, token: app.controlToken }));

  // 场景 1: 仓根打开会话，真实请求 47632 /api/status 并命中 .demo/project
  const rootResolved = await resolveMcpServerTarget({
    project: repoRoot,
    homeDir,
    devPort,
    installedPort,
  });
  assert.equal(rootResolved.reason, 'dev-preview-lock');
  assert.equal(rootResolved.isDevPreview, true);
  assert.equal(rootResolved.server, app.origin);
  assert.equal(rootResolved.miyooHomeDir, devHomeDir);
  assert.equal(await realpath(rootResolved.project), demoProjectReal);
  assert.equal(await realpath(rootResolved.profileDir), demoProfileReal);

  // 用解析出的目标运行真实 MCP serve()，确认可登记且可读/改 .demo/project 画布
  const sessionId = 'orca_session_id:aaaa1111-2222-4333-8444-555555555555';
  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    project: rootResolved.project,
    server: rootResolved.server,
    profile: rootResolved.profileDir,
    miyooHomeDir: rootResolved.miyooHomeDir,
    sessionId,
    heartbeatMs: 120,
    agentTtlMs: 5000,
  });
  t.after(() => instance.close());

  await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-cli', version: '1.0.0' } },
  });
  const expectedId = expectedOrcaAgentId(sessionId);
  let agents = [];
  for (let i = 0; i < 200; i += 1) {
    const data = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
    if (data.agents.length) {
      agents = data.agents;
      break;
    }
    await delay(25);
  }
  assert.deepEqual(agents.map(a => a.agentId), [expectedId]);

  const statusRes = await sendRpc(input, output, {
    id: 2,
    method: 'tools/call',
    params: { name: 'miyoo_status', arguments: {} },
  });
  const statusData = JSON.parse(statusRes.result.content[0].text);
  assert.equal(statusData.project.id, projectIdFor(demoProjectReal));

  const stateRes = await sendRpc(input, output, {
    id: 3,
    method: 'tools/call',
    params: { name: 'miyoo_get_state', arguments: {} },
  });
  const state = JSON.parse(stateRes.result.content[0].text);
  assert.ok(Array.isArray(state.boards) || Array.isArray(state.scenes));

  const upsertRes = await sendRpc(input, output, {
    id: 4,
    method: 'tools/call',
    params: { name: 'miyoo_upsert_board', arguments: { boardId: 'm1-subproject-board', title: 'M1 验证画板' } },
  });
  assert.equal(upsertRes.result.isError, undefined);
  const savedCanvas = JSON.parse(await readFile(path.join(demoProject, 'canvas', 'canvas.json'), 'utf8'));
  assert.ok(savedCanvas.scenes.some(s => s.id === 'm1-subproject-board'));
  input.end();
  instance.close();

  // 场景 2: status.projects 存在多个子目录时，优先匹配 status.projectDir；无 primary 时多个候选不盲猜回退安装端口
  const multiWithPrimary = await resolveMcpServerTarget({
    project: repoRoot,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: async origin => origin === app.origin ? {
      ok: true,
      port: devPort,
      projectDir: demoProjectReal,
      profileDir: demoProfileReal,
      projects: [
        { projectDir: demoProjectReal, profileDir: demoProfileReal },
        { projectDir: otherSubdirReal, profileDir: null },
      ],
    } : null,
  });
  assert.equal(multiWithPrimary.reason, 'dev-preview-lock');
  assert.equal(await realpath(multiWithPrimary.project), demoProjectReal);

  const multiAmbiguous = await resolveMcpServerTarget({
    project: repoRoot,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: async origin => origin === app.origin ? {
      ok: true,
      port: devPort,
      projectDir: null,
      projects: [
        { projectDir: demoProjectReal, profileDir: demoProfileReal },
        { projectDir: otherSubdirReal, profileDir: null },
      ],
    } : null,
  });
  assert.equal(multiAmbiguous.reason, 'default-installed');
  assert.equal(multiAmbiguous.server, canvasOriginFor(installedPort));

  // 场景 3: 独立 git worktree、仓库外目录以及无 dev lock 一律回落 default-installed
  const wtResolved = await resolveMcpServerTarget({
    project: worktreeDir,
    homeDir,
    devPort,
    installedPort,
  });
  assert.equal(wtResolved.reason, 'default-installed');
  assert.equal(wtResolved.server, canvasOriginFor(installedPort));

  const unrelatedResolved = await resolveMcpServerTarget({
    project: unrelatedDir,
    homeDir,
    devPort,
    installedPort,
  });
  assert.equal(unrelatedResolved.reason, 'default-installed');

  const noLockResolved = await resolveMcpServerTarget({
    project: repoRoot,
    homeDir,
    devPort,
    installedPort,
    readLockFile: async () => null,
  });
  assert.equal(noLockResolved.reason, 'default-installed');
});

test('[MCP] S4: 显式 MIYOO_PORT=devPort 未设 MIYOO_HOME 时默认指向 ~/.miyoo-dev，显式 MIYOO_HOME 优先', async () => {
  const devPort = 47632;
  const homeDir = '/tmp/s4-home';
  const defaultDev = await resolveMcpServerTarget({
    miyooPort: String(devPort),
    homeDir,
    devPort,
    installedPort: 47631,
  });
  assert.equal(defaultDev.reason, 'explicit-port');
  assert.equal(defaultDev.isDevPreview, true);
  assert.equal(defaultDev.miyooHomeDir, path.join(homeDir, '.miyoo-dev'));

  const explicitHome = await resolveMcpServerTarget({
    miyooPort: String(devPort),
    miyooHome: '/tmp/s4-custom-home',
    homeDir,
    devPort,
    installedPort: 47631,
  });
  assert.equal(explicitHome.miyooHomeDir, path.resolve('/tmp/s4-custom-home'));
});

test('[鉴权] S6: --dev-only 在默认安装端口下跳过自动心跳登记，不与已登记 Agent 发生 403 租约冲突', async t => {
  assert.equal(shouldAutoRegisterAgent({ devOnly: false, target: { reason: 'default-installed' } }), true);
  assert.equal(shouldAutoRegisterAgent({ devOnly: true, target: { reason: 'default-installed' } }), false);
  assert.equal(shouldAutoRegisterAgent({ devOnly: true, target: { reason: 'dev-preview-lock' } }), true);
  assert.equal(shouldAutoRegisterAgent({ devOnly: true, target: { reason: 'explicit-port' } }), true);
  assert.equal(shouldAutoRegisterAgent({ devOnly: true, target: { reason: 'explicit-server' } }), true);

  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-s6-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHome = path.join(temp, 'miyoo-home');
  process.env.MIYOO_HOME = miyooHome;
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), proj, { recursive: true });

  const app = await start({ project: proj, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  // 模拟同一 Orca 会话已在目标服务登记并持有租约（例如已加载插件的 miyoo-canvas）
  const sharedSession = 'orca_session_id:bbbb1111-2222-4333-8444-555555555555';
  const sharedAgentId = expectedOrcaAgentId(sharedSession);
  const projectReal = await realpath(proj);
  const projectId = projectIdFor(projectReal);
  const primaryRes = await fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId: sharedAgentId, agentType: 'claude-code', name: 'Primary', sessionId: sharedSession, projectId }),
  });
  assert.equal(primaryRes.status, 200);

  let postAgentRequests = 0;
  let postAgent403s = 0;
  // 通过包一层计数代理统计来自 --dev-only 实例的 /api/agents 请求
  const proxyRequests = [];
  const proxy = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, app.origin);
    if (req.method === 'POST' && reqUrl.pathname.endsWith('/api/agents')) postAgentRequests += 1;
    proxyRequests.push(`${req.method} ${reqUrl.pathname}`);
    const bodyChunks = [];
    for await (const chunk of req) bodyChunks.push(chunk);
    const upstream = await fetch(new URL(req.url, app.origin), {
      method: req.method,
      headers: req.headers,
      body: bodyChunks.length ? Buffer.concat(bodyChunks) : undefined,
    });
    if (req.method === 'POST' && reqUrl.pathname.endsWith('/api/agents') && upstream.status === 403) postAgent403s += 1;
    res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const proxyOrigin = `http://127.0.0.1:${proxy.address().port}`;

  // 1) autoRegister=false 时 initialize 不发起 POST /api/agents，不触发 403，且只读 tools 正常
  const inNoReg = new PassThrough();
  const outNoReg = new PassThrough();
  const noRegSrv = serve({
    input: inNoReg,
    output: outNoReg,
    project: proj,
    server: proxyOrigin,
    miyooHomeDir: miyooHome,
    sessionId: sharedSession,
    heartbeatMs: 80,
    autoRegister: false,
  });
  t.after(() => noRegSrv.close());

  await sendRpc(inNoReg, outNoReg, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code' } },
  });
  await delay(150);
  assert.equal(postAgentRequests, 0, `不应主动登记，实际请求：${proxyRequests.join(', ')}`);

  const getRes = await sendRpc(inNoReg, outNoReg, {
    id: 2,
    method: 'tools/call',
    params: { name: 'miyoo_get_state', arguments: {} },
  });
  assert.equal(getRes.result.isError, undefined);
  assert.equal(postAgentRequests, 0);

  // 显式写存在工具仍返回清晰 403 提示（无自动登记抢占租约）
  const presenceRes = await sendRpc(inNoReg, outNoReg, {
    id: 3,
    method: 'tools/call',
    params: { name: 'miyoo_set_presence', arguments: { agentId: sharedAgentId, name: 'Primary', boardId: 'cart-ready' } },
  });
  assert.equal(presenceRes.result.isError, true);
  assert.match(presenceRes.result.content[0].text, /403|租约|Token/);
  assert.equal(postAgent403s, 0);
  inNoReg.end();
  noRegSrv.close();

  // 2) 真实子进程运行 node packages/mcp/src/server.mjs --dev-only：
  //    a) 仅指向隔离空 HOME（无 ~/.miyoo-dev 锁 -> default-installed）时，initialize 不发心跳
  const mcpPath = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  const childHome = path.join(temp, 'child-home');
  await mkdir(childHome, { recursive: true });
  const envBase = { ...process.env, HOME: childHome, MIYOO_PROJECT: proj, MIYOO_ORCA_SESSION_ID: sharedSession };
  delete envBase.MIYOO_SERVER;
  delete envBase.MIYOO_PORT;
  delete envBase.MIYOO_HOME;
  delete envBase.MIYOO_AGENT_ID;

  const childDefault = spawn(process.execPath, [mcpPath, '--dev-only'], {
    cwd: proj,
    env: envBase,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (childDefault.exitCode === null) childDefault.kill(); });
  const initReply = await sendRpc(childDefault.stdin, childDefault.stdout, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code' } },
  });
  assert.equal(initReply.result.serverInfo.name, 'miyoo-canvas');
  childDefault.stdin.end();
  await once(childDefault, 'exit');

  //    b) 显式 --server proxyOrigin + --dev-only 时，shouldAutoRegisterAgent 为 true，应照常请求 /api/agents
  const beforeExplicit = postAgentRequests;
  const childExplicit = spawn(process.execPath, [mcpPath, '--dev-only', '--server', proxyOrigin], {
    cwd: proj,
    env: { ...envBase, MIYOO_HOME: miyooHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (childExplicit.exitCode === null) childExplicit.kill(); });
  await sendRpc(childExplicit.stdin, childExplicit.stdout, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code' } },
  });
  for (let i = 0; i < 200 && postAgentRequests === beforeExplicit; i += 1) await delay(25);
  assert.ok(postAgentRequests > beforeExplicit, '--dev-only 带显式 --server 应正常尝试自动登记');
  childExplicit.stdin.end();
  await once(childExplicit, 'exit');
});

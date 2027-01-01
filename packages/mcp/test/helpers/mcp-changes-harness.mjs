import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { readServerLock } from '../../../server/src/domains/kernel/control.mjs';
import { projectIdFor } from '../../../server/src/domains/kernel/project-location.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const mcpEntry = fileURLToPath(new URL('../../src/server.mjs', import.meta.url));

export function cleanMcpEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.ORCA_AGENT_SESSION_ID;
  delete env.ORCA_SESSION_ID;
  delete env.MIYOO_ORCA_SESSION_ID;
  delete env.MIYOO_AGENT_ID;
  delete env.MIYOO_PROFILE;
  return { ...env, ...overrides };
}

export function launchMcp(t, cli, env) {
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

export async function httpJson(origin, pathname, { method = 'GET', headers = {}, body } = {}) {
  const parsed = new URL(origin);
  const lowerKeys = new Set(Object.keys(headers).map(k => k.toLowerCase()));
  const skipAutoToken = method === 'GET'
    || lowerKeys.has('x-miyoo-control-token')
    || lowerKeys.has('x-miyoo-agent-token')
    || lowerKeys.has('x-miyoo-page-token')
    || lowerKeys.has('x-miyoo-agent')
    || lowerKeys.has('x-miyoo-mcp')
    || lowerKeys.has('sec-fetch-site')
    || lowerKeys.has('origin');
  let autoControlToken = null;
  if (!skipAutoToken) {
    const portNum = Number(parsed.port);
    if (Number.isInteger(portNum) && portNum > 0) {
      const lock = await readServerLock(portNum).catch(() => null);
      if (typeof lock?.token === 'string' && lock.token) autoControlToken = lock.token;
    }
  }
  return new Promise((resolve, reject) => {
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
        ...(autoControlToken && { 'X-Miyoo-Control-Token': autoControlToken }),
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

export async function ownerFixture(t) {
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

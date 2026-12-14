import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { serve } from '../server.mjs';
import { start } from '../../server/server.mjs';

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

test('MCP initialize 读取 clientInfo.name 并登记、心跳续期，stdin 关闭后主动注销', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-reg-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const proj = path.join(temp, 'proj');
  await cp(new URL('../../../examples/schema-v0/', import.meta.url), proj, { recursive: true });

  const app = await start({ project: proj, port: 0 });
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
  for (let i = 0; i < 20; i += 1) {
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

test('无受信任调用方身份（resolveTrustedCaller 为 null）时不新造身份登记', async t => {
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
  await cp(new URL('../../../examples/schema-v0/', import.meta.url), proj, { recursive: true });

  const app = await start({ project: proj, port: 0 });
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

test('Worker git worktree 归属主项目可登记，无关项目不串项目', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-wt-'));
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(temp, 'home');
  const mainRepo = path.join(temp, 'main-repo');
  const worktreeDir = path.join(temp, 'wt-branch');
  const otherRepo = path.join(temp, 'other-repo');
  await cp(new URL('../../../examples/schema-v0/', import.meta.url), mainRepo, { recursive: true });
  await cp(new URL('../../../examples/schema-v0/', import.meta.url), otherRepo, { recursive: true });

  await execFileAsync('git', ['init', '-b', 'main'], { cwd: mainRepo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
  await execFileAsync('git', ['add', '.'], { cwd: mainRepo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
  await execFileAsync('git', ['worktree', 'add', '-b', 'feat', worktreeDir], { cwd: mainRepo });

  const app = await start({ project: mainRepo, port: 0 });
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
  for (let i = 0; i < 20; i += 1) {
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

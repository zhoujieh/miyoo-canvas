import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { upsertAgentSession } from '../src/domains/agents-host/agent-sessions.mjs';
import { installReplayWriteGuard } from '../src/bridge/anchor-replay.js';
import { mutateChangeSheetDrafts, notifyChanges } from '../src/domains/changes/changes.mjs';
import { createOrcaDirectManager } from '../src/domains/agents-host/orca-direct.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { listThreadTurns, readThreadTurn } from '../src/domains/storage/thread-store.mjs';
import { resolveItemRouting } from '../src/domains/agents-host/wakeup-message.mjs';

async function setupWorkspace(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-229-fix-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const projectId = projectIdFor(projectDir);
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const profileDir = path.join(miyooHomeDir, 'projects', projectId);
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '229 返修测试项目',
    groups: [{ id: 'orders', title: '订单组', nav: true }],
    scenes: [{ id: 'order_list', title: '订单列表', parent: 'orders', source: { kind: 'url', url: '/orders' } }],
  }, null, 2));
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [],
  }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId,
    name: '229 返修测试项目',
  }, null, 2));
  return { root, projectDir, descDir, projectId, miyooHomeDir, profileDir };
}

test('[安全] #229 返修 P0：installReplayWriteGuard 末尾锚定只读路径、/graphql Fail-Closed 与 XHR send 拦截还原', async () => {
  const fetchCalls = [];
  const xhrSent = [];
  class FakeXHR {
    open(method, url) { this._opened = { method, url }; }
    send(body) { xhrSent.push({ ...this._opened, body }); }
  }
  const origOpen = FakeXHR.prototype.open;
  const origSend = FakeXHR.prototype.send;
  const fakeWin = {
    location: { href: 'http://localhost:3000/orders' },
    fetch: async (input, init) => { fetchCalls.push({ input, init }); return { ok: true }; },
    XMLHttpRequest: FakeXHR,
  };

  const guard = installReplayWriteGuard(fakeWin);
  // 1) 末尾锚定：/api/list/delete、/api/search/save 及跨源只读路径必须拦截
  await assert.rejects(() => fakeWin.fetch('/api/list/delete', { method: 'POST', body: '{}' }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/api/search/save', { method: 'POST', body: '{}' }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('https://evil.example/api/search', { method: 'POST', body: '{}' }), /回放禁写护栏/);
  await fakeWin.fetch('/api/search', { method: 'POST', body: '{}' });
  await fakeWin.fetch('/api/suggest/', { method: 'POST', body: '{}' });

  // 2) /graphql Fail-Closed：Request、Uint8Array、Blob、FormData、空/损坏 JSON、mutation、subscription 一律拒绝
  const reqObj = new Request('http://localhost:3000/graphql', { method: 'POST', body: JSON.stringify({ query: 'mutation { del }' }) });
  await assert.rejects(() => fakeWin.fetch(reqObj), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/graphql', { method: 'POST', body: new Uint8Array([1, 2, 3]) }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/graphql', { method: 'POST', body: new Blob(['{"query":"{ ok }"}']) }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/graphql', { method: 'POST', body: new FormData() }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/graphql', { method: 'POST', body: '' }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/graphql', { method: 'POST', body: '{bad json' }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/graphql', { method: 'POST', body: JSON.stringify({ query: 'subscription { onOrder }' }) }), /回放禁写护栏/);
  await fakeWin.fetch('/graphql', { method: 'POST', body: JSON.stringify({ query: 'query GetOrders { orders { id } }' }) });
  assert.equal(fetchCalls.length, 3);

  // 3) XHR 拦截 open + send：/api/list/delete 在 open 拦截，/graphql mutation/二进制/空体在 send 拦截，纯 query 放行
  const x1 = new FakeXHR();
  assert.throws(() => x1.open('POST', '/api/list/delete'), /回放禁写护栏/);

  const x2 = new FakeXHR();
  x2.open('POST', '/graphql');
  assert.throws(() => x2.send(JSON.stringify({ query: 'mutation { deleteOrder }' })), /回放禁写护栏/);
  assert.throws(() => x2.send(new Uint8Array([1])), /回放禁写护栏/);
  assert.throws(() => x2.send(''), /回放禁写护栏/);

  const x3 = new FakeXHR();
  x3.open('POST', '/graphql');
  x3.send(JSON.stringify({ query: '{ orders { id } }' }));
  assert.equal(xhrSent.length, 1);

  // 4) release 后完整还原 open 与 send
  guard.release();
  assert.equal(FakeXHR.prototype.open, origOpen);
  assert.equal(FakeXHR.prototype.send, origSend);
});

test('[业务] #229 返修 P1：resolveItemRouting 所有成功分支（含 targetAgentId 与 :overview）统一补齐 groupId', () => {
  const canvas = {
    groups: [{ id: 'orders', title: '订单组', nav: true }],
    scenes: [{ id: 'order_list', title: '订单列表', parent: 'orders' }],
  };
  const sid = 'orca_session_id:66666666-6666-4666-8666-666666666666';
  const connectedAgents = [{
    agentId: 'ag-target',
    name: 'Claude',
    connectionMode: 'orca-direct',
    host: 'orca',
    sessionId: sid,
    inOrcaSessions: true,
  }];
  const agentSessions = {
    sessions: {
      [sid]: { sessionId: sid, agentId: 'ag-persisted', label: '持久会话', host: 'orca' },
    },
    groups: { orders: { activeSessionId: sid, sessionIds: [sid] } },
  };

  // 分支 1a：targetAgentId 命中已连接 Agent，画板在 orders 分组下
  const r1 = resolveItemRouting({
    item: { id: 'p1', sceneId: 'order_list' },
    canvas,
    agentSessions,
    targetAgentId: 'ag-target',
    connectedAgents,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.groupId, 'orders');

  // 分支 1b：targetAgentId 命中持久化会话，且为 :overview 自由画布
  const r2 = resolveItemRouting({
    item: { id: 'p2', sceneId: ':overview' },
    canvas,
    agentSessions,
    targetAgentId: 'ag-persisted',
    connectedAgents: [],
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.groupId, ':overview');

  // 分支 5：启发式命中，同样补齐 groupId
  const r3 = resolveItemRouting({
    item: { id: 'p3', sceneId: 'order_list' },
    canvas,
    agentSessions: null,
    connectedAgents,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.groupId, 'orders');
});

test('[业务] #229 返修 P2：预检与直发失败回滚收敛 running 轮次为 failed 并推送终态流事件，threads/index.json 跨进程加锁不丢索引', async t => {
  const env = await setupWorkspace(t);
  const sid = 'orca_session_id:77777777-7777-4777-8777-777777777777';
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sid, agentId: 'orca-fail', origin: 'canvas', provider: 'claude', label: '失败回滚会话' },
    bindGroupId: 'orders',
  });
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertPrompt',
      id: 'prompt_fail_preflight',
      projectId: env.projectId,
      sceneId: 'order_list',
      text: '测试预检失败回滚',
    },
  });

  // 1) 预检失败回滚：预写 running 轮次收敛为 failed，并推送终态 thread-stream
  const observerEvents = [];
  const preflightFailAdapter = {
    defaultHost: 'orca',
    canInspectTarget: true,
    canSend: true,
    canWaitForRequest: false,
    isWakeableAgent: () => true,
    resolveConnectedTarget: a => ({ ok: true, host: 'orca', agentId: a.agentId, agentLabel: a.name || a.agentId, sessionId: a.sessionId, targetAddress: a.sessionId }),
    resolveBatchBinding: () => ({ ok: false, reason: 'unbound' }),
    getTargetCacheKey: r => r.sessionId,
    buildReceiptTarget: r => ({ host: 'orca', sessionId: r.sessionId }),
    async inspectTarget() {
      return { ok: false, definiteNotSent: true, reason: 'terminal_unsupported', message: '目标终端不支持派发' };
    },
    async sendToTarget() { throw new Error('不应进入发送'); },
  };
  const preRes = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    targetAgentId: 'orca-fail',
    hostAdapter: preflightFailAdapter,
    onObserverUpdate: ev => observerEvents.push(ev),
  });
  assert.equal(preRes.ok, false);
  const preTurnId = preRes.batch?.turnId;
  assert.ok(preTurnId);
  const preTurn = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId: preTurnId });
  assert.equal(preTurn?.status, 'failed', '预检失败回滚必须将预写 running 轮次收敛为 failed');
  assert.ok(
    observerEvents.some(ev => ev.turnId === preTurnId && ev.status === 'failed' && ev.sceneGroupId === 'orders'),
    '预检失败回滚必须推送终态 thread-stream 事件以清理前端 streamingByTurn',
  );

  // 2) 直发等待失败（refused）回滚：同样收敛为 failed 并推送终态流事件
  observerEvents.length = 0;
  const directManager = createOrcaDirectManager();
  t.after(() => directManager.close());
  let settledPromiseResolve;
  const settledPromise = new Promise(resolve => { settledPromiseResolve = resolve; });
  const directFailAdapter = {
    ...preflightFailAdapter,
    canWaitForRequest: true,
    async inspectTarget() { return { ok: true, connectionMode: 'orca-direct', hasMiyooMcp: false }; },
    async sendToTarget() { return { ok: true, requestId: 'req_fail_1' }; },
    async waitForRequest() { return { ok: false, state: 'refused', message: '会话拒绝执行' }; },
    async readSession() { return { ok: true, messages: [] }; },
  };
  const dirRes = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    targetAgentId: 'orca-fail',
    hostAdapter: directFailAdapter,
    directManager,
    onObserverUpdate: ev => observerEvents.push(ev),
    onDirectSettled: info => settledPromiseResolve(info),
  });
  assert.equal(dirRes.ok, true);
  await settledPromise;
  const dirTurnId = dirRes.batch?.turnId;
  const dirTurn = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId: dirTurnId });
  assert.equal(dirTurn?.status, 'failed', '直发失败回滚必须将预写 running 轮次收敛为 failed');
  assert.ok(
    observerEvents.some(ev => ev.turnId === dirTurnId && ev.status === 'failed' && ev.sceneGroupId === 'orders'),
    '直发失败回滚必须推送终态 thread-stream 事件',
  );

  // 3) thread-store SQLite WAL 跨进程并发写入：双子进程各写 6 轮，不丢任何一项
  const execFileAsync = promisify(execFile);
  const threadStoreUrl = new URL('../src/domains/storage/thread-store.mjs', import.meta.url).href;
  const workerCode = `
    import { saveThreadTurn } from ${JSON.stringify(threadStoreUrl)};
    const [prefix, projectDir, profileDir, projectId] = process.argv.slice(1);
    for (let i = 0; i < 6; i += 1) {
      await saveThreadTurn({
        projectDir,
        profileDir,
        projectId,
        turn: {
          turnId: prefix + '_' + i,
          sessionId: ${JSON.stringify(sid)},
          agentId: 'orca-lock',
          replyExcerpt: prefix + '-' + i,
          createdAt: new Date(Date.now() + i).toISOString(),
        },
      });
    }
  `;
  await Promise.all([
    execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode, 'procA', env.projectDir, env.profileDir, env.projectId]),
    execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode, 'procB', env.projectDir, env.profileDir, env.projectId]),
  ]);
  const allTurns = await listThreadTurns({ projectDir: env.projectDir, profileDir: env.profileDir, sessionId: sid, limit: 50 });
  const ids = new Set(allTurns.map(x => x.turnId));
  for (let i = 0; i < 6; i += 1) {
    assert.ok(ids.has(`procA_${i}`), `跨进程并发写不应丢失 procA_${i}`);
    assert.ok(ids.has(`procB_${i}`), `跨进程并发写不应丢失 procB_${i}`);
  }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { readAllDeliveryReceipts, readDeliveryReceipt, receiptStoreHooks } from '../../server/src/domains/agents-host/host-wakeup-receipts.mjs';
import { projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { cleanMcpEnv, httpJson, launchMcp, ownerFixture } from './helpers/mcp-changes-harness.mjs';

test('[隔离] #28 已处理专项：已入单评论转 resolved，混合通知仅交付剩余项，冻结历史与迟到回报隔离', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-resolved-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'test-project');
  const projectId = projectIdFor(project);
  const home = path.join(root, 'home');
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
  const items = ['tracked', 'pending', 'legacy'].map(id => ({
    id, scene: 'cart', point: { x: 0.4, y: 0.5 }, text: '原文-' + id, status: id === 'legacy' ? 'resolved' : 'open',
  }));
  const save = () => writeFile(path.join(canvas, 'annotations.json'), JSON.stringify({ schema: SCHEMA_VERSION, items }));
  await save();
  const calls = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send({ text }) {
      calls.push(text);
      return { ok: true, accepted: true, requestId: 'req-' + calls.length };
    },
  };
  const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
    '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
  const view = async () => (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
  const notify = () => httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { projectId } });
  const selected = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH', headers: { 'If-Match': '"missing"' }, body: { op: 'select', selectedItemId: 'comment:tracked' },
  });
  assert.equal(selected.status, 200);
  assert.equal(selected.json.summary.deliverableCount, 2);
  items[0].status = 'resolved';
  await save();
  const first = await notify();
  assert.equal(first.status, 200);
  const batchId = first.json.batchId;
  assert.equal(calls.length, 1);
  const getBatch = async () => (await mcp.tool('miyoo_get_changes', { batchId })).batch;
  const frozen = await getBatch();
  assert.deepEqual(frozen.items.map(i => i.id), ['comment:pending']);
  assert.equal(first.json.summary.remaining, 1);
  assert.equal(first.json.summary.legacy, 2);
  assert.equal(first.json.summary.verified, 0);
  assert.equal(first.json.data.items.find(i => i.id === 'comment:tracked').text, '原文-tracked');

  items[1].status = 'resolved';
  await save();
  await mcp.tool('miyoo_ack_changes', { batchId });
  const results = [{ id: 'comment:pending', revision: frozen.items[0].revision, summary: '迟到的旧回报' }];
  const late = await mcp.tool('miyoo_report_changes', { batchId, results });
  assert.deepEqual(late.applied, []);
  assert.equal(late.ignored[0].reason, 'stale_revision');
  const closed = await view();
  assert.equal(closed.summary.legacy, 3);
  assert.equal(closed.summary.remaining, 0);
  assert.equal(closed.summary.deliverableCount, 0);
  assert.equal(closed.summary.verified, 0);
  assert.deepEqual((await getBatch()).items, frozen.items);
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  assert.equal(calls.length, 1);

  const reopen = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
    method: 'PATCH', headers: { 'If-Match': '"' + closed.etag + '"' }, body: { op: 'reopen', id: 'comment:pending' },
  });
  assert.equal(reopen.status, 200);
  assert.equal(reopen.json.summary.deliverableCount, 1);
  const second = await notify();
  assert.equal(second.status, 200);
  assert.equal(calls.length, 2);
  const next = (await mcp.tool('miyoo_get_changes', { batchId: second.json.batchId })).batch;
  assert.deepEqual(next.items.map(i => i.id), ['comment:pending']);
  assert.ok(next.items[0].revision > results[0].revision);
  assert.deepEqual((await mcp.tool('miyoo_report_changes', { batchId, results })).applied, []);
  const current = (await view()).data.items.find(i => i.id === 'comment:pending');
  assert.equal(current.activeBatchId, second.json.batchId);
  assert.equal(current.status, 'notified');
  assert.equal(current.agentSummary, '');
  assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
  assert.equal(calls.length, 2);
});

for (const retry of [false, true]) {
  test('[MCP] #28 发送边界：账本等待时处理评论，' + (retry ? '确定未发送的重试' : '首次通知') + '不得误发', { timeout: 20000 }, async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-send-boundary-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = path.join(root, 'test-project');
    const projectId = projectIdFor(project);
    const home = path.join(root, 'home');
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
    const items = ['tracked', 'pending'].map(id => ({
      id, scene: 'cart', point: { x: 0.4, y: 0.5 }, text: '原文-' + id, status: 'open',
    }));
    await writeFile(source, JSON.stringify({ schema: SCHEMA_VERSION, items }));
    const calls = [];
    const events = [];
    let offline = retry;
    let slowReceipt;
    const started = Promise.withResolvers();
    const hostAdapter = {
      name: 'orca',
      async inspectSession() {
        if (offline) throw new Error('模拟预检失败');
        return { ok: true, verified: true };
      },
      async send({ text }) {
        events.push('hostAdapter.send 开始');
        calls.push(text);
        if (slowReceipt) {
          started.resolve();
          await slowReceipt.promise;
        }
        return { ok: true, accepted: true, requestId: 'req-' + calls.length };
      },
    };
    const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
      '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
    const view = async () => (await httpJson(app.origin + '/' + app.slug, '/api/changes')).json;
    const notify = () => httpJson(app.origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { projectId } });
    const update = async id => {
      const { json } = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
      const result = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
        method: 'PATCH', headers: { 'X-Miyoo-Control-Token': app.controlToken, 'If-Match': '"' + json.etags.annotations + '"' },
        body: { op: 'update', id, changes: { status: 'resolved' } },
      });
      events.push(id + ' PATCH 返回 ' + result.status);
      assert.equal(result.status, 200);
      assert.equal(JSON.parse(await readFile(source, 'utf8')).items.find(item => item.id === id).status, 'resolved');
    };
    let failedId;
    if (retry) {
      const failed = await notify();
      assert.equal(failed.json.deliveryState, 'failed_not_sent');
      assert.equal(calls.length, 0);
      failedId = failed.json.batchId;
      offline = false;
      events.push('预检失败，确认未发送');
    }

    // 只暂停本项目第一次回执账本写入前，原文件操作照常执行，来源由真实 HTTP 接口修改
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { rename } = fs;
    let pausedFirstReceipt = false;
    t.mock.method(receiptStoreHooks, 'beforeSave', async ({ profileDir: targetProfile, receipt }) => {
      if (!pausedFirstReceipt && targetProfile === profile && receipt?.state === 'sending') {
        pausedFirstReceipt = true;
        waiting.resolve();
        await resume.promise;
      }
    });
    t.mock.method(fs, 'rename', async (from, to) => {
      await rename(from, to);
      if (to === source) events.push('annotations.json 已原子替换');
    });
    syncBuiltinESMExports();
    const dispatch = retry
      ? httpJson(app.origin + '/' + app.slug, '/api/changes/retry', { method: 'POST', body: { batchId: failedId } })
      : notify();
    let waitingStatus;
    try {
      await Promise.race([waiting.promise, dispatch.then(() => assert.fail('未到达回执同步点'))]);
      const batch = (await view()).data.batches.at(-1);
      waitingStatus = batch.status;
      events.push('账本等待，批次 ' + batch.status);
      assert.deepEqual(batch.frozenItems.map(item => item.id), ['comment:tracked', 'comment:pending']);
      if (retry) assert.equal(batch.batchId, failedId);
      await update('tracked');
      if (waitingStatus === 'preparing') {
        assert.match(await mcp.tool('miyoo_get_changes', { batchId: batch.batchId }, { fail: true }), /BATCH_NOT_DISPATCHED|未开始投递/);
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      resume.resolve();
    }
    const result = await dispatch;
    const batchId = result.json.batchId;
    if (calls.length) {
      const got = await mcp.tool('miyoo_get_changes', { batchId });
      events.push('MCP 实际取单 ' + got.batch.items.map(i => i.id).join(', '));
    }
    t.diagnostic(events.join(' → '));
    assert.deepEqual(calls, [], '已处理接口先成功，整批必须停止');
    assert.equal(waitingStatus, 'preparing', '账本等待时批次尚不可读');
    assert.equal(result.json.deliveryState, 'failed_not_sent');
    assert.equal(result.json.summary.deliverableCount, 1);
    assert.equal(result.json.summary.legacy, 1);
    assert.equal(result.json.summary.verified, 0);
    assert.match(await mcp.tool('miyoo_get_changes', { batchId }, { fail: true }), /BATCH_NOT_DISPATCHED|未开始投递/);
    const oldRetry = await httpJson(app.origin + '/' + app.slug, '/api/changes/retry', { method: 'POST', body: { batchId } });
    assert.equal(oldRetry.json.code, 'BATCH_SUPERSEDED');
    assert.equal(calls.length, 0);

    // 反向顺序：发送提交期间让 PATCH 真实争用标注锁。宿主保持挂起，
    // 确认写入只能在 send 开始后成功，且无需等宿主回执。
    events.length = 0;
    slowReceipt = Promise.withResolvers();
    const committing = Promise.withResolvers();
    const attempted = Promise.withResolvers();
    const changes = path.join(canvas, 'changes.json');
    let competing = false;
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to === changes && JSON.parse(await readFile(from, 'utf8')).batches.at(-1).status === 'sending' && !competing) {
        competing = true;
        committing.resolve();
        await attempted.promise;
      }
      await rename(from, to);
      if (to === source) events.push('annotations.json 已原子替换');
    });
    syncBuiltinESMExports();
    const next = notify();
    try {
      await Promise.race([committing.promise, next.then(() => assert.fail('未到达发送提交点'))]);
      const editing = update('pending');
      assert.equal(await Promise.race([
        editing.then(() => '提前返回'),
        new Promise(resolve => setTimeout(() => resolve('blocked'), 35)),
      ]), 'blocked');
      attempted.resolve();
      await started.promise;
      await editing;
      assert.deepEqual(events, ['hostAdapter.send 开始', 'annotations.json 已原子替换', 'pending PATCH 返回 200']);
      assert.equal(calls.length, 1);
      t.diagnostic(events.join(' → ') + ' → 放行宿主回执');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      attempted.resolve();
      slowReceipt.resolve();
    }
    const sent = await next;
    assert.equal(sent.status, 200);
    assert.equal(calls.length, 1);
    const args = { batchId: sent.json.batchId };
    const frozen = (await mcp.tool('miyoo_get_changes', args)).batch.items;
    assert.deepEqual(frozen.map(item => item.id), ['comment:pending']);
    await mcp.tool('miyoo_ack_changes', args);
    const report = await mcp.tool('miyoo_report_changes', {
      ...args, results: [{ id: 'comment:pending', revision: frozen[0].revision, summary: '迟到回执' }],
    });
    assert.deepEqual(report.applied, []);
    assert.equal(report.ignored[0].reason, 'stale_revision');
    assert.deepEqual((await mcp.tool('miyoo_get_changes', args)).batch.items, frozen);
    const closed = await view();
    assert.equal(closed.summary.deliverableCount, 0);
    assert.equal(closed.summary.legacy, 2);
    assert.equal(closed.summary.verified, 0);
    assert.equal((await notify()).json.code, 'EMPTY_DELIVERY');
    assert.equal(calls.length, 1);
  });
}

// 独立进程走真实 start / listen / 实例锁和恢复路径，宿主只在隔离进程内计数。
async function peerMain() {
  const { start } = await import('./server.mjs');
  const [project, profile, port, stopAt] = process.argv.slice(1);
  async function pause(phase) {
    process.send({ phase, sends: calls.length });
    await new Promise(() => {});
  }
  const calls = [];
  try {
    const app = await start({ project, profile, port: Number(port), lock: true, hostAdapter: {
      name: 'orca',
      async inspectSession() {
        if (stopAt === 'preparing') await pause('preparing');
        return { ok: true, verified: true };
      },
      async send({ text }) {
        calls.push(text);
        if (stopAt === 'sending') await pause('sending');
        return { ok: true, accepted: true, requestId: 'peer-' + calls.length };
      },
    } });
    process.once('message', async () => {
      app.server?.closeAllConnections?.();
      await app.close();
      process.send({ calls });
      process.disconnect();
    });
    process.send({ origin: app.origin, slug: app.slug });
  } catch (error) {
    process.send({ error: error.code ?? error.message });
    process.disconnect();
  }
}

async function startPeer(t, { project, profile, home }, port, stopAt = '') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', 'await (' + peerMain.toString() + ')()', project, profile, String(port), stopAt], {
    cwd: new URL('../../server/src/', import.meta.url), env: cleanMcpEnv({ MIYOO_HOME: home }),
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      const timer = setTimeout(() => {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      }, 2000).unref();
      await exited;
      clearTimeout(timer);
      return;
    }
    await exited;
  });
  const first = await Promise.race([
    once(child, 'message').then(([msg]) => ({ kind: 'message', msg })),
    exited.then(([code, signal]) => ({ kind: 'exit', code, signal })),
  ]);
  if (first.kind === 'exit') {
    throw new Error(`peer 进程在就绪前退出: code=${first.code}, signal=${first.signal}`);
  }
  const info = first.msg;
  if (info.error) {
    assert.equal((await exited)[0], 0);
    return { ...info, pid: child.pid };
  }
  return {
    ...info, pid: child.pid,
    async interrupt() {
      const paused = once(child, 'message');
      const pending = httpJson(info.origin + '/' + info.slug, '/api/changes/notify', { method: 'POST', body: {} });
      const [state] = await Promise.race([paused, pending.then(() => assert.fail('未到达中断点'))]);
      assert.equal(state.phase, stopAt);
      assert.equal(state.sends, stopAt === 'sending' ? 1 : 0);
      const disconnected = assert.rejects(pending, { code: 'ECONNRESET' });
      child.kill('SIGKILL');
      assert.equal((await exited)[1], 'SIGKILL');
      await disconnected;
    },
    async close() {
      const result = once(child, 'message');
      child.send('close');
      const [{ calls }] = await result;
      assert.equal((await exited)[0], 0);
      return calls;
    },
  };
}


for (const scenario of ['同端口失败后处理评论', '异端口启动后再次通知', '发送中第二进程尝试废止', '发送中提前接单后显式重开']) {
  test('[MCP] #28 双进程归属：' + scenario, { timeout: 20000 }, async t => {
    const fixture = await ownerFixture(t);
    const { project, projectId, profile, home, source, sessionId, agentId, readDoc } = fixture;
    const calls = [];

    const samePort = scenario.startsWith('同端口');
    const sending = scenario.startsWith('发送中');
    const reopen = scenario.endsWith('显式重开');
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const log = [];
    const hostAdapter = {
      name: 'orca',
      async inspectSession() { return { ok: true, verified: true }; },
      async send({ text }) {
        calls.push(text);
        log.push('A.send 开始');
        if (sending) {
          waiting.resolve();
          await resume.promise;
        }
        return { ok: true, accepted: true, requestId: 'owner-' + calls.length };
      },
    };
    const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
      '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
    const notify = origin => httpJson(origin + '/' + app.slug, '/api/changes/notify', { method: 'POST', body: { projectId } });
    // 同步点只暂停 A 的账本写入，B 独立运行，不改磁盘状态。
    if (!sending) {
      let pausedOwnerReceipt = false;
      t.mock.method(receiptStoreHooks, 'beforeSave', async ({ profileDir: targetProfile, receipt }) => {
        if (!pausedOwnerReceipt && targetProfile === profile && receipt?.state === 'sending') {
          pausedOwnerReceipt = true;
          waiting.resolve();
          await resume.promise;
        }
      });
    }
    const request = notify(app.origin);
    let before, after, competitor, newBatch, peerCalls = [];
    try {
      await Promise.race([waiting.promise, request.then(() => assert.fail('A 未到同步点'))]);
      before = await readDoc();
      const batch = before.batches[0];
      assert.equal(batch.ownerPid, process.pid);
      assert.equal(before.items[0].activeBatchId, batch.batchId);
      log.push('A 活跃 pid=' + process.pid + ' ' + batch.status);
      const peer = await startPeer(t, fixture, samePort ? app.port : 0);
      assert.notEqual(peer.pid, process.pid);
      log.push('B pid=' + peer.pid + ' ' + (peer.error ?? '监听成功'));
      if (samePort) assert.equal(peer.error, 'EADDRINUSE');
      else assert.ok(peer.origin, peer.error);
      after = await readDoc();
      log.push('B 启动后原批=' + after.batches[0].status + ' 条目归属=' + (after.items[0].activeBatchId === batch.batchId ? 'A' : '已释放'));
      if (samePort) {
        const { json } = await httpJson(app.origin + '/' + app.slug, '/api/canvas');
        const patch = await httpJson(app.origin + '/' + app.slug, '/api/annotations', {
          method: 'PATCH', headers: { 'X-Miyoo-Control-Token': app.controlToken, 'If-Match': '"' + json.etags.annotations + '"' },
          body: { op: 'update', id: 'tracked', changes: { status: 'resolved' } },
        });
        assert.equal(patch.status, 200);
        assert.equal(JSON.parse(await readFile(source, 'utf8')).items[0].status, 'resolved');
        log.push('来源 resolved 且 PATCH 200');
      } else {
        // 已实际开始发送，先由 MCP 接单，再由用户重开，切换到合法的新批。
        if (reopen) await mcp.tool('miyoo_ack_changes', { batchId: batch.batchId });
        const view = (await httpJson(peer.origin + '/' + peer.slug, '/api/changes')).json;
        if (reopen) {
          const opened = await httpJson(peer.origin + '/' + peer.slug, '/api/changes', {
            method: 'PATCH', headers: { 'If-Match': '"' + view.etag + '"' },
            body: { op: 'reopen', id: 'comment:tracked' },
          });
          assert.equal(opened.status, 200);
          assert.equal(opened.json.data.batches[0].status, 'superseded');
          log.push('MCP 已接单，显式重开废止原批');
        }
        competitor = sending && !reopen
          ? await httpJson(peer.origin + '/' + peer.slug, '/api/changes/supersede', {
              method: 'POST', headers: { 'If-Match': '"' + view.etag + '"' },
              body: { batchId: batch.batchId, confirmDuplicateRisk: true, renotify: true },
            })
          : await notify(peer.origin);
        log.push('B 竞争请求=' + competitor.status + ' ' + (competitor.json.code ?? competitor.json.deliveryState));
        if (competitor.status === 200) {
          newBatch = competitor.json.batchId;
          assert.notEqual(newBatch, batch.batchId);
          const got = await mcp.tool('miyoo_get_changes', { batchId: newBatch });
          await mcp.tool('miyoo_ack_changes', { batchId: newBatch });
          assert.equal((await readDoc()).items[0].activeBatchId, newBatch);
          log.push('新批已接单=' + got.batch.items.map(item => item.id).join(','));
        }
        peerCalls = await peer.close();
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      resume.resolve();
    }
    const result = await request;
    const batchId = before.batches[0].batchId;
    log.push('A 迟到结算=' + result.status + ' ' + (result.json.code ?? result.json.deliveryState) + ' 实际调用 A/B=' + calls.length + '/' + peerCalls.length);
    const state = await readDoc();
    const status = state.batches[0].status;
    if (['notified', 'acked', 'done'].includes(status)) {
      const got = await mcp.tool('miyoo_get_changes', { batchId });
      log.push('MCP 原批可取=' + got.batch.items.map(item => item.id).join(','));
      await mcp.tool('miyoo_ack_changes', { batchId });
      const report = await mcp.tool('miyoo_report_changes', {
        batchId, results: got.batch.items.map(({ id, revision }) => ({ id, revision, summary: '旧批结果' })),
      });
      log.push('原批回报应用=' + report.applied.length);
    } else {
      const denied = await mcp.tool('miyoo_get_changes', { batchId }, { fail: true });
      assert.match(denied, /BATCH_NOT_DISPATCHED|未开始投递|BATCH_SUPERSEDED|废止/);
      log.push('MCP 原批拒读');
    }
    const final = await readDoc();
    const item = final.items[0];
    log.push('最终条目=' + item.status + (newBatch ? ' 新批仍持有=' + (item.activeBatchId === newBatch) : ''));
    t.diagnostic(log.join(' → '));
    assert.equal(after.batches[0].status, before.batches[0].status, 'B 不得回收存活 A 的批次');
    assert.deepEqual(after, before);
    if (reopen) {
      assert.equal(result.status, 409);
      assert.equal(result.json.code, 'BATCH_SUPERSEDED');
      assert.equal(calls.length, 1);
      assert.equal(peerCalls.length, 1);
      assert.equal(status, 'superseded');
      assert.equal(item.activeBatchId, newBatch);
      assert.equal(item.status, 'acked');
      const ledger = await readAllDeliveryReceipts({ projectDir: project, profileDir: profile });
      assert.equal(ledger[batchId].state, 'acked', '迟到的宿主结果不能重写原批接单回执');
      const stale = await mcp.tool('miyoo_report_changes', {
        batchId, results: [{ id: item.id, revision: before.items[0].revision, summary: '过期结果' }],
      }, { fail: true });
      assert.match(stale, /BATCH_SUPERSEDED|废止/);
      assert.deepEqual(await readDoc(), final);
      const accepted = await mcp.tool('miyoo_report_changes', {
        batchId: newBatch, results: [{ id: item.id, revision: item.revision, summary: '新批完成' }],
      });
      assert.deepEqual(accepted.applied, [item.id]);
      assert.equal((await readDoc()).items[0].agentSummary, '新批完成');
      return;
    }
    assert.deepEqual(peerCalls, []);
    if (samePort) {
      assert.deepEqual(calls, []);
      assert.equal(result.json.deliveryState, 'failed_not_sent');
      assert.equal(item.legacyResolved, true);
      assert.equal(result.json.summary.deliverableCount, 0);
    } else {
      assert.equal(competitor.status, 409);
      assert.equal(competitor.json.code, 'IN_FLIGHT');
      assert.equal(calls.length, 1);
      assert.equal(item.status, 'done');
    }
  });
}

for (const phase of ['preparing', 'sending']) {
  test('[MCP] #28 双进程归属：真实中断 ' + phase + ' 后由成功启动的实例恢复', { timeout: 20000 }, async t => {
    const fixture = await ownerFixture(t);
    const owner = await startPeer(t, fixture, 0, phase);
    await owner.interrupt();
    const before = await fixture.readDoc();
    assert.equal(before.batches[0].ownerPid, owner.pid);
    assert.equal(before.batches[0].status, phase);

    // 即使原持有者已经退出，监听失败的进程也不能修改项目。
    const occupied = http.createServer();
    occupied.listen(0, '127.0.0.1');
    await once(occupied, 'listening');
    try {
      const failed = await startPeer(t, fixture, occupied.address().port);
      assert.equal(failed.error, 'EADDRINUSE');
      assert.deepEqual(await fixture.readDoc(), before);
    } finally {
      await new Promise(resolve => occupied.close(resolve));
    }

    const recovery = await startPeer(t, fixture, 0);
    const after = await fixture.readDoc();
    const [batch] = after.batches;
    assert.deepEqual(batch.frozenItems, before.batches[0].frozenItems);
    assert.equal(batch.deliveryState, phase === 'preparing' ? 'failed_not_sent' : 'notified_unconfirmed');
    assert.equal(after.items[0].activeBatchId, phase === 'preparing' ? null : batch.batchId);
    assert.deepEqual(await recovery.close(), [], '崩溃恢复不能自动重发');
    t.diagnostic('原持有进程退出 → 同端口启动失败未写入 → 新实例恢复为 ' + batch.deliveryState + '，无重发');
  });
}

// 暂停在重放账本的首次加锁前，另一进程通过真实 MCP 接单，宿主尚未收到任何重放调用。
for (const outcome of ['acked', 'done', 'superseded']) {
  test('[MCP] #28 未确认重试提前接单：' + outcome, { timeout: 20000 }, async t => {
    const { project, projectId, profile, home, sessionId, agentId, readDoc } = await ownerFixture(t);
    const calls = [];
    const hostAdapter = {
      name: 'orca',
      async inspectSession() { return { ok: true, verified: true }; },
      async send({ text, retryRequestId }) {
        calls.push({ text, retryRequestId });
        return calls.length === 1
          ? { ok: false, unconfirmed: true, requestId: 'req-early-ack', reason: 'delivery_unconfirmed' }
          : { ok: true, accepted: true, requestId: 'req-new-batch' };
      },
    };
    const app = await start({ project, profile, port: 0, lock: true, hostAdapter });
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    const mcp = launchMcp(t, ['--project', project, '--server', app.origin, '--profile', profile,
      '--agent-id', agentId, '--session-id', sessionId], cleanMcpEnv({ MIYOO_HOME: home }));
    const post = (action, body) => httpJson(app.origin + '/' + app.slug, '/api/changes/' + action, { method: 'POST', body });
    const first = await post('notify', { projectId });
    assert.equal(first.status, 202);
    const { batchId } = first.json;
    const receipt = async () => readDeliveryReceipt({ projectDir: project, profileDir: profile, batchId });
    const original = await receipt();
    assert.equal(original.state, 'unconfirmed');
    assert.equal(original.requestId, 'req-early-ack');
    const frozen = (await mcp.tool('miyoo_get_changes', { batchId })).batch.items;
    assert.deepEqual(frozen.map(item => item.id), ['comment:tracked']);
    const [{ id, revision }] = frozen;
    const pause = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    t.mock.method(receiptStoreHooks, 'beforeSave', async ({ profileDir: targetProfile, receipt: nextRec }) => {
      if (!paused && targetProfile === profile && nextRec?.batchId === batchId && nextRec?.state === 'sending') {
        paused = true;
        pause.resolve();
        await resume.promise;
      }
    });
    const retry = post('retry', { batchId });
    let confirmed, before, newId;
    try {
      await Promise.race([pause.promise, retry.then(() => assert.fail('重试未到达回执写入点'))]);
      assert.equal((await readDoc()).batches[0].status, 'sending');
      assert.deepEqual(await receipt(), original);
      assert.equal(calls.length, 1);
      const ack = await mcp.tool('miyoo_ack_changes', { batchId });
      assert.equal(ack.ackedCount, 1);
      confirmed = await receipt();
      assert.equal(confirmed.state, 'acked');
      assert.equal(confirmed.requestId, original.requestId);
      if (outcome === 'done') {
        const report = await mcp.tool('miyoo_report_changes', { batchId, results: [{ id, revision, summary: '处理完成' }] });
        assert.deepEqual(report.applied, [id]);
      }
      if (outcome === 'superseded') {
        const { json } = await httpJson(app.origin + '/' + app.slug, '/api/changes');
        const reopened = await httpJson(app.origin + '/' + app.slug, '/api/changes', {
          method: 'PATCH', headers: { 'If-Match': '"' + json.etag + '"' }, body: { op: 'reopen', id },
        });
        assert.equal(reopened.status, 200);
        assert.equal(reopened.json.data.items[0].revision, revision + 1);
        const next = await post('notify', { projectId });
        assert.equal(next.status, 200);
        newId = next.json.batchId;
        assert.notEqual(newId, batchId);
        await mcp.tool('miyoo_ack_changes', { batchId: newId });
      }
      before = await readDoc();
      assert.equal(before.batches[0].status, outcome);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      resume.resolve();
    }

    const result = await retry;
    const after = await readDoc();
    const saved = await receipt();
    const got = await mcp.tool('miyoo_get_changes', { batchId: newId ?? batchId });
    if (newId) {
      assert.match(await mcp.tool('miyoo_get_changes', { batchId }, { fail: true }), /BATCH_SUPERSEDED|废止/);
    }
    t.diagnostic('未确认有请求号 → 重放写账本前暂停 → MCP 已接单 → ' + outcome +
      ' → 放行后 HTTP ' + result.status + ' ' + (result.json.code ?? result.json.deliveryState) +
      '，原批=' + after.batches[0].status + '，账本=' + confirmed.state + '→' + saved.state +
      '，宿主总调用=' + calls.length + '，重放调用=' + calls.filter(call => call.retryRequestId).length +
      '，MCP 可取' + (newId ? '新批（旧批拒读）' : '原批') + '版本=' + got.batch.items[0].revision);
    assert.deepEqual(after, before);
    assert.equal(calls.length, newId ? 2 : 1);
    assert.equal(calls.some(call => call.retryRequestId), false);
    assert.equal(got.batch.items[0].revision, newId ? revision + 1 : revision);
    if (newId) {
      assert.equal(result.status, 409);
      assert.equal(result.json.code, 'BATCH_SUPERSEDED');
      assert.equal(after.items[0].activeBatchId, newId);
    } else {
      assert.equal(result.status, 200);
      assert.equal(result.json.ok, true);
      assert.equal(result.json.idempotent, true);
      assert.equal(result.json.deliveryState, outcome);
      assert.equal(result.json.batch.status, outcome);
      assert.equal(result.json.batchId, batchId);
      assert.deepEqual(got.batch.items, frozen);
    }
    assert.equal(saved.state, 'acked');
    assert.deepEqual(saved, confirmed);
  });
}

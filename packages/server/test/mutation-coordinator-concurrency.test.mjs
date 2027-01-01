import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION, write } from '@miyoo/schema';
import { readServerLock } from '../src/domains/kernel/control.mjs';
import { readAllDeliveryReceipts, saveDeliveryReceipt } from '../src/domains/agents-host/host-wakeup-receipts.mjs';
import { executeBatchMutate } from '../src/domains/kernel/mcp-fastpath.mjs';
import { acquireProjectDocsLock } from '../src/domains/storage/mutation-coordinator.mjs';
import { createProjectStateEngine } from '../src/domains/storage/runtime-state-engine.mjs';
import { start } from '../src/server.mjs';
import { closeAllLedgers, getOpLogSince, listOpLog } from '../src/domains/storage/sqlite-ledger.mjs';
import { readThreadTurn, saveThreadTurn } from '../src/domains/storage/thread-store.mjs';

const require = createRequire(import.meta.url);
const cjsFsPromises = require('node:fs/promises');
const fixture = new URL('./fixtures/schema-v0/', import.meta.url);

async function makeTempServerWorkspace(t) {
  const project = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-b2-srv-proj-')));
  const miyooHome = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-b2-srv-home-')));
  const profileDir = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-b2-srv-prof-')));
  await cp(fixture, project, { recursive: true });
  await writeFile(
    path.join(profileDir, 'profile.json'),
    JSON.stringify({ schema: SCHEMA_VERSION, id: 'proj-b2-consistency', services: [] }, null, 2),
  );
  await writeFile(
    path.join(project, 'canvas/canvas.json'),
    JSON.stringify({
      schema: SCHEMA_VERSION,
      title: '一致性测试项目',
      groups: [{ id: 'scene-main', title: '主流程', kind: 'free', nav: true }],
      pages: [],
      scenes: [],
      links: [],
    }, null, 2),
  );
  await writeFile(
    path.join(project, 'canvas/layout.json'),
    JSON.stringify({ schema: SCHEMA_VERSION, nodes: {} }, null, 2),
  );
  t.after(async () => {
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  });
  return { project, miyooHome, profileDir };
}

test('[持久化] mutation-coordinator：项目多文档锁按字典序排队 → 跨文档无死锁且无关文档并发放行', async () => {
  const projectKey = 'proj-lock-order-check';
  const trace = [];
  let releaseFirst;
  const firstEntered = new Promise(resolve => { releaseFirst = resolve; });
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });

  const taskA = acquireProjectDocsLock(projectKey, ['layout', 'canvas'], async () => {
    trace.push('A:enter');
    releaseFirst();
    await gate;
    trace.push('A:exit');
  });
  await firstEntered;

  // 无关文档 profile 不被 canvas+layout 锁阻塞
  const unrelatedResult = await acquireProjectDocsLock(projectKey, ['profile'], async () => {
    trace.push('profile:independent');
    return 'ok';
  });
  assert.equal(unrelatedResult, 'ok');

  // 重叠文档 canvas 必须排队等待 taskA 释放
  const taskB = acquireProjectDocsLock(projectKey, ['canvas', 'annotations'], async () => {
    trace.push('B:enter');
  });
  releaseGate();
  await Promise.all([taskA, taskB]);
  assert.deepEqual(trace, ['A:enter', 'profile:independent', 'A:exit', 'B:enter']);

  // 已持高序锁时禁止逆序补加低序锁
  await assert.rejects(
    () => acquireProjectDocsLock(projectKey, ['layout'], () =>
      acquireProjectDocsLock(projectKey, ['canvas'], () => 'should-fail')),
    /违反项目文档锁字典序/,
  );
});

test('[业务] mcp-fastpath：10 路并发 executeBatchMutate 写板 → 0 坐标重叠且 0 丢板', { timeout: 15000 }, async t => {
  const { project, miyooHome, profileDir } = await makeTempServerWorkspace(t);
  const app = await start({ project, profile: profileDir, port: 0, lock: true, miyooHome });
  t.after(() => app.close());

  const lock = await readServerLock(app.port, miyooHome);
  const url = `${app.origin}/${app.slug}/api/mcp-fastpath`;
  const concurrency = 10;

  const responses = await Promise.all(
    Array.from({ length: concurrency }, async (_, idx) => {
      const boardId = `conc-board-${String(idx).padStart(2, '0')}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': lock.token },
        body: JSON.stringify({
          action: 'batch_mutate',
          agentId: `worker-${idx}`,
          ops: [{
            tool: 'miyoo_upsert_board',
            args: { boardId, title: `并发板 ${idx}`, parent: 'scene-main', device: 'iphone-14' },
          }],
        }),
      });
      return { status: res.status, json: await res.json() };
    }),
  );

  for (const res of responses) {
    assert.equal(res.status, 200, JSON.stringify(res.json));
  }

  const canvasDoc = JSON.parse(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'));
  const layoutDoc = JSON.parse(await readFile(path.join(project, 'canvas/layout.json'), 'utf8'));
  assert.equal(canvasDoc.scenes.length, concurrency);

  const rects = canvasDoc.scenes.map(scene => {
    const pos = layoutDoc.nodes[scene.id];
    assert.ok(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y), `画板 ${scene.id} 缺少有效坐标`);
    return { id: scene.id, x: pos.x, y: pos.y, w: 390, h: 844 };
  });
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const overlaps = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlaps, false, `并发画板坐标重叠: ${a.id}(${a.x},${a.y}) vs ${b.id}(${b.x},${b.y})`);
    }
  }
});

test('[持久化] mcp-fastpath：layout 落盘失败遇到外部并发改写 canvas → 抛 409 PARTIAL_COMMIT_CONFLICT', async t => {
  const { project, profileDir } = await makeTempServerWorkspace(t);
  const descDir = path.join(project, 'canvas');
  const canvasFile = path.join(descDir, 'canvas.json');
  const layoutFile = path.join(descDir, 'layout.json');

  let checkedDocs = null;
  const fakeRt = {
    descDir,
    events: {
      stateEngine: {
        withInternalWrite: async (_docs, fn) => fn(),
        checkNow: async docs => { checkedDocs = docs; },
        getEtags: () => ({}),
      },
      layoutGuard: { recordKnownCanvas: () => {}, recordKnownWrite: () => {} },
      notifyMutation: () => ({ rev: 1 }),
      getRev: () => 1,
    },
  };

  const origRename = cjsFsPromises.rename;
  let interceptLayout = true;
  cjsFsPromises.rename = async (src, dest) => {
    if (interceptLayout && String(dest) === layoutFile) {
      interceptLayout = false;
      // 模拟外部进程已在 canvas 写入后抢先修改了 canvas.json，导致 expectedEtag 回滚冲突
      const extCanvas = JSON.parse(await readFile(canvasFile, 'utf8'));
      extCanvas.title = '外部抢先改写';
      await origRename.call(cjsFsPromises, src, `${src}.discard`);
      await writeFile(canvasFile, JSON.stringify(extCanvas, null, 2));
      throw Object.assign(new Error('模拟 layout 磁盘已满'), { code: 'ENOSPC' });
    }
    return origRename.call(cjsFsPromises, src, dest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    cjsFsPromises.rename = origRename;
    syncBuiltinESMExports();
  });

  await assert.rejects(
    () => executeBatchMutate({
      projectDir: project,
      descDir,
      profileDir,
      rt: fakeRt,
      actorId: 'agent-conflict',
      body: { ops: [{ tool: 'miyoo_upsert_board', args: { boardId: 'b-part', x: 10, y: 20 } }] },
    }),
    err => err.code === 'PARTIAL_COMMIT_CONFLICT' && err.status === 409,
  );
  assert.deepEqual(checkedDocs, ['canvas', 'layout']);
});

test('[持久化] runtime-state-engine：异步 lstat 窗口期发生外部原子 rename → 绝不误吞外部变更', async t => {
  const { project } = await makeTempServerWorkspace(t);
  const descDir = path.join(project, 'canvas');
  const canvasFile = path.join(descDir, 'canvas.json');

  const origLstat = cjsFsPromises.lstat;
  let pauseLstat = false;
  let lstatEnteredResolve;
  const lstatEntered = new Promise(resolve => { lstatEnteredResolve = resolve; });
  let releaseLstat;
  const lstatGate = new Promise(resolve => { releaseLstat = resolve; });

  cjsFsPromises.lstat = async target => {
    if (pauseLstat && String(target) === canvasFile) {
      pauseLstat = false;
      lstatEnteredResolve();
      await lstatGate;
    }
    return origLstat.call(cjsFsPromises, target);
  };
  syncBuiltinESMExports();

  const externalMutations = [];
  const engine = createProjectStateEngine({
    descDir,
    profileDir: null,
    debounceMs: 60_000,
    onEvent: entry => {
      if (entry.source !== 'mutation') externalMutations.push(entry);
    },
  });
  t.after(() => {
    cjsFsPromises.lstat = origLstat;
    syncBuiltinESMExports();
    engine.dispose();
  });
  const initial = await engine.prime();

  // 1) 模拟未传 stat 的内部写通知触发后台 refreshFileStatOnly
  const internalWritten = await write(canvasFile, {
    schema: SCHEMA_VERSION, title: '内部写版本', groups: [], pages: [], scenes: [], links: [],
  }, { expectedEtag: initial.etags.canvas });
  pauseLstat = true;
  engine.notifyMutation({ doc: 'canvas', etag: internalWritten.etag });
  await lstatEntered;

  // 2) 在异步 lstat 尚未返回前，外部进程原子 rename 替换了 canvas.json（ino 与内容均已变化）
  const externalWritten = await write(canvasFile, {
    schema: SCHEMA_VERSION, title: '外部并发新版本', groups: [], pages: [], scenes: [], links: [],
  }, { expectedEtag: internalWritten.etag });
  assert.notEqual(externalWritten.etag, internalWritten.etag);
  releaseLstat();

  // 3) 触发 checkNow 必须识别出外部新版本，绝不能被旧 knownEtag 污染 statCache 吞掉
  await engine.checkNow(['canvas'], { source: 'fs-watch' });
  assert.equal(engine.getEtags().canvas, externalWritten.etag);
  assert.equal(externalMutations.some(m => m.etag === externalWritten.etag), true);
});

test('[持久化] thread-store：单事务终态单调守卫 → 已完成轮次拒绝被迟到 streaming 倒退覆盖', async t => {
  const { project, profileDir } = await makeTempServerWorkspace(t);
  const turnId = 'turn-monotonic-01';

  await saveThreadTurn({
    projectDir: project,
    profileDir,
    projectId: 'proj-b2-consistency',
    turn: {
      turnId,
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
      agentId: 'agent-1',
      status: 'done',
      replyExcerpt: '最终完整回复',
      messages: [{ index: 0, role: 'assistant', kind: 'message', text: '最终完整回复' }],
    },
  });

  for (const lateStatus of ['streaming', 'running']) {
    const afterLate = await saveThreadTurn({
      projectDir: project,
      profileDir,
      projectId: 'proj-b2-consistency',
      turn: {
        turnId,
        sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
        agentId: 'agent-1',
        status: lateStatus,
        replyExcerpt: '迟到的流式残片',
        messages: [{ index: 0, role: 'assistant', kind: 'message', text: '迟到的流式残片' }],
      },
    });
    assert.equal(afterLate.status, 'done');
    assert.equal(afterLate.replyExcerpt, '最终完整回复');
  }

  const persisted = await readThreadTurn({ projectDir: project, profileDir, turnId });
  assert.equal(persisted.status, 'done');
  assert.equal(persisted.replyExcerpt, '最终完整回复');
});

test('[持久化] host-wakeup-receipts：旧 change-deliveries.json 自动迁移至 SQLite → 超 500 批自动修剪且预编译缓存复用', async t => {
  const { project, profileDir } = await makeTempServerWorkspace(t);
  const legacyDeliveries = {};
  for (let i = 0; i < 510; i += 1) {
    const bid = `legacy-batch-${String(i).padStart(3, '0')}`;
    legacyDeliveries[bid] = {
      batchId: bid,
      agentId: 'agent-legacy',
      state: 'notified',
      requestId: `req-${i}`,
      createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    };
  }
  await writeFile(
    path.join(profileDir, 'change-deliveries.json'),
    JSON.stringify({ schema: SCHEMA_VERSION, projectId: 'proj-b2-consistency', deliveries: legacyDeliveries }),
  );

  const migrated = await readAllDeliveryReceipts({ projectDir: project, profileDir });
  assert.equal(Object.keys(migrated).length, 500);
  assert.equal(migrated['legacy-batch-000'], undefined);
  assert.equal(migrated['legacy-batch-509'].requestId, 'req-509');

  await saveDeliveryReceipt({
    projectDir: project,
    profileDir,
    projectId: 'proj-b2-consistency',
    receipt: { batchId: 'sqlite-new-batch', agentId: 'agent-1', state: 'acked', requestId: 'req-new' },
  });
  // 验证 acked 不会被迟到 sending 倒退覆盖，且总容量维持 500
  await saveDeliveryReceipt({
    projectDir: project,
    profileDir,
    projectId: 'proj-b2-consistency',
    receipt: { batchId: 'sqlite-new-batch', agentId: 'agent-1', state: 'sending', requestId: 'req-stale' },
  });
  const afterSave = await readAllDeliveryReceipts({ projectDir: project, profileDir });
  assert.equal(Object.keys(afterSave).length, 500);
  assert.equal(afterSave['sqlite-new-batch'].state, 'acked');

  // 验证 listOpLog / getOpLogSince 多条件组合查询正常工作（覆盖动态 Statement 缓存）
  assert.deepEqual(listOpLog({ projectDir: project, profileDir, actorKind: 'agent', doc: 'canvas' }), []);
  assert.deepEqual(getOpLogSince(0, { projectDir: project, profileDir, actorKind: 'agent', includeUndone: false }), []);
});

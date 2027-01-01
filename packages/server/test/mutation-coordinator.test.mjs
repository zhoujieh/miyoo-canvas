import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mutateProjectDocument, runPureDocumentMutation } from '../src/domains/storage/mutation-coordinator.mjs';
import { createOrcaDirectManager } from '../src/domains/agents-host/orca-direct.mjs';
import { createProjectStateEngine } from '../src/domains/storage/runtime-state-engine.mjs';
import { read, SCHEMA_VERSION, StoreError, write } from '../src/domains/storage/schema-backup.mjs';
import {
  closeAllLedgers,
  getLedgerDeliveryReceipt,
  listLedgerThreadTurns,
  openLedger,
  upsertLedgerDeliveryReceipt,
  upsertLedgerThreadTurn,
} from '../src/domains/storage/sqlite-ledger.mjs';

async function createTempWorkspace(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const projectDir = path.join(root, 'project');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'profile');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  return { root, projectDir, descDir, profileDir };
}

test('[持久化] orca-direct：ETAG_CONFLICT 重试耗尽写盘失败时 0 次污染 SQLite thread_turns 且 0 次发出假 done 广播', async () => {
  const { root, projectDir, descDir, profileDir } = await createTempWorkspace('miyoo-wave2b1-tearing-');
  const changesFile = path.join(descDir, 'changes.json');
  const annotationsFile = path.join(descDir, 'annotations.json');
  const projectId = 'proj-wave2b1-tearing';
  const batchId = 'batch-tearing-01';
  const sessionId = 'orca_sess_tearing_01';
  const now = new Date().toISOString();

  try {
    const initialDoc = {
      schema: SCHEMA_VERSION,
      projectId,
      selectedItemId: null,
      items: [{
        id: 'item-1',
        kind: 'style',
        sceneId: 'home',
        status: 'notified',
        revision: 1,
        pendingDeliveredRevision: 1,
        activeBatchId: batchId,
        createdAt: now,
        updatedAt: now,
      }],
      batches: [{
        batchId,
        projectId,
        agentId: 'agent-1',
        status: 'notified',
        deliveryState: 'notified',
        frozenItems: [{ id: 'item-1', anchorId: 'anchor-1', sceneId: 'home', revision: 1 }],
        frozenAt: now,
        updatedAt: now,
      }],
    };
    await write(changesFile, initialDoc, { expectedEtag: null });

    upsertLedgerDeliveryReceipt({
      projectDir,
      profileDir,
      projectId,
      receipt: {
        batchId,
        projectId,
        agentId: 'agent-1',
        sessionId,
        state: 'notified',
        requestId: 'req-tearing-1',
        createdAt: now,
        updatedAt: now,
      },
    });

    const observerEvents = [];
    const settledEvents = [];
    let mutatedCalls = 0;
    let mutatorExecutions = 0;

    const directManager = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 1 });
    const adapter = {
      async waitForRequest() {
        return { ok: true, state: 'done' };
      },
      async readSession() {
        return {
          ok: true,
          reply: '已完成修改',
          raw: { messages: [{ role: 'assistant', text: '已完成修改' }] },
        };
      },
    };

    // 故障注入：模拟 mutator 每次都执行了状态转换计算，但落盘时连续 ETAG_CONFLICT 重试耗尽抛出异常
    const failingRetryAtomicChanges = async ({ mutator }) => {
      const current = (await read(changesFile)).data;
      mutatorExecutions += 1;
      await mutator(current);
      throw new StoreError('ETAG_CONFLICT', '模拟并发写盘重试耗尽');
    };

    const result = await directManager.executeWaitAndSettle({
      projectReal: projectDir,
      profileDir,
      projectId,
      changesFile,
      annotationsFile,
      batchId,
      sessionId,
      requestId: 'req-tearing-1',
      adapter,
      onMutated: () => { mutatedCalls += 1; },
      onObserverUpdate: evt => { observerEvents.push(evt); },
      onDirectSettled: evt => { settledEvents.push(evt); },
      retryAtomicChanges: failingRetryAtomicChanges,
      readOptionalDoc: async file => {
        try { return await read(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      },
      syncCommentResolutions: doc => doc,
      restoreItemFromNotSentBatch: item => item,
      readDeliveryReceipt: async ({ batchId: bid }) => getLedgerDeliveryReceipt({ projectDir, profileDir, batchId: bid }),
      saveDeliveryReceipt: async ({ receipt }) => upsertLedgerDeliveryReceipt({ projectDir, profileDir, projectId, receipt }),
    });

    assert.equal(mutatorExecutions, 1, 'mutator 确实执行过');
    assert.equal(result.ok, false, '写盘失败必须返回 ok: false');
    assert.equal(result.state, 'persist_failed', '写盘失败必须返回 persist_failed');
    assert.equal(mutatedCalls, 0, '写盘失败不得触发 onMutated');
    assert.equal(observerEvents.filter(e => e.status === 'done').length, 0, '写盘失败严禁广播假 done');
    assert.equal(settledEvents.length, 0, '写盘失败严禁触发 onDirectSettled');

    const turns = listLedgerThreadTurns({ projectDir, profileDir });
    assert.equal(turns.length, 0, '写盘失败严禁污染 SQLite thread_turns');

    const receipt = getLedgerDeliveryReceipt({ projectDir, profileDir, batchId });
    assert.equal(receipt?.state, 'notified', '写盘失败严禁将 delivery_receipts 推进为 replied');

    const diskDoc = (await read(changesFile)).data;
    assert.equal(diskDoc.batches[0].status, 'notified', '磁盘 changes.json 保持原状态未撕裂');

    // 验证异常回退（refused）分支在写盘失败时同样 0 污染
    const rollbackAdapter = {
      async waitForRequest() {
        return { ok: false, state: 'refused', message: 'session refused' };
      },
    };
    const rollbackRes = await directManager.executeWaitAndSettle({
      projectReal: projectDir,
      profileDir,
      projectId,
      changesFile,
      annotationsFile,
      batchId,
      sessionId,
      requestId: 'req-tearing-2',
      adapter: rollbackAdapter,
      onMutated: () => { mutatedCalls += 1; },
      onObserverUpdate: evt => { observerEvents.push(evt); },
      onDirectSettled: evt => { settledEvents.push(evt); },
      retryAtomicChanges: failingRetryAtomicChanges,
      readOptionalDoc: async file => {
        try { return await read(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      },
      syncCommentResolutions: doc => doc,
      restoreItemFromNotSentBatch: item => item,
      readDeliveryReceipt: async ({ batchId: bid }) => getLedgerDeliveryReceipt({ projectDir, profileDir, batchId: bid }),
      saveDeliveryReceipt: async ({ receipt }) => upsertLedgerDeliveryReceipt({ projectDir, profileDir, projectId, receipt }),
    });
    assert.equal(rollbackRes.ok, false);
    assert.equal(rollbackRes.state, 'persist_failed');
    assert.equal(listLedgerThreadTurns({ projectDir, profileDir }).length, 0, '回退写盘失败也不得污染 thread_turns');
    assert.equal(observerEvents.length, 0, '回退写盘失败也不得广播 failed');
  } finally {
    closeAllLedgers();
    await rm(root, { recursive: true, force: true });
  }
});

test('[持久化] mutation-coordinator：多次 ETAG_CONFLICT 后第 3 次成功仅基于最终落盘 decision 执行 1 次副作用，且支持显式 abort 不落盘', async () => {
  const { root, descDir } = await createTempWorkspace('miyoo-wave2b1-retry-');
  const docFile = path.join(descDir, 'changes.json');

  try {
    await write(docFile, {
      schema: SCHEMA_VERSION,
      projectId: 'proj-retry',
      counter: 0,
      items: [],
      batches: [],
    }, { expectedEtag: null });

    let externalBumpCount = 0;
    const seenAttempts = [];
    const sideEffects = [];

    const outcome = await mutateProjectDocument({
      filePath: docFile,
      docs: ['changes'],
      maxAttempts: 6,
      mutator: async (current, ctx) => {
        seenAttempts.push({ attempt: ctx.attempt, counter: current.counter });
        const nextCounter = current.counter + 1;
        return {
          nextDoc: { ...current, counter: nextCounter },
          decision: { finalCounter: nextCounter, attemptIndex: ctx.attempt },
        };
      },
    });
    assert.equal(outcome.persisted, true);
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.decision.finalCounter, 1);

    // 故障注入：前 2 次 runAttempt 模拟 ETAG_CONFLICT，第 3 次真正写盘成功
    const retryOutcome = await runPureDocumentMutation({
      docs: ['changes'],
      maxAttempts: 5,
      runAttempt: async (attempt) => {
        const latest = await read(docFile);
        if (attempt < 2) {
          externalBumpCount += 1;
          await write(docFile, { ...latest.data, counter: latest.data.counter + 10 }, { expectedEtag: latest.etag });
          throw new StoreError('ETAG_CONFLICT', `attempt ${attempt} conflict`);
        }
        const nextDoc = { ...latest.data, counter: latest.data.counter + 1 };
        const saved = await write(docFile, nextDoc, { expectedEtag: latest.etag });
        return {
          persisted: true,
          doc: saved.data,
          etag: saved.etag,
          decision: { committedCounter: saved.data.counter, winningAttempt: attempt },
        };
      },
    });

    if (retryOutcome.persisted) {
      sideEffects.push(retryOutcome.decision);
    }

    assert.equal(externalBumpCount, 2);
    assert.equal(retryOutcome.attempts, 3, '应在两次冲突后的第 3 次成功');
    assert.equal(retryOutcome.doc.counter, 22, '最终落盘值为 1 + 10 + 10 + 1');
    assert.deepEqual(sideEffects, [{ committedCounter: 22, winningAttempt: 2 }], '副作用仅基于最终落盘 decision 执行 1 次');

    // 显式 abort 不落盘
    const beforeAbort = await read(docFile);
    const abortOutcome = await mutateProjectDocument({
      filePath: docFile,
      docs: ['changes'],
      mutator: () => ({ abort: true, decision: { reason: 'noop' } }),
    });
    const afterAbort = await read(docFile);
    assert.equal(abortOutcome.persisted, false);
    assert.equal(abortOutcome.etag, beforeAbort.etag);
    assert.deepEqual(abortOutcome.decision, { reason: 'noop' });
    assert.equal(afterAbort.etag, beforeAbort.etag, 'abort 不得改写磁盘文件');

    // 违反纯结构契约时显式抛出 TypeError
    await assert.rejects(
      () => mutateProjectDocument({
        filePath: docFile,
        mutator: () => null,
      }),
      TypeError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[持久化] mutation-coordinator：withInternalWrite 包裹写盘期间有效抑制 fs.watch 自写回声重读', async () => {
  const { root, descDir, profileDir } = await createTempWorkspace('miyoo-wave2b1-internal-write-');
  const changesFile = path.join(descDir, 'changes.json');
  const watchedEvents = [];

  await write(changesFile, {
    schema: SCHEMA_VERSION,
    projectId: 'proj-watch',
    items: [],
    batches: [],
  }, { expectedEtag: null });

  const engine = createProjectStateEngine({
    descDir,
    profileDir,
    writableDocs: ['canvas', 'layout', 'annotations'],
    onEvent(event) {
      watchedEvents.push(event);
    },
  });

  try {
    await engine.prime();
    const internalWriteCalls = [];

    const outcome = await mutateProjectDocument({
      filePath: changesFile,
      docs: ['changes'],
      withInternalWrite: (docs, fn) => {
        internalWriteCalls.push([...docs]);
        return engine.withInternalWrite(docs, fn);
      },
      mutator: current => ({
        nextDoc: { ...current, selectedItemId: 'item-echo-test' },
        decision: { updated: true },
      }),
    });

    assert.equal(outcome.persisted, true);
    assert.deepEqual(internalWriteCalls, [['changes']]);
    engine.notifyMutation({ doc: 'changes', etag: outcome.etag });

    // 等待超过 fs.watch 防抖窗口，确认未产生假 fs-watch 回声事件
    await new Promise(resolve => setTimeout(resolve, 260));
    const fsWatchChanges = watchedEvents.filter(e => e.doc === 'changes' && e.source === 'fs-watch');
    assert.equal(fsWatchChanges.length, 0, 'withInternalWrite + notifyMutation 期间不得产生自写 fs-watch 回声重读');
  } finally {
    engine.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('[隔离] sqlite-ledger：只读目录安全降级 :memory:，非法路径与损坏行绝不静默吞错', async () => {
  const { root, projectDir } = await createTempWorkspace('miyoo-wave2b1-ledger-');
  const roProfileDir = path.join(root, 'readonly-profile');
  const symlinkProfile = path.join(root, 'symlink-profile');
  const corruptProfileDir = path.join(root, 'corrupt-profile');
  const inRepoProfileDir = path.join(projectDir, '.local-profile');

  await mkdir(roProfileDir, { recursive: true });
  await mkdir(corruptProfileDir, { recursive: true });
  await symlink(corruptProfileDir, symlinkProfile);

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));

  try {
    // 1. 只读目录安全降级为 :memory: 且保持读写可用
    await chmod(roProfileDir, 0o500);
    const roLedger = openLedger({ projectDir, profileDir: roProfileDir });
    assert.equal(roLedger.mode, 'memory');
    const now = new Date().toISOString();
    upsertLedgerThreadTurn({
      projectDir,
      profileDir: roProfileDir,
      payload: {
        turnId: 'turn-ro-1',
        projectId: 'proj-ro',
        sessionId: 'sess-ro',
        replyExcerpt: 'readonly ok',
        createdAt: now,
        updatedAt: now,
      },
    });
    const roTurns = listLedgerThreadTurns({ projectDir, profileDir: roProfileDir });
    assert.equal(roTurns.length, 1);
    assert.equal(roTurns[0].turnId, 'turn-ro-1');

    // 2. 非预期错误（符号链接 / 仓库内目录）显式抛出，绝不静默吞掉
    assert.throws(() => openLedger({ projectDir, profileDir: symlinkProfile }), /普通目录/);
    assert.throws(() => openLedger({ projectDir, profileDir: inRepoProfileDir }), /不得位于项目仓库内/);

    // 3. 损坏 JSON 行跳过时必须带 [miyoo-sqlite-ledger] 前缀告警，不静默吞错
    const corruptLedger = openLedger({ projectDir, profileDir: corruptProfileDir });
    corruptLedger.db.prepare(
      'INSERT INTO delivery_receipts (batch_id, state, receipt_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('batch-corrupt', 'notified', '{bad-json', now, now);
    const corruptReceipt = getLedgerDeliveryReceipt({ projectDir, profileDir: corruptProfileDir, batchId: 'batch-corrupt' });
    assert.equal(corruptReceipt, null);
    assert.ok(
      warnings.some(line => line.includes('[miyoo-sqlite-ledger]') && line.includes('getLedgerDeliveryReceipt-parse')),
      '损坏行解析失败必须输出 [miyoo-sqlite-ledger] 诊断日志而非静默吞错',
    );
  } finally {
    console.warn = origWarn;
    closeAllLedgers();
    await chmod(roProfileDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

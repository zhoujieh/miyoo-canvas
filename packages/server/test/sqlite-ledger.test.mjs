import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appendOpLog,
  closeAllLedgers,
  closeLedger,
  getLedgerDeliveryReceipt,
  getLedgerThreadTurn,
  getOpLogSince,
  getPersistedStateRev,
  listLedgerDeliveryReceipts,
  listLedgerThreadTurns,
  listOpLog,
  markOpLogUndone,
  openLedger,
  persistStateRev,
  upsertLedgerDeliveryReceipt,
  upsertLedgerThreadTurn,
} from '../src/domains/storage/sqlite-ledger.mjs';
import {
  compactOldTurns,
  listThreadTurns,
  readThreadTurn,
  saveThreadTurn,
} from '../src/domains/storage/thread-store.mjs';

async function setupDirs(t, prefix = 'miyoo-sqlite-') {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'home', 'projects', 'p1');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  t.after(() => {
    closeAllLedgers();
    return rm(root, { recursive: true, force: true });
  });
  return { root, projectDir, profileDir };
}

test('[持久化] sqlite-ledger：WAL 运行库创建三张索引表并支持 thread-store 高频轮次读写与 compactOldTurns', async t => {
  const { projectDir, profileDir } = await setupDirs(t);
  const ledger = openLedger({ projectDir, profileDir });
  assert.equal(ledger.mode, 'wal');

  const journalRow = ledger.db.prepare('PRAGMA journal_mode').get();
  assert.equal(String(journalRow.journal_mode).toLowerCase(), 'wal');

  const tables = ledger.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(r => r.name);
  assert.ok(tables.includes('thread_turns'));
  assert.ok(tables.includes('op_log'));
  assert.ok(tables.includes('delivery_receipts'));

  const sid = 'orca_session_id:11111111-2222-4333-8444-555555555555';
  for (let i = 1; i <= 8; i += 1) {
    await saveThreadTurn({
      projectDir,
      profileDir,
      projectId: 'p1',
      turn: {
        turnId: `turn_wal_${i}`,
        batchId: `batch_${i}`,
        sessionId: sid,
        agentId: 'agent-1',
        itemIds: [`item_${i}`],
        anchorIds: [`anc_${i}`],
        replyExcerpt: `回复 ${i}`,
        createdAt: `2026-12-25T00:00:0${i}.000Z`,
      },
    });
  }

  const hit = await readThreadTurn({ projectDir, profileDir, turnId: 'turn_wal_4' });
  assert.equal(hit?.replyExcerpt, '回复 4');

  const byItem = await listThreadTurns({ projectDir, profileDir, itemId: 'item_6' });
  assert.deepEqual(byItem.map(x => x.turnId), ['turn_wal_6']);

  const compacted = await compactOldTurns({ projectDir, profileDir, maxTurns: 3 });
  assert.equal(compacted.kept, 3);
  assert.equal(compacted.evicted, 5);

  const remaining = await listThreadTurns({ projectDir, profileDir, sessionId: sid });
  assert.deepEqual(remaining.map(x => x.turnId), ['turn_wal_6', 'turn_wal_7', 'turn_wal_8']);
});

test('[持久化] thread-store：首次读取自动透明迁移历史遗留 threads/*.json 且不污染项目 Git 目录', async t => {
  const { projectDir, profileDir } = await setupDirs(t, 'miyoo-sqlite-mig-');
  const legacyDir = path.join(profileDir, 'threads');
  await mkdir(legacyDir, { recursive: true });
  const sid = 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  await writeFile(path.join(legacyDir, 'turn_old_a.json'), JSON.stringify({
    turnId: 'turn_old_a',
    projectId: 'p1',
    sessionId: sid,
    agentId: 'orca-legacy',
    itemIds: ['it_a'],
    replyExcerpt: '旧归档 A',
    createdAt: '2026-12-20T01:00:00.000Z',
  }));
  await writeFile(path.join(legacyDir, 'turn_old_b.json'), JSON.stringify({
    turnId: 'turn_old_b',
    projectId: 'p1',
    sessionId: sid,
    agentId: 'orca-legacy',
    itemIds: ['it_b'],
    replyExcerpt: '旧归档 B',
    createdAt: '2026-12-20T02:00:00.000Z',
  }));

  const turns = await listThreadTurns({ projectDir, profileDir, sessionId: sid });
  assert.deepEqual(turns.map(x => x.turnId), ['turn_old_a', 'turn_old_b']);

  const repoFiles = await readdir(projectDir);
  const canvasFiles = await readdir(path.join(projectDir, 'canvas'));
  assert.equal(repoFiles.some(name => name.endsWith('.sqlite')), false);
  assert.equal(canvasFiles.some(name => name.endsWith('.sqlite')), false);
});

test('[撤销] sqlite-ledger：op_log 支持 human/agent 分角色记录、按角色筛选、撤销标记与 getOpLogSince', async t => {
  const { projectDir, profileDir } = await setupDirs(t, 'miyoo-oplog-');

  const op1 = appendOpLog({
    projectDir,
    profileDir,
    actorKind: 'human',
    actorId: 'user-local',
    rev: 10,
    doc: 'layout',
    opType: 'moveBoard',
    sceneId: 'orders',
    command: { boardId: 'b1', before: { x: 0, y: 0 }, after: { x: 120, y: 40 } },
  });
  const op2 = appendOpLog({
    projectDir,
    profileDir,
    actorKind: 'agent',
    actorId: 'orca-claude',
    rev: 11,
    doc: 'canvas',
    opType: 'addScene',
    sceneId: 'orders',
    command: { boardId: 'b2', title: '订单详情' },
  });
  const op3 = appendOpLog({
    projectDir,
    profileDir,
    actorKind: 'human',
    actorId: 'user-local',
    rev: 12,
    doc: 'layout',
    opType: 'moveBoard',
    sceneId: 'orders',
    command: { boardId: 'b1', before: { x: 120, y: 40 }, after: { x: 240, y: 80 } },
  });

  assert.equal(op1.rev, 10);
  assert.equal(op2.actorKind, 'agent');
  assert.equal(op3.rev, 12);

  const humanOnly = listOpLog({ projectDir, profileDir, actorKind: 'human' });
  assert.deepEqual(humanOnly.map(o => o.rev), [10, 12]);

  const agentOnly = listOpLog({ projectDir, profileDir, actorKind: 'agent' });
  assert.deepEqual(agentOnly.map(o => o.command.boardId), ['b2']);

  const since10 = getOpLogSince({ projectDir, profileDir, sinceRev: 10 });
  assert.deepEqual(since10.map(o => o.rev), [11, 12]);

  const shorthandSince = getOpLogSince(11, { projectDir, profileDir });
  assert.deepEqual(shorthandSince.map(o => o.rev), [12]);

  assert.equal(markOpLogUndone({ projectDir, profileDir, opId: op3.opId, undone: true }), true);
  const activeHuman = listOpLog({ projectDir, profileDir, actorKind: 'human', includeUndone: false });
  assert.deepEqual(activeHuman.map(o => o.rev), [10]);

  assert.throws(
    () => appendOpLog({ projectDir, profileDir, actorKind: 'invalid', command: {} }),
    /actorKind/,
  );
});

test('[隔离] sqlite-ledger：无 profileDir 或只读目录自动降级 :memory:，仓库内 profileDir 严格拒绝', async t => {
  const { root, projectDir } = await setupDirs(t, 'miyoo-sqlite-iso-');

  // 1) 无 profileDir -> :memory:
  const memLedger = openLedger({ projectDir, profileDir: null });
  assert.equal(memLedger.mode, 'memory');
  const memOp = appendOpLog({ projectDir, profileDir: null, actorKind: 'agent', command: { ping: 1 } });
  assert.equal(memOp.rev, 1);

  // 2) profileDir 位于 projectDir 仓库内部 -> 严格抛错拒绝
  const insideRepoDir = path.join(projectDir, '.illegal-profile');
  assert.throws(
    () => openLedger({ projectDir, profileDir: insideRepoDir }),
    /不得位于项目仓库内/,
  );

  // 3) 只读目录（0o500） -> 安全降级 :memory: 不崩
  if (process.getuid?.() !== 0) {
    const roParent = path.join(root, 'readonly-parent');
    await mkdir(roParent, { recursive: true });
    await chmod(roParent, 0o500);
    t.after(() => chmod(roParent, 0o700).catch(() => {}));

    const roProfile = path.join(roParent, 'sub-profile');
    const fallback = openLedger({ projectDir, profileDir: roProfile });
    assert.equal(fallback.mode, 'memory');
    const saved = await saveThreadTurn({
      projectDir,
      profileDir: roProfile,
      projectId: 'p-ro',
      turn: { turnId: 'turn_ro_1', replyExcerpt: '只读降级内存成功' },
    });
    assert.equal(saved?.turnId, 'turn_ro_1');
    const loaded = await readThreadTurn({ projectDir, profileDir: roProfile, turnId: 'turn_ro_1' });
    assert.equal(loaded?.replyExcerpt, '只读降级内存成功');
    closeLedger({ projectDir, profileDir: roProfile });
  }
});

test('[持久化] sqlite-ledger：delivery_receipts 表支持回执写入、单条读取与全量索引枚举', async t => {
  const { projectDir, profileDir } = await setupDirs(t, 'miyoo-sqlite-rcpt-');
  upsertLedgerDeliveryReceipt({
    projectDir,
    profileDir,
    projectId: 'p1',
    receipt: {
      batchId: 'batch-alpha',
      agentId: 'orca-1',
      sessionId: 'orca_session_id:12345678-1234-4234-8234-1234567890ab',
      state: 'notified',
      requestId: 'req-001',
      payloadHash: 'h1',
      textHash: 't1',
    },
  });

  const one = getLedgerDeliveryReceipt({ projectDir, profileDir, batchId: 'batch-alpha' });
  assert.equal(one?.requestId, 'req-001');
  assert.equal(one?.state, 'notified');

  const all = listLedgerDeliveryReceipts({ projectDir, profileDir });
  assert.ok(all['batch-alpha']);
});

test('[隔离] sqlite-ledger：无 profileDir 且缓存未命中时 openLedger(create=false) 直接返回 null 不惰性建库', async t => {
  const { root } = await setupDirs(t, 'miyoo-sqlite-nocreate-');
  const coldProjectDir = path.join(root, 'cold-repo');
  await mkdir(path.join(coldProjectDir, 'canvas'), { recursive: true });

  assert.equal(openLedger({ projectDir: coldProjectDir, profileDir: null, create: false }), null);
  assert.equal(getLedgerThreadTurn({ projectDir: coldProjectDir, profileDir: null, turnId: 'missing' }), null);
  assert.deepEqual(listLedgerThreadTurns({ projectDir: coldProjectDir, profileDir: null }), []);
  // 只读查询后缓存仍为空，不应惰性创建 :memory: 实例
  assert.equal(openLedger({ projectDir: coldProjectDir, profileDir: null, create: false }), null);

  // 显式写入创建内存库后，create=false 应正常命中已有内存缓存
  upsertLedgerThreadTurn({
    projectDir: coldProjectDir,
    profileDir: null,
    payload: {
      turnId: 'turn_mem_hit',
      replyExcerpt: '内存缓存命中',
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    },
  });
  const cached = openLedger({ projectDir: coldProjectDir, profileDir: null, create: false });
  assert.equal(cached?.mode, 'memory');
  const hit = getLedgerThreadTurn({ projectDir: coldProjectDir, profileDir: null, turnId: 'turn_mem_hit' });
  assert.equal(hit?.replyExcerpt, '内存缓存命中');
});

test('[持久化] sqlite-ledger：state_rev 持久化到 ledger_meta 且关闭重开后严格单调不回退', async t => {
  const { projectDir, profileDir } = await setupDirs(t, 'miyoo-sqlite-staterev-');
  assert.equal(getPersistedStateRev({ projectDir, profileDir }), 0);

  assert.equal(persistStateRev({ projectDir, profileDir, rev: 12 }), 12);
  assert.equal(persistStateRev({ projectDir, profileDir, rev: 5 }), 12);

  closeLedger({ projectDir, profileDir });
  assert.equal(getPersistedStateRev({ projectDir, profileDir }), 12);

  const op = appendOpLog({
    projectDir,
    profileDir,
    actorKind: 'agent',
    actorId: 'a1',
    rev: 3,
    doc: 'canvas',
    opType: 'upsert_board',
    command: { ok: true },
  });
  assert.equal(op.rev, 13);

  closeLedger({ projectDir, profileDir });
  assert.equal(getPersistedStateRev({ projectDir, profileDir }), 13);
});

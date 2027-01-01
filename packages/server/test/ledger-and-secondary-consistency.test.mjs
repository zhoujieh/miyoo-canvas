// @ts-check
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { cleanupOrphanAssets, handleAssetCleanup } from '../src/domains/storage/assets.mjs';
import { saveChangesWithEtag } from '../src/domains/changes/changes-store.mjs';
import { readComponentLibraryState, writeComponentLibraryState, writeLocalMount } from '../src/domains/collab/component-library-store.mjs';
import { CHANGES_ARCHIVE_FILENAME, DEFAULT_MAX_RETAINED_TERMINAL_BATCHES } from '../src/domains/changes/changes-archive.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { readRequirementBoardState, writeMetricsSnapshots, writeRequirementBoard } from '../src/domains/collab/requirement-board-api.mjs';
import { createProjectStateEngine } from '../src/domains/storage/runtime-state-engine.mjs';
import { start } from '../src/server.mjs';
import {
  appendOpLog,
  closeLedger,
  getLedgerStatusDiagnostics,
  getMaxOpLogRev,
  getOpLogSince,
  LEDGER_DEGRADED_DIAG_CODE,
  LEDGER_USER_VERSION,
  listLedgerThreadTurns,
  openLedger,
  upsertLedgerThreadTurn,
} from '../src/domains/storage/sqlite-ledger.mjs';

test('[T2-P1-2] op_log 重启播种 rev 单调递增、SQL user_version 与 listLedgerThreadTurns SQL 分页', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-ledger-t2-')));
  const projectDir = path.join(root, 'proj');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  t.after(async () => {
    closeLedger({ projectDir, profileDir });
    await rm(root, { recursive: true, force: true });
  });

  // 1) 检查 PRAGMA user_version
  const ledger = openLedger({ projectDir, profileDir });
  const uv = /** @type {{ user_version?: number } | undefined} */ (ledger.db.prepare('PRAGMA user_version').get());
  assert.equal(uv?.user_version, LEDGER_USER_VERSION);

  // 2) 首次运行写入 3 条 op_log
  const op1 = appendOpLog({ projectDir, profileDir, rev: 1, command: { step: 1 } });
  const op2 = appendOpLog({ projectDir, profileDir, rev: 2, command: { step: 2 } });
  const op3 = appendOpLog({ projectDir, profileDir, rev: 5, command: { step: 3 } });
  assert.deepEqual([op1.rev, op2.rev, op3.rev], [1, 2, 5]);

  // 3) 模拟服务重启：关闭账本、用 getMaxOpLogRev 播种状态引擎、即使传入旧 rev=2 也强制单调
  closeLedger({ projectDir, profileDir });
  const seededRev = getMaxOpLogRev({ projectDir, profileDir });
  assert.equal(seededRev, 5);
  const engine = createProjectStateEngine({ descDir: path.join(projectDir, 'canvas'), initialRev: seededRev });
  t.after(() => engine.dispose());
  assert.equal(engine.getRev(), 5);
  const delta = engine.notifyMutation({ doc: 'canvas', etag: 'a'.repeat(64) });
  assert.equal(delta?.rev, 6);

  const op4 = appendOpLog({ projectDir, profileDir, rev: 2, command: { step: 4 } });
  assert.equal(op4.rev, 6, '传入较小 rev 时 appendOpLog 必须强制严格单调递增');
  const since2 = getOpLogSince({ projectDir, profileDir, sinceRev: 2 });
  assert.deepEqual(since2.map(item => item.rev), [5, 6]);

  // 4) listLedgerThreadTurns SQL 分页限量与精确过滤
  for (let i = 1; i <= 12; i += 1) {
    const ts = `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`;
    upsertLedgerThreadTurn({
      projectDir,
      profileDir,
      payload: {
        turnId: `turn-${i}`,
        sessionId: i % 2 === 0 ? 'sess-even' : 'sess-odd',
        agentId: i % 3 === 0 ? 'agent-a' : 'agent-b',
        itemIds: [`item-${i}`],
        anchorIds: i === 10 ? ['anc-target'] : [],
        createdAt: ts,
        updatedAt: ts,
        reply: `reply-${i}`,
      },
    });
  }
  const latest3 = listLedgerThreadTurns({ projectDir, profileDir, limit: 3 });
  assert.deepEqual(latest3.map(item => /** @type {{ turnId: string }} */ (item).turnId), ['turn-10', 'turn-11', 'turn-12']);
  const even2 = listLedgerThreadTurns({ projectDir, profileDir, normSessionId: 'sess-even', limit: 2 });
  assert.deepEqual(even2.map(item => /** @type {{ turnId: string }} */ (item).turnId), ['turn-10', 'turn-12']);
  const byAnchor = listLedgerThreadTurns({ projectDir, profileDir, anchorId: 'anc-target', limit: 5 });
  assert.deepEqual(byAnchor.map(item => /** @type {{ turnId: string }} */ (item).turnId), ['turn-10']);
});

test('[T2-P1-2] openLedger 遇只读权限退回 :memory: 时在 /api/status 诊断中透出告警', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-ledger-ro-')));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const readonlyProfileDir = path.join(root, 'ro-profile');
  await mkdir(descDir, { recursive: true });
  await mkdir(readonlyProfileDir, { recursive: true });
  t.after(async () => {
    await chmod(readonlyProfileDir, 0o700).catch(() => {});
    closeLedger({ projectDir, profileDir: readonlyProfileDir });
    await rm(root, { recursive: true, force: true });
  });

  const projectId = projectIdFor(projectDir);
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'RO Test',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');
  await writeFile(path.join(readonlyProfileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'RO Test',
  }, null, 2) + '\n');

  // 将 profile 目录设为只读，触发 openLedger 降级 :memory:
  await chmod(readonlyProfileDir, 0o500);
  const degraded = openLedger({ projectDir, profileDir: readonlyProfileDir });
  assert.equal(degraded.mode, 'memory');
  const diags = getLedgerStatusDiagnostics({ projectDir, profileDir: readonlyProfileDir });
  assert.equal(diags.length, 1);
  assert.equal(diags[0].code, LEDGER_DEGRADED_DIAG_CODE);

  const app = await start({ project: projectDir, profile: readonlyProfileDir, port: 0, lock: false });
  t.after(() => app.close());
  const res = await fetch(`${app.origin}/${app.slug}/api/status`);
  assert.equal(res.status, 200);
  const statusJson = await res.json();
  assert.ok(
    statusJson.diagnostics.some((/** @type {{ code?: string }} */ d) => d.code === LEDGER_DEGRADED_DIAG_CODE),
    '/api/status 应透出账本只读降级诊断',
  );
});

test('[T2-P1-2] 10 并发 writeMetricsSnapshots 零丢失 + 次级 JSON schemaVersion > 1 只读拒写守卫不吞新字段', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-secondary-t2-')));
  const descDir = path.join(root, 'canvas');
  const profileDir = path.join(root, 'profile');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1) 10 并发写指标快照，验证跨进程锁串行化零丢失
  const results = await Promise.all(Array.from({ length: 10 }, (_, idx) => writeMetricsSnapshots(descDir, {
    snapshot: {
      id: `snap-${idx}`,
      label: `快照 ${idx}`,
      phase: 'custom',
      capturedAt: '2026-01-01T00:00:00.000Z',
      kpis: [{ id: `kpi-${idx}`, label: `指标 ${idx}`, value: String(idx), status: 'on-track' }],
    },
  })));
  assert.ok(results.every(r => r.ok));
  const afterConcurrent = await readRequirementBoardState(descDir);
  assert.equal(afterConcurrent.metrics.snapshots.length, 10);

  // 2) requirement-board.json schemaVersion: 2 只读拒写且原字段完好
  const futureBoardRaw = JSON.stringify({
    schemaVersion: 2,
    updatedAt: '2026-06-01T00:00:00.000Z',
    title: 'V2 需求看板',
    overview: { summary: '摘要', background: '', goals: [], scopeItems: [] },
    tracking: [],
    references: [],
    v2FutureField: { keepMe: true },
  }, null, 2) + '\n';
  await writeFile(path.join(descDir, 'requirement-board.json'), futureBoardRaw);
  const readBoard = await readRequirementBoardState(descDir);
  assert.equal(readBoard.board?.schemaVersion, 2);
  const rejectedBoard = await writeRequirementBoard(descDir, { title: '试图覆盖' }, { merge: true });
  assert.equal(rejectedBoard.ok, false);
  assert.equal(/** @type {{ code?: string }} */ (rejectedBoard).code, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(await readFile(path.join(descDir, 'requirement-board.json'), 'utf8'), futureBoardRaw);

  // 3) metrics-snapshots.json schemaVersion: 2 只读拒写且原字段完好
  const futureMetricsRaw = JSON.stringify({
    schemaVersion: 2,
    updatedAt: '2026-06-01T00:00:00.000Z',
    snapshots: [],
    v2MetricsExtra: ['preserved'],
  }, null, 2) + '\n';
  await writeFile(path.join(descDir, 'metrics-snapshots.json'), futureMetricsRaw);
  const rejectedMetrics = await writeMetricsSnapshots(descDir, {
    snapshot: { id: 'new-snap', label: '新快照', phase: 'custom', kpis: [] },
  });
  assert.equal(rejectedMetrics.ok, false);
  assert.equal(/** @type {{ code?: string }} */ (rejectedMetrics).code, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(await readFile(path.join(descDir, 'metrics-snapshots.json'), 'utf8'), futureMetricsRaw);

  // 4) component-library.json & component-library.local.json schemaVersion: 2 只读拒写不吞字段
  const futureLibRaw = JSON.stringify({
    schemaVersion: 2,
    revision: 3,
    source: { name: 'V2 Library', updatedAt: '2026-06-01T00:00:00.000Z' },
    categories: [],
    components: [],
    v2ExtraTokens: { brand: '#ff00aa' },
  }, null, 2) + '\n';
  await writeFile(path.join(descDir, 'component-library.json'), futureLibRaw);
  const libRead = await readComponentLibraryState({ descDir, profileDir });
  assert.equal(libRead.library?.schemaVersion, 2);
  const rejectedLib = await writeComponentLibraryState({
    descDir,
    profileDir,
    library: { source: { name: '降级写入' }, components: [] },
  });
  assert.equal(rejectedLib.ok, false);
  assert.equal(/** @type {{ code?: string }} */ (rejectedLib).code, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(await readFile(path.join(descDir, 'component-library.json'), 'utf8'), futureLibRaw);

  const futureLocalMountRaw = JSON.stringify({ schemaVersion: 2, repoPath: null, futureMountOpt: true }, null, 2) + '\n';
  await writeFile(path.join(profileDir, 'component-library.local.json'), futureLocalMountRaw);
  const rejectedMount = await writeLocalMount(profileDir, { repoPath: null });
  assert.equal(rejectedMount.ok, false);
  assert.equal(/** @type {{ code?: string }} */ (rejectedMount).code, 'SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(await readFile(path.join(profileDir, 'component-library.local.json'), 'utf8'), futureLocalMountRaw);
});

test('[T2-P1-2] changes.json 超出 50 批已结单自动滚动归档至 changes.archive.json 且不丢数据', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-archive-t2-')));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectId = projectIdFor(projectDir);
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, title: 'Archive Demo' }, null, 2) + '\n');
  const changesFile = path.join(descDir, 'changes.json');

  const doneBatches = Array.from({ length: DEFAULT_MAX_RETAINED_TERMINAL_BATCHES + 5 }, (_, idx) => ({
    batchId: `batch-done-${String(idx + 1).padStart(3, '0')}`,
    projectId,
    agentId: 'agent-1',
    status: 'done',
    payloadHash: 'a'.repeat(64),
    itemIds: [],
    frozenItems: [],
    frozenAt: `2026-01-01T00:${String(idx).padStart(2, '0')}:00.000Z`,
  }));
  const activeBatch = {
    batchId: 'batch-active-001',
    projectId,
    agentId: 'agent-1',
    status: 'notified',
    payloadHash: 'b'.repeat(64),
    itemIds: [],
    frozenItems: [],
    frozenAt: '2026-01-02T00:00:00.000Z',
  };

  const saved = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag: null,
    mutator: doc => ({ ...doc, batches: [...doneBatches, activeBatch] }),
  });

  // 主文件保留最近 50 批终态 + 1 批活动批次
  assert.equal(saved.data.batches.length, DEFAULT_MAX_RETAINED_TERMINAL_BATCHES + 1);
  assert.ok(saved.data.batches.some((/** @type {{ batchId: string }} */ b) => b.batchId === 'batch-active-001'));
  assert.equal(saved.data.batches[0].batchId, 'batch-done-006');

  // 归档文件包含溢出的最早 5 批，零丢失
  const archive = JSON.parse(await readFile(path.join(descDir, CHANGES_ARCHIVE_FILENAME), 'utf8'));
  assert.deepEqual(
    archive.batches.map((/** @type {{ batchId: string }} */ b) => b.batchId),
    ['batch-done-001', 'batch-done-002', 'batch-done-003', 'batch-done-004', 'batch-done-005'],
  );
});

test('[T2-P1-2] cleanupOrphanAssets 统一清扫孤儿 frames/*.html 与 assets/figma/* 并保护存活引用', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-orphan-gc-')));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const framesDir = path.join(descDir, 'frames');
  const figmaAssetsDir = path.join(descDir, 'assets', 'figma');
  await mkdir(framesDir, { recursive: true });
  await mkdir(figmaAssetsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oldDate = new Date(Date.now() - 60_000);
  const liveFrame = path.join(framesDir, 'frame-live.html');
  const orphanFrame = path.join(framesDir, 'frame-orphan.html');
  const usedFigmaImg = path.join(figmaAssetsDir, 'used-icon.png');
  const orphanFigmaImg = path.join(figmaAssetsDir, 'orphan-icon.png');

  await writeFile(liveFrame, '<html><body><img src="../assets/figma/used-icon.png"/></body></html>');
  await writeFile(orphanFrame, '<html><body><img src="../assets/figma/orphan-icon.png"/></body></html>');
  await writeFile(usedFigmaImg, Buffer.from([1, 2, 3]));
  await writeFile(orphanFigmaImg, Buffer.from([4, 5, 6]));
  for (const f of [liveFrame, orphanFrame, usedFigmaImg, orphanFigmaImg]) {
    await utimes(f, oldDate, oldDate);
  }

  const res = await cleanupOrphanAssets({
    projectDir,
    descDir,
    scenes: [{ id: 'board-1', title: 'Live', source: { kind: 'frame', frameId: 'frame-live', path: 'frames/frame-live.html' } }],
    elements: [],
    minAgeMs: 5000,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.removed.sort(), ['assets/figma/orphan-icon.png', 'frames/frame-orphan.html']);

  // 存活 frame 和被存活 frame 引用的 figma 切图均完好保留
  assert.ok((await readFile(liveFrame, 'utf8')).includes('used-icon.png'));
  assert.deepEqual(await readFile(usedFigmaImg), Buffer.from([1, 2, 3]));
});

test('[P2-2] listLedgerThreadTurns 使用 json_each 精确匹配含双引号与通配符的 itemId', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-ledger-quote-')));
  const projectDir = path.join(root, 'proj');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  t.after(async () => {
    closeLedger({ projectDir, profileDir });
    await rm(root, { recursive: true, force: true });
  });

  const quotedId = 'style:home::[data-id="hero_100%"]::color';
  const decoyId = 'style:home::[data-id="hero_1000"]::color';
  upsertLedgerThreadTurn({
    projectDir,
    profileDir,
    payload: { turnId: 'turn-quoted', itemIds: [quotedId], anchorIds: [], createdAt: '2026-01-01T00:00:01.000Z', updatedAt: '2026-01-01T00:00:01.000Z', reply: 'ok' },
  });
  upsertLedgerThreadTurn({
    projectDir,
    profileDir,
    payload: { turnId: 'turn-decoy', itemIds: [decoyId], anchorIds: [], createdAt: '2026-01-01T00:00:02.000Z', updatedAt: '2026-01-01T00:00:02.000Z', reply: 'decoy' },
  });

  const hits = listLedgerThreadTurns({ projectDir, profileDir, itemId: quotedId, limit: 10 });
  assert.deepEqual(hits.map(h => /** @type {{ turnId: string }} */ (h).turnId), ['turn-quoted']);
});

test('[P1-2] 超 50 批已结单归档时保护仍关联待人工验收条目的批次不被提前移出', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-archive-verify-')));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectId = projectIdFor(projectDir);
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, title: 'Pending Verify Archive' }, null, 2) + '\n');
  const changesFile = path.join(descDir, 'changes.json');

  // 最早的第 1 批（batch-pending-verify）虽然 status='done' 且 item.activeBatchId=null，但关联条目仍待人工验收（status='done', 未 verified）
  const pendingItem = {
    id: 'comment:c-awaiting-verify',
    kind: 'comment',
    projectId,
    sceneId: 'home',
    status: 'done',
    activeBatchId: null,
    revision: 1,
    deliveredRevision: 1,
  };
  const pendingVerifyBatch = {
    batchId: 'batch-pending-verify',
    projectId,
    agentId: 'bot:orca:wego',
    status: 'done',
    payloadHash: 'c'.repeat(64),
    itemIds: [pendingItem.id],
    frozenItems: [{ id: pendingItem.id, kind: 'comment', sceneId: 'home', revision: 1 }],
    frozenAt: '2026-01-01T00:00:00.000Z',
  };
  const extraDoneBatches = Array.from({ length: DEFAULT_MAX_RETAINED_TERMINAL_BATCHES + 3 }, (_, idx) => ({
    batchId: `batch-old-${String(idx + 1).padStart(3, '0')}`,
    projectId,
    agentId: 'agent-1',
    status: 'done',
    payloadHash: 'd'.repeat(64),
    itemIds: [],
    frozenItems: [],
    frozenAt: `2026-01-01T01:${String(idx).padStart(2, '0')}:00.000Z`,
  }));

  const saved = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag: null,
    mutator: doc => ({ ...doc, items: [pendingItem], batches: [pendingVerifyBatch, ...extraDoneBatches] }),
  });

  // 待验收批次绝不被归档，必须保留在主文件 changes.json 中
  assert.ok(saved.data.batches.some((/** @type {{ batchId: string }} */ b) => b.batchId === 'batch-pending-verify'));
  const archive = JSON.parse(await readFile(path.join(descDir, CHANGES_ARCHIVE_FILENAME), 'utf8'));
  assert.equal(archive.batches.some((/** @type {{ batchId: string }} */ b) => b.batchId === 'batch-pending-verify'), false);
  assert.equal(archive.batches.length, 3);
});

test('[P1-1] handleAssetCleanup 保护 overrides(view.scenes) 引用并在在途 Figma 导入时跳过 frames/figma 清扫', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-cleanup-guard-')));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const framesDir = path.join(descDir, 'frames');
  const figmaDir = path.join(descDir, 'assets', 'figma');
  await mkdir(framesDir, { recursive: true });
  await mkdir(figmaDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oldDate = new Date(Date.now() - 60_000);
  const overrideFrame = path.join(framesDir, 'frame-override.html');
  const inflightFrame = path.join(framesDir, 'frame-inflight.html');
  const inflightFigma = path.join(figmaDir, 'inflight.png');
  for (const f of [overrideFrame, inflightFrame, inflightFigma]) {
    await writeFile(f, 'content');
    await utimes(f, oldDate, oldDate);
  }

  const fakeOrigin = 'http://miyoo.localhost:49999';
  const fakeReq = /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ ({
    method: 'POST',
    headers: { origin: fakeOrigin, 'x-miyoo-control-token': 'ok' },
  }));
  // 1) 在途 Figma 导入任务运行中：跳过 frames 与 figma 孤儿清扫
  const skipped = await handleAssetCleanup(fakeReq, {
    projectDir,
    descDir,
    origin: fakeOrigin,
    verifyControlToken: tok => tok === 'ok',
    hasActiveFigmaImport: () => true,
    readJson: async () => ({}),
    load: async () => ({ canvas: { scenes: [], elements: [] }, view: { scenes: [{ id: 'b-ov', source: { kind: 'frame', frameId: 'frame-override', path: 'frames/frame-override.html' } }], elements: [] } }),
  });
  assert.equal(skipped.status, 200);
  assert.deepEqual(skipped.body.removed, []);

  // 2) 导入结束后：仅清扫真正孤儿（inflight），保留 overrides(view.scenes) 引用的 frame-override.html
  const swept = await handleAssetCleanup(fakeReq, {
    projectDir,
    descDir,
    origin: fakeOrigin,
    verifyControlToken: tok => tok === 'ok',
    hasActiveFigmaImport: () => false,
    readJson: async () => ({}),
    load: async () => ({ canvas: { scenes: [], elements: [] }, view: { scenes: [{ id: 'b-ov', source: { kind: 'frame', frameId: 'frame-override', path: 'frames/frame-override.html' } }], elements: [] } }),
  });
  assert.equal(swept.status, 200);
  assert.deepEqual(swept.body.removed.sort(), ['assets/figma/inflight.png', 'frames/frame-inflight.html']);
  assert.equal(await readFile(overrideFrame, 'utf8'), 'content');
});

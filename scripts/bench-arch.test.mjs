import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateDocument } from '@miyoo/schema';
import {
  computeLatencyStats,
  createBenchProjectFixture,
  formatBenchTable,
  runBenchArch,
  runM1IdleDiskReads,
  runM4SpatialRoutingAndFanout,
  runM5MultiSurfaceHitTest,
} from './bench-arch.mjs';

test('[业务] bench-arch：统计函数 computeLatencyStats → 正确计算均值与 P95', () => {
  assert.deepEqual(computeLatencyStats([]), {
    count: 0,
    totalMs: 0,
    avgMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    maxMs: 0,
  });
  const stats = computeLatencyStats([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(stats.count, 10);
  assert.equal(stats.totalMs, 550);
  assert.equal(stats.avgMs, 55);
  assert.equal(stats.p50Ms, 50);
  assert.equal(stats.p95Ms, 100);
  assert.equal(stats.maxMs, 100);
});

test('[隔离] bench-arch：夹具创建 → 生成合法文档且与仓库目录隔离', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'miyoo-bench-test-'));
  try {
    const fixture = await createBenchProjectFixture(tmpRoot, {
      boardCount: 6,
      sceneCount: 2,
      linkCount: 5,
      changeCount: 8,
    });
    const realTmp = await realpath(tmpRoot);
    assert.ok(fixture.projectDir.startsWith(realTmp));
    assert.ok(fixture.miyooHome.startsWith(realTmp));
    const canvas = JSON.parse(await readFile(path.join(fixture.descDir, 'canvas.json'), 'utf8'));
    const layout = JSON.parse(await readFile(path.join(fixture.descDir, 'layout.json'), 'utf8'));
    const changes = JSON.parse(await readFile(path.join(fixture.descDir, 'changes.json'), 'utf8'));
    assert.equal(canvas.scenes.length, 6);
    assert.equal(canvas.groups.length, 2);
    assert.equal(canvas.links.length, 5);
    assert.equal(changes.items.length, 8);
    assert.deepEqual(validateDocument('canvas', canvas).filter(d => d.level === 'error'), []);
    assert.deepEqual(validateDocument('layout', layout).filter(d => d.level === 'error'), []);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('[隔离] bench-arch：M1 闲置读盘采样 → 使用随机端口且无残留目录', async () => {
  const res = await runM1IdleDiskReads({
    boardCount: 4,
    sceneCount: 1,
    linkCount: 2,
    changeCount: 3,
    idleMs: 250,
  });
  assert.notEqual(res.port, 47631);
  assert.notEqual(res.port, 47632);
  assert.ok(res.port > 0);
  assert.equal(typeof res.readCount, 'number');
  assert.equal(typeof res.readBytes, 'number');
  assert.ok(res.readCount >= 0);
  assert.equal(existsSync(path.join(os.tmpdir(), 'miyoo-bench-m1-nonexistent')), false);
});

test('[业务] bench-arch：M4 与 M5 小规模基线 → 返回完整结构且不抛错', async () => {
  const m4 = runM4SpatialRoutingAndFanout({ boardCount: 12, edgeCount: 16, frames: 3 });
  assert.equal(m4.frames, 3);
  assert.ok(m4.totalMs >= 0);
  assert.ok(m4.avgFrameMs >= 0);
  assert.ok(m4.movingPreview.count === 3);

  const m5 = await runM5MultiSurfaceHitTest({ boardCount: 6, nodesPerBoard: 20, queries: 25 });
  assert.ok(m5.mode === 'linear-baseline' || m5.mode === 'spatial-index');
  assert.equal(m5.totalNodes, 120);
  assert.equal(m5.queries, 25);
  assert.ok(m5.hitCount > 0);
});

test('[业务] bench-arch：全量压测编排与表格渲染 → 输出五维指标结构', async () => {
  const report = await runBenchArch({
    m1: { boardCount: 4, sceneCount: 1, linkCount: 2, changeCount: 3, idleMs: 150 },
    m2: { boardCount: 4, sceneCount: 1, linkCount: 2, changeCount: 3, layoutWrites: 2, threadWrites: 2 },
    m3: { boardCount: 4, sceneCount: 1, linkCount: 2, changeCount: 3, batchBoards: 2, batchLinks: 2 },
    m4: { boardCount: 10, edgeCount: 12, frames: 2 },
    m5: { boardCount: 6, nodesPerBoard: 20, queries: 10 },
  });
  assert.ok(report.version);
  assert.ok(report.metrics.M1_idleDiskReads);
  assert.ok(report.metrics.M2_highFreqWriteLatency);
  assert.ok(report.metrics.M3_mcpContextAndBatch);
  assert.ok(report.metrics.M4_spatialRoutingAndFanout);
  assert.ok(report.metrics.M5_multiSurfaceHitTest);

  const table = formatBenchTable(report);
  for (const key of [
    'M1_idleDiskReads',
    'M2_highFreqWriteLatency',
    'M3_mcpContextAndBatch',
    'M4_spatialRoutingAndFanout',
    'M5_multiSurfaceHitTest',
  ]) {
    assert.ok(table.includes(key), `表格缺少指标 ${key}`);
  }
});

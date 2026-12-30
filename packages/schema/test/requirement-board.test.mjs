import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createEmptyMetricsDoc,
  mergeRequirementBoard,
  normalizeMetricsSnapshotsDoc,
  normalizeRequirementBoard,
  sanitizeHttpUrl,
  upsertMetricsSnapshotInDoc,
  validateMetricsSnapshotsDoc,
  validateRequirementBoard,
} from '../src/requirement-board.mjs';

test('requirement-board: sanitizeHttpUrl 仅允许无凭据的 http/https 链接', () => {
  assert.equal(sanitizeHttpUrl('https://example.com/prd?id=1'), 'https://example.com/prd?id=1');
  assert.equal(sanitizeHttpUrl('http://localhost:3000/docs'), 'http://localhost:3000/docs');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeHttpUrl('data:text/html,<script>'), null);
  assert.equal(sanitizeHttpUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeHttpUrl('https://user:pass@example.com/secret'), null);
  assert.equal(sanitizeHttpUrl('https://example.com/\nline'), null);
  assert.equal(sanitizeHttpUrl(''), null);
});

test('requirement-board: validateRequirementBoard 校验必填字段与非法链接', () => {
  const missingTitle = validateRequirementBoard({ overview: { summary: '无标题' } });
  assert.equal(missingTitle.ok, false);

  const badUrl = validateRequirementBoard({
    title: '测试需求',
    references: [{ id: 'r1', title: '危险链接', url: 'javascript:alert(1)' }],
  });
  assert.equal(badUrl.ok, false);
  assert.ok(badUrl.errors.some(msg => msg.includes('http/https')));

  const valid = validateRequirementBoard({
    title: '  支付链路重构  ',
    iteration: 'v1.2',
    stage: 'review',
    overview: {
      summary: '缩短结算步骤并提高成功率',
      background: '旧流程跳转多',
      goals: ['步骤从 4 步降到 2 步', ''],
      scopeItems: [
        { id: 's1', title: '结算页改造', status: 'in-progress', linkedSceneId: 'checkout', linkedBoardId: 'checkout-main', detail: '含异常处理' },
        { id: 's1', title: '重复 ID 项', status: 'planned' },
      ],
      notes: '仅覆盖 H5 与 App 主流程',
    },
    tracking: [
      { id: 't1', event: 'checkout_submit', description: '提交订单按钮点击', status: 'ready', detail: '附带 channel' },
    ],
    references: [
      { id: 'r1', title: 'PRD 文档', url: 'https://example.com/prd', kind: 'prd' },
    ],
  }, { now: () => '2026-12-27T00:00:00.000Z' });

  assert.equal(valid.ok, true);
  assert.equal(valid.data.title, '支付链路重构');
  assert.equal(valid.data.schemaVersion, 1);
  assert.equal(valid.data.updatedAt, '2026-12-27T00:00:00.000Z');
  assert.equal(valid.data.overview.goals.length, 1);
  assert.deepEqual(valid.data.overview.scopeItems.map(item => item.id), ['s1', 's1-2']);
});

test('requirement-board: 非严格读取与 mergeRequirementBoard 容错并保留未传章节', () => {
  const dirty = normalizeRequirementBoard({
    title: '容错看板',
    references: [
      { id: 'ok', title: '合法', url: 'https://example.com/doc' },
      { id: 'bad', title: '非法', url: 'javascript:void(0)' },
    ],
  });
  assert.equal(dirty.references.length, 1);
  assert.equal(dirty.references[0].id, 'ok');

  const merged = mergeRequirementBoard(
    {
      title: '原看板',
      stage: 'draft',
      overview: { summary: '旧摘要', background: '背景', goals: ['G1'], scopeItems: [{ id: 'a', title: 'A' }] },
      tracking: [{ id: 't1', event: 'ev', description: 'desc' }],
      references: [{ id: 'r1', title: 'PRD', url: 'https://example.com/prd' }],
    },
    {
      stage: 'dev',
      overview: { summary: '新摘要' },
    },
    { now: () => '2026-12-27T12:00:00.000Z' },
  );
  assert.equal(merged.title, '原看板');
  assert.equal(merged.stage, 'dev');
  assert.equal(merged.overview.summary, '新摘要');
  assert.equal(merged.overview.background, '背景');
  assert.deepEqual(merged.overview.goals, ['G1']);
  assert.equal(merged.tracking.length, 1);
  assert.equal(merged.references.length, 1);
});

test('requirement-board: 指标快照规整、原型污染键过滤与幂等更新期次', () => {
  assert.deepEqual(createEmptyMetricsDoc(), { schemaVersion: 1, updatedAt: null, snapshots: [] });

  const invalid = validateMetricsSnapshotsDoc({
    snapshots: [{ id: '', label: '缺失 ID', phase: 'invalid' }],
  });
  assert.equal(invalid.ok, false);

  const first = upsertMetricsSnapshotInDoc(null, {
    id: 'baseline-1',
    label: '上线前基线',
    phase: 'baseline',
    kpis: [{ id: 'k1', label: '转化率', unit: '%', baselineValue: 12.4, targetValue: 15, currentValue: Number.NaN, status: 'baseline' }],
    charts: [{
      id: 'c1',
      title: '趋势图',
      kind: 'trend-line',
      launchMarker: 'D0',
      categories: ['D-2', 'D-1', 'D0', 'D+1'],
      series: [{ name: '转化率', tone: 'current', values: [12, 12.5, Number.POSITIVE_INFINITY, 14] }],
      detailRows: [Object.assign(Object.create(null), { 日期: 'D0', 数值: 14, __proto__: { polluted: true } })],
    }],
  }, { now: () => '2026-12-27T01:00:00.000Z' });
  assert.equal(first.ok, true);
  assert.equal(first.data.snapshots.length, 1);
  assert.equal(first.data.snapshots[0].kpis[0].currentValue, undefined);
  assert.equal(first.data.snapshots[0].charts[0].series[0].values[2], 0);
  assert.equal(Object.hasOwn(first.data.snapshots[0].charts[0].detailRows[0], '__proto__'), false);

  const second = upsertMetricsSnapshotInDoc(first.data, {
    id: 'post-7d',
    label: '上线第 7 天',
    phase: 'post-launch',
    kpis: [{ id: 'k1', label: '转化率', unit: '%', currentValue: 15.2, status: 'achieved' }],
    charts: [],
  }, { now: () => '2026-12-27T02:00:00.000Z' });
  assert.equal(second.ok, true);
  assert.deepEqual(second.data.snapshots.map(s => s.id), ['baseline-1', 'post-7d']);

  const updated = upsertMetricsSnapshotInDoc(second.data, {
    id: 'baseline-1',
    label: '上线前基线（修正）',
    phase: 'baseline',
    kpis: [],
    charts: [],
  }, { now: () => '2026-12-27T03:00:00.000Z' });
  assert.equal(updated.ok, true);
  assert.equal(updated.data.snapshots.length, 2);
  assert.equal(updated.data.snapshots[0].label, '上线前基线（修正）');

  assert.deepEqual(normalizeMetricsSnapshotsDoc(null), { schemaVersion: 1, updatedAt: null, snapshots: [] });
});

test('requirement-board: overview.markdown 自由正文、上限截断、合并保留与 KPI priority 规整', () => {
  const md = '# 需求说明\n\n## 背景与目标\n- 缩短下单路径\n\n```js\nconsole.log(1);\n```';
  const valid = validateRequirementBoard({
    title: 'Markdown 看板',
    overview: {
      markdown: md,
      scopeItems: [{ id: 's1', title: '结算页', linkedSceneId: 'checkout', linkedBoardId: 'main' }],
    },
  }, { now: () => '2026-12-28T00:00:00.000Z' });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.overview.markdown, md);
  assert.equal(valid.data.overview.scopeItems[0].linkedBoardId, 'main');

  const merged = mergeRequirementBoard(valid.data, { stage: 'dev', overview: { summary: '补充摘要' } });
  assert.equal(merged.overview.markdown, md);
  assert.equal(merged.overview.summary, '补充摘要');

  const overLimit = normalizeRequirementBoard({
    title: '超长正文',
    overview: { markdown: 'x'.repeat(65000) },
  });
  assert.equal(overLimit.overview.markdown.length, 64000);

  const snap = upsertMetricsSnapshotInDoc(null, {
    id: 'prio-snap',
    label: '优先级快照',
    phase: 'post-launch',
    kpis: [
      { id: 'k-low', label: '次要', currentValue: 10, priority: 3 },
      { id: 'k-high', label: '核心', currentValue: 20, priority: 1 },
      { id: 'k-none', label: '默认', currentValue: 30, priority: 'invalid' },
    ],
    charts: [],
  }, { now: () => '2026-12-28T01:00:00.000Z' });
  assert.equal(snap.ok, true);
  assert.equal(snap.data.snapshots[0].kpis[0].priority, 3);
  assert.equal(snap.data.snapshots[0].kpis[1].priority, 1);
  assert.equal(snap.data.snapshots[0].kpis[2].priority, undefined);
});

test('[鉴权] requirement-board：mergeRequirementBoard 递归剥离 __proto__/constructor/prototype 危险键', () => {
  const pollutedExisting = JSON.parse(
    '{"title":"旧需求","__proto__":{"pollutedBase":true},"overview":{"summary":"旧摘要","constructor":{"bad":1}}}',
  );
  const pollutedPatch = JSON.parse(
    '{"stage":"dev","__proto__":{"pollutedPatch":true},"constructor":{"x":1},"prototype":{"y":2},"overview":{"summary":"新摘要","__proto__":{"pollutedOv":true},"scopeItems":[{"id":"s1","title":"范围1","__proto__":{"pollutedItem":true}}]}}',
  );
  const merged = mergeRequirementBoard(pollutedExisting, pollutedPatch, {
    now: () => '2026-12-30T00:00:00.000Z',
  });

  assert.equal(({}).pollutedBase, undefined);
  assert.equal(({}).pollutedPatch, undefined);
  assert.equal(({}).pollutedOv, undefined);
  assert.equal(({}).pollutedItem, undefined);
  assert.equal(Object.hasOwn(merged, '__proto__'), false);
  assert.equal(Object.hasOwn(merged, 'constructor'), false);
  assert.equal(Object.hasOwn(merged, 'prototype'), false);
  assert.equal(Object.hasOwn(merged.overview, '__proto__'), false);
  assert.equal(Object.hasOwn(merged.overview, 'constructor'), false);
  assert.equal(Object.hasOwn(merged.overview.scopeItems[0], '__proto__'), false);
  assert.equal(merged.title, '旧需求');
  assert.equal(merged.overview.summary, '新摘要');
});

test('[业务] requirement-board：upsertMetricsSnapshotInDoc 第 41 期淘汰最早普通快照并保留 baseline/target 锚点', () => {
  let doc = null;
  let res = upsertMetricsSnapshotInDoc(doc, {
    id: 'base-0',
    label: '立项基线',
    phase: 'baseline',
    kpis: [{ id: 'k1', label: '转化率', baselineValue: 10 }],
  });
  assert.equal(res.ok, true);
  doc = res.data;

  res = upsertMetricsSnapshotInDoc(doc, {
    id: 'target-0',
    label: '上线目标',
    phase: 'target',
    kpis: [{ id: 'k1', label: '转化率', targetValue: 15 }],
  });
  assert.equal(res.ok, true);
  doc = res.data;

  // 追加 38 条普通期次凑满 40 条上限，随后写入第 41 期与第 42 期
  for (let i = 1; i <= 40; i += 1) {
    res = upsertMetricsSnapshotInDoc(doc, {
      id: `post-${i}`,
      label: `上线第 ${i} 期`,
      phase: i % 2 === 0 ? 'custom' : 'post-launch',
      kpis: [{ id: 'k1', label: '转化率', currentValue: 10 + i * 0.1 }],
    });
    assert.equal(res.ok, true);
    doc = res.data;
  }

  assert.equal(doc.snapshots.length, 40);
  const ids = doc.snapshots.map(item => item.id);
  assert.equal(ids[0], 'base-0');
  assert.equal(ids[1], 'target-0');
  assert.equal(ids.includes('post-1'), false);
  assert.equal(ids.includes('post-2'), false);
  assert.equal(ids[2], 'post-3');
  assert.equal(ids.at(-1), 'post-40');
});

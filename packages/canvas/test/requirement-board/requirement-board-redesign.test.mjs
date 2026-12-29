import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  buildBoardSavePayload,
  draftFromBoard,
  sortKpisByPriority,
} from '../../src/requirement-board/requirement-board-model.mjs';

test('requirement-board #272: sortKpisByPriority 稳定升序且 draft/payload 保留与清理 overview.markdown', () => {
  const sorted = sortKpisByPriority([
    { id: 'unranked-a', label: '未设 A' },
    { id: 'p3', label: 'P3', priority: 3 },
    { id: 'p1-a', label: 'P1-A', priority: 1 },
    { id: 'unranked-b', label: '未设 B' },
    { id: 'p1-b', label: 'P1-B', priority: 1 },
  ]);
  assert.deepEqual(sorted.map(item => item.id), ['p1-a', 'p1-b', 'p3', 'unranked-a', 'unranked-b']);

  const withMd = {
    title: 'MD 看板',
    overview: { markdown: '## 背景与目标\n- 说明', scopeItems: [] },
  };
  const draft = draftFromBoard(withMd);
  assert.equal(draft.markdown, '## 背景与目标\n- 说明');
  assert.equal(buildBoardSavePayload(draft, withMd).overview.markdown, '## 背景与目标\n- 说明');
  assert.equal('markdown' in buildBoardSavePayload({ ...draft, markdown: '   ' }, withMd).overview, false);
});

test('requirement-board #272: overview.markdown 优先渲染并保留可选关联画板定位', async () => {
  const { RequirementBoardOverview } = await loadBundledModule('src/requirement-board/requirement-board-overview.jsx');
  const mdHtml = renderToStaticMarkup(React.createElement(RequirementBoardOverview, {
    board: {
      title: 'Markdown 看板',
      overview: {
        markdown: '## 背景与目标\n\n- **核心目标**：提升 `tabular-nums` 可读性\n\n> 低噪引用块',
        summary: '旧摘要不应抢占主位',
        scopeItems: [
          { id: 'linked-1', title: '首页画板', status: 'in-progress', linkedSceneId: 'home', linkedBoardId: 'b1' },
          { id: 'plain-1', title: '无联动范围', status: 'planned' },
        ],
      },
    },
    onLocateBoard: () => {},
  }));
  assert.ok(mdHtml.includes('data-testid="req-board-markdown"'));
  assert.ok(mdHtml.includes('req-board-md-heading'));
  assert.ok(mdHtml.includes('data-level="2"'));
  assert.ok(mdHtml.includes('req-board-md-quote'));
  assert.ok(mdHtml.includes('req-board-md-inline-code'));
  assert.ok(mdHtml.includes('req-board-linked-grid'));
  assert.ok(mdHtml.includes('背景与目标'));
  assert.ok(mdHtml.includes('tabular-nums'));
  assert.equal(mdHtml.includes('旧摘要不应抢占主位'), false);
  assert.ok(mdHtml.includes('req-locate-board-linked-1'));
  assert.equal(mdHtml.includes('plain-1'), false);
});

test('requirement-board #272: 数据看板按 priority 升序渲染极简 KPI 卡片且无杂乱小文字', async () => {
  const { RequirementBoardMetrics } = await loadBundledModule('src/requirement-board/requirement-board-metrics.jsx');
  const metricsHtml = renderToStaticMarkup(React.createElement(RequirementBoardMetrics, {
    metrics: {
      snapshots: [{
        id: 'snap-1',
        label: 'D7',
        phase: 'post-launch',
        windowLabel: '近 7 天',
        sourceSummary: '数据仓库',
        capturedAt: '2026-12-28T09:00:00.000Z',
        kpis: [
          { id: 'kpi-b', label: '次要指标', currentValue: 42, priority: 2, baselineValue: 30, targetValue: 50, status: 'on-track', detail: '隐藏口径' },
          { id: 'kpi-a', label: '核心指标', currentValue: 98.5, unit: '%', priority: 1, deltaLabel: '+4.2%', status: 'achieved' },
        ],
        charts: [
          {
            id: 'c-1',
            title: '核心趋势',
            subtitle: '冗余副标题不应出现',
            kind: 'trend-line',
            categories: ['D1', 'D2'],
            series: [{ name: '转化', tone: 'current', values: [10, 20] }],
          },
        ],
      }],
    },
  }));
  assert.ok(metricsHtml.indexOf('req-kpi-kpi-a') < metricsHtml.indexOf('req-kpi-kpi-b'), 'KPI 应按 priority 升序渲染');
  assert.ok(metricsHtml.includes('data-kpi-bucket="2"'));
  assert.ok(metricsHtml.includes('data-chart-count="1"'));
  assert.equal(metricsHtml.includes('数据仓库'), false);
  assert.equal(metricsHtml.includes('近 7 天'), false);
  assert.equal(metricsHtml.includes('隐藏口径'), false);
  assert.equal(metricsHtml.includes('基线'), false);
  assert.equal(metricsHtml.includes('目标'), false);
  assert.equal(metricsHtml.includes('req-board-status-inline'), false);
  assert.equal(metricsHtml.includes('冗余副标题不应出现'), false);
  assert.equal(metricsHtml.includes('ui-chart-subtitle'), false);
  assert.equal(metricsHtml.includes('<h3 class="req-board-section-title">核心指标</h3>'), false);
  assert.equal(metricsHtml.includes('<h3 class="req-board-section-title">图表</h3>'), false);
});

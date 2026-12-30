import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { sortKpisByPriority } from '../../src/requirement-board/requirement-board-model.mjs';

test('requirement-board #272: sortKpisByPriority 稳定升序排列', () => {
  const sorted = sortKpisByPriority([
    { id: 'unranked-a', label: '未设 A' },
    { id: 'p3', label: 'P3', priority: 3 },
    { id: 'p1-a', label: 'P1-A', priority: 1 },
    { id: 'unranked-b', label: '未设 B' },
    { id: 'p1-b', label: 'P1-B', priority: 1 },
  ]);
  assert.deepEqual(sorted.map(item => item.id), ['p1-a', 'p1-b', 'p3', 'unranked-a', 'unranked-b']);
});

test('requirement-board #348: 多卡置顶 → 章节卡片 → 紧凑关联画板顺序渲染且支持序号与章节拆分', async () => {
  const { RequirementBoardOverview, splitMarkdownIntoSections } = await loadBundledModule('src/requirement-board/requirement-board-overview.jsx');

  const sections = splitMarkdownIntoSections(
    '引言段\n\n## 核心改动\n\n- 第一项\n\n```md\n## 代码块内标题不应拆分\n```\n\n## 边界与不做\n\n- 第二项',
  );
  assert.deepEqual(
    sections.map(s => s.title),
    [null, '核心改动', '边界与不做'],
  );
  assert.ok(sections[1].body.includes('## 代码块内标题不应拆分'));

  const noHeading = splitMarkdownIntoSections('无标题正文内容');
  assert.deepEqual(noHeading, [{ title: null, body: '无标题正文内容' }]);

  const mdHtml = renderToStaticMarkup(React.createElement(RequirementBoardOverview, {
    board: {
      title: 'Markdown 看板',
      overview: {
        background: '- 现状链路长\n* 核心指标缺失',
        goals: ['压缩首屏信息密度', '统一概览阅读秩序'],
        markdown: '## 核心改动\n\n- **核心目标**：提升 `tabular-nums` 可读性\n\n> 低噪引用块\n\n## 边界与不做\n\n- 暂不改动后端接口',
        summary: '旧摘要不应抢占主位',
        scopeItems: [
          { id: 'linked-1', title: '首页画板', summary: '单行说明', status: 'in-progress', linkedSceneId: 'home', linkedBoardId: 'b1' },
          { id: 'plain-1', title: '无联动范围', status: 'planned' },
        ],
      },
    },
    onLocateBoard: () => {},
  }));
  const briefIdx = mdHtml.indexOf('data-testid="req-board-brief"');
  const mdIdx = mdHtml.indexOf('data-testid="req-board-markdown"');
  const linkedIdx = mdHtml.indexOf('req-board-linked-section');
  assert.ok(briefIdx >= 0 && mdIdx > briefIdx && linkedIdx > mdIdx, '应按 多卡置顶 → 章节卡片 → 紧凑关联画板 顺序渲染');
  assert.ok(mdHtml.includes('data-brief-count="2"'));
  assert.ok(mdHtml.includes('data-testid="req-board-background-card"'));
  assert.ok(mdHtml.includes('data-testid="req-board-goals-card"'));
  assert.ok(mdHtml.includes('<ul class="req-board-brief-list">'));
  assert.equal(mdHtml.includes('req-board-item-index'), false, '不再渲染冗余序号');
  assert.ok(mdHtml.includes('req-board-brief-text'));
  assert.ok(mdHtml.includes('现状链路长'));
  assert.equal(mdHtml.includes('- 现状链路长'), false);
  assert.equal(mdHtml.includes('* 核心指标缺失'), false);
  assert.ok(mdHtml.includes('压缩首屏信息密度'));
  assert.ok(mdHtml.includes('统一概览阅读秩序'));
  assert.equal(mdHtml.includes('req-board-goal-index'), false);
  assert.equal((mdHtml.match(/data-testid="req-board-md-card"/g) ?? []).length, 2, '两个 ## 章节应拆分为两张独立卡片');
  assert.ok(mdHtml.includes('class="req-board-section-title">背景</h3>'));
  assert.ok(mdHtml.includes('class="req-board-section-title">目标</h3>'));
  assert.ok(mdHtml.includes('class="req-board-section-title">核心改动</h3>'));
  assert.ok(mdHtml.includes('class="req-board-section-title">边界与不做</h3>'));
  assert.equal(mdHtml.includes('req-board-brief-title'), false, '标题应统一为卡片外 .req-board-section-title');
  assert.ok(mdHtml.includes('req-board-brief-group'));
  assert.ok(mdHtml.includes('req-board-section-card'));
  assert.ok(mdHtml.includes('req-board-md-quote'));
  assert.ok(mdHtml.includes('req-board-md-inline-code'));
  assert.ok(mdHtml.includes('req-board-linked-card'));
  assert.equal(mdHtml.includes('req-board-linked-grid'), false);
  assert.ok(mdHtml.includes('req-board-linked-item'));
  assert.ok(mdHtml.includes('tabular-nums'));
  assert.equal(mdHtml.includes('旧摘要不应抢占主位'), false);
  assert.ok(mdHtml.includes('req-scope-item-linked-1'));
  assert.ok(mdHtml.includes('req-locate-board-linked-1'));
  assert.equal(mdHtml.includes('plain-1'), false);

  const singleCardHtml = renderToStaticMarkup(React.createElement(RequirementBoardOverview, {
    board: {
      title: '单卡看板',
      overview: {
        background: '单一背景句',
        markdown: '## 核心改动\n\n- 精简呈现',
      },
    },
  }));
  assert.ok(singleCardHtml.includes('data-brief-count="1"'));
  assert.ok(singleCardHtml.includes('req-board-brief-prose'));
  assert.equal(singleCardHtml.includes('req-board-item-index'), false, '单条内容不应强加孤立的 1.');
  assert.equal(singleCardHtml.includes('data-testid="req-board-goals-card"'), false);

  const fourCardHtml = renderToStaticMarkup(React.createElement(RequirementBoardOverview, {
    board: {
      title: '四要素看板',
      overview: {
        background: '为什么做',
        currentState: '当前卡点',
        goals: ['产出目标'],
        progress: '已完成一半',
      },
    },
  }));
  assert.ok(fourCardHtml.includes('data-brief-count="4"'));
  const bgPos = fourCardHtml.indexOf('data-testid="req-board-background-card"');
  const csPos = fourCardHtml.indexOf('data-testid="req-board-current-state-card"');
  const goalPos = fourCardHtml.indexOf('data-testid="req-board-goals-card"');
  const progPos = fourCardHtml.indexOf('data-testid="req-board-progress-card"');
  assert.ok(bgPos >= 0 && csPos > bgPos && goalPos > csPos && progPos > goalPos, '4 要素卡应按 背景 → 现状 → 目标 → 当前进度 顺序渲染');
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

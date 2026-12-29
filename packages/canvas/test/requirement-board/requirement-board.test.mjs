import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  buildBoardSavePayload,
  draftFromBoard,
  groupTrackingByStatus,
  hasRequirementBoardContent,
  readRequirementBoardHidden,
  resolveActiveBoardTab,
  resolveRequirementBoardTabs,
  safeReferenceUrl,
  shouldShowRequirementBoardEntry,
  writeRequirementBoardHidden,
} from '../../src/requirement-board/requirement-board-model.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  };
}

test('requirement-board model: 左栏默认展示、按项目隐藏/恢复与公网按需显隐', () => {
  const storage = createMemoryStorage();
  assert.equal(readRequirementBoardHidden(storage, 'alpha'), false);
  assert.equal(shouldShowRequirementBoardEntry({ isPublicReview: false, hidden: false, hasContent: false }), true);

  writeRequirementBoardHidden(storage, 'alpha', true);
  assert.equal(readRequirementBoardHidden(storage, 'alpha'), true);
  assert.equal(readRequirementBoardHidden(storage, 'beta'), false);
  assert.equal(shouldShowRequirementBoardEntry({ isPublicReview: false, hidden: true, hasContent: true }), false);

  writeRequirementBoardHidden(storage, 'alpha', false);
  assert.equal(shouldShowRequirementBoardEntry({ isPublicReview: false, hidden: false, hasContent: true }), true);

  // 公网评审仅在有内容时展示
  assert.equal(shouldShowRequirementBoardEntry({ isPublicReview: true, hidden: false, hasContent: false }), false);
  assert.equal(shouldShowRequirementBoardEntry({ isPublicReview: true, hidden: false, hasContent: true }), true);
});

test('requirement-board model: 模块快捷切换动态显现、URL 安全校验与轻量编辑载荷保留其他字段', () => {
  assert.equal(hasRequirementBoardContent(null, { snapshots: [] }), false);
  assert.deepEqual(resolveRequirementBoardTabs({ title: 'T' }, { snapshots: [] }).map(t => t.id), ['overview']);
  assert.deepEqual(
    resolveRequirementBoardTabs(
      { title: 'T', tracking: [{ id: 't1', event: 'ev', status: 'ready' }] },
      { snapshots: [{ id: 's1', label: 'D7', phase: 'post-launch', kpis: [], charts: [] }] },
    ).map(t => t.id),
    ['overview', 'metrics', 'tracking'],
  );
  assert.equal(resolveActiveBoardTab('metrics', [{ id: 'overview' }]), 'overview');
  assert.equal(safeReferenceUrl('javascript:alert(1)'), null);
  assert.equal(safeReferenceUrl('https://example.com/prd'), 'https://example.com/prd');

  const grouped = groupTrackingByStatus([
    { id: '1', event: 'a', status: 'pending' },
    { id: '2', event: 'b', status: 'ready' },
    { id: '3', event: 'c', status: 'legacy' },
  ]);
  assert.deepEqual(grouped.map(g => g.status), ['ready', 'pending', 'legacy']);

  const existing = {
    title: '原需求',
    stage: 'review',
    overview: { summary: '旧摘要', background: '背景', goals: ['G1'], scopeItems: [{ id: 's1', title: 'S1', detail: '明细', linkedBoardId: 'b1' }] },
    tracking: [{ id: 't1', event: 'e1', description: 'd1' }],
    references: [{ id: 'r1', title: 'PRD', url: 'https://example.com/prd' }],
  };
  const draft = draftFromBoard(existing);
  draft.summary = '新摘要';
  const saved = buildBoardSavePayload(draft, existing);
  assert.equal(saved.overview.summary, '新摘要');
  assert.deepEqual(saved.overview.goals, ['G1']);
  assert.equal(saved.overview.scopeItems[0].detail, '明细');
  assert.equal(saved.overview.scopeItems[0].linkedBoardId, 'b1');
  assert.equal(saved.tracking.length, 1);
  assert.equal(saved.references.length, 1);
});

test('requirement-board ui: 4 类 SVG 图表渲染、空态容错与明细表切换按钮', async () => {
  const { DataChart } = await loadBundledModule('src/ui/data-charts.jsx');

  const barHtml = renderToStaticMarkup(React.createElement(DataChart, {
    chart: {
      id: 'c-bar',
      title: '上线前后对比',
      kind: 'comparison-bar',
      categories: ['转化率', '留存率'],
      series: [
        { name: '上线前', tone: 'baseline', values: [12, 34] },
        { name: '上线后', tone: 'current', values: [18, 41] },
      ],
    },
  }));
  assert.ok(barHtml.includes('data-chart-kind="comparison-bar"'));
  assert.ok(barHtml.includes('查看明细'));
  assert.ok(barHtml.includes('上线前'));
  assert.ok(barHtml.includes('上线后'));

  const lineHtml = renderToStaticMarkup(React.createElement(DataChart, {
    chart: {
      id: 'c-line',
      title: '核心趋势',
      kind: 'trend-line',
      launchMarker: 'D0',
      categories: ['D-2', 'D-1', 'D0', 'D+1', 'D+2'],
      series: [{ name: '日活', tone: 'current', values: [100, 110, 130, 160, 175] }],
    },
  }));
  assert.ok(lineHtml.includes('data-chart-kind="trend-line"'));
  assert.ok(lineHtml.includes('data-testid="chart-launch-marker"'));
  assert.ok(lineHtml.includes('D0'));

  const distHtml = renderToStaticMarkup(React.createElement(DataChart, {
    chart: {
      id: 'c-dist',
      title: '渠道占比',
      kind: 'distribution-bar',
      items: [
        { label: '自然流量', value: 620, share: 62, baselineValue: 500 },
        { label: '分享回流', value: 380, share: 38 },
      ],
    },
  }));
  assert.ok(distHtml.includes('data-chart-kind="distribution-bar"'));
  assert.ok(distHtml.includes('自然流量'));

  const funnelHtml = renderToStaticMarkup(React.createElement(DataChart, {
    chart: {
      id: 'c-funnel',
      title: '转化漏斗',
      kind: 'funnel',
      items: [
        { label: '浏览', value: 1000, share: 100 },
        { label: '点击', value: 420, share: 42 },
        { label: '下单', value: 150, share: 15 },
      ],
    },
  }));
  assert.ok(funnelHtml.includes('data-chart-kind="funnel"'));
  assert.ok(funnelHtml.includes('<polygon'));

  const emptyChartHtml = renderToStaticMarkup(React.createElement(DataChart, {
    chart: { id: 'c-empty', title: '空图表', kind: 'trend-line', categories: [], series: [] },
  }));
  assert.ok(emptyChartHtml.includes('暂无图表数据'));
});

test('requirement-board ui: 概览、数据看板、埋点与空态/有数状态渲染', async () => {
  const { RequirementBoardOverview } = await loadBundledModule('src/requirement-board/requirement-board-overview.jsx');
  const { RequirementBoardMetrics } = await loadBundledModule('src/requirement-board/requirement-board-metrics.jsx');
  const { RequirementBoardTracking } = await loadBundledModule('src/requirement-board/requirement-board-tracking.jsx');
  const { RequirementBoardPane } = await loadBundledModule('src/requirement-board/requirement-board-pane.jsx');
  const { createRequirementBoardPaneDefinition, createRequirementBoardSlotEntry } = await loadBundledModule('src/requirement-board/register-requirement-board.jsx');

  const board = {
    schemaVersion: 1,
    updatedAt: '2026-12-27T08:00:00.000Z',
    title: '首页体验升级',
    iteration: 'v1.5',
    stage: 'launched',
    overview: {
      summary: '一句话核心目标说明',
      background: '旧版路径长、跳出率高',
      goals: ['首屏加载 < 1s', '核心转化 +20%'],
      scopeItems: [
        {
          id: 'home-card',
          title: '卡片重构',
          summary: '精简字段',
          detail: '展开后的详细说明内容',
          status: 'done',
          linkedSceneId: 'home',
          linkedBoardId: 'home-main',
        },
      ],
      notes: '暂不改动后台配置',
    },
    tracking: [
      { id: 't1', event: 'card_click', description: '卡片点击', status: 'ready', detail: '参数含 card_id' },
      { id: 't2', event: 'card_share', description: '卡片分享', status: 'pending' },
    ],
    references: [
      { id: 'r1', title: '需求文档', url: 'https://example.com/prd', kind: 'prd' },
      { id: 'r2', title: '非法链接', url: 'javascript:alert(1)', kind: 'other' },
    ],
  };

  const overviewHtml = renderToStaticMarkup(React.createElement(RequirementBoardOverview, {
    board,
    onLocateBoard: () => {},
  }));
  assert.ok(overviewHtml.includes('一句话核心目标说明'));
  assert.ok(overviewHtml.includes('定位画板'));
  assert.ok(overviewHtml.includes('data-testid="req-scope-progress"'));
  assert.ok(overviewHtml.includes('已完成 1 / 1'));
  assert.ok(overviewHtml.includes('data-status="done"'));
  assert.match(overviewHtml, /req-board-lead[\s\S]*req-board-goals-panel[\s\S]*01[\s\S]*首屏加载 &lt; 1s[\s\S]*req-scope-item-home-card[\s\S]*旧版路径长、跳出率高/);
  assert.equal(overviewHtml.includes('req-board-summary-card'), false);
  // 默认先核心后明细：detail 默认收起
  assert.equal(overviewHtml.includes('展开后的详细说明内容'), false);
  assert.ok(overviewHtml.includes('data-testid="req-scope-expand-home-card"'));
  assert.equal(overviewHtml.includes('暂不改动后台配置'), false);

  const metricsHtml = renderToStaticMarkup(React.createElement(RequirementBoardMetrics, {
    metrics: {
      schemaVersion: 1,
      updatedAt: '2026-12-27T09:00:00.000Z',
      snapshots: [
        {
          id: 'base',
          label: '上线前基线',
          phase: 'baseline',
          capturedAt: '2026-12-20T09:00:00.000Z',
          kpis: [{ id: 'cvr', label: '转化率', unit: '%', baselineValue: 10, targetValue: 12, currentValue: 10, status: 'baseline' }],
          charts: [],
        },
        {
          id: 'd7',
          label: '上线第 7 天',
          phase: 'post-launch',
          capturedAt: '2026-12-27T09:00:00.000Z',
          windowLabel: '近 7 天',
          summaryNote: '核心指标稳步提升',
          kpis: [{ id: 'cvr', label: '转化率', unit: '%', baselineValue: 10, targetValue: 12, currentValue: 12.6, deltaLabel: '+26%', status: 'achieved', detail: '排除灰度异常流量' }],
          charts: [{ id: 'c1', title: '转化趋势', kind: 'trend-line', launchMarker: '上线日', categories: ['D-1', '上线日', 'D+1'], series: [{ name: '转化', tone: 'current', values: [10, 11, 12.6] }] }],
        },
      ],
    },
  }));
  assert.ok(metricsHtml.includes('转化率'));
  assert.ok(metricsHtml.includes('12.6%'));
  assert.ok(metricsHtml.includes('+26%'));
  assert.equal(metricsHtml.includes('基线 10%'), false);
  assert.equal(metricsHtml.includes('目标 12%'), false);
  assert.equal(metricsHtml.includes('口径'), false);
  assert.equal(metricsHtml.includes('req-board-snapshot-meta'), false);
  assert.equal(metricsHtml.includes('req-board-status-inline'), false);
  assert.ok(metricsHtml.includes('req-board-callout-note'));
  assert.equal(metricsHtml.includes('req-board-summary-card'), false);
  assert.ok(metricsHtml.includes('data-status="achieved"'));
  assert.equal(metricsHtml.includes('排除灰度异常流量'), false);
  assert.ok(metricsHtml.includes('data-testid="req-snapshot-switcher"'));

  const trackingHtml = renderToStaticMarkup(React.createElement(RequirementBoardTracking, {
    board,
    canUseDocsBrowser: true,
    onOpenReference: () => {},
  }));
  assert.ok(trackingHtml.includes('card_click'));
  assert.ok(trackingHtml.includes('需求文档'));
  assert.equal(trackingHtml.includes('javascript:alert(1)'), false);

  const emptyPaneHtml = renderToStaticMarkup(React.createElement(RequirementBoardPane, {
    board: null,
    metrics: { schemaVersion: 1, updatedAt: null, snapshots: [] },
    loading: false,
    isPublicReview: false,
    canCollaborateAgent: true,
    voice: { availability: { visible: true }, state: { phase: 'idle', targetKind: null } },
  }));
  assert.ok(emptyPaneHtml.includes('data-testid="req-board-empty"'));
  assert.ok(emptyPaneHtml.includes('data-testid="req-empty-illustration"'));
  assert.ok(emptyPaneHtml.includes('empty-canvas-chat-composer req-board-empty-composer'));
  assert.equal(emptyPaneHtml.includes('empty-canvas-chat-composer ui-glass'), false);
  assert.equal(emptyPaneHtml.includes('直接描述需求文档位置或说明，回车即可开始'), false);
  assert.equal(emptyPaneHtml.includes('从项目需求文档生成需求概览'), false);
  assert.equal(emptyPaneHtml.includes('拉取迭代基线与数据对比'), false);
  assert.ok(emptyPaneHtml.includes('data-testid="req-board-empty-guide"'));
  assert.ok(emptyPaneHtml.includes('生成需求概览'));
  assert.ok(emptyPaneHtml.includes('拉取迭代数据对比'));
  assert.ok(emptyPaneHtml.includes('data-testid="companion-voice-trigger"'));
  assert.equal(emptyPaneHtml.includes('req-empty-manual-create'), false);
  assert.equal(emptyPaneHtml.includes('手动新建概览'), false);
  assert.equal(emptyPaneHtml.includes('req-board-ai-glow'), false);

  const def = createRequirementBoardPaneDefinition({ renderPane: () => null });
  assert.equal(def.kind, 'requirement-board');
  assert.equal(def.singleton, true);
  assert.equal(def.defaultWidth, 680);
  assert.equal(def.minWidth, 420);
  assert.equal(def.maxWidth, 1120);

  assert.equal(createRequirementBoardSlotEntry({ isPublicReview: true, hasContent: false, onOpen: () => {} }), null);
  assert.ok(createRequirementBoardSlotEntry({ isPublicReview: true, hasContent: true, onOpen: () => {} }));
  assert.equal(createRequirementBoardSlotEntry({ isPublicReview: false, hidden: true, hasContent: true, onOpen: () => {} }), null);
  assert.ok(createRequirementBoardSlotEntry({ isPublicReview: false, hidden: false, hasContent: false, onOpen: () => {} }));
});

test('requirement-board empty: 点击快捷芯片真实调用 onSubmitPrompt、无可用 Agent 时弹选择器暂存续发、失败就地报错', async () => {
  const { REQUIREMENT_BOARD_PROMPTS } = await import('../../src/requirement-board/requirement-board-model.mjs');
  const fakeKey = '__miyooReqBoardEmptyReact';
  const createHookHarness = () => {
    const slots = [];
    let cursor = 0;
    const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    return {
      api: {
        useState(init) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
          return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
        },
        useRef(init) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = { current: init };
          return slots[i];
        },
        useMemo(fn, deps) {
          const i = cursor++;
          if (!(i in slots) || !sameDeps(slots[i].deps, deps)) {
            slots[i] = { value: fn(), deps };
          }
          return slots[i].value;
        },
        useCallback(fn, deps) {
          const i = cursor++;
          if (!(i in slots) || !sameDeps(slots[i].deps, deps)) {
            slots[i] = { value: fn, deps };
          }
          return slots[i].value;
        },
        useEffect() {},
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        Fragment: Symbol.for('react.fragment'),
      },
      render(fn, props) {
        cursor = 0;
        return fn(props);
      },
    };
  };

  function findNode(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (predicate(node)) return node;
    const list = [];
    if (Array.isArray(node.children)) list.push(...node.children);
    if (Array.isArray(node.props?.children)) list.push(...node.props.children);
    else if (node.props?.children) list.push(node.props.children);
    for (const child of list) {
      if (Array.isArray(child)) {
        for (const item of child) {
          const hit = findNode(item, predicate);
          if (hit) return hit;
        }
      } else {
        const hit = findNode(child, predicate);
        if (hit) return hit;
      }
    }
    return null;
  }

  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/requirement-board/requirement-board-empty.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [{
      name: 'req-empty-mocks',
      setup(plugin) {
        plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
          contents: `
            const g = () => globalThis.${fakeKey};
            export const useState = (...a) => g().useState(...a);
            export const useRef = (...a) => g().useRef(...a);
            export const useMemo = (...a) => g().useMemo(...a);
            export const useCallback = (...a) => g().useCallback(...a);
            export const useEffect = (...a) => g().useEffect(...a);
            export const createElement = (...a) => g().createElement(...a);
            export default { useState, useRef, useMemo, useCallback, useEffect, createElement };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'mock-jsx', namespace: 'mock-jsx' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-jsx' }, () => ({
          contents: `
            export const Fragment = Symbol.for('react.fragment');
            export function jsx(type, props) { return { type, props: props ?? {}, children: [] }; }
            export const jsxs = jsx;
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /companion-capsule$/ }, () => ({ path: 'mock-capsule', namespace: 'mock-capsule' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-capsule' }, () => ({
          contents: 'export function CompanionCapsule(props) { return { type: "CompanionCapsule", props }; }',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /ui\/controls$/ }, () => ({ path: 'mock-controls', namespace: 'mock-controls' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-controls' }, () => ({
          contents: 'export function Button(props) { return { type: "Button", props }; } export function IconButton(props) { return { type: "IconButton", props }; } export function Card(props) { return { type: "Card", props }; } export function HStack(props) { return { type: "HStack", props }; } export function Text(props) { return { type: "Text", props }; }',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /ui\/icons$/ }, () => ({ path: 'mock-icons', namespace: 'mock-icons' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-icons' }, () => ({
          contents: 'export function Glyph() { return null; }',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /ui\/miyoo-status-ring$/ }, () => ({ path: 'mock-ring', namespace: 'mock-ring' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-ring' }, () => ({
          contents: 'export function MiyooStatusRing(props) { return { type: "MiyooStatusRing", props }; }',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /ui\/motion$/ }, () => ({ path: 'mock-motion', namespace: 'mock-motion' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-motion' }, () => ({
          contents: `
            export const MOTION_DURATION = { fast: 0.12, base: 0.18, slow: 0.28, exit: 0.12, reduced: 0.06 };
            export const MOTION_EASE = { out: [0.2, 0.8, 0.2, 1], in: [0.4, 0, 1, 1], inOut: [0.4, 0, 0.2, 1] };
            export function useReducedMotion() { return false; }
            export function AnimatePresence({ children }) { return { type: 'AnimatePresence', props: { children } }; }
            export const motion = { div: 'div' };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /companion-stream-store\.mjs$/ }, () => ({ path: 'mock-store', namespace: 'mock-store' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-store' }, () => ({
          contents: `
            export const companionStreamStore = { getSnapshot: () => ({}), subscribe: () => () => {} };
            export function useCompanionStreamStore(sel) { return sel({ capabilities: { skills: [], mcps: [], slashCandidates: null } }); }
          `,
          loader: 'js',
        }));
      },
    }],
  });

  const dataUrl = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`;
  const { RequirementBoardEmpty } = await import(dataUrl);

  // 场景 1：有目标 Agent 时点击「从项目需求文档生成需求概览」进入生成态，点击「返回输入」可退回空态
  {
    const h = createHookHarness();
    globalThis[fakeKey] = h.api;
    const calls = [];
    const notices = [];
    const generatingEvents = [];
    const props = {
      isPublicReview: false,
      canCollaborateAgent: true,
      agents: [],
      targetAgent: { agentId: 'agent-1', displayName: 'Claude' },
      sceneId: 'home',
      onNotify: msg => notices.push(msg),
      onGeneratingChange: meta => generatingEvents.push(meta),
      onSubmitPrompt: async payload => { calls.push(payload); return { ok: true }; },
    };
    let tree = h.render(RequirementBoardEmpty, props);
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-empty-manual-create'), null, '空态不再渲染手动新建入口');
    const overviewBtn = findNode(tree, n => n.props?.['data-testid'] === 'req-empty-chip-overview');
    assert.ok(overviewBtn, '应渲染生成需求概览芯片');
    await overviewBtn.props.onClick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text, REQUIREMENT_BOARD_PROMPTS.generateOverview);
    assert.equal(calls[0].targetAgentId, 'agent-1');
    assert.deepEqual(calls[0].anchor, { kind: 'empty-scene', sceneId: 'home' });
    assert.equal(notices.length, 1);
    assert.deepEqual(generatingEvents, [{ source: 'overview' }]);
    tree = h.render(RequirementBoardEmpty, props);
    assert.ok(findNode(tree, n => n.props?.['data-testid'] === 'req-board-generating'), '发送成功后应切换至生成态视图');
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-empty-submitted-hint'), null, '废弃静态提示文案');

    const cancelBtn = findNode(tree, n => n.props?.['data-testid'] === 'req-generating-cancel');
    assert.ok(cancelBtn, '生成态应提供返回输入按钮');
    cancelBtn.props.onClick();
    assert.deepEqual(generatingEvents, [{ source: 'overview' }, null]);
    tree = h.render(RequirementBoardEmpty, props);
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-board-generating'), null);
    assert.ok(findNode(tree, n => n.props?.['data-testid'] === 'req-empty-chip-overview'), '返回输入后应恢复引导芯片');
  }

  // 场景 2：无可用 Agent 但 launchState.available === true 时弹出选择器并暂存 prompt，选完会话后自动续发
  {
    const h = createHookHarness();
    globalThis[fakeKey] = h.api;
    const calls = [];
    const props = {
      isPublicReview: false,
      canCollaborateAgent: true,
      agents: [],
      targetAgent: null,
      launchState: { available: true, bots: [], agents: [{ id: 'claude', displayName: 'Claude' }] },
      sceneId: ':overview',
      onSubmitPrompt: async payload => { calls.push(payload); return { ok: true }; },
    };
    let tree = h.render(RequirementBoardEmpty, props);
    const overviewBtn = findNode(tree, n => n.props?.['data-testid'] === 'req-empty-chip-overview');
    await overviewBtn.props.onClick();
    assert.equal(calls.length, 0, '无目标 Agent 时不应直接发送');

    tree = h.render(RequirementBoardEmpty, props);
    const capsule = findNode(tree, n => n.props?.activeDraftId === 'requirement-board-empty');
    assert.equal(capsule.props.agentPickerOpen, true, '应自动弹出 Agent 选择器');
    assert.equal(capsule.props.agentPickerView, 'create', '无在线 Bot 与会话时应打开 create 视图');
    assert.equal(capsule.props.hasPendingSubmit, true, '应标记存在待续发 prompt');

    capsule.props.onSelectSession({ agentId: 'session-42', displayName: '新会话' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1, '选完会话后应自动续发暂存的 prompt');
    assert.equal(calls[0].text, REQUIREMENT_BOARD_PROMPTS.generateOverview);
    assert.equal(calls[0].targetAgentId, 'session-42');
  }

  // 场景 3：onSubmitPrompt 返回失败时就地展示错误信息，不静默吞错
  {
    const h = createHookHarness();
    globalThis[fakeKey] = h.api;
    const props = {
      isPublicReview: false,
      canCollaborateAgent: true,
      agents: [],
      targetAgent: { agentId: 'agent-err', displayName: 'Claude' },
      onSubmitPrompt: async () => ({ ok: false, message: '会话已断开', code: 'SESSION_OFFLINE' }),
    };
    let tree = h.render(RequirementBoardEmpty, props);
    const metricsBtn = findNode(tree, n => n.props?.['data-testid'] === 'req-empty-chip-metrics');
    await metricsBtn.props.onClick();
    tree = h.render(RequirementBoardEmpty, props);
    const capsule = findNode(tree, n => n.props?.activeDraftId === 'requirement-board-empty');
    assert.equal(capsule.props.submitError, '会话已断开');
    assert.equal(capsule.props.submitErrorCode, 'SESSION_OFFLINE');
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-empty-submitted-hint'), null);
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-board-generating'), null);
  }

  delete globalThis[fakeKey];
});

test('requirement-board pane: AI 工作四周光效点亮、返回熄灭与 SSE updatedAt 回写自动熄灭', async () => {
  const fakeKey = '__miyooReqBoardPaneReact';
  const createHookHarness = () => {
    const slots = [];
    const effects = [];
    let cursor = 0;
    const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    return {
      api: {
        useState(init) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
          return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
        },
        useMemo(fn, deps) {
          const i = cursor++;
          const prev = slots[i];
          if (!prev || !sameDeps(prev.deps, deps)) slots[i] = { value: fn(), deps };
          return slots[i].value;
        },
        useCallback(fn, deps) {
          const i = cursor++;
          const prev = slots[i];
          if (!prev || !sameDeps(prev.deps, deps)) slots[i] = { fn, deps };
          return slots[i].fn;
        },
        useEffect(fn, deps) {
          const i = cursor++;
          const prev = slots[i];
          if (!prev || !sameDeps(prev.deps, deps)) {
            slots[i] = { deps };
            effects.push(fn);
          }
        },
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      },
      render(Component, props) {
        cursor = 0;
        effects.length = 0;
        const tree = Component(props);
        for (const fn of effects) fn();
        return tree;
      },
    };
  };

  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = findNode(item, pred);
        if (hit) return hit;
      }
      return null;
    }
    if (pred(node)) return node;
    const kids = node.props?.children;
    if (kids !== undefined) return findNode(kids, pred);
    return null;
  };

  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/requirement-board/requirement-board-pane.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [{
      name: 'req-pane-mocks',
      setup(plugin) {
        plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
          contents: `
            const g = () => globalThis.${fakeKey};
            export const useState = (...a) => g().useState(...a);
            export const useMemo = (...a) => g().useMemo(...a);
            export const useCallback = (...a) => g().useCallback(...a);
            export const useEffect = (...a) => g().useEffect(...a);
            export const createElement = (...a) => g().createElement(...a);
            export default { useState, useMemo, useCallback, useEffect, createElement };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'mock-jsx', namespace: 'mock-jsx' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-jsx' }, () => ({
          contents: `
            export const Fragment = Symbol.for('react.fragment');
            export function jsx(type, props) { return { type, props: props ?? {}, children: [] }; }
            export const jsxs = jsx;
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /ui\/controls$/ }, () => ({ path: 'mock-controls', namespace: 'mock-controls' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-controls' }, () => ({
          contents: `
            export function Badge(props) { return { type: 'Badge', props }; }
            export function Button(props) { return { type: 'Button', props }; }
            export function Card(props) { return { type: 'Card', props }; }
            export function DropdownMenu(props) { return { type: 'DropdownMenu', props }; }
            export function HStack(props) { return { type: 'HStack', props }; }
            export function IconButton(props) { return { type: 'IconButton', props }; }
            export function StatusDot(props) { return { type: 'StatusDot', props }; }
            export function Tab(props) { return { type: 'Tab', props }; }
            export function TabList(props) { return { type: 'TabList', props }; }
            export function Text(props) { return { type: 'Text', props }; }
            export function Tooltip(props) { return { type: 'Tooltip', props }; }
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /companion-stream-store\.mjs$/ }, () => ({ path: 'mock-store', namespace: 'mock-store' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-store' }, () => ({
          contents: `
            export const companionStreamStore = { getSnapshot: () => ({}), subscribe: () => () => {} };
            export function useCompanionStreamStore(sel) { return sel({ capabilities: { skills: [], mcps: [], slashCandidates: null } }); }
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /ui\/icons$/ }, () => ({ path: 'mock-icons', namespace: 'mock-icons' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-icons' }, () => ({ contents: 'export function Glyph() { return null; } export function MorphGlyph() { return null; }', loader: 'js' }));
        plugin.onResolve({ filter: /ui\/motion$/ }, () => ({ path: 'mock-motion', namespace: 'mock-motion' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-motion' }, () => ({
          contents: `
            export const MOTION_DURATION = { fast: 0.12, base: 0.18, slow: 0.28, exit: 0.12, reduced: 0.06 };
            export const MOTION_EASE = { out: [0.2, 0.8, 0.2, 1], in: [0.4, 0, 1, 1], inOut: [0.4, 0, 0.2, 1] };
            export function useReducedMotion() { return false; }
            export function AnimatePresence({ children }) { return { type: 'AnimatePresence', props: { children } }; }
            export const motion = { div: 'div' };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /requirement-board-empty$/ }, () => ({ path: 'mock-empty', namespace: 'mock-empty' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-empty' }, () => ({
          contents: 'export function RequirementBoardEmpty(props) { return { type: "RequirementBoardEmpty", props }; }',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /pane-companion-dock$/ }, () => ({ path: 'mock-dock', namespace: 'mock-dock' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-dock' }, () => ({ contents: 'export function PaneCompanionDock() { return null; }', loader: 'js' }));
        plugin.onResolve({ filter: /requirement-board-(editor|metrics|overview|tracking)$/ }, args => ({ path: args.path, namespace: 'mock-sub' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-sub' }, () => ({
          contents: 'export function RequirementBoardEditor() { return null; } export function RequirementBoardMetrics() { return null; } export function RequirementBoardOverview() { return null; } export function RequirementBoardTracking() { return null; }',
          loader: 'js',
        }));
      },
    }],
  });

  const dataUrl = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`;
  const { RequirementBoardPane } = await import(dataUrl);

  // 场景 A：空态进入生成态点亮四周光效，返回输入熄灭光效
  {
    const h = createHookHarness();
    globalThis[fakeKey] = h.api;
    const props = {
      board: null,
      metrics: { snapshots: [], updatedAt: null },
      canCollaborateAgent: true,
      targetAgent: { agentId: 'a1' },
      onSubmitPrompt: async () => ({ ok: true }),
    };
    let tree = h.render(RequirementBoardPane, props);
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-board-ai-glow'), null);
    const empty = findNode(tree, n => n.type?.name === 'RequirementBoardEmpty');
    assert.ok(empty);
    empty.props.onGeneratingChange({ source: 'overview' });
    tree = h.render(RequirementBoardPane, props);
    assert.ok(findNode(tree, n => n.props?.['data-testid'] === 'req-board-ai-glow'), '空态提交后应点亮四周光效');
    empty.props.onGeneratingChange(null);
    tree = h.render(RequirementBoardPane, props);
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-board-ai-glow'), null, '返回输入后应熄灭光效');
  }

  // 场景 B：内容态触发「AI 更新」点亮光效与状态指示，SSE 回写 updatedAt 变化后自动熄灭
  {
    const h = createHookHarness();
    globalThis[fakeKey] = h.api;
    const baseProps = {
      board: { title: '迭代看板', updatedAt: '2026-12-27T10:00:00.000Z', overview: { summary: '初版' } },
      metrics: { snapshots: [], updatedAt: null },
      canCollaborateAgent: true,
      targetAgent: { agentId: 'a1' },
      onSubmitPrompt: async () => ({ ok: true }),
    };
    let tree = h.render(RequirementBoardPane, baseProps);
    const menu = findNode(tree, n => n.type?.name === 'DropdownMenu');
    assert.ok(menu, '内容态应渲染 AI 更新菜单');
    menu.props.items[0].onClick();
    await new Promise(resolve => setImmediate(resolve));
    tree = h.render(RequirementBoardPane, baseProps);
    assert.ok(findNode(tree, n => n.props?.['data-testid'] === 'req-board-ai-glow'), 'AI 更新提交后应点亮四周光效');
    assert.ok(findNode(tree, n => n.props?.['data-testid'] === 'req-board-ai-status'), 'AI 更新提交后应显示顶栏更新态指示');

    // 模拟 SSE 回写新的 board.updatedAt
    const updatedProps = {
      ...baseProps,
      board: { ...baseProps.board, updatedAt: '2026-12-27T10:01:00.000Z' },
    };
    h.render(RequirementBoardPane, updatedProps);
    tree = h.render(RequirementBoardPane, updatedProps);
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-board-ai-glow'), null, 'SSE 回写后应自动熄灭光效');
    assert.equal(findNode(tree, n => n.props?.['data-testid'] === 'req-board-ai-status'), null, 'SSE 回写后应隐藏更新态指示');
  }

  delete globalThis[fakeKey];
});

test('resolveSubmitOutcome: 传入函数回调时直接抛 TypeError 杜绝静默吞错', async () => {
  const { resolveSubmitOutcome } = await loadBundledModule('src/agents/companion-inline-error.jsx');
  assert.throws(
    () => resolveSubmitOutcome(() => ({ ok: true })),
    err => err instanceof TypeError && err.message.includes('resolveSubmitOutcome'),
  );
  assert.deepEqual(resolveSubmitOutcome({ ok: true }), { ok: true, message: '', code: null });
  assert.deepEqual(
    resolveSubmitOutcome({ ok: false, message: '失败', code: 'E_FAIL' }),
    { ok: false, message: '失败', code: 'E_FAIL' },
  );
});

test('requirement-board ui: 编辑切换按钮接入 MorphGlyph 并保留 data-glyph 语义属性', async () => {
  const { RequirementBoardPane } = await loadBundledModule('src/requirement-board/requirement-board-pane.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(RequirementBoardPane, {
    board: { title: '迭代看板', overview: { summary: '初版' } },
    metrics: { snapshots: [], updatedAt: null },
    canEdit: true,
  }));
  assert.match(
    html,
    /data-testid="req-board-edit-btn"[\s\S]*?class="ui-morph-glyph"[^>]*data-morph="edit-toggle"[\s\S]*?data-glyph="Pencil"/,
  );
});

test('resolveSubmitOutcome: #266 unconfirmed 与 failed_not_sent 一律判失败并保留可读错误', async () => {
  const { resolveSubmitOutcome } = await loadBundledModule('src/agents/companion-inline-error.jsx');
  const unconfirmedRes = resolveSubmitOutcome({
    deliveryState: 'notified_unconfirmed',
    message: '发送超时，暂无法确认总管是否收到',
    reason: 'timeout',
  });
  assert.equal(unconfirmedRes.ok, false);
  assert.equal(unconfirmedRes.message, '发送超时，暂无法确认总管是否收到');
  assert.equal(unconfirmedRes.code, 'timeout');

  assert.equal(resolveSubmitOutcome({ unconfirmed: true }).ok, false);
  assert.equal(resolveSubmitOutcome({ status: 'unconfirmed' }).ok, false);
  assert.equal(resolveSubmitOutcome({ status: 'delivery_failed' }).ok, false);
  assert.equal(resolveSubmitOutcome({ deliveryState: 'failed_not_sent', message: '目标不存在' }).ok, false);
  assert.equal(resolveSubmitOutcome({ deliveryState: 'failed_not_sent', message: '目标不存在' }).message, '目标不存在');
  assert.equal(resolveSubmitOutcome({ batch: { status: 'unconfirmed', errorMessage: '回执缺失' } }).ok, false);
  assert.equal(resolveSubmitOutcome({ batch: { status: 'unconfirmed', errorMessage: '回执缺失' } }).message, '回执缺失');
});

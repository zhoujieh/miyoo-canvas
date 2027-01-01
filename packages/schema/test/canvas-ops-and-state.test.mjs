// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildBatchMutationDraft,
  collectBatchMutationOps,
  MAX_BATCH_MUTATE_OPS,
  realignBatchLayoutDraft,
} from '../src/canvas-batch-ops.mjs';
import {
  applyCascadeRemoveToDraft,
  applyUpsertBoardToDraft,
  applyUpsertLinkToDraft,
  collectBoardDiagnosticWarnings,
  computePinnedUnplacedNodes,
  createWebProjectImageBoardWarning,
  deepEqualJson,
  generateCanvasLinkId,
  hasProxiedWebService,
  isPlainRecord,
  mutationError,
  setLayoutNodePosition,
  validateBoardUiTree,
} from '../src/canvas-mutation-ops.mjs';
import {
  buildPlanBoardsDraft,
  buildPlanNextStepHint,
  recordPlanPlacedRow,
  resolvePlanContainerRowState,
  validatePlanItems,
} from '../src/canvas-plan-ops.mjs';
import {
  buildScopedCanvasStateView,
  filterComponentLibraryComponents,
  formatRequirementBoardView,
  resolveCanvasBoardGroupId,
} from '../src/canvas-state-view.mjs';

test('[schema] canvas-mutation-ops 核心辅助、upsert/link/remove 与告警归集', () => {
  assert.equal(isPlainRecord({ a: 1 }), true);
  assert.equal(isPlainRecord([]), false);
  assert.equal(isPlainRecord(null), false);

  const err = mutationError('参数无效', 422, 'INVALID');
  assert.equal(err.status, 422);
  assert.equal(err.code, 'INVALID');

  assert.equal(deepEqualJson({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(deepEqualJson({ a: 1 }, { a: 2 }), false);
  assert.equal(deepEqualJson([1], [1, 2]), false);
  assert.equal(deepEqualJson({ a: 1 }, { b: 1 }), false);

  const layout = /** @type {{ schema: string, nodes: Record<string, Record<string, number>> }} */ ({ schema: 'miyoo/0', nodes: {} });
  setLayoutNodePosition(layout, 'b1', { x: 10, y: 20, w: 390, h: 844 });
  assert.deepEqual(layout.nodes.b1, { x: 10, y: 20, w: 390, h: 844 });

  // validateBoardUiTree：合法与重复 nodeId 拦截
  validateBoardUiTree({ kind: 'url', url: 'http://127.0.0.1:5173' }, 'b1');
  validateBoardUiTree({
    kind: 'native-app',
    platform: 'ios',
    uiTree: {
      schemaVersion: 1,
      surface: 'ios',
      viewport: { width: 390, height: 844 },
      nodes: [{ nodeId: 'n1', role: 'view', rect: { x: 0, y: 0, w: 100, h: 100 } }],
    },
  }, 'b-native');
  assert.throws(() => validateBoardUiTree({
    kind: 'native-app',
    platform: 'ios',
    uiTree: {
      schemaVersion: 1,
      surface: 'ios',
      viewport: { width: 390, height: 844 },
      nodes: [
        { nodeId: 'dup', role: 'view', rect: { x: 0, y: 0, w: 100, h: 100 } },
        { nodeId: 'dup', role: 'text', rect: { x: 0, y: 0, w: 50, h: 20 } },
      ],
    },
  }, 'b-dup'), /uiTree/);

  // generateCanvasLinkId 冲突自增
  const canvasForLinks = { links: [{ id: 'link-home-detail' }, { id: 'link-home-detail-2' }] };
  assert.equal(generateCanvasLinkId(canvasForLinks, 'home', 'detail'), 'link-home-detail-3');

  // hasProxiedWebService 与 WEB_PROJECT_IMAGE_BOARD 告警
  const profile = { services: [{ id: 'web', origin: 'http://127.0.0.1:5173', proxy: true }] };
  assert.equal(hasProxiedWebService(profile), true);
  assert.equal(hasProxiedWebService({ services: [{ id: 'web', proxy: false }] }), false);
  const imgWarn = createWebProjectImageBoardWarning(
    { id: 'img-1', source: { kind: 'image', src: 'assets/shot.png' } },
    profile,
    '/canvas.json/scenes/0',
  );
  assert.equal(imgWarn?.code, 'WEB_PROJECT_IMAGE_BOARD');
  assert.equal(createWebProjectImageBoardWarning({ id: 'img-2', source: { kind: 'image', src: 'assets/shot.png' }, status: 'draft' }, profile, '/canvas.json/scenes/1'), null);

  const diagWarnings = collectBoardDiagnosticWarnings({
    board: { id: 'b-direct', source: { kind: 'url', url: 'http://127.0.0.1:5173/home' } },
    scenePath: '/canvas.json/scenes/0',
    diagnostics: [
      { level: 'warning', path: '/canvas.json/scenes/0/source', code: 'SOURCE_DIRECT_URL', message: '直连' },
      { level: 'error', path: '/canvas.json/scenes/0', code: 'OTHER', message: '忽略 error' },
    ],
    profile,
  });
  assert.ok(diagWarnings.some(w => w.code === 'SOURCE_DIRECT_URL' && w.message.includes('一键接入代理')));
  const directCookieWarnings = collectBoardDiagnosticWarnings({
    board: { id: 'b-svc', source: { kind: 'url', service: 'web', path: '/' } },
    scenePath: '/canvas.json/scenes/0',
    diagnostics: [
      { level: 'warning', path: '/profile.json/services/0/proxy', code: 'DIRECT_LOSES_LAX_COOKIES', message: 'cookie' },
    ],
    profile: { services: [{ id: 'web', origin: 'http://127.0.0.1:5173', proxy: false }] },
  });
  assert.ok(directCookieWarnings.some(w => w.code === 'DIRECT_LOSES_LAX_COOKIES'));

  // applyUpsertBoardToDraft + applyUpsertLinkToDraft + applyCascadeRemoveToDraft
  const draftCanvas = {
    schema: 'miyoo/0',
    groups: [{ id: 'flow-1', title: '主流程', kind: 'flow', nav: true }],
    pages: [],
    scenes: [{ id: 'b0', title: '既有板', parent: 'flow-1', source: { kind: 'placeholder' } }],
    links: [],
  };
  const draftLayout = { schema: 'miyoo/0', nodes: {} };
  const pinned = computePinnedUnplacedNodes(draftCanvas, draftLayout);
  assert.ok(pinned && pinned.b0);
  Object.assign(draftLayout.nodes, pinned);

  const up1 = applyUpsertBoardToDraft({
    draftCanvas,
    draftLayout,
    args: {
      boardId: 'b1',
      title: '商品列表',
      parent: 'flow-1',
      after: 'b0',
      source: { kind: 'url', service: 'web', path: '/list' },
      device: 'iphone-16-pro',
      radius: 16,
      theme: 'light',
      context: { orientation: 'portrait' },
      'x-agent-status': 'ready',
    },
    options: { profile, ownerAgentId: 'agent-1' },
  });
  assert.equal(up1.boardId, 'b1');
  assert.equal(up1.layoutMutated, true);

  // 更新已有画板时传 x/y 会给出 POSITION_IGNORED 告警
  const up2 = applyUpsertBoardToDraft({
    draftCanvas,
    draftLayout,
    args: { boardId: 'b1', title: '商品列表v2', x: 500, y: 500, radius: null },
    options: { profile, ownerAgentId: 'agent-1' },
  });
  assert.ok(up2.warnings.some(w => w.code === 'POSITION_IGNORED'));

  const linkRes = applyUpsertLinkToDraft({
    draftCanvas,
    args: { from: 'b0', to: 'b1', kind: 'navigate', label: '进入列表', labelPosition: 0.5 },
  });
  assert.equal(linkRes.linkId, 'link-b0-b1');

  // 更新已有连线
  const linkRes2 = applyUpsertLinkToDraft({
    draftCanvas,
    args: { linkId: linkRes.linkId, from: 'b0', to: 'b1', label: '跳转列表' },
  });
  assert.equal(linkRes2.linkId, linkRes.linkId);

  // 级联删除分组（不传 cascade 拒绝，传 cascade: true 完整删除）
  assert.throws(() => applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args: { id: 'flow-1' } }));
  const rmRes = applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args: { id: 'flow-1', cascade: true } });
  assert.equal(rmRes.removedSectionIds.includes('flow-1'), true);
  assert.equal(rmRes.removedBoardIds.includes('b0'), true);
  assert.equal(rmRes.removedBoardIds.includes('b1'), true);
  assert.equal(rmRes.removedLinkIds.includes('link-b0-b1'), true);
});

test('[schema] canvas-batch-ops 收集、构建与 ETag 冲突重放 realignBatchLayoutDraft', () => {
  assert.throws(() => collectBatchMutationOps({}), /至少需要 1 项/);
  assert.throws(() => collectBatchMutationOps({ boards: ['not-obj'] }), /必须是对象/);
  assert.throws(() => collectBatchMutationOps({ ops: [{ tool: 123 }] }), /tool 与对象 args/);
  assert.throws(
    () => collectBatchMutationOps({ ops: Array.from({ length: MAX_BATCH_MUTATE_OPS + 1 }, () => ({ tool: 'upsert_link', args: {} })) }),
    /最多支持/,
  );

  const ops = collectBatchMutationOps({
    sections: [{ sectionId: 'sec-main', title: '核心流程', kind: 'flow', x: 0, y: 0, w: 1200, h: 900 }],
    boards: [
      { boardId: 'b-a', title: 'A页', parent: 'sec-main', source: { kind: 'placeholder' }, x: 40, y: 80 },
      { boardId: 'b-b', title: 'B页', parent: 'sec-main', after: 'b-a', source: { kind: 'placeholder' } },
    ],
    links: [{ from: 'b-a', to: 'b-b', label: '下一步' }],
    ops: [{ tool: 'remove', args: { id: 'b-old' } }],
  });
  assert.equal(ops.length, 5);

  const priorCanvas = {
    schema: 'miyoo/0',
    groups: [],
    pages: [],
    scenes: [{ id: 'b-old', title: '旧页', source: { kind: 'placeholder' } }],
    links: [],
  };
  const priorLayout = { schema: 'miyoo/0', nodes: { 'b-old': { x: 10, y: 10 } }, view: { focus: 'b-old' } };
  const draft = buildBatchMutationDraft({ priorCanvas, priorLayout, ops });
  assert.deepEqual(draft.applied, { sections: 1, boards: 2, links: 1, removed: 1 });
  assert.equal(draft.layoutChanged, true);

  // 模拟 layout 冲突后重放布局意图
  const latestLayout = { schema: 'miyoo/0', nodes: { 'b-old': { x: 99, y: 99 } }, view: { focus: 'b-old' } };
  const realigned = realignBatchLayoutDraft({
    latestCanvas: draft.draftCanvas,
    latestLayout,
    draft,
  });
  assert.equal(realigned.layoutChanged, true);
  assert.equal(realigned.draftLayout.nodes['b-old'], undefined);
  assert.ok(realigned.draftLayout.nodes['b-a']);
  assert.ok(realigned.draftLayout.nodes['b-b']);
  assert.equal(realigned.draftLayout.view?.focus, undefined);

  assert.throws(
    () => buildBatchMutationDraft({ priorCanvas, priorLayout, ops: [{ tool: 'unknown_tool', args: {} }] }),
    /不支持的操作工具/,
  );
});

test('[schema] canvas-plan-ops 规划校验、串行/并行排布与分叉行计算', () => {
  assert.throws(() => validatePlanItems([]), /不能为空/);
  assert.throws(() => validatePlanItems([{ boardId: '' }]), /缺少 boardId/);
  assert.throws(() => validatePlanItems([{ boardId: 'a' }, { boardId: 'a' }]), /重复/);
  assert.throws(() => validatePlanItems([{ boardId: 'a', after: 'b', x: 10 }]), /不能同时传入/);
  assert.throws(() => validatePlanItems([{ boardId: 'a', after: 'b', row: 1 }]), /不能同时传入/);
  assert.throws(() => validatePlanItems([{ boardId: 'a', after: 'a' }]), /不能指向当前画板自身/);
  assert.throws(() => validatePlanItems([{ boardId: 'a', branchOf: 'a' }]), /不能指向当前画板自身/);

  assert.match(buildPlanNextStepHint('sequential', []), /均已存在真实页面/);
  assert.match(buildPlanNextStepHint('parallel', ['b1', 'b2']), /并行模式/);
  assert.match(buildPlanNextStepHint('sequential', ['b1', 'b2']), /串行模式/);

  const containerStates = new Map();
  const rowState = resolvePlanContainerRowState(containerStates, 'g1', [
    { id: 's1', parent: 'g1' },
    { id: 's2', parent: 'g1' },
  ], { nodes: { s1: { x: 0, y: 100 }, s2: { x: 500, y: 1100 } } });
  assert.equal(rowState.rowIndexById.get('s1'), 0);
  assert.equal(rowState.rowIndexById.get('s2'), 1);
  recordPlanPlacedRow(rowState, 's3', 2100, 2);
  assert.equal(rowState.rowIndexById.get('s3'), 2);

  const priorCanvas = {
    schema: 'miyoo/0',
    groups: [],
    pages: [],
    scenes: [
      { id: 'existing-real', parent: 'flow-pay', title: '既有真实页', source: { kind: 'url', url: 'http://127.0.0.1:5173/pay' } },
      { id: 'existing-ph', parent: 'flow-pay', title: '既有空板', source: { kind: 'placeholder' } },
    ],
    links: [],
  };
  const priorLayout = {
    schema: 'miyoo/0',
    nodes: { 'existing-real': { x: 0, y: 0 }, 'existing-ph': { x: 450, y: 0 } },
  };
  const planned = buildPlanBoardsDraft({
    priorCanvas,
    priorLayout,
    args: {
      parent: 'flow-pay',
      parentTitle: '支付流程',
      parentKind: 'flow',
      mode: 'parallel',
      boards: [
        { boardId: 'existing-real', title: '不覆盖既有真实页' },
        { boardId: 'existing-ph', title: '复用占位板', x: 999, y: 999, context: { orientation: 'portrait' } },
        { boardId: 'step-1', title: '步骤1', after: 'existing-ph', device: 'phone', radius: 12, theme: 'dark' },
        { boardId: 'step-branch', title: '异常分支', branchOf: 'step-1' },
        { boardId: 'step-row2', title: '第二排', row: 2 },
        { boardId: 'step-explicit', title: '显式坐标', x: 1800, y: 120 },
      ],
    },
    options: { ownerAgentId: 'agent-plan' },
  });

  assert.equal(planned.layoutChanged, true);
  assert.ok(planned.buildingBoardIds.includes('step-1'));
  assert.ok(planned.buildingBoardIds.includes('step-branch'));
  assert.ok(!planned.buildingBoardIds.includes('existing-real'));
  assert.ok(planned.warnings.some(w => w.code === 'EXISTING_BOARD_PROTECTED'));
  assert.ok(planned.warnings.some(w => w.code === 'POSITION_IGNORED'));
  assert.deepEqual(planned.positions['step-explicit'], { x: 1800, y: 120 });
});

test('[schema] canvas-state-view 三级披露 summary/scene/full 与需求看板/组件库视图过滤', () => {
  const canvas = {
    schema: 'miyoo/0',
    title: '商城画布',
    iteration: 'shop-v2',
    groups: [
      { id: 'scene-shop', title: '商城主线', kind: 'flow', nav: true },
      { id: 'sec-pay', title: '支付子区', kind: 'section', parent: 'scene-shop' },
      { id: 'scene-empty', title: '空场景', kind: 'free', nav: true },
    ],
    pages: [{ id: 'pg-checkout', title: '结算页', parent: 'sec-pay' }],
    scenes: [
      { id: 'b-home', title: '首页', parent: 'scene-shop', source: { kind: 'url', service: 'web', path: '/' }, device: 'phone', radius: 12, theme: 'light', status: 'ready' },
      { id: 'b-pay', title: '支付', parent: 'pg-checkout', source: { kind: 'miniapp', entryPath: '/pages/pay' }, device: 'phone', 'x-agent-status': 'ready' },
    ],
    links: [{ id: 'l1', from: 'b-home', to: 'b-pay', kind: 'navigate', label: '去支付' }],
    identities: [{ id: 'vip', name: 'VIP用户' }],
  };
  const layout = { schema: 'miyoo/0', nodes: { 'b-home': { x: 0, y: 0 }, 'b-pay': { x: 480, y: 0 } } };
  const profile = { services: [{ id: 'web', label: '主站', proxy: true }] };

  assert.equal(resolveCanvasBoardGroupId(canvas, 'b-pay'), 'scene-shop');
  assert.equal(resolveCanvasBoardGroupId(canvas, 'missing'), null);

  const summary = buildScopedCanvasStateView({
    canvas, layout, profile, mockSummaries: [{ id: 'm1' }], scope: 'summary', etags: { canvas: 'e1' }, rev: 3,
  });
  assert.equal(summary.scope, 'summary');
  assert.equal(summary.iteration, 'shop-v2');
  assert.equal(summary.boardCount, 2);
  assert.deepEqual(summary.emptySceneIds, ['scene-empty']);
  assert.equal(summary.mocks.count, 1);

  assert.throws(() => buildScopedCanvasStateView({ canvas, layout, scope: 'scene' }), /sceneId 或 boardId/);
  const byScene = buildScopedCanvasStateView({ canvas, layout, scope: 'scene', sceneId: 'scene-shop' });
  assert.equal(byScene.boards.length, 2);
  assert.equal(byScene.links.length, 1);
  const byBoard = buildScopedCanvasStateView({ canvas, layout, scope: 'scene', boardId: 'b-home' });
  assert.equal(byBoard.boards.length, 2);

  const full = buildScopedCanvasStateView({ canvas, layout, scope: 'full', boardId: 'b-home', identitySummaries: [{ id: 'vip' }], mockSummaries: [{ id: 'm1' }] });
  assert.equal(full.boards.length, 1);
  assert.equal(full.identities.length, 1);

  const rbSummary = formatRequirementBoardView({
    board: { title: '看板' },
    metrics: { schemaVersion: 1, updatedAt: '2026-01-01T00:00:00Z', snapshots: [{ id: 's1', label: '基线', phase: 'baseline', capturedAt: '2026-01-01T00:00:00Z', kpis: [{}], charts: [] }] },
  });
  assert.equal(rbSummary.metrics.snapshotCount, 1);
  const rbSingle = formatRequirementBoardView({
    board: { title: '看板' },
    metrics: { schemaVersion: 1, updatedAt: '2026-01-01T00:00:00Z', snapshots: [{ id: 's1', label: '基线' }] },
    snapshotId: 's1',
  });
  assert.equal(rbSingle.snapshot?.id, 's1');

  const lib = {
    components: [
      { id: 'btn', name: 'Button', zhName: '按钮', category: 'action', summary: '主操作按钮', whenToUse: ['提交'], matchHints: { keywords: ['cta'] } },
      { id: 'tag', name: 'Tag', category: 'display', summary: '标签' },
    ],
  };
  const byQuery = filterComponentLibraryComponents({ library: lib, args: { query: 'cta', category: 'action' } });
  assert.equal(byQuery.filtered.length, 1);
  assert.equal(byQuery.toDigest(byQuery.filtered[0]).zhName, '按钮');
  const byIds = filterComponentLibraryComponents({ library: lib, args: { componentIds: ['tag'] } });
  assert.equal(byIds.wantFull, true);
  assert.equal(byIds.filtered.length, 1);
});

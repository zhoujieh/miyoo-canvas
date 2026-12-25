import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeElementLocatePan,
  nextSceneTitle,
  resolveAgentScene,
  resolveFirstBoardId,
  resolveInitialSceneId,
  resolveInlineRename,
  resolveRestoreSceneTarget,
  resolveSceneEntryById,
  resolveVisibleNavGroups,
} from '../../src/workspace/scene-navigation-model.mjs';
import {
  collectCspFrameOrigins,
  resolveDirectPromptNext,
  resolveNextSelectedBoardIds,
  shouldClearDirectPrompt,
} from '../../src/workspace/selection-mode-model.mjs';
import {
  resolveCanvasRestoreTarget,
  resolveEscapeInspectorPlan,
  resolveOverlayVisibilityAction,
  resolveScenePanelToggle,
} from '../../src/workspace/panel-toggles-model.mjs';
import {
  enrichChangeSheetAgents,
  resolveActiveTargetAgentId,
  resolveAssociatedBoardAgent,
  resolveBoardTargetAgentIdForSelection,
  resolveDispatchDecision,
  resolveGroupBoundAgentId,
  selectActiveChangeItems,
  selectElementDeliverableItemIds,
} from '../../src/workspace/agent-selection-model.mjs';
import { resolveDispatchTargetAgent } from '../../src/agents/agent-target.mjs';
import {
  addBoardIdToSet,
  collectAutoRefreshTargets,
  collectCurrentSceneRefreshTargets,
  collectSuppressedAnnotationBoardIds,
  filterRemainingPendingStyleItems,
  pickRefreshTargetSceneId,
  removeBoardIdFromSet,
} from '../../src/workspace/board-refresh-model.mjs';

test('scene-navigation-model: 初始场景优先级、默认画板与元素视口居中平移', () => {
  const entries = [{ id: 'flow-a', title: '流程 A' }, { id: 'flow-b', title: '流程 B' }];
  const model = {
    initialGroup: 'flow-a',
    scene: id => (id === 'flow-b' ? { boards: [{ id: 'b2' }, { id: 'b3' }] } : { boards: [{ id: 'b1' }] }),
    groupOf: boardId => (boardId === 'b2' || boardId === 'b3' ? 'flow-b' : 'flow-a'),
  };

  assert.equal(resolveInitialSceneId({
    requestedSceneId: 'flow-b',
    entries,
    resumeBoardId: 'b1',
    savedSceneId: 'flow-a',
    model,
  }), 'flow-b');

  assert.equal(resolveInitialSceneId({
    requestedSceneId: 'missing',
    entries,
    resumeBoardId: 'b2',
    savedSceneId: 'flow-b',
    model,
  }), 'flow-b');

  assert.equal(resolveInitialSceneId({
    requestedSceneId: null,
    entries,
    resumeBoardId: 'b2',
    savedSceneId: 'flow-a',
    model,
  }), 'flow-b');

  assert.equal(resolveInitialSceneId({
    requestedSceneId: null,
    entries,
    resumeBoardId: null,
    savedSceneId: null,
    model,
  }), 'flow-a');

  // 旧缓存 :overview 或已删除场景不在 entries 中时，回退到 model.initialGroup
  assert.equal(resolveInitialSceneId({
    requestedSceneId: null,
    entries,
    resumeBoardId: null,
    savedSceneId: ':overview',
    model,
  }), 'flow-a');

  assert.equal(resolveFirstBoardId({ boards: [{ id: 'b1' }, { id: 'b2' }] }, 'b2'), 'b2');
  assert.equal(resolveFirstBoardId({ boards: [{ id: 'b1' }, { id: 'b2' }] }, 'missing'), 'b1');
  assert.equal(resolveAgentScene({ boardId: 'b3', sceneId: 'flow-a' }, entries, model)?.id, 'flow-b');

  // 元素超出右边界时左移，元素比视口宽时居中，缺少尺寸时返回零偏移
  assert.deepEqual(computeElementLocatePan({
    elementRect: { x: 300, y: 100, w: 80, h: 40 },
    boardRect: { left: 100, top: 50, width: 400, height: 800 },
    viewport: { w: 400, h: 800 },
    bounds: { left: 0, right: 420, top: 0, bottom: 700 },
  }), { dx: -72, dy: 0 });

  assert.deepEqual(computeElementLocatePan({
    elementRect: { x: 0, y: 0, w: 500, h: 100 },
    boardRect: { left: 100, top: 50, width: 500, height: 100 },
    viewport: { w: 500, h: 100 },
    bounds: { left: 0, right: 400, top: 0, bottom: 400 },
  }), { dx: -150, dy: 0 });

  assert.deepEqual(computeElementLocatePan({ elementRect: null }), { dx: 0, dy: 0 });
});

test('scene-navigation-model: 规整平铺/分类导航分组与双击原位改名空值复原', () => {
  const mixed = [
    { id: 'empty', title: '空', items: [] },
    { id: 'flat', title: null, flat: true, items: [{ id: 'sec-1', title: '登录流程' }] },
    { id: 'flow', title: '用户使用场景', items: [{ id: 'sec-2', title: '结账' }] },
  ];
  assert.deepEqual(resolveVisibleNavGroups(mixed), [
    { id: 'flat', title: null, flat: true, items: [{ id: 'sec-1', title: '登录流程' }] },
    { id: 'flow', title: '用户使用场景', flat: false, items: [{ id: 'sec-2', title: '结账' }] },
  ]);
  assert.deepEqual(resolveVisibleNavGroups([]), []);

  // 原位改名：有效新名提交；空串、纯空格或未改动均复原原名且不提交
  assert.deepEqual(resolveInlineRename('  新名称  ', '登录流程'), { commit: true, value: '新名称' });
  assert.deepEqual(resolveInlineRename('', '登录流程'), { commit: false, value: '登录流程' });
  assert.deepEqual(resolveInlineRename('   \t\n ', '登录流程'), { commit: false, value: '登录流程' });
  assert.deepEqual(resolveInlineRename('登录流程', '登录流程'), { commit: false, value: '登录流程' });

  assert.equal(nextSceneTitle([]), '新场景');
  assert.equal(nextSceneTitle([{ title: '主场景' }]), '新场景');
  assert.equal(nextSceneTitle([{ title: '新场景' }]), '新场景 2');
  assert.equal(nextSceneTitle([{ title: '新场景' }, { title: '新场景 2' }]), '新场景 3');
});

test('[代理] selection-mode-model: 画板选区、直连提示保留/清除条件与初始 CSP 代理源提取', () => {
  assert.deepEqual(resolveNextSelectedBoardIds(['b1', 'b1', 'b2']), ['b1', 'b2']);
  assert.deepEqual(resolveNextSelectedBoardIds('b2', {
    currentSelectedIds: ['b1'],
    mode: 'preview',
    shiftKey: true,
  }), ['b1', 'b2']);
  assert.deepEqual(resolveNextSelectedBoardIds('b2', {
    currentSelectedIds: ['b1'],
    mode: 'edit',
    shiftKey: true,
  }), ['b2']);
  assert.deepEqual(resolveNextSelectedBoardIds(null), []);

  const busyPrompt = { boardId: 'b1', kind: 'loopback', busy: true };
  const idlePrompt = { boardId: 'b1', kind: 'loopback', busy: false };
  assert.equal(resolveDirectPromptNext({ prevPrompt: busyPrompt, nextPrompt: idlePrompt, boardId: 'b1' }), busyPrompt);
  assert.equal(resolveDirectPromptNext({ prevPrompt: busyPrompt, nextPrompt: null, boardId: 'b2' }), null);

  const boards = new Map([
    ['b1', { id: 'b1', source: { kind: 'url', url: 'http://localhost:3000/' } }],
    ['b2', { id: 'b2', source: { kind: 'url', service: 'web' } }],
  ]);
  assert.equal(shouldClearDirectPrompt({
    directPrompt: busyPrompt,
    boards,
    sceneBoards: [{ id: 'b1' }],
    frameReady: true,
  }), false);
  assert.equal(shouldClearDirectPrompt({
    directPrompt: idlePrompt,
    boards,
    sceneBoards: [{ id: 'b2' }],
    frameReady: false,
  }), true);
  assert.equal(shouldClearDirectPrompt({
    directPrompt: idlePrompt,
    boards,
    sceneBoards: [{ id: 'b1' }],
    frameReady: true,
  }), true);
  assert.equal(shouldClearDirectPrompt({
    directPrompt: { boardId: 'b2', busy: false },
    boards,
    sceneBoards: [{ id: 'b2' }],
    runtimeServices: new Map([['web', { id: 'web', proxy: true, origin: 'http://localhost:3000' }]]),
    frameReady: false,
  }), true);

  const origins = collectCspFrameOrigins([
    { id: 's1', proxy: true, proxyOrigin: 'http://127.0.0.1:4100' },
    { id: 's2', proxy: false, proxyOrigin: 'http://127.0.0.1:4200' },
    { id: 's3', proxy: true },
  ]);
  assert.deepEqual([...origins], ['http://127.0.0.1:4100']);
});

test('[撤销] panel-toggles-model: 场景栏开关、浮层动作、Escape 决策与撤销仲裁', () => {
  assert.deepEqual(resolveScenePanelToggle({ drawerLayout: true }), { kind: 'drawer' });
  assert.deepEqual(resolveScenePanelToggle({ drawerLayout: false, overlays: false, scenesExpanded: false }), {
    kind: 'desktop-show-workspace',
    nextExpanded: true,
  });
  assert.deepEqual(resolveScenePanelToggle({ drawerLayout: false, overlays: true, temporaryScenes: true, scenesExpanded: false }), {
    kind: 'desktop-set-expanded',
    nextExpanded: false,
  });
  assert.deepEqual(resolveScenePanelToggle({ drawerLayout: false, overlays: true, temporaryScenes: false, scenesExpanded: true }), {
    kind: 'desktop-set-expanded',
    nextExpanded: false,
  });

  assert.equal(resolveOverlayVisibilityAction({ temporaryScenes: true, drawerLayout: false }), 'hide-overlays');
  assert.equal(resolveOverlayVisibilityAction({ temporaryScenes: true, drawerLayout: true }), 'toggle-overlays');

  assert.deepEqual(resolveEscapeInspectorPlan({ changeSheetOpen: true, mode: 'preview' }), {
    action: 'close-change-sheet',
    handled: true,
  });
  assert.deepEqual(resolveEscapeInspectorPlan({ mode: 'preview', selectedCount: 2, inspectorOpen: true }), {
    action: 'clear-multi-selection',
    handled: true,
  });
  assert.deepEqual(resolveEscapeInspectorPlan({ mode: 'preview', selectedCount: 1, inspectorOpen: false }), {
    action: 'noop',
    handled: false,
  });
  assert.deepEqual(resolveEscapeInspectorPlan({ mode: 'edit', selectedCount: 1, inspectorOpen: true }), {
    action: 'exit-non-preview-mode',
    clearBoard: true,
    handled: true,
  });

  assert.equal(resolveCanvasRestoreTarget({ historyPending: true }), 'busy');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesPending: true }), 'boardMoves', '保存中撤销交给 boardMoves 排队执行');
  assert.equal(resolveCanvasRestoreTarget({ stylePending: true, boardMovesOrder: 5, historyOrder: 3 }), 'styles', '样式修改进行中撤销交给 styles 排队执行');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: undefined, hasStyleElement: true, mode: 'edit' }), 'styles');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: undefined, hasStyleElement: true, mode: 'preview' }), 'history');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: 5, historyOrder: 3 }), 'boardMoves');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: 2, historyOrder: 3 }), 'history');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: 5, historyOrder: 3, styleOrder: 7, hasStyleElement: true, mode: 'edit' }), 'styles', '编辑模式最新样式修改优先于更早的画板移动与属性历史');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: 5, historyOrder: 3, styleOrder: 7, mode: 'preview' }), 'styles', '退出编辑模式后最新样式修改仍按时间戳优先撤销/重做');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: 8, historyOrder: 3, styleOrder: 7, hasStyleElement: true, mode: 'edit' }), 'boardMoves', '更晚的画板移动仍优先撤销画板移动');
  assert.equal(resolveCanvasRestoreTarget({ boardMovesOrder: 5, historyOrder: 9, styleOrder: 7, hasStyleElement: true, mode: 'edit' }), 'history', '更晚的属性历史仍优先撤销属性历史');
});

test('agent-selection-model: 目标过滤、派单路由决策、元素可派发筛选与标题补充', () => {
  const wakeableAgents = [
    { agentId: 'a1', canWake: true, working: true, boardId: 'b1', sceneId: 'flow-a', agentType: 'claude' },
    { agentId: 'a2', canWake: true, working: false, boardId: 'b2', sceneId: 'flow-b', agentType: 'codex' },
  ];
  assert.equal(resolveActiveTargetAgentId('a2', wakeableAgents), 'a2');
  assert.equal(resolveActiveTargetAgentId('gone', wakeableAgents), null);

  const items = [
    { id: 'style:b1::.btn::color', kind: 'style', sceneId: 'b1', selector: '.btn', route: '/', status: 'pending' },
    { id: 'style:b1::.btn::bg', kind: 'style', sceneId: 'b1', selector: '.btn', route: '/other', status: 'pending' },
    { id: 'comment:c1', kind: 'comment', sceneId: 'b1', status: 'verified' },
    { id: 'comment:c2', kind: 'comment', sceneId: 'b2', status: 'pending', removedFromSource: true },
  ];
  assert.deepEqual(selectActiveChangeItems(items).map(i => i.id), [
    'style:b1::.btn::color',
    'style:b1::.btn::bg',
  ]);
  assert.deepEqual(selectElementDeliverableItemIds({
    items,
    sceneId: 'b1',
    selector: '.btn',
    route: '/',
  }), ['style:b1::.btn::color']);

  assert.equal(resolveDispatchDecision({
    sourceItems: items,
    itemIds: ['style:b1::.btn::color'],
    mergedAgents: wakeableAgents,
    wakeableAgents,
    requestedAgentId: 'a2',
  }).targetAgentId, 'a2');

  assert.equal(resolveDispatchDecision({
    sourceItems: [{ id: 'c', kind: 'comment', sceneId: 'b9', status: 'pending' }],
    mergedAgents: wakeableAgents,
    wakeableAgents,
  }).kind, 'pick');

  assert.equal(resolveDispatchDecision({
    sourceItems: items,
    mergedAgents: [],
    wakeableAgents: [],
    bindingSummary: { bound: true, explicit: true, agentId: 'legacy-1' },
  }).kind, 'notify_legacy');

  assert.equal(resolveDispatchDecision({
    sourceItems: items,
    mergedAgents: [],
    wakeableAgents: [],
  }).kind, 'no_agent');

  // 评论后现场新建/选定 Agent 时，即使 SSE 尚未把新会话推入 wakeableAgents，显式 explicitTargetAgentId 也必须直接派发，绝不误落修改单
  const freshlyLaunchedDecision = resolveDispatchDecision({
    sourceItems: [{ id: 'comment:a-new', kind: 'comment', sceneId: 'b1', status: 'pending' }],
    itemIds: ['comment:a-new'],
    mergedAgents: [],
    wakeableAgents: [],
    requestedAgentId: 'orca-new-1',
    explicitTargetAgentId: 'orca-new-1',
  });
  assert.equal(freshlyLaunchedDecision.kind, 'notify');
  assert.equal(freshlyLaunchedDecision.targetAgentId, 'orca-new-1');

  // 非显式（历史残留全局选中）且不在 wakeableAgents 中时，仍走 no_agent 回退修改单
  assert.equal(resolveDispatchDecision({
    sourceItems: [{ id: 'comment:a-new', kind: 'comment', sceneId: 'b1', status: 'pending' }],
    itemIds: ['comment:a-new'],
    mergedAgents: [],
    wakeableAgents: [],
    requestedAgentId: 'orca-stale-offline',
  }).kind, 'no_agent');

  const enriched = enrichChangeSheetAgents([{
    agentId: 'a1',
    boardId: 'b1',
    lastBoardId: 'b2',
    groupIds: ['flow-a', null],
  }], {
    entries: [{ id: 'flow-a', title: '流程 A' }, { id: 'flow-b', title: '流程 B' }],
    model: {
      groupOf: id => (id === 'b1' ? 'flow-a' : 'flow-b'),
      boards: new Map([['b1', { title: '首页' }], ['b2', { title: '详情页' }]]),
      scenes: [],
    },
  });
  assert.deepEqual(enriched[0], {
    agentId: 'a1',
    boardId: 'b1',
    lastBoardId: 'b2',
    groupIds: ['flow-a', null],
    boardTitle: '首页',
    sceneTitle: '流程 A',
    lastBoardTitle: '详情页',
    lastSceneTitle: '流程 B',
    boundSceneTitles: ['流程 A', '未分组'],
  });
});

test('board-refresh-model: 刷新集合引用稳定、抑制画板计算、目标画板与待发送样式过滤', () => {
  const initial = new Set(['b1']);
  assert.equal(addBoardIdToSet(initial, 'b1'), initial);
  const added = addBoardIdToSet(initial, 'b2');
  assert.deepEqual([...added], ['b1', 'b2']);
  assert.equal(removeBoardIdFromSet(added, 'missing'), added);
  assert.deepEqual([...removeBoardIdFromSet(added, 'b1')], ['b2']);

  const suppressed = collectSuppressedAnnotationBoardIds({
    refreshingBoardIds: new Set(['b-refresh']),
    agents: [
      { boardId: 'b-edit', action: 'editing' },
      { boardId: 'b-idle', action: 'idle' },
    ],
    changeItems: [
      { sceneId: 'b-notified', status: 'notified' },
      { boardId: 'b-acked', status: 'acked' },
      { sceneId: 'b-removed', status: 'notified', removedFromSource: true },
      { sceneId: 'b-pending', status: 'pending' },
    ],
  });
  assert.deepEqual([...suppressed].sort(), ['b-acked', 'b-edit', 'b-notified', 'b-refresh']);

  assert.equal(pickRefreshTargetSceneId({
    boardId: 'b-selected',
    sceneBoards: [{ id: 'b1' }, { id: 'b2' }],
    changeItems: [{ sceneId: 'b2', status: 'done' }],
  }), 'b-selected');
  assert.equal(pickRefreshTargetSceneId({
    boardId: null,
    sceneBoards: [{ id: 'b1' }, { id: 'b2' }],
    changeItems: [{ sceneId: 'b2', status: 'done' }],
  }), 'b2');
  assert.equal(pickRefreshTargetSceneId({
    boardId: null,
    sceneBoards: [{ id: 'b1' }, { id: 'b2' }],
    changeItems: [{ sceneId: 'b2', status: 'replied' }],
  }), 'b2');
  assert.equal(pickRefreshTargetSceneId({
    boardId: null,
    sceneBoards: [{ id: 'b1' }, { id: 'b2' }],
    changeItems: [{ sceneId: 'b2', status: 'acked', unifiedState: 'awaiting_verify' }],
  }), 'b2');
  assert.equal(pickRefreshTargetSceneId({
    boardId: null,
    sceneBoards: [{ id: 'b1' }, { id: 'b2' }],
    changeItems: [],
  }), 'b1');

  assert.deepEqual(filterRemainingPendingStyleItems([
    { id: '1', kind: 'style', sceneId: 'b1', status: 'pending', deliveredRevision: 0 },
    { id: '2', kind: 'style', sceneId: 'b1', status: 'pending', deliveredRevision: 0 },
    { id: '3', kind: 'style', sceneId: 'b1', status: 'pending', deliveredRevision: 1 },
    { id: '4', kind: 'comment', sceneId: 'b1', status: 'pending' },
    { id: '5', kind: 'style', sceneId: 'b2', status: 'pending', deliveredRevision: 0 },
  ], { sceneId: 'b1', excludedItemId: '1' }).map(i => i.id), ['2']);
});

test('board-refresh-model: 评论与共享样式进入 replied/done 时联动刷新同场景同服务画板、失效跨场景同服务快照且不误刷不同服务', () => {
  const sceneBoards = [
    { id: 'shop-home', source: { service: 'shop' } },
    { id: 'shop-detail', source: { service: 'shop' } },
    { id: 'admin-dash', source: { service: 'admin' } },
  ];
  const allBoards = new Map([
    ...sceneBoards.map(b => [b.id, b]),
    ['shop-cart', { id: 'shop-cart', source: { service: 'shop' } }],
    ['admin-users', { id: 'admin-users', source: { service: 'admin' } }],
  ]);

  // 1) 评论条目未显式携带 serviceId 时回退画板 source.service，刷新同场景同服务画板、失效其他场景同服务快照
  const fromComment = collectAutoRefreshTargets({
    newlyDoneItems: [{ id: 'comment:1', kind: 'comment', sceneId: 'shop-home', status: 'replied' }],
    sceneBoards,
    allBoards,
  });
  assert.deepEqual(fromComment.refreshBoardIds.sort(), ['shop-detail', 'shop-home']);
  assert.deepEqual(fromComment.invalidateSnapshotBoardIds, ['shop-cart']);

  // 2) 共享样式（rule / fallback）显式携带 serviceId 时同样联动同服务画板，不误刷 admin 服务
  const fromSharedStyle = collectAutoRefreshTargets({
    newlyDoneItems: [{ id: 'style:1', kind: 'style', scopeMode: 'rule', sceneId: 'shop-home', serviceId: 'shop', status: 'done' }],
    sceneBoards,
    allBoards,
  });
  assert.deepEqual(fromSharedStyle.refreshBoardIds.sort(), ['shop-detail', 'shop-home']);
  assert.deepEqual(fromSharedStyle.invalidateSnapshotBoardIds, ['shop-cart']);

  // 3) 非共享单元素样式仅刷新自身画板与 affectedScenes，不扩展到同服务其他画板
  const fromInlineStyle = collectAutoRefreshTargets({
    newlyDoneItems: [{ id: 'style:2', kind: 'style', scopeMode: 'inline', sceneId: 'shop-home', serviceId: 'shop', status: 'done' }],
    sceneBoards,
    allBoards,
  });
  assert.deepEqual(fromInlineStyle.refreshBoardIds, ['shop-home']);
  assert.equal(fromInlineStyle.invalidateSnapshotBoardIds.length, 0);
});

test('board-refresh-model: collectCurrentSceneRefreshTargets 仅刷新当前场景已挂载画板并失效未挂载快照', () => {
  const sceneBoards = [
    { id: 'shop-home' },
    { id: 'shop-detail' },
    { id: 'shop-cart' },
  ];
  const bridges = new Map([
    ['shop-home', { ready: true }],
    ['shop-detail', { ready: false }],
    ['other-scene-board', { ready: true }],
  ]);
  const targets = collectCurrentSceneRefreshTargets({ sceneBoards, bridges });
  assert.deepEqual(targets.refreshBoardIds, ['shop-home']);
  assert.deepEqual(targets.invalidateSnapshotBoardIds.sort(), ['shop-cart', 'shop-detail']);
  assert.equal(targets.refreshBoardIds.includes('other-scene-board'), false);
  assert.equal(targets.invalidateSnapshotBoardIds.includes('other-scene-board'), false);
});

test('agent-selection-model: 多会话跨场景切换时优先命中当前场景绑定会话、不弹选且不被旧场景全局选中覆盖', () => {
  const wakeableAgents = [
    { agentId: 'orca-flow', name: 'MiYoo · 购物主流程', canWake: true, groupIds: ['grp-shop'] },
    { agentId: 'orca-edge', name: 'MiYoo · 异常与边界', canWake: true, groupIds: ['grp-edge'] },
  ];
  const groupOf = boardId => (boardId === 'long-text' ? 'grp-edge' : (boardId === 'shop-home' ? 'grp-shop' : 'grp-unbound'));

  // 1) 切到新场景 grp-edge 时，全局同步目标命中 orca-edge；切到未绑定场景清空为 null
  assert.equal(resolveGroupBoundAgentId('grp-edge', wakeableAgents), 'orca-edge');
  assert.equal(resolveGroupBoundAgentId('grp-unbound', wakeableAgents), null);
  assert.equal(resolveGroupBoundAgentId(':overview', wakeableAgents), null);

  // 2) 即使残留旧场景全局选中 activeSelectedTargetAgentId = 'orca-flow'，
  //    新场景绑定画板 long-text 仍自动路由到 orca-edge，且 commentNeedsAgentPick 为 false
  const resolvedId = resolveBoardTargetAgentIdForSelection({
    boardId: 'long-text',
    selectedTargetByBoard: {},
    activeSelectedTargetAgentId: 'orca-flow',
    wakeableAgents,
    groupOf,
  });
  assert.equal(resolvedId, 'orca-edge');

  const explicitTarget = resolveDispatchTargetAgent({
    agents: wakeableAgents,
    selectedAgentId: resolvedId,
    sceneId: 'long-text',
    boardId: 'long-text',
    groupOf,
  });
  assert.equal(explicitTarget?.agentId, 'orca-edge');
  const commentNeedsAgentPick = wakeableAgents.length >= 2 && !explicitTarget;
  assert.equal(commentNeedsAgentPick, false);

  // 3) 若用户对该画板显式手动覆盖（selectedTargetByBoard），尊重单画板手动覆盖
  const overriddenId = resolveBoardTargetAgentIdForSelection({
    boardId: 'long-text',
    selectedTargetByBoard: { 'long-text': 'orca-flow' },
    activeSelectedTargetAgentId: 'orca-edge',
    wakeableAgents,
    groupOf,
  });
  assert.equal(overriddenId, 'orca-flow');

  // 4) 跨场景派单在无显式指定时走 split 拆批，不被旧全局选中覆盖
  const splitDecision = resolveDispatchDecision({
    sourceItems: [
      { id: 'i1', kind: 'comment', sceneId: 'shop-home', status: 'pending' },
      { id: 'i2', kind: 'comment', sceneId: 'long-text', status: 'pending' },
    ],
    mergedAgents: wakeableAgents,
    wakeableAgents,
    requestedAgentId: null,
    groupOf,
  });
  assert.equal(splitDecision.kind, 'notify');
  assert.equal(splitDecision.targetAgentId, null);
  assert.equal(splitDecision.resolution.mode, 'split');
});

test('#133 resolveAssociatedBoardAgent: 未关联场景绝不盲发给其他场景唯一在线会话，已绑定或手动指定则秒发', () => {
  const singleOtherSceneAgent = [
    { agentId: 'orca-flow', name: 'MiYoo · 购物主流程', canWake: true, groupIds: ['grp-shop'] },
  ];
  const groupOf = boardId => (boardId === 'shop-home' ? 'grp-shop' : (boardId === 'pay-page' ? 'grp-pay' : null));

  // 1) 切到未绑定会话的场景 grp-pay，即使其他场景 grp-shop 有唯一在线会话，也必须判定未关联（associated=false）
  const unboundNamed = resolveAssociatedBoardAgent({
    boardId: 'pay-page',
    agents: singleOtherSceneAgent,
    groupOf,
  });
  assert.equal(unboundNamed.associated, false);
  assert.equal(unboundNamed.agent, null);

  // 2) 未分组画板同样不盲发给已绑定其他场景 grp-shop 的唯一会话
  const unboundDefault = resolveAssociatedBoardAgent({
    boardId: 'free-board',
    agents: singleOtherSceneAgent,
    groupOf,
  });
  assert.equal(unboundDefault.associated, false);
  assert.equal(unboundDefault.agent, null);

  // 3) 同一未关联场景若用户为该画板显式手动指定会话，则视为已关联
  const manualOverride = resolveAssociatedBoardAgent({
    boardId: 'pay-page',
    selectedTargetByBoard: { 'pay-page': 'orca-flow' },
    agents: singleOtherSceneAgent,
    groupOf,
  });
  assert.equal(manualOverride.associated, true);
  assert.equal(manualOverride.agent?.agentId, 'orca-flow');

  // 4) 切回已绑定会话的场景 grp-shop，自动关联直接秒发
  const boundScene = resolveAssociatedBoardAgent({
    boardId: 'shop-home',
    agents: singleOtherSceneAgent,
    groupOf,
  });
  assert.equal(boundScene.associated, true);
  assert.equal(boundScene.agent?.agentId, 'orca-flow');

  // 5) 唯一无分组绑定的纯项目级 MCP 会话在无分组项目中仍可直接秒发
  const plainMcp = resolveAssociatedBoardAgent({
    boardId: 'free-board',
    agents: [{ agentId: 'mcp-claude', name: 'Claude', canWake: true }],
    groupOf: () => null,
  });
  assert.equal(plainMcp.associated, true);
  assert.equal(plainMcp.agent?.agentId, 'mcp-claude');

  // 6) 无任何在线会话时判定未关联，交由悬浮面板新建
  const noAgent = resolveAssociatedBoardAgent({
    boardId: 'pay-page',
    agents: [],
    groupOf,
  });
  assert.equal(noAgent.associated, false);
  assert.equal(noAgent.reason, 'no_agent');
});

test('scene-navigation-model: 撤销/重做跨场景切回返回场景对象（含全部场景），同场景不动且不触发定位 (#200)', () => {
  const entries = [
    { id: 'flow-a', title: '流程 A' },
    { id: 'flow-b', title: '流程 B' },
  ];
  const model = {
    boards: new Map([['b1', {}], ['b2', {}]]),
    groupOf: id => (id === 'b2' ? 'flow-b' : 'flow-a'),
  };

  assert.deepEqual(resolveSceneEntryById('flow-b', entries), { id: 'flow-b', title: '流程 B' });
  assert.deepEqual(resolveSceneEntryById(':overview', entries), { id: ':overview', title: '全部场景' });
  assert.equal(resolveSceneEntryById('missing', entries), null);
  assert.equal(resolveSceneEntryById(null, entries), null);

  // 同场景撤销/重做（即使带 focusTarget）不切场景
  assert.equal(resolveRestoreSceneTarget({
    command: { sceneScopeId: 'flow-a', focusTarget: { boardIds: ['b1'] } },
    currentId: 'flow-a',
    entries,
    sceneBoards: [{ id: 'b1' }],
    model,
  }), null);

  // 跨场景撤销/重做返回目标场景对象 { id, title }
  assert.deepEqual(resolveRestoreSceneTarget({
    command: { sceneScopeId: 'flow-b', focusTarget: { boardIds: ['b2'] } },
    currentId: 'flow-a',
    entries,
    sceneBoards: [{ id: 'b1' }],
    model,
  }), { id: 'flow-b', title: '流程 B' });

  // 跨场景切回全部场景 ':overview'
  assert.deepEqual(resolveRestoreSceneTarget({
    command: { sceneScopeId: ':overview', focusTarget: { boardIds: ['b2'] } },
    currentId: 'flow-a',
    entries,
    sceneBoards: [{ id: 'b1' }],
    model,
  }), { id: ':overview', title: '全部场景' });

  // 无 sceneScopeId 且目标画板不在当前场景时，按 model.groupOf 回查
  assert.deepEqual(resolveRestoreSceneTarget({
    command: { focusTarget: { boardIds: ['b2'] } },
    currentId: 'flow-a',
    entries,
    sceneBoards: [{ id: 'b1' }],
    model,
  }), { id: 'flow-b', title: '流程 B' });

  // 无 sceneScopeId 但目标画板已在当前场景时，不切场景
  assert.equal(resolveRestoreSceneTarget({
    command: { focusTarget: { boardIds: ['b1'] } },
    currentId: 'flow-a',
    entries,
    sceneBoards: [{ id: 'b1' }],
    model,
  }), null);

  // sceneScopeId 指向已删除场景时返回 null
  assert.equal(resolveRestoreSceneTarget({
    command: { sceneScopeId: 'deleted-scene', focusTarget: { boardIds: ['b1'] } },
    currentId: 'flow-a',
    entries,
    sceneBoards: [{ id: 'b1' }],
    model,
  }), null);
});

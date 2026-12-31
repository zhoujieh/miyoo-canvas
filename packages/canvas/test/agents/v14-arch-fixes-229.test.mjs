import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, createNodeBundlePlugin, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  PIN_PLACEMENTS,
  derivePinVisualState,
  deriveUnifiedAvatarPins,
  resolveItemWorldPoint,
} from '../../src/review/unified-avatar-pin-model.mjs';
import {
  createCompanionStreamStore,
  isAskVisibleForScene,
} from '../../src/agents/companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  createCompanionEntryState,
  isCompanionDirtyLocked,
} from '../../src/agents/companion-entry-model.mjs';

test('[业务] #229 P0-3：deriveUnifiedAvatarPins 五维匹配 hasPendingAsk 且活跃光标不隐藏待拍板钉', () => {
  const baseItems = [
    { id: 'it-anchor', kind: 'comment', sceneId: 'b-1', anchorId: 'anc_1', status: 'notified' },
    { id: 'it-board', kind: 'prompt', sceneId: 'b-2', status: 'notified' },
    { id: 'it-agent', kind: 'prompt', sceneId: 'b-3', status: 'notified', handledBy: 'ag-3' },
    { id: 'it-item', kind: 'style', sceneId: 'b-4', selector: '.btn', status: 'notified' },
    { id: 'it-turn', kind: 'prompt', sceneId: 'b-5', turnId: 'turn_5', status: 'notified' },
  ];
  const activeAgents = baseItems.map((it, idx) => ({
    agentId: `ag-${idx + 1}`,
    action: 'editing',
    itemId: it.id,
  }));
  const askUserQueue = [
    { askId: 'a1', status: 'pending', anchorId: 'anc_1' },
    { askId: 'a2', status: 'pending', boardId: 'b-2' },
    { askId: 'a3', status: 'pending', agentId: 'ag-3' },
    { askId: 'a4', status: 'pending', itemId: 'it-item' },
    { askId: 'a5', status: 'pending', turnId: 'turn_5' },
  ];

  const pins = deriveUnifiedAvatarPins({
    changeItems: baseItems,
    activeAgents,
    askUserQueue,
    suppressedBoardIds: new Set(['b-1', 'b-2', 'b-3', 'b-4', 'b-5']),
  });

  assert.equal(pins.length, 5);
  for (const pin of pins) {
    assert.equal(pin.hasPendingAsk, true, `pin ${pin.id} should have hasPendingAsk=true`);
    assert.deepEqual(derivePinVisualState(pin), { mode: 'avatar-ip', status: 'needs-you' });
  }
});

test('[业务] #229 P0-3：CompanionEntrySurface 与 CompanionSessionCard 按场景严格过滤 askUserQueue 防串台', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const store = createCompanionStreamStore();
  store.applyAskUserEvent({
    type: 'created',
    ask: {
      askId: 'ask_scene_a',
      question: '场景 A 专属拍板问题',
      options: [{ id: 'a', label: '选 A' }],
      sceneId: 'scene-a',
      boardId: 'board-a',
      agentId: 'agent-a',
      turnId: 'turn_a',
    },
  });

  // 纯函数判定
  const ask = store.getSnapshot().askUserQueue[0];
  assert.equal(isAskVisibleForScene(ask, { sceneId: 'scene-a', sceneBoardIds: ['board-a'], agentId: 'agent-x' }), true);
  assert.equal(isAskVisibleForScene(ask, { sceneId: 'scene-b', sceneBoardIds: ['board-a'], agentId: 'agent-x' }), true);
  assert.equal(isAskVisibleForScene(ask, { sceneId: 'scene-b', sceneBoardIds: ['board-b'], agentId: 'agent-a' }), true);
  assert.equal(isAskVisibleForScene(ask, { sceneId: 'scene-b', sceneBoardIds: ['board-b'], agentId: 'agent-b' }), false);

  // 场景 B 的 Pill 与 SessionCard 不得显示场景 A 的拍板
  const anchor = {
    kind: COMPANION_ANCHOR_KINDS.BOARD,
    boardId: 'board-b',
    rect: { left: 400, top: 120, width: 390, height: 500 },
  };
  const pillBHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor }),
    dispatch: () => {},
    sceneId: 'scene-b',
    sceneBoardIds: ['board-b'],
    targetAgent: { agentId: 'agent-b', name: 'B' },
    viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
    store,
  }));
  assert.doesNotMatch(pillBHtml, /data-has-ask="true"/);
  assert.doesNotMatch(pillBHtml, /data-status="needs-you"/);

  const cardBHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-b',
    sceneBoardIds: ['board-b'],
    activeSession: { agentId: 'agent-b', name: 'B' },
    store,
  }));
  assert.doesNotMatch(cardBHtml, /data-testid="companion-ask-user-card"/);
  assert.doesNotMatch(cardBHtml, /场景 A 专属拍板问题/);

  // 场景 A 正常点亮并展示
  const cardAHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-a',
    sceneBoardIds: ['board-a'],
    activeSession: { agentId: 'agent-a', name: 'A' },
    store,
  }));
  assert.match(cardAHtml, /data-testid="companion-ask-user-card"/);
  assert.match(cardAHtml, /场景 A 专属拍板问题/);
});

test('[业务] #229 P0-3：ask-user 空 snapshot 清空队列并解除 isCompanionDirtyLocked 锁焦', () => {
  const store = createCompanionStreamStore();
  store.applyAskUserEvent({
    type: 'created',
    ask: { askId: 'ask_stale', question: '已过期拍板', sceneId: 'scene-a', options: [{ id: '1', label: '确定' }] },
  });
  assert.equal(store.getSnapshot().askUserQueue.length, 1);
  assert.equal(isCompanionDirtyLocked({ hasPendingAskUser: true }), true);

  store.applyAskUserEvent({ type: 'snapshot', pending: [] });
  assert.deepEqual(store.getSnapshot().askUserQueue, []);
  assert.equal(isCompanionDirtyLocked({ hasPendingAskUser: false }), false);
});

test('[业务] #229 P1-1：自由画布 worldPoint 独立存储、:overview 切场景不消失且不被 clamp 到 (1, 1)', () => {
  const itemNew = {
    id: 'prompt:free-1',
    kind: 'prompt',
    sceneId: ':overview',
    targetType: 'scene',
    worldPoint: { x: 1850, y: 920 },
    status: 'done',
  };
  assert.deepEqual(resolveItemWorldPoint(itemNew), { x: 1850, y: 920 });

  // 从 :overview 切到 scene-a 仍可见，且 worldPoint 不被写入 point / 不被 clamp
  const pins = deriveUnifiedAvatarPins({
    changeItems: [itemNew],
    currentSceneId: 'scene-a',
  });
  assert.equal(pins.length, 1);
  assert.equal(pins[0].placement, PIN_PLACEMENTS.CANVAS);
  assert.equal(pins[0].sceneId, ':overview');
  assert.deepEqual(pins[0].worldPoint, { x: 1850, y: 920 });
  assert.equal(pins[0].point, null);

  // 兼容旧数据：仅带 targetType='scene' + point
  const legacyItem = {
    id: 'prompt:free-legacy',
    kind: 'prompt',
    sceneId: 'scene-a',
    targetType: 'scene',
    point: { x: 420, y: 260, space: 'world' },
    status: 'done',
  };
  const legacyPins = deriveUnifiedAvatarPins({
    changeItems: [legacyItem],
    currentSceneId: 'scene-a',
  });
  assert.equal(legacyPins.length, 1);
  assert.equal(legacyPins[0].placement, PIN_PLACEMENTS.CANVAS);
  assert.deepEqual(legacyPins[0].worldPoint, { x: 420, y: 260 });
  assert.deepEqual(legacyPins[0].point, { x: 420, y: 260, space: 'world' });
});

test('[业务] #229 P1-2：applyThreadStreamEvent 收到 done 并合入 turnsByScene 后立即清理 streamingByTurn', () => {
  const scheduled = [];
  const store = createCompanionStreamStore({
    scheduleFrame: cb => {
      scheduled.push(cb);
      return scheduled.length;
    },
    cancelFrame: () => {},
  });

  store.applyThreadStreamEvent({
    turnId: 'turn_done_1',
    sceneGroupId: 'scene-1',
    sessionId: 'sess-1',
    text: '正在修改…',
    status: 'streaming',
  });
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  assert.equal(store.getSnapshot().streamingByTurn.turn_done_1?.text, '正在修改…');

  store.applyThreadStreamEvent({
    turnId: 'turn_done_1',
    sceneGroupId: 'scene-1',
    sessionId: 'sess-1',
    text: '已修改完成',
    status: 'done',
  });
  // 如果有挂起 rAF 也刷新一次，绝不能死灰复燃
  while (scheduled.length) scheduled.shift()();
  assert.equal(store.getSnapshot().streamingByTurn.turn_done_1, undefined);
  const turns = store.getSnapshot().turnsByScene['scene-1'];
  assert.equal(turns.length, 1);
  assert.equal(turns[0].status, 'replied');
  assert.equal(turns[0].replyExcerpt, '已修改完成');
});

test('[业务] #229 P1-2：CompanionEntrySurface Render 阶段零同步 DOM 测量，layoutSnapshot 由 rAF 采集', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { observeWorkspaceChrome } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 注入毒丸 document：若 Render 期间同步调用 querySelector/querySelectorAll/getBoundingClientRect 直接报错
  const prevDoc = globalThis.document;
  let domQueriesDuringRender = 0;
  globalThis.document = {
    querySelector: () => { domQueriesDuringRender += 1; throw new Error('禁止 Render 期同步调用 querySelector'); },
    querySelectorAll: () => { domQueriesDuringRender += 1; throw new Error('禁止 Render 期同步调用 querySelectorAll'); },
  };
  try {
    const store = createCompanionStreamStore();
    const html = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
      state: createCompanionEntryState({
        phase: COMPANION_STATES.COMPOSER,
        anchor: {
          kind: COMPANION_ANCHOR_KINDS.BOARD,
          boardId: 'b-1',
          rect: { left: 320, top: 140, width: 390, height: 500 },
        },
      }),
      dispatch: () => {},
      sceneId: 'scene-1',
      layoutSnapshot: {
        viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
        chromeRects: { inspectorRect: null, toolbarRect: null, leftPanelRect: null, bottomBarRect: null },
        liveObstacles: [],
        cameraMoving: false,
      },
      store,
    }));
    assert.match(html, /data-testid="companion-entry-composer"/);
    assert.equal(domQueriesDuringRender, 0);
  } finally {
    globalThis.document = prevDoc;
  }

  // 验证 observeWorkspaceChrome 在单帧 rAF 回调中采集 snapshot
  const frames = [];
  const snapshots = [];
  const mutCallbacks = [];
  const plane = {
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }),
    querySelector: () => null,
  };
  const dispose = observeWorkspaceChrome({
    plane,
    win: { addEventListener: () => {}, removeEventListener: () => {} },
    getAnchor: () => ({ kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-1' }),
    onRemeasure: info => snapshots.push(info),
    MutationObserverCtor: class {
      constructor(cb) { mutCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    },
    ResizeObserverCtor: null,
    scheduleFrame: cb => { frames.push(cb); return frames.length; },
    cancelFrame: () => {},
  });
  mutCallbacks[0]([]);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(snapshots.length, 1);
  assert.ok(snapshots[0].snapshot);
  assert.ok('chromeRects' in snapshots[0].snapshot);
  assert.ok(Array.isArray(snapshots[0].snapshot.liveObstacles));
  dispose();
});

test('[业务] #229 P1-2：useCanvasReview 统一收敛 board-element 与 free-canvas 草稿、停泊与文本同步', async () => {
  const states = [];
  const stateRef = { idx: 0 };
  const fakeReact = {
    useState(init) {
      const i = stateRef.idx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
    },
    useRef(init) {
      const i = stateRef.idx++;
      if (!(i in states)) states[i] = { current: init };
      return states[i];
    },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useEffect() {},
  };

  // 用 esbuild 注入 fake React 以在 Node 单测中驱动 Hook 状态机
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/review/canvas-review.jsx'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    jsx: 'automatic',
    plugins: [
      {
        name: 'fake-react',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, args => (
            args.importer && /src\/review\/(canvas-review|review-attachments(?:-model)?)\.(?:jsx|mjs)$/.test(args.importer)
              ? { path: 'react', namespace: 'fake-react' }
              : null
          ));
          build.onLoad({ filter: /.*/, namespace: 'fake-react' }, () => ({
            contents: `
              export const useState = (...a) => globalThis.__FAKE_REACT_229__.useState(...a);
              export const useRef = (...a) => globalThis.__FAKE_REACT_229__.useRef(...a);
              export const useMemo = (...a) => globalThis.__FAKE_REACT_229__.useMemo(...a);
              export const useCallback = (...a) => globalThis.__FAKE_REACT_229__.useCallback(...a);
              export const useEffect = (...a) => globalThis.__FAKE_REACT_229__.useEffect(...a);
              export const useLayoutEffect = (...a) => globalThis.__FAKE_REACT_229__.useEffect(...a);
              export const useSyncExternalStore = (_s, get) => get();
              export const Suspense = ({ children }) => children;
              export const lazy = fn => fn;
              export default globalThis.__FAKE_REACT_229__;
            `,
            loader: 'js',
          }));
        },
      },
      createNodeBundlePlugin({ shimReactDom: true }),
    ],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`;
  globalThis.__FAKE_REACT_229__ = fakeReact;
  try {
    const mod = await import(modUrl);
    const runHook = () => {
      stateRef.idx = 0;
      return mod.useCanvasReview({
        data: { annotations: { items: [] }, etags: { annotations: 'e1' }, runtime: { serverMode: 'local', canWriteAnnotation: true, canCollaborateAgent: true } },
        storage: null,
        patchDocument: async () => ({ ok: true }),
        selectBoard: () => {},
        boards: new Map([['b-1', { id: 'b-1', title: '首页', device: { w: 390, h: 844 } }]]),
        bridges: new Map(),
        mode: 'comment',
        selected: 'b-1',
        currentSceneTabId: ':overview',
      });
    };

    let api = runHook();
    assert.equal(typeof api.openFreeDraft, 'function');
    assert.equal(typeof api.discardFreeDraft, 'function');

    // 创建自由画布草稿 → 填字 → 切到画板元素评论自动停泊自由画布草稿
    api.openFreeDraft({ worldPoint: { x: 1200, y: 640 }, sceneId: ':overview' });
    api = runHook();
    assert.equal(api.draft?.targetKind, 'free-canvas');
    assert.deepEqual(api.draft?.worldPoint, { x: 1200, y: 640 });

    api.setContent('在空白处新建一个登录页');
    api = runHook();
    assert.equal(api.draft?.text, '在空白处新建一个登录页');

    api.add({ id: 'b-1', title: '首页', device: { w: 390, h: 844 } }, { x: 0.5, y: 0.5 });
    api = runHook();
    assert.equal(api.draft?.targetKind, 'board-element');
    assert.equal(api.parked.length, 1);
    assert.equal(api.parked[0].targetKind, 'free-canvas');
    assert.equal(api.parked[0].text, '在空白处新建一个登录页');

    // 恢复停泊自由草稿 → 不报错且不切画板
    api.resume(api.parked[0]);
    api = runHook();
    assert.equal(api.draft?.targetKind, 'free-canvas');
    assert.equal(api.draft?.text, '在空白处新建一个登录页');
    assert.equal(api.parked.length, 0);

    // 提交成功后 discard 不停泊
    api.discardFreeDraft();
    api = runHook();
    assert.equal(api.draft, null);
    assert.equal(api.parked.length, 0);
  } finally {
    delete globalThis.__FAKE_REACT_229__;
  }
});

test('[业务] #229 P1-3 & P2-2：resolveRestoreTrustDomain 纵深读取条目自身信任域，buildFreeCanvasPromptPayload 分离 worldPoint', async () => {
  const mod = await loadBundledModule('src/agents/use-companion-workspace.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // P2-2: 纵深防御——本地模式下若条目或锚点本身标了 public，仍强制传 'public'
  assert.equal(mod.resolveRestoreTrustDomain({ 'x-trust-domain': 'public', anchor: { 'x-trust-domain': 'local' } }, { isPublicReview: false }), 'public');
  assert.equal(mod.resolveRestoreTrustDomain({ anchor: { 'x-trust-domain': 'public' } }, { isPublicReview: false }), 'public');
  assert.equal(mod.resolveRestoreTrustDomain({ trustDomain: 'public' }, { isPublicReview: false }), 'public');
  assert.equal(mod.resolveRestoreTrustDomain({ anchor: { 'x-trust-domain': 'local' } }, { isPublicReview: true }), 'public');
  assert.equal(mod.resolveRestoreTrustDomain({ anchor: { 'x-trust-domain': 'local' } }, { isPublicReview: false }), 'local');

  // P1-1: 自由画布提交载荷绝不借壳 scene.boards[0].id，也绝不把世界坐标塞进 point
  const overviewPayload = mod.buildFreeCanvasPromptPayload({
    text: '新增设置页',
    anchor: { sceneId: ':overview', worldPoint: { x: 1850.4, y: 920.6 } },
    currentSceneId: ':overview',
    currentSceneTitle: '全部画板',
    skills: ['design-review'],
  });
  assert.equal(overviewPayload.sceneId, ':overview');
  assert.deepEqual(overviewPayload.worldPoint, { x: 1850, y: 921 });
  assert.equal('point' in overviewPayload, false);

  // P1-3: 入单后若缓存有 cropRef 且服务端条目缺失，触发补发 attachAnchorCrop
  const attached = [];
  const store = createCompanionStreamStore();
  store.setAnchorCrop('anc_race_1', { id: 'crop_1', url: '/api/anchor-crops/crop_1' });
  const didAttach = mod.ensureAnchorCropAttached({
    anchorId: 'anc_race_1',
    created: { id: 'prompt:1', anchor: { anchorId: 'anc_race_1' } },
    store,
    attachAnchorCrop: payload => attached.push(payload),
  });
  assert.equal(didAttach, true);
  assert.deepEqual(attached, [{ anchorId: 'anc_race_1', cropRef: { id: 'crop_1', url: '/api/anchor-crops/crop_1' } }]);

  // 服务端已绑定 cropRef 则不重复补发
  const skipped = mod.ensureAnchorCropAttached({
    anchorId: 'anc_race_1',
    created: { id: 'prompt:2', anchor: { anchorId: 'anc_race_1', cropRef: { id: 'crop_1' } } },
    store,
    attachAnchorCrop: payload => attached.push(payload),
  });
  assert.equal(skipped, false);
  assert.equal(attached.length, 1);
});

test('[业务] #229 返修 P1：deriveUnifiedAvatarPins 补读 ask.sceneId 且 pin.anchorId 仅存裸锚点 ID', () => {
  // 1) ask 仅携带 sceneId（自由画布 :overview 或分组 orders）→ 正确点亮 needs-you
  const pins = deriveUnifiedAvatarPins({
    changeItems: [
      { id: 'p-free', kind: 'prompt', sceneId: ':overview', anchorId: 'anc_free_1', targetType: 'scene', worldPoint: { x: 100, y: 200 }, status: 'notified' },
      { id: 'p-board', kind: 'prompt', sceneId: 'order_list', status: 'notified' },
      { id: 'p-sec', kind: 'prompt', sceneId: 'sec_orders', targetType: 'section', status: 'notified' },
    ],
    sectionIds: new Set(['sec_orders']),
    askUserQueue: [
      { askId: 'ask-overview', status: 'pending', sceneId: ':overview' },
      { askId: 'ask-sec', status: 'pending', sceneId: 'sec_orders' },
    ],
    currentSceneId: 'orders',
  });

  const freePin = pins.find(p => p.placement === PIN_PLACEMENTS.CANVAS);
  const boardPin = pins.find(p => p.placement === PIN_PLACEMENTS.BOARD);
  const secPin = pins.find(p => p.placement === PIN_PLACEMENTS.SECTION);
  assert.equal(freePin?.hasPendingAsk, true, '自由画布钉必须通过 ask.sceneId 点亮 needs-you');
  assert.equal(secPin?.hasPendingAsk, true, '分组钉必须通过 ask.sceneId 点亮 needs-you');
  assert.equal(freePin?.anchorId, 'anc_free_1', '自由画布钉 pin.anchorId 必须为裸锚点 ID，不得带 canvas: 前缀');
  assert.equal(boardPin?.anchorId, null, '无显式 anchorId 的画板钉 pin.anchorId 应为 null，不得带 board: 前缀');
  assert.equal(secPin?.anchorId, null, '无显式 anchorId 的分组钉 pin.anchorId 应为 null，不得带 section: 前缀');

  // 2) ask.sceneId 匹配 currentSceneId
  const pinsByCurrent = deriveUnifiedAvatarPins({
    changeItems: [{ id: 'p-b2', kind: 'prompt', sceneId: 'order_detail', status: 'notified' }],
    askUserQueue: [{ askId: 'ask-cur', status: 'pending', sceneId: 'orders' }],
    currentSceneId: 'orders',
  });
  assert.equal(pinsByCurrent[0]?.hasPendingAsk, true, 'ask.sceneId 匹配 currentSceneId 时应点亮 needs-you');
});

test('[业务] #229 返修 P2：useCanvasData 在建立新 EventSource 前同步 reset，不误清新抵达的 ask-user 快照，且 failed 终态清理 streamingByTurn', async () => {
  const effects = [];
  const stateRef = { slots: [], idx: 0 };
  const fakeReact = {
    useState(init) {
      const i = stateRef.idx++;
      if (!(i in stateRef.slots)) stateRef.slots[i] = typeof init === 'function' ? init() : init;
      return [stateRef.slots[i], v => { stateRef.slots[i] = typeof v === 'function' ? v(stateRef.slots[i]) : v; }];
    },
    useRef(init) {
      const i = stateRef.idx++;
      if (!(i in stateRef.slots)) stateRef.slots[i] = { current: init };
      return stateRef.slots[i];
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect(fn) { effects.push(fn); },
  };
  const built = await buildAndStop({
    entryPoints: ['src/canvas/canvas-data.jsx'],
    absWorkingDir: canvasRoot,
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [
      {
        name: 'fake-react-canvas-data',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'fake-react-cd' }));
          build.onLoad({ filter: /.*/, namespace: 'fake-react-cd' }, () => ({
            contents: `
              export const useState = (...a) => globalThis.__FAKE_REACT_CD__.useState(...a);
              export const useRef = (...a) => globalThis.__FAKE_REACT_CD__.useRef(...a);
              export const useMemo = (...a) => globalThis.__FAKE_REACT_CD__.useMemo(...a);
              export const useCallback = (...a) => globalThis.__FAKE_REACT_CD__.useCallback(...a);
              export const useEffect = (...a) => globalThis.__FAKE_REACT_CD__.useEffect(...a);
              export const useSyncExternalStore = (_s, get) => get();
              export default globalThis.__FAKE_REACT_CD__;
            `,
            loader: 'js',
          }));
          build.onResolve({ filter: /companion-stream-store\.mjs$/ }, () => ({ path: 'store', namespace: 'fake-store-cd' }));
          build.onLoad({ filter: /.*/, namespace: 'fake-store-cd' }, () => ({
            contents: 'export const companionStreamStore = globalThis.__TEST_COMPANION_STORE__;',
            loader: 'js',
          }));
        },
      },
      createNodeBundlePlugin({ shimReactDom: true }),
    ],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`;
  const orderLog = [];
  const origEventSource = globalThis.EventSource;
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  let lastEs = null;
  globalThis.__FAKE_REACT_CD__ = fakeReact;
  globalThis.window = { location: { pathname: '/proj-b/', origin: 'http://127.0.0.1:47631', href: 'http://127.0.0.1:47631/proj-b/' } };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ scope: 'proj-b', etags: {} }) });
  globalThis.EventSource = class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      lastEs = this;
      orderLog.push('new-eventsource');
    }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    close() {}
  };
  try {
    const testStore = createCompanionStreamStore();
    globalThis.__TEST_COMPANION_STORE__ = testStore;
    const mod = await import(modUrl);
    // 预置旧项目的拍板快照，再监听 reset 调用顺序
    testStore.applyAskUserEvent({ type: 'snapshot', pending: [{ askId: 'old-ask', question: '旧项目' }] });
    const origReset = testStore.reset;
    testStore.reset = () => {
      orderLog.push('store-reset');
      return origReset();
    };
    mod.useCanvasData();
    const cleanups = effects.map(fn => fn()).filter(Boolean);
    assert.ok(orderLog.indexOf('store-reset') >= 0, '必须调用 companionStreamStore.reset()');
    assert.ok(orderLog.indexOf('store-reset') < orderLog.indexOf('new-eventsource'), 'reset 必须发生在建立新 EventSource 之前');
    assert.equal(testStore.getSnapshot().askUserQueue.length, 0, '旧项目拍板应在建连前清空');

    // 模拟新项目 SSE 立即推来 ask-user snapshot（早于 /api/canvas 返回）
    lastEs.listeners.get('ask-user')?.({ data: JSON.stringify({ type: 'snapshot', pending: [{ askId: 'new-ask', question: '新项目拍板' }] }) });
    assert.deepEqual(testStore.getSnapshot().askUserQueue.map(a => a.askId), ['new-ask']);
    for (const fn of cleanups) fn();
  } finally {
    delete globalThis.__FAKE_REACT_CD__;
    delete globalThis.__TEST_COMPANION_STORE__;
    globalThis.EventSource = origEventSource;
    globalThis.fetch = origFetch;
    globalThis.window = origWindow;
  }

  // failed 终态事件必须收敛 turnsByScene 并清理 streamingByTurn
  const scheduled = [];
  const store = createCompanionStreamStore({
    scheduleFrame: cb => { scheduled.push(cb); return scheduled.length; },
    cancelFrame: () => {},
  });
  store.applyThreadStreamEvent({ turnId: 't_fail', sceneGroupId: 'orders', text: '生成中…', status: 'streaming' });
  while (scheduled.length) scheduled.shift()();
  assert.ok(store.getSnapshot().streamingByTurn.t_fail);

  store.applyThreadStreamEvent({ turnId: 't_fail', sceneGroupId: 'orders', text: '发送失败已回滚', status: 'failed' });
  while (scheduled.length) scheduled.shift()();
  assert.equal(store.getSnapshot().streamingByTurn.t_fail, undefined, 'failed 终态必须清理 streamingByTurn');
  assert.equal(store.getSnapshot().turnsByScene.orders?.[0]?.status, 'failed');
});

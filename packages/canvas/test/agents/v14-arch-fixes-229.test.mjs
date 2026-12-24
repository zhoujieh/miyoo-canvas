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
  const { observeCompanionPlaneLayout } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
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

  // 验证 observeCompanionPlaneLayout 在单帧 rAF 回调中采集 snapshot
  const frames = [];
  const snapshots = [];
  const mutCallbacks = [];
  const plane = {
    hasAttribute: () => false,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const dispose = observeCompanionPlaneLayout({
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
  mutCallbacks[0]();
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
            args.importer && /src\/review\/(canvas-review|review-attachments)\.jsx$/.test(args.importer)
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

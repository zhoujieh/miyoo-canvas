import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import {
  ANCHOR_PLACEMENTS,
  BOARD_CORNER_PIN_OFFSET,
  BOARD_OFFSCREEN_PIN_OFFSET,
  PIN_DROP_CENTER_OFFSET,
  SECTION_TITLE_PIN_GAP_PX,
  createBoardAnchorCache,
  createBridgeAnchorHub,
  createCanvasAnchorStore,
  projectBoardRectToScreen,
  projectWorldToScreen,
  resolveBoardContentWorldRect,
  resolveElementWorldBox,
} from '../../src/canvas/canvas-anchor-store.mjs';

test('[业务] canvas-anchor-store：syncScene 聚合 model、layout 与 scene 预览画板及分组坐标', () => {
  const store = createCanvasAnchorStore();
  let notifications = 0;
  const unsub = store.subscribe(() => { notifications += 1; });

  const model = {
    boards: new Map([
      ['b-home', { id: 'b-home', x: 100, y: 80, w: 390, h: 844, title: '首页', device: { w: 390, h: 844, bottom: 34 } }],
      ['b-detail', { id: 'b-detail', title: '详情', device: { w: 390, h: 844, bottom: 34 } }],
    ]),
    sections: new Map([
      ['sec-main', { id: 'sec-main', title: '主流程', frame: { x: 60, y: 20, w: 960, h: 960, empty: false } }],
    ]),
  };
  const layout = {
    nodes: {
      'b-detail': { x: 650, y: 80, w: 390, h: 844 },
    },
  };
  const scene = {
    boards: [
      // 模拟拖动预览覆盖 b-home 坐标
      { id: 'b-home', x: 220, y: 120, w: 390, h: 844, title: '首页', device: { w: 390, h: 844, bottom: 34 } },
    ],
    captions: [
      { id: 'sec-main', type: 'group', kind: 'section', title: '主流程', frame: { x: 180, y: 60, w: 960, h: 960, empty: false } },
    ],
    elements: [
      { id: 'el-note', kind: 'text', x: 40, y: 40, w: 120, h: 32 },
    ],
  };

  store.syncScene({ scene, model, layout });
  assert.equal(notifications, 1);
  assert.deepEqual(store.getBoardRect('b-home'), {
    id: 'b-home', x: 220, y: 120, w: 390, h: 844, title: '首页', device: { w: 390, h: 844, bottom: 34 },
  });
  assert.deepEqual(store.getBoardRect('b-detail'), {
    id: 'b-detail', x: 650, y: 80, w: 390, h: 844, title: '详情', device: { w: 390, h: 844, bottom: 34 },
  });
  assert.deepEqual(store.getSectionRect('sec-main'), {
    id: 'sec-main', x: 180, y: 60, w: 960, h: 960, title: '主流程', empty: false,
  });
  assert.equal(store.getAllBoardRects().length, 2);
  assert.equal(store.getAllSectionRects().length, 1);
  assert.equal(store.getSnapshot().elements.get('el-note')?.w, 120);
  unsub();
});

test('[业务] canvas-anchor-store：纯代数投影与 App TabBar 元素世界框零 DOM 精确计算', () => {
  const camera = { x: -100, y: 40, zoom: 0.5 };
  const planeRect = { left: 260, top: 48 };

  assert.deepEqual(
    projectWorldToScreen({ x: 400, y: 200 }, camera, planeRect, { ox: -18, oy: 14 }),
    { x: 260 - 100 + 200 - 18, y: 48 + 40 + 100 + 14 },
  );
  assert.deepEqual(
    projectBoardRectToScreen({ x: 200, y: 100, w: 390, h: 844 }, camera, planeRect),
    { left: 260, top: 138, right: 455, bottom: 560, width: 195, height: 422 },
  );

  const board = { id: 'b-app', x: 100, y: 50, w: 390, h: 844, device: { w: 390, h: 844, bottom: 34 } };
  const tabStack = { hasTabBar: true, activeLayerIndex: 0 };
  // TabBar 总高 = 49 + 34 = 83，内容区世界高 = 844 - 83 = 761
  assert.deepEqual(resolveBoardContentWorldRect(board, tabStack), { x: 100, y: 50, w: 390, h: 761 });

  const worldBox = resolveElementWorldBox({
    board,
    elementRect: { x: 39, y: 76.1, w: 195, h: 76.1 },
    viewport: { w: 390, h: 761 },
    stack: tabStack,
  });
  assert.deepEqual(worldBox, { x: 139, y: 126.1, w: 195, h: 76.1 });
});

test('[业务] canvas-anchor-store：4 类锚点与 <0.25x 卸载 live iframe 保留最后归一化坐标', () => {
  const store = createCanvasAnchorStore();
  store.syncScene({
    scene: {
      boards: [{ id: 'b-1', x: 100, y: 200, w: 400, h: 800, device: { w: 400, h: 800, bottom: 0 } }],
      captions: [{ id: 'sec-1', type: 'group', kind: 'section', title: '订单组', frame: { x: 50, y: 100, w: 600, h: 900 } }],
    },
  });
  store.setSectionTitleMetrics('sec-1', { width: 120, centerOffset: 24 });

  // 1) CANVAS 自由画布钉（左下角对齐点击落点，中心偏移 +17, -17，与评论水滴光标同框不跳位）
  const canvasPin = store.resolvePinAnchor({ id: 'p-canvas', placement: ANCHOR_PLACEMENTS.CANVAS, worldPoint: { x: 320, y: 440 } });
  assert.deepEqual(
    { wx: canvasPin.wx, wy: canvasPin.wy, ox: canvasPin.ox, oy: canvasPin.oy },
    { wx: 320, wy: 440, ox: PIN_DROP_CENTER_OFFSET.ox, oy: PIN_DROP_CENTER_OFFSET.oy },
  );

  // 2) BOARD 画板级钉（左上角外侧停靠，不遮挡标题栏与首屏操作区）
  const boardPin = store.resolvePinAnchor({ id: 'p-board', placement: ANCHOR_PLACEMENTS.BOARD, sceneId: 'b-1' });
  assert.deepEqual(
    { wx: boardPin.wx, wy: boardPin.wy, ox: boardPin.ox, oy: boardPin.oy },
    { wx: 100, wy: 200, ox: BOARD_CORNER_PIN_OFFSET.ox, oy: BOARD_CORNER_PIN_OFFSET.oy },
  );
  assert.deepEqual(BOARD_CORNER_PIN_OFFSET, { ox: -25, oy: 17 });

  // 3) SECTION 分组级钉
  const secPin = store.resolvePinAnchor({ id: 'p-sec', placement: ANCHOR_PLACEMENTS.SECTION, sceneId: 'sec-1' });
  assert.deepEqual(
    { wx: secPin.wx, wy: secPin.wy, ox: secPin.ox, oy: secPin.oy },
    { wx: 50, wy: 100, ox: 120 + SECTION_TITLE_PIN_GAP_PX, oy: -24 },
  );

  // 4) ELEMENT 锚点：live 命中 → 卸载 live (<0.25x) 保留缓存归一化坐标 → 显式 null/错路由才落右下角
  const anchorCache = createBoardAnchorCache();
  let liveFrame = {
    ready: true,
    state: { route: '/checkout' },
    anchorPoints: { 'pin:el-pay': { x: 100, y: 200, width: 400, height: 800 } },
  };
  anchorCache.recordAnchorPoints('b-1', liveFrame.anchorPoints, '/checkout');
  const bridges = {
    get: id => (id === 'b-1' ? liveFrame : undefined),
    getStack: () => null,
    ...anchorCache,
  };
  const elPin = {
    id: 'pin:el-pay',
    placement: ANCHOR_PLACEMENTS.ELEMENT,
    sceneId: 'b-1',
    route: '/checkout',
    point: { x: 0.9, y: 0.9 },
  };

  // live 实时命中 (0.25, 0.25) -> 世界坐标 (200, 400)
  const liveResolved = store.resolvePinAnchor(elPin, bridges);
  assert.equal(liveResolved.anchorVisible, true);
  assert.equal(liveResolved.wx, 200);
  assert.equal(liveResolved.wy, 400);

  // 模拟缩放到 < 0.25x 卸载 live iframe（bridges.get('b-1') === undefined），仍保持最后有效归一化坐标 (0.25, 0.25) 绝不跳右下角
  liveFrame = undefined;
  const unloadedResolved = store.resolvePinAnchor(elPin, bridges);
  assert.equal(unloadedResolved.anchorVisible, true);
  assert.equal(unloadedResolved.wx, 200);
  assert.equal(unloadedResolved.wy, 400);

  // 普通当前页元素（!hasDeepDisclosure）在热更新瞬态收到 null 时，穿透回缓存/回退位置，绝不跳去画板左上角（#238）
  liveFrame = { ready: true, state: { route: '/checkout' }, anchorPoints: { 'pin:el-pay': null } };
  const transientNullResolved = store.resolvePinAnchor(elPin, bridges);
  assert.equal(transientNullResolved.anchorVisible, true);
  assert.equal(transientNullResolved.wx, 200);
  assert.equal(transientNullResolved.wy, 400);

  // 无缓存时普通元素收到 null 仍回退到静态 point，不跳左上角（#238）
  const uncachedPin = { ...elPin, id: 'pin:el-plain-uncached', point: { x: 0.5, y: 0.5 } };
  liveFrame = { ready: true, state: { route: '/checkout' }, anchorPoints: { 'pin:el-plain-uncached': null } };
  const uncachedNullResolved = store.resolvePinAnchor(uncachedPin, bridges);
  assert.equal(uncachedNullResolved.anchorVisible, true);
  assert.equal(uncachedNullResolved.wx, 300);
  assert.equal(uncachedNullResolved.wy, 600);

  // 深层弹窗元素（hasDeepDisclosure=true）收到 null → 合法退回画板左上角外侧（顶齐、左距 8px）
  const deepPin = { ...elPin, anchor: { overlay: { kind: 'dialog' } } };
  liveFrame = { ready: true, state: { route: '/checkout' }, anchorPoints: { 'pin:el-pay': null } };
  const hiddenResolved = store.resolvePinAnchor(deepPin, bridges);
  assert.equal(hiddenResolved.anchorVisible, false);
  assert.equal(hiddenResolved.wx, 100);
  assert.equal(hiddenResolved.wy, 200);
  assert.equal(hiddenResolved.ox, BOARD_OFFSCREEN_PIN_OFFSET.ox);
  assert.equal(hiddenResolved.oy, BOARD_OFFSCREEN_PIN_OFFSET.oy);

  // 模拟路由切换不匹配 → 落画板左上角外侧
  liveFrame = { ready: true, state: { route: '/other' }, anchorPoints: {} };
  const mismatchResolved = store.resolvePinAnchor(elPin, bridges);
  assert.equal(mismatchResolved.anchorVisible, false);
  assert.equal(mismatchResolved.wx, 100);
  assert.equal(mismatchResolved.wy, 200);
  assert.equal(mismatchResolved.ox, -25);
  assert.equal(mismatchResolved.oy, 17);
});

test('[业务] canvas-anchor-store：BridgeAnchorHub 同画板多类锚点聚合去重单通道下发', () => {
  const sent = [];
  const bridge = {
    ready: true,
    documentKey: 'doc-v1',
    request: async (cmd, payload) => {
      sent.push({ cmd, payload });
      return {};
    },
  };
  const bridges = { get: id => (id === 'b-1' ? bridge : undefined) };
  const hub = createBridgeAnchorHub({ source: 'anchor-hub' });

  const entries = new Map([[
    'b-1',
    [
      { id: 'pin:comment-1', anchor: { route: '/', element: { selector: '.a' } } },
      { id: 'pin:style-1', anchor: { route: '/', element: { selector: '.b' } } },
      { id: 'pin:prompt-1', anchor: { route: '/', element: { selector: '.c' } } },
      { id: 'pin:style-1', anchor: { route: '/', element: { selector: '.b' } } },
    ],
  ]]);

  assert.equal(hub.sync(bridges, entries), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cmd, BRIDGE_COMMANDS.SYNC_ANCHORS);
  assert.equal(sent[0].payload.source, 'anchor-hub');
  assert.deepEqual(sent[0].payload.notes.map(n => n.id), ['pin:comment-1', 'pin:style-1', 'pin:prompt-1']);

  // 相同签名不重复发送
  assert.equal(hub.sync(bridges, entries), 0);
  assert.equal(sent.length, 1);

  // 文档重载 documentKey 变更后重新同步
  bridge.documentKey = 'doc-v2';
  assert.equal(hub.sync(bridges, entries), 1);
  assert.equal(sent.length, 2);
});

test('[业务] 跨页/深层气泡聚合至画板左上角（顶齐、左距 8px、无数字角标）并支持逐层单步下钻', async () => {
  const {
    aggregateOffscreenBoardEntries,
    formatOffscreenPinHint,
    restoreAnchorWithCrossRouteReplay,
  } = await import('../../src/review/pin-interaction-matrix.mjs');

  const shallowPin = {
    id: 'pin-l1',
    placement: 'element',
    sceneId: 'b-1',
    route: '/detail',
    unverifiedCount: 2,
    anchor: { route: '/detail', trail: [{ kind: 'navigate', route: '/detail' }] },
  };
  const deepPin = {
    id: 'pin-l2',
    placement: 'element',
    sceneId: 'b-1',
    route: '/detail',
    unverifiedCount: 1,
    anchor: { route: '/detail', trail: [{ kind: 'navigate', route: '/detail' }, { kind: 'click', replayable: true }] },
  };
  const visiblePin = { id: 'pin-vis', placement: 'element', sceneId: 'b-1', route: '/', unverifiedCount: 1 };
  const sameRouteScrolledPin = { id: 'pin-same-scrolled', placement: 'element', sceneId: 'b-1', route: '/', unverifiedCount: 1, anchor: { route: '/', trail: [] } };

  const { visible, clustered } = aggregateOffscreenBoardEntries([
    { id: sameRouteScrolledPin.id, pin: sameRouteScrolledPin, boardId: 'b-1', wx: 100, wy: 200, baseOx: -25, baseOy: 17, anchorVisible: false, isCrossRoute: false },
    { id: deepPin.id, pin: deepPin, boardId: 'b-1', wx: 100, wy: 200, baseOx: -25, baseOy: 17, anchorVisible: false, isCrossRoute: true },
    { id: shallowPin.id, pin: shallowPin, boardId: 'b-1', wx: 100, wy: 200, baseOx: -25, baseOy: 17, anchorVisible: false, isCrossRoute: true },
    { id: visiblePin.id, pin: visiblePin, boardId: 'b-1', wx: 220, wy: 340, baseOx: 0, baseOy: 0, anchorVisible: true },
  ]);
  assert.equal(visible.length, 1);
  assert.equal(clustered.length, 1, '同画板多条跨页气泡必须聚合为左上角 1 个气泡');
  assert.equal(clustered[0].id, 'pin-l1', '聚合优先选择可跨页下钻的最浅层级气泡，不被同页滚出视口气泡抢占');
  assert.equal(clustered[0].offscreenCount, 3);
  assert.equal(clustered[0].ox, -25);
  assert.equal(clustered[0].oy, 17);
  assert.match(formatOffscreenPinHint({ offscreenCount: 2 }), /2 个气泡.*下一层/);
  assert.match(formatOffscreenPinHint({ offscreenCount: 1 }), /点击进入对应页面/);

  // stepMode: 'single' 仅发 1 次单步跳转请求，不跨多层连跳
  const calls = [];
  const bridges = {
    get: () => ({
      ready: true,
      documentKey: 'doc-1',
      request: async (cmd, payload) => {
        calls.push({ cmd, payload });
        return { navigating: true, stepped: true };
      },
    }),
  };
  const res = await restoreAnchorWithCrossRouteReplay({
    bridges,
    boardId: 'b-1',
    anchor: deepPin.anchor,
    stepMode: 'single',
  });
  assert.equal(res.ok, true);
  assert.equal(res.stepped, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.stepMode, 'single');

  // stepMode: 'single' 硬跳转抵达最终目标路由时，应等待新帧就绪后发 1 次 locate（仅滚回元素、不自动展开更深弹窗）
  const hardNavCalls = [];
  let frameReadyKey = 'doc-1';
  const hardNavBridges = {
    get: () => ({
      ready: true,
      documentKey: frameReadyKey,
      request: async (cmd, payload) => {
        hardNavCalls.push({ cmd, payload });
        if (hardNavCalls.length === 1) return { navigating: true, stepped: true, targetRoute: '/detail' };
        return { located: true, stepped: true };
      },
    }),
  };
  const locateRes = await restoreAnchorWithCrossRouteReplay({
    bridges: hardNavBridges,
    boardId: 'b-1',
    anchor: shallowPin.anchor,
    stepMode: 'single',
    waitForFrameImpl: async () => {
      frameReadyKey = 'doc-2';
      return hardNavBridges.get();
    },
  });
  assert.equal(locateRes.ok, true);
  assert.equal(locateRes.located, true);
  assert.equal(hardNavCalls.length, 2);
  assert.equal(hardNavCalls[0].payload.stepMode, 'single');
  assert.equal(hardNavCalls[1].payload.stepMode, 'locate');

  // stepMode: 'single' 仅跳到中间路由（尚未到目标路由）时，绝不继续二次下钻
  const midHopCalls = [];
  const midHopBridges = {
    get: () => ({
      ready: true,
      documentKey: 'doc-1',
      request: async (cmd, payload) => {
        midHopCalls.push({ cmd, payload });
        return { navigating: true, stepped: true, targetRoute: '/list' };
      },
    }),
  };
  const midRes = await restoreAnchorWithCrossRouteReplay({
    bridges: midHopBridges,
    boardId: 'b-1',
    anchor: deepPin.anchor,
    stepMode: 'single',
    waitForFrameImpl: async () => { throw new Error('中间路由不应提前触发二次定位'); },
  });
  assert.equal(midRes.ok, true);
  assert.equal(midRes.stepped, true);
  assert.equal(midHopCalls.length, 1);
});

test('[业务] 逐层下钻（1→2→3）隐去已越过父层级气泡、返回父页自动复原、快照态跨页归位与历史错乱坐标自愈', async () => {
  const {
    aggregateOffscreenBoardEntries,
    resolvePinMatrixInteraction,
  } = await import('../../src/review/pin-interaction-matrix.mjs');
  const { deriveUnifiedAvatarPins } = await import('../../src/review/unified-avatar-pin-model.mjs');

  const store = createCanvasAnchorStore();
  store.syncScene({
    scene: {
      boards: [{
        id: 'album-moments',
        x: 0,
        y: 0,
        w: 402,
        h: 874,
        url: '/miyoo/moments.html?theme=light',
        device: { w: 402, h: 874, bottom: 0 },
      }],
    },
  });

  const parentPin = {
    id: 'pin:parent',
    placement: 'element',
    sceneId: 'album-moments',
    route: '/miyoo/moments.html?theme=light',
    point: { x: 0.7761, y: 0.2082 },
    anchor: {
      topology: { boardId: 'album-moments', entryRoute: '/miyoo/moments.html?theme=light', route: '/miyoo/moments.html?theme=light' },
      trail: [],
    },
  };
  const layer2Pin = {
    id: 'pin:layer2',
    placement: 'element',
    sceneId: 'album-moments',
    route: '/miyoo/moments.html?theme=light#/item/a/b',
    point: { x: 0.3333, y: 0.0492 },
    anchor: {
      topology: {
        boardId: 'album-moments',
        entryRoute: '/miyoo/moments.html?theme=light',
        route: '/miyoo/moments.html?theme=light#/item/a/b',
      },
      overlay: { css: 'dialog.astryx-dialog', tag: 'DIALOG' },
      element: { bbox: { x: 32, y: 26, w: 302, h: 28 }, point: { x: 0.3377, y: 0.6071 } },
      runtime: { viewport: { w: 402, h: 874 } },
      trail: [{ kind: 'navigate', route: '/miyoo/moments.html?theme=light#/item/a/b' }],
    },
  };
  const layer3Pin = {
    id: 'pin:layer3',
    placement: 'element',
    sceneId: 'album-moments',
    route: '/miyoo/moments.html?theme=light#/item/a/b',
    point: { x: 0.5, y: 0.6 },
    anchor: {
      topology: {
        boardId: 'album-moments',
        entryRoute: '/miyoo/moments.html?theme=light',
        route: '/miyoo/moments.html?theme=light#/item/a/b',
      },
      overlay: { css: 'div.share-sheet', tag: 'DIV' },
      trail: [
        { kind: 'navigate', route: '/miyoo/moments.html?theme=light#/item/a/b' },
        { kind: 'disclosure', replayable: true, target: { css: 'button.share', tag: 'BUTTON' } },
      ],
    },
  };

  // 1) 未挂载 live iframe（快照态）：父页气泡落原位，二级页气泡必须停靠画板左上角，绝不漂在父页快照上
  const snapParent = store.resolvePinAnchor(parentPin, null);
  const snapLayer2 = store.resolvePinAnchor(layer2Pin, null);
  assert.equal(snapParent.anchorVisible, true);
  assert.equal(snapLayer2.anchorVisible, false);
  assert.equal(snapLayer2.ox, BOARD_OFFSCREEN_PIN_OFFSET.ox);
  assert.equal(snapLayer2.oy, BOARD_OFFSCREEN_PIN_OFFSET.oy);

  // 2) 下钻到第 2 层（#/item/a/b）：layer2 命中元素就位，父页 parentPin 自动隐去（绝不抢占左上角倒跳回父页），左上角仅继续保留第 3 层 layer3Pin
  let liveFrame = {
    ready: true,
    state: { route: '/miyoo/moments.html?theme=dark#/item/a/b' },
    anchorPoints: {
      'pin:layer2': { x: 134, y: 43, width: 402, height: 874 },
      'pin:layer3': null,
    },
  };
  const bridges = { get: () => liveFrame, getStack: () => null };
  const toCand = pin => {
    const rec = store.resolvePinAnchor(pin, bridges);
    return {
      id: pin.id,
      pin,
      boardId: rec.boardId,
      wx: rec.wx,
      wy: rec.wy,
      baseOx: rec.ox ?? 0,
      baseOy: rec.oy ?? 0,
      anchorVisible: rec.anchorVisible,
      isCrossRoute: Boolean(rec.isCrossRoute),
      liveRoute: rec.liveRoute ?? null,
      boardEntryRoute: rec.boardEntryRoute ?? null,
    };
  };

  const atLayer2 = aggregateOffscreenBoardEntries([toCand(parentPin), toCand(layer2Pin), toCand(layer3Pin)]);
  assert.deepEqual(atLayer2.visible.map(e => e.id), ['pin:layer2']);
  assert.equal(atLayer2.visible[0].wx, 134);
  assert.equal(atLayer2.visible[0].wy, 43);
  assert.equal(atLayer2.clustered.length, 1, '第 2 层仅应聚合更深的第 3 层气泡');
  assert.equal(atLayer2.clustered[0].id, 'pin:layer3', '左上角下钻目标必须是第 3 层而非倒退回第 1 层父页');
  assert.equal(atLayer2.clustered[0].offscreenCount, 1);

  // 二级页已就位的气泡即便处于 ?theme=dark（与记录时 ?theme=light 不同），点击也必须直接展开会话卡且不二次触发路由回放
  const clickOnLayer2Plan = resolvePinMatrixInteraction({
    eventType: 'click',
    pin: layer2Pin,
    currentRoute: '/miyoo/moments.html?theme=dark#/item/a/b',
    anchorVisible: true,
  });
  assert.equal(clickOnLayer2Plan.openSessionCard, true);
  assert.equal(clickOnLayer2Plan.shouldRestoreAnchor, false);

  // 3) 若仅存在 2 层（无第 3 层），进入第 2 层后左上角彻底清空不残留父页气泡；手动关闭弹窗回第 1 层后父页恢复、二级页退回左上角
  const twoLayerAtChild = aggregateOffscreenBoardEntries([toCand(parentPin), toCand(layer2Pin)]);
  assert.deepEqual(twoLayerAtChild.visible.map(e => e.id), ['pin:layer2']);
  assert.equal(twoLayerAtChild.clustered.length, 0);

  liveFrame = {
    ready: true,
    state: { route: '/miyoo/moments.html?theme=dark' },
    anchorPoints: { 'pin:parent': { x: 312, y: 182, width: 402, height: 874 } },
  };
  const backToParent = aggregateOffscreenBoardEntries([toCand(parentPin), toCand(layer2Pin)]);
  assert.deepEqual(backToParent.visible.map(e => e.id), ['pin:parent']);
  assert.equal(backToParent.clustered.length, 1);
  assert.equal(backToParent.clustered[0].id, 'pin:layer2');

  // 4) 历史已落盘 prompt/style 若曾将 element.point 误写进 item.point，deriveUnifiedAvatarPins 自动按 bbox+viewport 自愈回画板归一化坐标
  const sharedAnchor = {
    anchorId: 'anc_friends_hdr',
    topology: { boardId: 'page-index', route: '/static/index.html#/followed' },
    runtime: { viewport: { w: 402, h: 874 } },
    element: { selector: '.hdr', tag: 'DIV', text: 'Friends', bbox: { x: 100, y: 20, w: 128, h: 21 }, point: { x: 0.5621, y: 0.8636 } },
  };
  const derivedPins = deriveUnifiedAvatarPins({
    changeItems: [
      { id: 'comment:1', kind: 'comment', status: 'pending', sceneId: 'page-index', anchorId: 'anc_friends_hdr', point: { x: 0.4279, y: 0.0435 }, anchor: sharedAnchor, createdAt: '2026-12-25T10:00:00Z' },
      { id: 'prompt:2', kind: 'prompt', status: 'pending', sceneId: 'page-index', anchorId: 'anc_friends_hdr', point: { x: 0.5621, y: 0.8636 }, anchor: sharedAnchor, createdAt: '2026-12-25T10:05:00Z' },
    ],
  });
  assert.equal(derivedPins.length, 1);
  assert.deepEqual(derivedPins[0].point, { x: 0.4279, y: 0.0435 });
});



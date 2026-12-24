import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import {
  ANCHOR_PLACEMENTS,
  BOARD_CORNER_PIN_OFFSET,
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

  // 1) CANVAS 自由画布钉
  const canvasPin = store.resolvePinAnchor({ id: 'p-canvas', placement: ANCHOR_PLACEMENTS.CANVAS, worldPoint: { x: 320, y: 440 } });
  assert.deepEqual({ wx: canvasPin.wx, wy: canvasPin.wy, ox: canvasPin.ox, oy: canvasPin.oy }, { wx: 320, wy: 440, ox: 0, oy: 0 });

  // 2) BOARD 画板级钉
  const boardPin = store.resolvePinAnchor({ id: 'p-board', placement: ANCHOR_PLACEMENTS.BOARD, sceneId: 'b-1' });
  assert.deepEqual(
    { wx: boardPin.wx, wy: boardPin.wy, ox: boardPin.ox, oy: boardPin.oy },
    { wx: 500, wy: 1000, ox: BOARD_CORNER_PIN_OFFSET.ox, oy: BOARD_CORNER_PIN_OFFSET.oy },
  );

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

  // 模拟 live 重挂且页面明确回报 null（弹窗已关闭）→ 合法退回画板右下角兜底
  liveFrame = { ready: true, state: { route: '/checkout' }, anchorPoints: { 'pin:el-pay': null } };
  const hiddenResolved = store.resolvePinAnchor(elPin, bridges);
  assert.equal(hiddenResolved.anchorVisible, false);
  assert.equal(hiddenResolved.wx, 500);
  assert.equal(hiddenResolved.wy, 1000);
  assert.equal(hiddenResolved.ox, BOARD_CORNER_PIN_OFFSET.ox);
  assert.equal(hiddenResolved.oy, BOARD_CORNER_PIN_OFFSET.oy);

  // 模拟路由切换不匹配 → 落画板右下角兜底
  liveFrame = { ready: true, state: { route: '/other' }, anchorPoints: {} };
  const mismatchResolved = store.resolvePinAnchor(elPin, bridges);
  assert.equal(mismatchResolved.anchorVisible, false);
  assert.equal(mismatchResolved.wx, 500);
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

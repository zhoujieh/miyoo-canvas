import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIDGE_CHANNEL, BRIDGE_COMMANDS, BRIDGE_HOST_TYPES, BRIDGE_MESSAGE_CATALOG, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  createBoardAnchorCache,
  createFrameAnchorController,
  mergeAnchorPoints,
} from '../../src/canvas/canvas-anchor-store.mjs';

test('[业务] board-bridge：mergeAnchorPoints 与多源复用器避免 comment/style/prompt 互覆', () => {
  // 1) 无活跃集合时增量合入不同类型锚点，互不清空
  const afterComment = mergeAnchorPoints({}, { 'a-1': { x: 40, y: 80, width: 390, height: 844 } });
  const afterStyle = mergeAnchorPoints(afterComment, { 'pin:style-1': { x: 120, y: 200, width: 390, height: 844 } });
  const afterPrompt = mergeAnchorPoints(afterStyle, { 'pin:prompt-1': { x: 200, y: 360, width: 390, height: 844 } });
  assert.deepEqual(Object.keys(afterPrompt).sort(), ['a-1', 'pin:prompt-1', 'pin:style-1']);

  // 显式 null 仅标记对应锚点隐藏，不影响同类其他锚点
  const afterHide = mergeAnchorPoints(afterPrompt, { 'pin:style-1': null });
  assert.equal(afterHide['pin:style-1'], null);
  assert.equal(afterHide['a-1'].x, 40);
  assert.equal(afterHide['pin:prompt-1'].x, 200);

  // 热更新瞬态 0x0 / NaN / undefined bbox 不得覆写清空已保存的有效坐标（#238）
  const afterTransient = mergeAnchorPoints(afterPrompt, {
    'a-1': { x: 0, y: 0, width: 0, height: 0 },
    'pin:style-1': { x: Number.NaN, y: 200, width: 390, height: 844 },
    'pin:prompt-1': undefined,
  });
  assert.equal(afterTransient['a-1'].x, 40);
  assert.equal(afterTransient['pin:style-1'].x, 120);
  assert.equal(afterTransient['pin:prompt-1'].x, 200);

  // 2) 多源控制器：review 与 anchor-hub 分别同步时自动合并 union，并抵抗乱序半包覆盖
  const cache = createBoardAnchorCache();
  const ctrl = createFrameAnchorController({
    onRecord: (pts, route) => cache.recordAnchorPoints('b-home', pts, route),
  });

  const payload1 = ctrl.prepareSyncPayload({
    source: 'review',
    notes: [{ id: 'a-1', anchor: { route: '/home', target: { css: '#btn-a' } } }],
  });
  assert.deepEqual(payload1.notes.map(n => n.id), ['a-1']);

  const payload2 = ctrl.prepareSyncPayload({
    source: 'anchor-hub',
    notes: [
      { id: 'pin:style-1', anchor: { route: '/home', element: { selector: '.card' } } },
      { id: 'pin:prompt-1', anchor: { route: '/home', element: { selector: '.cta' } } },
    ],
  });
  assert.deepEqual(payload2.notes.map(n => n.id).sort(), ['a-1', 'pin:prompt-1', 'pin:style-1']);

  // 先收到全量回包
  assert.equal(ctrl.applyIncoming({
    'a-1': { x: 39, y: 84.4, width: 390, height: 844 },
    'pin:style-1': { x: 195, y: 422, width: 390, height: 844 },
    'pin:prompt-1': { x: 78, y: 253.2, width: 390, height: 844 },
  }, '/home'), true);

  // 乱序到达仅含 a-1 的旧半包，style 与 prompt 必须保持不丢
  assert.equal(ctrl.applyIncoming({ 'a-1': { x: 39, y: 84.4, width: 390, height: 844 } }, '/home'), false);
  assert.equal(ctrl.anchorPoints['pin:style-1'].x, 195);
  assert.equal(ctrl.anchorPoints['pin:prompt-1'].x, 78);

  // review 桶清空时仅移除 a-1，style 与 prompt 完好无损
  const payload3 = ctrl.prepareSyncPayload({ source: 'review', notes: [] });
  assert.deepEqual(payload3.notes.map(n => n.id).sort(), ['pin:prompt-1', 'pin:style-1']);
  assert.equal(ctrl.anchorPoints['a-1'], undefined);
  assert.equal(ctrl.anchorPoints['pin:style-1'].x, 195);

  // 路由切换时清除失配路由的 live anchorPoints，但持久缓存保留 /home 的最后有效归一化坐标
  assert.equal(ctrl.onRouteChange('/detail'), true);
  assert.deepEqual(ctrl.anchorPoints, {});
  const cachedStyle = cache.getLastKnownAnchor('b-home', 'pin:style-1');
  assert.equal(cachedStyle.nx, 0.5);
  assert.equal(cachedStyle.ny, 0.5);
  assert.equal(cachedStyle.route, '/home');
});

test('[业务] board-bridge：connect 真实消息通道合并多源锚点并在卸载后保留归一化坐标', async t => {
  const prevWindow = globalThis.window;
  const listeners = new Map();
  globalThis.window = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const { connect } = await loadBundledModule('src/board/board-bridge.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const posted = [];
  const iframeListeners = new Map();
  const contentWindow = {
    postMessage(msg, target) { posted.push({ msg, target }); },
  };
  const iframe = {
    contentWindow,
    dataset: {},
    isConnected: true,
    clientWidth: 390,
    clientHeight: 844,
    closest: () => null,
    addEventListener(type, fn) {
      if (!iframeListeners.has(type)) iframeListeners.set(type, new Set());
      iframeListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      iframeListeners.get(type)?.delete(fn);
    },
  };

  const cache = createBoardAnchorCache();
  let changeCount = 0;
  const origin = 'http://web.demo.127.0.0.1.nip.io:47632';
  const frame = connect(
    iframe,
    { url: `${origin}/home`, bridgeOrigin: origin },
    'b-home',
    () => { changeCount += 1; },
    () => {},
    () => {},
    null,
    null,
    () => {},
    { onAnchorPoints: (pts, route) => cache.recordAnchorPoints('b-home', pts, route) },
  );

  const emitMessage = data => {
    for (const fn of listeners.get('message') ?? []) {
      fn({ source: contentWindow, origin, data: { channel: BRIDGE_CHANNEL, ...data } });
    }
  };

  // 完成 load → HELLO → INIT → STATE 握手
  for (const fn of iframeListeners.get('load') ?? []) fn();
  emitMessage({ type: BRIDGE_PAGE_TYPES.HELLO, sandboxed: false });
  const initMsg = posted.find(entry => entry.msg.type === BRIDGE_HOST_TYPES.INIT);
  assert.ok(initMsg, '应发送 INIT 握手消息');
  const { frameId, token } = initMsg.msg;
  emitMessage({
    type: BRIDGE_PAGE_TYPES.STATE,
    frameId,
    token,
    state: { sandboxed: false, route: '/home', scrollX: 0, scrollY: 0, viewport: { w: 390, h: 844 } },
  });
  assert.equal(frame.ready, true);

  // 两个独立来源先后发起 SYNC_ANCHORS，第二条必须合并保留第一条而非覆写
  const req1 = frame.request(BRIDGE_COMMANDS.SYNC_ANCHORS, {
    source: 'review',
    notes: [{ id: 'a-comment', anchor: { route: '/home', target: { css: '#title' } } }],
  });
  const req2 = frame.request(BRIDGE_COMMANDS.SYNC_ANCHORS, {
    source: 'anchor-hub',
    notes: [
      { id: 'pin:style-btn', anchor: { route: '/home', element: { selector: '.btn' } } },
      { id: 'pin:prompt-nav', anchor: { route: '/home', element: { selector: '.nav' } } },
    ],
  });
  const syncMsgs = posted.filter(entry => entry.msg.type === BRIDGE_HOST_TYPES.REQUEST && entry.msg.cmd === BRIDGE_COMMANDS.SYNC_ANCHORS);
  assert.equal(syncMsgs.length, 2);
  assert.deepEqual(syncMsgs[1].msg.payload.notes.map(n => n.id).sort(), ['a-comment', 'pin:prompt-nav', 'pin:style-btn']);

  // 响应两条请求避免超时悬挂
  for (const entry of syncMsgs) {
    emitMessage({ type: BRIDGE_PAGE_TYPES.RESPONSE, frameId, token, id: entry.msg.id, ok: true, result: {} });
  }
  await Promise.all([req1, req2]);

  // 分批收到两类 ANCHOR_POINTS，均应合并共存
  emitMessage({
    type: BRIDGE_PAGE_TYPES.ANCHOR_POINTS,
    frameId,
    token,
    points: { 'a-comment': { x: 78, y: 168.8, width: 390, height: 844 } },
  });
  emitMessage({
    type: BRIDGE_PAGE_TYPES.ANCHOR_POINTS,
    frameId,
    token,
    points: {
      'pin:style-btn': { x: 195, y: 422, width: 390, height: 844 },
      'pin:prompt-nav': { x: 312, y: 84.4, width: 390, height: 844 },
    },
  });
  assert.deepEqual(Object.keys(frame.anchorPoints).sort(), ['a-comment', 'pin:prompt-nav', 'pin:style-btn']);
  assert.ok(changeCount >= 3);

  // 模拟画板缩放到 < 0.25x 卸载 live iframe：live anchorPoints 清空，但持久归一化缓存完好保留
  frame.close();
  assert.deepEqual(frame.anchorPoints, {});
  assert.deepEqual(
    {
      nx: cache.getLastKnownAnchor('b-home', 'pin:style-btn')?.nx,
      ny: cache.getLastKnownAnchor('b-home', 'pin:style-btn')?.ny,
      route: cache.getLastKnownAnchor('b-home', 'pin:style-btn')?.route,
    },
    { nx: 0.5, ny: 0.5, route: '/home' },
  );
  assert.equal(cache.getLastKnownAnchor('b-home', 'a-comment')?.nx, 0.2);
});

test('[守卫] BridgeRpcMap 契约覆盖全部 29 项 BRIDGE_COMMANDS 且与目录一致', () => {
  const commandNames = Object.values(BRIDGE_COMMANDS).sort();
  const catalogCommands = Object.keys(BRIDGE_MESSAGE_CATALOG.commands).sort();
  assert.equal(commandNames.length, 29);
  assert.deepEqual(commandNames, catalogCommands);
});

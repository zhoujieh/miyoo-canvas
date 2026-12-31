import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_SIM_CHANGED_EVENT,
  buildExpandedNativeSceneAndLink,
  clearPendingNativeLaunches,
  consumePendingNativeLaunch,
  createOpenNativeHub,
  findMatchingNativeBoard,
  formatNativePresentationLabel,
  peekPendingNativeLaunch,
  sanitizeOpenNativeMessage,
  setPendingNativeLaunch,
} from '../../src/board/native-live-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';

test('[业务] open-native-model：载荷校验拦截危险协议与原型污染键', () => {
  assert.deepEqual(
    sanitizeOpenNativeMessage({
      route: '/goods/share',
      scheme: 'myshop://share?id=1',
      params: { goodsId: '1', __proto__: 'bad', count: 2, vip: true },
      platform: 'ios',
      presentation: 'sheet',
      targetTitle: '分享弹窗',
    }),
    {
      route: '/goods/share',
      scheme: 'myshop://share?id=1',
      params: { goodsId: '1', count: 2, vip: true },
      platform: 'ios',
      presentation: 'sheet',
      targetTitle: '分享弹窗',
    },
  );
  assert.equal(sanitizeOpenNativeMessage({ scheme: 'javascript:alert(1)' }), null);
  assert.equal(sanitizeOpenNativeMessage({ route: '-bad-flag' }), null);
  assert.equal(sanitizeOpenNativeMessage({}), null);
});

test('[业务] open-native-model：按优先级命中连线原生画板、targetBoardId 与同场景路由匹配', () => {
  const boards = [
    { id: 'h5-detail', title: '商品详情', source: { kind: 'url', service: 'shop', path: '/goods/1' } },
    { id: 'ios-linked', title: '分享面板', source: { kind: 'native-app', platform: 'ios', route: '/goods/share', scheme: 'myshop://share?old=1' } },
    { id: 'ios-direct', title: '直接指定', source: { kind: 'native-app', platform: 'ios', route: '/other' } },
    { id: 'and-scene', title: '分享面板', source: { kind: 'native-app', platform: 'android', route: '/goods/share', scheme: 'myshop://share' } },
  ];
  const edges = [{ id: 'e1', from: 'h5-detail', to: 'ios-linked' }];

  // 1. 源画板已有外连线指向的原生画板优先
  const hit1 = findMatchingNativeBoard({
    sourceBoardId: 'h5-detail',
    boards,
    edges,
    payload: { route: '/goods/share', targetBoardId: 'ios-direct', platform: 'android' },
  });
  assert.equal(hit1?.id, 'ios-linked');

  // 2. 无连线命中时按 targetBoardId
  const hit2 = findMatchingNativeBoard({
    sourceBoardId: 'h5-detail',
    boards,
    edges: [],
    payload: { targetBoardId: 'ios-direct', route: '/goods/share' },
  });
  assert.equal(hit2?.id, 'ios-direct');

  // 3. 按同场景 route / scheme / title 匹配且优先同平台
  const hit3 = findMatchingNativeBoard({
    sourceBoardId: 'h5-detail',
    boards,
    edges: [],
    payload: { scheme: 'myshop://share?goodsId=99', platform: 'android' },
  });
  assert.equal(hit3?.id, 'and-scene');

  // 4. 无匹配返回 null
  assert.equal(
    findMatchingNativeBoard({ sourceBoardId: 'h5-detail', boards, edges, payload: { route: '/missing' } }),
    null,
  );
});

test('[业务] open-native-model：无画板一键展开生成 native-app 画板、避让坐标与连线，并支持待启动参数 TTL 消费', () => {
  const sourceBoard = { id: 'h5-detail', parent: 'g-shop', x: 100, y: 200, w: 393, h: 852, context: { host: 'app-ios' } };
  const occupied = [{ id: 'other-right', x: 613, y: 200, w: 393, h: 852 }];
  const { scene, link, worldPos } = buildExpandedNativeSceneAndLink({
    sourceBoard,
    sceneBoards: [sourceBoard, ...occupied],
    payload: {
      route: '/goods/share',
      scheme: 'myshop://share',
      platform: 'ios',
      presentation: 'sheet',
      targetTitle: '分享半屏弹窗',
      label: '一键分享',
    },
    existingIds: new Set(['h5-detail', 'other-right']),
  });
  assert.equal(scene.source.kind, 'native-app');
  assert.equal(scene.source.platform, 'ios');
  assert.equal(scene.source.presentation, 'sheet');
  assert.equal(scene.source.route, '/goods/share');
  assert.equal(scene.source.scheme, 'myshop://share');
  assert.equal(link.from, 'h5-detail');
  assert.equal(link.to, scene.id);
  assert.equal(link.label, '一键分享');
  assert.ok(worldPos.x > sourceBoard.x + sourceBoard.w);
  assert.ok(worldPos.y > occupied[0].y, '右侧位置被占用时应向下避让');
  assert.equal(formatNativePresentationLabel('sheet'), '半屏弹窗');
  assert.equal(formatNativePresentationLabel('modal'), '原生弹窗');

  // 待启动动态参数一次性消费 + TTL 过期
  clearPendingNativeLaunches();
  setPendingNativeLaunch(scene.id, { route: '/goods/share', params: { goodsId: '77' } }, 1000);
  assert.equal(peekPendingNativeLaunch(scene.id, 1500)?.overrideRoute, '/goods/share');
  assert.deepEqual(consumePendingNativeLaunch(scene.id, 2000)?.params, { goodsId: '77' });
  assert.equal(consumePendingNativeLaunch(scene.id, 2100), null);
  setPendingNativeLaunch(scene.id, { route: '/expired' }, 1000);
  assert.equal(peekPendingNativeLaunch(scene.id, 40_000), null);

  // hub 订阅/广播/退订
  const hub = createOpenNativeHub();
  const seen = [];
  const off = hub.subscribe((id, p) => seen.push([id, p]));
  hub.emit('h5-detail', { route: '/goods/share' });
  off();
  hub.emit('h5-detail', { route: '/ignored' });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], ['h5-detail', { route: '/goods/share' }]);
});

test('[业务] useNativeLiveStream：外部停机事件立即中止 MJPEG/轮询会话，且 attach res.json() 后守卫 cancelled', async () => {
  const { useNativeLiveStream } = await loadBundledModule(
    'src/board/use-native-live-stream.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );

  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const origCustomEvent = globalThis.CustomEvent;
  const listeners = new Map();
  const dispatch = event => {
    const set = listeners.get(event.type);
    if (!set) return;
    for (const fn of [...set]) fn(event);
  };
  /** @type {any} */ (globalThis).CustomEvent = class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  };
  /** @type {any} */ (globalThis).window = {
    location: { pathname: '/', search: '' },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => { listeners.get(type)?.delete(fn); },
    dispatchEvent: dispatch,
  };

  try {
    // 场景 1：liveActive 期间 MJPEG 建连后收到外部 stop，立即 abort 并阻止 MJPEG 断开后跌入 pollFrame() 死循环
    const fetchLog = [];
    let mjpegSignal = null;
    /** @type {((val: any) => void) | null} */
    let finishMjpegRead = null;
    /** @type {any} */ (globalThis).fetch = async (url, init) => {
      const urlStr = String(url);
      fetchLog.push({ url: urlStr, method: init?.method || 'GET', body: init?.body });
      if (init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ ok: true, deviceName: 'iPhone 15' }) };
      }
      if (urlStr.includes('stream=mjpeg')) {
        mjpegSignal = init?.signal ?? null;
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              read: () => new Promise(resolve => { finishMjpegRead = () => resolve({ value: undefined, done: true }); }),
            }),
          },
        };
      }
      return { ok: true, status: 204, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) };
    };

    const frameCache = {
      etagRef: { current: '' },
      bumpEpoch: () => {},
      resetLiveCanvas: () => {},
      snapshotCanvasOnIdle: () => {},
      paintJpegBytes: async () => {},
    };
    const hook1 = mountHook(() => useNativeLiveStream({
      board: { id: 'ios-live-1', source: { kind: 'native-app', platform: 'ios' } },
      liveActive: true,
      inspectActive: false,
      nativeTarget: { platform: 'ios', bundleId: 'com.demo.ios' },
      frameCache,
      burstUntilRef: { current: 0 },
      flushPendingTextRef: { current: null },
      markBurstRef: { current: null },
    }), []);
    hook1.flush();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(mjpegSignal, '应已发起 MJPEG 实时流连接');
    assert.equal(mjpegSignal.aborted, false);

    // 派发外部停机事件
    dispatch(new globalThis.CustomEvent(NATIVE_SIM_CHANGED_EVENT, { detail: { action: 'stop', platform: 'ios' } }));
    assert.equal(mjpegSignal.aborted, true, '外部 stop 必须立即中止当前流会话的 AbortController');

    const countBeforeDisconnect = fetchLog.length;
    finishMjpegRead?.();
    await new Promise(r => setTimeout(r, 30));
    const pollCallsAfterStop = fetchLog.slice(countBeforeDisconnect).filter(item => item.method === 'GET' && !item.url.includes('stream=mjpeg'));
    assert.equal(pollCallsAfterStop.length, 0, 'MJPEG 断开后不得跌入 pollFrame() 后台轮询');
    hook1.render();
    assert.equal(hook1.result.attachPhase, 'idle');
    hook1.unmount();

    // 场景 2：attach 的 res.json() 挂起期间收到外部 stop，res.json() 落地后不得回写 live 或启动 MJPEG
    let mjpegStartedInCase2 = false;
    /** @type {((val: any) => void) | null} */
    let resolveAttachJson = null;
    /** @type {any} */ (globalThis).fetch = async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: () => new Promise(resolve => { resolveAttachJson = () => resolve({ ok: true, deviceName: 'iPhone 15' }); }),
        };
      }
      if (urlStr.includes('stream=mjpeg')) mjpegStartedInCase2 = true;
      return { ok: true, status: 204, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const hook2 = mountHook(() => useNativeLiveStream({
      board: { id: 'ios-live-2', source: { kind: 'native-app', platform: 'ios' } },
      liveActive: true,
      inspectActive: false,
      nativeTarget: { platform: 'ios', bundleId: 'com.demo.ios' },
      frameCache,
      burstUntilRef: { current: 0 },
      flushPendingTextRef: { current: null },
      markBurstRef: { current: null },
    }), []);
    hook2.flush();
    await new Promise(r => setTimeout(r, 15));
    assert.ok(resolveAttachJson, 'attach 应正等待 res.json()');

    dispatch(new globalThis.CustomEvent(NATIVE_SIM_CHANGED_EVENT, { detail: { action: 'stop', platform: 'ios' } }));
    resolveAttachJson();
    await new Promise(r => setTimeout(r, 20));
    hook2.render();
    assert.equal(hook2.result.attachPhase, 'idle', 'res.json() 后应命中 cancelled 守卫保持 idle');
    assert.equal(mjpegStartedInCase2, false, '已取消的会话不得再启动 MJPEG 实时流');
    hook2.unmount();
  } finally {
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
    globalThis.CustomEvent = origCustomEvent;
  }
});

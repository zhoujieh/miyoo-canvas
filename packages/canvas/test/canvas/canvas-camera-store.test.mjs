import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAndStop, canvasRoot } from '../helpers/esbuild-test-helper.mjs';
import {
  CAMERA_SETTLE_DELAY_MS,
  createCanvasCameraStore,
  formatViewportTransform,
  screenToWorld,
  syncPlaneCameraVars,
  worldRectToScreen,
  worldToScreen,
} from '../../src/canvas/canvas-camera-store.mjs';
import { canvasDensity, shouldHideBoardTitles } from '../../src/ui/panel-state.mjs';

function createFakeClock() {
  let currentTime = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => currentTime,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: currentTime + Math.max(0, ms) });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = currentTime + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        currentTime = earliest.entry.at;
        earliest.entry.fn();
      }
      currentTime = target;
    },
    pendingCount: () => timers.size,
  };
}

function makeMockPlane() {
  const vars = new Map();
  const flowViewport = { style: { transform: '' } };
  const attrs = new Set();
  return {
    vars,
    flowViewport,
    attrs,
    style: {
      setProperty(name, value) { vars.set(name, String(value)); },
      getPropertyValue(name) { return vars.get(name) ?? ''; },
    },
    querySelector(sel) {
      return sel === '.react-flow__viewport' ? flowViewport : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
  };
}

test('[业务] canvas-camera-store：syncPlaneCameraVars 同帧写入 CSS 变量与 viewport transform', () => {
  const plane = makeMockPlane();
  const synced = syncPlaneCameraVars(plane, { x: -120.5, y: 48.25, zoom: 1.5 });
  assert.deepEqual(synced, { x: -120.5, y: 48.25, zoom: 1.5, moving: false });
  assert.equal(plane.vars.get('--miyoo-camera-x'), '-120.5px');
  assert.equal(plane.vars.get('--miyoo-camera-y'), '48.25px');
  assert.equal(plane.vars.get('--miyoo-camera-zoom'), '1.5');
  assert.equal(plane.flowViewport.style.transform, 'translate(-120.5px,48.25px) scale(1.5)');
  assert.equal(formatViewportTransform({ x: 10, y: -20, zoom: 0.75 }), 'translate(10px,-20px) scale(0.75)');

  // syncFlowViewport: false 时仅写 CSS 变量不改 viewport transform
  syncPlaneCameraVars(plane, { x: 0, y: 0, zoom: 2 }, { syncFlowViewport: false });
  assert.equal(plane.vars.get('--miyoo-camera-zoom'), '2');
  assert.equal(plane.flowViewport.style.transform, 'translate(-120.5px,48.25px) scale(1.5)');
  assert.equal(syncPlaneCameraVars(null, { x: 0, y: 0, zoom: 1 }), null);
});

test('[业务] canvas-camera-store：快照引用稳定、moving 自动停稳与离散阈值零冗余订阅', () => {
  const clock = createFakeClock();
  const plane = makeMockPlane();
  const store = createCanvasCameraStore(
    { x: 0, y: 0, zoom: 0.8, moving: false },
    { settleDelayMs: CAMERA_SETTLE_DELAY_MS, setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now },
  );
  store.bindPlane(plane);

  const rawNotifications = [];
  const settledEvents = [];
  const densityChanges = [];
  const throttledEvents = [];

  const unsubRaw = store.subscribe(() => rawNotifications.push(store.getSnapshot()));
  const unsubSettled = store.subscribeSettled(snap => settledEvents.push(snap));
  const unsubDensity = store.subscribeSelector(
    snap => `${canvasDensity(snap.zoom)}:${shouldHideBoardTitles(snap.zoom)}`,
    next => densityChanges.push(next),
  );
  const unsubThrottled = store.subscribeThrottled(snap => throttledEvents.push(snap.zoom), { intervalMs: 50 });

  const initialSnap = store.getSnapshot();
  assert.equal(store.update({ x: 0, y: 0, zoom: 0.8 }, { moving: false }), initialSnap);
  assert.equal(rawNotifications.length, 0);

  // 连续高频滚轮缩放（0.85 → 0.95 → 1.10 → 1.25，均在 working 档内）：离散选择器 0 触发
  store.update({ x: -10, y: -5, zoom: 0.85 });
  assert.equal(store.getSnapshot().moving, true);
  assert.equal(plane.vars.get('--miyoo-camera-zoom'), '0.85');
  assert.equal(throttledEvents.length, 1);

  clock.advance(16);
  store.update({ x: -20, y: -10, zoom: 0.95 });
  clock.advance(16);
  store.update({ x: -30, y: -15, zoom: 1.1 });
  clock.advance(16);
  store.update({ x: -40, y: -20, zoom: 1.25 });
  assert.deepEqual(densityChanges, []);
  assert.equal(settledEvents.length, 0);

  // 停稳超过 160ms 后 moving 自动转 false 并触发 settled 回调，节流尾调收拢为最新 zoom
  clock.advance(CAMERA_SETTLE_DELAY_MS);
  assert.equal(store.getSnapshot().moving, false);
  assert.equal(settledEvents.length, 1);
  assert.equal(settledEvents[0].zoom, 1.25);
  assert.equal(throttledEvents.at(-1), 1.25);

  // 跨过 0.25x 离散阈值才触发一次离散选择器
  store.update({ x: 0, y: 0, zoom: 0.2 }, { moving: false });
  assert.deepEqual(densityChanges, ['overview:true']);

  unsubRaw();
  unsubSettled();
  unsubDensity();
  unsubThrottled();
  store.dispose();
  assert.equal(clock.pendingCount(), 0);
});

test('[业务] canvas-camera-store：worldToScreen、worldRectToScreen 与 screenToWorld 纯代数互逆', () => {
  const camera = { x: -150, y: 80, zoom: 1.25 };
  const planeRect = { left: 240, top: 48 };
  const screenPt = worldToScreen({ x: 200, y: 100 }, camera, planeRect, { ox: -18, oy: 14 });
  assert.deepEqual(screenPt, {
    x: 240 + (-150) + 200 * 1.25 - 18,
    y: 48 + 80 + 100 * 1.25 + 14,
  });

  const exactScreen = worldToScreen({ x: 200, y: 100 }, camera, planeRect);
  const backToWorld = screenToWorld(exactScreen, camera, planeRect);
  assert.ok(Math.abs(backToWorld.x - 200) < 1e-9);
  assert.ok(Math.abs(backToWorld.y - 100) < 1e-9);

  const rect = worldRectToScreen({ x: 100, y: 200, w: 390, h: 844 }, camera, planeRect);
  assert.deepEqual(rect, {
    left: 240 - 150 + 125,
    top: 48 + 80 + 250,
    right: 240 - 150 + 125 + 487.5,
    bottom: 48 + 80 + 250 + 1055,
    width: 487.5,
    height: 1055,
  });
});

test('[业务] flow-adapter：useFlowAdapter.paint 同帧写入 CSS 变量与 cameraStore', async t => {
  const harnessKey = '__miyooFlowAdapterTestHarness';
  const prevHarness = globalThis[harnessKey];
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const rafQueue = [];
  globalThis.requestAnimationFrame = cb => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {};

  t.after(() => {
    if (prevHarness === undefined) delete globalThis[harnessKey];
    else globalThis[harnessKey] = prevHarness;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  });

  const bundled = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/flow/flow-adapter.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [{
      name: 'flow-adapter-stub',
      setup(plugin) {
        plugin.onResolve({ filter: /^react$/ }, args => ({ path: args.path, namespace: 'stub-react' }));
        plugin.onLoad({ filter: /^react$/, namespace: 'stub-react' }, () => ({
          loader: 'js',
          contents: `
            const h = () => globalThis.${harnessKey};
            export default {};
            export const createContext = v => ({ Provider: () => null, _v: v });
            export const memo = fn => fn;
            export const useCallback = fn => fn;
            export const useContext = () => ({});
            export const useLayoutEffect = fn => h().useLayoutEffect(fn);
            export const useMemo = fn => fn();
            export const useRef = v => ({ current: v });
            export const useState = v => [typeof v === 'function' ? v() : v, () => {}];
          `,
        }));
        plugin.onResolve({ filter: /^@xyflow\/react$/ }, args => ({ path: args.path, namespace: 'stub-xy' }));
        plugin.onLoad({ filter: /^@xyflow\/react$/, namespace: 'stub-xy' }, () => ({
          loader: 'js',
          contents: 'export const Position = { Left: "left", Right: "right", Top: "top", Bottom: "bottom" }; export const ReactFlow = () => null; export const useReactFlowStoreApi = () => ({}); export const useViewportStore = () => 1;',
        }));
        plugin.onResolve({ filter: /^(?:\.\.\/(?:board|ui|agents)\/|\.\.\/canvas\/(?:free-element-node|resize-handles|section-node)|\.\/(?:flow-links|link-anchors|use-flow-links|edge-routing))/ }, args => ({
          path: args.path,
          namespace: 'stub-noop',
        }));
        plugin.onLoad({ filter: /.*/, namespace: 'stub-noop' }, () => ({
          loader: 'js',
          contents: 'const noop = () => null; export const createLayerRecovery = noop; export const PageRecovery = { Provider: noop }; export const useAppStackState = noop; export const useBridgeDocument = noop; export const IconButton = noop; export const Glyph = noop; export const DeviceFrame = noop; export const previewBadge = noop; export const scenarioBadges = () => []; export const BoardArrivalGlow = noop; export const FlowLink = noop; export const flowLabelPositions = () => () => undefined; export const routeAllEdges = () => []; export const routeAllEdgesCached = () => []; export const boardWork = noop; export const shouldShowBoardGlow = () => false; export const useBoardGlowEnabled = () => true; export const AgentAuroraGlow = noop; export const BoardLinkLeads = noop; export const LinkAnchorZoomGuard = noop; export const useResolvedLinkAnchors = noop; export const linkEmphasisState = () => "normal"; export const FreeElementNode = noop; export const ResizeHandles = noop; export const SectionNode = noop; export const PARKED_BOARD_POSITION = { x: 0, y: 0 }; export const resolveBoardNodeDisplay = d => d; export const hasBoardOfflineUiTree = () => false; export const isNativeAppSurface = () => false;',
        }));
        plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'stub-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ loader: 'js', contents: '' }));
      },
    }],
  });

  const encoded = Buffer.from(bundled.outputFiles[0].text, 'utf8').toString('base64');
  const { useFlowAdapter } = await import(`data:text/javascript;base64,${encoded}`);

  const effects = [];
  globalThis[harnessKey] = {
    useLayoutEffect: fn => effects.push(fn),
  };

  const plane = makeMockPlane();
  const clock = createFakeClock();
  const cameraStore = createCanvasCameraStore(
    { x: 0, y: 0, zoom: 1, moving: false },
    { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now },
  );
  const events = [];
  const adapter = useFlowAdapter(
    { x: 0, y: 0, s: 1 },
    viewport => {
      // 回调触发时 CSS 变量与 cameraStore 必须已在同一帧完成同步
      events.push({
        kind: 'callback',
        viewport,
        cssZoom: plane.vars.get('--miyoo-camera-zoom'),
        flowTransform: plane.flowViewport.style.transform,
        storeSnap: cameraStore.getSnapshot(),
      });
    },
    { planeRef: { current: plane }, cameraStore },
  );
  for (const fx of effects) fx();

  adapter.init({
    setViewport(viewport) {
      events.push({ kind: 'setViewport', viewport });
    },
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, 'setViewport');
  assert.equal(events[1].kind, 'callback');
  assert.equal(events[1].cssZoom, '1');
  assert.equal(events[1].flowTransform, 'translate(0px,0px) scale(1)');
  assert.equal(events[1].storeSnap.moving, false);

  events.length = 0;
  adapter.setCamera({ x: 50, y: 25, s: 2 });
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()();
  assert.equal(events.length, 2);
  assert.equal(events[1].cssZoom, '2');
  assert.equal(events[1].flowTransform, 'translate(-100px,-50px) scale(2)');
  assert.deepEqual(events[1].storeSnap, { x: -100, y: -50, zoom: 2, moving: true });
  cameraStore.dispose();
});

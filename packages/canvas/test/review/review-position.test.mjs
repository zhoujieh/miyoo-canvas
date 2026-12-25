import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAndStop, canvasRoot } from '../helpers/esbuild-test-helper.mjs';

const HARNESS_KEY = '__miyooReviewPositionHarness';
let cachedModulePromise = null;

async function loadReviewPosition() {
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      const result = await buildAndStop({
        absWorkingDir: canvasRoot,
        entryPoints: ['src/review/review-position.jsx'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
        jsx: 'automatic',
        plugins: [{
          name: 'review-position-harness',
          setup(plugin) {
            plugin.onResolve({ filter: /^react$/ }, args => ({ path: args.path, namespace: 'stub-react' }));
            plugin.onLoad({ filter: /^react$/, namespace: 'stub-react' }, () => ({
              loader: 'js',
              contents: `
                const getH = () => globalThis.${HARNESS_KEY};
                export function useState(init) { return getH().useState(init); }
                export function useRef(init) { return getH().useRef(init); }
                export function useLayoutEffect(fn, deps) { return getH().useLayoutEffect(fn, deps); }
              `,
            }));
          },
        }],
      });
      const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64');
      return import(`data:text/javascript;base64,${encoded}`);
    })();
  }
  return cachedModulePromise;
}

function runProjection(useReviewProjection, props) {
  let stateValue = null;
  let cleanup = null;
  const refs = [];
  let refIndex = 0;
  let effectFn = null;
  globalThis[HARNESS_KEY] = {
    useState(init) {
      stateValue = typeof init === 'function' ? init() : init;
      return [stateValue, next => { stateValue = next; }];
    },
    useRef(init) {
      if (!refs[refIndex]) refs[refIndex] = { current: init };
      return refs[refIndex++];
    },
    useLayoutEffect(fn) {
      effectFn = fn;
    },
  };
  useReviewProjection(props);
  if (effectFn) cleanup = effectFn();
  if (typeof cleanup === 'function') cleanup();
  return stateValue;
}

function makeViewport() {
  const boardRect = { left: 100, top: 50, right: 490, bottom: 894, width: 390, height: 844 };
  const boardNode = { getBoundingClientRect: () => boardRect };
  return {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 1200, bottom: 1000, width: 1200, height: 1000 }),
    closest: () => null,
    querySelector: sel => sel.includes('.device-content') ? boardNode : null,
    hasAttribute: () => false,
    style: { getPropertyValue: () => '1' },
  };
}

test('[业务] review-position：新建草稿在 anchorPoints 为 null 时回退点击坐标，已保存评论仍隐藏（#193）', async t => {
  const prevHarness = globalThis[HARNESS_KEY];
  const prevInnerWidth = globalThis.innerWidth;
  const prevInnerHeight = globalThis.innerHeight;
  const prevCSS = globalThis.CSS;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  globalThis.innerWidth = 1200;
  globalThis.innerHeight = 1000;
  globalThis.CSS = { escape: s => s };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    if (prevHarness === undefined) delete globalThis[HARNESS_KEY];
    else globalThis[HARNESS_KEY] = prevHarness;
    globalThis.innerWidth = prevInnerWidth;
    globalThis.innerHeight = prevInnerHeight;
    globalThis.CSS = prevCSS;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  });

  const { useReviewProjection } = await loadReviewPosition();
  const scene = { boards: [{ id: 'home', device: { w: 390, h: 844 } }] };
  const area = { current: makeViewport() };
  const bridge = {
    ready: true,
    documentKey: 'doc-1',
    state: { route: '/home', viewport: { w: 390, h: 844 }, scrollY: 0 },
    anchorPoints: {
      'draft-1': null,
      'voice-1': null,
      'saved-1': null,
      'parked-1': null,
    },
    request: async () => ({}),
  };
  const bridges = {
    get: id => id === 'home' ? bridge : undefined,
    getStack: () => null,
  };

  const draftAnchor = {
    scene: 'home',
    route: '/home',
    point: { x: 0.5, y: 0.25 },
    scrollY: 0,
    device: { w: 390, h: 844 },
    'x-anchor': { route: '/home', target: { css: '#pay', tag: 'BUTTON', text: '支付' }, x: 0.5, y: 0.5 },
  };
  const savedItem = {
    id: 'saved-1',
    scene: 'home',
    route: '/home',
    point: { x: 0.5, y: 0.5 },
    scrollY: 0,
    device: { w: 390, h: 844 },
    'x-anchor': { route: '/home', target: { css: '#hidden', tag: 'BUTTON', text: '已隐藏' }, x: 0.5, y: 0.5 },
  };
  const parkedDraft = {
    id: 'parked-1',
    anchor: { ...savedItem, id: 'parked-1' },
  };

  // 1. 新建评论草稿（adding）遇到 anchorPoints[id] === null 时回退点击坐标，不返回 null
  const addProjection = runProjection(useReviewProjection, {
    scene,
    bridges,
    area,
    visible: true,
    review: {
      items: [savedItem],
      note: null,
      parked: [parkedDraft],
      draft: { type: 'add', id: 'draft-1', anchor: draftAnchor },
      active: null,
    },
  });
  assert.deepEqual(addProjection.anchor, { x: 100 + 0.5 * 390, y: 50 + 0.25 * 844, scene: 'home' });
  assert.deepEqual(addProjection.pins, []);
  assert.deepEqual(addProjection.parked, []);

  // 2. 查看历史已保存评论（review.note）遇到 anchorPoints[id] === null 时仍返回 null
  const noteProjection = runProjection(useReviewProjection, {
    scene,
    bridges,
    area,
    visible: true,
    review: {
      items: [savedItem],
      note: savedItem,
      parked: [parkedDraft],
      draft: null,
      active: 'saved-1',
    },
  });
  assert.equal(noteProjection.anchor, null);
  assert.deepEqual(noteProjection.pins, []);
  assert.deepEqual(noteProjection.parked, []);

  // 3. 新建语音评论（targetKind === 'new'）遇到 anchorPoints[id] === null 时同样回退点击坐标
  const voiceProjection = runProjection(useReviewProjection, {
    scene,
    bridges,
    area,
    visible: true,
    review: {
      items: [savedItem],
      note: null,
      parked: [parkedDraft],
      draft: null,
      active: null,
    },
    voiceState: {
      phase: 'recording',
      targetKind: 'new',
      id: 'voice-1',
      anchor: { ...draftAnchor, point: { x: 0.2, y: 0.5 } },
    },
  });
  assert.deepEqual(voiceProjection.voicePoint, { x: 100 + 0.2 * 390, y: 50 + 0.5 * 844, scene: 'home' });
});

test('[业务] review-position：本地协作闲置时按需休眠 rAF 投影循环，零后台空转与同步竞争', async t => {
  const prevHarness = globalThis[HARNESS_KEY];
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  let rafScheduled = 0;
  globalThis.requestAnimationFrame = () => {
    rafScheduled += 1;
    return rafScheduled;
  };
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    if (prevHarness === undefined) delete globalThis[HARNESS_KEY];
    else globalThis[HARNESS_KEY] = prevHarness;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  });

  const { shouldRunReviewProjection, useReviewProjection } = await loadReviewPosition();
  const emptyReview = { items: [], note: null, parked: [], draft: null, active: null };

  // 本地协作模式（hidePassivePins + hideDraftComposer）空闲时休眠；公网只读模式保持激活
  assert.equal(shouldRunReviewProjection({ visible: true, hidePassivePins: true, hideDraftComposer: true, overlays: true, review: emptyReview }), false);
  assert.equal(shouldRunReviewProjection({ visible: true, hidePassivePins: false, hideDraftComposer: false, overlays: true, review: emptyReview }), true);
  // 自由画布草稿不唤醒旧画板投影，画板草稿/语音/激活评论按需唤醒
  assert.equal(shouldRunReviewProjection({ visible: true, hidePassivePins: true, hideDraftComposer: true, review: { ...emptyReview, draft: { type: 'add', targetKind: 'free-canvas' } } }), false);
  assert.equal(shouldRunReviewProjection({ visible: true, hidePassivePins: true, hideDraftComposer: true, review: { ...emptyReview, draft: { type: 'add', id: 'd1' } } }), true);
  assert.equal(shouldRunReviewProjection({ visible: true, hidePassivePins: true, hideDraftComposer: true, review: emptyReview, voiceState: { phase: 'recording' } }), true);

  let syncCalls = 0;
  const result = runProjection(useReviewProjection, {
    scene: { boards: [{ id: 'home', device: { w: 390, h: 844 } }] },
    bridges: { get: () => ({ ready: true, documentKey: 'k', request: async () => { syncCalls += 1; } }) },
    area: { current: makeViewport() },
    visible: true,
    enabled: false,
    review: emptyReview,
  });
  assert.equal(result, null);
  assert.equal(rafScheduled, 0);
  assert.equal(syncCalls, 0);
});

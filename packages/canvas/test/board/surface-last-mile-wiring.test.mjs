import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { forwardBoardAnnotation, hasOfflineSurfaceUiTree, resolveBoardInteractive } from '../../src/canvas/board-selection.mjs';
import {
  buildSurfaceNodeSelection,
  computeOfflineSurfaceChanges,
  surfacePageInfo,
} from '../../src/inspector/style-draft-helpers.mjs';
import { buildHandoff, replaceDraft } from '../../src/inspector/style-handoff-model.mjs';
import {
  boardHasAwaitingVerifyChanges,
  resolveBeforeSnapshotSrc,
  resolveBoardVisualDiff,
} from '../../src/canvas/board-visual-diff-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeNativeBoard(overrides = {}) {
  return {
    id: 'ios-order',
    title: '订单页',
    w: 390,
    h: 844,
    theme: 'light',
    device: { w: 390, h: 844, kind: 'phone', top: 47, bottom: 34, left: 0, right: 0, radius: 44 },
    source: {
      kind: 'native-app',
      platform: 'ios',
      route: '/order/detail',
      snapshotSrc: 'assets/order-after.png',
      uiTree: {
        unit: 'pt',
        nodes: [
          {
            nodeId: 'btn-submit',
            role: 'Button',
            text: '提交订单',
            bounds: { x: 24, y: 720, w: 342, h: 48 },
            styleTokens: { fontSize: 16, borderRadius: 12, backgroundColor: '#1677ff' },
          },
        ],
      },
    },
    ...overrides,
  };
}

function makeMiniappBoard(overrides = {}) {
  return {
    id: 'mp-home',
    title: '小程序首页',
    w: 375,
    h: 812,
    theme: 'light',
    device: { w: 375, h: 812, kind: 'phone', top: 44, bottom: 34, left: 0, right: 0, radius: 40 },
    source: {
      kind: 'miniapp',
      appId: 'wx123456',
      designWidth: 750,
      entryPath: '/pages/home/index',
      uiTree: {
        unit: 'rpx',
        nodes: [
          { nodeId: 'hero-title', role: 'Text', text: '欢迎', bounds: { x: 32, y: 120, w: 686, h: 64 } },
        ],
      },
    },
    ...overrides,
  };
}

test('[业务] hasOfflineSurfaceUiTree 仅识别 native-app 与带 uiTree 的 miniapp 离线控件树画板', () => {
  assert.equal(hasOfflineSurfaceUiTree(makeNativeBoard()), true);
  assert.equal(hasOfflineSurfaceUiTree(makeMiniappBoard()), true);
  assert.equal(hasOfflineSurfaceUiTree({ source: { kind: 'native-app' } }), false);
  assert.equal(hasOfflineSurfaceUiTree({ source: { kind: 'miniapp' } }), false);
  assert.equal(hasOfflineSurfaceUiTree({ source: { kind: 'url', uiTree: { nodes: [] } } }), false);
  assert.equal(hasOfflineSurfaceUiTree({ source: { kind: 'image' } }), false);
  assert.equal(hasOfflineSurfaceUiTree(null), false);
});

test('[业务] resolveBoardInteractive 对离线控件树画板在 comment/edit/hostPick/singlePressed 下放行且保留未选 preview 单击选中', () => {
  const base = { active: true, liveSurface: false, hasOfflineUiTree: true };
  // 未选中且非 hostPick 的 preview 模式必须保持 false，避免遮挡画板单击选中。
  assert.equal(resolveBoardInteractive({ ...base, mode: 'preview', singlePressed: false, hostPick: false }), false);
  // 选中后或处于 hostPick / edit / comment 模式应放行 SurfaceTreeOverlay 指针事件。
  assert.equal(resolveBoardInteractive({ ...base, mode: 'preview', singlePressed: true }), true);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'preview', singlePressed: false, hostPick: true }), true);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'edit', singlePressed: false }), true);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'comment', singlePressed: false }), true);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'comment', singlePressed: true }), true);
  // section / zoom / 非激活状态仍禁用。
  assert.equal(resolveBoardInteractive({ ...base, mode: 'section', singlePressed: true }), false);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'zoom', singlePressed: true }), false);
  assert.equal(resolveBoardInteractive({ ...base, active: false, mode: 'edit', singlePressed: true }), false);
  // 当 liveSurface 为 true 时回到常规实时画面交互规则。
  assert.equal(resolveBoardInteractive({ active: true, liveSurface: true, hasOfflineUiTree: true, mode: 'comment', singlePressed: false }), false);
  assert.equal(resolveBoardInteractive({ active: true, liveSurface: true, hasOfflineUiTree: true, mode: 'edit', singlePressed: false }), false);
});

test('[业务] buildSurfaceNodeSelection 与 surfacePageInfo 构造多端离线控件选中态并兼容交接单与无 iframe 样式编辑', () => {
  const nativeBoard = makeNativeBoard();
  const payload = {
    boardId: nativeBoard.id,
    route: '/order/detail',
    surfaceKind: 'native-app',
    unit: 'pt',
    nodeId: 'btn-submit',
    selector: '[accessibility-id="submit_order"]',
    text: '提交订单',
    bounds: { x: 24, y: 720, w: 342, h: 48 },
    rect: { x: 24, y: 720, w: 342, h: 48 },
    styleTokens: { fontSize: 16, borderRadius: 12, color: '#ffffff', backgroundColor: '#1677ff' },
    anchor: { surfaceKind: 'native-app', unit: 'pt', element: { nodeId: 'btn-submit' } },
  };
  const selection = buildSurfaceNodeSelection(nativeBoard, payload);
  assert.equal(selection.isSurfaceNode, true);
  assert.equal(selection.boardId, 'ios-order');
  assert.equal(selection.route, '/order/detail');
  assert.equal(selection.scrollX, 0);
  assert.equal(selection.scrollY, 0);
  assert.equal(selection.element.selector, '[accessibility-id="submit_order"]');
  assert.equal(selection.element.tag, 'view');
  assert.equal(selection.element.text, '提交订单');
  assert.equal(selection.element.surfaceKind, 'native-app');
  assert.equal(selection.element.unit, 'pt');
  assert.deepEqual(selection.element.rect, { x: 24, y: 720, w: 342, h: 48 });
  assert.deepEqual(selection.element.anchor, payload.anchor);
  assert.equal(selection.element.computed.width, '342pt');
  assert.equal(selection.element.computed.height, '48pt');
  assert.equal(selection.element.computed.fontSize, '16pt');
  assert.equal(selection.element.computed.borderRadius, '12pt');
  assert.equal(selection.element.computed.backgroundColor, '#1677ff');
  assert.equal(selection.element.styles.width.computed, '342pt');
  assert.equal(selection.element.styles.fontSize.inline, '');
  assert.equal(selection.element.hasDirectText, true);

  // role 优先于默认 'view'
  const withRole = buildSurfaceNodeSelection(nativeBoard, { ...payload, role: 'Button' });
  assert.equal(withRole.element.tag, 'Button');

  // 离线单位编辑增量计算不依赖 iframe
  const edited = computeOfflineSurfaceChanges([], selection.element, { fontSize: '18pt', backgroundColor: '#0055cc' });
  assert.deepEqual(edited, [
    { prop: 'fontSize', before: '16pt', after: '18pt', value: '18pt' },
    { prop: 'backgroundColor', before: '#1677ff', after: '#0055cc', value: '#0055cc' },
  ]);
  const reverted = computeOfflineSurfaceChanges(edited, selection.element, { backgroundColor: null });
  assert.deepEqual(reverted, [{ prop: 'fontSize', before: '16pt', after: '18pt', value: '18pt' }]);
  assert.deepEqual(computeOfflineSurfaceChanges(edited, selection.element, {}, true), []);

  // 交接单保留端类型与度量单位
  const page = surfacePageInfo(nativeBoard, selection);
  assert.equal(page.isSurfaceNode, true);
  assert.equal(page.surfaceKind, 'native-app');
  assert.equal(page.unit, 'pt');
  const drafts = replaceDraft(new Map(), page, selection.element, edited);
  const handoff = buildHandoff(drafts, '2026-12-25T00:00:00.000Z');
  assert.equal(handoff.pages[0].surfaceKind, 'native-app');
  assert.equal(handoff.pages[0].unit, 'pt');
  assert.equal(handoff.pages[0].elements[0].changes[0].after, '18pt');

  // 异常输入安全返回 null
  assert.equal(buildSurfaceNodeSelection(null, payload), null);
  assert.equal(buildSurfaceNodeSelection(nativeBoard, {}), null);
});

test('[业务] StyleInspector 渲染离线控件树节点时不依赖真实 iframe 且显示对应端单位', async t => {
  const prevCss = globalThis.CSS;
  if (!prevCss) globalThis.CSS = { supports: () => true };
  t.after(() => {
    if (prevCss === undefined) delete globalThis.CSS;
    else globalThis.CSS = prevCss;
  });
  const { StyleInspector } = await loadBundledModule('src/inspector/style-inspector.jsx', { jsx: 'automatic' });
  const { MiYooProvider, canvasTheme } = await loadBundledModule('src/ui/controls.jsx', { jsx: 'automatic' });
  const miniappBoard = makeMiniappBoard();
  const selection = buildSurfaceNodeSelection(miniappBoard, {
    boardId: miniappBoard.id,
    route: '/pages/home/index',
    surfaceKind: 'miniapp',
    unit: 'rpx',
    nodeId: 'hero-title',
    role: 'Text',
    selector: '[data-testid="hero-title"]',
    text: '欢迎',
    bounds: { x: 32, y: 120, w: 686, h: 64 },
    styleTokens: { fontSize: 32, color: '#222222' },
  });
  const selectedPage = surfacePageInfo(miniappBoard, selection);
  const html = renderToStaticMarkup(
    React.createElement(
      MiYooProvider,
      { theme: canvasTheme, mode: 'light' },
      React.createElement(StyleInspector, {
        styles: {
          frame: { documentKey: selection.key, ready: false, state: { route: selection.route, scrollX: 0, scrollY: 0 } },
          element: selection.element,
          selectedPage,
          refreshed: false,
          drafts: new Map(),
          sharedCount: 1,
          pending: false,
          restore: () => {},
          edit: () => {},
        },
        notice: '',
      }),
    ),
  );
  assert.ok(html.includes('Text'));
  assert.ok(html.includes('rpx'));
  assert.ok(html.includes('32'));
});

test('[业务] boardHasAwaitingVerifyChanges 与 resolveBoardVisualDiff 严格按待验收状态与改前快照源激活对比', () => {
  const board = makeNativeBoard({
    source: {
      kind: 'native-app',
      beforeSnapshotSrc: 'assets/order-before.png',
      snapshotSrc: 'assets/order-after.png',
    },
  });

  // pending / notified / acked / verified 均不激活
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeItems: [{ boardId: 'ios-order', status: 'pending', unifiedState: 'pending' }],
  }), false);
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeItems: [{ boardId: 'ios-order', status: 'done', unifiedState: 'verified' }],
  }), false);
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeBatches: [{ sceneIds: ['ios-order'], status: 'acked' }],
  }), false);
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeItems: [{ boardId: 'other-board', status: 'replied' }],
  }), false);

  // awaiting_verify / done / replied 命中 changeItems 或 changeBatches
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeItems: [{ sceneId: 'ios-order', unifiedState: 'awaiting_verify' }],
  }), true);
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeItems: [{ boardId: 'ios-order', status: 'done' }],
  }), true);
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeItems: [{ boardId: 'ios-order', status: 'replied' }],
  }), true);
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeBatches: [{ frozenItems: [{ sceneId: 'ios-order' }], status: 'done' }],
  }), true);
  assert.equal(boardHasAwaitingVerifyChanges('ios-order', {
    changeBatches: [{ sceneIds: ['ios-order'], status: 'replied' }],
  }), true);

  // 改前快照源优先级：source.beforeSnapshotSrc > beforePoster > bridges.getBeforeSnapshot(id)
  const bridges = { getBeforeSnapshot: id => (id === 'ios-order' ? 'data:image/png;base64,bridge' : null) };
  assert.equal(resolveBeforeSnapshotSrc(
    { id: 'ios-order', beforePoster: 'assets/poster.png', source: { beforeSnapshotSrc: 'assets/src-before.png' } },
    { bridges },
  ), '/assets/src-before.png');
  assert.equal(resolveBeforeSnapshotSrc(
    { id: 'ios-order', beforePoster: 'https://example.com/poster-before.png', source: {} },
    { bridges },
  ), 'https://example.com/poster-before.png');
  assert.equal(resolveBeforeSnapshotSrc({ id: 'ios-order', source: {} }, { bridges }), 'data:image/png;base64,bridge');
  assert.equal(resolveBeforeSnapshotSrc({ id: 'ios-order', source: { beforeSnapshotSrc: '../secret.png' } }), null);

  // 无改前快照源时返回 null；条件齐备时组装 visualDiff 对象
  assert.equal(resolveBoardVisualDiff({
    board: { id: 'ios-order', source: {} },
    changeItems: [{ boardId: 'ios-order', status: 'done' }],
  }), null);
  const diff = resolveBoardVisualDiff({
    board,
    changeItems: [{ boardId: 'ios-order', status: 'replied' }],
    mode: 'overlay',
    opacity: 0.4,
  });
  assert.equal(diff.beforeSrc, '/assets/order-before.png');
  assert.equal(diff.mode, 'overlay');
  assert.equal(diff.opacity, 0.4);
  assert.equal(diff.showToggle, true);
});

test('[业务] DeviceFrame 在 visualDiff 激活时渲染改前叠影层与模式切换条', async () => {
  const { DeviceFrame } = await loadBundledModule('src/board/device-frame.jsx', { jsx: 'automatic' });
  const { MiYooProvider, canvasTheme } = await loadBundledModule('src/ui/controls.jsx', { jsx: 'automatic' });
  const board = makeNativeBoard();
  const html = renderToStaticMarkup(
    React.createElement(
      MiYooProvider,
      { theme: canvasTheme, mode: 'light' },
      React.createElement(DeviceFrame, {
        board,
        source: null,
        display: 'snapshot',
        interactive: false,
        mode: 'preview',
        bridges: {
          subscribe: () => () => {},
          get: () => null,
          getStack: () => null,
          version: () => 0,
        },
        visualDiff: {
          beforeSrc: '/assets/order-before.png',
          mode: 'overlay',
          opacity: 0.6,
          showToggle: true,
        },
      }),
    ),
  );
  assert.ok(html.includes('data-testid="visual-diff-before-layer"'));
  assert.ok(html.includes('data-testid="visual-diff-toggle"'));
  assert.ok(html.includes('data-testid="visual-diff-opacity-control"'));
});

test('[业务] forwardBoardAnnotation 将第 3 参数 domAnchor 完整透传至 review.add', () => {
  const calls = [];
  const review = { add: (...args) => calls.push(args) };
  const board = makeNativeBoard();
  const point = { x: 0.5, y: 0.88 };
  const domAnchor = {
    surfaceKind: 'native-app',
    unit: 'pt',
    element: { nodeId: 'btn-submit', selector: '[accessibility-id="submit_order"]' },
  };
  forwardBoardAnnotation(review, board, point, domAnchor);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [board, point, domAnchor]);
});

test('[业务] locateWorkspaceChangeItem：离线 uiTree 画板直接定位控件并打开检查器，不等待 iframe（#130）', async t => {
  const { locateWorkspaceChangeItem } = await loadBundledModule('src/workspace/workspace-change-sheet.jsx', { jsx: 'automatic' });
  const nativeBoard = makeNativeBoard();
  const miniappBoard = makeMiniappBoard();
  const webBoard = { id: 'web-home', title: 'Web 首页', w: 1280, h: 800, source: { kind: 'url', service: 'web', path: '/' } };
  const boards = new Map([[nativeBoard.id, nativeBoard], [miniappBoard.id, miniappBoard], [webBoard.id, webBoard]]);

  let waitForFrameCalls = 0;
  let selectedIds = [];
  const missingTargets = new Map();
  const surfacePicks = [];
  const webLocates = [];
  const webFrame = {
    ready: true,
    state: { route: '/', viewport: { w: 1280, h: 800 } },
    request: async (_cmd, payload) => (payload?.selector === '.hero' ? { rect: { x: 10, y: 20, w: 200, h: 40 } } : null),
  };
  const bridges = {
    get: id => (id === 'web-home' ? webFrame : null),
    subscribe: () => { waitForFrameCalls += 1; return () => {}; },
  };
  const makeCtx = () => ({
    locating: { current: 0 },
    changeSheet: {
      state: { selectedItemId: null },
      selectItem: () => {},
      markMissingTarget: (id, flag) => missingTargets.set(id, flag),
      markOtherPage: () => {},
      setOpen: () => {},
    },
    clearSelectedChangeItem: () => {},
    review: { leave: () => {}, stored: [] },
    model: { boards },
    entries: [],
    current: { id: 'g1' },
    chooseScene: () => {},
    setSelectedIds: ids => { selectedIds = ids; },
    mode: 'edit',
    changeMode: () => {},
    drawerLayout: false,
    locateBoard: () => true,
    capabilities: { canCollaborateAgent: false },
    companion: {},
    bridges,
    styles: {
      selectSurfaceNode: (board, payload, opts) => surfacePicks.push({ board, payload, opts }),
      locate: (page, item) => webLocates.push({ page, item }),
    },
    cameraControlRef: { current: null },
  });

  // 1) native-app 与无 iframe miniapp 离线 uiTree 样式项：零 waitForFrame，直接选中画板并打开多端检查器
  const nativeItem = { id: 's-ios', kind: 'style', sceneId: 'ios-order', route: '/order/detail', selector: 'btn-submit', prop: 'fontSize' };
  await locateWorkspaceChangeItem(nativeItem, makeCtx());
  assert.equal(waitForFrameCalls, 0);
  assert.deepEqual(selectedIds, ['ios-order']);
  assert.equal(missingTargets.get('s-ios'), false);
  assert.equal(surfacePicks[0]?.payload.nodeId, 'btn-submit');
  assert.equal(surfacePicks[0]?.payload.unit, 'pt');
  assert.deepEqual(surfacePicks[0]?.opts, { enterEdit: true });

  const mpItem = { id: 's-mp', kind: 'style', sceneId: 'mp-home', route: '/pages/home/index', selector: 'hero-title', prop: 'fontSize' };
  await locateWorkspaceChangeItem(mpItem, makeCtx());
  assert.equal(waitForFrameCalls, 0);
  assert.deepEqual(selectedIds, ['mp-home']);
  assert.equal(missingTargets.get('s-mp'), false);
  assert.equal(surfacePicks[1]?.payload.nodeId, 'hero-title');
  assert.equal(surfacePicks[1]?.payload.unit, 'rpx');

  // 2) 离线 uiTree 中确实不存在的控件仍标记 missingTarget
  const ghostItem = { id: 's-ghost', kind: 'style', sceneId: 'ios-order', route: '/order/detail', selector: 'ghost-node', prop: 'fontSize' };
  await locateWorkspaceChangeItem(ghostItem, makeCtx());
  assert.equal(missingTargets.get('s-ghost'), true);

  // 3) Web iframe 画板保持原有路径零变化
  const prevRaf = globalThis.requestAnimationFrame;
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  globalThis.requestAnimationFrame = cb => { cb(); return 0; };
  globalThis.document = { querySelector: () => null, getElementById: () => null };
  globalThis.CSS = { ...(prevCss || {}), escape: s => String(s) };
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevCss === undefined) delete globalThis.CSS;
    else globalThis.CSS = prevCss;
  });
  const webItem = { id: 's-web', kind: 'style', sceneId: 'web-home', route: '/', selector: '.hero', prop: 'color' };
  await locateWorkspaceChangeItem(webItem, makeCtx());
  assert.equal(missingTargets.get('s-web'), false);
  assert.equal(webLocates.length, 1);
  assert.equal(webLocates[0].page.sceneId, 'web-home');
});

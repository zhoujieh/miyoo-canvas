import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGroupMoveItems,
  canHandleCanvasPaste,
  clampFreeText,
  collectHistoryProtectedAssetSrcs,
  collectImageAssetSrcs,
  computeAutoTextHeight,
  computeGroupDragPosition,
  elementsInMarquee,
  findEvictedAssetSrcs,
  initialImageSize,
  initialTextSize,
  DEFAULT_FREE_TEXT_WIDTH,
  clampFontSize,
  measureFreeTextNatural,
  mergePaintedScene,
  resolveGroupDragMembers,
  resolveTextToolbar,
  oneLineTextHeight,
  FREE_FONT_SIZE_PRESETS,
  MIN_FREE_TEXT_HEIGHT,
  maxWidthOf,
  renderedTextWidth,
  resizeFreeElement,
  resizeTextWidth,
  shouldStopElementGestureOnMove,
  isUntouchedAutoWidth,
  withMeasuredScene,
  resolvePasteWorldPoint,
} from '../../src/canvas/free-elements-model.mjs';
import { setBoardMove } from '../../src/canvas/canvas-guides.mjs';
import { computeLayoutAvoidance } from '../../src/canvas/board-avoidance.mjs';
import { executeUpdateElement, planPropertyRestore } from '../../src/canvas/property-history.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createSceneModel, overviewId } from '../../src/workspace/scene-model.mjs';

const { dispatchCanvasDeleteKeydown, dispatchReviewKeydown } = await loadBundledModule('src/review/review-tools.jsx');

test('canHandleCanvasPaste 仅焦点在画布且无输入框/弹窗时允许粘贴', () => {
  const makeNode = (tag, matched = '') => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isContentEditable: false,
    matches: sel => matched.split(',').filter(Boolean).some(part => sel.includes(part)),
    closest: sel => (matched && matched.split(',').filter(Boolean).some(part => sel.includes(part)) ? {} : null),
  });

  const canvasTarget = makeNode('div', '');
  assert.equal(canHandleCanvasPaste({ target: canvasTarget, defaultPrevented: false }, { active: true }), true);
  assert.equal(canHandleCanvasPaste({ target: canvasTarget, defaultPrevented: false }, { active: false }), false);
  assert.equal(canHandleCanvasPaste({ target: canvasTarget, defaultPrevented: false }, { active: true, hasOpenLayer: true }), false);

  const textareaTarget = makeNode('textarea', 'textarea');
  assert.equal(canHandleCanvasPaste({ target: textareaTarget, defaultPrevented: false }, { active: true, isEditing: true }), false);

  const inspectorTarget = makeNode('div', '.inspector-panel');
  assert.equal(canHandleCanvasPaste({ target: inspectorTarget, defaultPrevented: false }, { active: true }), false);

  const commentPopoverTarget = makeNode('div', '[data-review-popover]');
  assert.equal(canHandleCanvasPaste({ target: commentPopoverTarget, defaultPrevented: false }, { active: true }), false);
});

test('[业务] resolvePasteWorldPoint 优先落在画布内鼠标位置，否则落在视图中心', () => {
  const viewportRect = { left: 100, top: 50, width: 800, height: 600, right: 900, bottom: 650 };
  const camera = { x: 200, y: 100, s: 2 };

  const atPointer = resolvePasteWorldPoint({ pointer: { x: 300, y: 250 }, viewportRect, camera });
  assert.deepEqual(atPointer, { x: 300, y: 200 });

  const atCenterNoPointer = resolvePasteWorldPoint({ pointer: null, viewportRect, camera });
  assert.deepEqual(atCenterNoPointer, { x: 400, y: 250 });

  const atCenterOutside = resolvePasteWorldPoint({ pointer: { x: 20, y: 20 }, viewportRect, camera });
  assert.deepEqual(atCenterOutside, { x: 400, y: 250 });
});

test('[业务] resizeFreeElement 支持等比缩放图片与自由缩放文本，并限制最小尺寸', () => {
  const imgOrigin = { x: 100, y: 100, w: 200, h: 100 };
  const resizedImg = resizeFreeElement(imgOrigin, 'se', { x: 100, y: 20 }, 1, { lockAspect: true });
  assert.deepEqual(resizedImg, { x: 100, y: 100, w: 300, h: 150 });

  const clamped = resizeFreeElement(imgOrigin, 'nw', { x: 400, y: 400 }, 1, { lockAspect: false, minW: 24, minH: 24 });
  assert.equal(clamped.w, 24);
  assert.equal(clamped.h, 24);

  // 四角等比：nw/ne/sw 同样保持比例；极端缩小时最小尺寸保护且比例不变形
  const nw = resizeFreeElement(imgOrigin, 'nw', { x: -100, y: 0 }, 1, { lockAspect: true });
  assert.deepEqual(nw, { x: 0, y: 50, w: 300, h: 150 });
  // 四边自由缩放：n/s/e/w 均独立调整对应边
  assert.deepEqual(resizeFreeElement(imgOrigin, 'e', { x: 60, y: 20 }, 1, { lockAspect: true }), { x: 100, y: 100, w: 260, h: 100 });
  assert.deepEqual(resizeFreeElement(imgOrigin, 'w', { x: -40, y: 20 }, 1, { lockAspect: true }), { x: 60, y: 100, w: 240, h: 100 });
  assert.deepEqual(resizeFreeElement(imgOrigin, 's', { x: 20, y: 50 }, 1, { lockAspect: true }), { x: 100, y: 100, w: 200, h: 150 });
  assert.deepEqual(resizeFreeElement(imgOrigin, 'n', { x: 20, y: -30 }, 1, { lockAspect: true }), { x: 100, y: 70, w: 200, h: 130 });
  // 自由文本支持上下边缘 n/s 调整高度并保持不小于内容自动高度
  const txtSouth = resizeTextWidth({ x: 20, y: 40, w: 200, h: 50 }, 's', { x: 0, y: 70 }, 1, { measureHeight: () => 40 });
  assert.deepEqual(txtSouth, { x: 20, y: 40, w: 200, maxW: 200, fixedWidth: true, h: 120 });
  const txtNorth = resizeTextWidth({ x: 20, y: 40, w: 200, h: 50 }, 'n', { x: 0, y: -30 }, 1, { measureHeight: () => 40 });
  assert.deepEqual(txtNorth, { x: 20, y: 10, w: 200, maxW: 200, fixedWidth: true, h: 80 });
  const wide = { x: 0, y: 0, w: 400, h: 40 };
  const tiny = resizeFreeElement(wide, 'se', { x: -9999, y: -9999 }, 1, { lockAspect: true, minW: 24, minH: 24 });
  assert.ok(tiny.w >= 24 && tiny.h >= 24);
  assert.ok(Math.abs(tiny.w / tiny.h - 10) < 0.5, `比例应保持 (${tiny.w}x${tiny.h})`);
  assert.equal(DEFAULT_FREE_TEXT_WIDTH, 800);

  assert.deepEqual(initialImageSize(1920, 960, 480), { w: 480, h: 240 });
  const textSize = initialTextSize('你好世界');
  assert.ok(textSize.w >= 80 && textSize.h >= 32);
});

test('[业务] elementsInMarquee 命中相交自由元素', () => {
  const elements = [
    { id: 'el-1', x: 10, y: 10, w: 50, h: 30 },
    { id: 'el-2', x: 200, y: 200, w: 80, h: 40 },
  ];
  assert.deepEqual(elementsInMarquee(elements, { left: 0, top: 0, right: 40, bottom: 40 }), ['el-1']);
});

test('[业务] createSceneModel 自由元素不触发未分组也不影响画板自动排版', () => {
  const baseCanvas = {
    schema: 'miyoo/0',
    groups: [{ id: 'g-main', title: '主流程', kind: 'flow' }],
    scenes: [
      { id: 'b1', parent: 'g-main', title: 'A', source: { kind: 'placeholder' } },
      { id: 'b2', parent: 'g-main', title: 'B', source: { kind: 'placeholder' } },
    ],
  };
  const withElementsCanvas = {
    ...baseCanvas,
    elements: [
      { id: 'txt-1', kind: 'text', scene: 'g-main', text: '备注' },
      { id: 'img-1', kind: 'image', src: 'assets/a.png', naturalWidth: 100, naturalHeight: 80 },
    ],
  };
  const layout = {
    schema: 'miyoo/0',
    nodes: {
      'txt-1': { x: 20, y: 30, w: 120, h: 40 },
      'img-1': { x: 50, y: 60, w: 100, h: 80 },
    },
  };

  const m1 = createSceneModel(baseCanvas, { schema: 'miyoo/0', nodes: {} }, {});
  const m2 = createSceneModel(withElementsCanvas, layout, {});
  assert.deepEqual(m2.scene('g-main').boards, m1.scene('g-main').boards);
  assert.equal(m2.navigation.flatMap(g => g.items).some(item => item.id === ':ungrouped'), false);
  assert.equal(m2.scene('g-main').elements.length, 1);
  assert.equal(m2.scene('g-main').elements[0].id, 'txt-1');
  assert.equal(m2.scene(overviewId).elements.length, 2);
});

test('[撤销] planPropertyRestore 支持自由元素 addElement / updateElement / deleteElements 撤销重做', () => {
  const el = { id: 'txt-1', kind: 'text', text: 'hello' };
  const addEntry = {
    kind: 'addElement',
    element: el,
    index: 0,
    layout: { before: { 'txt-1': null }, after: { 'txt-1': { x: 10, y: 20, w: 100, h: 36 } } },
  };
  const dataWithEl = {
    canvas: { schema: 'miyoo/0', elements: [el] },
    layout: { schema: 'miyoo/0', nodes: { 'txt-1': { x: 10, y: 20, w: 100, h: 36 } } },
  };
  const undoAdd = planPropertyRestore(addEntry, dataWithEl, false);
  assert.equal(undoAdd.ok, true);
  assert.deepEqual(undoAdd.canvasBody, { op: 'deleteElements', ids: ['txt-1'] });
  assert.deepEqual(undoAdd.layoutNodes, { 'txt-1': null });

  const redoAdd = planPropertyRestore(addEntry, { canvas: { schema: 'miyoo/0', elements: [] }, layout: { nodes: {} } }, true);
  assert.equal(redoAdd.ok, true);
  assert.equal(redoAdd.canvasBody.op, 'restoreElements');

  const updateEntry = {
    kind: 'updateElement',
    id: 'txt-1',
    before: { text: 'hello' },
    after: { text: 'world' },
  };
  const undoUpdate = planPropertyRestore(updateEntry, { canvas: { elements: [{ id: 'txt-1', kind: 'text', text: 'world' }] } }, false);
  assert.equal(undoUpdate.ok, true);
  assert.deepEqual(undoUpdate.canvasBody, { op: 'updateElement', id: 'txt-1', changes: { text: 'hello' } });

  const delEntry = {
    kind: 'deleteElements',
    elements: [{ index: 0, item: el }],
    layout: { before: { 'txt-1': { x: 10, y: 20, w: 100, h: 36 } }, after: { 'txt-1': null } },
  };
  const undoDel = planPropertyRestore(delEntry, { canvas: { elements: [] }, layout: { nodes: {} } }, false);
  assert.equal(undoDel.ok, true);
  assert.equal(undoDel.canvasBody.op, 'restoreElements');
});

test('[业务] 快捷键 T 切换文本模式，Delete/Backspace 支持删除单个选中的自由元素', () => {
  let mode = 'preview';
  let prevented = false;
  const handledT = dispatchReviewKeydown({
    key: 't',
    defaultPrevented: false,
    repeat: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    target: { closest: () => null },
    preventDefault: () => { prevented = true; },
  }, {
    active: true,
    mode,
    changeMode: next => { mode = next; },
    togglePanels: () => {},
    openHelp: () => {},
    dismissExpanded: () => false,
    dismissInspector: () => false,
    restore: () => false,
  }, () => false);
  assert.equal(handledT, true);
  assert.equal(prevented, true);
  assert.equal(mode, 'text');

  let deleted = false;
  const handledDel = dispatchCanvasDeleteKeydown({
    key: 'Backspace',
    defaultPrevented: false,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: { isContentEditable: false, closest: () => null },
    preventDefault: () => {},
  }, {
    active: true,
    mode: 'preview',
    hasGuideSelection: false,
    selectedCount: 1,
    canDeleteSingle: true,
    onDelete: () => { deleted = true; },
  });
  assert.equal(handledDel, true);
  assert.equal(deleted, true);
});

test('[撤销] B1: 第二个分组的自由元素与总览共享世界坐标，未归属元素仅在总览出现且不穿透其他场景（#167）', () => {
  const canvas = {
    schema: 'miyoo/0',
    groups: [
      { id: 'ga', title: '分组 A', kind: 'flow' },
      { id: 'gb', title: '分组 B', kind: 'flow' },
      { id: 'gc', title: '新建空白场景', kind: 'free', nav: true },
    ],
    scenes: [
      { id: 'sa1', parent: 'ga', title: 'A1', source: { kind: 'placeholder' } },
      { id: 'sb1', parent: 'gb', title: 'B1', source: { kind: 'placeholder' } },
    ],
    elements: [
      { id: 'el-gb', kind: 'text', scene: 'gb', text: 'B 分组便签' },
      { id: 'el-global', kind: 'text', text: '未归属便签' },
    ],
  };
  const layout = {
    schema: 'miyoo/0',
    nodes: {
      'el-gb': { x: 100, y: 100, w: 120, h: 40 },
      'el-global': { x: 240, y: 180, w: 140, h: 40 },
    },
  };
  const model = createSceneModel(canvas, layout, {});
  const gbEl = model.scene('gb').elements.find(e => e.id === 'el-gb');
  const overviewEl = model.scene(overviewId).elements.find(e => e.id === 'el-gb');
  assert.equal(gbEl.x, 100);
  assert.equal(gbEl.y, 100);
  assert.equal(overviewEl.x, 100);
  assert.equal(overviewEl.y, 100);

  assert.equal(model.scene('ga').elements.some(e => e.id === 'el-global'), false);
  assert.equal(model.scene('gb').elements.some(e => e.id === 'el-global'), false);
  assert.equal(model.scene('gc').elements.some(e => e.id === 'el-global'), false);
  assert.equal(model.scene('gc').elements.length, 0);
  const ovGlobal = model.scene(overviewId).elements.find(e => e.id === 'el-global');
  assert.deepEqual([ovGlobal.x, ovGlobal.y], [240, 180]);

  const addEntry = {
    kind: 'addElement',
    element: { id: 'el-gb', kind: 'text', scene: 'gb', text: 'B 分组便签' },
    index: 0,
    layout: { before: { 'el-gb': null }, after: { 'el-gb': { x: 100, y: 100, w: 120, h: 40 } } },
  };
  const undo = planPropertyRestore(addEntry, { canvas: { elements: [addEntry.element] }, layout }, false);
  assert.equal(undo.ok, true);
  assert.deepEqual(undo.layoutNodes, { 'el-gb': null });
  const redo = planPropertyRestore(addEntry, { canvas: { elements: [] }, layout: { nodes: {} } }, true);
  assert.equal(redo.ok, true);
  assert.deepEqual(redo.layoutNodes, { 'el-gb': { x: 100, y: 100, w: 120, h: 40 } });
});

test('[撤销] S2 & S4 & S7: 文本截断上限、原子混合删除撤销及局部避让不移动自由元素', () => {
  const clamped = clampFreeText('a'.repeat(20050));
  assert.equal(clamped.truncated, true);
  assert.equal(clamped.text.length, 20000);

  const emojiBoundary = clampFreeText(`${'a'.repeat(19999)}😀tail`);
  assert.equal(emojiBoundary.truncated, true);
  assert.equal(emojiBoundary.text.length, 19999);
  assert.equal(emojiBoundary.text.isWellFormed(), true);

  const mixedEntry = {
    kind: 'deleteMixed',
    scenes: [{ index: 0, item: { id: 's1', parent: 'g1', title: 'S1', source: { kind: 'placeholder' } } }],
    links: [],
    variants: [],
    elements: [{ index: 0, item: { id: 'el-1', kind: 'text', text: 'hi' } }],
    layout: { before: { s1: { x: 10, y: 20 }, 'el-1': { x: 50, y: 60, w: 100, h: 36 } }, after: { s1: null, 'el-1': null } },
  };
  const undoMixed = planPropertyRestore(mixedEntry, { canvas: { scenes: [], elements: [] }, layout: { nodes: {} } }, false);
  assert.equal(undoMixed.ok, true);
  assert.equal(undoMixed.canvasBody.op, 'restoreMixed');
  assert.deepEqual(undoMixed.layoutNodes, mixedEntry.layout.before);

  const devices = {
    mobile: { w: 390, h: 844 },
    desktop: { w: 1440, h: 900 },
  };
  const beforeCanvas = {
    scenes: [
      { id: 'b1', parent: 'g1', title: 'B1', device: 'mobile', source: { kind: 'placeholder' } },
      { id: 'b2', parent: 'g1', title: 'B2', device: 'mobile', source: { kind: 'placeholder' } },
    ],
    groups: [{ id: 'g1', kind: 'flow', title: 'G1' }],
    elements: [{ id: 'el-free', kind: 'text', text: 'note' }],
  };
  const afterCanvas = {
    ...beforeCanvas,
    scenes: [
      { id: 'b1', parent: 'g1', title: 'B1', device: 'desktop', source: { kind: 'placeholder' } },
      { id: 'b2', parent: 'g1', title: 'B2', device: 'mobile', source: { kind: 'placeholder' } },
    ],
  };
  const avoidance = computeLayoutAvoidance({
    beforeCanvas,
    afterCanvas,
    devices,
    layout: {
      nodes: {
        g1: { x: 0, y: 0 },
        b1: { x: 0, y: 0 },
        b2: { x: 480, y: 0 },
        'el-free': { x: 420, y: 120, w: 180, h: 48 },
      },
    },
  });
  assert.equal(avoidance.movedIds.includes('b2'), true);
  assert.equal(Object.hasOwn(avoidance.after, 'el-free'), false);
  assert.equal(Object.hasOwn(avoidance.before, 'el-free'), false);
  assert.equal(avoidance.movedIds.includes('el-free'), false);
});

test('[撤销] 文本元素高度自适应纯计算，手柄调整最大宽度（渲染宽度随内容）并同步还原 h 撤销重做', async () => {
  assert.equal(computeAutoTextHeight(0), MIN_FREE_TEXT_HEIGHT);
  assert.equal(computeAutoTextHeight(Number.NaN), MIN_FREE_TEXT_HEIGHT);
  assert.equal(computeAutoTextHeight(84.2), 85);

  // 渲染宽度 = min(自然宽度, 最大宽度)，下限 48。
  assert.equal(renderedTextWidth(30, 800), 48);
  assert.equal(renderedTextWidth(120.2, 800), 121);
  assert.equal(renderedTextWidth(900, 800), 800);
  assert.equal(renderedTextWidth(0, 800), 48);

  // 旧数据（无 maxW）等价于最大宽度 w；图片 maxWidthOf 取 w。
  assert.equal(maxWidthOf({ kind: 'text', w: 800 }), 800);
  assert.equal(maxWidthOf({ kind: 'text', w: 800, maxW: 300 }), 300);

  const origin = { x: 100, y: 120, w: 150, h: 60, fixedWidth: false };
  // 自动宽文本当前渲染 150：右手柄向左拖 50 → 立刻以当前宽度为起点缩为固定宽 100，左边锚点不动。
  const narrowed = resizeTextWidth(origin, 'se', { x: -50, y: 90 }, 1, {
    minH: MIN_FREE_TEXT_HEIGHT,
    measureHeight: w => (w < 120 ? 110 : 60),
  });
  assert.deepEqual(narrowed, { x: 100, y: 120, w: 100, maxW: 100, fixedWidth: true, h: 110 });

  // 左手柄：以渲染右边缘（100 + 90 = 190）为锚点；向右拖 30 缩窄为 60，x 随之右移到 130。
  const westNarrowed = resizeTextWidth({ x: 100, y: 120, w: 90, h: 60, fixedWidth: false }, 'nw', { x: 30, y: -50 }, 1, {
    minH: MIN_FREE_TEXT_HEIGHT,
    measureHeight: () => 96,
  });
  assert.deepEqual(westNarrowed, { x: 130, y: 120, w: 60, maxW: 60, fixedWidth: true, h: 96 });

  // 左手柄向左拉宽 40：右边缘锚点不动，x 左移到 60，变为固定宽 130。
  const westWidened = resizeTextWidth({ x: 100, y: 120, w: 90, h: 60, fixedWidth: false }, 'w', { x: -40, y: 0 }, 1, {
    minH: MIN_FREE_TEXT_HEIGHT,
    measureHeight: () => 36,
  });
  assert.deepEqual(westWidened, { x: 60, y: 120, w: 130, maxW: 130, fixedWidth: true, h: 36 });

  // 短文本右手柄向右拉宽 120：直接突破内容自然宽度变为固定宽 270。
  const widened = resizeTextWidth(origin, 'e', { x: 120, y: 0 }, 1, {
    measureHeight: () => 60,
  });
  assert.equal(widened.w, 270);
  assert.equal(widened.maxW, 270);
  assert.equal(widened.fixedWidth, true);

  // 实测场景：自动宽短文本贴合内容，固定宽文本保持固定宽度不回缩；图片不变；框选按渲染宽度命中。
  const measured = withMeasuredScene({
    id: ':overview',
    elements: [
      { id: 'short', kind: 'text', text: '几个字', x: 0, y: 0, w: 200, h: 36, fixedWidth: false },
      { id: 'fixed', kind: 'text', text: '几个字', x: 0, y: 50, w: 260, h: 36, fixedWidth: true },
      { id: 'long', kind: 'text', text: '长'.repeat(80), x: 1000, y: 0, w: 200, h: 36, fixedWidth: false },
      { id: 'img', kind: 'image', src: 'a.png', x: 0, y: 100, w: 320, h: 240 },
    ],
  }, el => (el.id === 'short' || el.id === 'fixed' ? 60 : el.id === 'long' ? 1200 : 0));
  assert.deepEqual(measured.elements.map(el => [el.id, el.w, el.fixedWidth ?? true, maxWidthOf(el)]), [
    ['short', 60, false, 800], ['fixed', 260, true, 260], ['long', 800, false, 800], ['img', 320, true, 320],
  ]);
  assert.deepEqual(elementsInMarquee(measured.elements, { left: 0, top: 0, right: 100, bottom: 40 }), ['short']);
  assert.deepEqual(elementsInMarquee(measured.elements, { left: 100, top: 0, right: 900, bottom: 40 }), []);

  const data = {
    canvas: { elements: [{ id: 'txt-1', kind: 'text', text: '短文本' }] },
    layout: { nodes: { 'txt-1': { x: 100, y: 120, w: 200, h: 36 } } },
    etags: { canvas: 'c-1', layout: 'l-1' },
  };
  const calls = [];
  const committed = await executeUpdateElement({
    data,
    patchDocument: async (doc, body) => {
      calls.push({ doc, body });
      return { ok: true };
    },
    id: 'txt-1',
    changes: { text: '更长的一段自动换行文本内容' },
    layoutPatch: { h: 92 },
    order: 1,
  });
  assert.equal(committed.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(committed.entry.layout, {
    before: { 'txt-1': { h: 36 } },
    after: { 'txt-1': { h: 92 } },
  });

  const updatedData = {
    canvas: { elements: [{ id: 'txt-1', kind: 'text', text: '更长的一段自动换行文本内容' }] },
    layout: { nodes: { 'txt-1': { x: 100, y: 120, w: 200, h: 92 } } },
  };
  const undo = planPropertyRestore(committed.entry, updatedData, false);
  assert.equal(undo.ok, true);
  assert.deepEqual(undo.canvasBody, { op: 'updateElement', id: 'txt-1', changes: { text: '短文本' } });
  assert.deepEqual(undo.layoutNodes, { 'txt-1': { h: 36 } });

  const redo = planPropertyRestore(committed.entry, data, true);
  assert.equal(redo.ok, true);
  assert.deepEqual(redo.canvasBody, { op: 'updateElement', id: 'txt-1', changes: { text: '更长的一段自动换行文本内容' } });
  assert.deepEqual(redo.layoutNodes, { 'txt-1': { h: 92 } });
});

test('文本单行高度按字号×行高+上下内边距计算，随字号重算；编辑态最小高度即一行', () => {
  assert.equal(oneLineTextHeight(16), 32);
  assert.equal(oneLineTextHeight(8), Math.ceil(8 * 1.45) + 8);
  assert.equal(oneLineTextHeight(96), Math.ceil(96 * 1.45) + 8);
  assert.ok(oneLineTextHeight(32) > oneLineTextHeight(16), '字号变大单行高度同步变大');
  assert.equal(oneLineTextHeight(undefined), 32, '缺省字号按 16');
  assert.equal(oneLineTextHeight(1000), oneLineTextHeight(256), '超范围字号先夹取');
  // 初始一行：测得 0 / 一行内容时都不会撑成两行（最小高度 = 一行）
  assert.equal(computeAutoTextHeight(0, { minH: oneLineTextHeight(16) }), 32);
  assert.equal(computeAutoTextHeight(31.2, { minH: oneLineTextHeight(16) }), 32);
});

test('[业务] 内容行数变化时高度同步：两行测量值撑高，删回一行缩回最小一行', () => {
  const lineH = Math.ceil(16 * 1.45);
  const minH = oneLineTextHeight(16);
  const oneLine = computeAutoTextHeight(lineH + 8, { minH });
  const twoLines = computeAutoTextHeight(lineH * 2 + 8, { minH });
  assert.ok(twoLines > oneLine);
  assert.equal(computeAutoTextHeight(lineH + 8, { minH }), oneLine, '删除内容后高度缩回');
});

test('字号夹取到 8–256 并取整，非法值回退 16；预设均在范围内', () => {
  assert.equal(clampFontSize(7), 8);
  assert.equal(clampFontSize(257), 256);
  assert.equal(clampFontSize(12.6), 13);
  assert.equal(clampFontSize('abc'), 16);
  assert.equal(clampFontSize(null), 16);
  assert.ok(FREE_FONT_SIZE_PRESETS.every(size => clampFontSize(size) === size));
});

test('字号工具条显示条件：仅全文本选中且非编辑已有文本；含图片或未激活时不显示，且正确标记固定宽状态', () => {
  const elements = [
    { id: 'a', kind: 'text', fontSize: 24, fixedWidth: false },
    { id: 'b', kind: 'text', fixedWidth: true, w: 200 },
    { id: 'i', kind: 'image' },
  ];
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a'], elements }), {
    ids: ['a'],
    fontSize: 24,
    hasFixedWidth: false,
  });
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a', 'b'], elements }), {
    ids: ['a', 'b'],
    fontSize: 24,
    hasFixedWidth: true,
  });
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a', 'i'], elements }).ids, []);
  assert.deepEqual(resolveTextToolbar({ active: false, selectedList: ['a'], elements }).ids, []);
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a'], elements, editingId: 'a' }).ids, [], '编辑已有文本时不显示');
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a'], elements, editingId: 'a', draftId: 'a' }).ids, ['a'], '新建草稿编辑中显示');
});

test('[业务] 自动宽文本缩放手柄原地抬起视为未变化；真实拖动或固定宽/图片照常', () => {
  const autoText = { kind: 'text', x: 100, y: 120, w: 150, h: 60, fixedWidth: false, maxW: 800 };
  // 点住手柄不拖动：resizeTextWidth 以渲染宽度为起点，新宽度与渲染宽度相等 → 未变化（不写 w、不进撤销栈）。
  const untouched = resizeTextWidth(autoText, 'e', { x: 0, y: 0 }, 1, { measureHeight: () => 60 });
  assert.equal(untouched.w, 150);
  assert.equal(isUntouchedAutoWidth(autoText, untouched.w), true);
  // 亚像素位移四舍五入后仍是同宽，也视为未变化。
  const subpixel = resizeTextWidth(autoText, 'e', { x: 0.3, y: 0 }, 1, { measureHeight: () => 60 });
  assert.equal(isUntouchedAutoWidth(autoText, subpixel.w), true);

  // 真实拖动：新宽度不同 → 照常改最大宽度并落盘固定宽。
  const dragged = resizeTextWidth(autoText, 'e', { x: 40, y: 0 }, 1, { measureHeight: () => 60 });
  assert.equal(dragged.w, 190);
  assert.equal(dragged.fixedWidth, true);
  assert.equal(isUntouchedAutoWidth(autoText, dragged.w), false);

  // 固定宽文本：同宽也不走未变化分支（行为不变）。
  const fixedText = { kind: 'text', x: 100, y: 120, w: 150, h: 60, fixedWidth: true, maxW: 150 };
  assert.equal(isUntouchedAutoWidth(fixedText, 150), false);
  // 图片：不适用。
  assert.equal(isUntouchedAutoWidth({ kind: 'image', x: 0, y: 0, w: 200, h: 100 }, 200), false);
  // 无渲染宽度的自动宽文本（异常数据）：不做未变化判定，保持原行为。
  assert.equal(isUntouchedAutoWidth({ kind: 'text', x: 0, y: 0, h: 60, fixedWidth: false }, 150), false);
});

test('[业务] shouldStopElementGestureOnMove 仅在鼠标指针 buttons === 0 时触发防粘鼠兜底', () => {
  const gesture = { pointerId: 7, kind: 'move', dragging: true };
  assert.equal(shouldStopElementGestureOnMove(gesture, { pointerId: 7, pointerType: 'mouse', buttons: 0 }), true);
  assert.equal(shouldStopElementGestureOnMove(gesture, { pointerId: 7, pointerType: 'mouse', buttons: 1 }), false);
  assert.equal(shouldStopElementGestureOnMove(gesture, { pointerId: 7, pointerType: 'touch', buttons: 0 }), false);
  assert.equal(shouldStopElementGestureOnMove(gesture, { pointerId: 8, pointerType: 'mouse', buttons: 0 }), false);
  assert.equal(shouldStopElementGestureOnMove(null, { pointerId: 7, pointerType: 'mouse', buttons: 0 }), false);
});

test('[隔离] measureFreeTextNatural 估算标记按调用局部隔离，多画布并发测量互不串扰', () => {
  let estA = false;
  let estB = false;
  const sceneA = { elements: [{ id: 't1', kind: 'text', text: '中文折行测试', fixedWidth: false }] };
  const sceneB = { elements: [{ id: 't2', kind: 'text', text: '另一个画布', fixedWidth: false }] };

  withMeasuredScene(sceneA, el => measureFreeTextNatural(el.text, 16, { onEstimate: () => { estA = true; } }));
  assert.equal(estA, true, '无 DOM 时 A 触发估算回调');
  assert.equal(estB, false, 'A 的估算不污染 B 的局部标记');

  // 即使 B 只在未触发估算的测量路径上运行，也不会误消费 A 的标记
  withMeasuredScene(sceneB, () => 120);
  assert.equal(estB, false);
});

test('[撤销] 孤儿图片撤销保护：撤销/重做栈中的图片受保护，移出历史栈且无画布引用后才判定为可清理', () => {
  const imgA = { id: 'img-a', kind: 'image', src: 'assets/pasted-a.png' };
  const imgB = { id: 'img-b', kind: 'image', src: 'assets/pasted-b.png' };
  const addB = { kind: 'addElement', element: imgB, index: 1 };
  const delA = { kind: 'deleteElements', elements: [{ item: imgA, index: 0 }] };

  const prevHistory = { past: [delA], future: [addB] };
  assert.deepEqual([...collectImageAssetSrcs([imgA])], ['assets/pasted-a.png']);
  assert.deepEqual(
    [...collectHistoryProtectedAssetSrcs(prevHistory)].sort(),
    ['assets/pasted-a.png', 'assets/pasted-b.png'],
  );

  // 新操作清空 future（addB 移出重做栈），而 delA 仍在 past 中受撤销保护
  const nextHistory = { past: [delA, { kind: 'updateElement', id: 'txt-1' }], future: [] };
  assert.deepEqual(findEvictedAssetSrcs(prevHistory, nextHistory, []), ['assets/pasted-b.png']);
  // 若画布当前仍引用 imgB（例如其他元素复用同一 src），则不清理
  assert.deepEqual(findEvictedAssetSrcs(prevHistory, nextHistory, [imgB]), []);
});

test('[业务] resolveGroupDragMembers：多选自由元素与混选双起点均返回成组，选区外或 Section 混选回退单选（#218）', () => {
  const boards = [{ id: 'b1', x: 0, y: 0, w: 390, h: 844 }];
  const elements = [
    { id: 'txt-1', kind: 'text', x: 450, y: 40, w: 120, h: 32 },
    { id: 'img-1', kind: 'image', x: 600, y: 40, w: 200, h: 120 },
  ];

  const multiEl = resolveGroupDragMembers({
    selectedList: ['txt-1', 'img-1'],
    selectedSet: new Set(['txt-1', 'img-1']),
    triggerId: 'txt-1',
    boards,
    elements,
  });
  assert.equal(multiEl.hasBoards, false);
  assert.equal(multiEl.hasElements, true);
  assert.deepEqual([...multiEl.movingIds], ['txt-1', 'img-1']);

  const fromBoard = resolveGroupDragMembers({
    selectedList: ['b1', 'txt-1'],
    selectedSet: new Set(['b1', 'txt-1']),
    triggerId: 'b1',
    boards,
    elements,
  });
  const fromElement = resolveGroupDragMembers({
    selectedList: ['b1', 'txt-1'],
    selectedSet: new Set(['b1', 'txt-1']),
    triggerId: 'txt-1',
    boards,
    elements,
  });
  assert.equal(fromBoard.hasBoards && fromBoard.hasElements, true);
  assert.deepEqual([...fromBoard.movingIds], ['b1', 'txt-1']);
  assert.deepEqual([...fromElement.movingIds], ['b1', 'txt-1']);

  assert.equal(resolveGroupDragMembers({
    selectedList: ['txt-1', 'img-1'],
    selectedSet: new Set(['txt-1', 'img-1']),
    triggerId: 'b1',
    boards,
    elements,
  }), null, '选区外节点起拖回退单节点');
  assert.equal(resolveGroupDragMembers({
    selectedList: ['sec-1', 'txt-1'],
    selectedSet: new Set(['sec-1', 'txt-1']),
    triggerId: 'txt-1',
    boards,
    elements,
  }), null, 'Section + 自由元素不纳入本次混选拖动');
});

test('[业务] computeGroupDragPosition & mergePaintedScene：多选外包围盒磁吸、Alt/Shift 与混选同步预览（#218）', () => {
  const peer = { id: 'peer', x: 0, y: 100, w: 390, h: 844 };
  const txt = { id: 'txt-1', kind: 'text', x: 540, y: 103, w: 120, h: 32 };
  const img = { id: 'img-1', kind: 'image', x: 700, y: 103, w: 160, h: 100 };
  const board = { id: 'b1', x: 540, y: 200, w: 390, h: 844 };

  // 水平 Shift 锁轴 + 外包围盒 160 间距吸附（txt 左边 540 -> 550，Y 严守 103）
  const locked = computeGroupDragPosition({
    items: [txt, img],
    primary: txt,
    origin: { x: 0, y: 0 },
    point: { x: 12, y: -3 },
    peers: [peer],
    zoom: 1,
    snap: true,
    shift: true,
  });
  assert.deepEqual(locked.delta, { x: 10, y: 0 });
  assert.deepEqual(locked.positionsById['txt-1'], { x: 550, y: 103 });
  assert.deepEqual(locked.positionsById['img-1'], { x: 710, y: 103 });

  // Alt 关闭磁吸保留浮点位移
  const free = computeGroupDragPosition({
    items: [txt, img],
    primary: txt,
    origin: { x: 0, y: 0 },
    point: { x: 12.5, y: -2.5 },
    peers: [peer],
    zoom: 1,
    snap: false,
  });
  assert.deepEqual(free.delta, { x: 12.5, y: -2.5 });
  assert.deepEqual(free.spacing, []);

  // mergePaintedScene 双向合并 positionsById（画板起拖与元素起拖均同步更新两侧）
  const scene = { boards: [board, peer], elements: [txt, img] };
  const mixedPositions = { b1: { x: 560, y: 220 }, 'txt-1': { x: 560, y: 123 } };
  const fromEl = mergePaintedScene(scene, null, null, { ids: new Set(['b1', 'txt-1']), positionsById: mixedPositions, moving: true, hasBoards: true });
  assert.equal(fromEl.boards[0].x, 560);
  assert.equal(fromEl.elements[0].x, 560);
  assert.equal(fromEl.elements[0].w, 120);
  const fromBoard = mergePaintedScene(scene, { ids: new Set(['b1', 'txt-1']), positionsById: mixedPositions, moving: true, hasElements: true }, null, null);
  assert.equal(fromBoard.boards[0].y, 220);
  assert.equal(fromBoard.elements[0].y, 123);
  const single = mergePaintedScene(scene, null, null, { id: 'txt-1', x: 580, y: 140, w: 120, h: 32 });
  assert.equal(single.elements[0].x, 580);
  assert.equal(single.boards[0].x, 540);
});

test('[撤销] buildGroupMoveItems：保留自动宽文本语义与容器内画板本地坐标，单条 nodes 记录一步撤销/重做（#218）', () => {
  const model = createSceneModel({
    schema: 'miyoo/0',
    groups: [{ id: 'g1', kind: 'flow', title: 'G1' }],
    scenes: [
      { id: 'b-in', parent: 'g1', title: 'B1', source: { kind: 'placeholder' } },
      { id: 'b-auto', title: 'B2', source: { kind: 'placeholder' } },
    ],
    elements: [
      { id: 'txt-auto', kind: 'text', text: '自动宽' },
      { id: 'img-1', kind: 'image', src: 'assets/a.png', naturalWidth: 100, naturalHeight: 80 },
    ],
  }, {
    schema: 'miyoo/0',
    nodes: {
      g1: { x: 100, y: 200 },
      'b-in': { x: 20, y: 30, w: 390, h: 844 },
      'txt-auto': { x: 500, y: 100, h: 32 },
      'img-1': { x: 700, y: 100, w: 100, h: 80 },
    },
  }, {});

  const bIn = model.boards.get('b-in');
  const bAuto = model.boards.get('b-auto');
  const txtAuto = { id: 'txt-auto', kind: 'text', fixedWidth: false, x: 500, y: 100, w: 60, h: 32 };
  const img = { id: 'img-1', kind: 'image', x: 700, y: 100, w: 100, h: 80 };

  const items = buildGroupMoveItems({
    boards: [bIn, bAuto],
    elements: [txtAuto, img],
    delta: { x: 40, y: -20 },
    beforeById: {
      'b-in': { x: 20, y: 30, w: 390, h: 844 },
      'b-auto': null,
      'txt-auto': { x: 500, y: 100, h: 32 },
      'img-1': { x: 700, y: 100, w: 100, h: 80 },
    },
    model,
  });

  assert.deepEqual(items, [
    { id: 'b-in', before: { x: 20, y: 30, w: 390, h: 844 }, after: { x: 60, y: 10, w: 390, h: 844 } },
    { id: 'b-auto', before: null, after: { x: bAuto.x + 40, y: bAuto.y - 20 } },
    { id: 'txt-auto', before: { x: 500, y: 100, h: 32 }, after: { x: 540, y: 80, h: 32 } },
    { id: 'img-1', before: { x: 700, y: 100, w: 100, h: 80 }, after: { x: 740, y: 80, w: 100, h: 80 } },
  ]);
  assert.equal(Object.hasOwn(items[2].after, 'w'), false, '自动宽文本移动后不写入固定宽度 w');

  const entry = { kind: 'nodes', items, order: 1 };
  const saved = setBoardMove({ past: [], future: [] }, entry);
  assert.equal(saved.past.length, 1);
  const undone = setBoardMove(saved, entry, false, 2);
  assert.equal(undone.past.length, 0);
  assert.equal(undone.future.length, 1);
  const redone = setBoardMove(undone, undone.future.at(-1), true);
  assert.equal(redone.past.length, 1);
  assert.equal(redone.future.length, 0);
});

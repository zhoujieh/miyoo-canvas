import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canHandleCanvasPaste,
  clampFreeText,
  computeAutoTextHeight,
  elementsInMarquee,
  initialImageSize,
  initialTextSize,
  DEFAULT_FREE_TEXT_WIDTH,
  clampFontSize,
  resolveTextToolbar,
  oneLineTextHeight,
  FREE_FONT_SIZE_PRESETS,
  MIN_FREE_TEXT_HEIGHT,
  maxWidthOf,
  renderedTextWidth,
  resizeFreeElement,
  resizeTextWidth,
  withMeasuredScene,
  resolvePasteWorldPoint,
} from '../src/canvas/free-elements-model.mjs';
import { computeLayoutAvoidance } from '../src/canvas/board-avoidance.mjs';
import { executeUpdateElement, planPropertyRestore } from '../src/canvas/property-history.mjs';
import { loadBundledModule } from './esbuild-test-helper.mjs';
import { createSceneModel, overviewId } from '../src/workspace/scene-model.mjs';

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

test('resolvePasteWorldPoint 优先落在画布内鼠标位置，否则落在视图中心', () => {
  const viewportRect = { left: 100, top: 50, width: 800, height: 600, right: 900, bottom: 650 };
  const camera = { x: 200, y: 100, s: 2 };

  const atPointer = resolvePasteWorldPoint({ pointer: { x: 300, y: 250 }, viewportRect, camera });
  assert.deepEqual(atPointer, { x: 300, y: 200 });

  const atCenterNoPointer = resolvePasteWorldPoint({ pointer: null, viewportRect, camera });
  assert.deepEqual(atCenterNoPointer, { x: 400, y: 250 });

  const atCenterOutside = resolvePasteWorldPoint({ pointer: { x: 20, y: 20 }, viewportRect, camera });
  assert.deepEqual(atCenterOutside, { x: 400, y: 250 });
});

test('resizeFreeElement 支持等比缩放图片与自由缩放文本，并限制最小尺寸', () => {
  const imgOrigin = { x: 100, y: 100, w: 200, h: 100 };
  const resizedImg = resizeFreeElement(imgOrigin, 'se', { x: 100, y: 20 }, 1, { lockAspect: true });
  assert.deepEqual(resizedImg, { x: 100, y: 100, w: 300, h: 150 });

  const clamped = resizeFreeElement(imgOrigin, 'nw', { x: 400, y: 400 }, 1, { lockAspect: false, minW: 24, minH: 24 });
  assert.equal(clamped.w, 24);
  assert.equal(clamped.h, 24);

  // 四角等比：nw/ne/sw 同样保持比例；极端缩小时最小尺寸保护且比例不变形
  const nw = resizeFreeElement(imgOrigin, 'nw', { x: -100, y: 0 }, 1, { lockAspect: true });
  assert.deepEqual(nw, { x: 0, y: 50, w: 300, h: 150 });
  const wide = { x: 0, y: 0, w: 400, h: 40 };
  const tiny = resizeFreeElement(wide, 'se', { x: -9999, y: -9999 }, 1, { lockAspect: true, minW: 24, minH: 24 });
  assert.ok(tiny.w >= 24 && tiny.h >= 24);
  assert.ok(Math.abs(tiny.w / tiny.h - 10) < 0.5, `比例应保持 (${tiny.w}x${tiny.h})`);
  assert.equal(DEFAULT_FREE_TEXT_WIDTH, 800);

  assert.deepEqual(initialImageSize(1920, 960, 480), { w: 480, h: 240 });
  const textSize = initialTextSize('你好世界');
  assert.ok(textSize.w >= 80 && textSize.h >= 32);
});

test('elementsInMarquee 命中相交自由元素', () => {
  const elements = [
    { id: 'el-1', x: 10, y: 10, w: 50, h: 30 },
    { id: 'el-2', x: 200, y: 200, w: 80, h: 40 },
  ];
  assert.deepEqual(elementsInMarquee(elements, { left: 0, top: 0, right: 40, bottom: 40 }), ['el-1']);
});

test('createSceneModel 自由元素不触发未分组也不影响画板自动排版', () => {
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
  assert.equal(m2.scene('g-main').elements.length, 2);
  assert.equal(m2.scene(overviewId).elements.length, 2);
});

test('planPropertyRestore 支持自由元素 addElement / updateElement / deleteElements 撤销重做', () => {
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

test('快捷键 T 切换文本模式，Delete/Backspace 支持删除单个选中的自由元素', () => {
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

test('B1: 第二个分组的自由元素与总览共享世界坐标，全局元素在各分组位置一致，且支持撤销重做', () => {
  const canvas = {
    schema: 'miyoo/0',
    groups: [
      { id: 'ga', title: '分组 A', kind: 'flow' },
      { id: 'gb', title: '分组 B', kind: 'flow' },
    ],
    scenes: [
      { id: 'sa1', parent: 'ga', title: 'A1', source: { kind: 'placeholder' } },
      { id: 'sb1', parent: 'gb', title: 'B1', source: { kind: 'placeholder' } },
    ],
    elements: [
      { id: 'el-gb', kind: 'text', scene: 'gb', text: 'B 分组便签' },
      { id: 'el-global', kind: 'text', text: '全局便签' },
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

  const gaGlobal = model.scene('ga').elements.find(e => e.id === 'el-global');
  const gbGlobal = model.scene('gb').elements.find(e => e.id === 'el-global');
  const ovGlobal = model.scene(overviewId).elements.find(e => e.id === 'el-global');
  assert.deepEqual([gaGlobal.x, gaGlobal.y], [240, 180]);
  assert.deepEqual([gbGlobal.x, gbGlobal.y], [240, 180]);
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

test('S2 & S4 & S7: 文本截断上限、原子混合删除撤销及局部避让不移动自由元素', () => {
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

test('文本元素高度自适应纯计算，手柄调整最大宽度（渲染宽度随内容）并同步还原 h 撤销重做', async () => {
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

  const origin = { x: 100, y: 120, w: 200, h: 60, maxW: 200 };
  // 自然宽 150，最大 200：渲染 150；右手柄向左拖 80 → 最大宽 120，渲染 120，左边锚点不动。
  const narrowed = resizeTextWidth({ ...origin, w: 150 }, 'se', { x: -80, y: 90 }, 1, {
    naturalW: 150,
    minH: MIN_FREE_TEXT_HEIGHT,
    measureHeight: w => (w < 160 ? 110 : 60),
  });
  assert.deepEqual(narrowed, { x: 100, y: 120, w: 120, maxW: 120, h: 110 });

  // 左手柄：以渲染右边缘为锚点；最大宽 200 → 160，内容 90 宽时渲染 90，x 随之右移。
  const westResized = resizeTextWidth({ ...origin, w: 90 }, 'nw', { x: 40, y: -50 }, 1, {
    naturalW: 90,
    minH: MIN_FREE_TEXT_HEIGHT,
    measureHeight: () => 96,
  });
  assert.deepEqual(westResized, { x: 100, y: 120, w: 90, maxW: 160, h: 96 });

  // 拖动到超过内容自然宽度时，渲染宽度不超过内容，最大宽度仍被记录。
  const widened = resizeTextWidth({ ...origin, w: 150 }, 'e', { x: 300, y: 0 }, 1, {
    naturalW: 150,
    measureHeight: () => 60,
  });
  assert.equal(widened.w, 150);
  assert.equal(widened.maxW, 500);

  // 实测场景：短文本渲染宽度贴合内容（w），最大宽度保留在 maxW；图片不变；框选按渲染宽度命中。
  const measured = withMeasuredScene({
    id: ':overview',
    elements: [
      { id: 'short', kind: 'text', text: '几个字', x: 0, y: 0, w: 800, h: 36 },
      { id: 'long', kind: 'text', text: '长'.repeat(80), x: 1000, y: 0, w: 800, h: 36 },
      { id: 'img', kind: 'image', src: 'a.png', x: 0, y: 100, w: 320, h: 240 },
    ],
  }, el => (el.id === 'short' ? 60 : el.id === 'long' ? 1200 : 0));
  assert.deepEqual(measured.elements.map(el => [el.id, el.w, maxWidthOf(el)]), [
    ['short', 60, 800], ['long', 800, 800], ['img', 320, 320],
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

test('内容行数变化时高度同步：两行测量值撑高，删回一行缩回最小一行', () => {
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

test('字号工具条显示条件：仅全文本选中且非编辑已有文本；含图片或未激活时不显示', () => {
  const elements = [{ id: 'a', kind: 'text', fontSize: 24 }, { id: 'b', kind: 'text' }, { id: 'i', kind: 'image' }];
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a'], elements }), { ids: ['a'], fontSize: 24 });
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a', 'b'], elements }).ids, ['a', 'b']);
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a', 'i'], elements }).ids, []);
  assert.deepEqual(resolveTextToolbar({ active: false, selectedList: ['a'], elements }).ids, []);
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a'], elements, editingId: 'a' }).ids, [], '编辑已有文本时不显示');
  assert.deepEqual(resolveTextToolbar({ active: true, selectedList: ['a'], elements, editingId: 'a', draftId: 'a' }).ids, ['a'], '新建草稿编辑中显示');
});

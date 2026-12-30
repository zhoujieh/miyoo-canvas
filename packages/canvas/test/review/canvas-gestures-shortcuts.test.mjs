import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeNode({ tag = 'div', role = '', isContentEditable, matchesList = [], parent = null } = {}) {
  const selectors = new Set(matchesList);
  if (tag) selectors.add(tag.toLowerCase());
  if (role) selectors.add(`[role="${role}"]`);
  const node = {
    tagName: tag.toUpperCase(),
    localName: tag.toLowerCase(),
    parentElement: parent,
    ...(typeof isContentEditable === 'boolean' ? { isContentEditable } : {}),
    matches(sel) {
      return sel.split(',').some(part => {
        const clean = part.trim();
        if (clean === '[contenteditable]:not([contenteditable="false"])') return selectors.has('[contenteditable]:not([contenteditable="false"])');
        return selectors.has(clean);
      });
    },
    closest(sel) {
      for (let cur = node; cur; cur = cur.parentElement) {
        if (cur.matches(sel)) return cur;
      }
      return null;
    },
  };
  return node;
}

function makeKeyEvent(key, { target = makeNode({ tag: 'div' }), path = null, metaKey = false, ctrlKey = false, shiftKey = false, altKey = false } = {}) {
  let defaultPrevented = false;
  return {
    key,
    metaKey,
    ctrlKey,
    shiftKey,
    altKey,
    isComposing: false,
    repeat: false,
    target,
    get defaultPrevented() { return defaultPrevented; },
    preventDefault() { defaultPrevented = true; },
    ...(path ? { composedPath: () => path } : {}),
  };
}

test('ReviewShortcuts 支持 V 进出编辑态、Esc 逐层回退，移除单键 Z 切换，并保护各类页面输入焦点', async () => {
  const { dispatchReviewKeydown, editingEvent } = await loadBundledModule('src/review/review-tools.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { dispatchBridgeShortcut } = await loadBundledModule('src/workspace/panel-toggles-model.mjs');

  // 1. editingEvent 准确识别标准输入元素、ARIA 文本框与嵌套 contenteditable 岛
  const input = makeNode({ tag: 'input', isContentEditable: false });
  const textarea = makeNode({ tag: 'textarea', isContentEditable: false });
  const select = makeNode({ tag: 'select', isContentEditable: false });
  const ceTrue = makeNode({ tag: 'div', isContentEditable: true, matchesList: ['[contenteditable]:not([contenteditable="false"])'] });
  const ceChild = makeNode({ tag: 'span', isContentEditable: true, parent: ceTrue });
  const ceFalseIsland = makeNode({ tag: 'div', isContentEditable: false, parent: ceTrue });
  const searchbox = makeNode({ tag: 'div', role: 'searchbox', isContentEditable: false });
  const spinbutton = makeNode({ tag: 'div', role: 'spinbutton', isContentEditable: false });
  const plainBtn = makeNode({ tag: 'button', isContentEditable: false });

  for (const el of [input, textarea, select, ceTrue, ceChild, searchbox, spinbutton]) {
    assert.equal(editingEvent({ target: el, composedPath: () => [el] }), true, el.localName);
  }
  assert.equal(editingEvent({ target: ceFalseIsland, composedPath: () => [ceFalseIsland, ceTrue] }), false);
  assert.equal(editingEvent({ target: plainBtn, composedPath: () => [plainBtn] }), false);

  // 2. V 回到默认常态、单键 Z 不再切换模式、Cmd+Z 仅 edit 态保留、Esc 逐层退出、输入框内屏蔽 V/C/Z
  const calls = [];
  const actions = (mode = 'edit') => ({
    active: true,
    mode,
    changeMode: next => calls.push(['mode', next]),
    togglePanels: () => calls.push(['panels']),
    openHelp: () => calls.push(['help']),
    dismissExpanded: () => false,
    dismissInspector: () => false,
    restore: redo => { calls.push(['restore', redo]); return true; },
  });

  const vFromEdit = makeKeyEvent('v');
  assert.equal(dispatchReviewKeydown(vFromEdit, actions('edit'), () => false), true);
  assert.equal(vFromEdit.defaultPrevented, true);
  assert.deepEqual(calls.pop(), ['mode', 'preview']);

  const vFromPreview = makeKeyEvent('v');
  assert.equal(dispatchReviewKeydown(vFromPreview, actions('preview'), () => false), true);
  assert.equal(vFromPreview.defaultPrevented, true);
  assert.deepEqual(calls.pop(), ['mode', 'edit']);

  const vFromComment = makeKeyEvent('v');
  assert.equal(dispatchReviewKeydown(vFromComment, actions('comment'), () => false), true);
  assert.equal(vFromComment.defaultPrevented, true);
  assert.deepEqual(calls.pop(), ['mode', 'edit']);

  // iframe 内桥转发的 V 与宿主窗口一致：preview/comment -> edit，edit -> preview
  assert.equal(dispatchBridgeShortcut('v', false, {
    canvasActive: true, mode: 'preview', changeMode: next => calls.push(['bridge-mode', next]),
  }), true);
  assert.deepEqual(calls.pop(), ['bridge-mode', 'edit']);
  assert.equal(dispatchBridgeShortcut('v', false, {
    canvasActive: true, mode: 'comment', changeMode: next => calls.push(['bridge-mode', next]),
  }), true);
  assert.deepEqual(calls.pop(), ['bridge-mode', 'edit']);
  assert.equal(dispatchBridgeShortcut('v', false, {
    canvasActive: true, mode: 'edit', changeMode: next => calls.push(['bridge-mode', next]),
  }), true);
  assert.deepEqual(calls.pop(), ['bridge-mode', 'preview']);

  const zPlain = makeKeyEvent('z');
  assert.equal(dispatchReviewKeydown(zPlain, actions('edit'), () => false), false);
  assert.equal(zPlain.defaultPrevented, false);
  assert.equal(calls.length, 0);

  // zoom 模式下按 V 退出回 preview（即使无编辑权限亦应退出）
  const vFromZoom = makeKeyEvent('v');
  assert.equal(dispatchReviewKeydown(vFromZoom, { ...actions('zoom'), canEditCanvas: false }, () => false), true);
  assert.equal(vFromZoom.defaultPrevented, true);
  assert.deepEqual(calls.pop(), ['mode', 'preview']);

  assert.equal(dispatchBridgeShortcut('v', false, {
    canvasActive: true, mode: 'zoom', changeMode: next => calls.push(['bridge-mode', next]),
  }), true);
  assert.deepEqual(calls.pop(), ['bridge-mode', 'preview']);

  const cmdZ = makeKeyEvent('z', { metaKey: true });
  assert.equal(dispatchReviewKeydown(cmdZ, actions('edit'), () => false), true);
  assert.deepEqual(calls.pop(), ['restore', false]);

  const escFromComment = makeKeyEvent('Escape');
  assert.equal(dispatchReviewKeydown(escFromComment, actions('comment'), () => false), true);
  assert.deepEqual(calls.pop(), ['mode', 'preview']);

  // 3. 输入框内按 V / C 不误触模式切换
  for (const editableTarget of [input, textarea, ceChild, searchbox]) {
    const ev = makeKeyEvent('v', { target: editableTarget, path: [editableTarget] });
    assert.equal(dispatchReviewKeydown(ev, actions('edit'), () => false), false);
    assert.equal(ev.defaultPrevented, false);
    const ec = makeKeyEvent('c', { target: editableTarget, path: [editableTarget] });
    assert.equal(dispatchReviewKeydown(ec, actions('preview'), () => false), false);
    assert.equal(ec.defaultPrevented, false);
  }
  assert.equal(calls.length, 0);
});

test('ShortcutGuide 采用四组精简排版、键帽与 Tooltip 补充说明，并在底部停靠弹出', async () => {
  const { ShortcutGuide, SHORTCUT_GROUPS } = await loadBundledModule('src/review/review-tools.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const markup = renderToStaticMarkup(React.createElement(ShortcutGuide, { open: true, setOpen: () => {} }));
  const expectedRows = SHORTCUT_GROUPS.reduce((sum, [, items]) => sum + items.length, 0);
  const rows = [...markup.matchAll(/class="ui-shortcut-row"/g)];
  assert.equal(SHORTCUT_GROUPS.length, 4, '快捷键一览分为 4 个场景组');
  assert.deepEqual(
    SHORTCUT_GROUPS.map(([title]) => title),
    ['视图与导航', '编辑与撤销', '画板与分组', '面板与协作'],
  );
  assert.equal(rows.length, expectedRows, '快捷键一览行数与定义一致');
  assert.match(markup, /class="ui-shortcut-grid"/);
  assert.match(markup, /元素编辑/);
  assert.match(markup, /文本工具/);
  assert.match(markup, /点选元素/);
  assert.match(markup, /class="ui-shortcut-hint"/, '需补充说明的条目提供 Tooltip 触发图标');
  assert.match(markup, /框选放大/, '快捷键一览须包含 Z 框选放大说明');
  assert.doesNotMatch(markup, /回到选择 \/ 交互常态/);
  assert.doesNotMatch(markup, /回到预览/);

  assert.ok(distCssHasRule(/dialog\.ui-shortcut-guide\b/, /margin:auto auto var\(--spacing-lg\)/), '快捷键弹窗停靠视口底部居中');
  assert.ok(distCssHasRule(/\.ui-shortcut-grid\b/, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/), '桌面端双列紧凑分组排版');
  assert.ok(distCssHasRule(/dialog\.ui-dialog\.ui-shortcut-guide\b/, /--motion-from:\s*translateY\(/), '快捷键弹窗从底部平滑上浮');
});

test('subscribeAllBridgeInspections 自动跟踪所有已挂载画板并忽略未就绪帧', async () => {
  const { subscribeAllBridgeInspections } = await loadBundledModule('src/board/board-bridge.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const listeners = new Set();
  const frameListeners = new Map();
  const makeFrame = key => {
    const subs = new Set();
    frameListeners.set(key, subs);
    return {
      documentKey: key,
      subscribeInspection(fn) {
        subs.add(fn);
        return () => subs.delete(fn);
      },
      emit(msg) { for (const fn of subs) fn(msg); },
    };
  };
  const f1 = makeFrame('k1');
  const f2 = makeFrame('k2');
  const pendingFrame = makeFrame(undefined);
  const map = new Map([['b1', f1], ['pending', pendingFrame]]);
  const bridges = {
    entries: () => map.entries(),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const received = [];
  const stop = subscribeAllBridgeInspections(bridges, (boardId, _frame, msg) => received.push([boardId, msg]));
  f1.emit({ type: 'follow-link', edgeId: 'e1' });
  pendingFrame.emit({ type: 'follow-link', edgeId: 'e0' });
  assert.deepEqual(received, [['b1', { type: 'follow-link', edgeId: 'e1' }]]);

  // 动态挂载第二块画板，应立即收到其消息
  map.set('b2', f2);
  for (const fn of listeners) fn();
  f2.emit({ type: 'canvas-zoom', x: 10, y: 20, deltaY: -10 });
  assert.equal(received.length, 2);
  assert.equal(received[1][0], 'b2');

  // 卸载 b1 后清理监听
  map.delete('b1');
  for (const fn of listeners) fn();
  assert.equal(frameListeners.get('k1').size, 0);
  stop();
  assert.equal(frameListeners.get('k2').size, 0);
});

test('N7：sanitizeCanvasZoomMessage 对非有限 dx/dy 归零并夹紧 factor 范围', async () => {
  const { sanitizeCanvasZoomMessage } = await loadBundledModule('src/board/board-bridge.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  assert.equal(sanitizeCanvasZoomMessage(null), null);
  assert.equal(sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: NaN, y: 20, deltaY: -10 }), null);
  assert.equal(sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: 10, y: 20, deltaY: 'bad' }), null);
  assert.equal(sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: 10, y: 20, factor: 'bad' }), null);
  assert.equal(sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: 10, y: 20, factor: -2 }), null);
  assert.equal(sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: 10, y: 20, factor: Infinity }), null);

  assert.deepEqual(
    sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: 10, y: 20, factor: 100, dx: 'x', dy: NaN }),
    { type: 'canvas-zoom', x: 10, y: 20, factor: 4, dx: 0, dy: 0 },
  );
  assert.deepEqual(
    sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: 10, y: 20, factor: 0.01, dx: 5, dy: -3 }),
    { type: 'canvas-zoom', x: 10, y: 20, factor: 0.25, dx: 5, dy: -3 },
  );
  assert.deepEqual(
    sanitizeCanvasZoomMessage({ type: 'canvas-zoom', x: 10, y: 20, deltaY: -120, deltaMode: 1, pageHeight: 800, dx: Infinity, dy: -4 }),
    { type: 'canvas-zoom', x: 10, y: 20, deltaY: -120, deltaMode: 1, pageHeight: 800, dx: 0, dy: -4 },
  );
});

test('#137 V 模式下画布默认保持箭头光标，仅按住空格平移时切换抓手并阻止 ReactFlow 面板覆盖', () => {
  assert.equal(distCssDeclarations('.canvas-plane').get('cursor'), 'default');
  assert.doesNotMatch(loadDistCss(), /\.canvas-plane:active\{cursor:grabbing/);
  assert.equal(distCssDeclarations('.flow-viewport .react-flow__pane').get('cursor'), 'inherit');
  assert.equal(distCssDeclarations('.flow-viewport .react-flow__pane.draggable').get('cursor'), 'inherit');
  assert.equal(distCssDeclarations('.canvas-plane[data-space-pan]').get('cursor'), 'grab');
  assert.equal(distCssDeclarations('.canvas-plane[data-space-pan]:active').get('cursor'), 'grabbing');
});

test('画布缩放范围放宽至 2% ~ 500%', async () => {
  const { build } = await import('esbuild');
  const { createNodeBundlePlugin } = await import('../helpers/esbuild-test-helper.mjs');
  const result = await build({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/flow/flow-adapter.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [
      {
        name: 'stub-xyflow',
        setup(b) {
          b.onResolve({ filter: /^@xyflow\/react$/ }, () => ({ path: 'xyflow', namespace: 'stub-xyflow' }));
          b.onLoad({ filter: /.*/, namespace: 'stub-xyflow' }, () => ({
            loader: 'js',
            contents: `
              export const ReactFlow = () => null;
              export const Background = () => null;
              export const Controls = () => null;
              export const Handle = () => null;
              export const BaseEdge = () => null;
              export const EdgeLabelRenderer = () => null;
              export const MarkerType = { ArrowClosed: 'arrowclosed' };
              export const Position = { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' };
              export const SelectionMode = { Partial: 'partial', Full: 'full' };
              export const PanOnScrollMode = { Free: 'free' };
              export const useReactFlow = () => ({});
              export const useReactFlowStoreApi = () => ({ getState: () => ({}), setState() {} });
              export const useViewportStore = () => ({ x: 0, y: 0, zoom: 1 });
              export const useStore = () => null;
              export const useViewport = () => ({ x: 0, y: 0, zoom: 1 });
              export const getBezierPath = () => ['', 0, 0];
              export const getSmoothStepPath = () => ['', 0, 0];
              export const applyNodeChanges = (_c, n) => n;
            `,
          }));
        },
      },
      createNodeBundlePlugin({ shimReactDom: true }),
    ],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);
  assert.equal(mod.minimumZoom, 0.02);
  assert.equal(mod.maximumZoom, 5);
});

test('#156-3 ShortcutGuide 具备平滑退场动效并尊重 prefers-reduced-motion', async () => {
  const { ShortcutGuide } = await loadBundledModule('src/review/review-tools.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { mountHook } = await import('../helpers/react-hook-harness.mjs');
  const openMarkup = renderToStaticMarkup(React.createElement(ShortcutGuide, { open: true, setOpen: () => {} }));
  const closingMarkup = renderToStaticMarkup(React.createElement(ShortcutGuide, { open: false, setOpen: () => {} }));
  assert.match(openMarkup, /data-state="open"/);
  assert.match(closingMarkup, /data-state="closing"/);

  // 通过挂载检查 open -> false 时根节点 key 保持稳定（不重挂载导致退场动效被截断）
  const hook = mountHook(ShortcutGuide, [{ open: true, setOpen: () => {} }]);
  const openKey = hook.result?.key ?? null;
  hook.render([{ open: false, setOpen: () => {} }]);
  const closeKey = hook.result?.key ?? null;
  assert.equal(openKey, closeKey, 'ShortcutGuide 开关切换不得更改根节点 key');
  hook.unmount();

  assert.ok(distCssHasRule(/dialog\.ui-dialog\.ui-shortcut-guide\[data-state=closing\]/, /transition:opacity var\(--motion-exit\) var\(--ease-in\)/));
  assert.equal(distCssDeclarations('dialog.ui-dialog.ui-shortcut-guide[data-state="closing"]::backdrop').get('opacity'), '0');
  assert.match(loadDistCss(), /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)[\s\S]*dialog\.ui-dialog\.ui-shortcut-guide\[data-state=closing\][\s\S]*transform:none/);
  assert.doesNotMatch(openMarkup, /style="opacity:/, '快捷键弹窗内部不再叠加 opacity 动画壳');
});

test('[业务] dispatchReviewKeydown：非输入态纯 Tab 跨按钮/画板/非模态菜单一键收放面板，输入框/模态框放行（#216）', async () => {
  const { dispatchReviewKeydown, SHORTCUT_GROUPS } = await loadBundledModule('src/review/review-tools.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  let toggled = 0;
  let overlaysToggled = 0;
  const actions = {
    active: true,
    mode: 'preview',
    changeMode: () => {},
    togglePanels: () => { toggled += 1; },
    toggleOverlays: () => { overlaysToggled += 1; },
    openHelp: () => {},
    dismissExpanded: () => false,
    dismissInspector: () => false,
    restore: () => false,
  };
  const button = makeNode({ tag: 'button', isContentEditable: false });
  const link = makeNode({ tag: 'a', isContentEditable: false });
  const board = makeNode({ tag: 'div', isContentEditable: false, matchesList: ['[tabindex]:not([tabindex="-1"])'] });
  const checkbox = Object.assign(makeNode({ tag: 'input', isContentEditable: false }), { type: 'checkbox' });
  const radio = Object.assign(makeNode({ tag: 'input', isContentEditable: false }), { type: 'radio' });
  const select = makeNode({ tag: 'select', isContentEditable: false });
  const closedCombo = Object.assign(makeNode({ tag: 'button', role: 'combobox', isContentEditable: false }), {
    getAttribute: name => (name === 'role' ? 'combobox' : name === 'aria-expanded' ? 'false' : null),
  });
  const expandedCombo = Object.assign(makeNode({ tag: 'button', role: 'combobox', isContentEditable: false }), {
    getAttribute: name => (name === 'role' ? 'combobox' : name === 'aria-expanded' ? 'true' : null),
  });
  const input = Object.assign(makeNode({ tag: 'input', isContentEditable: false }), { type: 'text' });
  const textarea = makeNode({ tag: 'textarea', isContentEditable: false });

  for (const target of [button, link, board, checkbox, radio, select, closedCombo]) {
    const ev = makeKeyEvent('Tab', { target, path: [target] });
    assert.equal(dispatchReviewKeydown(ev, actions, () => true, () => false), true);
    assert.equal(ev.defaultPrevented, true);
  }
  assert.equal(toggled, 7, '按钮、链接、画板、开关、单选、select、闭合 combobox 按纯 Tab 均应切换面板');

  const shiftTab = makeKeyEvent('Tab', { target: button, path: [button], shiftKey: true });
  assert.equal(dispatchReviewKeydown(shiftTab, actions, () => false, () => false), false);
  assert.equal(shiftTab.defaultPrevented, false);

  for (const target of [input, textarea, expandedCombo]) {
    const ev = makeKeyEvent('Tab', { target, path: [target] });
    assert.equal(dispatchReviewKeydown(ev, actions, () => false, () => false), false);
    assert.equal(ev.defaultPrevented, false);
  }

  const modalTab = makeKeyEvent('Tab', { target: button, path: [button] });
  assert.equal(dispatchReviewKeydown(modalTab, actions, () => true, () => true), false);
  assert.equal(modalTab.defaultPrevented, false);

  const cmdBackslash = makeKeyEvent('\\', { metaKey: true });
  assert.equal(dispatchReviewKeydown(cmdBackslash, actions, () => false, () => false), true);
  assert.equal(cmdBackslash.defaultPrevented, true);
  assert.equal(toggled, 8);
  assert.equal(overlaysToggled, 0);

  const cmdDot = makeKeyEvent('.', { metaKey: true });
  assert.equal(dispatchReviewKeydown(cmdDot, actions, () => false, () => false), true);
  assert.equal(cmdDot.defaultPrevented, true);
  assert.equal(toggled, 8);
  assert.equal(overlaysToggled, 1);

  const ctrlDot = makeKeyEvent('.', { ctrlKey: true });
  assert.equal(dispatchReviewKeydown(ctrlDot, actions, () => false, () => false), true);
  assert.equal(ctrlDot.defaultPrevented, true);
  assert.equal(toggled, 8);
  assert.equal(overlaysToggled, 2);

  const flatShortcuts = SHORTCUT_GROUPS.flatMap(([, items]) => items);
  const panelToggleRow = flatShortcuts.find(item => item.label === '全屏画布');
  const overlayToggleRow = flatShortcuts.find(item => item.label === '隐藏/显示连线、气泡与 Agent 动效');
  assert.ok(panelToggleRow);
  assert.ok(overlayToggleRow);
  assert.doesNotMatch(panelToggleRow.hint, /画布空白处/);
  assert.match(panelToggleRow.hint, /保留连线与气泡/);
  assert.match(overlayToggleRow.hint, /眼睛按钮/);

  const { dispatchBridgeShortcut } = await loadBundledModule('src/workspace/panel-toggles-model.mjs');
  const bridgeCalls = [];
  const bridgeHandlers = {
    canvasActive: true,
    mode: 'preview',
    togglePanels: () => { bridgeCalls.push('panels'); return true; },
    toggleOverlays: () => { bridgeCalls.push('overlays'); return true; },
    restoreCanvas: () => false,
    escapeInspector: () => false,
    changeMode: () => {},
  };
  assert.equal(dispatchBridgeShortcut('toggle-panels', undefined, bridgeHandlers), true);
  assert.equal(dispatchBridgeShortcut('toggle-overlays', undefined, bridgeHandlers), true);
  assert.deepEqual(bridgeCalls, ['panels', 'overlays']);
});

test('[业务] #130L Figma 原生 Z 键框选放大：不与 Cmd/Ctrl+Z 冲突、双退出手感、框选/单击缩放计算与 iframe 透传隔离', async () => {
  const {
    ZOOM_CLICK_FACTOR,
    ZOOM_DRAG_THRESHOLD_PX,
    computeBoxZoomCamera,
    computeClickZoomCamera,
    createZoomKeySession,
    isZoomDragGesture,
    isZoomToolKeyDown,
    isZoomToolKeyUp,
  } = await import('../../src/canvas/canvas-zoom-tool.mjs');
  const { resolveBoardInteractive } = await import('../../src/canvas/board-selection.mjs');
  const { createCapabilityGate, VIEWER_CAPABILITIES } = await import('../../src/workspace/capabilities.mjs');

  // 1) 按键识别：单按 Z / Option+Z（含 macOS Ω+KeyZ）命中；严格排除 Cmd+Z / Ctrl+Z / Shift+Z / repeat
  assert.equal(isZoomToolKeyDown({ key: 'z', code: 'KeyZ' }), true);
  assert.equal(isZoomToolKeyDown({ key: 'Z', code: 'KeyZ' }), true);
  assert.equal(isZoomToolKeyDown({ key: 'Ω', code: 'KeyZ', altKey: true }), true);
  assert.equal(isZoomToolKeyDown({ key: 'z', code: 'KeyZ', metaKey: true }), false);
  assert.equal(isZoomToolKeyDown({ key: 'z', code: 'KeyZ', ctrlKey: true }), false);
  assert.equal(isZoomToolKeyDown({ key: 'z', code: 'KeyZ', metaKey: true, shiftKey: true }), false);
  assert.equal(isZoomToolKeyDown({ key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true }), false);
  assert.equal(isZoomToolKeyDown({ key: 'Z', code: 'KeyZ', shiftKey: true }), false);
  assert.equal(isZoomToolKeyDown({ key: 'z', code: 'KeyZ', repeat: true }), false);
  assert.equal(isZoomToolKeyUp({ key: 'z' }), true);
  assert.equal(isZoomToolKeyUp({ key: 'Ω', code: 'KeyZ' }), true);

  // 2) 能力门控与 iframe 指针屏蔽：只读查看态允许 zoom；zoom 态禁止画板 iframe 交互
  const viewerGate = createCapabilityGate({ serverMode: 'public-review', capabilities: [...VIEWER_CAPABILITIES] });
  assert.equal(viewerGate.canChangeMode('zoom'), true);
  assert.equal(resolveBoardInteractive({ active: true, liveSurface: true, singlePressed: true, mode: 'zoom' }), false);

  // 3) Figma 双退出手感：按住 Z 完成一次缩放后松开 Z 自动退回 preview；短按 Z 持续保持直到再次按 Z / V / Esc
  const session = createZoomKeySession();
  // 从任意其他模式（edit / comment / text / section）按 Z 立刻切入 zoom
  for (const prevMode of ['preview', 'edit', 'comment', 'text', 'section']) {
    session.reset();
    assert.deepEqual(session.onKeyDown({ mode: prevMode }), { nextMode: 'zoom' });
  }
  // 按住 Z 临时使用（Spring-loaded）
  session.reset();
  assert.deepEqual(session.onKeyDown({ mode: 'edit' }), { nextMode: 'zoom' });
  session.onPointerDown();
  assert.deepEqual(session.onPointerEnd(), { exitToPreview: false });
  assert.deepEqual(session.onKeyUp({ mode: 'zoom' }), { exitToPreview: true });

  // 按住 Z 拖拽中途先松开 Z → 等鼠标松手完成框选后立即退回 preview
  session.reset();
  assert.deepEqual(session.onKeyDown({ mode: 'preview' }), { nextMode: 'zoom' });
  session.onPointerDown();
  assert.deepEqual(session.onKeyUp({ mode: 'zoom' }), { exitToPreview: false });
  assert.deepEqual(session.onPointerEnd(), { exitToPreview: true });

  // 短按 Z 持续缩放态：未操作即松开 Z 留在 zoom，多次单击仍留在 zoom，再次按 Z 退出回 preview
  session.reset();
  assert.deepEqual(session.onKeyDown({ mode: 'preview' }), { nextMode: 'zoom' });
  assert.deepEqual(session.onKeyUp({ mode: 'zoom' }), { exitToPreview: false });
  session.onPointerDown();
  assert.deepEqual(session.onPointerEnd(), { exitToPreview: false });
  assert.deepEqual(session.onKeyDown({ mode: 'zoom' }), { nextMode: 'preview' });
  assert.deepEqual(session.onKeyUp({ mode: 'preview' }), { exitToPreview: false });

  // 4) 6px 拖拽阈值与单击/框选相机计算
  assert.equal(ZOOM_DRAG_THRESHOLD_PX, 6);
  assert.equal(isZoomDragGesture({ x: 100, y: 100 }, { x: 106, y: 100 }), false);
  assert.equal(isZoomDragGesture({ x: 100, y: 100 }, { x: 107, y: 100 }), true);

  // 单击放大 / Option 单击缩小：鼠标落点下方世界坐标严格不动
  const baseCam = { x: 100, y: 50, s: 1 };
  const clickIn = computeClickZoomCamera({ camera: baseCam, anchorX: 400, anchorY: 300, zoomOut: false });
  assert.equal(clickIn.s, ZOOM_CLICK_FACTOR);
  assert.ok(Math.abs((clickIn.x + 400 / clickIn.s) - (baseCam.x + 400 / baseCam.s)) < 1e-9);
  assert.ok(Math.abs((clickIn.y + 300 / clickIn.s) - (baseCam.y + 300 / baseCam.s)) < 1e-9);

  const clickOut = computeClickZoomCamera({ camera: baseCam, anchorX: 400, anchorY: 300, zoomOut: true });
  assert.ok(Math.abs(clickOut.s - 1 / ZOOM_CLICK_FACTOR) < 1e-9);
  assert.ok(Math.abs((clickOut.x + 400 / clickOut.s) - (baseCam.x + 400 / baseCam.s)) < 1e-9);

  // 框选放大：将框选区域居中缩放到充满可见视口，且极小选框受限于最大缩放 500%
  const boxCam = computeBoxZoomCamera({
    camera: { x: 0, y: 0, s: 1 },
    box: { left: 200, top: 100, right: 450, bottom: 300, width: 250, height: 200 },
    viewportLocal: { left: 0, top: 0, right: 1000, bottom: 800 },
    padding: 0,
  });
  assert.equal(boxCam.s, 4);
  assert.equal(boxCam.x, 200);
  assert.equal(boxCam.y, 100);

  const tinyBoxCam = computeBoxZoomCamera({
    camera: { x: 0, y: 0, s: 1 },
    box: { left: 300, top: 200, right: 310, bottom: 210, width: 10, height: 10 },
    viewportLocal: { left: 0, top: 0, right: 1000, bottom: 800 },
  });
  assert.equal(tinyBoxCam.s, 5);
  assert.ok(Math.abs((305 - tinyBoxCam.x) * tinyBoxCam.s - 500) < 1e-6);
  assert.ok(Math.abs((205 - tinyBoxCam.y) * tinyBoxCam.s - 400) < 1e-6);

  // 5) CSS 光标/iframe 遮蔽、选框样式与 bridge 快捷键真实事件转发
  assert.equal(distCssDeclarations('.canvas-plane[data-mode="zoom"]:not([data-space-pan])').get('cursor'), 'zoom-in');
  assert.equal(distCssDeclarations('.canvas-plane[data-mode="zoom"][data-zoom-out]:not([data-space-pan])').get('cursor'), 'zoom-out');
  assert.ok(distCssHasRule(/\.canvas-plane\[data-mode=zoom\].*\.board-live-frame/, /pointer-events:none/));
  assert.match(distCssDeclarations('.canvas-zoom-box').get('box-shadow') ?? '', /inset 0 0 0 1\.5px/);

  const { installGesturesAndKeys } = await import('../../../server/src/bridge/gestures-zoom.js');
  const { createMessagingModule } = await import('../../../server/src/bridge/messaging.js');
  const { BRIDGE_PAGE_TYPES } = await import('@miyoo/schema/bridge-messages');

  const createBus = () => {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        const list = map.get(type) ?? [];
        list.push(fn);
        map.set(type, list);
      },
      removeEventListener(type, fn) {
        map.set(type, (map.get(type) ?? []).filter(item => item !== fn));
      },
      emit(type, ev) {
        for (const fn of map.get(type) ?? []) fn(ev);
      },
    };
  };

  const savedWin = globalThis.window;
  const savedDoc = globalThis.document;
  const winBus = createBus();
  const docBus = createBus();
  const signals = [];
  const posted = [];
  const fakeWindow = {
    ...winBus,
    parent: { postMessage: msg => posted.push(msg) },
    innerWidth: 1200,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
  };
  const fakeDocument = {
    ...docBus,
    activeElement: null,
    documentElement: { matches: () => false, scrollWidth: 1200, scrollHeight: 800 },
    body: null,
    title: 'test',
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;
  try {
    const ctx = {
      canvas: true,
      canvasInteractive: true,
      canvasTool: 'preview',
      channel: 'miyoo-bridge/1',
      canvasOrigin: 'http://miyoo.localhost',
      binding: { frameId: 'f1', token: 'tok' },
      host: {},
      space: false,
      hostSpace: false,
      canvasZoomShortcuts: false,
      canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, clip: null },
      isSpaceKey: () => false,
      hasPickModifier: ev => Boolean((ev.metaKey || ev.ctrlKey) && !ev.altKey),
      setCanvasPick: () => {},
      block: ev => { ev.preventDefault(); },
      signal: (type, detail) => signals.push({ type, detail }),
      cleanURL: () => '/',
      later: () => 0,
      unlater: () => {},
      hasStyleEntries: () => false,
      applyContainerSafeAreaUpdate: () => {},
      publishNavigationState: () => {},
      flushNativeCalls: () => {},
      scheduleStatusSample: () => {},
      rewriteCssText: s => s,
    };
    const messaging = createMessagingModule(ctx, ctx, {
      container: {
        applyContainerSafeAreaUpdate: ctx.applyContainerSafeAreaUpdate,
        flushNativeCalls: ctx.flushNativeCalls,
        scheduleStatusSample: ctx.scheduleStatusSample,
      },
      styles: { hasStyleEntries: ctx.hasStyleEntries },
      selection: {
        isSpaceKey: ctx.isSpaceKey,
        hasPickModifier: ctx.hasPickModifier,
        setCanvasPick: ctx.setCanvasPick,
      },
      navigation: { publishNavigationState: ctx.publishNavigationState },
    });
    const gestures = installGesturesAndKeys(ctx, ctx, {
      block: ctx.block,
      signal: messaging.signal,
      getNestedFrames: () => new Map(),
      nestedPost: () => {},
      setCanvasHover: () => {},
      setCanvasPick: () => {},
      setHoveredLinkAnchor: () => {},
    });
    gestures.registerZoomAndKeyListeners();

    const makeBridgeKey = (key, extra = {}) => {
      let prevented = false;
      return {
        key,
        code: extra.code ?? (key.toLowerCase() === 'z' ? 'KeyZ' : ''),
        isTrusted: true,
        isComposing: false,
        repeat: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        defaultPrevented: false,
        composedPath: () => [],
        preventDefault() { prevented = true; this.defaultPrevented = true; },
        get prevented() { return prevented; },
        ...extra,
      };
    };

    const downZ = makeBridgeKey('z');
    winBus.emit('keydown', downZ);
    assert.equal(downZ.prevented, true);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].type, BRIDGE_PAGE_TYPES.SHORTCUT);
    assert.equal(posted[0].key, 'z');

    posted.length = 0;
    winBus.emit('keydown', makeBridgeKey('z', { metaKey: true }));
    winBus.emit('keydown', makeBridgeKey('z', { ctrlKey: true }));
    winBus.emit('keydown', makeBridgeKey('z', { shiftKey: true }));
    winBus.emit('keydown', makeBridgeKey('z', { repeat: true }));
    assert.deepEqual(posted, [], '修饰键或重复按 Z 不得误转发 zoom shortcut');

    winBus.emit('keyup', makeBridgeKey('z', { code: 'KeyZ' }));
    assert.equal(posted.length, 1);
    assert.equal(posted[0].type, BRIDGE_PAGE_TYPES.SHORTCUT);
    assert.equal(posted[0].key, 'z-up');
  } finally {
    globalThis.window = savedWin;
    globalThis.document = savedDoc;
  }
});

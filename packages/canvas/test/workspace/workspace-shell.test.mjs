import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { distCssDeclarations, distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';
import {
  createLeftTopSlotRegistry,
  createNewMenuRegistry,
  createRightPaneRegistry,
  createSlotRegistry,
  slotNames,
} from '../../src/workspace/workspace-registry.mjs';
import { createSceneModel, overviewId } from '../../src/workspace/scene-model.mjs';
import { visibleViewport } from '../../src/workspace/viewport-insets.mjs';

test('4 个声明式扩展挂载口：新建菜单、左栏 topSlot、右栏多标签面板与底部左右优先级状态槽（#244）', () => {
  const newMenu = createNewMenuRegistry();
  newMenu.register({ id: 'scene', section: 'primary', label: '新建场景', order: 1 });
  newMenu.register({ id: 'component-library', section: 'pane', label: '组件库', paneKind: 'component-library', order: 2 });
  assert.deepEqual(newMenu.primaryItems().map(i => i.id), ['scene']);
  assert.deepEqual(newMenu.paneItems().map(i => i.id), ['component-library']);
  assert.throws(() => newMenu.register({ id: 'scene', label: '重复' }), /重复/);

  const topSlot = createLeftTopSlotRegistry();
  assert.equal(topSlot.has(), false);
  topSlot.register({ id: 'ai-entry', order: 1, render: () => null });
  assert.equal(topSlot.has(), true);
  assert.throws(() => topSlot.register({ id: 'ai-entry', render: () => null }), /重复/);

  const rightPanes = createRightPaneRegistry();
  rightPanes.register({ kind: 'inspector', label: '属性', singleton: true, addable: false, render: () => null });
  rightPanes.register({ kind: 'browser', label: '网页', singleton: false, addable: true, render: () => null });
  assert.deepEqual(rightPanes.addable().map(t => t.kind), ['browser']);
  assert.throws(() => rightPanes.register({ kind: 'browser', label: '重复', render: () => null }), /重复/);
});

test('底部通栏状态槽仅保留 status-left / status-right 两段并按优先级排序', () => {
  assert.deepEqual([...slotNames], ['status-left', 'status-right']);
  const empty = createSlotRegistry();
  for (const slot of slotNames) assert.deepEqual(empty.entries(slot), []);
  const low = { slot: 'status-right', id: 'low', priority: -1, render: () => '低优' };
  const high = { slot: 'status-right', id: 'high', priority: 10, render: () => '高优' };
  const registry = createSlotRegistry([low, high, { slot: 'status-left', id: 'conn', render: () => '连接' }]);
  assert.deepEqual(registry.entries('status-right').map(([id]) => id), ['high', 'low']);
  assert.equal(registry.has('status-left'), true);
  assert.throws(() => createSlotRegistry([low, low]), /重复/);
  assert.throws(() => createSlotRegistry([{ slot: 'status-agents', id: 'x', render: () => null }]), /无效/);
});

test('视口结合四边多个浮层，忽略零面积和视口外元素，且顺序无关', () => {
  const rect = (left, top, right, bottom) => ({ left, top, right, bottom });
  const plane = rect(0, 0, 1200, 800);
  const screen = rect(0, 5, 1150, 780);
  const obstacles = [
    { edge: 'left', rect: rect(12, 60, 270, 730) },
    { edge: 'top', rect: rect(490, 10, 690, 56) },
    { edge: 'right', rect: rect(1070, 200, 1120, 500) },
    { edge: 'right', rect: rect(810, 66, 1058, 720) },
    { edge: 'right', rect: rect(700, 80, 700, 700) },
    { edge: 'bottom', rect: rect(900, 750, 1130, 785) },
    { edge: 'bottom', rect: rect(0, 805, 1150, 825) },
  ];
  const expected = rect(270, 56, 810, 750);
  assert.deepEqual(visibleViewport(plane, obstacles, screen), expected);
  assert.deepEqual(visibleViewport(plane, obstacles.reverse(), screen), expected);
  assert.deepEqual(visibleViewport(plane, [], screen), screen);
});

test('场景导航模型移除全部场景与硬编码三分类，纯画布 Section 不污染左侧场景菜单', async () => {
  const empty = createSceneModel({ groups: [], pages: [], scenes: [] }, {}, {});
  assert.equal(empty.navigation.some(group => group.id === overviewId), false);
  assert.deepEqual(empty.navigation, []);

  // 单类或未显式分类时直接一级平铺，不强行包裹「场景分组」折叠头
  const single = createSceneModel({
    groups: [
      { id: 'checkout', kind: 'flow', title: '结账流程' },
      { id: 'canvas-sec', kind: 'section', title: '画布分组 1' },
    ],
    pages: [],
    scenes: [{ id: 'cart', parent: 'checkout', title: '购物车', device: 'iphone' }],
  }, {}, { iphone: { w: 390, h: 844 } });
  assert.equal(single.navigation.some(group => group.id === overviewId), false);
  assert.equal(single.navigation.length, 1);
  assert.equal(single.navigation[0].flat, true);
  assert.equal(single.navigation[0].title, null);
  assert.deepEqual(single.navigation.flatMap(group => group.items), [
    { id: 'checkout', title: '结账流程', group: 'flow', navIcon: undefined },
  ]);
  // 纯画布 Section 仍作为画布容器存在，但不进入左侧导航
  assert.equal(single.sections.has('canvas-sec'), true);

  // 存在多个显式分类时才按分类折叠展示（兼容旧项目 flow/state 与自定义 category）
  const multi = createSceneModel({
    groups: [
      { id: 'checkout', kind: 'flow', title: '结账流程' },
      { id: 'errors', kind: 'state', title: '异常状态' },
      { id: 'misc', kind: 'free', title: '自由分组' },
      { id: 'canvas-sec', kind: 'section', title: '画布容器' },
    ],
    pages: [],
    scenes: [],
  }, {}, {});
  assert.deepEqual(multi.navigation.map(g => ({ id: g.id, title: g.title, flat: g.flat, ids: g.items.map(i => i.id) })), [
    { id: 'flow', title: '用户使用场景', flat: false, ids: ['checkout'] },
    { id: 'state', title: '交互状态展示', flat: false, ids: ['errors'] },
    { id: 'uncategorized', title: null, flat: true, ids: ['misc'] },
  ]);

  // 自定义分类同样按需折叠展示
  const customCats = createSceneModel({
    groups: [
      { id: 'g1', title: '首页', category: '前台页面' },
      { id: 'g2', title: '权限', category: '后台管理' },
    ],
    pages: [],
    scenes: [],
  }, {}, {});
  assert.deepEqual(customCats.navigation.map(g => ({ title: g.title, flat: g.flat, ids: g.items.map(i => i.id) })), [
    { title: '前台页面', flat: false, ids: ['g1'] },
    { title: '后台管理', flat: false, ids: ['g2'] },
  ]);

  const sceneNavBuilt = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/scene-nav.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    charset: 'utf8',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-dnd-kit',
      setup(b) {
        b.onResolve({ filter: /^@dnd-kit\// }, args => ({ path: args.path, namespace: 'stub-dnd' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-dnd' }, () => ({
          loader: 'js',
          contents: `
            export const DndContext = ({ children }) => children;
            export const DragOverlay = () => null;
            export const PointerSensor = class {};
            export const MouseSensor = class {};
            export const TouchSensor = class {};
            export const KeyboardSensor = class {};
            export const MeasuringStrategy = { Always: 'always' };
            export const pointerWithin = () => [];
            export const rectIntersection = () => [];
            export const useSensor = () => ({});
            export const useSensors = () => [];
            export const closestCenter = () => null;
            export const SortableContext = ({ children }) => children;
            export const verticalListSortingStrategy = {};
            export const sortableKeyboardCoordinates = () => ({ x: 0, y: 0 });
            export const useSortable = () => ({ attributes: {}, listeners: {}, setNodeRef() {}, transform: null, transition: undefined, isDragging: false });
            export const useDroppable = () => ({ setNodeRef() {}, isOver: false });
            export const useDraggable = () => ({ attributes: {}, listeners: {}, setNodeRef() {}, transform: null, isDragging: false });
          `,
        }));
        b.onResolve({ filter: /^(react|react-dom|react-dom\/.*|lucide|lucide-react|morphicons)(\/|$)/ }, args => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
      },
    }],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const { Scenes } = await import(`data:text/javascript;base64,${Buffer.from(sceneNavBuilt.outputFiles[0].text, 'utf8').toString('base64')}`);
  const sceneNavHtml = renderToStaticMarkup(React.createElement(Scenes, {
    scope: 'nav-test',
    groups: single.navigation,
    current: { id: 'checkout', title: '结账流程' },
    onSwitch: () => {},
  }));
  const { GroupProperties } = await loadBundledModule('src/board/group-properties.jsx', { shimReactDom: true, jsx: 'automatic' });
  assert.equal(sceneNavHtml.includes('全部场景'), false, '左侧场景菜单必须彻底移除全部场景入口（#160 返修）');
  assert.equal(sceneNavHtml.includes('scene-nav-overview-item'), false);

  const savedCss = globalThis.CSS;
  globalThis.CSS = { supports: () => true };
  let groupPropsHtml = '';
  try {
    groupPropsHtml = renderToStaticMarkup(React.createElement(GroupProperties, {
      id: 'g1',
      data: { canvas: { groups: [{ id: 'g1', title: '分组', kind: 'flow' }] } },
      history: { pending: false, updateGroup: async () => ({ ok: true }) },
    }));
  } finally {
    if (savedCss === undefined) delete globalThis.CSS;
    else globalThis.CSS = savedCss;
  }
  assert.equal(groupPropsHtml.includes('交互状态展示'), false, 'Section 属性面板必须移除 kind 类型下拉框');
  assert.equal(groupPropsHtml.includes('kindOptions'), false);
});

test('[业务] workspace.css：自由文本段落与行内代码继承外层字号而不被主题 :where(p) 锁死 14px（#200）', () => {
  const distCss = loadDistCss();
  const pDecls = distCssDeclarations('.canvas-free-text-body p');
  assert.equal(pDecls.get('font-size'), 'inherit');
  assert.equal(pDecls.get('line-height'), 'inherit');
  assert.equal(pDecls.get('color'), 'inherit');
  const smallDecls = distCssDeclarations('.canvas-free-text-body small');
  assert.equal(smallDecls.get('font-size'), 'var(--free-text-small-size)');
  assert.equal(smallDecls.get('line-height'), 'inherit');
  assert.equal(distCssDeclarations('.canvas-free-text-body pre').get('font-size'), 'var(--free-text-pre-size)');
  assert.equal(distCssDeclarations('.canvas-free-text-body pre code').get('font-size'), 'var(--free-text-h5-size)');
  assert.match(distCss, /--free-text-small-size:\s*0?\.85em\b/);
  assert.match(distCss, /--free-text-pre-size:\s*0?\.88em\b/);
  assert.match(distCss, /--free-text-h5-size:\s*1em\b/);
});

test('插件图标、画布 Favicon 与右上角浏览器入口按钮配置完整', () => {
  const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const plugin = JSON.parse(readFileSync(path.join(repoRoot, 'orca-plugin.json'), 'utf8'));
  assert.equal(plugin.icon, 'assets/icon-512.png');
  assert.ok(existsSync(path.join(repoRoot, plugin.icon)));

  const html = readFileSync(path.join(repoRoot, 'packages/canvas/index.html'), 'utf8');
  for (const href of ['/ui/favicon.svg', '/ui/icon-192.png', '/ui/apple-touch-icon.png']) {
    assert.ok(html.includes(href), href);
    assert.ok(existsSync(path.join(repoRoot, 'packages/canvas/assets', path.basename(href))));
  }
});

test('左侧导航移除旧钉住按钮、右检查器保留钉住吸进右侧分栏，且画板标题去底色右对齐', async () => {
  const { WorkspaceLeftNav } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { BoardProperties } = await loadBundledModule('src/board/board-properties.jsx', { shimReactDom: true, jsx: 'automatic' });

  const leftNavHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, { title: '项目', collapsed: false }));
  assert.equal(leftNavHtml.includes('data-glyph="PinOff"'), false, '左侧导航应移除 Pin/PinOff 按钮');
  assert.equal(leftNavHtml.includes('data-glyph="Pin"'), false, '左侧导航应移除 Pin 按钮');
  assert.equal(leftNavHtml.includes('PanelLeftClose'), false);
  assert.equal(leftNavHtml.includes('PanelLeftOpen'), false);

  assert.ok(distCssHasRule(/\.ui-panel-actions\s+:is\(\.ui-tool-button,\.ui-icon-button\):not\(\[aria-pressed=true\]\)/));
  assert.ok(distCssHasRule(/\.ui-panel-actions\s+:is\(\.ui-tool-button,\.ui-icon-button\)\[aria-pressed=true\]/));

  const heading = distCssDeclarations('.board-heading');
  assert.equal(heading.get('padding-block-end'), 'var(--spacing-sm)');
  assert.equal(heading.get('background'), 'transparent');
  assert.equal(distCssDeclarations('.board-title-row').get('justify-content'), 'space-between');
  const actions = distCssDeclarations('.board-title-actions');
  assert.equal(actions.get('inset'), '0 auto auto 100%');
  assert.equal(actions.get('flex-direction'), 'column');
  assert.match(actions.get('zoom') ?? '', /calc\(var\(--board-title-scale,\s*1\)\s*\/\s*var\(--miyoo-camera-zoom,\s*1\)\)/);
  const capsule = distCssDeclarations('.section-title-capsule');
  assert.equal(capsule.get('block-size'), 'var(--field-height)');
  assert.equal(capsule.get('border'), '0');
  assert.equal(capsule.get('background'), 'transparent');
  assert.equal(capsule.get('border-radius'), undefined, 'Section 标题不应残留胶囊圆角');
  assert.equal(capsule.get('box-shadow'), undefined, 'Section 标题不应残留胶囊阴影');

  const boardPropsHtml = renderToStaticMarkup(React.createElement(BoardProperties, {
    id: 's1',
    data: { canvas: { scenes: [{ id: 's1', title: '首页', device: 'phone' }], defaults: {} }, devices: {}, etags: { canvas: 'e1' } },
    boards: new Map([['s1', { id: 's1', w: 390, h: 844, device: { orientation: 'portrait', isPc: false, orientationLocked: false } }]]),
    history: { pending: false, save: async () => ({ ok: true }), saveDefaults: async () => ({ ok: true }), report: () => {} },
  }));
  assert.equal(boardPropsHtml.includes('>连线<'), false);
  assert.equal(boardPropsHtml.includes('SizeDialog'), false);
});

test('新建场景按钮提示与左侧场景菜单项保持精简', async () => {
  const { buildLeftNewMenuItems } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', { shimReactDom: true, jsx: 'automatic' });
  const leftItems = buildLeftNewMenuItems({ onCreateScene: () => {}, onCreateCategory: () => {} });
  assert.deepEqual(leftItems.map(item => item.label), ['新建场景', '新建分组']);

  const sceneNavBuilt = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/scene-nav.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    charset: 'utf8',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-dnd-kit',
      setup(b) {
        b.onResolve({ filter: /^@dnd-kit\// }, args => ({ path: args.path, namespace: 'stub-dnd' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-dnd' }, () => ({
          loader: 'js',
          contents: `
            export const DndContext = ({ children }) => children;
            export const DragOverlay = () => null;
            export const PointerSensor = class {};
            export const MouseSensor = class {};
            export const TouchSensor = class {};
            export const KeyboardSensor = class {};
            export const MeasuringStrategy = { Always: 'always' };
            export const pointerWithin = () => [];
            export const rectIntersection = () => [];
            export const useSensor = () => ({});
            export const useSensors = () => [];
            export const closestCenter = () => null;
            export const SortableContext = ({ children }) => children;
            export const verticalListSortingStrategy = {};
            export const sortableKeyboardCoordinates = () => ({ x: 0, y: 0 });
            export const useSortable = () => ({ attributes: {}, listeners: {}, setNodeRef() {}, transform: null, transition: undefined, isDragging: false });
            export const useDroppable = () => ({ setNodeRef() {}, isOver: false });
            export const useDraggable = () => ({ attributes: {}, listeners: {}, setNodeRef() {}, transform: null, isDragging: false });
          `,
        }));
        b.onResolve({ filter: /^(react|react-dom|react-dom\/.*|lucide|lucide-react|morphicons)(\/|$)/ }, args => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
      },
    }],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const { SceneEntry } = await import(`data:text/javascript;base64,${Buffer.from(sceneNavBuilt.outputFiles[0].text, 'utf8').toString('base64')}`);
  const { findElements, mountHook } = await import('../helpers/react-hook-harness.mjs');
  const entryHook = mountHook(SceneEntry, [{
    scene: { id: 's1', title: '首页', group: 'flow' },
    selected: true,
    onSwitch: () => {},
    onRenameGroup: () => {},
    onDeleteGroup: () => {},
  }]);
  const menus = findElements(entryHook.result, el => Array.isArray(el?.props?.items) && el.props.items.some(i => i?.id === 'scene-delete'));
  const menuLabels = menus.flatMap(m => m.props.items.map(i => i?.label));
  assert.ok(menuLabels.includes('删除场景'));
  assert.equal(menuLabels.includes('解散分组'), false, '左侧场景条目右键菜单不应再含解散分组');
  entryHook.unmount();
});

test('毛玻璃首帧直出与全局 .ui-glass 复用、右侧工具栏 hover 柔光调优', async () => {
  const distCss = loadDistCss();

  // 1) 非 Tooltip [popover] 透明定位壳与 Presence 外层透传 opacity: 1 并禁掉 Astryx layerAnimations @keyframes，避免阻断子层 backdrop-filter
  assert.equal(distCssDeclarations(':is([popover][role="tooltip"], dialog.ui-dialog, dialog.ui-drawer)').get('animation'), 'none');
  assert.ok(distCssHasRule(/\[popover\]:not\(\[role=tooltip\]\)/, /opacity:1;transform:none;animation:none/));
  assert.ok(distCssHasRule(/\[popover\]:not\(\[role=tooltip\]\):popover-open/, /opacity:1;transform:none;animation:none/));
  assert.ok(distCssHasRule(/:is\(\.change-sheet-popover-layer,\.agent-picker-popover-layer,\.workspace-rail-scenes-flyout\)\[data-motion-presence\]/));
  assert.ok(distCssHasRule(/\.agent-picker-popover-layer>\.agent-picker-popover/));
  assert.ok(distCssHasRule(/\.workspace-rail-scenes-flyout>\.workspace-rail-scenes-surface/));
  const glass = distCssDeclarations('.ui-glass');
  assert.equal(glass.get('backdrop-filter'), 'var(--glass-filter)');
  assert.equal(glass.get('isolation'), 'isolate');
  assert.equal(distCssDeclarations('.ui-dialog').get('border-radius'), 'var(--rounded-panel)');
  assert.equal(distCssDeclarations('.ui-drawer').get('border-radius'), 'var(--rounded-panel)');

  // 2) Agent 选择面板与浮层直接复用全局 .ui-glass，不私自覆写边框/底色/阴影
  const { AgentPickerPopover } = await loadBundledModule('src/agents/agent-picker-popover.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { AgentAvatarStack } = await loadBundledModule('src/agents/agent-status-pill.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { findElements, mountHook } = await import('../helpers/react-hook-harness.mjs');
  const savedDoc = globalThis.document;
  globalThis.document = { body: {} };
  try {
    const pickerHook = mountHook(AgentPickerPopover, [{ open: true, view: 'sessions', agents: [], onClose: () => {} }]);
    const activePickerHook = typeof pickerHook.result?.type === 'function'
      ? mountHook(pickerHook.result.type, [pickerHook.result.props])
      : null;
    const glassPopover = findElements(
      activePickerHook ? activePickerHook.result : pickerHook.result,
      el => typeof el?.props?.className === 'string' && el.props.className.includes('agent-picker-popover') && el.props.className.includes('ui-glass'),
    );
    assert.ok(glassPopover.length >= 1, 'AgentPickerPopover 应复用全局 .ui-glass');
    activePickerHook?.unmount();
    pickerHook.unmount();

    const stackHook = mountHook(AgentAvatarStack, [{
      agents: [
        { agentId: 'a1', name: 'Claude' },
        { agentId: 'a2', name: 'Codex' },
        { agentId: 'a3', name: 'Gemini' },
      ],
      maxVisible: 1,
      interactive: true,
    }]);
    const avatarGlass = findElements(stackHook.result, el => typeof el?.props?.className === 'string' && el.props.className.includes('agent-avatar-popover') && el.props.className.includes('ui-glass'));
    assert.ok(avatarGlass.length >= 1, 'AgentAvatarStack 溢出菜单应复用全局 .ui-glass');
    stackHook.unmount();
  } finally {
    globalThis.document = savedDoc;
  }

  const pickerDecls = distCssDeclarations('.agent-picker-popover');
  assert.equal(pickerDecls.get('border-radius'), 'var(--rounded-panel)');
  assert.equal(pickerDecls.get('background'), undefined);
  assert.equal(pickerDecls.get('background-color'), undefined);

  const avatarPopoverDecls = distCssDeclarations('.agent-avatar-popover');
  assert.equal(avatarPopoverDecls.get('background'), undefined);
  assert.equal(avatarPopoverDecls.get('background-color'), undefined);

  assert.equal(distCssDeclarations('.agent-picker-footer').get('background'), 'transparent');

  // 3) 右侧工具栏 hover 柔光玻璃：blur(32px) 且去除噪点折射滤镜
  assert.match(distCss, /--surface-liquid-glass-filter:\s*blur\(32px\)\s+saturate\(1\.75\)/);
  assert.match(distCss, /--liquid-glass-filter:\s*var\(--surface-liquid-glass-filter\)/);
  assert.doesNotMatch(distCss, /url\(#miyoo-liquid-glass\)/);
  assert.equal(distCssDeclarations('.workspace .canvas-controls .ui-tool-capsule:hover').get('backdrop-filter'), 'var(--liquid-glass-filter)');

  // 4) 弹窗/抽屉毛玻璃与遮罩统一
  assert.match(distCss, /--dialog-backdrop:\s*color-mix\(in srgb,\s*var\(--colors-black\)\s+22%,\s*transparent\)/);
  assert.equal(distCssDeclarations(':is(dialog.ui-dialog, dialog.ui-drawer)::backdrop').get('background'), 'var(--dialog-backdrop)');
  assert.doesNotMatch(distCss, /dialog\.ui-drawer\.global-settings-drawer/);
  assert.doesNotMatch(distCss, /\.global-settings-panel\{/);
  assert.doesNotMatch(distCss, /\.global-settings-overlay\{/);
  const sectionDecls = distCssDeclarations('.global-settings-section');
  assert.equal(sectionDecls.get('background'), 'transparent');
  assert.equal(sectionDecls.get('border'), '0');
  assert.doesNotMatch(distCss, /data-bento-slot=runtime/);
  assert.doesNotMatch(distCss, /\.global-settings-bento-card/);
  assert.equal(distCssDeclarations('dialog.ui-drawer .ui-panel').get('background-color'), 'transparent');

  // 5) 全局毛玻璃入场保持 opacity: 1 首帧直出
  assert.ok(
    distCssHasRule(
      /:is\(\[popover\]\[role=tooltip\]:popover-open,dialog\.ui-dialog\[open\],dialog\.ui-drawer\[open\]\)/,
      /transition:transform var\(--motion-base\) var\(--ease-out\)/,
    ),
  );
  assert.ok(
    distCssHasRule(
      /\[popover\]:not\(\[role=tooltip\]\):popover-open>:is\(div,\[role=menu\],\[role=dialog\],\[role=listbox\]\)/,
      /transition:transform var\(--motion-base\) var\(--ease-out\)/,
    ),
  );
  const { SettingsCategoryStage } = await loadBundledModule('src/ui/motion/settings-stack.jsx', { shimReactDom: true, jsx: 'automatic' });
  assert.equal(typeof SettingsCategoryStage, 'function');

  // 6) 底部通栏状态条左右段安全间距 >= 16px (--spacing-lg)
  assert.equal(distCssDeclarations('.workspace-statusbar').get('gap'), 'var(--spacing-lg)');
});

test('场景切换采用原地 96%→100% 微缩放入场（180ms ease-out），不继承旧场景坐标且连切不衰减缩放', async () => {
  const {
    SCENE_ENTRY_SCALE,
    SCENE_FIT_CEILING,
    applySceneSwitchCamera,
    resolveSceneMountCamera,
    sceneEntryCamera,
  } = await import('../../src/canvas/camera-session.mjs');

  assert.equal(SCENE_ENTRY_SCALE, 0.96);
  assert.equal(SCENE_FIT_CEILING, 0.9);

  // 含左右侧栏不对称遮挡的可视视口下，从 t=0 到 t=1 任意插值帧视口中心对应的世界坐标均恒定不漂移
  const local = { left: 248, right: 1120, top: 48, bottom: 860 };
  const centerX = (local.left + local.right) / 2;
  const centerY = (local.top + local.bottom) / 2;
  const clamp = z => Math.min(5, Math.max(0.02, z));

  for (const target of [
    { x: -180, y: -64, s: 0.85 },
    { x: -420, y: 3600, s: 0.42 },
    { x: 1280, y: -1950, s: 1.25 },
  ]) {
    const entry = sceneEntryCamera(target, local, clamp);
    assert.ok(Math.abs(entry.s - target.s * 0.96) < 1e-9);
    const targetWorldCenterX = target.x + centerX / target.s;
    const targetWorldCenterY = target.y + centerY / target.s;

    for (const t of [0, 0.2, 0.5, 0.8, 1]) {
      const s = entry.s + (target.s - entry.s) * t;
      const x = (entry.x * entry.s * (1 - t) + target.x * target.s * t) / s;
      const y = (entry.y * entry.s * (1 - t) + target.y * target.s * t) / s;
      const screenX = (targetWorldCenterX - x) * s;
      const screenY = (targetWorldCenterY - y) * s;
      assert.ok(Math.abs(screenX - centerX) < 1e-7, `t=${t} 横向中心不应漂移`);
      assert.ok(Math.abs(screenY - centerY) < 1e-7, `t=${t} 纵向中心不应漂移`);
    }
  }

  // 最小缩放边界钳制安全，不产生 NaN 或反向偏移
  const minClamped = sceneEntryCamera({ x: 100, y: 200, s: 0.02 }, local, clamp);
  assert.deepEqual(minClamped, { x: 100, y: 200, s: 0.02 });

  // 行为验证：resolveSceneMountCamera 首帧直接以 96% 起点挂载，applySceneSwitchCamera 以 base + ease-out 动画切换并标记 sceneEntering
  const savedDoc = globalThis.document;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedGetComputed = globalThis.getComputedStyle;
  const savedInnerW = globalThis.innerWidth;
  const savedInnerH = globalThis.innerHeight;
  const slotEl = {
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 }),
  };
  globalThis.document = {
    getElementById: id => (id === 'workspace-panel-canvas' ? slotEl : null),
    querySelector: () => null,
  };
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  globalThis.requestAnimationFrame = cb => { cb(); return 1; };
  globalThis.innerWidth = 1000;
  globalThis.innerHeight = 800;
  try {
    const sampleScene = { id: 's2', boards: [{ x: 100, y: 100, w: 400, h: 600 }], captions: [] };
    const mountCam = resolveSceneMountCamera({
      enteringScene: true,
      destination: { x: 0, y: 0, s: 1 },
      scene: sampleScene,
      boardFocus: null,
      reduced: false,
      clamp,
    });
    const fullMountCam = resolveSceneMountCamera({
      enteringScene: true,
      destination: { x: 0, y: 0, s: 1 },
      scene: sampleScene,
      boardFocus: null,
      reduced: true,
      clamp,
    });
    assert.ok(Math.abs(mountCam.s - fullMountCam.s * SCENE_ENTRY_SCALE) < 1e-6, '进入场景首帧应以 96% 缩放起点挂载');

    const animCalls = [];
    const sceneEnteringRef = { current: false };
    const saved = [];
    applySceneSwitchCamera({
      scene: sampleScene,
      plane: slotEl,
      enteringScene: true,
      boardFocus: null,
      reduced: false,
      clamp,
      adapter: { setViewport: () => {}, setCamera: () => {} },
      animateCamera: (_adapter, _target, _frameRef, _plane, onDone, opts) => {
        animCalls.push({ enteringDuringAnim: sceneEnteringRef.current, opts });
        onDone?.();
      },
      frameRef: { current: 0 },
      behaviorRef: { current: null },
      fitCeilingRef: { current: SCENE_FIT_CEILING },
      sceneEnteringRef,
      cameraSession: { view: () => null, update: (id, vp) => saved.push({ id, vp }) },
    });
    assert.equal(animCalls.length, 1);
    assert.equal(animCalls[0].enteringDuringAnim, true);
    assert.deepEqual(animCalls[0].opts, { pace: 'base', ease: 'ease-out' });
    assert.equal(sceneEnteringRef.current, false, '入场动画结束后应复位 sceneEntering 标志');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, 's2');
  } finally {
    globalThis.document = savedDoc;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.getComputedStyle = savedGetComputed;
    globalThis.innerWidth = savedInnerW;
    globalThis.innerHeight = savedInnerH;
  }
});

test('branched-menu：左侧场景菜单层级字号、字重、箭头色与 shell-side-nav 两条纵线对齐 → 符合定稿规则', () => {
  // 1) 分组标题采用极简 label 字阶，顶部面板标题不动
  assert.equal(distCssDeclarations('.workspace-scene-heading .ui-panel-title').get('font'), 'var(--typography-title)');
  const secHead = distCssDeclarations('.bm-section-head');
  assert.equal(secHead.get('font'), 'var(--typography-label)');
  assert.equal(secHead.get('padding'), '0 var(--spacing-2)');
  assert.equal(secHead.get('gap'), 'var(--spacing-2)');
  // 2) 场景行默认一级文本色，字号走 --typography-body 语义令牌，选中态走 --font-weight-medium
  const itemRow = distCssDeclarations('.bm-item-row');
  assert.equal(itemRow.get('color'), 'var(--bm-ink)');
  assert.equal(itemRow.get('padding-inline-start'), 'calc(var(--spacing-2) + var(--spacing-6))');
  assert.equal(distCssDeclarations('.bm-item-row[data-active="true"]').get('font-weight'), 'var(--font-weight-medium)');
  assert.equal(distCssDeclarations('.bm-drag-overlay').get('font'), 'var(--typography-body)');
  assert.equal(distCssDeclarations('.bm-item').get('font'), 'var(--typography-body)');
  // 3) 分组箭头弱化一级，悬停分组头微抬
  assert.equal(distCssDeclarations('.bm-chevron').get('color'), 'var(--colors-text-tertiary)');
  assert.equal(distCssDeclarations('.bm-section-head:hover .bm-chevron').get('color'), 'var(--colors-text-secondary)');
  // 4) 两条严格纵线
  assert.equal(distCssDeclarations('.bm-section-icon-slot').get('inline-size'), '16px');
  assert.equal(distCssDeclarations('.bm-body--flat .bm-item-row').get('padding-inline'), 'var(--spacing-2)');
  assert.equal(distCssDeclarations('.workspace-left-header').get('padding-inline'), '0');
});

test('左侧栏项目图标：展开态与 48px 窄条态均渲染真实图片，无图标或加载失败时自动回退首字徽标（#244）', async () => {
  const { WorkspaceLeftNav, ProjectIconBadge } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) 展开态传入 url 项目图标：整块图标+文字作为打开看板按钮，名称在上、迭代号在下（无迭代号仅单行）
  const expandedWithUrl = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '分享相册海报优化',
    iteration: 'shop265',
    projectIcon: { kind: 'url', url: 'https://example.com/logo.png', source: 'orca' },
    collapsed: false,
  }));
  assert.match(expandedWithUrl, /data-testid="left-nav-header"/);
  assert.match(expandedWithUrl, /<button[^>]*type="button"[^>]*class="workspace-left-project-trigger"[^>]*data-testid="left-nav-project-home-link"[^>]*aria-label="打开我的项目看板"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/);
  assert.match(expandedWithUrl, /data-testid="left-nav-project-icon"/);
  assert.match(expandedWithUrl, /src="https:\/\/example\.com\/logo\.png"/);
  assert.match(expandedWithUrl, /referrerPolicy="no-referrer"/i);
  assert.doesNotMatch(expandedWithUrl, /data-testid="left-nav-project-badge"/);
  assert.match(expandedWithUrl, /class="workspace-left-header-title"[^>]*>分享相册海报优化<\/span><span class="workspace-left-header-iteration"[^>]*>shop265<\/span>/);

  // 2) 48px 窄条收起态复用同一顶部结构与整行按钮，仅标记 data-collapsed 并折叠文字区
  const railWithAsset = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    projectIcon: { kind: 'asset', url: '/shop/api/project-icon', source: 'canvas-asset' },
    collapsed: true,
  }));
  assert.match(railWithAsset, /class="workspace-left-header"[^>]*data-collapsed="true"/);
  assert.match(railWithAsset, /<button[^>]*type="button"[^>]*class="workspace-left-project-trigger"[^>]*data-collapsed="true"[^>]*data-testid="left-nav-project-home-link"[^>]*aria-label="打开我的项目看板"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/);
  assert.match(railWithAsset, /data-testid="left-nav-project-icon"/);
  assert.doesNotMatch(railWithAsset, /workspace-left-header--rail/);
  assert.doesNotMatch(railWithAsset, /workspace-left-project-icon--rail/);
  assert.match(railWithAsset, /src="\/shop\/api\/project-icon"/);
  assert.match(railWithAsset, /class="workspace-left-header-titles"[^>]*aria-hidden="true"/);
  assert.doesNotMatch(railWithAsset, /workspace-left-header-iteration/);

  // 2b) 公网评审模式保持静态不可点 div，严禁渲染 href="/" 或 home link
  const publicReviewMarkup = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    projectIcon: { kind: 'url', url: 'https://example.com/logo.png', source: 'orca' },
    collapsed: false,
    isPublicReview: true,
  }));
  assert.match(publicReviewMarkup, /<div[^>]*class="workspace-left-project-trigger"[^>]*title="微购相册"[^>]*aria-label="微购相册"/);
  assert.doesNotMatch(publicReviewMarkup, /href="\/"/);
  assert.doesNotMatch(publicReviewMarkup, /data-testid="left-nav-project-home-link"/);

  // 3) 无图标时展开态与窄条态均复用同一首字小方标
  const expandedFallback = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    projectIcon: null,
    collapsed: false,
  }));
  assert.match(expandedFallback, /data-testid="left-nav-project-home-link"/);
  assert.match(expandedFallback, /data-testid="left-nav-project-badge"[^>]*>微<\/span>/);

  const railFallback = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    projectIcon: null,
    collapsed: true,
  }));
  assert.match(railFallback, /data-testid="left-nav-project-badge"[^>]*>微<\/span>/);
  assert.doesNotMatch(railFallback, /workspace-left-project-badge--rail/);

  // 4) emoji 图标支持
  const emojiMarkup = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: 'Rocket',
    projectIcon: { kind: 'emoji', value: '🚀', source: 'orca' },
    collapsed: false,
  }));
  assert.match(emojiMarkup, /data-kind="emoji"[^>]*>🚀<\/span>/);

  // 5) 图片加载失败（onError）时自动回退到首字徽标（使用 React hook dispatcher 验证状态转换）
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_USE_SHARED_INTERNALS
    ?? React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher;
  if (internals && ('H' in internals || 'current' in internals)) {
    let slot = null;
    const prev = 'H' in internals ? internals.H : internals.current;
    const dispatcher = {
      useState(init) {
        if (slot === null) slot = typeof init === 'function' ? init() : init;
        return [slot, next => { slot = typeof next === 'function' ? next(slot) : next; }];
      },
    };
    if ('H' in internals) internals.H = dispatcher;
    else internals.current = dispatcher;
    try {
      const iconProps = { title: '微购相册', projectIcon: { kind: 'url', url: 'https://example.com/broken.png' }, rail: false };
      const initialEl = ProjectIconBadge(iconProps);
      assert.equal(initialEl.type, 'img');
      assert.equal(typeof initialEl.props.onError, 'function');
      initialEl.props.onError();
      const afterErrorEl = ProjectIconBadge(iconProps);
      assert.equal(afterErrorEl.type, 'span');
      assert.equal(afterErrorEl.props['data-kind'], 'initial');
      assert.equal(afterErrorEl.props.children, '微');

      // URL 变化后自动重试展示新图片
      const retryEl = ProjectIconBadge({ title: '微购相册', projectIcon: { kind: 'url', url: 'https://example.com/good.png' }, rail: false });
      assert.equal(retryEl.type, 'img');
      assert.equal(retryEl.props.src, 'https://example.com/good.png');
    } finally {
      if ('H' in internals) internals.H = prev;
      else internals.current = prev;
    }
  }

  // 6) 尺寸与样式规则断言：展开/收起统一 24×24px、无边框无线条、rounded-sm，外层槽位随字号与底部收起按钮同中轴居中
  const projectSlot = distCssDeclarations('.workspace-left-project-slot');
  assert.equal(projectSlot.get('display'), 'inline-flex');
  assert.equal(projectSlot.get('align-items'), 'center');
  assert.equal(projectSlot.get('justify-content'), 'center');
  assert.equal(projectSlot.get('flex'), 'none');
  assert.equal(
    projectSlot.get('inline-size'),
    'calc(48px * var(--ui-font-scale, 1) - 2 * var(--spacing-2, 8px))',
  );
  assert.equal(projectSlot.get('block-size'), '100%');
  const anchor = distCssDeclarations('.workspace-left-project-anchor');
  assert.equal(anchor.get('inline-size'), '24px');
  assert.equal(anchor.get('block-size'), '24px');
  assert.equal(anchor.get('margin-inline-start'), undefined);
  const icon = distCssDeclarations('.workspace-left-project-icon');
  assert.equal(icon.get('inline-size'), '24px');
  assert.equal(icon.get('block-size'), '24px');
  assert.equal(icon.get('border'), '0');
  assert.equal(icon.get('object-fit'), 'cover');
  assert.equal(icon.get('border-radius'), 'var(--rounded-sm)');
  assert.doesNotMatch(loadDistCss(), /\.workspace-left-project-icon--rail/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, createNodeBundlePlugin, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  CANVAS_MIN_WIDTH,
  LEFT_DEFAULT_WIDTH,
  LEFT_MAX_WIDTH,
  LEFT_MIN_WIDTH,
  LEFT_RAIL_WIDTH,
  RIGHT_DEFAULT_WIDTH,
  RIGHT_MAX_WIDTH,
  RIGHT_MIN_WIDTH,
  activateRightTab,
  closeRightTab,
  closeRightTabsByKind,
  computeResponsiveLayout,
  createInitialRightPaneState,
  extractMaxRightTabSeq,
  getRightPaneStorageKey,
  normalizeLeftBaseWidth,
  openRightTab,
  readRightPaneState,
  readWorkspaceLayoutPrefs,
  resolveLeftBounds,
  resolveLeftRenderedWidth,
  resolveRightTabWidth,
  setRightPaneCollapsed,
  toggleRightPaneCollapsed,
  toggleRightPaneFullscreen,
  writeLeftCollapsedPref,
  writeLeftWidthPref,
  writeRightPaneState,
  writeRightWidthPref,
} from '../../src/workspace/workspace-layout-model.mjs';
import { FONT_SIZE_SCALES, resolveFontScale } from '../../src/workspace/preferences.mjs';
import {
  createLeftTopSlotRegistry,
  createRightPaneRegistry,
} from '../../src/workspace/workspace-registry.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => { map.set(key, String(val)); },
    removeItem: key => { map.delete(key); },
  };
}

test('[持久化] 布局状态记忆保留左栏展开/宽度与右栏统一宽度，绝不锁死全屏画布与右栏全屏（#244）', () => {
  const storage = createMemoryStorage();
  assert.deepEqual(readWorkspaceLayoutPrefs(storage), {
    leftCollapsed: false,
    leftWidth: LEFT_DEFAULT_WIDTH,
    rightWidth: RIGHT_DEFAULT_WIDTH,
  });
  assert.equal(RIGHT_DEFAULT_WIDTH, 440);
  assert.equal(RIGHT_MIN_WIDTH, 300);
  assert.equal(RIGHT_MAX_WIDTH, 960);

  writeLeftCollapsedPref(storage, true);
  writeLeftWidthPref(storage, 260);
  writeRightWidthPref(storage, 520);

  const restored = readWorkspaceLayoutPrefs(storage);
  assert.equal(restored.leftCollapsed, true);
  assert.equal(restored.leftWidth, 260);
  assert.equal(restored.rightWidth, 520);
  assert.equal(storage.getItem('miyoo-workspace-right-width-v1'), '520');
  assert.equal('canvasFullscreen' in restored, false);
  assert.equal('rightFullscreen' in restored, false);

  // 超出边界钳制在 [RIGHT_MIN_WIDTH, RIGHT_MAX_WIDTH]，传 null 清除恢复默认
  writeRightWidthPref(storage, 120);
  assert.equal(readWorkspaceLayoutPrefs(storage).rightWidth, RIGHT_MIN_WIDTH);
  writeRightWidthPref(storage, 1600);
  assert.equal(readWorkspaceLayoutPrefs(storage).rightWidth, RIGHT_MAX_WIDTH);
  writeRightWidthPref(storage, null);
  assert.equal(storage.getItem('miyoo-workspace-right-width-v1'), null);
  assert.equal(readWorkspaceLayoutPrefs(storage).rightWidth, RIGHT_DEFAULT_WIDTH);
});

test('[业务] 窄窗挤压保底：中栏画布最小 360px，优先自动收窄左栏为 48px，再限制右栏最大宽度不出横向滚动条（#244）', () => {
  // 宽屏 1440：三栏全展开，不触发自动收窄
  const wide = computeResponsiveLayout({
    viewportWidth: 1440,
    leftCollapsedPref: false,
    leftWidthPref: 240,
    rightOpen: true,
    rightPreferredWidth: 360,
  });
  assert.equal(wide.autoCollapsedLeft, false);
  assert.equal(wide.leftEffectiveCollapsed, false);
  assert.equal(wide.leftEffectiveWidth, 240);
  assert.equal(wide.rightEffectiveWidth, 360);
  assert.ok(wide.canvasWidth >= CANVAS_MIN_WIDTH);

  // 中等窄窗 920（240 + 360 + 360 + 8 = 968 > 920）：优先自动将左栏缩为 48px，右栏保住 360px
  const medium = computeResponsiveLayout({
    viewportWidth: 920,
    leftCollapsedPref: false,
    leftWidthPref: 240,
    rightOpen: true,
    rightPreferredWidth: 360,
  });
  assert.equal(medium.autoCollapsedLeft, true);
  assert.equal(medium.leftEffectiveCollapsed, true);
  assert.equal(medium.leftEffectiveWidth, LEFT_RAIL_WIDTH);
  assert.equal(medium.rightEffectiveWidth, 360);
  assert.ok(medium.canvasWidth >= CANVAS_MIN_WIDTH);

  // 极窄窗 700（48 + 360 + 4 = 412，剩 288 给右栏）：限制右栏最大宽度为 288，确保零横向滚动条
  const narrow = computeResponsiveLayout({
    viewportWidth: 700,
    leftCollapsedPref: false,
    leftWidthPref: 240,
    rightOpen: true,
    rightPreferredWidth: 420,
  });
  assert.equal(narrow.leftEffectiveWidth, LEFT_RAIL_WIDTH);
  assert.equal(narrow.rightEffectiveWidth, 288);
  assert.equal(narrow.canvasWidth, CANVAS_MIN_WIDTH);
  assert.ok(narrow.leftEffectiveWidth + narrow.canvasWidth + narrow.rightEffectiveWidth <= 700);

  // 一键全屏画布：隐藏左栏与右栏，画布铺满 100% 视口
  const full = computeResponsiveLayout({
    viewportWidth: 1280,
    leftCollapsedPref: false,
    leftWidthPref: 240,
    rightOpen: true,
    rightPreferredWidth: 360,
    canvasFullscreen: true,
  });
  assert.equal(full.leftEffectiveWidth, 0);
  assert.equal(full.rightEffectiveWidth, 0);
  assert.equal(full.canvasWidth, 1280);
});

test('[业务] 右栏多标签状态机：单例去重、多开独立、按类型记忆宽度、切 Tab 保活与全屏切换（#244）', () => {
  const registry = createRightPaneRegistry([
    { kind: 'inspector', label: '属性', singleton: true, defaultWidth: 300, minWidth: 260, maxWidth: 460, render: () => null },
    { kind: 'changes', label: '修改单', singleton: true, defaultWidth: 420, minWidth: 320, maxWidth: 600, render: () => null },
    { kind: 'browser', label: '网页', singleton: false, addable: true, defaultWidth: 480, minWidth: 320, maxWidth: 640, render: () => null },
  ]);

  let state = createInitialRightPaneState();
  state = openRightTab(state, registry, 'inspector');
  state = openRightTab(state, registry, 'inspector');
  assert.equal(state.tabs.length, 1, '单例面板重复打开不产生重复标签');

  state = openRightTab(state, registry, 'changes');
  state = openRightTab(state, registry, 'browser', { seq: 1 });
  state = openRightTab(state, registry, 'browser', { seq: 2 });
  assert.equal(state.tabs.length, 4, '多开面板允许独立打开多个标签');
  assert.equal(state.activeTabId, 'browser-2');

  // 所有 Tab 统一使用全局宽度，与 kind 及注册表默认值无关
  assert.equal(resolveRightTabWidth(state.tabs[0], registry), RIGHT_DEFAULT_WIDTH);
  assert.equal(resolveRightTabWidth(state.tabs[1], registry), RIGHT_DEFAULT_WIDTH);
  assert.equal(resolveRightTabWidth(state.tabs[2], registry), RIGHT_DEFAULT_WIDTH);
  assert.equal(resolveRightTabWidth(state.tabs[0], registry, 520), 520);
  assert.equal(resolveRightTabWidth(state.tabs[1], registry, 520), 520);
  assert.equal(resolveRightTabWidth(state.tabs[2], registry, 520), 520);

  // 切换 Tab、右栏全屏与保活暂收/自动展开
  state = activateRightTab(state, 'changes');
  assert.equal(state.activeTabId, 'changes');
  state = toggleRightPaneFullscreen(state);
  assert.equal(state.fullscreen, true);

  state = toggleRightPaneCollapsed(state);
  assert.equal(state.collapsed, true, '暂收右栏后标记 collapsed=true');
  assert.equal(state.fullscreen, false, '暂收右栏时自动退出右栏全屏以免遮挡画布');
  assert.equal(state.tabs.length, 4, '暂收右栏保留全部已打开标签（后台保活）');

  // 激活或打开任意标签自动恢复展开
  state = activateRightTab(state, 'browser-1');
  assert.equal(state.collapsed, false, '激活标签时自动恢复展开');
  assert.equal(state.activeTabId, 'browser-1');

  state = setRightPaneCollapsed(state, true);
  assert.equal(state.collapsed, true);
  state = openRightTab(state, registry, 'inspector');
  assert.equal(state.collapsed, false, '打开标签时自动恢复展开');
  assert.equal(state.activeTabId, 'inspector');

  // 关闭所有标签后自动复位 fullscreen=false 与 collapsed=false
  state = setRightPaneCollapsed(state, true);
  state = closeRightTabsByKind(state, 'browser');
  state = closeRightTab(state, 'changes');
  state = closeRightTab(state, 'inspector');
  assert.deepEqual(state, { tabs: [], activeTabId: null, fullscreen: false, collapsed: false });
});

test('[业务] WorkspaceRightPane 渲染 TabList、末尾 + 号、收起/全屏按钮与保活隐藏（hidden 不卸载）（#244）', async () => {
  const { WorkspaceRightPane } = await loadBundledModule('src/workspace/workspace-right-pane.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const registry = createRightPaneRegistry([
    { kind: 'inspector', label: '属性', icon: 'SlidersHorizontal', singleton: true, render: () => React.createElement('div', null, 'INSPECTOR_BODY') },
    { kind: 'changes', label: '修改单', icon: 'ListTodo', singleton: true, render: () => React.createElement('div', null, 'CHANGES_BODY') },
    { kind: 'browser', label: '网页', icon: 'Globe', singleton: false, addable: true, render: () => React.createElement('div', null, 'BROWSER_BODY') },
  ]);
  const html = renderToStaticMarkup(React.createElement(WorkspaceRightPane, {
    tabs: [
      { id: 'inspector', kind: 'inspector', title: '属性' },
      { id: 'changes', kind: 'changes', title: '修改单' },
    ],
    activeTabId: 'inspector',
    fullscreen: false,
    collapsed: false,
    width: 340,
    maxWidth: 560,
    registry,
    addableItems: [{ id: 'browser', kind: 'browser', label: '网页', icon: 'Globe' }],
    onToggleCollapsed: () => {},
  }));
  assert.match(html, /data-testid="workspace-right-pane"/);
  assert.match(html, /data-testid="workspace-split-resizer"/);
  assert.match(html, /data-testid="right-pane-add-btn"/);
  assert.match(html, /data-testid="right-pane-collapse-btn"/);
  assert.match(html, /data-testid="right-pane-fullscreen-btn"/);
  // 两个标签均保持挂载（保活），非激活标签使用 hidden
  assert.match(html, /INSPECTOR_BODY/);
  assert.match(html, /CHANGES_BODY/);
  assert.match(html, /data-testid="right-tabpanel-changes"[^>]*hidden/);

  // 暂收态：整栏保持挂载（带 data-collapsed="true"、aria-hidden="true" 与 inert），不卸载内部标签内容
  const collapsedHtml = renderToStaticMarkup(React.createElement(WorkspaceRightPane, {
    tabs: [{ id: 'browser-1', kind: 'browser', title: '飞书文档' }],
    activeTabId: 'browser-1',
    collapsed: true,
    width: 560,
    maxWidth: 960,
    registry,
    onToggleCollapsed: () => {},
  }));
  assert.match(collapsedHtml, /data-collapsed="true"[^>]*data-testid="workspace-right-pane"[^>]*aria-hidden="true"/);
  assert.equal(/\shidden(?:=|(?:\s|>))/.test(collapsedHtml.match(/<aside[^>]*workspace-right-pane[^>]*>/)?.[0] ?? ''), false);
  assert.match(collapsedHtml, /BROWSER_BODY/);
});

test('[业务] WorkspaceLeftNav：topSlot 无挂载不占高度、有挂载适配展开/窄条，公网评审仅保留场景列表（#244）', async () => {
  const { WorkspaceLeftNav, buildLeftNewMenuItems } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 统一 + 新建菜单分段：上段场景/分组，下段右栏扩展类型
  const merged = buildLeftNewMenuItems({
    onCreateScene: () => {},
    onCreateCategory: () => {},
    paneItems: [{ id: 'component-library', kind: 'component-library', label: '组件库', icon: 'Component' }],
  });
  assert.deepEqual(merged.map(item => item.id ?? item.type), ['create-scene', 'create-category', 'divider', 'open-pane:component-library']);

  // topSlot 空时不渲染、不占高度
  const emptyTopSlot = createLeftTopSlotRegistry();
  const withoutSlotHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '演示项目',
    leftTopSlotRegistry: emptyTopSlot,
    onCreateScene: () => {},
  }, React.createElement('div', null, '场景')));
  assert.doesNotMatch(withoutSlotHtml, /data-slot="left-top"/);

  // topSlot 挂载后在展开态与 48px 窄条态均正确透传 collapsed
  const withTopSlot = createLeftTopSlotRegistry([
    { id: 'quick-ai', render: ({ collapsed }) => React.createElement('span', { 'data-top-slot-collapsed': String(collapsed) }, 'AI') },
  ]);
  const railSlotHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '演示项目',
    collapsed: true,
    leftTopSlotRegistry: withTopSlot,
    onCreateScene: () => {},
  }, React.createElement('div', null, '场景')));
  assert.match(railSlotHtml, /data-slot="left-top"/);
  assert.match(railSlotHtml, /data-top-slot-collapsed="true"/);

  // 公网评审模式：隐藏 + 新建、topSlot、主题与全局设置等本地工具，仅保留场景列表
  const publicHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '评审项目',
    isPublicReview: true,
    leftTopSlotRegistry: withTopSlot,
    onCreateScene: () => {},
    serviceLogin: React.createElement('button', { type: 'button', 'data-testid': 'service-login-btn' }, '登录'),
    globalSettings: React.createElement('button', { type: 'button', 'data-testid': 'settings-btn' }, '设置'),
  }, React.createElement('div', { 'data-testid': 'scene-list' }, '场景列表')));
  assert.match(publicHtml, /data-testid="scene-list"/);
  assert.doesNotMatch(publicHtml, /data-testid="left-nav-new-btn"/);
  assert.doesNotMatch(publicHtml, /data-slot="left-top"/);
  assert.doesNotMatch(publicHtml, /data-testid="service-login-btn"/);
  assert.doesNotMatch(publicHtml, /data-testid="settings-btn"/);
  assert.doesNotMatch(publicHtml, /workspace-theme-toggle/);
});

test('[业务] 左侧菜单视觉大减法：无分组直接平铺不套「场景」折叠壳，有分组用极简箭头，无竖线/短线/SVG 分支（#244）', async () => {
  const stubDndPlugin = {
    name: 'stub-dnd-kit',
    setup(build) {
      build.onResolve({ filter: /^@dnd-kit\// }, args => ({ path: args.path, namespace: 'dnd-stub' }));
      build.onLoad({ filter: /.*/, namespace: 'dnd-stub' }, () => ({
        contents: `
          export const DndContext = ({ children }) => children;
          export const DragOverlay = () => null;
          export const MeasuringStrategy = { Always: 'always' };
          export const MouseSensor = {};
          export const TouchSensor = {};
          export const pointerWithin = () => [];
          export const rectIntersection = () => [];
          export const useDroppable = () => ({ setNodeRef: () => {} });
          export const useSensor = () => ({});
          export const useSensors = () => [];
          export const SortableContext = ({ children }) => children;
          export const useSortable = () => ({ isDragging: false, setNodeRef: () => {}, listeners: {} });
          export const verticalListSortingStrategy = () => null;
        `,
        loader: 'js',
      }));
    },
  };
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/scene-nav.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [stubDndPlugin, createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const { Scenes } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
  const flatHtml = renderToStaticMarkup(React.createElement(Scenes, {
    scope: 'test-flat',
    groups: [{ id: 'flat', title: null, flat: true, items: [{ id: 's1', title: '首页', group: 'flow' }, { id: 's2', title: '详情', group: 'flow' }] }],
    current: { id: 's1' },
    onSwitch: () => {},
  }));
  assert.match(flatHtml, /data-flat="true"/, '无分组时应直接平铺');
  assert.doesNotMatch(flatHtml, /bm-section-head/, '无分组时不得套一级折叠头');
  assert.doesNotMatch(flatHtml, /bm-marker/, '不得渲染纵向滑动激活短竖线');
  assert.doesNotMatch(flatHtml, /bm-svg|bm-path-base|bm-path-active/, '不得渲染 SVG 树干/分支连线');
  assert.match(flatHtml, /首页/);
  assert.match(flatHtml, /详情/);
  assert.match(flatHtml, /data-active="true"/);
  assert.match(flatHtml, /aria-current="true"/);
  const suppressedHtml = renderToStaticMarkup(React.createElement(Scenes, {
    scope: 'test-flat',
    groups: [{ id: 'flat', title: null, flat: true, items: [{ id: 's1', title: '首页', group: 'flow' }, { id: 's2', title: '详情', group: 'flow' }] }],
    current: { id: 's1' },
    suppressActive: true,
    onSwitch: () => {},
  }));
  assert.doesNotMatch(suppressedHtml, /data-active="true"/, 'stageOverlay 打开时场景列表不得残留 data-active');
  assert.doesNotMatch(suppressedHtml, /data-selected="true"/, 'stageOverlay 打开时场景列表不得残留 data-selected');
  assert.doesNotMatch(suppressedHtml, /aria-current="true"/, 'stageOverlay 打开时场景列表不得残留 aria-current');

  const groupedHtml = renderToStaticMarkup(React.createElement(Scenes, {
    scope: 'test-grouped',
    groups: [
      { id: 'category:核心', title: '核心', flat: false, items: [{ id: 's1', title: '首页', group: 'flow' }] },
      { id: 'category:设置', title: '设置', flat: false, items: [{ id: 's2', title: '偏好', group: 'flow' }] },
    ],
    current: { id: 's1' },
    onSwitch: () => {},
  }));
  assert.match(groupedHtml, /bm-section-head/, '有分组时渲染极简折叠头');
  assert.match(groupedHtml, /data-glyph="ChevronRight"/, '分组头使用极简箭头');
  assert.doesNotMatch(groupedHtml, /bm-marker/);
  assert.doesNotMatch(groupedHtml, /bm-svg|bm-path-base|bm-path-active/);
});

test('[业务] 侧边栏自适应大字体：standard / large / xlarge 默认宽、窄条宽、拖拽归一化跨字号缩放与窄窗挤压（#244）', async () => {
  // 1) 三档字号倍率与默认/窄条/上下界等比缩放
  assert.deepEqual(FONT_SIZE_SCALES, { standard: 1, large: 1.15, xlarge: 1.3 });
  assert.equal(resolveFontScale('standard'), 1);
  assert.equal(resolveFontScale('large'), 1.15);
  assert.equal(resolveFontScale('xlarge'), 1.3);
  assert.equal(resolveFontScale('unknown'), 1);

  const std = resolveLeftBounds(resolveFontScale('standard'));
  const lg = resolveLeftBounds(resolveFontScale('large'));
  const xl = resolveLeftBounds(resolveFontScale('xlarge'));
  assert.deepEqual(std, { fontScale: 1, railWidth: 48, defaultWidth: LEFT_DEFAULT_WIDTH, minWidth: LEFT_MIN_WIDTH, maxWidth: LEFT_MAX_WIDTH });
  assert.deepEqual(lg, {
    fontScale: 1.15,
    railWidth: Math.round(LEFT_RAIL_WIDTH * 1.15),
    defaultWidth: Math.round(LEFT_DEFAULT_WIDTH * 1.15),
    minWidth: Math.round(LEFT_MIN_WIDTH * 1.15),
    maxWidth: Math.round(LEFT_MAX_WIDTH * 1.15),
  });
  assert.deepEqual(xl, {
    fontScale: 1.3,
    railWidth: Math.round(LEFT_RAIL_WIDTH * 1.3),
    defaultWidth: Math.round(LEFT_DEFAULT_WIDTH * 1.3),
    minWidth: Math.round(LEFT_MIN_WIDTH * 1.3),
    maxWidth: Math.round(LEFT_MAX_WIDTH * 1.3),
  });
  assert.equal(std.defaultWidth, 240);
  assert.equal(lg.defaultWidth, 276);
  assert.equal(xl.defaultWidth, 312);

  // 2) 拖拽渲染像素宽按当前 fontScale 归一化存储，切字号后等比缩放且受缩放后上下限约束
  const storage = createMemoryStorage();
  const baseFromLarge = normalizeLeftBaseWidth(322, 1.15); // 322 / 1.15 = 280
  assert.equal(baseFromLarge, 280);
  writeLeftWidthPref(storage, baseFromLarge);
  assert.equal(readWorkspaceLayoutPrefs(storage).leftWidth, 280);
  assert.equal(resolveLeftRenderedWidth(280, 1), 280);
  assert.equal(resolveLeftRenderedWidth(280, 1.15), 322);
  assert.equal(resolveLeftRenderedWidth(280, 1.3), 364);
  // 极端值归一化钳制在 [LEFT_MIN_WIDTH, LEFT_MAX_WIDTH]
  assert.equal(normalizeLeftBaseWidth(100, 1.3), LEFT_MIN_WIDTH);
  assert.equal(normalizeLeftBaseWidth(600, 1.3), LEFT_MAX_WIDTH);
  // 恢复默认自适应宽度清除持久化项
  writeLeftWidthPref(storage, null);
  assert.equal(storage.getItem('miyoo-workspace-left-width-v1'), null);
  assert.equal(readWorkspaceLayoutPrefs(storage).leftWidth, LEFT_DEFAULT_WIDTH);

  // 3) 窄窗挤压与 rightMaxWidth 随大字体同步联动
  const xlWide = computeResponsiveLayout({
    viewportWidth: 1440,
    leftCollapsedPref: false,
    leftWidthPref: LEFT_DEFAULT_WIDTH,
    fontScale: 1.3,
    rightOpen: true,
    rightPreferredWidth: 360,
  });
  assert.equal(xlWide.autoCollapsedLeft, false);
  assert.equal(xlWide.leftEffectiveWidth, 312);
  assert.equal(xlWide.rightEffectiveWidth, 360);
  assert.equal(xlWide.canvasWidth, 1440 - 312 - 4 - 360);

  // 980px 视口：标准字号（240 + 360 + 360 + 4 = 964 <= 980）可展开；超大字号（312 + 360 + 360 + 4 = 1036 > 980）自动收窄为 62px 窄条
  const stdFit = computeResponsiveLayout({
    viewportWidth: 980,
    leftCollapsedPref: false,
    leftWidthPref: LEFT_DEFAULT_WIDTH,
    fontScale: 1,
    rightOpen: true,
    rightPreferredWidth: 360,
  });
  assert.equal(stdFit.autoCollapsedLeft, false);
  assert.equal(stdFit.leftEffectiveWidth, 240);

  const xlAutoRail = computeResponsiveLayout({
    viewportWidth: 980,
    leftCollapsedPref: false,
    leftWidthPref: LEFT_DEFAULT_WIDTH,
    fontScale: 1.3,
    rightOpen: true,
    rightPreferredWidth: 360,
  });
  assert.equal(xlAutoRail.autoCollapsedLeft, true);
  assert.equal(xlAutoRail.leftEffectiveCollapsed, true);
  assert.equal(xlAutoRail.leftEffectiveWidth, 62);
  assert.equal(xlAutoRail.rightEffectiveWidth, 360);
  assert.ok(xlAutoRail.canvasWidth >= CANVAS_MIN_WIDTH);

  // 极窄窗下 rightMaxWidth 按大字体窄条宽 62px 精确扣除
  const xlTiny = computeResponsiveLayout({
    viewportWidth: 700,
    leftCollapsedPref: false,
    leftWidthPref: LEFT_DEFAULT_WIDTH,
    fontScale: 1.3,
    rightOpen: true,
    rightPreferredWidth: 420,
  });
  assert.equal(xlTiny.leftEffectiveWidth, 62);
  assert.equal(xlTiny.rightMaxWidth, 700 - 62 - 4 - CANVAS_MIN_WIDTH);
  assert.equal(xlTiny.rightEffectiveWidth, xlTiny.rightMaxWidth);
  assert.equal(xlTiny.canvasWidth, CANVAS_MIN_WIDTH);

  // 4) WorkspaceLeftNav 对齐 Astryx shell-side-nav：流体 calc CSS 变量、SideNavItem「新建」+ Divider
  const { WorkspaceLeftNav } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const expandedHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '演示项目',
    collapsed: false,
    fontScale: 1.3,
    baseWidth: 240,
    onCreateScene: () => {},
    onWidthChange: () => {},
  }, React.createElement('div', null, '场景')));
  assert.match(expandedHtml, /--workspace-left-width:calc\(240px \* var\(--ui-font-scale, 1\)\)/);
  assert.match(expandedHtml, /data-testid="left-nav-new-btn"/);
  assert.match(expandedHtml, /class="ui-divider astryx-divider workspace-left-quick-divider"/);
  assert.match(expandedHtml, /role="separator"/);

  const railHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '演示项目',
    collapsed: true,
    fontScale: 1.3,
    baseWidth: 240,
    onCreateScene: () => {},
  }, React.createElement('div', null, '场景')));
  assert.match(railHtml, /--workspace-left-width:calc\(48px \* var\(--ui-font-scale, 1\)\)/);
  assert.match(railHtml, /data-testid="left-nav-new-btn"/);
});

test('[持久化] 右侧分屏按项目 scope 跨刷新保活：恢复 tabs/activeTabId/collapsed，过滤 inspector 与未注册 kind，重置 fullscreen（#254）', () => {
  const storage = createMemoryStorage();
  const fullRegistry = createRightPaneRegistry([
    { kind: 'inspector', label: '属性', singleton: true, render: () => null },
    { kind: 'requirement-board', label: '需求看板', singleton: true, render: () => null },
    { kind: 'notes', label: '网页资料', singleton: false, render: () => null },
    { kind: 'changes', label: '修改单', singleton: true, render: () => null },
  ]);
  const publicRegistry = createRightPaneRegistry([
    { kind: 'requirement-board', label: '需求看板', singleton: true, render: () => null },
  ]);

  let state = createInitialRightPaneState();
  state = openRightTab(state, fullRegistry, 'requirement-board', { title: '需求看板' });
  state = openRightTab(state, fullRegistry, 'notes', { seq: 3, title: 'PRD 文档', initialUrl: 'https://example.com/prd' });
  state = openRightTab(state, fullRegistry, 'inspector', { title: '属性' });
  state = toggleRightPaneFullscreen(state);
  state = setRightPaneCollapsed(state, true);
  writeRightPaneState(storage, 'proj-a', state);

  // 完整恢复：保留 requirement-board 和 notes（含 initialUrl），排除 inspector，fullscreen 强制 false
  const restoredA = readRightPaneState(storage, 'proj-a', fullRegistry);
  assert.equal(restoredA.tabs.length, 2);
  assert.deepEqual(restoredA.tabs.map(t => ({ id: t.id, kind: t.kind, title: t.title, initialUrl: t.initialUrl })), [
    { id: 'requirement-board', kind: 'requirement-board', title: '需求看板', initialUrl: undefined },
    { id: 'notes-3', kind: 'notes', title: 'PRD 文档', initialUrl: 'https://example.com/prd' },
  ]);
  assert.equal(restoredA.activeTabId, 'requirement-board', '原 activeTab 为 inspector 被剔除后回退首个合法 Tab');
  assert.equal(restoredA.collapsed, true);
  assert.equal(restoredA.fullscreen, false);
  assert.equal(extractMaxRightTabSeq(restoredA.tabs), 3);

  // 公网模式注册表不含 notes 时自动过滤
  const restoredPublic = readRightPaneState(storage, 'proj-a', publicRegistry);
  assert.deepEqual(restoredPublic.tabs.map(t => t.kind), ['requirement-board']);
  assert.equal(restoredPublic.activeTabId, 'requirement-board');

  // 不同 scope 互相隔离
  assert.deepEqual(readRightPaneState(storage, 'proj-b', fullRegistry), createInitialRightPaneState());

  // 清空时移除对应 key
  writeRightPaneState(storage, 'proj-a', createInitialRightPaneState());
  assert.equal(storage.getItem(getRightPaneStorageKey('proj-a')), null);

  // 存储损坏时安全回退空态
  storage.setItem(getRightPaneStorageKey('proj-corrupt'), '{bad json');
  assert.deepEqual(readRightPaneState(storage, 'proj-corrupt', fullRegistry), createInitialRightPaneState());
});

test('[回归] 右侧分屏统一固定宽度：切 Tab 恒为 440px 不跳宽，拖拽 520px 全局共享且持久化，窄窗保底画布 360px', () => {
  const storage = createMemoryStorage();
  const registry = createRightPaneRegistry([
    { kind: 'inspector', label: '属性', singleton: true, defaultWidth: 300, minWidth: 260, maxWidth: 460, render: () => null },
    { kind: 'changes', label: '变更清单', singleton: true, defaultWidth: 360, minWidth: 300, maxWidth: 560, render: () => null },
    { kind: 'requirement-board', label: '需求看板', singleton: true, defaultWidth: 680, minWidth: 360, maxWidth: 960, render: () => null },
    { kind: 'notes', label: '参考资料', singleton: false, defaultWidth: 560, minWidth: 360, maxWidth: 960, render: () => null },
  ]);

  let state = createInitialRightPaneState();
  state = openRightTab(state, registry, 'inspector');
  state = openRightTab(state, registry, 'changes');
  state = openRightTab(state, registry, 'requirement-board');
  state = openRightTab(state, registry, 'notes', { seq: 1 });

  // 1) 未持久化时，切换任意 Tab 默认宽度恒为 440px
  for (const tab of state.tabs) {
    state = activateRightTab(state, tab.id);
    const active = state.tabs.find(item => item.id === state.activeTabId);
    const resolved = resolveRightTabWidth(active, registry, readWorkspaceLayoutPrefs(storage).rightWidth);
    assert.equal(resolved, 440, `${tab.kind} 默认宽度应恒为 440px`);
    const layout = computeResponsiveLayout({
      viewportWidth: 1440,
      leftCollapsedPref: false,
      leftWidthPref: LEFT_DEFAULT_WIDTH,
      rightOpen: true,
      rightDefaultWidth: RIGHT_DEFAULT_WIDTH,
      rightMinWidth: RIGHT_MIN_WIDTH,
      rightMaxWidth: RIGHT_MAX_WIDTH,
      rightPreferredWidth: resolved,
    });
    assert.equal(layout.rightEffectiveWidth, 440, `${tab.kind} 渲染宽度应恒为 440px`);
  }

  // 2) 拖拽右栏到 520px 后持久化，切换到任意其他 Tab 仍保持 520px
  writeRightWidthPref(storage, 520);
  const persistedWidth = readWorkspaceLayoutPrefs(storage).rightWidth;
  assert.equal(persistedWidth, 520);
  for (const tab of state.tabs) {
    state = activateRightTab(state, tab.id);
    const active = state.tabs.find(item => item.id === state.activeTabId);
    const resolved = resolveRightTabWidth(active, registry, persistedWidth);
    assert.equal(resolved, 520, `切到 ${tab.kind} 后应保持 520px`);
    const layout = computeResponsiveLayout({
      viewportWidth: 1440,
      leftCollapsedPref: false,
      leftWidthPref: LEFT_DEFAULT_WIDTH,
      rightOpen: true,
      rightDefaultWidth: RIGHT_DEFAULT_WIDTH,
      rightMinWidth: RIGHT_MIN_WIDTH,
      rightMaxWidth: RIGHT_MAX_WIDTH,
      rightPreferredWidth: resolved,
    });
    assert.equal(layout.rightEffectiveWidth, 520, `切到 ${tab.kind} 后渲染宽度应保持 520px`);
  }

  // 3) 窄视口下仍挤压右栏，保底 CANVAS_MIN_WIDTH = 360
  const narrow = computeResponsiveLayout({
    viewportWidth: 800,
    leftCollapsedPref: false,
    leftWidthPref: LEFT_DEFAULT_WIDTH,
    rightOpen: true,
    rightDefaultWidth: RIGHT_DEFAULT_WIDTH,
    rightMinWidth: RIGHT_MIN_WIDTH,
    rightMaxWidth: RIGHT_MAX_WIDTH,
    rightPreferredWidth: persistedWidth,
  });
  assert.equal(narrow.leftEffectiveWidth, LEFT_RAIL_WIDTH);
  assert.equal(narrow.canvasWidth, CANVAS_MIN_WIDTH);
  assert.equal(narrow.rightEffectiveWidth, 800 - LEFT_RAIL_WIDTH - 4 - CANVAS_MIN_WIDTH);
});

test('[回归] 窄轨场景菜单浮层接入 Presence 方向动效与毛玻璃首帧规则（#344）', async () => {
  const { WorkspaceLeftNav } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { findElements, mountHook } = await import('../helpers/react-hook-harness.mjs');
  const { distCssDeclarations, distCssHasRule } = await import('../helpers/dist-css-contract.mjs');

  // 1) 触发按钮保留 Layers 图标，浮层外层挂载 Presence(motion="menu-end")
  const railHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '演示项目',
    collapsed: true,
    onCreateScene: () => {},
  }, React.createElement('div', { 'data-testid': 'scene-list' }, '场景列表')));
  assert.match(railHtml, /data-testid="rail-scenes-trigger"/);
  assert.match(railHtml, /lucide-layers/);

  const navHook = mountHook(WorkspaceLeftNav, [{
    title: '演示项目',
    collapsed: true,
    onCreateScene: () => {},
    children: React.createElement('div', { 'data-testid': 'scene-list' }, '场景列表'),
  }]);
  const railEl = findElements(navHook.result, el => typeof el?.type === 'function' && el.type.name === 'CollapsedSceneRail')[0];
  assert.ok(railEl, '折叠态应渲染 CollapsedSceneRail');
  const hook = mountHook(railEl.type, [railEl.props]);
  const trigger = findElements(hook.result, el => el?.props?.['data-testid'] === 'rail-scenes-trigger')[0];
  assert.ok(trigger, '应存在窄轨场景触发器');
  const presenceClosed = findElements(hook.result, el => el?.props?.['data-testid'] === 'rail-scenes-flyout')[0];
  assert.ok(presenceClosed, 'OverlayPortal 内应常驻 Presence 以支持退场动画');
  assert.equal(presenceClosed.props.show, false);
  assert.equal(presenceClosed.props.motion, 'menu-end');
  hook.unmount();
  navHook.unmount();

  // 2) 编译产物 CSS 定义外层透明直出与内层左→右方向入退场规则
  assert.ok(distCssHasRule(/:is\(\.change-sheet-popover-layer,\.agent-picker-popover-layer,\.workspace-rail-scenes-flyout\)\[data-motion-presence\]/));
  assert.ok(distCssHasRule(/:is\(\.change-sheet-popover-layer,\.agent-picker-popover-layer,\.workspace-rail-scenes-flyout\)\[data-motion-exit\]>:is\([^)]*\.workspace-rail-scenes-surface\)/));
  const surfaceDecls = distCssDeclarations('.workspace-rail-scenes-flyout > .workspace-rail-scenes-surface');
  assert.equal(surfaceDecls.get('--motion-from'), 'translateX(-6px) scale(.96)');
  assert.equal(surfaceDecls.get('transform-origin'), 'left top');
  assert.equal(surfaceDecls.get('opacity'), '1');
});


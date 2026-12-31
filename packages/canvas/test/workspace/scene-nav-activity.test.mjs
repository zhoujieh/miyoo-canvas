import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function withMockedWindow({ reducedMotion = false } = {}, run) {
  const savedWindow = globalThis.window;
  const savedMatchMedia = globalThis.matchMedia;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancelRaf = globalThis.cancelAnimationFrame;
  const mockMatchMedia = query => ({
    matches: reducedMotion && query.includes('prefers-reduced-motion: reduce'),
    addEventListener() {},
    removeEventListener() {},
  });
  globalThis.matchMedia = mockMatchMedia;
  globalThis.window = {
    document: { documentElement: { dataset: {} } },
    matchMedia: mockMatchMedia,
  };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  try {
    return run();
  } finally {
    globalThis.window = savedWindow;
    globalThis.matchMedia = savedMatchMedia;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.cancelAnimationFrame = savedCancelRaf;
  }
}

async function loadMockedSceneModule(entry) {
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [{
      name: 'scene-nav-activity-mocks',
      setup(plugin) {
        plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
          contents: `
            const g = () => globalThis.__sceneActivityReact;
            export const createElement = (type, props, ...children) => ({ type, props: props ? { ...props, children: children.length > 1 ? children : children[0] } : { children } });
            export const Fragment = Symbol('Fragment');
            export const useState = (...a) => g().useState(...a);
            export const useRef = (...a) => g().useRef(...a);
            export const useEffect = (...a) => g().useEffect(...a);
            export const useLayoutEffect = (...a) => g().useEffect(...a);
            export const useMemo = (...a) => g().useMemo(...a);
            export const useCallback = (...a) => g().useCallback(...a);
            export const useId = (...a) => g().useId(...a);
            export default { createElement, Fragment, useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback, useId };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'mock-jsx', namespace: 'mock-jsx' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-jsx' }, () => ({
          contents: `
            export const Fragment = Symbol('Fragment');
            export const jsx = (type, props, key) => ({ type, key, props: props ?? {} });
            export const jsxs = jsx;
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'mock-rd', namespace: 'mock-rd' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-rd' }, () => ({
          contents: 'export const createPortal = node => node;',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^@dnd-kit\/(core|sortable)$/ }, args => ({ path: args.path, namespace: 'mock-dnd' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-dnd' }, () => ({
          contents: `
            export const DndContext = ({ children }) => children;
            export const DragOverlay = props => ({ type: 'DragOverlay', props });
            export const MeasuringStrategy = { Always: 0 };
            export const MouseSensor = {};
            export const TouchSensor = {};
            export const pointerWithin = () => [];
            export const rectIntersection = () => [];
            export const useDroppable = () => ({ isOver: false, setNodeRef: () => {} });
            export const useSensor = () => ({});
            export const useSensors = () => [];
            export const SortableContext = ({ children }) => children;
            export const verticalListSortingStrategy = {};
            export const useSortable = () => ({ isDragging: false, setNodeRef: () => {}, listeners: {} });
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^\.\.\/ui(\/.*)?$/ }, args => ({ path: args.path, namespace: 'mock-ui' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-ui' }, () => ({
          contents: `
            export const Glyph = props => ({ type: 'Glyph', props });
            export const animateMotionValue = () => ({ stop: () => {} });
            export const useMotionValue = init => ({ get: () => init, set: () => {}, jump: () => {} });
            export const collectVisibleNavSceneIds = () => [];
            export const handleSceneNavKeyDown = () => false;
            export const shouldJumpHighlightPill = () => true;
            export const useSlidingHighlightPill = () => ({ x: 0, y: 0, width: 0, height: 0, opacity: 0 });
            export const SlidingHighlightPill = props => ({ type: 'SlidingHighlightPill', props });
            export const useListSlidingHighlight = () => ({ containerRef: { current: null }, containerProps: {}, pillProps: {}, highlightElement: () => {}, hide: () => {} });
            export const SceneWorkingArcSvg = props => ({ type: 'SceneWorkingArcSvg', props });
            export const preloadLucideIcons = () => Promise.resolve({ loaded: false, icons: null, names: [] });
            export const useLucideIcons = () => ({ loaded: false, icons: null, names: [] });
            export const Button = props => ({ type: 'Button', props });
            export const SideNavSection = ({ children }) => children;
            export const HStack = props => ({ type: 'HStack', props });
            export const VStack = props => ({ type: 'VStack', props });
            export const Popover = props => ({ type: 'Popover', props });
            export const Text = props => ({ type: 'Text', props });
            export const TextInput = props => ({ type: 'TextInput', props });
            export const SearchInput = props => ({ type: 'SearchInput', props });
            export const ContextMenu = props => ({ type: 'ContextMenu', props });
            export const Tooltip = props => ({ type: 'Tooltip', props });
            export const OverlayPortal = ({ children }) => children;
            export const canvasTheme = {};
            export const BranchedTreeSvg = () => null;
            export const MiyooStatusRing = props => ({ type: 'MiyooStatusRing', props });
            export const LayoutGroup = ({ children }) => children;
            export const motion = { div: 'div', section: 'section', svg: 'svg' };
            export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
            export const usePanelState = (_k, init) => [init, () => {}];
          `,
          loader: 'js',
        }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  const children = node.props?.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const hit = findNode(child, predicate);
      if (hit) return hit;
    }
  } else if (children) {
    return findNode(children, predicate);
  }
  return null;
}

function withHookHarness(fn) {
  const prev = globalThis.__sceneActivityReact;
  const states = [];
  const refs = [];
  let stateIdx = 0;
  let refIdx = 0;
  let idIdx = 0;
  globalThis.__sceneActivityReact = {
    useState: init => {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
    },
    useRef: init => {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useEffect: () => {},
    useMemo: compute => compute(),
    useCallback: cb => cb,
    useId: () => `id-${idIdx++}`,
  };
  const reset = () => { stateIdx = 0; refIdx = 0; idIdx = 0; };
  try {
    return fn({ reset });
  } finally {
    globalThis.__sceneActivityReact = prev;
  }
}

const workingShare = {
  active: true,
  sceneId: 'share',
  primaryColor: '#435AA8',
  agentCount: 1,
  agents: [{
    agentId: 'a-1',
    name: 'Claude',
    brand: 'claude',
    brandLabel: 'Claude',
    color: '#435AA8',
    action: 'generating',
    actionLabel: '构建中',
    label: '构建中',
    boardIds: ['b-1'],
    boardTitles: ['分享引导页'],
  }],
  tooltipText: 'Claude · 构建中（分享引导页）',
  hasBuildingBoard: false,
  latestUpdatedAt: 100,
};

test('[业务] SceneWorkingRing：14×14 纯 SVG 纤细渐隐弧 Spinner，减敏模式降级为居中 6px 静态光点（#130S）', async () => {
  const { SceneWorkingRing } = await loadBundledModule('src/agents/scene-working-ring.jsx', { jsx: 'automatic' });

  const normalHtml = withMockedWindow({ reducedMotion: false }, () =>
    renderToStaticMarkup(React.createElement(SceneWorkingRing, { color: '#435AA8' })));
  assert.match(normalHtml, /data-scene-working-ring="true"/);
  assert.doesNotMatch(normalHtml, /data-miyoo-status-ring="true"/);
  assert.match(normalHtml, /--scene-ring-size:14px/);
  assert.match(normalHtml, /--scene-ring-color:#435AA8/);
  assert.match(normalHtml, /class="scene-working-ring-svg"/);
  assert.match(normalHtml, /viewBox="0 0 14 14"/);
  assert.match(normalHtml, /<circle[^>]*r="5\.5"[^>]*stroke="var\(--edge-weak\)"[^>]*stroke-width="1\.5"/);
  assert.match(normalHtml, /<linearGradient/);
  assert.match(normalHtml, /<path[^>]*class="scene-working-ring-arc"[^>]*stroke-width="1\.5"[^>]*stroke-linecap="round"/);
  assert.doesNotMatch(normalHtml, /data-reduced-motion="true"/);

  const reducedHtml = withMockedWindow({ reducedMotion: true }, () =>
    renderToStaticMarkup(React.createElement(SceneWorkingRing, { color: '#147E72' })));
  assert.match(reducedHtml, /data-scene-working-ring="true"/);
  assert.match(reducedHtml, /data-reduced-motion="true"/);
  assert.match(reducedHtml, /class="scene-working-ring-dot"/);
  assert.doesNotMatch(reducedHtml, /class="scene-working-ring-svg"/);
});

test('[业务] SceneIconPicker：工作态原位保留场景图标不替换且保持浮层挂载不闪退（#130S）', async () => {
  const { SceneIconPicker } = await loadMockedSceneModule('src/workspace/scene-icon-picker.jsx');

  withMockedWindow({}, () => withHookHarness(({ reset }) => {
    let working = true;
    const render = () => {
      reset();
      return SceneIconPicker({
        sceneId: 'share',
        sceneTitle: '分享相册引导',
        currentIcon: 'Share',
        working,
        workingColor: '#435AA8',
        workingTitle: 'Claude · 构建中（分享引导页）',
        onSelect: () => {},
      });
    };

    // 默认工作态：原位保留左侧图标 Glyph，不替换为圆环
    let tree = render();
    let trigger = findNode(tree, n => n.type === 'button' && n.props?.['data-testid'] === 'scene-icon-trigger-share');
    assert.ok(trigger);
    assert.equal(trigger.props['data-working'], 'true');
    assert.equal(trigger.props.title, undefined);
    assert.equal(trigger.props.children.props.name, 'Share');

    // 打开图标选择器期间工作态翻转：浮层保持打开不闪退
    tree.props.onOpenChange(true);
    tree = render();
    assert.equal(tree.props.isOpen, true);
    working = false;
    tree = render();
    assert.equal(tree.props.isOpen, true);
    trigger = findNode(tree, n => n.type === 'button');
    assert.equal(trigger.props['data-working'], undefined);
    assert.equal(trigger.props.children.props.name, 'Share');
  }));
});

test('[业务] SceneNav：二级场景无左侧图标直齐分组名、平铺顶层与分组头支持左侧图标，右侧承载 14px 渐隐弧与折叠箭头（#130S / #244）', async () => {
  const { SceneDragOverlayRow, SceneEntry, SceneBranchSection } = await loadMockedSceneModule(
    'src/workspace/scene-nav.jsx',
  );

  // 1) 拖拽浮层：分组二级场景无左侧图标，无分组平铺（showIcon=true）保留左侧图标，右侧 .bm-item-status 承载 14px 渐隐弧
  const nestedOverlayTree = withMockedWindow({}, () => SceneDragOverlayRow({
    scene: { id: 'share', title: '分享相册引导', group: 'flow' },
    selected: false,
    width: 220,
    workingActivity: workingShare,
  }));
  assert.equal(nestedOverlayTree.props['data-scene-working'], 'true');
  assert.equal(findNode(nestedOverlayTree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot'), null, '二级场景拖拽浮层不应渲染左侧图标');
  const nestedOverlayStatus = findNode(nestedOverlayTree, n => n.type === 'span' && n.props?.className === 'bm-item-status');
  assert.equal(nestedOverlayStatus?.props?.children?.props?.size, 14);
  assert.equal(nestedOverlayStatus?.props?.children?.props?.color, '#435AA8');

  const flatOverlayTree = withMockedWindow({}, () => SceneDragOverlayRow({
    scene: { id: 'share', title: '分享相册引导', group: 'flow' },
    selected: false,
    width: 220,
    showIcon: true,
    workingActivity: workingShare,
  }));
  const overlaySlot = findNode(flatOverlayTree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot');
  assert.ok(overlaySlot?.props?.children?.props?.name, '无分组平铺拖拽浮层左侧应保留原场景图标');

  // 2) SceneEntry：二级场景（默认 showIcon=false）不渲染左侧图标与 SceneIconPicker；无分组平铺（showIcon=true）保留左侧图标与换图标入口
  withMockedWindow({}, () => withHookHarness(({ reset }) => {
    reset();
    const nestedTree = SceneEntry({
      scene: { id: 'share', title: '分享相册引导', group: 'flow' },
      selected: false,
      editing: false,
      canSort: false,
      workingActivity: workingShare,
      onSwitch: () => {},
      onUpdateGroupIcon: () => {},
    });
    assert.equal(nestedTree.props['data-scene-working'], 'true');
    assert.equal(findNode(nestedTree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot'), null, '二级场景不应渲染左侧图标槽');
    assert.equal(findNode(nestedTree, n => typeof n.type === 'function' && n.type.name === 'SceneIconPicker'), null, '二级场景不应渲染 SceneIconPicker');
    const nestedStatus = findNode(nestedTree, n => n.type === 'span' && n.props?.className === 'bm-item-status');
    assert.equal(nestedStatus?.props?.children?.props?.size, 14);
    assert.equal(nestedStatus?.props?.children?.props?.color, '#435AA8');
    const tooltip = findNode(nestedTree, n => n.type === 'Tooltip' || (typeof n.type === 'function' && n.type.name === 'Tooltip'));
    assert.equal(tooltip, null, '工作态未截断场景行不应弹出 Agent 活动提示气泡');
    assert.equal(findNode(nestedTree, n => n.props?.className === 'scene-activity-tooltip'), null, '不应渲染 .scene-activity-tooltip');

    reset();
    const flatTree = SceneEntry({
      scene: { id: 'share', title: '分享相册引导', group: 'flow' },
      selected: false,
      editing: false,
      showIcon: true,
      canSort: false,
      workingActivity: workingShare,
      onSwitch: () => {},
      onUpdateGroupIcon: () => {},
    });
    const picker = findNode(flatTree, n => typeof n.type === 'function' && n.type.name === 'SceneIconPicker');
    assert.equal(picker?.props?.working, true);
    assert.equal(picker?.props?.workingTitle, 'Claude · 构建中（分享引导页）');

    reset();
    const editFlatTree = SceneEntry({
      scene: { id: 'share', title: '分享相册引导', group: 'flow' },
      selected: true,
      editing: true,
      showIcon: true,
      canSort: false,
      workingActivity: workingShare,
      onSwitch: () => {},
      onRenameGroup: () => {},
    });
    const slot = findNode(editFlatTree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot');
    assert.ok(slot?.props?.children?.props?.name, '无分组平铺编辑态左侧图标槽保留原场景图标');
    const editStatus = findNode(editFlatTree, n => n.type === 'span' && n.props?.className === 'bm-item-status');
    assert.equal(editStatus?.props?.children?.props?.size, 14);
    assert.equal(editStatus?.props?.children?.props?.color, '#435AA8');
  }));

  // 3) 一级分组头：左侧 16px 图标支持换图标，最右侧为折叠箭头，折叠态有工作场景时箭头左侧紧邻 6px 呼吸微光点
  withMockedWindow({}, () => withHookHarness(({ reset }) => {
    const categoryActivity = {
      active: true,
      categoryId: 'cat-main',
      primaryColor: '#435AA8',
      tooltipText: '分享相册引导（Claude · 构建中（分享引导页））',
    };
    const render = () => {
      reset();
      return SceneBranchSection({
        groupId: 'cat-main',
        index: 0,
        total: 1,
        title: '核心流程',
        items: [{ id: 'share', title: '分享相册引导', group: 'flow' }],
        current: { id: 'other' },
        expanded: false,
        onToggle: () => {},
        onSwitch: () => {},
        sceneActivityById: { share: workingShare },
        categoryActivity,
        canEditCategoryIcon: true,
        onUpdateCategoryIcon: () => {},
      });
    };

    const section = render();
    assert.equal(section.props['data-has-working'], 'true');
    const headRow = findNode(section, n => n.type === 'div' && n.props?.className === 'bm-section-head');
    assert.ok(headRow, '一级分组头外层应为 .bm-section-head 容器以避免按钮嵌套');
    const iconSlot = findNode(headRow, n => n.type === 'span' && n.props?.className === 'bm-section-icon-slot');
    assert.ok(iconSlot, '一级分组头左侧应渲染 .bm-section-icon-slot');
    const catPicker = findNode(iconSlot, n => typeof n.type === 'function' && n.type.name === 'SceneIconPicker');
    assert.equal(catPicker?.props?.currentIcon, 'Folder', '未自定义时一级分组默认展示 Folder 图标');
    const toggleBtn = findNode(headRow, n => n.type === 'button' && n.props?.className === 'bm-section-toggle');
    assert.ok(toggleBtn, '一级分组头应包含 .bm-section-toggle 折叠按钮');
    assert.match(toggleBtn.props.title, /分享相册引导/);
    const children = Array.isArray(toggleBtn.props.children) ? toggleBtn.props.children.filter(Boolean) : [];
    const titleIdx = children.findIndex(n => n?.type === 'span' && n.props?.className === 'bm-section-title');
    const dotIdx = children.findIndex(n => n?.type === 'span' && n.props?.className === 'bm-section-working-dot');
    const chevronIdx = children.findIndex(n => n?.type === 'span' && n.props?.className === 'bm-chevron');
    assert.ok(titleIdx === 0, '分组标题应位于最左');
    assert.ok(dotIdx > titleIdx, '折叠工作态分组头应渲染 .bm-section-working-dot');
    assert.ok(chevronIdx === children.length - 1, '折叠箭头应位于分组头最右侧');
    assert.equal(children[chevronIdx].props.children?.props?.name, 'ChevronRight');
  }));
});

test('[鉴权] EmptySceneAgentBanner：空场景展示多 Agent 胶囊，写入占位板或公网模式下彻底屏蔽（#220）', async () => {
  const { EmptySceneAgentBanner } = await loadBundledModule(
    'src/agents/empty-scene-agent-banner.jsx',
    { jsx: 'automatic' },
  );
  const agents = [
    { agentId: 'a-1', name: 'Claude', brand: 'claude', color: '#435AA8', actionLabel: '思考中', label: '思考中' },
    { agentId: 'a-2', name: 'Codex', brand: 'codex', color: '#147E72', actionLabel: '构建中', label: '构建中' },
  ];

  // 0 画板空场景渲染多 Agent 准备胶囊
  const shownHtml = withMockedWindow({}, () =>
    renderToStaticMarkup(React.createElement(EmptySceneAgentBanner, {
      scene: { id: 'big-screen', boards: [] },
      agents,
      canCollaborateAgent: true,
    })));
  assert.match(shownHtml, /data-testid="empty-scene-agent-banner"/);
  assert.match(shownHtml, /data-agent-count="2"/);
  assert.match(shownHtml, /Claude/);
  assert.match(shownHtml, /Codex/);

  // 占位板到达（boards.length > 0）后胶囊自动退场
  const hiddenWithBoard = withMockedWindow({}, () =>
    renderToStaticMarkup(React.createElement(EmptySceneAgentBanner, {
      scene: { id: 'big-screen', boards: [{ id: 'b-1' }] },
      agents,
      canCollaborateAgent: true,
    })));
  assert.doesNotMatch(hiddenWithBoard, /data-testid="empty-scene-agent-banner"/);

  // 公网评审模式彻底不渲染
  const publicHtml = withMockedWindow({}, () =>
    renderToStaticMarkup(React.createElement(EmptySceneAgentBanner, {
      scene: { id: 'big-screen', boards: [] },
      agents,
      canCollaborateAgent: false,
    })));
  assert.equal(publicHtml, '');
});

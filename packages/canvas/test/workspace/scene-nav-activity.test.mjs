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
            export const preloadLucideIcons = () => Promise.resolve({ loaded: false, icons: null, names: [] });
            export const useLucideIcons = () => ({ loaded: false, icons: null, names: [] });
            export const Button = props => ({ type: 'Button', props });
            export const HStack = props => ({ type: 'HStack', props });
            export const VStack = props => ({ type: 'VStack', props });
            export const Popover = props => ({ type: 'Popover', props });
            export const Text = props => ({ type: 'Text', props });
            export const TextInput = props => ({ type: 'TextInput', props });
            export const ContextMenu = props => ({ type: 'ContextMenu', props });
            export const Tooltip = props => ({ type: 'Tooltip', props });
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

test('[业务] SceneWorkingRing：复用统一 MiyooStatusRing（mini + working），减敏模式下关闭旋转（#220 / #130O）', async () => {
  const { SceneWorkingRing } = await loadBundledModule('src/agents/scene-working-ring.jsx', { jsx: 'automatic' });

  const normalHtml = withMockedWindow({ reducedMotion: false }, () =>
    renderToStaticMarkup(React.createElement(SceneWorkingRing, { size: 16, color: '#435AA8' })));
  assert.match(normalHtml, /data-scene-working-ring="true"/);
  assert.match(normalHtml, /data-miyoo-status-ring="true"/);
  assert.match(normalHtml, /data-variant="mini"/);
  assert.match(normalHtml, /data-status="working"/);
  assert.match(normalHtml, /--miyoo-ring-size:16px/);
  assert.match(normalHtml, /--scene-ring-color:#435AA8/);
  assert.doesNotMatch(normalHtml, /data-reduced-motion="true"/);

  const reducedHtml = withMockedWindow({ reducedMotion: true }, () =>
    renderToStaticMarkup(React.createElement(SceneWorkingRing, { size: 16, color: '#147E72' })));
  assert.match(reducedHtml, /data-scene-working-ring="true"/);
  assert.match(reducedHtml, /data-miyoo-status-ring="true"/);
  assert.match(reducedHtml, /data-variant="mini"/);
  assert.match(reducedHtml, /data-status="working"/);
  assert.match(reducedHtml, /data-reduced-motion="true"/);
});

test('[业务] SceneIconPicker：工作态默认显示圆环，悬停/聚焦/展开时切回原图标且保持挂载（#220）', async () => {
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

    // 默认工作态：触发器仍在，子节点为小圆环
    let tree = render();
    let trigger = findNode(tree, n => n.type === 'button' && n.props?.['data-testid'] === 'scene-icon-trigger-share');
    assert.ok(trigger);
    assert.equal(trigger.props['data-working'], 'true');
    assert.equal(trigger.props['data-showing-ring'], 'true');
    assert.equal(trigger.props.title, 'Claude · 构建中（分享引导页）');

    // 悬停热区：切回原图标
    trigger.props.onPointerEnter();
    tree = render();
    trigger = findNode(tree, n => n.type === 'button');
    assert.equal(trigger.props['data-showing-ring'], undefined);
    assert.equal(trigger.props.children.props.name, 'Share');

    // 移开指针：恢复圆环
    trigger.props.onPointerLeave();
    tree = render();
    trigger = findNode(tree, n => n.type === 'button');
    assert.equal(trigger.props['data-showing-ring'], 'true');

    // 键盘聚焦：切回原图标
    trigger.props.onFocus();
    tree = render();
    trigger = findNode(tree, n => n.type === 'button');
    assert.equal(trigger.props['data-showing-ring'], undefined);
    trigger.props.onBlur();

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

test('[业务] SceneNav：拖拽浮层与重命名态同步渲染圆环，折叠分类头替换箭头并在悬停时切回（#220）', async () => {
  const { SceneDragOverlayRow, SceneEntry, SceneBranchSection } = await loadMockedSceneModule(
    'src/workspace/scene-nav.jsx',
  );

  // 1) 拖拽浮层同步圆环
  const overlayTree = withMockedWindow({}, () => SceneDragOverlayRow({
    scene: { id: 'share', title: '分享相册引导', group: 'flow' },
    selected: false,
    width: 220,
    workingActivity: workingShare,
  }));
  assert.equal(overlayTree.props['data-scene-working'], 'true');
  const overlaySlot = findNode(overlayTree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot');
  assert.equal(overlaySlot?.props?.children?.props?.size, 16);
  assert.equal(overlaySlot?.props?.children?.props?.color, '#435AA8');

  // 2) 非编辑态 SceneEntry 挂载 SceneIconPicker 并带出工作态 Tooltip；双击行内重命名态保留同尺寸圆环槽位，零抖动
  withMockedWindow({}, () => withHookHarness(({ reset }) => {
    reset();
    const activeTree = SceneEntry({
      scene: { id: 'share', title: '分享相册引导', group: 'flow' },
      selected: false,
      editing: false,
      canSort: false,
      workingActivity: workingShare,
      onSwitch: () => {},
      onUpdateGroupIcon: () => {},
    });
    assert.equal(activeTree.props['data-scene-working'], 'true');
    const picker = findNode(activeTree, n => typeof n.type === 'function' && n.type.name === 'SceneIconPicker');
    assert.equal(picker?.props?.working, true);
    assert.equal(picker?.props?.workingColor, '#435AA8');
    assert.equal(picker?.props?.workingTitle, 'Claude · 构建中（分享引导页）');
    const tooltip = findNode(activeTree, n => n.type === 'Tooltip' || (typeof n.type === 'function' && n.type.name === 'Tooltip'));
    assert.ok(tooltip, '工作态场景行应展示悬停详情 Tooltip');
    const tooltipText = JSON.stringify(tooltip.props?.content ?? '');
    assert.match(tooltipText, /Claude/);
    assert.match(tooltipText, /分享引导页/);

    reset();
    const editTree = SceneEntry({
      scene: { id: 'share', title: '分享相册引导', group: 'flow' },
      selected: true,
      editing: true,
      canSort: false,
      workingActivity: workingShare,
      onSwitch: () => {},
      onRenameGroup: () => {},
    });
    const slot = findNode(editTree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot');
    assert.ok(slot);
    assert.equal(slot.props.children?.props?.size, 16);
    assert.equal(slot.props.children?.props?.color, '#435AA8');
  }));

  // 3) 折叠分类头：收起且内部有工作场景时提亮标题并替换 .bm-chevron 为小圆环，悬停切回箭头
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
        rowHeight: 36,
        sceneActivityById: { share: workingShare },
        categoryActivity,
      });
    };

    let section = render();
    assert.equal(section.props['data-has-working'], 'true');
    let headBtn = findNode(section, n => n.type === 'button' && n.props?.className === 'bm-section-head');
    assert.ok(headBtn);
    assert.match(headBtn.props.title, /分享相册引导/);
    let chevron = findNode(headBtn, n => n.type === 'span' && n.props?.className === 'bm-chevron');
    assert.equal(chevron.props.children?.props?.size, 16);
    assert.equal(chevron.props.children?.props?.color, '#435AA8');

    // 悬停分类头切回 ChevronDown
    headBtn.props.onPointerEnter();
    section = render();
    headBtn = findNode(section, n => n.type === 'button' && n.props?.className === 'bm-section-head');
    chevron = findNode(headBtn, n => n.type === 'span' && n.props?.className === 'bm-chevron');
    assert.equal(chevron.props.children?.props?.name, 'ChevronDown');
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

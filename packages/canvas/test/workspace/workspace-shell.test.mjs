import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { canvasTabId, closeWorkspaceTab, createSlotRegistry, createTabRegistry, slotNames, webpageUrl } from '../../src/workspace/workspace-registry.mjs';
import { createSceneModel, overviewId } from '../../src/workspace/scene-model.mjs';
import { visibleViewport } from '../../src/workspace/viewport-insets.mjs';

test('标签页注册、不可关闭的画布和关闭后的相邻标签', () => {
  const registry = createTabRegistry();
  registry.register({ kind: canvasTabId, label: '画布' });
  registry.register({ kind: 'markdown', label: '需求文档' });
  registry.register({ kind: 'webpage', label: '网页' });
  assert.deepEqual(registry.addable().map(type => type.kind), ['markdown', 'webpage']);
  assert.throws(() => registry.register({ kind: 'markdown', label: '重复' }), /重复/);
  assert.equal(registry.create('unknown', 'x'), null);
  assert.equal(registry.create(canvasTabId, 'x'), null);
  const canvas = { id: canvasTabId };
  const markdown = registry.create('markdown', 'document');
  const webpage = registry.create('webpage', 'website');
  const state = { tabs: [canvas, markdown, webpage], active: webpage.id };
  assert.deepEqual(markdown, { id: 'document', kind: 'markdown', title: '需求文档' });
  assert.equal(closeWorkspaceTab(state, canvasTabId), state);
  assert.deepEqual(closeWorkspaceTab(state, webpage.id), { tabs: [canvas, markdown], active: markdown.id });
  assert.deepEqual(closeWorkspaceTab(state, markdown.id), { tabs: [canvas, webpage], active: webpage.id });
});

test('插槽默认空白，同名扩展只在同一插槽内冲突', () => {
  const empty = createSlotRegistry();
  for (const slot of slotNames) assert.deepEqual(empty.entries(slot), []);
  const extension = { slot: 'status-agents', id: 'agents', render: () => '代理' };
  const registry = createSlotRegistry([extension, { ...extension, slot: 'right-dock' }]);
  assert.deepEqual(registry.entries('status-agents'), [['agents', extension.render]]);
  assert.equal(registry.has('right-dock'), true);
  assert.equal(registry.has('left-entry'), false);
  assert.throws(() => createSlotRegistry([extension, extension]), /重复/);
  assert.throws(() => createSlotRegistry([{ ...extension, slot: 'unknown' }]), /无效/);
});

test('网页入口仅接受显式的 HTTP(S) 地址，并拒绝 URL 中的凭据', () => {
  assert.equal(webpageUrl(' https://example.com '), 'https://example.com/');
  assert.equal(webpageUrl('http://localhost:8080/'), 'http://localhost:8080/');
  for (const input of ['example.com', 'https://', 'https://u:p@example.com/', '//example.com', 'javascript:alert(1)']) {
    assert.equal(webpageUrl(input), null, input);
  }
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

test('场景导航模型移除全部场景与硬编码三分类，纯画布 Section 不污染左侧场景菜单', () => {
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

  const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const sceneNav = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace/scene-nav.jsx'), 'utf8');
  assert.equal(sceneNav.includes('全部场景'), false, '左侧场景菜单必须彻底移除全部场景入口（#160 返修）');
  assert.equal(sceneNav.includes('scene-nav-overview-item'), false);

  const groupProps = readFileSync(path.join(repoRoot, 'packages/canvas/src/board/group-properties.jsx'), 'utf8');
  assert.equal(groupProps.includes('交互状态展示'), false, 'Section 属性面板必须移除 kind 类型下拉框');
  assert.equal(groupProps.includes('kindOptions'), false);
});

test('[业务] workspace.css：自由文本段落与行内代码继承外层字号而不被主题 :where(p) 锁死 14px（#200）', () => {
  const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const css = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace.css'), 'utf8');
  assert.match(css, /\.canvas-free-text-body p\s*\{[^}]*font-size:\s*inherit;[^}]*line-height:\s*inherit;[^}]*color:\s*inherit;/s);
  assert.match(css, /\.canvas-free-text-body small\s*\{[^}]*font-size:\s*0\.85em;[^}]*line-height:\s*inherit;/s);
  assert.match(css, /\.canvas-free-text-body pre\s*\{[^}]*font-size:\s*0\.88em;/s);
  assert.match(css, /\.canvas-free-text-body pre code\s*\{[^}]*font-size:\s*1em;/s);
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

test('左侧场景菜单移除右上角钉住按钮、保留窄屏关闭，右面板选中态对比度不受覆盖且画板标题去底色右对齐', () => {
  const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const workspace = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace.jsx'), 'utf8');
  const header = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace/workspace-header.jsx'), 'utf8');
  const shellCss = readFileSync(path.join(repoRoot, 'packages/canvas/src/ui/shell.css'), 'utf8');
  const workspaceCss = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace.css'), 'utf8');

  assert.ok(header.includes('className="scene-edge-mark" aria-hidden="true"><Glyph name="ChevronRight" size={16} />'));
  assert.equal(header.includes("PinOff"), false, '左侧场景面板应移除 Pin/PinOff 按钮');
  assert.equal(header.includes("'Pin'"), false, '左侧场景面板应移除 Pin 按钮');
  assert.ok(header.includes('pathAnimate'), '左上角场景菜单按钮应接入路径动画过渡');
  assert.ok(workspace.includes("inspectorPinned ? 'PinOff' : 'Pin'"), '右侧检查器仍保留钉住按钮');
  assert.equal(header.includes('PanelLeftClose'), false);
  assert.equal(header.includes('PanelLeftOpen'), false);
  assert.ok(shellCss.includes('.ui-panel-actions :is(.ui-tool-button, .ui-icon-button):not([aria-pressed="true"])'));
  assert.ok(shellCss.includes('.ui-panel-actions :is(.ui-tool-button, .ui-icon-button)[aria-pressed="true"]'));

  const flowAdapter = readFileSync(path.join(repoRoot, 'packages/canvas/src/flow/flow-adapter.jsx'), 'utf8');
  assert.ok(flowAdapter.includes('data-testid="board-title-info"'));
  assert.ok(flowAdapter.indexOf('data-testid="board-title-info"') < flowAdapter.indexOf('data-testid="board-title-back"'), '画板信息按钮应位于返回上一页按钮上方');
  assert.ok(flowAdapter.includes('selectedSet.size < 2'));
  assert.ok(flowAdapter.includes('className="board-title-actions"'));
  assert.ok(flowAdapter.indexOf('className="board-surface-wrap"') < flowAdapter.indexOf('className="board-title-actions"'), '画板操作区应位于 .board-surface-wrap 右上外侧而非标题行内');
  assert.equal(flowAdapter.includes('board-title-back-placeholder'), false);
  assert.equal(flowAdapter.includes('board-subtitle'), false);
  assert.equal(flowAdapter.includes('board-detail'), false);
  assert.match(workspaceCss, /\.board-heading\s*\{[^}]*padding-block-end:\s*var\(--spacing-sm\)/);
  assert.match(workspaceCss, /\.board-heading\s*\{[^}]*background:\s*transparent/);
  assert.match(workspaceCss, /\.board-title-row\s*\{[^}]*justify-content:\s*space-between/);
  assert.match(workspaceCss, /\.board-title-actions\s*\{[^}]*inset:\s*0 auto auto 100%/);
  assert.match(workspaceCss, /\.board-title-actions\s*\{[^}]*flex-direction:\s*column/);
  assert.match(workspaceCss, /\.board-title-actions\s*\{[^}]*zoom:\s*calc\(var\(--board-title-scale,\s*1\)\s*\/\s*var\(--miyoo-camera-zoom,\s*1\)\)/);
  assert.match(workspaceCss, /\.section-title-capsule\s*\{[^}]*block-size:\s*var\(--field-height\)/);
  assert.match(workspaceCss, /\.section-title-capsule\s*\{[^}]*border:\s*0/);
  assert.match(workspaceCss, /\.section-title-capsule\s*\{[^}]*background:\s*transparent/);
  assert.equal(shellCss.includes('.section-title-capsule'), false, 'Section 标题不应残留胶囊圆角与阴影');

  const boardProps = readFileSync(path.join(repoRoot, 'packages/canvas/src/board/board-properties.jsx'), 'utf8');
  assert.equal(boardProps.includes("section('连线'"), false);
  assert.equal(boardProps.includes('SizeDialog'), false);
});

test('新建场景按钮提示与左侧场景菜单项保持精简', async () => {
  const headerSource = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/workspace/workspace-header.jsx'),
    'utf8',
  );
  assert.ok(headerSource.includes('content="新建场景"'));
  assert.ok(headerSource.includes('label="新建场景"'));

  const sceneNavSource = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/workspace/scene-nav.jsx'),
    'utf8',
  );
  assert.equal(sceneNavSource.includes('解散分组'), false, '左侧场景条目右键菜单不应再含解散分组');
  assert.ok(sceneNavSource.includes("label: '删除场景'"));

  const workspaceSource = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/workspace.jsx'),
    'utf8',
  );
  assert.equal(workspaceSource.includes('LayoutExternalBanner'), false, '工作台不应再渲染外部改动提示条');
});

test('SceneEntry 提交改名后立即乐观展示新标题不闪回，服务端更新后无缝切换，失败或抛错时回退原标题', async () => {
  const hookStore = { states: [], refs: [], effects: [], idx: 0 };
  const resetHookCursor = () => { hookStore.idx = 0; };
  const flushEffects = () => {
    for (const effect of hookStore.effects.splice(0)) effect();
  };
  globalThis.__sceneNavTestReact = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children } };
    },
    Fragment: Symbol.for('react.fragment'),
    useState(init) {
      const i = hookStore.idx++;
      if (!(i in hookStore.states)) {
        hookStore.states[i] = typeof init === 'function' ? init() : init;
      }
      const setState = next => {
        hookStore.states[i] = typeof next === 'function' ? next(hookStore.states[i]) : next;
      };
      return [hookStore.states[i], setState];
    },
    useRef(init) {
      const i = hookStore.idx++;
      if (!(i in hookStore.refs)) hookStore.refs[i] = { current: init };
      return hookStore.refs[i];
    },
    useEffect(fn, deps) {
      const i = hookStore.idx++;
      const prev = hookStore.states[i];
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, k) => !Object.is(d, prev[k]));
      if (changed) {
        hookStore.states[i] = deps;
        hookStore.effects.push(fn);
      }
    },
    useCallback(fn) {
      return fn;
    },
    useLayoutEffect(fn, deps) {
      const i = hookStore.idx++;
      const prev = hookStore.states[i];
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, k) => !Object.is(d, prev[k]));
      if (changed) {
        hookStore.states[i] = deps;
        hookStore.effects.push(fn);
      }
    },
    useMemo(fn) {
      return fn();
    },
    useId() {
      return 'test-id';
    },
  };
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    const built = await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: ['src/workspace/scene-nav.jsx'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      loader: { '.jsx': 'jsx', '.css': 'empty' },
      plugins: [{
        name: 'scene-nav-unit-harness',
        setup(plugin) {
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock' }));
          plugin.onLoad({ filter: /^mock-react$/, namespace: 'mock' }, () => ({
            contents: `
              const R = globalThis.__sceneNavTestReact;
              export default R;
              export const createElement = R.createElement;
              export const Fragment = R.Fragment;
              export const useState = R.useState;
              export const useRef = R.useRef;
              export const useEffect = R.useEffect;
              export const useLayoutEffect = R.useLayoutEffect;
              export const useCallback = R.useCallback;
              export const useMemo = R.useMemo;
              export const useId = R.useId;
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'mock-react-dom', namespace: 'mock' }));
          plugin.onLoad({ filter: /^mock-react-dom$/, namespace: 'mock' }, () => ({
            contents: `export const createPortal = node => node;`,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^@dnd-kit\/(core|sortable)$/ }, args => ({ path: args.path, namespace: 'mock-dnd' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-dnd' }, () => ({
            contents: `
              export const DndContext = ({ children }) => children;
              export const DragOverlay = props => ({ type: 'DragOverlay', props });
              export const MeasuringStrategy = { Always: 0, BeforeDragging: 1, WhileDragging: 2 };
              export const MouseSensor = {};
              export const TouchSensor = {};
              export const pointerWithin = args => args?.__pointerHits ?? [];
              export const rectIntersection = args => args?.__rectHits ?? [];
              export const useDroppable = () => ({ isOver: false, setNodeRef: () => {} });
              export const useSensor = () => ({});
              export const useSensors = () => [];
              export const SortableContext = ({ children }) => children;
              export const verticalListSortingStrategy = {};
              export const useSortable = () => ({ isDragging: false, setNodeRef: () => {}, listeners: {}, transform: null, transition: undefined });
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^motion\/react$/ }, () => ({ path: 'mock-motion', namespace: 'mock' }));
          plugin.onLoad({ filter: /^mock-motion$/, namespace: 'mock' }, () => ({
            contents: `
              export const LayoutGroup = ({ children }) => children;
              export const motion = { div: 'div', section: 'section' };
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^\.\.\/ui(\/.*)?$/ }, args => ({ path: args.path, namespace: 'mock-ui' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-ui' }, () => ({
            contents: `
              export const Glyph = () => null;
              export const animateMotionValue = () => ({ stop: () => {} });
              export const useMotionValue = init => ({ get: () => init, set: () => {}, jump: () => {} });
              export const collectVisibleNavSceneIds = () => [];
              export const handleSceneNavKeyDown = () => false;
              export const shouldJumpHighlightPill = () => true;
              export const SceneWorkingArcSvg = props => ({ type: 'SceneWorkingArcSvg', props });
              export const MiyooStatusRing = props => ({ type: 'MiyooStatusRing', props });
              export const preloadLucideIcons = () => Promise.resolve({ loaded: false, icons: null, names: [] });
              export const useLucideIcons = () => ({ loaded: false, icons: null, names: [] });
              export const Button = props => ({ type: 'Button', props });
              export const HStack = props => ({ type: 'HStack', props });
              export const VStack = props => ({ type: 'VStack', props });
              export const Popover = props => ({ type: 'Popover', props });
              export const Text = props => ({ type: 'Text', props });
              export const TextInput = props => ({ type: 'TextInput', props });
              export const ListRow = props => ({ type: 'ListRow', props });
              export const SectionHeader = props => ({ type: 'SectionHeader', props });
              export const ContextMenu = props => ({ type: 'ContextMenu', props });
              export const Tooltip = props => ({ type: 'Tooltip', props });
              export const BranchedTreeSvg = () => null;
              export const Collapse = props => ({ type: 'Collapse', props });
              export const LayoutGroup = ({ children }) => children;
              export const motion = { div: 'div', section: 'section', svg: 'svg' };
              export const reducedMotion = () => false;
              export const usePanelState = (_k, init) => [init, () => {}];
            `,
            loader: 'js',
          }));
        },
      }],
    });

    const { SceneEntry, Scenes, buildCategoryMenuItems, computeMarkerTop, sceneNavCollisionDetection, toggleCollapsedGroupId } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
    assert.deepEqual(toggleCollapsedGroupId([], 'g1'), ['g1'], '展开态点击应折叠');
    assert.deepEqual(toggleCollapsedGroupId(['g1'], 'g1'), [], '折叠态点击应展开');
    assert.deepEqual(toggleCollapsedGroupId(['g2'], 'g1'), ['g2', 'g1'], '多组折叠互不覆盖');
    assert.equal(computeMarkerTop({ top: 100 }, { top: 200, height: 36 }, 20, 16), 130, 'marker 应按相对矩形与 scrollTop 计算');
    const movedDirs = [];
    const firstMenu = buildCategoryMenuItems({ groupId: 'g1', index: 0, total: 3, items: [], canSortCategories: true, onMoveCategory: dir => movedDirs.push(dir) });
    assert.deepEqual(firstMenu.map(item => item.id), ['category-move-down'], '首组仅显示下移');
    const midMenu = buildCategoryMenuItems({ groupId: 'g2', index: 1, total: 3, items: [], canSortCategories: true, onMoveCategory: dir => movedDirs.push(dir) });
    assert.deepEqual(midMenu.map(item => item.id), ['category-move-up', 'category-move-down'], '中间组显示上移与下移');
    midMenu[0].onClick(); midMenu[1].onClick();
    assert.deepEqual(movedDirs, ['up', 'down']);
    const lastMenu = buildCategoryMenuItems({ groupId: 'g3', index: 2, total: 3, items: [], canSortCategories: true, onMoveCategory: dir => movedDirs.push(dir) });
    assert.deepEqual(lastMenu.map(item => item.id), ['category-move-up'], '末组仅显示上移');
    assert.deepEqual(buildCategoryMenuItems({ groupId: 'g2', index: 1, total: 3, items: [], canSortCategories: false }), [], '只读模式隐藏上移下移');
    const sceneHit = { id: 's2', data: { droppableContainer: { data: { current: { kind: 'scene', groupId: 'g2' } } } } };
    const catHit = { id: 'g2', data: { droppableContainer: { data: { current: { kind: 'category', groupId: 'g2' } } } } };
    assert.deepEqual(sceneNavCollisionDetection({ __pointerHits: [catHit, sceneHit] }), [sceneHit], '命中场景与分组时优先场景');
    assert.deepEqual(sceneNavCollisionDetection({ __pointerHits: [catHit] }), [catHit], '仅命中分组标题/缝隙时返回分组');
    assert.deepEqual(sceneNavCollisionDetection({ __pointerHits: [], __rectHits: [catHit] }), [catHit], '无指针命中时回退 rectIntersection');
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (pred(node)) return node;
      if (typeof node.type === 'function' && node.type.name === 'InlineTitleInput') {
        const rendered = node.type(node.props);
        return findNode(rendered, pred);
      }
      const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
      for (const child of children) {
        const hit = findNode(child, pred);
        if (hit) return hit;
      }
      return null;
    };

    let editing = true;
    let sceneTitle = '新场景';
    let deferred = null;
    const renameCalls = [];
    const render = () => {
      resetHookCursor();
      const tree = SceneEntry({
        scene: { id: 'scene-1', title: sceneTitle, group: 'free' },
        selected: true,
        editing,
        canSort: false,
        onStartEdit: () => { editing = true; },
        onEndEdit: () => { editing = false; },
        onSwitch: () => {},
        onRenameGroup: (id, title) => {
          renameCalls.push([id, title]);
          return new Promise((resolve, reject) => { deferred = { resolve, reject }; });
        },
      });
      flushEffects();
      return tree;
    };

    // 1) 编辑并回车提交：在服务端尚未刷新 scene.title 时，立即展示新标题且不闪回旧标题；编辑态保留左侧图标槽
    let tree = render();
    const iconSlotInEdit = findNode(tree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot');
    assert.ok(iconSlotInEdit, '行内改名时应保留左侧图标槽，仅将文本区切为输入框');
    const input1 = findNode(tree, n => n.type === 'input');
    assert.ok(input1);
    input1.props.onChange({ target: { value: '首页流程' } });
    tree = render();
    const input1Updated = findNode(tree, n => n.type === 'input');
    input1Updated.props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    assert.equal(editing, false);
    assert.deepEqual(renameCalls, [['scene-1', '首页流程']]);

    const labelText = root => {
      const span = findNode(root, n => n.type === 'span' && typeof n.props?.className === 'string' && n.props.className.includes('bm-item-label'));
      return span ? (Array.isArray(span.props.children) ? span.props.children.join('') : span.props.children) : undefined;
    };

    tree = render();
    assert.equal(labelText(tree), '首页流程', '提交后应立即展示新标题，不闪回旧标题');

    // 2) onRenameGroup 返回 { ok: false } 时自动清除乐观态并回退原标题
    deferred.resolve({ ok: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    tree = render();
    assert.equal(labelText(tree), '新场景', '保存失败应回退原标题');

    // 3) onRenameGroup 抛错时同样自动回退原标题
    editing = true;
    tree = render();
    findNode(tree, n => n.type === 'input').props.onChange({ target: { value: '异常回退标题' } });
    tree = render();
    findNode(tree, n => n.type === 'input').props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    tree = render();
    assert.equal(labelText(tree), '异常回退标题');
    deferred.reject(new Error('network error'));
    await new Promise(resolve => setTimeout(resolve, 0));
    tree = render();
    assert.equal(labelText(tree), '新场景', '请求抛错应回退原标题');

    // 4) 服务端落盘更新 scene.title 后无缝切换真实值，且不残留旧乐观态
    editing = true;
    tree = render();
    findNode(tree, n => n.type === 'input').props.onChange({ target: { value: '最终标题' } });
    tree = render();
    findNode(tree, n => n.type === 'input').props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    tree = render();
    assert.equal(labelText(tree), '最终标题');
    deferred.resolve({ ok: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    sceneTitle = '最终标题';
    tree = render();
    assert.equal(labelText(tree), '最终标题');
    sceneTitle = '新场景';
    tree = render();
    assert.equal(labelText(tree), '新场景', '真实标题更新后应清理旧乐观态');

    // 5) 公网只读模式（未传写回调）下，一级分组不渲染右键管理菜单或拖拽排序属性
    hookStore.states.length = 0;
    hookStore.refs.length = 0;
    hookStore.effects.length = 0;
    resetHookCursor();
    const roTree = Scenes({
      scope: 'ro',
      groups: [{ id: 'category:流程', title: '流程', flat: false, items: [{ id: 's1', title: '首页', group: 'free' }] }],
      current: { id: 's1', title: '首页' },
      onSwitch: () => {},
    });
    assert.equal(findNode(roTree, n => n.type === 'ContextMenu'), null, '公网只读模式不应渲染管理右键菜单');
    assert.equal(findNode(roTree, n => n.props?.['data-category-reorderable']), null, '公网只读模式不应启用分组拖拽');
    assert.ok(findNode(roTree, n => n.type === 'DragOverlay' || n.type?.name === 'DragOverlay'), 'Scenes 应挂载 DragOverlay 浮层');
    hookStore.states.length = 0;
    hookStore.refs.length = 0;
    hookStore.effects.length = 0;
    resetHookCursor();
    const editTree = Scenes({
      scope: 'rw',
      groups: [
        { id: 'category:一', title: '一', flat: false, items: [{ id: 's1', title: '首页', group: 'free' }] },
        { id: 'category:二', title: '二', flat: false, items: [{ id: 's2', title: '详情', group: 'free' }] },
      ],
      current: { id: 's1', title: '首页' },
      onSwitch: () => {},
      onReorderGroups: () => {},
      onMoveSceneToCategory: () => {},
    });
    assert.equal(findNode(editTree, n => n.props?.['data-category-reorderable']), null, '编辑态也不应再启用一级分组拖拽');
    assert.ok(findNode(editTree, n => n.type === 'DragOverlay' || n.type?.name === 'DragOverlay'), '编辑态应挂载 DragOverlay');
  } finally {
    delete globalThis.__sceneNavTestReact;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('毛玻璃首帧直出与全局 .ui-glass 复用、右侧工具栏 hover 柔光调优', () => {
  const srcRoot = path.join(canvasRoot, 'src');
  const motionCss = readFileSync(path.join(srcRoot, 'ui/motion/motion.css'), 'utf8');
  const shellCss = readFileSync(path.join(srcRoot, 'ui/shell.css'), 'utf8');
  const agentCss = readFileSync(path.join(srcRoot, 'ui/agent-presence.css'), 'utf8');
  const tokensCss = readFileSync(path.join(srcRoot, 'tokens.css'), 'utf8');
  const primitivesCss = readFileSync(path.join(srcRoot, 'ui/primitives.css'), 'utf8');
  const pickerJsx = readFileSync(path.join(srcRoot, 'agents/agent-picker-popover.jsx'), 'utf8');
  const statusPillJsx = readFileSync(path.join(srcRoot, 'agents/agent-status-pill.jsx'), 'utf8');

  // 1) [popover] 外壳与 Presence 外层透传 opacity: 1 并禁掉 Astryx layerAnimations @keyframes，避免阻断子层 backdrop-filter
  assert.match(motionCss, /:is\(\[popover\], dialog\.ui-dialog, dialog\.ui-drawer\)\s*\{[^}]*animation:\s*none;/);
  assert.match(motionCss, /\[popover\]:has\(> :is\(\.astryx-popover, \.astryx-context-menu, \.astryx-dropdown-menu, \[role="tooltip"\]\)\)\s*\{\s*opacity:\s*1;\s*transform:\s*none;\s*animation:\s*none;/);
  assert.match(motionCss, /\[popover\]:popover-open:has\(> :is\(\.astryx-popover, \.astryx-context-menu, \.astryx-dropdown-menu, \[role="tooltip"\]\)\)\s*\{\s*opacity:\s*1;\s*transform:\s*none;\s*animation:\s*none;/);
  assert.match(motionCss, /:is\(\.change-sheet-popover-layer, \.agent-picker-popover-layer\)\[data-motion-presence\]/);
  assert.match(motionCss, /\.agent-picker-popover-layer > \.agent-picker-popover/);
  assert.match(shellCss, /\.ui-glass[\s\S]*?:is\(dialog, \.astryx-popover, \.astryx-context-menu, \[popover\] > \.astryx-dropdown-menu, \[role="tooltip"\]\):not\(\[hidden\]\)[\s\S]*?-webkit-backdrop-filter:\s*var\(--glass-filter\);[\s\S]*?backdrop-filter:\s*var\(--glass-filter\);[\s\S]*?isolation:\s*isolate;/);
  assert.match(shellCss, /\.ui-dialog, \.ui-drawer\s*\{[^}]*border-radius:\s*var\(--rounded-panel\);/);
  assert.match(shellCss, /\.astryx-popover, \.astryx-context-menu, \[popover\] > \.astryx-dropdown-menu\s*\{[^}]*border-radius:\s*var\(--rounded-lg\);/);

  // 2) Agent 选择面板与浮层直接复用全局 .ui-glass，不私自覆写边框/底色/阴影
  assert.match(pickerJsx, /className=\{\['agent-picker-popover',\s*'ui-glass',\s*popoverClassName\]\.filter\(Boolean\)\.join\(' '\)\}/);
  assert.match(statusPillJsx, /agent-avatar-popover agent-avatar-popover--end ui-glass/);

  const pickerRule = agentCss.match(/\.agent-picker-popover(?:,\s*\.agent-picker-popover\.ui-glass)?\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.ok(pickerRule, '应存在 .agent-picker-popover 规则');
  assert.match(pickerRule, /border-radius:\s*var\(--rounded-panel\);/);
  assert.doesNotMatch(pickerRule, /\b(border|background|background-color|box-shadow)\s*:/);

  const avatarPopoverRule = agentCss.match(/\.agent-avatar-popover\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.ok(avatarPopoverRule, '应存在 .agent-avatar-popover 规则');
  assert.doesNotMatch(avatarPopoverRule, /\b(border|background|background-color|box-shadow)\s*:/);

  const pickerFooterRule = agentCss.match(/\.agent-picker-footer\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(pickerFooterRule, /background:\s*transparent;/);
  assert.doesNotMatch(pickerFooterRule, /--glass-surface-opaque/);

  // 3) 右侧工具栏 hover 柔光玻璃：blur(32px) 且去除噪点折射滤镜
  assert.match(tokensCss, /--liquid-glass-filter:\s*blur\(32px\)\s+saturate\(1\.75\);/);
  assert.doesNotMatch(tokensCss, /url\(#miyoo-liquid-glass\)/);
  assert.doesNotMatch(primitivesCss, /--liquid-glass-filter-refract/);
  assert.match(primitivesCss, /\.workspace \.canvas-controls \.ui-tool-capsule:hover\s*\{[\s\S]*?backdrop-filter:\s*var\(--liquid-glass-filter\);/);

  // 4) 弹窗/抽屉毛玻璃与遮罩统一：global-settings-drawer 外层透明托管，毛玻璃统一承载于单层 .global-settings-panel，无内层卡片叠加底色
  assert.match(tokensCss, /--dialog-backdrop:\s*color-mix\(in srgb, var\(--colors-black\) 22%, transparent\);/);
  assert.match(shellCss, /:is\(dialog\.ui-dialog, dialog\.ui-drawer\)::backdrop\s*\{\s*background:\s*var\(--dialog-backdrop\);/);
  assert.doesNotMatch(shellCss, /dialog:not\(\.global-settings-drawer\)/);
  const settingsDrawerRule = shellCss.match(/dialog\.ui-drawer\.global-settings-drawer[^{]*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(settingsDrawerRule, /background-color:\s*transparent;/);
  assert.match(settingsDrawerRule, /overflow:\s*visible;/);
  const settingsPanelRule = shellCss.match(/\.global-settings-panel\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(settingsPanelRule, /background-color:\s*var\(--glass-surface\);/);
  assert.match(settingsPanelRule, /backdrop-filter:\s*var\(--glass-filter\);/);
  assert.match(tokensCss, /:root\s*\{[\s\S]*?--glass-card-surface:\s*[^;]+;[\s\S]*?--glass-card-border:\s*[^;]+;/);
  assert.match(tokensCss, /:root\[data-theme="dark"\]\s*\{[\s\S]*?--glass-card-surface:\s*[^;]+;[\s\S]*?--glass-card-border:\s*[^;]+;/);
  const settingsSectionRule = shellCss.match(/\.global-settings-section\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(settingsSectionRule, /background:\s*transparent;/);
  assert.match(settingsSectionRule, /border:\s*0;/);
  assert.doesNotMatch(shellCss, /data-bento-slot="runtime"/);
  assert.doesNotMatch(shellCss, /\.global-settings-bento-card/);
  assert.match(shellCss, /\.global-settings-nav\s*\{[^}]*background:\s*transparent;/);
  assert.match(shellCss, /\.desktop-panel \.ui-panel,[\s\S]*dialog\.ui-drawer \.ui-panel\s*\{[^}]*background-color:\s*transparent;/);
  assert.ok(
    motionCss.indexOf('dialog.ui-drawer.global-settings-drawer,') > motionCss.indexOf('dialog.ui-drawer[open]'),
    'global-settings-drawer 规则须位于通用 dialog.ui-drawer[open] 之后，杜绝级联冲突',
  );

  // 5) 全局毛玻璃入场保持 opacity: 1 首帧直出（去掉 opacity 0→1 渐变，仅保留 transform 入场）
  assert.match(motionCss, /:is\(\[popover\]:popover-open, dialog\.ui-dialog\[open\], dialog\.ui-drawer\[open\]\)\s*\{[^}]*transition:\s*transform var\(--motion-base\) var\(--ease-out\);/);
  assert.match(motionCss, /\[popover\]:popover-open:has\(> :is\(\.astryx-popover, \.astryx-context-menu, \.astryx-dropdown-menu, \[role="tooltip"\]\)\) > :is\(\.astryx-popover, \.astryx-context-menu, \.astryx-dropdown-menu, \[role="tooltip"\]\)\s*\{[^}]*transition:\s*transform var\(--motion-base\) var\(--ease-out\);/);
  const settingsStackSource = readFileSync(path.join(srcRoot, 'ui/motion/settings-stack.jsx'), 'utf8');
  assert.match(settingsStackSource, /initial:\s*\{\s*x:\s*SETTINGS_MOTION_SPEC\.panelOffsetX,\s*opacity:\s*1\s*\}/);
  assert.match(settingsStackSource, /opacity:\s*\{\s*duration:\s*0\s*\}/);
  assert.match(motionCss, /@starting-style\s*\{[\s\S]*?:is\(\[popover\]:popover-open:not\(:has\(> :is\(\.astryx-popover, \.astryx-context-menu, \.astryx-dropdown-menu, \[role="tooltip"\]\)\)\)[\s\S]*?opacity:\s*1;\s*transform:\s*var\(--motion-from\);/);

  // 6) 右下角按钮组间距为 8px (--spacing-2)
  const workspaceCss = readFileSync(path.join(srcRoot, 'workspace.css'), 'utf8');
  assert.match(workspaceCss, /\.workspace-status-controls\s*\{[^}]*gap:\s*var\(--spacing-2\);/);
});

test('场景切换采用原地 96%→100% 微缩放入场（180ms ease-out），不继承旧场景坐标且连切不衰减缩放', async () => {
  const srcRoot = path.join(canvasRoot, 'src');
  const { SCENE_ENTRY_SCALE, SCENE_FIT_CEILING, sceneEntryCamera } = await import('../../src/canvas/camera-session.mjs');
  const cameraSessionSource = readFileSync(path.join(srcRoot, 'canvas/camera-session.mjs'), 'utf8');
  const navSource = readFileSync(path.join(srcRoot, 'workspace/use-scene-navigation.jsx'), 'utf8');
  const canvasSource = readFileSync(path.join(srcRoot, 'canvas/canvas.jsx'), 'utf8');
  const motionSource = readFileSync(path.join(srcRoot, 'ui/motion/index.jsx'), 'utf8');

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

  // 场景切换默认对齐 Command+0（fit ceiling 0.9）全局适配视角，首帧 defaultViewport 直接以 96% 起点挂载防止 100%→96%→100% 回弹
  assert.doesNotMatch(navSource, /cameraOrigin\.current\s*=\s*cameraSession\.view\(current\.id\)/);
  assert.match(navSource, /cameraOrigin\.current\s*=\s*\{\s*sceneId:\s*next\.id\s*\}/);
  assert.match(cameraSessionSource, /document\.getElementById\('workspace-panel-canvas'\)/);
  assert.match(cameraSessionSource, /const fitTarget = fitSceneCamera\(slot, \[\.\.\.scene\.boards, \.\.\.scene\.captions\], SCENE_FIT_CEILING, clamp\)/);
  assert.match(cameraSessionSource, /const target = fitSceneCamera\(plane, \[\.\.\.scene\.boards, \.\.\.scene\.captions\], SCENE_FIT_CEILING, clamp\)/);
  assert.match(cameraSessionSource, /animateCamera\(adapter,\s*target,\s*frameRef,\s*plane,[\s\S]*?\{\s*pace:\s*'base',\s*ease:\s*'ease-out'\s*\}\)/);
  assert.match(canvasSource, /if\s*\(!sceneEntering\.current\)\s*cameraSession\.update\(sceneRef\.current\.id,\s*viewport\)/);
  assert.match(canvasSource, /applySceneSwitchCamera\(\{/);
  assert.match(motionSource, /options\.pace\s*\?\?\s*'slow'/);
  assert.match(motionSource, /options\.ease\s*\?\?\s*'ease-in-out'/);
});

test('branched-menu：左侧场景菜单层级字号、字重与箭头色 → 符合定稿规则', () => {
  const css = readFileSync(path.join(canvasRoot, 'src/ui/branched-menu.css'), 'utf8');
  // 1) 分组标题去加粗（常规 400），顶部面板标题不动
  assert.match(css, /\.workspace-scene-heading \.ui-panel-title\s*\{[^}]*font:\s*var\(--typography-title\);/);
  assert.match(css, /\.bm-section-head\s*\{[^}]*font:\s*var\(--typography-body\);[^}]*font-size:\s*calc\(14px \* var\(--ui-font-scale, 1\)\);[^}]*font-weight:\s*400;/);
  // 2) 场景行默认一级文本色，字号跟随全局缩放 14px，选中态保持 500
  assert.match(css, /\.bm-item-row\s*\{[^}]*color:\s*var\(--bm-ink\);/);
  assert.match(css, /\.bm-item-row\[data-active="true"\]\s*\{[^}]*font-weight:\s*500;/);
  assert.match(css, /\.bm-drag-overlay\s*\{[^}]*font-size:\s*calc\(14px \* var\(--ui-font-scale, 1\)\);/);
  assert.match(css, /\.bm-item\s*\{[^}]*font-size:\s*calc\(14px \* var\(--ui-font-scale, 1\)\);/);
  // 3) 分组右侧箭头弱化一级，悬停分组头微抬
  assert.match(css, /\.bm-chevron\s*\{[^}]*color:\s*var\(--colors-text-tertiary\);/);
  assert.match(css, /\.bm-section-head:hover \.bm-chevron\s*\{[^}]*color:\s*var\(--colors-text-secondary\);/);
});

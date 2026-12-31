import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canvasRoot, buildAndStop } from '../helpers/esbuild-test-helper.mjs';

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
              export const useSlidingHighlightPill = () => ({ x: 0, y: 0, width: 0, height: 0, opacity: 0 });
              export const SlidingHighlightPill = props => ({ type: 'SlidingHighlightPill', props });
              export const useListSlidingHighlight = () => ({ containerRef: { current: null }, containerProps: {}, pillProps: {}, highlightElement: () => {}, hide: () => {} });
              export const SceneWorkingArcSvg = props => ({ type: 'SceneWorkingArcSvg', props });
              export const MiyooStatusRing = props => ({ type: 'MiyooStatusRing', props });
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
              export const ListRow = props => ({ type: 'ListRow', props });
              export const SectionHeader = props => ({ type: 'SectionHeader', props });
              export const ContextMenu = props => ({ type: 'ContextMenu', props });
              export const Tooltip = props => ({ type: 'Tooltip', props });
              export const OverlayPortal = ({ children }) => children;
              export const canvasTheme = {};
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

    const { SceneEntry, Scenes, buildCategoryMenuItems, sceneNavCollisionDetection, toggleCollapsedGroupId } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
    assert.deepEqual(toggleCollapsedGroupId([], 'g1'), ['g1'], '展开态点击应折叠');
    assert.deepEqual(toggleCollapsedGroupId(['g1'], 'g1'), [], '折叠态点击应展开');
    assert.deepEqual(toggleCollapsedGroupId(['g2'], 'g1'), ['g2', 'g1'], '多组折叠互不覆盖');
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

    // 1) 编辑并回车提交：在服务端尚未刷新 scene.title 时，立即展示新标题且不闪回旧标题；二级场景无左侧图标槽
    let tree = render();
    const iconSlotInNestedEdit = findNode(tree, n => n.type === 'span' && n.props?.className === 'bm-item-icon-slot');
    assert.equal(iconSlotInNestedEdit, null, '二级场景行内改名时不应渲染左侧图标槽');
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


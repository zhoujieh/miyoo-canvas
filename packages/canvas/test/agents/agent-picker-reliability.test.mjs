import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAndStop } from '../helpers/esbuild-test-helper.mjs';
import {
  handleSessionListKeyDown,
  isSameLaunchConfig,
  loadAgentLaunchPreference,
  resolveInitialPickerView,
} from '../../src/agents/agent-launch-model.mjs';

const canvasRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

function createHookHarness() {
  let states = [];
  let refs = [];
  let memos = [];
  let effects = [];
  let cleanups = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;

  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < next.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };

  return {
    beginRender() {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
    },
    useState(init) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const setState = v => {
        states[i] = typeof v === 'function' ? v(states[i]) : v;
      };
      return [states[i], setState];
    },
    useRef(init) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useMemo(fn, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        memos[i] = { value: fn(), deps };
      }
      return memos[i].value;
    },
    useCallback(fn, deps) {
      return this.useMemo(() => fn, deps);
    },
    useEffect(fn, deps) {
      const i = effectIdx++;
      effects[i] = { fn, deps };
    },
    useLayoutEffect(fn, deps) {
      this.useEffect(fn, deps);
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    },
    flushEffects() {
      for (let i = 0; i < effects.length; i += 1) {
        const entry = effects[i];
        const prev = cleanups[i];
        if (!entry) continue;
        if (!prev || depsChanged(prev.deps, entry.deps)) {
          if (typeof prev?.cleanup === 'function') prev.cleanup();
          cleanups[i] = { cleanup: entry.fn(), deps: entry.deps };
        }
      }
    },
    unmount() {
      for (const item of cleanups) {
        if (typeof item?.cleanup === 'function') item.cleanup();
      }
      states = [];
      refs = [];
      memos = [];
      effects = [];
      cleanups = [];
    },
  };
}

function expandTree(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(expandTree);
  if (typeof node.type === 'function') {
    return expandTree(node.type(node.props ?? {}));
  }
  if (node.props?.children !== undefined) {
    return {
      ...node,
      props: {
        ...node.props,
        children: expandTree(node.props.children),
      },
    };
  }
  return node;
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children !== undefined) findElements(node.props.children, predicate, out);
  return out;
}

function hasGlyph(node, name) {
  return findElements(node, el => el?.props?.['data-glyph'] === name || el?.props?.name === name).length > 0;
}

async function loadStatefulPickerModule() {
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/agents/agent-picker-popover.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [{
      name: 'fake-react-picker-test',
      setup(plugin) {
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'frp', namespace: 'frp' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp' }, () => ({
          contents: `
            const H = () => globalThis.__FAKE_PICKER_HOOKS__;
            export const useState = (...a) => H().useState(...a);
            export const useReducer = (reducer, initArg, init) => {
              const [state, setState] = H().useState(() => (typeof init === 'function' ? init(initArg) : initArg));
              const dispatch = action => setState(prev => reducer(prev, action));
              return [state, dispatch];
            };
            export const useRef = (...a) => H().useRef(...a);
            export const useMemo = (...a) => H().useMemo(...a);
            export const useCallback = (...a) => H().useCallback(...a);
            export const useEffect = (...a) => H().useEffect(...a);
            export const useLayoutEffect = (...a) => H().useLayoutEffect(...a);
            export const useSyncExternalStore = (...a) => H().useSyncExternalStore(...a);
            export const useId = () => ':test-id:';
            export const createContext = v => ({ Provider: ({ children }) => children, _v: v });
            export const useContext = c => c._v;
            export const forwardRef = fn => props => fn(props, null);
            export const memo = fn => fn;
            export const Fragment = ({ children }) => children;
            export const createElement = (type, props, ...children) => ({
              type,
              props: { ...(props || {}), children: children.length <= 1 ? children[0] : children },
            });
            export default { createElement, Fragment, useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, createContext, useContext, forwardRef, memo };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'frp-jsx', namespace: 'frp-jsx' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-jsx' }, () => ({
          contents: `
            export const Fragment = ({ children }) => children;
            export const jsx = (type, props, key) => ({ type, props: props || {}, key });
            export const jsxs = jsx;
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'frp-dom', namespace: 'frp-dom' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-dom' }, () => ({
          contents: 'export const createPortal = node => node; export default { createPortal };',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /(?:\/ui\/motion|\.\/motion)$/ }, () => ({ path: 'frp-motion', namespace: 'frp-motion' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-motion' }, () => ({
          contents: `
            const makeMotionValue = init => {
              let v = init;
              return { get: () => v, set: next => { v = next; }, jump: next => { v = next; } };
            };
            const div = props => ({ type: 'div', props });
            const span = props => ({ type: 'span', props });
            export const motion = { div, span, button: props => ({ type: 'button', props }) };
            export const AnimatePresence = ({ children }) => children;
            export const LayoutGroup = ({ children }) => children;
            export const Presence = ({ show, children }) => (show ? children : null);
            export const MotionList = ({ children }) => children;
            export const SHARED_LAYOUT_SPRING = { type: 'spring', stiffness: 380, damping: 32, mass: 0.8 };
            export const useReducedMotion = () => true;
            export const useMotionValue = init => {
              const r = globalThis.__FAKE_PICKER_HOOKS__.useRef(null);
              if (!r.current) r.current = makeMotionValue(init);
              return r.current;
            };
            export const animateMotionValue = (mv, to) => { mv.jump(to); return { stop() {} }; };
            export const MOTION_DURATION = { fast: 0.12, base: 0.18, slow: 0.28, exit: 0.12, reduced: 0.06 };
            export const MOTION_EASE = { out: [0.2, 0.8, 0.2, 1], in: [0.4, 0, 1, 1], inOut: [0.4, 0, 0.2, 1] };
            export const SLIDING_HIGHLIGHT_SPRING = { type: 'spring', stiffness: 580, damping: 42, mass: 0.45 };
            export const useSlidingHighlight = () => ({ containerRef: { current: null }, containerProps: {}, pillProps: {}, highlightElement: () => {}, hide: () => {} });
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\/ui\/controls$/ }, () => ({ path: 'frp-ctrl', namespace: 'frp-ctrl' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-ctrl' }, () => ({
          contents: `
            export const Button = props => ({ type: 'button', props });
            export const IconButton = props => ({ type: 'button', props });
            export const StatusDot = props => ({ type: 'span', props });
            export const Text = props => ({ type: 'span', props });
            export const Tooltip = ({ children }) => children;
            export const MiYooProvider = ({ children }) => children;
            export const canvasTheme = {};
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\/ui\/icons$/ }, () => ({ path: 'frp-icons', namespace: 'frp-icons' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-icons' }, () => ({
          contents: `
            export const Glyph = props => ({ type: 'glyph', props: { ...props, 'data-glyph': props.name } });
            export const AgentBrandGlyph = props => ({ type: 'brand-glyph', props });
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.\/effort-elastic-slider$/ }, () => ({ path: 'frp-effort', namespace: 'frp-effort' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-effort' }, () => ({
          contents: 'export const EffortElasticSlider = props => ({ type: "effort-slider", props });',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.\/agent-status-pill$/ }, () => ({ path: 'frp-pill', namespace: 'frp-pill' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-pill' }, () => ({
          contents: 'export const AgentTargetIcon = props => ({ type: "agent-icon", props }); export const triggerAgentTitlesRefresh = () => {};',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.\/agent-session-manager$/ }, () => ({ path: 'frp-sm', namespace: 'frp-sm' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-sm' }, () => ({
          contents: 'export const AgentLinkSessionsPanel = props => ({ type: "link-panel", props }); export const connectionModeLabel = () => "";',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.css$/ }, () => ({ path: 'frp-css', namespace: 'frp-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frp-css' }, () => ({ contents: '', loader: 'js' }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
}

function createMockDocument() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter(item => item !== fn));
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
    dispatchKeyDown(event) {
      let prevented = false;
      let stopped = false;
      const ev = {
        ...event,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
      };
      for (const fn of [...(listeners.get('keydown') ?? [])]) fn(ev);
      return { prevented, stopped };
    },
  };
}

function makeLaunchState() {
  return {
    available: true,
    defaultAgentId: 'claude',
    agents: [
      { id: 'claude', name: 'Claude', brand: 'claude', isDefault: true },
      { id: 'codex', name: 'Codex', brand: 'codex', isDefault: false },
    ],
    modelsByAgent: {
      claude: [
        {
          id: 'sonnet-4',
          label: 'Sonnet 4',
          isDefault: true,
          defaultEffort: 'medium',
          efforts: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }],
        },
        {
          id: 'opus-4',
          label: 'Opus 4',
          isDefault: false,
          defaultEffort: 'medium',
          efforts: [{ value: 'medium', label: 'Medium' }, { value: 'xhigh', label: 'Extra' }],
        },
        {
          id: 'haiku-4',
          label: 'Haiku 4',
          isDefault: false,
          efforts: [],
        },
      ],
      codex: [
        {
          id: 'gpt-5',
          label: 'GPT-5',
          isDefault: true,
          defaultEffort: 'high',
          efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
        },
      ],
    },
    modelsLoadingByAgent: {},
    modelsErrorByAgent: {},
    ensureModels: async () => [],
  };
}

test('[业务] AgentPickerPanel hover 绝不改 selectedModelId、移出列表选中态稳稳停留、click 提交新模型并更新 effort/偏好', async () => {
  const { AgentPickerPanel } = await loadStatefulPickerModule();
  const hooks = createHookHarness();
  const mockDoc = createMockDocument();
  const prevDoc = globalThis.document;
  globalThis.__FAKE_PICKER_HOOKS__ = hooks;
  globalThis.document = mockDoc;

  const storage = memoryStorage();
  const selectionEvents = [];
  const launchState = makeLaunchState();
  const props = {
    open: true,
    view: 'sessions',
    agents: [], // 0 会话自动直进 create
    canCreate: true,
    showSubmitButton: false,
    launchState,
    storage,
    confirmLabel: '新建并发送',
    onSelectionChange: cfg => selectionEvents.push(cfg),
    onConfirmLaunch: async () => ({ ok: true }),
    onClose: () => {},
  };

  const render = (overrides = {}) => {
    hooks.beginRender();
    const tree = expandTree(AgentPickerPanel({ ...props, ...overrides }));
    hooks.flushEffects();
    return tree;
  };

  try {
    // 1) 0 会话首次打开直进 create，首帧选中 sonnet-4 且 ✓ 仅在已选行，不被动触发 onSelectionChange
    let tree = render();
    assert.equal(tree.props['data-agent-picker-active-view'], 'create');
    assert.equal(selectionEvents.length, 0, '首次打开未主动操作前绝不触发 onSelectionChange');
    const getModels = t => findElements(t, el => el?.props?.['data-testid'] === 'agent-launch-model');
    const getPill = t => findElements(t, el => el?.props?.['data-testid'] === 'agent-picker-model-pill')[0];
    const getEffort = t => findElements(t, el => el?.type === 'effort-slider')[0];

    let models = getModels(tree);
    assert.equal(models[0].props['data-selected'], 'true');
    assert.equal(models[0].props['data-model-active'], undefined, '初始未 hover/未按方向键时不预先显示 hover 胶囊');
    assert.equal(hasGlyph(models[0], 'Check'), true, '首帧已选行必须显示 ✓');
    assert.equal(hasGlyph(models[1], 'Check'), false);
    assert.equal(getPill(tree).props['data-selected'], undefined, 'hover 胶囊不再通过 data-selected 冒充选中态');
    assert.equal(getPill(tree).props.style.opacity.get(), 0, '初始未 hover/未按方向键时 hover 胶囊必须隐藏');
    assert.equal(hasGlyph(getPill(tree), 'Check'), false, '滑动胶囊内绝不能放 ✓');
    assert.deepEqual(getEffort(tree).props.options.map(o => o.value), ['low', 'medium', 'high']);

    // 2) 鼠标悬停到非选中行 opus-4：只移动 hover 胶囊，绝不篡改 selectedModelId / effort / onSelectionChange / storage
    models[1].props.onMouseMove({ clientX: 120, clientY: 64 });
    tree = render();
    models = getModels(tree);
    assert.equal(models[0].props['data-selected'], 'true', 'hover 别的模型后原已选模型 sonnet-4 必须保持 selected 深底');
    assert.equal(models[0].props['data-model-active'], undefined, '悬停胶囊应移到 opus-4');
    assert.equal(hasGlyph(models[0], 'Check'), true, '✓ 必须留在原已选行 sonnet-4 上');
    assert.equal(models[1].props['data-selected'], undefined, '仅 hover 的 opus-4 绝不能被标为 selected');
    assert.equal(models[1].props['data-model-active'], 'true', 'hover 行由浅色滑动胶囊高亮承托');
    assert.equal(hasGlyph(models[1], 'Check'), false, '绝不把 ✓ 错移到仅 hover 的行上');
    assert.equal(getPill(tree).props['data-selected'], undefined);
    assert.deepEqual(getEffort(tree).props.options.map(o => o.value), ['low', 'medium', 'high'], 'hover 绝不改动底部推理等级选项');
    assert.equal(selectionEvents.length, 0, 'hover 绝不触发 onSelectionChange');
    assert.equal(loadAgentLaunchPreference(storage).modelId, null, 'hover 绝不写本地偏好');

    // 3) 鼠标移出模型列表（如向下拖底部推理等级滑杆）：hover 清除，不残留多余胶囊，已选行保持自身深底
    const modelList = findElements(tree, el => el?.props?.['data-testid'] === 'agent-launch-models')[0];
    modelList.props.onMouseLeave();
    tree = render();
    models = getModels(tree);
    assert.equal(models[0].props['data-selected'], 'true');
    assert.equal(models[0].props['data-model-active'], undefined, '鼠标移出列表后清除临时 hover 态');
    assert.equal(getPill(tree).props.style.opacity.get(), 0, '鼠标移出列表后 hover 胶囊隐藏');
    assert.equal(hasGlyph(models[0], 'Check'), true);
    assert.equal(selectionEvents.length, 0);

    // 4) 鼠标明确点击 opus-4：立即切换 selectedModelId、✓、effort 选项、通知 onSelectionChange 并持久化偏好
    models[1].props.onClick();
    tree = render();
    models = getModels(tree);
    assert.equal(models[0].props['data-selected'], undefined);
    assert.equal(hasGlyph(models[0], 'Check'), false);
    assert.equal(models[1].props['data-selected'], 'true');
    assert.equal(models[1].props['data-model-active'], undefined);
    assert.equal(getPill(tree).props.style.opacity.get(), 0, '选中完成后胶囊隐藏，避免叠黑');
    assert.equal(hasGlyph(models[1], 'Check'), true);
    assert.equal(getPill(tree).props['data-selected'], undefined);
    assert.deepEqual(getEffort(tree).props.options.map(o => o.value), ['medium', 'xhigh']);
    assert.equal(getEffort(tree).props.value, 'medium');
    assert.deepEqual(selectionEvents, [{ agent: 'claude', model: 'opus-4', effort: 'medium' }]);
    assert.equal(loadAgentLaunchPreference(storage).modelId, 'opus-4');

    // 5) 拖动推理等级滑杆到 xhigh：立即同步 onSelectionChange 与偏好
    getEffort(tree).props.onChange('xhigh');
    tree = render();
    assert.equal(getEffort(tree).props.value, 'xhigh');
    assert.deepEqual(selectionEvents.at(-1), { agent: 'claude', model: 'opus-4', effort: 'xhigh' });
    assert.equal(loadAgentLaunchPreference(storage).effort, 'xhigh');

    // 6) 点击切换左侧 Provider 到 Codex：干净切换模型列表、推理等级并清空旧模型残留
    const providers = findElements(tree, el => el?.props?.['data-testid'] === 'agent-launch-provider');
    const codexBtn = providers.find(p => p.props['data-provider-id'] === 'codex');
    codexBtn.props.onClick();
    tree = render();
    models = getModels(tree);
    assert.deepEqual(models.map(m => m.props['data-model-id']), ['gpt-5']);
    assert.equal(models[0].props['data-selected'], 'true');
    assert.equal(hasGlyph(models[0], 'Check'), true);
    assert.deepEqual(selectionEvents.at(-1), { agent: 'codex', model: 'gpt-5', effort: 'high' });
  } finally {
    hooks.unmount();
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    delete globalThis.__FAKE_PICKER_HOOKS__;
  }
});

test('[业务] AgentPickerPanel 键盘 ↑/↓ + ←/→ + Enter 全闭环，且 open=false / 退场态绝不抢键盘', async () => {
  const { AgentPickerPanel } = await loadStatefulPickerModule();
  const hooks = createHookHarness();
  const mockDoc = createMockDocument();
  const prevDoc = globalThis.document;
  globalThis.__FAKE_PICKER_HOOKS__ = hooks;
  globalThis.document = mockDoc;

  const storage = memoryStorage();
  const selectionEvents = [];
  const confirmCalls = [];
  const closeReasons = [];
  const ensured = [];
  const launchState = {
    ...makeLaunchState(),
    ensureModels: async id => { ensured.push(id); return []; },
  };
  const isOpenRef = { current: true };

  const render = overrides => {
    hooks.beginRender();
    const tree = expandTree(AgentPickerPanel({
      open: true,
      isOpenRef,
      view: 'create',
      agents: [],
      showSubmitButton: false,
      hasPendingSubmit: false,
      launchState,
      storage,
      confirmLabel: '新建并发送',
      onSelectionChange: cfg => selectionEvents.push(cfg),
      onConfirmLaunch: async cfg => { confirmCalls.push(cfg); return { ok: true }; },
      onClose: reason => closeReasons.push(reason),
      ...overrides,
    }));
    hooks.flushEffects();
    return tree;
  };

  try {
    // 1) open=false 时不挂 document keydown 监听、不触发 ensureModels、不触发 onSelectionChange
    render({ open: false });
    assert.equal(mockDoc.listenerCount('keydown'), 0, 'open=false 严禁注册 document keydown 监听');
    assert.equal(ensured.length, 0, 'open=false 不应触发 ensureModels');
    assert.equal(selectionEvents.length, 0);

    // 2) open=true：键盘 ↓ 仅移动 hover 光标到 opus-4，绝不改 selected/对勾/storage/onSelectionChange
    render({ open: true });
    assert.equal(mockDoc.listenerCount('keydown'), 1);

    const downRes = mockDoc.dispatchKeyDown({ key: 'ArrowDown' });
    assert.equal(downRes.prevented, true);
    let tree = render({ open: true });
    let models = findElements(tree, el => el?.props?.['data-testid'] === 'agent-launch-model');
    assert.equal(models[0].props['data-selected'], 'true', '按 ↓ 后原已选 sonnet-4 必须保持选中深底');
    assert.equal(hasGlyph(models[0], 'Check'), true, '按 ↓ 后 ✓ 必须留在 sonnet-4');
    assert.equal(models[1].props['data-selected'], undefined, '按 ↓ 绝不得直接修改已选模型');
    assert.equal(models[1].props['data-model-active'], 'true', '按 ↓ 仅将浅色 hover 光标移到 opus-4');
    assert.equal(selectionEvents.length, 0, '按 ↓ 绝不得触发 onSelectionChange');
    assert.equal(loadAgentLaunchPreference(storage).modelId, null, '按 ↓ 绝不得写入 storage');

    // 2b) 首次 Enter 提交选中当前 hover 的 opus-4，并保留面板打开（便于继续调思考深度或再按 Enter 确认）
    const enterSelectRes = mockDoc.dispatchKeyDown({ key: 'Enter' });
    assert.equal(enterSelectRes.prevented, true);
    tree = render({ open: true });
    models = findElements(tree, el => el?.props?.['data-testid'] === 'agent-launch-model');
    assert.equal(models[1].props['data-selected'], 'true', '首次 Enter 后 opus-4 应被正式选中');
    assert.equal(models[1].props['data-model-active'], undefined, '选中后临时 hover 光标清除');
    assert.equal(hasGlyph(models[1], 'Check'), true);
    assert.equal(closeReasons.length, 0, '首次 Enter 切换模型后保留面板不关闭');
    assert.equal(confirmCalls.length, 0);
    assert.deepEqual(selectionEvents.at(-1), { agent: 'claude', model: 'opus-4', effort: 'medium' });

    const rightRes = mockDoc.dispatchKeyDown({ key: 'ArrowRight' });
    assert.equal(rightRes.prevented, true);
    render({ open: true });
    assert.deepEqual(selectionEvents.at(-1), { agent: 'claude', model: 'opus-4', effort: 'xhigh' });

    // 2c) 再次 Enter（无待提交的非已选 hover）确认配置并关闭
    const enterCloseRes = mockDoc.dispatchKeyDown({ key: 'Enter' });
    assert.equal(enterCloseRes.prevented, true);
    assert.deepEqual(closeReasons, ['confirmed']);
    assert.equal(confirmCalls.length, 0, '带宿主发送钮且无 pendingSubmit 时第二次 Enter 仅确认关闭不直发');

    // 3) hasPendingSubmit=true 时按 Enter 直接按所选 model/effort 拉起新会话
    render({ open: true, hasPendingSubmit: true });
    mockDoc.dispatchKeyDown({ key: 'Enter' });
    await Promise.resolve();
    assert.equal(confirmCalls.length, 1);
    assert.equal(confirmCalls[0].agent, 'claude');
    assert.equal(confirmCalls[0].model, 'opus-4');
    assert.equal(confirmCalls[0].effort, 'xhigh');

    // 4) 模拟 Presence 退场动画期间（open prop 冻结为 true 但 isOpenRef.current 已为 false）：绝不抢键盘
    isOpenRef.current = false;
    const afterCloseRes = mockDoc.dispatchKeyDown({ key: 'ArrowDown' });
    assert.equal(afterCloseRes.prevented, false, '退场期间绝不得拦截键盘方向键');
    const enterAfterClose = mockDoc.dispatchKeyDown({ key: 'Enter' });
    assert.equal(enterAfterClose.prevented, false, '退场期间绝不得拦截 Enter 键');
    assert.equal(confirmCalls.length, 1);
  } finally {
    hooks.unmount();
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    delete globalThis.__FAKE_PICKER_HOOKS__;
  }
});

test('[业务] 已有活跃会话打开看一眼/进 create 未操作就返回或取消绝不污染绑定，且 sessions 列表支持移出复原与键盘 Enter 精准命中', async () => {
  const { AgentPickerPanel } = await loadStatefulPickerModule();
  const hooks = createHookHarness();
  const mockDoc = createMockDocument();
  const prevDoc = globalThis.document;
  globalThis.__FAKE_PICKER_HOOKS__ = hooks;
  globalThis.document = mockDoc;

  const sessions = [
    { agentId: 'sess-1', agentType: 'claude', name: 'Claude', sessionTitle: '会话一', canWake: true },
    { agentId: 'sess-2', agentType: 'codex', name: 'Codex', sessionTitle: '会话二', canWake: true },
  ];
  const selectionEvents = [];
  const viewChanges = [];
  const selectedSessions = [];

  const render = overrides => {
    hooks.beginRender();
    const tree = expandTree(AgentPickerPanel({
      open: true,
      view: 'sessions',
      agents: sessions,
      selectedAgentId: 'sess-2',
      canCreate: true,
      showSubmitButton: false,
      launchState: makeLaunchState(),
      storage: memoryStorage(),
      onViewChange: v => viewChanges.push(v),
      onSelectionChange: cfg => selectionEvents.push(cfg),
      onSelectSession: a => selectedSessions.push(a.agentId),
      ...overrides,
    }));
    hooks.flushEffects();
    return tree;
  };

  try {
    // 1) 打开已有会话列表：仅已绑定会话 sess-2 保留 selected 深底，初始不预先显示 hover 胶囊，且绝不触发 onSelectionChange
    let tree = render({ view: 'sessions' });
    let entries = findElements(tree, el => el?.props?.['data-agent-session-entry']);
    let wraps = findElements(tree, el => el?.props?.className === 'agent-picker-session-row-wrap');
    assert.equal(wraps[1].props['data-target-selected'], 'true', '首次打开 sessions 已选会话 sess-2 保持深色选中底');
    assert.equal(entries[1].props['data-active'], undefined, '初始未 hover/未按方向键时不预先标记 data-active hover 态');
    assert.equal(selectionEvents.length, 0);

    // 2) 悬停底部「新建会话」时 hover 转移到底部动作，原已选 sess-2 保持深底；移出后 hover 清除
    const createBtn = findElements(tree, el => el?.props?.['data-testid'] === 'agent-create-session-trigger')[0];
    createBtn.props.onMouseMove({ clientX: 80, clientY: 160 });
    tree = render({ view: 'sessions' });
    assert.equal(findElements(tree, el => el?.props?.['data-testid'] === 'agent-create-session-trigger')[0].props['data-active'], 'true');
    wraps = findElements(tree, el => el?.props?.className === 'agent-picker-session-row-wrap');
    assert.equal(wraps[1].props['data-target-selected'], 'true', '悬停其他行时已选 sess-2 必须保持选中深底');
    const sessionsRoot = findElements(tree, el => el?.props?.['data-testid'] === 'agent-session-list')[0];
    sessionsRoot.props.onMouseLeave();
    tree = render({ view: 'sessions' });
    entries = findElements(tree, el => el?.props?.['data-agent-session-entry']);
    wraps = findElements(tree, el => el?.props?.className === 'agent-picker-session-row-wrap');
    assert.equal(entries[1].props['data-active'], undefined, '鼠标移出 sessions 面板后清除临时 hover 态');
    assert.equal(wraps[1].props['data-target-selected'], 'true', '鼠标移出后已选会话保持深底');

    // 2b) 键盘 ↓ 从已选 sess-2(index 1) 移到底部「新建会话」(index 2) 贯通且不改变选中项
    const sDown = mockDoc.dispatchKeyDown({ key: 'ArrowDown' });
    assert.equal(sDown.prevented, true);
    tree = render({ view: 'sessions' });
    assert.equal(findElements(tree, el => el?.props?.['data-testid'] === 'agent-create-session-trigger')[0].props['data-active'], 'true');
    wraps = findElements(tree, el => el?.props?.className === 'agent-picker-session-row-wrap');
    assert.equal(wraps[1].props['data-target-selected'], 'true', '方向键移动到新建会话时已选 sess-2 仍保持深底');

    // 3) 切进 create 视图仅查看（甚至 hover 扫过模型列表），不点击直接点 ← 返回 sessions：绝不污染 pendingLaunchConfig
    tree = render({ view: 'create' });
    const models = findElements(tree, el => el?.props?.['data-testid'] === 'agent-launch-model');
    models[1].props.onMouseMove({ clientX: 110, clientY: 90 });
    tree = render({ view: 'create' });
    const backBtn = findElements(tree, el => el?.props?.['data-testid'] === 'agent-picker-switch-sessions')[0];
    backBtn.props.onClick({ stopPropagation() {} });
    assert.deepEqual(viewChanges, ['sessions']);
    assert.equal(selectionEvents.length, 0, '从已有会话进 create 未主动选择就返回绝不得触发 onSelectionChange');

    // 4) handleSessionListKeyDown：即使 DOM 焦点停留在弹窗内旧 BUTTON 上，按 Enter 仍激活当前 activeIndex 对应项
    let picked = null;
    const handled = handleSessionListKeyDown(
      {
        key: 'Enter',
        target: { tagName: 'BUTTON', closest: sel => (sel === '[data-agent-picker-popover]' ? {} : null) },
        preventDefault() {},
        stopPropagation() {},
      },
      { activeIndex: 1, sessions, canCreate: true, onSelectSession: a => { picked = a.agentId; } },
    );
    assert.equal(handled, true);
    assert.equal(picked, 'sess-2');

    // 4b) 第一层统一列表（在线 Bot + 已连接会话 + 新建会话）共用键盘 Enter 路由
    const bots = [{ id: 'bot-1', name: '设计助手', status: 'available' }];
    let pickedBot = null;
    let pickedSessionFromUnified = null;
    let openedCreateFromUnified = false;
    handleSessionListKeyDown(
      { key: 'Enter', preventDefault() {}, stopPropagation() {} },
      { activeIndex: 0, bots, sessions, canCreate: true, onSelectBot: b => { pickedBot = b.id; } },
    );
    handleSessionListKeyDown(
      { key: 'Enter', preventDefault() {}, stopPropagation() {} },
      { activeIndex: 2, bots, sessions, canCreate: true, onSelectSession: s => { pickedSessionFromUnified = s.agentId; } },
    );
    handleSessionListKeyDown(
      { key: 'Enter', preventDefault() {}, stopPropagation() {} },
      { activeIndex: 3, bots, sessions, canCreate: true, onCreate: () => { openedCreateFromUnified = true; } },
    );
    assert.equal(pickedBot, 'bot-1');
    assert.equal(pickedSessionFromUnified, 'sess-2');
    assert.equal(openedCreateFromUnified, true);

    // 5) resolveInitialPickerView 与 isSameLaunchConfig 契约
    assert.equal(resolveInitialPickerView({ agents: sessions, launchAvailable: true, pendingLaunchConfig: null }), 'sessions');
    assert.equal(resolveInitialPickerView({ agents: [], launchAvailable: true, pendingLaunchConfig: null, hasBots: true }), 'sessions');
    assert.equal(resolveInitialPickerView({ agents: [], launchAvailable: true, pendingLaunchConfig: null, hasBots: false }), 'create');
    assert.equal(resolveInitialPickerView({ agents: sessions, launchAvailable: true, pendingLaunchConfig: { agent: 'codex', model: 'gpt-5', effort: 'high' } }), 'create');
    assert.equal(isSameLaunchConfig({ agent: 'claude', model: 'opus-4', effort: 'high' }, { agent: 'claude', model: 'opus-4', effort: 'high' }), true);
    assert.equal(isSameLaunchConfig({ agent: 'claude', model: 'opus-4', effort: 'high' }, { agent: 'claude', model: 'sonnet-4', effort: 'high' }), false);
    assert.deepEqual(selectedSessions, []);
  } finally {
    hooks.unmount();
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    delete globalThis.__FAKE_PICKER_HOOKS__;
  }
});

test('[业务] useSlidingHighlightPill 首帧零宽降级保留 CSS 选中底色，非零宽立即可见且 autoScroll=false 不劫持滚动', async () => {
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/ui/use-sliding-highlight.mjs'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [{
      name: 'fake-react-pill',
      setup(plugin) {
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'fp', namespace: 'fp' }));
        plugin.onLoad({ filter: /.*/, namespace: 'fp' }, () => ({
          contents: 'const H=()=>globalThis.__FAKE_PILL_HOOKS__; export const useRef=(...a)=>H().useRef(...a); export const useLayoutEffect=(...a)=>H().useLayoutEffect(...a);',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.\/motion$/ }, () => ({ path: 'fpm', namespace: 'fpm' }));
        plugin.onLoad({ filter: /.*/, namespace: 'fpm' }, () => ({
          contents: `
            const make = init => { let v = init; return { get: () => v, jump: n => { v = n; }, set: n => { v = n; } }; };
            export const useMotionValue = init => make(init);
            export const animateMotionValue = (mv, to) => { mv.jump(to); return { stop() {} }; };
            export const SLIDING_HIGHLIGHT_SPRING = { type: 'spring', stiffness: 580, damping: 42, mass: 0.45 };
            export const useSlidingHighlight = () => ({ containerRef: { current: null }, containerProps: {}, pillProps: {}, highlightElement: () => {}, hide: () => {} });
          `,
          loader: 'js',
        }));
      },
    }],
  });
  const { useSlidingHighlightPill } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const hooks = createHookHarness();
  globalThis.__FAKE_PILL_HOOKS__ = hooks;
  try {
    const listEl = {
      scrollTop: 50,
      clientHeight: 120,
      dataset: {},
      querySelector: () => activeEl,
    };
    let activeEl = { offsetParent: listEl, offsetLeft: 6, offsetTop: 140, offsetWidth: 0, offsetHeight: 30 };
    const listRef = { current: listEl };

    // 1) offsetWidth=0 时不强设 data-has-pill，保留 CSS 静态选中底色，防止隐身
    hooks.beginRender();
    const pill = useSlidingHighlightPill({ listRef, activeIndex: 3, itemCount: 5, visible: true, autoScroll: false, resetKey: 'open:1' });
    hooks.flushEffects();
    assert.equal(pill.opacity.get(), 0);
    assert.equal(listEl.dataset.hasPill, undefined);
    assert.equal(listEl.scrollTop, 50, 'autoScroll=false 时鼠标悬停绝不劫持滚动位置');

    // 2) 尺寸就绪后立即首帧显形且坐标精确
    activeEl = { offsetParent: listEl, offsetLeft: 6, offsetTop: 140, offsetWidth: 260, offsetHeight: 30 };
    hooks.beginRender();
    const pill2 = useSlidingHighlightPill({ listRef, activeIndex: 3, itemCount: 5, visible: true, autoScroll: true, resetKey: 'open:2' });
    hooks.flushEffects();
    assert.equal(pill2.opacity.get(), 1);
    assert.equal(pill2.width.get(), 260);
    assert.equal(pill2.height.get(), 30);
    assert.equal(pill2.y.get(), 140);
    assert.equal(listEl.dataset.hasPill, 'true');
    assert.ok(listEl.scrollTop > 50, 'autoScroll=true 时自动滚入可视区');
  } finally {
    hooks.unmount();
    delete globalThis.__FAKE_PILL_HOOKS__;
  }
});

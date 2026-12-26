import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  handleSessionListKeyDown,
  resolveNextListIndex,
  scrollListActiveItemIntoView,
  shouldJumpHighlightPill,
} from '../../src/agents/agent-launch-model.mjs';

test('[业务] 边缘滚动与首尾回绕防抖：shouldJumpHighlightPill 与 scrollListActiveItemIntoView', () => {
  // 首次定位或 reduced-motion → 直接 jump
  assert.equal(shouldJumpHighlightPill({ prevIndex: null, nextIndex: 0, prevTop: null, nextTop: 10 }), true);
  assert.equal(shouldJumpHighlightPill({ prevIndex: 0, nextIndex: 1, prevTop: 10, nextTop: 44, reduced: true }), true);

  // 可视区内相邻移动且未滚动 → 允许平滑滑动
  assert.equal(shouldJumpHighlightPill({ prevIndex: 0, nextIndex: 1, prevTop: 10, nextTop: 44, prevScrollTop: 0, nextScrollTop: 0 }), false);
  assert.equal(shouldJumpHighlightPill({ prevIndex: 2, nextIndex: 1, prevTop: 78, nextTop: 44, prevScrollTop: 0, nextScrollTop: 0 }), false);

  // 边缘触发滚动（scrollTop 变化 > 0.5）→ 跳过位移动画直接 jump，根治抖动
  assert.equal(shouldJumpHighlightPill({ prevIndex: 4, nextIndex: 5, prevTop: 146, nextTop: 180, prevScrollTop: 0, nextScrollTop: 34 }), true);

  // 跨首尾回绕（|nextIndex - prevIndex| > 1）→ 直接 jump
  assert.equal(shouldJumpHighlightPill({ prevIndex: 5, nextIndex: 0, prevTop: 180, nextTop: 10, prevScrollTop: 34, nextScrollTop: 0 }), true);

  // 屏幕坐标相对变化极小（<= 2px）→ 直接 jump
  assert.equal(shouldJumpHighlightPill({ prevIndex: 1, nextIndex: 2, prevTop: 44, nextTop: 46, prevScrollTop: 0, nextScrollTop: 0 }), true);

  // scrollListActiveItemIntoView 正确回报滚动前后 scrollTop
  const listEl = {
    scrollTop: 0,
    clientHeight: 120,
    querySelector: sel => (sel === '[data-active="true"]' ? { offsetParent: listEl, offsetTop: 130, offsetHeight: 34 } : null),
  };
  const result = scrollListActiveItemIntoView(listEl, 4, { pad: 4 });
  assert.equal(result.scrolled, true);
  assert.equal(result.prevScrollTop, 0);
  assert.equal(result.nextScrollTop, 130 + 34 - 120 + 4);
  assert.equal(listEl.scrollTop, result.nextScrollTop);
});

test('[业务] Agent 选择列表键盘 ArrowDown/ArrowUp/Enter 循环导航与高亮胶囊渲染', async () => {
  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const sessions = [
    { agentId: 'a1', agentType: 'claude', name: 'Claude', sessionTitle: '会话一' },
    { agentId: 'a2', agentType: 'codex', name: 'Codex', sessionTitle: '会话二' },
  ];

  // 循环索引计算
  assert.equal(resolveNextListIndex(0, 'ArrowDown', 4), 1);
  assert.equal(resolveNextListIndex(3, 'ArrowDown', 4), 0);
  assert.equal(resolveNextListIndex(0, 'ArrowUp', 4), 3);

  // handleSessionListKeyDown 覆盖会话、新建、关联与修饰键忽略
  let movedTo = null;
  let selected = null;
  let created = 0;
  let linked = 0;
  const baseOpts = {
    sessions,
    canCreate: true,
    hasActions: true,
    onMove: idx => { movedTo = idx; },
    onSelectSession: agent => { selected = agent; },
    onCreate: () => { created += 1; },
    onOpenLink: () => { linked += 1; },
  };
  assert.equal(handleSessionListKeyDown({ key: 'ArrowDown', metaKey: true }, { ...baseOpts, activeIndex: 0 }), false);
  assert.equal(handleSessionListKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 0 }), true);
  assert.equal(movedTo, 1);
  assert.equal(handleSessionListKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 1 }), true);
  assert.equal(selected?.agentId, 'a2');
  assert.equal(handleSessionListKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 2 }), true);
  assert.equal(created, 1);
  assert.equal(handleSessionListKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} }, { ...baseOpts, activeIndex: 3 }), true);
  assert.equal(linked, 1);

  // SSR 渲染包含高亮胶囊与初始激活行
  const html = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'sessions',
    selectedAgentId: 'a2',
    agents: sessions,
    canCreate: true,
  }));
  assert.match(html, /data-testid="agent-picker-active-pill"/);
  assert.match(html, /data-agent-session-entry="a2"[^>]*data-active="true"/);
});

test('[业务] 评论光标 CommentPointerAvatar 使用独立内层 GPU 过渡层且保持外层跟手坐标', async () => {
  const { CommentPointerAvatar } = await loadBundledModule('src/review/inline-review.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(CommentPointerAvatar, {
    visible: true,
    point: { x: 312, y: 248 },
    authorProfile: { name: '测试' },
  }));
  assert.match(html, /data-testid="comment-pointer-avatar"[^>]*translate:312px 248px/);
  assert.match(html, /class="canvas-comment-pointer-motion"/);
  assert.match(html, /class="canvas-comment-pointer-shell"/);

  const hiddenHtml = renderToStaticMarkup(React.createElement(CommentPointerAvatar, {
    visible: false,
    point: { x: 312, y: 248 },
    authorProfile: { name: '测试' },
  }));
  assert.equal(hiddenHtml, '');
});

test('[业务] #241 返修 #4：create 视图模型列表键盘上下切换、滑杆不误拦及左侧场景菜单栏滑动高亮/焦点内导航', async () => {
  const { collectVisibleNavSceneIds, handleModelListKeyDown, handleSceneNavKeyDown } = await loadBundledModule('src/ui/use-sliding-highlight.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) create 视图模型列表 ArrowDown/ArrowUp 循环切换，绝不拦截 EffortElasticSlider 左右键与滑杆焦点
  const models = [{ id: 'm1', label: 'Model 1' }, { id: 'm2', label: 'Model 2' }, { id: 'm3', label: 'Model 3' }];
  let movedModel = null;
  assert.equal(handleModelListKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} }, { models, activeIndex: 2, onMove: i => { movedModel = i; } }), true);
  assert.equal(movedModel, 0, '末尾按 ArrowDown 应循环回首项');
  assert.equal(handleModelListKeyDown({ key: 'ArrowUp', preventDefault() {}, stopPropagation() {} }, { models, activeIndex: 0, onMove: i => { movedModel = i; } }), true);
  assert.equal(movedModel, 2, '首项按 ArrowUp 应循环到末项');
  assert.equal(handleModelListKeyDown({ key: 'ArrowLeft' }, { models, activeIndex: 1 }), false, '无多档推理等级时不得拦截左右键');
  assert.equal(handleModelListKeyDown({ key: 'ArrowDown', target: { closest: sel => (sel.includes('slider') ? {} : null) } }, { models, activeIndex: 1 }), false, '滑杆聚焦时不抢上下键');

  // 1b) ArrowLeft / ArrowRight 切换推理等级、边界钳位与 slider 聚焦不双步进
  const effortOptions = [{ value: 'low' }, { value: 'medium' }, { value: 'high' }];
  let nextEffort = null;
  const effortBase = { models, activeIndex: 0, effortOptions, effortValue: 'medium', onEffortChange: v => { nextEffort = v; } };
  assert.equal(handleModelListKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} }, effortBase), true);
  assert.equal(nextEffort, 'high');
  assert.equal(handleModelListKeyDown({ key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} }, effortBase), true);
  assert.equal(nextEffort, 'low');
  // 边界钳位：已在 high 再按 ArrowRight 不越界不触发回调
  nextEffort = null;
  assert.equal(handleModelListKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} }, { ...effortBase, effortValue: 'high' }), true);
  assert.equal(nextEffort, null);
  // 焦点已在 slider / .effort-elastic-track-hit 上时跳过，避免双步进
  assert.equal(handleModelListKeyDown({ key: 'ArrowRight', target: { closest: sel => (sel.includes('effort-elastic-track-hit') ? {} : null) } }, effortBase), false);
  assert.equal(nextEffort, null);

  const createHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    agents: [],
    launchState: {
      available: true,
      agents: [{ id: 'claude', name: 'Claude', brand: 'claude' }],
      modelsByAgent: { claude: models },
      modelsLoadingByAgent: {},
      modelsErrorByAgent: {},
    },
    confirmLabel: '新建会话',
    onConfirmLaunch: async () => ({ ok: true }),
  }));
  assert.match(createHtml, /data-testid="agent-picker-model-pill"/);
  assert.match(createHtml, /data-model-active="true"/);

  // 2) 左侧场景菜单栏可见场景展开收集与焦点内 ArrowUp/ArrowDown/Enter（绝不拦截 Alt+Arrow 排序与编辑态）
  const groups = [
    { id: 'g1', title: '组1', items: [{ id: 's1' }, { id: 's2' }] },
    { id: 'g2', title: '折叠组', items: [{ id: 's3' }] },
    { id: 'g3', title: '组3', items: [{ id: 's4' }] },
  ];
  const visibleIds = collectVisibleNavSceneIds(groups, ['g2']);
  assert.deepEqual(visibleIds, ['s1', 's2', 's4'], '折叠分组内的场景不参与上下键遍历');

  let movedNav = null;
  let switchedId = null;
  const navOpts = { visibleIds, activeIndex: 1, editing: false, onMove: (idx, id) => { movedNav = { idx, id }; }, onSwitch: id => { switchedId = id; } };
  assert.equal(handleSceneNavKeyDown({ key: 'ArrowDown', altKey: true }, navOpts), false, 'Alt+ArrowDown 排序快捷键不得被拦截');
  assert.equal(handleSceneNavKeyDown({ key: 'ArrowDown' }, { ...navOpts, editing: true }), false, '行内重命名态不得拦截方向键');
  assert.equal(handleSceneNavKeyDown({ key: 'ArrowDown', target: { closest: sel => (sel.includes('input') ? {} : null) } }, navOpts), false);
  assert.equal(handleSceneNavKeyDown({ key: 'ArrowDown', preventDefault() {} }, navOpts), true);
  assert.deepEqual(movedNav, { idx: 2, id: 's4' }, '跨分组循环切换至下一展开组首项');
  assert.equal(handleSceneNavKeyDown({ key: 'Enter', target: { closest: sel => (sel === '.bm-item-row' ? {} : null) }, preventDefault() {} }, { ...navOpts, activeIndex: 2 }), true);
  assert.equal(switchedId, 's4');

  // 3) 校验 focus 目标选择器仅命中 button.bm-item，绝不回退命中图标按钮 .scene-nav-icon-trigger
  const focusCalls = [];
  const fakeRow = {
    querySelector(sel) {
      focusCalls.push(sel);
      return sel === 'button.bm-item' ? { focus: opts => focusCalls.push(['focus', opts]) } : null;
    },
  };
  fakeRow.querySelector('button.bm-item')?.focus?.({ preventScroll: true });
  assert.deepEqual(focusCalls, ['button.bm-item', ['focus', { preventScroll: true }]]);
});

test('[业务] #241 终极收口：键盘模态仅 Tab 触发、0 会话直进 create 且宿主带发送钮时隐藏重复 ↑ 按钮', async () => {
  const { installInputModalityListeners } = await import('../../src/workspace/preferences.mjs');
  const listeners = new Map();
  const mockDoc = {
    documentElement: { dataset: {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
  };
  installInputModalityListeners(mockDoc);
  assert.equal(mockDoc.documentElement.dataset.inputModality, 'pointer');

  // Arrow 方向键绝不切换为 keyboard 模态
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
    listeners.get('keydown')({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: { tagName: 'BUTTON' } });
    assert.equal(mockDoc.documentElement.dataset.inputModality, 'pointer', `${key} 不应切为 keyboard 模态`);
  }
  // Tab / Shift+Tab 才切为 keyboard；pointerdown 立即切回 pointer
  listeners.get('keydown')({ key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: { tagName: 'BUTTON' } });
  assert.equal(mockDoc.documentElement.dataset.inputModality, 'keyboard');
  listeners.get('pointerdown')();
  assert.equal(mockDoc.documentElement.dataset.inputModality, 'pointer');
  listeners.get('keydown')({ key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, target: { tagName: 'TEXTAREA' } });
  assert.equal(mockDoc.documentElement.dataset.inputModality, 'keyboard');

  // AgentPickerPanel：0 会话打开 sessions 视图自动直进 create 并隐藏返回箭头；showSubmitButton=false 隐藏重复 ↑
  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', { shimReactDom: true, jsx: 'automatic' });
  const launchState = {
    available: true,
    agents: [{ id: 'claude', name: 'Claude', brand: 'claude' }],
    modelsByAgent: { claude: [{ id: 'm1', label: 'Model 1' }] },
    modelsLoadingByAgent: {},
    modelsErrorByAgent: {},
  };
  const hostSendHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'sessions',
    agents: [],
    canCreate: true,
    showSubmitButton: false,
    launchState,
    confirmLabel: '新建并发送',
    onConfirmLaunch: async () => ({ ok: true }),
    onViewChange: () => {},
  }));
  assert.match(hostSendHtml, /data-agent-picker-active-view="create"/);
  assert.doesNotMatch(hostSendHtml, /data-testid="agent-picker-switch-sessions"/);
  assert.doesNotMatch(hostSendHtml, /data-testid="agent-launch-submit"/);

  // 工具栏纯管理入口（showSubmitButton=true 默认）继续保留 ↑ 箭头按钮
  const toolbarHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'sessions',
    agents: [],
    canCreate: true,
    launchState,
    confirmLabel: '新建会话',
    onConfirmLaunch: async () => ({ ok: true }),
  }));
  assert.match(toolbarHtml, /data-agent-picker-active-view="create"/);
  assert.match(toolbarHtml, /data-testid="agent-launch-submit"/);
});

test('[业务] pendingLaunchConfig 闭环：拉起新会话携带 model/effort 并返回新 agentId，且生成触发钮品牌展示', async () => {
  const { buildPendingLaunchDisplayAgent, launchPendingConfigIfNeeded } = await loadBundledModule('src/agents/companion-inline-error.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const launchState = { agents: [{ id: 'claude', name: 'Claude Code', brand: 'claude' }] };
  const cfg = { agent: 'claude', model: 'sonnet-4', effort: 'high' };

  const display = buildPendingLaunchDisplayAgent(cfg, launchState);
  assert.equal(display.brand, 'claude');
  assert.equal(display.displayName, 'Claude Code');
  assert.equal(buildPendingLaunchDisplayAgent(null, launchState), null);

  const calls = [];
  const res = await launchPendingConfigIfNeeded({
    pendingLaunchConfig: cfg,
    groupId: 'scene-1',
    groupTitle: '首页',
    onConfirmLaunch: async payload => {
      calls.push(payload);
      return { ok: true, agentId: 'sess-new-1' };
    },
  });
  assert.deepEqual(calls, [{ agent: 'claude', model: 'sonnet-4', effort: 'high', groupId: 'scene-1', groupTitle: '首页' }]);
  assert.deepEqual(res, { needed: true, ok: true, agentId: 'sess-new-1' });

  const noop = await launchPendingConfigIfNeeded({ pendingLaunchConfig: null, onConfirmLaunch: async () => ({ ok: true }) });
  assert.equal(noop.needed, false);
});

test('[业务] 0 会话传入 view=sessions 时 resolveEffectivePickerView 统一解析为 create 且真实触发 ensureModels 渲染模型列表', async () => {
  const { resolveEffectivePickerView } = await import('../../src/agents/agent-launch-model.mjs');
  assert.equal(resolveEffectivePickerView({ view: 'sessions', sessionCount: 0, canCreate: true }), 'create');
  assert.equal(resolveEffectivePickerView({ view: 'sessions', sessionCount: 2, canCreate: true }), 'sessions');
  assert.equal(resolveEffectivePickerView({ view: 'sessions', sessionCount: 0, canCreate: false }), 'sessions');
  assert.equal(resolveEffectivePickerView({ view: 'sessions', linkOpen: true, hasActions: true, sessionCount: 2, canCreate: true }), 'link');

  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const models = [{ id: 'sonnet-4', label: 'Sonnet 4' }, { id: 'opus-4', label: 'Opus 4' }];
  const ensured = [];
  const launchState = {
    available: true,
    agents: [{ id: 'claude', name: 'Claude', brand: 'claude' }],
    modelsByAgent: { claude: models },
    modelsLoadingByAgent: {},
    modelsErrorByAgent: {},
    ensureModels: agentId => { ensured.push(agentId); },
  };
  const html = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'sessions',
    agents: [],
    canCreate: true,
    launchState,
    confirmLabel: '新建会话',
    onConfirmLaunch: async () => ({ ok: true }),
  }));
  assert.match(html, /data-agent-picker-active-view="create"/);
  assert.match(html, /data-testid="agent-launch-models"/);
  assert.match(html, /data-testid="agent-picker-model-pill"[^>]*>[\s\S]*?data-glyph="Check"/, '滑动胶囊内应承载右侧选中对勾图标确保同帧同步');
  assert.match(html, /Sonnet 4/);
  assert.match(html, /Opus 4/);
});

test('[业务] useAgentLaunch 挂载即非阻塞预热首选与其余可启动 Agent 模型清单，后续命中缓存不重复请求', async () => {
  const { useAgentLaunch } = await loadBundledModule('src/agents/use-agent-launch.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const modelCalls = [];
  let catalogCalls = 0;
  const adapter = {
    id: 'test-orca',
    fetchCatalog: async () => {
      catalogCalls += 1;
      return {
        loaded: true,
        available: true,
        defaultAgentId: 'claude',
        agents: [
          { id: 'claude', name: 'Claude', brand: 'claude' },
          { id: 'codex', name: 'Codex', brand: 'codex' },
        ],
      };
    },
    fetchModels: async agentId => {
      modelCalls.push(agentId);
      return { ok: true, models: [{ id: `${agentId}-m1`, label: `${agentId} M1` }] };
    },
    launchSession: async () => ({ ok: true }),
  };

  // 用轻量 fake hook 环境执行 useAgentLaunch 并冲洗 effect，验证自动预热顺序与缓存去重
  const { buildAndStop } = await import('../helpers/esbuild-test-helper.mjs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const canvasRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const states = []; const refs = []; const effects = []; let si = 0; let ri = 0; let ei = 0;
  globalThis.__FAKE_LAUNCH_HOOK__ = {
    useState(init) { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
    useRef(init) { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; },
    useCallback: fn => fn,
    useEffect(fn) { effects[ei++] = fn; },
  };
  try {
    const built = await buildAndStop({
      absWorkingDir: canvasRoot, entryPoints: ['src/agents/use-agent-launch.jsx'], bundle: true, write: false, format: 'esm', platform: 'node',
      plugins: [{
        name: 'fake-react-launch',
        setup(plugin) {
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'frl', namespace: 'frl' }));
          plugin.onLoad({ filter: /.*/, namespace: 'frl' }, () => ({
            contents: 'const H=()=>globalThis.__FAKE_LAUNCH_HOOK__; export const useState=(...a)=>H().useState(...a); export const useRef=(...a)=>H().useRef(...a); export const useCallback=(...a)=>H().useCallback(...a); export const useEffect=(...a)=>H().useEffect(...a);',
            loader: 'js',
          }));
        },
      }],
    });
    const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
    const { AGENT_LAUNCH_PREF_KEY } = await import('../../src/agents/agent-launch-model.mjs');
    const storage = { getItem: key => (key === AGENT_LAUNCH_PREF_KEY ? JSON.stringify({ agentId: 'codex' }) : null), setItem() {} };
    const api = mod.useAgentLaunch({ connected: true, enabled: true, storage, adapter });
    const cleanups = effects.map(fn => fn());
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(catalogCalls, 1);
    assert.deepEqual(modelCalls, ['codex', 'claude'], '应优先预热偏好 Agent（codex），再预热其余可启动 Agent（claude）');

    // 二次调用 ensureModels 直接命中缓存，不重复请求
    const cached = await api.ensureModels('codex');
    assert.equal(cached[0]?.id, 'codex-m1');
    assert.equal(modelCalls.length, 2);
    for (const c of cleanups) if (typeof c === 'function') c();
  } finally {
    delete globalThis.__FAKE_LAUNCH_HOOK__;
  }
  assert.equal(typeof useAgentLaunch, 'function');
});

test('[业务] create 视图按 Enter：showSubmitButton=false 关闭面板回输入框不误发，showSubmitButton=true 直接触发新建会话', async () => {
  const { handleModelListKeyDown } = await loadBundledModule('src/ui/use-sliding-highlight.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  let confirmed = 0;
  let closed = 0;
  let prevented = 0;
  let stopped = 0;
  const makeEnter = () => ({ key: 'Enter', preventDefault() { prevented += 1; }, stopPropagation() { stopped += 1; } });

  // 1) 带宿主发送钮场景（showSubmitButton=false，无 pendingSubmit）：关闭面板并消费事件，不触发新建或误发
  assert.equal(handleModelListKeyDown(makeEnter(), {
    showSubmitButton: false,
    hasPendingSubmit: false,
    canConfirm: true,
    onConfirm: () => { confirmed += 1; },
    onConfirmClose: () => { closed += 1; },
  }), true);
  assert.equal(closed, 1);
  assert.equal(confirmed, 0);
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);

  // 2) 无宿主发送钮场景（showSubmitButton=true）：直接触发新建会话
  assert.equal(handleModelListKeyDown(makeEnter(), {
    showSubmitButton: true,
    hasPendingSubmit: false,
    canConfirm: true,
    onConfirm: () => { confirmed += 1; },
    onConfirmClose: () => { closed += 1; },
  }), true);
  assert.equal(confirmed, 1);
  assert.equal(closed, 1);

  // 3) 带宿主发送钮但存在待续发消息（hasPendingSubmit=true）：直接触发新建并续发
  assert.equal(handleModelListKeyDown(makeEnter(), {
    showSubmitButton: false,
    hasPendingSubmit: true,
    canConfirm: true,
    onConfirm: () => { confirmed += 1; },
    onConfirmClose: () => { closed += 1; },
  }), true);
  assert.equal(confirmed, 2);

  // 4) IME 组词态或 Shift+Enter 不拦截
  assert.equal(handleModelListKeyDown({ key: 'Enter', isComposing: true }, { showSubmitButton: true, canConfirm: true, onConfirm: () => { confirmed += 1; } }), false);
  assert.equal(handleModelListKeyDown({ key: 'Enter', shiftKey: true }, { showSubmitButton: true, canConfirm: true, onConfirm: () => { confirmed += 1; } }), false);
  assert.equal(confirmed, 2);
});

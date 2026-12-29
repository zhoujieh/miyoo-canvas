import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldTriggerLoginGuide } from '../../src/workspace/service-login-model.mjs';
import { buildAndStop, canvasRoot, createNodeBundlePlugin } from '../helpers/esbuild-test-helper.mjs';

function createHookRunner() {
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
  const depsChanged = (prev, next) => !prev || !next || prev.length !== next.length || next.some((item, i) => !Object.is(item, prev[i]));
  const dispatcher = {
    useState(initial) {
      const idx = cursor.state++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useRef(initial) {
      const idx = cursor.ref++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useMemo(factory, deps) {
      const idx = cursor.memo++;
      if (!memos[idx] || depsChanged(memos[idx].deps, deps)) memos[idx] = { value: factory(), deps };
      return memos[idx].value;
    },
    useCallback(fn, deps) { return dispatcher.useMemo(() => fn, deps); },
    useEffect(create, deps) {
      const idx = cursor.effect++;
      if (!effects[idx] || depsChanged(effects[idx].deps, deps)) {
        effects[idx] = { create, deps, cleanup: effects[idx]?.cleanup, pending: true };
      }
    },
  };
  return { dispatcher, effects, resetCursor: () => { cursor = { state: 0, ref: 0, memo: 0, effect: 0 }; } };
}

function createControlsStubPlugin(name, extra = '') {
  return {
    name,
    setup(build) {
      build.onResolve({ filter: /^\.\.\/ui\/controls$/ }, () => ({ path: name, namespace: name }));
      build.onLoad({ filter: /.*/, namespace: name }, () => ({
        contents: [
          'import React from "react";',
          'export const Dialog = ({ children, ...props }) => React.createElement("div", props, children);',
          'export const Tooltip = ({ children }) => children;',
          'export const IconButton = ({ icon, label, ...props }) => React.createElement("button", { type: "button", "aria-label": label, ...props }, icon);',
          'export const Button = ({ label, children, className, isDisabled, isLoading, icon, endContent, width, ...props }) => React.createElement("button", { type: "button", className, ...(icon?.props?.name ? { "data-icon": icon.props.name } : {}), ...props }, children ?? label);',
          'export const HStack = ({ children, ...props }) => React.createElement("div", props, children);',
          'export const VStack = ({ children, ...props }) => React.createElement("div", props, children);',
          'export const Text = ({ children, maxLines, ...props }) => React.createElement("span", props, children);',
          'export const TextInput = ({ label, isLabelHidden, value, onChange, ...props }) => React.createElement("input", { "data-label": label, "data-hidden": String(Boolean(isLabelHidden)), value, onChange, ...props });',
          extra,
        ].join('\n'),
        loader: 'js',
      }));
    },
  };
}

test('[鉴权] ServiceLoginModal：弹窗内保存 loginPath 不重载 iframe 且保留 interactedRef 触发关窗刷新', async t => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, open() {} };
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCaf;
  });
  const React = await import('react');
  const result = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/service-login-modal.jsx'],
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [createControlsStubPlugin('stub-modal-state'), createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const runner = createHookRunner();
  const findEl = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) { const hit = findEl(child, pred); if (hit) return hit; }
      return null;
    }
    if (pred(node)) return node;
    return findEl(node.props?.children, pred) || findEl(node.props?.header, pred);
  };
  const renderModal = props => {
    runner.resetCursor();
    const prev = internals.H;
    internals.H = runner.dispatcher;
    try { return mod.ServiceLoginModal(props); } finally { internals.H = prev; }
  };
  const flushEffects = () => {
    for (const entry of runner.effects) {
      if (!entry?.pending) continue;
      entry.pending = false;
      if (typeof entry.cleanup === 'function') entry.cleanup();
      entry.cleanup = entry.create();
    }
  };

  let refreshed = 0;
  const baseProps = {
    service: { id: 'zero', label: '零配置', proxy: true, proxyOrigin: 'http://zero.demo.miyoo.localhost:47699', visitorAuthCapable: true },
    selectedBoard: { id: 'b1', source: { kind: 'url', service: 'zero', path: '/orders' } },
    isPublicReview: false,
    onClose: () => {},
    onFallbackRefresh: () => { refreshed += 1; },
    onSaveLoginConfig: async () => ({ ok: true }),
  };

  const tree1 = renderModal(baseProps);
  flushEffects();
  const iframe1 = findEl(tree1, el => el.props?.['data-testid'] === 'service-login-iframe');
  assert.equal(iframe1.props.src, 'http://zero.demo.miyoo.localhost:47699/orders');
  iframe1.props.onLoad();

  // 模拟弹窗内保存 loginPath 后父层下发新 service 对象
  const tree2 = renderModal({ ...baseProps, service: { ...baseProps.service, loginPath: '/#/login', hasLoggedInCookieCheck: true } });
  flushEffects();
  const iframe2 = findEl(tree2, el => el.props?.['data-testid'] === 'service-login-iframe');
  assert.equal(iframe2.props.src, 'http://zero.demo.miyoo.localhost:47699/orders', '保存 loginPath 不得重载当前 iframe');
  assert.equal(iframe2.key, iframe1.key, '保存 loginPath 不得变更 iframe key');

  // 关窗仍须触发 onFallbackRefresh（interactedRef 未被重置）
  tree2.props.onOpenChange(false);
  assert.equal(refreshed, 1, 'interactedRef 须保留并触发 onFallbackRefresh');

  // 未配 loginPath 但已配 loggedInCookie 的本机服务未登录也触发引导，公网模式抑制
  assert.equal(shouldTriggerLoginGuide({
    service: { id: 'co', proxy: true, proxyOrigin: 'http://co.demo.miyoo.localhost:47699', visitorAuthCapable: true, hasLoggedInCookieCheck: true },
    authState: { hasLoginCookie: false, saw401: false },
    isPublicReview: false,
  }), true);
  assert.equal(shouldTriggerLoginGuide({
    service: { id: 'co', proxy: true, proxyOrigin: 'http://co.demo.miyoo.localhost:47699', visitorAuthCapable: true, hasLoggedInCookieCheck: true },
    authState: { hasLoginCookie: false, saw401: false },
    isPublicReview: true,
  }), false);
});

test('[业务] ServiceLoginFooter 含无障碍隐藏 label 并保存后收起；BoardProperties 登录按钮跨满整行', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const res = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/service-login-footer.jsx'],
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [createControlsStubPlugin('stub-footer'), createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text, 'utf8').toString('base64')}`);
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const runner = createHookRunner();
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
    if (pred(node)) out.push(node);
    return findAll(node.props?.children, pred, out);
  };
  const renderFooter = props => {
    runner.resetCursor();
    const prev = internals.H;
    internals.H = runner.dispatcher;
    try { return mod.ServiceLoginFooter(props); } finally { internals.H = prev; }
  };
  let savedPatch = null;
  const props = {
    service: { id: 'zero', hasLoggedInCookieCheck: false },
    latestRoute: '/login',
    onComplete: () => {},
    onSaveLoginConfig: async (_id, patch) => { savedPatch = patch; return { ok: true }; },
  };
  let tree = renderFooter(props);
  findAll(tree, el => el.props?.['data-testid'] === 'service-login-settings-toggle')[0].props.onClick();
  tree = renderFooter(props);
  const pathInput = findAll(tree, el => el.props?.['data-testid'] === 'service-login-path-input')[0];
  const cookieInput = findAll(tree, el => el.props?.['data-testid'] === 'service-login-cookie-input')[0];
  assert.equal(pathInput.props.label, '登录页路径');
  assert.equal(pathInput.props.isLabelHidden, true);
  assert.equal(cookieInput.props.label, '登录态 Cookie 名');
  assert.equal(cookieInput.props.isLabelHidden, true);

  // 仅修改 Cookie 名并保存，成功后应自动收起高级区
  cookieInput.props.onChange('app_sid');
  tree = renderFooter(props);
  findAll(tree, el => el.props?.['data-testid'] === 'service-login-settings-save')[0].props.onClick();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.deepEqual(savedPatch, { loginPath: null, loggedInCookie: 'app_sid' });
  tree = renderFooter(props);
  assert.equal(findAll(tree, el => el.props?.['data-testid'] === 'service-login-settings-form').length, 0);

  // 真实渲染 BoardProperties，断言登录服务按钮携带 ui-panel-grid-span-2 占满整行
  const bpExtras = [
    'export const Selector = () => null;',
    'export const Switch = () => null;',
    'export const NumberInput = () => null;',
    'export const DropdownMenu = () => null;',
    'export const SegmentedControl = ({ children }) => children;',
    'export const SegmentedControlItem = () => null;',
    'export const Popover = () => null;',
    'export const Slider = () => null;',
    'export const StackItem = ({ children, ...props }) => React.createElement("div", props, children);',
    'export const KbdCombo = () => null;',
    'export const undoKeys = () => [];',
    'export const redoKeys = () => [];',
  ].join('\n');
  const bpRes = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/board/board-properties.jsx'],
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [createControlsStubPlugin('stub-bp', bpExtras), createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const bpMod = await import(`data:text/javascript;base64,${Buffer.from(bpRes.outputFiles[0].text, 'utf8').toString('base64')}`);
  const bpHtml = renderToStaticMarkup(React.createElement(bpMod.BoardProperties, {
    data: {
      scope: 'demo',
      etags: { canvas: 'e1' },
      devices: {},
      runtime: { services: [{ id: 'web', proxy: true, visitorAuthCapable: true }] },
      canvas: { scenes: [{ id: 'b1', title: '首页', source: { kind: 'url', service: 'web', path: '/' } }] },
    },
    id: 'b1',
    boards: new Map([['b1', { id: 'b1', w: 390, h: 844, device: { kind: 'phone', orientation: 'portrait', isPc: false } }]]),
    history: { pending: false, save: async () => ({ ok: true }), report: () => {} },
    canLoginService: () => true,
    onLoginService: () => {},
  }));
  assert.match(bpHtml, /class="ui-panel-grid-span-2"[^>]*data-testid="board-login-service"|data-testid="board-login-service"[^>]*class="ui-panel-grid-span-2"/);
  assert.match(bpHtml, /data-icon="LogIn"[^>]*data-testid="board-login-service"|data-testid="board-login-service"[^>]*data-icon="LogIn"/);
});

test('[业务] ServiceLoginModal：顶栏仅保留新标签与关闭按钮，公网评审底栏仅保留完成刷新按钮', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const res = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/service-login-modal.jsx'],
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [createControlsStubPlugin('stub-modal-dedupe'), createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text, 'utf8').toString('base64')}`);
  const service = {
    id: 'cfg',
    label: '测试服务',
    proxy: true,
    proxyOrigin: 'http://cfg.demo.miyoo.localhost:47699',
    loginPath: '/login',
    visitorAuthCapable: true,
  };
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
    if (pred(node)) out.push(node);
    findAll(node.props?.header, pred, out);
    findAll(node.props?.actions, pred, out);
    return findAll(node.props?.children, pred, out);
  };
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const runner = createHookRunner();
  const renderModal = props => {
    runner.resetCursor();
    const prev = internals.H;
    internals.H = runner.dispatcher;
    try { return mod.ServiceLoginModal(props); } finally { internals.H = prev; }
  };

  for (const isPublicReview of [false, true]) {
    const tree = renderModal({
      service,
      isPublicReview,
      onSaveLoginConfig: isPublicReview ? null : async () => ({ ok: true }),
    });
    const header = findAll(tree, el => el.props && 'actions' in el.props)[0];
    const headerActionIds = findAll(header.props.actions, el => el.props?.['data-testid']).map(el => el.props['data-testid']);
    assert.deepEqual(headerActionIds, ['service-login-open-tab', 'service-login-close']);
  }

  const publicHtml = renderToStaticMarkup(React.createElement(mod.ServiceLoginModal, {
    service,
    isPublicReview: true,
    onSaveLoginConfig: null,
  }));
  assert.doesNotMatch(publicHtml, /service-login-done-refresh/);
  assert.doesNotMatch(publicHtml, /service-login-refresh/);
  assert.match(publicHtml, /service-login-open-tab/);
  assert.match(publicHtml, /service-login-close/);
  assert.match(publicHtml, /service-login-footer-refresh/);
  assert.doesNotMatch(publicHtml, /service-login-settings-toggle/);
  assert.doesNotMatch(publicHtml, /service-login-remember-banner/);
  assert.doesNotMatch(publicHtml, /service-login-settings-form/);
});

test('[业务] 服务登录入口统一使用 LogIn 图标且 icons 保留 LockKeyhole', async () => {
  const React = await import('react');
  const iconsRes = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/ui/icons.jsx'],
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const iconsMod = await import(`data:text/javascript;base64,${Buffer.from(iconsRes.outputFiles[0].text, 'utf8').toString('base64')}`);
  assert.ok(iconsMod.icons.LockKeyhole, 'icons.LockKeyhole 必须保留供 scene-nav-icons 使用');
  assert.equal(iconsMod.icons.LogIn, undefined, 'LogIn 仅置于 uiOnlyIcons，避免污染 tab iconNames');
  const loginGlyph = iconsMod.Glyph({ name: 'LogIn', size: 14 });
  assert.equal(loginGlyph.props['data-glyph'], 'LogIn', 'Glyph 应静态命中 uiOnlyIcons.LogIn');

  const hookRes = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/use-service-login.jsx'],
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const hookMod = await import(`data:text/javascript;base64,${Buffer.from(hookRes.outputFiles[0].text, 'utf8').toString('base64')}`);
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const renderHook = runtimeServices => {
    const runner = createHookRunner();
    const prev = internals.H;
    internals.H = runner.dispatcher;
    try {
      return hookMod.useServiceLogin({
        scope: 'demo',
        runtimeServices,
        allBoards: new Map(),
        bridges: { get: () => null, subscribe: () => () => {} },
        refreshScene: async () => {},
      });
    } finally {
      internals.H = prev;
    }
  };

  const s1 = { id: 'web', label: 'Web', proxy: true, proxyOrigin: 'http://web.demo.miyoo.localhost:47699', loginPath: '/login' };
  const s2 = { id: 'admin', label: 'Admin', proxy: true, proxyOrigin: 'http://admin.demo.miyoo.localhost:47699', loginPath: '/login' };

  const single = renderHook([s1]);
  assert.equal(single.headerAction.props.children.props.icon, 'LogIn');

  const multi = renderHook([s1, s2]);
  const triggerTooltip = multi.headerAction.props.renderTrigger({ ref: null });
  assert.equal(triggerTooltip.props.children.props.icon, 'LogIn');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  collectServiceBoardIds,
  emitBoardAuthRequired,
  fetchServiceAuthState,
  getLoginableServices,
  hasSeenLoginGuide,
  isVisitorLoginBoard,
  markLoginGuideSeen,
  parseLoginFrameContextMessage,
  shouldAutoCloseLogin,
  shouldTriggerLoginGuide,
  subscribeBoardAuthRequired,
} from '../../src/workspace/service-login-model.mjs';
import { buildAndStop, canvasRoot, createNodeBundlePlugin, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
    removeItem: key => map.delete(key),
  };
}

test('[隔离] service-login-model：getLoginableServices 排除 scenario-only、直连与非法路径', () => {
  const services = [
    { id: 'ok', proxy: true, proxyOrigin: 'https://p--ok--demo.example.com', loginPath: '/login', hasLoggedInCookieCheck: true },
    { id: 'locked', proxy: true, proxyOrigin: 'https://p--locked--demo.example.com', loginPath: '/login', credentialMode: 'scenario-only' },
    { id: 'direct', proxy: false, proxyOrigin: null, loginPath: '/login' },
    { id: 'no-path', proxy: true, proxyOrigin: 'https://p--no--demo.example.com' },
    { id: 'bad-path', proxy: true, proxyOrigin: 'https://p--bad--demo.example.com', loginPath: '//evil.example/login' },
  ];
  assert.deepEqual(getLoginableServices(services).map(s => s.id), ['ok']);
});

test('[业务] service-login-model：聚光灯首次引导按 scope + serviceId 去重并在未登录或 401 时触发', () => {
  const storage = createMemoryStorage();
  const service = { id: 'web', proxy: true, proxyOrigin: 'https://p--web--demo.example.com', loginPath: '/login' };

  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: true, saw401: false }, seen: false }), false);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: null, saw401: false }, seen: false }), false);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: false, saw401: false }, seen: false }), true);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: null, saw401: true }, seen: false }), true);

  assert.equal(hasSeenLoginGuide(storage, 'scope-a', 'web'), false);
  markLoginGuideSeen(storage, 'scope-a', 'web');
  assert.equal(hasSeenLoginGuide(storage, 'scope-a', 'web'), true);
  assert.equal(hasSeenLoginGuide(storage, 'scope-b', 'web'), false);
  assert.equal(hasSeenLoginGuide(storage, 'scope-a', 'other'), false);
  assert.equal(shouldTriggerLoginGuide({ service, authState: { hasLoginCookie: false, saw401: true }, seen: true }), false);
});

test('[鉴权] service-login-model：防验证码与残留过期 Cookie 误关窗，仅在跃迁或跳离时完成', () => {
  const withCookieCheck = { id: 'web', loginPath: '/login', hasLoggedInCookieCheck: true };
  // 验证码拉图/滑块产生临时 Cookie 或页面内跳转但未种下目标 Cookie -> 绝不关窗。
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/captcha-step',
    hasLoginCookie: false,
    previousHasLoginCookie: false,
  }), false);
  // 浏览器残留过期旧 Cookie（首轮探测 null -> true 或换账号 true -> true 且仍在 /login）-> 绝不瞬间误关窗。
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/login',
    hasLoginCookie: true,
    previousHasLoginCookie: null,
  }), false);
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/login',
    hasLoginCookie: true,
    previousHasLoginCookie: true,
  }), false);
  // 明确观测到 false -> true 跃迁 -> 自动关窗。
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/login',
    hasLoginCookie: true,
    previousHasLoginCookie: false,
  }), true);
  // 旧 Cookie 覆盖刷新（未经过 false）但路由已真正跳离 /login -> 自动关窗。
  assert.equal(shouldAutoCloseLogin({
    service: withCookieCheck,
    initialLoginPath: '/login',
    currentRoute: '/home',
    hasLoginCookie: true,
    previousHasLoginCookie: true,
  }), true);

  const routeOnly = { id: 'web', loginPath: '/login', hasLoggedInCookieCheck: false };
  // 同页 query/hash 抖动不触发关窗。
  assert.equal(shouldAutoCloseLogin({ service: routeOnly, initialLoginPath: '/login', currentRoute: '/login?captcha=ok', hasLoginCookie: null }), false);
  assert.equal(shouldAutoCloseLogin({ service: routeOnly, initialLoginPath: '/login', currentRoute: '/login#sms', hasLoginCookie: null }), false);
  // 真正跳离登录路径 -> 自动关窗。
  assert.equal(shouldAutoCloseLogin({ service: routeOnly, initialLoginPath: '/login', currentRoute: '/home', hasLoginCookie: null }), true);
  assert.equal(shouldAutoCloseLogin({ service: { id: 'spa', loginPath: '/#/login', hasLoggedInCookieCheck: false }, initialLoginPath: '/#/login', currentRoute: '/#/dashboard', hasLoginCookie: null }), true);
});

test('[隔离] service-login-model：刷新排除 data.identity 画板，探测排除 b-- 隔离子域画板', () => {
  const boards = new Map([
    ['b1', { id: 'b1', source: { kind: 'url', service: 'app' } }],
    ['b2', { id: 'b2', source: { kind: 'url', service: 'other' } }],
    ['b3', { id: 'b3', source: { kind: 'image', src: 'a.png' } }],
    ['b4', { id: 'b4', source: { kind: 'url', service: 'app' }, data: { identity: 'preset-user' } }],
    ['b5', { id: 'b5', source: { kind: 'url', service: 'app' }, data: { mock: 'empty-list' } }],
  ]);
  assert.deepEqual(collectServiceBoardIds(boards, 'app'), ['b1', 'b4', 'b5']);
  assert.deepEqual(collectServiceBoardIds(boards, 'app', { excludeIdentityBoards: true }), ['b1', 'b5']);
  assert.deepEqual(collectServiceBoardIds(boards, 'app', { sharedCookieOnly: true }), ['b1']);
  assert.equal(isVisitorLoginBoard(boards.get('b1'), 'app'), true);
  assert.equal(isVisitorLoginBoard(boards.get('b4'), 'app'), false);
  assert.equal(isVisitorLoginBoard(boards.get('b5'), 'app'), true);

  const bridges = {};
  const received = [];
  const off = subscribeBoardAuthRequired(bridges, id => received.push(id));
  emitBoardAuthRequired(bridges, 'b1');
  off();
  emitBoardAuthRequired(bridges, 'b4');
  assert.deepEqual(received, ['b1']);
});

test('[鉴权] service-login-model：parseLoginFrameContextMessage 放行合法握手并拒绝异常来源/nonce', () => {
  const origin = 'https://p--app--demo.canvas.example.com';
  const boardNonce = '12345678-1234-1234-1234-1234567890ab';
  const nestedNonce = '0123456789abcdef0123456789abcdef0123';

  assert.deepEqual(
    parseLoginFrameContextMessage({ type: BRIDGE_PAGE_TYPES.BOARD_REQUEST, nonce: boardNonce }, origin, origin),
    { nonce: boardNonce, origin, boardHeader: '' },
  );
  assert.deepEqual(
    parseLoginFrameContextMessage({ type: BRIDGE_PAGE_TYPES.NESTED_RELEASE, nonce: nestedNonce }, origin, origin),
    { nonce: nestedNonce, origin, boardHeader: '' },
  );
  assert.equal(
    parseLoginFrameContextMessage({ type: BRIDGE_PAGE_TYPES.BOARD_REQUEST, nonce: boardNonce }, 'https://evil.example', origin),
    null,
  );
  assert.equal(
    parseLoginFrameContextMessage({ type: BRIDGE_PAGE_TYPES.BOARD_REQUEST, nonce: 'bad-nonce' }, origin, origin),
    null,
  );
  assert.equal(
    parseLoginFrameContextMessage({ type: BRIDGE_PAGE_TYPES.NESTED_RELEASE, nonce: boardNonce }, origin, origin),
    null,
  );
});

test('[业务] SpotlightGuide：毛玻璃入场首帧 opacity: 1，退场保留 exit 时长与 ease-in', async () => {
  const { getSpotlightMotionConfig } = await loadBundledModule('src/ui/spotlight-guide.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { MOTION_DURATION, MOTION_EASE } = await loadBundledModule('src/ui/motion/index.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const normal = getSpotlightMotionConfig({ reduced: false });
  assert.equal(normal.bubbleInitial.opacity, 1);
  assert.equal(normal.enterTransition.opacity.duration, 0);
  assert.equal(normal.bubbleExit.opacity, 0);
  assert.equal(normal.bubbleExit.transition.duration, MOTION_DURATION.exit);
  assert.deepEqual(normal.bubbleExit.transition.ease, MOTION_EASE.in);
  assert.equal(normal.ringExit.transition.duration, MOTION_DURATION.exit);

  const reduced = getSpotlightMotionConfig({ reduced: true });
  assert.equal(reduced.bubbleExit.transition.duration, MOTION_DURATION.reduced);
});

test('[鉴权] service-login-model：fetchServiceAuthState 轻量 CORS 探测并静默降级', async () => {
  const calls = [];
  const service = {
    id: 'shop',
    proxy: true,
    proxyOrigin: 'https://p--shop--demo.example.com/',
    loginPath: '/login',
    hasLoggedInCookieCheck: true,
  };
  const okFalse = await fetchServiceAuthState(service, async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ ok: true, hasLoginCookie: false }) };
  });
  assert.deepEqual(okFalse, { hasLoginCookie: false });
  assert.deepEqual(calls, [{
    url: 'https://p--shop--demo.example.com/__miyoo/auth-state',
    init: { credentials: 'include' },
  }]);

  assert.deepEqual(
    await fetchServiceAuthState({ ...service, hasLoggedInCookieCheck: false }, async () => {
      throw new Error('should not fetch');
    }),
    { hasLoginCookie: null },
  );
  assert.deepEqual(
    await fetchServiceAuthState(service, async () => ({ ok: false, json: async () => ({}) })),
    { hasLoginCookie: null },
  );
  assert.deepEqual(
    await fetchServiceAuthState(service, async () => { throw new Error('network error'); }),
    { hasLoginCookie: null },
  );
});

function createHookRunner() {
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let cursor = { state: 0, ref: 0, memo: 0, effect: 0 };

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((item, index) => !Object.is(item, prev[index]));
  }

  const dispatcher = {
    useState(initial) {
      const idx = cursor.state++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      const setState = value => {
        const next = typeof value === 'function' ? value(states[idx]) : value;
        states[idx] = next;
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor.ref++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useMemo(factory, deps) {
      const idx = cursor.memo++;
      const entry = memos[idx];
      if (!entry || depsChanged(entry.deps, deps)) {
        memos[idx] = { value: factory(), deps };
      }
      return memos[idx].value;
    },
    useCallback(fn, deps) {
      return dispatcher.useMemo(() => fn, deps);
    },
    useEffect(create, deps) {
      const idx = cursor.effect++;
      const entry = effects[idx];
      if (!entry || depsChanged(entry.deps, deps)) {
        effects[idx] = { create, deps, cleanup: entry?.cleanup, pending: true };
      }
    },
  };

  return { dispatcher, effects, resetCursor: () => { cursor = { state: 0, ref: 0, memo: 0, effect: 0 }; } };
}

test('[业务] useServiceLogin：概览态直接探测 auth-state 触发引导并在欢迎弹窗期间抑制', async t => {
  const React = await import('react');
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const storage = createMemoryStorage();
  const fetchCalls = [];
  let cookieState = false;
  globalThis.window = { sessionStorage: storage };
  globalThis.requestAnimationFrame = cb => { cb(0); return 0; };
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return { ok: true, json: async () => ({ ok: true, hasLoginCookie: cookieState }) };
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });

  const { useServiceLogin } = await loadBundledModule('src/workspace/use-service-login.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const runner = createHookRunner();
  const renderHook = props => {
    runner.resetCursor();
    const prev = internals.H;
    internals.H = runner.dispatcher;
    try {
      return useServiceLogin(props);
    } finally {
      internals.H = prev;
    }
  };
  const flushEffects = () => {
    for (const entry of runner.effects) {
      if (!entry?.pending) continue;
      entry.pending = false;
      if (typeof entry.cleanup === 'function') entry.cleanup();
      entry.cleanup = entry.create();
    }
  };

  const baseProps = {
    scope: 'shop265',
    runtimeServices: [{
      id: 'shop',
      label: '微购店铺',
      proxy: true,
      proxyOrigin: 'https://p--shop--shop265.example.com',
      loginPath: '/login',
      hasLoggedInCookieCheck: true,
    }],
    allBoards: new Map(),
    bridges: { get: () => null, subscribe: () => () => {} },
    refreshScene: async () => {},
    reviewerEntryOpen: true,
  };

  // 1) 欢迎弹窗开启期间：挂载直接探测 1 次 auth-state，返回 false，但 guideOpen 被抑制为 false。
  let result = renderHook(baseProps);
  flushEffects();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  result = renderHook(baseProps);
  flushEffects();
  assert.deepEqual(fetchCalls, [{
    url: 'https://p--shop--shop265.example.com/__miyoo/auth-state',
    init: { credentials: 'include' },
  }]);
  assert.equal(result.guideOpen, false);

  // 2) 关闭欢迎弹窗：立即触发聚光灯引导（且不重复发起挂载探测）。
  result = renderHook({ ...baseProps, reviewerEntryOpen: false });
  flushEffects();
  result = renderHook({ ...baseProps, reviewerEntryOpen: false });
  assert.equal(result.guideOpen, true);
  assert.equal(fetchCalls.length, 1);

  // 3) 概览态无就绪板时 probeServiceAuth 回退直接 CORS 探测并识别登录成功。
  cookieState = true;
  const probed = await result.probeServiceAuth('shop');
  assert.deepEqual(probed, { hasLoginCookie: true });
  assert.equal(fetchCalls.length, 2);
});

test('[鉴权] useServiceLogin：登录成功清旧代际，刷新后探测登出或 401 递增 authEpoch 并清空残图（#198）', async t => {
  const React = await import('react');
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  let cookieState = true;
  globalThis.window = { localStorage: local, sessionStorage: session };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, hasLoginCookie: cookieState }) });
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const { useServiceLogin } = await loadBundledModule('src/workspace/use-service-login.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const mountHook = props => {
    const runner = createHookRunner();
    const render = (nextProps = props) => {
      runner.resetCursor();
      const prev = internals.H;
      internals.H = runner.dispatcher;
      try {
        return useServiceLogin(nextProps);
      } finally {
        internals.H = prev;
      }
    };
    const flushEffects = () => {
      for (const entry of runner.effects) {
        if (!entry?.pending) continue;
        entry.pending = false;
        if (typeof entry.cleanup === 'function') entry.cleanup();
        entry.cleanup = entry.create();
      }
    };
    return { render, flushEffects };
  };

  const service = {
    id: 'shop',
    label: '微购店铺',
    proxy: true,
    proxyOrigin: 'https://p--shop--shop265.example.com',
    loginPath: '/login',
    hasLoggedInCookieCheck: true,
  };
  const bumpCalls = [];
  const bridges = {
    get: () => null,
    subscribe: () => () => {},
    bumpAuthEpoch: opts => bumpCalls.push(opts),
  };
  const baseProps = {
    scope: 'shop265',
    runtimeServices: [service],
    allBoards: new Map(),
    bridges,
    refreshScene: async () => {},
    reviewerEntryOpen: false,
  };

  // 1) 登录成功：必须以 clearStore: true 切换代际，避免旧代际密文残留，并持久化「曾登录」标记。
  const firstMount = mountHook(baseProps);
  const res = firstMount.render();
  firstMount.flushEffects();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  res.handleLoginSuccess(service);
  assert.deepEqual(bumpCalls, [{ clearStore: true }]);

  // 2) 模拟整页刷新（全新 hook 实例，authByServiceRef 为空）且上游已登出（hasLoginCookie === false）：
  // 首次探测到未登录立即触发 bumpAuthEpoch({ clearStore: true }) 并清除「曾登录」标记。
  cookieState = false;
  bumpCalls.length = 0;
  const afterRefreshLogout = mountHook(baseProps);
  afterRefreshLogout.render();
  afterRefreshLogout.flushEffects();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.deepEqual(bumpCalls, [{ clearStore: true }]);

  // 3) 再次刷新仍处于未登录状态：因标记已清除，不再重复触发 bumpAuthEpoch。
  bumpCalls.length = 0;
  const secondUnauthMount = mountHook(baseProps);
  secondUnauthMount.render();
  secondUnauthMount.flushEffects();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.deepEqual(bumpCalls, []);
});

test('[业务] ServiceLoginModal：PanelShell 透传 service-login-panel-body 类名', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const stubDialogPlugin = {
    name: 'stub-dialog',
    setup(build) {
      build.onResolve({ filter: /^\.\.\/ui\/controls$/ }, () => ({ path: 'stub-controls', namespace: 'stub-controls' }));
      build.onLoad({ filter: /.*/, namespace: 'stub-controls' }, () => ({
        contents: [
          'import React from "react";',
          'export const Dialog = ({ children, className }) => React.createElement("div", { className: `ui-dialog ${className ?? ""}` }, children);',
          'export const Tooltip = ({ children }) => children;',
          'export const IconButton = ({ icon, label, ...props }) => React.createElement("button", { type: "button", "aria-label": label, ...props }, icon);',
          'export const Button = ({ label, children, ...props }) => React.createElement("button", { type: "button", ...props }, label ?? children);',
          'export const HStack = ({ children, ...props }) => React.createElement("div", props, children);',
          'export const Text = ({ children, ...props }) => React.createElement("span", props, children);',
          'export const TextInput = ({ value, onChange, ...props }) => React.createElement("input", { value, onChange, ...props });',
        ].join('\n'),
        loader: 'js',
      }));
    },
  };
  const result = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/service-login-modal.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [stubDialogPlugin, createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);
  const html = renderToStaticMarkup(React.createElement(mod.ServiceLoginModal, {
    service: {
      id: 'shop',
      label: '微购店铺',
      proxy: true,
      proxyOrigin: 'https://p--shop--shop265.example.com',
      loginPath: '/login',
      hasLoggedInCookieCheck: true,
    },
    initialHasLoginCookie: false,
  }));
  assert.match(html, /service-login-dialog/);
  assert.match(html, /service-login-panel-body/);
  assert.match(html, /service-login-body/);
  assert.match(html, /service-login-iframe/);
});

test('[隔离] service-login-model：getInteractiveLoginServices 防噪音与公网隔离，resolveModalLoginEntryUrl 推断入口', async () => {
  const {
    getInteractiveLoginServices,
    resolveModalLoginEntryUrl,
  } = await import('../../src/workspace/service-login-model.mjs');

  const services = [
    { id: 'cfg', proxy: true, proxyOrigin: 'http://cfg.demo.miyoo.localhost:47699', loginPath: '/login', visitorAuthCapable: true },
    { id: 'zero', proxy: true, proxyOrigin: 'http://zero.demo.miyoo.localhost:47699', visitorAuthCapable: true },
    { id: 'empty', proxy: true, proxyOrigin: 'http://empty.demo.miyoo.localhost:47699', visitorAuthCapable: true },
    { id: 'locked', proxy: true, proxyOrigin: 'http://locked.demo.miyoo.localhost:47699', visitorAuthCapable: false },
  ];
  const boards = new Map([
    ['b-zero', { id: 'b-zero', source: { kind: 'url', service: 'zero', path: '/orders' } }],
    ['b-empty-id', { id: 'b-empty-id', source: { kind: 'url', service: 'empty', path: '/admin' }, data: { identity: 'preset' } }],
  ]);

  assert.deepEqual(
    getInteractiveLoginServices(services, { isPublicReview: false, allBoards: boards }).map(s => s.id),
    ['cfg', 'zero'],
  );
  assert.deepEqual(
    getInteractiveLoginServices(services, { isPublicReview: false, allBoards: null }).map(s => s.id),
    ['cfg'],
  );
  assert.deepEqual(
    getInteractiveLoginServices(services, { isPublicReview: true, allBoards: boards }).map(s => s.id),
    ['cfg'],
  );

  assert.equal(
    resolveModalLoginEntryUrl(services[0], { selectedBoard: boards.get('b-zero'), allBoards: boards }),
    'http://cfg.demo.miyoo.localhost:47699/login',
  );
  assert.equal(
    resolveModalLoginEntryUrl(services[1], { selectedBoard: { id: 'b-sel', source: { kind: 'url', service: 'zero', path: '/cart' } }, allBoards: boards }),
    'http://zero.demo.miyoo.localhost:47699/cart',
  );
  assert.equal(
    resolveModalLoginEntryUrl(services[1], { selectedBoard: null, allBoards: boards }),
    'http://zero.demo.miyoo.localhost:47699/orders',
  );
  assert.equal(
    resolveModalLoginEntryUrl(services[1], { selectedBoard: null, allBoards: null }),
    'http://zero.demo.miyoo.localhost:47699/',
  );
  assert.equal(
    resolveModalLoginEntryUrl({ id: 'bad', visitorAuthCapable: true, proxyOrigin: 'https://*.example.com' }),
    null,
  );

  // 未配 loginPath 的 visitorAuthCapable 服务仅在本机 + saw401 时触发聚光灯
  assert.equal(shouldTriggerLoginGuide({ service: services[1], authState: { hasLoginCookie: false, saw401: false }, isPublicReview: false }), false);
  assert.equal(shouldTriggerLoginGuide({ service: services[1], authState: { hasLoginCookie: null, saw401: true }, isPublicReview: false }), true);
  assert.equal(shouldTriggerLoginGuide({ service: services[1], authState: { hasLoginCookie: null, saw401: true }, isPublicReview: true }), false);
});

test('[业务] ServiceLoginModal：未配 loginPath 时仍直嵌 iframe 并渲染底部登录检测设置与完成按钮', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const stubDialogPlugin = {
    name: 'stub-dialog',
    setup(build) {
      build.onResolve({ filter: /^\.\.\/ui\/controls$/ }, () => ({ path: 'stub-controls', namespace: 'stub-controls' }));
      build.onLoad({ filter: /.*/, namespace: 'stub-controls' }, () => ({
        contents: [
          'import React from "react";',
          'export const Dialog = ({ children, className }) => React.createElement("div", { className: `ui-dialog ${className ?? ""}` }, children);',
          'export const Tooltip = ({ children }) => children;',
          'export const IconButton = ({ icon, label, ...props }) => React.createElement("button", { type: "button", "aria-label": label, ...props }, icon);',
          'export const Button = ({ label, children, isDisabled, isLoading, icon, endContent, ...props }) => React.createElement("button", { type: "button", ...props }, children ?? label);',
          'export const HStack = ({ children, ...props }) => React.createElement("div", props, children);',
          'export const Text = ({ children, maxLines, ...props }) => React.createElement("span", props, children);',
          'export const TextInput = ({ value, onChange, ...props }) => React.createElement("input", { value, onChange, ...props });',
        ].join('\n'),
        loader: 'js',
      }));
    },
  };
  const result = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/service-login-modal.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [stubDialogPlugin, createNodeBundlePlugin({ shimReactDom: true })],
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);
  const html = renderToStaticMarkup(React.createElement(mod.ServiceLoginModal, {
    service: {
      id: 'zero',
      label: '零配置服务',
      proxy: true,
      proxyOrigin: 'http://zero.demo.miyoo.localhost:47699',
      visitorAuthCapable: true,
    },
    selectedBoard: { id: 'b1', source: { kind: 'url', service: 'zero', path: '/profile' } },
    isPublicReview: false,
    onSaveLoginConfig: async () => ({ ok: true }),
  }));
  assert.match(html, /src="http:\/\/zero\.demo\.miyoo\.localhost:47699\/profile"/);
  assert.doesNotMatch(html, /service-login-done-refresh/);
  assert.doesNotMatch(html, /service-login-refresh/);
  assert.match(html, /service-login-footer-refresh/);
  assert.match(html, /service-login-settings-toggle/);
  assert.match(html, /已登录，刷新画板/);
});

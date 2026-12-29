import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, buildAndStop, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  DOCS_BROWSER_PANE_KIND,
  createProjectLinksStore,
  deriveTabTitle,
  mapKeyEventToCdp,
  mapWheelEventToCdp,
  normalizeBrowserUrl,
} from '../../src/docs-browser/docs-browser-model.mjs';
import { createCapabilityGate } from '../../src/workspace/capabilities.mjs';
import {
  createInitialRightPaneState,
  openRightTab,
  readWorkspaceLayoutPrefs,
  resolveRightTabWidth,
  writeRightWidthsPref,
} from '../../src/workspace/workspace-layout-model.mjs';
import { createNewMenuRegistry, createRightPaneRegistry } from '../../src/workspace/workspace-registry.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
    removeItem: key => map.delete(key),
  };
}

test('normalizeBrowserUrl 自动补齐协议并拦截非法/危险协议', () => {
  assert.equal(normalizeBrowserUrl('feishu.cn/docx/123'), 'https://feishu.cn/docx/123');
  assert.equal(normalizeBrowserUrl('https://docs.example.com/a?x=1'), 'https://docs.example.com/a?x=1');
  assert.equal(normalizeBrowserUrl('localhost:3000/spec'), 'http://localhost:3000/spec');
  assert.equal(normalizeBrowserUrl('javascript:alert(1)'), null);
  assert.equal(normalizeBrowserUrl('file:///etc/hosts'), null);
  assert.equal(normalizeBrowserUrl('   '), null);
});

test('deriveTabTitle 优先使用真实页面标题，空标题时回退域名', () => {
  assert.equal(deriveTabTitle('飞书需求文档', 'https://feishu.cn/docx/1'), '飞书需求文档');
  assert.equal(deriveTabTitle('', 'https://www.feishu.cn/docx/1'), 'feishu.cn');
  assert.equal(deriveTabTitle('about:blank', ''), '网页文档');
});

test('createProjectLinksStore 按项目 slug 隔离持久化常用链接并去重置顶', () => {
  const storage = createMemoryStorage();
  const storeA = createProjectLinksStore(storage, 'project-alpha');
  const storeB = createProjectLinksStore(storage, 'project-beta');

  storeA.record({ url: 'https://feishu.cn/docx/1', title: 'PRD v1' });
  storeA.record({ url: 'https://feishu.cn/docx/2', title: '接口文档' });
  storeA.record({ url: 'https://feishu.cn/docx/1', title: 'PRD v2' });
  storeB.record({ url: 'https://example.com/spec', title: 'Beta 规格' });

  const listA = storeA.list();
  assert.equal(listA.length, 2);
  assert.equal(listA[0].url, 'https://feishu.cn/docx/1');
  assert.equal(listA[0].title, 'PRD v2');
  assert.equal(storeB.list().length, 1);
  assert.equal(storeB.list()[0].url, 'https://example.com/spec');

  storeA.remove('https://feishu.cn/docx/2');
  assert.equal(storeA.list().length, 1);
});

test('mapWheelEventToCdp 与 mapKeyEventToCdp 准确映射平滑滚轮与快捷键命令', () => {
  const wheel = mapWheelEventToCdp(
    { clientX: 250, clientY: 310, deltaX: -1.5, deltaY: 42.25, deltaMode: 0, metaKey: true },
    { left: 100, top: 60, height: 700 },
  );
  assert.deepEqual(wheel, {
    type: 'mouseWheel',
    x: 150,
    y: 250,
    deltaX: -1.5,
    deltaY: 42.25,
    modifiers: 4,
  });

  const cmdC = mapKeyEventToCdp({ key: 'c', code: 'KeyC', metaKey: true }, 'rawKeyDown');
  assert.deepEqual(cmdC.commands, ['copy']);
  assert.equal(cmdC.modifiers, 4);

  const cmdShiftZ = mapKeyEventToCdp({ key: 'z', code: 'KeyZ', metaKey: true, shiftKey: true }, 'rawKeyDown');
  assert.deepEqual(cmdShiftZ.commands, ['redo']);
  assert.equal(cmdShiftZ.modifiers, 12);
});

test('docs-browser 右栏注册支持多开 Tab 保活、宽幅 360-960 宽度记忆与公网门控', () => {
  const newMenu = createNewMenuRegistry();
  const rightPanes = createRightPaneRegistry();
  newMenu.register({
    id: DOCS_BROWSER_PANE_KIND,
    section: 'pane',
    paneKind: DOCS_BROWSER_PANE_KIND,
    label: '网页文档',
    icon: 'Globe',
  });
  rightPanes.register({
    kind: DOCS_BROWSER_PANE_KIND,
    label: '网页文档',
    icon: 'Globe',
    singleton: false,
    addable: true,
    defaultWidth: 560,
    minWidth: 360,
    maxWidth: 960,
    render: () => null,
  });

  assert.equal(newMenu.paneItems().length, 1);
  assert.equal(rightPanes.addable().length, 1);

  let state = createInitialRightPaneState();
  state = openRightTab(state, rightPanes, DOCS_BROWSER_PANE_KIND, { seq: 1 });
  state = openRightTab(state, rightPanes, DOCS_BROWSER_PANE_KIND, { seq: 2 });
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, 'docs-browser-2');

  const storage = createMemoryStorage();
  writeRightWidthsPref(storage, { [DOCS_BROWSER_PANE_KIND]: 820 });
  const prefs = readWorkspaceLayoutPrefs(storage);
  assert.equal(prefs.rightWidthsByKind[DOCS_BROWSER_PANE_KIND], 820);
  assert.equal(resolveRightTabWidth(state.tabs[0], rightPanes, prefs.rightWidthsByKind), 820);

  const localGate = createCapabilityGate({ serverMode: 'local' });
  const publicGate = createCapabilityGate({ serverMode: 'public-review', capabilities: ['canvas:view', 'docs:browser'] });
  assert.equal(localGate.canUseDocsBrowser, true);
  assert.equal(publicGate.canUseDocsBrowser, false);
});

test('BrowserViewport 支持注入自定义桌面端 adapter，DocsBrowserPane 地址栏不常驻外链按钮', async () => {
  const { BrowserViewport } = await loadBundledModule(path.join(canvasRoot, 'src/docs-browser/browser-viewport.jsx'));
  const { DocsBrowserPane } = await loadBundledModule(path.join(canvasRoot, 'src/docs-browser/docs-browser-pane.jsx'));
  const { MiYooProvider, canvasTheme } = await loadBundledModule(path.join(canvasRoot, 'src/ui/controls.jsx'));

  function MockWebContentsAdapter({ tabId, initialUrl }) {
    return React.createElement('div', { 'data-testid': 'desktop-webcontents', 'data-tab': tabId, 'data-url': initialUrl }, 'native-view');
  }

  const viewportHtml = renderToStaticMarkup(
    React.createElement(BrowserViewport, {
      adapter: MockWebContentsAdapter,
      tabId: 'docs-1',
      initialUrl: 'https://feishu.cn/docx/demo',
    }),
  );
  assert.match(viewportHtml, /data-testid="desktop-webcontents"/);
  assert.match(viewportHtml, /https:\/\/feishu\.cn\/docx\/demo/);

  const paneHtml = renderToStaticMarkup(
    React.createElement(
      MiYooProvider,
      { theme: canvasTheme },
      React.createElement(DocsBrowserPane, {
        tab: { id: 'docs-1', kind: DOCS_BROWSER_PANE_KIND },
        projectSlug: 'demo',
        storage: createMemoryStorage(),
        viewportAdapter: MockWebContentsAdapter,
      }),
    ),
  );
  assert.match(paneHtml, /data-testid="docs-browser-toolbar"/);
  assert.match(paneHtml, /data-testid="docs-browser-links-btn"/);
  assert.doesNotMatch(paneHtml, /在系统浏览器打开/);
  assert.doesNotMatch(paneHtml, /<form\b/);
});

function depsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function createViewportHookHarness() {
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  const cleanups = [];
  let si = 0;
  let ri = 0;
  let mi = 0;
  let ei = 0;

  return {
    refs,
    hooks: {
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      Fragment: Symbol('Fragment'),
      useState(init) {
        const idx = si++;
        if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
        const set = value => {
          states[idx] = typeof value === 'function' ? value(states[idx]) : value;
        };
        return [states[idx], set];
      },
      useRef(init) {
        const idx = ri++;
        if (!(idx in refs)) refs[idx] = { current: init };
        return refs[idx];
      },
      useCallback(fn, deps) {
        const idx = mi++;
        const prev = memos[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          memos[idx] = { value: fn, deps };
        }
        return memos[idx].value;
      },
      useMemo(factory, deps) {
        const idx = mi++;
        const prev = memos[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          memos[idx] = { value: factory(), deps };
        }
        return memos[idx].value;
      },
      useEffect(fn, deps) {
        const idx = ei++;
        effects[idx] = { fn, deps };
      },
      useImperativeHandle(ref, factory, deps) {
        const idx = mi++;
        const prev = memos[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          const handle = factory();
          memos[idx] = { value: handle, deps };
          if (ref) ref.current = handle;
        }
      },
    },
    render(Component, props) {
      const prevEffects = effects.slice();
      si = 0; ri = 0; mi = 0; ei = 0;
      const tree = Component(props);
      const pending = [];
      for (let i = 0; i < ei; i += 1) {
        const next = effects[i];
        const prev = prevEffects[i];
        if (!prev || !depsEqual(prev.deps, next.deps)) {
          if (typeof cleanups[i] === 'function') {
            cleanups[i]();
            cleanups[i] = null;
          }
          pending.push(i);
        }
      }
      for (const i of pending) {
        const ret = effects[i].fn();
        cleanups[i] = typeof ret === 'function' ? ret : null;
      }
      return tree;
    },
    unmount() {
      for (let i = 0; i < cleanups.length; i += 1) {
        if (typeof cleanups[i] === 'function') {
          cleanups[i]();
          cleanups[i] = null;
        }
      }
    },
  };
}

async function loadViewportWithFakeReact(globalKey) {
  const result = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: [path.join(canvasRoot, 'src/docs-browser/browser-viewport.jsx')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    loader: { '.jsx': 'jsx', '.css': 'empty' },
    plugins: [{
      name: 'fake-react-viewport',
      setup(build) {
        build.onResolve({ filter: /^react$/ }, () => ({ path: 'fake-react', namespace: 'fake-react' }));
        build.onLoad({ filter: /.*/, namespace: 'fake-react' }, () => ({
          contents: `
            const H = () => globalThis.${globalKey};
            export const useState = (...a) => H().useState(...a);
            export const useRef = (...a) => H().useRef(...a);
            export const useCallback = (...a) => H().useCallback(...a);
            export const useMemo = (...a) => H().useMemo(...a);
            export const useEffect = (...a) => H().useEffect(...a);
            export const useImperativeHandle = (...a) => H().useImperativeHandle(...a);
            export const createElement = (...a) => H().createElement(...a);
            export const Fragment = H().Fragment;
            export default { createElement, Fragment, useState, useRef, useCallback, useMemo, useEffect, useImperativeHandle };
          `,
          loader: 'js',
        }));
        build.onResolve({ filter: /\.\.\/ui\/(controls|icons)/ }, args => ({ path: args.path, namespace: 'stub-ui' }));
        build.onLoad({ filter: /.*/, namespace: 'stub-ui' }, () => ({
          contents: `
            export const Button = () => null;
            export const ContextMenu = ({ children }) => children;
            export const Text = ({ children }) => children;
            export const Glyph = () => null;
          `,
          loader: 'js',
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

function createFakeWs(url) {
  const ws = {
    url,
    readyState: 0,
    sent: [],
    closeCalls: 0,
    handlersClearedBeforeClose: false,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      this.sent.push(JSON.parse(data));
    },
    close() {
      this.handlersClearedBeforeClose =
        this.onopen === null &&
        this.onmessage === null &&
        this.onerror === null &&
        this.onclose === null;
      this.closeCalls += 1;
      this.readyState = 3;
    },
  };
  return ws;
}

test('CdpScreencastViewport 在 CONNECTING 与 OPEN 期间父组件传入新回调引用不掐断原 WS', async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {
    location: { protocol: 'http:', host: '127.0.0.1:4321', pathname: '/demo', href: 'http://127.0.0.1:4321/demo' },
    devicePixelRatio: 1,
  };
  globalThis.document = {
    querySelector: sel => (sel === 'meta[name="miyoo-page-token"]' ? { getAttribute: () => 'tok-initial', setAttribute: () => {} } : null),
  };

  try {
    const key = '__TEST_VIEWPORT_HOOK_1__';
    const harness = createViewportHookHarness();
    globalThis[key] = harness.hooks;
    const { CdpScreencastViewport } = await loadViewportWithFakeReact(key);

    const sockets = [];
    const statusesV1 = [];
    const statusesV2 = [];
    const navsV1 = [];
    const navsV2 = [];

    // 首次挂载：进入 CONNECTING (readyState=0)
    harness.render(CdpScreencastViewport, {
      tabId: 'docs-1',
      initialUrl: 'https://feishu.cn/docx/123',
      onStatusChange: s => statusesV1.push(s),
      onNavChange: n => navsV1.push(n),
      wsFactory: url => {
        const ws = createFakeWs(url);
        sockets.push(ws);
        return ws;
      },
    });
    assert.equal(sockets.length, 1);
    const ws = sockets[0];
    assert.equal(ws.readyState, 0);
    assert.equal(ws.closeCalls, 0);

    // CONNECTING 期间父组件重渲染传入新回调引用：原 WS 绝不被 close()
    harness.render(CdpScreencastViewport, {
      tabId: 'docs-1',
      initialUrl: 'https://feishu.cn/docx/123',
      onStatusChange: s => statusesV2.push(s),
      onNavChange: n => navsV2.push(n),
      wsFactory: url => {
        const next = createFakeWs(url);
        sockets.push(next);
        return next;
      },
    });
    assert.equal(sockets.length, 1);
    assert.equal(ws.closeCalls, 0);

    // 建连 OPEN (readyState=1)
    ws.readyState = 1;
    ws.onopen();
    assert.equal(ws.sent.length, 1);
    assert.equal(ws.sent[0].type, 'open');
    assert.equal(ws.sent[0].tabId, 'docs-1');

    // OPEN 期间父组件再次传入新回调引用：原 WS 仍不被 close()
    const statusesV3 = [];
    const navsV3 = [];
    harness.render(CdpScreencastViewport, {
      tabId: 'docs-1',
      initialUrl: 'https://feishu.cn/docx/123',
      onStatusChange: s => statusesV3.push(s),
      onNavChange: n => navsV3.push(n),
      wsFactory: url => {
        const next = createFakeWs(url);
        sockets.push(next);
        return next;
      },
    });
    assert.equal(sockets.length, 1);
    assert.equal(ws.closeCalls, 0);

    // 接收 ready、PNG/JPEG 帧与 nav 帧，按 format 透传 MIME 且 2x 物理像素对齐渲染
    const loadedSrcs = [];
    const prevImage = globalThis.Image;
    globalThis.Image = class FakeImage {
      set src(val) {
        loadedSrcs.push(val);
        this.naturalWidth = 1120;
        this.naturalHeight = 1400;
        this.onload?.();
      }
    };
    try {
      const fakeCtx = { drawImage() {} };
      const fakeCanvas = { width: 0, height: 0, getContext: () => fakeCtx };
      harness.refs[1].current = fakeCanvas;
      ws.onmessage({ data: JSON.stringify({ type: 'ready' }) });
      ws.onmessage({ data: JSON.stringify({ type: 'frame', format: 'png', data: 'UE5HX0RBVEE=' }) });
      ws.onmessage({ data: JSON.stringify({ type: 'frame', format: 'jpeg', data: 'SlBFR19EQVRB' }) });
      ws.onmessage({ data: JSON.stringify({ type: 'nav', url: 'https://feishu.cn/docx/123', title: '需求文档', canGoBack: false, canGoForward: false }) });
      assert.deepEqual(loadedSrcs, [
        'data:image/png;base64,UE5HX0RBVEE=',
        'data:image/jpeg;base64,SlBFR19EQVRB',
      ]);
      assert.equal(fakeCanvas.width, 1120);
      assert.equal(fakeCanvas.height, 1400);
      assert.equal(navsV3.length, 1);
      assert.equal(navsV3[0].title, '需求文档');
      assert.equal(navsV1.length, 0);
    } finally {
      globalThis.Image = prevImage;
    }

    // 卸载时先置空事件监听再 close，不触发误报错误态
    harness.unmount();
    assert.equal(ws.closeCalls, 1);
    assert.equal(ws.handlersClearedBeforeClose, true);
    assert.equal(statusesV3.some(s => s.status === 'error'), false);
    delete globalThis[key];
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
  }
});

test('CdpScreencastViewport 旧 pageToken 首次建连失败时自动 refreshPageToken 续签一次并重连成功', async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  let tokenValue = 'stale-token-001';
  let fetchCalls = 0;

  globalThis.window = {
    location: { protocol: 'http:', host: '127.0.0.1:4321', pathname: '/demo', href: 'http://127.0.0.1:4321/demo' },
    devicePixelRatio: 1,
  };
  globalThis.document = {
    querySelector: sel => (sel === 'meta[name="miyoo-page-token"]'
      ? {
          getAttribute: () => tokenValue,
          setAttribute: (_name, val) => { tokenValue = val; },
        }
      : null),
  };
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      redirected: false,
      url: 'http://127.0.0.1:4321/demo/',
      text: async () => '<html><head><meta name="miyoo-page-token" content="fresh-token-002"></head></html>',
    };
  };

  try {
    const key = '__TEST_VIEWPORT_HOOK_2__';
    const harness = createViewportHookHarness();
    globalThis[key] = harness.hooks;
    const { CdpScreencastViewport } = await loadViewportWithFakeReact(key);

    const sockets = [];
    const statuses = [];
    harness.render(CdpScreencastViewport, {
      tabId: 'docs-2',
      initialUrl: 'https://feishu.cn/docx/456',
      onStatusChange: s => statuses.push(s),
      wsFactory: url => {
        const ws = createFakeWs(url);
        sockets.push(ws);
        return ws;
      },
    });

    assert.equal(sockets.length, 1);
    assert.match(sockets[0].url, /pageToken=stale-token-001/);

    // 模拟旧 token 导致首次握手失败（onerror + onclose，尚未 open）
    sockets[0].onerror();
    sockets[0].onclose({ code: 1006 });

    // 等待 refreshPageToken Promise 结算
    await new Promise(resolve => setTimeout(resolve, 460));

    assert.equal(fetchCalls, 1);
    assert.equal(sockets.length, 2);
    assert.match(sockets[1].url, /pageToken=fresh-token-002/);
    assert.equal(statuses.some(s => s.status === 'error'), false);

    // 第二次重连成功
    sockets[1].readyState = 1;
    sockets[1].onopen();
    sockets[1].onmessage({ data: JSON.stringify({ type: 'ready' }) });
    assert.equal(statuses.at(-1).status, 'ready');

    harness.unmount();
    delete globalThis[key];
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

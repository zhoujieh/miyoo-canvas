import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { canvasRoot, buildAndStop } from '../helpers/esbuild-test-helper.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
    removeItem: key => map.delete(key),
  };
}

function depsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function createHookHarness() {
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
        const set = value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; };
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
        if (!prev || !depsEqual(prev.deps, deps)) memos[idx] = { value: fn, deps };
        return memos[idx].value;
      },
      useMemo(factory, deps) {
        const idx = mi++;
        const prev = memos[idx];
        if (!prev || !depsEqual(prev.deps, deps)) memos[idx] = { value: factory(), deps };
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
      for (let i = 0; i < effects.length; i += 1) {
        const prev = prevEffects[i];
        const next = effects[i];
        if (!prev || !depsEqual(prev.deps, next.deps)) {
          if (typeof cleanups[i] === 'function') cleanups[i]();
          cleanups[i] = next.fn();
        }
      }
      return tree;
    },
    unmount() {
      for (let i = 0; i < cleanups.length; i += 1) {
        if (typeof cleanups[i] === 'function') cleanups[i]();
        cleanups[i] = undefined;
      }
    },
  };
}

async function loadViewportWithFakeReact(globalKey) {
  const result = await buildAndStop({
    entryPoints: [path.join(canvasRoot, 'src/docs-browser/browser-viewport.jsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    plugins: [{
      name: 'stub-react-and-ui',
      setup(build) {
        build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react' }));
        build.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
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
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);
}

function createFakeWs(url) {
  return {
    url,
    readyState: 0,
    sent: [],
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) { this.sent.push(JSON.parse(data)); },
    close() { this.readyState = 3; },
  };
}

function findNode(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, pred);
      if (hit) return hit;
    }
    return null;
  }
  if (pred(node)) return node;
  if (typeof node.type === 'function') {
    const rendered = node.type(node.props);
    if (rendered) return findNode(rendered, pred);
  }
  const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
  for (const child of children) {
    const hit = findNode(child, pred);
    if (hit) return hit;
  }
  return null;
}

test('DocsBrowserPane 空面板挂载静默预热 Chrome，且回车只触发 1 次 navigate', async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4321', pathname: '/demo', href: 'http://127.0.0.1:4321/demo' } };
  globalThis.document = { querySelector: () => ({ getAttribute: () => 'tok-warm', setAttribute: () => {} }) };
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return { ok: true, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' };
  };

  const key = '__TEST_PANE_RELIABILITY_1__';
  const harness = createHookHarness();
  globalThis[key] = harness.hooks;
  try {
    const result = await buildAndStop({
      entryPoints: [path.join(canvasRoot, 'src/docs-browser/docs-browser-pane.jsx')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      plugins: [{
        name: 'stub-pane-deps',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react' }));
          build.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
            contents: `
              const H = () => globalThis.${key};
              export const useState = (...a) => H().useState(...a);
              export const useRef = (...a) => H().useRef(...a);
              export const useCallback = (...a) => H().useCallback(...a);
              export const useMemo = (...a) => H().useMemo(...a);
              export const useEffect = (...a) => H().useEffect(...a);
              export const createElement = (...a) => H().createElement(...a);
              export default { createElement, useState, useRef, useCallback, useMemo, useEffect };
            `,
            loader: 'js',
          }));
          build.onResolve({ filter: /\.\.\/ui\/(controls|icons)|^\.\/browser-viewport$|\.css$/ }, args => ({ path: args.path, namespace: 'stub-pane-ui' }));
          build.onLoad({ filter: /.*/, namespace: 'stub-pane-ui' }, args => {
            if (args.path.endsWith('.css')) return { contents: '', loader: 'js' };
            return {
              contents: `
                export const DropdownMenu = () => null;
                export const IconButton = () => null;
                export const Tooltip = ({ children }) => children;
                export const TextInput = props => ({ type: 'TextInput', props });
                export const Glyph = () => null;
                export const BrowserViewport = () => null;
              `,
              loader: 'js',
            };
          });
        },
      }],
    });
    const { DocsBrowserPane } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);
    const navCalls = [];
    const storage = createMemoryStorage();
    const renderPane = () => harness.render(DocsBrowserPane, { tab: { id: 'empty-1' }, projectSlug: 'demo', storage });
    let tree = renderPane();
    harness.refs[0].current = { navigate: u => navCalls.push(u) };
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetchCalls.length, 1);
    assert.match(fetchCalls[0].url, /\/demo\/api\/docs-browser\/warmup$/);
    assert.equal(fetchCalls[0].init?.method, 'POST');
    assert.equal(fetchCalls[0].init?.headers?.['X-Miyoo-Page-Token'], 'tok-warm');

    const urlContainer = findNode(tree, n => n.props?.className === 'docs-browser-url-form');
    assert.equal(urlContainer.type, 'div');
    const textInput = findNode(tree, n => n.props?.type === 'url');
    textInput.props.onChange('https://feishu.cn/docx/enter-once');
    tree = renderPane();
    findNode(tree, n => n.props?.type === 'url').props.onEnter();
    assert.deepEqual(navCalls, ['https://feishu.cn/docx/enter-once']);
    harness.unmount();
  } finally {
    delete globalThis[key];
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('CdpScreencastViewport 二进制帧 Latest-Wins 解码释放 bitmap 且 Image 回退丢弃乱序旧帧', async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCreateBitmap = globalThis.createImageBitmap;
  const prevImage = globalThis.Image;
  globalThis.window = {
    location: { protocol: 'http:', host: '127.0.0.1:4321', pathname: '/demo', href: 'http://127.0.0.1:4321/demo' },
    devicePixelRatio: 1,
  };
  globalThis.document = { querySelector: () => ({ getAttribute: () => 'tok-bin', setAttribute: () => {} }) };

  try {
    const key = '__TEST_VIEWPORT_RELIABILITY_BIN__';
    const harness = createHookHarness();
    globalThis[key] = harness.hooks;
    const { CdpScreencastViewport } = await loadViewportWithFakeReact(key);

    const sockets = [];
    const drawn = [];
    const closedBitmaps = [];
    const pendingDecodes = [];
    globalThis.createImageBitmap = async blob => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return new Promise(resolve => {
        pendingDecodes.push({
          mime: blob.type,
          tag: bytes[0],
          finish: () => resolve({ width: 800, height: 600, tag: bytes[0], close: () => closedBitmaps.push(bytes[0]) }),
        });
      });
    };

    harness.render(CdpScreencastViewport, {
      tabId: 'bin-1',
      initialUrl: 'https://feishu.cn/docx/bin',
      wsFactory: url => {
        const ws = createFakeWs(url);
        sockets.push(ws);
        return ws;
      },
    });
    const fakeCtx = { drawImage: img => drawn.push(img.tag) };
    harness.refs[1].current = { width: 0, height: 0, getContext: () => fakeCtx };
    const ws = sockets[0];
    assert.equal(ws.binaryType, 'arraybuffer');

    const makeBin = (header, tag) => new Uint8Array([header, tag]).buffer;
    ws.onmessage({ data: makeBin(0x01, 10) });
    ws.onmessage({ data: makeBin(0x01, 20) });
    ws.onmessage({ data: makeBin(0x02, 30) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pendingDecodes.length, 1);
    assert.equal(pendingDecodes[0].tag, 10);
    assert.equal(pendingDecodes[0].mime, 'image/jpeg');

    pendingDecodes[0].finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pendingDecodes.length, 2);
    assert.equal(pendingDecodes[1].tag, 30);
    assert.equal(pendingDecodes[1].mime, 'image/png');
    pendingDecodes[1].finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(drawn, [10, 30]);
    assert.deepEqual(closedBitmaps, [10, 30]);

    globalThis.createImageBitmap = undefined;
    const imgs = [];
    globalThis.Image = class SeqFakeImage {
      set src(val) {
        this.srcVal = val;
        this.naturalWidth = 100;
        this.naturalHeight = 100;
        imgs.push(this);
      }
    };
    ws.onmessage({ data: JSON.stringify({ type: 'frame', format: 'jpeg', data: 'T0xE' }) });
    ws.onmessage({ data: JSON.stringify({ type: 'frame', format: 'png', data: 'TkVX' }) });
    imgs[1].onload();
    imgs[0].onload();
    assert.equal(imgs.length, 2);
    assert.equal(drawn.length, 3);

    harness.unmount();
    delete globalThis[key];
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.createImageBitmap = prevCreateBitmap;
    globalThis.Image = prevImage;
  }
});

test('CdpScreencastViewport 已建连断线按 400/1200/2500ms 退避续签重连并保住当前 nav URL，耗尽后可点击重试', async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  let timerSeq = 0;
  let tokenSeq = 0;
  let fetchCalls = 0;

  globalThis.setTimeout = (fn, delay) => {
    const id = ++timerSeq;
    scheduled.push({ id, fn, delay, cleared: false });
    return id;
  };
  globalThis.clearTimeout = id => {
    const entry = scheduled.find(t => t.id === id);
    if (entry) entry.cleared = true;
  };
  globalThis.window = {
    location: { protocol: 'http:', host: '127.0.0.1:4321', pathname: '/demo', href: 'http://127.0.0.1:4321/demo' },
    devicePixelRatio: 1,
  };
  globalThis.document = {
    querySelector: () => ({ getAttribute: () => `tok-${tokenSeq}`, setAttribute: (_k, v) => { tokenSeq = Number(v.split('-')[1]); } }),
  };
  globalThis.fetch = async (_url, init) => {
    fetchCalls += 1;
    assert.equal(init?.headers?.['X-Miyoo-Token-Refresh'], '1');
    return {
      ok: true,
      redirected: false,
      url: 'http://127.0.0.1:4321/demo/',
      text: async () => `<meta name="miyoo-page-token" content="tok-${fetchCalls}">`,
    };
  };

  try {
    const key = '__TEST_VIEWPORT_RELIABILITY_RETRY__';
    const harness = createHookHarness();
    globalThis[key] = harness.hooks;
    const { CdpScreencastViewport } = await loadViewportWithFakeReact(key);

    const sockets = [];
    const statuses = [];
    const renderViewport = () => harness.render(CdpScreencastViewport, {
      tabId: 'retry-1',
      initialUrl: 'https://feishu.cn/docx/start',
      onStatusChange: s => statuses.push(s),
      wsFactory: url => {
        const ws = createFakeWs(url);
        sockets.push(ws);
        return ws;
      },
    });
    renderViewport();

    sockets[0].readyState = 1;
    sockets[0].onopen();
    sockets[0].onmessage({ data: JSON.stringify({ type: 'nav', url: 'https://feishu.cn/docx/current', title: '当前页', canGoBack: true, canGoForward: false }) });
    harness.refs[13].current.hasFrame = true;

    sockets[0].onclose({ code: 1006 });
    assert.equal(statuses.at(-1).status, 'reconnecting');
    assert.equal(scheduled.at(-1).delay, 400);
    scheduled.at(-1).fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, 2);

    sockets[1].onclose({ code: 1006 });
    assert.equal(scheduled.at(-1).delay, 1200);
    scheduled.at(-1).fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, 3);

    sockets[2].onclose({ code: 1006 });
    assert.equal(scheduled.at(-1).delay, 2500);
    scheduled.at(-1).fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, 4);

    sockets[3].readyState = 1;
    sockets[3].onopen();
    assert.equal(sockets[3].sent[0].url, 'https://feishu.cn/docx/current');

    for (let i = 0; i < 3; i += 1) {
      sockets.at(-1).onclose({ code: 1006 });
      scheduled.at(-1).fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    sockets.at(-1).onclose({ code: 1006 });
    assert.equal(statuses.at(-1).status, 'error');

    const tree = renderViewport();
    const retryBtn = findNode(tree, n => n.props?.['data-testid'] === 'docs-browser-retry-btn');
    assert.ok(retryBtn);
    const beforeCount = sockets.length;
    retryBtn.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, beforeCount + 1);

    // CHROME_EXITED 时旧 WS 仍为 OPEN(1)，点击「重试」必须先关闭旧 WS 并新建连接重走 open 握手
    const staleWs = sockets.at(-1);
    staleWs.readyState = 1;
    staleWs.onopen();
    staleWs.onmessage({ data: JSON.stringify({ type: 'error', code: 'CHROME_EXITED', message: 'Chrome 进程已退出' }) });
    const treeAfterExit = renderViewport();
    const retryAfterExit = findNode(treeAfterExit, n => n.props?.['data-testid'] === 'docs-browser-retry-btn');
    assert.ok(retryAfterExit);
    const beforeExitRetry = sockets.length;
    retryAfterExit.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(staleWs.readyState, 3);
    assert.equal(sockets.length, beforeExitRetry + 1);
    sockets.at(-1).readyState = 1;
    sockets.at(-1).onopen();
    assert.equal(sockets.at(-1).sent[0].type, 'open');

    harness.unmount();
    delete globalThis[key];
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

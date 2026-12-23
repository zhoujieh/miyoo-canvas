import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canCaptureLiveSnapshot, resolveSnapshotFetchPlan } from '../../src/board/board-status.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeBoard(overrides = {}) {
  return {
    id: 'home',
    title: '首页',
    theme: 'light',
    source: { kind: 'url', service: 'app', path: '/' },
    device: { w: 390, h: 844, kind: 'phone', top: 0, bottom: 0, left: 0, right: 0, radius: 0 },
    ...overrides,
  };
}

function makeSource() {
  return {
    kind: 'url',
    url: 'http://app.demo.canvas.example.com/',
    service: 'app',
    path: '/',
    bridgeOrigin: 'http://app.demo.canvas.example.com',
  };
}

async function captureHook(hookFn, args = []) {
  let result;
  function Probe() {
    result = hookFn(...args);
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  return result;
}

function makeBridges() {
  return {
    subscribe: () => () => {},
    get: () => undefined,
    getStack: () => null,
    snapshotRevision: () => 0,
    hasLoadedLive: () => false,
    getSnapshot: () => null,
    clearStack: () => {},
    syncStack: () => {},
    markStackUnloaded: () => {},
  };
}

test('[鉴权] DeviceFrame：public-review 概览无海报展示静态占位且无报错卡片', async () => {
  const { DeviceFrame } = await loadBundledModule('src/board/device-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeBoard(),
    source: makeSource(),
    display: 'snapshot',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges(),
    isPublicReview: true,
  }));
  assert.match(html, /data-content-state="paused"/);
  assert.doesNotMatch(html, /data-content-state="failed"/);
  assert.doesNotMatch(html, /页面暂时打不开/);
  assert.doesNotMatch(html, /加载快照/);
});

test('[鉴权] DeviceFrame：public-review 概览有海报时优先展示海报', async () => {
  const { DeviceFrame } = await loadBundledModule('src/board/device-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeBoard({ poster: 'assets/poster.png' }),
    source: makeSource(),
    display: 'snapshot',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges(),
    isPublicReview: true,
  }));
  assert.match(html, /data-content-state="poster"/);
  assert.doesNotMatch(html, /data-content-state="failed"/);
});

test('[鉴权] useBoardBridges：public-review 模式下 invalidateSnapshots 跳过快照接口请求', async t => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    return { ok: true, status: 204 };
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const { useBoardBridges } = await loadBundledModule('src/board/board-bridge.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const publicBridges = await captureHook(useBoardBridges, [{ isPublicReview: true }]);
  publicBridges.invalidateSnapshots('home');
  assert.equal(calls.length, 0);

  const localBridges = await captureHook(useBoardBridges, [{ isPublicReview: false }]);
  localBridges.invalidateSnapshots('home');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/board-snapshot\?id=home&invalidate=1$/);
});

test('[鉴权] board-status：public-review 放开客户端活页截图，同时仍严禁请求 /api/board-snapshot（#198/#208）', () => {
  // 公网评审模式下允许对 live / warm / flushing 活页在访客浏览器侧本地截图。
  assert.equal(canCaptureLiveSnapshot({ display: 'live', flushing: false }), true);
  assert.equal(canCaptureLiveSnapshot({ display: 'warm', flushing: false }), true);
  assert.equal(canCaptureLiveSnapshot({ display: 'snapshot', flushing: true }), true);
  assert.equal(canCaptureLiveSnapshot({ display: 'snapshot', flushing: false }), false);
  assert.equal(canCaptureLiveSnapshot({ display: 'queued', flushing: false }), false);

  // 公网评审模式在任何非 live 显示态均绝不触发服务端 /api/board-snapshot。
  for (const display of ['snapshot', 'queued', 'prefetch', 'deferred']) {
    const plan = resolveSnapshotFetchPlan({ display, isPublicReview: true, hasImage: false, forceRefresh: true });
    assert.equal(plan.shouldFetch, false, `public-review 下 ${display} 严禁调用服务端截屏`);
    assert.equal(plan.startDeadline, false);
  }
});

test('[业务] DeviceFrame：5 层容器按内容加载态与透明底属性去白底（#215）', async () => {
  const workspaceCss = readFileSync(new URL('../../src/workspace.css', import.meta.url), 'utf8');
  const motionCss = readFileSync(new URL('../../src/ui/motion/motion.css', import.meta.url), 'utf8');

  assert.match(workspaceCss, /\.board-surface:has\(>\s*\.device-screen\[data-board-theme="dark"\]\)\s*\{\s*background:\s*var\(--colors-device-dark\);\s*\}/);
  assert.match(workspaceCss, /:is\(\.board-surface,\s*\.device-screen,\s*\.device-content,\s*\.device-stack-layer\):has\([\s\S]*\[data-content-state="snapshot"\][\s\S]*\[data-content-state="poster"\][\s\S]*\.board-live-frame\[data-frame-ready="true"\]:not\(\[data-transparent-bg="true"\]\)[\s\S]*\)\s*\{\s*background:\s*transparent;\s*\}/);
  assert.match(motionCss, /\.device-screen\[data-board-theme="dark"\]\s+\.ui-board-content-cover\s*\{\s*background:\s*var\(--colors-device-dark\);\s*\}/);
  assert.match(motionCss, /\.device-screen\[data-board-theme="dark"\]\s+\.ui-board-content-cover:has\(>\s*\[data-content-state="snapshot"\]\)\s*\{\s*background:\s*transparent;\s*\}/);

  const { LiveFrame } = await loadBundledModule('src/board/board-bridge.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseBridges = makeBridges();
  const readyBeforeStateHtml = renderToStaticMarkup(React.createElement(LiveFrame, {
    board: makeBoard({ theme: 'dark' }),
    source: makeSource(),
    interactive: true,
    mode: 'preview',
    bridges: baseBridges,
    hidden: false,
    onStatus: () => {},
  }));
  assert.match(readyBeforeStateHtml, /data-frame-ready="true"/);
  assert.match(readyBeforeStateHtml, /data-transparent-bg="true"/, '尚未收到桥侧 state 确认背景前默认保留兜底底色');

  const hiddenLoadingHtml = renderToStaticMarkup(React.createElement(LiveFrame, {
    board: makeBoard({ theme: 'dark' }),
    source: makeSource(),
    interactive: false,
    mode: 'preview',
    bridges: baseBridges,
    hidden: true,
    onStatus: () => {},
  }));
  assert.doesNotMatch(hiddenLoadingHtml, /data-frame-ready="true"/);
});

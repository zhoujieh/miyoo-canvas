import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isEmbeddedHostBrowser } from '../../src/workspace/host-browser.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeTopWindow(overrides = {}) {
  const win = {
    navigator: { userAgent: '' },
    ...overrides,
  };
  if (!Object.hasOwn(overrides, 'self')) win.self = win;
  if (!Object.hasOwn(overrides, 'top')) win.top = win;
  return win;
}

function withMockWindow(mockWin, fn) {
  const hadWindow = Object.hasOwn(globalThis, 'window');
  const prevWindow = globalThis.window;
  if (mockWin === undefined) {
    delete globalThis.window;
  } else {
    globalThis.window = mockWin;
  }
  try {
    return fn();
  } finally {
    if (hadWindow) globalThis.window = prevWindow;
    else delete globalThis.window;
  }
}

test('isEmbeddedHostBrowser 准确识别 Orca Electron、IDE/WebView、iframe 与 WKWebView 等内嵌宿主', () => {
  // 1. Orca 内置 Electron 浏览器 UA
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Orca/1.0.0 Chrome/134.0.0.0 Electron/45.6.1 Safari/537.36',
    },
  })), true);

  // 2. IDE / Agent 内置浏览器 UA
  for (const token of ['VSCode/1.98.0', 'Cursor/0.46.0', 'Windsurf/1.4.0', 'Trae/1.0.0', 'Antigravity/1.0', 'Tauri/2.0', 'CEF/120.0', 'CefSharp/120', 'JCEF/120', 'QtWebEngine/6.7', 'WebView/1.0']) {
    assert.equal(isEmbeddedHostBrowser(makeTopWindow({
      navigator: {
        userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ${token} Safari/537.36`,
      },
    })), true, `应识别内置 UA: ${token}`);
  }

  // 3. 宿主全局桥对象
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({ acquireVsCodeApi: () => ({}) })), true);
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({ __TAURI_INTERNALS__: {} })), true);
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({ __TAURI__: {} })), true);
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({ orca: {} })), true);
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({ __ORCA__: {} })), true);
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({ webkit: { messageHandlers: { host: {} } } })), true);

  // 4. iframe 内嵌（同源与跨域抛出异常）
  assert.equal(isEmbeddedHostBrowser({ self: {}, top: {}, navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0 Safari/537.36' } }), true);
  assert.equal(isEmbeddedHostBrowser({
    self: {},
    get top() { throw new Error('Blocked cross-origin frame'); },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134.0 Safari/537.36' },
  }), true);

  // 5. Android WebView 与 iOS/macOS WKWebView
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
    },
  })), true);
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    },
  })), true);

  // 6. userAgentData.brands 命中
  assert.equal(isEmbeddedHostBrowser(makeTopWindow({
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
      userAgentData: { brands: [{ brand: 'Chromium', version: '134' }, { brand: 'Electron', version: '45' }] },
    },
  })), true);
});

test('isEmbeddedHostBrowser 在独立系统浏览器顶层窗口及无 window 环境下返回 false', () => {
  assert.equal(isEmbeddedHostBrowser(null), false);
  assert.equal(isEmbeddedHostBrowser(undefined), false);

  const standaloneUserAgents = [
    // Chrome macOS
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    // HeadlessChrome
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.0.0 Safari/537.36',
    // Safari macOS
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
    // Firefox
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:135.0) Gecko/20100101 Firefox/135.0',
    // Edge Windows
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0',
    // iOS Chrome / Firefox / Edge
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/134.0.6998.33 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/134.0 Mobile/15E148',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/134.0.3124.51 Mobile/15E148',
  ];

  for (const ua of standaloneUserAgents) {
    assert.equal(isEmbeddedHostBrowser(makeTopWindow({
      navigator: {
        userAgent: ua,
        userAgentData: { brands: [{ brand: 'Google Chrome', version: '134' }] },
      },
    })), false, `独立系统浏览器应返回 false: ${ua}`);
  }
});

test('WorkspaceHeader 在独立系统浏览器下隐藏外开入口与空胶囊，仅剩全局设置时正常渲染单分组胶囊', async () => {
  const { WorkspaceHeader } = await loadBundledModule('src/workspace/workspace-header.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseProps = {
    title: '测试场景',
    onToggleScenes: () => {},
    scenesOpen: false,
    narrow: false,
    sceneId: 'main',
    onStatus: () => {},
  };

  // 独立 Chrome 且无 globalSettings -> 隐藏外开入口，仍保留常驻主题切换按钮
  const standaloneNoSettings = withMockWindow(makeTopWindow({
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
    },
  }), () => renderToStaticMarkup(React.createElement(WorkspaceHeader, baseProps)));
  assert.match(standaloneNoSettings, /workspace-top-actions/);
  assert.match(standaloneNoSettings, /workspace-theme-toggle/);
  assert.doesNotMatch(standaloneNoSettings, /在系统浏览器打开/);

  // 独立 Chrome 且存在 globalSettings -> 渲染主题切换与全局设置，无地球按钮
  const standaloneWithSettings = withMockWindow(makeTopWindow({
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
    },
  }), () => renderToStaticMarkup(React.createElement(WorkspaceHeader, {
    ...baseProps,
    globalSettings: React.createElement('button', { type: 'button', 'data-testid': 'settings-btn' }, '设置'),
  })));
  assert.match(standaloneWithSettings, /workspace-top-actions/);
  assert.match(standaloneWithSettings, /workspace-theme-toggle/);
  assert.doesNotMatch(standaloneWithSettings, /在系统浏览器打开/);
  assert.doesNotMatch(standaloneWithSettings, /data-glyph="Globe"/);
  assert.match(standaloneWithSettings, /data-testid="settings-btn"/);

  // 内置浏览器（Orca Electron） -> 正常渲染外开按钮与全局设置
  const embedded = withMockWindow(makeTopWindow({
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Electron/45.6.1 Safari/537.36',
    },
  }), () => renderToStaticMarkup(React.createElement(WorkspaceHeader, {
    ...baseProps,
    globalSettings: React.createElement('button', { type: 'button', 'data-testid': 'settings-btn' }, '设置'),
  })));
  assert.match(embedded, /workspace-top-actions/);
  assert.match(embedded, /aria-label="在系统浏览器打开"/);
  assert.match(embedded, /data-glyph="Globe"/);
  assert.match(embedded, /data-testid="settings-btn"/);
});

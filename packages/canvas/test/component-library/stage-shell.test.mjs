import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { appendStageThemeParam } from '../../src/component-library/component-library-model.mjs';

const STAGE_COMPONENT = {
  id: 'button',
  name: 'Button',
  zhName: '按钮',
  category: 'base',
  summary: '触发页面主次操作',
  previewUrl: 'https://demo.example.com/stage?c=button#demo',
  whenToUse: ['提交表单'],
  whenNotToUse: ['纯跳转'],
};

test('appendStageThemeParam: 保留既有 query 与 hash 并安全覆写 theme 与 tone', () => {
  assert.equal(
    appendStageThemeParam('https://demo.example.com/stage?c=button&theme=light#top', 'dark'),
    'https://demo.example.com/stage?c=button&theme=dark#top',
  );
  assert.equal(
    appendStageThemeParam('https://demo.example.com/stage?c=toast', 'light', 'warm'),
    'https://demo.example.com/stage?c=toast&theme=light&tone=warm',
  );
  assert.equal(
    appendStageThemeParam('https://demo.example.com/stage?c=toast', null, 'sage'),
    'https://demo.example.com/stage?c=toast&tone=sage',
  );
  assert.equal(
    appendStageThemeParam('https://demo.example.com/stage?c=toast', 'dark', 'invalid-tone'),
    'https://demo.example.com/stage?c=toast&theme=dark',
  );
  assert.equal(appendStageThemeParam('not-a-valid-url', 'dark', 'cool'), 'not-a-valid-url');
  assert.equal(appendStageThemeParam('javascript:alert(1)', 'dark', 'cool'), 'javascript:alert(1)');
  assert.equal(appendStageThemeParam('https://demo.example.com/stage', 'sepia', 'unknown'), 'https://demo.example.com/stage');
});

test('ComponentDemoFrame: 支持真实 375px 移动端居中画框与 theme + tone 透传', async () => {
  const { ComponentDemoFrame } = await loadBundledModule('src/component-library/component-demo-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const mobileThemedHtml = renderToStaticMarkup(React.createElement(ComponentDemoFrame, {
    component: STAGE_COMPONENT,
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['https://demo.example.com:443'],
    fullHeight: true,
    viewportMode: 'mobile',
    stageTheme: 'dark',
    stageTone: 'warm',
  }));
  assert.match(mobileThemedHtml, /comp-lib-iframe-stage/);
  assert.match(mobileThemedHtml, /comp-lib-iframe-wrap--mobile/);
  assert.match(mobileThemedHtml, /data-viewport="mobile"/);
  assert.match(mobileThemedHtml, /src="https:\/\/demo\.example\.com\/stage\?c=button&amp;theme=dark&amp;tone=warm#demo"/);
});

test('ComponentLibraryDetail: 极简顶栏收归更多菜单、正反例按需渲染与无多余套壳', async () => {
  const { ComponentLibraryDetail, hasComponentGuidelines } = await loadBundledModule('src/component-library/component-library-detail.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  assert.equal(hasComponentGuidelines(STAGE_COMPONENT), true);
  assert.equal(hasComponentGuidelines({ id: 'plain', name: 'Plain' }), false);

  const defaultHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: STAGE_COMPONENT,
    allowedFrameOrigins: ['https://demo.example.com:443'],
    onCopyComponent: () => {},
  }));
  assert.match(defaultHtml, /data-detail-mode="preview"/);
  assert.match(defaultHtml, /comp-lib-back-btn/);
  assert.match(defaultHtml, /comp-lib-detail-more-btn/);
  assert.match(defaultHtml, /comp-lib-copy-summary-btn/);
  assert.match(defaultHtml, /data-variant="ghost"[^>]*data-testid="comp-lib-copy-summary-btn"|data-testid="comp-lib-copy-summary-btn"[^>]*data-variant="ghost"/);
  assert.doesNotMatch(defaultHtml, /data-variant="primary"[^>]*data-testid="comp-lib-copy-summary-btn"|data-testid="comp-lib-copy-summary-btn"[^>]*data-variant="primary"/);
  // 旧顶栏直铺控件不再直接出现在顶栏
  assert.doesNotMatch(defaultHtml, /comp-lib-mode-toggle/);
  assert.doesNotMatch(defaultHtml, /comp-lib-viewport-toggle/);
  assert.doesNotMatch(defaultHtml, /comp-lib-stage-theme-toggle/);
  assert.doesNotMatch(defaultHtml, /comp-lib-open-demo-btn/);
  assert.match(defaultHtml, /data-viewport="auto"/);
  // 存在 whenToUse/whenNotToUse 时预览下方渲染使用正反例并走流式高度
  assert.match(defaultHtml, /comp-lib-detail--flow/);
  assert.match(defaultHtml, /comp-lib-demo-full--flow/);
  assert.match(defaultHtml, /data-testid="comp-lib-guidelines"/);
  assert.match(defaultHtml, /推荐场景/);
  assert.match(defaultHtml, /提交表单/);
  assert.match(defaultHtml, /避免使用/);
  assert.match(defaultHtml, /纯跳转/);

  const noGuidelinesHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: { ...STAGE_COMPONENT, whenToUse: [], whenNotToUse: [] },
    allowedFrameOrigins: ['https://demo.example.com:443'],
    onCopyComponent: () => {},
  }));
  assert.doesNotMatch(noGuidelinesHtml, /comp-lib-detail--flow/);
  assert.doesNotMatch(noGuidelinesHtml, /data-testid="comp-lib-guidelines"/);

  const dualThemeHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: STAGE_COMPONENT,
    source: { name: 'Stage Kit', stage: { viewport: 'mobile', themes: ['light', 'dark'] } },
    allowedFrameOrigins: ['https://demo.example.com:443'],
    onCopyComponent: () => {},
  }));
  assert.match(dualThemeHtml, /comp-lib-detail-more-btn/);
  assert.match(dualThemeHtml, /comp-lib-iframe-stage--flow/);
  assert.match(dualThemeHtml, /comp-lib-iframe-wrap--mobile/);
  assert.match(dualThemeHtml, /data-viewport="mobile"/);
  assert.match(dualThemeHtml, /theme=light/);
});

test('parseStageResizeMessage: 严格校验来源与类型并钳制高度至 [160, 1600]', async () => {
  const { parseStageResizeMessage } = await loadBundledModule('src/component-library/component-demo-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const fakeWin = {};
  const otherWin = {};

  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: 280.2 } }, fakeWin), 281);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: 40 } }, fakeWin), 160);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: 3000 } }, fakeWin), 1600);

  // 忽略其他来源或非法载荷
  assert.equal(parseStageResizeMessage({ source: otherWin, data: { type: 'miyoo-stage:resize', height: 300 } }, fakeWin), null);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:other', height: 300 } }, fakeWin), null);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: 0 } }, fakeWin), null);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: -50 } }, fakeWin), null);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: Number.NaN } }, fakeWin), null);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: Number.POSITIVE_INFINITY } }, fakeWin), null);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: '300' } }, fakeWin), null);
  assert.equal(parseStageResizeMessage({ source: fakeWin, data: { type: 'miyoo-stage:resize', height: 300 } }, null), null);
});

test('miyoo-stage-kit: 嵌入模式通过 postMessage 上报 miyoo-stage:resize 高度并在 destroy 时断开监听', async () => {
  const { mountMiyooStage } = await import('../../../mcp/stage-kit/miyoo-stage-kit.js');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevResizeObserver = globalThis.ResizeObserver;
  const prevRaf = globalThis.requestAnimationFrame;

  /** @type {Array<{ payload: any, targetOrigin: string }>} */
  const posted = [];
  let disconnected = false;
  let currentHeight = 268.4;
  /** @type {(() => void) | null} */
  let roCallback = null;

  const makeEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      dataset: {},
      style: {},
      children: [],
      hidden: false,
      innerHTML: '',
      appendChild(child) { this.children.push(child); return child; },
      append(...nodes) { this.children.push(...nodes); },
      addEventListener() {},
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { height: currentHeight }; },
    };
    return el;
  };

  const parentWin = {
    postMessage(payload, targetOrigin) {
      posted.push({ payload, targetOrigin });
    },
  };
  const fakeWindow = {
    location: { search: '?c=demo&embed=1&theme=dark' },
    parent: parentWin,
  };
  fakeWindow.self = fakeWindow;
  fakeWindow.top = parentWin;

  globalThis.window = /** @type {any} */ (fakeWindow);
  globalThis.document = /** @type {any} */ ({
    documentElement: { style: {} },
    createElement: makeEl,
  });
  globalThis.requestAnimationFrame = (cb) => { cb(0); return 1; };
  globalThis.ResizeObserver = /** @type {any} */ (class {
    constructor(cb) { roCallback = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  });

  try {
    const root = makeEl('div');
    const handle = mountMiyooStage({
      root: /** @type {any} */ (root),
      stories: { demo: { id: 'demo', render() {} } },
    });
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0], { payload: { type: 'miyoo-stage:resize', height: 269 }, targetOrigin: '*' });

    // 同高度不重复上报
    roCallback?.();
    assert.equal(posted.length, 1);

    // 高度变化后上报新值
    currentHeight = 312.1;
    roCallback?.();
    assert.equal(posted.length, 2);
    assert.deepEqual(posted[1], { payload: { type: 'miyoo-stage:resize', height: 313 }, targetOrigin: '*' });

    handle.destroy();
    assert.equal(disconnected, true);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.ResizeObserver = prevResizeObserver;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

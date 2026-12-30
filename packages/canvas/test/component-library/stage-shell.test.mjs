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

test('appendStageThemeParam: 保留既有 query 与 hash 并安全覆写 theme', () => {
  assert.equal(
    appendStageThemeParam('https://demo.example.com/stage?c=button&theme=light#top', 'dark'),
    'https://demo.example.com/stage?c=button&theme=dark#top',
  );
  assert.equal(
    appendStageThemeParam('https://demo.example.com/stage?c=toast', 'light'),
    'https://demo.example.com/stage?c=toast&theme=light',
  );
  assert.equal(appendStageThemeParam('not-a-valid-url', 'dark'), 'not-a-valid-url');
  assert.equal(appendStageThemeParam('javascript:alert(1)', 'dark'), 'javascript:alert(1)');
  assert.equal(appendStageThemeParam('https://demo.example.com/stage', 'sepia'), 'https://demo.example.com/stage');
});

test('ComponentDemoFrame: 支持真实 375px 移动端居中画框与 theme 透传', async () => {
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
  }));
  assert.match(mobileThemedHtml, /comp-lib-iframe-stage/);
  assert.match(mobileThemedHtml, /comp-lib-iframe-wrap--mobile/);
  assert.match(mobileThemedHtml, /data-viewport="mobile"/);
  assert.match(mobileThemedHtml, /src="https:\/\/demo\.example\.com\/stage\?c=button&amp;theme=dark#demo"/);
});

test('ComponentLibraryDetail: 预览/文档切换、视口切换与可选双主题按钮显隐', async () => {
  const { ComponentLibraryDetail } = await loadBundledModule('src/component-library/component-library-detail.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const defaultHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: STAGE_COMPONENT,
    allowedFrameOrigins: ['https://demo.example.com:443'],
    onCopyComponent: () => {},
  }));
  assert.match(defaultHtml, /data-detail-mode="preview"/);
  assert.match(defaultHtml, /comp-lib-mode-toggle/);
  assert.match(defaultHtml, /comp-lib-viewport-toggle/);
  assert.doesNotMatch(defaultHtml, /comp-lib-stage-theme-toggle/);
  assert.match(defaultHtml, /data-viewport="auto"/);

  const dualThemeHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: STAGE_COMPONENT,
    source: { name: 'Stage Kit', stage: { viewport: 'mobile', themes: ['light', 'dark'] } },
    allowedFrameOrigins: ['https://demo.example.com:443'],
    onCopyComponent: () => {},
  }));
  assert.match(dualThemeHtml, /comp-lib-stage-theme-toggle/);
  assert.match(dualThemeHtml, /comp-lib-iframe-wrap--mobile/);
  assert.match(dualThemeHtml, /data-viewport="mobile"/);
  assert.match(dualThemeHtml, /theme=light/);
});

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

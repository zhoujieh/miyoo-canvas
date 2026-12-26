import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  adaptValueForCssSupports,
  buildUnitPresets,
  convertInspectorValue,
  formatSurfaceLength,
  hasNativeSurfaceUnit,
  isValidSurfaceStyleValue,
  parseSurfaceLength,
  resolveInspectorUnit,
  stepSurfaceLength,
} from '../../src/inspector/surface-unit-model.mjs';
import {
  buildHandoff,
  formatHandoffMarkdown,
  isStyleValue,
  replaceDraft,
} from '../../src/inspector/style-handoff-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] surface-unit-model 准确解析、格式化、步进与换算 px/rpx/pt/dp/vp', () => {
  assert.deepEqual(resolveInspectorUnit({ source: { kind: 'url' } }), {
    surfaceKind: 'web', unit: 'px', isNativeUnit: false, designWidth: null,
  });
  assert.deepEqual(resolveInspectorUnit({ source: { kind: 'miniapp', designWidth: 750 } }), {
    surfaceKind: 'miniapp', unit: 'rpx', isNativeUnit: true, designWidth: 750,
  });
  assert.equal(resolveInspectorUnit({ source: { kind: 'native-app', platform: 'ios' } }).unit, 'pt');
  assert.equal(resolveInspectorUnit({ source: { kind: 'native-app', platform: 'android' } }).unit, 'dp');
  assert.equal(resolveInspectorUnit({ source: { kind: 'native-app', platform: 'harmony' } }).unit, 'vp');

  assert.deepEqual(parseSurfaceLength('24rpx'), { value: 24, unit: 'rpx', raw: '24rpx' });
  assert.deepEqual(parseSurfaceLength('16 pt'), { value: 16, unit: 'pt', raw: '16 pt' });
  assert.deepEqual(parseSurfaceLength('14.5dp'), { value: 14.5, unit: 'dp', raw: '14.5dp' });
  assert.deepEqual(parseSurfaceLength('-2vp'), { value: -2, unit: 'vp', raw: '-2vp' });
  assert.deepEqual(parseSurfaceLength('12', 'dp'), { value: 12, unit: 'dp', raw: '12' });
  assert.equal(parseSurfaceLength('12foo'), null);

  assert.equal(formatSurfaceLength(16.04, 'rpx'), '16rpx');
  assert.equal(formatSurfaceLength(-0, 'pt'), '0pt');
  assert.equal(stepSurfaceLength('24rpx', 1), '25rpx');
  assert.equal(stepSurfaceLength('24rpx', 1, { shift: true }), '34rpx');
  assert.equal(stepSurfaceLength('4dp', -1, { shift: true, min: 0 }), '0dp');
  assert.equal(convertInspectorValue('16px', 'rpx', { w: 375, designWidth: 750 }), '32rpx');
  assert.equal(convertInspectorValue('32rpx', 'px', { w: 375, designWidth: 750 }), '16px');
  assert.equal(hasNativeSurfaceUnit('24rpx'), true);
  assert.equal(hasNativeSurfaceUnit('16px'), false);
  assert.deepEqual(buildUnitPresets([12, 16], 'vp'), [
    { value: '12vp', label: '12' },
    { value: '16vp', label: '16' },
  ]);
});

test('[业务] adaptValueForCssSupports 与 isStyleValue 不再把 rpx/pt/dp/vp 判为非法并拦截危险注入', () => {
  assert.equal(adaptValueForCssSupports('24rpx 12rpx'), '24px 12px');
  assert.equal(adaptValueForCssSupports('16pt'), '16px');
  assert.equal(adaptValueForCssSupports('14dp'), '14px');
  assert.equal(adaptValueForCssSupports('18vp'), '18px');

  // 模拟真实浏览器 CSS.supports：只认识 px，不认识 rpx/pt/dp/vp。
  const strictBrowserSupports = (_prop, value) => /^-?(?:\d+(?:\.\d+)?|\.\d+)px(?:\s+-?(?:\d+(?:\.\d+)?|\.\d+)px)*$/i.test(value);
  assert.equal(isValidSurfaceStyleValue('fontSize', '32rpx', { cssSupports: strictBrowserSupports }), true);
  assert.equal(isValidSurfaceStyleValue('padding', '16dp 24dp', { cssSupports: strictBrowserSupports }), true);
  assert.equal(isValidSurfaceStyleValue('borderRadius', '8pt', { cssSupports: strictBrowserSupports }), true);
  assert.equal(isValidSurfaceStyleValue('gap', '12vp', { cssSupports: strictBrowserSupports }), true);
  assert.equal(isValidSurfaceStyleValue('fontSize', '16px; color: red', { cssSupports: strictBrowserSupports }), false);
  assert.equal(isValidSurfaceStyleValue('background', 'url(https://evil.test/x)', { cssSupports: strictBrowserSupports }), false);

  const prevCss = globalThis.CSS;
  globalThis.CSS = { supports: strictBrowserSupports };
  try {
    assert.equal(isStyleValue('fontSize', '28rpx'), true);
    assert.equal(isStyleValue('margin', '12dp 16dp'), true);
    assert.equal(isStyleValue('letterSpacing', '0.5pt'), true);
    assert.equal(isStyleValue('height', '44vp'), true);
  } finally {
    globalThis.CSS = prevCss;
  }
});

test('[业务] buildHandoff 与 formatHandoffMarkdown 在存在端类型与单位时透传至修改单', () => {
  const miniappPage = {
    sceneId: 'mp-home',
    sceneTitle: '小程序首页',
    route: 'pages/home/index',
    device: { w: 375, h: 812 },
    surfaceKind: 'miniapp',
    unit: 'rpx',
  };
  const drafts = replaceDraft(
    new Map(),
    miniappPage,
    { selector: 'button.primary', tag: 'button', text: '立即下单' },
    [{ prop: 'fontSize', before: '28rpx', after: '32rpx', value: '32rpx' }],
  );
  const handoff = buildHandoff(drafts, '2026-12-25T00:00:00.000Z');
  assert.equal(handoff.pages[0].surfaceKind, 'miniapp');
  assert.equal(handoff.pages[0].unit, 'rpx');
  const md = formatHandoffMarkdown(handoff);
  assert.ok(md.includes('- 端类型：miniapp'));
  assert.ok(md.includes('- 单位：rpx'));
  assert.ok(md.includes('| 字号 (fontSize) | 28rpx | 32rpx |'));
});

test('[业务] StyleInspector 在小程序与原生端自动展示对应逻辑单位后缀', async () => {
  const savedWindow = globalThis.window;
  const savedCss = globalThis.CSS;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.window = {
    document: { documentElement: { dataset: {} } },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  globalThis.CSS = { supports: () => true };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const { StyleInspector } = await loadBundledModule('src/inspector/style-inspector.jsx', { shimReactDom: true });
    const html = renderToStaticMarkup(React.createElement(StyleInspector, {
      styles: {
        frame: { documentKey: 'doc-mp' },
        selectedPage: { sceneId: 'mp-1', route: 'pages/index/index', surfaceKind: 'miniapp', unit: 'rpx' },
        drafts: new Map(),
        refreshed: false,
        sharedCount: 1,
        element: {
          selector: '.price',
          tag: 'text',
          unit: 'rpx',
          hasDirectText: true,
          tokens: [],
          styles: {
            fontSize: { inline: '', computed: '32rpx' },
            gap: { inline: '', computed: '16rpx' },
            lineHeight: { inline: '', computed: '44rpx' },
          },
        },
        edit: () => {},
        restore: () => {},
      },
    }));
    assert.ok(html.includes('直接修改样式'));
    assert.equal(html.includes('text · .price · rpx'), false);
    assert.ok(html.includes('value="32"'));
    assert.ok(html.includes('value="16"'));
    assert.ok(html.includes('>rpx<'));
  } finally {
    globalThis.window = savedWindow;
    globalThis.CSS = savedCss;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.cancelAnimationFrame = savedCancelRaf;
  }
});

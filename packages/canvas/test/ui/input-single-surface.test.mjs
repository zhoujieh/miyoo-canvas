import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadDistCss } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function parseRules(css) {
  const rules = [];
  for (const match of css.matchAll(/([^{}@][^{}]*)\{([^{}]*)\}/g)) {
    rules.push({
      selector: match[1].trim(),
      body: match[2].trim(),
    });
  }
  return rules;
}

test('dist/workspace.css 单层输入表面契约覆盖常态/hover/focus-within/disabled 且无 !important 与黑名单排除链', () => {
  const distCss = loadDistCss();
  assert.doesNotMatch(
    distCss,
    /\.ui-input:not\(:has\([^)]*\)\):not\(:is\([^)]*\)\.ui-input\)/,
    '打包产物中不应残留高特异性 .ui-input 黑名单排除链',
  );
  assert.match(distCss, /:where\(\.ui-input\)\s*\{/, '应存在低特异性 :where(.ui-input) 默认基础规则');

  const rules = parseRules(distCss);
  const surfaceRule = rules.find(rule =>
    rule.selector.includes('.ui-field,.canvas-comment-input')
    && rule.body.includes('background-color:transparent')
    && rule.body.includes('background-image:none')
    && rule.body.includes('border:0'),
  );
  assert.ok(surfaceRule, '未找到 ui/shell-overlays.css 单层输入表面契约规则');
  assert.doesNotMatch(surfaceRule.body, /!important/i, '单层输入表面契约严禁使用 !important');
  for (const state of [':hover', ':focus-within', ':disabled', '[aria-disabled=true]', '[data-disabled=true]']) {
    assert.ok(
      surfaceRule.selector.includes(state),
      `单层输入表面契约缺少状态选择器：${state}`,
    );
  }
  assert.ok(
    !distCss.includes('.ui-panel-grid .canvas-inspector-color-field .ui-input{background-color:transparent}'),
    '不应保留已废弃的颜色输入组局部透明补丁',
  );
  assert.ok(
    !distCss.includes('.change-sheet-popover .canvas-comment-input .ui-input{background-color:transparent}'),
    '不应保留已废弃的评论输入局部透明补丁',
  );

  const shapeRule = rules.find(rule =>
    rule.selector.includes('.ui-field,.canvas-comment-input')
    && rule.body.includes('border-radius:0')
    && rule.body.includes('box-shadow:none'),
  );
  assert.ok(shapeRule, '未找到 ui/primitives.css 单层输入圆角/阴影清零契约规则');
  assert.doesNotMatch(shapeRule.body, /!important/i, '单层输入圆角/阴影契约严禁使用 !important');
  for (const state of [':hover', ':focus-within', ':disabled', '[aria-disabled=true]', '[data-disabled=true]']) {
    assert.ok(
      shapeRule.selector.includes(state),
      `单层输入圆角/阴影契约缺少状态选择器：${state}`,
    );
  }

  assert.match(
    distCss,
    /\.ui-field:not\(:has\(:disabled,\[aria-disabled=true\],\[data-disabled=true\]\)\):hover\{[^}]*background-color:/,
    '复合外壳 .ui-field 应统一承担 hover 反馈',
  );
  assert.match(
    distCss,
    /\.ui-input\.ui-search-input\{background-color:var\(--fill-input\)\}/,
    'SearchInput 应使用单一 --fill-input 填充底色',
  );
  assert.match(
    distCss,
    /\.ui-input\.ui-search-input:hover:not\(:disabled\):not\(\[data-disabled=true\]\):not\(\[aria-disabled=true\]\)\{background-color:var\(--fill-input-hover\)\}/,
    'SearchInput hover 应使用 --fill-input-hover',
  );
  assert.match(
    distCss,
    /\.ui-search-input\{border-radius:var\(--control-radius,\s*8px\)\}/,
    'SearchInput 默认形态应消费主题变量 --control-radius',
  );
  assert.match(
    distCss,
    /\.ui-search-input\[data-shape=pill\][^{]*\{border-radius:var\(--control-radius-pill,\s*9999px\)\}/,
    'SearchInput pill 形态应消费主题变量 --control-radius-pill (9999px)',
  );
  assert.match(
    distCss,
    /\.ui-segmented\{[^}]*border-radius:var\(--control-radius,\s*var\(--radius-element,\s*8px\)\)/,
    'Segmented 外轨应消费主题变量 --control-radius',
  );
  assert.match(
    distCss,
    /\.ui-segment-thumb\{[^}]*border-radius:max\(2px,\s*calc\(var\(--control-radius,\s*8px\) - var\(--control-inset,\s*3px\)\)\)/,
    'Segmented 滑块应消费同心圆角公式',
  );
  assert.match(
    distCss,
    /\.ui-field\{[^}]*border-radius:var\(--control-radius\)/,
    '复合输入框 .ui-field 应消费主题变量 --control-radius',
  );
  assert.match(
    distCss,
    /button\.ui-section-header:hover\{background-color:transparent;/,
    '折叠面板标题 hover 须保持透明无灰底',
  );
  assert.match(
    distCss,
    /\.global-settings-bg-row\{[^}]*display:flex;flex-wrap:wrap;justify-content:flex-end/,
    '画布背景色块行须改为 flex-wrap 换行',
  );
  assert.match(
    distCss,
    /\.global-settings-bg-option\{[^}]*flex:0 0 36px;inline-size:36px;block-size:36px/,
    '画布背景色块须固定 36x36 正方形',
  );
});

test('SearchInput 支持 pill/rounded 双形态与默认图标清空，SearchPillInput 保持 pill 别名，Segmented 支持 shape', async () => {
  const { SearchInput, SearchPillInput } = await loadBundledModule('src/ui/core-controls.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { Segmented } = await loadBundledModule('src/ui/index.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const roundedHtml = renderToStaticMarkup(React.createElement(SearchInput, {
    label: '搜索图标',
    isLabelHidden: true,
    value: 'alarm',
    onChange() {},
  }));
  assert.match(roundedHtml, /ui-input ui-search-input ui-search-rounded/);
  assert.match(roundedHtml, /data-shape="rounded"/);
  assert.match(roundedHtml, /data-glyph="Search"/);
  assert.match(roundedHtml, /type="button"/, '有值时默认 hasClear 应渲染清空按钮');

  const pillHtml = renderToStaticMarkup(React.createElement(SearchInput, {
    shape: 'pill',
    label: '搜索项目',
    isLabelHidden: true,
    value: '',
    hasClear: false,
    onChange() {},
  }));
  assert.match(pillHtml, /ui-input ui-search-input ui-search-input-pill ui-search-pill/);
  assert.match(pillHtml, /data-shape="pill"/);
  assert.match(pillHtml, /data-glyph="Search"/);
  assert.doesNotMatch(pillHtml, /type="button"/, 'hasClear=false 时不应渲染清空按钮');

  const aliasHtml = renderToStaticMarkup(React.createElement(SearchPillInput, {
    label: '搜索',
    isLabelHidden: true,
    value: '',
    onChange() {},
  }));
  assert.match(aliasHtml, /ui-input ui-search-input ui-search-input-pill ui-search-pill/);

  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
  const segDefaultHtml = renderToStaticMarkup(React.createElement(Segmented, {
    label: '模式',
    options,
    value: 'a',
    onChange() {},
  }));
  assert.match(segDefaultHtml, /class="ui-segmented ui-segmented--pill"[^>]*data-shape="pill"/);

  const segRoundedHtml = renderToStaticMarkup(React.createElement(Segmented, {
    shape: 'rounded',
    label: '设备类别',
    options,
    value: 'a',
    onChange() {},
  }));
  assert.match(segRoundedHtml, /class="ui-segmented ui-segmented--rounded"[^>]*data-shape="rounded"/);
});

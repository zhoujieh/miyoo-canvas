import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDistCss } from '../helpers/dist-css-contract.mjs';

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
    rule.selector.includes('.ui-field,.canvas-comment-input,.canvas-token-search')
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
    rule.selector.includes('.ui-field,.canvas-comment-input,.canvas-token-search')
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
});

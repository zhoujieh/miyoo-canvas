import assert from 'node:assert/strict';
import test from 'node:test';
import { distCssDeclarations, distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';

test('全画布按钮四类 variant 在浅深色下状态收敛，不再出现通用 hover/active 错色覆写', () => {
  const distCss = loadDistCss();

  assert.doesNotMatch(
    distCss,
    /:is\(\.ui-button,\.ui-icon-button\):not\(\[data-variant=ghost\][^)]*\):hover\{background-color:var\(--fill-hover\)/,
    '不应再对所有非 ghost 按钮统一覆盖 hover 为 --fill-hover',
  );
  assert.doesNotMatch(
    distCss,
    /\.ui-button:active,\.ui-icon-button:active\{/,
    '不应全局覆写 .ui-button:active 背景色',
  );
  assert.doesNotMatch(
    distCss,
    /\.change-sheet-popover\s+\.ui-button\[data-variant=primary\][^{]*:hover/,
    'primary hover 应全局统一，不再局限于 .change-sheet-popover',
  );

  for (const variant of ['primary', 'secondary', 'ghost', 'destructive']) {
    assert.ok(
      distCssHasRule(new RegExp(`\\[data-variant=${variant}\\]:not\\(:disabled,\\[aria-disabled=true\\]\\):hover`)),
      `${variant} 按钮需具备统一 :hover 态`,
    );
    assert.ok(
      distCssHasRule(new RegExp(`\\[data-variant=${variant}\\]:not\\(:disabled,\\[aria-disabled=true\\]\\):active`)),
      `${variant} 按钮需具备统一 :active 态`,
    );
  }
  const primaryHover = distCssDeclarations(':is(.ui-button, .ui-icon-button)[data-variant="primary"]:not(:disabled, [aria-disabled="true"]):hover');
  assert.match(primaryHover.get('background-color') ?? '', /color-mix\(in srgb,\s*var\(--colors-primary\).*var\(--colors-on-primary\)\)/);
  assert.equal(primaryHover.get('color'), 'var(--colors-on-primary)');

  const focusVisible = distCssDeclarations('html[data-input-modality="keyboard"] :is(.ui-button, .ui-icon-button):focus-visible');
  assert.equal(focusVisible.get('outline'), '2px solid var(--focus-ring)', '按钮需具备统一键盘 :focus-visible 聚焦环');

  assert.match(
    distCss,
    /:root\[data-theme=dark\][^{]*\{[^}]*--color-on-error:\s*#18181[bB]\b/,
    '深色模式下 destructive 按钮前景须映射为深色 #18181B 以保证对比度',
  );
});

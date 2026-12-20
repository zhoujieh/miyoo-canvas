import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { canvasRoot } from '../helpers/esbuild-test-helper.mjs';

test('全画布按钮四类 variant 在浅深色下状态收敛，不再出现通用 hover/active 错色覆写', () => {
  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const motionCss = readFileSync(path.join(canvasRoot, 'src/ui/motion/motion.css'), 'utf8');

  // 禁止将所有非 ghost 按钮 hover 覆盖为 --fill-hover（会导致深/浅色 primary 与 destructive 失真）
  assert.doesNotMatch(
    shellCss,
    /:is\(\.ui-button,\s*\.ui-icon-button\):not\(\[data-variant="ghost"\][^)]*\):hover\s*\{\s*background-color:\s*var\(--fill-hover\)/,
    '不应再对所有非 ghost 按钮统一覆盖 hover 为 --fill-hover',
  );
  // 禁止 motion.css 对所有 .ui-button:active 统一改写背景色
  assert.doesNotMatch(
    motionCss,
    /\.ui-button:active,\s*\.ui-icon-button:active\s*\{/,
    'motion.css 不应全局覆写 .ui-button:active 背景色',
  );
  // 禁止只在 .change-sheet-popover 内局部修补 primary hover
  assert.doesNotMatch(
    shellCss,
    /\.change-sheet-popover\s+\.ui-button\[data-variant="primary"\][^{]*:hover/,
    'primary hover 应全局统一，不再局限于 .change-sheet-popover',
  );

  // primary / secondary / ghost / destructive 四类 variant 均具备明确的 hover / active / disabled / focus-visible 规则
  for (const variant of ['primary', 'secondary', 'ghost', 'destructive']) {
    assert.match(
      shellCss,
      new RegExp(`\\[data-variant="${variant}"\\]:not\\(:disabled,\\s*\\[aria-disabled="true"\\]\\):hover`),
      `${variant} 按钮需具备统一 :hover 态`,
    );
    assert.match(
      shellCss,
      new RegExp(`\\[data-variant="${variant}"\\]:not\\(:disabled,\\s*\\[aria-disabled="true"\\]\\):active`),
      `${variant} 按钮需具备统一 :active 态`,
    );
  }
  assert.match(
    shellCss,
    /:is\(\.ui-button,\s*\.ui-icon-button\)\[data-variant="primary"\]:not\(:disabled,\s*\[aria-disabled="true"\]\):hover\s*\{[^}]*background-color:\s*color-mix\(in srgb,\s*var\(--colors-primary\)[^;]+var\(--colors-on-primary\)\)[^}]*color:\s*var\(--colors-on-primary\)/,
    'primary 按钮 hover 态需保持 --colors-on-primary 前景与 --colors-primary 协调底色',
  );
  assert.match(
    shellCss,
    /:is\(\.ui-button,\s*\.ui-icon-button\):focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/,
    '按钮需具备统一 :focus-visible 聚焦环',
  );
  assert.match(
    shellCss,
    /:root\[data-theme="dark"\][^{]*\{[^}]*--color-on-error:\s*var\(--colors-on-primary\)/,
    '深色模式下 destructive 按钮前景需映射为 --colors-on-primary 以保证对比度',
  );
});

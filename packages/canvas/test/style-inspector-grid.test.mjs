import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isLowContrastSwatch } from '../src/workspace/color-contrast.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const canvasRoot = path.resolve(here, '..');

const nodeBundlePlugin = {
  name: 'node-test-resolver',
  setup(plugin) {
    plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
    plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
    plugin.onResolve({ filter: /^(react|react-dom|lucide|lucide-react|morphicons)(\/|$)/ }, args => ({
      path: import.meta.resolve(args.path),
      external: true,
    }));
  },
};

async function loadBundledModule(entry) {
  const result = await build({
    absWorkingDir: canvasRoot,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [nodeBundlePlugin],
    loader: { '.jsx': 'jsx', '.css': 'empty' },
  });
  const code = result.outputFiles[0].text;
  return import('data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64'));
}

test('tokens.css 定义面板栅格 token 且栅格 CSS 不写死像素字面量', async () => {
  const [tokens, primitives, shell] = await Promise.all([
    readFile(path.join(canvasRoot, 'src/tokens.css'), 'utf8'),
    readFile(path.join(canvasRoot, 'src/ui/primitives.css'), 'utf8'),
    readFile(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8'),
  ]);
  for (const decl of [
    '--grid-gap: 8px;',
    '--grid-action: 24px;',
    '--field-prefix: 20px;',
    '--field-height: 28px;',
  ]) {
    assert.ok(tokens.includes(decl), `缺少 token 声明：${decl}`);
  }
  assert.match(primitives, /\.ui-panel-grid[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)\s+var\(--grid-action\)/);
  assert.match(primitives, /\.ui-panel-grid[\s\S]*column-gap:\s*var\(--grid-gap\)/);
  assert.match(primitives, /\.ui-panel-grid[\s\S]*row-gap:\s*var\(--grid-gap\)/);
  assert.match(shell, /\.ui-panel-grid[\s\S]*> \.ui-field-prefix[\s\S]*var\(--field-prefix\)/);
  assert.match(shell, /\.ui-icon-button\[aria-pressed="true"\][\s\S]*background-color:\s*var\(--fill-selected\)/);
  assert.match(shell, /\.ui-icon-button\[aria-pressed="true"\][\s\S]*color:\s*var\(--colors-text\)/);
});

test('swatch 在控件填充底色上准确识别低对比度环', () => {
  assert.equal(isLowContrastSwatch('#e4e4e6', 'light', 1.5, { backdrop: 'control' }), true);
  assert.equal(isLowContrastSwatch('#123456', 'light', 1.5, { backdrop: 'control' }), false);
  assert.equal(isLowContrastSwatch('#343437', 'dark', 1.5, { backdrop: 'control' }), true);
  assert.equal(isLowContrastSwatch('#f4f4f5', 'dark', 1.5, { backdrop: 'control' }), false);
});

test('stepNumericValue 与 numericValue 按普通/Shift步长与边界计算', async () => {
  const { numericValue, stepNumericValue } = await loadBundledModule('src/inspector/canvas-inspector-controls.jsx');
  assert.equal(numericValue('16px'), 16);
  assert.equal(numericValue('0'), 0);
  assert.equal(numericValue('65%', '%'), 65);
  assert.equal(numericValue('16px', '%'), null);

  assert.equal(stepNumericValue(16, 1), 17);
  assert.equal(stepNumericValue(16, 1, { shift: true }), 26);
  assert.equal(stepNumericValue(16, -1, { shift: true, min: 0 }), 6);
  assert.equal(stepNumericValue(5, -1, { shift: true, min: 0 }), 0);
  assert.equal(stepNumericValue(95, 1, { shift: true, max: 100 }), 100);
  assert.equal(stepNumericValue(0.4, 1, { step: 0.1 }), 0.5);
  assert.equal(stepNumericValue(0.4, 1, { step: 0.1, shift: true }), 1.4);
});

test('排版区按 字重|字号 -> 行高|字距 -> 对齐 顺序渲染，且字体族插槽默认空、注入时不打乱结构', async () => {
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
    const { StyleSections } = await loadBundledModule('src/inspector/style-inspector.jsx');
    const styleProps = [
      'left', 'top', 'width', 'height', 'margin', 'gap', 'padding', 'opacity', 'borderRadius',
      'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'textAlign',
      'color', 'backgroundColor', 'fill', 'borderColor', 'stroke', 'borderWidth',
    ];
    const element = {
      selector: '#demo',
      tag: 'a',
      tokens: [],
      styles: Object.fromEntries(styleProps.map(prop => [prop, {
        inline: '',
        computed: prop === 'fontWeight' ? '400'
          : prop === 'fontSize' ? '16px'
            : prop === 'lineHeight' ? '24px'
              : prop === 'letterSpacing' ? '0px'
                : prop === 'textAlign' ? 'start'
                  : prop === 'opacity' ? '1'
                    : prop.includes('color') || prop.includes('Color') || prop === 'fill' || prop === 'stroke' ? '#123456'
                      : '0px',
      }])),
    };

    const baseMarkup = renderToStaticMarkup(React.createElement(StyleSections, {
      css: false,
      element,
      targetKey: 'doc:#demo',
      onlyChanges: false,
      changes: [],
      disabled: false,
      onChange: () => {},
    }));
    const typoSection = baseMarkup.match(/aria-label="排版"[\s\S]*?(?=<section aria-label="填充")/)?.[0] ?? '';
    assert.ok(typoSection.length > 0, '应渲染排版区块');
    assert.ok(!typoSection.includes('reserved-font-family'));
    assert.ok(!/>\s*px\s*</i.test(baseMarkup), '普通视图不得渲染 px 单位文本');
    assert.ok(!/Increment |Decrement /i.test(baseMarkup), '不得渲染步进箭头按钮');
    assert.ok(!typoSection.includes('垂直对齐'), '本期不得新增垂直对齐');

    const weightPos = typoSection.indexOf('字重');
    const sizePos = typoSection.indexOf('字号');
    const lineHeightPos = typoSection.indexOf('行高');
    const letterPos = typoSection.indexOf('字距');
    const alignPos = typoSection.indexOf('对齐');
    assert.ok(weightPos < sizePos && sizePos < lineHeightPos && lineHeightPos < letterPos && letterPos < alignPos,
      '排版行顺序须为 字重|字号 -> 行高|字距 -> 对齐');

    const withFontSlot = renderToStaticMarkup(React.createElement(StyleSections, {
      css: false,
      element,
      targetKey: 'doc:#demo',
      onlyChanges: false,
      changes: [],
      disabled: false,
      onChange: () => {},
      fontFamilyRow: React.createElement('div', { className: 'ui-panel-grid-span-2', 'data-testid': 'reserved-font-family' }, 'Inter'),
    }));
    const slotSection = withFontSlot.match(/aria-label="排版"[\s\S]*?(?=<section aria-label="填充")/)?.[0] ?? '';
    const slotPos = slotSection.indexOf('reserved-font-family');
    const weightAfterSlot = slotSection.indexOf('字重');
    assert.ok(slotPos > 0 && slotPos < weightAfterSlot, '字体族占位行须位于排版首行、字重|字号之前');

    const changedMarkup = renderToStaticMarkup(React.createElement(StyleSections, {
      css: false,
      element,
      targetKey: 'doc:#demo',
      onlyChanges: false,
      changes: [{ prop: 'fontSize', value: '18px', before: '16px' }],
      disabled: false,
      onChange: () => {},
    }));
    assert.ok(!changedMarkup.includes('data-changed'), '已改属性行不得渲染 data-changed 圆点');
    assert.ok(!/aria-label="还原/.test(changedMarkup), '已改属性行不得渲染行内还原按钮');
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
    if (savedCss === undefined) delete globalThis.CSS;
    else globalThis.CSS = savedCss;
    if (savedRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = savedRaf;
    if (savedCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = savedCancelRaf;
  }
});

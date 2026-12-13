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

test('parseFourSides / areFourSidesEqual / formatFourSides / updateFourSide 处理简写与小数精度保留', async () => {
  const { parseFourSides, areFourSidesEqual, formatFourSides, updateFourSide } = await loadBundledModule('src/inspector/canvas-inspector-controls.jsx');
  assert.deepEqual(parseFourSides('12px'), [12, 12, 12, 12]);
  assert.deepEqual(parseFourSides('10px 20px'), [10, 20, 10, 20]);
  assert.deepEqual(parseFourSides('10px 20px 30px'), [10, 20, 30, 20]);
  assert.deepEqual(parseFourSides('1px 2px 3px 4px'), [1, 2, 3, 4]);
  assert.deepEqual(parseFourSides('0'), [0, 0, 0, 0]);
  assert.equal(parseFourSides('10px / 20px'), null);
  assert.equal(parseFourSides('var(--space-4)'), null);
  assert.equal(parseFourSides('50%'), null);

  assert.equal(areFourSidesEqual([12, 12, 12, 12]), true);
  assert.equal(areFourSidesEqual([10, 20, 10, 20]), false);

  assert.equal(formatFourSides([12, 12, 12, 12]), '12px');
  assert.equal(formatFourSides([10, 20, 10, 20]), '10px 20px 10px 20px');
  assert.equal(formatFourSides([4, 8, 12, 16]), '4px 8px 12px 16px');
  assert.equal(formatFourSides([12.5, 12.5, 12.5, 12.5]), '12.5px');
  assert.equal(formatFourSides([4.25, 8.25, 12.25, 18]), '4.25px 8.25px 12.25px 18px');

  const editedBl = updateFourSide('4.25px 8.25px 12.25px 16.25px', 3, 18);
  assert.equal(formatFourSides(editedBl), '4.25px 8.25px 12.25px 18px');
  const editedBr = updateFourSide(editedBl, 2, 22);
  assert.equal(formatFourSides(editedBr), '4.25px 8.25px 22px 18px');
  const editedHighPrec = updateFourSide('4.125px 8.25px 12.25px 16.25px', 3, 18);
  assert.equal(formatFourSides(editedHighPrec), '4.125px 8.25px 12.25px 18px');
  const reunited = updateFourSide('4.25px 4.25px 4.25px 16.25px', 3, 4.25);
  assert.equal(formatFourSides(reunited), '4.25px');
});

test('内边距与圆角按统一/四值自动决定折叠或展开，并使用同一切换按钮', async () => {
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
    const makeElement = (padding, borderRadius) => ({
      selector: '#box',
      tag: 'div',
      tokens: [],
      styles: {
        opacity: { inline: '', computed: '1' },
        padding: { inline: '', computed: padding },
        borderRadius: { inline: '', computed: borderRadius },
      },
    });

    const uniformMarkup = renderToStaticMarkup(React.createElement(StyleSections, {
      css: false,
      element: makeElement('12px', '8px'),
      targetKey: 'doc:#box-uniform',
      changes: [],
      disabled: false,
      onChange: () => {},
    }));
    const uniformAppearance = uniformMarkup.match(/<section aria-label="外观"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.ok(uniformMarkup.includes('data-four-side="padding"'));
    assert.ok(uniformAppearance.includes('data-four-side="borderRadius"'));
    assert.ok(!uniformMarkup.includes('data-four-side-extra='));
    assert.equal((uniformMarkup.match(/ui-four-side-toggle ui-panel-grid-action/g) ?? []).length, 2);
    assert.ok(uniformMarkup.includes('aria-label="分别设置内边距"'));
    assert.ok(uniformAppearance.includes('aria-label="分别设置圆角"'));
    assert.equal((uniformMarkup.match(/aria-pressed="false"/g) ?? []).length, 2);
    const uOpacityPos = uniformAppearance.indexOf('不透明度');
    const uRadiusPos = uniformAppearance.indexOf('圆角');
    const uTogglePos = uniformAppearance.indexOf('分别设置圆角');
    assert.ok(uOpacityPos > 0 && uOpacityPos < uRadiusPos && uRadiusPos < uTogglePos,
      '外观首行须按 不透明度 | 统一圆角 | 分别设置圆角 排列');

    const splitMarkup = renderToStaticMarkup(React.createElement(StyleSections, {
      css: false,
      element: makeElement('10px 16px', '4px 8px 12px 16px'),
      targetKey: 'doc:#box-split',
      changes: [],
      disabled: false,
      onChange: () => {},
    }));
    const splitAppearance = splitMarkup.match(/<section aria-label="外观"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.ok(splitMarkup.includes('data-four-side-extra="padding"'));
    assert.ok(splitAppearance.includes('data-four-side="borderRadius"'));
    assert.equal((splitAppearance.match(/data-four-side-extra="borderRadius"/g) ?? []).length, 2);
    assert.equal((splitMarkup.match(/aria-pressed="true"/g) ?? []).length, 2);
    assert.ok(splitAppearance.includes('placeholder="—"'), '圆角展开态须保留统一输入框并显示混合占位符');
    for (const label of ['上内边距', '右内边距', '下内边距', '左内边距', '左上圆角', '右上圆角', '左下圆角', '右下圆角']) {
      assert.ok(splitMarkup.includes(label), `展开态缺少输入框标签：${label}`);
    }
    const order = ['不透明度', '圆角', '分别设置圆角', '左上圆角', '右上圆角', '左下圆角', '右下圆角'].map(lbl => splitAppearance.indexOf(lbl));
    assert.ok(order.every((pos, i) => pos > 0 && (i === 0 || order[i - 1] < pos)),
      '圆角展开态须保持首行原位，并在下方按 左上/右上、左下/右下 两排排列');
    const cornerValue = label => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = splitAppearance.match(new RegExp(`${escaped}[\\s\\S]*?<input[^>]*value="([^"]*)"`));
      return match?.[1];
    };
    assert.equal(cornerValue('左上圆角'), '4');
    assert.equal(cornerValue('右上圆角'), '8');
    assert.equal(cornerValue('左下圆角'), '16');
    assert.equal(cornerValue('右下圆角'), '12');

    const complexMarkup = renderToStaticMarkup(React.createElement(StyleSections, {
      css: false,
      element: makeElement('12px', '50%'),
      targetKey: 'doc:#box-complex',
      changes: [],
      disabled: false,
      onChange: () => {},
    }));
    const complexAppearance = complexMarkup.match(/<section aria-label="外观"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.ok(complexAppearance.includes('不透明度'));
    assert.ok(complexAppearance.includes('data-style-property="borderRadius"'));
    assert.ok(!complexAppearance.includes('ui-four-side-toggle'));

    const onlyRadiusChanged = renderToStaticMarkup(React.createElement(StyleSections, {
      css: false,
      element: makeElement('12px', '8px'),
      targetKey: 'doc:#box-only-radius',
      changes: [{ prop: 'borderRadius', value: '12px', before: '8px' }],
      disabled: false,
      onChange: () => {},
    }));
    assert.match(onlyRadiusChanged, /data-four-side="borderRadius"[^]*不透明度[^]*分别设置圆角/);
    assert.match(onlyRadiusChanged, /data-four-side="padding"/);
    assert.doesNotMatch(onlyRadiusChanged, /字段筛选|仅看已改动|全部字段/);
    assert.ok(onlyRadiusChanged.includes('data-four-side="borderRadius"'));
    assert.doesNotMatch(onlyRadiusChanged.match(/data-four-side="borderRadius"[^]*?分别设置圆角/)[0], /ui-panel-grid-span-2/);

    const makeTokenElement = (opacity, borderRadius) => ({
      selector: '#box',
      tag: 'div',
      tokens: [
        { name: '--opacity-muted', value: '0.5' },
        { name: '--radius-card', value: '16px' },
      ],
      styles: {
        opacity: { inline: opacity, computed: '0.5' },
        borderRadius: { inline: borderRadius, computed: borderRadius === 'var(--radius-card)' ? '16px' : borderRadius },
      },
    });

    for (const [label, radiusValue, expectedExtraRows] of [
      ['折叠态', '4px', 0],
      ['展开态', '4px 8px 12px 16px', 2],
    ]) {
      const markup = renderToStaticMarkup(React.createElement(StyleSections, {
        css: false,
        element: makeTokenElement('var(--opacity-muted)', radiusValue),
        targetKey: `doc:#box-token-${label}`,
        changes: [],
        disabled: false,
        onChange: () => {},
      }));
      const appearance = markup.match(/<section aria-label="外观"[\s\S]*?<\/section>/)?.[0] ?? '';
      const firstRow = appearance.match(/data-four-side="borderRadius"[\s\S]*?(?=<div[^>]*data-four-side-extra="borderRadius"|<\/div><\/div><\/section>)/)?.[0] ?? '';
      assert.ok(firstRow.includes('--opacity-muted'), `${label}：同排首行须包含不透明度 Token`);
      assert.ok(!firstRow.includes('ui-panel-grid-span-2'), `${label}：同排不透明度 Token 与统一圆角均不得占两列`);
      assert.ok(!/>\s*不透明度\s*</.test(firstRow), `${label}：同排不透明度 Token 不得额外渲染换行标题`);
      assert.equal((appearance.match(/data-four-side-extra="borderRadius"/g) ?? []).length, expectedExtraRows);
      const tokenPos = firstRow.indexOf('--opacity-muted');
      const radiusPos = firstRow.indexOf('>圆角<');
      const togglePos = firstRow.indexOf('aria-label="分别设置圆角"');
      assert.ok(tokenPos > 0 && tokenPos < radiusPos && radiusPos < togglePos,
        `${label}：首行须保持 不透明度 Token -> 圆角 -> 分别设置圆角 顺序`);
    }

    for (const [caseName, elementArg, paired, changesArg] of [
      ['圆角同为 Token', makeTokenElement('var(--opacity-muted)', 'var(--radius-card)'), false, []],
      ['圆角为复杂值', makeTokenElement('var(--opacity-muted)', '50%'), false, []],
      ['仅不透明度改动', makeTokenElement('var(--opacity-muted)', '4px'), true, [{ prop: 'opacity', value: 'var(--opacity-muted)', before: '1' }]],
    ]) {
      const standaloneMarkup = renderToStaticMarkup(React.createElement(StyleSections, {
        css: false,
        element: elementArg,
        targetKey: `doc:#box-standalone-${caseName}`,
        changes: changesArg,
        disabled: false,
        onChange: () => {},
      }));
      const standaloneAppearance = standaloneMarkup.match(/<section aria-label="外观"[\s\S]*?<\/section>/)?.[0] ?? '';
      assert.ok(standaloneAppearance.includes('--opacity-muted'), `${caseName}：应渲染不透明度 Token`);
      if (paired) {
        assert.match(standaloneAppearance, /data-four-side="borderRadius"[^]*--opacity-muted[^]*分别设置圆角/);
        assert.doesNotMatch(standaloneAppearance, /ui-panel-grid-span-2/);
        continue;
      }
      assert.ok(standaloneAppearance.includes('ui-panel-grid-span-2'), `${caseName}：独立行不透明度 Token 须保持占两列`);
      assert.ok(/>\s*不透明度\s*</.test(standaloneAppearance), `${caseName}：独立行不透明度 Token 须保留标题`);
    }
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

test('SVG 根和子图形均保留可编辑填色输入框，交替选择不沿用旧值', async t => {
  for (const key of ['window', 'CSS', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => saved ? Object.defineProperty(globalThis, key, saved) : delete globalThis[key]);
  }
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.CSS = { supports: () => true };
  globalThis.window = {
    localStorage: { getItem: () => '["填充"]' },
    document: { documentElement: { dataset: {} } },
    matchMedia: () => ({ matches: false }),
  };
  const { StyleSections } = await loadBundledModule('src/inspector/style-inspector.jsx');
  for (const [tag, computed] of [['svg', '#2266aa'], ['rect', '#11aa55'], ['svg', '#993366']]) {
    const markup = renderToStaticMarkup(React.createElement(StyleSections, {
      element: { tag, selector: tag, isSvg: true, isSvgGraphic: true, tokens: [],
        styles: { fill: { inline: computed, computed } } },
      targetKey: 'doc:' + tag, changes: [], disabled: false, onChange() {},
    }));
    const input = markup.match(/<input\b[^>]*data-style-property="fill"[^>]*>/)?.[0];
    assert.ok(input, tag);
    assert.doesNotMatch(input, /\s(?:disabled|readonly)\b/i);
    assert.ok(input.toLowerCase().includes('value="' + computed + '"'), input);
  }
});

test('填充与描边按元素动态显示，三段颜色组与移除/分别设置行为一致', async t => {
  for (const key of ['window', 'CSS', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => saved ? Object.defineProperty(globalThis, key, saved) : delete globalThis[key]);
  }
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.CSS = { supports: () => true };
  globalThis.window = {
    localStorage: { getItem: () => '["填充","描边"]' },
    document: { documentElement: { dataset: {} } },
    matchMedia: () => ({ matches: false }),
  };
  const { StyleSections } = await loadBundledModule('src/inspector/style-inspector.jsx');
  const { parseColorParts, isTransparentColor, formatColorWithAlpha } = await loadBundledModule('src/inspector/canvas-inspector-controls.jsx');

  assert.deepEqual(parseColorParts('rgba(18, 52, 86, 0.5)'), { hex: '#123456', alpha: 50 });
  assert.equal(isTransparentColor('rgba(0, 0, 0, 0)'), true);
  assert.equal(isTransparentColor('transparent'), true);
  assert.equal(isTransparentColor('rgb(255, 255, 255)'), false);
  assert.equal(formatColorWithAlpha('#123456', 100), '#123456');
  assert.equal(formatColorWithAlpha('#123456', 50), 'rgba(18, 52, 86, 0.5)');

  const baseStyles = (overrides = {}) => ({
    color: { inline: '', computed: 'rgb(18, 52, 86)' },
    backgroundColor: { inline: '', computed: 'rgba(0, 0, 0, 0)' },
    fill: { inline: '', computed: 'rgb(0, 0, 0)' },
    borderColor: { inline: '', computed: 'rgb(0, 0, 0)' },
    stroke: { inline: '', computed: 'none' },
    borderWidth: { inline: '', computed: '0px' },
    border: { inline: '', computed: '0px none rgb(0, 0, 0)' },
    ...overrides,
  });

  // 1. 普通文字段落：只出现文字颜色（无移除按钮），不出现背景色、图形填色、描边
  const textPara = renderToStaticMarkup(React.createElement(StyleSections, {
    css: false,
    element: { selector: 'p', tag: 'p', hasDirectText: true, isSvg: false, isSvgGraphic: false, tokens: [], styles: baseStyles() },
    targetKey: 'doc:p', changes: [], disabled: false, onChange() {},
  }));
  assert.ok(textPara.includes('aria-label="填充"'));
  assert.ok(textPara.includes('data-style-property="color"'));
  assert.ok(textPara.includes('文字颜色不透明度'));
  assert.ok(textPara.includes('canvas-inspector-color-alpha'));
  assert.ok(!textPara.includes('data-style-property="backgroundColor"'));
  assert.ok(!textPara.includes('data-style-property="fill"'));
  assert.ok(!textPara.includes('移除文字颜色'));
  assert.ok(!textPara.includes('aria-label="描边"'));

  // 2. 有背景有边框但无直接文字的卡片：仅背景色与边框，支持移除与四边展开
  const card = renderToStaticMarkup(React.createElement(StyleSections, {
    css: false,
    element: {
      selector: 'article', tag: 'article', text: '内部子元素文字', hasDirectText: false,
      isSvg: false, isSvgGraphic: false, tokens: [],
      styles: baseStyles({
        backgroundColor: { inline: '', computed: 'rgb(255, 255, 255)' },
        borderColor: { inline: '', computed: 'rgb(215, 225, 233)' },
        borderWidth: { inline: '', computed: '1px 2px 1px 2px' },
        border: { inline: '', computed: '' },
      }),
    },
    targetKey: 'doc:article', changes: [], disabled: false, onChange() {},
  }));
  assert.ok(!card.includes('data-style-property="color"'));
  assert.ok(card.includes('data-style-property="backgroundColor"'));
  assert.ok(card.includes('aria-label="移除背景色"'));
  assert.ok(card.includes('aria-label="描边"'));
  assert.ok(card.includes('data-style-property="borderColor"'));
  assert.ok(card.includes('aria-label="移除边框"'));
  assert.ok(card.includes('描边位置'));
  assert.ok(card.includes('内部'));
  assert.ok(card.includes('data-four-side="borderWidth"'));
  assert.ok(card.includes('aria-label="分别设置边框宽度"'));
  assert.ok(card.includes('上边框宽度') && card.includes('左边框宽度'));

  // 3. 无文字无背景无边框的纯容器：填充与描边区均不显示
  const emptyBox = renderToStaticMarkup(React.createElement(StyleSections, {
    css: false,
    element: { selector: 'div', tag: 'div', hasDirectText: false, isSvg: false, isSvgGraphic: false, tokens: [], styles: baseStyles() },
    targetKey: 'doc:div', changes: [], disabled: false, onChange() {},
  }));
  assert.ok(!emptyBox.includes('aria-label="填充"'));
  assert.ok(!emptyBox.includes('aria-label="描边"'));

  // 4. SVG 图形元素：显示图形填色（带移除）与图形描边色（无移除）
  const svgRect = renderToStaticMarkup(React.createElement(StyleSections, {
    css: false,
    element: {
      selector: 'rect', tag: 'rect', hasDirectText: false, isSvg: true, isSvgGraphic: true, tokens: [],
      styles: baseStyles({ fill: { inline: '', computed: 'rgb(34, 102, 170)' }, stroke: { inline: '', computed: 'rgb(17, 34, 51)' } }),
    },
    targetKey: 'doc:rect', changes: [], disabled: false, onChange() {},
  }));
  assert.ok(svgRect.includes('data-style-property="fill"'));
  assert.ok(svgRect.includes('aria-label="移除图形填色"'));
  assert.ok(svgRect.includes('data-style-property="stroke"'));
  assert.ok(!svgRect.includes('移除图形描边'));
});

test('颜色输入组内嵌文本输入清除重复底色与内阴影，且覆盖通用控件底色规则', async () => {
  const shell = await readFile(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const genericRule = /:is\(\.workspace,\s*dialog\[open\],\s*\[popover\]:popover-open\)\s*:is\([^)]*\.astryx-text-input[^)]*\)\s*\{[^}]*background-color:\s*var\(--fill-control\)/;
  const colorFieldReset = /\.ui-panel-grid\s+\.canvas-inspector-color-field\s+\.astryx-text-input\s*\{[^}]*background-color:\s*transparent;\s*box-shadow:\s*none;/;
  const genericMatch = genericRule.exec(shell);
  const resetMatch = colorFieldReset.exec(shell);
  assert.ok(genericMatch, '应存在通用控件底色规则');
  assert.ok(resetMatch, '颜色输入组内 .astryx-text-input 应声明 background-color: transparent 与 box-shadow: none');
  assert.ok(resetMatch.index > genericMatch.index, '颜色输入组透明重置规则必须位于通用控件底色规则之后，避免同优先级被覆盖');
});

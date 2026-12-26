import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = file => readFileSync(new URL('../../src/' + file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const source = css('tokens.css');
const primitives = css('ui/primitives.css');
function declarations(text, selector) {
  const result = new Map();
  for (const [, selectors, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some(s => s.trim() === selector)) continue;
    for (const [, name, value] of body.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?:;|$)/g)) {
      result.set(name, value.trim());
    }
  }
  return result;
}

function checkTokens(text) {
  const base = declarations(text.split('@supports')[0], ':root');
  const dark = declarations(text.split('@supports')[0], ':root[data-theme="dark"]');
  for (const [group, values] of Object.entries({
    rounded: { sm: 4, md: 8, lg: 12, full: 9999 },
    spacing: { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
    motion: { fast: 120, base: 180, slow: 280, stack: 320, exit: 120 },
  })) {
    for (const [key, value] of Object.entries(values)) {
      const name = '--' + group + '-' + key;
      assert.equal(base.get(name), value + (group === 'motion' ? 'ms' : 'px'), name);
    }
  }
  for (const [name, size] of Object.entries({ 'section-header-height': 28, 'list-row-height': 32,
    'field-height': 28, 'tool-button-size': 32, 'tool-icon-size': 20, 'inspect-marker-size': 6,
    'edge-label-max-width': 96, 'empty-state-max-height': 96 })) {
    assert.equal(base.get('--' + name), size + 'px', name);
  }
  for (const [name, metrics] of Object.entries({
    'title-lg': '600 15px/22px', title: '600 13px/20px', body: '400 13px/20px',
    label: '500 12px/16px', 'label-strong': '600 12px/16px', 'body-sm': '400 12px/16px',
    caption: '500 11px/14px', 'mono-sm': '400 11px/14px',
  })) {
    const family = name === 'mono-sm' ? 'mono-family' : 'family';
    assert.ok(base.has('--typography-' + family));
    assert.equal(base.get('--typography-' + name), metrics + ' var(--typography-' + family + ')', name);
  }
  for (const theme of [base, dark]) {
    for (const key of ['canvas', 'surface', 'text', 'text-secondary', 'text-tertiary', 'text-disabled',
      'border', 'border-strong', 'review', 'inspect', 'success', 'warning', 'danger']) {
      assert.match(theme.get('--colors-' + key) ?? '', /^#[a-f0-9]{6}$/i, key);
    }
    assert.match(theme.get('--glass-surface') ?? '', /\/\s*88%\)/);
    for (const [key, light, night] of [['hover', 8, 16], ['selected', 12, 24], ['control', 16, 28]]) {
      assert.equal(theme.get('--fill-' + key), 'rgb(120 120 128 / ' + (theme === base ? light : night) + '%)', key);
    }
  }
}

test('检查双主题、字阶、间距、动效和尺寸，拒绝实际样式中的数值漂移', () => {
  checkTokens(source);
  for (const value of ['--motion-base: 180ms', '--rounded-md: 8px', '--spacing-sm: 8px', '600 15px/22px',
    '--tool-button-size: 32px', '--colors-text: #F4F4F5', '120 120 128 / 8%', '250 250 251 / 88%']) {
    assert.throws(() => checkTokens(source.replace(value, 'invalid')), assert.AssertionError, value);
  }
});

test('组件真实选择器沿用尺寸变量，拒绝写死或脱离栅格', () => {
  for (const [selector, property, token] of [
    ['.ui-list-row', 'min-block-size', 'list-row-height'],
    ['.ui-section-header', 'min-block-size', 'section-header-height'],
    ['.ui-tool-button', 'inline-size', 'tool-button-size'],
    ['.ui-tool-button', 'block-size', 'tool-button-size'],
    ['.ui-tool-button', 'border-radius', 'rounded-full'],
  ]) {
    const value = 'var(--' + token + ')';
    const check = text => assert.equal(declarations(text, selector).get(property), value, selector);
    check(primitives);
    assert.throws(() => check(primitives + selector + '{' + property + ':31px;}'), assert.AssertionError);
  }
});

test('面板头高度为最小 48px 并保留舒适上下留白，工作区起始偏移沿用 --panel-header-height', () => {
  const workspace = css('workspace.css');
  function verify(ui, tokens, shell) {
    const header = declarations(ui, '.ui-panel-header');
    assert.equal(header.get('block-size'), undefined);
    assert.equal(header.get('min-block-size'), '48px');
    assert.equal(header.get('padding-block'), 'var(--spacing-lg) var(--spacing-sm)');
    assert.equal(declarations(tokens, ':root').get('--panel-header-height'), '48px');
    assert.match(shell, /--workspace-panel-start:\s*calc\([^;]*var\(--panel-header-height\)/);
  }
  verify(primitives, source, workspace);
  assert.throws(() => verify(primitives + '.ui-panel-header{block-size:40px}', source, workspace));
  assert.throws(() => verify(primitives, source.replace('--panel-header-height: 48px', '--panel-header-height: 40px'), workspace));
});

const pairedThemeTokens = [
  '--colors-canvas', '--colors-surface', '--colors-surface-sunken', '--colors-surface-hover',
  '--colors-text', '--colors-text-secondary', '--colors-text-tertiary', '--colors-text-disabled',
  '--colors-border', '--colors-border-strong', '--colors-primary', '--colors-on-primary',
  '--colors-review', '--colors-review-guide', '--colors-inspect',
  '--colors-success', '--colors-warning', '--colors-danger',
  '--colors-cursor-outline', '--colors-pin-summary-border', '--colors-pin-summary-text',
  '--flow-link-color', '--flow-link-label-bg',
  '--fill-hover', '--fill-selected', '--fill-control', '--fill-thumb',
  '--glass-surface-opaque', '--glass-surface', '--glass-card-surface', '--glass-card-border',
  '--liquid-glass-surface', '--liquid-glass-shadow', '--liquid-glass-bubble-bg', '--liquid-glass-bubble-shadow',
  '--edge-weak', '--edge-highlight', '--edge-scroll', '--glass-shadow-popup', '--pin-elevation',
];

function relativeLuminance(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  assert.ok(m, `期望 6 位十六进制颜色，实际为 ${hex}`);
  const channels = [m[1], m[2], m[3]].map(part => {
    const s = parseInt(part, 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function checkThemeParityAndContrast(text) {
  const themeSection = text.split('@supports')[0];
  const light = declarations(themeSection, ':root');
  const dark = declarations(themeSection, ':root[data-theme="dark"]');

  for (const token of pairedThemeTokens) {
    assert.ok(light.get(token), `Light 主题缺少语义令牌 ${token}`);
    assert.ok(dark.get(token), `Dark 主题缺少语义令牌 ${token}`);
  }

  const contrastPairs = [
    ['--colors-text', '--colors-surface'],
    ['--colors-text', '--colors-canvas'],
    ['--colors-text-secondary', '--colors-surface'],
    ['--colors-text-secondary', '--colors-canvas'],
    ['--colors-text-tertiary', '--colors-surface'],
    ['--colors-text-tertiary', '--colors-canvas'],
    ['--colors-on-primary', '--colors-primary'],
  ];
  for (const [label, theme] of [['light', light], ['dark', dark]]) {
    for (const [fg, bg] of contrastPairs) {
      const ratio = contrastRatio(theme.get(fg), theme.get(bg));
      assert.ok(ratio >= 4.5, `${label} 主题 ${fg} / ${bg} 对比度 ${ratio.toFixed(2)} 低于 WCAG AA (4.5)`);
    }
  }
}

function checkFallbackBlocks(text) {
  const supportsMatch = /@supports\s+not\s*\([^{]*backdrop-filter[^{]*\)\s*\{([\s\S]*?)\n\}/.exec(text);
  assert.ok(supportsMatch, '缺少 @supports not (backdrop-filter) 降级块');
  assert.match(supportsMatch[1], /--glass-surface\s*:\s*var\(--glass-surface-opaque\)/);
  assert.match(supportsMatch[1], /--glass-filter\s*:\s*none/);
  assert.match(supportsMatch[1], /--liquid-glass-surface\s*:\s*var\(--glass-surface-opaque\)/);
  assert.match(supportsMatch[1], /--liquid-glass-filter\s*:\s*none/);

  const transparencyMatch = /@media\s*\(\s*prefers-reduced-transparency\s*:\s*reduce\s*\)\s*\{([\s\S]*?)\n\}/.exec(text);
  assert.ok(transparencyMatch, '缺少 @media (prefers-reduced-transparency: reduce) 降级块');
  assert.match(transparencyMatch[1], /--glass-surface\s*:\s*var\(--glass-surface-opaque\)/);
  assert.match(transparencyMatch[1], /--glass-filter\s*:\s*none/);
  assert.match(transparencyMatch[1], /--liquid-glass-surface\s*:\s*var\(--glass-surface-opaque\)/);
  assert.match(transparencyMatch[1], /--liquid-glass-filter\s*:\s*none/);

  const motionMatch = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{([\s\S]*?)\n\}/.exec(text);
  assert.ok(motionMatch, '缺少 @media (prefers-reduced-motion: reduce) 降级块');
  assert.match(motionMatch[1], /--motion-fast-duration\s*:\s*0ms/);
  assert.match(motionMatch[1], /--motion-base-duration\s*:\s*0ms/);
  assert.match(motionMatch[1], /--motion-stack\s*:\s*0ms/);
}

test('Light / Dark 双主题语义颜色成对完整且核心文本满足 WCAG AA 对比度', () => {
  checkThemeParityAndContrast(source);
  assert.throws(
    () => checkThemeParityAndContrast(source.replace('--colors-primary: #F4F4F5;', '')),
    assert.AssertionError,
    'Dark 主题缺失语义颜色时应拦截',
  );
  assert.throws(
    () => checkThemeParityAndContrast(source.replace('--colors-text-secondary: #52525B;', '--colors-text-secondary: #A1A1AA;')),
    assert.AssertionError,
    '文本对比度低于 WCAG AA 4.5 时应拦截',
  );
});

test('存在 prefers-reduced-motion、prefers-reduced-transparency 与 @supports not (backdrop-filter) 降级块', () => {
  checkFallbackBlocks(source);
  for (const snippet of [
    '@supports not ((backdrop-filter: blur(24px)) or (-webkit-backdrop-filter: blur(24px)))',
    '@media (prefers-reduced-transparency: reduce)',
    '@media (prefers-reduced-motion: reduce)',
  ]) {
    assert.throws(
      () => checkFallbackBlocks(source.replace(snippet, '@media screen')),
      assert.AssertionError,
      snippet,
    );
  }
});

test('.board-title-row 定高绑定 var(--field-height)，防止画板标题行高度抖动', () => {
  const workspace = css('workspace.css');
  const check = shell => {
    const row = declarations(shell, '.board-title-row');
    assert.equal(row.get('block-size'), 'var(--field-height)');
    assert.equal(row.get('min-block-size'), 'var(--field-height)');
  };
  check(workspace);
  assert.throws(() => check(workspace + '.board-title-row{block-size:24px;}'), assert.AssertionError);
});

test('世界锚点层层级低于左右侧栏、Chat 圆角继承裁切与 14px 输入字阶守卫', () => {
  const workspace = css('workspace.css');
  const entryCss = css('ui/companion-entry.css');
  const cardCss = css('ui/companion-session-card.css');

  const worldZ = Number(declarations(entryCss, '.world-anchor-layer').get('z-index'));
  const leftDockZ = Number(declarations(workspace, '.scene-panel-region').get('z-index'));
  const rightDockZ = Number(declarations(workspace, '.workspace-right-dock').get('z-index'));
  assert.ok(Number.isFinite(worldZ) && Number.isFinite(leftDockZ) && Number.isFinite(rightDockZ));
  assert.ok(worldZ < leftDockZ, `world-anchor-layer z-index (${worldZ}) 必须小于左侧栏 (${leftDockZ})`);
  assert.ok(worldZ < rightDockZ, `world-anchor-layer z-index (${worldZ}) 必须小于右侧栏 (${rightDockZ})`);

  assert.equal(declarations(entryCss, '.companion-card-content').get('border-radius'), 'inherit');
  const cscRoot = declarations(cardCss, '.companion-session-card.csc-root');
  assert.equal(cscRoot.get('border-radius'), 'inherit');
  assert.equal(cscRoot.get('overflow'), 'hidden');

  assert.equal(declarations(entryCss, '.companion-capsule-input').get('font-size'), 'calc(14px * var(--ui-font-scale, 1))');
  assert.equal(declarations(entryCss, '.companion-capsule-input').get('line-height'), '20px');
  assert.equal(declarations(cardCss, '.csc-composer-input').get('font-size'), 'calc(14px * var(--ui-font-scale, 1))');
  assert.equal(declarations(cardCss, '.csc-composer-input').get('line-height'), '20px');

  // Chat 底部输入区无硬分隔线（顶缘渐变自然过渡）+ 100% 不透明实体底色 + 均衡底边距 + 无边框输入壳 + 多行操作栏独占底行守卫
  const cscFooter = declarations(cardCss, '.csc-footer');
  assert.equal(cscFooter.get('background'), 'var(--colors-surface)');
  assert.equal(cscFooter.get('padding'), 'var(--spacing-sm) var(--spacing-lg) var(--spacing-lg)');
  assert.equal(cscFooter.get('border-block-start'), undefined);
  const cscStack = declarations(cardCss, '.csc-composer-stack');
  assert.equal(cscStack.get('--color-background-muted'), 'color-mix(in srgb, var(--colors-text) 4%, transparent)');
  const cscComposer = declarations(cardCss, '.csc-composer-shell');
  assert.equal(cscComposer.get('background'), 'color-mix(in srgb, var(--colors-surface) 92%, var(--colors-text) 8%)');
  assert.equal(cscComposer.get('border'), '0');
  assert.equal(cscComposer.get('box-shadow'), 'none');
  assert.notEqual(cscComposer.get('background'), 'var(--fill-hover)');
  const multilineGrid = declarations(entryCss, '.companion-composer-grid[data-multiline="true"]');
  assert.match(multilineGrid.get('grid-template-areas') ?? '', /"field field field"\s*"leading \. actions"/);

  // 全局面板圆角与头像-胶囊-完整三态形变稳定圆角 + 退回头像零闪烁守卫
  const rootTokens = declarations(source.split('@supports')[0], ':root');
  assert.equal(rootTokens.get('--rounded-panel'), '22px');
  const pinMorphShell = declarations(entryCss, '.companion-entry-portal--pin-morph.companion-morph-surface--pin');
  assert.equal(pinMorphShell.get('transition'), 'none');
  const unifiedPin = declarations(entryCss, '.unified-avatar-pin');
  assert.doesNotMatch(unifiedPin.get('transition') ?? '', /\bopacity\b/);
  const cardMorph = declarations(entryCss, '.companion-morph-surface[data-stage="session-card"]');
  assert.equal(cardMorph.get('background-color'), 'var(--colors-surface)');
  assert.equal(cardMorph.get('backdrop-filter'), 'none');
});

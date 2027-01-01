import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const req = createRequire(import.meta.url);
const upstreamSemanticCss = readFileSync(
  req.resolve('@zhoujieh/miyoo-design/themes/canvas.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

const css = file => {
  const url = new URL('../../src/' + file, import.meta.url);
  const raw = readFileSync(url, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : '';
  return raw.replace(/@import\s+['"]\.\/([^'"]+)['"]\s*;/g, (_, rel) => css(dir + rel));
};
const source = css('tokens.css');
const primitives = [
  'ui/primitives/core.css',
  'ui/primitives/toolbar.css',
  'ui/primitives/settings.css',
  'ui/primitives/agent-companion.css',
  'ui/primitives/shell-appearance.css',
].map(css).join('\n');
function declarations(text, selector) {
  const result = new Map();
  const normalizedTarget = selector.replace(/'/g, '"');
  for (const [, selectors, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some(s => s.trim().replace(/'/g, '"') === normalizedTarget)) continue;
    for (const [, name, value] of body.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?:;|$)/g)) {
      result.set(name, value.trim());
    }
  }
  return result;
}

function buildEffectiveThemes(tokensText) {
  const upstreamCore = upstreamSemanticCss.split('@supports')[0];
  const localCore = tokensText.split('@supports')[0];
  const light = new Map([
    ...declarations(upstreamCore, ':root'),
    ...declarations(localCore, ':root'),
  ]);
  const dark = new Map([
    ...light,
    ...declarations(upstreamCore, ':root[data-theme="dark"]'),
    ...declarations(localCore, ':root[data-theme="dark"]'),
  ]);
  return { light, dark };
}

function resolveVar(map, name, depth = 0) {
  if (depth > 8) return map.get(name) ?? '';
  const raw = map.get(name);
  if (!raw) return '';
  const m = /^var\(\s*(--[\w-]+)(?:\s*,\s*([^)]+))?\s*\)$/.exec(raw.trim());
  if (!m) return raw;
  return resolveVar(map, m[1], depth + 1) || (m[2]?.trim() ?? '');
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
    'panel-title': '600 15px/22px',
    'section-title': '600 13px/18px',
    'title-lg': '600 15px/22px', title: '600 13px/20px', body: '400 13px/20px',
    'field-label': '500 12px/16px',
    label: '500 12px/16px', 'label-strong': '600 12px/16px', 'body-sm': '400 12px/16px',
    caption: '500 11px/14px',
    micro: '500 10px/14px',
    'mono-sm': '400 11px/14px',
  })) {
    const family = name === 'mono-sm' ? 'mono-family' : 'family';
    assert.ok(base.has('--typography-' + family));
    assert.equal(base.get('--typography-' + name), metrics + ' var(--typography-' + family + ')', name);
  }
  const large = declarations(text.split('@supports')[0], ':root[data-font-size="large"]');
  const xlarge = declarations(text.split('@supports')[0], ':root[data-font-size="xlarge"]');
  const fontSizeOf = (map, key) => Number(/(\d+(?:\.\d+)?)px\//.exec(map.get('--typography-' + key) ?? '')?.[1] ?? NaN);
  for (const [scaleName, map] of [['base', base], ['large', large], ['xlarge', xlarge]]) {
    const tiers = ['panel-title', 'section-title', 'field-label', 'caption', 'micro'].map(k => fontSizeOf(map, k));
    assert.ok(tiers.every(Number.isFinite), `${scaleName} 语义字阶缺少字号`);
    assert.ok(tiers[0] > tiers[1] && tiers[1] > tiers[2] && tiers[2] > tiers[3] && tiers[3] > tiers[4],
      `${scaleName} 语义字阶必须严格单调递减: ${tiers.join(' > ')}`);
  }
  const { light, dark: resolvedDark } = buildEffectiveThemes(text);
  for (const theme of [light, resolvedDark]) {
    for (const key of ['canvas', 'surface', 'text', 'text-secondary', 'text-tertiary', 'text-disabled',
      'border', 'border-strong', 'review', 'inspect', 'success', 'warning', 'danger']) {
      assert.match(resolveVar(theme, '--colors-' + key), /^#[a-f0-9]{6}$/i, key);
    }
    const glassSurface = resolveVar(theme, '--glass-surface');
    const glassMatch = /\/\s*(\d+(?:\.\d+)?)%\)/.exec(glassSurface);
    assert.ok(glassMatch && Number(glassMatch[1]) >= 90, `--glass-surface 不透明度必须 ≥ 90%，实际：${glassSurface}`);
    assert.equal(glassSurface, theme === light ? 'rgb(250 250 252 / 94%)' : 'rgb(24 24 28 / 94%)', 'glass-surface');
    assert.equal(theme.get('--glass-drawer-surface'), 'var(--surface-floating-bg)', 'glass-drawer-surface');
    assert.equal(theme.get('--glass-card-surface'), 'var(--surface-card-bg)', 'glass-card-surface');
    assert.equal(resolveVar(theme, '--glass-card-border'), theme === light ? 'rgb(24 24 27 / 6%)' : 'rgb(255 255 255 / 12%)', 'glass-card-border');
    assert.match(
      theme.get('--workspace-card-border') ?? '',
      theme === light ? /10%,\s*transparent\s*\)/ : /12%,\s*transparent\s*\)/,
      'workspace-card-border',
    );
    assert.equal(theme.get('--edge-weak'), theme === light ? 'rgb(24 24 27 / 6%)' : 'rgb(255 255 255 / 8%)', 'edge-weak');
    assert.equal(theme.get('--edge-float'), theme === light ? 'rgb(24 24 27 / 8%)' : 'rgb(255 255 255 / 16%)', 'edge-float');
    assert.equal(theme.get('--glass-drawer-filter'), 'var(--surface-floating-filter)', 'glass-drawer-filter');
    for (const [key, lightPct, nightPct] of [['hover', 8, 16], ['selected', 12, 24], ['control', 16, 28]]) {
      assert.equal(resolveVar(theme, '--fill-' + key), 'rgb(120 120 128 / ' + (theme === light ? lightPct : nightPct) + '%)', key);
    }
  }
}

test('检查双主题、字阶、间距、动效和尺寸，拒绝实际样式中的数值漂移', () => {
  checkTokens(source);
  for (const value of ['--motion-base: 180ms', '--rounded-md: 8px', '--spacing-sm: 8px', '600 15px/22px',
    '--tool-button-size: 32px', '--colors-text: var(--color-text-primary)', '--fill-hover: var(--color-overlay-hover)', '--glass-surface: var(--surface-floating-bg)', 'var(--surface-floating-bg)', 'var(--surface-card-bg)']) {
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
  '--fill-hover', '--fill-selected', '--fill-control', '--fill-input', '--fill-input-hover', '--edge-input', '--fill-thumb',
  '--glass-surface-opaque', '--glass-surface', '--glass-card-surface', '--glass-card-border',
  '--liquid-glass-surface', '--liquid-glass-shadow', '--liquid-glass-bubble-bg', '--liquid-glass-bubble-shadow',
  '--edge-weak', '--edge-float', '--edge-scroll', '--glass-shadow-popup', '--pin-elevation',
  '--surface-elevation-float',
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
  const { light, dark } = buildEffectiveThemes(text);

  for (const token of pairedThemeTokens) {
    assert.ok(light.get(token), `Light 主题缺少语义令牌 ${token}`);
    assert.ok(dark.get(token), `Dark 主题缺少语义令牌 ${token}`);
  }

  const aaContrastPairs = [
    ['--colors-text', '--colors-surface'],
    ['--colors-text', '--colors-canvas'],
    ['--colors-text-secondary', '--colors-surface'],
    ['--colors-text-secondary', '--colors-canvas'],
    ['--colors-on-primary', '--colors-primary'],
  ];
  const tertiaryContrastPairs = [
    ['--colors-text-tertiary', '--colors-surface'],
    ['--colors-text-tertiary', '--colors-canvas'],
  ];
  for (const [label, theme] of [['light', light], ['dark', dark]]) {
    for (const [fg, bg] of aaContrastPairs) {
      const ratio = contrastRatio(resolveVar(theme, fg), resolveVar(theme, bg));
      assert.ok(ratio >= 4.5, `${label} 主题 ${fg} / ${bg} 对比度 ${ratio.toFixed(2)} 低于 WCAG AA (4.5)`);
    }
    for (const [fg, bg] of tertiaryContrastPairs) {
      const ratio = contrastRatio(resolveVar(theme, fg), resolveVar(theme, bg));
      assert.ok(ratio >= 4.0, `${label} 主题 ${fg} / ${bg} 对比度 ${ratio.toFixed(2)} 低于辅助文本下限 (4.0)`);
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
    () => checkThemeParityAndContrast(source.replace('--colors-primary: var(--color-accent);', '')),
    assert.AssertionError,
    '缺失语义颜色别名时应拦截',
  );
  assert.throws(
    () => checkThemeParityAndContrast(source.replace('--colors-text-secondary: var(--color-text-secondary);', '--colors-text-secondary: #A1A1AA;')),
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

test('3 级边框层级、0.5px 浮窗外框与移除顶部高光契约', () => {
  const { light, dark } = buildEffectiveThemes(source);

  assert.equal(light.get('--hairline-width'), '0.5px');
  assert.equal(light.get('--divider-short-width'), '1px');
  assert.equal(light.get('--elevation-outline'), 'var(--edge-float)');

  for (const [label, theme] of [['light', light], ['dark', dark]]) {
    assert.equal(theme.get('--liquid-glass-shadow'), 'var(--surface-liquid-glass-shadow)', `${label} --liquid-glass-shadow 应映射上游 --surface-liquid-glass-shadow`);
    for (const token of ['--surface-liquid-glass-shadow', '--surface-elevation-float']) {
      const val = theme.get(token) ?? '';
      assert.match(val, /0 0 0 var\(--hairline-width\) var\(--edge-float\)/, `${label} ${token} 必须包含 0.5px --edge-float 外框`);
      assert.doesNotMatch(val, /inset\s+0\s+var\(--hairline-width\)\s+0/, `${label} ${token} 禁止包含顶部内高光线`);
    }
    assert.doesNotMatch(theme.get('--surface-liquid-glass-bubble-shadow') ?? '', /inset\s+0\s+var\(--hairline-width\)\s+0/, `${label} --surface-liquid-glass-bubble-shadow 禁止包含顶部内高光线`);
  }
  assert.match(light.get('--elevation-float') ?? '', /0 0 0 var\(--hairline-width\) var\(--edge-float\)/);
  assert.doesNotMatch(light.get('--elevation-float') ?? '', /inset\s+0\s+var\(--hairline-width\)\s+0/);

  assert.doesNotMatch(source, /--edge-highlight\b/, 'tokens.css 不得残留 --edge-highlight');
  assert.doesNotMatch(primitives, /--edge-highlight\b/, 'primitives.css 不得残留 --edge-highlight');

  const distCss = readFileSync(new URL('../../dist/workspace.css', import.meta.url), 'utf8');
  assert.doesNotMatch(distCss, /--edge-highlight\b/, 'dist/workspace.css 不得残留 --edge-highlight');
  assert.match(distCss, /:root(?:,[^{]*)?\{[^}]*--edge-float:\s*rgb\(24 24 27 \/ 8%\)/, 'dist 浅色 --edge-float 应为 8%');
  assert.match(distCss, /:root\[data-theme=dark\](?:,[^{]*)?\{[^}]*--edge-float:\s*rgb\(255 255 255 \/ 16%\)/, 'dist 深色 --edge-float 应为 16%');
});

test('世界锚点层层级低于左右侧栏、Chat 圆角继承裁切与 14px 输入字阶守卫', () => {
  const workspace = css('workspace.css');
  const entryCss = css('ui/companion-entry.css');
  const cardCss = css('ui/companion-session-card.css');
  const motionCss = css('ui/motion/motion.css');

  const worldZ = Number(declarations(entryCss, '.world-anchor-layer').get('z-index'));
  const leftDockZ = Number(declarations(workspace, '.workspace-left-shell').get('z-index'));
  const rightDockZ = Number(declarations(workspace, '.workspace-right-pane').get('z-index'));
  assert.ok(Number.isFinite(worldZ) && Number.isFinite(leftDockZ) && Number.isFinite(rightDockZ));
  assert.ok(worldZ < leftDockZ, `world-anchor-layer z-index (${worldZ}) 必须小于左侧栏 (${leftDockZ})`);
  assert.ok(worldZ < rightDockZ, `world-anchor-layer z-index (${worldZ}) 必须小于右侧栏 (${rightDockZ})`);

  assert.equal(declarations(primitives, '.companion-card-content').get('border-radius'), 'inherit');
  const cscRoot = declarations(cardCss, '.companion-session-card.csc-root');
  assert.equal(declarations(primitives, '.companion-session-card.csc-root').get('border-radius'), 'inherit');
  assert.equal(cscRoot.get('overflow'), 'hidden');

  assert.equal(declarations(entryCss, '.companion-capsule-input').get('font'), 'var(--typography-body)');
  assert.equal(declarations(cardCss, '.csc-composer-input').get('font'), 'var(--typography-body)');

  // Chat 底部输入区无硬分隔线（顶缘渐变自然过渡）+ 100% 不透明实体底色 + 均衡底边距 + 无边框输入壳 + 多行操作栏独占底行守卫
  const cscFooter = declarations(cardCss, '.csc-footer');
  assert.equal(cscFooter.get('background'), 'var(--colors-surface)');
  assert.equal(cscFooter.get('padding'), 'var(--spacing-sm) var(--spacing-lg) var(--spacing-lg)');
  assert.equal(cscFooter.get('border-block-start'), undefined);
  const cscDrawer = declarations(cardCss, '.companion-context-drawer');
  assert.equal(cscDrawer.get('border'), '0');
  assert.equal(cscDrawer.get('padding-inline'), 'var(--spacing-md)');
  const cscDrawerToggle = declarations(cardCss, '.companion-context-drawer-toggle');
  assert.equal(cscDrawerToggle.get('block-size'), '14px');
  const cscComposer = declarations(cardCss, '.csc-composer-shell');
  assert.equal(cscComposer.get('background'), 'color-mix(in srgb, var(--colors-surface) 92%, var(--colors-text) 8%)');
  assert.equal(cscComposer.get('border'), '0');
  assert.equal(declarations(primitives, '.csc-composer-shell').get('box-shadow'), 'none');
  assert.notEqual(cscComposer.get('background'), 'var(--fill-hover)');
  const multilineGrid = declarations(entryCss, '.companion-composer-grid[data-multiline="true"]');
  assert.match(multilineGrid.get('grid-template-areas') ?? '', /"field field field"\s*"leading \. actions"/);

  // 全局面板圆角与头像-胶囊-完整三态形变稳定圆角 + 退回头像零闪烁守卫
  const rootTokens = declarations(source.split('@supports')[0], ':root');
  assert.equal(rootTokens.get('--rounded-panel'), '22px');
  const pinMorphShell = declarations(motionCss, '.companion-entry-portal--pin-morph.companion-morph-surface--pin');
  assert.equal(pinMorphShell.get('transition'), 'none');
  const unifiedPin = declarations(motionCss, '.unified-avatar-pin');
  assert.doesNotMatch(unifiedPin.get('transition') ?? '', /\bopacity\b/);
  const cardMorph = declarations(entryCss, '.companion-morph-surface[data-stage="session-card"]');
  assert.equal(cardMorph.get('background-color'), 'var(--colors-surface)');
  assert.equal(cardMorph.get('backdrop-filter'), 'none');
});

test('hover / 选中背景圆角按场景统一语义令牌化，禁止散落手写 calc 与混用旧圆角变量', () => {
  const rootTokens = declarations(source.split('@supports')[0], ':root');
  for (const [token, expected] of [
    ['--rounded-hover-popover-item', 'calc(var(--rounded-panel) - 10px)'],
    ['--rounded-hover-panel-item', 'var(--rounded-lg)'],
    ['--rounded-hover-card-item', 'var(--rounded-md)'],
    ['--rounded-hover-compact', 'var(--rounded-md)'],
  ]) {
    assert.equal(rootTokens.get(token), expected, `${token} 必须在 tokens.css :root 中定义且为合法语义值`);
  }

  const uiDir = new URL('../../src/ui/', import.meta.url);
  const uiCssFiles = readdirSync(uiDir).filter(name => name.endsWith('.css'));
  assert.ok(uiCssFiles.length > 0, 'packages/canvas/src/ui/ 应包含样式文件');
  for (const file of uiCssFiles) {
    const content = css('ui/' + file);
    assert.doesNotMatch(
      content,
      /calc\(\s*var\(--rounded-panel\)\s*-/,
      `${file} 禁止散落手写 calc(var(--rounded-panel) - ...)，请改用 --rounded-hover-* 语义令牌`,
    );
    assert.doesNotMatch(
      content,
      /var\(--radius-full\)/,
      `${file} 禁止混用 var(--radius-full)，请统一使用 var(--rounded-full)`,
    );
    assert.doesNotMatch(
      content,
      /var\(--radius-inner\)/,
      `${file} 禁止混用 var(--radius-inner)，请统一使用 --rounded-* 语义令牌`,
    );
    assert.doesNotMatch(
      content,
      /border-radius\s*:\s*50%\s*;/,
      `${file} 禁止手写 border-radius: 50%，请统一使用 var(--rounded-full)`,
    );
  }

  const agentCss = css('ui/agent-presence.css');
  const slashCss = css('ui/slash-command-menu.css');
  const branchedCss = css('ui/branched-menu.css');
  const shellCss = css('ui/shell.css');
  for (const [selector, token] of [
    ['.agent-picker-bot-item', '--rounded-hover-popover-item'],
    ['.agent-picker-session-row', '--rounded-hover-popover-item'],
    ['.agent-picker-model-item', '--rounded-hover-popover-item'],
    ['.slash-command-item', '--rounded-hover-popover-item'],
    ['.slash-command-active-pill', '--rounded-hover-popover-item'],
    ['.bm-hover-pill', '--rounded-hover-panel-item'],
    ['.bm-item-row', '--rounded-hover-panel-item'],
    ['.ui-list-row', '--rounded-hover-card-item'],
    ['.canvas-token-option', '--rounded-hover-card-item'],
    ['.agent-picker-provider-btn', '--rounded-hover-popover-item'],
    ['.agent-picker-rail-back', '--rounded-hover-popover-item'],
    ['.agent-picker-rail-indicator', '--rounded-hover-popover-item'],
    ['.scene-nav-icon-trigger', '--rounded-hover-compact'],
  ]) {
    assert.equal(declarations(primitives, selector).get('border-radius'), `var(${token})`, `${selector} 应使用 ${token}`);
  }

  // Hover 与 Select 分离并存守卫：严禁在 data-has-pill 下清空已选中行底色，严禁将 hover pill 变色冒充选中态
  assert.doesNotMatch(agentCss, /\.agent-picker-active-pill\[data-selected="true"\]/);
  assert.doesNotMatch(agentCss, /\.agent-picker-model-pill\[data-selected="true"\]/);
  assert.doesNotMatch(agentCss, /\[data-has-pill="true"\]\s+\.agent-picker-models-list|\[data-has-pill="true"\]\s+\.agent-picker-model-item\[data-selected="true"\]/);
  assert.doesNotMatch(agentCss, /\[data-has-pill="true"\]\s+\.agent-picker-session-row-wrap\[data-target-selected="true"\]/);
  assert.doesNotMatch(agentCss, /\[data-has-pill="true"\]\s+\.agent-picker-bot-item\[data-selected="true"\]/);
  assert.doesNotMatch(slashCss, /\[data-has-pill="true"\]\s+\.slash-command-item:is\(\[data-active="true"\],\s*\[data-selected="true"\]\)/);
  assert.match(slashCss, /\[data-has-pill="true"\]\s+\.slash-command-item\[data-active="true"\]:not\(\[data-selected="true"\]\)/);
  assert.match(branchedCss, /\.bm-nav\[data-has-pill="true"\]\s+\.bm-item-row:not\(\[data-active="true"\]\):hover::before/);

  // 悬浮弹层容器 22px 外圆角 + 10px 均匀内边距 → 12px 同心内圆角与左栏对称尺寸守卫
  assert.equal(declarations(agentCss, '.agent-picker-sessions').get('padding'), '10px');
  assert.equal(declarations(agentCss, '.agent-picker-models-list').get('padding'), '10px');
  assert.equal(declarations(agentCss, '.agent-picker-rail-column').get('inline-size'), '52px');
  assert.equal(declarations(agentCss, '.agent-picker-rail-top').get('padding'), '10px 10px 0');
  assert.equal(declarations(agentCss, '.agent-picker-rail').get('padding'), '10px');
  assert.equal(declarations(agentCss, '.agent-picker-rail-back').get('inline-size'), '32px');
  assert.equal(declarations(agentCss, '.agent-picker-rail-back').get('block-size'), '32px');
  assert.equal(declarations(slashCss, '.slash-command-list').get('padding'), '10px');
  assert.equal(declarations(slashCss, '.slash-command-active-pill').get('inset'), '0 10px auto 10px');
  assert.equal(declarations(agentCss, '.agent-link-panel-list').get('padding'), '10px');
});

test('shell.css 禁止出现无容器作用域的裸 [role="menuitem"] / [role="option"] 全局覆写规则', () => {
  const shellCss = css('ui/shell.css');
  const splitTopLevel = str => {
    const out = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < str.length; i += 1) {
      if (str[i] === '(') depth += 1;
      else if (str[i] === ')') depth = Math.max(0, depth - 1);
      else if (str[i] === ',' && depth === 0) {
        out.push(str.slice(start, i));
        start = i + 1;
      }
    }
    out.push(str.slice(start));
    return out;
  };
  for (const [, selectors] of shellCss.matchAll(/([^{}]+)\{[^{}]*\}/g)) {
    for (const raw of splitTopLevel(selectors)) {
      const sel = raw.trim();
      assert.doesNotMatch(
        sel,
        /^\[role="(?:menuitem|option)"\]$/,
        `shell.css 禁止无容器作用域的裸 ${sel} 全局规则`,
      );
      assert.doesNotMatch(
        sel,
        /^:is\(\s*\[role="(?:menuitem|option)"\]/,
        `shell.css 禁止无容器作用域的裸 ${sel} 全局规则`,
      );
    }
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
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

test('面板头实际高度和工作区起始偏移是两个不同尺寸', () => {
  const workspace = css('workspace.css');
  function verify(ui, tokens, shell) {
    assert.equal(declarations(ui, '.ui-panel-header').get('block-size'), '40px');
    assert.equal(declarations(tokens, ':root').get('--panel-header-height'), '48px');
    assert.match(shell, /--workspace-panel-start:\s*calc\([^;]*var\(--panel-header-height\)/);
  }
  verify(primitives, source, workspace);
  assert.throws(() => verify(primitives + '.ui-panel-header{block-size:48px}', source, workspace));
  assert.throws(() => verify(primitives, source.replace('--panel-header-height: 48px', '--panel-header-height: 40px'), workspace));
});

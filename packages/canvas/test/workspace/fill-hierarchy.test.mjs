import assert from 'node:assert/strict';
import test from 'node:test';
import { compositeOver, contrastRatio, parseCssColor } from '../../src/workspace/color-contrast.mjs';
import { loadDistCss } from '../helpers/dist-css-contract.mjs';

const tokensCss = loadDistCss();

function extractBlock(css, selectorPattern) {
  const match = selectorPattern.exec(css);
  assert.ok(match, `未找到样式块：${selectorPattern}`);
  const start = match.index + match[0].length;
  let depth = 1;
  let i = start;
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
    i++;
  }
  return css.slice(start, i - 1);
}

function parseDeclarations(block) {
  const vars = new Map();
  for (const [, name, value] of block.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) {
    vars.set(name, value.trim());
  }
  return vars;
}

function collectMatchingBlocks(css, selectorPattern) {
  const vars = new Map();
  for (const match of css.matchAll(selectorPattern)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let i = start;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    for (const [k, v] of parseDeclarations(css.slice(start, i - 1))) {
      vars.set(k, v);
    }
  }
  return vars;
}

function resolveVar(vars, name, seen = new Set()) {
  if (seen.has(name)) throw new Error(`循环引用变量：${name}`);
  seen.add(name);
  const raw = vars.get(name);
  assert.ok(raw, `缺少 token：${name}`);
  const ref = /^var\((--[\w-]+)\)$/.exec(raw);
  return ref ? resolveVar(vars, ref[1], seen) : raw;
}

export function evaluateTokenHierarchy(css = tokensCss, overrides = {}) {
  const lightVars = collectMatchingBlocks(css, /:root(?![\[a-zA-Z-])(?:,[^{]*)?\s*\{/g);
  const darkVars = new Map([...lightVars, ...collectMatchingBlocks(css, /:root\[data-theme=["']?dark["']?\](?:,[^{]*)?\s*\{/g)]);

  const thresholds = {
    light: { control: 1.15, hover: 1.07, selected: 1.10, thumb: 1.15 },
    dark: { control: 1.30, hover: 1.15, selected: 1.25, thumb: 1.18 },
  };

  const results = {};
  for (const [theme, baseVars] of [['light', lightVars], ['dark', darkVars]]) {
    const vars = new Map(baseVars);
    for (const [key, val] of Object.entries(overrides[theme] ?? overrides)) {
      if (val) vars.set(key, val);
    }

    // 禁止保留旧的 #F4F4F5 / #26262B 作为控件/悬停填充。
    const sunkenRaw = vars.get('--colors-surface-sunken');
    const hoverRaw = vars.get('--colors-surface-hover');
    assert.ok(!/^#F4F4F5$/i.test(sunkenRaw) && !/^#26262B$/i.test(sunkenRaw),
      `${theme} --colors-surface-sunken 不得保留旧值：${sunkenRaw}`);
    assert.ok(!/^#F4F4F5$/i.test(hoverRaw) && !/^#26262B$/i.test(hoverRaw),
      `${theme} --colors-surface-hover 不得保留旧值：${hoverRaw}`);

    const canvas = parseCssColor(resolveVar(vars, '--colors-canvas'));
    const glass = parseCssColor(resolveVar(vars, '--glass-surface'));
    const panel = compositeOver(glass, canvas);

    const fillControl = compositeOver(parseCssColor(resolveVar(vars, '--fill-control')), panel);
    const fillHover = compositeOver(parseCssColor(resolveVar(vars, '--fill-hover')), panel);
    const fillSelected = compositeOver(parseCssColor(resolveVar(vars, '--fill-selected')), panel);
    const fillThumb = compositeOver(parseCssColor(resolveVar(vars, '--fill-thumb')), fillControl);

    const text = parseCssColor(resolveVar(vars, '--colors-text'));
    const textSecondary = parseCssColor(resolveVar(vars, '--colors-text-secondary'));

    const ratios = {
      controlVsPanel: contrastRatio(fillControl, panel),
      hoverVsPanel: contrastRatio(fillHover, panel),
      selectedVsPanel: contrastRatio(fillSelected, panel),
      thumbVsControl: contrastRatio(fillThumb, fillControl),
      textOnControl: contrastRatio(text, fillControl),
      secondaryOnControl: contrastRatio(textSecondary, fillControl),
    };

    const min = thresholds[theme];
    assert.ok(ratios.controlVsPanel >= min.control,
      `${theme} --fill-control 对面板 ${ratios.controlVsPanel.toFixed(2)}:1 < ${min.control}:1`);
    assert.ok(ratios.hoverVsPanel >= min.hover,
      `${theme} --fill-hover 对面板 ${ratios.hoverVsPanel.toFixed(2)}:1 < ${min.hover}:1`);
    assert.ok(ratios.selectedVsPanel >= min.selected,
      `${theme} --fill-selected 对面板 ${ratios.selectedVsPanel.toFixed(2)}:1 < ${min.selected}:1`);
    assert.ok(ratios.thumbVsControl >= min.thumb,
      `${theme} --fill-thumb 对轨道 ${ratios.thumbVsControl.toFixed(2)}:1 < ${min.thumb}:1`);
    assert.ok(ratios.textOnControl >= 4.5,
      `${theme} --colors-text 在填充上 ${ratios.textOnControl.toFixed(2)}:1 < 4.5:1`);
    assert.ok(ratios.secondaryOnControl >= 4.5,
      `${theme} --colors-text-secondary 在填充上 ${ratios.secondaryOnControl.toFixed(2)}:1 < 4.5:1`);

    results[theme] = ratios;
  }
  return results;
}

test('Token 填充层级纯计算 lint 满足浅深主题对比度阈值', () => {
  const envOverride = process.env.MIYOO_FILL_CONTROL_OVERRIDE;
  const overrides = envOverride ? { '--fill-control': envOverride } : {};
  const results = evaluateTokenHierarchy(tokensCss, overrides);
  assert.ok(results.light.controlVsPanel >= 1.15);
  assert.ok(results.dark.controlVsPanel >= 1.30);
});

test('反例自检：把 --fill-control 改回 #F4F4F5 必须被 token lint 报出', () => {
  assert.throws(() => evaluateTokenHierarchy(tokensCss, { light: { '--fill-control': '#F4F4F5' } }),
    /--fill-control 对面板/);
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDesignStates, states } from './design-states.mjs';
import { agentPalette } from '../src/agent-palette.mjs';

const cssTokens = await readFile(new URL('../src/tokens.css', import.meta.url), 'utf8');
const tokensIn = rule => Object.fromEntries([...rule.matchAll(
  /(--[\w-]+):\s*(#[\da-f]+|rgba?\([^;]+\)|transparent|var\(--[\w-]+\));/gi)]
  .map(([, name, value]) => [name, value]));
function colorTokens(declarations) {
  function resolve(value) {
    return value?.startsWith('var(') ? resolve(declarations[value.slice(4, -1)]) : value;
  }
  return Object.fromEntries(Object.entries(declarations).map(([name, value]) => [name, resolve(value)])
    .filter(([, value]) => value));
}
const lightDeclarations = tokensIn(cssTokens.match(/^:root \{([^}]+)\}/m)[1]);
const darkDeclarations = tokensIn(cssTokens.match(/^:root\[data-theme="dark"\] \{([^}]+)\}/m)[1]);
const lightTokens = colorTokens(lightDeclarations);
const darkTokens = colorTokens({ ...lightDeclarations, ...darkDeclarations });
const palette = [...new Set([...Object.values(lightTokens), ...Object.values(darkTokens), ...agentPalette])];
const exemptions = JSON.parse(await readFile(new URL('../design-exemptions.json', import.meta.url), 'utf8'));
const checks = ['size', 'weight', 'radius', 'color', 'spacing', 'contrast', 'hierarchy', 'height', 'overlap', 'lineOverTitle', 'lineOverLabel',
  'lineNearBoard', 'canvasBottom', 'fullWidthLine', 'draftHeading', 'boardTitle', 'glass'];
for (const item of exemptions) {
  assert.ok(item.selector?.trim() && item.source?.trim() && item.reason?.trim(), '豁免须写明选择器、来源和原因');
  assert.ok(item.checks?.length && item.checks.every(check => checks.includes(check)), '豁免检查项有效');
}

function measure(state, palette, exemptions, checks) {
  const count = () => Object.fromEntries(checks.map(check => [check, 0]));
  const violations = count(), details = {}, regions = {}, used = { size: new Set(), weight: new Set(), radius: new Set() };
  const panels = '.desktop-panel-surface, .workspace-drawer, [data-design-panel]';
  const headers = '.inspector-title, .workspace-scene-heading, .scene-nav-heading, [data-design-panel-header]';
  const colors = new Map();
  const styles = new WeakMap();
  const spacingByRegion = new Map();
  const activeDialog = [...document.querySelectorAll('dialog:modal')].at(-1);
  const rects = new WeakMap();
  const colorContext = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  let checked = 0;

  function css(node) {
    if (!styles.has(node)) styles.set(node, getComputedStyle(node));
    return styles.get(node);
  }
  function bounds(node) {
    if (!rects.has(node)) rects.set(node, node.getBoundingClientRect());
    return rects.get(node);
  }
  const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  function visible(node) {
    if (node.closest('[hidden], [inert], iframe, [data-board-surface], .astryx-screen-reader-only')) return false;
    if (css(node).visibility !== 'visible' || !node.getClientRects().length) return false;
    const rect = bounds(node);
    if (rect.width <= 0 || rect.height <= 0 || !intersects(rect, { left: 0, right: innerWidth, top: 0, bottom: innerHeight })) return false;
    for (let current = node; current && current !== document.body; current = current.parentElement) {
      const style = css(current);
      if (Number(style.opacity) === 0 || style.clipPath === 'inset(50%)' || style.clip === 'rect(0px, 0px, 0px, 0px)') return false;
      if (node !== current && /^(hidden|clip|auto|scroll)$/.test(style.overflowX) && !intersects(rect, bounds(current))) return false;
    }
    return true;
  }
  const labelOf = node => node.localName + (node.classList.length ? '.' + [...node.classList].slice(0, 3).join('.') : '');
  function regionOf(node) {
    if (node.closest('.desktop-panel--left, .workspace-drawer:not(.workspace-review-drawer), .scene-panel-region, .workspace-topbar')) return '导航';
    if (node.closest('.flow-link-label-frame, .flow-link-label')) return '连线标签';
    if (node.closest('.workspace-connection')) return '连接状态';
    if (node.closest('[data-design-empty-inspector], .style-handoff:has([data-testid="change-sheet-sidebar"] [data-empty-state])')) return '右栏空状态';
    if (node.closest('.workspace-inspector, .workspace-review-drawer')) return '右栏';
    if (node.closest('.board-heading, .canvas-group-title')) return '画布标题';
    if (node.closest('.react-flow__attribution')) return '画布水印';
    return '其余外壳';
  }
  function issue(check, node, value) {
    if (exemptions.some(item => item.checks.includes(check) && node.closest(item.selector))) return;
    const region = regionOf(node);
    (regions[region] ??= count())[check]++;
    violations[check]++;
    const examples = details[check] ??= [];
    if (examples.length < 20) examples.push({ region, element: labelOf(node), value });
  }

  function parseColor(value) {
    if (!colors.has(value)) {
      let color = null;
      if (/^(?:rgba?\(|color\(srgb )/.test(value)) {
        const channels = value.match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi).map(Number);
        const rgb = value.startsWith('rgb') ? channels.slice(0, 3).map(channel => channel / 255) : channels.slice(0, 3);
        const alpha = value.endsWith('%)') ? channels[3] / 100 : channels[3] ?? 1;
        color = [...rgb, alpha];
      } else if (CSS.supports('color', value)) {
        // Chrome 可返回 oklab、display-p3 等形式。用 sRGB 画布统一换算。
        colorContext.globalCompositeOperation = 'copy';
        colorContext.fillStyle = value;
        colorContext.fillRect(0, 0, 1, 1);
        color = [...colorContext.getImageData(0, 0, 1, 1).data].map(channel => channel / 255);
      }
      colors.set(value, color);
    }
    return colors.get(value);
  }
  const linear = v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  function lab(rgb) {
    const [r, g, b] = rgb.map(linear);
    const f = v => v > (6 / 29) ** 3 ? Math.cbrt(v) : v / (3 * (6 / 29) ** 2) + 4 / 29;
    const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
    const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
    const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  }
  const references = palette.map(value => lab(parseColor(value).slice(0, 3)));
  const allowed = new Map();
  function standardColor(value) {
    if (allowed.has(value)) return allowed.get(value);
    const color = parseColor(value);
    const result = Boolean(color && (color[3] === 0 || references.some(reference => {
      const [l, a, b] = lab(color.slice(0, 3));
      return Math.hypot(l - reference[0], a - reference[1], b - reference[2]) <= 2;
    })));
    allowed.set(value, result);
    return result;
  }
  const blend = (front, back) => back.map((channel, index) => front[index] * front[3] + channel * (1 - front[3]));
  const light = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const root = document.documentElement;
  const rootStyle = css(root);
  const tokenColor = name => parseColor(rootStyle.getPropertyValue('--' + name).trim());
  const textPaints = {
    text: tokenColor('colors-text'),
    'text-secondary': tokenColor('colors-text-secondary'),
    'text-tertiary': tokenColor('colors-text-tertiary'),
  };
  const glassPaint = tokenColor('glass-surface');
  const glassBackdrops = {
    canvas: tokenColor('colors-canvas').slice(0, 3),
    white: [1, 1, 1],
    black: [0, 0, 0],
  };
  const reverseBackdrop = root.dataset.theme === 'dark' ? 'white' : 'black';
  const samePaint = (a, b) => a.every((channel, i) => channel === b[i]);
  function ratio(color, background) {
    const a = light(background), b = light(blend(color, background));
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  function glassContrast(color, stack, secondary) {
    return Object.entries(glassBackdrops).map(([backdrop, base]) => ({
      backdrop, ratio: ratio(color, stack.reduceRight((back, front) => blend(front, back), base)),
      minimum: secondary && backdrop === reverseBackdrop ? 3 : 4.5,
    }));
  }
  function contrast(node, color) {
    if (!color) return [];
    const stack = [];
    for (let current = node; current; current = current.parentElement) {
      const style = css(current);
      const background = parseColor(style.backgroundColor);
      if (!background || background[3] === 0) continue;
      stack.push(background);
      if (background[3] === 1) break;
      if (style.backdropFilter.includes('blur(')) {
        const secondary = samePaint(color, textPaints['text-secondary']) || samePaint(color, textPaints['text-tertiary']);
        return glassContrast(color, stack, secondary);
      }
    }
    return [{ backdrop: 'actual', ratio: ratio(color, stack.reduceRight((back, front) => blend(front, back), [1, 1, 1])), minimum: 4.5 }];
  }
  const glassTextContrast = Object.fromEntries(Object.entries(textPaints)
    .map(([token, color]) => [token, glassContrast(color, [glassPaint], token !== 'text')]));
  for (const [token, samples] of Object.entries(glassTextContrast)) {
    for (const sample of samples) {
      if (sample.ratio < sample.minimum) issue('contrast', root, { token, ...sample });
    }
  }

  const panelText = new Map();
  const paddingAndMargin = ['padding', 'margin'].flatMap(property =>
    ['Top', 'Right', 'Bottom', 'Left'].map(side => property + side));
  const gaps = ['rowGap', 'columnGap'];
  const nonConforming = [];
  const nodes = [...document.querySelectorAll('.workspace, .workspace *, dialog[open], dialog[open] *, [popover]:popover-open, [popover]:popover-open *, .ui-tool-tip, .ui-tool-tip *')]
    .filter(node => (!activeDialog || activeDialog.contains(node)) && visible(node));
  const glassSurfaces = [
    '.workspace-topbar', '.workspace-pill', '.workspace-connection', '.ui-tool-capsule', '[data-agent-status-pill]',
    '.ui-panel:not(.workspace-drawer > .ui-panel)', 'dialog[open]', '.astryx-popover', '.astryx-context-menu',
    '[popover]:popover-open:not(:has(> :is(.astryx-popover, .astryx-context-menu)))',
    '[role="tooltip"]', '.canvas-annotation-card',
  ].join(', ');
  const disabledPaint = tokenColor('colors-text-disabled');
  const glassExpected = {
    backdrop: rootStyle.getPropertyValue('--glass-filter').trim(),
    surface: glassPaint,
  };
  for (const node of document.querySelectorAll(glassSurfaces)) {
    if (!visible(node) || (activeDialog && !activeDialog.contains(node))) continue;
    const style = css(node);
    const background = parseColor(style.backgroundColor);
    if (style.backdropFilter !== glassExpected.backdrop || background.some((value, i) => Math.abs(value - glassExpected.surface[i]) > 0.001)) {
      issue('glass', node, { background: style.backgroundColor, backdrop: style.backdropFilter });
    }
  }
  let minimumContrast = Infinity;
  for (const node of nodes) {
    checked++;
    const s = css(node);
    const hasText = [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim())
      || (node.matches('input, textarea') && Boolean(node.value || node.placeholder));
    if (hasText) {
      used.size.add(s.fontSize);
      used.weight.add(s.fontWeight);
      if (!['11px', '12px', '13px', '15px'].includes(s.fontSize)) issue('size', node, s.fontSize);
      if (!['400', '500', '600'].includes(s.fontWeight)) issue('weight', node, s.fontWeight);
      const paint = parseColor(s.color);
      const samples = contrast(node, paint);
      const disabledText = node.matches(':disabled, [aria-disabled="true"]') &&
        samePaint(paint, disabledPaint) && s.cursor === 'not-allowed';
      if (!disabledText) {
        if (!exemptions.some(item => item.checks.includes('contrast') && node.closest(item.selector))) {
          minimumContrast = Math.min(minimumContrast, ...samples.map(sample => sample.ratio));
        }
        for (const sample of samples) if (sample.ratio < sample.minimum) issue('contrast', node, sample);
      }
      const panel = node.closest(panels);
      if (panel && !node.closest(headers)) {
        if (!panelText.has(panel)) panelText.set(panel, new Map());
        const style = `${s.fontSize} × ${s.fontWeight} × ${s.color}`;
        const sample = panelText.get(panel).get(style) ?? [];
        if (sample.length < 3) sample.push({ element: labelOf(node), text: node.value || node.textContent.trim() });
        panelText.get(panel).set(style, sample);
      }
    }
    const radii = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomLeftRadius, s.borderBottomRightRadius];
    const radius = radii.toSorted((a, b) => parseFloat(b) - parseFloat(a))[0];
    used.radius.add(radius);
    if (!['0px', '4px', '8px', '12px', '9999px', '50%'].includes(radius)) issue('radius', node, radius);
    const paints = [['color', s.color], ['backgroundColor', s.backgroundColor], ...['Top', 'Right', 'Bottom', 'Left']
      .filter(side => parseFloat(s['border' + side + 'Width']) > 0)
      .map(side => ['border' + side + 'Color', s['border' + side + 'Color']])];
    for (const [property, value] of paints) {
      if (!standardColor(value)) issue('color', node, `${property}=${value}`);
    }
    const region = regionOf(node);
    const totals = spacingByRegion.get(region) ?? { total: 0, outsideGrid: 0 };
    spacingByRegion.set(region, totals);
    for (const prop of [...paddingAndMargin, ...(s.display.includes('grid') || s.display.includes('flex') ? gaps : [])]) {
      const length = parseFloat(s[prop]);
      if (!Number.isFinite(length) || length === 0 || Math.abs(length) === 1) continue;
      const name = prop.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
      if (node.computedStyleMap?.().get(name)?.value === 'auto') continue;
      if (exemptions.some(item => item.checks.includes('spacing') && node.closest(item.selector))) continue;
      totals.total++;
      if (Math.abs(length % 4) > 0.001) {
        totals.outsideGrid++;
        nonConforming.push({ node, region, value: `${prop}=${s[prop]}` });
      }
    }
  }
  const plane = document.querySelector('.canvas-plane');
  if (Math.abs(bounds(plane).bottom - innerHeight) > 0.5) issue('canvasBottom', plane, bounds(plane).bottom);
  for (const node of [...document.querySelectorAll('.workspace, .workspace *')].filter(visible)) {
    const box = bounds(node);
    if (box.left > 1 || box.right < innerWidth - 1 || node.textContent.trim()) continue;
    const s = css(node);
    const painted = parseColor(s.backgroundColor)?.[3] > 0;
    if ((box.height <= 2 && painted) || (node.matches('hr, [role="separator"]') && box.height <= 2) ||
        ['Top', 'Bottom'].some(side => parseFloat(s['border' + side + 'Width']) > 0 && parseColor(s['border' + side + 'Color'])?.[3] > 0) ||
        (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && parseColor(s.outlineColor)?.[3] > 0)) {
      issue('fullWidthLine', node, { ...box.toJSON(), outline: s.outline, borders: [s.borderTop, s.borderBottom] });
    }
  }
  if (state === 'S4c') {
    const title = document.querySelector('.ui-board-properties')?.closest('.ui-inspector')?.querySelector('.ui-panel-title');
    if (!title || title.scrollWidth > title.clientWidth) issue('boardTitle', title ?? plane, title?.textContent);
  }
  if (state === 'S5a' || state === 'S5b') {
    function headings(selector) {
      return [...document.querySelectorAll(selector + ' [data-draft-heading]')].map(heading => {
        return [heading.dataset.draftHeading, ...[...heading.children].map(child => ({
          role: ['name', 'identifier', 'count'].find(part => child.hasAttribute('data-draft-' + part)),
          text: child.textContent.trim(), type: child.dataset.type || child.tagName,
        }))];
      });
    }
    const sidebar = headings('[data-testid="change-sheet-sidebar"]');
    const dialog = headings('[data-testid="change-sheet-structured"]');
    for (const [selector, name, id, count] of sidebar) {
      if (!name?.text || name.role !== 'name' || name.type !== 'title' ||
          !id?.text.endsWith(' · ' + selector) || id.role !== 'identifier' || id.type !== 'mono' ||
          count?.role !== 'count' || !/^\d+$/.test(count.text)) issue('draftHeading', plane, { selector, name, id, count });
    }
    if (!sidebar.length || (state === 'S5b' && JSON.stringify(sidebar) !== JSON.stringify(dialog))) {
      issue('draftHeading', plane, { sidebar, dialog });
    }
  }
  for (const { node, value } of nonConforming) issue('spacing', node, value);
  for (const [panel, typography] of panelText) if (typography.size > 3) issue('hierarchy', panel, Object.fromEntries(typography));
  const panelGeometry = [];
  for (const panel of nodes.filter(node => node.matches(panels) && !node.parentElement?.closest(panels))) {
    const panelHeight = panel.clientHeight || bounds(panel).height;
    const empty = panel.querySelector('[data-design-empty-state], [data-testid="change-sheet-sidebar"] .astryx-empty-state');
    panelGeometry.push({ region: regionOf(panel), width: Math.round(bounds(panel).width), height: Math.round(panelHeight), empty: Boolean(empty) });
    if (empty && panelHeight > 136.5) issue('height', panel, { actual: panelHeight, max: 136 });
    if (empty) continue;
    const content = panel.querySelector('.workspace-scene-directory, .inspector-content');
    if (!content) continue;
    const rows = content.matches('.workspace-scene-directory') ? content.querySelectorAll('.scene-nav-item, .ui-section-header') : content.children;
    const bottom = Math.max(content.scrollHeight > content.clientHeight ? content.scrollHeight : 0,
      ...[...rows].filter(child => child.getClientRects().length).map(child => bounds(child).bottom - bounds(content).top));
    const fill = content.clientHeight - bottom;
    const padding = parseFloat(css(content).paddingBlockEnd) + parseFloat(css(panel).paddingBlockEnd);
    if (fill > padding + 1) issue('height', panel, { actual: panelHeight, excess: Math.round(fill - padding) });
  }
  if (['S1', 'S2', 'S3'].includes(state)) {
    const labels = nodes.filter(node => node.matches('.flow-link-label'));
    const boards = [...document.querySelectorAll('[data-board-surface]')];
    for (const [index, label] of labels.entries()) {
      for (const other of [...labels.slice(index + 1), ...boards]) {
        if (intersects(bounds(label), bounds(other))) issue('overlap', label, [label.textContent, other.textContent || labelOf(other)]);
      }
    }
    const titles = nodes.filter(node => node.matches('.board-title-label, .board-subtitle')).map(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      const box = bounds(node);
      return { node, box: { left: Math.max(text.left, box.left), right: Math.min(text.right, box.right),
        top: Math.max(text.top, box.top), bottom: Math.min(text.bottom, box.bottom) } };
    });
    function crosses(a, b, box) {
      let low = 0, high = 1;
      for (const [start, end, min, max] of [[a.x, b.x, box.left, box.right], [a.y, b.y, box.top, box.bottom]]) {
        const delta = end - start;
        if (!delta) {
          if (start <= min || start >= max) return false;
          continue;
        }
        const p = (min - start) / delta, q = (max - start) / delta;
        low = Math.max(low, Math.min(p, q));
        high = Math.min(high, Math.max(p, q));
        if (low >= high) return false;
      }
      return true;
    }
    for (const route of document.querySelectorAll('.flow-link-group [data-route]')) {
      const group = route.closest('[data-link-id]');
      const matrix = route.getScreenCTM();
      if (!matrix) continue;
      const total = route.getTotalLength();
      const step = 0.75 / Math.hypot(matrix.a, matrix.b);
      const targets = titles.map(({ node, box }) => ({ node, box, check: 'lineOverTitle' }));
      if (state !== 'S1') for (const label of labels) {
        if (label.closest('[data-link-label-for]')?.dataset.linkLabelFor !== group.dataset.linkId) {
          targets.push({ node: label, box: bounds(label), check: 'lineOverLabel' });
        }
      }
      const hits = new Set();
      const closeSides = new Set();
      let from = route.getPointAtLength(0).matrixTransform(matrix);
      for (let distance = step; distance < total + step; distance += step) {
        const to = route.getPointAtLength(Math.min(distance, total)).matrixTransform(matrix);
        for (const target of targets) {
          if (!hits.has(target) && crosses(from, to, target.box)) {
            hits.add(target);
            issue(target.check, route, { link: group.dataset.linkId, text: target.node.textContent });
          }
        }
        const vertical = Math.abs(from.x - to.x) < 0.001 && Math.abs(from.y - to.y) > 0.2;
        const horizontal = Math.abs(from.y - to.y) < 0.001 && Math.abs(from.x - to.x) > 0.2;
        if (vertical || horizontal) for (const board of boards) {
          const box = bounds(board);
          const along = vertical ? [from.y, to.y, box.top, box.bottom] : [from.x, to.x, box.left, box.right];
          if (Math.max(along[0], along[1]) <= along[2] || Math.min(along[0], along[1]) >= along[3]) continue;
          for (const side of vertical ? ['left', 'right'] : ['top', 'bottom']) {
            const gap = Math.abs((vertical ? from.x : from.y) - box[side]);
            const id = board.closest('[data-board]')?.dataset.board;
            const key = id + ':' + side;
            if (gap < 12 && !closeSides.has(key)) {
              closeSides.add(key);
              issue('lineNearBoard', route, { link: group.dataset.linkId, board: id, side, gap });
            }
          }
        }
        from = to;
      }
    }
  }
  const spacing = Object.fromEntries(spacingByRegion);
  const grid = [...spacingByRegion.values()].reduce((result, value) => ({ total: result.total + value.total,
    outsideGrid: result.outsideGrid + value.outsideGrid }), { total: 0, outsideGrid: 0 });
  const cursorColors = state === 'S8' ? [...document.querySelectorAll('.agent-pointer')].map(node => css(node).fill) : [];
  const cursorDeltaE = cursorColors.flatMap((color, i) => cursorColors.slice(i + 1).map(other => {
    const first = lab(parseColor(color)), second = lab(parseColor(other));
    return Math.hypot(...first.map((value, index) => value - second[index]));
  }));
  return { checked, minimumContrast, glassTextContrast, cursorColors, cursorDeltaE, used: Object.fromEntries(Object.entries(used).map(([key, values]) => [key, [...values].sort()])),
    violations, details, regions, spacing, grid, panelGeometry,
    failed: Object.keys(violations).filter(key => key === 'spacing' ? grid.outsideGrid > grid.total * 0.05 : violations[key] > 0) };
}

const args = process.argv.slice(2);
const strict = args.includes('--strict');
let theme = 'light';
const subset = [];
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '--theme') {
    theme = args[++index];
    assert.ok(['light', 'dark'].includes(theme), '--theme 须指定 light 或 dark');
  } else if (arg !== '--strict') {
    assert.ok(states.includes(arg), '参数为 --strict、--theme light|dark 或截图状态');
    subset.push(arg);
  }
}
assert.ok(!strict || subset.length === 0, '严格模式须运行所有状态');
const directory = await mkdtemp(path.join(tmpdir(), 'miyoo-design-census-'));
const report = [];
await runDesignStates(directory, async (browser, { state, width, height }) => {
  const result = await browser.evaluate(measure, state, palette, exemptions, checks);
  report.push({ theme, state, width, height, ...result });
  console.log(`${theme} ${state} ${width}×${height} ${result.checked} 个元素`, JSON.stringify(result.violations));
}, subset.length ? subset : states, { theme });
const filename = path.join(directory, 'design-census.json');
await writeFile(filename, JSON.stringify({ theme, palette: { light: lightTokens, dark: darkTokens, agents: agentPalette },
  thresholds: { size: [11, 12, 13, 15], weight: [400, 500, 600], spacing: 0.05,
    contrast: { default: 4.5, reverseGlassForSecondaryAndTertiary: 3 }, colorDeltaE: 2, hierarchy: 3, emptyHeight: 136 }, report }, null, 2) + '\n');
console.log('普查报告 ' + filename);
if (strict && report.some(result => result.failed.length)) process.exitCode = 1;

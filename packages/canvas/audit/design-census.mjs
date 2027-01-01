import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { projectIdFor } from '@miyoo/server/project-location';
import { start } from '../../server/src/server.mjs';
import { hoverDesignLink, runDesignStates, runLinkZoomStates, runSelectionLabelZoomStates, sampleOriginalGlassEdges, states } from './design-states.mjs';
import { agentPalette } from '../src/agents/agent-palette.mjs';
import { sceneNavIcons } from '../src/workspace/scene-nav-icons.mjs';
import { iconSourceViolations } from './icon-source.mjs';
import { iconNetwork, morphKinds, verifyIconState } from './icon-motion.mjs';
import { startGalleryServer } from './gallery.mjs';
import { removeTempDir, withBrowser } from './cdp.mjs';
import { DOM_GEOMETRY_SELECTORS, DOM_GEOMETRY_TOLERANCE, NARROW_VIEWPORTS, evaluateDomGeometry } from './dom-geometry.mjs';

// 固定快照，取自 DESIGN.md 的 colors 前置表和 Dark mode 表。
const lightTokens = ["#F2F2F4", "#FAFAFB", "#FFFFFF", "#E4E4E6", "#EFEFF0", "#787880", "#18181B", "#52525B", "#6B6B74", "#A1A1AA",
  "#E4E4E7", "#D4D4D8", "#009BFF", "#9533EC", "#388360", "#B7791F", "#F24822"];
const darkTokens = ["#0E0E10", "#1A1A1D", "#343437", "#28282B", "#4A4A50", "#787880", "#F4F4F5", "#A8A8B3", "#8E8E99", "#5C5C66",
  "#2E2E34", "#44444C", "#18181B", "#3DB0FF", "#B684FF", "#4FB285", "#D9A441", "#FF7050"];
const designPalette = new Set([...lightTokens, ...darkTokens]);
const palette = [...designPalette, ...agentPalette];
const exemptions = JSON.parse(await readFile(new URL('../design-exemptions.json', import.meta.url), 'utf8'));
// 根据控件职责分流，不使用 design-exemptions.json 豁免按钮。
const buttonCategories = {
  transparentHitAreas: {
    selector: '.board-hit-target, .scene-edge-trigger, .flow-link-hit',
    reason: '画布、场景边缘和连线的透明命中层，其边界按点选范围确定',
  },
  originalCanvasControls: {
    selector: '.canvas-screen-pin, .flow-link-label, .ui-edge-label',
    reason: '原画板标注钉和连线标签属于原样度登记',
  },
  rows: {
    selector: '.ui-list-row, .ui-section-header, .astryx-collapsible-trigger, .board-title, [role="menuitem"], [role="tab"]',
    reason: '列表、分组、画板标题带、菜单项及页签以行或页签的规则检查',
  },
  segments: {
    selector: '.ui-segmented [role="radio"]',
    reason: '分段选项按轨道与滑块圆角检查，尺寸取轨道分配值',
  },
  fieldSteppers: {
    selector: 'button:is([aria-label^="Increment "], [aria-label^="Decrement "])',
    reason: '字段内的步进按钮受输入高度约束，仍检查等径与圆角',
  },
  fieldSelectors: {
    selector: 'button[role="combobox"]',
    reason: '组合框的按钮同时承载所选输入值，按输入框规则检查；仅图标的组合框仍检查圆形',
  },
};

const borderWhitelist = [
  { selector: '.board-surface, .device-screen, .device-status, .device-home', reason: '画板设备与内容在原样范围内', original: true },
  { selector: '.flow-link-label, .ui-edge-label', reason: '连线标签保留原样度登记', original: true },
  { selector: '.canvas-screen-pin', reason: '标注钉保留原样度登记', original: true },
  { selector: '.ui-panel[data-panel-scrolled] > .ui-panel-header', reason: '头块仅在体块滚动时有弱分隔', scroll: true },
];
// 聚焦环使用 outline，框选与对齐辅助线使用画布几何，均无需放行 CSS border。
const motionTokens = {
  '--motion-fast': '120ms', '--motion-base': '180ms', '--motion-slow': '280ms', '--motion-exit': '120ms',
  '--ease-out': 'cubic-bezier(.2,.8,.2,1)', '--ease-in': 'cubic-bezier(.4,0,1,1)',
  '--ease-in-out': 'cubic-bezier(.4,0,.2,1)', '--focus-ring': 'var(--colors-inspect)',
};
const edgeTokens = {
  light: {
    '--edge-weak': 'rgb(24 24 27 / 8%)',
    '--edge-highlight': 'rgb(255 255 255 / 70%)',
    '--edge-scroll': 'rgb(24 24 27 / 8%)',
    '--edge-shadow-soft': 'rgb(0 0 0 / 6%)',
    '--glass-shadow-popup': 'rgb(0 0 0 / 8%)',
    '--glass-surface': 'rgb(250 250 251 / 88%)',
    '--glass-surface-opaque': '#FAFAFB',
  },
  dark: {
    '--edge-weak': 'rgb(255 255 255 / 10%)',
    '--edge-highlight': 'rgb(255 255 255 / 6%)',
    '--edge-scroll': 'rgb(255 255 255 / 8%)',
    '--edge-shadow-soft': 'rgb(0 0 0 / 6%)',
    '--glass-shadow-popup': 'rgb(0 0 0 / 32%)',
    '--glass-surface': 'rgb(26 26 29 / 88%)',
    '--glass-surface-opaque': '#1A1A1D',
  },
};

const checks = ['size', 'weight', 'radius', 'color', 'spacing', 'contrast', 'hierarchy', 'height', 'overlap', 'linkStyle',
  'linkStrokeConstant', 'linkEndpointRoles', 'selectionLabelConstant',
  'canvasBottom', 'fullWidthLine', 'draftHeading', 'boardTitle', 'panelPadding', 'noSelectionPanel', 'panelInstructions', 'panelHeaderCenter', 'glass', 'panelStructure', 'glassMaterial', 'toolIconContrast', 'floatEdge', 'minimalBorder', 'dashedGuide', 'p20Tokens', 'shortcutGuide', 'sceneNavHierarchy',
  'iconSource', 'iconSize', 'iconMorph', 'sceneIconMap', 'flowLayout', 'linkOcclusion', 'backlinkRoute', 'linkEndpoint', 'linkPortSpacing', 'linkLabelVisible', 'linkSelfLoop', 'linkAdornments', 'boardDraggable', 'boardContent', 'dragRoute', 'edgeStripContent', 'handoffFooter', 'slowLoading', 'buttonShape', 'shortcutNotation', 'stickyCoverage', 'cornerActions',
  'reviewRowStructure', 'reviewRowStates', 'boardTitleFit', 'panelFirstRow', 'keycapReadability', 'fillHierarchy', 'panelGrid', 'dynamicFill', 'domGeometry'];
for (const item of exemptions) {
  assert.ok(item.selector?.trim() && item.source?.trim() && item.reason?.trim(), '豁免须写明选择器、来源和原因');
  assert.ok(item.checks?.length && item.checks.every(check => checks.includes(check)), '豁免检查项有效');
}

// 检查调色板声明，避免未使用的新变量绕过运行时检查。
function unexpectedTokens(css) {
  return [...css.matchAll(/(--[\w-]+):\s*(#[\da-f]{6})\s*;/gi)]
    .map(([, token, value]) => ({ token, value: value.toUpperCase() }))
    .filter(({ token, value }) => !designPalette.has(value) &&
      !exemptions.some(item => item.value === value && item.tokens?.includes(token)));
}
const cssTokens = await readFile(new URL("../src/tokens.css", import.meta.url), "utf8");
const tokenViolations = unexpectedTokens(cssTokens);

const fixtureRoot = new URL('../test/fixtures/dense-v0/canvas/', import.meta.url);
const fixture = await Promise.all(['canvas.json', 'layout.json'].map(async file =>
  JSON.parse(await readFile(new URL(file, fixtureRoot), 'utf8'))));

const glassSurfaces = [
  '.ui-glass', '.workspace-topbar', '.workspace-pill', '.workspace-connection', '.ui-tool-capsule',
  '.ui-panel:not(dialog .ui-panel)', 'dialog[open]', '.astryx-popover', '.astryx-context-menu', '[popover] > .astryx-dropdown-menu',
  '[popover]:popover-open:not(:has(> :is(.astryx-popover, .astryx-context-menu, .astryx-dropdown-menu, [role="tooltip"])))', '[role="tooltip"]',
].join(', ');

function measure(state, palette, exemptions, checks, morphKinds, sceneIcons, [canvas, layout], glassSurfaces, variant, reboundId, buttonCategories, reviewRow, borderWhitelist, expectedTokens) {
  const count = () => Object.fromEntries(checks.map(check => [check, 0]));
  const violations = count(), details = {}, regions = {}, used = { size: new Set(), weight: new Set(), radius: new Set() };
  const panels = '[data-design-panel]';
  const headers = '.inspector-title, .workspace-scene-heading, .scene-nav-heading, [data-design-panel-header]';
  const colors = new Map();
  const styles = new WeakMap();
  const spacingByRegion = new Map();
  const activeDialog = [...document.querySelectorAll('dialog:modal')].at(-1);
  const rects = new WeakMap();
  const colorContext = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const typographyOf = ({ fontSize, fontWeight, color }) => `${fontSize} × ${fontWeight} × ${color}`;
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
    if (node.closest('[hidden], [inert], iframe, [data-board-surface], .ui-board-selection, .astryx-screen-reader-only')) return false;
    if (css(node).visibility !== 'visible' || !node.getClientRects().length) return false;
    const rect = bounds(node);
    if (rect.width <= 0 || rect.height <= 0 || !intersects(rect, { left: 0, right: innerWidth, top: 0, bottom: innerHeight })) return false;
    for (let current = node; current && current !== document.body; current = current.parentElement) {
      const style = css(current);
      if (Number(style.opacity) === 0 || style.clipPath === 'inset(50%)' || style.clip === 'rect(0px, 0px, 0px, 0px)') return false;
      if (node !== current && /^(hidden|clip|auto|scroll)$/.test(style.overflowX) && !intersects(rect, bounds(current))) return false;
      if (current.matches('dialog:modal, [popover]:popover-open')) break;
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
    if (exemptions.some(item => !item.value && item.checks.includes(check) && node.closest(item.selector))) return;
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

  function effectiveBg(node, includeSelf = true) {
    const layers = [];
    for (let current = includeSelf ? node : node.parentElement; current; current = current.parentElement) {
      const style = css(current);
      const bg = parseColor(style.backgroundColor);
      if (!bg || bg[3] === 0) continue;
      const alpha = bg[3] * Number(style.opacity);
      layers.push([bg[0], bg[1], bg[2], alpha]);
      if (alpha >= 1) break;
    }
    return layers.reduceRight((back, front) => blend(front, back), glassBackdrops.canvas);
  }
  const bgRatio = (a, b) => {
    const la = light(a), lb = light(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  function checkFillHierarchy() {
    const isDark = root.dataset.theme === 'dark';
    const fillThresholds = {
      control: isDark ? 1.30 : 1.18,
      hover: isDark ? 1.15 : 1.08,
      selected: isDark ? 1.25 : 1.12,
      thumb: 1.18,
    };
    const fillControlSelector = '.ui-field:not(:has(:disabled)), .ui-input:not(:has(:disabled, [aria-disabled="true"]), .ui-field .ui-input), .ui-segmented:not(:has(:disabled)), .ui-button[data-variant="secondary"]:not(:disabled, [aria-disabled="true"]), .ui-shortcut-key, .annotation-attachment, .annotation-image-draft, .ui-badge';
    for (const node of document.querySelectorAll(fillControlSelector)) {
      if (!visible(node)) continue;
      const r = bgRatio(effectiveBg(node, true), effectiveBg(node, false));
      if (r < fillThresholds.control) issue('fillHierarchy', node, { kind: 'control', ratio: Number(r.toFixed(2)), min: fillThresholds.control });
      if (css(node).boxShadow !== 'none') issue('fillHierarchy', node, { kind: 'controlShadow', boxShadow: css(node).boxShadow });
    }
    for (const node of document.querySelectorAll('.ui-segment-thumb')) {
      if (!visible(node)) continue;
      const r = bgRatio(effectiveBg(node, true), effectiveBg(node, false));
      if (r < fillThresholds.thumb) issue('fillHierarchy', node, { kind: 'thumb', ratio: Number(r.toFixed(2)), min: fillThresholds.thumb });
      if (css(node).boxShadow !== 'none') issue('fillHierarchy', node, { kind: 'thumbShadow', boxShadow: css(node).boxShadow });
    }
    for (const node of document.querySelectorAll('.ui-list-row[data-selected], .review-row[data-selected] .review-row-main')) {
      if (!visible(node)) continue;
      const r = bgRatio(effectiveBg(node, true), effectiveBg(node, false));
      if (r < fillThresholds.selected) issue('fillHierarchy', node, { kind: 'selected', ratio: Number(r.toFixed(2)), min: fillThresholds.selected });
    }
    for (const node of document.querySelectorAll('.ui-button:not([data-variant="ghost"]):is(:disabled, [aria-disabled="true"]), .ui-input:has(:disabled, [aria-disabled="true"]), .ui-field:has(:disabled)')) {
      if (!visible(node)) continue;
      const r = bgRatio(effectiveBg(node, true), effectiveBg(node, false));
      if (r < fillThresholds.hover) issue('fillHierarchy', node, { kind: 'disabled', ratio: Number(r.toFixed(2)), min: fillThresholds.hover });
    }
    for (const node of document.querySelectorAll(':is(.ui-button, .ui-icon-button):not(.canvas-inspector-swatch[data-low-contrast="true"], .workspace-pill, .ui-glass)')) {
      if (!visible(node)) continue;
      if (css(node).boxShadow !== 'none') issue('fillHierarchy', node, { kind: 'buttonShadow', boxShadow: css(node).boxShadow });
    }
    for (const container of document.querySelectorAll('.ui-field, .ui-input, .ui-segmented, .ui-button[data-variant="secondary"], .ui-shortcut-key, .ui-badge, .annotation-attachment, .annotation-image-draft, .ui-list-row[data-selected], .review-row[data-selected] .review-row-main')) {
      if (!visible(container) || container.matches(':disabled, [aria-disabled="true"], :has(:disabled, [aria-disabled="true"])')) continue;
      for (const el of [container, ...container.querySelectorAll('*')]) {
        if (!visible(el)) continue;
        const color = parseColor(css(el).color);
        if (color && samePaint(color, textPaints['text-tertiary'])) {
          issue('fillHierarchy', el, { kind: 'textTertiaryOnFill' });
        }
      }
    }
    for (const dialog of document.querySelectorAll('dialog[open]')) {
      if (!visible(dialog)) continue;
      const bg = parseColor(css(dialog).backgroundColor);
      if (!bg || bg[3] === 0 || css(dialog).boxShadow === 'none') {
        issue('fillHierarchy', dialog, { kind: 'dialogGlass', bg: css(dialog).backgroundColor, shadow: css(dialog).boxShadow });
      }
    }
    for (const swatch of document.querySelectorAll('.canvas-inspector-swatch[data-painted], .ui-diff-swatch')) {
      if (!visible(swatch)) continue;
      const prop = swatch.classList.contains('ui-diff-swatch') ? '--diff-swatch-color' : '--canvas-swatch-color';
      const raw = css(swatch).getPropertyValue(prop).trim();
      const parsed = parseColor(raw);
      if (!parsed) continue;
      const panel = effectiveBg(swatch, false);
      const composited = blend(parsed, panel);
      if (bgRatio(composited, panel) < 1.5 && swatch.dataset.lowContrast !== 'true') {
        issue('fillHierarchy', swatch, { kind: 'swatchRing', color: raw });
      }
    }
  }
  if (state === 'gallery') {
    checkFillHierarchy();
    return { checked: document.querySelectorAll('.gallery-panel *').length, violations, details };
  }

  const panelText = new Map();
  const paddingAndMargin = ['padding', 'margin'].flatMap(property =>
    ['Top', 'Right', 'Bottom', 'Left'].map(side => property + side));
  const gaps = ['rowGap', 'columnGap'];
  const nonConforming = [];
  const nodes = [...document.querySelectorAll('.workspace, .workspace *, dialog[open], dialog[open] *, [popover]:popover-open, [popover]:popover-open *, [role="tooltip"], [role="tooltip"] *, .canvas-inline-stage, .canvas-inline-stage *')]
    .filter(node => (!activeDialog || activeDialog.contains(node)) && visible(node));
  const icons = nodes.filter(node => node.matches('svg:is([data-glyph], .astryx-icon), :is([data-glyph], .astryx-icon) > svg'));
  for (const icon of icons) {
    const { width, height } = bounds(icon);
    const stroke = parseFloat(css(icon).strokeWidth);
    const size = icon.closest('[data-glyph]')?.dataset.glyphSize;
    const expected = size ? [Number(size)] : [16, 20];
    if (!expected.some(value => Math.abs(value - width) <= 0.1 && Math.abs(value - height) <= 0.1) || stroke !== 1.5) {
      issue('iconSize', icon, { width, height, stroke, size });
    }
  }
  for (const node of nodes.filter(node => node.matches('[data-morph]'))) {
    if (!morphKinds.includes(node.dataset.morph) || node.dataset.motion !== 'reduce' || node.querySelector('[data-morph-frame]')) {
      issue('iconMorph', node, node.dataset.morph);
    }
  }
  if (state === 'S2') {
    for (const row of nodes.filter(node => node.matches('.scene-nav-group .scene-nav-item'))) {
      const id = row.closest('[data-scene-order-id]').dataset.sceneOrderId;
      const type = row.closest('.scene-nav-group').getAttribute('aria-label');
      const defaultIcon = { 用户使用场景: 'Workflow', 交互状态展示: 'FileText', 场景分组: 'Folder' }[type];
      const expected = id === 'flow-1' ? sceneIcons.daohang : defaultIcon;
      const glyph = row.querySelector('[data-glyph]')?.dataset.glyph;
      if (!expected || expected !== glyph) issue('sceneIconMap', row, { id, glyph, expected });
    }
  }
  const disabledPaint = tokenColor('colors-text-disabled');
  const expected = document.createElement('div');
  expected.className = 'ui-glass';
  document.body.append(expected);
  const glassProperties = ['backgroundColor', 'backdropFilter', 'borderLeftWidth', 'boxShadow'];
  const glassExpected = Object.fromEntries(glassProperties.map(property => [property, css(expected)[property]]));
  expected.remove();
  const filterToken = rootStyle.getPropertyValue('--glass-filter').trim();
  const fallback = matchMedia('(prefers-reduced-transparency: reduce)').matches ||
    !(CSS.supports('backdrop-filter', 'blur(24px)') || CSS.supports('-webkit-backdrop-filter', 'blur(24px)'));
  for (const [name, value] of Object.entries(expectedTokens)) {
    if (name === '--focus-ring') continue;
    const actual = rootStyle.getPropertyValue(name).trim();
    const matches = name.startsWith('--motion-')
      ? Math.abs(parseFloat(actual) * (actual.endsWith('ms') ? 1 : 1000) - parseFloat(value)) < .001
      : actual.toLowerCase() === value.toLowerCase();
    if (!matches) issue('p20Tokens', document.documentElement, { name, actual, value });
  }
  if (rootStyle.getPropertyValue('--focus-ring').trim() !== rootStyle.getPropertyValue('--colors-inspect').trim()) {
    issue('p20Tokens', document.documentElement, '--focus-ring');
  }
  const sides = ['Top', 'Right', 'Bottom', 'Left'];
  for (const node of nodes) {
    const style = css(node);
    const white = borderWhitelist.find(item => node.matches(item.selector));
    if (white?.original) continue;
    for (const side of sides) {
      const width = parseFloat(style['border' + side + 'Width']);
      if (width <= 0 || style['border' + side + 'Style'] === 'none') continue;
      const alpha = parseColor(style['border' + side + 'Color'])?.[3] ?? 1;
      if (!(white?.scroll && side === 'Bottom' && width === 1 && alpha <= .08)) {
        issue('minimalBorder', node, { side, width, color: style['border' + side + 'Color'] });
      }
    }
    if (node.matches('.ui-tool-divider, .ui-shortcut-group hr, .canvas-inspector-section hr, .scene-nav-group hr')) {
      issue('minimalBorder', node, '分组使用间距');
    }
  }
  if (state === 'S15' && variant === 'dragging') {
    const guides = [...document.querySelectorAll('[data-board-alignment]:not([inert] *)')];
    if (!guides.length) issue('dashedGuide', document.querySelector('.canvas-plane'), '缺少对齐线');
    for (const line of guides) {
      const style = css(line);
      const stroke = parseColor(style.stroke);
      const inspect = tokenColor('colors-inspect');
      const motion = css(line.closest('[data-motion-presence]'));
      if (style.strokeDasharray !== '4px, 4px' || style.strokeWidth !== '1px' ||
          style.vectorEffect !== 'non-scaling-stroke' || style.strokeLinecap !== 'butt' ||
          !stroke || stroke.some((channel, index) => Math.abs(channel - (index === 3 ? .7 : inspect[index])) > .01) ||
          line.parentElement.querySelectorAll('circle[r="1.5"]').length !== 2 ||
          !motion.transitionProperty.split(', ').includes('opacity') || !motion.transitionDuration.startsWith('0.12s')) {
        issue('dashedGuide', line, [style.strokeDasharray, style.strokeWidth, style.vectorEffect, style.stroke, motion.transitionDuration]);
      }
    }
  }
  for (const node of document.querySelectorAll(glassSurfaces)) {
    if (!visible(node) || (activeDialog && !activeDialog.contains(node))) continue;
    const style = css(node);
    const background = parseColor(style.backgroundColor);
    if (style.backdropFilter !== filterToken || (!fallback && !style.backdropFilter.includes('blur(24px)')) ||
        background.some((value, i) => Math.abs(value - glassPaint[i]) > 0.001)) {
      issue('glass', node, { background: style.backgroundColor, backdrop: style.backdropFilter });
    }
    const shadows = style.boxShadow.match(/(?:rgba?\([^)]*\)|color\([^)]*\)) [^,]+/g) ?? [];
    const weak = shadows.find(shadow => /\) 0px 0px 0px 1px$/.test(shadow));
    const alpha = weak && parseColor(weak.slice(0, weak.indexOf(')') + 1))?.[3];
    const zero = sides.every(side => parseFloat(style['border' + side + 'Width']) === 0);
    if (!zero || !(alpha >= .06 && alpha <= .12) || !shadows.some(shadow => /\) 0px 4px 12px 0px$/.test(shadow)) ||
        !shadows.some(shadow => /\) 0px 1px 0px 0px inset$/.test(shadow)) ||
        !shadows.some(shadow => /\) 0px 1px 2px 0px$/.test(shadow))) {
      issue('floatEdge', node, { border: style.borderWidth, shadow: style.boxShadow });
    }
    const different = glassProperties.filter(property => style[property] !== glassExpected[property]);
    if (different.length) issue('glassMaterial', node, Object.fromEntries(different.map(property => [property, style[property]])));
  }
  for (const input of nodes.filter(node => node.matches('.canvas-inline-card .ui-input'))) {
    if (!samePaint(parseColor(css(input).backgroundColor), tokenColor('colors-surface-sunken'))) {
      issue('glassMaterial', input, css(input).backgroundColor);
    }
  }
  for (const nested of nodes.filter(node => node.matches(':is(.ui-tool-capsule, .workspace-topbar, .workspace-pill) :is(.workspace-pill, .workspace-connection, .ui-glass, .ui-tool-capsule)'))) {
    const style = css(nested);
    if (nested.matches('.workspace-pill') || (style.backdropFilter && style.backdropFilter !== 'none') || (style.boxShadow && style.boxShadow !== 'none')) {
      issue('glassMaterial', nested, { kind: 'nestedCapsuleMaterial', backdrop: style.backdropFilter, shadow: style.boxShadow });
    }
  }
  const toolContrast = [];
  for (const icon of icons.filter(node => node.closest('.ui-tool-capsule button'))) {
    const button = icon.closest('button');
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') continue;
    const selected = button.getAttribute('aria-pressed') === 'true';
    const minimum = selected ? 4.5 : 3;
    const paint = parseColor(css(icon).color);
    const buttonPaint = parseColor(css(button).backgroundColor);
    const samples = Object.entries(glassBackdrops).map(([backdrop, base]) => ({
      backdrop, ratio: ratio(paint, blend(buttonPaint, blend(glassPaint, base))), minimum,
    }));
    toolContrast.push({ label: button.getAttribute('aria-label'), selected, samples });
    for (const sample of samples) if (sample.ratio < minimum) issue('toolIconContrast', icon, sample);
  }
  let minimumContrast = Infinity;
  for (const node of nodes) {
    checked++;
    const s = css(node);
    const linkLabel = node.matches('.flow-link-label');
    const hasText = [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim())
      || (node.matches('input, textarea') && Boolean(node.value || node.placeholder));
    if (hasText) {
      used.size.add(s.fontSize);
      used.weight.add(s.fontWeight);
      if (!linkLabel && !['11px', '12px', '13px', '15px'].includes(s.fontSize)) issue('size', node, s.fontSize);
      if (!['400', '500', '600'].includes(s.fontWeight)) issue('weight', node, s.fontWeight);
      const paint = parseColor(s.color);
      const samples = contrast(node, paint);
      const disabledText = node.closest(':disabled, [aria-disabled="true"]') &&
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
        const reviewRole = [
          ['.change-sheet-popover :is(.ui-segmented, .change-sheet-footer button)', '操作'],
          ['.change-sheet-popover :is(.change-sheet-author-bar, .change-sheet-banner, code, [data-type="caption"], .ui-badge)', '元数据'],
          ['.change-sheet-popover :is([data-draft-name], [data-draft-identifier], .change-sheet-row-body, .change-sheet-kind-badge, .ui-text)', '正文'],
          ['.review-row-avatar, .review-avatar, .review-row-author, .review-row-text', '正文'],
          ['.review-row-time, .review-row-meta', '元数据'],
        ].find(([selector]) => node.closest(selector));
        const style = reviewRole?.[1] ?? typographyOf(s);
        const sample = panelText.get(panel).get(style) ?? [];
        if (sample.length < 3) sample.push({ element: labelOf(node), text: node.value || node.textContent.trim() });
        panelText.get(panel).set(style, sample);
      }
    }
    const radii = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomLeftRadius, s.borderBottomRightRadius];
    const radius = radii.toSorted((a, b) => parseFloat(b) - parseFloat(a))[0];
    used.radius.add(radius);
    if (!linkLabel && !['0px', '4px', '8px', '12px', '9999px', '50%'].includes(radius)) issue('radius', node, radius);
    const paints = [['color', s.color], ['backgroundColor', s.backgroundColor], ...['Top', 'Right', 'Bottom', 'Left']
      .filter(side => parseFloat(s['border' + side + 'Width']) > 0)
      .map(side => ['border' + side + 'Color', s['border' + side + 'Color']])];
    for (const [property, value] of paints) {
      const exemptPaint = exemptions.some(item => item.value && item.checks.includes("color") &&
        node.closest(item.selector) && String(parseColor(value)) === String(parseColor(item.value)));
      if (!standardColor(value) && !exemptPaint) issue('color', node, `${property}=${value}`);
    }
    const region = regionOf(node);
    const totals = spacingByRegion.get(region) ?? { total: 0, outsideGrid: 0 };
    spacingByRegion.set(region, totals);
    if (linkLabel) continue;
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
  if (state === 'S10' && (plane.dataset.mode !== 'edit' || document.querySelector('[data-board-surface][data-selected="true"]') ||
    document.querySelector('#canvas-inspector, .workspace-review-drawer[open]'))) {
    issue('noSelectionPanel', plane, '编辑模式无选中时出现面板，或夹具并非无选中状态');
  }
  const panelRows = {
    S4a: '.ui-section-title, .canvas-inspector-columns, .ui-inspector-fields > .canvas-inspector-field',
    S4c: '.ui-section-title, .ui-field:first-child:not(.ui-board-dimensions > :not(:first-child) .ui-field)',
    S21: '.ui-section-title, .ui-field:first-child:not(.ui-board-dimensions > :not(:first-child) .ui-field)',
    S5a: '.change-sheet-author-bar, .ui-draft-heading, .change-sheet-element-group',
    S6: '.review-sidebar-list .review-avatar',
  };
  if (panelRows[state] && !activeDialog) {
    const panel = document.querySelector('#unified-change-sheet-popover, #canvas-inspector:not([inert]) .ui-inspector, .workspace-review-drawer[open] .ui-inspector');
    const title = panel?.querySelector('.ui-panel-title');
    const aligned = panel ? [...panel.querySelectorAll(panelRows[state])].filter(visible) : [];
    if (!title || !aligned.length) issue('panelPadding', panel ?? plane, '缺少面板标题或内容');
    else {
      const body = panel.querySelector(':scope > .ui-panel-body');
      for (const [block, sides] of [[title.closest('header'), ['Left', 'Right']], [body, ['Left', 'Right', 'Bottom']]]) {
        for (const side of sides) {
          if (Math.abs(parseFloat(css(block)['padding' + side]) - 16) > 1) {
            issue('panelPadding', block, { side, padding: css(block)['padding' + side] });
          }
        }
      }
      const edge = bounds(body).left + 16;
      for (const node of [title, ...aligned]) {
        if (Math.abs(bounds(node).left - edge) > 1) issue('panelPadding', node, { left: bounds(node).left, expected: edge });
      }
    }
  }
  const instructions = ['点击页面内元素编辑样式', '选择画板以查看信息', '关闭仅看已改动，可查看全部属性。',
    '清单以 Markdown 复制或下载', '切换筛选查看其他标注。', '补充修改意图，将写入修改单…'];
  for (const panel of document.querySelectorAll('.ui-inspector, .ui-inspector-empty, .workspace-scene-surface, .workspace-drawer')) {
    if (!visible(panel)) continue;
    for (const text of instructions) {
      if (panel.innerText.includes(text) || [...panel.querySelectorAll('[placeholder]')].some(node => visible(node) && node.placeholder.includes(text))) {
        issue('panelInstructions', panel, text);
      }
    }
  }
  if (plane && Math.abs(bounds(plane).bottom - innerHeight) > 0.5) issue('canvasBottom', plane, bounds(plane).bottom);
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
  if (state === 'S4c' || state === 'S21') {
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
    const sidebar = headings('#unified-change-sheet-popover');
    for (const [selector, name, id, count] of sidebar) {
      if (!name?.text || name.role !== 'name' || name.type !== 'title' ||
          !id?.text.endsWith(' · ' + selector) || id.role !== 'identifier' || id.type !== 'mono' ||
          count?.role !== 'count' || !/^\d+$/.test(count.text)) issue('draftHeading', plane, { selector, name, id, count });
    }
    if (sidebar.length !== 6 || sidebar.reduce((total, row) => total + Number(row[3]?.text), 0) !== 25 ||
        document.querySelectorAll('#unified-change-sheet-popover').length !== 1) {
      issue('draftHeading', plane, { sidebar });
    }
  }
  for (const { node, value } of nonConforming) issue('spacing', node, value);
  for (const [panel, typography] of panelText) {
    // 固定的场景入口位于 heading 内，目录与其他面板使用各自的上限。
    const limit = panel.querySelector('.workspace-scene-directory') ? 4 : 3;
    if (typography.size > limit) issue('hierarchy', panel, Object.fromEntries(typography));
  }
  let sceneNavHierarchy;
  if (state === 'S2' || state === 'S9') {
    const panel = nodes.find(node => node.matches('.workspace-scene-surface, .workspace-scene-drawer-content'));
    const parts = {
      overview: '.scene-nav-overview-item .ui-list-text',
      group: '.scene-nav-group-heading .ui-section-title',
      item: '.scene-nav-group .scene-nav-item:not([data-selected]) .ui-list-text',
      selected: '.scene-nav-group .scene-nav-item[data-selected] .ui-list-text',
      count: '.scene-nav-group-heading .ui-section-count, .scene-nav-overview-item .ui-list-meta',
    };
    const typography = Object.fromEntries(Object.entries(parts).map(([part, selector]) =>
      [part, [...new Set(nodes.filter(node => panel?.contains(node) && node.matches(selector)).map(node => typographyOf(css(node))))]]));
    function distinct(keys) {
      return keys.every(key => typography[key].length === 1) && new Set(keys.flatMap(key => typography[key])).size === keys.length;
    }
    const current = nodes.find(node => panel?.contains(node) && node.matches('.scene-nav-item[data-selected]'));
    const marker = current && getComputedStyle(current, '::before');
    const first = current?.querySelector(".ui-list-icon, .ui-list-text");
    const markerRight = marker && bounds(current).left + parseFloat(marker.left) + parseFloat(marker.width);
    const contentLeft = first && bounds(first).left;
    const clearance = first ? contentLeft - markerRight : null;
    const markerColor = current && css(current).getPropertyValue('--colors-primary').trim();
    sceneNavHierarchy = { typography, directoryLevels: panelText.get(panel)?.size ?? 0,
      marker: marker && { width: marker.inlineSize, offset: marker.insetInlineStart, color: marker.backgroundColor, markerRight, contentLeft, clearance } };
    if (!distinct(['overview', 'group', 'item', 'count']) ||
        (state === 'S9' && (!distinct(['group', 'item', 'selected', 'count']) ||
          typography.selected[0].split(' × ')[1] === typography.item[0].split(' × ')[1])) ||
        !marker || marker.content === 'none' || marker.inlineSize !== '2px' || !(clearance >= 4) ||
        String(parseColor(marker.backgroundColor)) !== String(parseColor(markerColor))) {
      issue('sceneNavHierarchy', panel ?? plane, sceneNavHierarchy);
    }
  }
  const panelGeometry = [];
  const headerGeometry = [];
  const midpoint = rect => rect.top + rect.height / 2;
  const firstBodyElement = body => [...body.querySelectorAll('*')].find(node => visible(node) &&
    (node.parentElement === body || css(node.parentElement).display === 'contents'));
  for (const panel of nodes.filter(node => node.matches(panels))) {
    const [header, body] = panel.children;
    if (panel.children.length !== 2 || !header?.matches('[data-design-panel-header]') || !body?.matches('[data-design-panel-body]')) {
      issue('panelStructure', panel, '头块与体块必须是两个直接子元素');
      continue;
    }
    const heading = header.querySelector('.ui-panel-heading');
    const titleNode = heading.querySelector('.ui-panel-title');
    const title = titleNode.textContent;
    const style = css(header);
    const height = bounds(header).height;
    const headingOffset = midpoint(bounds(titleNode)) - midpoint(bounds(header));
    const buttons = [...header.querySelectorAll('.ui-panel-actions button')].filter(visible);
    const headerIcons = [...header.querySelectorAll('.ui-panel-actions button svg')].filter(visible);
    const iconOffsets = headerIcons.map(icon => midpoint(bounds(icon)) - midpoint(bounds(titleNode)));
    const paddingDifference = parseFloat(style.paddingBlockStart) - parseFloat(style.paddingBlockEnd);
    const buttonSizes = buttons.map(button => [bounds(button).width, bounds(button).height]);
    const iconSizes = headerIcons.map(icon => [bounds(icon).width, bounds(icon).height]);
    const titleSize = parseFloat(css(titleNode).fontSize);
    const total = bounds(panel).height;
    const bodyFirst = firstBodyElement(body);
    if (bodyFirst) {
      const buttonSelector = 'button, [role="button"]';
      const actions = [bodyFirst, ...bodyFirst.querySelectorAll(buttonSelector)].filter(node => node.matches(buttonSelector) && visible(node));
      if (actions.length === 1 && (actions[0].querySelector('svg') || actions[0].matches('.ui-icon-button, .ui-tool-button')) &&
          !bodyFirst.querySelector('input, textarea, select, [role="combobox"], [role="slider"]') &&
          ![bodyFirst, ...bodyFirst.querySelectorAll('*')].some(node => visible(node) &&
            [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim()))) {
        issue('panelFirstRow', bodyFirst, actions[0].getAttribute('aria-label'));
      }
    }
    if (state === 'S17' && variant === 'board-properties' && body.querySelector('.ui-board-properties')) {
      if (header.querySelector('[aria-label="属性修改记录"]') ||
          body.querySelector('[aria-label="属性修改记录"]') ||
          (buttons.length && buttons.at(-1)?.getAttribute('aria-label') !== '关闭检查器')) {
        issue('panelStructure', header, '画板属性面板不得包含属性修改记录，关闭检查器在最右端');
      }
    }
    const firstGap = bodyFirst ? bounds(bodyFirst).top + body.scrollTop - bounds(header).bottom : null;
    const leftDifference = bounds(titleNode).left - (bounds(body).left + parseFloat(css(body).paddingLeft));
    const geometry = { title, height, titleSize, buttonSizes, iconSizes, total, headingOffset, iconOffsets, paddingDifference, firstGap, leftDifference };
    headerGeometry.push(geometry);
    const offCenter = Math.abs(headingOffset) > 1 || iconOffsets.some(offset => Math.abs(offset) > 1);
    if (offCenter || Math.abs(paddingDifference) > 1 || Math.abs(height - 40) > 1) {
      issue('panelHeaderCenter', header, geometry);
    }
    const empty = panel.matches('[data-design-empty-state]') || panel.querySelector('[data-design-empty-state]');
    if (offCenter || Math.abs(height - 40) > 1 || titleSize > 13 || css(titleNode).fontWeight !== '600' ||
        buttons.length > 3 || buttons.length !== headerIcons.length ||
        buttonSizes.some(pair => pair.some(size => Math.abs(size - 24) > 1)) ||
        iconSizes.some(pair => pair.some(size => Math.abs(size - 16) > 0.1)) ||
        (firstGap !== null && Math.abs(firstGap - 8) > 1) || Math.abs(leftDifference) > 1 ||
        (!empty && !(total < 200 && (panel.closest('dialog.ui-dialog') || panel.matches('.canvas-inline-card'))) && height / total > 0.20) ||
        [style.paddingLeft, style.paddingRight, css(body).paddingLeft, css(body).paddingRight, css(body).paddingBottom]
          .some(padding => Math.abs(parseFloat(padding) - 16) > 1) ||
        header.querySelector('.ui-segmented, [role="radiogroup"], [aria-keyshortcuts*="Meta+Z"], [aria-keyshortcuts*="Meta+Shift+Z"]')) {
      issue('panelStructure', header, geometry);
    }
  }
  if (state === 'S4a') {
    const fillSection = document.querySelector('.canvas-style-inspector .canvas-inspector-section[aria-label="填充"]');
    const strokeSection = document.querySelector('.canvas-style-inspector .canvas-inspector-section[aria-label="描边"]');
    const hasColor = Boolean(fillSection?.querySelector('[data-style-property="color"]'));
    const hasBg = Boolean(fillSection?.querySelector('[data-style-property="backgroundColor"]'));
    const hasFill = Boolean(fillSection?.querySelector('[data-style-property="fill"]'));
    const hasBorderColor = Boolean(strokeSection?.querySelector('[data-style-property="borderColor"]'));
    const hasStroke = Boolean(strokeSection?.querySelector('[data-style-property="stroke"]'));
    if (!fillSection || !hasColor || !hasBg || hasFill || !strokeSection || !hasBorderColor || hasStroke) {
      issue('dynamicFill', fillSection ?? strokeSection ?? plane, {
        hasColor, hasBg, hasFill, hasBorderColor, hasStroke,
      });
    }
  }
  if (state === 'S13') {
    const body = activeDialog?.querySelector('.ui-panel-body');
    const groups = [...(body?.querySelectorAll('.ui-section-header') ?? [])];
    const rows = [...(body?.querySelectorAll('.ui-shortcut-row') ?? [])];
    const ends = rows.map(row => row.querySelector('kbd:last-child'));
    const keys = ends.filter(node => node?.matches('kbd'));
    const title = activeDialog?.querySelector('.ui-panel-title');
    const rightEdges = ends.filter(Boolean).map(key => bounds(key).right);
    const typography = new Set([...groups, ...rows.map(row => row.firstElementChild), ...keys.filter(Boolean)].map(node => typographyOf(css(node))));
    const narrow = innerWidth <= 600;
    if (!body || !title || groups.length < 4 || rows.length !== 21 || ends.includes(null) ||
        Math.max(...rightEdges) - Math.min(...rightEdges) > 1 ||
        Math.abs(bounds(title).left - bounds(groups[0]).left) > 1 || typography.size > 3 ||
        rows.some(row => Math.abs(bounds(row).height - Math.max(32, bounds(row.firstElementChild).height)) > 1) ||
        Math.abs(bounds(activeDialog).width - (narrow ? innerWidth - 32 : 480)) > 1 ||
        (narrow && Math.abs(bounds(activeDialog).bottom - innerHeight) > 1)) {
      issue('shortcutGuide', body ?? root, { groups: groups.length, rows: rows.length, rightEdges, typography: [...typography] });
    }
  }
  for (const panel of nodes.filter(node => node.matches(panels) && !node.parentElement?.closest(panels))) {
    const panelHeight = panel.clientHeight || bounds(panel).height;
    const empty = panel.matches('[data-design-empty-state]') ||
      panel.querySelector('[data-design-empty-state], [data-testid="change-sheet-sidebar"] .astryx-empty-state');
    panelGeometry.push({ region: regionOf(panel), width: Math.round(bounds(panel).width), height: Math.round(panelHeight), empty: Boolean(empty) });
    if (empty && panelHeight > 136.5) issue('height', panel, { actual: panelHeight, max: 136 });
    if (empty) continue;
    const content = panel.querySelector(':scope > .ui-panel-body');
    if (!content) continue;
    const rows = content.children;
    const bottom = Math.max(content.scrollHeight > content.clientHeight ? content.scrollHeight : 0,
      ...[...rows].filter(child => child.getClientRects().length).map(child => bounds(child).bottom - bounds(content).top));
    const fill = content.clientHeight - bottom;
    const padding = parseFloat(css(content).paddingBlockEnd) ;
    if (fill > padding + 1) issue('height', panel, { actual: panelHeight, excess: Math.round(fill - padding) });
  }
  const highlight = document.createElement('span');
  highlight.style.color = 'var(--canvas-highlight)';
  plane.append(highlight);
  const highlightColor = getComputedStyle(highlight).color;
  highlight.remove();
  const paths = [...document.querySelectorAll('path.flow-link[data-link-from], [data-link-from] > path.flow-link:first-child')];
  for (const path of paths) {
    const d = path.getAttribute('d');
    const { stroke, strokeLinecap, strokeLinejoin } = css(path);
    if (!/^M [^A-Z]+(?: C [^A-Z]+)+$/.test(d) || stroke !== highlightColor ||
        strokeLinecap !== 'round' || strokeLinejoin !== 'round') {
      issue('linkStyle', path, { d, stroke, highlightColor, strokeLinecap, strokeLinejoin });
    }
  }
  const labels = nodes.filter(node => node.matches('.flow-link-label'));
  const zoom = Number(css(plane).getPropertyValue('--miyoo-camera-zoom'));
  for (const [index, label] of labels.entries()) {
    const style = css(label);
    const fontSize = parseFloat(style.fontSize);
    const expectedSize = 10 * (0.65 + 0.35 * zoom) / zoom;
    if (style.backgroundColor !== highlightColor || !samePaint(parseColor(style.color), tokenColor('colors-on-primary')) ||
        Math.abs(fontSize - expectedSize) > 0.001 ||
        Math.abs(parseFloat(style.borderTopLeftRadius) - fontSize * 0.3) > 0.001 ||
        Math.abs(parseFloat(style.paddingTop) - fontSize * 0.18) > 0.001 ||
        Math.abs(parseFloat(style.paddingLeft) - fontSize * 0.42) > 0.001) {
      issue('linkStyle', label, { background: style.backgroundColor, color: style.color, fontSize,
        expectedSize, radius: style.borderTopLeftRadius, padding: style.padding });
    }
    const box = bounds(label);
    for (const other of labels.slice(index + 1)) {
      const cover = bounds(other);
      if (cover.left <= box.left && cover.right >= box.right && cover.top <= box.top && cover.bottom >= box.bottom) {
        issue('overlap', label, [label.textContent, other.textContent]);
      }
    }
  }
  const flow = { backward: 0, crossings: 0, contentSamples: 0, titleIntersections: 0,
    labelIntersections: 0, aboveBoards: 0, degraded: 0, hiddenLabels: 0, sampledPaths: 0 };
  if (['S1', 'S2', 'S3', 'S11', 'S15'].includes(state)) {
    const dragging = state === 'S15' && variant === 'dragging';
    const viewport = document.querySelector('.react-flow__viewport');
    const transform = new DOMMatrix(css(viewport).transform);
    const viewportBounds = bounds(viewport);
    const rendered = new Map([...document.querySelectorAll('[data-board]')].map(board => {
      const content = bounds(board.querySelector('[data-board-surface]'));
      const heading = bounds(board.querySelector('.board-heading'));
      return [board.dataset.board, { board, content, heading }];
    }));
    const boards = canvas.scenes.map(({ id, parent }) => {
      const local = layout.nodes[id];
      const group = layout.nodes[parent];
      const { w, h } = canvas.defaults.device;
      const actual = dragging ? rendered.get(id)?.content : null;
      const x = actual ? (actual.left - viewportBounds.left) / transform.a : group.x + local.x;
      const y = actual ? (actual.top - viewportBounds.top) / transform.d : group.y + local.y;
      return { id, parent, x, y, w, h, left: x, right: x + w, top: y - 44, bottom: y + h };
    });
    const inside = (point, box) => point.x > box.left && point.x < box.right &&
      point.y > box.top && point.y < box.bottom;
    if (paths.length === 0) issue('linkOcclusion', viewport, '没有渲染的路径');
    if (state === 'S1' && innerHeight === 1400 && paths.length !== canvas.links.length) {
      issue('flowLayout', viewport, { rendered: paths.length, expected: canvas.links.length });
    }
    const boardById = new Map(boards.map(board => [board.id, board]));
    if (state === 'S15' && !dragging) {
      const board = boardById.get(reboundId ?? 'board-1');
      const content = rendered.get(board.id)?.content;
      const overlaps = boards.some(other => other !== board && intersects(board, other));
      const nearest = Math.min(...boards.filter(other => other !== board).map(other =>
        Math.max(other.left - board.right, board.left - other.right, other.top - board.bottom, board.top - other.bottom)));
      flow.clearance = nearest;
      if (nearest < 48) issue('dragRoute', viewport, { board: board.id, clearance: nearest });
      if (!content || overlaps || Math.abs(content.top - viewportBounds.top - board.y * transform.d) > 0.05 ||
          Math.abs(content.left - viewportBounds.left - board.x * transform.a) > 0.05) {
        issue('boardDraggable', viewport, { overlaps, board, content: content && { left: content.left, top: content.top },
          viewport: { left: viewportBounds.left, top: viewportBounds.top, zoom: transform.a }, reason: '松手后的位置须写盘且不重叠' });
      }
    }
    const ports = new Map();
    const fixtureLinks = new Map(canvas.links.map(link => [link.id, link]));
    const curves = paths.map(path => {
      const group = path.closest('[data-link-from]');
      const length = path.getTotalLength();
      const matrix = path.getScreenCTM();
      const points = Array.from({ length: Math.ceil(length / 4) + 1 }, (_, index) =>
        path.getPointAtLength(Math.min(length, index * 4)));
      const { linkFrom: from, linkTo: to, linkRoute: route } = group.dataset;
      const source = boardById.get(from), target = boardById.get(to);
      const start = points[0], end = points.at(-1);
      const dx = Math.abs(end.x - start.x), dy = Math.abs(end.y - start.y);
      const back = from !== to && target.x + target.w / 2 < source.x + source.w / 2;
      if (back && !dragging) {
        flow.backlinks = (flow.backlinks ?? 0) + 1;
        flow.backlinkDetours = (flow.backlinkDetours ?? 0) + Number(route === "routed");
        const { width, height } = path.getBBox();
        if (Math.abs(start.x - source.left) > 2 || Math.abs(end.x - target.right) > 2 ||
            width > dx + 80 || height > dy + 160 || length > 2 * Math.hypot(dx, dy) || route === "fallback") {
          issue("backlinkRoute", path, { from, to, start: start.x, end: end.x, width, height, length, dx, dy, route });
        }
      }
      const edgeId = path.closest(".react-flow__edge")?.dataset.id;
      const adornment = document.querySelector(`[data-link-adornment="${CSS.escape(edgeId)}"]`);
      const arrow = adornment?.querySelector(".flow-link-hit");
      // 沿用 P12 的曲线切向采样长度，独立于箭头的显示尺寸。
      const chord = Math.min(length, 1.8 * Math.max(2.8, 3.5 * zoom) / zoom);
      const vector = (a, b) => [b.x - a.x, b.y - a.y];
      const a = vector(start, path.getPointAtLength(chord));
      const b = vector(path.getPointAtLength(length - chord), end);
      const slope = ([x, y]) => Math.atan2(Math.abs(y), Math.abs(x)) * 180 / Math.PI;
      const direction = back ? -1 : 1;
      const coords = adornment?.querySelector("path.flow-link")?.getAttribute("d").match(/[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?/gi).map(Number);
      const arrowVector = coords && [coords[2] - (coords[0] + coords[4]) / 2, coords[3] - (coords[1] + coords[5]) / 2];
      const arrowAngle = arrowVector && Math.abs(Math.atan2(b[0] * arrowVector[1] - b[1] * arrowVector[0],
        b[0] * arrowVector[0] + b[1] * arrowVector[1])) * 180 / Math.PI;
      if (slope(a) > 3 || slope(b) > 3 || direction * a[0] <= 0 || direction * b[0] <= 0 ||
          (zoom >= 0.12 && (!Number.isFinite(arrowAngle) || arrowAngle > 3))) {
        issue("linkEndpoint", path, { from, to, route, startAngle: slope(a), endAngle: slope(b), arrowAngle });
      }
      for (const [board, side, port, outgoing] of [[source, back ? "left" : "right", start, true],
        [target, back ? "right" : "left", end, false]]) {
        const key = board.id + ":" + side;
        const others = ports.get(key) ?? [];
        for (const other of others) {
          if (outgoing !== other.outgoing && Math.abs(port.y - other.y) < 16 - 0.01)
            issue("linkPortSpacing", path, { board: board.id, side, edges: [other.edgeId, edgeId], distance: Math.abs(port.y - other.y) });
        }
        others.push({ y: port.y, outgoing, edgeId });
        ports.set(key, others);
      }
      if (zoom >= 0.12 && !adornment) issue("linkEndpointRoles", path, { edgeId, reason: "缺少端点" });
      if (adornment) {
        const dots = [...adornment.querySelectorAll("circle")];
        const [dot] = dots;
        const sourceEdge = back ? source.left : source.right;
        const targetEdge = back ? target.right : target.left;
        const visibleArrows = adornment.querySelectorAll("path.flow-link");
        if (dots.length !== 1 || visibleArrows.length !== 1 || coords?.length !== 6 ||
            !/^M .+ L [^A-Z]+$/.test(visibleArrows[0]?.getAttribute("d")) ||
            Math.hypot(dot.cx.baseVal.value - start.x, dot.cy.baseVal.value - start.y) > 0.01 ||
            Math.hypot(coords[2] - end.x, coords[3] - end.y) > 0.01) {
          issue("linkEndpointRoles", path, { edgeId, reason: "起点应只有圆点，终点应只有开口箭头" });
        }
        if (dot && (start.y < source.y || start.y > source.bottom ||
            Math.abs(dot.cx.baseVal.value - sourceEdge) > 0.01)) {
          issue("linkAdornments", path, { edgeId, reason: "起点圆心偏离画板边缘" });
        }
        if (end.y < target.y || end.y > target.bottom || Math.abs(end.x - targetEdge) > 0.01) {
          issue("linkAdornments", path, { edgeId, reason: "终点偏离画板边缘" });
        }
        if (dot && (!samePaint(parseColor(css(dot).fill), tokenColor("colors-white")) ||
            css(dot).stroke !== highlightColor)) {
          issue("linkStyle", dot, { fill: css(dot).fill, stroke: css(dot).stroke });
        }
        // 坐标按屏幕像素采样，验证箭头命中区没有深入画板。
        const screenEnd = arrow && end.matrixTransform(arrow.getScreenCTM());
        for (let depth = 4.25; screenEnd && depth <= 14; depth += 0.25) {
          if ([-2, -1, 0, 1, 2].some(y =>
            document.elementFromPoint(screenEnd.x + direction * depth, screenEnd.y + y) === arrow)) {
            issue("linkAdornments", path, { edgeId, depth, reason: "箭头命中区深入画板" });
            break;
          }
        }
      }
      const labelFrame = group.querySelector(".flow-link-label-frame");
      const labelled = Boolean(fixtureLinks.get(edgeId)?.label);
      if (state === "S2" && labelled && (!labelFrame || Number(css(labelFrame).opacity) === 0)) {
        issue("linkLabelVisible", path, { edgeId, reason: "工作档标签隐藏" });
      }
      let hits = 0;
      const titleHits = new Set();
      for (const world of points) {
        // 世界坐标包含裁剪掉的画板。用实际标题再检查标题缩放所占的区域。
        const screen = world.matrixTransform(matrix);
        if (boards.some(board => inside(world, { ...board, top: board.y }))) hits++;
        for (const board of boards) {
          if (inside(world, { ...board, bottom: board.y }) ||
              (rendered.has(board.id) && inside(screen, rendered.get(board.id).heading))) titleHits.add(board.id);
        }
      }
      const zIndex = Number(css(path.closest('svg')).zIndex) || 0;
      const nodeLayer = document.querySelector('.react-flow__nodes');
      const above = zIndex > (Number(css(nodeLayer).zIndex) || 0) ||
        (zIndex === (Number(css(nodeLayer).zIndex) || 0) &&
          Boolean(nodeLayer.compareDocumentPosition(path.closest('.react-flow__edges')) & Node.DOCUMENT_POSITION_FOLLOWING));
      flow.sampledPaths++;
      flow.degraded += Number(group.dataset.linkRoute === 'fallback');
      if (state === 'S15' && !dragging && route === 'fallback') issue('dragRoute', path, { from, to, route });
      flow.hiddenLabels += Number(labelled && (!labelFrame || Number(css(labelFrame).opacity) === 0));
      if (!dragging && from === to && (path.getBBox().y > source.top - 16 || hits || !labelFrame ||
          (state === "S2" && Number(css(labelFrame).opacity) === 0))) {
        issue("linkSelfLoop", path, { edgeId, top: path.getBBox().y, titleTop: source.top, hits, hasLabel: Boolean(labelFrame) });
      }
      flow.contentSamples += hits;
      flow.titleIntersections += titleHits.size;
      flow.aboveBoards += Number(above);
      if ((!dragging && (hits || titleHits.size)) || above) issue('linkOcclusion', path,
        { from: group.dataset.linkFrom, to: group.dataset.linkTo, hits, titles: [...titleHits], zIndex, above });
      return { points, edge: [group.dataset.linkFrom, group.dataset.linkTo].join(' → ') };
    });
    for (const label of nodes.filter(node => node.matches('.flow-link-label'))) {
      const box = bounds(label);
      const world = { left: (box.left - viewportBounds.left) / zoom, right: (box.right - viewportBounds.left) / zoom,
        top: (box.top - viewportBounds.top) / zoom, bottom: (box.bottom - viewportBounds.top) / zoom };
      const hits = boards.filter(board => intersects(world, board) ||
        (rendered.has(board.id) && intersects(box, rendered.get(board.id).heading)));
      flow.labelIntersections += hits.length;
      if (hits.length) issue('linkOcclusion', label, hits.map(board => board.id));
    }

    if (['S1', 'S2'].includes(state)) {
      const byId = new Map(boards.map(board => [board.id, board]));
      const forward = new Map(boards.map(board => [board.id, []]));
      function reaches(from, to, seen = new Set()) {
        if (from === to) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        return forward.get(from).some(next => reaches(next, to, seen));
      }
      const backwardByGroup = new Map();
      for (const { id, from, to } of canvas.links) {
        if (from === to) continue;
        const a = byId.get(from), b = byId.get(to);
        if (reaches(to, from) || (a.parent !== b.parent && b.x < a.x)) {
          flow.backward++;
          backwardByGroup.set(a.parent, (backwardByGroup.get(a.parent) ?? 0) + 1);
        } else {
          forward.get(from).push(to);
          if (b.x <= a.x) issue('flowLayout', viewport, { link: id, reason: '正向连线未向右' });
        }
      }
      for (const [group, count] of backwardByGroup) {
        if (count > 2) issue('flowLayout', viewport, { group, count });
      }
      for (const [index, a] of boards.entries()) {
        if (rendered.has(a.id)) {
          const { content } = rendered.get(a.id);
          const expected = [viewportBounds.left + a.x * transform.a, viewportBounds.top + a.y * transform.d,
            a.w * transform.a, a.h * transform.d];
          if ([content.left, content.top, content.width, content.height].some((value, dimension) =>
            Math.abs(value - expected[dimension]) > 0.05)) issue('flowLayout', viewport, { board: a.id, reason: '渲染位置与夹具不一致' });
        }
        for (const b of boards.slice(index + 1)) {
          const horizontal = Math.max(b.left - a.right, a.left - b.right);
          const vertical = Math.max(b.top - a.bottom, a.top - b.bottom);
          if (intersects(a, b) || (a.parent === b.parent && a.x !== b.x && horizontal < 160) ||
              (a.y !== b.y && vertical < 120 && (a.parent === b.parent || horizontal < 0))) {
            issue('flowLayout', viewport, { boards: [a.id, b.id], horizontal, vertical });
          }
        }
      }
      const side = (a, b, p) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
      function crosses(a, b, c, d) {
        return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
      }
      const crossed = [];
      for (const [index, a] of curves.entries()) {
        for (const b of curves.slice(index + 1)) {
          if (a.points.some((point, i) => i > 0 && b.points.some((other, j) =>
            j > 0 && crosses(a.points[i - 1], point, b.points[j - 1], other)))) crossed.push([a.edge, b.edge]);
        }
      }
      flow.crossings = crossed.length;
      if (flow.crossings > 4) issue('flowLayout', viewport, { crossings: flow.crossings, crossed });
    }
  }
  const { transparentHitAreas, originalCanvasControls, rows, segments, fieldSteppers, fieldSelectors } = buttonCategories;
  const near = (value, wanted, tolerance = 1) => Math.abs(value - wanted) <= tolerance;
  const round = (node, height = bounds(node).height) => {
    const style = css(node);
    return ['TopLeft', 'TopRight', 'BottomLeft', 'BottomRight'].every(corner => {
      const value = style['border' + corner + 'Radius'];
      return value.endsWith('%') ? parseFloat(value) >= 50 : parseFloat(value) >= height / 2 - 0.01;
    });
  };
  for (const button of nodes.filter(node => node.matches('button, [role="button"]'))) {
    if (button.matches([transparentHitAreas, originalCanvasControls, rows, segments].map(item => item.selector).join(', '))) continue;
    const { width, height } = bounds(button);
    const hasText = [...button.querySelectorAll('*')].some(child =>
      visible(child) && [...child.childNodes].some(text => text.nodeType === Node.TEXT_NODE && text.textContent.trim())) ||
      [...button.childNodes].some(text => text.nodeType === Node.TEXT_NODE && text.textContent.trim());
    if (button.matches(fieldSelectors.selector) && hasText) continue;
    const stepper = button.matches(fieldSteppers.selector);
    const viaPrimitive = button.matches('.ui-button, .ui-icon-button, .ui-tool-button');
    if (!round(button) || (!hasText && !near(width, height)) ||
        (!stepper && !button.matches(fieldSelectors.selector) &&
          (!viaPrimitive || !(hasText ? near(height, 28) : [24, 28, 32].some(size => near(height, size)))))) {
      issue('buttonShape', button, { name: button.getAttribute('aria-label') ?? button.textContent.trim(),
        width, height, radius: css(button).borderRadius, hasText, viaPrimitive });
    }
  }
  for (const row of nodes.filter(node => node.matches('.ui-list-row, .board-title, .astryx-collapsible-trigger, [role="menuitem"]'))) {
    if (css(row).borderRadius !== '8px') issue('buttonShape', row, '行圆角 ' + css(row).borderRadius);
  }
  for (const track of nodes.filter(node => node.matches('.ui-segmented'))) {
    const segment = track.querySelector('[role="radio"][aria-checked="true"]');
    const trackBounds = bounds(track);
    if (!round(track) || !segment || !round(segment) ||
        !near(bounds(segment).top - trackBounds.top, trackBounds.bottom - bounds(segment).bottom) ||
        !near((trackBounds.height - bounds(segment).height) / 2, parseFloat(css(track).paddingTop))) {
      issue('buttonShape', track, { track: css(track).borderRadius, segment: segment && css(segment).borderRadius });
    }
  }
  for (const node of nodes) {
    for (const text of node.childNodes) {
      if (text.nodeType !== Node.TEXT_NODE || node.matches('script, style, kbd')) continue;
      if (/[⌘⇧⌥⌃]\s*\+|\+\+|\+-/.test(text.textContent)) issue('shortcutNotation', node, text.textContent);
    }
  }
  for (const group of nodes.filter(node => node.matches('.ui-shortcut-keys'))) {
    const keys = [...group.querySelectorAll('kbd')];
    for (const key of keys.filter(visible)) {
      const style = css(key);
      const foreground = parseColor(style.color);
      const background = parseColor(style.backgroundColor);
      const textContrast = foreground && background ? ratio(foreground, effectiveBg(key, true)) : 0;
      if (parseFloat(style.fontSize) < 12 || textContrast < 4.5 ||
          !foreground || !samePaint(foreground, tokenColor('colors-text-secondary')) ||
          !background || !samePaint(background, tokenColor('colors-surface-sunken')) ||
          bounds(key).height !== 20 || style.borderRadius !== '4px') {
        issue('keycapReadability', key, { key: key.textContent, fontSize: style.fontSize, textContrast,
          foreground: style.color, background: style.backgroundColor, height: bounds(key).height, radius: style.borderRadius });
      }
    }
    const separated = keys.every(key => css(key).borderTopWidth === "0px" &&
      css(key).boxShadow === 'none' && key.getAttribute('aria-hidden') === 'true' &&
      (!key.previousElementSibling?.matches('kbd') || (() => {
        const gap = bounds(key).left - bounds(key.previousElementSibling).right;
        return gap >= 3 && gap <= 6;
      })()));
    if (!keys.length || !separated || [...group.children].some(node => !node.matches('kbd') && node.textContent !== '/') ||
        !group.getAttribute('aria-label') || /[⌘⇧⌥⌃+−]/.test(group.getAttribute('aria-label'))) {
      issue('shortcutNotation', group, group.textContent);
    }
  }
  if (state === 'S17' && variant === 'zoom-menu') {
    const menu = document.querySelector('[popover]:popover-open [role="menu"]');
    const commands = [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].slice(0, 3);
    const expected = [['放大', '+', '加号'], ['缩小', '−', '减号'], ['显示全部', '0', '0']];
    const ends = commands.map(row => row.querySelector('.ui-shortcut-keys'));
    if (commands.length !== 3 || commands.some((row, index) => {
      const [label, key, spoken] = expected[index];
      const group = ends[index];
      return !row.textContent.startsWith(label) || !group || group.getAttribute('aria-label') !== 'Command ' + spoken ||
        [...group.querySelectorAll('kbd')].map(k => k.textContent).join(' ') !== '⌘ ' + key;
    }) || Math.max(...ends.filter(Boolean).map(group => bounds(group).right)) -
          Math.min(...ends.filter(Boolean).map(group => bounds(group).right)) > 1) {
      issue('shortcutNotation', menu ?? root, commands.map(row => row.textContent));
    }
  }
  if (state === 'S17' && variant === 'tool-tooltip' && !nodes.some(node => node.matches('[role="tooltip"] kbd'))) {
    issue('shortcutNotation', root, '工具提示未渲染键帽');
  }
  for (const button of nodes.filter(node => node.matches('.ui-panel-actions :is(button, [role="button"]), .review-row-actions button'))) {
    const surface = button.closest('.review-row, [data-design-panel]');
    const outer = bounds(surface);
    const box = bounds(button);
    if (box.top - outer.top < 7.99 || outer.right - box.right < 7.99 ||
        (surface.matches('.canvas-inline-card') && !near(bounds(surface.firstElementChild).height, 40))) {
      issue('cornerActions', button, { top: box.top - outer.top, right: outer.right - box.right });
    }
  }
  let reviewGeometry;
  if (state === 'S16' && reviewRow) {
    const row = document.querySelector(reviewRow);
    const body = row.closest('.ui-panel-body');
    const [main, actions] = row.children;
    const avatar = main.querySelector('.review-avatar');
    const text = main.querySelector('.review-row-text');
    const meta = main.querySelector('.review-row-meta');
    const heading = main.querySelector('.review-row-heading');
    const rowBox = bounds(row), avatarBox = bounds(avatar), textBox = bounds(text);
    const lines = Math.round(textBox.height / parseFloat(css(text).lineHeight));
    const rowGap = css(row.closest('.review-sidebar-list')).rowGap;
    reviewGeometry = { width: rowBox.width, height: rowBox.height, lines, avatarX: avatarBox.left, textX: textBox.left,
      avatarY: avatarBox.top - rowBox.top, textY: textBox.top - rowBox.top };
    const structure = css(main).padding === '12px 8px' && rowGap === '4px' && css(text).webkitLineClamp === '2' &&
      near(avatarBox.width, 24) && near(avatarBox.height, 24) && near(textBox.left - avatarBox.right, 12) &&
      near(textBox.top - bounds(heading).bottom, 4) && near(avatarBox.left - bounds(body).left, 16) &&
      near(avatarBox.left - rowBox.left, 8) && rowBox.height >= (lines === 2 ? 84 : 64) &&
      !row.querySelector('.ui-list-icon') && css(main.querySelector('.review-row-author')).fontWeight === '600' &&
      css(main.querySelector('.review-row-time')).fontSize === '11px' && css(meta).fontFamily.includes('monospace') &&
      css(text).fontSize === '13px' && css(text).lineHeight === '20px';
    if (!structure) issue('reviewRowStructure', row, { ...reviewGeometry, padding: css(main).padding, rowGap });
    const expectedActions = ['hover', 'focus', 'selected'].includes(variant);
    const shown = Number(css(actions).opacity) === 1;
    const status = avatar.querySelector('.review-avatar-status');
    if (expectedActions !== shown || Number(css(meta).opacity) !== Number(!expectedActions) ||
        (expectedActions && [...actions.querySelectorAll('button')].some(button =>
          !near(bounds(button).width, 24) || !near(bounds(button).height, 24) || !round(button))) ||
        (variant === 'resolved' && (!status || !near(bounds(status).height, 12))) ||
        (variant === 'attachment-row' && !meta.querySelector('.ui-review-attachments')) ||
        (variant === 'focus' && !main.matches(':focus-visible')) ||
        (variant === 'selected' && !row.hasAttribute('data-selected')) ||
        (variant === 'hover' && !row.matches(':hover'))) {
      issue('reviewRowStates', row, { variant, shown, meta: css(meta).opacity });
    }
  }
  const boardTitleSamples = [];
  if (state === 'S18') {
    const boards = [...document.querySelectorAll('.canvas-board')];
    const sampled = [];
    for (const board of boards) {
      const heading = board.querySelector('.board-heading');
      const button = heading.querySelector('.board-title');
      const label = button.querySelector('.board-title-label');
      const boardBox = bounds(board.querySelector('.board-surface'));
      const headingBox = bounds(heading);
      if (!visible(label)) continue;
      const range = document.createRange();
      range.selectNodeContents(label);
      const natural = range.getBoundingClientRect().width;
      const available = bounds(label).width;
      const other = [...button.children].filter(node => node !== label && visible(node)).reduce((sum, node) => sum + bounds(node).width, 0);
      const truncated = label.scrollWidth > label.clientWidth;
      const full = board.getAttribute('aria-label');
      const textStyle = css(label);
      const context = document.createElement('canvas').getContext('2d');
      context.font = textStyle.font;
      const prefix = Array.from(full).slice(0, 4).join('');
      const scale = bounds(label).width / label.clientWidth;
      const required = context.measureText(prefix + '…').width * scale;
      const canShowFour = Number(variant) !== 25 || !['board-1', 'board-2'].includes(board.dataset.board) || available >= required;
      boardTitleSamples.push({ id: board.dataset.board, full, natural, available, required, boardWidth: boardBox.width,
        headingWidth: headingBox.width, truncated, title: button.title });
      if (Math.abs(headingBox.left - boardBox.left) > 1 || headingBox.right > boardBox.right + 1 ||
          available < boardBox.width - other - 8 || label.textContent !== full ||
          truncated !== (natural > available + 0.5) || (truncated && (button.title !== full || css(label).textOverflow !== 'ellipsis')) ||
          !canShowFour) {
        issue('boardTitleFit', heading, { full, natural, available, boardWidth: boardBox.width, headingWidth: headingBox.width, truncated, title: button.title });
      }
      sampled.push(board.dataset.board);
    }
    if (!['board-1', 'board-2'].every(id => sampled.includes(id))) issue('boardTitleFit', root, sampled);
  }

  function checkPanelGrid() {
    if (!['S4a', 'S4b', 'S4c', 'S11', 'S21', 'S22'].includes(state) || activeDialog) return;
    const panel = nodes.find(node => (node.matches('.canvas-style-inspector') ||
      (node.matches('.ui-inspector') && node.querySelector('.ui-board-properties'))));
    if (!panel) return;
    const body = panel.querySelector(':scope > .ui-panel-body');
    const grids = [...panel.querySelectorAll('.ui-panel-grid')].filter(visible);
    if (!body || !grids.length) {
      issue('panelGrid', panel, '缺少面板栅格');
      return;
    }
    const steppers = panel.querySelectorAll(
      'button:is([aria-label^="Increment "], [aria-label^="Decrement "]), [class*="stepper" i], input[type="number"]'
    );
    if (steppers.length) issue('panelGrid', steppers[0], { kind: 'stepperFound', count: steppers.length });

    const matchesLabel = (node, expected) => node.getAttribute('aria-label') === expected ||
      [...(node.labels ?? [])].some(lbl => lbl.textContent.trim() === expected) ||
      (node.getAttribute('aria-labelledby') || '').split(/\s+/).some(id => id && document.getElementById(id)?.textContent.trim() === expected);
    const hasLabeled = (scope, selector, expected) => [...scope.querySelectorAll(selector)].some(node => matchesLabel(node, expected));
    const unitSelector = '.ui-field-unit, .astryx-number-input > span:not(.ui-field-prefix, .astryx-icon)';
    for (const node of panel.querySelectorAll('input, button[role="combobox"], ' + unitSelector)) {
      if (!visible(node)) continue;
      if (node.matches('input[data-style-property="padding"]')) continue;
      const text = node.matches('input') ? node.value : node.textContent;
      if (/\b\d+(?:\.\d+)?px\b/i.test(text) || text.trim().toLowerCase() === 'px') {
        issue('panelGrid', node, { kind: 'unexpectedPx', text: text.trim() });
      }
    }
    const opacityInput = [...panel.querySelectorAll('input')].find(node => matchesLabel(node, '不透明度'));
    if (opacityInput && visible(opacityInput)) {
      const field = opacityInput.closest('.ui-field, .astryx-number-input');
      const unit = field?.querySelector(unitSelector);
      if (!unit || !visible(unit) || unit.textContent.trim() !== '%') {
        issue('panelGrid', opacityInput, { kind: 'missingPercentUnit' });
      } else if (Math.abs(bounds(unit).right - (bounds(field).right - 8)) > 1.5) {
        issue('panelGrid', unit, { kind: 'unitAlignment', unitRight: bounds(unit).right, fieldRight: bounds(field).right });
      }
    }

    const bodyLeftEdge = bounds(body).left + 16;
    const gridBoxes = grids.map(grid => ({ grid, box: bounds(grid) }));
    const lefts = gridBoxes.map(({ box }) => box.left);
    const rights = gridBoxes.map(({ box }) => box.right);
    if (Math.max(...lefts) - Math.min(...lefts) > 1 || Math.max(...rights) - Math.min(...rights) > 1) {
      issue('panelGrid', body, { kind: 'gridTrackMismatch', lefts, rights });
    }
    const checkChild = (child, tracks) => {
      const box = bounds(child);
      if (child.matches('.ui-panel-grid-action')) {
        if (box.left < tracks.actionLeft - 1 || box.right > tracks.actionRight + 1 ||
            Math.abs((box.left + box.right) / 2 - (tracks.actionLeft + 12)) > 1.5) {
          issue('panelGrid', child, { kind: 'actionCol', box: [box.left, box.right], expected: [tracks.actionLeft, tracks.actionRight] });
        }
        return;
      }
      if (child.matches('.ui-panel-grid-row')) {
        const children = [...child.children].filter(visible);
        const cells = children.filter(item => !item.matches('.ui-panel-grid-action'));
        for (const item of children) {
          if (item.matches('.ui-panel-grid-action')) checkChild(item, tracks);
        }
        if (cells.length === 1) {
          const itemBox = bounds(cells[0]);
          const expectedRight = cells[0].matches('.ui-panel-grid-span-2') ? tracks.mainRight : tracks.col1Right;
          if (Math.abs(itemBox.left - tracks.mainLeft) > 1 || Math.abs(itemBox.right - expectedRight) > 1) {
            issue('panelGrid', cells[0], { kind: 'rowSingle', box: [itemBox.left, itemBox.right], expected: [tracks.mainLeft, expectedRight] });
          }
        } else if (cells.length === 2) {
          const [firstBox, secondBox] = cells.map(bounds);
          if (Math.abs(firstBox.left - tracks.mainLeft) > 1 || Math.abs(firstBox.right - tracks.col1Right) > 1 ||
              Math.abs(secondBox.left - tracks.col2Left) > 1 || Math.abs(secondBox.right - tracks.mainRight) > 1) {
            issue('panelGrid', child, {
              kind: 'rowPair',
              first: [firstBox.left, firstBox.right],
              second: [secondBox.left, secondBox.right],
              expected: [[tracks.mainLeft, tracks.col1Right], [tracks.col2Left, tracks.mainRight]],
            });
          }
        }
        return;
      }
      if (child.matches('.ui-panel-grid-span-2, form')) {
        if (Math.abs(box.left - tracks.mainLeft) > 1 || Math.abs(box.right - tracks.mainRight) > 1) {
          issue('panelGrid', child, { kind: 'span2', box: [box.left, box.right], expected: [tracks.mainLeft, tracks.mainRight] });
        }
        return;
      }
      if (child.matches('.canvas-inspector-field')) {
        if (Math.abs(box.left - tracks.mainLeft) > 1 || Math.abs(box.right - tracks.col1Right) > 1) {
          issue('panelGrid', child, { kind: 'col1', box: [box.left, box.right], expected: [tracks.mainLeft, tracks.col1Right] });
        }
      }
    };

    for (const { grid, box } of gridBoxes) {
      const style = css(grid);
      if (Math.abs(parseFloat(style.columnGap) - 8) > 0.5 || Math.abs(parseFloat(style.rowGap) - 8) > 0.5) {
        issue('panelGrid', grid, { kind: 'gridGap', columnGap: style.columnGap, rowGap: style.rowGap });
      }
      if (Math.abs(box.left - bodyLeftEdge) > 1) {
        issue('panelGrid', grid, { kind: 'bodyPaddingLeft', left: box.left, expected: bodyLeftEdge });
      }
      const gap = 8;
      const actionW = 24;
      const colW = (box.width - actionW - gap * 2) / 2;
      const tracks = {
        mainLeft: box.left,
        col1Right: box.left + colW,
        col2Left: box.left + colW + gap,
        mainRight: box.left + colW * 2 + gap,
        actionLeft: box.left + colW * 2 + gap * 2,
        actionRight: box.right,
      };
      if (grid.matches('.canvas-inspector-section-title')) {
        const title = grid.querySelector('.ui-section-title');
        const chevron = grid.querySelector('.ui-section-header > .ui-morph-glyph');
        if (!title || Math.abs(bounds(title).left - tracks.mainLeft) > 1) {
          issue('panelGrid', grid, { kind: 'sectionTitleLeft', left: title && bounds(title).left, expected: tracks.mainLeft });
        }
        if (chevron && visible(chevron)) {
          const cb = bounds(chevron);
          if (cb.left < tracks.actionLeft - 1 || cb.right > tracks.actionRight + 1 ||
              Math.abs((cb.left + cb.right) / 2 - (tracks.actionLeft + 12)) > 1.5) {
            issue('panelGrid', chevron, { kind: 'sectionChevron', box: [cb.left, cb.right], expected: [tracks.actionLeft, tracks.actionRight] });
          }
        }
        for (const extra of [...grid.children].filter(node => visible(node) && !node.matches('.ui-section-header'))) {
          const eb = bounds(extra);
          if (eb.left < tracks.col2Left - 1 || eb.right > tracks.mainRight + 1) {
            issue('panelGrid', extra, { kind: 'sectionAction', box: [eb.left, eb.right], expected: [tracks.col2Left, tracks.mainRight] });
          }
        }
      } else {
        for (const child of [...grid.children].filter(visible)) checkChild(child, tracks);
      }
    }

    const valueOffsets = [];
    for (const prefix of panel.querySelectorAll('.ui-field-prefix, .canvas-inspector-color-field .canvas-inspector-swatch')) {
      if (!visible(prefix)) continue;
      const pBox = bounds(prefix);
      const isSwatch = prefix.classList.contains('canvas-inspector-swatch');
      const expectedSize = isSwatch ? 24 : 20;
      if (Math.abs(pBox.width - expectedSize) > 1 || Math.abs(pBox.height - expectedSize) > 1) {
        issue('panelGrid', prefix, { kind: 'prefixSlotSize', width: pBox.width, height: pBox.height, expected: expectedSize });
      }
      const fieldBoxNode = prefix.closest('.ui-field, button[role="combobox"], .ui-input');
      if (!fieldBoxNode) continue;
      const valueNode = fieldBoxNode.matches('button[role="combobox"]')
        ? fieldBoxNode.querySelector('.astryx-selector-value')
        : fieldBoxNode.querySelector('input, .astryx-selector-value');
      if (valueNode && visible(valueNode)) {
        const offset = bounds(valueNode).left - bounds(fieldBoxNode).left;
        valueOffsets.push({ node: valueNode, offset: Number(offset.toFixed(2)) });
      }
    }
    if (valueOffsets.length > 1) {
      const offsets = valueOffsets.map(item => item.offset);
      if (Math.max(...offsets) - Math.min(...offsets) > 1) {
        issue('panelGrid', panel, { kind: 'valueLeftSpread', sample: valueOffsets.slice(0, 8) });
      }
    }

    const typoSection = panel.querySelector('.canvas-inspector-section[aria-label="排版"]');
    const typoFields = typoSection?.querySelector('.ui-inspector-fields');
    if (typoFields && visible(typoFields)) {
      const children = [...typoFields.children].filter(visible);
      const hasVerticalAlign = typoFields.querySelector('[aria-label*="垂直对齐"]');
      const r1 = children[0], r2 = children[1], r3 = children[2];
      const ok = !hasVerticalAlign && children.length === 3 &&
        r1?.matches('.canvas-inspector-columns') &&
        hasLabeled(r1, 'button[role="combobox"]', '字重') &&
        hasLabeled(r1, 'input', '字号') &&
        r1.querySelector('button[aria-label="选择字号预设"]') &&
        r2?.matches('.canvas-inspector-columns') &&
        hasLabeled(r2, 'button[role="combobox"]', '行高') &&
        hasLabeled(r2, 'input', '字距') &&
        r3?.matches('.canvas-inspector-field.ui-panel-grid-span-2') &&
        r3.querySelectorAll('.ui-segmented[aria-label="对齐"] [role="radio"]').length === 4;
      if (!ok) {
        issue('panelGrid', typoFields, { kind: 'typographyStructure', rows: children.length, hasVerticalAlign: Boolean(hasVerticalAlign) });
      }
    }
  }

  checkFillHierarchy();
  checkPanelGrid();

  const spacing = Object.fromEntries(spacingByRegion);
  const grid = [...spacingByRegion.values()].reduce((result, value) => ({ total: result.total + value.total,
    outsideGrid: result.outsideGrid + value.outsideGrid }), { total: 0, outsideGrid: 0 });
  const cursorColors = state === 'S8' ? [...document.querySelectorAll('.agent-pointer')].map(node => css(node).fill) : [];
  const cursorDeltaE = cursorColors.flatMap((color, i) => cursorColors.slice(i + 1).map(other => {
    const first = lab(parseColor(color)), second = lab(parseColor(other));
    return Math.hypot(...first.map((value, index) => value - second[index]));
  }));
  return { checked, iconCount: icons.length, minimumContrast, glassTextContrast, cursorColors, cursorDeltaE, used: Object.fromEntries(Object.entries(used).map(([key, values]) => [key, [...values].sort()])),
    violations, details, regions, spacing, grid, panelGeometry, headerGeometry, toolContrast, sceneNavHierarchy, flow, reviewGeometry, boardTitleSamples,
    failed: Object.keys(violations).filter(key => key === 'spacing' ? grid.outsideGrid > grid.total * 0.05 : violations[key] > 0) };
}

async function checkStickyCoverage(browser, state, variant) {
  return browser.evaluate(async (state, variant) => {
    const entries = [];
    const add = (node, scroll, scope) => { if (node && scroll) entries.push({ node, scroll, scope }); };
    if (state === 'S16' && variant === 'scrolled') {
      const review = document.querySelector('.change-sheet-popover');
      add(review.querySelector('.ui-segmented'), review.querySelector('.review-scroll'), 'review');
    }
    if (state === 'S4a' || state === 'S5a' || state === 'S17' && variant === 'scenes') {
      for (const node of document.querySelectorAll('.canvas-inspector-section-title, .ui-section-header, .style-handoff .astryx-collapsible-trigger')) {
        const scroll = node.closest('.ui-panel-body');
        if (scroll && scroll.scrollHeight > scroll.clientHeight && getComputedStyle(node).position === 'sticky') add(node, scroll, 'group');
      }
    }
    const failures = [];
    const info = [];
    const saved = new Map(entries.map(({ scroll }) => [scroll, scroll.scrollTop]));
    for (const scroll of saved.keys()) scroll.scrollTop = 120;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const alpha = value => value === 'transparent' || value === 'rgba(0, 0, 0, 0)' ? 0 :
      Number(value.match(/^rgba\([^)]*,\s*([\d.]+)\)$/)?.[1] ?? (value.includes('/') ? value.split('/').at(-1).replace(')', '') : 1));
    for (const { node, scroll, scope } of entries) {
      const box = node.getBoundingClientRect();
      const viewport = scroll.getBoundingClientRect();
      const outside = box.bottom <= viewport.top + 0.5 && !scroll.contains(node);
      const stuck = Math.abs(box.top - viewport.top) <= 1;
      if (scope === 'group' && !stuck) continue;
      const style = getComputedStyle(node);
      const pseudo = getComputedStyle(node, '::before');
      const opacity = Math.max(alpha(style.backgroundColor), pseudo.content === 'none' ? 0 : alpha(pseudo.backgroundColor));
      let points = 0, overlap = 0;
      for (let y = Math.max(0, box.top + 0.5); y < Math.min(innerHeight, box.bottom); y += 2) {
        for (let x = Math.max(0, box.left + 0.5); x < Math.min(innerWidth, box.right); x += 2) {
          const stack = document.elementsFromPoint(x, y);
          const head = stack.findIndex(element => node.contains(element));
          if (head < 0) continue;
          points++;
          if (stack.slice(head + 1).some(element => scroll.contains(element) && !node.contains(element) &&
              !element.contains(node) && [...element.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim()))) overlap++;
        }
      }
      const measurement = { scope, points, overlap, outside, opacity, scrollTop: scroll.scrollTop, mask: getComputedStyle(scroll).maskImage };
      info.push(measurement);
      if ((scope === 'review' && (!outside || overlap > 0 || scroll.scrollTop !== 120 ||
          !measurement.mask.includes('12px') || points === 0)) ||
          (scope === 'group' && points > 0 && opacity < 1)) failures.push(measurement);
    }
    for (const [scroll, top] of saved) scroll.scrollTop = top;
    return { failures, info };
  }, state, variant);
}

const stateCounterexamples = {
  '--self-test-input-border': { state: 'S4a', check: 'minimalBorder', mutation: 'input-border' },
  '--self-test-float-border': { state: 'S4a', check: 'floatEdge', mutation: 'float-border' },
  '--self-test-solid-guide': { state: 'S15', variant: 'dragging', check: 'dashedGuide', mutation: 'guide-dash' },
  '--self-test-round-button': { state: 'S16', variant: 'selected', check: 'buttonShape', mutation: 'button' },
  '--self-test-keycaps': { state: 'S17', variant: 'zoom-menu', check: 'shortcutNotation', mutation: 'shortcut' },
  '--self-test-sticky': { state: 'S16', variant: 'scrolled', check: 'stickyCoverage', mutation: 'sticky' },
  '--self-test-board-title-width': { state: 'S18', variant: '25', check: 'boardTitleFit', mutation: 'title' },
  '--self-test-panel-grid-shift': { state: 'S4a', check: 'panelGrid', mutation: 'grid-shift' },
  '--self-test-panel-grid-px': { state: 'S4a', check: 'panelGrid', mutation: 'grid-px' },
  '--self-test-dynamic-fill': { state: 'S4a', check: 'dynamicFill', mutation: 'dynamic-fill' },
};
const args = process.argv.slice(2);
const counterexample = args.find(arg => Object.hasOwn(stateCounterexamples, arg) || ["--self-test-marker", "--self-test-palette", "--self-test-glass", "--self-test-panel", "--self-test-clipping", "--self-test-selection-label"].includes(arg));
if (counterexample === "--self-test-palette") {
  const violation = { token: "--colors-p9-counterexample", value: "#FF00FF" };
  const actual = unexpectedTokens(cssTokens + "\n:root { " + violation.token + ": " + violation.value + "; }");
  assert.deepEqual(actual, [violation]);
  tokenViolations.push(...actual);
}
const strict = args.includes('--strict');
const reboundOnly = args.includes('--rebound-only');
const loadingOnly = args.includes('--loading-only');
const domGeometryOnly = args.includes('--dom-geometry');
const selfTestDomGeometry = args.includes('--self-test-dom-geometry');
const domGeometryConfig = {
  tolerance: DOM_GEOMETRY_TOLERANCE,
  selectors: DOM_GEOMETRY_SELECTORS,
  checkOverflow: true,
};
let theme = 'light';
const subset = [];
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '--theme') {
    theme = args[++index];
    assert.ok(['light', 'dark'].includes(theme), '--theme 须指定 light 或 dark');
  } else if (arg !== counterexample && arg !== '--strict' && arg !== '--rebound-only' && arg !== '--loading-only' && arg !== '--dom-geometry' && arg !== '--self-test-dom-geometry') {
    assert.ok(states.includes(arg), '参数为 --strict、--theme light|dark、--dom-geometry、--self-test-dom-geometry 或截图状态');
    subset.push(arg);
  }
}
assert.ok(!strict || subset.length === 0, '严格模式须运行所有状态');
const stateCounterexample = stateCounterexamples[counterexample];
const directory = await mkdtemp(path.join(tmpdir(), 'miyoo-design-census-'));
const report = [];
const iconSource = await iconSourceViolations();
assert.equal(Object.keys(sceneNavIcons).length, 16);
const checkedMorphs = new Set();
const reviewSamples = new Map();
let counterexampleDetected = false;
async function inspectState(browser, { state, width, height, drawer, variant, layout, boardDraggable, boardContent, reboundId, rebound, edgeStrip, reviewRow }) {
  if (edgeStrip) {
    report.push({ theme, state, width, height, variant, edgeStrip, failed: [], violations: { edgeStripContent: 0 } });
    console.log(theme, JSON.stringify(edgeStrip));
    return;
  }
  if (state === 'S13') {
    assert.ok(await browser.evaluate(async () => {
      const panel = document.querySelector('.ui-shortcut-guide .ui-panel');
      const header = panel.querySelector('.ui-panel-header');
      const body = panel.querySelector('.ui-panel-body');
      const top = header.getBoundingClientRect().top;
      const noDivider = getComputedStyle(header).boxShadow === 'none';
      body.scrollTop = body.scrollHeight;
      await new Promise(requestAnimationFrame);
      const scrolled = body.scrollTop > 0 && panel.hasAttribute('data-panel-scrolled') &&
        header.getBoundingClientRect().top === top && getComputedStyle(header).boxShadow !== 'none';
      body.scrollTop = 0;
      await new Promise(requestAnimationFrame);
      return noDivider && scrolled && !panel.hasAttribute('data-panel-scrolled');
    }), '快捷键体块独立滚动且头部只在滚动时出现细线');
  }
  const markerProbe = counterexample === "--self-test-marker" && state === "S2";
  const paletteProbe = counterexample === "--self-test-palette" && state === "S2";
  if (markerProbe || paletteProbe) {
    await browser.evaluate(markerProbe => {
      const style = document.createElement("style");
      style.id = "p9-census-counterexample";
      style.textContent = markerProbe
        ? ".scene-nav-item[data-selected] { margin-inline: 0 !important; padding-inline: 0 !important; }"
        : ":root { --colors-p9-counterexample: #FF00FF; } .scene-nav-overview-item { background: var(--colors-p9-counterexample) !important; }";
      document.head.append(style);
    }, markerProbe);
  }
  const shellProbe = state === 'S4a' && ['--self-test-glass', '--self-test-panel'].includes(counterexample);
  if (shellProbe) await browser.evaluate(probe => {
    const style = document.createElement('style');
    style.id = 'p13-census-counterexample';
    style.textContent = probe === '--self-test-glass'
      ? '.workspace-inspector .ui-panel { backdrop-filter: none !important; }'
      : '.workspace-inspector .ui-panel-header { block-size: 56px !important; }';
    document.head.append(style);
  }, counterexample);
  const stateProbe = stateCounterexample?.state === state && stateCounterexample.variant === variant;
  if (stateProbe) await browser.evaluate(mutation => {
    const patch = {
      'input-border': '.canvas-inspector-field input { border: 1px solid red !important; }',
      'float-border': '.ui-panel { border: 1px solid red !important; }',
      'guide-dash': '[data-board-alignment] { stroke-dasharray: none !important; }',
      'grid-shift': '[aria-label="排版"] .canvas-inspector-columns .canvas-inspector-field:first-child { margin-inline-start: 4px !important; }',
    }[mutation];
    if (patch) document.head.append(Object.assign(document.createElement('style'), { id: 'p20-census-counterexample', textContent: patch }));
    if (mutation === 'grid-px') {
      const target = [...document.querySelectorAll('[aria-label="外观"] input')].find(node =>
        [...(node.labels ?? [])].some(lbl => lbl.textContent.trim() === '不透明度') || node.getAttribute('aria-label') === '不透明度')?.closest('.ui-field, .astryx-number-input');
      if (target) {
        const badge = Object.assign(document.createElement('span'), { className: 'ui-field-unit', textContent: 'px' });
        target.append(badge);
        window.restoreP19Sticky = () => { badge.remove(); delete window.restoreP19Sticky; };
      }
    }
    if (mutation === 'dynamic-fill') {
      const fillFields = document.querySelector('.canvas-style-inspector .canvas-inspector-section[aria-label="填充"] .ui-inspector-fields');
      if (fillFields) {
        const fake = Object.assign(document.createElement('input'), { type: 'text', value: '#000000' });
        fake.style.font = 'var(--typography-mono-sm)';
        fake.setAttribute('data-style-property', 'fill');
        fillFields.append(fake);
        window.restoreP19Sticky = () => { fake.remove(); delete window.restoreP19Sticky; };
      }
    }
    if (mutation === 'button') document.querySelector('.canvas-inline-card button[aria-label="收起讨论"]').style.borderRadius = '8px';
    if (mutation === 'shortcut') document.querySelector('[popover]:popover-open [role="menu"] .ui-shortcut-keys').replaceWith(document.createTextNode('⌘++'));
    if (mutation === 'sticky') {
      const track = document.querySelector('.change-sheet-popover .ui-segmented');
      const scroll = document.querySelector('.review-scroll');
      const review = track.parentElement;
      const inlineStyle = track.getAttribute("style");
      window.restoreP19Sticky = () => {
        review.prepend(track);
        if (inlineStyle === null) track.removeAttribute("style");
        else track.setAttribute("style", inlineStyle);
        scroll.scrollTop = 120;
        delete window.restoreP19Sticky;
      };
      scroll.prepend(track);
      Object.assign(track.style, { position: 'sticky', top: '0', zIndex: '2', background: 'rgb(244 244 245 / 40%)' });
      scroll.scrollTop = 120;
    }
    if (mutation === 'title') document.querySelector('[data-board="board-1"] .board-heading').style.inlineSize = '32px';
  }, stateCounterexample.mutation);
  const data = layout ? [fixture[0], layout] : fixture;
  await browser.evaluate(async () => {
    const roots = [...document.querySelectorAll('.review-row-actions, .review-row-meta, [role="tooltip"]')];
    await new Promise(requestAnimationFrame);
    const transitions = roots.flatMap(node => node.getAnimations()).filter(animation => animation.playState === 'running');
    await Promise.allSettled(transitions.map(animation => animation.finished));
  });
  const result = await browser.evaluate(measure, state, palette, exemptions, checks, morphKinds, sceneNavIcons, data, glassSurfaces, variant, reboundId, buttonCategories, reviewRow, borderWhitelist, { ...motionTokens, ...edgeTokens[theme] });
  const domGeometry = await browser.evaluate(evaluateDomGeometry, domGeometryConfig);
  result.domGeometry = domGeometry;
  if (domGeometry.violations.length) {
    result.violations.domGeometry += domGeometry.violations.length;
    result.details.domGeometry = [...(result.details.domGeometry ?? []), ...domGeometry.violations];
    if (!result.failed.includes('domGeometry')) result.failed.push('domGeometry');
  }
  if (result.failed.length) console.log('异常详情', state, variant, JSON.stringify(result.details));
  const sticky = await checkStickyCoverage(browser, state, variant);
  if (sticky.info.length) result.stickyCoverageSamples = sticky.info;
  if (sticky.failures.length) {
    result.violations.stickyCoverage += sticky.failures.length;
    result.details.stickyCoverage = sticky.failures;
    result.failed.push('stickyCoverage');
  }
  if (result.reviewGeometry) {
    const key = [theme, width, height, drawer].join('/');
    const sample = result.reviewGeometry;
    if (!reviewSamples.has(key)) reviewSamples.set(key, { first: sample, lineHeights: new Map() });
    const { first, lineHeights } = reviewSamples.get(key);
    if (['width', 'avatarX', 'textX', 'avatarY', 'textY'].some(property => Math.abs(first[property] - sample[property]) > 1) ||
        lineHeights.has(sample.lines) && Math.abs(lineHeights.get(sample.lines) - sample.height) > 1) {
      result.violations.reviewRowStates++;
      (result.details.reviewRowStates ??= []).push({ first, sample });
      if (!result.failed.includes('reviewRowStates')) result.failed.push('reviewRowStates');
    }
    lineHeights.set(sample.lines, sample.height);
  }
  if (stateProbe) {
    console.log('反例', stateCounterexample.check, JSON.stringify(result.details[stateCounterexample.check]));
    assert.ok(result.violations[stateCounterexample.check] > 0, '反例必须触发 ' + stateCounterexample.check);
    await browser.evaluate(() => {
      window.restoreP19Sticky?.();
      document.getElementById('p20-census-counterexample')?.remove();
    });
    counterexampleDetected = true;
  }
  if (width <= 1440 && ['S2', 'S4a', 'S11', 'S14'].includes(state)) {
    const clippingProbe = counterexample === '--self-test-clipping' && state === 'S2' && !drawer;
    if (clippingProbe) await browser.evaluate(() => {
      const style = Object.assign(document.createElement('style'), { id: 'clipping-counterexample',
        textContent: '.canvas-controls { overflow: auto !important; }' });
      document.head.append(style);
    });
    try {
      result.originalEdges = await sampleOriginalGlassEdges(browser, glassSurfaces);
      const violations = result.originalEdges.filter(({ name, surface, edges, faces }) => {
        return Math.max(...Object.values(faces)) < 1.50 && Math.max(...Object.values(edges)) < 1.10;
      });
      const clipped = result.originalEdges.filter(({ name, surface, edges }) => name === 'canvas' &&
        surface === 'canvas-controls capsule' && [edges.left, edges.right].filter(Number.isFinite)
          .some(ratio => ratio < 1.10));
      violations.push(...clipped.map(reading => ({ ...reading, reason: '工具胶囊侧边外圈被裁' })));
      if (violations.length) {
        result.violations.floatEdge += violations.length;
        result.details.floatEdge = [...(result.details.floatEdge ?? []), ...violations];
        if (!result.failed.includes('floatEdge')) result.failed.push('floatEdge');
      }
      if (clippingProbe) {
        assert.ok(clipped.length > 0);
        console.log('反例 原位外圈被裁', JSON.stringify(clipped));
      }
    } finally {
      if (clippingProbe) await browser.evaluate(() => document.getElementById('clipping-counterexample').remove());
    }
  }
  if (state === 'S5a' && !variant && !drawer) {
    const footer = await browser.evaluate(async () => {
      const node = document.querySelector('.change-sheet-footer');
      const body = node.closest('.ui-panel-body').querySelector('.change-sheet-scroll');
      body.scrollTop = 32;
      await new Promise(requestAnimationFrame);
      const y = node.getBoundingClientRect().bottom - 1;
      const x = node.getBoundingClientRect().left + node.offsetWidth / 2;
      const covers = node.contains(document.elementFromPoint(x, y));
      const bottom = node.getBoundingClientRect().top - body.getBoundingClientRect().bottom;
      const background = getComputedStyle(node).backgroundColor;
      body.scrollTop = 0;
      return { covers, bottom, background };
    });
    if (!footer.covers || footer.bottom < -1 || !footer.background.startsWith('rgb(')) {
      result.violations.handoffFooter = 1;
      result.details.handoffFooter = footer;
      result.failed.push('handoffFooter');
    }
  }
  if (['S4a', 'S4c'].includes(state) && !variant && !drawer && width === 1440 && !counterexample) {
    const panelProbe = await browser.evaluate(async state => {
      const issues = [];
      const raf = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const linear = v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      const lum = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
      const blend = (f, b) => b.map((c, i) => f[i] * f[3] + c * (1 - f[3]));
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const parse = val => {
        ctx.globalCompositeOperation = 'copy';
        ctx.fillStyle = val;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data].map(c => c / 255);
      };
      const bgOf = (node, includeSelf = true) => {
        const layers = [];
        for (let cur = includeSelf ? node : node.parentElement; cur; cur = cur.parentElement) {
          const bg = parse(getComputedStyle(cur).backgroundColor);
          if (bg[3] === 0) continue;
          layers.push(bg);
          if (bg[3] >= 1) break;
        }
        return layers.reduceRight((back, front) => blend(front, back), parse(getComputedStyle(document.documentElement).getPropertyValue('--colors-canvas').trim()));
      };
      const host = document.querySelector('#canvas-inspector');
      const prevWidth = host?.style.inlineSize ?? '';
      if (host) {
        host.style.inlineSize = '240px';
        await raf();
        const grids = [...host.querySelectorAll('.ui-inspector-fields.ui-panel-grid')].filter(g => g.getClientRects().length);
        for (const grid of grids) {
          const box = grid.getBoundingClientRect();
          const colW = (box.width - 24 - 16) / 2;
          if (colW < 70) issues.push({ kind: 'narrowColTooSmall', width: box.width, colW });
        }
        const opacity = [...host.querySelectorAll('input')].find(node =>
          node.getAttribute('aria-label') === '不透明度' || [...(node.labels ?? [])].some(lbl => lbl.textContent.trim() === '不透明度'));
        if (opacity) {
          const unit = opacity.closest('.ui-field, .astryx-number-input')
            ?.querySelector('.ui-field-unit, .astryx-number-input > span:not(.ui-field-prefix, .astryx-icon)');
          const ob = opacity.getBoundingClientRect();
          const ub = unit?.getBoundingClientRect();
          if (!ub || ob.width < 24 || ub.left < ob.right - 0.5) {
            issues.push({ kind: 'narrowOpacityClip', inputWidth: ob.width, inputRight: ob.right, unitLeft: ub?.left });
          }
        }
        host.style.inlineSize = prevWidth;
        await raf();
      }
      return issues;
    }, state);
    if (panelProbe.length) {
      result.violations.panelGrid += panelProbe.length;
      result.details.panelGrid = [...(result.details.panelGrid ?? []), ...panelProbe];
      if (!result.failed.includes('panelGrid')) result.failed.push('panelGrid');
    }
  }
  if (shellProbe) {
    const check = counterexample === '--self-test-glass' ? 'glassMaterial' : 'panelStructure';
    assert.ok(result.failed.includes(check));
    console.log('反例', check, JSON.stringify(result.details[check]));
    await browser.evaluate(() => document.getElementById('p13-census-counterexample').remove());
  }
  if (markerProbe || paletteProbe) {
    await browser.evaluate(() => document.getElementById("p9-census-counterexample").remove());
  }
  if (markerProbe) {
    assert.ok(result.failed.includes("sceneNavHierarchy") && result.sceneNavHierarchy.marker.clearance < 4);
    console.log("反例竖条", JSON.stringify(result.sceneNavHierarchy.marker));
  }
  if (paletteProbe) {
    const detail = result.details.color?.find(item => item.value === "backgroundColor=rgb(255, 0, 255)");
    assert.ok(detail, "渲染色须命中固定色表违例");
    console.log("反例渲染色", JSON.stringify(detail));
  }
  if (strict && state === "S1" && height === 1400) {
    for (const { id, label } of fixture[0].links.filter(link => link.label)) {
      if (await hoverDesignLink(browser, id)) continue;
      result.violations.linkLabelVisible++;
      (result.details.linkLabelVisible ??= []).push({ id, label, reason: "概览悬停后未显示" });
    }
    if (result.violations.linkLabelVisible) result.failed.push("linkLabelVisible");
    await browser.mouse("mouseMoved", width / 2, height - 60, "none");
  }
  if (strict && state === "S2" && width === 3200 && result.flow.sampledPaths !== fixture[0].links.length) {
    throw new Error("工作档全视野机位没有渲染全部连线");
  }
  if (iconSource.length) {
    result.violations.iconSource = iconSource.length;
    result.details.iconSource = iconSource;
    result.failed.push('iconSource');
  }
  if (boardContent) {
    result.boardContent = boardContent;
    result.violations.boardContent = boardContent.blank.length;
    if (boardContent.blank.length) result.failed.push('boardContent');
  }
  if (state === 'S2') result.iconNetwork = iconNetwork(browser);
  if (strict && (!variant || state === 'S11') && (width === 1440 || (drawer && state === 'S2'))) {
    const kinds = await verifyIconState(browser, { state, drawer });
    for (const kind of kinds) checkedMorphs.add(kind);
  }
  const expectedTitle = ({
    'custom-size': '自定义画板尺寸', 'clear-confirm': '清空未发送样式？',
    attachment: '对照截图.png', 'new-annotation': '新建标注',
  })[variant] ?? { S2: '场景', S4c: '购物车', S21: '购物车', S5a: '修改单', S6: '修改单', S13: '快捷键一览', S14: '标注详情' }[state];
  if (state === 'S14' && variant !== 'attachment') {
    assert.ok(await browser.evaluate(adding => {
      const surface = document.querySelector(adding ? '.canvas-inline-composer' : '.canvas-inline-card');
      const box = surface?.getBoundingClientRect();
      const input = surface?.querySelector('textarea');
      const avatar = surface?.querySelector('.review-avatar');
      return box?.width === 320 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight &&
        avatar?.offsetWidth === avatar?.offsetHeight && input?.checkVisibility() &&
        (adding ? document.activeElement === input && !surface.querySelector('header') :
          surface.querySelector('header button[aria-label="收起讨论"]') && surface.querySelector('.canvas-annotation-message')?.textContent.length > 0);
    }, variant === 'new-annotation'), '就地输入和讨论卡片须完整可见，头像等径并有实际内容');
  } else if (expectedTitle) assert.ok(result.headerGeometry.some(header => header.title === expectedTitle),
    `${state}${variant ? ' ' + variant : ''} ${width}×${height} 缺少「${expectedTitle}」头部测量`);
  report.push({ theme, state, width, height, drawer, variant, boardDraggable, rebound, ...result });
  if (rebound) console.log('回弹', rebound, JSON.stringify({ clearance: result.flow.clearance, fallback: result.flow.degraded }));
  console.log(`${theme} ${state}${variant ? ' ' + variant : ''} ${width}×${height}${drawer ? ' 抽屉' : ''} ${result.checked} 个元素`, JSON.stringify(result.violations));
}
async function inspectLinkZoom(browser, { state, width, height, zoom }) {
  const measurements = await browser.evaluate(() => {
    const paths = document.querySelectorAll("path.flow-link[data-link-from], [data-link-from] > path.flow-link:first-child");
    return [...paths].map(path => {
      const id = path.closest(".react-flow__edge").dataset.id;
      const ends = document.querySelector(`[data-link-adornment="${CSS.escape(id)}"]`);
      const scale = node => { const { a, b } = node.getScreenCTM(); return Math.hypot(a, b); };
      const stroke = node => parseFloat(getComputedStyle(node).strokeWidth) * scale(node);
      const dot = ends?.querySelector("circle");
      const arrow = ends?.querySelector("path.flow-link");
      const hit = ends?.querySelector(".flow-link-hit");
      const track = path.closest("[data-link-from]").querySelector(".flow-link-hover-track");
      // 购物车正向连线为水平直线，对浏览器 SVG 描边按屏幕像素二分采样。
      let sampledStroke;
      if (id === "link-1") {
        const mid = path.getPointAtLength(path.getTotalLength() / 2);
        let inside = 0, outside = 24;
        for (let step = 0; step < 16; step++) {
          const offset = (inside + outside) / 2;
          if (path.isPointInStroke(new DOMPoint(mid.x, mid.y + offset / scale(path)))) inside = offset;
          else outside = offset;
        }
        sampledStroke = inside + outside;
      }
      return { id, zoom: scale(path), stroke: stroke(path), sampledStroke, dots: ends?.querySelectorAll("circle").length ?? 0,
        arrows: ends?.querySelectorAll("path.flow-link").length ?? 0,
        radius: dot?.getBoundingClientRect().width / 2,
        dotStroke: dot && stroke(dot), arrowStroke: arrow && stroke(arrow),
        arrowHeight: arrow?.getBoundingClientRect().height, arrowWidth: arrow?.getBoundingClientRect().width,
        hit: hit && stroke(hit), hover: track && stroke(track) };
    });
  });
  assert.ok(measurements.some(({ id }) => id === "link-1"), "各档须渲染同一条购物车连线");
  const shown = zoom >= 0.12;
  const close = (value, expected, tolerance) => Math.abs(value - expected) <= tolerance;
  const details = {
    linkStrokeConstant: measurements.filter(m => !close(m.zoom, zoom, 0.0001) ||
      !close(m.stroke, 1.5, 0.25) || (m.sampledStroke !== undefined && !close(m.sampledStroke, 1.5, 0.25)) ||
      (shown && (!close(m.radius, 4, 0.5) ||
        !close(m.dotStroke, 1.5, 0.25) || !close(m.arrowStroke, 1.5, 0.25) ||
        !close(m.arrowHeight, 7, 0.25) || !close(m.arrowWidth, 6.3, 0.25) || !close(m.hit, 12, 0.25))) ||
      (m.hover !== null && !close(m.hover, 12, 0.25))),
    linkEndpointRoles: measurements.filter(m => m.dots !== Number(shown) || m.arrows !== Number(shown)),
  };
  const violations = Object.fromEntries(Object.entries(details).map(([check, items]) => [check, items.length]));
  const failed = Object.keys(violations).filter(check => violations[check]);
  report.push({ theme, state, width, height, zoom, measurements, violations, failed, details });
  console.log(`${theme} 连线缩放 ${Math.round(zoom * 100)}%`,
    JSON.stringify({ ...measurements.find(({ id }) => id === "link-1"), violations }));
}

async function inspectSelectionLabelZoom(browser, { state, width, height, theme, zoom, board }) {
  const disableInverseScale = counterexample === '--self-test-selection-label';
  const frameScale = await browser.evaluate(boardSelector => {
    const iframe = document.querySelector(`${boardSelector} iframe:not([hidden])`);
    if (!iframe) return null;
    const rect = iframe.getBoundingClientRect();
    return { sx: rect.width / iframe.clientWidth, sy: rect.height / iframe.clientHeight };
  }, board);
  assert.ok(frameScale, '选中画板须渲染活跃 iframe');
  const expression = '(' + ((disableInverseScale, sx, sy) => {
    const shadow = document.querySelector('[data-miyoo-overlay]')?.shadowRoot;
    const label = shadow?.querySelector('.measure-label.size');
    if (!label) return null;
    if (disableInverseScale) {
      shadow.append(Object.assign(document.createElement('style'), {
        id: 'selection-label-counterexample',
        textContent: '.measure-label.size { transform: none !important; }',
      }));
    }
    const labelRect = label.getBoundingClientRect();
    const cs = getComputedStyle(label);
    const matrix = cs.transform === 'none' ? new DOMMatrix() : new DOMMatrix(cs.transform);
    return {
      zoom: sy,
      sx,
      sy,
      text: label.textContent,
      screenFontSize: Number.parseFloat(cs.fontSize) * matrix.d * sy,
      screenHeight: labelRect.height * sy,
    };
  }).toString() + `)(${JSON.stringify(disableInverseScale)}, ${frameScale.sx}, ${frameScale.sy})`;
  const { frameTree } = await browser.call('Page.getFrameTree');
  const child = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === '/inspect')?.frame;
  let reply;
  if (child) {
    const { executionContextId } = await browser.call('Page.createIsolatedWorld', { frameId: child.id, worldName: 'miyoo-design-label' });
    reply = await browser.call('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression });
  } else {
    const { targetInfos } = await browser.call('Target.getTargets');
    const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === '/inspect');
    assert.ok(target, '载入检查器示例页');
    const { sessionId } = await browser.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try {
      reply = await browser.call('Runtime.evaluate', { returnByValue: true, expression }, sessionId);
    } finally {
      await browser.call('Target.detachFromTarget', { sessionId });
    }
  }
  assert.equal(reply.exceptionDetails, undefined);
  const measurement = reply.result.value;
  assert.ok(measurement, '选中元素后须渲染 .measure-label.size');
  const close = (value, expected, tolerance) => Math.abs(value - expected) <= tolerance;
  const bad = !close(measurement.zoom, zoom, 0.0001) ||
    !close(measurement.screenFontSize, 11, 0.5) ||
    !close(measurement.screenHeight, 18, 0.5) ||
    !/^\d+(\.\d+)? Fill × \d+(\.\d+)? Hug$/.test(measurement.text ?? '');
  const violations = { selectionLabelConstant: bad ? 1 : 0 };
  const failed = bad ? ['selectionLabelConstant'] : [];
  report.push({ theme, state, width, height, zoom, measurement, violations, failed,
    details: { selectionLabelConstant: bad ? [measurement] : [] } });
  console.log(`${theme} 选中标签缩放 ${Math.round(zoom * 100)}%`, JSON.stringify({ ...measurement, violations }));
}

async function runDomGeometryCheck() {
  const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-dom-geo-check-'));
  const project = path.join(temporary, 'project');
  const profileDir = path.join(temporary, 'profile');
  const browserProfile = path.join(temporary, 'chrome');
  let app;
  try {
    await Promise.all([
      cp(new URL('../test/fixtures/dense-v0/canvas/', import.meta.url), path.join(project, 'canvas'), { recursive: true }),
      mkdir(profileDir, { recursive: true }),
    ]);
    await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0',
      id: projectIdFor(await realpath(project)),
      services: [],
    }));
    app = await start({ port: 0, project, profile: profileDir });
    const url = `${app.origin}/${app.slug}`;
    const viewports = [
      [1440, 900, false, 'desktop'],
      ...NARROW_VIEWPORTS.map(([w, h]) => [w, h, false, 'narrow']),
    ];
    await withBrowser(browserProfile, async browser => {
      await browser.call('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-reduced-motion', value: 'reduce' },
          { name: 'prefers-color-scheme', value: theme },
        ],
      });
      for (const [width, height, mobile, variant] of viewports) {
        await browser.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
        await browser.call('Page.navigate', { url });
        await browser.wait('[data-testid="workspace-root"]');
        await browser.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const result = await browser.evaluate(evaluateDomGeometry, domGeometryConfig);
        report.push({
          theme,
          state: 'dom-geometry',
          width,
          height,
          variant,
          checked: result.checked,
          viewport: result.viewport,
          violations: { domGeometry: result.violations.length },
          failed: result.violations.length ? ['domGeometry'] : [],
          details: { domGeometry: result.violations },
        });
        console.log(`${theme} dom-geometry ${width}x${height}${variant === 'narrow' ? ' 窄屏' : ''}`, JSON.stringify({ checked: result.checked, viewport: result.viewport, violations: result.violations.length }));
        if (result.violations.length) console.log('DOM 几何违例', JSON.stringify(result.violations));
      }
    });
  } finally {
    await app?.close();
    await removeTempDir(temporary);
  }
}

async function runDomGeometrySelfTest() {
  const profile = await mkdtemp(path.join(tmpdir(), 'miyoo-dom-geo-selftest-'));
  try {
    await withBrowser(profile, async browser => {
      await browser.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
      await browser.call('Page.navigate', { url: 'about:blank' });
      await browser.evaluate(() => {
        const meta = document.createElement('meta');
        meta.name = 'viewport';
        meta.content = 'width=device-width, initial-scale=1';
        document.head.append(meta);
        document.body.style.margin = '0';
        const root = document.createElement('div');
        root.id = 'dom-geometry-selftest';
        root.innerHTML = [
          '<button type="button" class="agent-avatar-button" style="position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;">',
          '  <span style="display:block;width:24px;height:24px;transform:translateX(4px);background:#009BFF;"></span>',
          '</button>',
          '<div data-selected="true" style="position:relative;width:120px;height:32px;overflow:visible;">',
          '  <span style="display:block;width:140px;height:24px;background:#388360;"></span>',
          '</div>',
          '<div style="width:480px;height:20px;background:#F24822;"></div>',
        ].join('');
        document.body.append(root);
      });
      await browser.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const bad = await browser.evaluate(evaluateDomGeometry, domGeometryConfig);
      assert.equal(bad.viewport?.width, 390, `自测视口宽度应为 390，实际为 ${bad.viewport?.width}`);
      const kinds = new Set(bad.violations.map(item => item.kind));
      const requiredKinds = ['avatarChildOverflow', 'avatarCenterOffset', 'selectedChildOverflow', 'horizontalOverflow'];
      const missing = requiredKinds.filter(kind => !kinds.has(kind));
      if (missing.length) {
        throw new Error(`DOM 几何反例自测漏拦：${missing.join(', ')}；实际捕获：${JSON.stringify(bad.violations)}`);
      }
      await browser.evaluate(() => document.getElementById('dom-geometry-selftest')?.remove());
      await browser.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const clean = await browser.evaluate(evaluateDomGeometry, domGeometryConfig);
      assert.equal(clean.violations.length, 0, `清理反例 DOM 后应为 0 违例，实际：${JSON.stringify(clean.violations)}`);
      report.push({
        theme,
        state: 'self-test-dom-geometry',
        width: 390,
        height: 844,
        violations: { domGeometry: 0 },
        capturedKinds: [...kinds].sort(),
        failed: [],
      });
      console.log('DOM 几何反例自测通过', JSON.stringify({ capturedKinds: [...kinds].sort(), cleanedViolations: clean.violations.length }));
    });
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

if (selfTestDomGeometry) {
  await runDomGeometrySelfTest();
}
if (domGeometryOnly) {
  await runDomGeometryCheck();
}
if (!reboundOnly && !loadingOnly && !domGeometryOnly && !selfTestDomGeometry && counterexample !== '--self-test-selection-label') await runDesignStates(directory, inspectState, stateCounterexample ? [stateCounterexample.state] : subset.length ? subset : states, {
  drawers: !stateCounterexample, theme, verifyLinks: strict, panelVariants: true, dragChecks: strict, verifyBoards: true,
  ...(stateCounterexample && { sizes: [[1440, 900]] }),
});
if (strict || reboundOnly) {
  await runDesignStates(directory, inspectState, ['S15'], { theme, sizes: [[1440, 900]], cameraZoom: 0.4, reboundChecks: true });
}
if (strict || loadingOnly) {
  await runDesignStates(directory, () => {}, ['S1'], {
    theme, sizes: [[1440, 900]], cameraZoom: 0.8,
    async loadingFixture(browser, { state, width, height, board }) {
      await browser.wait(board + ' iframe:not([hidden])');
      const failed = await browser.evaluate(() => Boolean(window.miyooLoadingFailed));
      report.push({ theme, state, width, height, variant: 'slow-loading',
        violations: { slowLoading: Number(failed) }, failed: failed ? ['slowLoading'] : [] });
      console.log(theme, '慢页面失败提示次数', Number(failed));
    },
  });
}
if (strict) {
  await runDesignStates(directory, inspectState, ['S1'], { theme, sizes: [[1440, 900]], verifyBoards: true, edgeStripFixture: true });
  await runLinkZoomStates(directory, inspectLinkZoom, { theme });
  await runSelectionLabelZoomStates(directory, inspectSelectionLabelZoom, { theme });
  await runDesignStates(directory, inspectState, ['S15'], { theme, sizes: [[1440, 900]], cameraZoom: 0.24 });
  await runDesignStates(directory, inspectState, ["S1"], { theme, sizes: [[1440, 1400]], verifyLinks: true, verifyBoards: true });
  await runDesignStates(directory, inspectState, ["S2"], { theme, sizes: [[3200, 2880]], verifyLinks: true, verifyBoards: true });
}
if (counterexample === '--self-test-selection-label') {
  await runSelectionLabelZoomStates(directory, inspectSelectionLabelZoom, { theme });
}
if (strict || process.env.MIYOO_FILL_CONTROL_OVERRIDE) {
  const gallery = await startGalleryServer({ fillControlOverride: process.env.MIYOO_FILL_CONTROL_OVERRIDE });
  const profile = await mkdtemp(path.join(tmpdir(), 'miyoo-gallery-census-'));
  try {
    await withBrowser(profile, async browser => {
      await browser.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await browser.call('Page.navigate', { url: `${gallery.url}?theme=${theme}` });
      await browser.wait('.gallery-panel .gallery-cell');
      const result = await browser.evaluate(measure, 'gallery', palette, exemptions, checks, morphKinds, sceneNavIcons, fixture, glassSurfaces, undefined, undefined, buttonCategories, undefined, borderWhitelist, { ...motionTokens, ...edgeTokens[theme] });
      report.push({ theme, state: 'gallery', width: 1440, height: 900, violations: { fillHierarchy: result.violations.fillHierarchy }, failed: result.violations.fillHierarchy ? ['fillHierarchy'] : [], details: { fillHierarchy: result.details.fillHierarchy } });
      console.log(`${theme} gallery ${result.checked} 个元素`, JSON.stringify({ fillHierarchy: result.violations.fillHierarchy }));
    });
  } finally {
    await rm(profile, { recursive: true, force: true });
    await gallery.close();
  }
}
if (stateCounterexample) assert.ok(counterexampleDetected, '采到了反例状态');
if (strict) assert.deepEqual([...checkedMorphs].sort(), [...morphKinds].sort());
const filename = path.join(directory, 'design-census.json');
await writeFile(filename, JSON.stringify({ theme, palette: { light: lightTokens, dark: darkTokens, agents: agentPalette }, tokenViolations,
  thresholds: { size: [11, 12, 13, 15], weight: [400, 500, 600], spacing: 0.05,
    contrast: { default: 4.5, reverseGlassForSecondaryAndTertiary: 3 }, colorDeltaE: 2, hierarchy: 3, sceneDirectoryHierarchy: 4, emptyHeight: 136 }, report }, null, 2) + '\n');
if (!domGeometryOnly && !selfTestDomGeometry && tokenViolations.length) console.log("色表违例", JSON.stringify(tokenViolations));
console.log('普查报告 ' + filename);
if (domGeometryOnly || selfTestDomGeometry) {
  if (report.some(result => result.failed.length)) process.exitCode = 1;
} else if (tokenViolations.length || (strict || counterexample || reboundOnly || loadingOnly || process.env.MIYOO_FILL_CONTROL_OVERRIDE) && report.some(result => result.failed.length)) process.exitCode = 1;

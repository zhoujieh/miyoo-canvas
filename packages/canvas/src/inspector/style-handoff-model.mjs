// @ts-check
import { isValidSurfaceStyleValue } from './surface-unit-model.mjs';

export const styleGroups = [
  ['位置', { left: 'X', top: 'Y' }],
  ['布局', { width: 'W', height: 'H', margin: '外边距', gap: '间距', padding: '内边距' }],
  ['外观', { opacity: '不透明度', borderRadius: '圆角' }],
  ['排版', { fontWeight: '字重', fontSize: '字号', lineHeight: '行高', letterSpacing: '字距', textAlign: '对齐' }],
  ['填充', { color: '文字颜色', backgroundColor: '背景色', fill: '图形填色' }],
  ['描边', { borderColor: '边框颜色', stroke: '图形描色', borderWidth: '边框宽度' }],
];
const labels = Object.assign({ border: '边框', display: '显示方式' }, ...styleGroups.map((/** @type {any} */ [, props]) => props));
export const stylePropertyLabel = (/** @type {any} */ prop) => labels[prop] ?? prop;

export const colorProperties = new Set(['color', 'backgroundColor', 'borderColor', 'fill', 'stroke']);

export function isStyleValue(/** @type {any} */ prop, /** @type {any} */ value) {
  return isValidSurfaceStyleValue(prop, value);
}

// 外层仍按画板判断是否有未提交修改。内层保留完整路径、查询串及片段。
export function stylePageKey(/** @type {any} */ { sceneId, route }) {
  return JSON.stringify([sceneId, route]);
}

export function pageDraft(/** @type {any} */ drafts, /** @type {any} */ sceneId, /** @type {any} */ route) {
  const routes = drafts.get(sceneId);
  if (!routes) return undefined;
  if (route === undefined && routes.size === 1) return routes.values().next().value;
  return routes.get(route);
}

export function elementDraft(/** @type {any} */ drafts, /** @type {any} */ sceneId, /** @type {any} */ selector, /** @type {any} */ route) {
  return pageDraft(drafts, sceneId, route)?.elements.find((/** @type {any} */ element) => element.selector === selector);
}

export function replaceDraft(/** @type {any} */ drafts, /** @type {any} */ page, /** @type {any} */ element, /** @type {any} */ changes, /** @type {any} */ note) {
  const routes = new Map(drafts.get(page.sceneId));
  const previous = elementDraft(drafts, page.sceneId, element.selector, page.route);
  const match = (/** @type {any} */ change) => change.before !== change.after || change.token;
  const unique = new Map(changes.filter(match).map((/** @type {any} */ change) => [change.prop, change]));
  const elements = [...(routes.get(page.route)?.elements ?? [])];
  const index = previous ? elements.indexOf(previous) : elements.length;
  const replacement = {
    id: element.selector, selector: element.selector, tag: element.tag, text: element.text,
    note: note ?? previous?.note ?? '',
    changes: [...unique.values()].map(change => ({ ...change, label: labels[change.prop] ?? change.prop })),
  };
  elements.splice(index, Number(Boolean(previous)), ...(unique.size ? [replacement] : []));
  const result = new Map(drafts);
  if (elements.length) routes.set(page.route, { ...page, elements });
  else routes.delete(page.route);
  if (routes.size) result.set(page.sceneId, routes);
  else result.delete(page.sceneId);
  return result;
}

export function draftPatch(/** @type {any} */ element) {
  return Object.fromEntries((element?.changes ?? []).map((/** @type {any} */ { prop, value }) => [prop, value]));
}

export function sameStylePatch(/** @type {any} */ a, /** @type {any} */ b) {
  const left = draftPatch(a);
  const right = draftPatch(b);
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length && entries.every((/** @type {any} */ [property, value]) => right[property] === value);
}

export function historyPatch(/** @type {any} */ current, /** @type {any} */ target) {
  const patch = { ...draftPatch(target) };
  for (const { prop } of current?.changes ?? []) {
    if (!Object.hasOwn(patch, prop)) patch[prop] = null;
  }
  return patch;
}

export function recordHistory(/** @type {any} */ history, /** @type {any} */ action) {
  const previous = history.undo.at(-1);
  if (!action.group || action.group !== previous?.group || stylePageKey(action.page) !== stylePageKey(previous.page) ||
      action.target.selector !== previous.target.selector) {
    return { undo: [...history.undo, action], redo: [] };
  }
  const undo = history.undo.slice(0, -1);
  if (!sameStylePatch(previous.before, action.after)) {
    undo.push({ ...action, before: previous.before });
  }
  return { undo, redo: [] };
}

export function moveHistory(/** @type {any} */ history, /** @type {any} */ redo, /** @type {any} */ timestamp) {
  const from = redo ? 'redo' : 'undo';
  const to = redo ? 'undo' : 'redo';
  const action = history[from].at(-1);
  if (!action) return undefined;
  const moved = { ...action };
  if (moved.group) moved.group = undefined;
  if (timestamp !== undefined) {
    if (redo) moved.order = timestamp;
    else moved.undone = timestamp;
  }
  return { action, history: { [from]: history[from].slice(0, -1), [to]: [...history[to], moved] } };
}

export function buildHandoff(/** @type {any} */ drafts, generatedAt = new Date().toISOString()) {
  const pages = [...drafts.values()].flatMap(routes => [...routes.values()]).map((/** @type {any} */ { sceneId, sceneTitle, route, device, code, surfaceKind, unit, elements }) => ({
    sceneId, sceneTitle, route, device,
    ...(surfaceKind && { surfaceKind }),
    ...(unit && { unit }),
    ...(code && { code }),
    elements: elements.map((/** @type {any} */ { changes, ...element }) => ({
      ...element, changes: changes.map((/** @type {any} */ { prop, label, before, after, token }) => ({ prop, label, before, after, ...(token && { token }) })),
    })),
  }));
  return {
    schema: 'miyoo-style-handoff/1', generatedAt,
    summary: {
      pages: pages.length,
      elements: pages.reduce((sum, page) => sum + page.elements.length, 0),
      properties: pages.reduce((sum, page) => sum + page.elements.reduce((/** @type {any} */ count, /** @type {any} */ element) => count + element.changes.length, 0), 0),
    },
    pages,
  };
}

function md(/** @type {any} */ value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]{}()#+.!|<>~&]/g, '\\$&');
}

export function formatHandoffMarkdown(/** @type {any} */ { generatedAt, summary, pages }) {
  const lines = [
    '# 样式修改单', '', '生成时间：' + generatedAt,
    '共 ' + summary.pages + ' 个页面、' + summary.elements + ' 个元素、' + summary.properties + ' 项属性修改',
  ];
  for (const page of pages) {
    lines.push('', '## ' + md(page.sceneTitle), '', '- 路由：' + md(page.route),
      '- 尺寸：' + page.device.w + ' × ' + page.device.h);
    if (page.surfaceKind) lines.push('- 端类型：' + md(page.surfaceKind));
    if (page.unit) lines.push('- 单位：' + md(page.unit));
    for (const location of page.code ?? []) {
      lines.push('- 代码：' + md(location.path) + (location.line ? ':' + location.line : ''));
    }
    for (const element of page.elements) {
      lines.push('', '### ' + md(element.tag), '', '- 选择器：' + md(element.selector));
      if (element.text) lines.push('- 文本：' + md(element.text));
      if (element.note) lines.push('- 修改意图：' + md(element.note));
      lines.push('', '| 属性 | Before | After |', '| --- | --- | --- |');
      for (const { prop, label, before, after, token } of element.changes) {
        const binding = token ? ' · `' + token.reference + '`（' + md(token.value) + '）' : '';
        lines.push('| ' + md(label) + ' (' + md(prop) + ') | ' + md(before) + ' | ' + md(after) + binding + ' |');
      }
    }
  }
  return lines.join('\n') + '\n';
}

export function formatHandoffJson(/** @type {any} */ handoff) {
  return JSON.stringify(handoff, null, 2);
}

export const styleGroups = [
  ['排版', { fontSize: '字号', fontWeight: '字重', lineHeight: '行高', color: '文字色', textAlign: '对齐' }],
  ['间距与尺寸', { width: '宽度', height: '高度', padding: '内边距', margin: '外边距' }],
  ['外观', { backgroundColor: '背景色', borderRadius: '圆角', border: '边框', opacity: '不透明度' }],
  ['布局', { display: '显示方式', gap: '间距' }],
];
const labels = Object.assign({}, ...styleGroups.map(([, props]) => props));

export function elementDraft(drafts, sceneId, selector) {
  return drafts.get(sceneId)?.elements.find(element => element.selector === selector);
}

export function replaceDraft(drafts, page, element, changes, note) {
  const previous = elementDraft(drafts, page.sceneId, element.selector);
  const match = change => change.before !== change.after;
  const unique = new Map(changes.filter(match).map(change => [change.prop, change]));
  const elements = [...(drafts.get(page.sceneId)?.elements ?? [])];
  const index = previous ? elements.indexOf(previous) : elements.length;
  const replacement = {
    id: element.selector, selector: element.selector, tag: element.tag, text: element.text,
    note: note ?? previous?.note ?? '',
    changes: [...unique.values()].map(change => ({ ...change, label: labels[change.prop] ?? change.prop })),
  };
  elements.splice(index, Number(Boolean(previous)), ...(unique.size ? [replacement] : []));
  const result = new Map(drafts);
  if (elements.length) result.set(page.sceneId, { ...page, elements });
  else result.delete(page.sceneId);
  return result;
}

export function draftPatch(element) {
  return Object.fromEntries((element?.changes ?? []).map(({ prop, value }) => [prop, value]));
}

export function historyPatch(current, target) {
  const patch = { ...draftPatch(target) };
  for (const { prop } of current?.changes ?? []) {
    if (!Object.hasOwn(patch, prop)) patch[prop] = null;
  }
  return patch;
}

export function recordHistory(history, action) {
  return { undo: [...history.undo, action], redo: [] };
}

export function moveHistory(history, redo) {
  const from = redo ? 'redo' : 'undo';
  const to = redo ? 'undo' : 'redo';
  const action = history[from].at(-1);
  return action && {
    action, history: { [from]: history[from].slice(0, -1), [to]: [...history[to], action] },
  };
}

export function buildHandoff(drafts, generatedAt = new Date().toISOString()) {
  const pages = [...drafts.values()].map(({ sceneId, sceneTitle, route, device, code, elements }) => ({
    sceneId, sceneTitle, route, device, ...(code && { code }),
    elements: elements.map(({ changes, ...element }) => ({
      ...element, changes: changes.map(({ prop, label, before, after }) => ({ prop, label, before, after })),
    })),
  }));
  return {
    schema: 'miyoo-style-handoff/1', generatedAt,
    summary: {
      pages: pages.length,
      elements: pages.reduce((sum, page) => sum + page.elements.length, 0),
      properties: pages.reduce((sum, page) => sum + page.elements.reduce((count, element) => count + element.changes.length, 0), 0),
    },
    pages,
  };
}

function md(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]{}()#+.!|<>~&]/g, '\\$&');
}

export function formatHandoffMarkdown({ generatedAt, summary, pages }) {
  const lines = [
    '# 样式修改单', '', '生成时间：' + generatedAt,
    '共 ' + summary.pages + ' 个页面、' + summary.elements + ' 个元素、' + summary.properties + ' 项属性修改',
  ];
  for (const page of pages) {
    lines.push('', '## ' + md(page.sceneTitle), '', '- 路由：' + md(page.route),
      '- 尺寸：' + page.device.w + ' × ' + page.device.h);
    for (const location of page.code ?? []) {
      lines.push('- 代码：' + md(location.path) + (location.line ? ':' + location.line : ''));
    }
    for (const element of page.elements) {
      lines.push('', '### ' + md(element.tag), '', '- 选择器：' + md(element.selector));
      if (element.text) lines.push('- 文本：' + md(element.text));
      if (element.note) lines.push('- 修改意图：' + md(element.note));
      lines.push('', '| 属性 | Before | After |', '| --- | --- | --- |');
      for (const { prop, label, before, after } of element.changes) {
        lines.push('| ' + md(label) + ' (' + md(prop) + ') | ' + md(before) + ' | ' + md(after) + ' |');
      }
    }
  }
  return lines.join('\n') + '\n';
}

export function formatHandoffJson(handoff) {
  return JSON.stringify(handoff, null, 2);
}

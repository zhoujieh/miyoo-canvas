import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHandoff, elementDraft, formatHandoffJson, formatHandoffMarkdown,
  historyPatch, moveHistory, recordHistory, replaceDraft, styleGroups,
} from '../src/inspector/style-handoff-model.mjs';

const page = {
  sceneId: 'checkout', sceneTitle: '订单 [确认]', route: '/checkout?from=a&step=2',
  device: { w: 390, h: 844 }, code: [{ path: 'src/order.jsx', line: 42 }, { path: 'src/order.css' }],
};
const target = { selector: '[data-testid="buy|now"]', tag: 'button', text: '提交订单' };
const change = { prop: 'fontSize', before: '14px', after: '20px', value: '20px' };
const note = '强调 [主操作] | 右侧\n保留 `原布局`';

test('按页面合并元素与属性，保留备注，移除空元素和页面', () => {
  const first = replaceDraft(new Map(), page, target, [change], note);
  const second = replaceDraft(first, page, target, [
    change, { ...change, after: '22px', value: '22px' },
    { prop: 'opacity', before: '1', after: '1', value: '1.0' },
  ]);
  assert.deepEqual(elementDraft(second, page.sceneId, target.selector), {
    ...target, id: target.selector, note, changes: [{ ...change, after: '22px', value: '22px', label: '字号' }],
  });
  const third = replaceDraft(second, { ...page, sceneId: 'other' }, target, [change]);
  assert.equal(third.size, 2);
  const reset = replaceDraft(third, page, target, [{ ...change, after: '14px' }]);
  assert.deepEqual([...reset.keys()], ['other']);
  assert.equal(replaceDraft(reset, { ...page, sceneId: 'other' }, target, []).size, 0);
  assert.equal(elementDraft(first, page.sceneId, target.selector).changes[0].after, '20px');
});

test('撤销、重做与分岔历史产生准确的桥接补丁', () => {
  const edited = elementDraft(replaceDraft(new Map(), page, target, [change]), page.sceneId, target.selector);
  const action = { before: undefined, after: edited };
  const recorded = recordHistory({ undo: [], redo: [] }, action);
  const undone = moveHistory(recorded, false);
  assert.equal(undone.action, action);
  assert.deepEqual(historyPatch(action.after, action.before), { fontSize: null });
  assert.equal(moveHistory(undone.history, false), undefined);
  const redone = moveHistory(undone.history, true);
  assert.deepEqual(redone.history, recorded);
  assert.deepEqual(historyPatch(action.before, action.after), { fontSize: '20px' });
  assert.deepEqual(recordHistory(undone.history, { after: 'new' }).redo, []);
});

test('Markdown 转义特殊字符并带源码位置，JSON 使用两空格缩进与稳定结构', () => {
  const generatedAt = '2026-12-09T10:00:00.000Z';
  const handoff = buildHandoff(replaceDraft(new Map(), page, target, [change], note), generatedAt);
  const markdown = formatHandoffMarkdown(handoff);
  for (const expected of [
    '# 样式修改单', generatedAt, '## 订单 \\[确认\\]', '390 × 844',
    'src/order\\.jsx:42', 'src/order\\.css', 'buy\\|now', '强调 \\[主操作\\] \\| 右侧 保留 \\`原布局\\`',
    '| 字号 (fontSize) | 14px | 20px |',
  ]) assert.ok(markdown.includes(expected), expected);
  const json = formatHandoffJson(handoff);
  assert.match(json, /^\{\n  "schema": "miyoo-style-handoff\/1",/);
  const parsed = JSON.parse(json);
  assert.deepEqual(parsed, handoff);
  assert.deepEqual(parsed.summary, { pages: 1, elements: 1, properties: 1 });
  assert.deepEqual(parsed.pages[0].code, page.code);
  assert.equal(parsed.pages[0].elements[0].note, note);
  assert.equal(Object.hasOwn(parsed.pages[0].elements[0].changes[0], 'value'), false);
});

test('六组模型覆盖 20 项属性并保留兼容草稿', () => {
  const keys = styleGroups.flatMap(([, props]) => Object.keys(props));
  assert.deepEqual(styleGroups.map(([name]) => name), ['位置', '布局', '外观', '排版', '填充', '描边']);
  assert.deepEqual(keys, [
    'left', 'top', 'width', 'height', 'margin', 'gap', 'padding', 'opacity', 'borderRadius',
    'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'textAlign',
    'color', 'backgroundColor', 'fill', 'borderColor', 'stroke', 'borderWidth',
  ]);
  const values = [...keys, 'border', 'display'].map(prop => ({ ...change, prop }));
  const handoff = buildHandoff(replaceDraft(new Map(), page, target, values));
  assert.equal(handoff.summary.properties, 22);
});

test('连续交互只记一次撤销，重做回到最后值', () => {
  const after = size => ({ changes: [{ ...change, after: size, value: size }] });
  let history = { undo: [], redo: [] };
  let before;
  for (const size of ['18px', '20px', '24px']) {
    const next = after(size);
    history = recordHistory(history, { page, target, group: 'drag', before, after: next });
    before = next;
  }
  assert.equal(history.undo.length, 1);
  const undone = moveHistory(history, false);
  assert.deepEqual(historyPatch(undone.action.after, undone.action.before), { fontSize: null });
  assert.equal(undone.history.undo.length, 0);
  const redone = moveHistory(undone.history, true);
  assert.deepEqual(historyPatch(redone.action.before, redone.action.after), { fontSize: '24px' });
  history = recordHistory(history, { page, target, group: 'drag', before, after: undefined });
  assert.equal(history.undo.length, 0);
});

test('同值 Token 绑定仍保留引用和解析值并写入 Markdown 与 JSON', () => {
  const token = { reference: 'var(--brand-primary)', value: '#123456' };
  const binding = { prop: 'color', before: 'rgb(18, 52, 86)', after: 'rgb(18, 52, 86)', value: token.reference, token };
  const drafts = replaceDraft(new Map(), page, target, [binding]);
  const record = elementDraft(drafts, page.sceneId, target.selector);
  assert.deepEqual(historyPatch(undefined, record), { color: token.reference });
  const handoff = buildHandoff(drafts);
  assert.deepEqual(JSON.parse(formatHandoffJson(handoff)).pages[0].elements[0].changes[0].token, token);
  assert.ok(formatHandoffMarkdown(handoff).includes('var(--brand-primary)'));
  assert.ok(formatHandoffMarkdown(handoff).includes('123456'));
});

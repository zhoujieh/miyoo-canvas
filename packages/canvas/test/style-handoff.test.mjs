import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHandoff, elementDraft, formatHandoffJson, formatHandoffMarkdown,
  historyPatch, moveHistory, recordHistory, replaceDraft,
} from '../src/style-handoff-model.mjs';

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

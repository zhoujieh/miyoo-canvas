import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHandoff, elementDraft, formatHandoffJson, formatHandoffMarkdown,
  historyPatch, moveHistory, recordHistory, replaceDraft, styleGroups,
} from '../../src/inspector/style-handoff-model.mjs';

const page = {
  sceneId: 'checkout', sceneTitle: '订单 [确认]', route: '/checkout?from=a&step=2',
  device: { w: 390, h: 844 }, code: [{ path: 'src/order.jsx', line: 42 }, { path: 'src/order.css' }],
};
const target = { selector: '[data-testid="buy|now"]', tag: 'button', text: '提交订单' };
const change = { prop: 'fontSize', before: '14px', after: '20px', value: '20px' };
const note = '强调 [主操作] | 右侧\n保留 `原布局`';

test('[业务] 按页面合并元素与属性，保留备注，移除空元素和页面', () => {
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

test('[撤销] 撤销、重做与分岔历史产生准确的桥接补丁', () => {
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

test('[业务] Markdown 转义特殊字符并带源码位置，JSON 使用两空格缩进与稳定结构', () => {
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

test('[业务] 六组模型覆盖 20 项属性并保留兼容草稿', () => {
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

test('[撤销] 连续交互只记一次撤销，重做回到最后值', () => {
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

test('[业务] 同值 Token 绑定仍保留引用和解析值并写入 Markdown 与 JSON', () => {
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

test('[业务] 同板两路由复用选择器和属性，正反序编辑、合并和删除互不影响', () => {
  const detail = { ...page, route: page.route + '#detail' };
  const edits = [[page, '24px'], [detail, '22px']];
  for (const order of [edits, [...edits].reverse()]) {
    let drafts = new Map();
    let history = { undo: [], redo: [] };
    for (const [item, value] of order) {
      drafts = replaceDraft(drafts, item, target, [{ ...change, value, before: '16px', after: value }], item.route);
      const after = elementDraft(drafts, item.sceneId, target.selector, item.route);
      history = recordHistory(history, { page: item, target, group: 'drag', after });
    }
    assert.equal(drafts.size, 1, '同板多路由只占一个有草稿的画板席位');
    assert.equal(history.undo.length, 2);
    assert.equal(elementDraft(drafts, page.sceneId, target.selector), undefined, '路由不明时不猜测归属');
    const exported = JSON.parse(formatHandoffJson(buildHandoff(drafts)));
    assert.deepEqual(exported.summary, { pages: 2, elements: 2, properties: 2 });
    const mapping = exported.pages.map(p => {
      const [el] = p.elements;
      const [item] = el.changes;
      assert.equal(el.note, p.route);
      return [p.route, p.sceneId, el.selector, item.prop, item.before, item.after];
    });
    assert.deepEqual(mapping, order.map(([p, value]) =>
      [p.route, p.sceneId, target.selector, 'fontSize', '16px', value]));
    for (const redo of [false, false, true, true]) {
      const moved = moveHistory(history, redo);
      const action = moved.action;
      history = moved.history;
      drafts = replaceDraft(drafts, action.page, action.target, (redo ? action.after : action.before)?.changes ?? []);
      const result = buildHandoff(drafts);
      assert.equal(result.pages.length, history.undo.length);
      for (const entry of result.pages) {
        assert.equal(entry.elements[0].changes[0].after, entry.route === detail.route ? '22px' : '24px');
      }
    }
    drafts = replaceDraft(drafts, detail, { ...target, selector: '#sub' }, [change]);
    assert.equal(buildHandoff(drafts).pages.find(item => item.route === detail.route).elements.length, 2);
    drafts = replaceDraft(drafts, page, target, []);
    assert.equal(buildHandoff(drafts).pages[0].route, detail.route);
  }
});

test('[撤销] moveHistory 撤销/重做记录时间戳，便于与画板移动和属性历史按顺序仲裁', () => {
  const initial = { undo: [{ page, target, before: undefined, after: undefined, order: 100 }], redo: [] };
  const undone = moveHistory(initial, false, 200);
  assert.equal(undone.history.undo.length, 0);
  assert.equal(undone.history.redo[0].undone, 200);
  assert.equal(undone.history.redo[0].order, 100);

  const redone = moveHistory(undone.history, true, 300);
  assert.equal(redone.history.redo.length, 0);
  assert.equal(redone.history.undo[0].order, 300);
});

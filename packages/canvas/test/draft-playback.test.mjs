import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeDraftPage, historyFrame, nextPlayback, pruneDeliveredDrafts, resetBoardStyles } from '../src/inspector/draft-playback.mjs';
import { buildHandoff, historyPatch, replaceDraft, stylePageKey } from '../src/inspector/style-handoff-model.mjs';

test('同文档切换路由和被回收后重建允许回放，显式刷新和其它层不自动回放', () => {
  const id = 'board-1';
  const owners = new Map();
  let drafts = new Map();
  for (const route of ['/entry', '/entry#detail']) {
    const page = { sceneId: id, route };
    owners.set(stylePageKey(page), 'layer1');
    drafts = replaceDraft(drafts, page, { selector: '#title' }, [{ prop: 'fontSize', before: '16px', after: '22px' }]);
  }
  const frame = { ready: true, pageOwner: 'layer1', documentKey: {}, state: { route: '/entry' } };
  let last;
  const show = () => {
    const result = nextPlayback(last, id, frame, drafts, owners);
    if (result) last = result.current;
    return result?.replay;
  };
  assert.equal(show(), false);
  frame.state.route += '#detail';
  assert.equal(show(), true);
  assert.equal(show(), undefined);
  assert.equal(activeDraftPage(drafts, id, frame).route, '/entry#detail');
  assert.equal(activeDraftPage(drafts, 'other', frame), undefined);
  frame.state.route = '/entry';
  assert.equal(show(), true);
  frame.documentKey = {};
  assert.equal(show(), false);
  frame.recoveredDocument = frame.documentKey = {};
  assert.equal(show(), true);
  frame.pageOwner = 'layer2';
  frame.recoveredDocument = frame.documentKey = {};
  assert.equal(show(), false);
});

function twoLayers() {
  const calls = [];
  const frame = (pageOwner, route, size) => ({
    pageOwner, ready: true, documentKey: {}, state: { route }, size,
    async request(cmd, payload) {
      calls.push([pageOwner, cmd]);
      this.size = cmd === 'resetAllStyles' ? null : payload.patch.fontSize;
    },
  });
  const lower = frame('entry', '/entry', '22px');
  const upper = frame('detail', '/entry#detail', '24px');
  const bridges = {
    get: id => id === 'board' ? upper : undefined,
    getStack: id => id === 'board' ? { layers: [{ id: 'entry' }, { id: 'detail' }] } : undefined,
    getLayer: (id, layer) => id === 'board' && (layer === 'entry' ? lower : upper),
  };
  return { bridges, lower, upper, calls };
}

test('清空覆盖同板仍挂载的上下层，同一顶层只重置一次', async () => {
  const { bridges, lower, upper, calls } = twoLayers();
  assert.equal(await resetBoardStyles(bridges, 'board'), 'board');
  assert.deepEqual(calls, [['detail', 'resetAllStyles'], ['entry', 'resetAllStyles']]);
  assert.deepEqual([lower.size, upper.size], [null, null]);
  await resetBoardStyles(bridges, 'other');
  assert.equal(calls.length, 2);
});

test('下层清理失败时不能报告整板成功，未挂载的层无需发指令', async () => {
  const { bridges, lower, upper } = twoLayers();
  lower.request = async () => { throw new Error('下层未确认'); };
  await assert.rejects(resetBoardStyles(bridges, 'board'), /下层未确认/);
  assert.equal(upper.size, null);
  lower.ready = false;
  assert.equal(await resetBoardStyles(bridges, 'board'), 'board');
});

test('下层撤销到空与重做保持同选择器顶层不变，路由、栈层或文档变化后拒绝旧写入', async () => {
  const { bridges, lower, upper } = twoLayers();
  const page = { sceneId: 'board', route: '/entry' };
  const key = lower.documentKey;
  const current = { selector: '#title', changes: [{ prop: 'fontSize', value: '22px' }] };
  const target = () => historyFrame(bridges, page, 'entry', key);
  assert.equal(target(), lower);
  await target().request('applyStyles', { selector: current.selector, patch: historyPatch(current, undefined) });
  assert.deepEqual([lower.size, upper.size], [null, '24px']);
  await target().request('applyStyles', { selector: current.selector, patch: historyPatch(undefined, current) });
  assert.deepEqual([lower.size, upper.size], ['22px', '24px']);
  upper.state.route = page.route;
  assert.equal(target(), lower);
  lower.state.route = '/other';
  assert.equal(target(), undefined);
  lower.state.route = page.route;
  lower.documentKey = {};
  assert.equal(target(), undefined);
});

test('刷新验收只保留未发送草稿：同选择器同属性按路由区分，其他页面不受影响', () => {
  const id = 'board-1';
  const change = after => [{ prop: 'fontSize', label: '字号', before: '16px', after }];
  let drafts = new Map();
  for (const [route, after] of [['/entry', '20px'], ['/detail?id=1', '22px']]) {
    drafts = replaceDraft(drafts, { sceneId: id, route }, { selector: '#title' }, change(after));
  }
  // 只有详情页的草稿尚未发送，入口页的已交付。
  const result = pruneDeliveredDrafts(drafts, id, [{ sceneId: id, route: '/detail?id=1', selector: '#title', prop: 'fontSize' }]);
  assert.deepEqual([...result.drafts.get(id).keys()], ['/detail?id=1']);
  assert.deepEqual(result.retained.map(page => page.route), ['/detail?id=1']);
  assert.deepEqual(result.dropped.map(page => page.route), ['/entry']);
  assert.equal(result.kept('/entry', '#title', 'fontSize'), false);
  assert.equal(result.kept('/detail?id=1', '#title', 'fontSize'), true);
  // 原草稿表不被修改，其他画板不受影响。
  assert.equal(drafts.get(id).size, 2);
  const other = pruneDeliveredDrafts(drafts, 'other', []);
  assert.equal(other.drafts.get(id).size, 2);
  // 全部已交付时整块画板的草稿清空。
  assert.equal(pruneDeliveredDrafts(drafts, id, []).drafts.has(id), false);
});

test('未发送草稿保留后逐页回放，导出各挂在各自页面', () => {
  const id = 'board-1';
  const change = after => [{ prop: 'fontSize', label: '字号', before: '16px', after }];
  let drafts = new Map();
  for (const [route, after] of [['/entry', '20px'], ['/detail?id=1', '22px']]) {
    drafts = replaceDraft(drafts, { sceneId: id, sceneTitle: '购物车', route, device: null }, { selector: '#title' }, change(after));
  }
  const kept = pruneDeliveredDrafts(drafts, id, [
    { sceneId: id, route: '/entry', selector: '#title', prop: 'fontSize' },
    { sceneId: id, route: '/detail?id=1', selector: '#title', prop: 'fontSize' },
  ]).drafts;
  const handoff = buildHandoff(kept, '2026-12-12T00:00:00.000Z');
  assert.deepEqual(handoff.pages.map(page => [page.route, page.elements[0].changes[0].after]),
    [['/entry', '20px'], ['/detail?id=1', '22px']]);
  const frame = { ready: true, pageOwner: 'layer1', documentKey: {}, state: { route: '/detail?id=1' } };
  assert.equal(activeDraftPage(kept, id, frame).elements[0].changes[0].after, '22px');
});

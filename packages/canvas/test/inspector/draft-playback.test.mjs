import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeDraftPage, diffDrafts, historyFrame, hydrateDraftsFromSheet, isOverlayableStyleItem, nextPlayback, pruneDeliveredDrafts, resetBoardStyles, styleItemDraftKey } from '../../src/inspector/draft-playback.mjs';
import { buildHandoff, draftPatch, elementDraft, historyPatch, moveHistory, recordHistory, replaceDraft, stylePageKey } from '../../src/inspector/style-handoff-model.mjs';

test('[业务] 同文档切换路由和被回收后重建允许回放，显式刷新和其它层不自动回放', () => {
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

test('[业务] 清空覆盖同板仍挂载的上下层，同一顶层只重置一次', async () => {
  const { bridges, lower, upper, calls } = twoLayers();
  assert.equal(await resetBoardStyles(bridges, 'board'), 'board');
  assert.deepEqual(calls, [['detail', 'resetAllStyles'], ['entry', 'resetAllStyles']]);
  assert.deepEqual([lower.size, upper.size], [null, null]);
  await resetBoardStyles(bridges, 'other');
  assert.equal(calls.length, 2);
});

test('[业务] 下层清理失败时不能报告整板成功，未挂载的层无需发指令', async () => {
  const { bridges, lower, upper } = twoLayers();
  lower.request = async () => { throw new Error('下层未确认'); };
  await assert.rejects(resetBoardStyles(bridges, 'board'), /下层未确认/);
  assert.equal(upper.size, null);
  lower.ready = false;
  assert.equal(await resetBoardStyles(bridges, 'board'), 'board');
});

test('[撤销] 下层撤销到空与重做保持同选择器顶层不变，路由、栈层或文档变化后拒绝旧写入', async () => {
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

test('[业务] 刷新验收只保留未发送草稿：同选择器同属性按路由区分，其他页面不受影响', () => {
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

test('[业务] 未发送草稿保留后逐页回放，导出各挂在各自页面', () => {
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

test('水合仅保留未验证或待返修的样式项，支持多路由与 Token 绑定并跳过验收抑制项', () => {
  const boards = new Map([
    ['shop', { id: 'shop', title: '商城', w: 390, h: 700, code: [{ path: 'src/shop.jsx', line: 12 }], source: { service: 'web' } }],
  ]);
  const items = [
    {
      id: 'style:shop::#title::fontSize', kind: 'style', sceneId: 'shop', route: '/entry', selector: '#title',
      tag: 'h1', elementText: '入口标题', prop: 'fontSize', label: '字号', before: '24px', after: '32px',
      token: null, note: '入口加粗', status: 'pending', revision: 1, deliveredRevision: 0, updatedAt: '2026-12-13T01:00:00Z',
    },
    {
      id: 'style:shop::#title::color', kind: 'style', sceneId: 'shop', route: '/entry', selector: '#title',
      tag: 'h1', elementText: '入口标题', prop: 'color', label: '文字颜色', before: 'rgb(0, 0, 0)', after: 'rgb(176, 36, 67)',
      token: 'var(--brand-primary)', note: '入口加粗\n换品牌色', status: 'notified', revision: 1, deliveredRevision: 1, updatedAt: '2026-12-13T02:00:00Z',
    },
    {
      id: 'style:shop::#title::fontSize@/detail', kind: 'style', sceneId: 'shop', route: '/detail', selector: '#title',
      tag: 'h1', elementText: '详情标题', prop: 'fontSize', label: '字号', before: '18px', after: '26px',
      token: null, note: '', status: 'acked', revision: 1, deliveredRevision: 1,
    },
    {
      id: 'style:shop::#buy::borderRadius', kind: 'style', sceneId: 'shop', route: '/entry', selector: '#buy',
      prop: 'borderRadius', before: '4px', after: '12px', status: 'done', revision: 1, deliveredRevision: 1, hasUnverifiedFollowUp: false,
    },
    {
      id: 'style:shop::#sub::fontSize', kind: 'style', sceneId: 'shop', route: '/entry', selector: '#sub',
      prop: 'fontSize', before: '14px', after: '16px', status: 'done', revision: 2, deliveredRevision: 1, hasUnverifiedFollowUp: true,
    },
    {
      id: 'style:shop::#done::opacity', kind: 'style', sceneId: 'shop', route: '/entry', selector: '#done',
      prop: 'opacity', before: '1', after: '0.5', status: 'verified', revision: 1, deliveredRevision: 1,
    },
    { id: 'comment:c1', kind: 'comment', sceneId: 'shop', text: '备注不影响样式草稿' },
  ];

  assert.equal(isOverlayableStyleItem(items[0]), true);
  assert.equal(isOverlayableStyleItem(items[1]), true);
  assert.equal(isOverlayableStyleItem(items[2]), true);
  assert.equal(isOverlayableStyleItem(items[3]), false);
  assert.equal(isOverlayableStyleItem(items[4]), true);
  assert.equal(isOverlayableStyleItem(items[5]), false);
  assert.equal(isOverlayableStyleItem(items[6]), false);

  const drafts = hydrateDraftsFromSheet(items, boards);
  assert.deepEqual([...drafts.get('shop').keys()], ['/entry', '/detail']);
  const entryPage = drafts.get('shop').get('/entry');
  assert.deepEqual(entryPage.code, [{ path: 'src/shop.jsx', line: 12 }]);
  assert.equal(entryPage.elements[0].note, '入口加粗\n换品牌色');
  assert.deepEqual(draftPatch(entryPage.elements[0]), { fontSize: '32px', color: 'var(--brand-primary)' });
  assert.deepEqual(entryPage.elements[0].changes[1].token, { reference: 'var(--brand-primary)', value: 'rgb(176, 36, 67)' });
  assert.equal(entryPage.elements.some(el => el.selector === '#buy' || el.selector === '#done'), false);
  assert.deepEqual(draftPatch(entryPage.elements[1]), { fontSize: '16px' });

  // 验收刷新期间主动抑制的已交付项在同修订内不被 SSE 恢复；若后续被修改或重开则恢复叠加。
  const suppressed = new Map([[styleItemDraftKey(items[1]), { status: 'notified', revision: 1 }]]);
  const afterAccept = hydrateDraftsFromSheet(items, boards, suppressed);
  assert.deepEqual(draftPatch(afterAccept.get('shop').get('/entry').elements[0]), { fontSize: '32px' });
  const reworked = items.map((entry, idx) => (idx === 1 ? { ...entry, status: 'pending', revision: 2, hasUnverifiedFollowUp: true } : entry));
  const afterRework = hydrateDraftsFromSheet(reworked, boards, suppressed);
  assert.deepEqual(draftPatch(afterRework.get('shop').get('/entry').elements[0]), { fontSize: '32px', color: 'var(--brand-primary)' });
});

test('[业务] diffDrafts 精确区分单属性删除、整页移除、值变更与纯备注更新', () => {
  const prev = hydrateDraftsFromSheet([
    { id: '1', kind: 'style', sceneId: 'home', route: '/', selector: '#title', prop: 'fontSize', before: '20px', after: '28px', scopeMode: 'rule', ruleSelector: '.title', status: 'pending' },
    { id: '2', kind: 'style', sceneId: 'home', route: '/', selector: '#title', prop: 'color', before: 'rgb(0,0,0)', after: 'rgb(255,0,0)', status: 'pending' },
    { id: '3', kind: 'style', sceneId: 'shop', route: '/detail', selector: '#price', prop: 'fontSize', before: '14px', after: '18px', status: 'pending' },
  ]);
  const noteOnly = hydrateDraftsFromSheet([
    { id: '1', kind: 'style', sceneId: 'home', route: '/', selector: '#title', prop: 'fontSize', before: '20px', after: '28px', scopeMode: 'rule', ruleSelector: '.title', note: '加大标题', status: 'pending' },
    { id: '2', kind: 'style', sceneId: 'home', route: '/', selector: '#title', prop: 'color', before: 'rgb(0,0,0)', after: 'rgb(255,0,0)', note: '加大标题', status: 'pending' },
    { id: '3', kind: 'style', sceneId: 'shop', route: '/detail', selector: '#price', prop: 'fontSize', before: '14px', after: '18px', status: 'pending' },
  ]);
  const noteDiff = diffDrafts(prev, noteOnly);
  assert.equal(noteDiff.changed, true);
  assert.equal(noteDiff.removedByPage.length, 0);
  assert.equal(noteDiff.updatedPages.size, 0);

  const deletedPartial = hydrateDraftsFromSheet([
    { id: '2', kind: 'style', sceneId: 'home', route: '/', selector: '#title', prop: 'color', before: 'rgb(0,0,0)', after: 'rgb(255,0,0)', status: 'pending' },
  ]);
  const delDiff = diffDrafts(prev, deletedPartial);
  assert.equal(delDiff.changed, true);
  assert.equal(delDiff.removedByPage.length, 2);
  const homeRemoved = delDiff.removedByPage.find(entry => entry.page.sceneId === 'home');
  assert.equal(homeRemoved.pageRemoved, false);
  assert.deepEqual([...homeRemoved.removedSelectors.entries()], [['#title', ['fontSize']]]);
  assert.deepEqual(homeRemoved.removedGroups, [{ selector: '#title', ruleSelector: '.title', fallbackSignature: null, props: ['fontSize'] }]);
  const shopRemoved = delDiff.removedByPage.find(entry => entry.page.sceneId === 'shop');
  assert.equal(shopRemoved.pageRemoved, true);
});

test('[持久化] 水合草稿在首屏与跨路由（含新栈层）自动重放，绑定宿主后显式刷新仍不自动重放', () => {
  const id = 'shop';
  const owners = new Map();
  const applied = new Map();
  const drafts = hydrateDraftsFromSheet([
    { id: '1', kind: 'style', sceneId: id, route: '/entry', selector: '#title', prop: 'fontSize', before: '24px', after: '30px', status: 'pending' },
    { id: '2', kind: 'style', sceneId: id, route: '/detail', selector: '#title', prop: 'fontSize', before: '18px', after: '26px', status: 'notified' },
  ]);

  let last;
  const frame = { ready: true, pageOwner: 'layer1', documentKey: {}, state: { route: '/entry' } };
  const entryFirst = nextPlayback(last, id, frame, drafts, owners, applied);
  assert.equal(entryFirst.replay, true);
  last = entryFirst.current;
  owners.set(stylePageKey({ sceneId: id, route: '/entry' }), frame.pageOwner);
  applied.set(stylePageKey({ sceneId: id, route: '/entry' }), frame.documentKey);

  // 同一文档显式刷新（documentKey 变更、owner 已绑定）不自动重放，保留「页面已刷新」提示。
  frame.documentKey = {};
  const explicitReload = nextPlayback(last, id, frame, drafts, owners, applied);
  assert.equal(explicitReload.replay, false);
  last = explicitReload.current;

  // 跳转到详情页（即使压入新栈层 layer2），未认领的详情页草稿仍自动重放。
  const detailFrame = { ready: true, pageOwner: 'layer2', documentKey: {}, state: { route: '/detail' } };
  const detailFirst = nextPlayback(last, id, detailFrame, drafts, owners, applied);
  assert.equal(detailFirst.replay, true);
  owners.set(stylePageKey({ sceneId: id, route: '/detail' }), detailFrame.pageOwner);
  applied.set(stylePageKey({ sceneId: id, route: '/detail' }), detailFrame.documentKey);

  // 已被 layer2 认领的详情页草稿不得跨层误用到 layer1。
  frame.state.route = '/detail';
  frame.recoveredDocument = frame.documentKey = {};
  assert.equal(nextPlayback(detailFirst.current, id, frame, drafts, owners, applied).replay, false);
});

test('[持久化] 切换场景导致 LiveFrame 卸载重建后自动重放，同一帧显式刷新及异层宿主不自动重放', () => {
  const id = 'shop';
  const owners = new Map();
  const applied = new Map();
  const drafts = hydrateDraftsFromSheet([
    { id: '1', kind: 'style', sceneId: id, route: '/entry', selector: '#title', prop: 'fontSize', before: '24px', after: '30px', status: 'pending' },
  ]);
  const owner = JSON.stringify(['http://127.0.0.1:3000', 'http://127.0.0.1:3000/entry', undefined]);
  const pageKey = stylePageKey({ sceneId: id, route: '/entry' });

  const frame1 = { ready: true, pageOwner: owner, documentKey: {}, state: { route: '/entry' } };
  const first = nextPlayback(undefined, id, frame1, drafts, owners, applied);
  assert.equal(first.replay, true);
  owners.set(pageKey, owner);
  applied.set(pageKey, frame1.documentKey);

  // 切到其他场景后 LiveFrame 卸载（bridges.get 返回 undefined），随后切回并挂载全新 LiveFrame 实例。
  assert.equal(nextPlayback(first.current, id, undefined, drafts, owners, applied), undefined);
  const frame2 = { ready: true, pageOwner: owner, documentKey: {}, state: { route: '/entry' } };
  const afterSceneSwitch = nextPlayback(first.current, id, frame2, drafts, owners, applied);
  assert.equal(afterSceneSwitch.replay, true);
  applied.set(pageKey, frame2.documentKey);

  // 切回后的新 LiveFrame 若发生同一帧内显式刷新，仍保持 replay: false（提示页面已刷新）。
  frame2.documentKey = {};
  const explicitReload = nextPlayback(afterSceneSwitch.current, id, frame2, drafts, owners, applied);
  assert.equal(explicitReload.replay, false);

  // 若重建后宿主不匹配（例如错误栈层），不得跨层误重放。
  const otherLayer = { ready: true, pageOwner: JSON.stringify(['http://127.0.0.1:3000', 'http://127.0.0.1:3000/entry', 'layer-other']), documentKey: {}, state: { route: '/entry' } };
  assert.equal(nextPlayback(afterSceneSwitch.current, id, otherLayer, drafts, owners, applied).replay, false);
});

test('[隔离] hydrateDraftsFromSheet 为同服务下未打开画板生成共享样式延后回放项，跨服务不误生成', () => {
  const boards = [
    { id: 'home', title: '首页', w: 390, h: 844, source: { service: 'store-web', path: '/entry' } },
    { id: 'detail', title: '详情', w: 390, h: 844, source: { service: 'store-web', path: '/detail' } },
    { id: 'admin', title: '后台', w: 1280, h: 800, source: { service: 'admin-web', path: '/dashboard' } },
  ];
  const items = [
    {
      id: 'style:home::.card:nth-child(1)::borderRadius',
      kind: 'style',
      sceneId: 'home',
      route: '/entry',
      serviceId: 'store-web',
      selector: '.card:nth-child(1)',
      prop: 'borderRadius',
      before: '8px',
      after: '16px',
      scopeMode: 'rule',
      ruleSelector: '.card',
      affectedCount: 4,
      affectedScenes: ['home', 'detail'],
      status: 'pending',
    },
  ];
  const drafts = hydrateDraftsFromSheet(items, boards);
  assert.ok(drafts.get('home')?.get('/entry'));
  const detailPage = drafts.get('detail')?.get('/detail');
  assert.ok(detailPage);
  assert.equal(detailPage.elements[0].changes[0].ruleSelector, '.card');
  assert.equal(detailPage.elements[0].changes[0].value, '16px');
  assert.equal(drafts.has('admin'), false);
});

test('[撤销] 跨页草稿按路由独立撤销、重做与统一清空，不相互覆盖且清空同步重置挂载层', async () => {
  const { bridges, lower, upper } = twoLayers();
  const entryPage = { sceneId: 'board', route: '/entry' };
  const detailPage = { sceneId: 'board', route: '/entry#detail' };
  const target = { selector: '#title', tag: 'h1', text: '标题' };
  let drafts = replaceDraft(new Map(), entryPage, target, [{ prop: 'fontSize', before: '24px', after: '30px' }]);
  drafts = replaceDraft(drafts, detailPage, target, [{ prop: 'fontSize', before: '18px', after: '26px' }]);
  let history = recordHistory({ undo: [], redo: [] }, {
    page: detailPage, target, owner: 'detail', documentKey: upper.documentKey,
    before: undefined, after: elementDraft(drafts, 'board', '#title', '/entry#detail'),
  });

  // 撤销仅回滚详情页草稿，入口页草稿保留
  const undone = moveHistory(history, false);
  history = undone.history;
  drafts = replaceDraft(drafts, detailPage, target, []);
  await historyFrame(bridges, detailPage, undone.action.owner, undone.action.documentKey)
    ?.request('applyStyles', { selector: '#title', patch: historyPatch(undone.action.after, undone.action.before) });
  assert.deepEqual([lower.size, upper.size], ['22px', null]);
  assert.equal(buildHandoff(drafts).pages.map(p => p.route).join(','), '/entry');

  // 重做恢复详情页草稿
  const redone = moveHistory(history, true);
  drafts = replaceDraft(drafts, detailPage, target, redone.action.after.changes);
  await historyFrame(bridges, detailPage, redone.action.owner, redone.action.documentKey)
    ?.request('applyStyles', { selector: '#title', patch: historyPatch(redone.action.before, redone.action.after) });
  assert.equal(buildHandoff(drafts).pages.map(p => p.route).join(','), '/entry,/entry#detail');

  // 清空未发送样式还原同板两页预览并清空整板草稿
  await resetBoardStyles(bridges, 'board');
  assert.deepEqual([lower.size, upper.size], [null, null]);
  assert.equal(pruneDeliveredDrafts(drafts, 'board', []).drafts.has('board'), false);
});

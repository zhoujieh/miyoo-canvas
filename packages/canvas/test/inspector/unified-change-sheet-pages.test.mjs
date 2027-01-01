import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CHANGE_STATUS,
  DELIVERY_PHASE,
  UNIFIED_CHANGE_STATE,
  addSheetFollowUpReply,
  applyAgentAck,
  applyAgentReport,
  beginAgentDelivery,
  buildAgentDeliveryPayload,
  buildRefreshAcceptanceSnapshot,
  canVerifyItem,
  sameReviewVersion,
  completeAgentDeliveryAttempt,
  createChangeSheetState,
  deriveSheetSummary,
  groupChangeItems,
  hydrateServerChangeSheet,
  markItemVerified,
  resolveUnifiedChangeItemState,
  resolveUnifiedChangeState,
  styleItemOnOtherPage,
  selectDeliverableItems,
  syncAnnotationsIntoSheet,
  upsertChangeItem,
  upsertStyleChanges,
} from '../../src/inspector/change-sheet-model.mjs';
import { resolveUnifiedChangeItemState as resolveServerUnifiedChangeItemState } from '@miyoo/server/changes';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { cartPage, checkoutButton, validBindings } from '../helpers/change-sheet-harness.mjs';

test('同画板两个页面的同选择器同属性是两条草稿，各自还原且分组归到各自页面', () => {
  const element = { selector: '.title', tag: 'h1', text: '标题' };
  const entry = { sceneId: 'cart', sceneTitle: '购物车', route: '/entry', device: null };
  const detail = { sceneId: 'cart', sceneTitle: '购物车', route: '/detail?id=1', device: null };
  const change = (before, after) => [{ prop: 'fontSize', label: '字号', before, after }];
  let state = createChangeSheetState({ projectId: 'proj-mall' });
  state = upsertStyleChanges(state, { page: entry, element, changes: change('16px', '20px') });
  state = upsertStyleChanges(state, { page: detail, element, changes: change('12px', '14px') });
  assert.equal(state.items.length, 2);
  assert.equal(new Set(state.items.map(item => item.id)).size, 2);
  assert.deepEqual(state.items.map(item => item.route), ['/entry', '/detail?id=1']);
  assert.equal(state.items[0].id, 'style:cart::.title::fontSize');

  // 评论挂在画板入口路由，与详情页草稿同组展示不会另起一组。
  state = syncAnnotationsIntoSheet(state, [{
    id: 'a-title', scene: 'cart', text: '标题再大一点', author: '阿杰', point: { x: 0.5, y: 0.2 },
    'x-anchor': { selector: '.title', text: '标题' },
  }]);
  const grouped = groupChangeItems(state.items);
  assert.deepEqual(grouped.map(page => page.route), ['/entry', '/detail?id=1']);
  assert.equal(grouped[0].elements.flatMap(entry => entry.items).length, 2);
  assert.equal(grouped[1].elements.flatMap(entry => entry.items).length, 1);
  assert.equal(grouped[1].elements[0].items[0].after, '14px');

  // 其中一页调回原值只移除该页草稿。
  state = upsertStyleChanges(state, { page: detail, element, changes: change('12px', '12px') });
  const styles = state.items.filter(item => item.kind === 'style');
  assert.equal(styles.length, 1);
  assert.equal(styles[0].route, '/entry');
  assert.equal(groupChangeItems(state.items).length, 1);

  // 旧 id 的条目按其路由匹配，不会被另一页面覆盖。
  const legacy = createChangeSheetState({ projectId: 'proj-mall' });
  const old = { ...upsertStyleChanges(legacy, { page: entry, element, changes: change('16px', '20px') }).items[0] };
  const next = upsertStyleChanges({ ...legacy, items: [old] }, { page: detail, element, changes: change('12px', '14px') });
  assert.equal(next.items.length, 2);
  assert.equal(next.items[0].after, '20px');
  assert.equal(next.items[1].route, '/detail?id=1');

  // 刷新验收快照按页面给出未发送草稿，供画布逐页保留。
  const snapshot = buildRefreshAcceptanceSnapshot(next, { sceneId: 'cart' });
  assert.deepEqual(snapshot.unsentDrafts.map(item => [item.route, item.selector, item.prop]),
    [['/entry', '.title', 'fontSize'], ['/detail?id=1', '.title', 'fontSize']]);
});

async function probeSheetHook(t, items) {
  const { useChangeSheet } = await loadBundledModule('src/inspector/use-change-sheet.jsx');
  let hook;
  function Probe() {
    hook = useChangeSheet({ projectIdHint: 'proj-mall' });
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const payload = { projectId: 'proj-mall', etag: 'e' + writes.length, data: { items } };
    if (!options) return Response.json(payload);
    writes.push(JSON.parse(options.body));
    return Response.json(payload);
  });
  await hook.refresh();
  return { hook: () => hook, writes };
}

const crossPageItems = () => ['/entry', '/detail?id=1'].map((route, index) => ({
  ...cartPage, route, id: index ? 'style:cart::.title::fontSize@' + route : 'style:cart::.title::fontSize',
  kind: 'style', selector: '.title', prop: 'fontSize', before: '16px', after: index ? '14px' : '20px',
  note: index ? '详情页标题' : '入口页标题', status: 'done', deliveredRevision: 1, revision: 1,
  createdAt: '2026-01-01T00:00:00Z',
}));

test('#28 跨页属性补评带上原条目的路由，各自归位，不新建其他页面的条目', async t => {
  const items = crossPageItems();
  const { hook, writes } = await probeSheetHook(t, items);
  for (const item of items) {
    assert.equal(await hook().addFollowUpReply(item, '再大一点'), true);
  }
  assert.deepEqual(writes.map(body => [body.op, body.route, body.selector, body.changes[0].prop, body.note]), [
    ['upsertStyle', '/entry', '.title', 'fontSize', '入口页标题\n再大一点'],
    ['upsertStyle', '/detail?id=1', '.title', 'fontSize', '详情页标题\n再大一点'],
  ]);
  // 与服务端、画布共用的条目 id 规则对照：带路由的补评命中原条目而非新建。
  for (const [index, body] of writes.entries()) {
    const next = upsertStyleChanges({ ...createChangeSheetState({ projectId: 'proj-mall' }), items },
      { page: { ...cartPage, route: body.route }, element: { selector: body.selector }, changes: body.changes, note: body.note });
    assert.equal(next.items.length, 2);
    assert.equal(next.items[index].note, body.note);
    assert.equal(next.items[1 - index].note, items[1 - index].note);
  }
});

test('#28 同步草稿时意见判重只看同一页面的条目', async t => {
  const items = crossPageItems();
  const { hook, writes } = await probeSheetHook(t, items.slice(0, 1));
  const element = { selector: '.title', tag: 'h1', text: '标题' };
  const afterDraft = { note: '新页面意见', changes: [] };
  const changes = [{ prop: 'fontSize', label: '字号', before: '16px', after: '22px' }];
  const beforeDraft = { selector: '.title', changes: [{ prop: 'fontSize', label: '字号', before: '16px', after: '16px' }] };
  const draft = { ...afterDraft, selector: '.title', changes };
  // 入口页已有该属性条目，详情页同名属性是新条目，意见随新条目写入。
  await hook().syncStyleChange({ page: { ...cartPage, route: '/detail?id=1' }, element, beforeDraft, afterDraft: draft });
  // 同页面已有条目时，不覆盖其他端的补评。
  await hook().syncStyleChange({ page: { ...cartPage, route: '/entry' }, element, beforeDraft, afterDraft: draft });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].route, '/detail?id=1');
  assert.equal(writes[0].note, '新页面意见');
  assert.equal(writes[1].route, '/entry');
  assert.equal('note' in writes[1], false);
});

test('#28 定位样式条目前核对路由，其他页面提示先打开对应页面', async () => {
  const [entry, detail] = crossPageItems();
  assert.equal(styleItemOnOtherPage(detail, '/entry'), true);
  assert.equal(styleItemOnOtherPage(detail, '/detail?id=1'), false);
  assert.equal(styleItemOnOtherPage(entry, undefined), false);
  assert.equal(styleItemOnOtherPage({ ...entry, route: undefined }, '/detail'), false);
  assert.equal(styleItemOnOtherPage({ ...entry, kind: 'comment' }, '/detail'), false);
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const state = createChangeSheetState({ projectId: 'proj-mall', items: [entry, detail] });
  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, { state, otherPageIds: new Set([detail.id]) }));
  assert.equal(html.match(/请先打开修改对应的页面/g)?.length, 1);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(UnifiedChangeSheet, { state })), /请先打开修改对应的页面/);
});

test('#38 修改单加载失败时入口保持可见且记录控制台错误，一致且清零后继续保留合体胶囊', async t => {
  const { ChangeSheetTriggerPill } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const idlePill = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, { count: 0, loadError: false }));
  assert.match(idlePill, /data-testid="change-sheet-trigger"/);
  assert.match(idlePill, /data-mode="idle"/);
  const fallbackPill = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, { count: 0, loadError: true }));
  assert.match(fallbackPill, /data-testid="change-sheet-trigger"/);
  assert.match(fallbackPill, /data-mode="error"/);
  assert.doesNotMatch(fallbackPill, /PROJECT_MISMATCH/);
  const countPill = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, { count: 2, loadError: true }));
  assert.match(countPill, /2 项修改/);

  // useChangeSheet 在 /api/changes 失败时记录 console.error 并拒绝；恢复后正常返回。
  const { useChangeSheet } = await loadBundledModule('src/inspector/use-change-sheet.jsx');
  const consoleErrors = [];
  t.mock.method(console, 'error', (...args) => { consoleErrors.push(args.join(' ')); });
  let hook;
  function Probe() {
    hook = useChangeSheet({ projectIdHint: 'proj-mall', connected: false });
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));

  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { code: 'PROJECT_MISMATCH', message: '本机 profile.json 的项目 ID 与工作区不匹配' },
    { status: 403 },
  ));
  await assert.rejects(() => hook.refresh(), /本机 profile\.json 的项目 ID 与工作区不匹配/);
  assert.ok(consoleErrors.some(line => line.includes('修改单加载失败') && line.includes('PROJECT_MISMATCH')));
});

test('#39 仅未发送的样式草稿行提供单条删除按钮，且 deleteStyleItem 调用 deleteStyleDraft 并支持 409 重试', async t => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const pendingStyle = {
    id: 'style:cart::#title::fontSize', kind: 'style', sceneId: 'cart', sceneTitle: '购物车', route: '/',
    selector: '#title', prop: 'fontSize', label: '字号', before: '16px', after: '24px',
    status: 'pending', revision: 1, deliveredRevision: 0, activeBatchId: null,
  };
  const notifiedStyle = {
    ...pendingStyle, id: 'style:cart::#title::color', prop: 'color', label: '文字颜色',
    status: 'notified', deliveredRevision: 1,
  };
  const commentItem = {
    id: 'comment:a-1', kind: 'comment', annotationId: 'a-1', sceneId: 'cart', sceneTitle: '购物车',
    text: '调整边距', status: 'pending', deliveredRevision: 0,
  };
  const state = createChangeSheetState({
    projectId: 'proj-mall',
    items: [pendingStyle, notifiedStyle, commentItem],
  });
  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, { state }));
  assert.match(html, /data-change-item-more="style:cart::#title::fontSize"/);
  assert.match(html, /comment-entry-actions--hover[\s\S]*data-change-item-more="style:cart::#title::fontSize"/);
  assert.match(html, /data-change-item-more="style:cart::#title::color"/);
  assert.doesNotMatch(html, /data-change-item-more="comment:a-1"/);

  const { useChangeSheet } = await loadBundledModule('src/inspector/use-change-sheet.jsx');
  let hook;
  function Probe() {
    hook = useChangeSheet({ projectIdHint: 'proj-mall', connected: false });
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));

  const requests = [];
  let patchAttempt = 0;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if ((init.method ?? 'GET') === 'GET') {
      return Response.json({
        projectId: 'proj-mall',
        etag: patchAttempt === 0 ? 'e1' : 'e2',
        data: { projectId: 'proj-mall', items: [pendingStyle] },
      });
    }
    patchAttempt += 1;
    if (patchAttempt === 1) {
      return Response.json({ code: 'ETAG_CONFLICT', message: '版本冲突' }, { status: 409 });
    }
    return Response.json({
      projectId: 'proj-mall',
      etag: 'e3',
      data: { projectId: 'proj-mall', items: [] },
    });
  });

  await hook.refresh();
  assert.equal(await hook.deleteStyleItem(pendingStyle.id), true);
  const patches = requests.filter(req => req.method === 'PATCH');
  assert.equal(patches.length, 2);
  assert.deepEqual(patches.map(req => req.body), [
    { op: 'deleteStyleDraft', id: pendingStyle.id, projectId: 'proj-mall' },
    { op: 'deleteStyleDraft', id: pendingStyle.id, projectId: 'proj-mall' },
  ]);
});

test('#71 统一四态映射、攒批共存及 StyleInspector / UnifiedChangeSheet 直发与撤回按钮', async () => {
  const pendingItem = { id: 'style:cart::#buy::borderRadius', kind: 'style', sceneId: 'cart', route: '/', selector: '#buy', prop: 'borderRadius', label: '圆角', before: '4px', after: '12px', status: CHANGE_STATUS.PENDING, revision: 1, deliveredRevision: 0, activeBatchId: null };
  const queuedItem = { id: 'style:cart::#buy::color', kind: 'style', sceneId: 'cart', route: '/', selector: '#buy', prop: 'color', label: '文字颜色', before: '#111', after: '#222', status: CHANGE_STATUS.NOTIFIED, revision: 1, deliveredRevision: 0, activeBatchId: 'b-q' };
  const processingItem = { id: 'comment:c1', kind: 'comment', annotationId: 'c1', sceneId: 'cart', text: '处理中评论', status: CHANGE_STATUS.ACKED, revision: 1, deliveredRevision: 1, activeBatchId: 'b-p' };
  const doneItem = { id: 'comment:c2', kind: 'comment', annotationId: 'c2', sceneId: 'cart', text: '待验证评论', status: CHANGE_STATUS.DONE, revision: 1, deliveredRevision: 1, activeBatchId: 'b-d' };
  const verifiedItem = { id: 'comment:c3', kind: 'comment', annotationId: 'c3', sceneId: 'cart', text: '已验证评论', status: CHANGE_STATUS.VERIFIED, revision: 1, deliveredRevision: 1, activeBatchId: null };

  const batchesById = new Map([
    ['b-q', { batchId: 'b-q', status: 'notified', agentId: 'codex-1', agentLabel: 'Codex' }],
    ['b-p', { batchId: 'b-p', status: 'acked', agentId: 'claude-1', agentLabel: 'Claude' }],
    ['b-d', { batchId: 'b-d', status: 'done', agentId: 'gemini-1', agentLabel: 'Gemini' }],
  ]);
  const agentsById = new Map([
    ['codex-1', { agentId: 'codex-1', label: 'Codex', brand: 'codex', color: '#4F7CFF' }],
    ['claude-1', { agentId: 'claude-1', label: 'Claude', brand: 'claude', color: '#D97706' }],
  ]);

  assert.equal(resolveUnifiedChangeState(pendingItem), UNIFIED_CHANGE_STATE.PENDING);
  assert.equal(resolveUnifiedChangeState(queuedItem), UNIFIED_CHANGE_STATE.QUEUED);
  assert.equal(resolveUnifiedChangeState(processingItem), UNIFIED_CHANGE_STATE.PROCESSING);
  assert.equal(resolveUnifiedChangeState(doneItem), UNIFIED_CHANGE_STATE.AWAITING_VERIFY);
  assert.equal(resolveUnifiedChangeState(verifiedItem), UNIFIED_CHANGE_STATE.VERIFIED);

  const uQueued = resolveUnifiedChangeItemState(queuedItem, { batchesById, agentsById });
  const uProc = resolveUnifiedChangeItemState(processingItem, { batchesById, agentsById });
  assert.equal(uQueued.unifiedState, UNIFIED_CHANGE_STATE.QUEUED);
  assert.equal(uQueued.batch.recallable, true);
  assert.equal(uProc.unifiedState, UNIFIED_CHANGE_STATE.PROCESSING);
  assert.equal(uProc.batch.recallable, false);
  assert.equal(uProc.agent.brand, 'claude');

  // 存在未发送 pending 条目时，即使同单有 queued/processing/done 仍保留左下角通知按钮（攒批不阻塞）
  const hydrated = hydrateServerChangeSheet({
    projectId: 'proj-mall',
    etag: 'e-u',
    data: {
      projectId: 'proj-mall',
      items: [pendingItem, queuedItem, processingItem, doneItem, verifiedItem],
      batches: [...batchesById.values()],
    },
  }, { projectId: 'proj-mall', agentsById });
  const summary = deriveSheetSummary(hydrated);
  assert.equal(summary.primaryAction, 'notify_rework');
  assert.deepEqual(summary.unifiedCounts, {
    pending: 1,
    queued: 1,
    processing: 1,
    awaiting_verify: 1,
    verified: 1,
  });

  // UnifiedChangeSheet 去掉常驻状态徽标与操作按钮，统一通过 hover `...` 更多菜单承载，仅保留 data-unified-state 供数据层定位
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const sheetHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: hydrated,
    open: true,
    onRecallItems: () => {},
  }));
  assert.doesNotMatch(sheetHtml, /change-sheet-weak-badge|ui-change-state-badge|待发送|待接单|待返修/);
  assert.match(sheetHtml, /data-unified-state="queued"/);
  assert.match(sheetHtml, /data-unified-state="processing"/);
  assert.match(sheetHtml, /data-unified-state="awaiting_verify"/);
  assert.match(sheetHtml, new RegExp(`data-change-item-more="${queuedItem.id}"`));
  assert.match(sheetHtml, new RegExp(`data-change-item-more="${processingItem.id}"`));
  assert.match(sheetHtml, new RegExp(`data-change-item-more="${pendingItem.id}"`));

  // StyleInspector（v0.14.0 #130）：清空标题栏拥挤的发送入口，仅保留共享计数与展开为新画板按钮
  const { StyleInspector } = await loadBundledModule('src/inspector/style-inspector.jsx');
  const baseStyles = {
    frame: { documentKey: 'cart::/' },
    element: { selector: '#buy', tag: 'button', text: '去结算', label: '去结算', styles: {}, expandable: true },
    selectedPage: { sceneId: 'cart', route: '/', serviceId: 'shop-web' },
    refreshed: false,
    sharedCount: 3,
    drafts: new Map(),
    edit: () => {},
    restore: () => {},
    reapply: () => {},
  };
  const cleanInspector = renderToStaticMarkup(React.createElement(StyleInspector, {
    styles: baseStyles,
    onExpandElement: () => {},
  }));
  assert.doesNotMatch(cleanInspector, /data-testid="inspector-direct-dispatch"/);
  assert.match(cleanInspector, /data-testid="shared-style-count"/);
  assert.match(cleanInspector, /data-testid="inspector-expand-board"/);

  const { resolveDispatchTargetAgent } = await import('../../src/agents/agent-target.mjs');
  const claudeAgent = { agentId: 'orca-claude', name: 'claude-code', canWake: true };
  const codexAgent = { agentId: 'orca-codex', name: 'codex-cli', canWake: true };
  assert.equal(resolveDispatchTargetAgent({
    agents: [claudeAgent],
    sceneId: 'cart',
  })?.brand, 'claude');
  assert.equal(resolveDispatchTargetAgent({
    agents: [claudeAgent, codexAgent],
    sceneId: 'checkout',
  }), null);
  assert.equal(resolveDispatchTargetAgent({
    agents: [claudeAgent, codexAgent],
    boardOwners: { cart: { agentId: 'orca-claude' } },
    sceneId: 'cart',
  })?.agentId, 'orca-claude');
  assert.equal(resolveDispatchTargetAgent({
    agents: [claudeAgent, codexAgent],
    selectedAgentId: 'orca-codex',
    sceneId: 'checkout',
  })?.brand, 'codex');

  const sheetWithTargetHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: {
      loaded: true,
      projectId: 'proj-mall',
      items: [pendingItem],
      summary: deriveSheetSummary({ items: [pendingItem] }),
      delivery: { phase: 'idle', message: '', inFlight: false },
      bindingSummary: { bound: false },
      selectedItemId: null,
      styleReplies: new Map(),
    },
    targetMode: 'auto',
    agents: [claudeAgent, codexAgent],
    selectedTargetAgentId: 'orca-codex',
  }));
  assert.match(sheetWithTargetHtml, /data-target-agent-brand="codex"/);
  assert.match(sheetWithTargetHtml, /class="agent-target-icon"[^>]*data-agent-brand="codex"[^>]*><svg class="agent-brand-svg"/);
});

test('[持久化] #71 useChangeSheet 支持连发排队（isDirect 不被 waiting 阻塞）与 ETag 冲突自动重试撤回', async t => {
  const { useChangeSheet } = await loadBundledModule('src/inspector/use-change-sheet.jsx');
  let hook;
  function Probe() {
    hook = useChangeSheet({ projectIdHint: 'proj-mall', connected: false });
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));

  const itemA = {
    id: 'comment:a', kind: 'comment', sceneId: 'cart', text: '条目A',
    status: 'notified', revision: 1, deliveredRevision: 0, activeBatchId: 'batch-1',
  };
  const itemB = {
    id: 'comment:b', kind: 'comment', sceneId: 'cart', text: '条目B',
    status: 'pending', revision: 1, deliveredRevision: 0, activeBatchId: null,
  };
  let etagVersion = 1;
  const calls = [];
  let recallAttempt = 0;

  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, headers: init.headers ?? {}, body });
    if (url === '/api/changes' && method === 'GET') {
      return Response.json({
        projectId: 'proj-mall',
        etag: 'e' + etagVersion,
        data: {
          projectId: 'proj-mall',
          items: [itemA, itemB],
          batches: [{ batchId: 'batch-1', status: 'notified', hasHostReceipt: true, agentId: 'agent-1' }],
        },
      });
    }
    if (url === '/api/changes/notify' && method === 'POST') {
      etagVersion = 2;
      itemB.status = 'notified';
      itemB.activeBatchId = 'batch-1';
      return Response.json({
        ok: true,
        merged: true,
        batchId: 'batch-1',
        etag: 'e2',
        projectId: 'proj-mall',
        data: {
          projectId: 'proj-mall',
          items: [itemA, itemB],
          batches: [{ batchId: 'batch-1', status: 'notified', hasHostReceipt: true, agentId: 'agent-1' }],
        },
      });
    }
    if (url === '/api/changes/recall' && method === 'POST') {
      recallAttempt += 1;
      if (recallAttempt === 1) {
        etagVersion = 3;
        return Response.json({ code: 'ETAG_CONFLICT', message: '版本冲突' }, { status: 409 });
      }
      etagVersion = 4;
      itemA.status = 'pending';
      itemA.activeBatchId = null;
      return Response.json({
        ok: true,
        recalledIds: ['comment:a'],
        etag: 'e4',
        projectId: 'proj-mall',
        data: {
          projectId: 'proj-mall',
          items: [itemA, itemB],
          batches: [{ batchId: 'batch-1', status: 'notified', hasHostReceipt: true, agentId: 'agent-1' }],
        },
      });
    }
    throw new Error('unexpected fetch: ' + method + ' ' + url);
  });

  await hook.refresh();
  // phase 已经处于 WAITING（itemA 为 notified），但直发 itemB（带 itemIds）仍可立即发出，不被前端阻塞
  const sent = await hook.notifyAgent({ itemIds: ['comment:b'], targetAgentId: 'agent-1' });
  assert.equal(sent, true);
  assert.equal(calls.filter(c => c.url === '/api/changes/notify').length, 1);

  // 撤回 itemA 首次命中 ETAG_CONFLICT，自动 refresh 后第 2 次重试成功
  const recalled = await hook.recallItems(['comment:a']);
  assert.equal(recalled, true);
  const recallCalls = calls.filter(c => c.url === '/api/changes/recall');
  assert.equal(recallCalls.length, 2);
  assert.deepEqual(recallCalls.map(c => c.body), [
    { projectId: 'proj-mall', itemIds: ['comment:a'] },
    { projectId: 'proj-mall', itemIds: ['comment:a'] },
  ]);
  assert.equal(recallCalls[0].headers['If-Match'], '"e2"');
  assert.equal(recallCalls[1].headers['If-Match'], '"e3"');
});

test('#71 S7 前后端 resolveUnifiedChangeItemState 四态与 recallable 输出逐项一致', () => {
  const batchesById = new Map([
    ['b-notified', { batchId: 'b-notified', status: 'notified', agentId: 'codex-1', agentLabel: 'Codex', frozenAt: '2026-12-14T10:00:00.000Z' }],
    ['b-acked', { batchId: 'b-acked', status: 'acked', agentId: 'claude-1', agentLabel: 'Claude', frozenAt: '2026-12-14T10:01:00.000Z', ackedAt: '2026-12-14T10:02:00.000Z' }],
    ['b-done', { batchId: 'b-done', status: 'done', agentId: 'claude-1', agentLabel: 'Claude', frozenAt: '2026-12-14T10:03:00.000Z', reportedAt: '2026-12-14T10:04:00.000Z' }],
  ]);
  const lastBatchByItemId = new Map([
    ['comment:recalled', batchesById.get('b-notified')],
    ['comment:legacy-done', batchesById.get('b-done')],
  ]);
  const agentsById = new Map([
    ['codex-1', { agentId: 'codex-1', name: 'Codex', brand: 'codex', color: '#4F7CFF' }],
    ['claude-1', { agentId: 'claude-1', name: 'Claude', brand: 'claude', color: '#D97706' }],
  ]);

  const samples = [
    {
      name: '待发送（pending 草稿）',
      item: { id: 'style:cart::#buy::color', kind: 'style', sceneId: 'cart', status: 'pending', revision: 1, deliveredRevision: 0, activeBatchId: null },
    },
    {
      name: '排队中（notified + notified 批次）',
      item: { id: 'comment:q', kind: 'comment', sceneId: 'cart', status: 'notified', revision: 1, deliveredRevision: 0, activeBatchId: 'b-notified' },
    },
    {
      name: '处理中（acked + acked 批次）',
      item: { id: 'comment:p', kind: 'comment', sceneId: 'cart', status: 'acked', revision: 1, deliveredRevision: 1, activeBatchId: 'b-acked' },
    },
    {
      name: '处理中（notified 条目但所属批次已 acked）',
      item: { id: 'comment:n-acked', kind: 'comment', sceneId: 'cart', status: 'notified', revision: 1, deliveredRevision: 0, activeBatchId: 'b-acked' },
    },
    {
      name: '待验证（done 且无新跟进）',
      item: { id: 'comment:d', kind: 'comment', sceneId: 'cart', status: 'done', revision: 1, deliveredRevision: 1, hasUnverifiedFollowUp: false, activeBatchId: null },
    },
    {
      name: '待验证（acked 条目但所属批次已 done）',
      item: { id: 'comment:a-done', kind: 'comment', sceneId: 'cart', status: 'acked', revision: 1, deliveredRevision: 1, activeBatchId: 'b-done' },
    },
    {
      name: '已验证（verified）',
      item: { id: 'comment:v', kind: 'comment', sceneId: 'cart', status: 'verified', revision: 1, deliveredRevision: 1, activeBatchId: null },
    },
    {
      name: '旧数据（legacyResolved pending）',
      item: { id: 'comment:legacy', kind: 'comment', sceneId: 'cart', status: 'pending', legacyResolved: true, revision: 1, deliveredRevision: 0, activeBatchId: null },
    },
    {
      name: '重提跟进未发送（done + hasUnverifiedFollowUp + 无 activeBatch）',
      item: { id: 'comment:followup-pending', kind: 'comment', sceneId: 'cart', status: 'done', revision: 2, deliveredRevision: 1, hasUnverifiedFollowUp: true, activeBatchId: null },
    },
    {
      name: '重提跟进处理中（done + hasUnverifiedFollowUp + acked 批次）',
      item: { id: 'comment:followup-proc', kind: 'comment', sceneId: 'cart', status: 'done', revision: 2, deliveredRevision: 1, hasUnverifiedFollowUp: true, activeBatchId: 'b-acked' },
    },
    {
      name: '撤回后回退 pending（有 lastBatch 历史，无 activeBatch）',
      item: { id: 'comment:recalled', kind: 'comment', sceneId: 'cart', status: 'pending', revision: 1, deliveredRevision: 0, activeBatchId: null },
    },
    {
      name: '撤回后回退 done（先前已完成 rev=1，无新跟进）',
      item: { id: 'comment:legacy-done', kind: 'comment', sceneId: 'cart', status: 'done', revision: 1, deliveredRevision: 1, hasUnverifiedFollowUp: false, activeBatchId: null },
    },
  ];

  for (const { name, item } of samples) {
    const serverRes = resolveServerUnifiedChangeItemState(item, { batchesById, lastBatchByItemId, agentsById });
    const clientRes = resolveUnifiedChangeItemState(item, { batchesById, lastBatchByItemId, agentsById });
    assert.equal(clientRes.unifiedState, serverRes.unifiedState, `${name}: unifiedState 必须一致`);
    assert.equal(Boolean(clientRes.batch?.recallable), Boolean(serverRes.batch?.recallable), `${name}: batch.recallable 必须一致`);
    assert.equal(clientRes.batch?.batchId ?? null, serverRes.batch?.batchId ?? null, `${name}: batchId 必须一致`);
    assert.equal(clientRes.batch?.status ?? null, serverRes.batch?.status ?? null, `${name}: batch.status 必须一致`);
  }
});

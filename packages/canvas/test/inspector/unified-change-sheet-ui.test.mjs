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
import { resolveUnifiedChangeItemState as resolveServerUnifiedChangeItemState } from '../../../server/src/changes.mjs';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { cartPage, checkoutButton, validBindings } from '../helpers/change-sheet-harness.mjs';

test('#76 修改单 4 层架构：移除评论身份栏、解码 URL、尺寸徽标、类型标签与统一验证按钮', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const encodedRoute = '/%E9%A1%B5%E9%9D%A2/%E8%AF%A6%E6%83%85?tab=%E8%A7%84%E6%A0%BC';
  const state = createChangeSheetState({
    projectId: 'proj-mall',
    items: [
      {
        id: 'style:detail::#buy::color',
        kind: 'style',
        sceneId: 'detail',
        sceneTitle: '商品详情页超长画板标题测试单行省略展示',
        route: encodedRoute,
        device: { w: 390, h: 844 },
        selector: '#buy',
        elementText: '立即购买',
        prop: 'color',
        label: '文字颜色',
        before: '#111',
        after: '#222',
        status: 'done',
        revision: 1,
        deliveredRevision: 1,
      },
      {
        id: 'comment:c-1',
        kind: 'comment',
        annotationId: 'c-1',
        sceneId: 'detail',
        sceneTitle: '商品详情页超长画板标题测试单行省略展示',
        route: encodedRoute,
        device: { w: 390, h: 844 },
        elementText: '价格区',
        selector: 'div.price-box > span.value',
        text: '调整字号层级',
        author: 'Jee',
        status: 'pending',
        revision: 1,
        deliveredRevision: 0,
      },
      {
        id: 'comment:c-history',
        kind: 'comment',
        annotationId: 'c-history',
        sceneId: 'detail',
        sceneTitle: '商品详情页超长画板标题测试单行省略展示',
        route: '/detail',
        elementText: '页面标注',
        text: '已处理的旧评论',
        author: '阿杰',
        legacyResolved: true,
        status: 'pending',
        createdAt: '2026-12-13T10:00:00.000Z',
        updatedAt: '2026-12-13T12:00:00.000Z',
      },
    ],
  });

  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    open: true,
    authorProfile: { name: 'Jee' },
    onChangeAuthorName: () => {},
  }));

  assert.doesNotMatch(html, /评论身份/);
  assert.doesNotMatch(html, /<header class="ui-panel-header"[\s\S]*(?:2 待办|已清零)[\s\S]*<\/header>/);
  // 分组弱化无背景，只显示单行画板标题，不再渲染尺寸徽标与路由行
  assert.match(html, /data-testid="change-sheet-scene-header"[^>]*data-scene-route="\/页面\/详情\?tab=规格"/);
  assert.match(html, /商品详情页超长画板标题测试单行省略展示/);
  assert.doesNotMatch(html, /已处理的旧评论/, '旧版已解决条目不再展示');
  assert.doesNotMatch(html, /change-sheet-scene-card|390×844|%E9%A1%B5%E9%9D%A2/);
  // 属性项复用评论卡片样式，简化为「简短元素名 · 属性 旧值 → 新值」，使用当前画布用户信息，不出现未署名
  assert.match(html, /comment-entry-card/);
  assert.match(html, /立即购买 · 文字颜色 #111 → #222/);
  assert.doesNotMatch(html, /未署名/);
  assert.doesNotMatch(html, /ui-draft-heading|change-sheet-weak-badge|ui-verify-button/);
  assert.match(html, /comment-entry-body/);
  assert.match(html, /调整字号层级/);
  assert.doesNotMatch(html, /data-draft-identifier/);
  assert.doesNotMatch(html, /页面标注/);
  assert.match(html, /data-change-item-more="style:detail::#buy::color"/);
  assert.match(html, /change-sheet-panel-body/);

  const allHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({ projectId: 'proj-mall', items: [state.items[2]] }),
    open: true,
    authorProfile: { name: 'Jee' },
  }));
  assert.doesNotMatch(allHtml, /已处理 ·/);
  assert.doesNotMatch(allHtml, /页面标注/);
});

test('#76 NOTIFIED 与 ACKED 条目保留「评论」追加入口且不显示「标记已验证」', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const state = createChangeSheetState({
    projectId: 'proj-mall',
    items: [
      {
        id: 'style:detail::#buy::color',
        kind: 'style',
        sceneId: 'detail',
        sceneTitle: '商品详情页',
        route: '/detail',
        selector: '#buy',
        elementText: '立即购买',
        prop: 'color',
        label: '文字颜色',
        before: '#111',
        after: '#222',
        status: 'notified',
        revision: 1,
        deliveredRevision: 1,
      },
      {
        id: 'comment:c-acked',
        kind: 'comment',
        annotationId: 'c-acked',
        sceneId: 'detail',
        sceneTitle: '商品详情页',
        route: '/detail',
        elementText: '价格区',
        text: '调整字号层级',
        author: 'Jee',
        status: 'acked',
        revision: 1,
        deliveredRevision: 1,
      },
    ],
  });

  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    open: true,
    authorProfile: { name: 'Jee' },
    onChangeAuthorName: () => {},
  }));

  // NOTIFIED 与 ACKED 条目不再渲染常驻底部按钮，统一通过 hover `...` 菜单提供评论等操作
  assert.match(html, /data-change-item-more="style:detail::#buy::color"/);
  assert.match(html, /data-change-item-more="comment:c-acked"/);
  assert.doesNotMatch(html, /change-sheet-row-actions|ui-verify-button/);
});

test('返修 #2：done 状态静默刷新跟踪器跳过首次加载、去重合并并仅在非 done 转 done 时触发', async () => {
  const { createDoneSceneTracker, createDebouncedSceneRefresher } = await loadBundledModule('src/inspector/use-change-sheet.jsx');
  const tracker = createDoneSceneTracker();

  // 首次全量水合时即使已有 done 条目也不得触发刷新
  assert.deepEqual(tracker({
    loaded: true,
    items: [
      { id: 's-1', kind: 'style', sceneId: 'home', status: 'done', deliveredRevision: 1 },
      { id: 's-2', kind: 'style', sceneId: 'shop', status: 'acked' },
    ],
  }), []);

  // 同批中多个未 done 条目同时转 done，同一画板 sceneId 仅返回一次
  assert.deepEqual(tracker({
    loaded: true,
    items: [
      { id: 's-1', kind: 'style', sceneId: 'home', status: 'done', deliveredRevision: 1 },
      { id: 's-2', kind: 'style', sceneId: 'shop', status: 'done', deliveredRevision: 1 },
      { id: 'c-2', kind: 'comment', sceneId: 'shop', status: 'done', deliveredRevision: 1 },
    ],
  }), ['shop']);

  // 已是 done 或转 verified 不得重复触发
  assert.deepEqual(tracker({
    loaded: true,
    items: [
      { id: 's-1', kind: 'style', sceneId: 'home', status: 'verified' },
      { id: 's-2', kind: 'style', sceneId: 'shop', status: 'done', deliveredRevision: 1 },
      { id: 'c-2', kind: 'comment', sceneId: 'shop', status: 'done', deliveredRevision: 1 },
    ],
  }), []);

  // 防抖调度器按 sceneId 合并 300ms 内的多次触发
  const calls = [];
  const refresher = createDebouncedSceneRefresher(sceneId => calls.push(sceneId), 40);
  refresher.schedule('cart');
  refresher.schedule('cart');
  refresher.schedule('home');
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.deepEqual(calls.sort(), ['cart', 'home']);
  refresher.clear();

  // 共享样式条目转 done 时，同时收集 affectedScenes 全部画板
  const sharedTracker = createDoneSceneTracker();
  assert.deepEqual(sharedTracker({
    loaded: true,
    items: [
      { id: 's-shared', kind: 'style', sceneId: 'home', status: 'acked', affectedScenes: ['home', 'detail', 'cart'] },
    ],
  }), []);
  assert.deepEqual(sharedTracker({
    loaded: true,
    items: [
      { id: 's-shared', kind: 'style', sceneId: 'home', status: 'done', deliveredRevision: 1, affectedScenes: ['home', 'detail', 'cart'] },
    ],
  }), ['home', 'detail', 'cart']);

  // 无 unifiedState 回退分支下，status 转 replied 也应触发自动刷新
  const repliedTracker = createDoneSceneTracker();
  assert.deepEqual(repliedTracker({
    loaded: true,
    items: [
      { id: 'c-replied', kind: 'comment', sceneId: 'checkout', status: 'notified', revision: 1, deliveredRevision: 1 },
    ],
  }), []);
  assert.deepEqual(repliedTracker({
    loaded: true,
    items: [
      { id: 'c-replied', kind: 'comment', sceneId: 'checkout', status: 'replied', revision: 1, deliveredRevision: 1 },
    ],
  }), ['checkout']);
  // 已处于 replied 状态不再重复触发
  assert.deepEqual(repliedTracker({
    loaded: true,
    items: [
      { id: 'c-replied', kind: 'comment', sceneId: 'checkout', status: 'replied', revision: 1, deliveredRevision: 1 },
    ],
  }), []);
});


test('#133 独立修改单显隐边界：仅保留未发送评论/样式与直发失败/超时回退条目，正常直发条目不显示', async () => {
  const { selectChangeSheetBacklogItems, shouldShowChangeSheetEntry } = await import('../../src/inspector/change-sheet-visibility.mjs');
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const state = {
    ...createChangeSheetState({
      projectId: 'proj-mall',
      items: [
        { id: 'comment:unsent', kind: 'comment', annotationId: 'unsent', sceneId: 'home', sceneTitle: '首页', text: '未发送评论', status: CHANGE_STATUS.PENDING },
        { id: 'style:unsent', kind: 'style', sceneId: 'home', sceneTitle: '首页', route: '/', selector: '#btn', prop: 'color', before: '#111', after: '#222', status: CHANGE_STATUS.PENDING },
        { id: 'comment:dispatched', kind: 'comment', annotationId: 'dispatched', sceneId: 'home', sceneTitle: '首页', text: '正常直发处理中', status: CHANGE_STATUS.NOTIFIED, activeBatchId: 'b-ok' },
        { id: 'comment:done', kind: 'comment', annotationId: 'done', sceneId: 'home', sceneTitle: '首页', text: '正常已完成', status: CHANGE_STATUS.DONE, deliveredRevision: 1, revision: 1 },
        { id: 'comment:timeout', kind: 'comment', annotationId: 'timeout', sceneId: 'home', sceneTitle: '首页', text: '超时未确认回退', status: CHANGE_STATUS.NOTIFIED, activeBatchId: 'b-unconfirmed' },
      ],
    }),
    batches: [
      { batchId: 'b-ok', status: 'notified' },
      { batchId: 'b-unconfirmed', status: 'unconfirmed' },
    ],
  };
  const backlog = selectChangeSheetBacklogItems(state);
  assert.deepEqual(backlog.map(i => i.id), ['comment:unsent', 'style:unsent', 'comment:timeout']);
  assert.equal(shouldShowChangeSheetEntry({ state }), true);

  const backlogHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    backlogOnly: true,
    open: true,
  }));
  assert.match(backlogHtml, /未发送评论/);
  assert.match(backlogHtml, /超时未确认回退/);
  assert.doesNotMatch(backlogHtml, /正常直发处理中/);
  assert.doesNotMatch(backlogHtml, /正常已完成/);

  const normalOnlyState = createChangeSheetState({
    projectId: 'proj-mall',
    batches: [{ batchId: 'b-ok', status: 'acked' }],
    items: [
      { id: 'comment:dispatched', kind: 'comment', annotationId: 'dispatched', sceneId: 'home', text: '正常直发处理中', status: CHANGE_STATUS.ACKED, activeBatchId: 'b-ok' },
      { id: 'comment:done', kind: 'comment', annotationId: 'done', sceneId: 'home', text: '正常已完成', status: CHANGE_STATUS.DONE, deliveredRevision: 1, revision: 1 },
    ],
  });
  assert.equal(selectChangeSheetBacklogItems(normalOnlyState).length, 0);
  assert.equal(shouldShowChangeSheetEntry({ state: normalOnlyState }), false, '全部条目已直发且正常处理时独立修改单应完全隐藏');
});

test('无画布坐标的场景级未验收条目（pending / notified / done）收归修改单入口可见', async () => {
  const { isUnanchoredSceneChangeItem, selectChangeSheetBacklogItems, shouldShowChangeSheetEntry } = await import('../../src/inspector/change-sheet-visibility.mjs');
  const pendingScene = { id: 'prompt:s-pending', kind: 'prompt', sceneId: 'scene-a', targetType: 'scene', point: null, status: CHANGE_STATUS.PENDING, text: '待发场景需求' };
  const notifiedScene = { id: 'prompt:s-notified', kind: 'prompt', sceneId: 'scene-a', targetType: 'scene', point: null, status: CHANGE_STATUS.NOTIFIED, activeBatchId: 'b-ok', text: '处理中场景需求' };
  const doneScene = { id: 'prompt:s-done', kind: 'prompt', sceneId: 'scene-a', targetType: 'scene', point: null, status: CHANGE_STATUS.DONE, deliveredRevision: 1, revision: 1, text: '待验场景需求' };
  const verifiedScene = { id: 'prompt:s-verified', kind: 'prompt', sceneId: 'scene-a', targetType: 'scene', point: null, status: CHANGE_STATUS.VERIFIED, text: '已验收场景需求' };
  const anchoredScene = { id: 'prompt:s-anchored', kind: 'prompt', sceneId: 'scene-a', targetType: 'scene', worldPoint: { x: 240, y: 180 }, status: CHANGE_STATUS.DONE, deliveredRevision: 1, revision: 1, text: '有世界坐标的自由画布需求' };

  assert.equal(isUnanchoredSceneChangeItem(pendingScene), true);
  assert.equal(isUnanchoredSceneChangeItem(notifiedScene), true);
  assert.equal(isUnanchoredSceneChangeItem(doneScene), true);
  assert.equal(isUnanchoredSceneChangeItem(anchoredScene), false);

  const state = createChangeSheetState({
    projectId: 'proj-mall',
    batches: [{ batchId: 'b-ok', status: 'notified' }],
    items: [pendingScene, notifiedScene, doneScene, verifiedScene, anchoredScene],
  });
  const backlog = selectChangeSheetBacklogItems(state);
  assert.deepEqual(backlog.map(i => i.id), ['prompt:s-pending', 'prompt:s-notified', 'prompt:s-done']);
  assert.equal(shouldShowChangeSheetEntry({ state }), true);

  const verifiedOnlyState = createChangeSheetState({ projectId: 'proj-mall', items: [verifiedScene, anchoredScene] });
  assert.equal(selectChangeSheetBacklogItems(verifiedOnlyState).length, 0);
  assert.equal(shouldShowChangeSheetEntry({ state: verifiedOnlyState }), false);
});


test('canVerifyItem 与服务端水合严格校验可验证态并支持超时未确认批次恢复 UI', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');

  assert.equal(canVerifyItem({ status: 'pending', revision: 1, deliveredRevision: 0 }), false);
  assert.equal(canVerifyItem({ status: 'acked', revision: 1, deliveredRevision: 1 }), false);
  assert.equal(canVerifyItem({ status: 'done', revision: 1, deliveredRevision: 1, hasUnverifiedFollowUp: false }), true);
  assert.equal(canVerifyItem({ status: 'done', revision: 2, deliveredRevision: 1, hasUnverifiedFollowUp: false }), false);
  assert.equal(canVerifyItem({ status: 'done', revision: 2, deliveredRevision: 2, hasUnverifiedFollowUp: true }), false);

  const hydrated = hydrateServerChangeSheet({
    data: {
      projectId: 'proj-mall',
      revision: 4,
      selectedItemId: 'comment:a-1',
      items: [
        {
          id: 'comment:a-1',
          kind: 'comment',
          annotationId: 'a-1',
          sceneId: 'cart',
          sceneTitle: '购物车',
          status: 'done',
          revision: 2,
          deliveredRevision: 1,
          hasUnverifiedFollowUp: true,
          activeBatchId: 'batch-timeout',
          pendingDeliveredRevision: 2,
          text: '加上总件数',
          anchorState: 'missing',
        },
      ],
      batches: [
        {
          batchId: 'batch-timeout',
          status: 'unconfirmed',
          revision: 1,
          itemIds: ['comment:a-1'],
        },
      ],
    },
    etag: 'etag-1',
    bindingSummary: { bound: false, message: '未找到 cart-web Agent 绑定' },
  }, { projectId: 'proj-mall' });

  assert.equal(hydrated.delivery.phase, DELIVERY_PHASE.UNCONFIRMED);
  assert.equal(hydrated.delivery.batchId, 'batch-timeout');
  assert.equal(deriveSheetSummary(hydrated).primaryAction, 'unconfirmed_batch');

  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: hydrated,
    open: true,
    missingTargetIds: new Set(['comment:a-1']),
    onRetryBatch: () => {},
    onSupersedeBatch: () => {},
  }));
  assert.match(html, /未找到 cart-web Agent 绑定/);
  assert.match(html, /当前页面未找到目标元素/);
  assert.match(html, /重新确认/);
  assert.match(html, /放弃重发/);
  assert.doesNotMatch(html, /requestId|未确认保护状态/);
  assert.doesNotMatch(html, /标记已验证/);
});

test('存在待验证 done 项的同时新建未发送草稿，仍保留刷新当前页并验收按钮', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');

  let state = createChangeSheetState({ projectId: 'proj-mall' });
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
  });
  state = beginAgentDelivery(state, { batchId: 'b-done', agentId: 'agent-mall', label: '商城 Agent' }).state;
  state = applyAgentAck(state, { projectId: 'proj-mall', batchId: 'b-done', agentId: 'agent-mall' }).state;
  state = applyAgentReport(state, {
    projectId: 'proj-mall',
    batchId: 'b-done',
    agentId: 'agent-mall',
    results: [{ id: 'style:cart::button.buy::borderRadius', revision: 1 }],
  }).state;

  // 在 done 项尚未 verify 时，同页新增一条未发送新草稿
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: { selector: '#cart-title', tag: 'h1', text: '购物车标题' },
    changes: [{ prop: 'letterSpacing', label: '字距', before: '0px', after: '2px' }],
  });

  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    open: true,
    agents: [{ agentId: 'agent-mall', agentType: 'claude-code', name: '商城 Agent', canWake: true }],
    onNotifyAgent: () => {},
    onRefreshCurrentPage: () => {},
  }));
  assert.match(html, /data-testid="change-sheet-agent-send"/);
  assert.doesNotMatch(html, /通知返修/);
});

test('#28 同批部分完成时保留处理中条目和刷新验收入口', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const state = hydrateServerChangeSheet({
    projectId: 'proj-mall',
    data: {
      batches: [{ batchId: 'mixed', status: 'acked' }],
      items: ['done', 'acked'].map((status, i) => ({
        ...cartPage, id: 'style-' + i, kind: 'style', selector: '#buy', prop: i ? 'color' : 'borderRadius',
        status, revision: 1, deliveredRevision: 1, activeBatchId: i ? 'mixed' : null,
      })),
    },
  });
  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, { state, onRefreshCurrentPage() {} }));
  assert.equal(deriveSheetSummary(state).remaining, 2);
  assert.match(html, /data-unified-state="processing"/);
  assert.match(html, /data-change-item-more="style-0"/);
  assert.match(html, /刷新验收/);
});

test('#28 属性补评使用冲突后的最新版本，重复与子串逐次追加，失效时不写', async t => {
  const { useChangeSheet } = await loadBundledModule('src/inspector/use-change-sheet.jsx');
  const old = {
    ...cartPage, id: 'style:cart::#buy::color', kind: 'style', selector: '#buy',
    before: '#000', after: '#111', prop: 'color', token: 'var(--old)', note: '请加深颜色',
    status: 'done', deliveredRevision: 1, revision: 1, createdAt: '2026-01-01T00:00:00Z',
  };
  const newer = { ...old, after: '#222', token: 'var(--new)', note: '请加深颜色\n保留高亮', revision: 2 };
  for (const [name, latest, text, ok] of [
    ['子串', old, '加深', true],
    ['重复', old, old.note, true],
    ['另一客户端更新了属性及意见', newer, '保留高亮', true],
    ['已删除', null, '别复活', false],
    ['已验证', { ...old, status: 'verified' }, '别复活', false],
    ['同 ID 重建', { ...old, createdAt: '2026-02-01T00:00:00Z' }, '别复活', false],
  ]) {
    await t.test(name, async t => {
      let hook;
      function Probe() {
        hook = useChangeSheet({ projectIdHint: 'proj-mall' });
        return null;
      }
      renderToStaticMarkup(React.createElement(Probe));
      const attempts = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, '/api/changes');
        const item = attempts.length ? latest : old;
        const payload = { projectId: 'proj-mall', etag: attempts.length ? 'new' : 'old', data: { items: item ? [item] : [] } };
        if (!options) return Response.json(payload);
        attempts.push([options.headers['If-Match'], JSON.parse(options.body)]);
        if (attempts.length === 1) return Response.json({ code: 'ETAG_CONFLICT' }, { status: 409 });
        return Response.json(payload);
      });
      await hook.refresh();
      const result = await hook.addFollowUpReply(old, text);
      assert.equal(result, ok);
      assert.deepEqual(attempts.map(a => a[0]), ok ? ['"old"', '"new"'] : ['"old"']);
      if (!ok) return;
      const body = attempts[1][1];
      assert.equal(body.changes[0].after, latest.after);
      assert.equal(body.changes[0].token, latest.token);
      assert.equal(body.note, latest.note + '\n' + text);
    });
  }
});

test('#28 另一端已验证或删除属性时保留未保存的输入，不向原条目再提交', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const item = { ...cartPage, id: 'style:cart::#buy::color', kind: 'style', prop: 'color',
    selector: '#buy', status: 'verified', revision: 1, deliveredRevision: 1, createdAt: '2026-01-01T00:00:00Z' };
  for (const items of [[], [item]]) {
    const state = createChangeSheetState({ projectId: 'proj-mall', items });
    state.styleReplies = new Map([[JSON.stringify([item.id, item.createdAt]), { ...item, text: '未发送的意见' }]]);
    const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, { state }));
    assert.match(html, /未发送的意见/);
    assert.match(html, /原属性已失效/);
    assert.doesNotMatch(html, /保存评论/);
  }
});

test('#28 验证只接受刚核对过的条目版本，其他条目回报可改变整单版本', () => {
  const seen = { projectId: 'cart', id: 'style:cart::#buy::color', createdAt: 't1', updatedAt: 't2',
    status: 'done', revision: 2, deliveredRevision: 2 };
  assert.ok(sameReviewVersion(seen, { ...seen }));
  assert.equal(sameReviewVersion(seen, undefined), false);
  for (const delta of [{ id: 'other' }, { projectId: 'other' }, { status: 'verified' }, { status: 'acked' },
    { revision: 3, deliveredRevision: 3 }, { updatedAt: 't3' }, { createdAt: 't3' },
    { hasUnverifiedFollowUp: true }, { removedFromSource: true }]) {
    assert.equal(sameReviewVersion(seen, { ...seen, ...delta }), false, JSON.stringify(delta));
  }
});


import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
} from '../src/inspector/change-sheet-model.mjs';
import { resolveUnifiedChangeItemState as resolveServerUnifiedChangeItemState } from '../../server/src/changes.mjs';
import { canvasRoot, loadBundledModule } from './esbuild-test-helper.mjs';

const cartPage = {
  sceneId: 'cart',
  sceneTitle: '购物车',
  route: '/cart',
  device: { w: 390, h: 844 },
  serviceId: 'shop-web',
};

const checkoutButton = {
  selector: 'button.buy',
  tag: 'button',
  text: '去结算按钮',
};

const validBindings = {
  projectId: 'proj-mall',
  services: {
    'shop-web': { agentId: 'agent-mall', label: '商城 Agent', channel: 'orca', online: true },
  },
};

test('同单混排：连续属性调整合并为一项且撤销回原值自动移除，一条评论线程只计一项', () => {
  let state = createChangeSheetState({ projectId: 'proj-mall' });

  // 连续调整圆角 4 -> 8 -> 12：仅计 1 项，保留最初原值 4 与最新目标 12
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '8px' }],
  });
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '8px', after: '12px' }],
  });
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].before, '4px');
  assert.equal(state.items[0].after, '12px');

  // 撤销回原值 4px：自动移除未发草稿
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '12px', after: '4px' }],
  });
  assert.equal(state.items.length, 0);

  // 再次添加属性修改 + 一条评论线程 + 连续回复 + 扩展未来类型
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
  });
  state = syncAnnotationsIntoSheet(state, [
    {
      id: 'a-buy-count',
      scene: 'cart',
      text: '在按钮文字后显示商品件数',
      author: '阿杰',
      point: { x: 0.5, y: 0.8 },
      'x-anchor': { selector: 'button.buy', text: '去结算按钮' },
      'x-replies': [
        { id: 'r1', author: '阿杰', text: '按总件数显示，如 去结算 (2)', createdAt: '2026-12-11T10:01:00.000Z' },
      ],
    },
  ]);
  state = upsertChangeItem(state, {
    id: 'layout:cart:cta',
    kind: 'layout',
    sceneId: 'cart',
    sceneTitle: '购物车',
    route: '/cart',
    selector: 'button.buy',
    elementText: '去结算按钮',
    title: '固定底部安全间距',
    before: '16px',
    after: '24px',
  });

  const summary = deriveSheetSummary(state);
  assert.equal(summary.remaining, 3);
  const grouped = groupChangeItems(state.items);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].elements.length, 1);
  assert.equal(grouped[0].elements[0].items.length, 3);
});

test('旧 resolved 标注不擅自等同人工验收、不丢记录、也不自动误发', () => {
  let state = createChangeSheetState({ projectId: 'proj-mall' });
  state = syncAnnotationsIntoSheet(state, [
    {
      id: 'a-legacy',
      scene: 'cart',
      text: '历史备注：字体略小',
      author: '阿杰',
      status: 'resolved',
      point: { x: 0.2, y: 0.3 },
    },
    {
      id: 'a-open',
      scene: 'cart',
      text: '新需求：按钮增加件数',
      author: '阿杰',
      status: 'open',
      point: { x: 0.5, y: 0.8 },
    },
  ]);

  const legacy = state.items.find(item => item.annotationId === 'a-legacy');
  assert.equal(legacy.legacyResolved, true);
  assert.notEqual(legacy.status, CHANGE_STATUS.VERIFIED);

  const summary = deriveSheetSummary(state);
  assert.equal(summary.legacy, 1);
  assert.equal(summary.remaining, 1);

  // 仅发活跃未解决条目，绝不误发旧已处理记录
  const payload = buildAgentDeliveryPayload(state, { batchId: 'b-1' });
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].id, 'comment:a-open');

  // 旧记录仍保留在存储中（面板只展示待办，不再提供历史视图与转为待改入口）
  assert.equal(state.items.length, 2);
  assert.equal(state.items.find(item => item.id === legacy.id)?.legacyResolved, true);
});

test('交付路由保护：防连点、跨项目拒绝、缺绑定/离线保单不冒充接单、断线回滚重试', () => {
  let state = createChangeSheetState({ projectId: 'proj-mall' });
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
  });

  // 1. 跨项目拒绝
  const crossProject = beginAgentDelivery(state, {
    projectId: 'proj-other',
    bindings: validBindings,
    batchId: 'b-cross',
  });
  assert.equal(crossProject.ok, false);
  assert.equal(crossProject.reason, 'project_mismatch');

  // 2. 缺绑定或离线时保留原 pending 状态，不冒充已接单
  const offline = beginAgentDelivery(state, {
    projectId: 'proj-mall',
    bindings: {
      projectId: 'proj-mall',
      services: { 'shop-web': { agentId: 'agent-mall', label: '商城 Agent', online: false } },
    },
    batchId: 'b-offline',
  });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'offline');
  assert.equal(offline.state.items[0].status, CHANGE_STATUS.PENDING);
  assert.equal(offline.state.delivery.phase, DELIVERY_PHASE.ERROR);

  // 3. 开始派单 -> 防连点 -> 通道断线失败回滚为 pending 可重试
  const started = beginAgentDelivery(state, {
    projectId: 'proj-mall',
    bindings: validBindings,
    batchId: 'b-retry',
  });
  assert.equal(started.ok, true);
  assert.equal(started.state.delivery.inFlight, true);

  const doubleClick = beginAgentDelivery(started.state, {
    projectId: 'proj-mall',
    bindings: validBindings,
    batchId: 'b-dup',
  });
  assert.equal(doubleClick.ok, false);
  assert.equal(doubleClick.reason, 'in_flight');

  const failedAttempt = completeAgentDeliveryAttempt(started.state, {
    batchId: 'b-retry',
    ok: false,
    reason: 'channel_timeout',
    message: '本地唤醒超时',
  });
  assert.equal(failedAttempt.items[0].status, CHANGE_STATUS.PENDING);
  assert.equal(failedAttempt.delivery.inFlight, false);
  assert.equal(failedAttempt.delivery.phase, DELIVERY_PHASE.ERROR);
});

test('完整闭环：主动通知→MCP ack→report(仅到待验证)→刷新隔离→逐项验收→补评返修→迟到回报保护', () => {
  let state = createChangeSheetState({ projectId: 'proj-mall' });
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
  });
  state = syncAnnotationsIntoSheet(state, [
    {
      id: 'a-count',
      scene: 'cart',
      text: '在按钮文字后显示商品件数',
      author: '阿杰',
      point: { x: 0.5, y: 0.8 },
      'x-anchor': { selector: 'button.buy', text: '去结算按钮' },
    },
  ]);

  // 1. 主动通知发送
  const sent = beginAgentDelivery(state, {
    projectId: 'proj-mall',
    bindings: validBindings,
    batchId: 'batch-1',
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.payload.items.length, 2);
  state = completeAgentDeliveryAttempt(sent.state, { batchId: 'batch-1', ok: true });
  assert.equal(state.items.every(i => i.status === CHANGE_STATUS.NOTIFIED), true);

  // 2. MCP ack 后记为处理中
  const acked = applyAgentAck(state, {
    projectId: 'proj-mall',
    batchId: 'batch-1',
    agentId: 'agent-mall',
  });
  assert.equal(acked.ok, true);
  state = acked.state;
  assert.equal(state.items.every(i => i.status === CHANGE_STATUS.ACKED), true);

  // 3. Agent 回报完成：只到待验证 done，不可擅自 verified
  const reported = applyAgentReport(state, {
    projectId: 'proj-mall',
    batchId: 'batch-1',
    agentId: 'agent-mall',
    results: [
      { id: 'style:cart::button.buy::borderRadius', revision: 1, summary: '已更新圆角为 12px' },
      { id: 'comment:a-count', revision: 1, summary: '已调整按钮文案' },
    ],
  });
  assert.equal(reported.ok, true);
  state = reported.state;
  assert.equal(state.items.every(i => i.status === CHANGE_STATUS.DONE), true);

  // 4. 用户刷新当前页并分离未发新草稿
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'padding', label: '内边距', before: '10px', after: '14px' }],
  });
  const refreshSnap = buildRefreshAcceptanceSnapshot(state, {
    sceneId: 'cart',
    viewport: { zoom: 1, x: 0, y: 0 },
    scroll: { x: 0, y: 120 },
  });
  assert.equal(refreshSnap.suppressDraftOverlayForDelivered, true);
  assert.deepEqual(refreshSnap.unsentDraftIds, ['style:cart::button.buy::padding']);

  // 5. 第一项「圆角」人工确认已验证：剩余数减 1，且记录仍保留，自动推进到下一项
  const verified1 = markItemVerified(state, 'style:cart::button.buy::borderRadius');
  state = verified1.state;
  assert.equal(deriveSheetSummary(state).verified, 1);
  assert.equal(deriveSheetSummary(state).remaining, 2);
  assert.ok(verified1.nextItemId);

  // 6. 第二项「备注」仍缺件数：原地补评（不自动派工），然后只发新增 + 有补评的未验证返修项
  state = addSheetFollowUpReply(state, 'comment:a-count', {
    id: 'r-rework',
    author: '阿杰',
    text: '仍缺少件数，应显示去结算 (2)',
  });
  assert.equal(state.items.find(i => i.id === 'comment:a-count').revision, 2);

  // 迟到旧版本回报不得覆盖更新后的返修意见
  const staleReport = applyAgentReport(state, {
    projectId: 'proj-mall',
    batchId: 'batch-1',
    agentId: 'agent-mall',
    results: [{ id: 'comment:a-count', revision: 1, summary: '旧回报' }],
  });
  assert.equal(staleReport.ignored[0].reason, 'stale_revision');
  assert.equal(staleReport.state.items.find(i => i.id === 'comment:a-count').hasUnverifiedFollowUp, true);

  // 7. 返修交付只含新增内边距 + 有补评的备注，已验证的圆角不再发送
  const reworkDeliverables = selectDeliverableItems(state);
  assert.deepEqual(
    reworkDeliverables.map(i => i.id).sort(),
    ['comment:a-count', 'style:cart::button.buy::padding'],
  );

  // 8. 全部人工验证完成后，入口计数清零并隐藏
  state = markItemVerified(state, 'comment:a-count').state;
  state = markItemVerified(state, 'style:cart::button.buy::padding').state;
  const doneSummary = deriveSheetSummary(state);
  assert.equal(doneSummary.remaining, 0);
  assert.equal(doneSummary.shouldShowEntryPill, false);
  assert.equal(doneSummary.primaryAction, 'all_verified');
});

test('非模态修改单浮层与左下角合体胶囊按状态机渲染各阶段界面与内嵌 Agent 槽', async () => {
  const { ChangeSheetTriggerPill, UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');

  const idlePill = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, { count: 0 }));
  assert.match(idlePill, /data-testid="change-sheet-trigger"/);
  assert.match(idlePill, /agent-placeholder-circle/);
  assert.match(idlePill, /data-single-icon="true"/);
  assert.equal(/历史修改单|修改单/.test(idlePill), false);

  const historyPill = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, { count: 0, hasHistory: true }));
  assert.match(historyPill, /data-testid="change-sheet-trigger"/);
  assert.match(historyPill, /data-mode="history"/);
  assert.match(historyPill, /agent-placeholder-circle/);
  assert.equal(/历史修改单/.test(historyPill), false);

  const pillHtml = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    count: 2,
    open: true,
    hasHistory: true,
    agents: [{ agentId: 'claude-1', agentType: 'claude-code', name: 'Claude Code', canWake: true }],
  }));
  assert.match(pillHtml, /data-mode="changes"/);
  assert.match(pillHtml, /2 项修改/);
  assert.match(pillHtml, /data-agent-brand="claude"/);

  let state = createChangeSheetState({ projectId: 'proj-mall' });
  state = upsertStyleChanges(state, {
    page: cartPage,
    element: checkoutButton,
    changes: [{ prop: 'borderRadius', label: '圆角', before: '4px', after: '12px' }],
  });
  state = syncAnnotationsIntoSheet(state, [
    { id: 'a-count', scene: 'cart', text: '在按钮文字后显示商品件数', author: '阿杰', point: { x: 0.5, y: 0.8 } },
  ]);

  const draftHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    open: true,
    agents: [],
    connectGuideOpen: true,
  }));
  assert.match(draftHtml, /data-testid="change-sheet-add-agent"/, '无已连接 Agent 时底部展示圆形 + 添加入口');
  assert.doesNotMatch(draftHtml, /通知修改|通知返修|清空未发送样式/);
  assert.match(draftHtml, /4px/);
  assert.match(draftHtml, /12px/);
  assert.match(draftHtml, /在按钮文字后显示商品件数/);
  assert.doesNotMatch(draftHtml, /data-testid="agent-connect-trigger"/);
  assert.doesNotMatch(draftHtml, /data-testid="agent-connect-guide"/);
  assert.doesNotMatch(draftHtml, /点击复制提示词/);
  assert.doesNotMatch(draftHtml, /data-testid="copy-connect-command"/);
  assert.equal(/发送给：/.test(draftHtml), false, '分段切换行右侧不得出现多余「发送给：」文字');
  assert.doesNotMatch(draftHtml, /<header class="ui-panel-header"[\s\S]*(?:待办|已清零)[\s\S]*<\/header>/);
  assert.doesNotMatch(draftHtml, /change-sheet-weak-badge|待发送/);

  const multiAgentHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    open: true,
    agents: [
      { agentId: 'claude-1', agentType: 'claude-code', name: 'Claude', sessionTitle: '样式重构', boundSceneTitles: ['购物车'], canWake: true },
      { agentId: 'codex-1', agentType: 'codex', name: 'Codex', sessionTitle: '接口联调', canWake: true },
    ],
    selectedTargetAgentId: 'codex-1',
    connectGuideOpen: true,
  }));
  assert.match(multiAgentHtml, /data-testid="change-sheet-agent-strip"/);
  assert.match(multiAgentHtml, /data-testid="change-sheet-agent-send"[^>]*data-agent-target="codex-1"[^>]*data-target-selected="true"/);
  assert.match(multiAgentHtml, /aria-label="样式重构 · 购物车"/);
  assert.equal(/agent-connect-trigger/.test(multiAgentHtml), false, '已连接 Agent 时应隐藏未连接虚线按钮');

  // 模拟 Agent 改完待验收态
  const sent = beginAgentDelivery(state, { projectId: 'proj-mall', bindings: validBindings, batchId: 'b-ui' });
  state = applyAgentReport(sent.state, {
    projectId: 'proj-mall',
    batchId: 'b-ui',
    agentId: 'agent-mall',
    results: [
      { id: 'style:cart::button.buy::borderRadius', revision: 1 },
      { id: 'comment:a-count', revision: 1 },
    ],
  }).state;
  const verifyHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, { state, open: true }));
  assert.match(verifyHtml, /刷新验收/);
  assert.match(verifyHtml, /data-change-item-more="style:cart::button\.buy::borderRadius"/);
  assert.match(verifyHtml, /data-change-item-more="comment:a-count"/);
  assert.doesNotMatch(verifyHtml, /ui-verify-button/);

  // 补评后底部仍直接展示横向 Agent 直发条（无旧「通知返修」按钮）
  state = addSheetFollowUpReply(state, 'comment:a-count', { id: 'r-2', text: '仍然没显示件数' });
  const reworkHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    open: true,
    agents: [{ agentId: 'claude-1', agentType: 'claude-code', name: 'Claude', canWake: true }],
  }));
  assert.match(reworkHtml, /data-testid="change-sheet-agent-send"/);
  assert.doesNotMatch(reworkHtml, /通知返修/);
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

  // StyleInspector：「交给 Agent」图标按钮（无状态说明文字）仅当当前选中元素有待发送更改时启用
  const { StyleInspector } = await loadBundledModule('src/inspector/style-inspector.jsx');
  const baseStyles = {
    frame: { documentKey: 'cart::/' },
    element: { selector: '#buy', tag: 'button', text: '去结算', label: '去结算', styles: {} },
    selectedPage: { sceneId: 'cart', route: '/', serviceId: 'shop-web' },
    refreshed: false,
    drafts: new Map(),
    edit: () => {},
    restore: () => {},
    reapply: () => {},
  };
  const enabledInspector = renderToStaticMarkup(React.createElement(StyleInspector, {
    styles: baseStyles,
    changeItems: [pendingItem, queuedItem],
    onDirectDispatch: () => {},
  }));
  const disabledInspector = renderToStaticMarkup(React.createElement(StyleInspector, {
    styles: { ...baseStyles, element: { selector: '#other', tag: 'div', text: '其他', label: '其他', styles: {} } },
    changeItems: [pendingItem, queuedItem],
    onDirectDispatch: () => {},
  }));
  assert.match(enabledInspector, /data-testid="inspector-direct-dispatch"/);
  assert.match(enabledInspector, /aria-label="交给 Agent"/);
  assert.doesNotMatch(enabledInspector, /data-testid="inspector-direct-dispatch"[^>]*aria-disabled="true"/);
  assert.match(disabledInspector, /data-testid="inspector-direct-dispatch"[^>]*aria-disabled="true"/);

  const brandedInspector = renderToStaticMarkup(React.createElement(StyleInspector, {
    styles: baseStyles,
    changeItems: [pendingItem, queuedItem],
    targetAgent: { agentId: 'orca-claude', name: 'claude-code', brand: 'claude', brandLabel: 'Claude', displayName: 'Claude', canWake: true },
    onDirectDispatch: () => {},
  }));
  assert.match(brandedInspector, /data-testid="inspector-direct-dispatch"[^>]*data-target-agent-brand="claude"/);
  assert.match(brandedInspector, /class="agent-target-icon"[^>]*data-agent-brand="claude"[^>]*><svg class="agent-brand-svg"/);

  const { resolveDispatchTargetAgent } = await import('../src/agents/agent-target.mjs');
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

test('#71 useChangeSheet 支持连发排队（isDirect 不被 waiting 阻塞）与 ETag 冲突自动重试撤回', async t => {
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

test('#71 S6 UnifiedStateBadge 使用 role="img" 与 aria-label（无可见文字），内部 SVG 保持 aria-hidden', async () => {
  const { UnifiedStateBadge } = await loadBundledModule('src/inspector/change-state-badge.jsx');
  const batchesById = new Map([
    ['b-q', { batchId: 'b-q', status: 'notified', agentId: 'codex-1', agentLabel: 'Codex' }],
    ['b-p', { batchId: 'b-p', status: 'acked', agentId: 'claude-1', agentLabel: 'Claude' }],
    ['b-d', { batchId: 'b-d', status: 'done', agentId: 'claude-1', agentLabel: 'Claude' }],
  ]);
  const agentsById = new Map([
    ['claude-1', { agentId: 'claude-1', label: 'Claude', brand: 'claude', color: '#D97706' }],
  ]);

  const cases = [
    {
      expectedLabel: '排队中',
      item: resolveUnifiedChangeItemState(
        { id: 'comment:q', kind: 'comment', sceneId: 'cart', status: 'notified', activeBatchId: 'b-q' },
        { batchesById, agentsById },
      ),
    },
    {
      expectedLabel: '处理中',
      item: resolveUnifiedChangeItemState(
        { id: 'comment:p', kind: 'comment', sceneId: 'cart', status: 'acked', activeBatchId: 'b-p' },
        { batchesById, agentsById },
      ),
    },
    {
      expectedLabel: '待验证',
      item: resolveUnifiedChangeItemState(
        { id: 'comment:d', kind: 'comment', sceneId: 'cart', status: 'done', revision: 1, deliveredRevision: 1, activeBatchId: 'b-d' },
        { batchesById, agentsById },
      ),
    },
  ];

  for (const { item, expectedLabel } of cases) {
    const html = renderToStaticMarkup(React.createElement(UnifiedStateBadge, { item }));
    assert.match(html, new RegExp(`^<span[^>]*role="img"[^>]*aria-label="${expectedLabel}"`));
    assert.doesNotMatch(html, /^<span[^>]*aria-hidden="true"/);
    assert.match(html, /<svg[^>]*aria-hidden="true"/);
    const textOnly = html.replace(/<[^>]+>/g, '').trim();
    assert.equal(textOnly, '', '徽章不应渲染任何可见文字');
  }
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

test('返修 #5/#8/#9/#10：修改意图默认折叠且样式卡统一复用极简列表风格与 hover 浮现操作', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const css = readFileSync(path.join(canvasRoot, 'src/inspector/unified-change-sheet.css'), 'utf8');
  const reviewCss = readFileSync(new URL('../src/review/review-inline.css', import.meta.url), 'utf8');
  assert.match(css, /\.change-sheet-footer-actions\s*\{[^}]*flex-direction:\s*row/);
  assert.match(reviewCss, /\.comment-entry-actions--hover\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none/);
  assert.match(reviewCss, /\.comment-entry-card:is\(:hover,\s*:focus-within,\s*\[data-actions-open="true"\]\)\s+\.comment-entry-actions--hover\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto/);

  // 属性项复用评论卡片且简化展示，不堆砌「补充修改意图」与结果摘要
  const simplifiedHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({
      projectId: 'proj-mall',
      items: [{
        id: 'style:home::#hero-btn::padding',
        kind: 'style',
        sceneId: 'home',
        sceneTitle: '首页',
        route: '/',
        selector: '#hero-btn',
        elementText: '配送方式 快递到家 预计两天内送达 免运费 门店自提',
        prop: 'padding',
        label: '内边距',
        before: '14px',
        after: '8px',
        agentSummary: '已完成：配送方式页第一个卡片内边距调整',
        status: 'pending',
      }],
    }),
    open: true,
  }));
  assert.match(simplifiedHtml, /comment-entry-card/);
  assert.match(simplifiedHtml, /配送方式 快递到家 预计… · 内边距 14px → 8px/);
  assert.doesNotMatch(simplifiedHtml, /style-intent-toggle|补充修改意图|结果摘要/);
});

test('#71 合并头部（仅待办/历史 + 右侧 Agent 与关闭）与面板/列表/高度动效接入', async () => {
  const { readFileSync } = await import('node:fs');
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({
      projectId: 'proj-mall',
      items: [{
        id: 'style:home::#hero-btn::color',
        kind: 'style',
        sceneId: 'home',
        sceneTitle: '首页',
        route: '/',
        selector: '#hero-btn',
        elementText: '主按钮',
        prop: 'color',
        label: '文字颜色',
        before: '#111',
        after: '#222',
        status: 'pending',
      }],
    }),
    agents: [{ agentId: 'claude-1', name: 'Claude Code', brand: 'claude', color: '#D97757', status: 'idle' }],
    onClose: () => {},
  }));
  // #133：头部仅显示静态标题「修改单」，不再放置 Agent 头像堆叠；可清空时「清空内容」图标按钮位于关闭按钮左侧
  const htmlWithClear = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({
      projectId: 'proj-mall',
      items: [{
        id: 'style:home::#hero-btn::color',
        kind: 'style',
        sceneId: 'home',
        sceneTitle: '首页',
        route: '/',
        selector: '#hero-btn',
        elementText: '主按钮',
        prop: 'color',
        label: '文字颜色',
        before: '#111',
        after: '#222',
        status: 'pending',
      }],
    }),
    styles: { drafts: new Map([['home', []]]) },
    agents: [{ agentId: 'claude-1', name: 'Claude Code', brand: 'claude', color: '#D97757', status: 'idle', canWake: true }],
    onClose: () => {},
  }));
  assert.doesNotMatch(html, /data-value="all"/);
  assert.doesNotMatch(html, /change-sheet-agent-slot/, '顶部标题栏不再放置 Agent 头像堆叠');
  assert.match(html, /<header[^>]*class="ui-panel-header change-sheet-header"/);
  assert.match(htmlWithClear, /<header[^>]*change-sheet-header[\s\S]*<h2 class="ui-panel-title"[^>]*>修改单<\/h2>[\s\S]*data-testid="change-sheet-clear-btn"[\s\S]*aria-label="关闭"[\s\S]*<\/header>/);
  assert.doesNotMatch(htmlWithClear, /<footer[\s\S]*清空未发送样式[\s\S]*<\/footer>/);
  assert.match(htmlWithClear, /<footer[\s\S]*data-testid="change-sheet-agent-strip"[\s\S]*data-testid="change-sheet-agent-send"[\s\S]*<\/footer>/);
  assert.doesNotMatch(html, /待办|历史/);
  // 列表项与折叠区走项目统一 Motion 原语
  assert.match(html, /data-motion-presence="row"/);
  assert.match(html, /data-motion-collapse=""/);
  assert.match(html, /class="change-sheet-scroll-inner"/);

  const motionCss = readFileSync(new URL('../src/ui/motion/motion.css', import.meta.url), 'utf8');
  assert.match(motionCss, /\[data-motion-presence="sheet"\][\s\S]*transform-origin:\s*right center/);

  // #133：修改单不保留复制连接提示词引导、无直接发 Agent 评论入口、选中支持取消选中，条目删除与完成按钮在 change-sheet-row 中承载
  const sheetSrc = readFileSync(new URL('../src/inspector/unified-change-sheet.jsx', import.meta.url), 'utf8');
  const rowSrc = readFileSync(new URL('../src/inspector/change-sheet-row.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(sheetSrc, /agent-connect-guide|点击复制提示词/, '修改单不再保留复制连接提示词入口');
  assert.doesNotMatch(rowSrc, /onDirectSubmit=/, '修改单评论输入条不得保留直接发 Agent 入口');
  const workspaceSrc = readFileSync(new URL('../src/workspace.jsx', import.meta.url), 'utf8');
  assert.match(workspaceSrc, /function clearSelectedChangeItem\(\)[\s\S]*changeSheet\.selectItem\(null\)[\s\S]*clearSelection/);
  assert.match(workspaceSrc, /dismissExpanded:\s*\(\)\s*=>\s*clearSelectedChangeItem\(\)/);
  assert.match(rowSrc, /data-change-item-complete=\{item\.id\}/);
  assert.match(rowSrc, /pinnedActions=\{completeAction\}/);
  assert.match(rowSrc, /onDeleteStyleItem[\s\S]*onDeleteCommentItem/);

  // 待办评论与属性条目均在外部直接渲染 ✓ 一键完结按钮（不藏进 ... 菜单），... 菜单保留评论/删除等操作
  const pendingActionsHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({
      projectId: 'proj-mall',
      items: [
        {
          id: 'style:home::#hero-btn::color',
          kind: 'style',
          sceneId: 'home',
          sceneTitle: '首页',
          route: '/',
          selector: '#hero-btn',
          elementText: '主按钮',
          prop: 'color',
          label: '文字颜色',
          before: '#111',
          after: '#222',
          status: 'pending',
        },
        {
          id: 'comment:c-1',
          kind: 'comment',
          annotationId: 'c-1',
          sceneId: 'home',
          sceneTitle: '首页',
          route: '/',
          selector: '#hero-btn',
          elementText: '主按钮',
          text: '按钮文字再醒目一点',
          status: 'pending',
          deliveredRevision: 1,
          revision: 2,
        },
      ],
    }),
    open: true,
    onCompleteItem: () => {},
    onDeleteStyleItem: () => {},
    onDeleteCommentItem: () => {},
  }));
  assert.match(pendingActionsHtml, /data-change-item-complete="style:home::#hero-btn::color"/);
  assert.match(pendingActionsHtml, /data-change-item-complete="comment:c-1"/);
  assert.match(pendingActionsHtml, /comment-entry-actions--hover[\s\S]*data-change-item-more="style:home::#hero-btn::color"[\s\S]*comment-entry-actions--pinned[\s\S]*data-change-item-complete="style:home::#hero-btn::color"/);
  assert.match(pendingActionsHtml, /comment-entry-actions--hover[\s\S]*data-change-item-more="comment:c-1"[\s\S]*comment-entry-actions--pinned[\s\S]*data-change-item-complete="comment:c-1"/);

  // #133：未连接 Agent 时底部展示圆形 + 添加入口（不再保留旧的「复制给Agent」按钮）
  const emptyAgentHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({
      projectId: 'proj-mall',
      items: [{
        id: 'style:home::#hero-btn::color',
        kind: 'style',
        sceneId: 'home',
        sceneTitle: '首页',
        route: '/',
        selector: '#hero-btn',
        elementText: '主按钮',
        prop: 'color',
        label: '文字颜色',
        before: '#111',
        after: '#222',
        status: 'pending',
      }],
    }),
    targetMode: 'copy',
    agents: [],
  }));
  assert.match(emptyAgentHtml, /data-testid="change-sheet-add-agent"/);
  assert.doesNotMatch(emptyAgentHtml, /复制给Agent|复制说明/);

  // #133：未连接 Agent 时修改单不再展示旧的复制提示词连接引导
  const noGuideHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({ projectId: 'proj-mall', items: [] }),
    open: true,
    agents: [],
  }));
  assert.doesNotMatch(noGuideHtml, /data-testid="agent-connect-guide"/);

  // #105 阶段3：处于 notified/acked 状态的条目渲染手动「标记已处理」入口
  const stuckHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({
      projectId: 'proj-mall',
      items: [{
        id: 'comment:stuck-1',
        kind: 'comment',
        sceneId: 'home',
        sceneTitle: '首页',
        annotationId: 'stuck-1',
        text: '卡住的评论',
        status: 'notified',
        revision: 1,
      }],
    }),
    open: true,
    onMarkHandled: () => {},
  }));
  assert.match(stuckHtml, /data-change-item-mark-handled="comment:stuck-1"/);
});

test('修改单只展示待办：待办清空时显示空状态，不落到已验收旧记录', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  const state = createChangeSheetState({
    projectId: 'proj-mall',
    items: [{
      id: 'comment:verified-122',
      kind: 'comment',
      annotationId: 'verified-122',
      sceneId: 'cart',
      sceneTitle: '购物车',
      route: '/cart',
      elementText: '页面标注',
      text: '已验收的旧评论文案',
      author: '阿杰',
      status: CHANGE_STATUS.VERIFIED,
      createdAt: '2026-12-13T10:00:00.000Z',
      updatedAt: '2026-12-13T12:00:00.000Z',
    }],
  });
  const html = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state,
    open: true,
    authorProfile: { name: 'Jee' },
    onChangeAuthorName: () => {},
  }));

  assert.match(html, /<h2 class="ui-panel-title"[^>]*>修改单<\/h2>/);
  assert.doesNotMatch(html, /待办|历史/);
  assert.match(html, /当前项目暂无待改项。/);
  assert.doesNotMatch(html, /已验收的旧评论文案/);
  assert.doesNotMatch(html, /data-change-item-id=/);
});

test('#133 独立修改单显隐边界：仅保留未发送评论/样式与直发失败/超时回退条目，正常直发条目不显示', async () => {
  const { selectChangeSheetBacklogItems, shouldShowChangeSheetEntry } = await import('../src/inspector/change-sheet-visibility.mjs');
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

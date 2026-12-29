import assert from 'node:assert/strict';
import path from 'node:path';
import { distCssDeclarations, distCssHasRule } from '../helpers/dist-css-contract.mjs';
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

test('[撤销] 同单混排：连续属性调整合并为一项且撤销回原值自动移除，一条评论线程只计一项', () => {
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

test('[隔离] 交付路由保护：防连点、跨项目拒绝、缺绑定/离线保单不冒充接单、断线回滚重试', () => {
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

test('[隔离] 完整闭环：主动通知→MCP ack→report(仅到待验证)→刷新隔离→逐项验收→补评返修→迟到回报保护', () => {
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
  assert.match(multiAgentHtml, /data-testid="change-sheet-session-trigger"[^>]*data-target-agent-id="codex-1"/);
  assert.match(multiAgentHtml, /data-testid="change-sheet-agent-send"[^>]*data-agent-target="codex-1"/);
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


test('返修 #5/#8/#9/#10：修改意图默认折叠且样式卡统一复用极简列表风格与 hover 浮现操作', async () => {
  const { UnifiedChangeSheet } = await loadBundledModule('src/inspector/unified-change-sheet.jsx');
  assert.equal(distCssDeclarations('.change-sheet-footer-actions').get('flex-direction'), 'row');
  const hoverActions = distCssDeclarations('.comment-entry-actions--hover');
  assert.equal(hoverActions.get('opacity'), '0');
  assert.equal(hoverActions.get('pointer-events'), 'none');
  assert.ok(distCssHasRule(/\.comment-entry-card:is\(:hover,:focus-within,\[data-actions-open=true\]\)\s+\.comment-entry-actions--hover/, /opacity:1;pointer-events:auto/));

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

  assert.equal(distCssDeclarations('[data-motion-presence="sheet"]').get('transform-origin'), 'right center');

  // #133：修改单不保留复制连接提示词引导、无直接发 Agent 评论入口；条目删除与完成按钮在 change-sheet-row 中承载
  const { ChangeItemRow } = await loadBundledModule('src/inspector/change-sheet-row.jsx');
  const { findElements, mountHook } = await import('../helpers/react-hook-harness.mjs');
  const commentRowProps = {
    item: {
      id: 'comment:c-direct',
      kind: 'comment',
      annotationId: 'c-direct',
      sceneId: 'home',
      sceneTitle: '首页',
      route: '/',
      text: '确认不直发',
      status: 'pending',
      deliveredRevision: 1,
      revision: 2,
    },
    onAddReply: () => Promise.resolve(true),
    onCompleteItem: () => {},
    onDeleteCommentItem: () => {},
  };
  const commentRowHook = mountHook(ChangeItemRow, [commentRowProps]);
  const replyMenuItem = (commentRowHook.result?.props?.menuItems ?? []).find(item => item.id === 'reply');
  assert.ok(replyMenuItem, '待办评论条目应提供「评论」菜单项');
  replyMenuItem.onClick();
  commentRowHook.render([commentRowProps]);
  const composerEls = findElements(commentRowHook.result?.props?.footer, el => el?.props?.testId === 'change-sheet-reply-composer');
  assert.equal(composerEls.length, 1);
  assert.equal(composerEls[0].props.onDirectSubmit, undefined, '修改单评论输入条不得保留直接发 Agent 入口');
  commentRowHook.unmount();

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
  assert.doesNotMatch(pendingActionsHtml, /agent-connect-guide|点击复制提示词/, '修改单不再保留复制连接提示词入口');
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

  // 待办清空时显示空状态，不落到已验收旧记录
  const emptyHtml = renderToStaticMarkup(React.createElement(UnifiedChangeSheet, {
    state: createChangeSheetState({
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
    }),
    open: true,
    authorProfile: { name: 'Jee' },
    onChangeAuthorName: () => {},
  }));
  assert.match(emptyHtml, /当前项目暂无待改项。/);
  assert.doesNotMatch(emptyHtml, /已验收的旧评论文案/);
  assert.doesNotMatch(emptyHtml, /data-change-item-id=/);
});


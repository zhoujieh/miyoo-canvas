import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentAvatarInitial,
  formatAgentSessionLabels,
  formatChangeSheetCopyText,
  mergeConnectedAndPresence,
  resolveAgentBrand,
  resolveDispatchTargetAgent,
  selectChangeSheetTarget,
} from '../../src/agents/agent-target.mjs';

test('[业务] selectChangeSheetTarget 按优先级自动选人：正在处理 > 上次处理 > 唯一连接 > 点选 > 复制说明', () => {
  const a1 = { agentId: 'a1', name: 'Claude', canWake: true, working: true, boardId: 'b1', sceneId: 's1' };
  const a2 = { agentId: 'a2', name: 'Antigravity', canWake: true, working: false, lastBoardId: 'b2', lastSceneId: 's2' };
  const a3 = { agentId: 'a3', name: 'Gemini', canWake: true, working: false };

  // 1) 正在处理该画板
  assert.equal(selectChangeSheetTarget({
    agents: [a1, a2],
    items: [{ sceneId: 's1', boardId: 'b1' }],
  }).agentId, 'a1');

  // 2) 上次处理该画板
  assert.equal(selectChangeSheetTarget({
    agents: [a1, a2],
    items: [{ sceneId: 's2', boardId: 'b2' }],
  }).agentId, 'a2');

  // 3) 唯一连接的
  assert.equal(selectChangeSheetTarget({
    agents: [a3],
    items: [{ sceneId: 's9' }],
  }).agentId, 'a3');

  // 4) 多人连接且都对不上 -> 弹出头像点选
  const pick = selectChangeSheetTarget({
    agents: [a1, a2, a3],
    items: [{ sceneId: 's9' }],
  });
  assert.equal(pick.mode, 'pick');
  assert.equal(pick.candidates.length, 3);

  // 5) 无可唤醒 Agent 且无手写绑定 -> 复制修改说明
  assert.equal(selectChangeSheetTarget({
    agents: [],
    items: [{ sceneId: 's1' }],
    bindingSummary: { bound: false },
  }).mode, 'copy');

  // 6) 保留手写 agentBindings 兼容
  assert.equal(selectChangeSheetTarget({
    agents: [],
    items: [{ sceneId: 's1' }],
    bindingSummary: { bound: true },
  }).mode, 'legacy_binding');
});

test('[业务] mergeConnectedAndPresence 合并连接登记与在场光标状态，并保留 sessionTitle', () => {
  const merged = mergeConnectedAndPresence(
    [{ agentId: 'a1', agentType: 'claude-code', name: 'claude-code', sessionTitle: '修复样式', canWake: true }],
    [
      { agentId: 'a1', name: 'claude-code', boardId: 'b1', action: 'editing' },
      { agentId: 'a2', name: 'Cursor', boardId: 'b2', action: 'idle' },
    ],
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].working, true);
  assert.equal(merged[0].canWake, true);
  assert.equal(merged[0].boardId, 'b1');
  assert.equal(merged[0].sessionTitle, '修复样式');
  assert.equal(merged[1].working, false);
  assert.equal(merged[1].canWake, false);
  assert.equal(merged[1].sessionTitle, null);
});

test('[业务] agentAvatarInitial 提取首字母与 formatChangeSheetCopyText 生成完整说明', () => {
  assert.equal(agentAvatarInitial({ agentType: 'claude-code' }), 'C');
  assert.equal(agentAvatarInitial({ agentType: 'antigravity' }), 'A');
  assert.equal(agentAvatarInitial({ name: 'gemini' }), 'G');

  const text = formatChangeSheetCopyText({
    projectName: '演示商城',
    projectId: 'demo-shop-1234',
    items: [
      { kind: 'style', sceneId: 's1', sceneTitle: '结算页', route: '/checkout', selector: '.pay', label: '背景色', before: '#000', after: '#111', status: 'pending' },
      { kind: 'style', sceneId: 's1', sceneTitle: '结算页', route: '/checkout', selector: '.card', label: '圆角', before: '8px', after: '16px', scopeMode: 'rule', ruleSelector: '.card', affectedCount: 4, affectedScenes: ['s1', 's2'], note: '只改这一个', status: 'pending' },
      { kind: 'comment', sceneId: 's1', sceneTitle: '结算页', route: '/checkout', elementText: '提交按钮', text: '圆角改大一点', status: 'pending' },
      { kind: 'style', sceneId: 's1', status: 'verified' },
    ],
  });
  assert.match(text, /演示商城/);
  assert.match(text, /共有 3 项待修改/);
  assert.match(text, /背景色 #000 → #111/);
  assert.match(text, /改共享源头（组件\/样式类\/设计变量，勿硬写元素；若备注\/说明要求只改这一个，以说明为准），命中规则：\.card，受影响个数：4，涉及画板：s1、s2；说明：只改这一个/);
  assert.match(text, /圆角改大一点/);
});

test('[业务] Issue #95: formatAgentSessionLabels 区分同品牌多会话并清洗保留 sessionTitle', () => {
  const longTitle = 'A'.repeat(70);
  const labeled = formatAgentSessionLabels([
    { agentId: 'orca-1', agentType: 'claude-code', name: 'Claude Code', sessionTitle: '  修复\u0000头像裁切  ', boardTitle: '确认订单' },
    { agentId: 'orca-2', agentType: 'Claude Desktop', name: 'claude-desktop', sessionTitle: longTitle, lastBoardTitle: '购物车有商品' },
    { agentId: 'orca-3', name: 'Gemini', lastSceneTitle: '支付页' },
    { agentId: 'orca-4', agentType: 'codex-cli', name: 'OpenAI Codex' },
    { agentId: 'orca-5', agentType: 'my-custom-agent', name: 'CustomBot\u0000' },
  ]);
  assert.deepEqual(labeled.map(item => [item.brand, item.brandLabel, item.displayName, item.sessionIndex, item.sessionTitle, item.activeTarget, item.recentTarget]), [
    ['claude', 'Claude', 'Claude #1', 1, '修复 头像裁切', '确认订单', null],
    ['claude', 'Claude', 'Claude #2', 2, 'A'.repeat(60), null, '购物车有商品'],
    [null, 'Gemini', 'Gemini', null, null, null, '支付页'],
    ['codex', 'Codex', 'Codex', null, null, null, null],
    [null, 'my-custom-agent', 'my-custom-agent', null, null, null, null],
  ]);

  assert.deepEqual(resolveAgentBrand({ name: 'Gemini' }), { brand: null, label: 'Gemini' });
  assert.equal(agentAvatarInitial({ name: 'Gemini' }), 'G');
  assert.deepEqual(resolveAgentBrand({ name: 'antigravity' }), { brand: 'antigravity', label: 'Antigravity' });
  assert.deepEqual(resolveAgentBrand({ clientInfo: { name: 'agy' } }), { brand: 'antigravity', label: 'Antigravity' });
  assert.deepEqual(resolveAgentBrand({ name: 'Cursor' }), { brand: 'cursor', label: 'Cursor' });
  assert.deepEqual(resolveAgentBrand({ agentType: 'github-copilot' }), { brand: 'copilot', label: 'Copilot' });
  assert.deepEqual(resolveAgentBrand({ agentId: 'unknown-1' }), { brand: null, label: 'unknown-1' });
});

test('[持久化] selectChangeSheetTarget 支持持久化 boardOwners 与多画板 recentBoardIds 自动路由', () => {
  const a1 = { agentId: 'orca-111', name: 'Claude', canWake: true, lastBoardId: 'other-board', recentBoardIds: ['other-board', 'board-legacy'] };
  const a2 = { agentId: 'orca-222', name: 'Antigravity', canWake: true, lastBoardId: 'board-z' };

  // 1) 服务重启或重连后依据持久化 boardOwners 自动命中原负责 Agent
  const ownerHit = selectChangeSheetTarget({
    agents: [
      { agentId: 'orca-111', name: 'Claude', canWake: true },
      { agentId: 'orca-222', name: 'Antigravity', canWake: true },
    ],
    items: [{ sceneId: 'flow-1', boardId: 'board-1' }],
    boardOwners: { 'flow-1': { agentId: 'orca-222', batchId: 'b1' } },
  });
  assert.equal(ownerHit.mode, 'auto');
  assert.equal(ownerHit.agentId, 'orca-222');

  // 2) 多画板历史 recentBoardIds（lastBoardId 已切去别的画板）仍能命中
  const recentHit = selectChangeSheetTarget({
    agents: [a1, a2],
    items: [{ sceneId: 'board-legacy', boardId: 'board-legacy' }],
  });
  assert.equal(recentHit.mode, 'auto');
  assert.equal(recentHit.agentId, 'orca-111');
});

test('[业务] 建议3: 显式手写画板/服务绑定优先于自动选人，defaultAgent 仅在无连接会话时回落', () => {
  const dyn = { agentId: 'orca-dyn', name: 'Claude', canWake: true };
  assert.equal(selectChangeSheetTarget({
    agents: [dyn],
    items: [{ sceneId: 'cart-ready' }],
    bindingSummary: { bound: true, explicit: true, agentId: 'agent-cart' },
  }).mode, 'legacy_binding');

  assert.equal(selectChangeSheetTarget({
    agents: [dyn],
    items: [{ sceneId: 'cart-ready' }],
    bindingSummary: { bound: false, explicit: false, explicitConflict: true },
  }).mode, 'legacy_binding');

  const autoRes = selectChangeSheetTarget({
    agents: [dyn],
    items: [{ sceneId: 'cart-empty' }],
    bindingSummary: { bound: true, explicit: false, agentId: 'agent-default' },
  });
  assert.equal(autoRes.mode, 'auto');
  assert.equal(autoRes.agentId, 'orca-dyn');
});

test('[持久化] resolveDispatchTargetAgent 透传 groupOf 后按当前画板所属场景自动命中绑定会话', () => {
  const agents = [
    { agentId: 'orca-flow', name: 'MiYoo · 购物主流程', canWake: true, groupIds: ['grp-shop'] },
    { agentId: 'orca-edge', name: 'MiYoo · 异常与边界', canWake: true, groupIds: ['grp-edge'] },
  ];
  const groupOf = boardId => (boardId === 'long-text' ? 'grp-edge' : 'grp-shop');

  const hitEdge = resolveDispatchTargetAgent({
    agents,
    sceneId: 'long-text',
    boardId: 'long-text',
    groupOf,
  });
  assert.equal(hitEdge?.agentId, 'orca-edge');

  const hitShop = resolveDispatchTargetAgent({
    agents,
    sceneId: 'shop-home',
    boardId: 'shop-home',
    groupOf,
  });
  assert.equal(hitShop?.agentId, 'orca-flow');
});

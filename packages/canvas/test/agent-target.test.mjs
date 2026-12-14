import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentAvatarInitial,
  formatAgentSessionLabels,
  formatChangeSheetCopyText,
  mergeConnectedAndPresence,
  selectChangeSheetTarget,
} from '../src/agents/agent-target.mjs';

test('selectChangeSheetTarget 按优先级自动选人：正在处理 > 上次处理 > 唯一连接 > 点选 > 复制说明', () => {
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

test('mergeConnectedAndPresence 合并连接登记与在场光标状态', () => {
  const merged = mergeConnectedAndPresence(
    [{ agentId: 'a1', agentType: 'claude-code', name: 'claude-code', canWake: true }],
    [
      { agentId: 'a1', name: 'claude-code', boardId: 'b1', action: 'editing' },
      { agentId: 'a2', name: 'Cursor', boardId: 'b2', action: 'idle' },
    ],
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].working, true);
  assert.equal(merged[0].canWake, true);
  assert.equal(merged[0].boardId, 'b1');
  assert.equal(merged[1].working, false);
  assert.equal(merged[1].canWake, false);
});

test('agentAvatarInitial 提取首字母与 formatChangeSheetCopyText 生成完整说明', () => {
  assert.equal(agentAvatarInitial({ agentType: 'claude-code' }), 'C');
  assert.equal(agentAvatarInitial({ agentType: 'antigravity' }), 'A');
  assert.equal(agentAvatarInitial({ name: 'gemini' }), 'G');

  const text = formatChangeSheetCopyText({
    projectName: '演示商城',
    projectId: 'demo-shop-1234',
    items: [
      { kind: 'style', sceneId: 's1', sceneTitle: '结算页', route: '/checkout', selector: '.pay', label: '背景色', before: '#000', after: '#111', status: 'pending' },
      { kind: 'comment', sceneId: 's1', sceneTitle: '结算页', route: '/checkout', elementText: '提交按钮', text: '圆角改大一点', status: 'pending' },
      { kind: 'style', sceneId: 's1', status: 'verified' },
    ],
  });
  assert.match(text, /演示商城/);
  assert.match(text, /共有 2 项待修改/);
  assert.match(text, /背景色 #000 → #111/);
  assert.match(text, /圆角改大一点/);
});

test('建议2: formatAgentSessionLabels 区分同名多会话并附带当前与最近画板', () => {
  const labeled = formatAgentSessionLabels([
    { agentId: 'orca-1', name: 'Claude Code', boardTitle: '确认订单' },
    { agentId: 'orca-2', name: 'Claude Code', lastBoardTitle: '购物车有商品' },
    { agentId: 'orca-3', name: 'Gemini', lastSceneTitle: '支付页' },
  ]);
  assert.deepEqual(labeled.map(item => [item.displayName, item.sessionIndex, item.activeTarget, item.recentTarget]), [
    ['Claude Code #1', 1, '确认订单', null],
    ['Claude Code #2', 2, null, '购物车有商品'],
    ['Gemini', null, null, '支付页'],
  ]);
});

test('建议3: 显式手写画板/服务绑定优先于自动选人，defaultAgent 仅在无连接会话时回落', () => {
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

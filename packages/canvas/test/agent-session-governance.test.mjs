import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { selectChangeSheetTarget } from '../src/agents/agent-target.mjs';
import {
  CHANGE_STATUS,
  UNIFIED_CHANGE_STATE,
  canVerifyItem,
  resolveUnifiedChangeItemState,
} from '../src/inspector/change-sheet-model.mjs';
import { loadBundledModule } from './esbuild-test-helper.mjs';

test('#129 前端分组绑定路由、跨分组拆批、replied 待验收态与直发光效（不伪造光标）', async () => {
  const agents = [
    { agentId: 'orca-a', name: 'Claude', canWake: true, connectionMode: 'mcp', groupIds: ['grp-home'] },
    { agentId: 'orca-b', name: 'Codex', canWake: true, connectionMode: 'orca-direct', groupIds: ['grp-checkout'] },
  ];
  const groupMap = new Map([['home', 'grp-home'], ['pay', 'grp-checkout']]);
  const groupOf = id => groupMap.get(id) ?? null;

  const singleGroup = selectChangeSheetTarget({
    agents,
    items: [{ id: 'i1', sceneId: 'home' }],
    groupOf,
  });
  assert.equal(singleGroup.mode, 'auto');
  assert.equal(singleGroup.agentId, 'orca-a');

  const crossGroup = selectChangeSheetTarget({
    agents,
    items: [{ id: 'i1', sceneId: 'home' }, { id: 'i2', sceneId: 'pay' }],
    groupOf,
  });
  assert.equal(crossGroup.mode, 'split');
  assert.equal(crossGroup.targetCount, 2);

  // replied 状态：unifiedState=awaiting_verify、文案「Agent 已回复，待你验收」、允许用户验收
  const repliedItem = {
    id: 'style:pay::.btn::color',
    kind: 'style',
    sceneId: 'pay',
    status: CHANGE_STATUS.REPLIED,
    revision: 1,
    deliveredRevision: 1,
    hasUnverifiedFollowUp: false,
    agentSummary: '已将支付按钮改为品牌蓝',
  };
  assert.equal(canVerifyItem(repliedItem), true);
  const resolvedReplied = resolveUnifiedChangeItemState(repliedItem);
  assert.equal(resolvedReplied.unifiedState, UNIFIED_CHANGE_STATE.AWAITING_VERIFY);
  assert.equal(resolvedReplied.unifiedLabel, 'Agent 已回复，待你验收');

  // orca-direct 活跃批次：不伪造光标，但 boardWork 返回诚实「处理中」光效
  const presenceMod = await loadBundledModule('src/agents/agent-presence.jsx');
  const directWork = presenceMod.boardWork(
    { id: 'pay', title: '支付页' },
    [],
    [{
      batchId: 'b1',
      agentId: 'orca-b',
      agentLabel: 'Codex',
      status: 'notified',
      hasHostReceipt: true,
      sceneIds: ['pay'],
      dispatchOptions: { host: 'orca', dispatchMode: 'orca-direct' },
    }],
  );
  assert.ok(directWork);
  assert.match(directWork.text, /处理中/);
  assert.deepEqual(directWork.agents, [], '直发模式不伪造光标头像列表');

  // 面板组件渲染：场景标签、连接模式与关联已有会话入口
  const mgrMod = await loadBundledModule('src/agents/agent-session-manager.jsx');
  assert.equal(mgrMod.connectionModeLabel({ connectionMode: 'orca-direct' }), '');
  assert.equal(mgrMod.connectionModeLabel({ connectionMode: 'mcp', working: false }), '');
  assert.equal(mgrMod.connectionModeLabel({ connectionMode: 'mcp', working: true, action: 'editing' }), '修改中');

  const bindMarkup = renderToStaticMarkup(React.createElement(mgrMod.AgentGroupBindMenu, {
    agent: agents[1],
    groups: [
      { id: 'grp-home', title: '首页流程' },
      { id: 'grp-checkout', title: '结账流程' },
    ],
  }));
  assert.match(bindMarkup, /结账流程/);
  assert.match(bindMarkup, /项目默认/);

  const linkMarkup = renderToStaticMarkup(React.createElement(mgrMod.AgentLinkSessionsPanel, {
    candidates: [
      { agentId: 'orca-c', title: '后台会话', provider: 'claude', relativePath: 'packages/sub', connectionMode: 'orca-direct', alreadyLinked: false },
    ],
    currentGroupId: 'grp-home',
    currentGroupTitle: '首页流程',
  }));
  assert.match(linkMarkup, /后台会话/);
  assert.match(linkMarkup, /关联到「首页流程」/);
});

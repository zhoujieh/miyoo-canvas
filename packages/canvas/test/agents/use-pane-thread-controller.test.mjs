import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] usePaneThreadController 纯状态机与路由规则覆盖斜杠选择、Bot/会话切换与在途轮次判定', async () => {
  const {
    INITIAL_PANE_THREAD_STATE,
    hasInFlightPaneTurn,
    reducePaneThreadState,
    resolvePaneThreadSubmitTarget,
  } = await loadBundledModule('src/agents/use-pane-thread-controller.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 在途轮次判定
  assert.equal(hasInFlightPaneTurn([]), false);
  assert.equal(hasInFlightPaneTurn([{ status: 'replied' }, { status: 'failed' }]), false);
  assert.equal(hasInFlightPaneTurn([{ status: 'running' }]), true);
  assert.equal(hasInFlightPaneTurn([{ status: 'streaming' }]), true);
  assert.equal(hasInFlightPaneTurn([{ status: 'pending' }]), true);

  // 目标分流：Bot UUID 绝不混入 targetAgentId
  assert.deepEqual(
    resolvePaneThreadSubmitTarget({ activeSelectedBot: { botId: 'bot-1', kind: 'bot' }, effectiveTargetAgent: { agentId: 'a1' } }),
    { targetAgentId: null, targetBotId: 'bot-1' },
  );
  assert.deepEqual(
    resolvePaneThreadSubmitTarget({ launchedAgentId: 'agent-new', activeSelectedBot: { botId: 'bot-1' } }),
    { targetAgentId: 'agent-new', targetBotId: null },
  );
  assert.deepEqual(
    resolvePaneThreadSubmitTarget({ effectiveTargetAgent: { agentId: 'agent-1' } }),
    { targetAgentId: 'agent-1', targetBotId: null },
  );

  // Reducer 状态流转：斜杠工具增删 + Bot/Session 切换互斥
  let st = INITIAL_PANE_THREAD_STATE;
  st = reducePaneThreadState(st, { type: 'ADD_SLASH_ITEM', item: { id: 'skill-a', kind: 'skill' } });
  st = reducePaneThreadState(st, { type: 'ADD_SLASH_ITEM', item: { id: 'skill-a', kind: 'skill' } });
  st = reducePaneThreadState(st, { type: 'ADD_SLASH_ITEM', item: { id: 'mcp-b', kind: 'mcp' } });
  assert.deepEqual(st.selectedSkills, ['skill-a']);
  assert.deepEqual(st.selectedMcps, ['mcp-b']);

  st = reducePaneThreadState(st, { type: 'REMOVE_SKILL', id: 'skill-a' });
  st = reducePaneThreadState(st, { type: 'REMOVE_MCP', id: 'mcp-b' });
  assert.deepEqual(st.selectedSkills, []);
  assert.deepEqual(st.selectedMcps, []);

  st = reducePaneThreadState(st, { type: 'SELECT_BOT', bot: { botId: 'bot-x', kind: 'bot' } });
  assert.equal(st.selectedBot?.botId, 'bot-x');
  assert.equal(st.preferSessionTarget, false);

  st = reducePaneThreadState(st, { type: 'SELECT_SESSION' });
  assert.equal(st.selectedBot, null);
  assert.equal(st.preferSessionTarget, true);
});

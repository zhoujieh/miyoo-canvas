// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MCP_FASTPATH_ACTIONS,
  REALTIME_SSE_EVENTS,
  isKnownMcpFastpathAction,
  isKnownRealtimeSseEvent,
} from '../src/index.mjs';
import * as subpathModule from '../src/realtime-events.mjs';

test('[业务] realtime-events 导出不可变且子路径与主入口保持一致', () => {
  assert.ok(Object.isFrozen(REALTIME_SSE_EVENTS));
  assert.ok(Object.isFrozen(MCP_FASTPATH_ACTIONS));
  assert.deepEqual(subpathModule.REALTIME_SSE_EVENTS, REALTIME_SSE_EVENTS);
  assert.deepEqual(subpathModule.MCP_FASTPATH_ACTIONS, MCP_FASTPATH_ACTIONS);

  const sseValues = Object.values(REALTIME_SSE_EVENTS);
  assert.equal(new Set(sseValues).size, sseValues.length, 'SSE 事件常量不得重复');
  for (const eventName of [
    'state',
    'state-rev',
    'sse-open',
    'presence',
    'agents',
    'previews',
    'safe-area-status',
    'changes',
    'layout-external-change',
    'ask-user',
    'thread-stream',
    'requirement-board',
    'component-library',
    'figma-import-progress',
    'op-log',
    'frame',
  ]) {
    assert.ok(sseValues.includes(eventName), `缺少 SSE 事件常量：${eventName}`);
    assert.equal(isKnownRealtimeSseEvent(eventName), true);
  }
  assert.equal(isKnownRealtimeSseEvent('nonexistent-sse-event'), false);
  assert.equal(isKnownRealtimeSseEvent(null), false);

  const actionValues = Object.values(MCP_FASTPATH_ACTIONS);
  assert.equal(new Set(actionValues).size, actionValues.length, 'MCP fastpath 动作常量不得重复');
  for (const action of [
    'get_state',
    'batch_mutate',
    'upsert_board',
    'upsert_link',
    'remove',
    'plan_boards',
    'arrange_section',
    'get_changes',
    'ack_changes',
    'report_changes',
    'report_feedback',
    'get_component_library',
    'get_requirement_board',
  ]) {
    assert.ok(actionValues.includes(action), `缺少 MCP fastpath 动作常量：${action}`);
    assert.equal(isKnownMcpFastpathAction(action), true);
  }
  assert.equal(isKnownMcpFastpathAction('unknown_action'), false);
  assert.equal(isKnownMcpFastpathAction(123), false);
});

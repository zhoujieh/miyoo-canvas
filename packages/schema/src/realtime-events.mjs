// @ts-check
/**
 * 实时事件（SSE 具名事件与本地主题总线事件）及 MCP 内存直通动作名单一真源。
 * 此模块保持纯 ESM、无 Node 内置依赖，供画板前端、服务端与 MCP 客户端共同引用。
 */

export const REALTIME_SSE_EVENTS = Object.freeze({
  STATE: 'state',
  STATE_REV: 'state-rev',
  SSE_OPEN: 'sse-open',
  PRESENCE: 'presence',
  AGENTS: 'agents',
  PREVIEWS: 'previews',
  SAFE_AREA_STATUS: 'safe-area-status',
  CHANGES: 'changes',
  LAYOUT_EXTERNAL_CHANGE: 'layout-external-change',
  ASK_USER: 'ask-user',
  THREAD_STREAM: 'thread-stream',
  REQUIREMENT_BOARD: 'requirement-board',
  COMPONENT_LIBRARY: 'component-library',
  FIGMA_IMPORT_PROGRESS: 'figma-import-progress',
  OP_LOG: 'op-log',
  FRAME: 'frame',
});

export const MCP_FASTPATH_ACTIONS = Object.freeze({
  GET_STATE: 'get_state',
  BATCH_MUTATE: 'batch_mutate',
  UPSERT_BOARD: 'upsert_board',
  UPSERT_LINK: 'upsert_link',
  REMOVE: 'remove',
  PLAN_BOARDS: 'plan_boards',
  ARRANGE_SECTION: 'arrange_section',
  GET_CHANGES: 'get_changes',
  ACK_CHANGES: 'ack_changes',
  REPORT_CHANGES: 'report_changes',
  REPORT_FEEDBACK: 'report_feedback',
  GET_COMPONENT_LIBRARY: 'get_component_library',
  GET_REQUIREMENT_BOARD: 'get_requirement_board',
});

/** @type {ReadonlySet<string>} */
const realtimeSseEventSet = new Set(Object.values(REALTIME_SSE_EVENTS));
/** @type {ReadonlySet<string>} */
const mcpFastpathActionSet = new Set(Object.values(MCP_FASTPATH_ACTIONS));

/**
 * @typedef {typeof REALTIME_SSE_EVENTS[keyof typeof REALTIME_SSE_EVENTS]} RealtimeSseEvent
 * @typedef {typeof MCP_FASTPATH_ACTIONS[keyof typeof MCP_FASTPATH_ACTIONS]} McpFastpathAction
 */

/**
 * @param {unknown} value
 * @returns {value is RealtimeSseEvent}
 */
export function isKnownRealtimeSseEvent(value) {
  return typeof value === 'string' && realtimeSseEventSet.has(value);
}

/**
 * @param {unknown} value
 * @returns {value is McpFastpathAction}
 */
export function isKnownMcpFastpathAction(value) {
  return typeof value === 'string' && mcpFastpathActionSet.has(value);
}

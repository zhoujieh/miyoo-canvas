// @ts-check
/**
 * 工作区面板 ID 与 `@pane:<id>` 线程键单一真源（纯 ESM，零 Node/DOM 依赖，前后端共享）。
 */

export const PANE_THREAD_KEY_PREFIX = '@pane:';

export const WORKSPACE_PANE_IDS = Object.freeze({
  COMPONENT_LIBRARY: 'component-library',
  REQUIREMENT_BOARD: 'requirement-board',
  MULTI_DEVICE_RUNNER: 'multi-device-runner',
});

/** 支持 `@pane:<id>` 面板直连对话的合法面板 ID 列表 */
export const CHAT_ENABLED_PANE_IDS = Object.freeze([
  WORKSPACE_PANE_IDS.COMPONENT_LIBRARY,
  WORKSPACE_PANE_IDS.REQUIREMENT_BOARD,
  WORKSPACE_PANE_IDS.MULTI_DEVICE_RUNNER,
]);

/** @type {Set<string>} */
const CHAT_ENABLED_PANE_ID_SET = new Set(CHAT_ENABLED_PANE_IDS);

/** @param {string} paneId */
export function buildPaneThreadKey(paneId) {
  return `${PANE_THREAD_KEY_PREFIX}${paneId}`;
}

/**
 * 从 `@pane:<id>` 线程键解析合法面板 ID；不匹配返回 `null`。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function parsePaneThreadKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(PANE_THREAD_KEY_PREFIX)) return null;
  const id = trimmed.slice(PANE_THREAD_KEY_PREFIX.length);
  return CHAT_ENABLED_PANE_ID_SET.has(id) ? id : null;
}

/** @param {string} text */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 由 `CHAT_ENABLED_PANE_IDS` 自动派生的合法 `@pane:<id>` 校验正则 */
export const PANE_THREAD_KEY_RE = new RegExp(
  `^${escapeRegExp(PANE_THREAD_KEY_PREFIX)}(${CHAT_ENABLED_PANE_IDS.map(escapeRegExp).join('|')})$`,
);

/** @param {unknown} raw */
export function isAllowedPaneThreadKey(raw) {
  return parsePaneThreadKey(raw) !== null;
}

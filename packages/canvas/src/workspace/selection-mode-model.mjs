// @ts-check
import { normalizeSelection, selectSingleBoard, toggleBoardSelection } from '../canvas/board-selection.mjs';
import { classifyUnbridgedDirectBoard } from '../board/direct-board-connect.mjs';

/**
 * 画板工作区「选中与模式」领域的纯逻辑函数（零读写副作用）。
 */

/**
 * 根据点击/框选输入计算下一组选中的画板 ID 列表。
 * @param {any} nextOrId
 * @param {{ currentSelectedIds?: string[], mode?: string, shiftKey?: boolean }} [options]
 */
export function resolveNextSelectedBoardIds(nextOrId, {
  currentSelectedIds = [],
  mode = 'preview',
  shiftKey = false,
} = {}) {
  if (Array.isArray(nextOrId)) return normalizeSelection(nextOrId);
  if (shiftKey && nextOrId && mode === 'preview') {
    return toggleBoardSelection(currentSelectedIds, nextOrId);
  }
  return selectSingleBoard(nextOrId);
}

/**
 * 合并直连代理提示状态：若同一画板的接入请求正在进行中，保留现有 busy 提示以免打断。
 * @param {{ prevPrompt?: any, nextPrompt?: any, boardId?: string | null }} [options]
 */
export function resolveDirectPromptNext({ prevPrompt = null, nextPrompt = null, boardId = null } = {}) {
  if (prevPrompt?.boardId && prevPrompt.boardId === boardId && prevPrompt.busy) {
    return prevPrompt;
  }
  return nextPrompt;
}

/**
 * 判断当前直连代理提示是否已失效或画板已就绪，需要自动清除。
 * @param {{
 *   directPrompt?: any,
 *   boards?: Map<string, any> | null,
 *   sceneBoards?: any[],
 *   runtimeServices?: Map<string, any> | null,
 *   frameReady?: boolean,
 * }} [options]
 */
export function shouldClearDirectPrompt({
  directPrompt = null,
  boards = null,
  sceneBoards = [],
  runtimeServices = null,
  frameReady = false,
} = {}) {
  if (!directPrompt) return false;
  const target = boards?.get?.(directPrompt.boardId);
  if (!target || !sceneBoards.some(item => item.id === directPrompt.boardId)) {
    return true;
  }
  if (directPrompt.busy) return false;
  const nextInfo = classifyUnbridgedDirectBoard(target, runtimeServices);
  return !nextInfo || Boolean(frameReady);
}

/**
 * 提取初始运行时中已启用代理且配置了 proxyOrigin 的源集合，用于判断是否需要刷新以更新 CSP。
 * @param {any[]} [services]
 */
export function collectCspFrameOrigins(services = []) {
  return new Set(
    (services ?? [])
      .filter(service => service.proxy && service.proxyOrigin)
      .map(service => service.proxyOrigin),
  );
}

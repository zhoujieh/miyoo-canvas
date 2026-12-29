// @ts-check
import { isProxiedServiceSource } from '@miyoo/schema/surface-model';
import { liveSource } from './live-budget.mjs';

export const PARKED_BOARD_POSITION = Object.freeze({ x: -100000, y: -100000 });

/**
 * 为项目内全部画板（含跨场景后台保活目标）构建实时来源映射。
 * 以 model.boards 为全集并合并当前 scene.boards，确保总览与具体场景按 board.id 唯一去重。
 */
export function buildAllBoardSources(/** @type {any} */ { model, scene, runtime, previews }) {
  const services = new Map((runtime?.services ?? []).map((/** @type {any} */ service) => [service.id, service]));
  const boardsById = new Map();
  if (model?.boards instanceof Map) {
    for (const [id, board] of model.boards) {
      if (board) boardsById.set(id, board);
    }
  }
  for (const board of scene?.boards ?? []) {
    if (board?.id) boardsById.set(board.id, board);
  }
  const map = new Map();
  for (const [id, board] of boardsById) {
    const source = liveSource(board, services, previews, runtime);
    if (!source) continue;
    const service = isProxiedServiceSource(board.source) ? services.get(board.source.service) : null;
    const enriched = service?.proxy && service.themeVia === 'query' && service.themeParam
      ? { ...source, themeParam: service.themeParam, themeValue: board.theme }
      : source;
    map.set(id, enriched);
  }
  return map;
}

/**
 * 收集当前处于后台保活态（warm）或切场景首帧尚未降级的已加载态（live）但不属于当前激活场景的画板，供跨场景停泊渲染。
 * 若某画板已出现在当前 scene.boards 中（如切换总览 ↔ 具体场景），绝不重复加入停泊列表。
 */
export function collectParkedBoards(/** @type {any} */ { scene, live, allBoards }) {
  if (!live?.size || !(allBoards instanceof Map)) return [];
  const activeIds = new Set((scene?.boards ?? []).map((/** @type {any} */ board) => board.id));
  const parked = [];
  for (const [id, display] of live) {
    if (activeIds.has(id) || (display !== 'warm' && display !== 'live')) continue;
    const board = allBoards.get(id);
    if (board) parked.push(board);
  }
  return parked;
}

/**
 * 归一化画板节点的生效展示态：停泊节点在切场景过渡首帧若仍标为 live，立即按 warm 传给设备容器以触发失焦与离场冻结。
 */
export function resolveBoardNodeDisplay(/** @type {any} */ display, parked = false) {
  return parked && display === 'live' ? 'warm' : display;
}

/**
 * 为全部画板分配跨场景稳定的节点渲染顺序索引（按文档模型顺序）。
 * 保证切场景或切总览时已挂载画板在 DOM 中的相对顺序不变，避免 React 重排 DOM 节点导致 iframe 重载。
 */
export function buildBoardOrderIndex(/** @type {any} */ { allBoards, sceneBoards }) {
  const order = new Map();
  let index = 0;
  if (allBoards instanceof Map) {
    for (const id of allBoards.keys()) {
      if (!order.has(id)) order.set(id, index++);
    }
  }
  for (const board of sceneBoards ?? []) {
    if (board?.id && !order.has(board.id)) order.set(board.id, index++);
  }
  return order;
}

/**
 * 切离画布标签（active=false）时释放全部实时与后台停泊 iframe 预算：
 * - 后台场景停泊画板直接移除（立即卸载）；
 * - 当前场景已挂载画板退回 snapshot 占位，不触发后台请求。
 */
export function pauseLiveDisplays(/** @type {any} */ { previous, sceneBoardIds, sources }) {
  let changed = false;
  const next = new Map();
  for (const [id, display] of previous) {
    const source = sources.get(id);
    if (!sceneBoardIds.has(id) || !source || source.offline || display === 'prefetch') {
      changed = true;
      continue;
    }
    const paused = (display === 'live' || display === 'warm') ? 'snapshot' : display;
    if (paused !== display) changed = true;
    next.set(id, paused);
  }
  return changed ? next : previous;
}

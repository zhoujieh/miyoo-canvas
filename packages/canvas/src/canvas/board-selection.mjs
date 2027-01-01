// @ts-check
import { hasBoardOfflineUiTree, isNativeAppSurface } from '../board/surface-drivers.mjs';
export { isNativeAppSurface };
import { boardBounds } from '../flow/edge-routing.mjs';
import {
  boardAlignment,
  boardClearance,
  boardDragPosition,
  boardGrid,
  boardHeadingHeight,
  snapBoardDrag,
} from './canvas-guides.mjs';

export function normalizeSelection(/** @type {any} */ ids, /** @type {any} */ validIds = null) {
  if (!Array.isArray(ids)) return [];
  const seen = new Set();
  const result = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    if (validIds && !validIds.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function sameSelection(/** @type {any} */ left, /** @type {any} */ right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every((/** @type {any} */ id, /** @type {any} */ index) => id === right[index]);
}

export function selectSingleBoard(/** @type {any} */ id, /** @type {any} */ validIds = null) {
  if (typeof id !== 'string' || !id) return [];
  if (validIds && !validIds.has(id)) return [];
  return [id];
}

export function toggleBoardSelection(/** @type {any} */ currentIds, /** @type {any} */ id, /** @type {any} */ validIds = null) {
  const base = normalizeSelection(currentIds, validIds);
  if (typeof id !== 'string' || !id) return [];
  if (validIds && !validIds.has(id)) return base;
  return base.includes(id) ? base.filter((/** @type {any} */ item) => item !== id) : [...base, id];
}

export function marqueeRect(/** @type {any} */ start, /** @type {any} */ current) {
  const left = Math.min(start.x, current.x);
  const top = Math.min(start.y, current.y);
  const right = Math.max(start.x, current.x);
  const bottom = Math.max(start.y, current.y);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

export function screenRectToWorld(/** @type {any} */ rect, /** @type {any} */ camera) {
  const zoom = Number.isFinite(camera?.zoom) && camera.zoom > 0 ? camera.zoom : 1;
  const cx = Number.isFinite(camera?.x) ? camera.x : 0;
  const cy = Number.isFinite(camera?.y) ? camera.y : 0;
  return {
    left: (rect.left - cx) / zoom,
    top: (rect.top - cy) / zoom,
    right: (rect.right - cx) / zoom,
    bottom: (rect.bottom - cy) / zoom,
  };
}

export function boardsInMarquee(/** @type {any} */ boards, /** @type {any} */ worldRect, /** @type {any} */ { heading = 0 } = {}) {
  if (!Array.isArray(boards) || !worldRect) return [];
  if (worldRect.right <= worldRect.left && worldRect.bottom <= worldRect.top) return [];
  const hits = [];
  for (const board of boards) {
    if (!board?.id) continue;
    const box = boardBounds(board, 0, heading);
    if (box.left < worldRect.right && box.right > worldRect.left &&
        box.top < worldRect.bottom && box.bottom > worldRect.top) {
      hits.push(board.id);
    }
  }
  return hits;
}

export function sectionsInMarquee(/** @type {any} */ captions, /** @type {any} */ worldRect) {
  if (!Array.isArray(captions) || !worldRect) return [];
  if (worldRect.right <= worldRect.left && worldRect.bottom <= worldRect.top) return [];
  const hits = [];
  for (const caption of captions) {
    if (caption?.type !== 'group' || caption.kind !== 'section' || !caption.id || !caption.frame) continue;
    const { x, y, w, h } = caption.frame;
    if (x < worldRect.right && x + w > worldRect.left &&
        y < worldRect.bottom && y + h > worldRect.top) {
      hits.push(caption.id);
    }
  }
  return hits;
}

/**
 * 解析框选命中结果：
 * - 起拉点在某个 Section 内部空白处时，只框选画板与自由元素（不把外层 Section 选入）；
 * - 起拉点在 Section 外部（画布空白处）且框选命中任意 Section 时，仅返回命中的 Section，不混选内部子画板；
 * - 其余情况返回命中的画板与自由元素。
 */
export function resolveMarqueeHits(/** @type {any} */ {
  startWorld = null,
  worldRect,
  boards = [],
  captions = [],
  elementIds = [],
  heading = 0,
} = {}) {
  const startedInsideSection = Boolean(
    startWorld && Array.isArray(captions) && captions.some((/** @type {any} */ caption) => {
      if (caption?.type !== 'group' || caption.kind !== 'section' || !caption.frame) return false;
      const { x, y, w, h } = caption.frame;
      return startWorld.x >= x && startWorld.x <= x + w && startWorld.y >= y && startWorld.y <= y + h;
    }),
  );
  if (!startedInsideSection) {
    const sectionHits = sectionsInMarquee(captions, worldRect);
    if (sectionHits.length > 0) return sectionHits;
  }
  return [
    ...boardsInMarquee(boards, worldRect, { heading }),
    ...(Array.isArray(elementIds) ? elementIds : []),
  ];
}

export function mergeMarqueeSelection(/** @type {any} */ baseIds, /** @type {any} */ hitIds, /** @type {any} */ { additive = false, validIds = null } = {}) {
  return normalizeSelection(additive ? [...(baseIds ?? []), ...(hitIds ?? [])] : hitIds, validIds);
}

/**
 * 解析框选结束时的视口相对坐标：
 * - 正常 pointerup 优先使用事件坐标（非有限值时回退到 previous.current / previous.start）；
 * - lostpointercapture 若坐标非法或为 (0, 0)，安全回退到最近一次记录的 previous.current（无则 previous.start），
 *   防止松手落在画板 iframe 上时终点异常归零把框选拉到左上角。
 */
export function resolveMarqueeEndPoint(/** @type {any} */ previous, /** @type {any} */ event, /** @type {any} */ rect, /** @type {any} */ { lostCapture = false } = {}) {
  const fallback = previous?.current ?? previous?.start ?? { x: 0, y: 0 };
  const x = event?.clientX;
  const y = event?.clientY;
  const valid = typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y);
  if (!valid) return fallback;
  if (lostCapture && x === 0 && y === 0) return fallback;
  return { x: x - (rect?.left ?? 0), y: y - (rect?.top ?? 0) };
}

export function resolveMarqueeRelease(/** @type {any} */ previous, /** @type {any} */ event, /** @type {any} */ rect, /** @type {any} */ { lostCapture = false, minDistance = 4 } = {}) {
  const current = resolveMarqueeEndPoint(previous, event, rect, { lostCapture });
  const start = previous?.start ?? current;
  const moved = Boolean(previous?.moved || Math.hypot(current.x - start.x, current.y - start.y) >= minDistance);
  return { current, moved };
}

export function shouldRecaptureMarquee(/** @type {any} */ gesture, /** @type {any} */ pointerId, /** @type {any} */ buttons) {
  return Boolean(buttons !== 0 && gesture?.id === pointerId && gesture.kind === 'marquee');
}

/**
 * 统一执行框选结束（正常 pointerup 与松手 lostpointercapture 兜底）：
 * - 仅在有效框选提交（moved）时设置 suppressBoardClick 抑制松手冒泡 click；
 * - 未达阈值视为空白点击（不设 suppressBoardClick），非加选时清空选区。
 */
export function finishMarqueeGesture(/** @type {any} */ {
  previous,
  event,
  rect,
  lostCapture = false,
  marqueeHits,
  suppressBoardClick,
  onCommit,
  onClear,
}) {
  const { current, moved } = resolveMarqueeRelease(previous, event, rect, { lostCapture });
  if (!moved) {
    if (!previous?.additive) onClear?.();
    return { committed: false, selection: null, current };
  }
  const { hits } = marqueeHits(previous.start, current);
  const nextSelection = mergeMarqueeSelection(previous.baseSelection, hits, { additive: previous.additive });
  if (suppressBoardClick) suppressBoardClick.current = true;
  onCommit?.(nextSelection);
  return { committed: true, selection: nextSelection, current };
}

export function groupBounds(/** @type {any} */ boards) {
  if (!Array.isArray(boards) || !boards.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const board of boards) {
    minX = Math.min(minX, board.x);
    minY = Math.min(minY, board.y);
    maxRight = Math.max(maxRight, board.x + board.w);
    maxBottom = Math.max(maxBottom, board.y + board.h);
  }
  return {
    id: boards.map((/** @type {any} */ board) => board.id).join(','),
    x: minX,
    y: minY,
    w: maxRight - minX,
    h: maxBottom - minY,
  };
}

/**
 * 多选拖动时保持所选画板相对位置不变，对组外包围盒计算网格/对齐/间距吸附与参考线。
 */
export function snapGroupDrag(/** @type {any} */ boards, /** @type {any} */ primaryBoard, /** @type {any} */ pixelDelta, /** @type {any} */ peers, /** @type {any} */ zoom, /** @type {any} */ snap, /** @type {any} */ { lockedAxis = null } = {}) {
  const bounds = groupBounds(boards);
  if (!bounds || !primaryBoard) {
    return { delta: { x: 0, y: 0 }, positionsById: {}, alignment: null, spacing: [] };
  }
  const alignedPrimary = boardDragPosition(primaryBoard, pixelDelta, zoom, snap, { lockedAxis });
  const desiredDelta = { x: alignedPrimary.x - primaryBoard.x, y: alignedPrimary.y - primaryBoard.y };
  const desiredBounds = { x: bounds.x + desiredDelta.x, y: bounds.y + desiredDelta.y };
  const { position: snappedBoundsPos, spacing } = snapBoardDrag(desiredBounds, bounds, peers, zoom, snap, { lockedAxis });
  const delta = {
    x: lockedAxis === 'y' ? 0 : snappedBoundsPos.x - bounds.x,
    y: lockedAxis === 'x' ? 0 : snappedBoundsPos.y - bounds.y,
  };
  const positionsById = /** @type {Record<string, any>} */ ({});
  for (const board of boards) {
    positionsById[board.id] = { x: board.x + delta.x, y: board.y + delta.y };
  }
  const movedBounds = { ...bounds, x: bounds.x + delta.x, y: bounds.y + delta.y };
  const alignment = snap ? boardAlignment(movedBounds, peers, zoom, { markers: true }) : null;
  return { delta, positionsById, alignment, spacing: snap ? spacing : [] };
}

/**
 * 计算整组刚体平移最接近目标位移且不与任何非选中画板碰撞的 (dx, dy)。
 */
export function nearestGroupDelta(/** @type {any} */ desiredDelta, /** @type {any} */ boards, /** @type {any} */ peers, /** @type {any} */ snap, /** @type {any} */ clearance = boardClearance) {
  if (!Array.isArray(boards) || !boards.length || !Array.isArray(peers) || !peers.length) {
    return desiredDelta;
  }
  /** @type {any[]} */
  const forbidden = [];
  for (const board of boards) {
    const localBounds = boardBounds(board, 0, boardHeadingHeight);
    for (const peer of peers) {
      const peerRect = boardBounds(peer, clearance, boardHeadingHeight);
      forbidden.push({
        left: peerRect.left - localBounds.right,
        right: peerRect.right - localBounds.left,
        top: peerRect.top - localBounds.bottom,
        bottom: peerRect.bottom - localBounds.top,
      });
    }
  }
  const fits = (/** @type {any} */ dx, /** @type {any} */ dy) => !forbidden.some((/** @type {any} */ rect) =>
    dx > rect.left && dx < rect.right && dy > rect.top && dy < rect.bottom);
  if (fits(desiredDelta.x, desiredDelta.y)) return desiredDelta;

  const edge = (/** @type {any} */ value, /** @type {any} */ round) => (snap ? round(value / boardGrid) * boardGrid : value);
  const dxs = new Set([desiredDelta.x]);
  const dys = new Set([desiredDelta.y]);
  for (const { left, right, top, bottom } of forbidden) {
    dxs.add(edge(left, Math.floor)).add(edge(right, Math.ceil));
    dys.add(edge(top, Math.floor)).add(edge(bottom, Math.ceil));
  }
  let best = desiredDelta;
  let minDistance = Infinity;
  for (const dx of dxs) {
    for (const dy of dys) {
      const dist = Math.hypot(dx - desiredDelta.x, dy - desiredDelta.y);
      if (dist < minDistance && fits(dx, dy)) {
        minDistance = dist;
        best = { x: dx, y: dy };
      }
    }
  }
  return best;
}

/**
 * 6 向对齐纯算法：left / right / top / bottom / center-x / center-y。
 */
export function alignBoards(/** @type {any} */ boards, /** @type {any} */ direction) {
  const bounds = groupBounds(boards);
  if (!bounds || boards.length < 2) return {};
  const maxRight = bounds.x + bounds.w;
  const maxBottom = bounds.y + bounds.h;
  const centerX = bounds.x + bounds.w / 2;
  const centerY = bounds.y + bounds.h / 2;
  const result = /** @type {Record<string, any>} */ ({});
  for (const board of boards) {
    let x = board.x;
    let y = board.y;
    switch (direction) {
      case 'left':
        x = Math.round(bounds.x);
        break;
      case 'right':
        x = Math.round(maxRight - board.w);
        break;
      case 'center-x':
        x = Math.round(centerX - board.w / 2);
        break;
      case 'top':
        y = Math.round(bounds.y);
        break;
      case 'bottom':
        y = Math.round(maxBottom - board.h);
        break;
      case 'center-y':
        y = Math.round(centerY - board.h / 2);
        break;
      default:
        break;
    }
    result[board.id] = { x, y };
  }
  return result;
}

/**
 * 2 向等距分布纯算法：≥ 3 个画板时沿 horizontal / vertical 保持首尾外缘固定、中间画板等间距排布。
 * ≤ 2 个画板时返回空变更（无破坏）。
 */
export function distributeBoards(/** @type {any} */ boards, /** @type {any} */ axis) {
  if (!Array.isArray(boards) || boards.length < 3) return {};
  const horizontal = axis === 'horizontal' || axis === 'x';
  const sorted = [...boards].sort((/** @type {any} */ a, /** @type {any} */ b) => (horizontal
    ? (a.x - b.x) || (a.y - b.y) || a.id.localeCompare(b.id)
    : (a.y - b.y) || (a.x - b.x) || a.id.localeCompare(b.id)));
  const first = sorted[0];
  const last = sorted.at(-1);
  const start = horizontal ? first.x : first.y;
  const end = horizontal ? last.x + last.w : last.y + last.h;
  const totalSize = sorted.reduce((/** @type {any} */ sum, /** @type {any} */ board) => sum + (horizontal ? board.w : board.h), 0);
  const gap = (end - start - totalSize) / (sorted.length - 1);

  const result = /** @type {Record<string, any>} */ ({});
  let cursor = start;
  for (let index = 0; index < sorted.length; index++) {
    const board = sorted[index];
    if (index === 0) {
      result[board.id] = { x: board.x, y: board.y };
      cursor += horizontal ? board.w : board.h;
    } else if (index === sorted.length - 1) {
      result[board.id] = { x: board.x, y: board.y };
    } else {
      cursor += gap;
      const pos = Math.round(cursor);
      result[board.id] = horizontal ? { x: pos, y: board.y } : { x: board.x, y: pos };
      cursor += horizontal ? board.w : board.h;
    }
  }
  return result;
}

/**
 * 对齐后的画板若与同组或外部邻居在交叉轴重叠，沿交叉轴顺推以保持对齐轴不变且无物理遮挡。
 */
export function resolveAlignedOverlaps(/** @type {any} */ positionsById, /** @type {any} */ selectedBoards, /** @type {any} */ allBoards, /** @type {any} */ direction) {
  const verticalStack = direction === 'left' || direction === 'right' || direction === 'center-x';
  const resolved = Object.fromEntries(Object.entries(positionsById).map((/** @type {any} */ [id, pos]) => [id, { ...pos }]));
  const selectedIds = new Set(selectedBoards.map((/** @type {any} */ board) => board.id));
  const staticPeers = (allBoards ?? []).filter((/** @type {any} */ board) => !selectedIds.has(board.id));
  const ordered = [...selectedBoards].sort((/** @type {any} */ a, /** @type {any} */ b) => (verticalStack
    ? (resolved[a.id].y - resolved[b.id].y) || (a.x - b.x)
    : (resolved[a.id].x - resolved[b.id].x) || (a.y - b.y)));

  const placed = [...staticPeers];
  const intersects = (/** @type {any} */ a, /** @type {any} */ b) => {
    const ar = boardBounds(a, 0, boardHeadingHeight);
    const br = boardBounds(b, 0, boardHeadingHeight);
    return ar.left < br.right && ar.right > br.left && ar.top < br.bottom && ar.bottom > br.top;
  };

  for (const board of ordered) {
    const pos = resolved[board.id];
    let candidate = { ...board, x: pos.x, y: pos.y };
    for (;;) {
      const blocker = placed.find((/** @type {any} */ peer) => intersects(candidate, peer));
      if (!blocker) break;
      if (verticalStack) {
        candidate = { ...candidate, y: Math.round(blocker.y + blocker.h + boardHeadingHeight + boardClearance) };
      } else {
        candidate = { ...candidate, x: Math.round(blocker.x + blocker.w + boardClearance) };
      }
    }
    resolved[board.id] = { x: candidate.x, y: candidate.y };
    placed.push(candidate);
  }
  return resolved;
}

const spacingTolerance = 1;

function overlapClusters(/** @type {any} */ boards, /** @type {any} */ start, /** @type {any} */ size) {
  const sorted = [...boards].sort((/** @type {any} */ a, /** @type {any} */ b) => (a[start] - b[start]) || a.id.localeCompare(b.id));
  /** @type {any[][]} */
  const clusters = [];
  let reach = -Infinity;
  for (const board of sorted) {
    if (!clusters.length || board[start] >= reach) clusters.push([]);
    /** @type {any[]} */ (clusters.at(-1)).push(board);
    reach = Math.max(reach, board[start] + board[size]);
  }
  return clusters;
}

/**
 * 识别多选画板排布形态：按纵向重叠分行、按横向重叠分列。
 * kind: 'row'（单行横向，含无法区分方向的重叠情形）、'column'（单列纵向）、'grid'（多行多列网格）。
 */
export function boardArrangement(/** @type {any} */ boards) {
  const valid = Array.isArray(boards) ? boards.filter((/** @type {any} */ board) => board?.id && Number.isFinite(board.x) && Number.isFinite(board.y)) : [];
  const rows = overlapClusters(valid, 'y', 'h').map((/** @type {any} */ row) => row.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.x - b.x) || a.id.localeCompare(b.id)));
  const columns = overlapClusters(valid, 'x', 'w').map((/** @type {any} */ column) => column.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.y - b.y) || a.id.localeCompare(b.id)));
  let kind = 'row';
  if (rows.length > 1 && columns.length > 1) kind = 'grid';
  else if (rows.length > 1) kind = 'column';
  return { kind, rows, columns };
}

// 排布单元：沿轴向的一段连续空间（单个画板或同一行的整行），用于计算与重排相邻间距。
function unitSpan(/** @type {any} */ boards, /** @type {any} */ axis) {
  const size = axis === 'x' ? 'w' : 'h';
  return {
    boards,
    start: Math.min(...boards.map((/** @type {any} */ board) => board[axis])),
    end: Math.max(...boards.map((/** @type {any} */ board) => board[axis] + board[size])),
  };
}

function laneSpans(/** @type {any} */ lane, /** @type {any} */ axis) {
  return lane.map((/** @type {any} */ boards) => unitSpan(boards, axis)).sort((/** @type {any} */ a, /** @type {any} */ b) => a.start - b.start);
}

function horizontalLanes(/** @type {any} */ layout) {
  return layout.kind === 'column' ? [] : layout.rows.map((/** @type {any} */ row) => row.map((/** @type {any} */ board) => [board]));
}

function verticalLanes(/** @type {any} */ layout) {
  if (layout.kind === 'row') return [];
  if (layout.kind === 'column') return [layout.columns[0].map((/** @type {any} */ board) => [board])];
  return [layout.rows];
}

function summarizeGaps(/** @type {any} */ gaps) {
  if (!gaps.length) return null;
  const min = Math.min(...gaps);
  const max = Math.max(...gaps);
  const mean = gaps.reduce((/** @type {any} */ sum, /** @type {any} */ gap) => sum + gap, 0) / gaps.length;
  return { value: Math.round(mean), mixed: max - min > spacingTolerance };
}

function laneGaps(/** @type {any} */ lanes, /** @type {any} */ axis) {
  const gaps = [];
  for (const lane of lanes) {
    const spans = laneSpans(lane, axis);
    for (let index = 1; index < spans.length; index++) gaps.push(spans[index].start - spans[index - 1].end);
  }
  return gaps;
}

/**
 * 多选画板当前相邻间距：horizontal / vertical 为 { value, mixed }，不适用的轴为 null。
 * 相邻间距差值在 1px 容差内视为统一，否则 mixed 为 true（value 为均值，仅供步进参考）。
 */
export function boardSpacing(/** @type {any} */ boards) {
  const layout = boardArrangement(boards);
  return {
    kind: layout.kind,
    horizontal: summarizeGaps(laneGaps(horizontalLanes(layout), 'x')),
    vertical: summarizeGaps(laneGaps(verticalLanes(layout), 'y')),
  };
}

function isSpacing(/** @type {any} */ value) {
  return Number.isInteger(value) && value >= 0;
}

/**
 * 按固定非负整数间距重排所选画板坐标（不改画板宽高）。
 * 横向：单行取最左画板为锚点，网格按行分别以各行最左画板为锚点；纵向：单列取最上画板为锚点，网格以首行为锚点向下排布。
 * 返回全部画板的目标坐标；未指定或非法的轴保持原坐标。
 */
export function spaceBoards(/** @type {any} */ boards, /** @type {any} */ { horizontal, vertical } = {}) {
  const valid = Array.isArray(boards) ? boards.filter((/** @type {any} */ board) => board?.id && Number.isFinite(board.x) && Number.isFinite(board.y)) : [];
  const layout = boardArrangement(valid);
  const result = Object.fromEntries(valid.map((/** @type {any} */ board) => [board.id, { x: board.x, y: board.y }]));
  const pack = (/** @type {any} */ lanes, /** @type {any} */ axis, /** @type {any} */ gap) => {
    for (const lane of lanes) {
      const spans = laneSpans(lane, axis);
      let cursor = spans[0]?.end;
      for (const span of spans.slice(1)) {
        const target = cursor + gap;
        const delta = target - span.start;
        for (const board of span.boards) result[board.id][axis] = Math.round(board[axis] + delta);
        cursor = target + (span.end - span.start);
      }
    }
  };
  if (isSpacing(horizontal)) pack(horizontalLanes(layout), 'x', horizontal);
  if (isSpacing(vertical)) pack(verticalLanes(layout), 'y', vertical);
  return result;
}

export function hasOfflineSurfaceUiTree(/** @type {any} */ board) {
  return hasBoardOfflineUiTree(board);
}

/**
 * 判定画板内容层（iframe、离线控件树叠加层与底部 TabBar）是否启用交互：
 * - 离线控件树画板（native-app / 带 uiTree 的 miniapp）在未挂载实时流时，于 comment / edit / hostPick / 单选下放行叠加层拾取；
 * - 其余画板未选或多选时一律禁用，确保画布双指平移/缩放始终流畅；
 * - section（画分组）与 zoom 模式全程禁用；
 * - comment 模式仅在单选已桥接画板或离线控件树画板时保留打点；
 * - preview / edit 模式下仅单选画板激活。
 */
export function resolveBoardInteractive(/** @type {any} */ {
  active = true,
  liveSurface = false,
  singlePressed = false,
  inspecting = false,
  bridgedComment = false,
  unbridgedElementAttempt = false,
  hasOfflineUiTree = false,
  isNativeContainer = false,
  hostPick = false,
  mode = 'preview',
} = {}) {
  if (!active) return false;
  if (mode === 'section' || mode === 'zoom' || mode === 'frame') return false;
  if (hasOfflineUiTree && !liveSurface) {
    if (mode === 'comment' || mode === 'edit' || hostPick || singlePressed) return true;
  }
  if (!singlePressed) return false;
  if (isNativeContainer && (mode === 'preview' || mode === 'edit' || mode === 'comment')) return true;
  if (bridgedComment) return true;
  if (mode === 'comment') return false;
  const singleDirect = liveSurface && !unbridgedElementAttempt && (mode === 'preview' || mode === 'edit');
  return Boolean(singleDirect || inspecting);
}

/**
 * 透传画板批注（含离线控件树或 iframe 捕获的 `domAnchor`）至评审层 `review.add`。
 */
export function forwardBoardAnnotation(/** @type {any} */ review, /** @type {any} */ board, /** @type {any} */ point, /** @type {any} */ domAnchor) {
  return review?.add?.(board, point, domAnchor);
}

/**
 * 判定来自画板 iframe 内的 Esc 快捷键是否应取消当前画板选中并切回画布操作态。
 */
export function shouldDeselectOnBridgeEscape(/** @type {any} */ {
  mode,
  inspectedBoardId,
  hasOpenDialog = false,
  selectedCount = 0,
} = {}) {
  return mode === 'preview' && !inspectedBoardId && !hasOpenDialog && selectedCount > 0;
}

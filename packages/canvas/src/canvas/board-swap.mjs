// @ts-check
import { boardHeadingHeight } from './canvas-guides.mjs';

const TWO_BOARD_HYSTERESIS = 8;
const MULTI_BOARD_HYSTERESIS = 12;

function pointInSlot(/** @type {any} */ point, /** @type {any} */ slot) {
  return (
    point.x >= slot.x &&
    point.x <= slot.x + slot.w &&
    point.y >= slot.y &&
    point.y <= slot.y + slot.h
  );
}

/**
 * 将选中的画板按视觉阅读序（行优先，行内按中心 X 升序）聚类并排序。
 * 同一行判定：与当前行纵向范围有明显交叠（>= min(rowH, h) * 0.35）或中心 Y 差值 <= min(rowH, h) * 0.5。
 */
export function sortBoardsReadingOrder(/** @type {any} */ boards) {
  if (!Array.isArray(boards) || !boards.length) return { ordered: [], rows: [] };
  const sortedByY = [...boards].sort((/** @type {any} */ a, /** @type {any} */ b) => {
    const cyDiff = (a.y + a.h / 2) - (b.y + b.h / 2);
    if (Math.abs(cyDiff) > 1) return cyDiff;
    if (a.y !== b.y) return a.y - b.y;
    return a.x - b.x || String(a.id).localeCompare(String(b.id));
  });

  const rawRows = [];
  for (const board of sortedByY) {
    const bTop = board.y;
    const bBottom = board.y + board.h;
    const bCy = board.y + board.h / 2;
    let matched = null;
    for (const row of rawRows) {
      const overlap = Math.min(row.bottom, bBottom) - Math.max(row.top, bTop);
      const minH = Math.min(row.avgH, board.h);
      if (overlap >= minH * 0.35 || Math.abs(bCy - row.avgCy) <= minH * 0.5) {
        matched = row;
        break;
      }
    }
    if (matched) {
      matched.items.push(board);
      matched.top = Math.min(matched.top, bTop);
      matched.bottom = Math.max(matched.bottom, bBottom);
      const count = matched.items.length;
      matched.avgH = matched.items.reduce((/** @type {any} */ sum, /** @type {any} */ item) => sum + item.h, 0) / count;
      matched.avgCy = matched.items.reduce((/** @type {any} */ sum, /** @type {any} */ item) => sum + item.y + item.h / 2, 0) / count;
    } else {
      rawRows.push({
        items: [board],
        top: bTop,
        bottom: bBottom,
        avgH: board.h,
        avgCy: bCy,
      });
    }
  }

  rawRows.sort((/** @type {any} */ a, /** @type {any} */ b) => a.top - b.top);
  const rows = [];
  const ordered = [];
  for (let r = 0; r < rawRows.length; r++) {
    const items = rawRows[r].items.sort((/** @type {any} */ a, /** @type {any} */ b) => {
      const cxDiff = (a.x + a.w / 2) - (b.x + b.w / 2);
      if (Math.abs(cxDiff) > 1) return cxDiff;
      return a.x - b.x || String(a.id).localeCompare(String(b.id));
    });
    const colGaps = [];
    for (let i = 0; i < items.length - 1; i++) {
      colGaps.push(items[i + 1].x - (items[i].x + items[i].w));
    }
    const rowTop = Math.min(...items.map((/** @type {any} */ item) => item.y));
    const rowBottom = Math.max(...items.map((/** @type {any} */ item) => item.y + item.h));
    /** @type {any} */
    const row = {
      startIndex: ordered.length,
      count: items.length,
      startX: items[0].x,
      topY: rowTop,
      bottomY: rowBottom,
      colGaps,
    };
    rows.push(row);
    ordered.push(...items);
  }

  for (let r = 0; r < rows.length - 1; r++) {
    rows[r].nextRowGap = rows[r + 1].topY - rows[r].bottomY;
  }

  return { ordered, rows };
}

/**
 * 创建多选画板换位会话（>= 2 块画板）。
 */
export function createSwapSession(/** @type {any} */ boards, /** @type {any} */ activeId) {
  if (!Array.isArray(boards) || boards.length < 2) return null;
  const { ordered, rows } = sortBoardsReadingOrder(boards);
  const initialOrder = ordered.map((/** @type {any} */ item) => item.id);
  const initialIndex = initialOrder.indexOf(activeId);
  if (initialIndex < 0) return null;

  const first = ordered[0];
  const uniformSize = ordered.every((/** @type {any} */ item) => item.w === first.w && item.h === first.h);
  const slots = ordered.map((/** @type {any} */ item) => ({
    x: item.x,
    y: item.y,
    w: item.w,
    h: item.h,
    cx: item.x + item.w / 2,
    cy: item.y + item.h / 2,
  }));
  const boardsById = new Map(ordered.map((/** @type {any} */ item) => [item.id, item]));
  const beforeWorldById = Object.fromEntries(ordered.map((/** @type {any} */ item) => [item.id, { x: item.x, y: item.y }]));

  return {
    activeId,
    count: ordered.length,
    initialOrder,
    initialIndex,
    slots,
    rows,
    boardsById,
    beforeWorldById,
    uniformSize,
  };
}

/**
 * 判定拖动中主控画板中心点命中的目标槽位下标：
 * - 2 块画板：进入对方槽位区域，或沿两槽位连线越过中心中点（含滞回防抖）时直接互换；
 * - 3+ 块画板：优先命中槽位矩形（重叠时取最近中心），否则按最近槽位中心距离（含滞回防抖）切换。
 */
export function resolveSwapTargetIndex(/** @type {any} */ session, /** @type {any} */ activeCenter, /** @type {any} */ currentIndex = session?.initialIndex ?? 0) {
  if (!session || !activeCenter || session.slots.length < 2) return currentIndex;
  const { slots, initialIndex } = session;

  if (slots.length === 2) {
    const otherIndex = initialIndex === 0 ? 1 : 0;
    const home = slots[initialIndex];
    const other = slots[otherIndex];
    if (pointInSlot(activeCenter, other)) return otherIndex;

    const dx = other.cx - home.cx;
    const dy = other.cy - home.cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return currentIndex;
    const ux = dx / dist;
    const uy = dy / dist;
    const midX = (home.cx + other.cx) / 2;
    const midY = (home.cy + other.cy) / 2;
    const proj = (activeCenter.x - midX) * ux + (activeCenter.y - midY) * uy;

    if (currentIndex === initialIndex) {
      return proj > TWO_BOARD_HYSTERESIS ? otherIndex : initialIndex;
    }
    return proj < -TWO_BOARD_HYSTERESIS ? initialIndex : otherIndex;
  }

  let hitIndex = -1;
  let hitDist = Infinity;
  for (let i = 0; i < slots.length; i++) {
    if (!pointInSlot(activeCenter, slots[i])) continue;
    const d = Math.hypot(activeCenter.x - slots[i].cx, activeCenter.y - slots[i].cy);
    if (d < hitDist) {
      hitDist = d;
      hitIndex = i;
    }
  }
  if (hitIndex >= 0) return hitIndex;

  let nearestIndex = currentIndex;
  let nearestDist = Infinity;
  for (let i = 0; i < slots.length; i++) {
    const d = Math.hypot(activeCenter.x - slots[i].cx, activeCenter.y - slots[i].cy);
    if (d < nearestDist) {
      nearestDist = d;
      nearestIndex = i;
    }
  }
  if (nearestIndex === currentIndex) return currentIndex;
  const currentSlot = slots[currentIndex];
  const currentDist = currentSlot
    ? Math.hypot(activeCenter.x - currentSlot.cx, activeCenter.y - currentSlot.cy)
    : Infinity;
  return nearestDist + MULTI_BOARD_HYSTERESIS < currentDist ? nearestIndex : currentIndex;
}

/**
 * 按初始阅读序将 activeId 插入目标槽位下标，其余画板顺次前移/后移。
 */
export function reorderSwapIds(/** @type {any} */ initialOrder, /** @type {any} */ activeId, /** @type {any} */ targetIndex) {
  if (!Array.isArray(initialOrder) || !initialOrder.length) return [];
  const rest = initialOrder.filter((/** @type {any} */ id) => id !== activeId);
  const clamped = Math.max(0, Math.min(rest.length, targetIndex));
  const next = [...rest];
  next.splice(clamped, 0, activeId);
  return next;
}

export function isSwapOrderChanged(/** @type {any} */ initialOrder, /** @type {any} */ nextOrder) {
  if (!Array.isArray(initialOrder) || !Array.isArray(nextOrder)) return false;
  if (initialOrder.length !== nextOrder.length) return true;
  return initialOrder.some((/** @type {any} */ id, /** @type {any} */ index) => id !== nextOrder[index]);
}

function rectsOverlap(/** @type {any} */ a, /** @type {any} */ b) {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y - boardHeadingHeight < b.y + b.h &&
    a.y + a.h + boardHeadingHeight > b.y
  );
}

function hasAnyOverlap(/** @type {any} */ rects) {
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      if (rectsOverlap(rects[i], rects[j])) return true;
    }
  }
  return false;
}

/**
 * 根据重排后的槽位顺序计算各画板的目标世界坐标：
 * - 同尺寸画板严格对齐原槽位左上角；
 * - 异尺寸画板优先对齐原槽位左上角，若会导致重叠则按初始行列间距自然顺移，保持原宽高且不重叠。
 */
export function computeSwapSlotPositions(/** @type {any} */ session, /** @type {any} */ order) {
  if (!session || !Array.isArray(order) || order.length !== session.slots.length) return {};
  if (!isSwapOrderChanged(session.initialOrder, order)) {
    return Object.fromEntries(
      order.map((/** @type {any} */ id) => [id, { ...session.beforeWorldById[id] }]),
    );
  }

  const direct = /** @type {Record<string, any>} */ ({});
  const directRects = [];
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    const board = session.boardsById.get(id);
    const slot = session.slots[i];
    const pos = { x: Math.round(slot.x), y: Math.round(slot.y) };
    direct[id] = pos;
    if (board) directRects.push({ x: pos.x, y: pos.y, w: board.w, h: board.h });
  }

  if (session.uniformSize || !hasAnyOverlap(directRects)) {
    return direct;
  }

  // 异尺寸按槽位左上角摆放发生重叠时：沿初始行结构保留原有列间距与行间距自然顺移。
  const positions = /** @type {Record<string, any>} */ ({});
  let cursorY = session.rows[0]?.topY ?? 0;
  for (let r = 0; r < session.rows.length; r++) {
    const row = session.rows[r];
    let cursorX = row.startX;
    let rowMaxBottom = cursorY;
    for (let c = 0; c < row.count; c++) {
      const idx = row.startIndex + c;
      const id = order[idx];
      const board = session.boardsById.get(id);
      const x = Math.round(cursorX);
      const y = Math.round(cursorY);
      positions[id] = { x, y };
      if (board) {
        rowMaxBottom = Math.max(rowMaxBottom, y + board.h);
        const gap = Math.max(24, row.colGaps[c] ?? 48);
        cursorX = x + board.w + gap;
      }
    }
    const nextGap = Math.max(boardHeadingHeight + 24, row.nextRowGap ?? (boardHeadingHeight + 48));
    cursorY = rowMaxBottom + nextGap;
  }
  return positions;
}

// @ts-check
import { clamp, sameJson as same } from '../canvas/shared-utils.mjs';

/**
 * 计算连线高亮与降噪强调集：
 * - 单线焦点（拖拽/编辑/悬停连线或悬停已连线入口元素）优先，仅高亮该条连线；
 * - 其次为选中连线；
 * - 其次为悬停画板，高亮其所有关联连线；
 * - 其次为选中画板，高亮其所有关联连线；
 * - 均无焦点时全部保持常态。
 */
export function computeLinkEmphasis(/** @type {any} */ {
  edges = [],
  selectedLinkId = null,
  hoveredLinkId = null,
  hoveredAnchorLinkId = null,
  hoveredBoardId = null,
  selectedBoardIds = null,
  editingLinkId = null,
  draggingLinkId = null,
  followingLinkId = null,
}) {
  const focusLinkId = draggingLinkId ?? editingLinkId ?? followingLinkId ?? hoveredAnchorLinkId ?? hoveredLinkId;
  if (focusLinkId) {
    return { active: true, highlighted: new Set([focusLinkId]) };
  }
  if (selectedLinkId) {
    return { active: true, highlighted: new Set([selectedLinkId]) };
  }
  if (hoveredBoardId) {
    const highlighted = new Set();
    for (const edge of edges) {
      if (edge.from === hoveredBoardId || edge.to === hoveredBoardId) highlighted.add(edge.id);
    }
    return { active: true, highlighted };
  }
  const boardIds = selectedBoardIds instanceof Set ? selectedBoardIds : new Set(selectedBoardIds ?? []);
  if (boardIds.size > 0) {
    const highlighted = new Set();
    for (const edge of edges) {
      if (boardIds.has(edge.from) || boardIds.has(edge.to)) highlighted.add(edge.id);
    }
    return { active: true, highlighted };
  }
  return { active: false, highlighted: new Set() };
}

export function linkEmphasisState(/** @type {any} */ emphasis, /** @type {any} */ linkId) {
  if (!emphasis?.active) return 'normal';
  return emphasis.highlighted.has(linkId) ? 'highlighted' : 'dimmed';
}

export function planDeleteLinksRestore(/** @type {any} */ entry, /** @type {any} */ data, redo = false) {
  if (!Array.isArray(entry.links) || !entry.links.length) return { ok: false, reason: 'missing' };
  const existingLinks = data.canvas?.links ?? [];
  const linkIds = new Set(existingLinks.map((/** @type {any} */ item) => item?.id).filter(Boolean));
  const deletedIds = entry.links.map((/** @type {any} */ item) => item?.item?.id).filter(Boolean);
  if (redo) {
    const byId = new Map(existingLinks.map((/** @type {any} */ item) => [item?.id, item]));
    if (entry.links.some((/** @type {any} */ saved) => !same(byId.get(saved?.item?.id), saved?.item))) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: { op: 'deleteLinks', ids: deletedIds },
      layoutNodes: null,
    };
  }
  if (deletedIds.some((/** @type {any} */ id) => linkIds.has(id))) return { ok: false, reason: 'stale' };
  return {
    ok: true,
    canvasBody: { op: 'restoreLinks', links: entry.links },
    layoutNodes: null,
  };
}

export async function executeDeleteLinks(/** @type {any} */ { data, patchDocument, ids, order }) {
  const uniqueIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '请选择要删除的连线。' }] } };
  }
  const beforeCanvas = structuredClone(data.canvas);
  const idSet = new Set(uniqueIds);
  const links = (beforeCanvas.links ?? [])
    .map((/** @type {any} */ item, /** @type {any} */ index) => ({ item, index }))
    .filter((/** @type {any} */ { item }) => idSet.has(item?.id));
  if (!links.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的连线。' }] } };
  }
  let result;
  try {
    result = await patchDocument('canvas', {
      op: 'deleteLinks',
      ids: links.map((/** @type {any} */ entry) => entry.item.id),
    }, data.etags?.canvas);
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除连线，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };
  return {
    ok: true,
    result,
    layoutWarning: null,
    entry: { kind: 'deleteLinks', links, order },
  };
}

export const FLOW_LINK_FOLLOW_DURATION_MS = 980;

const PULSE_TRAIL_SEGMENTS = Object.freeze([
  { id: 'head', ratio: 0.24, opacity: 1 },
  { id: 'core', ratio: 0.22, opacity: 0.62 },
  { id: 'mid', ratio: 0.20, opacity: 0.34 },
  { id: 'tail', ratio: 0.18, opacity: 0.16 },
  { id: 'fade', ratio: 0.16, opacity: 0.06 },
]);

const EPS = 1e-6;
const round2 = (/** @type {any} */ value) => Math.round(value * 100) / 100;

export function resolveLinkPulseState(/** @type {any} */ { hovered = false, following = false, editing = false, dragging = false } = {}) {
  if (following) return { mode: 'follow', strokeMultiplier: 1.55 };
  if (hovered && !editing && !dragging) return { mode: 'hover', strokeMultiplier: 1.38 };
  return { mode: null, strokeMultiplier: 1 };
}

/**
 * 计算沿连线路径流动的多段递减透明度拖尾光束参数（头部高亮实芯 → 中段柔和过渡 → 尾部虚化渐隐）。
 * 当存在触发元素引出段（leadLength > 0）时，引出段（segmentOffset = 0）与主连线（segmentOffset = leadLength）
 * 共享总路径长度与同一条动画时间轴，确保光束从真实起点端点出发并在画板边缘无缝贯通。
 */
export function buildLinkPulseSegments(/** @type {any} */ { routeLength = 0, leadLength = 0, segmentOffset = 0, mode = 'hover' } = {}) {
  const safeRoute = Math.max(0, Number(routeLength) || 0);
  const safeLead = Math.max(0, Number(leadLength) || 0);
  const totalLength = safeLead + safeRoute;
  if (!(totalLength > 0)) return [];
  const beamRatio = mode === 'follow' ? 0.34 : 0.26;
  const beamLength = Math.min(totalLength * 0.65, Math.max(24, totalLength * beamRatio));
  const gap = Math.ceil(totalLength + beamLength * 2 + 16);
  const travel = totalLength + beamLength;
  const offsetBase = Math.max(0, Number(segmentOffset) || 0);
  const overlap = 0.5;
  let behind = 0;
  return PULSE_TRAIL_SEGMENTS.map((/** @type {any} */ seg, /** @type {any} */ index) => {
    const length = beamLength * seg.ratio;
    const drawLength = index === PULSE_TRAIL_SEGMENTS.length - 1 ? length : length + overlap;
    const from = behind + length + offsetBase;
    const to = from - travel;
    behind += length;
    return {
      id: seg.id,
      opacity: seg.opacity,
      isHead: index === 0,
      dashArray: `${round2(drawLength)} ${gap}`,
      from: `${round2(from)}`,
      to: `${round2(to)}`,
    };
  });
}

function buildRoundedRectSegments(/** @type {any} */ width, /** @type {any} */ height, /** @type {any} */ radius) {
  const r = clamp(Number.isFinite(radius) ? radius : 0, 0, Math.min(width, height) / 2);
  const raw = [
    { kind: 'line', x0: r, y0: 0, x1: width - r, y1: 0, len: Math.max(0, width - 2 * r) },
    { kind: 'arc', cx: width - r, cy: r, r, a0: -Math.PI / 2, a1: 0, len: (Math.PI / 2) * r },
    { kind: 'line', x0: width, y0: r, x1: width, y1: height - r, len: Math.max(0, height - 2 * r) },
    { kind: 'arc', cx: width - r, cy: height - r, r, a0: 0, a1: Math.PI / 2, len: (Math.PI / 2) * r },
    { kind: 'line', x0: width - r, y0: height, x1: r, y1: height, len: Math.max(0, width - 2 * r) },
    { kind: 'arc', cx: r, cy: height - r, r, a0: Math.PI / 2, a1: Math.PI, len: (Math.PI / 2) * r },
    { kind: 'line', x0: 0, y0: height - r, x1: 0, y1: r, len: Math.max(0, height - 2 * r) },
    { kind: 'arc', cx: r, cy: r, r, a0: Math.PI, a1: 1.5 * Math.PI, len: (Math.PI / 2) * r },
  ];

  const segments = [];
  let cursor = 0;
  for (const seg of raw) {
    if (seg.len <= EPS) continue;
    segments.push({ ...seg, startLen: cursor, endLen: cursor + seg.len });
    cursor += seg.len;
  }
  return { segments, perimeter: cursor, radius: r };
}

function pointOnSegment(/** @type {any} */ seg, /** @type {any} */ s) {
  const t = clamp((s - seg.startLen) / seg.len, 0, 1);
  if (seg.kind === 'line') {
    return {
      x: seg.x0 + (seg.x1 - seg.x0) * t,
      y: seg.y0 + (seg.y1 - seg.y0) * t,
    };
  }
  const angle = seg.a0 + (seg.a1 - seg.a0) * t;
  return {
    x: seg.cx + seg.r * Math.cos(angle),
    y: seg.cy + seg.r * Math.sin(angle),
  };
}

function pointAtPerimeter(/** @type {any} */ segments, /** @type {any} */ perimeter, /** @type {any} */ s) {
  const wrapped = ((s % perimeter) + perimeter) % perimeter;
  for (const seg of segments) {
    if (wrapped <= seg.endLen + EPS) return pointOnSegment(seg, wrapped);
  }
  return pointOnSegment(segments[segments.length - 1], perimeter);
}

function fallbackSidePoint(/** @type {any} */ width, /** @type {any} */ height, /** @type {any} */ side) {
  if (side === 'right') return { x: width, y: height / 2 };
  if (side === 'top') return { x: width / 2, y: 0 };
  if (side === 'bottom') return { x: width / 2, y: height };
  return { x: 0, y: height / 2 };
}

export function projectPointToRoundedRect(/** @type {any} */ { width, height, radius = 0, point = null, side = 'left' }) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const { segments, perimeter, radius: r } = buildRoundedRectSegments(width, height, radius);
  if (!segments.length || perimeter <= EPS) return null;

  const target = (point && Number.isFinite(point.x) && Number.isFinite(point.y))
    ? point
    : fallbackSidePoint(width, height, side);

  /** @type {{ x: number, y: number, s: number, distSq: number } | null} */
  let best = null;
  for (const rawSeg of segments) {
    const seg = /** @type {any} */ (rawSeg);
    let candidate;
    if (seg.kind === 'line') {
      const dx = seg.x1 - seg.x0;
      const dy = seg.y1 - seg.y0;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq > EPS ? clamp(((target.x - seg.x0) * dx + (target.y - seg.y0) * dy) / lenSq, 0, 1) : 0;
      const x = seg.x0 + dx * t;
      const y = seg.y0 + dy * t;
      candidate = { x, y, s: seg.startLen + t * seg.len, distSq: (target.x - x) ** 2 + (target.y - y) ** 2 };
    } else {
      const mid = (seg.a0 + seg.a1) / 2;
      const raw = Math.atan2(target.y - seg.cy, target.x - seg.cx);
      const delta = ((raw - mid + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
      const angle = clamp(mid + delta, seg.a0, seg.a1);
      const t = (angle - seg.a0) / (seg.a1 - seg.a0);
      const x = seg.cx + seg.r * Math.cos(angle);
      const y = seg.cy + seg.r * Math.sin(angle);
      candidate = { x, y, s: seg.startLen + t * seg.len, distSq: (target.x - x) ** 2 + (target.y - y) ** 2 };
    }
    if (!best || candidate.distSq < best.distSq) best = candidate;
  }

  if (!best) return null;
  return {
    x: round2(best.x),
    y: round2(best.y),
    s: best.s,
    perimeter,
    radius: r,
    segments,
  };
}

function traceHalfPerimeter(/** @type {any} */ segments, /** @type {any} */ perimeter, /** @type {any} */ startS, /** @type {any} */ direction) {
  const half = perimeter / 2;
  const startPt = pointAtPerimeter(segments, perimeter, startS);
  const commands = [`M ${round2(startPt.x)} ${round2(startPt.y)}`];
  let remaining = half;
  let cursor = ((startS % perimeter) + perimeter) % perimeter;
  let guard = 0;

  while (remaining > EPS && guard < segments.length * 3) {
    guard += 1;
    if (direction > 0) {
      if (cursor >= perimeter - EPS) cursor = 0;
      const seg = segments.find((/** @type {any} */ item) => cursor >= item.startLen - EPS && cursor < item.endLen - EPS) ?? segments[0];
      const available = seg.endLen - cursor;
      const step = Math.min(remaining, available);
      const nextS = cursor + step;
      const pt = pointOnSegment(seg, nextS);
      if (seg.kind === 'line') {
        commands.push(`L ${round2(pt.x)} ${round2(pt.y)}`);
      } else {
        commands.push(`A ${round2(seg.r)} ${round2(seg.r)} 0 0 1 ${round2(pt.x)} ${round2(pt.y)}`);
      }
      remaining -= step;
      cursor = nextS >= perimeter - EPS ? 0 : nextS;
    } else {
      if (cursor <= EPS) cursor = perimeter;
      const seg = segments.find((/** @type {any} */ item) => cursor > item.startLen + EPS && cursor <= item.endLen + EPS) ?? segments[segments.length - 1];
      const available = cursor - seg.startLen;
      const step = Math.min(remaining, available);
      const nextS = cursor - step;
      const pt = pointOnSegment(seg, nextS);
      if (seg.kind === 'line') {
        commands.push(`L ${round2(pt.x)} ${round2(pt.y)}`);
      } else {
        commands.push(`A ${round2(seg.r)} ${round2(seg.r)} 0 0 0 ${round2(pt.x)} ${round2(pt.y)}`);
      }
      remaining -= step;
      cursor = nextS <= EPS ? perimeter : nextS;
    }
  }

  return commands.join(' ');
}

function buildFullRoundedRectPath(/** @type {any} */ width, /** @type {any} */ height, /** @type {any} */ r) {
  const rr = round2(r);
  const w = round2(width);
  const h = round2(height);
  if (rr <= EPS) return `M 0 0 L ${w} 0 L ${w} ${h} L 0 ${h} Z`;
  return [
    `M ${rr} 0`,
    `L ${round2(w - rr)} 0`,
    `A ${rr} ${rr} 0 0 1 ${w} ${rr}`,
    `L ${w} ${round2(h - rr)}`,
    `A ${rr} ${rr} 0 0 1 ${round2(w - rr)} ${h}`,
    `L ${rr} ${h}`,
    `A ${rr} ${rr} 0 0 1 0 ${round2(h - rr)}`,
    `L 0 ${rr}`,
    `A ${rr} ${rr} 0 0 1 ${rr} 0`,
    'Z',
  ].join(' ');
}

export function buildDualPerimeterPaths(/** @type {any} */ { width, height, radius = 0, point = null, side = 'left' }) {
  const projected = projectPointToRoundedRect({ width, height, radius, point, side });
  if (!projected) return null;
  const { segments, perimeter, radius: r, s: startS, x: startX, y: startY } = projected;
  const oppositePt = pointAtPerimeter(segments, perimeter, startS + perimeter / 2);

  return {
    start: { x: startX, y: startY },
    end: { x: round2(oppositePt.x), y: round2(oppositePt.y) },
    perimeter,
    halfPerimeter: perimeter / 2,
    cwPath: traceHalfPerimeter(segments, perimeter, startS, 1),
    ccwPath: traceHalfPerimeter(segments, perimeter, startS, -1),
    fullPath: buildFullRoundedRectPath(width, height, r),
  };
}

// @ts-check
import { clamp } from '../canvas/shared-utils.mjs';

/** @typedef {{ left: number, right: number, top: number, bottom: number }} Box */

const gap = 16;
export const floatingHideRatio = 0.2;
export const floatingShowRatio = 0.3;
/** @param {Box} a @param {Box} b */
const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** @param {Box} target @param {Box} viewport */
export function visibilityRatio(target, viewport) {
  const targetArea = Math.max(0, target.right - target.left) * Math.max(0, target.bottom - target.top);
  const viewportArea = Math.max(0, viewport.right - viewport.left) * Math.max(0, viewport.bottom - viewport.top);
  const base = Math.min(targetArea, viewportArea);
  if (base <= 0) return 0;
  const width = Math.max(0, Math.min(target.right, viewport.right) - Math.max(target.left, viewport.left));
  const height = Math.max(0, Math.min(target.bottom, viewport.bottom) - Math.max(target.top, viewport.top));
  return (width * height) / base;
}

/** @param {number} ratio @param {boolean} wasHidden */
export function nextFloatingHidden(ratio, wasHidden) {
  if (ratio < floatingHideRatio) return true;
  if (ratio >= floatingShowRatio) return false;
  return Boolean(wasHidden);
}

/**
 * @param {Box} target
 * @param {Box} viewport
 * @param {Box[]} obstacles
 * @param {{ width: number, height: number }} size
 */
export function floatingPanelPosition(target, viewport, obstacles, size) {
  const bounds = { left: viewport.left + gap, right: viewport.right - gap,
    top: viewport.top + gap, bottom: viewport.bottom - gap };
  const width = Math.min(size.width, bounds.right - bounds.left);
  const height = Math.min(size.height, bounds.bottom - bounds.top);
  /** @type {Record<string, Box>} */
  const spaces = {
    right: { ...bounds, left: Math.max(bounds.left, target.right + gap) },
    left: { ...bounds, right: Math.min(bounds.right, target.left - gap) },
    top: { ...bounds, bottom: Math.min(bounds.bottom, target.top - gap) },
    bottom: { ...bounds, top: Math.max(bounds.top, target.bottom + gap) },
  };
  const keepClear = obstacles.map(box => ({
    left: box.left - gap, right: box.right + gap, top: box.top - gap, bottom: box.bottom + gap,
  }));

  /**
   * @param {string} side
   * @param {Box} space
   * @param {number} [panelWidth]
   * @param {number} [panelHeight]
   * @param {boolean} [atEdge]
   */
  function place(side, space, panelWidth = width, panelHeight = height, atEdge = false) {
    if (space.right - space.left < panelWidth || space.bottom - space.top < panelHeight) return undefined;
    const x = side === 'left' ? space.right - panelWidth : side === 'right' ? space.left : target.right - panelWidth;
    const y = side === 'top' ? (atEdge ? space.top : space.bottom - panelHeight) :
      side === 'bottom' ? (atEdge ? space.bottom - panelHeight : space.top) : target.top;
    const left = clamp(x, space.left, space.right - panelWidth);
    const top = clamp(y, space.top, space.bottom - panelHeight);
    const rect = { left, top, right: left + panelWidth, bottom: top + panelHeight };
    if (!keepClear.some(box => overlaps(rect, box))) return { left, top, side, width: panelWidth, height: panelHeight };
    return undefined;
  }

  /** @param {Box} space */
  function clearSpaces(space) {
    return keepClear.reduce((/** @type {Box[]} */ regions, box) => regions.flatMap(region => overlaps(region, box) ? [
      { ...region, right: box.left }, { ...region, left: box.right },
      { ...region, bottom: box.top }, { ...region, top: box.bottom },
    ].filter(rect => rect.right > rect.left && rect.bottom > rect.top) : [region]), [space]);
  }

  const sides = ['right', 'left', 'bottom', 'top'];
  for (const side of sides) {
    const position = clearSpaces(spaces[side]).map(space => place(side, space, width, height)).find(Boolean);
    if (position) return position;
  }
  for (const side of ['bottom', 'top', 'right', 'left']) {
    for (const space of clearSpaces(spaces[side])) {
      const availableHeight = Math.min(height, space.bottom - space.top);
      const availableWidth = Math.min(width, space.right - space.left);
      if (availableHeight < Math.min(height, 160) || availableWidth < Math.min(width, 240)) continue;
      const position = place(side, space, availableWidth, availableHeight);
      if (position) return position;
    }
  }

  /** @type {Array<[string, Box]>} */
  const edges = [
    ['right', { ...bounds, left: bounds.right - width }],
    ['left', { ...bounds, right: bounds.left + width }],
    ['bottom', { ...bounds, top: bounds.bottom - height }],
    ['top', { ...bounds, bottom: bounds.top + height }],
  ];
  /** @param {{ left: number, top: number, width: number, height: number }} position */
  const footprint = position => Math.max(0, Math.min(target.right, position.left + position.width) - Math.max(target.left, position.left)) *
    Math.max(0, Math.min(target.bottom, position.top + position.height) - Math.max(target.top, position.top));
  const positions = edges.flatMap(([side, space]) => clearSpaces(space).map(region => {
    return place(side, region, Math.min(width, region.right - region.left), Math.min(height, region.bottom - region.top));
  })).filter((/** @type {any} */ position) => Boolean(position && position.width >= Math.min(width, 240) && position.height >= Math.min(height, 160)));
  return positions.sort((/** @type {any} */ a, /** @type {any} */ b) => footprint(a) - footprint(b) || b.width * b.height - a.width * a.height)[0]
    ?? { left: bounds.left, top: bounds.top, width, height, side: 'left' };
}

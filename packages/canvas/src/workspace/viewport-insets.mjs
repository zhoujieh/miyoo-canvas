// @ts-check
export const viewportObstacle = '[data-viewport-edge]';

/**
 * @typedef {{ left: number, top: number, right: number, bottom: number }} ViewportBox
 * @param {ViewportBox} plane
 * @param {Array<{ edge: string | undefined, rect: ViewportBox }>} obstacles
 * @param {ViewportBox} [screen]
 */
export function visibleViewport(plane, obstacles, screen = plane) {
  const clipped = {
    left: Math.max(plane.left, screen.left), top: Math.max(plane.top, screen.top),
    right: Math.min(plane.right, screen.right), bottom: Math.min(plane.bottom, screen.bottom),
  };
  const bounds = { ...clipped };
  for (const { edge, rect } of obstacles) {
    if (rect.left >= clipped.right || rect.right <= clipped.left || rect.top >= clipped.bottom || rect.bottom <= clipped.top ||
        rect.left >= rect.right || rect.top >= rect.bottom) continue;
    if (edge === 'left') bounds.left = Math.max(bounds.left, rect.right);
    if (edge === 'right') bounds.right = Math.min(bounds.right, rect.left);
    if (edge === 'top') bounds.top = Math.max(bounds.top, rect.bottom);
    if (edge === 'bottom') bounds.bottom = Math.min(bounds.bottom, rect.top);
  }
  bounds.right = Math.max(bounds.left, bounds.right);
  bounds.bottom = Math.max(bounds.top, bounds.bottom);
  return bounds;
}

/** @param {Element} plane */
export function measureViewport(plane) {
  const rect = plane.getBoundingClientRect();
  const panels = plane.closest('.workspace')?.querySelectorAll(viewportObstacle) ?? [];
  const obstacles = Array.from(panels).flatMap(panel => panel.closest('[hidden], [inert]') ||
    getComputedStyle(panel).visibility !== 'visible' ? [] : [{ edge: /** @type {HTMLElement} */ (panel).dataset.viewportEdge, rect: panel.getBoundingClientRect() }]);
  const screen = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const bounds = visibleViewport(rect, obstacles, screen);
  /** @param {ViewportBox} box */
  const relative = box => ({ left: box.left - rect.left, right: box.right - rect.left,
    top: box.top - rect.top, bottom: box.bottom - rect.top });
  return { rect, bounds, local: relative(bounds), full: relative(visibleViewport(rect, [], screen)) };
}

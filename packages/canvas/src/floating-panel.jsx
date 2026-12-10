import { useLayoutEffect } from 'react';
import { floatingPanelPosition } from './floating-panel.mjs';
import { viewportObstacle, visibleViewport } from './viewport-insets.mjs';

export const inspectorPinKey = 'miyoo-inspector-pinned';

export function useFloatingPanel(panelRef, enabled, board, elementRect, motion) {
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    if (!enabled || !board) {
      delete panel.dataset.floatingSide;
      motion.play(panel);
      return;
    }
    const slot = panel.parentElement;
    const plane = slot.querySelector('.canvas-plane');
    const flow = plane.querySelector('.react-flow__viewport');
    const workspace = plane.closest('.workspace');
    const status = workspace.querySelector('.workspace-statusbar');
    const obstacles = [...workspace.querySelectorAll(viewportObstacle)].filter(node => node !== panel && !status.contains(node));
    const surface = panel.querySelector('.workspace-inspector');
    const content = panel.querySelector('.inspector-content');
    const width = 280;
    let frame, geometry, sizeDirty = true;

    function place() {
      frame = undefined;
      if (sizeDirty) {
        const rect = plane.getBoundingClientRect();
        const edges = [{ edge: 'bottom', rect: status.getBoundingClientRect() }];
        const avoid = [];
        for (const node of obstacles) {
          if (node.closest('[hidden], [inert]') || getComputedStyle(node).visibility !== 'visible') continue;
          const box = node.getBoundingClientRect();
          if (!box.width || !box.height) continue;
          if (node.dataset.viewportEdge === 'top') edges.push({ edge: 'top', rect: box });
          else avoid.push(box);
        }
        geometry = {
          origin: rect,
          bounds: visibleViewport(rect, edges, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }),
          avoid,
          height: Math.max(1, surface.offsetHeight + (content ? content.scrollHeight - content.clientHeight : 0)),
        };
        sizeDirty = false;
      }
      const { origin, bounds, avoid, height } = geometry;
      // Only the inline transform changes during pan and zoom.
      const camera = new DOMMatrixReadOnly(flow?.style.transform || undefined);
      const rect = elementRect ?? { x: 0, y: 0, w: board.w, h: board.h };
      const left = origin.left + camera.e + (board.x + rect.x + (elementRect ? board.device.left : 0)) * camera.a;
      const top = origin.top + camera.f + (board.y + rect.y + (elementRect ? board.device.top : 0)) * camera.d;
      const target = { left, top, right: left + rect.w * camera.a, bottom: top + rect.h * camera.d };
      const position = floatingPanelPosition(target, bounds, avoid, { width, height });
      panel.style.setProperty('--floating-x', position.left - origin.left + 'px');
      panel.style.setProperty('--floating-y', position.top - origin.top + 'px');
      panel.style.setProperty('--floating-width', position.width + 'px');
      panel.style.setProperty('--floating-height', position.height + 'px');
      panel.dataset.floatingSide = position.side;
    }

    function schedule() {
      if (frame === undefined) frame = requestAnimationFrame(place);
    }
    function invalidateSize() {
      sizeDirty = true;
      schedule();
    }
    const cameraChanges = new MutationObserver(schedule);
    if (flow) cameraChanges.observe(flow, { attributes: true, attributeFilter: ['style'] });
    const layoutChanges = new ResizeObserver(invalidateSize);
    const visibility = new MutationObserver(invalidateSize);
    for (const node of [plane, status, surface, ...(content?.children ?? []), ...obstacles]) layoutChanges.observe(node);
    for (const node of obstacles) visibility.observe(node, { attributes: true, attributeFilter: ['hidden', 'inert'] });
    if (panel.dataset.floatingSide) motion.snapshot(panel);
    place();
    motion.play(panel);
    return () => {
      cancelAnimationFrame(frame);
      cameraChanges.disconnect();
      visibility.disconnect();
      layoutChanges.disconnect();
    };
  }, [panelRef, enabled, board, elementRect, motion]);
}

import { useLayoutEffect } from 'react';
import { floatingPanelPosition, nextFloatingHidden, visibilityRatio } from './floating-panel.mjs';
import { viewportObstacle, visibleViewport } from './viewport-insets.mjs';

export const inspectorPinKey = 'miyoo-inspector-pinned';

function hasOpenPopup(panel) {
  if (panel.querySelector('[role="combobox"][aria-expanded="true"], [aria-haspopup][aria-expanded="true"]')) {
    return true;
  }
  for (const node of panel.querySelectorAll('[popover]:popover-open')) {
    if (node.matches('[role="tooltip"]') || node.querySelector('[role="tooltip"]')) continue;
    if (node.matches('[role="menu"], [role="dialog"], [role="listbox"], .astryx-popover, .astryx-context-menu') ||
      node.querySelector('[role="menu"], [role="dialog"], [role="listbox"], .astryx-popover, .astryx-context-menu')) {
      return true;
    }
  }
  return Boolean(panel.querySelector('dialog[open]'));
}

export function useFloatingPanel(panelRef, enabled, board, elementRect, motion, onHiddenChange, sheetOpen) {
  const boardId = board?.id;
  const targetX = board && board.x + (elementRect ? elementRect.x + board.device.left : 0);
  const targetY = board && board.y + (elementRect ? elementRect.y + board.device.top : 0);
  const targetWidth = elementRect?.w ?? board?.w;
  const targetHeight = elementRect?.h ?? board?.h;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    if (!enabled || !boardId) {
      delete panel.dataset.floatingSide;
      delete panel.dataset.floatingHidden;
      onHiddenChange?.(false);
      motion.play(panel);
      return;
    }
    const slot = panel.parentElement;
    const plane = slot.querySelector('.canvas-plane');
    const flow = plane.querySelector('.react-flow__viewport');
    const workspace = plane.closest('.workspace');
    const status = workspace.querySelector('.workspace-statusbar');
    // 修改单随开关挂载。只在开关变化时重新收集障碍，内容尺寸由 ResizeObserver 追踪。
    const obstacles = [...workspace.querySelectorAll(viewportObstacle)]
      .filter(node => node !== panel && !status.contains(node));
    const surface = panel.querySelector('.workspace-inspector');
    const width = 280;
    let frame, geometry, sizeDirty = true, alive = true;
    let hidden = false;

    function syncHidden(next) {
      hidden = next;
      if (hidden) panel.dataset.floatingHidden = 'true';
      else delete panel.dataset.floatingHidden;
      onHiddenChange?.(hidden);
    }

    function place() {
      frame = undefined;
      if (sizeDirty) {
        const content = panel.querySelector('.inspector-content');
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
      const left = origin.left + camera.e + targetX * camera.a;
      const top = origin.top + camera.f + targetY * camera.d;
      const target = { left, top, right: left + targetWidth * camera.a, bottom: top + targetHeight * camera.d };
      const locked = panel.contains(document.activeElement) || hasOpenPopup(panel);
      const nextHidden = locked ? hidden : nextFloatingHidden(visibilityRatio(target, origin), hidden);
      if (nextHidden !== hidden || (nextHidden && panel.dataset.floatingHidden !== 'true') ||
        (!nextHidden && panel.dataset.floatingHidden === 'true')) {
        syncHidden(nextHidden);
      }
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
    const observed = new Set();
    const layoutChanges = new ResizeObserver(invalidateSize);
    const visibility = new MutationObserver(invalidateSize);
    function syncObserved() {
      const content = panel.querySelector('.inspector-content');
      const next = new Set([plane, status, surface, ...(content?.children ?? []), ...obstacles]);
      for (const node of observed) {
        if (!next.has(node)) {
          layoutChanges.unobserve(node);
          observed.delete(node);
        }
      }
      for (const node of next) {
        if (!observed.has(node)) {
          layoutChanges.observe(node);
          observed.add(node);
        }
      }
    }
    const contentChanges = new MutationObserver(() => {
      syncObserved();
      invalidateSize();
    });
    contentChanges.observe(surface, { childList: true, subtree: true });
    syncObserved();
    for (const node of obstacles) visibility.observe(node, { attributes: true, attributeFilter: ['hidden', 'inert'] });
    panel.addEventListener('focusin', schedule);
    panel.addEventListener('focusout', schedule);
    panel.addEventListener('click', schedule);
    document.addEventListener('toggle', schedule, true);
    const prevSide = panel.dataset.floatingSide;
    if (prevSide) motion.snapshot(panel);
    place();
    motion.play(panel);
    if (prevSide) {
      const animations = panel.getAnimations().filter(animation => animation.playState === 'running');
      if (animations.length) {
        panel.dataset.floatingMoving = 'true';
        Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
          if (alive) delete panel.dataset.floatingMoving;
        });
      }
    }
    return () => {
      alive = false;
      delete panel.dataset.floatingMoving;
      cancelAnimationFrame(frame);
      cameraChanges.disconnect();
      contentChanges.disconnect();
      visibility.disconnect();
      layoutChanges.disconnect();
      panel.removeEventListener('focusin', schedule);
      panel.removeEventListener('focusout', schedule);
      panel.removeEventListener('click', schedule);
      document.removeEventListener('toggle', schedule, true);
    };
  }, [panelRef, enabled, boardId, targetX, targetY, targetWidth, targetHeight, motion, onHiddenChange, sheetOpen]);
}

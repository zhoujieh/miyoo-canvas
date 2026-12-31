// @ts-check
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore } from '../canvas/canvas-camera-store.mjs';
import { isSceneLevelAvatarPin, resolveActiveTargetPinSuppression } from './companion-entry-model.mjs';
import {
  COMPANION_CHROME_SELECTORS,
  INSPECTOR_PANEL_SELECTOR,
  LEFT_NAV_PANEL_SELECTOR,
  collectCompanionLiveObstacles,
  companionAnchorSignature,
  companionLayoutSnapshotSignature,
  isPointNearUnifiedPin,
  measureCompanionLayoutSnapshot,
  measureDomAnchor,
  measureSceneNavItemRect,
  projectWorldPointToScreen,
  readCompanionChromeRects,
  readCompanionViewportRect,
  shouldSyncCompanionAnchor,
  toPlainRect,
} from './companion-anchor-geometry.mjs';

/** @public */
export {
  COMPANION_CHROME_SELECTORS,
  collectCompanionLiveObstacles,
  companionAnchorSignature,
  companionLayoutSnapshotSignature,
  isPointNearUnifiedPin,
  isSceneLevelAvatarPin,
  measureCompanionLayoutSnapshot,
  measureDomAnchor,
  measureSceneNavItemRect,
  projectWorldPointToScreen,
  readCompanionChromeRects,
  readCompanionViewportRect,
  resolveActiveTargetPinSuppression,
  shouldSyncCompanionAnchor,
};

function createCoalescedFrame(/** @type {any} */ callback, /** @type {any} */ {
  scheduleFrame = (/** @type {any} */ cb) => requestAnimationFrame(cb),
  cancelFrame = (/** @type {any} */ id) => cancelAnimationFrame(id),
} = {}) {
  let rafId = /** @type {any} */ (null);
  let disposed = false;
  return {
    schedule() {
      if (disposed || rafId !== null) return;
      rafId = scheduleFrame(() => {
        rafId = null;
        if (!disposed) callback();
      });
    },
    dispose() {
      disposed = true;
      if (rafId !== null) {
        cancelFrame(rafId);
        rafId = null;
      }
    },
  };
}

/** @param {any} doc */
function resolveWorkspaceChromeElements(doc) {
  const leftPanelEl = doc?.querySelector?.(LEFT_NAV_PANEL_SELECTOR)
    ?? doc?.querySelector?.('#desktop-scenes')
    ?? null;
  const inspectorEl = doc?.querySelector?.(INSPECTOR_PANEL_SELECTOR)
    ?? doc?.querySelector?.('#canvas-inspector')
    ?? null;
  const toolbarEl = doc?.querySelector?.('.canvas-controls') ?? null;
  const statusBarEl = doc?.querySelector?.('.workspace-statusbar') ?? null;
  return { leftPanelEl, inspectorEl, toolbarEl, statusBarEl };
}

/** @param {any} opts */
function attachChromeObservers(opts) {
  const { plane, chromeEls, MutationObserverCtor, ResizeObserverCtor, onChromeMutated, onPlaneMutated } = opts;
  const { leftPanelEl, inspectorEl, toolbarEl, statusBarEl } = chromeEls;
  let mutObserver = null;
  if (MutationObserverCtor) {
    mutObserver = new MutationObserverCtor((/** @type {any} */ records) => {
      for (const rec of records ?? []) {
        if (rec?.target && rec.target !== plane) {
          onChromeMutated();
          return;
        }
      }
      onPlaneMutated();
    });
    mutObserver.observe(plane, {
      attributes: true,
      attributeFilter: ['data-board-moving', 'data-marquee', 'data-space-pan', 'data-camera-moving'],
    });
    for (const panelEl of [leftPanelEl, inspectorEl]) {
      if (panelEl && panelEl !== plane) {
        mutObserver.observe(panelEl, { attributes: true, attributeFilter: ['inert', 'hidden', 'data-collapsed'] });
      }
    }
  }
  let resizeObserver = null;
  if (ResizeObserverCtor) {
    resizeObserver = new ResizeObserverCtor(onChromeMutated);
    for (const el of [plane, leftPanelEl, inspectorEl, toolbarEl, statusBarEl]) {
      if (el) resizeObserver.observe(el);
    }
  }
  return () => {
    mutObserver?.disconnect?.();
    resizeObserver?.disconnect?.();
  };
}

/**
 * 工作区固定壳层与交互手势观测器：
 * - 通过单个 `ResizeObserver` 缓存 `.canvas-plane` 原点与 4 个固定工作区壳层面板矩形；
 * - 监听真实 `.workspace-left-shell` / `.workspace-right-pane` 的 `data-collapsed` / `inert` / `hidden`；
 * - 通过 `cameraStore` 订阅相机移动/停稳状态，相机平移/缩放热路径 0 次 Reflow。
 */
export function observeWorkspaceChrome(/** @type {any} */ {
  plane,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  cameraStore = canvasCameraStore,
  anchorStore = canvasAnchorStore,
  bridges = null,
  getAnchor = null,
  onGestureChange,
  onRemeasure,
  MutationObserverCtor = typeof MutationObserver === 'function' ? MutationObserver : null,
  ResizeObserverCtor = typeof ResizeObserver === 'function' ? ResizeObserver : null,
  scheduleFrame,
  cancelFrame,
}) {
  if (!plane) return () => {};
  let lastBusy = false;
  let layoutDirty = false;
  let cachedPlaneRect = toPlainRect(plane.getBoundingClientRect?.());
  let cachedChromeRects = readCompanionChromeRects(doc);
  let cachedViewportRect = readCompanionViewportRect();

  const refreshChromeCache = () => {
    cachedPlaneRect = toPlainRect(plane.getBoundingClientRect?.());
    cachedChromeRects = readCompanionChromeRects(doc);
    cachedViewportRect = readCompanionViewportRect();
  };

  const isPlaneBusy = () => Boolean(
    plane.hasAttribute?.('data-board-moving')
    || plane.hasAttribute?.('data-marquee')
    || plane.hasAttribute?.('data-space-pan')
    || plane.hasAttribute?.('data-camera-moving')
    || cameraStore?.getSnapshot?.()?.moving,
  );

  const scheduler = createCoalescedFrame(
    () => {
      if (isPlaneBusy()) return;
      const bumpLayout = layoutDirty;
      layoutDirty = false;
      const snapshot = measureCompanionLayoutSnapshot(typeof getAnchor === 'function' ? getAnchor() : null, {
        doc,
        plane,
        planeRect: cachedPlaneRect,
        chromeRects: cachedChromeRects,
        viewportRect: cachedViewportRect,
        anchorStore,
        cameraStore,
      });
      onRemeasure?.({ bumpLayout, snapshot });
    },
    scheduleFrame || cancelFrame ? { scheduleFrame, cancelFrame } : undefined,
  );

  const notifyBusy = () => {
    const busy = isPlaneBusy();
    if (busy !== lastBusy) {
      lastBusy = busy;
      onGestureChange?.(busy);
    }
    return busy;
  };

  const scheduleChromeRemeasure = () => {
    refreshChromeCache();
    layoutDirty = true;
    scheduler.schedule();
  };

  const scheduleAlgebraicRemeasure = (bump = true) => {
    if (bump) layoutDirty = true;
    scheduler.schedule();
  };

  const disconnectObservers = attachChromeObservers({
    plane,
    chromeEls: resolveWorkspaceChromeElements(doc),
    MutationObserverCtor,
    ResizeObserverCtor,
    onChromeMutated: scheduleChromeRemeasure,
    onPlaneMutated: () => { if (!notifyBusy()) scheduleAlgebraicRemeasure(true); },
  });

  const unsubCameraMoving = cameraStore?.subscribeSelector?.(
    (/** @type {any} */ snap) => Boolean(snap?.moving),
    () => { if (!notifyBusy()) scheduleAlgebraicRemeasure(true); },
  );
  const unsubCameraSettled = cameraStore?.subscribeSettled?.(() => {
    if (!notifyBusy()) scheduleAlgebraicRemeasure(true);
  });
  const unsubAnchor = anchorStore?.subscribe?.(() => {
    if (!isPlaneBusy()) scheduleAlgebraicRemeasure(true);
  });
  const unsubBridge = bridges?.subscribe?.(() => {
    if (!isPlaneBusy()) scheduleAlgebraicRemeasure(false);
  });

  win?.addEventListener?.('resize', scheduleChromeRemeasure, { passive: true });
  scheduleAlgebraicRemeasure(false);

  return () => {
    scheduler.dispose();
    disconnectObservers();
    unsubCameraMoving?.();
    unsubCameraSettled?.();
    unsubAnchor?.();
    unsubBridge?.();
    win?.removeEventListener?.('resize', scheduleChromeRemeasure);
  };
}

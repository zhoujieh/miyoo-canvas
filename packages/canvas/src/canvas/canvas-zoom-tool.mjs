// @ts-check
/**
 * Figma 风格 `Z` 键框选放大 / 单击定点缩放纯逻辑与状态机（零 DOM 依赖）。
 */

export const ZOOM_DRAG_THRESHOLD_PX = 6;
export const ZOOM_CLICK_FACTOR = 1.6;
export const ZOOM_BOX_PADDING_PX = 24;

const defaultClampZoom = (/** @type {any} */ zoom) => Math.min(5, Math.max(0.02, zoom));

/**
 * 判定 keydown 事件是否为单按 `Z`（允许 `Option/Alt+Z`，严格排除 `Cmd/Ctrl/Shift` 组合与长按 repeat）。
 */
export function isZoomToolKeyDown(/** @type {any} */ event) {
  if (!event || event.repeat || event.metaKey || event.ctrlKey || event.shiftKey) return false;
  const key = String(event.key ?? '').toLowerCase();
  return key === 'z' || (Boolean(event.altKey) && event.code === 'KeyZ');
}

/**
 * 判定 keyup 事件是否为释放 `Z` 键。
 */
export function isZoomToolKeyUp(/** @type {any} */ event) {
  if (!event) return false;
  return String(event.key ?? '').toLowerCase() === 'z' || event.code === 'KeyZ';
}

/**
 * 判定缩放指针手势是否超过框选阈值（移动距离 > 6px 为框选放大，<= 6px 为单击定点缩放）。
 */
export function isZoomDragGesture(/** @type {any} */ start, /** @type {any} */ end, /** @type {any} */ threshold = ZOOM_DRAG_THRESHOLD_PX) {
  if (!start || !end) return false;
  return Math.hypot((end.x ?? 0) - (start.x ?? 0), (end.y ?? 0) - (start.y ?? 0)) > threshold;
}

/**
 * 计算单击定点缩放目标相机：保持 `(anchorX, anchorY)` 下方的世界坐标不动，按 `factor` 放大或缩小。
 */
export function computeClickZoomCamera(/** @type {any} */ {
  camera,
  anchorX,
  anchorY,
  zoomOut = false,
  factor = ZOOM_CLICK_FACTOR,
  clamp = defaultClampZoom,
}) {
  const prevS = Number.isFinite(camera?.s) && camera.s > 0 ? camera.s : 1;
  const prevX = Number.isFinite(camera?.x) ? camera.x : 0;
  const prevY = Number.isFinite(camera?.y) ? camera.y : 0;
  const ax = Number.isFinite(anchorX) ? anchorX : 0;
  const ay = Number.isFinite(anchorY) ? anchorY : 0;
  const nextS = clamp(zoomOut ? prevS / factor : prevS * factor);
  return {
    x: prevX + ax / prevS - ax / nextS,
    y: prevY + ay / prevS - ay / nextS,
    s: nextS,
  };
}

/**
 * 计算拖拽框选放大目标相机：将视口局部矩形 `box` 对应的世界区域居中缩放到充满可见视口 `viewportLocal`。
 */
export function computeBoxZoomCamera(/** @type {any} */ {
  camera,
  box,
  viewportLocal,
  padding = ZOOM_BOX_PADDING_PX,
  clamp = defaultClampZoom,
}) {
  const prevS = Number.isFinite(camera?.s) && camera.s > 0 ? camera.s : 1;
  const prevX = Number.isFinite(camera?.x) ? camera.x : 0;
  const prevY = Number.isFinite(camera?.y) ? camera.y : 0;
  const worldLeft = prevX + box.left / prevS;
  const worldTop = prevY + box.top / prevS;
  const worldWidth = Math.max(1, box.width / prevS);
  const worldHeight = Math.max(1, box.height / prevS);
  const worldCenterX = worldLeft + worldWidth / 2;
  const worldCenterY = worldTop + worldHeight / 2;

  const availW = Math.max(40, (viewportLocal.right - viewportLocal.left) - padding * 2);
  const availH = Math.max(40, (viewportLocal.bottom - viewportLocal.top) - padding * 2);
  const viewCenterX = (viewportLocal.left + viewportLocal.right) / 2;
  const viewCenterY = (viewportLocal.top + viewportLocal.bottom) / 2;

  const nextS = clamp(Math.min(availW / worldWidth, availH / worldHeight));
  return {
    x: worldCenterX - viewCenterX / nextS,
    y: worldCenterY - viewCenterY / nextS,
    s: nextS,
  };
}

/**
 * Figma `Z` 键双退出手感状态机：
 * - 按住 `Z` 临时使用（Spring-loaded）：按住 `Z` 完成一次框选或单击后，松开 `Z` 自动退回 `preview`（若拖拽中先松开 `Z`，则松手完成缩放后立即退回 `preview`）；
 * - 短按 `Z` 持续缩放态：未操作即松开 `Z` 保持 `zoom` 态，后续按 `Esc` / `V` 或再次按 `Z` 退出回 `preview`。
 */
export function createZoomKeySession() {
  let zKeyDown = false;
  let usedWhileZDown = false;
  let pointerActive = false;
  let pendingExitAfterDrag = false;

  return {
    onKeyDown(/** @type {any} */ { mode }) {
      zKeyDown = true;
      usedWhileZDown = false;
      pendingExitAfterDrag = false;
      if (mode === 'zoom') {
        return { nextMode: 'preview' };
      }
      return { nextMode: 'zoom' };
    },
    onPointerDown() {
      pointerActive = true;
      if (zKeyDown) usedWhileZDown = true;
    },
    onPointerEnd() {
      pointerActive = false;
      if (zKeyDown) usedWhileZDown = true;
      if (pendingExitAfterDrag) {
        pendingExitAfterDrag = false;
        usedWhileZDown = false;
        return { exitToPreview: true };
      }
      return { exitToPreview: false };
    },
    onPointerCancel() {
      pointerActive = false;
      const shouldExit = pendingExitAfterDrag;
      pendingExitAfterDrag = false;
      if (shouldExit) usedWhileZDown = false;
      return { exitToPreview: shouldExit };
    },
    onKeyUp(/** @type {any} */ { mode }) {
      if (!zKeyDown) return { exitToPreview: false };
      zKeyDown = false;
      if (mode !== 'zoom' || !usedWhileZDown) {
        usedWhileZDown = false;
        pendingExitAfterDrag = false;
        return { exitToPreview: false };
      }
      if (pointerActive) {
        pendingExitAfterDrag = true;
        return { exitToPreview: false };
      }
      usedWhileZDown = false;
      return { exitToPreview: true };
    },
    reset() {
      zKeyDown = false;
      usedWhileZDown = false;
      pointerActive = false;
      pendingExitAfterDrag = false;
    },
    getState() {
      return { zKeyDown, usedWhileZDown, pointerActive, pendingExitAfterDrag };
    },
  };
}

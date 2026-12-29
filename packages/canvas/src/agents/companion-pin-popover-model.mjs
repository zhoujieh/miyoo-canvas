// @ts-check
/**
 * 独立气泡上下文激活浮层（Popover）锚边紧贴定位求解器（纯函数、零 DOM 依赖）。
 *
 * 第一性原理几何规则：
 * 1) 彻底豁免所有画布内容层障碍：不排斥当前画板、相邻画板、画板标题栏或分组标题，仅受工作区安全视口 `safe` 约束；
 * 2) 上下方向确定性决策：
 *    - `H_top = (py - r - gap) - safe.top`、`H_bottom = safe.bottom - (py + r + gap)`；
 *    - 优先 `side = 'top'`（`H_top >= H_comfort`），不足自动翻 `side = 'bottom'`；
 *    - 仅在极端扁平视口（上下净高均不足最小舒适阈值）时回退侧贴 `'right'` / `'left'`；
 * 3) CSS 锚边焊死精确 `8px` 间距（彻底与卡片实际渲染高度解耦）：
 *    - `side === 'top'`：输出 `anchorEdge: 'bottom'`、`bottom = Math.round(viewport.height - (py - r - gap))`、`top: null`；
 *    - `side === 'bottom'`：输出 `anchorEdge: 'top'`、`top = Math.round(py + r + gap)`、`bottom: null`；
 * 4) 水平居中对齐气泡 + 指向气泡中心的动态 `transformOrigin` + 极窄 `64×16px` `hoverBridge` 热区。
 */

export const PIN_POPOVER_GAP_PX = 8;
export const PIN_POPOVER_DEFAULT_PIN_SIZE = 34;
export const PIN_POPOVER_MAX_HEIGHT_PX = 520;
export const PIN_POPOVER_MIN_HEIGHT_PX = 160;
export const PIN_POPOVER_MIN_VERTICAL_HEIGHT_PX = 220;
export const PIN_POPOVER_COMFORT_HEIGHT_COMPOSER = 88;
export const PIN_POPOVER_COMFORT_HEIGHT_CARD = 320;
export const PIN_POPOVER_COMPOSER_WIDTH = 368;
export const PIN_POPOVER_CARD_WIDTH = 420;
export const PIN_POPOVER_ORIGIN_INSET_PX = 20;
export const PIN_POPOVER_BRIDGE_SPAN_PX = 64;
export const PIN_POPOVER_BRIDGE_OVERLAP_PX = 4;
export const PIN_POPOVER_SAFE_PADDING_PX = 12;

const COMPOSER_PHASES = new Set(['composer', 'comment-draft']);

function clamp(/** @type {any} */ value, /** @type {any} */ min, /** @type {any} */ max) {
  if (max < min) return min;
  return Math.max(min, Math.min(value, max));
}

function normalizeViewport(/** @type {any} */ raw) {
  const left = Number.isFinite(raw?.left) ? raw.left : (Number.isFinite(raw?.x) ? raw.x : 0);
  const top = Number.isFinite(raw?.top) ? raw.top : (Number.isFinite(raw?.y) ? raw.y : 0);
  const width = Number.isFinite(raw?.width) && raw.width > 0
    ? raw.width
    : (Number.isFinite(raw?.right) && raw.right > left ? raw.right - left : 1280);
  const height = Number.isFinite(raw?.height) && raw.height > 0
    ? raw.height
    : (Number.isFinite(raw?.bottom) && raw.bottom > top ? raw.bottom - top : 720);
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

function normalizeSafeViewport(/** @type {any} */ raw, /** @type {any} */ viewport) {
  if (!raw || typeof raw !== 'object') {
    const pad = PIN_POPOVER_SAFE_PADDING_PX;
    const left = viewport.left + pad;
    const top = viewport.top + pad;
    const right = Math.max(left, viewport.right - pad);
    const bottom = Math.max(top, viewport.bottom - pad);
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }
  const left = Number.isFinite(raw.left) ? raw.left : (Number.isFinite(raw.x) ? raw.x : viewport.left);
  const top = Number.isFinite(raw.top) ? raw.top : (Number.isFinite(raw.y) ? raw.y : viewport.top);
  const right = Number.isFinite(raw.right)
    ? raw.right
    : (Number.isFinite(raw.width) ? left + raw.width : viewport.right);
  const bottom = Number.isFinite(raw.bottom)
    ? raw.bottom
    : (Number.isFinite(raw.height) ? top + raw.height : viewport.bottom);
  const safeRight = Math.max(left, right);
  const safeBottom = Math.max(top, bottom);
  return {
    left,
    top,
    right: safeRight,
    bottom: safeBottom,
    width: safeRight - left,
    height: safeBottom - top,
  };
}

function resolveComfortHeight(/** @type {any} */ phase) {
  return COMPOSER_PHASES.has(phase)
    ? PIN_POPOVER_COMFORT_HEIGHT_COMPOSER
    : PIN_POPOVER_COMFORT_HEIGHT_CARD;
}

function resolveDefaultWidth(/** @type {any} */ phase) {
  return COMPOSER_PHASES.has(phase)
    ? PIN_POPOVER_COMPOSER_WIDTH
    : PIN_POPOVER_CARD_WIDTH;
}

function chooseSide(/** @type {any} */ { hTop, hBottom, wLeft, wRight, comfortHeight, minVerticalHeight, width, lockedSide }) {
  if (lockedSide === 'top' && hTop >= minVerticalHeight) return 'top';
  if (lockedSide === 'bottom' && hBottom >= minVerticalHeight) return 'bottom';
  if (lockedSide === 'right' && wRight >= width && hTop < minVerticalHeight && hBottom < minVerticalHeight) return 'right';
  if (lockedSide === 'left' && wLeft >= width && hTop < minVerticalHeight && hBottom < minVerticalHeight) return 'left';

  if (hTop >= comfortHeight) return 'top';
  if (hBottom >= comfortHeight) return 'bottom';
  if (Math.max(hTop, hBottom) >= minVerticalHeight) {
    return hTop >= hBottom ? 'top' : 'bottom';
  }
  if (wRight >= width) return 'right';
  if (wLeft >= width) return 'left';
  return wRight >= wLeft ? 'right' : 'left';
}

function clampMaxHeight(/** @type {any} */ availableHeight) {
  return Math.min(
    PIN_POPOVER_MAX_HEIGHT_PX,
    Math.max(PIN_POPOVER_MIN_HEIGHT_PX, Math.floor(availableHeight)),
  );
}

/**
 * 计算气泡展开浮层（会话卡 / 极简胶囊）的紧贴锚边定位、动态变换原点与紧凑 `64×16px` 悬停桥。
 */
export function computePinPopoverPlacement(/** @type {any} */ {
  pinScreenPoint,
  pinSize = PIN_POPOVER_DEFAULT_PIN_SIZE,
  viewport,
  safe,
  phase = 'session-card',
  width,
  lockedSide = null,
  gap = PIN_POPOVER_GAP_PX,
} = {}) {
  if (!pinScreenPoint || !Number.isFinite(pinScreenPoint.x) || !Number.isFinite(pinScreenPoint.y)) {
    return null;
  }

  const vp = normalizeViewport(viewport);
  const safeRect = normalizeSafeViewport(safe, vp);
  const effectivePinSize = Number.isFinite(pinSize) && pinSize > 0 ? pinSize : PIN_POPOVER_DEFAULT_PIN_SIZE;
  const r = effectivePinSize / 2;
  const effectiveGap = Number.isFinite(gap) && gap >= 0 ? gap : PIN_POPOVER_GAP_PX;
  const px = pinScreenPoint.x;
  const py = pinScreenPoint.y;

  const baseWidth = Number.isFinite(width) && width > 0 ? width : resolveDefaultWidth(phase);
  const resolvedWidth = safeRect.width > 0 ? Math.min(baseWidth, safeRect.width) : baseWidth;
  const comfortHeight = resolveComfortHeight(phase);
  const minVerticalHeight = Math.min(PIN_POPOVER_MIN_VERTICAL_HEIGHT_PX, comfortHeight);

  const hTop = (py - r - effectiveGap) - safeRect.top;
  const hBottom = safeRect.bottom - (py + r + effectiveGap);
  const wRight = safeRect.right - (px + r + effectiveGap);
  const wLeft = (px - r - effectiveGap) - safeRect.left;

  const side = chooseSide({
    hTop,
    hBottom,
    wLeft,
    wRight,
    comfortHeight,
    minVerticalHeight,
    width: resolvedWidth,
    lockedSide,
  });

  const bridgeOverlap = PIN_POPOVER_BRIDGE_OVERLAP_PX;
  const bridgeThickness = Math.round(effectiveGap + bridgeOverlap * 2);
  const bridgeSpan = PIN_POPOVER_BRIDGE_SPAN_PX;
  const availableSpace = { top: hTop, bottom: hBottom, left: wLeft, right: wRight };

  if (side === 'top' || side === 'bottom') {
    const roundedWidth = Math.round(resolvedWidth);
    const rawLeft = clamp(px - roundedWidth / 2, safeRect.left, safeRect.right - roundedWidth);
    const left = Math.round(rawLeft);
    const originInset = Math.min(PIN_POPOVER_ORIGIN_INSET_PX, roundedWidth / 2);
    const originX = Math.round(clamp(px - left, originInset, roundedWidth - originInset));
    const bridgeCenterX = left + originX;
    const bridgeLeft = Math.round(bridgeCenterX - bridgeSpan / 2);

    if (side === 'top') {
      const bottom = Math.round(vp.height - (py - r - effectiveGap));
      const maxHeight = clampMaxHeight(hTop);
      const bridgeTop = Math.round(py - r - effectiveGap - bridgeOverlap);
      return {
        side: 'top',
        anchorEdge: 'bottom',
        left,
        top: null,
        bottom,
        width: roundedWidth,
        maxHeight,
        originX,
        originY: null,
        transformOrigin: `${originX}px 100%`,
        hoverBridge: {
          left: bridgeLeft,
          top: bridgeTop,
          right: bridgeLeft + bridgeSpan,
          bottom: bridgeTop + bridgeThickness,
          width: bridgeSpan,
          height: bridgeThickness,
        },
        gap: effectiveGap,
        availableSpace,
      };
    }

    const top = Math.round(py + r + effectiveGap);
    const maxHeight = clampMaxHeight(hBottom);
    const bridgeTop = Math.round(py + r - bridgeOverlap);
    return {
      side: 'bottom',
      anchorEdge: 'top',
      left,
      top,
      bottom: null,
      width: roundedWidth,
      maxHeight,
      originX,
      originY: null,
      transformOrigin: `${originX}px 0%`,
      hoverBridge: {
        left: bridgeLeft,
        top: bridgeTop,
        right: bridgeLeft + bridgeSpan,
        bottom: bridgeTop + bridgeThickness,
        width: bridgeSpan,
        height: bridgeThickness,
      },
      gap: effectiveGap,
      availableSpace,
    };
  }

  // 极端扁平视口回退：侧贴 `'right'` / `'left'`，紧贴 `px ± (r + gap)`，顶底钳位在 `safe` 内
  const maxHeight = clampMaxHeight(safeRect.height);
  const effectiveHeight = Math.min(maxHeight, safeRect.height > 0 ? safeRect.height : maxHeight);
  const sideAvailableW = side === 'right' ? wRight : wLeft;
  const sideWidth = Math.round(
    sideAvailableW >= 200 ? Math.min(resolvedWidth, sideAvailableW) : resolvedWidth,
  );
  const rawLeft = side === 'right'
    ? px + r + effectiveGap
    : px - r - effectiveGap - sideWidth;
  const left = Math.round(clamp(rawLeft, safeRect.left, safeRect.right - sideWidth));
  const rawTop = clamp(py - effectiveHeight / 2, safeRect.top, safeRect.bottom - effectiveHeight);
  const top = Math.round(rawTop);
  const originInsetY = Math.min(PIN_POPOVER_ORIGIN_INSET_PX, effectiveHeight / 2);
  const originY = Math.round(clamp(py - top, originInsetY, effectiveHeight - originInsetY));
  const bridgeTop = Math.round(top + originY - bridgeSpan / 2);
  const bridgeLeft = side === 'right'
    ? Math.round(px + r - bridgeOverlap)
    : Math.round(px - r - effectiveGap - bridgeOverlap);

  return {
    side,
    anchorEdge: 'top',
    left,
    top,
    bottom: null,
    width: sideWidth,
    maxHeight,
    originX: null,
    originY,
    transformOrigin: side === 'right' ? `0% ${originY}px` : `100% ${originY}px`,
    hoverBridge: {
      left: bridgeLeft,
      top: bridgeTop,
      right: bridgeLeft + bridgeThickness,
      bottom: bridgeTop + bridgeSpan,
      width: bridgeThickness,
      height: bridgeSpan,
    },
    gap: effectiveGap,
    availableSpace,
  };
}

/**
 * 将 `computePinPopoverPlacement` 输出转换为可直接挂在浮层根节点的定位内联样式对象。
 */
export function buildPinPopoverStyle(/** @type {any} */ placement) {
  if (!placement) return null;
  return {
    left: `${placement.left}px`,
    top: placement.anchorEdge === 'top' && placement.top !== null ? `${placement.top}px` : 'auto',
    bottom: placement.anchorEdge === 'bottom' && placement.bottom !== null ? `${placement.bottom}px` : 'auto',
    width: `${placement.width}px`,
    transformOrigin: placement.transformOrigin,
    '--companion-max-h': `${placement.maxHeight}px`,
  };
}

/**
 * 头像圆形容器本体（`PIN_SIZE × PIN_SIZE`、`border-radius: 50%`）原地双向形变几何求解器：
 * - 锚定在头像圆形容器自身的精确屏幕边界 `[px - r, py - r, px + r, py + r]`，彻底消除脱离头像外侧 8px 悬空割裂感；
 * - 垂直优先向上生长（`side = 'top'`，`bottom` 锁在头像底边 `py + r`），顶侧空间不足翻向下生长（`side = 'bottom'`，`top` 锁在头像顶边 `py - r`）；
 * - 水平优先向右舒展（`expandDir = 'right'`，`left = px - r`），右侧不足自动翻左（`expandDir = 'left'`，`left = px + r - width`），兼顾全视口安全区钳位；
 * - 同时输出原始头像圆形精确回缩目标 `pinLeft / pinTop / collapsedBottom / collapsedTop / pinSize / pinRadius`，确保展开与回缩 1:1 物理对称。
 */
export function computePinContainerMorphPlacement(/** @type {any} */ {
  pinScreenPoint,
  pinSize = PIN_POPOVER_DEFAULT_PIN_SIZE,
  viewport,
  safe,
  phase = 'composer',
  width,
  lockedSide = null,
  lockedExpandDir = null,
} = {}) {
  if (!pinScreenPoint || !Number.isFinite(pinScreenPoint.x) || !Number.isFinite(pinScreenPoint.y)) {
    return null;
  }

  const vp = normalizeViewport(viewport);
  const safeRect = normalizeSafeViewport(safe, vp);
  const effectivePinSize = Math.round(Number.isFinite(pinSize) && pinSize > 0 ? pinSize : PIN_POPOVER_DEFAULT_PIN_SIZE);
  const r = effectivePinSize / 2;
  const pinRadius = Math.round(r);
  const px = pinScreenPoint.x;
  const py = pinScreenPoint.y;

  const pinLeft = Math.round(px - r);
  const pinTop = Math.round(py - r);
  const collapsedBottom = Math.round(vp.height - (py + r));
  const collapsedTop = pinTop;

  const baseWidth = Number.isFinite(width) && width > 0 ? width : resolveDefaultWidth(phase);
  const resolvedWidth = Math.round(safeRect.width > 0 ? Math.min(baseWidth, safeRect.width) : baseWidth);
  const expandDirWidth = safeRect.width > 0
    ? Math.min(Math.max(resolvedWidth, PIN_POPOVER_CARD_WIDTH), safeRect.width)
    : Math.max(resolvedWidth, PIN_POPOVER_CARD_WIDTH);
  const comfortHeight = Math.max(resolveComfortHeight(phase), PIN_POPOVER_COMFORT_HEIGHT_CARD);
  const minVerticalHeight = Math.min(PIN_POPOVER_MIN_VERTICAL_HEIGHT_PX, comfortHeight);

  const hTop = (py + r) - safeRect.top;
  const hBottom = safeRect.bottom - (py - r);
  const wFromPinLeft = safeRect.right - pinLeft;
  const wToPinRight = (px + r) - safeRect.left;

  let side;
  if (lockedSide === 'top' && hTop >= minVerticalHeight) side = 'top';
  else if (lockedSide === 'bottom' && hBottom >= minVerticalHeight) side = 'bottom';
  else if (hTop >= comfortHeight) side = 'top';
  else if (hBottom >= comfortHeight) side = 'bottom';
  else side = hTop >= hBottom ? 'top' : 'bottom';

  let expandDir;
  if (lockedExpandDir === 'right' && wFromPinLeft >= expandDirWidth) expandDir = 'right';
  else if (lockedExpandDir === 'left' && wToPinRight >= expandDirWidth) expandDir = 'left';
  else if (wFromPinLeft >= expandDirWidth) expandDir = 'right';
  else if (wToPinRight >= expandDirWidth) expandDir = 'left';
  else expandDir = wFromPinLeft >= wToPinRight ? 'right' : 'left';

  const rawLeft = expandDir === 'right' ? pinLeft : (px + r - resolvedWidth);
  const left = Math.round(clamp(rawLeft, safeRect.left, safeRect.right - resolvedWidth));
  const right = Math.round(vp.width - (left + resolvedWidth));
  const collapsedRight = Math.round(vp.width - (pinLeft + effectivePinSize));
  const originInset = Math.min(pinRadius, resolvedWidth / 2);
  const originX = Math.round(clamp(px - left, originInset, resolvedWidth - originInset));

  const bridgePad = 10;
  const bridgeSize = effectivePinSize + bridgePad * 2;
  const hoverBridge = {
    left: Math.round(px - bridgeSize / 2),
    top: Math.round(py - bridgeSize / 2),
    right: Math.round(px - bridgeSize / 2) + bridgeSize,
    bottom: Math.round(py - bridgeSize / 2) + bridgeSize,
    width: bridgeSize,
    height: bridgeSize,
  };

  if (side === 'top') {
    const clampedBaseY = clamp(py + r, safeRect.top + effectivePinSize, safeRect.bottom);
    const bottom = Math.round(vp.height - clampedBaseY);
    const maxHeight = clampMaxHeight(clampedBaseY - safeRect.top);
    return {
      side: 'top',
      expandDir,
      anchorEdge: 'bottom',
      left,
      right,
      top: null,
      bottom,
      width: resolvedWidth,
      maxHeight,
      originX,
      originY: null,
      transformOrigin: `${originX}px 100%`,
      pinLeft,
      pinTop,
      collapsedRight,
      collapsedBottom,
      collapsedTop,
      pinSize: effectivePinSize,
      pinRadius,
      hoverBridge,
      gap: 0,
      availableSpace: { top: hTop, bottom: hBottom, left: wToPinRight, right: wFromPinLeft },
    };
  }

  const clampedTopY = clamp(py - r, safeRect.top, safeRect.bottom - effectivePinSize);
  const top = Math.round(clampedTopY);
  const maxHeight = clampMaxHeight(safeRect.bottom - clampedTopY);
  return {
    side: 'bottom',
    expandDir,
    anchorEdge: 'top',
    left,
    right,
    top,
    bottom: null,
    width: resolvedWidth,
    maxHeight,
    originX,
    originY: null,
    transformOrigin: `${originX}px 0%`,
    pinLeft,
    pinTop,
    collapsedRight,
    collapsedBottom,
    collapsedTop,
    pinSize: effectivePinSize,
    pinRadius,
    hoverBridge,
    gap: 0,
    availableSpace: { top: hTop, bottom: hBottom, left: wToPinRight, right: wFromPinLeft },
  };
}


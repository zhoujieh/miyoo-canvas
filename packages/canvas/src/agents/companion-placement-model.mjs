// @ts-check
/**
 * 随行 MiYoo AI 入口空间避障定位求解器（纯函数、零 DOM 依赖）。
 * - 安全视口 `safe` 扣除可见左右侧栏、工具栏、底栏与视口内边距；
 * - 停靠方位 `side` 与水平展开方向 `expandDir` 解耦：优先向右，右侧放不下才翻左，展开/切卡/收起全程锁死基点边。
 */

export const COMPANION_STATES = Object.freeze({
  HIDDEN: 'hidden', PILL: 'pill', HOVER_ARMING: 'hover-arming',
  COMPOSER: 'composer', SESSION_CARD: 'session-card', HOVER_LEAVING: 'hover-leaving',
});

export const COMPANION_ANCHOR_KINDS = Object.freeze({
  SCENE_CREATED: 'scene-created', EMPTY_SCENE: 'empty-scene', BOARD: 'board', BOARDS: 'boards',
  SECTION: 'section', ELEMENT: 'element', PIN: 'pin', COMMENT_DRAFT: 'comment-draft',
});

export const COMPANION_PILL_SIZE = 44;
export const COMPANION_COMPOSER_WIDTH = 368;
export const COMPANION_COMPOSER_HEIGHT = 44;
export const COMPANION_CARD_WIDTH = 420;
export const COMPANION_CARD_HEIGHT = 460;
export const COMMENT_PIN_SIZE = 34;
export const COMMENT_PIN_GAP_PX = 10;
export const EDGE_HYSTERESIS_PX = 28;
export const ANCHOR_GAP_PX = 12;
export const ELEMENT_FALLBACK_GAP_PX = 10;
export const TOP_HEADING_EXTRA_GAP_PX = 10;
export const VIEWPORT_PADDING_PX = 12;

const VALID_SIDES = new Set(['left', 'right', 'top', 'bottom']);
const POINTER_FIRST_ANCHOR_KINDS = new Set([COMPANION_ANCHOR_KINDS.BOARD, COMPANION_ANCHOR_KINDS.BOARDS, COMPANION_ANCHOR_KINDS.SECTION]);
const POINTER_SIDE_ORDER = ['right', 'left', 'bottom', 'top'];
const LEFT_DOCK_THRESHOLD_PX = 32;
const ACTION_KINDS = new Set(['board-actions']);
const CHROME_KINDS = new Set(['inspector', 'toolbar', 'left-panel', 'bottom-bar']);
const GROW_ORIGIN_BY_EXPAND_DIR = /** @type {Record<string, any>} */ (Object.freeze({ left: 'right center', right: 'left center' }));

/** 水平展开方向独立求解：已锁定则沿用，否则优先向右，仅右侧安全视口余量不足时翻左。 */
export function resolveHorizontalExpandDirection(/** @type {any} */ {
  pillX = 0, targetWidth = COMPANION_COMPOSER_WIDTH, safe = null, lockedExpandDir = null,
} = {}) {
  if (lockedExpandDir === 'right' || lockedExpandDir === 'left') return lockedExpandDir;
  if (!safe) return 'right';
  const spaceRight = safe.right - pillX;
  const spaceLeft = (pillX + COMPANION_PILL_SIZE) - safe.left;
  if (spaceRight >= targetWidth) return 'right';
  if (spaceLeft >= targetWidth) return 'left';
  return spaceRight >= spaceLeft ? 'right' : 'left';
}

const clamp = (/** @type {any} */ value, /** @type {any} */ min, /** @type {any} */ max) => (max < min ? min : Math.max(min, Math.min(value, max)));
const isFinitePoint = (/** @type {any} */ pt) => Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
const rectCenter = (/** @type {any} */ r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

function normalizeRect(/** @type {any} */ rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left ?? rect.x);
  const top = Number(rect.top ?? rect.y);
  const width = Number(rect.width ?? rect.w ?? (Number(rect.right) - left));
  const height = Number(rect.height ?? rect.h ?? (Number(rect.bottom) - top));
  if (![left, top, width, height].every(Number.isFinite) || width < 0 || height < 0) return null;
  return {
    left, top, width, height, right: left + width, bottom: top + height,
    kind: rect.kind ?? 'obstacle',
    ...(rect.boardId ? { boardId: rect.boardId } : {}),
  };
}

function rectOverlapArea(/** @type {any} */ a, /** @type {any} */ b) {
  if (!a || !b) return 0;
  return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
    * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

function viewportOverflowArea(/** @type {any} */ box, /** @type {any} */ safe) {
  const inside = Math.max(0, Math.min(box.right, safe.right) - Math.max(box.left, safe.left))
    * Math.max(0, Math.min(box.bottom, safe.bottom) - Math.max(box.top, safe.top));
  return Math.max(0, Math.max(0, (box.right - box.left) * (box.bottom - box.top)) - inside);
}

function isSameRect(/** @type {any} */ a, /** @type {any} */ b) {
  return Boolean(a && b
    && Math.abs(a.left - b.left) <= 2 && Math.abs(a.top - b.top) <= 2
    && Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2);
}

function isActiveBoardObstacle(/** @type {any} */ obs, /** @type {any} */ activeBoardIds, /** @type {any} */ boardRect) {
  if (obs.kind === 'active-board') return true;
  if (obs.kind !== 'board' && obs.kind !== 'neighbor-board') return false;
  return (obs.boardId && activeBoardIds.size > 0) ? activeBoardIds.has(obs.boardId) : isSameRect(obs, boardRect);
}

function makePlacement(/** @type {any} */ {
  x, y, width, height, side, expandDir = null, pillX = null, pillY = null,
  growOrigin, degradedToBoard = false, overlapArea = 0, bridgeRect = null,
}) {
  const resolvedExpandDir = (expandDir === 'left' || expandDir === 'right')
    ? expandDir
    : (side === 'left' ? 'left' : 'right');
  const resolvedOrigin = growOrigin ?? GROW_ORIGIN_BY_EXPAND_DIR[resolvedExpandDir] ?? 'left center';
  return {
    x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height),
    side, expandDir: resolvedExpandDir,
    ...(Number.isFinite(pillX) ? { pillX: Math.round(pillX) } : null),
    ...(Number.isFinite(pillY) ? { pillY: Math.round(pillY) } : null),
    growOrigin: resolvedOrigin, degradedToBoard, overlapArea: Math.round(overlapArea), bridgeRect,
  };
}

function computeSafeViewport(/** @type {any} */ { viewport, inspectorRect, toolbarRect, leftPanelRect, bottomBarRect, padding }) {
  const vp = normalizeRect(viewport) ?? { left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 };
  const toolbar = normalizeRect(toolbarRect);
  const leftPanel = normalizeRect(leftPanelRect);
  const bottomBar = normalizeRect(bottomBarRect);
  const inspector = normalizeRect(inspectorRect);

  const hasVisibleLeftPanel = Boolean(leftPanel && leftPanel.width > 0 && leftPanel.height > 0 && leftPanel.right > vp.left);
  const hasVisibleRightInspector = Boolean(inspector && inspector.width > 0 && inspector.height > 0 && inspector.left >= vp.left + vp.width * 0.5);
  const toolbarRightLimit = toolbar ? Math.min(vp.right - padding, toolbar.left - padding) : (vp.right - padding);

  const safe = {
    left: leftPanel && hasVisibleLeftPanel ? Math.max(vp.left + padding, leftPanel.right + padding) : (vp.left + padding),
    top: vp.top + padding,
    right: inspector && hasVisibleRightInspector ? Math.min(toolbarRightLimit, inspector.left - padding) : toolbarRightLimit,
    bottom: bottomBar ? Math.min(vp.bottom - padding, bottomBar.top - padding) : (vp.bottom - padding),
  };
  if (safe.right <= safe.left + COMPANION_PILL_SIZE) safe.right = toolbarRightLimit;
  if (safe.right <= safe.left + COMPANION_PILL_SIZE) { safe.left = vp.left + padding; safe.right = vp.right - padding; }
  if (safe.bottom <= safe.top + COMPANION_PILL_SIZE) { safe.top = vp.top + padding; safe.bottom = vp.bottom - padding; }
  return { safe, leftPanel, hasVisibleLeftPanel };
}

/** 导出当前安全视口边界 `safe`（扣除左右面板、工具栏、底栏与视口内边距），供悬浮球自由拖拽约束与释放停驻复用。 */
export function computeCompanionSafeViewport(/** @type {any} */ {
  viewport = null, inspectorRect = null, toolbarRect = null, leftPanelRect = null, bottomBarRect = null, padding = VIEWPORT_PADDING_PX,
} = {}) {
  return computeSafeViewport({ viewport, inspectorRect, toolbarRect, leftPanelRect, bottomBarRect, padding }).safe;
}

/** 计算悬浮球相对当前落点 `(pillX, pillY)` 在安全视口 `safe` 内的 Motion `dragConstraints` 偏移边界。 */
export function computePillDragConstraints(/** @type {any} */ { pillX = 0, pillY = 0, safe = null } = {}) {
  if (!safe) return { left: 0, right: 0, top: 0, bottom: 0 };
  const maxX = Math.max(safe.left, safe.right - COMPANION_PILL_SIZE);
  const maxY = Math.max(safe.top, safe.bottom - COMPANION_PILL_SIZE);
  return {
    left: Math.round(Math.min(0, safe.left - pillX)), right: Math.round(Math.max(0, maxX - pillX)),
    top: Math.round(Math.min(0, safe.top - pillY)), bottom: Math.round(Math.max(0, maxY - pillY)),
  };
}

/** 用户自由拖动悬浮球停驻后的定位求解器：优先向右展开，右侧不足翻左，基点边缘锁死。 */
export function computeDraggedCompanionPlacement(/** @type {any} */ {
  draggedPos = null, safe = null, phase = COMPANION_STATES.PILL,
  surfaceWidth = null, surfaceHeight = null, lockedExpandDir = null,
} = {}) {
  if (!draggedPos || !Number.isFinite(draggedPos.x) || !Number.isFinite(draggedPos.y) || !safe) return null;
  const pillX = clamp(draggedPos.x, safe.left, safe.right - COMPANION_PILL_SIZE);
  const pillY = clamp(draggedPos.y, safe.top, safe.bottom - COMPANION_PILL_SIZE);
  const isPill = phase === COMPANION_STATES.PILL || phase === COMPANION_STATES.HOVER_ARMING;
  const isCard = phase === COMPANION_STATES.SESSION_CARD;
  const availW = Math.max(COMPANION_PILL_SIZE, safe.right - safe.left);
  const expandWidth = Math.min(Math.max(COMPANION_PILL_SIZE, surfaceWidth ?? (isCard ? COMPANION_CARD_WIDTH : COMPANION_COMPOSER_WIDTH)), availW);
  const expandHeight = surfaceHeight ?? (isCard ? COMPANION_CARD_HEIGHT : COMPANION_COMPOSER_HEIGHT);
  const expandDir = resolveHorizontalExpandDirection({ pillX, targetWidth: expandWidth, safe, lockedExpandDir });

  if (isPill) {
    return makePlacement({
      x: pillX, y: pillY, width: COMPANION_PILL_SIZE, height: COMPANION_PILL_SIZE,
      side: expandDir, expandDir, pillX, pillY, growOrigin: GROW_ORIGIN_BY_EXPAND_DIR[expandDir],
    });
  }

  const spaceRight = safe.right - pillX;
  const spaceLeft = (pillX + COMPANION_PILL_SIZE) - safe.left;
  const spaceBottom = safe.bottom - pillY;
  const spaceTop = (pillY + COMPANION_PILL_SIZE) - safe.top;
  const expandUp = spaceBottom < expandHeight && spaceTop > spaceBottom;
  const rawLeft = expandDir === 'left' ? (pillX + COMPANION_PILL_SIZE - expandWidth) : pillX;
  const fitsInDir = expandDir === 'left' ? (spaceLeft >= expandWidth) : (spaceRight >= expandWidth);
  const extremeNarrow = spaceRight < expandWidth && spaceLeft < expandWidth;
  const left = (fitsInDir || !extremeNarrow) ? rawLeft : clamp(rawLeft, safe.left, safe.right - expandWidth);
  const rawTop = expandUp ? (pillY + COMPANION_PILL_SIZE - expandHeight) : pillY;
  const dragGrowOrigin = `${expandDir === 'left' ? 'right' : 'left'} ${expandUp ? 'bottom' : 'center'}`;
  return makePlacement({
    x: left, y: clamp(rawTop, safe.top, safe.bottom - expandHeight),
    width: expandWidth, height: expandHeight, side: expandDir, expandDir, pillX, pillY,
    growOrigin: dragGrowOrigin,
  });
}

function buildObstacleList(/** @type {any} */ { anchor: _anchor, obstacles = [], inspectorRect, toolbarRect, leftPanelRect, bottomBarRect }) {
  const list = [];
  for (const raw of obstacles ?? []) {
    if (raw?.kind === 'board-heading' || raw?.kind === 'section-actions') continue;
    const r = normalizeRect(raw);
    if (r && r.width > 0 && r.height > 0) list.push(r);
  }
  for (const [raw, kind] of [[inspectorRect, 'inspector'], [toolbarRect, 'toolbar'], [leftPanelRect, 'left-panel'], [bottomBarRect, 'bottom-bar']]) {
    const r = normalizeRect(raw);
    if (r && r.width > 0 && r.height > 0) list.push({ ...r, kind });
  }
  return list;
}

function buildBoxForSide(/** @type {any} */ { side, pillX, pillY, width, height, safe, lockedExpandDir = null }) {
  const expandDir = resolveHorizontalExpandDirection({ pillX, targetWidth: width, safe, lockedExpandDir });
  const rawLeft = expandDir === 'left' ? (pillX + COMPANION_PILL_SIZE - width) : pillX;
  const spaceRight = safe.right - pillX;
  const spaceLeft = (pillX + COMPANION_PILL_SIZE) - safe.left;
  const fitsInDir = expandDir === 'left' ? (spaceLeft >= width) : (spaceRight >= width);
  const extremeNarrow = spaceRight < width && spaceLeft < width;
  const left = (fitsInDir || !extremeNarrow) ? rawLeft : clamp(rawLeft, safe.left, safe.right - width);
  const rawTop = side === 'top' ? (pillY + COMPANION_PILL_SIZE - height) : pillY;
  const top = clamp(rawTop, safe.top, safe.bottom - height);
  return {
    left, top, right: left + width, bottom: top + height, width, height,
    rawLeft, rawTop, expandDir, growOrigin: GROW_ORIGIN_BY_EXPAND_DIR[expandDir],
  };
}

function clearActionObstacles(/** @type {any} */ pillX, /** @type {any} */ pillY, /** @type {any} */ side, /** @type {any} */ actionObstacles, /** @type {any} */ gap, /** @type {any} */ hostRect) {
  let x = pillX;
  let y = pillY;
  const topClearance = gap + TOP_HEADING_EXTRA_GAP_PX;
  const pillBox = () => ({ left: x, top: y, right: x + COMPANION_PILL_SIZE, bottom: y + COMPANION_PILL_SIZE });

  if (side === 'top') {
    for (const obs of [...actionObstacles].sort((a, b) => b.top - a.top)) {
      if (hostRect && obs.top >= hostRect.top + 4 && rectOverlapArea(pillBox(), obs) <= 0) continue;
      const spanLeft = hostRect ? Math.min(x, hostRect.left) : x;
      const spanRight = hostRect ? Math.max(x + COMPANION_PILL_SIZE, hostRect.right) : (x + COMPANION_PILL_SIZE);
      if (Math.min(spanRight, obs.right) > Math.max(spanLeft, obs.left)
        && (y + COMPANION_PILL_SIZE) > (obs.top - topClearance)
        && y < (obs.bottom + gap)) {
        y = Math.min(y, obs.top - COMPANION_PILL_SIZE - topClearance);
      }
    }
    return { x, y };
  }

  for (const obs of [...actionObstacles].sort((a, b) => a.top - b.top)) {
    if (rectOverlapArea(pillBox(), obs) > 0) y = Math.max(y, obs.bottom + gap);
  }
  return { x, y };
}

function placeCommentDraft(/** @type {any} */ { anchor, safe, width, height, lockedSide }) {
  const pinOffset = COMMENT_PIN_SIZE / 2 + COMMENT_PIN_GAP_PX;
  const fitsRight = (anchor.point.x + pinOffset + width) <= safe.right;
  const side = (lockedSide === 'left' || lockedSide === 'right') ? lockedSide : (fitsRight ? 'right' : 'left');
  const rawX = side === 'right' ? (anchor.point.x + pinOffset) : (anchor.point.x - pinOffset - width);
  return makePlacement({
    x: clamp(rawX, safe.left, safe.right - width),
    y: clamp(anchor.point.y - height / 2, safe.top, safe.bottom - height),
    width,
    height,
    side,
    growOrigin: side === 'left' ? 'right center' : 'left center',
  });
}

function placeEmptyScene(/** @type {any} */ { anchor, safe, leftPanel, hasVisibleLeftPanel, lastPointerPoint, width, height, lockedSide, lockedExpandDir, isPill, availW, gap }) {
  const sceneNavItem = normalizeRect(anchor.sceneNavItemRect);
  const hasVisibleSceneNavItem = Boolean(sceneNavItem && sceneNavItem.width > 0 && sceneNavItem.height > 0);
  const hasPointer = isFinitePoint(lastPointerPoint);
  const leftDockLimitX = (hasVisibleLeftPanel ? leftPanel.right : 0) + LEFT_DOCK_THRESHOLD_PX;
  const isPointerNearLeftPanel = hasVisibleLeftPanel && hasPointer && lastPointerPoint.x <= leftDockLimitX;
  const isPointerInCanvas = hasPointer && lastPointerPoint.x > leftDockLimitX
    && lastPointerPoint.x >= safe.left && lastPointerPoint.x <= safe.right
    && lastPointerPoint.y >= safe.top && lastPointerPoint.y <= safe.bottom;

  if (hasVisibleLeftPanel && (anchor.preferSceneNavDock || isPointerNearLeftPanel || !isPointerInCanvas)) {
    const anchorCenterY = sceneNavItem && hasVisibleSceneNavItem
      ? (sceneNavItem.top + sceneNavItem.height / 2)
      : (hasPointer ? lastPointerPoint.y : (safe.top + (safe.bottom - safe.top) * 0.36));
    const pillX = clamp(leftPanel.right + gap, safe.left, safe.right - COMPANION_PILL_SIZE);
    const expandDir = resolveHorizontalExpandDirection({ pillX, targetWidth: isPill ? Math.min(COMPANION_COMPOSER_WIDTH, availW) : width, safe, lockedExpandDir });
    const box = isPill ? { left: pillX, top: clamp(anchorCenterY - height / 2, safe.top, safe.bottom - height), expandDir }
      : buildBoxForSide({ side: 'right', pillX, pillY: clamp(anchorCenterY - height / 2, safe.top, safe.bottom - height), width, height, safe, lockedExpandDir });
    return makePlacement({
      x: box.left, y: box.top, width, height, side: 'right', expandDir: box.expandDir, pillX, growOrigin: GROW_ORIGIN_BY_EXPAND_DIR[box.expandDir],
    });
  }

  if (anchor.preferSceneNavDock) {
    const anchorCenterY = sceneNavItem && hasVisibleSceneNavItem
      ? (sceneNavItem.top + sceneNavItem.height / 2)
      : (safe.top + Math.min(120, (safe.bottom - safe.top) * 0.25));
    return makePlacement({
      x: clamp(safe.left, safe.left, safe.right - width),
      y: clamp(anchorCenterY - height / 2, safe.top, safe.bottom - height),
      width, height, side: 'right', expandDir: 'right', growOrigin: 'left center',
    });
  }

  if (isPointerInCanvas) {
    const { x: px, y: py } = lastPointerPoint;
    const neededW = Math.max(width, COMPANION_COMPOSER_WIDTH);
    const neededH = Math.max(height, COMPANION_COMPOSER_HEIGHT);
    const space = { right: safe.right - (px + gap), left: (px - gap) - safe.left, bottom: safe.bottom - (py + gap), top: (py - gap) - safe.top };
    let side;
    if (lockedSide && VALID_SIDES.has(lockedSide)) side = lockedSide;
    else if (space.right >= neededW) side = 'right';
    else if (space.left >= neededW) side = 'left';
    else if (space.bottom >= neededH || space.top >= neededH) side = space.bottom >= space.top ? 'bottom' : 'top';
    else {
      side = [
        { side: 'right', ratio: space.right / neededW }, { side: 'left', ratio: space.left / neededW },
        { side: 'bottom', ratio: space.bottom / neededH }, { side: 'top', ratio: space.top / neededH },
      ].sort((a, b) => b.ratio - a.ratio)[0].side;
    }
    const pillPos = /** @type {Record<string, { pillX: number, pillY: number }>} */ ({
      right: { pillX: clamp(px + gap, safe.left, safe.right - COMPANION_PILL_SIZE), pillY: clamp(py - COMPANION_PILL_SIZE / 2, safe.top, safe.bottom - COMPANION_PILL_SIZE) },
      left: { pillX: clamp(px - gap - COMPANION_PILL_SIZE, safe.left, safe.right - COMPANION_PILL_SIZE), pillY: clamp(py - COMPANION_PILL_SIZE / 2, safe.top, safe.bottom - COMPANION_PILL_SIZE) },
      bottom: { pillX: clamp(px - COMPANION_PILL_SIZE / 2, safe.left, safe.right - COMPANION_PILL_SIZE), pillY: clamp(py + gap, safe.top, safe.bottom - COMPANION_PILL_SIZE) },
      top: { pillX: clamp(px - COMPANION_PILL_SIZE / 2, safe.left, safe.right - COMPANION_PILL_SIZE), pillY: clamp(py - gap - COMPANION_PILL_SIZE, safe.top, safe.bottom - COMPANION_PILL_SIZE) },
    })[side];
    const expandDir = resolveHorizontalExpandDirection({ pillX: pillPos.pillX, targetWidth: isPill ? Math.min(COMPANION_COMPOSER_WIDTH, availW) : width, safe, lockedExpandDir });
    const box = isPill
      ? { left: pillPos.pillX, top: pillPos.pillY, expandDir, growOrigin: GROW_ORIGIN_BY_EXPAND_DIR[expandDir] }
      : buildBoxForSide({ side, pillX: pillPos.pillX, pillY: pillPos.pillY, width, height, safe, lockedExpandDir });
    return makePlacement({
      x: box.left, y: box.top, width, height, side, expandDir: box.expandDir, pillX: pillPos.pillX, pillY: pillPos.pillY, growOrigin: box.growOrigin,
    });
  }

  const cx = safe.left + (safe.right - safe.left) / 2;
  const cy = safe.top + (safe.bottom - safe.top) * 0.36;
  const pillX = clamp(cx - COMPANION_PILL_SIZE / 2, safe.left, safe.right - COMPANION_PILL_SIZE);
  const expandDir = resolveHorizontalExpandDirection({ pillX, targetWidth: isPill ? Math.min(COMPANION_COMPOSER_WIDTH, availW) : width, safe, lockedExpandDir });
  return makePlacement({
    x: isPill ? pillX : (expandDir === 'left' ? pillX + COMPANION_PILL_SIZE - width : pillX),
    y: clamp(cy - height / 2, safe.top, safe.bottom - height),
    width, height, side: 'center', expandDir, pillX, growOrigin: GROW_ORIGIN_BY_EXPAND_DIR[expandDir],
  });
}

function buildHoverBridgeRect(/** @type {any} */ { side, width, height, gap }) {
  if (side === 'right') return { left: -(gap + 6), top: 0, width: gap + 8, height: Math.round(Math.min(height, 64)) };
  if (side === 'left') return { left: Math.round(width) - 2, top: 0, width: gap + 8, height: Math.round(Math.min(height, 64)) };
  if (side === 'bottom') return { left: 0, top: -(gap + 6), width: Math.round(width), height: gap + 8 };
  return { left: 0, top: Math.round(height) - 2, width: Math.round(width), height: gap + 8 };
}

function resolveTargetGeometry(/** @type {any} */ { anchor, safe, lastPointerPoint }) {
  const hasPointer = isFinitePoint(lastPointerPoint);
  const boardRect = normalizeRect(anchor.boardRect);

  if (anchor.kind === COMPANION_ANCHOR_KINDS.ELEMENT) {
    const rawEl = normalizeRect(anchor.rect);
    const outOfView = Boolean(anchor.elementOutOfView) || !rawEl
      || (boardRect && (rawEl.bottom < boardRect.top || rawEl.top > boardRect.bottom || rawEl.right < boardRect.left || rawEl.left > boardRect.right))
      || rawEl.bottom < safe.top || rawEl.top > safe.bottom || rawEl.right < safe.left || rawEl.left > safe.right;
    if (outOfView && boardRect) {
      return { hostRect: boardRect, boardRect, elementRect: null, degradedToBoard: true, focusPoint: hasPointer ? lastPointerPoint : rectCenter(boardRect), useDistanceRanking: hasPointer };
    }
    const hostRect = boardRect ?? rawEl;
    if (!hostRect) return null;
    const elCenter = rawEl ? rectCenter(rawEl) : rectCenter(hostRect);
    const pointerNearHost = hasPointer && lastPointerPoint.x >= hostRect.left - 48 && lastPointerPoint.x <= hostRect.right + 48;
    return {
      hostRect,
      boardRect,
      elementRect: rawEl,
      degradedToBoard: false,
      focusPoint: rawEl ? { x: pointerNearHost ? lastPointerPoint.x : elCenter.x, y: elCenter.y } : (hasPointer ? lastPointerPoint : elCenter),
      useDistanceRanking: Boolean(rawEl || hasPointer),
    };
  }

  const hostRect = normalizeRect(anchor.rect);
  if (!hostRect) return null;
  return { hostRect, boardRect, elementRect: null, degradedToBoard: false, focusPoint: hasPointer ? lastPointerPoint : rectCenter(hostRect), useDistanceRanking: hasPointer };
}

function isRectOffscreen(/** @type {any} */ rect, /** @type {any} */ safe) {
  if (!rect || !safe) return false;
  return Math.min(rect.right, safe.right) - Math.max(rect.left, safe.left) <= 8
    || Math.min(rect.bottom, safe.bottom) - Math.max(rect.top, safe.top) <= 8;
}

function segmentIntersectsRect(/** @type {any} */ x0, /** @type {any} */ y0, /** @type {any} */ x1, /** @type {any} */ y1, /** @type {any} */ rect, pad = 0) {
  const minX = rect.left - pad;
  const maxX = rect.right + pad;
  const minY = rect.top - pad;
  const maxY = rect.bottom + pad;
  let t0 = 0.04;
  let t1 = 0.96;
  const dx = x1 - x0;
  const dy = y1 - y0;
  for (const [p, q] of [[-dx, x0 - minX], [dx, maxX - x0], [-dy, y0 - minY], [dy, maxY - y0]]) {
    if (Math.abs(p) < 1e-6) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
      else { if (r < t0) return false; if (r < t1) t1 = r; }
    }
  }
  return t0 <= t1;
}

/**
 * 判定两个悬浮球落点之间的直线滑移路径是否穿越画板或跨目标正交对侧（用于阻断跨画板飞行残影）。
 */
export function doesCompanionGlideCrossObstacle(/** @type {any} */ { prev = null, next = null, hostRect = null, obstacles = [] } = {}) {
  if (!prev || !next) return false;
  if (prev.targetKey && prev.targetKey === next.targetKey && prev.side && next.side) {
    if ((prev.side === 'left' && next.side === 'right')
      || (prev.side === 'right' && next.side === 'left')
      || (prev.side === 'top' && next.side === 'bottom')
      || (prev.side === 'bottom' && next.side === 'top')) {
      return true;
    }
  }
  const px0 = Number(prev.pillX ?? prev.x);
  const py0 = Number(prev.pillY ?? prev.y);
  const px1 = Number(next.pillX ?? next.x);
  const py1 = Number(next.pillY ?? next.y);
  if (![px0, py0, px1, py1].every(Number.isFinite)) return false;
  if (Math.hypot(px1 - px0, py1 - py0) < 2) return false;
  const cx0 = px0 + COMPANION_PILL_SIZE / 2;
  const cy0 = py0 + COMPANION_PILL_SIZE / 2;
  const cx1 = px1 + COMPANION_PILL_SIZE / 2;
  const cy1 = py1 + COMPANION_PILL_SIZE / 2;
  const pad = COMPANION_PILL_SIZE / 2 - 6;
  const boxes = [];
  const normHost = normalizeRect(hostRect);
  if (normHost) boxes.push(normHost);
  for (const raw of obstacles ?? []) {
    if (!raw || (raw.kind !== 'active-board' && raw.kind !== 'neighbor-board' && raw.kind !== 'board')) continue;
    const r = normalizeRect(raw);
    if (r) boxes.push(r);
  }
  for (const box of boxes) {
    const startInside = cx0 > box.left && cx0 < box.right && cy0 > box.top && cy0 < box.bottom;
    const endInside = cx1 > box.left && cx1 < box.right && cy1 > box.top && cy1 < box.bottom;
    if (startInside && endInside) continue;
    if (segmentIntersectsRect(cx0, cy0, cx1, cy1, box, pad)) return true;
  }
  return false;
}

function compareLevel1(/** @type {any} */ a, /** @type {any} */ b) {
  if (a.isClean !== b.isClean) return a.isClean ? -1 : 1;
  if (!a.isClean) {
    if (Math.abs(a.selfAndActionOverlap - b.selfAndActionOverlap) > 1) return a.selfAndActionOverlap - b.selfAndActionOverlap;
    if (Math.abs(a.chromeAndOverflow - b.chromeAndOverflow) > 1) return a.chromeAndOverflow - b.chromeAndOverflow;
    if (Math.abs(a.boardOverlap - b.boardOverlap) > 1) return a.boardOverlap - b.boardOverlap;
  }
  return 0;
}

function pointInsideRect(/** @type {any} */ pt, /** @type {any} */ rect) {
  return Boolean(pt && rect && pt.x >= rect.left && pt.x <= rect.right && pt.y >= rect.top && pt.y <= rect.bottom);
}

function boxHardOverlap(/** @type {any} */ box, /** @type {any} */ hostRect, /** @type {any} */ allObstacles) {
  let total = 0;
  let hostMatched = false;
  for (const obs of allObstacles) {
    const area = rectOverlapArea(box, obs);
    if (area <= 0) continue;
    if (isSameRect(obs, hostRect)) hostMatched = true;
    total += area;
  }
  if (hostRect && !hostMatched) total += rectOverlapArea(box, hostRect);
  return total;
}

function computeDirectionalFreeSpan(/** @type {any} */ side, /** @type {any} */ pillX, /** @type {any} */ pillY, /** @type {any} */ expandBox, /** @type {any} */ hostRect, /** @type {any} */ allObstacles, /** @type {any} */ safe) {
  const blockers = hostRect ? [hostRect, ...allObstacles] : allObstacles;
  if (side === 'right') {
    let limit = safe.right;
    for (const obs of blockers) {
      if (obs.bottom > expandBox.top && obs.top < expandBox.bottom && obs.left >= pillX) {
        limit = Math.min(limit, obs.left);
      }
    }
    return Math.max(0, limit - pillX);
  }
  if (side === 'left') {
    const anchorRight = pillX + COMPANION_PILL_SIZE;
    let limit = safe.left;
    for (const obs of blockers) {
      if (obs.bottom > expandBox.top && obs.top < expandBox.bottom && obs.right <= anchorRight) {
        limit = Math.max(limit, obs.right);
      }
    }
    return Math.max(0, anchorRight - limit);
  }
  if (side === 'bottom') {
    let limit = safe.bottom;
    for (const obs of blockers) {
      if (obs.right > expandBox.left && obs.left < expandBox.right && obs.top >= pillY) {
        limit = Math.min(limit, obs.top);
      }
    }
    return Math.max(0, limit - pillY);
  }
  const anchorBottom = pillY + COMPANION_PILL_SIZE;
  let limit = safe.top;
  for (const obs of blockers) {
    if (obs.right > expandBox.left && obs.left < expandBox.right && obs.bottom <= anchorBottom) {
      limit = Math.max(limit, obs.bottom);
    }
  }
  return Math.max(0, anchorBottom - limit);
}

/**
 * 容器选中态（BOARD / BOARDS / SECTION）行为落点优先定位：
 * - 有效 lastPointerPoint 落在安全视口空白区且微偏移 gap 的落位与全部硬障碍零重叠 → 直接停在鼠标行为落点附近并按四周剩余空间选最宽松展开方向；
 * - 落点压在画板、元素、操作栏、标题栏或侧栏内部（碰壁），或四向微偏移均碰壁/溢出 → 返回 null 退回四向正交外缘避让算法。
 */
function tryPlaceAtPointer(/** @type {any} */ {
  anchor, hostRect, allObstacles, lastPointerPoint, safe, isPill, width, height, availW, lockedSide, lockedExpandDir, gap, forcePointer = false,
}) {
  if ((!forcePointer && !POINTER_FIRST_ANCHOR_KINDS.has(anchor.kind)) || !isFinitePoint(lastPointerPoint)) return null;
  const { x: px, y: py } = lastPointerPoint;
  if (px < safe.left || px > safe.right || py < safe.top || py > safe.bottom) return null;
  if ((hostRect && pointInsideRect(lastPointerPoint, hostRect)) || allObstacles.some((/** @type {any} */ obs) => pointInsideRect(lastPointerPoint, obs))) {
    return null;
  }

  const expandW = isPill ? Math.min(COMPANION_COMPOSER_WIDTH, availW) : width;
  const expandH = isPill ? COMPANION_COMPOSER_HEIGHT : height;
  const rawCandidates = [
    { side: 'right', pillX: px + gap, pillY: py - COMPANION_PILL_SIZE / 2 },
    { side: 'left', pillX: px - gap - COMPANION_PILL_SIZE, pillY: py - COMPANION_PILL_SIZE / 2 },
    { side: 'bottom', pillX: px - COMPANION_PILL_SIZE / 2, pillY: py + gap },
    { side: 'top', pillX: px - COMPANION_PILL_SIZE / 2, pillY: py - gap - COMPANION_PILL_SIZE },
  ];

  const cleanPills = rawCandidates.map(cand => {
    const rawPill = { left: cand.pillX, top: cand.pillY, right: cand.pillX + COMPANION_PILL_SIZE, bottom: cand.pillY + COMPANION_PILL_SIZE };
    const pillHard = boxHardOverlap(rawPill, hostRect, allObstacles) + viewportOverflowArea(rawPill, safe);
    const expandBox = buildBoxForSide({ side: cand.side, pillX: cand.pillX, pillY: cand.pillY, width: expandW, height: expandH, safe, lockedExpandDir });
    const rawExpand = { left: expandBox.rawLeft, top: expandBox.rawTop, right: expandBox.rawLeft + expandBox.width, bottom: expandBox.rawTop + expandBox.height };
    const expandHard = boxHardOverlap(expandBox, hostRect, allObstacles) + viewportOverflowArea(rawExpand, safe);
    const freeSpan = computeDirectionalFreeSpan(cand.side, cand.pillX, cand.pillY, expandBox, hostRect, allObstacles, safe);
    return { ...cand, pillClean: pillHard === 0, expandClean: expandHard === 0, expandHard, freeSpan };
  }).filter(item => item.pillClean);

  if (!cleanPills.length) return null;

  let winner;
  if (lockedSide && VALID_SIDES.has(lockedSide)) {
    winner = cleanPills.find(item => item.side === lockedSide) ?? null;
    if (!winner) return null;
  } else {
    cleanPills.sort((a, b) => {
      if (a.expandClean !== b.expandClean) return a.expandClean ? -1 : 1;
      if (!a.expandClean && Math.abs(a.expandHard - b.expandHard) > 1) return a.expandHard - b.expandHard;
      if (Math.abs(a.freeSpan - b.freeSpan) > 1) return b.freeSpan - a.freeSpan;
      return POINTER_SIDE_ORDER.indexOf(a.side) - POINTER_SIDE_ORDER.indexOf(b.side);
    });
    winner = cleanPills[0];
  }

  const expandDir = resolveHorizontalExpandDirection({ pillX: winner.pillX, targetWidth: expandW, safe, lockedExpandDir });
  const finalBox = isPill
    ? { left: winner.pillX, top: winner.pillY, width: COMPANION_PILL_SIZE, height: COMPANION_PILL_SIZE, expandDir, growOrigin: GROW_ORIGIN_BY_EXPAND_DIR[expandDir] }
    : buildBoxForSide({ side: winner.side, pillX: winner.pillX, pillY: winner.pillY, width, height, safe, lockedExpandDir });
  return makePlacement({
    x: finalBox.left, y: finalBox.top, width, height, side: winner.side, expandDir: finalBox.expandDir,
    pillX: winner.pillX, pillY: winner.pillY, growOrigin: finalBox.growOrigin, degradedToBoard: false,
    overlapArea: isPill ? 0 : boxHardOverlap(finalBox, hostRect, allObstacles),
    bridgeRect: isPill ? null : buildHoverBridgeRect({ anchor, side: winner.side, finalBox, width, height, gap }),
  });
}

/** 统一「行为落点优先，碰壁才避让（四向正交最近零遮挡出口）」定位求解器。 */
export function computeCompanionPlacement(/** @type {any} */ {
  anchor, viewport, phase = COMPANION_STATES.PILL, surfaceWidth = null, surfaceHeight = null,
  obstacles = [], lastPointerPoint = null, inspectorRect = null, toolbarRect = null,
  leftPanelRect = null, bottomBarRect = null, prevSide = null, prevPlacement = null,
  lockedSide = null, lockedExpandDir = null, gap = ANCHOR_GAP_PX,
  padding = VIEWPORT_PADDING_PX, hysteresis = EDGE_HYSTERESIS_PX,
} = {}) {
  if (!anchor || anchor.kind === COMPANION_ANCHOR_KINDS.PIN) return null;

  const { safe, leftPanel, hasVisibleLeftPanel } = computeSafeViewport({
    viewport, inspectorRect, toolbarRect, leftPanelRect, bottomBarRect, padding,
  });
  const isPill = phase === COMPANION_STATES.PILL || phase === COMPANION_STATES.HOVER_ARMING;
  const isCard = phase === COMPANION_STATES.SESSION_CARD;
  const availW = Math.max(COMPANION_PILL_SIZE, safe.right - safe.left);
  const width = Math.min(Math.max(COMPANION_PILL_SIZE, surfaceWidth ?? (isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : COMPANION_COMPOSER_WIDTH)), availW);
  const height = surfaceHeight ?? (isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_HEIGHT : COMPANION_COMPOSER_HEIGHT);

  // 特例 1：按 C 评论打点（48px 单行视觉高度与头像钉中心 y - 24 垂直居中对齐）
  if (anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && isFinitePoint(anchor.point)) {
    const draftW = Math.min(Math.max(COMPANION_PILL_SIZE, surfaceWidth ?? (isCard ? COMPANION_CARD_WIDTH : COMPANION_COMPOSER_WIDTH)), availW);
    const draftH = surfaceHeight ?? (isCard ? COMPANION_CARD_HEIGHT : COMPANION_COMPOSER_HEIGHT);
    return placeCommentDraft({ anchor, safe, width: draftW, height: draftH, lockedSide });
  }

  // 特例 2：0 画板空场景 / 新建场景失焦
  if (anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED) {
    return placeEmptyScene({ anchor, safe, leftPanel, hasVisibleLeftPanel, lastPointerPoint, width, height, lockedSide, lockedExpandDir, isPill, availW, gap });
  }

  const target = resolveTargetGeometry({ anchor, safe, lastPointerPoint });
  if (!target) return null;
  let { hostRect, focusPoint, useDistanceRanking } = target;
  const { boardRect, elementRect, degradedToBoard } = target;
  const isVisibleElement = anchor.kind === COMPANION_ANCHOR_KINDS.ELEMENT && Boolean(elementRect) && !degradedToBoard;

  const allObstacles = buildObstacleList({ anchor, obstacles, inspectorRect, toolbarRect, leftPanelRect, bottomBarRect });
  const hostOffscreen = !isVisibleElement && isRectOffscreen(hostRect, safe);
  if (hostOffscreen) {
    const rawRef = isFinitePoint(lastPointerPoint) ? lastPointerPoint : rectCenter(hostRect);
    const refPt = {
      x: clamp(rawRef.x, safe.left + 4, safe.right - 4),
      y: clamp(rawRef.y, safe.top + 4, safe.bottom - 4),
    };
    const offscreenDirect = tryPlaceAtPointer({
      anchor, hostRect: null, allObstacles, lastPointerPoint: refPt, safe,
      isPill, width, height, availW, lockedSide, lockedExpandDir, gap, forcePointer: true,
    });
    if (offscreenDirect) return offscreenDirect;
    const contentObs = allObstacles.filter(obs => !CHROME_KINDS.has(obs.kind) && !isRectOffscreen(obs, safe));
    const hitObs = contentObs.filter(obs => pointInsideRect(refPt, {
      left: obs.left - gap, top: obs.top - gap, right: obs.right + gap, bottom: obs.bottom + gap,
    }));
    if (hitObs.length > 0) {
      const left = Math.min(...hitObs.map(o => o.left));
      const top = Math.min(...hitObs.map(o => o.top));
      const right = Math.max(...hitObs.map(o => o.right));
      const bottom = Math.max(...hitObs.map(o => o.bottom));
      hostRect = { left, top, right, bottom, width: right - left, height: bottom - top, kind: 'obstacle' };
    } else {
      hostRect = { left: refPt.x - 2, top: refPt.y - 2, right: refPt.x + 2, bottom: refPt.y + 2, width: 4, height: 4, kind: 'pointer-proxy' };
    }
    focusPoint = refPt;
    useDistanceRanking = true;
  } else {
    const pointerPlacement = tryPlaceAtPointer({
      anchor, hostRect, allObstacles, lastPointerPoint, safe, isPill, width, height, availW, lockedSide, lockedExpandDir, gap,
    });
    if (pointerPlacement) return pointerPlacement;
  }
  const actionObstacles = allObstacles.filter(obs => ACTION_KINDS.has(obs.kind));
  const activeBoardIds = new Set([...(anchor.boardId ? [anchor.boardId] : []), ...(Array.isArray(anchor.boardIds) ? anchor.boardIds.filter(Boolean) : [])]);

  // 沿 hostRect 四条外缘与安全视口交集正交投影 focusPoint
  const edgeTop = Math.max(hostRect.top, safe.top);
  const edgeBottom = Math.min(hostRect.bottom, safe.bottom);
  const alignY = (edgeBottom - edgeTop >= COMPANION_PILL_SIZE)
    ? clamp(focusPoint.y - COMPANION_PILL_SIZE / 2, edgeTop, edgeBottom - COMPANION_PILL_SIZE)
    : clamp(hostRect.top + (hostRect.height - COMPANION_PILL_SIZE) / 2, safe.top, safe.bottom - COMPANION_PILL_SIZE);

  const edgeLeft = Math.max(hostRect.left, safe.left);
  const edgeRight = Math.min(hostRect.right, safe.right);
  const alignX = (edgeRight - edgeLeft >= COMPANION_PILL_SIZE)
    ? clamp(focusPoint.x - COMPANION_PILL_SIZE / 2, edgeLeft, edgeRight - COMPANION_PILL_SIZE)
    : clamp(hostRect.left + (hostRect.width - COMPANION_PILL_SIZE) / 2, safe.left, safe.right - COMPANION_PILL_SIZE);

  const evaluateCandidate = (/** @type {any} */ cand, /** @type {any} */ { ignoreHostAndActiveBoard = false } = {}) => {
    const cleared = clearActionObstacles(cand.pillX, cand.pillY, cand.side, actionObstacles, gap, hostRect);
    const rawPill = { left: cleared.x, top: cleared.y, right: cleared.x + COMPANION_PILL_SIZE, bottom: cleared.y + COMPANION_PILL_SIZE };
    const pillLeft = clamp(cleared.x, safe.left, safe.right - COMPANION_PILL_SIZE);
    const pillTop = clamp(cleared.y, safe.top, safe.bottom - COMPANION_PILL_SIZE);
    const pillBox = { left: pillLeft, top: pillTop, right: pillLeft + COMPANION_PILL_SIZE, bottom: pillTop + COMPANION_PILL_SIZE };
    const surfaceBox = isPill ? null : buildBoxForSide({ side: cand.side, pillX: pillLeft, pillY: pillTop, width, height, safe, lockedExpandDir });

    let selfAndActionOverlap = 0;
    let chromeOverlap = 0;
    let boardOverlap = 0;
    let pillOverlap = 0;
    let surfaceOverlap = 0;

    const inspectBox = (/** @type {any} */ box, /** @type {any} */ isSurface) => {
      let hostMatched = false;
      const addReport = (/** @type {any} */ area) => { if (isSurface) surfaceOverlap += area; else pillOverlap += area; };
      if (!ignoreHostAndActiveBoard) selfAndActionOverlap += rectOverlapArea(box, hostRect);
      if (elementRect) {
        const eo = rectOverlapArea(box, elementRect);
        selfAndActionOverlap += eo;
        addReport(eo);
      }
      for (const obs of allObstacles) {
        if (ignoreHostAndActiveBoard && isActiveBoardObstacle(obs, activeBoardIds, boardRect)) continue;
        const area = rectOverlapArea(box, obs);
        if (area <= 0) continue;
        if (isSameRect(obs, hostRect)) hostMatched = true;
        addReport(area);
        if (ACTION_KINDS.has(obs.kind)) selfAndActionOverlap += area;
        else if (CHROME_KINDS.has(obs.kind)) chromeOverlap += area;
        else boardOverlap += area;
      }
      if (!ignoreHostAndActiveBoard && !hostMatched) addReport(rectOverlapArea(box, hostRect));
    };

    inspectBox(pillBox, false);
    if (surfaceBox) inspectBox(surfaceBox, true);

    const rawSurfaceBox = surfaceBox
      ? { left: surfaceBox.rawLeft, top: surfaceBox.rawTop, right: surfaceBox.rawLeft + surfaceBox.width, bottom: surfaceBox.rawTop + surfaceBox.height }
      : null;
    const rawSurfaceOverflow = rawSurfaceBox ? viewportOverflowArea(rawSurfaceBox, safe) : 0;
    const chromeAndOverflow = chromeOverlap + viewportOverflowArea(rawPill, safe) + rawSurfaceOverflow;
    const hardTotal = selfAndActionOverlap + chromeAndOverflow + boardOverlap;

    return {
      side: cand.side,
      pillX: pillLeft,
      pillY: pillTop,
      selfAndActionOverlap,
      chromeAndOverflow,
      boardOverlap,
      isClean: hardTotal === 0,
      distance: useDistanceRanking ? Math.hypot(pillLeft + COMPANION_PILL_SIZE / 2 - focusPoint.x, pillTop + COMPANION_PILL_SIZE / 2 - focusPoint.y) : 0,
      overlapArea: isPill ? pillOverlap : surfaceOverlap,
    };
  };

  let scored;
  if (isVisibleElement && elementRect) {
    const sideCandidates = [
      { side: 'right', pillX: hostRect.right + gap, pillY: alignY },
      { side: 'left', pillX: hostRect.left - gap - COMPANION_PILL_SIZE, pillY: alignY },
    ].map(cand => evaluateCandidate(cand));
    const hasCleanSide = sideCandidates.some(item => item.isClean);
    if (!hasCleanSide || lockedSide === 'top' || lockedSide === 'bottom') {
      const elAlignX = clamp(elementRect.left + elementRect.width / 2 - COMPANION_PILL_SIZE / 2, safe.left, safe.right - COMPANION_PILL_SIZE);
      const fallbackCandidates = [
        { side: 'top', pillX: elAlignX, pillY: elementRect.top - ELEMENT_FALLBACK_GAP_PX - COMPANION_PILL_SIZE },
        { side: 'bottom', pillX: elAlignX, pillY: elementRect.bottom + ELEMENT_FALLBACK_GAP_PX },
      ].map(cand => evaluateCandidate(cand, { ignoreHostAndActiveBoard: true }));
      scored = (hasCleanSide || lockedSide === 'left' || lockedSide === 'right') ? [...sideCandidates, ...fallbackCandidates] : fallbackCandidates;
    } else {
      scored = sideCandidates;
    }
  } else {
    scored = [
      { side: 'right', pillX: hostRect.right + gap, pillY: alignY },
      { side: 'left', pillX: hostRect.left - gap - COMPANION_PILL_SIZE, pillY: alignY },
      { side: 'bottom', pillX: alignX, pillY: hostRect.bottom + gap },
      { side: 'top', pillX: alignX, pillY: hostRect.top - gap - COMPANION_PILL_SIZE },
    ].map(cand => evaluateCandidate(cand));
  }

  const sidePriority = (anchor.kind === COMPANION_ANCHOR_KINDS.BOARD || anchor.kind === COMPANION_ANCHOR_KINDS.BOARDS || degradedToBoard)
    ? ['bottom', 'right', 'left', 'top']
    : ['right', 'bottom', 'left', 'top'];
  const sideRank = (/** @type {any} */ side) => { const idx = sidePriority.indexOf(side); return idx >= 0 ? idx : 99; };

  let winner;
  if (lockedSide && VALID_SIDES.has(lockedSide)) {
    winner = scored.find(item => item.side === lockedSide) ?? scored[0];
  } else {
    scored.sort((a, b) => compareLevel1(a, b) || (Math.abs(a.distance - b.distance) > 0.5 ? a.distance - b.distance : sideRank(a.side) - sideRank(b.side)));
    winner = scored[0];
    const effectivePrevSide = prevPlacement?.side ?? prevSide ?? null;
    if (effectivePrevSide && winner.side !== effectivePrevSide && useDistanceRanking) {
      const prevCand = scored.find(item => item.side === effectivePrevSide);
      if (prevCand && compareLevel1(prevCand, winner) <= 0 && (prevCand.distance - winner.distance) <= hysteresis) winner = prevCand;
    }
  }

  const pillExpandDir = resolveHorizontalExpandDirection({ pillX: winner.pillX, targetWidth: Math.min(COMPANION_COMPOSER_WIDTH, availW), safe, lockedExpandDir });
  const finalBox = isPill
    ? { left: winner.pillX, top: winner.pillY, width: COMPANION_PILL_SIZE, height: COMPANION_PILL_SIZE, expandDir: pillExpandDir, growOrigin: GROW_ORIGIN_BY_EXPAND_DIR[pillExpandDir] }
    : buildBoxForSide({ side: winner.side, pillX: winner.pillX, pillY: winner.pillY, width, height, safe, lockedExpandDir });
  return makePlacement({
    x: finalBox.left, y: finalBox.top, width, height, side: winner.side, expandDir: finalBox.expandDir,
    pillX: winner.pillX, pillY: winner.pillY, growOrigin: finalBox.growOrigin, degradedToBoard,
    overlapArea: winner.overlapArea, bridgeRect: isPill ? null : buildHoverBridgeRect({ anchor, side: winner.side, finalBox, width, height, gap }),
  });
}

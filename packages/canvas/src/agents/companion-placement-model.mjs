/**
 * 随行 MiYoo AI 入口空间避障定位求解器与就地方向入场动效模型（纯函数、零 DOM 依赖）。
 */

export const COMPANION_STATES = Object.freeze({
  HIDDEN: 'hidden',
  PILL: 'pill',
  HOVER_ARMING: 'hover-arming',
  COMPOSER: 'composer',
  SESSION_CARD: 'session-card',
  HOVER_LEAVING: 'hover-leaving',
});

export const COMPANION_ANCHOR_KINDS = Object.freeze({
  SCENE_CREATED: 'scene-created',
  EMPTY_SCENE: 'empty-scene',
  BOARD: 'board',
  BOARDS: 'boards',
  SECTION: 'section',
  ELEMENT: 'element',
  PIN: 'pin',
  COMMENT_DRAFT: 'comment-draft',
});

export const COMPANION_PILL_SIZE = 40;
export const COMPANION_COMPOSER_WIDTH = 320;
export const COMPANION_COMPOSER_HEIGHT = 48;
export const COMPANION_CARD_WIDTH = 420;
export const COMPANION_CARD_HEIGHT = 460;
export const COMMENT_PIN_SIZE = 28;
export const COMMENT_PIN_GAP_PX = 10;
export const ENTRY_MAX_TRAVEL_PX = 28;
export const EDGE_HYSTERESIS_PX = 28;
export const ANCHOR_GAP_PX = 12;
export const ELEMENT_FALLBACK_GAP_PX = 10;
export const TOP_HEADING_EXTRA_GAP_PX = 10;
export const VIEWPORT_PADDING_PX = 12;
export const COMPANION_ENTRY_JUMP_THRESHOLD_PX = 36;
export const COMPANION_ENTRY_DURATION_S = 0.14;
export const COMPANION_ENTRY_EASE_OUT = Object.freeze([0.2, 0.8, 0.2, 1]);

/**
 * 计算随行 AI 入口基于当前落点方向的就地短距入退场动效参数（6px 原位轻入场，严禁跨屏滑移）。
 */
export function resolveCompanionEntryMotion({ side = 'center', reduced = false } = {}) {
  if (reduced) {
    const instant = { opacity: 0, scale: 1, x: 0, y: 0 };
    return {
      initial: instant,
      animate: { opacity: 1, scale: 1, x: 0, y: 0 },
      exit: { ...instant },
      transition: { duration: 0.06, ease: COMPANION_ENTRY_EASE_OUT },
    };
  }
  let initial;
  if (side === 'right') initial = { opacity: 0, scale: 0.94, x: -6, y: 0 };
  else if (side === 'left') initial = { opacity: 0, scale: 0.94, x: 6, y: 0 };
  else if (side === 'bottom') initial = { opacity: 0, scale: 0.94, x: 0, y: -6 };
  else if (side === 'top') initial = { opacity: 0, scale: 0.94, x: 0, y: 6 };
  else initial = { opacity: 0, scale: 0.92, x: 0, y: 0 };
  return {
    initial,
    animate: { opacity: 1, scale: 1, x: 0, y: 0 },
    exit: { ...initial },
    transition: { duration: COMPANION_ENTRY_DURATION_S, ease: COMPANION_ENTRY_EASE_OUT },
  };
}

/**
 * 判断随行入口是否需要递增 entryNonce 重播原位方向入场：
 * 目标切换或同阶段坐标跳变超过 threshold（默认 36px）时重播，避免跨屏滑移；
 * 同目标原地展开/收缩（pill ↔ composer ↔ session-card）绝不重播，保持平滑就地变形。
 */
export function shouldReplayCompanionEntry({
  prev = null,
  next = null,
  reduced = false,
  isPinSurfaceShared = false,
  isCommentDraft = false,
  threshold = COMPANION_ENTRY_JUMP_THRESHOLD_PX,
} = {}) {
  if (reduced || isPinSurfaceShared || !prev?.visible || !next?.visible) return false;
  if (prev.targetKey !== next.targetKey) return true;
  if (prev.stage !== next.stage) return false;
  if (isCommentDraft) return false;
  const dist = Math.hypot((Number(next.x) || 0) - (Number(prev.x) || 0), (Number(next.y) || 0) - (Number(prev.y) || 0));
  return dist > threshold;
}

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.max(min, Math.min(value, max));
}

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left ?? rect.x);
  const top = Number(rect.top ?? rect.y);
  const width = Number(rect.width ?? rect.w ?? (Number(rect.right) - left));
  const height = Number(rect.height ?? rect.h ?? (Number(rect.bottom) - top));
  if (![left, top, width, height].every(Number.isFinite) || width < 0 || height < 0) return null;
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    kind: rect.kind ?? 'obstacle',
  };
}

function rectOverlapArea(a, b) {
  if (!a || !b) return 0;
  const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return x * y;
}

function viewportOverflowArea(box, safe) {
  const inLeft = Math.max(box.left, safe.left);
  const inRight = Math.min(box.right, safe.right);
  const inTop = Math.max(box.top, safe.top);
  const inBottom = Math.min(box.bottom, safe.bottom);
  const insideW = Math.max(0, inRight - inLeft);
  const insideH = Math.max(0, inBottom - inTop);
  const total = Math.max(0, (box.right - box.left) * (box.bottom - box.top));
  return Math.max(0, total - insideW * insideH);
}

function rectMatches(a, b) {
  if (!a || !b) return false;
  return Math.abs(a.left - b.left) <= 2 && Math.abs(a.top - b.top) <= 2
    && Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
}

function isHardObstacle(obs, activeBoardIds, hostRect, boardRect) {
  if (!obs) return false;
  if (obs.kind === 'neighbor-board') return false;
  if (obs.kind === 'active-board') return true;
  if (obs.kind === 'board') {
    if (obs.boardId && activeBoardIds.size > 0) return activeBoardIds.has(obs.boardId);
    return rectMatches(obs, hostRect) || rectMatches(obs, boardRect);
  }
  return true;
}

function buildObstacleList({ obstacles = [], inspectorRect = null, toolbarRect = null, leftPanelRect = null, bottomBarRect = null }) {
  const list = [];
  for (const raw of obstacles ?? []) {
    const r = normalizeRect(raw);
    if (r && r.width > 0 && r.height > 0) list.push(raw.boardId ? { ...r, boardId: raw.boardId } : r);
  }
  for (const [raw, kind] of [
    [inspectorRect, 'inspector'],
    [toolbarRect, 'toolbar'],
    [leftPanelRect, 'left-panel'],
    [bottomBarRect, 'bottom-bar'],
  ]) {
    const r = normalizeRect(raw);
    if (r && r.width > 0 && r.height > 0) list.push({ ...r, kind });
  }
  return list;
}

function buildBoxForSide({ side, pillX, pillY, width, height, safe }) {
  // 按所在边向外侧生长：右侧向右展，左侧向左展，上方/下方居中并夹紧进安全视口
  let left;
  let top;
  if (side === 'left') {
    left = pillX + COMPANION_PILL_SIZE - width;
    top = pillY;
  } else if (side === 'right') {
    left = pillX;
    top = pillY;
  } else if (side === 'top') {
    left = pillX + COMPANION_PILL_SIZE / 2 - width / 2;
    top = pillY + COMPANION_PILL_SIZE - height;
  } else {
    left = pillX + COMPANION_PILL_SIZE / 2 - width / 2;
    top = pillY;
  }
  const clampedLeft = clamp(left, safe.left, safe.right - width);
  const clampedTop = clamp(top, safe.top, safe.bottom - height);
  return {
    left: clampedLeft,
    top: clampedTop,
    right: clampedLeft + width,
    bottom: clampedTop + height,
    width,
    height,
    rawLeft: left,
    rawTop: top,
  };
}

function clearBoardActionObstacles(pillX, pillY, side, actionObstacles, gap, hostRect = null) {
  let x = pillX;
  let y = pillY;
  const topClearance = gap + TOP_HEADING_EXTRA_GAP_PX;
  const pillBox = () => ({ left: x, top: y, right: x + COMPANION_PILL_SIZE, bottom: y + COMPANION_PILL_SIZE });
  for (const obs of actionObstacles) {
    if (side === 'top') {
      const spanLeft = hostRect ? Math.min(x, hostRect.left) : x;
      const spanRight = hostRect ? Math.max(x + COMPANION_PILL_SIZE, hostRect.right) : (x + COMPANION_PILL_SIZE);
      if (Math.min(spanRight, obs.right) - Math.max(spanLeft, obs.left) > 0
        && (y + COMPANION_PILL_SIZE) > (obs.top - topClearance)
        && y < (obs.bottom + gap)) {
        y = Math.min(y, obs.top - COMPANION_PILL_SIZE - topClearance);
      }
      continue;
    }
    if (rectOverlapArea(pillBox(), obs) <= 0) continue;
    if (side === 'right' || side === 'left' || side === 'bottom') y = Math.max(y, obs.bottom + gap);
  }
  return { x, y };
}

/**
 * 「鼠标最后落点 + 零遮挡四向最近出口」空间避障打分求解器：
 * 1) 采纳全量禁区（所有画板主体、`.board-title-actions` `(i)`/`←`、标题栏、工具栏、属性面板、侧栏、底栏）；
 * 2) 为目标对象沿四条外缘生成贴边最近出口候选点，并预判展开后极简输入框（320px）是否零遮挡；
 * 3) 零遮挡一票否决（强惩罚重叠面积），在零遮挡候选中按距离鼠标最后落点（0.72）+ 目标中心（0.28）打分；
 * 4) 28px 防微动滞回 + 展开阶段锁死 `lockedSide` + 满屏拥挤兜底（绝不压住当前操作元素与 `(i)` 按钮）。
 */
export function computeCompanionPlacement({
  anchor,
  viewport,
  phase = COMPANION_STATES.PILL,
  surfaceWidth = null,
  surfaceHeight = null,
  obstacles = [],
  lastPointerPoint = null,
  inspectorRect = null,
  toolbarRect = null,
  leftPanelRect = null,
  bottomBarRect = null,
  prevSide = null,
  prevPlacement = null,
  lockedSide = null,
  gap = ANCHOR_GAP_PX,
  padding = VIEWPORT_PADDING_PX,
  hysteresis = EDGE_HYSTERESIS_PX,
} = {}) {
  if (!anchor) return null;

  const vp = normalizeRect(viewport) ?? { left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 };
  const toolbar = normalizeRect(toolbarRect);
  const leftPanel = normalizeRect(leftPanelRect);
  const bottomBar = normalizeRect(bottomBarRect);
  const inspector = normalizeRect(inspectorRect);
  const hasVisibleLeftPanel = Boolean(leftPanel && leftPanel.width > 0 && leftPanel.height > 0 && leftPanel.right > vp.left);
  const hasVisibleRightInspector = Boolean(inspector && inspector.width > 0 && inspector.height > 0 && inspector.left >= vp.left + vp.width * 0.5);
  const toolbarRightLimit = toolbar ? Math.min(vp.right - padding, toolbar.left - padding) : (vp.right - padding);

  const safe = {
    left: hasVisibleLeftPanel ? Math.max(vp.left + padding, leftPanel.right + padding) : (vp.left + padding),
    top: vp.top + padding,
    right: hasVisibleRightInspector ? Math.min(toolbarRightLimit, inspector.left - padding) : toolbarRightLimit,
    bottom: bottomBar ? Math.min(vp.bottom - padding, bottomBar.top - padding) : (vp.bottom - padding),
  };
  if (safe.right <= safe.left + COMPANION_PILL_SIZE) {
    safe.right = toolbarRightLimit;
  }
  if (safe.right <= safe.left + COMPANION_PILL_SIZE) {
    safe.left = vp.left + padding;
    safe.right = vp.right - padding;
  }
  if (safe.bottom <= safe.top + COMPANION_PILL_SIZE) {
    safe.top = vp.top + padding;
    safe.bottom = vp.bottom - padding;
  }

  const isPill = phase === COMPANION_STATES.PILL || phase === COMPANION_STATES.HOVER_ARMING;
  const isCard = phase === COMPANION_STATES.SESSION_CARD;
  const availW = Math.max(COMPANION_PILL_SIZE, safe.right - safe.left);
  const width = Math.min(
    Math.max(COMPANION_PILL_SIZE, surfaceWidth ?? (isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : COMPANION_COMPOSER_WIDTH)),
    availW,
  );
  const height = surfaceHeight ?? (isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_HEIGHT : COMPANION_COMPOSER_HEIGHT);

  // 1) 按 C 评论打点：紧贴钉住的圆形头像气泡右侧（pinScreenX + PIN_SIZE / 2 + 10），垂直居中对齐，右侧不足自动翻至左侧
  if (anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && anchor.point && Number.isFinite(anchor.point.x) && Number.isFinite(anchor.point.y)) {
    const pinOffset = COMMENT_PIN_SIZE / 2 + COMMENT_PIN_GAP_PX;
    const fitsRight = (anchor.point.x + pinOffset + width) <= safe.right;
    const side = (lockedSide === 'left' || lockedSide === 'right') ? lockedSide : (fitsRight ? 'right' : 'left');
    const rawX = side === 'right' ? (anchor.point.x + pinOffset) : (anchor.point.x - pinOffset - width);
    const x = Math.round(clamp(rawX, safe.left, safe.right - width));
    const y = Math.round(clamp(anchor.point.y - height / 2, safe.top, safe.bottom - height));
    return {
      x,
      y,
      width: Math.round(width),
      height: Math.round(height),
      side,
      growOrigin: side === 'left' ? 'right center' : 'left center',
      degradedToBoard: false,
      overlapArea: 0,
      bridgeRect: null,
    };
  }

  // 2) 0 画板空场景 / 新建场景失焦：优先左侧场景菜单右缘停靠，画布内点击就近四向自适应停靠，最后安全区居中偏上兜底
  if (anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED) {
    const sceneNavItem = normalizeRect(anchor.sceneNavItemRect);
    const hasVisibleSceneNavItem = Boolean(sceneNavItem && sceneNavItem.width > 0 && sceneNavItem.height > 0);
    const hasValidPointer = Boolean(lastPointerPoint && Number.isFinite(lastPointerPoint.x) && Number.isFinite(lastPointerPoint.y));
    const leftDockThresholdX = (hasVisibleLeftPanel ? leftPanel.right : 0) + 32;
    const isPointerNearLeftPanel = Boolean(hasVisibleLeftPanel && hasValidPointer && lastPointerPoint.x <= leftPanel.right + 32);
    const isPointerInCanvas = Boolean(
      hasValidPointer
      && lastPointerPoint.x > leftDockThresholdX
      && lastPointerPoint.x >= safe.left
      && lastPointerPoint.x <= safe.right
      && lastPointerPoint.y >= safe.top
      && lastPointerPoint.y <= safe.bottom,
    );

    if (hasVisibleLeftPanel && (isPointerNearLeftPanel || (hasVisibleSceneNavItem && !isPointerInCanvas))) {
      const pillX = leftPanel.right + gap;
      const anchorCenterY = hasVisibleSceneNavItem
        ? (sceneNavItem.top + sceneNavItem.height / 2)
        : (hasValidPointer ? lastPointerPoint.y : (safe.top + (safe.bottom - safe.top) * 0.36));
      const alignedTop = clamp(anchorCenterY - height / 2, safe.top, safe.bottom - height);
      const box = buildBoxForSide({
        side: 'right',
        pillX,
        pillY: alignedTop,
        width,
        height,
        safe,
      });
      return {
        x: Math.round(box.left),
        y: Math.round(box.top),
        width: Math.round(width),
        height: Math.round(height),
        side: 'right',
        growOrigin: 'left center',
        degradedToBoard: false,
        overlapArea: 0,
        bridgeRect: null,
      };
    }

    if (isPointerInCanvas) {
      const px = lastPointerPoint.x;
      const py = lastPointerPoint.y;
      const neededW = Math.max(width, COMPANION_COMPOSER_WIDTH);
      const neededH = Math.max(height, COMPANION_COMPOSER_HEIGHT);
      const spaceRight = safe.right - (px + gap);
      const spaceLeft = (px - gap) - safe.left;
      const spaceBottom = safe.bottom - (py + gap);
      const spaceTop = (py - gap) - safe.top;

      let side;
      if (lockedSide && ['right', 'left', 'bottom', 'top'].includes(lockedSide)) {
        side = lockedSide;
      } else if (spaceRight >= neededW) {
        side = 'right';
      } else if (spaceLeft >= neededW) {
        side = 'left';
      } else if (spaceBottom >= neededH) {
        side = 'bottom';
      } else if (spaceTop >= neededH) {
        side = 'top';
      } else {
        const candidates = [
          { side: 'right', ratio: spaceRight / neededW },
          { side: 'left', ratio: spaceLeft / neededW },
          { side: 'bottom', ratio: spaceBottom / neededH },
          { side: 'top', ratio: spaceTop / neededH },
        ];
        candidates.sort((a, b) => b.ratio - a.ratio);
        side = candidates[0].side;
      }

      let rawLeft;
      let rawTop;
      let growOrigin;
      if (side === 'right') {
        rawLeft = px + gap;
        rawTop = py - height / 2;
        growOrigin = 'left center';
      } else if (side === 'left') {
        rawLeft = px - gap - width;
        rawTop = py - height / 2;
        growOrigin = 'right center';
      } else if (side === 'bottom') {
        rawLeft = px - width / 2;
        rawTop = py + gap;
        growOrigin = 'center top';
      } else {
        rawLeft = px - width / 2;
        rawTop = py - gap - height;
        growOrigin = 'center bottom';
      }

      return {
        x: Math.round(clamp(rawLeft, safe.left, safe.right - width)),
        y: Math.round(clamp(rawTop, safe.top, safe.bottom - height)),
        width: Math.round(width),
        height: Math.round(height),
        side,
        growOrigin,
        degradedToBoard: false,
        overlapArea: 0,
        bridgeRect: null,
      };
    }

    const cx = safe.left + (safe.right - safe.left) / 2;
    const cy = safe.top + (safe.bottom - safe.top) * 0.36;
    const x = Math.round(clamp(cx - width / 2, safe.left, safe.right - width));
    const y = Math.round(clamp(cy - height / 2, safe.top, safe.bottom - height));
    return {
      x,
      y,
      width: Math.round(width),
      height: Math.round(height),
      side: 'center',
      growOrigin: 'center center',
      degradedToBoard: false,
      overlapArea: 0,
      bridgeRect: null,
    };
  }

  const allObstacles = buildObstacleList({ obstacles, inspectorRect, toolbarRect, leftPanelRect, bottomBarRect });
  const actionObstacles = allObstacles.filter(o => o.kind === 'board-actions' || o.kind === 'board-heading' || o.kind === 'section-actions');

  const elementRect = anchor.kind === COMPANION_ANCHOR_KINDS.ELEMENT ? normalizeRect(anchor.rect) : null;
  const boardRect = normalizeRect(anchor.boardRect);
  let degradedToBoard = false;

  // 解析四向投影容器矩形与目标焦点中心
  let hostRect = normalizeRect(anchor.rect);
  let targetCenter = null;

  if (anchor.kind === COMPANION_ANCHOR_KINDS.ELEMENT) {
    const elementOutOfView = Boolean(anchor.elementOutOfView)
      || !elementRect
      || (boardRect && (elementRect.bottom < boardRect.top || elementRect.top > boardRect.bottom || elementRect.right < boardRect.left || elementRect.left > boardRect.right))
      || elementRect.bottom < safe.top
      || elementRect.top > safe.bottom;
    if (elementOutOfView && boardRect) {
      hostRect = boardRect;
      degradedToBoard = true;
    } else if (boardRect) {
      // 元素在画板内：沿其所属画板的左、右、上、下 4 条外缘投影出口（绝不压在画板内容上！）
      hostRect = boardRect;
    }
    const focusBox = (!elementOutOfView && elementRect) ? elementRect : hostRect;
    if (focusBox) {
      targetCenter = { x: focusBox.left + focusBox.width / 2, y: focusBox.top + focusBox.height / 2 };
    }
  } else if (anchor.point && Number.isFinite(anchor.point.x) && Number.isFinite(anchor.point.y)) {
    const half = COMPANION_PILL_SIZE / 2;
    hostRect = {
      left: anchor.point.x - half,
      top: anchor.point.y - half,
      right: anchor.point.x + half,
      bottom: anchor.point.y + half,
      width: COMPANION_PILL_SIZE,
      height: COMPANION_PILL_SIZE,
    };
    targetCenter = { x: anchor.point.x, y: anchor.point.y };
  } else if (hostRect) {
    targetCenter = { x: hostRect.left + hostRect.width / 2, y: hostRect.top + hostRect.height / 2 };
  }

  if (!hostRect) return null;

  const hasPointer = Boolean(lastPointerPoint && Number.isFinite(lastPointerPoint.x) && Number.isFinite(lastPointerPoint.y));
  const isVisibleElement = anchor.kind === COMPANION_ANCHOR_KINDS.ELEMENT && Boolean(elementRect) && !degradedToBoard;

  const alignY = isVisibleElement
    ? clamp(elementRect.top + elementRect.height / 2 - COMPANION_PILL_SIZE / 2, safe.top, safe.bottom - COMPANION_PILL_SIZE)
    : (anchor.kind === COMPANION_ANCHOR_KINDS.SECTION
      ? hostRect.top + Math.max(0, (hostRect.height - COMPANION_PILL_SIZE) / 2)
      : (hasPointer
        ? clamp(lastPointerPoint.y - COMPANION_PILL_SIZE / 2, hostRect.top + 8, Math.max(hostRect.top + 8, hostRect.bottom - COMPANION_PILL_SIZE))
        : hostRect.top + hostRect.height / 2 - COMPANION_PILL_SIZE / 2));

  const alignX = isVisibleElement
    ? clamp(elementRect.left + elementRect.width / 2 - COMPANION_PILL_SIZE / 2, safe.left, safe.right - COMPANION_PILL_SIZE)
    : (hasPointer
      ? clamp(lastPointerPoint.x - COMPANION_PILL_SIZE / 2, hostRect.left, Math.max(hostRect.left, hostRect.right - COMPANION_PILL_SIZE))
      : hostRect.left + hostRect.width / 2 - COMPANION_PILL_SIZE / 2);

  const isBoardKind = anchor.kind === COMPANION_ANCHOR_KINDS.BOARD || anchor.kind === COMPANION_ANCHOR_KINDS.BOARDS;
  const isSectionKind = anchor.kind === COMPANION_ANCHOR_KINDS.SECTION;
  const isPinOrComment = anchor.kind === COMPANION_ANCHOR_KINDS.PIN || anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;

  const activeBoardIds = new Set();
  if (anchor.boardId) activeBoardIds.add(anchor.boardId);
  if (Array.isArray(anchor.boardIds)) anchor.boardIds.forEach(id => { if (id) activeBoardIds.add(id); });

  const scoreCandidate = (cand, { ignoreActiveBoard = false } = {}) => {
    const cleared = clearBoardActionObstacles(cand.pillX, cand.pillY, cand.side, actionObstacles, gap, hostRect);
    const pillLeft = clamp(cleared.x, safe.left, safe.right - COMPANION_PILL_SIZE);
    const pillTop = clamp(cleared.y, safe.top, safe.bottom - COMPANION_PILL_SIZE);
    const pillBox = { left: pillLeft, top: pillTop, right: pillLeft + COMPANION_PILL_SIZE, bottom: pillTop + COMPANION_PILL_SIZE };
    const expandedBox = isPill ? null : buildBoxForSide({ side: cand.side, pillX: pillLeft, pillY: pillTop, width, height, safe });

    let hardPillOverlap = 0;
    let softNeighborOverlap = 0;
    let pillActionOverlap = 0;
    let hardSurfaceOverlap = 0;
    let surfaceActionOverlap = 0;
    for (const obs of allObstacles) {
      if (ignoreActiveBoard && (obs.kind === 'active-board' || (obs.kind === 'board' && isHardObstacle(obs, activeBoardIds, hostRect, boardRect)))) {
        continue;
      }
      const po = rectOverlapArea(pillBox, obs);
      const isActionObs = obs.kind === 'board-actions' || obs.kind === 'board-heading' || obs.kind === 'section-actions';
      const hard = isHardObstacle(obs, activeBoardIds, hostRect, boardRect);
      if (hard) hardPillOverlap += po;
      else softNeighborOverlap += po;
      if (isActionObs) pillActionOverlap += po;
      if (expandedBox) {
        const so = rectOverlapArea(expandedBox, obs);
        if (hard) hardSurfaceOverlap += so;
        else softNeighborOverlap += so * 0.25;
        if (isActionObs) surfaceActionOverlap += so;
      }
    }
    const pillElementSelfOverlap = elementRect ? rectOverlapArea(pillBox, elementRect) : 0;
    const surfaceElementSelfOverlap = (expandedBox && elementRect) ? rectOverlapArea(expandedBox, elementRect) : 0;
    const rawPillOverflow = viewportOverflowArea(
      { left: cleared.x, top: cleared.y, right: cleared.x + COMPANION_PILL_SIZE, bottom: cleared.y + COMPANION_PILL_SIZE },
      safe,
    );
    const rawSurfaceOverflow = expandedBox
      ? viewportOverflowArea({ left: expandedBox.rawLeft, top: expandedBox.rawTop, right: expandedBox.rawLeft + expandedBox.width, bottom: expandedBox.rawTop + expandedBox.height }, safe)
      : 0;
    const clampDrift = Math.hypot(pillLeft - cleared.x, pillTop - cleared.y);
    const softNeighborPenalty = Math.min(32, softNeighborOverlap * 0.02);

    const totalOverlap = isPill
      ? (hardPillOverlap + pillActionOverlap + pillElementSelfOverlap)
      : (hardSurfaceOverlap + surfaceActionOverlap + surfaceElementSelfOverlap);
    const hardPenalty = isPill
      ? (hardPillOverlap * 5000 + pillActionOverlap * 8000 + pillElementSelfOverlap * 9000 + rawPillOverflow * 3000 + clampDrift * 2000)
      : (hardPillOverlap * 5000 + (pillActionOverlap + surfaceActionOverlap) * 8000 + (pillElementSelfOverlap + surfaceElementSelfOverlap) * 9000 + hardSurfaceOverlap * 1000 + rawPillOverflow * 3000 + rawSurfaceOverflow * 400);
    const overlapPenalty = hardPenalty + softNeighborPenalty;

    const candCenter = { x: pillLeft + COMPANION_PILL_SIZE / 2, y: pillTop + COMPANION_PILL_SIZE / 2 };
    const pointerDist = hasPointer ? Math.hypot(candCenter.x - lastPointerPoint.x, candCenter.y - lastPointerPoint.y) : null;
    const targetDist = targetCenter ? Math.hypot(candCenter.x - targetCenter.x, candCenter.y - targetCenter.y) : 0;
    const distScore = pointerDist !== null
      ? (isBoardKind ? pointerDist : (pointerDist * 0.72 + targetDist * 0.28))
      : (isBoardKind ? (cand.side === 'bottom' ? 0 : cand.side === 'top' ? 40 : cand.side === 'left' ? 60 : 80) : targetDist);

    return { side: cand.side, pillX: pillLeft, pillY: pillTop, totalOverlap, overlapPenalty, hardPenalty, distScore, score: overlapPenalty + distScore + cand.bias };
  };

  let scored;
  if (isVisibleElement) {
    // 选中可见元素：严禁按 6000px 长画板顶部/底部甩远；优先在元素实时 Y 高度紧贴画板左/右外缘（PILL 态仅按 40×40 判断），
    // 若左右外缘均无法容纳则直接紧贴所选 elementRect 上方或下方 10px 落位，确保永远就在手边
    const edgeHost = boardRect ?? elementRect;
    const sideCandidates = [
      { side: 'right', pillX: edgeHost.right + gap, pillY: alignY, bias: 0 },
      { side: 'left', pillX: edgeHost.left - gap - COMPANION_PILL_SIZE, pillY: alignY, bias: 0 },
    ].map(cand => scoreCandidate(cand));

    const hasCleanSide = sideCandidates.some(item => item.hardPenalty === 0);
    const needsElementFallback = !hasCleanSide || lockedSide === 'top' || lockedSide === 'bottom';
    if (needsElementFallback) {
      const elementNearCandidates = [
        { side: 'top', pillX: alignX, pillY: elementRect.top - ELEMENT_FALLBACK_GAP_PX - COMPANION_PILL_SIZE, bias: 0 },
        { side: 'bottom', pillX: alignX, pillY: elementRect.bottom + ELEMENT_FALLBACK_GAP_PX, bias: 2 },
      ].map(cand => scoreCandidate(cand, { ignoreActiveBoard: true }));
      const keepLockedSide = lockedSide === 'left' || lockedSide === 'right';
      scored = (hasCleanSide || keepLockedSide) ? [...sideCandidates, ...elementNearCandidates] : elementNearCandidates;
    } else {
      scored = sideCandidates;
    }
  } else {
    const rawCandidates = [
      { side: 'bottom', pillX: alignX, pillY: hostRect.bottom + gap, bias: isBoardKind ? -12 : 0 },
      { side: 'right', pillX: hostRect.right + gap, pillY: alignY, bias: (isSectionKind || isPinOrComment) ? -10 : 0 },
      { side: 'left', pillX: hostRect.left - gap - COMPANION_PILL_SIZE, pillY: alignY, bias: 0 },
      { side: 'top', pillX: alignX, pillY: hostRect.top - gap - COMPANION_PILL_SIZE, bias: 6 },
    ];
    scored = rawCandidates.map(cand => scoreCandidate(cand));
  }

  const effectivePrevSide = prevPlacement?.side ?? prevSide ?? null;
  let winner = null;

  if (lockedSide && ['left', 'right', 'top', 'bottom'].includes(lockedSide)) {
    winner = scored.find(item => item.side === lockedSide) ?? scored[0];
  } else {
    scored.sort((a, b) => a.score - b.score);
    winner = scored[0];
    // 防微动跳边滞回（28px）：若旧侧同样零遮挡（或同遮挡层级）且新胜者距离优势未超过 28px，保持旧侧不乱跳
    if (effectivePrevSide && winner.side !== effectivePrevSide) {
      const prevCand = scored.find(item => item.side === effectivePrevSide);
      if (prevCand && prevCand.overlapPenalty <= winner.overlapPenalty + 1 && (prevCand.distScore - winner.distScore) <= hysteresis) {
        winner = prevCand;
      }
    }
  }

  const finalBox = isPill
    ? { left: winner.pillX, top: winner.pillY, width: COMPANION_PILL_SIZE, height: COMPANION_PILL_SIZE }
    : buildBoxForSide({ side: winner.side, pillX: winner.pillX, pillY: winner.pillY, width, height, safe });
  const growOrigin = winner.side === 'left' ? 'right top' : winner.side === 'right' ? 'left top' : winner.side === 'top' ? 'center bottom' : 'center top';
  let bridgeRect = null;
  if (!isPill) {
    if (anchor.kind === COMPANION_ANCHOR_KINDS.PIN && anchor.point && Number.isFinite(anchor.point.x) && Number.isFinite(anchor.point.y)) {
      const pr = 22;
      const pinL = anchor.point.x - pr - finalBox.left;
      const pinR = anchor.point.x + pr - finalBox.left;
      const pinT = anchor.point.y - pr - finalBox.top;
      const pinB = anchor.point.y + pr - finalBox.top;
      if (winner.side === 'right') {
        const l = Math.min(pinL, -(gap + 6));
        const t = Math.min(0, pinT);
        bridgeRect = { left: Math.round(l), top: Math.round(t), width: Math.round(Math.max(gap + 8, 4 - l)), height: Math.round(Math.max(Math.min(height, 64), pinB) - t) };
      } else if (winner.side === 'left') {
        const t = Math.min(0, pinT);
        bridgeRect = { left: Math.round(width - 4), top: Math.round(t), width: Math.round(Math.max(gap + 8, pinR - (width - 4))), height: Math.round(Math.max(Math.min(height, 64), pinB) - t) };
      } else if (winner.side === 'bottom') {
        const l = Math.min(0, pinL);
        const t = Math.min(pinT, -(gap + 6));
        bridgeRect = { left: Math.round(l), top: Math.round(t), width: Math.round(Math.max(width, pinR) - l), height: Math.round(Math.max(gap + 8, 4 - t)) };
      } else if (winner.side === 'top') {
        const l = Math.min(0, pinL);
        bridgeRect = { left: Math.round(l), top: Math.round(height - 4), width: Math.round(Math.max(width, pinR) - l), height: Math.round(Math.max(gap + 8, pinB - (height - 4))) };
      }
    } else if (winner.side === 'right') bridgeRect = { left: -(gap + 6), top: 0, width: gap + 8, height: Math.round(Math.min(height, 64)) };
    else if (winner.side === 'left') bridgeRect = { left: Math.round(width) - 2, top: 0, width: gap + 8, height: Math.round(Math.min(height, 64)) };
    else if (winner.side === 'bottom') bridgeRect = { left: 0, top: -(gap + 6), width: Math.round(width), height: gap + 8 };
    else if (winner.side === 'top') bridgeRect = { left: 0, top: Math.round(height) - 2, width: Math.round(width), height: gap + 8 };
  }
  return {
    x: Math.round(finalBox.left), y: Math.round(finalBox.top),
    width: Math.round(width), height: Math.round(height),
    side: winner.side, growOrigin, degradedToBoard, overlapArea: Math.round(winner.totalOverlap), bridgeRect,
  };
}

/** 计算随行入口「从当前鼠标位置短距入场」的初始起跳坐标（最大起跳距离 <= maxDistance）。 */
export function computeCompanionEntryOrigin({
  targetX, targetY, targetWidth = COMPANION_PILL_SIZE, targetHeight = COMPANION_PILL_SIZE,
  pointerPoint = null, maxDistance = ENTRY_MAX_TRAVEL_PX,
} = {}) {
  const tx = Number(targetX) || 0;
  const ty = Number(targetY) || 0;
  const maxStep = Math.max(0, Number(maxDistance) || 0);
  if (maxStep === 0) return { x: tx, y: ty };
  if (pointerPoint && Number.isFinite(pointerPoint.x) && Number.isFinite(pointerPoint.y)) {
    const dx = pointerPoint.x - (tx + (Number(targetWidth) || COMPANION_PILL_SIZE) / 2);
    const dy = pointerPoint.y - (ty + (Number(targetHeight) || COMPANION_PILL_SIZE) / 2);
    const dist = Math.hypot(dx, dy);
    if (dist > 0.5) {
      const step = Math.min(dist, maxStep);
      return { x: Math.round(tx + (dx / dist) * step), y: Math.round(ty + (dy / dist) * step) };
    }
  }
  return { x: tx, y: Math.round(ty + Math.min(10, maxStep)) };
}

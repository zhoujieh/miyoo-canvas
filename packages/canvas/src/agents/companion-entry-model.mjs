/**
 * 随行 AI 入口 6 态防误触状态机与屏幕像素级定位器（纯函数、零 DOM 依赖）。
 *
 * 6 态流转：
 *   hidden → pill（阶段 ① 32×32 轻巧入口图标）
 *          → hover-arming（160ms 悬停蓄力 + 速度门限 < 0.35 px/ms）
 *          → composer（阶段 ② 极简输入框）
 *          → session-card（阶段 ③ 完整会话卡）
 *          ↔ hover-leaving（跨 hoverBridge 缓冲退场，脏锁期间绝不收起）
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
});

export const COMPANION_PILL_SIZE = 32;
export const COMPANION_COMPOSER_WIDTH = 360;
export const COMPANION_COMPOSER_HEIGHT = 116;
export const COMPANION_CARD_WIDTH = 384;
export const COMPANION_CARD_HEIGHT = 440;
export const HOVER_ARM_DELAY_MS = 160;
export const HOVER_LEAVE_DELAY_MS = 180;
export const POINTER_SPEED_THRESHOLD = 0.35; // px/ms
export const EDGE_HYSTERESIS_PX = 24;
export const ANCHOR_GAP_PX = 10;
export const VIEWPORT_PADDING_PX = 12;

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.max(min, Math.min(value, max));
}

function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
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
  };
}

/**
 * 计算指针瞬时移动速度（px/ms），用于防快速路过误弹。
 */
export function computePointerSpeed(prevSample, nextSample) {
  if (!prevSample || !nextSample) return 0;
  const dt = Number(nextSample.t) - Number(prevSample.t);
  if (!Number.isFinite(dt) || dt <= 0) return 0;
  const dist = Math.hypot(Number(nextSample.x) - Number(prevSample.x), Number(nextSample.y) - Number(prevSample.y));
  if (!Number.isFinite(dist)) return 0;
  return dist / dt;
}

/**
 * 锁焦防丢稿（Dirty Lock）：输入非空、IME 中文组词、语音录音中或子菜单打开时，指针移出绝不收起。
 */
export function isCompanionDirtyLocked(dirty = null) {
  if (!dirty || typeof dirty !== 'object') return false;
  return Boolean(
    dirty.hasText
    || dirty.isComposing
    || dirty.isRecording
    || dirty.hasOpenSubmenu
    || dirty.hasPendingAskUser,
  );
}

export function isExpandedCompanionPhase(phase) {
  return phase === COMPANION_STATES.COMPOSER
    || phase === COMPANION_STATES.SESSION_CARD
    || phase === COMPANION_STATES.HOVER_LEAVING;
}

export function createCompanionEntryState(overrides = {}) {
  return {
    phase: COMPANION_STATES.HIDDEN,
    returnPhase: COMPANION_STATES.COMPOSER,
    anchor: null,
    placementSide: null,
    lockedSide: null,
    focusTurnId: null,
    focusPinId: null,
    gestureSuppressed: false,
    dirty: {
      hasText: false,
      isComposing: false,
      isRecording: false,
      hasOpenSubmenu: false,
      hasPendingAskUser: false,
    },
    ...overrides,
  };
}

/**
 * 随行 AI 入口 6 态纯函数状态机。
 */
export function reduceCompanionEntry(state, event) {
  if (!state || !event || typeof event.type !== 'string') return state;

  switch (event.type) {
    case 'SET_DIRTY': {
      const nextDirty = { ...state.dirty, ...(event.patch ?? {}) };
      const unchanged = Object.keys(nextDirty).every(k => nextDirty[k] === state.dirty[k]);
      if (unchanged) return state;
      return { ...state, dirty: nextDirty };
    }

    case 'GESTURE_START': {
      // 拖拽画板/分组、框选、空格平移、滚轮缩放期间立刻退回 hidden
      if (state.phase === COMPANION_STATES.HIDDEN && state.gestureSuppressed) return state;
      return {
        ...state,
        phase: COMPANION_STATES.HIDDEN,
        gestureSuppressed: true,
        lockedSide: null,
      };
    }

    case 'GESTURE_END': {
      if (!state.gestureSuppressed) return state;
      const hasAnchor = Boolean(state.anchor);
      return {
        ...state,
        gestureSuppressed: false,
        phase: hasAnchor ? COMPANION_STATES.PILL : COMPANION_STATES.HIDDEN,
      };
    }

    case 'SET_ANCHOR': {
      const anchor = event.anchor ?? null;
      if (!anchor) {
        if (isCompanionDirtyLocked(state.dirty) && (state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.SESSION_CARD)) {
          return state;
        }
        return {
          ...state,
          phase: COMPANION_STATES.HIDDEN,
          anchor: null,
          lockedSide: null,
          focusTurnId: null,
          focusPinId: null,
        };
      }

      if (state.gestureSuppressed) {
        return { ...state, anchor };
      }

      // 空场景或新建场景重命名失焦：允许直接轻展开阶段 ② 引导首句建板
      const autoExpandComposer = Boolean(
        event.autoExpandComposer
        && (anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED),
      );
      if (state.phase === COMPANION_STATES.HIDDEN) {
        return {
          ...state,
          anchor,
          phase: autoExpandComposer ? COMPANION_STATES.COMPOSER : COMPANION_STATES.PILL,
          lockedSide: autoExpandComposer ? (event.side ?? state.placementSide ?? 'center') : null,
        };
      }
      if (autoExpandComposer && state.phase === COMPANION_STATES.PILL) {
        return {
          ...state,
          anchor,
          phase: COMPANION_STATES.COMPOSER,
          lockedSide: event.side ?? state.placementSide ?? 'center',
        };
      }
      return { ...state, anchor };
    }

    case 'POINTER_ENTER_PILL': {
      if (state.gestureSuppressed || !state.anchor) return state;
      if (state.phase === COMPANION_STATES.HOVER_LEAVING) {
        return { ...state, phase: state.returnPhase || COMPANION_STATES.COMPOSER };
      }
      if (state.phase !== COMPANION_STATES.PILL) return state;
      const speed = Number(event.speedPxPerMs ?? 0);
      if (Number.isFinite(speed) && speed >= POINTER_SPEED_THRESHOLD) {
        return state;
      }
      return {
        ...state,
        phase: COMPANION_STATES.HOVER_ARMING,
      };
    }

    case 'HOVER_ARM_TIMER_FIRED': {
      if (state.phase !== COMPANION_STATES.HOVER_ARMING || state.gestureSuppressed) return state;
      const targetPhase = event.targetPhase === COMPANION_STATES.SESSION_CARD
        ? COMPANION_STATES.SESSION_CARD
        : COMPANION_STATES.COMPOSER;
      return {
        ...state,
        phase: targetPhase,
        returnPhase: targetPhase,
        lockedSide: event.side ?? state.placementSide ?? 'right',
      };
    }

    case 'POINTER_ENTER_SURFACE': {
      if (state.phase === COMPANION_STATES.HOVER_LEAVING) {
        return {
          ...state,
          phase: state.returnPhase || COMPANION_STATES.COMPOSER,
        };
      }
      return state;
    }

    case 'POINTER_LEAVE': {
      if (state.phase === COMPANION_STATES.HOVER_ARMING) {
        return { ...state, phase: COMPANION_STATES.PILL };
      }
      if (state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.SESSION_CARD) {
        if (isCompanionDirtyLocked(state.dirty)) {
          return state;
        }
        return {
          ...state,
          phase: COMPANION_STATES.HOVER_LEAVING,
          returnPhase: state.phase,
        };
      }
      return state;
    }

    case 'LEAVE_TIMER_FIRED': {
      if (state.phase !== COMPANION_STATES.HOVER_LEAVING) return state;
      if (isCompanionDirtyLocked(state.dirty)) {
        return { ...state, phase: state.returnPhase || COMPANION_STATES.COMPOSER };
      }
      return {
        ...state,
        phase: state.anchor ? COMPANION_STATES.PILL : COMPANION_STATES.HIDDEN,
        lockedSide: null,
        focusTurnId: null,
        focusPinId: null,
      };
    }

    case 'OPEN_COMPOSER': {
      if (state.gestureSuppressed) return state;
      const anchor = event.anchor ?? state.anchor;
      if (!anchor) return state;
      return {
        ...state,
        anchor,
        phase: COMPANION_STATES.COMPOSER,
        returnPhase: COMPANION_STATES.COMPOSER,
        lockedSide: event.side ?? state.lockedSide ?? state.placementSide ?? 'right',
      };
    }

    case 'OPEN_SESSION_CARD': {
      if (state.gestureSuppressed) return state;
      const anchor = event.anchor ?? state.anchor;
      if (!anchor) return state;
      return {
        ...state,
        anchor,
        phase: COMPANION_STATES.SESSION_CARD,
        returnPhase: COMPANION_STATES.SESSION_CARD,
        lockedSide: event.side ?? state.lockedSide ?? state.placementSide ?? 'right',
        focusTurnId: event.turnId ?? state.focusTurnId ?? null,
        focusPinId: event.pinId ?? state.focusPinId ?? null,
      };
    }

    case 'SUBMIT_SUCCESS': {
      // 敲回车实时直发后立刻收回至 pill（或 hidden）并解除 dirty 文本锁
      return {
        ...state,
        phase: state.anchor ? COMPANION_STATES.PILL : COMPANION_STATES.HIDDEN,
        lockedSide: null,
        dirty: {
          ...state.dirty,
          hasText: false,
          isComposing: false,
          isRecording: false,
          hasOpenSubmenu: false,
        },
      };
    }

    case 'DISMISS': {
      return {
        ...state,
        phase: event.hideCompletely || !state.anchor ? COMPANION_STATES.HIDDEN : COMPANION_STATES.PILL,
        lockedSide: null,
        focusTurnId: null,
        focusPinId: null,
      };
    }

    case 'SYNC_PLACEMENT_SIDE': {
      if (!event.side || event.side === state.placementSide) return state;
      return { ...state, placementSide: event.side };
    }

    default:
      return state;
  }
}

/**
 * 计算随行 AI 入口在屏幕坐标系中的像素级落位（`translate3d(Math.round(x)px, Math.round(y)px, 0)`）：
 * - 支持 6 类触发锚定（空场景/新建场景、画板/多画板、分组、元素、头像钉）；
 * - 元素滚出可视区自动退化到画板右上角外侧；
 * - 撞上 `StyleInspector` 或右侧工具栏自动翻转至左侧或下侧；
 * - 边缘左右翻转带 24px 滞回缓冲；
 * - 进入阶段 ②/③ 后锁死 `lockedSide`，超底缘仅纵向夹紧上移，绝不左右乒乓跳边。
 */
export function computeCompanionPlacement({
  anchor,
  viewport,
  phase = COMPANION_STATES.PILL,
  surfaceWidth = null,
  surfaceHeight = null,
  inspectorRect = null,
  toolbarRect = null,
  prevSide = null,
  lockedSide = null,
  gap = ANCHOR_GAP_PX,
  padding = VIEWPORT_PADDING_PX,
  hysteresis = EDGE_HYSTERESIS_PX,
} = {}) {
  if (!anchor) return null;

  const vp = normalizeRect(viewport) ?? { left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 };
  const toolbar = normalizeRect(toolbarRect);
  const inspector = normalizeRect(inspectorRect);
  const safeRight = toolbar ? Math.min(vp.right - padding, toolbar.left - padding) : (vp.right - padding);
  const safeLeft = vp.left + padding;
  const safeTop = vp.top + padding;
  const safeBottom = vp.bottom - padding;

  const isPill = phase === COMPANION_STATES.PILL || phase === COMPANION_STATES.HOVER_ARMING;
  const isCard = phase === COMPANION_STATES.SESSION_CARD;
  const width = Math.min(
    Math.max(COMPANION_PILL_SIZE, surfaceWidth ?? (isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : COMPANION_COMPOSER_WIDTH)),
    Math.max(COMPANION_PILL_SIZE, safeRight - safeLeft),
  );
  const height = surfaceHeight ?? (isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_HEIGHT : COMPANION_COMPOSER_HEIGHT);

  // 空场景 / 新建场景：画布中心偏上
  if (anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED) {
    const cx = safeLeft + (safeRight - safeLeft) / 2;
    const cy = safeTop + (safeBottom - safeTop) * 0.36;
    const x = Math.round(clamp(cx - width / 2, safeLeft, safeRight - width));
    const y = Math.round(clamp(cy - height / 2, safeTop, safeBottom - height));
    return {
      x,
      y,
      width: Math.round(width),
      height: Math.round(height),
      side: 'center',
      degradedToBoard: false,
      bridgeRect: null,
    };
  }

  let baseRect = normalizeRect(anchor.rect);
  let degradedToBoard = false;

  if (anchor.kind === COMPANION_ANCHOR_KINDS.ELEMENT) {
    const boardRect = normalizeRect(anchor.boardRect);
    const elementOutOfView = Boolean(anchor.elementOutOfView)
      || !baseRect
      || (boardRect && (baseRect.bottom < boardRect.top || baseRect.top > boardRect.bottom || baseRect.right < boardRect.left || baseRect.left > boardRect.right))
      || baseRect.bottom < safeTop
      || baseRect.top > safeBottom;
    if (elementOutOfView && boardRect) {
      baseRect = boardRect;
      degradedToBoard = true;
    }
  }

  if (!baseRect && anchor.point && Number.isFinite(anchor.point.x) && Number.isFinite(anchor.point.y)) {
    const half = COMPANION_PILL_SIZE / 2;
    baseRect = {
      left: anchor.point.x - half,
      top: anchor.point.y - half,
      right: anchor.point.x + half,
      bottom: anchor.point.y + half,
      width: COMPANION_PILL_SIZE,
      height: COMPANION_PILL_SIZE,
    };
  }
  if (!baseRect) return null;

  // 画板级默认贴右上角外侧（避开上方标题热区）
  const baseAnchorY = anchor.kind === COMPANION_ANCHOR_KINDS.BOARD || anchor.kind === COMPANION_ANCHOR_KINDS.BOARDS || degradedToBoard
    ? baseRect.top
    : anchor.kind === COMPANION_ANCHOR_KINDS.SECTION
      ? baseRect.top + Math.max(0, (baseRect.height - COMPANION_PILL_SIZE) / 2)
      : baseRect.top;

  const rightSpace = safeRight - (baseRect.right + gap);
  const leftSpace = (baseRect.left - gap) - safeLeft;

  const buildCandidate = side => {
    if (side === 'left') {
      const rawX = baseRect.left - gap - width;
      const x = clamp(rawX, safeLeft, safeRight - width);
      const y = clamp(baseAnchorY, safeTop, safeBottom - height);
      return { side: 'left', x, y, box: { left: x, top: y, right: x + width, bottom: y + height } };
    }
    if (side === 'bottom') {
      const x = clamp(baseRect.left, safeLeft, safeRight - width);
      const y = clamp(baseRect.bottom + gap, safeTop, safeBottom - height);
      return { side: 'bottom', x, y, box: { left: x, top: y, right: x + width, bottom: y + height } };
    }
    const rawX = baseRect.right + gap;
    const x = clamp(rawX, safeLeft, safeRight - width);
    const y = clamp(baseAnchorY, safeTop, safeBottom - height);
    return { side: 'right', x, y, box: { left: x, top: y, right: x + width, bottom: y + height } };
  };

  let chosenSide;
  if (lockedSide === 'left' || lockedSide === 'right' || lockedSide === 'bottom') {
    // 阶段 ②/③ 锁死 placementSide，绝不左右乒乓跳边，超底缘仅纵向夹紧上移
    chosenSide = lockedSide;
  } else {
    const rightCandidate = buildCandidate('right');
    const leftCandidate = buildCandidate('left');
    const rightHitsInspector = Boolean(inspector && rectsOverlap(rightCandidate.box, inspector));
    const leftHitsInspector = Boolean(inspector && rectsOverlap(leftCandidate.box, inspector));

    if (prevSide === 'right') {
      const rightOverflow = width - rightSpace;
      if (rightHitsInspector || (rightOverflow > hysteresis && leftSpace >= width && !leftHitsInspector)) {
        chosenSide = leftHitsInspector ? 'bottom' : 'left';
      } else {
        chosenSide = 'right';
      }
    } else if (prevSide === 'left') {
      if (!rightHitsInspector && rightSpace >= width + hysteresis) {
        chosenSide = 'right';
      } else if (leftHitsInspector || (leftSpace < width - hysteresis && !rightHitsInspector && rightSpace >= leftSpace)) {
        chosenSide = rightHitsInspector ? 'bottom' : 'right';
      } else {
        chosenSide = 'left';
      }
    } else if (!rightHitsInspector && rightSpace >= width) {
      chosenSide = 'right';
    } else if (!leftHitsInspector && leftSpace >= width) {
      chosenSide = 'left';
    } else if (rightHitsInspector && leftHitsInspector) {
      chosenSide = 'bottom';
    } else if (rightHitsInspector) {
      chosenSide = leftSpace >= Math.min(width, 160) ? 'left' : 'bottom';
    } else {
      chosenSide = rightSpace >= leftSpace ? 'right' : 'left';
    }
  }

  const chosen = buildCandidate(chosenSide);
  const roundedX = Math.round(chosen.x);
  const roundedY = Math.round(chosen.y);

  // 计算跨缝透明 hoverBridge，覆盖锚点与展开面板之间的缝隙，防止斜向移动触发误收起
  let bridgeRect = null;
  if (!isPill) {
    if (chosen.side === 'right') {
      const bx = Math.round(baseRect.right - 2);
      const bw = Math.max(gap + 4, roundedX - bx + 2);
      bridgeRect = {
        left: bx - roundedX,
        top: 0,
        width: bw,
        height: Math.round(Math.min(height, Math.max(COMPANION_PILL_SIZE + 16, baseRect.height))),
      };
    } else if (chosen.side === 'left') {
      const bw = Math.max(gap + 4, Math.round(baseRect.left) - (roundedX + Math.round(width)) + 4);
      bridgeRect = {
        left: Math.round(width) - 2,
        top: 0,
        width: bw,
        height: Math.round(Math.min(height, Math.max(COMPANION_PILL_SIZE + 16, baseRect.height))),
      };
    } else if (chosen.side === 'bottom') {
      bridgeRect = {
        left: 0,
        top: -(gap + 4),
        width: Math.round(width),
        height: gap + 6,
      };
    }
  }

  return {
    x: roundedX,
    y: roundedY,
    width: Math.round(width),
    height: Math.round(height),
    side: chosen.side,
    degradedToBoard,
    bridgeRect,
  };
}

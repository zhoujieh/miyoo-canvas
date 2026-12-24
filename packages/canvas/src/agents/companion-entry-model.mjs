/**
 * 随行 MiYoo AI 入口 6 态防误触状态机与「鼠标最后落点 + 零遮挡四向最近出口」打分求解器（纯函数、零 DOM 依赖）。
 *
 * 6 态流转：
 *   hidden → pill（阶段 ① 40×40 MiYoo 品牌 IP 圆形入口）
 *          → hover-arming（无条件进入 160ms 悬停蓄力；快速划过触发 leave 自动取消，停留满 160ms 必展开）
 *          → composer（阶段 ② 单行极简输入框：左 + ｜ 中多行输入 ｜ 右语音 + 发送）
 *          → session-card（阶段 ③ 完整会话卡）
 *          ↔ hover-leaving（跨 hoverBridge 缓冲退场，Dirty Lock 期间绝不收起）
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
export const HOVER_ARM_DELAY_MS = 160;
export const HOVER_LEAVE_DELAY_MS = 180;
export const POINTER_SPEED_THRESHOLD = 0.35; // px/ms
export const EDGE_HYSTERESIS_PX = 28;
export const ANCHOR_GAP_PX = 12;
export const ELEMENT_FALLBACK_GAP_PX = 10;
export const TOP_HEADING_EXTRA_GAP_PX = 10;
export const VIEWPORT_PADDING_PX = 12;
export const PIN_HOVER_SUPPRESS_RADIUS_PX = 48;

/**
 * 判断本地协作提交前是否必须弹出选择会话/模型面板（未关联可用 Agent 且存在可唤醒会话或支持新建会话）。
 */
export function shouldPromptAgentPickOnSubmit({ targetAgent = null, agents = [], launchState = null } = {}) {
  if (targetAgent?.agentId) return false;
  const hasWakeableAgent = Array.isArray(agents) && agents.some(agent => Boolean(agent?.canWake));
  const canCreateSession = Boolean(launchState?.available);
  return hasWakeableAgent || canCreateSession;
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

const PORTAL_IGNORE_SELECTOR = '[data-testid="companion-entry-portal"], [data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], [data-testid="unified-avatar-pin"], .companion-entry-portal, .companion-agent-popover, .companion-plus-popover, .slash-command-menu, .unified-avatar-pin';
const PORTAL_INSIDE_SELECTOR = '[data-testid="companion-entry-portal"], [data-testid="companion-morph-surface"], [data-testid="companion-hover-bridge"], [data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], .companion-entry-portal, .companion-agent-popover, .companion-plus-popover, .slash-command-menu';
const POPOVER_INNER_SELECTOR = '[data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], .companion-agent-popover, .companion-plus-popover, .slash-command-menu';

/**
 * 仅在用户主动操作落点（pointerdown / click）且目标不在随行 AI 入口或其子菜单内时更新 `lastPointerPoint`。
 */
export function shouldRecordCompanionPointerEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const type = String(event.type ?? '').toLowerCase();
  if (type !== 'pointerdown' && type !== 'click') return false;
  if (event.target?.closest?.(PORTAL_IGNORE_SELECTOR)) return false;
  return Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
}

/**
 * 判断指针是否仍在随行 AI 入口本体、hoverBridge 或 Portal 弹出的 `+` 子菜单内，防止内部跨区域触发误收起。
 */
export function isCompanionPointerInside(target, portalEl = null) {
  if (!target || typeof target !== 'object') return false;
  if (portalEl?.contains?.(target)) return true;
  if (target.closest?.(PORTAL_INSIDE_SELECTOR)) return true;
  return Boolean(target.querySelector?.(POPOVER_INNER_SELECTOR));
}

/**
 * 锁焦防丢稿（Dirty Lock）：输入非空、IME 中文组词、语音录音中或子菜单打开时，指针移出绝不收起。
 */
export function isCompanionDirtyLocked(dirty = null) {
  if (!dirty || typeof dirty !== 'object') return false;
  return Boolean(dirty.hasText || dirty.isComposing || dirty.isRecording || dirty.hasOpenSubmenu || dirty.hasPendingAskUser);
}

export function isExpandedCompanionPhase(phase) {
  return phase === COMPANION_STATES.COMPOSER || phase === COMPANION_STATES.SESSION_CARD || phase === COMPANION_STATES.HOVER_LEAVING;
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
    styleSummary: null,
    pendingStyleItemIds: [],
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
      const dirtyLocked = isCompanionDirtyLocked(nextDirty);
      const recoverFromLeaving = state.phase === COMPANION_STATES.HOVER_LEAVING && dirtyLocked;
      const unchanged = Object.keys(nextDirty).every(k => nextDirty[k] === state.dirty[k]);
      if (unchanged && !recoverFromLeaving) return state;
      return recoverFromLeaving
        ? { ...state, dirty: nextDirty, phase: state.returnPhase || COMPANION_STATES.COMPOSER }
        : { ...state, dirty: nextDirty };
    }

    case 'GESTURE_START': {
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
      if (state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN) {
        return { ...state, gestureSuppressed: false, phase: COMPANION_STATES.HIDDEN, anchor: null, focusTurnId: null, focusPinId: null, styleSummary: null, pendingStyleItemIds: [] };
      }
      const hasAnchor = Boolean(state.anchor);
      const restoreComposer = hasAnchor && state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;
      return { ...state, gestureSuppressed: false, phase: restoreComposer ? COMPANION_STATES.COMPOSER : (hasAnchor ? COMPANION_STATES.PILL : COMPANION_STATES.HIDDEN) };
    }

    case 'SET_ANCHOR': {
      const anchor = event.anchor ?? null;
      if (!anchor) {
        const isComment = state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;
        if (!event.forceClear && !isComment && isCompanionDirtyLocked(state.dirty)
          && (state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.SESSION_CARD)) return state;
        if (state.phase === COMPANION_STATES.HIDDEN && state.anchor === null && !state.lockedSide
          && !state.focusTurnId && !state.focusPinId && !state.styleSummary && !state.pendingStyleItemIds.length) return state;
        return {
          ...state, phase: COMPANION_STATES.HIDDEN, anchor: null, lockedSide: null,
          focusTurnId: null, focusPinId: null, styleSummary: null, pendingStyleItemIds: [],
          dirty: { ...state.dirty, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
        };
      }
      if (state.gestureSuppressed) return { ...state, anchor };
      const autoExpandComposer = Boolean(event.autoExpandComposer && (
        anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED || anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT
      ));
      const nextLockedSide = anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT ? null : (event.side ?? state.placementSide ?? 'bottom');
      if (state.phase === COMPANION_STATES.HIDDEN) {
        return { ...state, anchor, phase: autoExpandComposer ? COMPANION_STATES.COMPOSER : COMPANION_STATES.PILL, lockedSide: autoExpandComposer ? nextLockedSide : null };
      }
      if (autoExpandComposer) return { ...state, anchor, phase: COMPANION_STATES.COMPOSER, lockedSide: nextLockedSide };
      return { ...state, anchor };
    }

    case 'POINTER_ENTER_PILL': {
      if (state.gestureSuppressed || !state.anchor) return state;
      if (state.phase === COMPANION_STATES.HOVER_LEAVING) {
        return { ...state, phase: state.returnPhase || COMPANION_STATES.COMPOSER };
      }
      if (state.phase !== COMPANION_STATES.PILL) return state;
      // 无论进入速度多快，只要进入 pill 立即启动 160ms 蓄力：快划在 160ms 内移出会自动取消，停住满 160ms 必定展开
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
        lockedSide: event.side ?? state.placementSide ?? 'bottom',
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
      if (state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
        return state;
      }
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
      if (isCompanionDirtyLocked(state.dirty)) return { ...state, phase: state.returnPhase || COMPANION_STATES.COMPOSER };
      const hideAfterLeave = !state.anchor || state.anchor.kind === COMPANION_ANCHOR_KINDS.PIN;
      return {
        ...state, phase: hideAfterLeave ? COMPANION_STATES.HIDDEN : COMPANION_STATES.PILL,
        anchor: hideAfterLeave ? null : state.anchor, lockedSide: null, focusTurnId: null, focusPinId: null, styleSummary: null, pendingStyleItemIds: [],
      };
    }

    case 'OPEN_COMPOSER': {
      if (state.gestureSuppressed) return state;
      const anchor = event.anchor ?? state.anchor;
      if (!anchor) return state;
      return {
        ...state, anchor, phase: COMPANION_STATES.COMPOSER, returnPhase: COMPANION_STATES.COMPOSER,
        lockedSide: event.side ?? state.lockedSide ?? state.placementSide ?? 'bottom',
        focusPinId: event.pinId !== undefined ? event.pinId : state.focusPinId,
        styleSummary: event.styleSummary !== undefined ? event.styleSummary : state.styleSummary,
        pendingStyleItemIds: Array.isArray(event.pendingStyleItemIds) ? event.pendingStyleItemIds : (event.pinId === null ? [] : state.pendingStyleItemIds),
      };
    }

    case 'OPEN_SESSION_CARD': {
      if (state.gestureSuppressed) return state;
      const anchor = event.anchor ?? state.anchor;
      if (!anchor) return state;
      return {
        ...state, anchor, phase: COMPANION_STATES.SESSION_CARD, returnPhase: COMPANION_STATES.SESSION_CARD,
        lockedSide: event.side ?? state.lockedSide ?? state.placementSide ?? 'bottom',
        focusTurnId: event.turnId ?? state.focusTurnId ?? null,
        focusPinId: event.pinId ?? state.focusPinId ?? null,
        styleSummary: null, pendingStyleItemIds: [],
      };
    }

    case 'SUBMIT_SUCCESS': {
      const hideAfter = Boolean(event.hideAfterSubmit || !state.anchor || state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT || state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN);
      return {
        ...state, phase: hideAfter ? COMPANION_STATES.HIDDEN : COMPANION_STATES.PILL, anchor: hideAfter ? null : state.anchor,
        lockedSide: null, focusPinId: null, styleSummary: null, pendingStyleItemIds: [],
        dirty: { ...state.dirty, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
      };
    }

    case 'DISMISS': {
      const hideCompletely = Boolean(event.hideCompletely || !state.anchor || state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT || state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN);
      if (hideCompletely && state.phase === COMPANION_STATES.HIDDEN && !state.anchor && !state.focusPinId && !state.focusTurnId) return state;
      return {
        ...state, phase: hideCompletely ? COMPANION_STATES.HIDDEN : COMPANION_STATES.PILL, anchor: hideCompletely ? null : state.anchor,
        lockedSide: null, focusTurnId: null, focusPinId: null, styleSummary: null, pendingStyleItemIds: [],
        dirty: { ...state.dirty, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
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
 * 汇总全量禁区矩形（可见画板主体、右上角 `(i)`/`←` 外置操作栏、标题热区、工具栏、属性面板、侧栏、底栏）。
 */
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
    if (side === 'right' || side === 'left') y = Math.max(y, obs.bottom + gap);
  }
  return { x, y };
}

/**
 * 「鼠标最后落点 + 零遮挡四向最近出口」空间避障打分求解器：
 * 1) 采纳全量禁区（所有画板主体、`.board-title-actions` `(i)`/`←`、标题栏、工具栏、属性面板、侧栏、底栏）；
 * 2) 为目标对象沿四条外缘生成贴边最近出口候选点，并预判展开后极简输入框（380px）是否零遮挡；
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

  const safe = {
    left: leftPanel ? Math.max(vp.left + padding, leftPanel.right + padding) : (vp.left + padding),
    top: vp.top + padding,
    right: toolbar ? Math.min(vp.right - padding, toolbar.left - padding) : (vp.right - padding),
    bottom: bottomBar ? Math.min(vp.bottom - padding, bottomBar.top - padding) : (vp.bottom - padding),
  };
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

  // 2) 0 画板空场景 / 新建场景失焦：画布正中偏上出现
  if (anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED) {
    const hasPointer = Boolean(
      lastPointerPoint
      && Number.isFinite(lastPointerPoint.x)
      && Number.isFinite(lastPointerPoint.y)
      && lastPointerPoint.x >= safe.left + 40
      && lastPointerPoint.x <= safe.right - 40
      && lastPointerPoint.y >= safe.top + 40
      && lastPointerPoint.y <= safe.bottom - 40,
    );
    const cx = hasPointer ? lastPointerPoint.x : (safe.left + (safe.right - safe.left) / 2);
    const cy = hasPointer ? lastPointerPoint.y : (safe.top + (safe.bottom - safe.top) * 0.36);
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
      scored = hasCleanSide ? [...sideCandidates, ...elementNearCandidates] : elementNearCandidates;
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

/**
 * 随行 MiYoo AI 入口 6 态防误触状态机、指针/锁焦规则与原位弹簧入场动效（纯函数、零 DOM 依赖）。
 * 空间避障定位求解器位于 `./companion-placement-model.mjs` 并经此统一重导出。
 *
 * 6 态流转：
 *   hidden → pill（阶段 ① 44×44 MiYoo 品牌 IP 圆形入口）
 *          → hover-arming（无条件进入 160ms 悬停蓄力；快速划过触发 leave 自动取消，停留满 160ms 必展开）
 *          → composer（阶段 ② 单行极简输入框：左 + ｜ 中多行输入 ｜ 右语音 + 发送）
 *          → session-card（阶段 ③ 完整会话卡）
 *          ↔ hover-leaving（跨 hoverBridge 缓冲退场，Dirty Lock 期间绝不收起）
 */

import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
} from './companion-placement-model.mjs';

export {
  ANCHOR_GAP_PX,
  COMMENT_PIN_GAP_PX,
  COMMENT_PIN_SIZE,
  COMPANION_ANCHOR_KINDS,
  COMPANION_CARD_HEIGHT,
  COMPANION_CARD_WIDTH,
  COMPANION_COMPOSER_HEIGHT,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  EDGE_HYSTERESIS_PX,
  ELEMENT_FALLBACK_GAP_PX,
  TOP_HEADING_EXTRA_GAP_PX,
  VIEWPORT_PADDING_PX,
  computeCompanionPlacement,
  computeCompanionSafeViewport,
  computeDraggedCompanionPlacement,
  computePillDragConstraints,
  resolveHorizontalExpandDirection,
} from './companion-placement-model.mjs';
export {
  PIN_POPOVER_GAP_PX,
  buildPinPopoverStyle,
  computePinContainerMorphPlacement,
  computePinPopoverPlacement,
} from './companion-pin-popover-model.mjs';

export const HOVER_ARM_DELAY_MS = 160;
export const HOVER_LEAVE_DELAY_MS = 180;
export const POINTER_SPEED_THRESHOLD = 0.35; // px/ms
export const PIN_HOVER_SUPPRESS_RADIUS_PX = 48;
export const COMPANION_ENTRY_JUMP_THRESHOLD_PX = 36;
export const COMPANION_ENTRY_EASE_OUT = Object.freeze([0.2, 0.8, 0.2, 1]);
export const COMPANION_ENTRY_SPRING = Object.freeze({
  type: 'spring',
  stiffness: 460,
  damping: 28,
  mass: 0.7,
});
export const COMMENT_DRAFT_SPRING = Object.freeze({
  type: 'spring',
  stiffness: 460,
  damping: 32,
  mass: 0.72,
});

/** 按 C 评论打点胶囊原位微弹入退场（毛玻璃首帧 opacity: 1 直出）。 */
export function resolveCommentDraftMotion({ side = 'right', reduced = false } = {}) {
  if (reduced) {
    return {
      initial: { opacity: 1, scale: 1, x: 0, y: 0 },
      animate: { opacity: 1, scale: 1, x: 0, y: 0 },
      exit: { opacity: 0, transition: { duration: 0.06 } },
      transition: { duration: 0.06 },
    };
  }
  const offset = side === 'left' ? { x: 8, y: 0 } : side === 'top' ? { x: 0, y: 8 } : side === 'bottom' ? { x: 0, y: -8 } : { x: -8, y: 0 };
  return {
    initial: { opacity: 1, scale: 0.88, ...offset },
    animate: { opacity: 1, scale: 1, x: 0, y: 0 },
    exit: { opacity: 0, scale: 0.94, transition: { duration: 0.1, ease: [0.4, 0, 1, 1] } },
    transition: COMMENT_DRAFT_SPRING,
  };
}

export const PIN_POPOVER_ENTER_DURATION_S = 0.16;
export const PIN_POPOVER_MOTION_DURATION_S = 0.19;
export const PIN_POPOVER_MORPH_SPRING = Object.freeze({
  type: 'spring',
  stiffness: 420,
  damping: 32,
  mass: 0.72,
});

/** 气泡展开浮层入退场：从原 34×34 气泡中心连续形变展开（首帧 opacity: 1 零毛玻璃闪烁），关闭时镜像回缩至原气泡中心。 */
export function resolvePinPopoverMotion({ side = 'top', reduced = false } = {}) {
  if (reduced) {
    return {
      initial: { opacity: 1, scale: 1, x: 0, y: 0 },
      animate: { opacity: 1, scale: 1, x: 0, y: 0 },
      exit: { opacity: 0, scale: 1, x: 0, y: 0, transition: { duration: 0.06 } },
      transition: { duration: 0.06 },
    };
  }
  const offset = side === 'bottom'
    ? { x: 0, y: -24 }
    : side === 'right'
      ? { x: -24, y: 0 }
      : side === 'left'
        ? { x: 24, y: 0 }
        : { x: 0, y: 24 };
  return {
    initial: { opacity: 1, scale: 0.22, ...offset, borderRadius: 24 },
    animate: { opacity: 1, scale: 1, x: 0, y: 0 },
    exit: {
      opacity: 0,
      scale: 0.22,
      ...offset,
      borderRadius: 24,
      transition: { duration: PIN_POPOVER_MOTION_DURATION_S, ease: [0.4, 0, 0.2, 1] },
    },
    transition: PIN_POPOVER_MORPH_SPRING,
  };
}

const PILL_STAGES = new Set([COMPANION_STATES.PILL, COMPANION_STATES.HOVER_ARMING]);

/**
 * 计算随行 AI 入口基于当前落点方向的就地轻快弹簧入退场动效参数（6px 原位方向轻入场，严禁跨屏滑移）。
 * 减敏模式（reduced）降级为 60ms 极速淡入。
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
    transition: { ...COMPANION_ENTRY_SPRING },
  };
}

/**
 * 判断随行入口是否需要递增 entryNonce 重播原位方向入场：
 * - 目标切换（targetKey 变化）→ 重播原位弹簧入场；
 * - 同目标在 PILL / HOVER_ARMING / COMPOSER / SESSION_CARD / HOVER_LEAVING 之间原地展开或收缩
 *   （含 side=left 展开时 x 变化 280px）→ 一律返回 false，绝不卸载重建导致闪烁残影；
 * - 同目标处于 pill 阶段且坐标跳变超过 threshold（默认 36px）→ 重播原位方向入场。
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
  if (prev.stage !== next.stage || prev.phase !== next.phase) return false;
  if (isCommentDraft) return false;
  const activeStage = next.stage ?? next.phase ?? COMPANION_STATES.PILL;
  if (!PILL_STAGES.has(activeStage)) return false;
  const dist = Math.hypot((Number(next.x) || 0) - (Number(prev.x) || 0), (Number(next.y) || 0) - (Number(prev.y) || 0));
  return dist > threshold;
}

/**
 * 判断本地协作提交前是否必须弹出选择会话/模型面板（未关联可用 Agent 且存在可唤醒会话或支持新建会话）。
 */
export function shouldPromptAgentPickOnSubmit({ targetAgent = null, agents = [], launchState = null } = {}) {
  if (targetAgent?.agentId) return false;
  const hasWakeableAgent = Array.isArray(agents) && agents.some(agent => Boolean(agent?.canWake));
  const canCreateSession = Boolean(launchState?.available);
  return hasWakeableAgent || canCreateSession;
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

const PORTAL_IGNORE_SELECTOR = '[data-testid="companion-entry-portal"], [data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], [data-testid="unified-avatar-pin"], [data-testid="free-canvas-parked-pin"], .companion-entry-portal, .companion-agent-popover, .companion-plus-popover, .slash-command-menu, .unified-avatar-pin';
const PORTAL_INSIDE_SELECTOR = '[data-testid="companion-entry-portal"], [data-testid="companion-morph-surface"], [data-testid="companion-hover-bridge"], [data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], [data-pin-expanded="true"], [data-pin-morphed="true"], .companion-entry-portal, .companion-agent-popover, .companion-plus-popover, .slash-command-menu';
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
 * 锁焦防丢稿（Dirty Lock）：输入框聚焦中、已编辑非空文本、IME 中文组词、语音录音中或子菜单打开时，指针移出绝不收起。
 */
export function isCompanionDirtyLocked(dirty = null) {
  if (!dirty || typeof dirty !== 'object') return false;
  return Boolean(
    dirty.hasInputFocus
    || dirty.hasText
    || dirty.isComposing
    || dirty.isRecording
    || dirty.hasOpenSubmenu
    || dirty.hasPendingAskUser,
  );
}

export function isExpandedCompanionPhase(phase) {
  return phase === COMPANION_STATES.COMPOSER || phase === COMPANION_STATES.SESSION_CARD || phase === COMPANION_STATES.HOVER_LEAVING;
}

export function createCompanionEntryState(overrides = {}) {
  return {
    phase: COMPANION_STATES.HIDDEN,
    returnPhase: COMPANION_STATES.COMPOSER,
    anchor: null,
    baseAnchor: null,
    pinLocked: false,
    placementSide: null,
    lockedSide: null,
    focusTurnId: null,
    focusPinId: null,
    styleSummary: null,
    styleDiffs: [],
    pendingStyleItemIds: [],
    gestureSuppressed: false,
    dirty: {
      hasInputFocus: false,
      hasText: false,
      isComposing: false,
      isRecording: false,
      hasOpenSubmenu: false,
      hasPendingAskUser: false,
    },
    ...overrides,
  };
}

function preserveBaseAnchor(state, nextAnchor) {
  if (nextAnchor?.kind !== COMPANION_ANCHOR_KINDS.PIN) return null;
  if (state.anchor && state.anchor.kind !== COMPANION_ANCHOR_KINDS.PIN && state.anchor.kind !== COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
    return state.anchor;
  }
  return state.baseAnchor ?? null;
}

function settlePinClose(state, { forceHideAll = false } = {}) {
  const restored = (!forceHideAll && state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN) ? (state.baseAnchor ?? null) : null;
  return {
    ...state,
    phase: restored ? COMPANION_STATES.PILL : COMPANION_STATES.HIDDEN,
    anchor: restored,
    baseAnchor: null,
    pinLocked: false,
    lockedSide: null,
    focusTurnId: null,
    focusPinId: null,
    styleSummary: null,
    styleDiffs: [],
    pendingStyleItemIds: [],
    dirty: { ...state.dirty, hasInputFocus: false, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
  };
}

function isSameAnchorTarget(a, b) {
  if (!a || !b) return false;
  return a.kind === b.kind
    && (a.sceneId ?? '') === (b.sceneId ?? '')
    && (a.boardId ?? '') === (b.boardId ?? '')
    && (Array.isArray(a.boardIds) ? a.boardIds.join(',') : '') === (Array.isArray(b.boardIds) ? b.boardIds.join(',') : '')
    && (a.sectionId ?? '') === (b.sectionId ?? '')
    && (a.selector ?? '') === (b.selector ?? '')
    && (a.anchorId ?? '') === (b.anchorId ?? '')
    && (a.draftId ?? '') === (b.draftId ?? '');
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
      // 气泡展开态通过 pinId 实时跟随锚点投影，轻微平移/缩放不粗暴拍灭（尤其保护阅读与 Dirty Lock 草稿）
      if (state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && isExpandedCompanionPhase(state.phase)) {
        return state;
      }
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
        return { ...settlePinClose(state), gestureSuppressed: false };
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
        if (state.phase === COMPANION_STATES.HIDDEN && state.anchor === null && !state.baseAnchor && !state.pinLocked && !state.lockedSide
          && !state.focusTurnId && !state.focusPinId && !state.styleSummary && !state.styleDiffs.length && !state.pendingStyleItemIds.length) return state;
        return {
          ...state, phase: COMPANION_STATES.HIDDEN, anchor: null, baseAnchor: null, pinLocked: false, lockedSide: null,
          focusTurnId: null, focusPinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [],
          dirty: { ...state.dirty, hasInputFocus: false, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
        };
      }
      if (state.gestureSuppressed) return { ...state, anchor, baseAnchor: null, pinLocked: false };
      const autoExpandComposer = Boolean(event.autoExpandComposer && (
        anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED || anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT
      ));
      const sameTarget = isSameAnchorTarget(state.anchor, anchor);
      const nextLockedSide = (
        anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT
        || anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE
        || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED
      )
        ? (event.side ?? null)
        : (event.side ?? state.placementSide ?? 'bottom');
      if (state.phase === COMPANION_STATES.HIDDEN) {
        return { ...state, anchor, baseAnchor: null, pinLocked: false, phase: autoExpandComposer ? COMPANION_STATES.COMPOSER : COMPANION_STATES.PILL, lockedSide: autoExpandComposer ? nextLockedSide : null };
      }
      if (autoExpandComposer) return { ...state, anchor, baseAnchor: null, pinLocked: false, phase: COMPANION_STATES.COMPOSER, lockedSide: nextLockedSide };
      return sameTarget ? { ...state, anchor } : { ...state, anchor, baseAnchor: null, pinLocked: false, lockedSide: null };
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
      if (state.pinLocked) {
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
      if (state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN) return settlePinClose(state);
      const hideAfterLeave = !state.anchor;
      return {
        ...state, phase: hideAfterLeave ? COMPANION_STATES.HIDDEN : COMPANION_STATES.PILL,
        anchor: hideAfterLeave ? null : state.anchor, lockedSide: null, focusTurnId: null, focusPinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [],
      };
    }

    case 'OPEN_COMPOSER': {
      if (state.gestureSuppressed) return state;
      const anchor = event.anchor ?? state.anchor;
      if (!anchor) return state;
      const sameTarget = isSameAnchorTarget(state.anchor, anchor);
      const isPin = anchor.kind === COMPANION_ANCHOR_KINDS.PIN;
      const nextLockedSide = isPin
        ? (event.side ?? (sameTarget ? state.lockedSide : null))
        : (event.side ?? state.lockedSide ?? state.placementSide ?? 'bottom');
      return {
        ...state, anchor, baseAnchor: preserveBaseAnchor(state, anchor),
        pinLocked: event.locked !== undefined ? Boolean(event.locked) : (sameTarget ? state.pinLocked : false),
        phase: COMPANION_STATES.COMPOSER, returnPhase: COMPANION_STATES.COMPOSER,
        lockedSide: nextLockedSide,
        focusPinId: event.pinId !== undefined ? event.pinId : state.focusPinId,
        styleSummary: event.styleSummary !== undefined ? event.styleSummary : (sameTarget ? state.styleSummary : null),
        styleDiffs: Array.isArray(event.styleDiffs) ? event.styleDiffs : (event.pinId === null || !sameTarget ? [] : state.styleDiffs),
        pendingStyleItemIds: Array.isArray(event.pendingStyleItemIds) ? event.pendingStyleItemIds : (event.pinId === null || !sameTarget ? [] : state.pendingStyleItemIds),
      };
    }

    case 'OPEN_SESSION_CARD': {
      if (state.gestureSuppressed) return state;
      const anchor = event.anchor ?? state.anchor;
      if (!anchor) return state;
      const sameTarget = isSameAnchorTarget(state.anchor, anchor);
      const isPin = anchor.kind === COMPANION_ANCHOR_KINDS.PIN;
      const nextLockedSide = isPin
        ? (event.side ?? (sameTarget ? state.lockedSide : null))
        : (event.side ?? state.lockedSide ?? state.placementSide ?? 'bottom');
      return {
        ...state, anchor, baseAnchor: preserveBaseAnchor(state, anchor),
        pinLocked: event.locked !== undefined ? Boolean(event.locked) : (sameTarget ? state.pinLocked : false),
        phase: COMPANION_STATES.SESSION_CARD, returnPhase: COMPANION_STATES.SESSION_CARD,
        lockedSide: nextLockedSide,
        focusTurnId: event.turnId !== undefined ? event.turnId : (sameTarget ? state.focusTurnId : null),
        focusPinId: event.pinId !== undefined ? event.pinId : (sameTarget ? state.focusPinId : null),
        styleSummary: event.styleSummary !== undefined ? event.styleSummary : (sameTarget ? state.styleSummary : null),
        styleDiffs: Array.isArray(event.styleDiffs) ? event.styleDiffs : (event.pinId === null || !sameTarget ? [] : state.styleDiffs),
        pendingStyleItemIds: Array.isArray(event.pendingStyleItemIds) ? event.pendingStyleItemIds : (event.pinId === null || !sameTarget ? [] : state.pendingStyleItemIds),
      };
    }

    case 'SUBMIT_SUCCESS': {
      if (state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN) {
        return settlePinClose(state, { forceHideAll: Boolean(event.forceHideAll) });
      }
      const hideAfter = Boolean(event.hideAfterSubmit || !state.anchor || state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT);
      return {
        ...state, phase: hideAfter ? COMPANION_STATES.HIDDEN : COMPANION_STATES.PILL, anchor: hideAfter ? null : state.anchor,
        baseAnchor: null, pinLocked: false, lockedSide: null, focusPinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [],
        dirty: { ...state.dirty, hasInputFocus: false, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
      };
    }

    case 'DISMISS': {
      if (state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN) {
        return settlePinClose(state, { forceHideAll: Boolean(event.forceHideAll) });
      }
      const hideCompletely = Boolean(event.hideCompletely || !state.anchor || state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT);
      if (hideCompletely && state.phase === COMPANION_STATES.HIDDEN && !state.anchor && !state.focusPinId && !state.focusTurnId) return state;
      return {
        ...state, phase: hideCompletely ? COMPANION_STATES.HIDDEN : COMPANION_STATES.PILL, anchor: hideCompletely ? null : state.anchor,
        baseAnchor: null, pinLocked: false, lockedSide: null, focusTurnId: null, focusPinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [],
        dirty: { ...state.dirty, hasInputFocus: false, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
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
 * 纵深解析恢复现场的信任域：公网评审态或条目/锚点自身携带 `public` 标记时一律强制 `'public'`，绝不盲目传 `'local'`。
 */
export function resolveRestoreTrustDomain(anchorOrItem, { isPublicReview = false } = {}) {
  if (isPublicReview) return 'public';
  const anchor = anchorOrItem?.anchor ?? anchorOrItem;
  const explicit = anchorOrItem?.['x-trust-domain']
    ?? anchor?.['x-trust-domain']
    ?? anchorOrItem?.trustDomain
    ?? anchor?.trustDomain
    ?? null;
  return explicit === 'public' ? 'public' : 'local';
}

/**
 * 构建自由画布指令提交载荷：显式记录场景 ID 或 `:overview`（绝不借壳首块画板 ID），
 * 世界像素坐标写入独立字段 `worldPoint`（绝不污染 `[0..1]` 的 `point`）。
 */
export function buildFreeCanvasPromptPayload({
  text = '',
  anchor = null,
  currentSceneId = null,
  currentSceneTitle = null,
  skills = [],
  preferredMcps = [],
} = {}) {
  const rawSceneId = anchor?.sceneId ?? currentSceneId ?? null;
  const resolvedSceneId = typeof rawSceneId === 'string' && rawSceneId.trim()
    ? rawSceneId.trim()
    : ':overview';
  const rawWorld = (anchor?.worldPoint && Number.isFinite(anchor.worldPoint.x) && Number.isFinite(anchor.worldPoint.y))
    ? anchor.worldPoint
    : (anchor?.point?.space === 'world' && Number.isFinite(anchor.point.x) && Number.isFinite(anchor.point.y) ? anchor.point : null);
  const worldPoint = rawWorld
    ? { x: Math.round(rawWorld.x), y: Math.round(rawWorld.y) }
    : null;
  return {
    text: String(text ?? '').trim(),
    sceneId: resolvedSceneId,
    sceneTitle: currentSceneTitle ?? null,
    ...(worldPoint ? { worldPoint } : {}),
    targetType: 'scene',
    skills,
    preferredMcps,
  };
}

/**
 * 入单后异步 `cropRef` 兜底补发：若本地流式 Store 已缓存该锚点裁剪小图而服务端返回值尚未绑定，补发 `attachAnchorCrop`。
 */
export function ensureAnchorCropAttached({
  anchorId = null,
  created = null,
  store = null,
  attachAnchorCrop = null,
} = {}) {
  const resolvedAnchorId = anchorId ?? created?.anchorId ?? created?.anchor?.anchorId ?? null;
  if (!resolvedAnchorId || typeof attachAnchorCrop !== 'function') return false;
  if (created?.anchor?.cropRef) return false;
  const cachedCrop = store?.getAnchorCrop?.(resolvedAnchorId) ?? null;
  if (!cachedCrop) return false;
  void attachAnchorCrop({ anchorId: resolvedAnchorId, cropRef: cachedCrop });
  return true;
}

/**
 * 解析修改单条目的定位目标类型（画板 / 分组 Section / 场景 Scene / 缺失），
 * 避免分组或空场景指令因仅查 `model.boards` 被误标 `missingTarget`。
 */
export function resolveChangeItemLocateAction({ item, model, entries = [] }) {
  if (!item?.sceneId) return { kind: 'missing' };
  const id = item.sceneId;
  if (model?.boards?.has?.(id)) return { kind: 'board', boardId: id };
  if (item.targetType === 'section' || model?.sections?.has?.(id)) {
    const section = model?.sections?.get?.(id) ?? null;
    const parentSceneId = section?.parent ?? model?.groupOf?.(id) ?? null;
    const sceneEntry = parentSceneId ? entries.find(e => e?.id === parentSceneId) ?? null : null;
    return { kind: 'section', sectionId: id, sceneEntry };
  }
  const sceneEntry = entries.find(e => e?.id === id) ?? null;
  if (item.targetType === 'scene' || sceneEntry) {
    return sceneEntry ? { kind: 'scene', sceneEntry } : { kind: 'missing' };
  }
  return { kind: 'missing' };
}

/**
 * 绑定随行 AI 入口指针追踪器：
 * - 普通 `pointermove` 仅缓存最新光标到闭包，绝不触发 `onCommitPoint`（确保 hover 悬浮球时圆球绝不逃跑）；
 * - `pointerdown` 按既有规则记录主动落点；
 * - 空格平移画布（`[data-space-pan]` / `Space`）在拖动松手（`pointerup`）及松开空格键（`keyup`）时，
 *   将松手后的最新光标同步写入 `lastPointerPoint`，使入口停留在当前鼠标光标附近。
 */
export function bindCompanionPointerTracker({
  win = typeof window !== 'undefined' ? window : null,
  doc = typeof document !== 'undefined' ? document : null,
  getState = null,
  onCommitPoint = null,
} = {}) {
  if (!win || typeof win.addEventListener !== 'function' || typeof onCommitPoint !== 'function') {
    return () => {};
  }
  let latestCursor = null;
  let spacePanActive = false;

  const isSpacePanPlaneActive = () => Boolean(doc?.querySelector?.('.canvas-plane[data-space-pan]'));
  const canSyncAfterSpacePan = () => {
    const state = typeof getState === 'function' ? getState() : null;
    if (!state) return true;
    return Boolean(state.gestureSuppressed || !isExpandedCompanionPhase(state.phase));
  };

  const onPointerMove = event => {
    if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
      latestCursor = { x: Math.round(event.clientX), y: Math.round(event.clientY) };
    }
  };
  const onPointerDown = event => {
    if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
      latestCursor = { x: Math.round(event.clientX), y: Math.round(event.clientY) };
    }
    if (!shouldRecordCompanionPointerEvent(event)) return;
    onCommitPoint({ x: Math.round(event.clientX), y: Math.round(event.clientY) }, { fromSpacePan: false });
  };
  const onPointerUp = event => {
    if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
      latestCursor = { x: Math.round(event.clientX), y: Math.round(event.clientY) };
    }
    if (!(spacePanActive || isSpacePanPlaneActive())) return;
    if (!latestCursor || !canSyncAfterSpacePan()) return;
    onCommitPoint(latestCursor, { fromSpacePan: true });
  };
  const onKeyDown = event => {
    if (event?.code === 'Space' || event?.key === ' ') {
      if (isSpacePanPlaneActive() || !event?.target?.closest?.('input, textarea, [contenteditable="true"]')) {
        spacePanActive = true;
      }
    }
  };
  const onKeyUp = event => {
    if (event?.code !== 'Space' && event?.key !== ' ') return;
    const wasActive = spacePanActive || isSpacePanPlaneActive();
    spacePanActive = false;
    if (!wasActive || !latestCursor || !canSyncAfterSpacePan()) return;
    onCommitPoint(latestCursor, { fromSpacePan: true });
  };
  const onBlur = () => {
    spacePanActive = false;
  };

  win.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  win.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  win.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
  win.addEventListener('keydown', onKeyDown, { capture: true });
  win.addEventListener('keyup', onKeyUp, { capture: true });
  win.addEventListener('blur', onBlur);
  return () => {
    win.removeEventListener('pointermove', onPointerMove, { capture: true });
    win.removeEventListener('pointerdown', onPointerDown, { capture: true });
    win.removeEventListener('pointerup', onPointerUp, { capture: true });
    win.removeEventListener('keydown', onKeyDown, { capture: true });
    win.removeEventListener('keyup', onKeyUp, { capture: true });
    win.removeEventListener('blur', onBlur);
  };
}


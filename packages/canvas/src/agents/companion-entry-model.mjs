/**
 * 随行 MiYoo AI 入口 6 态防误触状态机与指针/锁焦规则（纯函数、零 DOM 依赖）。
 * 空间避障定位求解器与就地方向入场动效位于 `./companion-placement-model.mjs` 并经此统一重导出。
 *
 * 6 态流转：
 *   hidden → pill（阶段 ① 40×40 MiYoo 品牌 IP 圆形入口）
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
  COMPANION_ENTRY_DURATION_S,
  COMPANION_ENTRY_EASE_OUT,
  COMPANION_ENTRY_JUMP_THRESHOLD_PX,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  EDGE_HYSTERESIS_PX,
  ELEMENT_FALLBACK_GAP_PX,
  ENTRY_MAX_TRAVEL_PX,
  TOP_HEADING_EXTRA_GAP_PX,
  VIEWPORT_PADDING_PX,
  computeCompanionEntryOrigin,
  computeCompanionPlacement,
  resolveCompanionEntryMotion,
  shouldReplayCompanionEntry,
} from './companion-placement-model.mjs';

export const HOVER_ARM_DELAY_MS = 160;
export const HOVER_LEAVE_DELAY_MS = 180;
export const POINTER_SPEED_THRESHOLD = 0.35; // px/ms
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

function isSameAnchorTarget(a, b) {
  if (!a || !b) return false;
  return a.kind === b.kind
    && (a.sceneId ?? '') === (b.sceneId ?? '')
    && (a.boardId ?? '') === (b.boardId ?? '')
    && (Array.isArray(a.boardIds) ? a.boardIds.join(',') : '') === (Array.isArray(b.boardIds) ? b.boardIds.join(',') : '')
    && (a.sectionId ?? '') === (b.sectionId ?? '')
    && (a.selector ?? '') === (b.selector ?? '')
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
      const sameTarget = isSameAnchorTarget(state.anchor, anchor);
      const nextLockedSide = (
        anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT
        || anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE
        || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED
      )
        ? (event.side ?? null)
        : (event.side ?? state.placementSide ?? 'bottom');
      if (state.phase === COMPANION_STATES.HIDDEN) {
        return { ...state, anchor, phase: autoExpandComposer ? COMPANION_STATES.COMPOSER : COMPANION_STATES.PILL, lockedSide: autoExpandComposer ? nextLockedSide : null };
      }
      if (autoExpandComposer) return { ...state, anchor, phase: COMPANION_STATES.COMPOSER, lockedSide: nextLockedSide };
      return sameTarget ? { ...state, anchor } : { ...state, anchor, lockedSide: null };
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

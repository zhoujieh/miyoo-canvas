// @ts-check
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
  doesCompanionGlideCrossObstacle,
} from './companion-placement-model.mjs';

/** @public */
export {
  ANCHOR_GAP_PX, COMMENT_PIN_GAP_PX, COMMENT_PIN_SIZE, COMPANION_ANCHOR_KINDS,
  COMPANION_CARD_HEIGHT, COMPANION_CARD_WIDTH, COMPANION_COMPOSER_HEIGHT, COMPANION_COMPOSER_WIDTH,
  COMPANION_PILL_SIZE, COMPANION_STATES, EDGE_HYSTERESIS_PX, ELEMENT_FALLBACK_GAP_PX,
  TOP_HEADING_EXTRA_GAP_PX, VIEWPORT_PADDING_PX, computeCompanionPlacement, computeCompanionSafeViewport,
  computeDraggedCompanionPlacement, computePillDragConstraints, doesCompanionGlideCrossObstacle,
  resolveHorizontalExpandDirection,
} from './companion-placement-model.mjs';
/** @public */
export {
  PIN_POPOVER_GAP_PX, buildPinPopoverStyle, computePinContainerMorphPlacement, computePinPopoverPlacement,
} from './companion-pin-popover-model.mjs';

export const HOVER_ARM_DELAY_MS = 160;
export const HOVER_LEAVE_DELAY_MS = 180;
export const POINTER_SPEED_THRESHOLD = 0.35; // px/ms
export const PIN_HOVER_SUPPRESS_RADIUS_PX = 48;
export const COMPANION_ENTRY_GLIDE_MAX_PX = 220;
export const COMPANION_ENTRY_JUMP_THRESHOLD_PX = COMPANION_ENTRY_GLIDE_MAX_PX;
export const COMPANION_ENTRY_EASE_OUT = Object.freeze([0.2, 0.8, 0.2, 1]);
export const COMPANION_ENTRY_GLIDE_TRANSITION = Object.freeze({ duration: 0.16, ease: /** @type {[number, number, number, number]} */ ([0.22, 1, 0.36, 1]) });
export const COMPANION_ENTRY_EXIT_TRANSITION = Object.freeze({ duration: 0.075, ease: /** @type {[number, number, number, number]} */ ([0.4, 0, 1, 1]) });
export const COMPANION_ENTRY_SPRING = Object.freeze({ type: 'spring', stiffness: 460, damping: 28, mass: 0.7 });
export const COMMENT_DRAFT_SPRING = Object.freeze({ type: 'spring', stiffness: 460, damping: 32, mass: 0.72 });

/** 按 C 评论打点胶囊原位微弹入退场（毛玻璃首帧 opacity: 1 直出）。 */
export function resolveCommentDraftMotion(/** @type {any} */ { side = 'right', reduced = false } = {}) {
  if (reduced) {
    return {
      initial: { opacity: 1, scale: 1, x: 0, y: 0 }, animate: { opacity: 1, scale: 1, x: 0, y: 0 },
      exit: { opacity: 0, transition: { duration: 0.06 } }, transition: { duration: 0.06 },
    };
  }
  const offset = side === 'left' ? { x: 8, y: 0 } : side === 'top' ? { x: 0, y: 8 } : side === 'bottom' ? { x: 0, y: -8 } : { x: -8, y: 0 };
  return {
    initial: { opacity: 1, scale: 0.88, ...offset },
    animate: { opacity: 1, scale: 1, x: 0, y: 0 },
    exit: { opacity: 0, scale: 0.94, transition: { duration: 0.1, ease: /** @type {[number, number, number, number]} */ ([0.4, 0, 1, 1]) } },
    transition: COMMENT_DRAFT_SPRING,
  };
}

export const PIN_POPOVER_ENTER_DURATION_S = 0.16;
export const PIN_POPOVER_MOTION_DURATION_S = 0.19;
export const PIN_POPOVER_MORPH_SPRING = Object.freeze({ type: 'spring', stiffness: 420, damping: 32, mass: 0.72 });

/** 气泡展开浮层入退场：从原 34×34 气泡中心连续形变展开（首帧 opacity: 1 零毛玻璃闪烁），关闭时镜像回缩至原气泡中心。 */
export function resolvePinPopoverMotion(/** @type {any} */ { side = 'top', reduced = false } = {}) {
  if (reduced) {
    return {
      initial: { opacity: 1, scale: 1, x: 0, y: 0 }, animate: { opacity: 1, scale: 1, x: 0, y: 0 },
      exit: { opacity: 0, scale: 1, x: 0, y: 0, transition: { duration: 0.06 } }, transition: { duration: 0.06 },
    };
  }
  const offset = side === 'bottom' ? { x: 0, y: -24 } : side === 'right' ? { x: -24, y: 0 } : side === 'left' ? { x: 24, y: 0 } : { x: 0, y: 24 };
  return {
    initial: { opacity: 1, scale: 0.22, ...offset, borderRadius: 24 },
    animate: { opacity: 1, scale: 1, x: 0, y: 0 },
    exit: { opacity: 0, scale: 0.22, ...offset, borderRadius: 24, transition: { duration: PIN_POPOVER_MOTION_DURATION_S, ease: /** @type {[number, number, number, number]} */ ([0.4, 0, 0.2, 1]) } },
    transition: PIN_POPOVER_MORPH_SPRING,
  };
}

const PILL_STAGES = new Set([COMPANION_STATES.PILL, COMPANION_STATES.HOVER_ARMING]);

/**
 * 计算随行 AI 入口基于当前落点方向的就地轻快弹簧入退场动效参数：
 * 遵循毛玻璃红线首帧 `opacity: 1` 直出（仅 6px 方向微移与微缩，零半透明残影），退场 75ms 原位快速消失。
 */
export function resolveCompanionEntryMotion(/** @type {any} */ { side = 'center', reduced = false } = {}) {
  if (reduced) {
    return {
      initial: { opacity: 1, scale: 1, x: 0, y: 0 },
      animate: { opacity: 1, scale: 1, x: 0, y: 0 },
      exit: { opacity: 0, scale: 1, x: 0, y: 0, transition: { duration: 0.05, ease: COMPANION_ENTRY_EASE_OUT } },
      transition: { duration: 0.06, ease: COMPANION_ENTRY_EASE_OUT },
    };
  }
  const initial = side === 'right' ? { opacity: 1, scale: 0.88, x: -6, y: 0 }
    : side === 'left' ? { opacity: 1, scale: 0.88, x: 6, y: 0 }
      : side === 'bottom' ? { opacity: 1, scale: 0.88, x: 0, y: -6 }
        : side === 'top' ? { opacity: 1, scale: 0.88, x: 0, y: 6 }
          : { opacity: 1, scale: 0.88, x: 0, y: 0 };
  return {
    initial,
    animate: { opacity: 1, scale: 1, x: 0, y: 0 },
    exit: { opacity: 0, scale: 0.9, x: 0, y: 0, transition: { ...COMPANION_ENTRY_EXIT_TRANSITION } },
    transition: { ...COMPANION_ENTRY_SPRING },
  };
}

/**
 * 判断随行入口是否需要递增 entryNonce 重播原位方向入场：
 * - 同目标原地折展（PILL ⇄ COMPOSER ⇄ SESSION_CARD，基点坐标未变）→ false；
 * - 展开态（COMPOSER / SESSION_CARD）因点击其他位置被切换至新落点 → true（原位直消 + 新落点弹入，绝不缩回球再飞）；
 * - 两个 pill 落点距离 ≤ 220px 且滑移直线不穿越画板/对侧 → false（单实例直线轻滑）；
 * - 跨过画板或距离 > 220px → true（原位 75ms 快速隐退后新落点弹簧弹入，零残影）。
 */
export function shouldReplayCompanionEntry(/** @type {any} */ {
  prev = null, next = null, reduced = false, isPinSurfaceShared = false, isCommentDraft = false,
  threshold = COMPANION_ENTRY_GLIDE_MAX_PX, hostRect = null, obstacles = [],
} = {}) {
  if (reduced || isPinSurfaceShared || !prev?.visible || !next?.visible || isCommentDraft) return false;
  const prevStage = prev.stage ?? prev.phase ?? COMPANION_STATES.PILL;
  const nextStage = next.stage ?? next.phase ?? COMPANION_STATES.PILL;
  if (prev.targetKey === next.targetKey && prevStage !== nextStage) {
    if (Number.isFinite(prev.pillX) && Number.isFinite(next.pillX)) {
      const dockShift = Math.hypot(next.pillX - prev.pillX, (Number(next.pillY) || 0) - (Number(prev.pillY) || 0));
      return dockShift > 4;
    }
    return false;
  }
  if (PILL_STAGES.has(prevStage) && PILL_STAGES.has(nextStage)) {
    const px0 = Number.isFinite(prev.pillX) ? prev.pillX : (Number(prev.x) || 0);
    const py0 = Number.isFinite(prev.pillY) ? prev.pillY : (Number(prev.y) || 0);
    const px1 = Number.isFinite(next.pillX) ? next.pillX : (Number(next.x) || 0);
    const py1 = Number.isFinite(next.pillY) ? next.pillY : (Number(next.y) || 0);
    if (Math.hypot(px1 - px0, py1 - py0) > threshold) return true;
    return doesCompanionGlideCrossObstacle({ prev, next, hostRect, obstacles });
  }
  return prev.targetKey !== next.targetKey;
}

/**
 * 判断本地协作提交前是否必须弹出选择会话/模型面板（未关联可用 Agent 且存在可唤醒会话或支持新建会话）。
 */
export function shouldPromptAgentPickOnSubmit(/** @type {any} */ { targetAgent = null, agents = [], launchState = null } = {}) {
  if (targetAgent?.agentId) return false;
  const hasWakeableAgent = Array.isArray(agents) && agents.some(agent => Boolean(agent?.canWake));
  const canCreateSession = Boolean(launchState?.available);
  return hasWakeableAgent || canCreateSession;
}

/**
 * 计算指针瞬时移动速度（px/ms），用于防快速路过误弹。
 */
export function computePointerSpeed(/** @type {any} */ prevSample, /** @type {any} */ nextSample) {
  if (!prevSample || !nextSample) return 0;
  const dt = Number(nextSample.t) - Number(prevSample.t);
  if (!Number.isFinite(dt) || dt <= 0) return 0;
  const dist = Math.hypot(Number(nextSample.x) - Number(prevSample.x), Number(nextSample.y) - Number(prevSample.y));
  if (!Number.isFinite(dist)) return 0;
  return dist / dt;
}

const PORTAL_IGNORE_SELECTOR = '[data-testid="companion-entry-portal"], [data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], [data-testid="unified-avatar-pin"], [data-testid="free-canvas-parked-pin"], [data-testid="inline-parked-pin"], .companion-entry-portal, .companion-agent-popover, .companion-plus-popover, .slash-command-menu, .unified-avatar-pin, .ui-anchored-panel-layer, .ui-anchored-panel, .global-settings-overlay, .global-settings-panel, [data-testid="global-settings-drawer"], [data-testid="global-settings-panel"], [role="dialog"], dialog, [popover]';
const PORTAL_INSIDE_SELECTOR = '[data-testid="companion-entry-portal"], [data-testid="companion-morph-surface"], [data-testid="companion-hover-bridge"], [data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], [data-pin-expanded="true"], [data-pin-morphed="true"], .companion-entry-portal, .companion-agent-popover, .companion-plus-popover, .slash-command-menu';
const POPOVER_INNER_SELECTOR = '[data-testid="companion-agent-popover"], [data-testid="slash-command-menu"], .companion-agent-popover, .companion-plus-popover, .slash-command-menu';

/**
 * 仅在用户主动操作落点（pointerdown / click）且目标不在随行 AI 入口或其子菜单内时更新 `lastPointerPoint`。
 */
export function shouldRecordCompanionPointerEvent(/** @type {any} */ event) {
  if (!event || typeof event !== 'object') return false;
  const type = String(event.type ?? '').toLowerCase();
  if (type !== 'pointerdown' && type !== 'click') return false;
  if (event.target?.closest?.(PORTAL_IGNORE_SELECTOR)) return false;
  return Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
}

/**
 * 判断指针是否仍在随行 AI 入口本体、hoverBridge 或 Portal 弹出的 `+` 子菜单内，防止内部跨区域触发误收起。
 */
export function isCompanionPointerInside(/** @type {any} */ target, /** @type {any} */ portalEl = null) {
  if (!target || typeof target !== 'object') return false;
  if (portalEl?.contains?.(target)) return true;
  if (target.closest?.(PORTAL_INSIDE_SELECTOR)) return true;
  return Boolean(target.querySelector?.(POPOVER_INNER_SELECTOR));
}

const OTHER_PIN_TARGET_SELECTOR = '[data-testid="unified-avatar-pin"], .unified-avatar-pin, [data-testid="free-canvas-parked-pin"], [data-testid="inline-parked-pin"]';

/**
 * 判定胶囊输入框失焦时是否应立刻收起：
 * - 忽略胶囊内部点击、焦点移入胶囊/关联子菜单、切到其他气泡、提交/录音/IME 组词中，以及切系统窗口导致的假失焦；
 * - 其余外部失焦（含点进画板 iframe 内输入框、点画布空白、点侧栏或 Tab 切出）一律立刻收起。
 */
export function shouldDismissComposerOnBlur(/** @type {any} */ {
  relatedTarget = null,
  currentTarget = null,
  portalEl = null,
  internalPointerDown = false,
  submenuOpen = false,
  submitting = false,
  composing = false,
  voiceActive = false,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (internalPointerDown || submenuOpen || submitting || composing || voiceActive) return false;
  if (relatedTarget && isCompanionPointerInside(relatedTarget, portalEl)) return false;
  if (relatedTarget?.closest?.(OTHER_PIN_TARGET_SELECTOR)) return false;
  if (doc && typeof doc.hasFocus === 'function' && !doc.hasFocus() && currentTarget && doc.activeElement === currentTarget) {
    return false;
  }
  return true;
}

/** 判定统一头像气泡是否为场景级气泡（停靠于左侧场景行右缘，而非自由画布坐标）。 */
export function isSceneLevelAvatarPin(/** @type {any} */ pin) {
  return Boolean(
    pin && pin.placement !== 'canvas' && (
      pin.targetType === 'scene'
      || pin.items?.some?.((/** @type {any} */ item) => item?.targetType === 'scene')
    ),
  );
}

/** 全局统一判定当前聚焦目标（元素 / 分组 / 单画板 / 场景）是否已有对应头像气泡，已有则 AI 入口让位不重叠。 */
export function resolveActiveTargetPinSuppression(/** @type {any} */ {
  unifiedPins = [],
  currentSceneId = null,
  selectedBoardIds = [],
  selectedSection = null,
  styles = null,
} = {}) {
  const pins = Array.isArray(unifiedPins) ? unifiedPins : [];
  if (!pins.length) {
    return {
      hasActiveElementPin: false,
      hasActiveElementBoardPin: false,
      hasActiveSectionPin: false,
      hasActiveBoardPin: false,
      hasActiveScenePin: false,
    };
  }
  const elemBoardId = styles?.selectedPage?.sceneId ?? null;
  const elemSelector = styles?.element?.selector ?? null;
  const elemAnchorId = styles?.element?.anchorId ?? styles?.element?.anchor?.anchorId ?? null;
  const activeBoardIds = new Set(
    pins.filter(pin => pin?.placement === 'board' && !isSceneLevelAvatarPin(pin) && pin.sceneId).map(pin => pin.sceneId),
  );
  return {
    hasActiveElementPin: Boolean(elemBoardId && elemSelector && pins.some(pin => (
      pin?.sceneId === elemBoardId
      && ((elemAnchorId && pin.anchorId === elemAnchorId) || (pin.selector && pin.selector === elemSelector))
    ))),
    hasActiveElementBoardPin: Boolean(elemBoardId && activeBoardIds.has(elemBoardId)),
    hasActiveSectionPin: Boolean(selectedSection && pins.some(pin => pin?.placement === 'section' && pin.sceneId === selectedSection)),
    hasActiveBoardPin: Boolean(Array.isArray(selectedBoardIds) && selectedBoardIds.length > 0 && selectedBoardIds.every(id => activeBoardIds.has(id))),
    hasActiveScenePin: Boolean(currentSceneId && !String(currentSceneId).startsWith(':') && pins.some(pin => isSceneLevelAvatarPin(pin) && pin.sceneId === currentSceneId)),
  };
}

/**
 * 判定点击「通过」核验条目后，当前打开的气泡面板是否应立即收起：
 * 只要该气泡已不存在，或移除刚通过的条目后已无剩余未核验条目（气泡随之消失），即返回 true。
 */
export function shouldDismissPinAfterVerify(/** @type {any} */ { state = null, focusPin = null, verifiedItemId = null } = {}) {
  if (!state || state.anchor?.kind !== COMPANION_ANCHOR_KINDS.PIN) return false;
  if (state.anchor?.freeCanvas || state.anchor?.parkedBoardDraft) return false;
  if (!focusPin) return true;
  const items = Array.isArray(focusPin.items) ? focusPin.items : [];
  return !items.some((/** @type {any} */ entry) => (
    entry?.id && entry.id !== verifiedItemId && entry.status !== 'verified' && !entry.removedFromSource && !entry.legacyResolved
  ));
}

/**
 * 锁焦防丢稿（Dirty Lock）：输入框聚焦中、已编辑非空文本、IME 中文组词、语音录音中或子菜单打开时，指针移出绝不收起。
 */
export function isCompanionDirtyLocked(/** @type {any} */ dirty = null) {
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

export function isExpandedCompanionPhase(/** @type {any} */ phase) {
  return phase === COMPANION_STATES.COMPOSER || phase === COMPANION_STATES.SESSION_CARD || phase === COMPANION_STATES.HOVER_LEAVING;
}

export function createCompanionEntryState(/** @type {any} */ overrides = {}) {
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
    gestureReturnPhase: null,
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

function preserveBaseAnchor(/** @type {any} */ state, /** @type {any} */ nextAnchor) {
  if (nextAnchor?.kind !== COMPANION_ANCHOR_KINDS.PIN) return null;
  if (state.anchor && state.anchor.kind !== COMPANION_ANCHOR_KINDS.PIN && state.anchor.kind !== COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
    return state.anchor;
  }
  return state.baseAnchor ?? null;
}

function settlePinClose(/** @type {any} */ state, /** @type {any} */ { forceHideAll = false } = {}) {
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

function isSameAnchorTarget(/** @type {any} */ a, /** @type {any} */ b) {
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
export function reduceCompanionEntry(/** @type {any} */ state, /** @type {any} */ event) {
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
      const preserveExpanded = isExpandedCompanionPhase(state.phase)
        && (isCompanionDirtyLocked(state.dirty) || Boolean(state.dirty?.isRecording));
      const resumePhase = preserveExpanded
        ? (state.phase === COMPANION_STATES.HOVER_LEAVING ? (state.returnPhase || COMPANION_STATES.COMPOSER) : state.phase)
        : null;
      return {
        ...state,
        phase: COMPANION_STATES.HIDDEN,
        gestureSuppressed: true,
        gestureReturnPhase: resumePhase,
        lockedSide: preserveExpanded ? state.lockedSide : null,
      };
    }

    case 'GESTURE_END': {
      if (!state.gestureSuppressed) return state;
      if (state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN) {
        return { ...settlePinClose(state), gestureSuppressed: false, gestureReturnPhase: null };
      }
      const hasAnchor = Boolean(state.anchor);
      const restorePhase = hasAnchor
        ? (state.gestureReturnPhase || (state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT ? COMPANION_STATES.COMPOSER : COMPANION_STATES.PILL))
        : COMPANION_STATES.HIDDEN;
      return { ...state, gestureSuppressed: false, gestureReturnPhase: null, phase: restorePhase };
    }

    case 'SET_ANCHOR': {
      const anchor = event.anchor ?? null;
      if (!anchor) {
        const isComment = state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;
        if (!event.forceClear && !isComment && isCompanionDirtyLocked(state.dirty)
          && (state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.SESSION_CARD || Boolean(state.gestureReturnPhase))) return state;
        if (state.phase === COMPANION_STATES.HIDDEN && state.anchor === null && !state.baseAnchor && !state.pinLocked && !state.lockedSide
          && !state.focusTurnId && !state.focusPinId && !state.styleSummary && !state.styleDiffs.length && !state.pendingStyleItemIds.length) return state;
        return {
          ...state, phase: COMPANION_STATES.HIDDEN, anchor: null, baseAnchor: null, pinLocked: false, lockedSide: null,
          focusTurnId: null, focusPinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [], gestureReturnPhase: null,
          dirty: { ...state.dirty, hasInputFocus: false, hasText: false, isComposing: false, isRecording: false, hasOpenSubmenu: false },
        };
      }
      if (state.gestureSuppressed) return { ...state, anchor, baseAnchor: null, pinLocked: state.gestureReturnPhase ? state.pinLocked : false };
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
      if (sameTarget) return { ...state, anchor };
      const resetExpanded = !isCompanionDirtyLocked(state.dirty) && (state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.HOVER_LEAVING || state.phase === COMPANION_STATES.HOVER_ARMING);
      return { ...state, anchor, baseAnchor: null, pinLocked: false, lockedSide: null, ...(resetExpanded ? { phase: COMPANION_STATES.PILL, returnPhase: null } : null) };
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
        baseAnchor: null, pinLocked: false, lockedSide: null, focusPinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [], gestureReturnPhase: null,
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
        baseAnchor: null, pinLocked: false, lockedSide: null, focusTurnId: null, focusPinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [], gestureReturnPhase: null,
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
export function resolveRestoreTrustDomain(/** @type {any} */ anchorOrItem, /** @type {any} */ { isPublicReview = false } = {}) {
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
export function buildFreeCanvasPromptPayload(/** @type {any} */ {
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
export function ensureAnchorCropAttached(/** @type {any} */ {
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
export function resolveChangeItemLocateAction(/** @type {any} */ { item, model, entries = [] }) {
  if (!item?.sceneId) return { kind: 'missing' };
  const id = item.sceneId;
  if (model?.boards?.has?.(id)) return { kind: 'board', boardId: id };
  if (item.targetType === 'section' || model?.sections?.has?.(id)) {
    const section = model?.sections?.get?.(id) ?? null;
    const parentSceneId = section?.parent ?? model?.groupOf?.(id) ?? null;
    const sceneEntry = parentSceneId ? entries.find((/** @type {any} */ e) => e?.id === parentSceneId) ?? null : null;
    return { kind: 'section', sectionId: id, sceneEntry };
  }
  const sceneEntry = entries.find((/** @type {any} */ e) => e?.id === id) ?? null;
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
export function bindCompanionPointerTracker(/** @type {any} */ {
  win = typeof window !== 'undefined' ? window : null,
  doc = typeof document !== 'undefined' ? document : null,
  getState = null,
  onCommitPoint = null,
} = {}) {
  if (!win || typeof win.addEventListener !== 'function' || typeof onCommitPoint !== 'function') {
    const noop = () => {};
    noop.getLatestCursor = () => null;
    noop.setLatestCursor = () => {};
    return noop;
  }
  let latestCursor = /** @type {any} */ (null);
  let spacePanActive = false;

  const updateCursor = (/** @type {any} */ event) => {
    if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
      latestCursor = { x: Math.round(event.clientX), y: Math.round(event.clientY) };
    }
  };
  const isSpacePanPlaneActive = () => Boolean(doc?.querySelector?.('.canvas-plane[data-space-pan]'));
  const canSyncAfterGesture = () => {
    const state = typeof getState === 'function' ? getState() : null;
    return !state || Boolean(state.gestureSuppressed || !isExpandedCompanionPhase(state.phase));
  };

  const onPointerAction = (/** @type {any} */ event) => {
    updateCursor(event);
    if (!shouldRecordCompanionPointerEvent(event)) return;
    onCommitPoint({ x: Math.round(event.clientX), y: Math.round(event.clientY) }, { fromSpacePan: false, eventType: event.type });
  };
  const onPointerUp = (/** @type {any} */ event) => {
    updateCursor(event);
    if (!(spacePanActive || isSpacePanPlaneActive()) || !latestCursor || !canSyncAfterGesture()) return;
    onCommitPoint(latestCursor, { fromSpacePan: true, eventType: 'pointerup' });
  };
  const onKeyDown = (/** @type {any} */ event) => {
    if ((event?.code === 'Space' || event?.key === ' ')
      && (isSpacePanPlaneActive() || !event?.target?.closest?.('input, textarea, [contenteditable="true"]'))) {
      spacePanActive = true;
    }
  };
  const onKeyUp = (/** @type {any} */ event) => {
    if (event?.code !== 'Space' && event?.key !== ' ') return;
    const wasActive = spacePanActive || isSpacePanPlaneActive();
    spacePanActive = false;
    if (wasActive && latestCursor && canSyncAfterGesture()) {
      onCommitPoint(latestCursor, { fromSpacePan: true, eventType: 'keyup' });
    }
  };
  const onBlur = () => { spacePanActive = false; };

  win.addEventListener('pointermove', updateCursor, { capture: true, passive: true });
  win.addEventListener('wheel', updateCursor, { capture: true, passive: true });
  win.addEventListener('pointerdown', onPointerAction, { capture: true, passive: true });
  win.addEventListener('click', onPointerAction, { capture: false, passive: true });
  win.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
  win.addEventListener('keydown', onKeyDown, { capture: true });
  win.addEventListener('keyup', onKeyUp, { capture: true });
  win.addEventListener('blur', onBlur);
  const dispose = () => {
    win.removeEventListener('pointermove', updateCursor, { capture: true });
    win.removeEventListener('wheel', updateCursor, { capture: true });
    win.removeEventListener('pointerdown', onPointerAction, { capture: true });
    win.removeEventListener('click', onPointerAction, { capture: false });
    win.removeEventListener('pointerup', onPointerUp, { capture: true });
    win.removeEventListener('keydown', onKeyDown, { capture: true });
    win.removeEventListener('keyup', onKeyUp, { capture: true });
    win.removeEventListener('blur', onBlur);
  };
  dispose.getLatestCursor = () => latestCursor;
  dispose.setLatestCursor = (/** @type {any} */ pt) => {
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      latestCursor = { x: Math.round(pt.x), y: Math.round(pt.y) };
    }
  };
  return dispose;
}


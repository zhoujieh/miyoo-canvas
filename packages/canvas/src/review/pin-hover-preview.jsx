import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { buildPinPopoverStyle, computePinPopoverPlacement } from '../agents/companion-pin-popover-model.mjs';
import { computeCompanionSafeViewport } from '../agents/companion-placement-model.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { PIN_SIZE } from './review-geometry.mjs';
import {
  HOVER_PREVIEW_LEAVE_DELAY_MS,
  PIN_HOVER_PREVIEW_MAX_WIDTH,
  buildPinHoverPreviewModel,
} from './pin-interaction-matrix.mjs';
import '../ui/pin-hover-preview.css';

const EMPTY = Object.freeze([]);
const NOOP_SUBSCRIBE = () => () => {};
const DEFAULT_VIEWPORT_RECT = Object.freeze({ left: 0, top: 0, width: 1280, height: 720 });
const PREVIEW_POINTER_SELECTOR = '[data-testid="pin-hover-preview"], .pin-hover-preview-card, [data-testid="pin-hover-preview-bridge"]';
const PIN_POINTER_SELECTOR = '[data-testid="unified-avatar-pin"], [data-testid="free-canvas-parked-pin"]';

/**
 * 严格判定鼠标去向是否仍在轻预览自身、桥接热区或当前激活气泡内（绝不豁免随行 AI 悬浮球等其他浮层，避免轻预览残留）。
 */
export function isPinHoverPreviewPointerInside(target, activePinId = null) {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.closest(PREVIEW_POINTER_SELECTOR)) return true;
  const pinEl = target.closest(PIN_POINTER_SELECTOR);
  if (!pinEl) return false;
  if (!activePinId) return true;
  const elPinId = pinEl.getAttribute?.('data-pin-id') || pinEl.dataset?.pinId || null;
  return !elPinId || elPinId === activePinId;
}

function resolvePreviewMotion(side, reduced) {
  if (reduced) {
    return {
      initial: { opacity: 1 },
      animate: { opacity: 1 },
      exit: { opacity: 0, transition: { duration: MOTION_DURATION.reduced } },
      transition: { duration: MOTION_DURATION.reduced },
    };
  }
  const offset = side === 'bottom'
    ? { x: 0, y: -4 }
    : side === 'right'
      ? { x: -4, y: 0 }
      : side === 'left'
        ? { x: 4, y: 0 }
        : { x: 0, y: 4 };
  return {
    initial: { opacity: 1, scale: 0.96, ...offset },
    animate: { opacity: 1, scale: 1, x: 0, y: 0 },
    exit: { opacity: 0, scale: 0.96, ...offset, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.in } },
    transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out },
  };
}

/**
 * 气泡 7 态 Hover 紧凑轻预览条（<= 280px，距气泡精确 8px + 64×16px 紧凑悬停桥）：
 * - 绝不弹出 420×440 完整 Chat 面板、绝不触发路由跳页或弹窗重放；
 * - 全 7 态统一只读展示语义状态标签与简要内容摘要，点击预览条本体等价于点击气泡进入完整态会话卡。
 */
export function PinHoverPreviewSurface({
  hovered = null,
  agents = EMPTY,
  activeAgents = EMPTY,
  askUserQueue = EMPTY,
  turnsByScene = null,
  sceneId = null,
  streamingByTurn = null,
  layoutSnapshot = null,
  viewportRect = null,
  onEnterPreview = null,
  onLeavePreview = null,
  onClickPreview = null,
}) {
  const reduced = Boolean(useReducedMotion());

  const model = useMemo(() => (
    hovered?.pin
      ? buildPinHoverPreviewModel(hovered.pin, {
          agents,
          activeAgents,
          askUserQueue,
          turnsByScene,
          sceneId,
          streamingByTurn,
        })
      : null
  ), [hovered?.pin, agents, activeAgents, askUserQueue, turnsByScene, sceneId, streamingByTurn]);

  const placement = useMemo(() => {
    if (!hovered?.screenPoint || !model) return null;
    const chromeRects = layoutSnapshot?.chromeRects ?? {};
    const vp = viewportRect ?? layoutSnapshot?.viewportRect ?? DEFAULT_VIEWPORT_RECT;
    const safe = computeCompanionSafeViewport({
      viewport: vp,
      inspectorRect: chromeRects.inspectorRect ?? null,
      toolbarRect: chromeRects.toolbarRect ?? null,
      leftPanelRect: chromeRects.leftPanelRect ?? null,
      bottomBarRect: chromeRects.bottomBarRect ?? null,
    });
    return computePinPopoverPlacement({
      pinScreenPoint: hovered.screenPoint,
      pinSize: PIN_SIZE,
      viewport: vp,
      safe,
      phase: 'composer',
      width: PIN_HOVER_PREVIEW_MAX_WIDTH,
    });
  }, [hovered?.screenPoint, model, layoutSnapshot, viewportRect]);

  const cardStyle = useMemo(() => {
    if (!placement) return null;
    const base = buildPinPopoverStyle(placement);
    if (!base) return null;
    return {
      left: base.left,
      top: base.top,
      bottom: base.bottom,
      width: base.width,
      transformOrigin: base.transformOrigin,
    };
  }, [placement]);

  const motionSpec = useMemo(
    () => resolvePreviewMotion(placement?.side, reduced),
    [placement?.side, reduced],
  );

  const isVisible = Boolean(hovered?.pin && model && placement && cardStyle);

  return (
    <AnimatePresence>
      {isVisible && (
        <motion.div
          key={`pin-hover-preview-${hovered.pin.id ?? 'active'}`}
          className="pin-hover-preview-portal"
          data-testid="pin-hover-preview-portal"
          data-pin-id={hovered.pin.id}
          data-matrix-state={model.state}
          data-anchor-edge={placement.anchorEdge}
          initial={false}
          animate={{ opacity: 1 }}
          exit={{ opacity: 1, transition: { duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast } }}
        >
          {placement.hoverBridge && (
            <div
              className="companion-hover-bridge"
              data-testid="pin-hover-preview-bridge"
              onPointerEnter={onEnterPreview}
              onPointerLeave={onLeavePreview}
              style={{
                left: `${placement.hoverBridge.left}px`,
                top: `${placement.hoverBridge.top}px`,
                width: `${placement.hoverBridge.width}px`,
                height: `${placement.hoverBridge.height}px`,
              }}
            />
          )}
          <motion.div
            className="pin-hover-preview-card ui-glass"
            role="region"
            aria-label="气泡预览"
            data-testid="pin-hover-preview"
            data-matrix-state={model.state}
            data-tone={model.tone}
            style={cardStyle}
            initial={motionSpec.initial}
            animate={motionSpec.animate}
            exit={motionSpec.exit}
            transition={motionSpec.transition}
            onPointerEnter={onEnterPreview}
            onPointerLeave={onLeavePreview}
            onPointerDown={event => {
              event.stopPropagation();
            }}
            onClick={event => {
              event.stopPropagation();
              onClickPreview?.(hovered);
            }}
          >
            <div className="pin-hover-preview-head">
              <span className="pin-hover-preview-badge" data-tone={model.tone} data-testid="pin-hover-preview-badge">
                {model.badge}
              </span>
            </div>

            <p className="pin-hover-preview-headline" data-testid="pin-hover-preview-headline">
              {model.headline}
            </p>
            {model.subtext ? (
              <p className="pin-hover-preview-subtext" data-testid="pin-hover-preview-subtext">
                {model.subtext}
              </p>
            ) : null}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * 通过 `document.body` Portal 挂载气泡 Hover 紧凑轻预览条（独立于点击锁定的 Chat/胶囊浮层）。
 */
export function PinHoverPreviewPortal({ portal = true, canCollaborateAgent = true, ...props }) {
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : NOOP_SUBSCRIBE,
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  if (typeof document === 'undefined' || !canCollaborateAgent) return null;
  if (!portal) return <PinHoverPreviewSurface {...props} />;
  return createPortal(
    <MiYooProvider theme={canvasTheme} mode={themeMode}>
      <PinHoverPreviewSurface {...props} />
    </MiYooProvider>,
    document.body,
  );
}

/**
 * 统一托管 7 态气泡 Hover 紧凑轻预览的显示/120ms 离开收起/点击穿透锁定状态。
 */
export function usePinHoverPreview({
  canCollaborateAgent = true,
  isPublicReview = false,
  unifiedPins = EMPTY,
  expandedPinId = null,
  freeCanvasDraftId = null,
  onClickPin = null,
  onResumeFreeDraft = null,
} = {}) {
  const [hovered, setHovered] = useState(null);
  const hoveredPinIdRef = useRef(null);
  hoveredPinIdRef.current = hovered?.pin?.id ?? null;
  const leaveTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(leaveTimerRef.current), []);

  const clearPreview = useCallback(() => {
    clearTimeout(leaveTimerRef.current);
    setHovered(null);
  }, []);

  const cancelLeave = useCallback(() => {
    clearTimeout(leaveTimerRef.current);
  }, []);

  const scheduleLeave = useCallback((event = null) => {
    const related = event?.relatedTarget ?? null;
    if (isPinHoverPreviewPointerInside(related, hoveredPinIdRef.current)) {
      return;
    }
    clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = setTimeout(() => setHovered(null), HOVER_PREVIEW_LEAVE_DELAY_MS);
  }, []);

  const showPinPreview = useCallback((pin, screenPoint, anchorVisible) => {
    if (!pin || !canCollaborateAgent || isPublicReview) return;
    clearTimeout(leaveTimerRef.current);
    if (expandedPinId && expandedPinId === pin.id) {
      setHovered(null);
      return;
    }
    setHovered({ kind: 'pin', pin, screenPoint, anchorVisible });
  }, [canCollaborateAgent, isPublicReview, expandedPinId]);

  const showParkedFreePreview = useCallback((entry, screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    clearTimeout(leaveTimerRef.current);
    if (freeCanvasDraftId && freeCanvasDraftId === entry.id) return;
    if (expandedPinId && expandedPinId === entry.id) {
      setHovered(null);
      return;
    }
    if (screenPoint && Number.isFinite(screenPoint.x) && Number.isFinite(screenPoint.y)) {
      setHovered({
        kind: 'free-canvas-parked',
        entry,
        pin: { ...entry, isFreeCanvasParked: true },
        screenPoint,
        anchorVisible: true,
      });
    }
  }, [canCollaborateAgent, isPublicReview, freeCanvasDraftId, expandedPinId]);

  const handleClickPreview = useCallback(item => {
    if (!item) return;
    clearTimeout(leaveTimerRef.current);
    setHovered(null);
    if (item.kind === 'free-canvas-parked') {
      onResumeFreeDraft?.(item.entry, item.screenPoint);
      return;
    }
    onClickPin?.(item.pin, item.screenPoint, item.anchorVisible);
  }, [onResumeFreeDraft, onClickPin]);

  const activeHovered = useMemo(() => {
    if (!hovered?.pin) return null;
    if (hovered.kind === 'free-canvas-parked') {
      if (freeCanvasDraftId && freeCanvasDraftId === hovered.entry?.id) return null;
      if (expandedPinId && expandedPinId === hovered.entry?.id) return null;
      return hovered;
    }
    if (expandedPinId && hovered.pin.id === expandedPinId) return null;
    const latestPin = unifiedPins.find(p => p.id === hovered.pin.id);
    if (!latestPin) return null;
    return { ...hovered, pin: latestPin };
  }, [hovered, freeCanvasDraftId, expandedPinId, unifiedPins]);

  return {
    activeHovered,
    clearPreview,
    cancelLeave,
    scheduleLeave,
    showPinPreview,
    showParkedFreePreview,
    handleClickPreview,
  };
}

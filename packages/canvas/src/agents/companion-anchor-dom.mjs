import { COMPANION_ANCHOR_KINDS } from './companion-entry-model.mjs';
import { createEventDrivenPinScheduler } from '../review/unified-avatar-pins';

function unionRects(rects) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const r of rects) {
    if (!r || r.width <= 0 || r.height <= 0) continue;
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  if (!Number.isFinite(left)) return null;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function normalizeElementPoint(rect, viewport) {
  if (!rect || !viewport || !(viewport.w > 0) || !(viewport.h > 0)) return null;
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  return {
    x: Math.max(0, Math.min(1, (rect.x + rect.w / 2) / viewport.w)),
    y: Math.max(0, Math.min(1, (rect.y + rect.h / 2) / viewport.h)),
  };
}

function measureCommentDraftPoint(draft, bridges) {
  if (!draft?.anchor?.scene || typeof document === 'undefined') return null;
  const esc = CSS.escape(draft.anchor.scene);
  const content = document.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`)
    ?? document.querySelector(`[data-board="${esc}"] .device-content`);
  const rect = content?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const anchored = bridges?.get?.(draft.anchor.scene)?.anchorPoints?.[draft.id];
  if (anchored && Number.isFinite(anchored.x) && Number.isFinite(anchored.y) && anchored.width > 0 && anchored.height > 0) {
    return {
      x: Math.round(rect.left + (anchored.x / anchored.width) * rect.width),
      y: Math.round(rect.top + (anchored.y / anchored.height) * rect.height),
    };
  }
  const pt = draft.anchor.point ?? { x: 0.5, y: 0.5 };
  return {
    x: Math.round(rect.left + Math.max(0, Math.min(1, pt.x)) * rect.width),
    y: Math.round(rect.top + Math.max(0, Math.min(1, pt.y)) * rect.height),
  };
}

/**
 * 生成锚点几何签名，避免坐标未变化时重复派发 SET_ANCHOR。
 */
export function companionAnchorSignature(anchor) {
  if (!anchor || typeof anchor !== 'object') return '';
  const fmtRect = r => (r ? `${Math.round(r.left ?? 0)},${Math.round(r.top ?? 0)},${Math.round(r.width ?? 0)},${Math.round(r.height ?? 0)}` : '');
  const fmtPt = p => (p ? `${Math.round(p.x ?? 0)},${Math.round(p.y ?? 0)}` : '');
  return [
    anchor.kind ?? '',
    anchor.sceneId ?? '',
    anchor.boardId ?? '',
    Array.isArray(anchor.boardIds) ? anchor.boardIds.join(',') : '',
    anchor.sectionId ?? '',
    anchor.selector ?? '',
    anchor.draftId ?? '',
    anchor.elementOutOfView ? '1' : '0',
    fmtRect(anchor.rect),
    fmtRect(anchor.boardRect),
    fmtPt(anchor.point),
  ].join('|');
}

/**
 * 从当前 DOM 测量随行 AI 入口的目标锚点（按优先级：评论草稿 > 选中元素 > 分组 > 画板 > 空场景 > 待机位）。
 */
export function measureDomAnchor({
  currentSceneId,
  sceneBoards = [],
  selectedBoardIds = [],
  selectedSection = null,
  styles = null,
  review = null,
  bridges = null,
  recentlyCreatedSceneId = null,
  canCollaborateAgent = true,
}) {
  if (typeof document === 'undefined') return null;

  if (canCollaborateAgent && review?.draft?.type === 'add') {
    const pt = measureCommentDraftPoint(review.draft, bridges);
    if (pt) {
      return {
        kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
        sceneId: currentSceneId,
        boardId: review.draft.anchor?.scene ?? null,
        draftId: review.draft.id,
        point: pt,
      };
    }
  }

  if (styles?.element && styles.selectedPage?.sceneId) {
    const boardId = styles.selectedPage.sceneId;
    const esc = CSS.escape(boardId);
    const boardNode = document.querySelector(`[data-board="${esc}"] .board-surface`)
      ?? document.querySelector(`[data-board="${esc}"] .device-content`);
    const boardRect = boardNode?.getBoundingClientRect() ?? null;
    const contentNode = document.querySelector(`[data-board="${esc}"] .device-content`);
    const contentRect = contentNode?.getBoundingClientRect() ?? boardRect;
    const viewport = bridges?.get?.(boardId)?.state?.viewport;
    let elementRect = null;
    if (contentRect && styles.anchorRect && viewport?.w > 0 && viewport?.h > 0) {
      const sx = contentRect.width / viewport.w;
      const sy = contentRect.height / viewport.h;
      elementRect = {
        left: contentRect.left + styles.anchorRect.x * sx,
        top: contentRect.top + styles.anchorRect.y * sy,
        width: styles.anchorRect.w * sx,
        height: styles.anchorRect.h * sy,
      };
    }
    const elementAnchor = styles.element.anchor ?? null;
    const anchorId = styles.element.anchorId ?? elementAnchor?.anchorId ?? null;
    const normalizedPoint = elementAnchor?.element?.point
      ?? normalizeElementPoint(styles.anchorRect ?? styles.element.rect, viewport ?? styles.selectedPage.device);

    return {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      sceneId: currentSceneId,
      boardId,
      route: styles.selectedPage.route ?? '/',
      serviceId: styles.selectedPage.serviceId ?? null,
      selector: styles.element.selector,
      elementText: styles.element.text ?? null,
      tag: styles.element.tag ?? null,
      anchor: elementAnchor,
      anchorId,
      point: normalizedPoint,
      rect: elementRect,
      boardRect,
      elementOutOfView: !elementRect,
    };
  }

  if (selectedSection) {
    const esc = CSS.escape(selectedSection);
    const capsule = document.querySelector(`[data-section="${esc}"] .section-title-capsule`);
    const rect = capsule?.getBoundingClientRect() ?? null;
    if (rect && rect.width > 0) {
      return {
        kind: COMPANION_ANCHOR_KINDS.SECTION,
        sceneId: currentSceneId,
        sectionId: selectedSection,
        rect,
      };
    }
  }

  if (selectedBoardIds.length > 0) {
    const rects = selectedBoardIds.map(id => {
      const esc = CSS.escape(id);
      return document.querySelector(`[data-board="${esc}"] .board-surface`)?.getBoundingClientRect() ?? null;
    });
    const merged = unionRects(rects);
    if (merged) {
      return {
        kind: selectedBoardIds.length > 1 ? COMPANION_ANCHOR_KINDS.BOARDS : COMPANION_ANCHOR_KINDS.BOARD,
        sceneId: currentSceneId,
        boardId: selectedBoardIds[0],
        boardIds: selectedBoardIds,
        rect: merged,
      };
    }
  }

  if (currentSceneId && !String(currentSceneId).startsWith(':') && sceneBoards.length === 0) {
    return {
      kind: recentlyCreatedSceneId === currentSceneId
        ? COMPANION_ANCHOR_KINDS.SCENE_CREATED
        : COMPANION_ANCHOR_KINDS.EMPTY_SCENE,
      sceneId: currentSceneId,
    };
  }

  return {
    kind: COMPANION_ANCHOR_KINDS.STANDBY,
    sceneId: currentSceneId,
  };
}

/**
 * 监听画布相机变换（含初始 fitView 完成）、ResizeObserver、窗口缩放、画板移动结束与滚轮缩放，
 * 合并调度单帧 rAF 重测 anchor.rect（画面静止时 0 轮询），彻底消除首屏 fitView 坐标滞后。
 */
export function observeCompanionPlaneLayout({
  plane,
  win = typeof window !== 'undefined' ? window : null,
  bridges = null,
  onGestureChange,
  onRemeasure,
  MutationObserverCtor = typeof MutationObserver === 'function' ? MutationObserver : null,
  ResizeObserverCtor = typeof ResizeObserver === 'function' ? ResizeObserver : null,
  scheduleFrame,
  cancelFrame,
  wheelIdleMs = 180,
}) {
  if (!plane) return () => {};
  let wheelTimer = null;
  let lastBusy = false;
  let layoutDirty = false;
  let observedFlowViewport = null;

  const isPlaneBusy = () => Boolean(
    plane.hasAttribute?.('data-board-moving')
    || plane.hasAttribute?.('data-marquee')
    || plane.hasAttribute?.('data-space-pan')
    || plane.hasAttribute?.('data-camera-moving'),
  );

  const scheduler = createEventDrivenPinScheduler(
    () => {
      if (isPlaneBusy()) return;
      const bumpLayout = layoutDirty;
      layoutDirty = false;
      onRemeasure?.({ bumpLayout });
    },
    scheduleFrame || cancelFrame ? { scheduleFrame, cancelFrame } : undefined,
  );

  const scheduleLayoutRemeasure = () => {
    layoutDirty = true;
    scheduler.schedule();
  };

  let mutObserver = null;
  const attachFlowViewport = () => {
    if (!mutObserver || typeof plane.querySelector !== 'function') return;
    const vp = plane.querySelector('.react-flow__viewport');
    if (vp && vp !== observedFlowViewport) {
      observedFlowViewport = vp;
      mutObserver.observe(vp, { attributes: true, attributeFilter: ['style'] });
    }
  };

  if (MutationObserverCtor) {
    mutObserver = new MutationObserverCtor(() => {
      attachFlowViewport();
      const busy = isPlaneBusy();
      if (busy !== lastBusy) {
        lastBusy = busy;
        onGestureChange?.(busy);
      }
      if (!busy) scheduleLayoutRemeasure();
    });
    mutObserver.observe(plane, {
      attributes: true,
      attributeFilter: ['style', 'data-board-moving', 'data-marquee', 'data-space-pan', 'data-camera-moving'],
    });
    attachFlowViewport();
  }

  let resizeObserver = null;
  if (ResizeObserverCtor) {
    resizeObserver = new ResizeObserverCtor(scheduleLayoutRemeasure);
    resizeObserver.observe(plane);
  }

  const onWheel = () => {
    if (!lastBusy) {
      lastBusy = true;
      onGestureChange?.(true);
    }
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      lastBusy = false;
      onGestureChange?.(false);
      scheduleLayoutRemeasure();
    }, wheelIdleMs);
  };

  plane.addEventListener?.('wheel', onWheel, { passive: true });
  win?.addEventListener?.('resize', scheduleLayoutRemeasure, { passive: true });
  const unsubBridge = bridges?.subscribe?.(() => scheduler.schedule());

  return () => {
    scheduler.dispose();
    mutObserver?.disconnect?.();
    resizeObserver?.disconnect?.();
    plane.removeEventListener?.('wheel', onWheel);
    win?.removeEventListener?.('resize', scheduleLayoutRemeasure);
    unsubBridge?.();
    clearTimeout(wheelTimer);
  };
}
